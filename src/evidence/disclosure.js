// ZCASH-012 C1/C2/C3: selective disclosure documents and completion certificates.
// Both are SEPARATE signed statements by the issuer (a dedicated "issuer" key, distinct from the pack key).
// They are not zero-knowledge proofs and do not prove membership in the parent pack unless the verifier supplies it.
import { createHash, sign, verify, createPublicKey } from "node:crypto";
import { ZecError } from "../errors/zecError.js";
import { canonicalize } from "./pack.js";
import { secretFindings, secretPatternIn, metadataFindings } from "./classification.js";

export const DISCLOSURE_FORMAT = "zecevidence-disclosure";
export const CERTIFICATE_FORMAT = "zecevidence-certificate";
export const DOC_FORMAT_VERSION = 1;

/** Recomputed SHA-256 of a pack's canonical body (the signature block is excluded). */
export function packBodyHash(pack) {
  const { signature: _sig, ...body } = pack;
  return sha256hex(canonicalize(body));
}

export const SECTIONS = Object.freeze(["review", "checks", "evidence", "findings", "decision", "payment_status"]);
// Field allowlists per section. Anything not listed here is never disclosed.
export const FIELDS = Object.freeze({
  review: ["repo", "commit_sha", "criteria_version", "revision_no"],
  checks: ["criterion_id", "outcome", "reason", "evidence_ids"],
  evidence: ["id", "kind", "path", "content_sha256", "source_url", "observed_at", "mode", "excerpt_sha256"],
  findings: ["claim", "severity", "evidence_ids", "limitation"],
  decision: ["outcome", "reviewer", "is_override", "created_at", "justification"],
  payment_status: ["state", "pool", "two_confirmations"],
});
// Always excluded from every disclosure, whatever the selection. Listed in every scope statement.
export const ALWAYS_EXCLUDED = Object.freeze([
  "payment address", "transaction identifiers (TXID)", "exact payment amount", "block height and confirmation count",
  "inference cost and provider data", "model identifiers and order identifiers", "wallet and watch-only details", "raw AI output",
  "evidence excerpts (only their hash is disclosed)",
]);
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const bad = (msg) => new ZecError("invalid_disclosure", msg);

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && obj[k] !== undefined) out[k] = obj[k];
  return out;
}

/**
 * Build the UNSIGNED body of a disclosure. This exact object is what the user previews and what gets signed.
 * @param parent  a signed evidence pack (object with .signature.body_sha256) that the caller has already verified
 * @param sel     { sections: string[], fields?: {section: string[]}, evidence_ids?: string[] }
 */
export function previewDisclosure(parent, sel) {
  if (!parent?.signature?.body_sha256) throw new ZecError("pack_required", "a signed evidence pack is required");
  const sections = Array.isArray(sel?.sections) ? sel.sections : [];
  if (sections.length === 0) throw bad("select at least one section");
  for (const s of sections) if (!SECTIONS.includes(s)) throw bad(`unknown section ${s}`);
  const fieldsFor = (s) => {
    const req = sel.fields?.[s];
    if (req === undefined) return FIELDS[s];
    if (!Array.isArray(req) || req.length === 0) throw bad(`choose at least one field for ${s}`);
    for (const f of req) if (!FIELDS[s].includes(f)) throw bad(`field ${f} is not disclosable in ${s}`);
    return req;
  };
  const evIds = new Set((parent.evidence ?? []).map((e) => e.id));
  const chosen = Array.isArray(sel.evidence_ids) ? sel.evidence_ids : [];
  for (const id of chosen) if (!evIds.has(id)) throw bad(`evidence ${id} is not in this pack`);
  // Every citation in a disclosed check or finding must point to disclosed evidence. Nothing is widened silently.
  const cited = new Set();
  if (sections.includes("checks")) for (const c of parent.checks ?? []) for (const id of c.evidence_ids ?? []) cited.add(id);
  if (sections.includes("findings")) for (const f of parent.findings ?? []) for (const id of f.evidence_ids ?? []) cited.add(id);
  const missing = [...cited].filter((id) => !chosen.includes(id));
  if (missing.length && sections.includes("evidence")) {
    throw bad(`add these cited evidence records to the selection: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " …" : ""}`);
  }
  if (missing.length && !sections.includes("evidence")) {
    throw bad("checks or findings cite evidence; include the evidence section and the cited records");
  }
  const disclosed = {};
  if (sections.includes("review")) disclosed.review = pick({ ...parent.review, repo: parent.review.repo, revision_no: parent.review.revision_no ?? 1 }, fieldsFor("review"));
  if (sections.includes("checks")) disclosed.checks = (parent.checks ?? []).map((c) => pick(c, fieldsFor("checks")));
  if (sections.includes("evidence")) {
    disclosed.evidence = (parent.evidence ?? []).filter((e) => chosen.includes(e.id)).map((e) => pick(e, fieldsFor("evidence")));
  }
  if (sections.includes("findings")) disclosed.findings = (parent.findings ?? []).map((f) => ({ ...pick(f, fieldsFor("findings")), source: "ai_interpretation" }));
  if (sections.includes("decision")) disclosed.decision = parent.decision ? pick(parent.decision, fieldsFor("decision")) : null;
  if (sections.includes("payment_status")) {
    const p = parent.payment;
    disclosed.payment_status = p ? pick({ state: p.state, pool: p.pool, two_confirmations: (p.confirmations ?? 0) >= 2 }, fieldsFor("payment_status")) : { state: "none" };
  }
  return {
    format: DISCLOSURE_FORMAT,
    format_version: DOC_FORMAT_VERSION,
    parent: { format: parent.format, body_sha256: parent.signature.body_sha256, mode: parent.mode, repo: parent.review.repo, commit_sha: parent.review.commit_sha },
    scope: {
      sections,
      fields: Object.fromEntries(sections.map((s) => [s, fieldsFor(s)])),
      evidence_ids: chosen.filter((id) => evIds.has(id)).sort(),
      excluded: [...ALWAYS_EXCLUDED],
      statement: "This document discloses only the sections and fields listed above, signed by the issuer. It is a selective view of one evidence pack. It is not a zero-knowledge proof, not an unlinkable credential, and it does not prove the omitted parts of the pack.",
    },
    disclosed,
  };
}

function signBody(body, { privateKey, keyId }) {
  const bodyHash = sha256hex(canonicalize(body));
  const sig = sign(null, Buffer.from(bodyHash, "utf8"), privateKey).toString("base64");
  return { ...body, signature: { alg: "Ed25519", key_id: keyId, body_sha256: bodyHash, sig } };
}
export const signDisclosure = (body, key) => signBody(body, key);

/** Each check returns PASS, FAIL or NOT_CHECKED. Outcomes are kept separate on purpose. */
export function verifyDisclosure(doc, { publicKey, keyId, parentPack = null }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const { signature, ...body } = doc ?? {};
  add("format", doc?.format === DISCLOSURE_FORMAT && doc?.format_version === DOC_FORMAT_VERSION ? "PASS" : "FAIL", "disclosure format and version");
  const hash = sha256hex(canonicalize(body));
  add("content_integrity", signature?.body_sha256 === hash ? "PASS" : "FAIL", "SHA-256 of the canonical body matches the signed hash");
  let sigOk = false;
  try { sigOk = !!signature && verify(null, Buffer.from(hash, "utf8"), createPublicKey(publicKey), Buffer.from(signature.sig, "base64")); } catch { sigOk = false; }
  add("signature_validity", sigOk ? "PASS" : "FAIL", "Ed25519 signature checks against the supplied public key");
  add("issuer_trust", signature?.key_id === keyId && sigOk ? "PASS" : "FAIL", `signed by the pinned issuer key ${keyId}`);
  const text = JSON.stringify(body);
  // ZCASH-022: a disclosure may contain neither key material nor confidential metadata (classes A and B).
  const forbidden = [...secretFindings(body, text).keys, ...metadataFindings(body)];
  const leak = secretPatternIn(text);
  add("disclosed_scope", forbidden.length === 0 && !leak && !!body.scope ? "PASS" : "FAIL", forbidden.length ? `excluded field present: ${forbidden[0]}` : leak ? "secret-shaped material present" : "no excluded field or secret-shaped material in the disclosed body");
  const evIds = new Set((body.disclosed?.evidence ?? []).map((e) => e.id));
  const refs = [...(body.disclosed?.checks ?? []), ...(body.disclosed?.findings ?? [])].flatMap((x) => x.evidence_ids ?? []);
  add("evidence_references", refs.every((id) => evIds.has(id)) ? "PASS" : "FAIL", "every cited evidence ID is disclosed");
  if (!parentPack) {
    add("parent_binding", "NOT_CHECKED", "no parent pack supplied; the disclosure is not compared with an original pack");
  } else {
    // Recompute the parent's body hash: a changed parent must fail even if its old signature block is kept.
    const recomputed = packBodyHash(parentPack);
    const parentOk = recomputed === parentPack.signature?.body_sha256 && recomputed === body.parent?.body_sha256;
    const recs = new Map((parentPack.evidence ?? []).map((e) => [e.id, e]));
    const matches = (body.disclosed?.evidence ?? []).every((d) => {
      const p = recs.get(d.id);
      return p && Object.keys(d).every((k) => JSON.stringify(d[k]) === JSON.stringify(p[k]));
    });
    add("parent_binding", parentOk && matches ? "PASS" : "FAIL", parentOk ? (matches ? "disclosed records match the parent pack" : "a disclosed record differs from the parent pack") : "the parent pack hash does not match the disclosure");
  }
  const failed = checks.filter((c) => c.status === "FAIL").map((c) => c.name);
  return { ok: failed.length === 0, checks, failed };
}

export const LIMITATIONS = Object.freeze([
  "Records a human acceptance within the listed criteria only.",
  "Not a formal security audit, a certification, or proof that the software is complete or secure.",
  "Automated checks read public files and commit statuses at the pinned commit. They do not run the code.",
  "Manual statements were confirmed by the reviewer, not by the tool.",
  "Any payment status is for Testnet only and carries no monetary value.",
]);

/** Certificate body. Caller must already have checked that the decision is an accepted human decision. */
export function certificateBody({ review, decision, checks, criteria, packBodySha256, revision, provenance = null }) {
  if (decision?.outcome !== "accepted") throw new ZecError("not_accepted", "a certificate is issued only for an accepted human decision");
  const titles = Object.fromEntries((criteria.items ?? []).map((c) => [c.id, c.title]));
  return {
    format: CERTIFICATE_FORMAT,
    format_version: DOC_FORMAT_VERSION,
    project: review.repo,
    commit_sha: review.commit_sha,
    revision: revision,
    criteria_version: review.criteria_version,
    scope: {
      automated: checks.map((c) => ({ criterion_id: c.criterion_id, title: titles[c.criterion_id] ?? "", outcome: c.outcome })),
      manual_statements: criteria.manual_criteria ?? [],
      statement: "Accepted by the named reviewer for the criteria listed above, at the commit above. The acceptance covers this scope only.",
    },
    decision: { outcome: decision.outcome, reviewer: decision.reviewer, is_override: decision.is_override === true, justification: decision.justification ?? null, decided_at: decision.created_at },
    evidence_pack: { body_sha256: packBodySha256 },
    limitations: [...LIMITATIONS],
    // UAT-022: stated inside the signed body, so a FIXTURE certificate cannot be presented as live. Absent on older certificates.
    ...(provenance ? { provenance } : {}),
  };
}

export function verifyCertificate(doc, { publicKey, keyId, packBodySha256 = null }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const { signature, ...body } = doc ?? {};
  add("format", doc?.format === CERTIFICATE_FORMAT && doc?.format_version === DOC_FORMAT_VERSION ? "PASS" : "FAIL", "certificate format and version");
  const hash = sha256hex(canonicalize(body));
  add("content_integrity", signature?.body_sha256 === hash ? "PASS" : "FAIL", "SHA-256 of the canonical body matches the signed hash");
  let sigOk = false;
  try { sigOk = !!signature && verify(null, Buffer.from(hash, "utf8"), createPublicKey(publicKey), Buffer.from(signature.sig, "base64")); } catch { sigOk = false; }
  add("signature_validity", sigOk ? "PASS" : "FAIL", "Ed25519 signature checks against the supplied public key");
  add("issuer_trust", signature?.key_id === keyId && sigOk ? "PASS" : "FAIL", `signed by the pinned issuer key ${keyId}`);
  add("decision_accepted", body.decision?.outcome === "accepted" ? "PASS" : "FAIL", "the decision recorded in the certificate is an accepted human decision");
  add("limitations_present", Array.isArray(body.limitations) && body.limitations.length === LIMITATIONS.length ? "PASS" : "FAIL", "limitations are part of the signed statement");
  // ZCASH-022: a certificate is an external artifact; key material or confidential metadata makes it fail.
  const certText = canonicalize(body);
  const certForbidden = [...secretFindings(body, certText).keys, ...metadataFindings(body)];
  const certLeak = secretPatternIn(certText);
  add("disclosed_scope", certForbidden.length === 0 && !certLeak ? "PASS" : "FAIL", certForbidden.length ? `a prohibited field is present: ${certForbidden[0]}` : certLeak ? "key-shaped material is present" : "no key material or confidential metadata is present");
  if (body.provenance?.mode) add("provenance_stated", "PASS", `signed statement of provenance: ${String(body.provenance.mode).toUpperCase()}. ${body.provenance.statement ?? ""}`.trim());
  else add("provenance_stated", "NOT_CHECKED", "no signed provenance statement: this certificate predates the field, so its LIVE or FIXTURE origin is not stated");
  if (!packBodySha256) add("pack_binding", "NOT_CHECKED", "no evidence pack supplied; the certificate is not compared with a pack");
  else add("pack_binding", body.evidence_pack?.body_sha256 === packBodySha256 ? "PASS" : "FAIL", "the certificate names this evidence pack");
  const failed = checks.filter((c) => c.status === "FAIL").map((c) => c.name);
  return { ok: failed.length === 0, checks, failed };
}
