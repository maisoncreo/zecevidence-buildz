// ZCASH-012D Track C: offline verification core for the standalone ZecEvidence verifier.
// Plain JavaScript, no imports, no network. Uses only WebCrypto (SHA-256 and Ed25519).
// The same file is inlined into docs/verifier/zecevidence-verifier.html by scripts/build-verifier.mjs,
// and is imported directly by the Node test suite, so both run the same logic.
//
// Trust rule: a public key found INSIDE a document is never treated as trusted. The caller must supply the
// trusted key (PEM) and key ID from a separate source. A document signed by any other key fails issuer_trust.
//
// Outcomes are reported as separate checks. A PASS on one check says nothing about the others.

export const VERIFIER_VERSION = "1.0.0";
const FORMATS = {
  pack: "zecevidence-pack",
  disclosure: "zecevidence-disclosure",
  certificate: "zecevidence-certificate",
  manifest: "zecevidence-merkle-manifest",
  proof: "zecevidence-merkle-proof",
  seal: "zecevidence-seal",
};
const MERKLE_SCHEME = "zecevidence-merkle-v1";
const LEAF_DOMAIN = "ZecEvidence/merkle/leaf/v1";
const NODE_DOMAIN = "ZecEvidence/merkle/node/v1";
const SEAL_DOMAIN = "ZecEvidence/seal/v1";
const MAX_DOC_BYTES = 512 * 1024;
const MAX_PROOF_LEAVES = 64;
const MAX_LEAVES = 1024;
const MAX_DEPTH = 16;
const SALT = /^[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
// ZCASH-022: three classes, kept apart. Must stay identical to src/evidence/classification.js
// (test/evidence-privacy.test.js compares the lists).
// A. Key material: never allowed in any artifact.
const SECRET_KEYS = ["ufvk", "uivk", "uview", "seed", "seed_phrase", "mnemonic", "spending_key", "viewing_key", "private_key", "age_identity", "api_key", "api_token", "access_token", "auth_token", "password", "secret"];
// B. Confidential operational metadata: allowed only in the internal evidence pack.
const METADATA_KEYS = ["address", "txid", "paid_txid", "zat", "height", "confirmations", "cost_cents_observed", "max_authorization_cents", "provider", "provider_ref", "model_id", "order_id"];
// Same key-shaped patterns as src/ai/reviewer.js SECRET_PATTERNS.
const SECRET_PATTERNS = [/uview[a-z0-9]{10,}/i, /uivk[a-z0-9]{10,}/i, /AGE-SECRET-KEY/, /BEGIN [A-Z ]*PRIVATE KEY/, /\bsk-[A-Za-z0-9]{10,}/];
const DISCLOSURE_FIELDS = {
  review: ["repo", "commit_sha", "criteria_version", "revision_no"],
  checks: ["criterion_id", "outcome", "reason", "evidence_ids"],
  evidence: ["id", "kind", "path", "content_sha256", "source_url", "observed_at", "mode", "excerpt_sha256"],
  findings: ["claim", "severity", "evidence_ids", "limitation"],
  decision: ["outcome", "reviewer", "is_override", "created_at", "justification"],
  payment_status: ["state", "pool", "two_confirmations"],
};

export function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
}

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** Imports an Ed25519 public key from SPKI PEM. Returns null when the text is not a usable key. */
export async function importPublicKey(pem) {
  try {
    const body = String(pem).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    if (!body) return null;
    return await crypto.subtle.importKey("spki", b64ToBytes(body), { name: "Ed25519" }, false, ["verify"]);
  } catch {
    return null;
  }
}

/** Ed25519 signature over the hex body hash (the same bytes the server signs). */
async function signatureValid(key, hashHex, sigB64) {
  if (!key || typeof sigB64 !== "string") return false;
  try {
    return await crypto.subtle.verify({ name: "Ed25519" }, key, b64ToBytes(sigB64), enc.encode(hashHex));
  } catch {
    return false;
  }
}

const result = (checks) => {
  const failed = checks.filter((c) => c.status === "FAIL").map((c) => c.name);
  return { ok: failed.length === 0, checks, failed };
};

/** Shared signature checks. `trusted` = { keyPem, keyId }. Returns the signature block results. */
async function signedBodyChecks(body, signature, trusted, add, label) {
  const hash = await sha256Hex(canonicalize(body));
  add("content_integrity", signature?.body_sha256 === hash ? "PASS" : "FAIL", `the ${label} body matches its signed SHA-256`);
  const key = trusted?.keyPem ? await importPublicKey(trusted.keyPem) : null;
  const sigOk = await signatureValid(key, hash, signature?.sig);
  add("signature_validity", sigOk ? "PASS" : "FAIL", "the Ed25519 signature verifies with the trusted public key");
  const trustedId = !!trusted?.keyId && signature?.key_id === trusted.keyId;
  add("issuer_trust", sigOk && trustedId ? "PASS" : "FAIL", trustedId ? `signed by the key you trust (${trusted.keyId})` : "signed by a key ID you did not choose to trust");
  return sigOk;
}

function keysIn(v, list, out = []) {
  if (v && typeof v === "object") {
    for (const [k, val] of Object.entries(v)) {
      if (list.includes(k)) out.push(k);
      keysIn(val, list, out);
    }
  }
  return out;
}

/** Prohibited for disclosures and certificates: key material and confidential metadata. */
function forbiddenIn(v) {
  return [...new Set([...keysIn(v, SECRET_KEYS), ...keysIn(v, METADATA_KEYS)])];
}

const secretPatternIn = (text) => SECRET_PATTERNS.some((p) => p.test(text));

/** Pack checks. Metadata is reported as classification and never counts as a pass for external sharing. */
function packClassificationChecks(body, add) {
  const text = canonicalize(body);
  const secretKeys = [...new Set(keysIn(body, SECRET_KEYS))];
  add("no_secret_material", secretKeys.length === 0 && !secretPatternIn(text) ? "PASS" : "FAIL", "no key material (seed, viewing or spending key, signing key, API credential) in pack");
  const metadata = [...new Set(keysIn(body, METADATA_KEYS))];
  add("confidential_metadata", "INFO", metadata.length ? `operational metadata is present (${metadata.join(", ")}); permitted only in the internal pack` : "no operational metadata is present");
  add("artifact_policy", "INFO", "internal owner-controlled evidence pack, not a disclosure artifact");
  add("external_sharing", "INFO", metadata.length ? "not suitable: contains operational metadata. Share a selective disclosure, certificate or Merkle proof instead." : "not established: an internal pack is not a disclosure artifact, even without metadata");
}

export async function packBodyHash(pack) {
  const { signature: _s, ...body } = pack;
  return sha256Hex(canonicalize(body));
}

export async function verifyPack(pack, trusted) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  add("format", pack?.format === FORMATS.pack ? "PASS" : "FAIL", "evidence pack format");
  if (pack?.format !== FORMATS.pack || !pack.signature) return result(checks);
  const { signature, ...body } = pack;
  await signedBodyChecks(body, signature, trusted, add, "evidence pack");
  packClassificationChecks(body, add);
  return result(checks);
}

export async function verifyDisclosure(doc, trusted, parentPack = null) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  add("format", doc?.format === FORMATS.disclosure ? "PASS" : "FAIL", "disclosure format");
  if (doc?.format !== FORMATS.disclosure || !doc.signature) return result(checks);
  const { signature, ...body } = doc;
  await signedBodyChecks(body, signature, trusted, add, "disclosure");
  const forbidden = forbiddenIn(body);
  const leak = secretPatternIn(canonicalize(body));
  add("disclosed_scope", forbidden.length === 0 && !leak && !!body.scope ? "PASS" : "FAIL", forbidden.length ? `an excluded field is present: ${forbidden[0]}` : leak ? "key-shaped material is present" : "no excluded field is present");
  const evIds = new Set((body.disclosed?.evidence ?? []).map((e) => e.id));
  const refs = [...(body.disclosed?.checks ?? []), ...(body.disclosed?.findings ?? [])].flatMap((x) => x.evidence_ids ?? []);
  add("evidence_references", refs.every((id) => evIds.has(id)) ? "PASS" : "FAIL", "every cited evidence record is included in the disclosure");
  if (!parentPack) {
    add("parent_binding", "NOT_CHECKED", "no parent pack supplied; the disclosure is not compared with an original pack");
  } else {
    const recomputed = await packBodyHash(parentPack);
    const parentOk = recomputed === parentPack.signature?.body_sha256 && recomputed === body.parent?.body_sha256;
    const recs = new Map((parentPack.evidence ?? []).map((e) => [e.id, e]));
    const matches = (body.disclosed?.evidence ?? []).every((d) => {
      const p = recs.get(d.id);
      return p && Object.keys(d).every((k) => canonicalize(d[k]) === canonicalize(p[k]));
    });
    add("parent_binding", parentOk && matches ? "PASS" : "FAIL", parentOk ? (matches ? "disclosed records match the parent pack" : "a disclosed record differs from the parent pack") : "the parent pack hash does not match this disclosure");
  }
  return result(checks);
}

/** Recomputes a leaf the same way the server does: domain, field id, salt and canonical value. */
async function leafHash(id, saltHex, value) {
  return sha256Hex(`${LEAF_DOMAIN}\u0000${id}\u0000${saltHex}\u0000${canonicalize(value)}`);
}
async function nodeHash(l, r) {
  return sha256Hex(`${NODE_DOMAIN}\u0000${l}\u0000${r}`);
}

/** Field values committed by a pack, keyed by identifier. Mirrors the server's committedFields(). */
export function committedValues(pack) {
  const out = new Map();
  const put = (id, v) => { if (v !== undefined) out.set(id, v); };
  for (const f of DISCLOSURE_FIELDS.review) put(`review/${f}`, pack.review?.[f]);
  for (const c of pack.checks ?? []) for (const f of DISCLOSURE_FIELDS.checks.filter((k) => k !== "criterion_id")) put(`checks/${c.criterion_id}/${f}`, c[f]);
  for (const e of pack.evidence ?? []) for (const f of DISCLOSURE_FIELDS.evidence.filter((k) => k !== "id")) put(`evidence/${e.id}/${f}`, e[f]);
  (pack.findings ?? []).forEach((fd, i) => { for (const f of DISCLOSURE_FIELDS.findings) put(`findings/${i}/${f}`, fd[f]); });
  if (pack.decision) for (const f of DISCLOSURE_FIELDS.decision) put(`decision/${f}`, pack.decision[f]);
  if (pack.payment) {
    put("payment_status/state", pack.payment.state);
    put("payment_status/pool", pack.payment.pool);
    put("payment_status/two_confirmations", (pack.payment.confirmations ?? 0) >= 2);
  }
  return out;
}

export async function verifyMerkleProof(bundle, { manifest, trusted, parentPack = null }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const shapeOk = bundle && typeof bundle === "object" && bundle.format === FORMATS.proof && bundle.scheme === MERKLE_SCHEME
    && Array.isArray(bundle.leaves) && bundle.leaves.length >= 1 && bundle.leaves.length <= MAX_PROOF_LEAVES
    && Number.isInteger(bundle.leaf_count) && bundle.leaf_count >= 1 && bundle.leaf_count <= MAX_LEAVES;
  add("format", shapeOk ? "PASS" : "FAIL", "proof format, scheme and size bounds");
  if (!shapeOk) return result(checks);
  const manifestOk = manifest?.format === FORMATS.manifest && manifest.scheme === MERKLE_SCHEME && !!manifest.signature;
  add("manifest_format", manifestOk ? "PASS" : "FAIL", "commitment manifest format");
  if (!manifestOk) return result(checks);
  const { signature, ...body } = manifest;
  await signedBodyChecks(body, signature, trusted, add, "commitment manifest");
  add("root_binding", bundle.root === manifest.root && bundle.leaf_count === manifest.leaf_count ? "PASS" : "FAIL", "the proof names the root and leaf count in the signed manifest");

  let inclusionOk = true;
  let detail = "every disclosed field reproduces the signed root";
  const ids = new Set();
  for (const leaf of bundle.leaves) {
    if (!leaf || typeof leaf.id !== "string" || !Number.isInteger(leaf.index) || typeof leaf.salt !== "string" || !SALT.test(leaf.salt) || !Array.isArray(leaf.proof)) {
      inclusionOk = false; detail = "a disclosed field is malformed"; break;
    }
    if (ids.has(leaf.id)) { inclusionOk = false; detail = `duplicate field ${leaf.id}`; break; }
    ids.add(leaf.id);
    if (leaf.index < 0 || leaf.index >= bundle.leaf_count || leaf.proof.length > MAX_DEPTH) { inclusionOk = false; detail = "field position or proof length is out of range"; break; }
    if (!leaf.proof.every((s) => s && (s.side === "L" || s.side === "R") && HEX64.test(s.hash ?? ""))) { inclusionOk = false; detail = "a proof step is malformed"; break; }
    let h = await leafHash(leaf.id, leaf.salt, leaf.value);
    let idx = leaf.index;
    let n = bundle.leaf_count;
    let p = 0;
    let ok = true;
    while (n > 1) {
      if (idx % 2 === 0 && idx + 1 < n) {
        const s = leaf.proof[p++];
        if (!s || s.side !== "R") { ok = false; break; }
        h = await nodeHash(h, s.hash);
      } else if (idx % 2 === 1) {
        const s = leaf.proof[p++];
        if (!s || s.side !== "L") { ok = false; break; }
        h = await nodeHash(s.hash, h);
      }
      idx = Math.floor(idx / 2);
      n = Math.ceil(n / 2);
    }
    if (!ok || p !== leaf.proof.length || h !== bundle.root) { inclusionOk = false; detail = `the proof for ${leaf.id} does not reproduce the root`; break; }
  }
  add("inclusion", inclusionOk ? "PASS" : "FAIL", detail);
  // ZCASH-022: a proof may disclose only permitted fields; prohibited ids or values fail.
  const prohibitedIds = bundle.leaves.filter((l) => [...SECRET_KEYS, ...METADATA_KEYS].includes(String(l.id).split("/").pop()) || forbiddenIn(l.value).length > 0).map((l) => l.id);
  add("disclosed_scope", prohibitedIds.length === 0 ? "PASS" : "FAIL", prohibitedIds.length ? `a prohibited field is disclosed: ${prohibitedIds[0]}` : "every disclosed field is a permitted field");

  if (!parentPack) {
    add("parent_binding", "NOT_CHECKED", "no evidence pack supplied; the values are not compared with an original pack");
  } else {
    const recomputed = await packBodyHash(parentPack);
    const parentOk = recomputed === parentPack.signature?.body_sha256 && recomputed === manifest.parent?.body_sha256;
    let valuesOk = parentOk;
    if (parentOk) {
      const expected = committedValues(parentPack);
      valuesOk = bundle.leaves.every((l) => expected.has(l.id) && canonicalize(expected.get(l.id)) === canonicalize(l.value));
    }
    add("parent_binding", valuesOk ? "PASS" : "FAIL", parentOk ? (valuesOk ? "disclosed values match the evidence pack" : "a disclosed value differs from the evidence pack") : "the evidence pack does not match the commitment manifest");
  }
  return result(checks);
}

export async function verifyManifest(manifest, trusted) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const shapeOk = manifest?.format === FORMATS.manifest && manifest.scheme === MERKLE_SCHEME && HEX64.test(manifest.root ?? "") && !!manifest.signature;
  add("manifest_format", shapeOk ? "PASS" : "FAIL", "commitment manifest format and scheme");
  if (!shapeOk) return result(checks);
  const { signature, ...body } = manifest;
  const hash = await sha256Hex(canonicalize(body));
  add("manifest_integrity", signature.body_sha256 === hash ? "PASS" : "FAIL", "the manifest has not been changed since it was signed");
  const key = trusted?.keyPem ? await importPublicKey(trusted.keyPem) : null;
  const sigOk = await signatureValid(key, hash, signature.sig);
  add("manifest_signature", sigOk ? "PASS" : "FAIL", "the Ed25519 signature verifies with the trusted public key");
  const trustedId = !!trusted?.keyId && signature.key_id === trusted.keyId;
  add("issuer_trust", sigOk && trustedId ? "PASS" : "FAIL", trustedId ? `signed by the key you trust (${trusted.keyId})` : "signed by a key ID you did not choose to trust");
  return result(checks);
}

export async function verifyCertificate(doc, trusted, parentPack = null) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  add("format", doc?.format === FORMATS.certificate ? "PASS" : "FAIL", "certificate format");
  if (doc?.format !== FORMATS.certificate || !doc.signature) return result(checks);
  const { signature, ...body } = doc;
  await signedBodyChecks(body, signature, trusted, add, "certificate");
  add("decision_accepted", body.decision?.outcome === "accepted" ? "PASS" : "FAIL", "the certified decision is an accepted human decision");
  add("limitations_present", Array.isArray(body.limitations) && body.limitations.length > 0 ? "PASS" : "FAIL", "limitations are part of the signed statement");
  const certForbidden = forbiddenIn(body);
  const certLeak = secretPatternIn(canonicalize(body));
  add("disclosed_scope", certForbidden.length === 0 && !certLeak ? "PASS" : "FAIL", certForbidden.length ? `a prohibited field is present: ${certForbidden[0]}` : certLeak ? "key-shaped material is present" : "no key material or confidential metadata is present");
  if (body.provenance?.mode) add("provenance_stated", "PASS", `signed statement of provenance: ${String(body.provenance.mode).toUpperCase()}. ${body.provenance.statement ?? ""}`.trim());
  else add("provenance_stated", "NOT_CHECKED", "no signed provenance statement: this certificate predates the field, so its LIVE or FIXTURE origin is not stated");
  if (!parentPack) {
    add("pack_binding", "NOT_CHECKED", "no evidence pack supplied; the certificate is not compared with a pack");
  } else {
    const recomputed = await packBodyHash(parentPack);
    add("pack_binding", recomputed === body.evidence_pack?.body_sha256 && recomputed === parentPack.signature?.body_sha256 ? "PASS" : "FAIL", "the certificate names this evidence pack");
  }
  return result(checks);
}

/** Offline commitment check only. It recomputes the hash; it does not look at any blockchain. */
export async function verifySeal(seal, document) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const shapeOk = seal?.protocol === "zecevidence-seal" && seal.version === 1 && seal.domain === SEAL_DOMAIN && SALT.test(seal.off_chain?.salt_hex ?? "") && HEX64.test(seal.commitment_sha256 ?? "");
  add("format", shapeOk ? "PASS" : "FAIL", "seal protocol, version and domain");
  if (!shapeOk) return result(checks);
  const recomputed = await sha256Hex(`${SEAL_DOMAIN}\u0000${canonicalize(document)}\u0000${seal.off_chain.salt_hex}`);
  add("offline_commitment", recomputed === seal.commitment_sha256 ? "PASS" : "FAIL", "the document and salt reproduce the commitment (offline only)");
  add("on_chain", "NOT_CHECKED", "no blockchain transaction is checked here; this is a locally prepared commitment, not an on-chain seal");
  return result(checks);
}

// ZCASH-015C: Evidence Seal receipt. Browser-side mirror of src/evidence/seal-receipt.js (verifySealEvidence).
// A receipt carries no signature, so it is checked for integrity, binding and consistency only, never for trust.
const RECEIPT_PROTOCOL = "zecevidence-seal-receipt";
const RECEIPT_INDEPENDENT = ["independent-watch-only-memo"];
const RECEIPT_OPERATOR = ["operator-memo-decrypt"];
const RECEIPT_OBSERVATION = ["operator-observation", "manual-wallet-display", "screenshot", "founder-observed-explorer", "public-explorer-observation"];
const RECEIPT_STATES = ["UNSEALED", "PREPARED", "SUBMITTED", "CONFIRMED", "OPERATOR_VERIFIED", "VERIFIED", "FAILED", "REORG_SUSPECTED"];
const RECEIPT_MEMO = "ZES1:";

async function receiptDigestOf(receipt) {
  const { receipt_sha256, ...rest } = receipt;
  return sha256Hex(canonicalize(rest));
}

/** The same state rules as evaluateSeal in src/evidence/seal-receipt.js. Keep the two in step. */
function evaluateReceiptState(e) {
  if (!e.offlineOk) return "UNSEALED";
  if (e.failure) return "FAILED";
  if (e.reorgSuspected) return "REORG_SUSPECTED";
  if (!e.txid) return "PREPARED";
  if (e.network !== "testnet") return "FAILED";
  const recovered = typeof e.memo === "string" && e.memo.startsWith(RECEIPT_MEMO) && /^[0-9a-f]{64}$/.test(e.memo.slice(RECEIPT_MEMO.length)) ? e.memo.slice(RECEIPT_MEMO.length) : null;
  const memoMatches = recovered !== null && recovered === e.commitment;
  if (!memoMatches && e.memo != null) return "FAILED";
  const independent = RECEIPT_INDEPENDENT.includes(e.method);
  if (!Number.isInteger(e.confirmations) || e.confirmations < 1) return "SUBMITTED";
  if (e.confirmations < 2 || !memoMatches || !Number.isInteger(e.height)) return "CONFIRMED";
  if (!independent) return RECEIPT_OPERATOR.includes(e.method) ? "OPERATOR_VERIFIED" : "CONFIRMED";
  return "VERIFIED";
}

/**
 * Checks a seal receipt. Returns the same result shape as the other checks, plus the list of claims that cannot be
 * checked offline. `pack` is the signed pack this receipt should name. `opening` is { document, salt_hex } if supplied.
 */
export async function verifySealReceiptDoc(receipt, { pack = null, opening = null } = {}) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const shapeOk = receipt?.protocol === RECEIPT_PROTOCOL && receipt.version === 1 && HEX64.test(receipt.commitment_sha256 ?? "") && HEX64.test(receipt.bound_to?.pack_sha256 ?? "");
  add("format", shapeOk ? "PASS" : "FAIL", "receipt protocol, version, commitment and pack reference");
  if (!shapeOk) return { ...result(checks), cannot_check_offline: [] };
  const digestOk = (await receiptDigestOf(receipt)) === receipt.receipt_sha256;
  add("receipt_integrity", digestOk ? "PASS" : "FAIL", digestOk ? "the receipt digest matches its contents" : "the receipt was changed after it was written");
  if (!RECEIPT_STATES.includes(receipt.status)) add("status_shape", "FAIL", "unknown status");
  if (receipt.status === "VERIFIED") add("status_shape", "FAIL", "VERIFIED is not reachable in this product: no independent verification path exists");
  if (receipt.status === "OPERATOR_VERIFIED" && receipt.verification?.independent === true) add("status_shape", "FAIL", "OPERATOR_VERIFIED marked independent");
  if (!pack) add("pack_binding", "NOT_CHECKED", "no signed pack supplied");
  else {
    const bound = pack?.signature?.body_sha256 === receipt.bound_to.pack_sha256;
    add("pack_binding", bound ? "PASS" : "FAIL", bound ? "the receipt names this signed pack" : "the receipt names a different pack");
  }
  if (!opening) add("commitment_recomputation", "NOT_CHECKED", "no commitment opening supplied; the salt and document were not provided");
  else {
    const recomputed = await sha256Hex(`${SEAL_DOMAIN}\u0000${canonicalize(opening.document)}\u0000${opening.salt_hex}`);
    const boundOk = !pack || opening.document?.bound_pack_body_sha256 === pack?.signature?.body_sha256;
    const same = recomputed === receipt.commitment_sha256 && boundOk;
    add("commitment_recomputation", same ? "PASS" : "FAIL", same ? "the document and salt reproduce the commitment" : "the document and salt do not reproduce the commitment");
  }
  const expected = RECEIPT_MEMO + receipt.commitment_sha256;
  const observed = receipt.transaction?.memo_observed ?? null;
  if (!receipt.transaction) add("memo_match", "NOT_CHECKED", "no transaction recorded");
  else if (observed === null) add("memo_match", "FAIL", "no memo was recovered or displayed");
  else add("memo_match", observed === expected ? "PASS" : "FAIL", observed === expected ? "the recovered memo equals the expected commitment memo" : "the recovered memo differs from the expected commitment memo");
  const method = receipt.verification?.method ?? null;
  const cls = RECEIPT_INDEPENDENT.includes(method) ? "independent" : RECEIPT_OPERATOR.includes(method) ? "operator-tool" : RECEIPT_OBSERVATION.includes(method) ? "observation" : "none";
  if (cls === "independent" || receipt.verification?.independent === true) add("verification_method", "FAIL", "claims independent verification, which this product does not implement");
  else add("verification_method", cls === "none" ? "FAIL" : "PASS", `method classified as ${cls}`);
  // Authenticity: an unsigned receipt has no signature and no issuer. Reported as not checked, never as a pass.
  add("receipt_signature", "NOT_CHECKED", "the receipt is unsigned, so there is no signature to verify");
  add("issuer_trust", "NOT_CHECKED", "an unsigned receipt has no issuer whose trust could be assessed");
  add("independent_blockchain_verification", "NOT_CHECKED", "no independent cryptographic check of the transaction contents is performed");
  const rebuilt = evaluateReceiptState({ offlineOk: true, txid: receipt.transaction?.txid ?? null, network: receipt.network, height: receipt.transaction?.block_height ?? null, confirmations: receipt.transaction?.confirmations ?? null, memo: observed, commitment: receipt.commitment_sha256, method, reorgSuspected: false, failure: null });
  const consistent = rebuilt === receipt.status;
  add("status_consistency", consistent ? "PASS" : "FAIL", consistent ? `status ${receipt.status} follows from the recorded facts` : `recorded ${receipt.status}, facts give ${rebuilt}`);
  return {
    ...result(checks),
    authenticity: "UNVERIFIED: the receipt is unsigned, so anyone who edits its fields can recompute the digest. Internal consistency is not authenticity.",
    status: receipt.status,
    cannot_check_offline: [
      "The transaction exists on the Zcash Testnet blockchain (observed by a person, not checked offline)",
      "The recipient, amount and memo on chain (observed by a person, not independently verified)",
      "The number of confirmations at this moment",
    ],
  };
}

/** Detects the document type from its format field. */
export function detectType(doc) {
  if (!doc || typeof doc !== "object") return null;
  // Seals identify themselves by `protocol`, every other document by `format`.
  if (doc.protocol === FORMATS.seal) return "seal";
  if (doc.protocol === "zecevidence-seal-receipt") return "seal-receipt";
  for (const [k, v] of Object.entries(FORMATS)) if (doc.format === v) return k;
  return null;
}

export function sizeOk(text) {
  return new TextEncoder().encode(text).length <= MAX_DOC_BYTES;
}

export { FORMATS, DISCLOSURE_FIELDS };
