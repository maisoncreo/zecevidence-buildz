import { prohibitedFieldId, keysIn, SECRET_KEYS, METADATA_KEYS } from "./classification.js";
// ZCASH-012D Track B: versioned salted Merkle commitment over the fields of a signed evidence pack.
//
// Scheme "zecevidence-merkle-v1":
//   leaf  = SHA-256( "ZecEvidence/merkle/leaf/v1" 0x00 field_id 0x00 salt_hex 0x00 canonical_value_json )
//   node  = SHA-256( "ZecEvidence/merkle/node/v1" 0x00 left_hex 0x00 right_hex )
//   Leaves are ordered by field_id. A level with an odd count promotes its last node unchanged.
//   The verifier derives the expected side sequence from (leaf_index, leaf_count), so a reordered or
//   padded proof fails. Each leaf has its own 256-bit random salt, so unsalted guesses of hidden values fail.
//
// The commitment manifest is signed by the ISSUER key (not the pack key). It does NOT contain salts or hidden values.
// Salts and values are kept in a private witness file on the holder side; proof bundles carry only the disclosed leaves.
//
// Limits: this is selective disclosure of named fields. It is not zero-knowledge, not unlinkable, and it does not prove
// anything about fields that were not committed. A manifest for an existing pack is created AFTER that pack was signed;
// the `retroactive` flag records this and the pack itself is never changed.
import { createHash, randomBytes, sign, verify, createPublicKey } from "node:crypto";
import { ZecError } from "../errors/zecError.js";
import { canonicalize } from "./pack.js";
import { FIELDS, packBodyHash } from "./disclosure.js";

export const MERKLE_SCHEME = "zecevidence-merkle-v1";
export const MANIFEST_FORMAT = "zecevidence-merkle-manifest";
export const PROOF_FORMAT = "zecevidence-merkle-proof";
export const MERKLE_FORMAT_VERSION = 1;
const LEAF_DOMAIN = "ZecEvidence/merkle/leaf/v1";
const NODE_DOMAIN = "ZecEvidence/merkle/node/v1";
export const MAX_LEAVES = 1024;
export const MAX_PROOF_LEAVES = 64;
export const MAX_PROOF_DEPTH = 16;
export const MAX_BUNDLE_BYTES = 512 * 1024;
const SALT_HEX = /^[0-9a-f]{64}$/;
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const bad = (code, msg) => new ZecError(code, msg);

function toPublicKey(k) {
  return typeof k === "string" ? createPublicKey(k) : k;
}

function leafHash(id, saltHex, valueJson) {
  return sha256hex(`${LEAF_DOMAIN}\0${id}\0${saltHex}\0${valueJson}`);
}
function nodeHash(left, right) {
  return sha256hex(`${NODE_DOMAIN}\0${left}\0${right}`);
}

/**
 * Deterministic list of committed fields from a signed pack. Only allowlisted fields are committed, so payment
 * addresses, TXIDs, amounts, costs and provider data never enter the tree.
 * Returns [{id, value}] sorted by id. Throws on duplicate identifiers.
 */
export function committedFields(pack) {
  const out = [];
  const push = (id, value) => {
    if (value === undefined) return;
    if (id.includes("\0")) throw bad("invalid_field_id", "field identifier contains a control byte");
    out.push({ id, value });
  };
  for (const f of FIELDS.review) push(`review/${f}`, pack.review?.[f]);
  for (const c of pack.checks ?? []) {
    if (typeof c.criterion_id !== "string") throw bad("invalid_pack", "check without criterion_id");
    for (const f of FIELDS.checks.filter((k) => k !== "criterion_id")) push(`checks/${c.criterion_id}/${f}`, c[f]);
  }
  for (const e of pack.evidence ?? []) {
    if (typeof e.id !== "string") throw bad("invalid_pack", "evidence record without id");
    for (const f of FIELDS.evidence.filter((k) => k !== "id")) push(`evidence/${e.id}/${f}`, e[f]);
  }
  (pack.findings ?? []).forEach((fd, i) => { for (const f of FIELDS.findings) push(`findings/${i}/${f}`, fd[f]); });
  if (pack.decision) for (const f of FIELDS.decision) push(`decision/${f}`, pack.decision[f]);
  if (pack.payment) {
    push("payment_status/state", pack.payment.state);
    push("payment_status/pool", pack.payment.pool);
    push("payment_status/two_confirmations", (pack.payment.confirmations ?? 0) >= 2);
  }
  const ids = new Set();
  for (const { id } of out) {
    if (ids.has(id)) throw bad("duplicate_field_id", `duplicate field identifier ${id}`);
    ids.add(id);
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (out.length === 0) throw bad("invalid_pack", "nothing to commit");
  if (out.length > MAX_LEAVES) throw bad("too_many_leaves", `at most ${MAX_LEAVES} leaves`);
  return out;
}

/** Builds the full tree. Returns {root, leaves:[{id, value, salt, hash, index}], levels}. */
function buildTree(leafInputs) {
  const leaves = leafInputs.map((l, index) => {
    const valueJson = canonicalize(l.value);
    return { id: l.id, value: l.value, valueJson, salt: l.salt, hash: leafHash(l.id, l.salt, valueJson), index };
  });
  const levels = [leaves.map((l) => l.hash)];
  while (levels[levels.length - 1].length > 1) {
    const cur = levels[levels.length - 1];
    const next = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? nodeHash(cur[i], cur[i + 1]) : cur[i]);
    levels.push(next);
  }
  return { root: levels[levels.length - 1][0], leaves, levels };
}

function proofFor(tree, index) {
  const steps = [];
  let idx = index;
  for (let d = 0; d < tree.levels.length - 1; d++) {
    const level = tree.levels[d];
    if (idx % 2 === 0 && idx + 1 < level.length) steps.push({ side: "R", hash: level[idx + 1] });
    else if (idx % 2 === 1) steps.push({ side: "L", hash: level[idx - 1] });
    idx = Math.floor(idx / 2);
  }
  return steps;
}

function signManifest(body, { privateKey, keyId }) {
  const bodyHash = sha256hex(canonicalize(body));
  const sig = sign(null, Buffer.from(bodyHash, "utf8"), privateKey).toString("base64");
  return { ...body, signature: { alg: "Ed25519", key_id: keyId, body_sha256: bodyHash, sig } };
}

/**
 * Creates a signed commitment manifest and the private witness for one signed pack.
 * `retroactive` is true when the pack was signed before this commitment was made.
 */
export function createCommitment(pack, { privateKey, keyId, createdAt = new Date().toISOString(), saltFn = () => randomBytes(32).toString("hex") }) {
  if (!pack?.signature?.body_sha256) throw bad("pack_required", "a signed evidence pack is required");
  if (packBodyHash(pack) !== pack.signature.body_sha256) throw bad("pack_invalid", "the pack body does not match its signed hash");
  const fields = committedFields(pack);
  const salted = fields.map((f) => {
    const salt = saltFn();
    if (!SALT_HEX.test(salt)) throw bad("invalid_salt", "salt must be 32 random bytes in hex");
    return { ...f, salt };
  });
  const tree = buildTree(salted);
  const body = {
    format: MANIFEST_FORMAT,
    format_version: MERKLE_FORMAT_VERSION,
    scheme: MERKLE_SCHEME,
    hash: "sha256",
    domains: { leaf: LEAF_DOMAIN, node: NODE_DOMAIN },
    parent: { format: pack.format, body_sha256: pack.signature.body_sha256, mode: pack.mode, repo: pack.review.repo, commit_sha: pack.review.commit_sha },
    created_at: createdAt,
    retroactive: true,
    leaf_count: tree.leaves.length,
    root: tree.root,
    statement: "Commits to the named fields of one signed evidence pack, issued after that pack was signed. The pack was not produced with this commitment. Hidden field values and salts are not included. This is not a zero-knowledge proof.",
  };
  const manifest = signManifest(body, { privateKey, keyId });
  const witness = {
    format: "zecevidence-merkle-witness",
    format_version: MERKLE_FORMAT_VERSION,
    root: tree.root,
    private: true,
    leaves: tree.leaves.map((l) => ({ id: l.id, index: l.index, salt: l.salt, value: l.value, hash: l.hash })),
  };
  return { manifest, witness, tree };
}

/** Builds a proof bundle for the requested field identifiers. Only these leaves' values and salts are included. */
export function proveFields(witness, ids) {
  if (!witness?.leaves) throw bad("witness_required", "a witness is required");
  if (!Array.isArray(ids) || ids.length === 0) throw bad("fields_required", "choose at least one field");
  if (ids.length > MAX_PROOF_LEAVES) throw bad("too_many_fields", `at most ${MAX_PROOF_LEAVES} fields per proof`);
  const unique = [...new Set(ids)];
  if (unique.length !== ids.length) throw bad("duplicate_field_id", "duplicate field identifier in the request");
  // Rebuild the tree from the witness so the proofs come from the committed data, not from stored hashes.
  const inputs = witness.leaves.map((l) => ({ id: l.id, value: l.value, salt: l.salt }));
  const tree = buildTree(inputs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  if (tree.root !== witness.root) throw bad("witness_invalid", "the witness does not reproduce its root");
  const leaves = unique.map((id) => {
    const leaf = tree.leaves.find((l) => l.id === id);
    if (!leaf) throw bad("field_not_committed", `field ${id} is not in this commitment`);
    return { id: leaf.id, index: leaf.index, salt: leaf.salt, value: leaf.value, proof: proofFor(tree, leaf.index) };
  });
  return { format: PROOF_FORMAT, format_version: MERKLE_FORMAT_VERSION, scheme: MERKLE_SCHEME, root: tree.root, leaf_count: tree.leaves.length, leaves };
}

/**
 * Verifies a proof bundle against a signed manifest. Each check returns PASS, FAIL or NOT_CHECKED, reported separately.
 * @param parentPack optional signed pack; when given, disclosed values must equal the pack's values.
 */
export function verifyProof(bundle, { manifest, publicKey, keyId, parentPack = null }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const size = Buffer.byteLength(JSON.stringify(bundle ?? null), "utf8");
  if (size > MAX_BUNDLE_BYTES) {
    add("format", "FAIL", "the proof document is larger than the allowed size");
    return { ok: false, checks, failed: ["format"] };
  }
  const wellFormed = bundle && typeof bundle === "object" && bundle.format === PROOF_FORMAT && bundle.format_version === MERKLE_FORMAT_VERSION
    && bundle.scheme === MERKLE_SCHEME && Array.isArray(bundle.leaves) && bundle.leaves.length >= 1 && bundle.leaves.length <= MAX_PROOF_LEAVES
    && Number.isInteger(bundle.leaf_count) && bundle.leaf_count >= 1 && bundle.leaf_count <= MAX_LEAVES;
  add("format", wellFormed ? "PASS" : "FAIL", "proof format, version, scheme and bounds");
  if (!wellFormed) return { ok: false, checks, failed: ["format"] };

  // Manifest: integrity, signature and issuer trust (the manifest is trusted only through the pinned key).
  const { signature, ...body } = manifest ?? {};
  const hash = sha256hex(canonicalize(body));
  const manifestOk = manifest?.format === MANIFEST_FORMAT && manifest?.scheme === MERKLE_SCHEME && manifest?.format_version === MERKLE_FORMAT_VERSION;
  add("manifest_format", manifestOk ? "PASS" : "FAIL", "manifest format and scheme");
  add("manifest_integrity", signature?.body_sha256 === hash ? "PASS" : "FAIL", "SHA-256 of the manifest body matches the signed hash");
  let sigOk = false;
  try { sigOk = !!signature && verify(null, Buffer.from(hash, "utf8"), toPublicKey(publicKey), Buffer.from(signature.sig, "base64")); } catch { sigOk = false; }
  add("manifest_signature", sigOk ? "PASS" : "FAIL", "Ed25519 signature on the manifest checks against the supplied public key");
  add("issuer_trust", signature?.key_id === keyId && sigOk ? "PASS" : "FAIL", `manifest signed by the pinned issuer key ${keyId}`);

  add("root_binding", bundle.root === manifest?.root && bundle.leaf_count === manifest?.leaf_count ? "PASS" : "FAIL", "proof root and leaf count match the signed manifest");

  // Inclusion: recompute each disclosed leaf and walk its proof with the side sequence implied by its index.
  const ids = new Set();
  let inclusionOk = true;
  let detail = "every disclosed field reproduces the signed root";
  for (const leaf of bundle.leaves) {
    if (!leaf || typeof leaf !== "object" || typeof leaf.id !== "string" || !Number.isInteger(leaf.index) || typeof leaf.salt !== "string" || !SALT_HEX.test(leaf.salt) || !Array.isArray(leaf.proof)) {
      inclusionOk = false; detail = "a disclosed leaf is malformed"; break;
    }
    if (ids.has(leaf.id)) { inclusionOk = false; detail = `duplicate field ${leaf.id}`; break; }
    ids.add(leaf.id);
    if (leaf.index < 0 || leaf.index >= bundle.leaf_count || leaf.proof.length > MAX_PROOF_DEPTH) { inclusionOk = false; detail = "leaf index or proof length out of range"; break; }
    if (!leaf.proof.every((s) => s && (s.side === "L" || s.side === "R") && typeof s.hash === "string" && /^[0-9a-f]{64}$/.test(s.hash))) { inclusionOk = false; detail = "a proof step is malformed"; break; }
    const valueJson = canonicalize(leaf.value);
    let h = leafHash(leaf.id, leaf.salt, valueJson);
    let idx = leaf.index;
    let n = bundle.leaf_count;
    let p = 0;
    let ok = true;
    while (n > 1) {
      if (idx % 2 === 0 && idx + 1 < n) {
        const s = leaf.proof[p++];
        if (!s || s.side !== "R") { ok = false; break; }
        h = nodeHash(h, s.hash);
      } else if (idx % 2 === 1) {
        const s = leaf.proof[p++];
        if (!s || s.side !== "L") { ok = false; break; }
        h = nodeHash(s.hash, h);
      } // else: promoted node, no step
      idx = Math.floor(idx / 2);
      n = Math.ceil(n / 2);
    }
    if (!ok || p !== leaf.proof.length || h !== bundle.root) { inclusionOk = false; detail = `inclusion does not reproduce the root for ${leaf.id}`; break; }
  }
  add("inclusion", inclusionOk ? "PASS" : "FAIL", detail);
  // ZCASH-022: a proof may disclose only committed, non-prohibited fields. Key material and confidential metadata
  // are refused here even if a crafted manifest were to commit them.
  const prohibited = bundle.leaves.filter((l) => prohibitedFieldId(l.id) || keysIn(l.value, [...SECRET_KEYS, ...METADATA_KEYS]).length > 0).map((l) => l.id);
  add("disclosed_scope", prohibited.length === 0 ? "PASS" : "FAIL", prohibited.length ? `a prohibited field is disclosed: ${prohibited[0]}` : "every disclosed field is a permitted, committed field");

  if (!parentPack) {
    add("parent_binding", "NOT_CHECKED", "no parent pack supplied; the values are not compared with an original pack");
  } else {
    const recomputed = packBodyHash(parentPack);
    const parentOk = recomputed === parentPack.signature?.body_sha256 && recomputed === manifest?.parent?.body_sha256;
    let valuesOk = parentOk;
    if (parentOk) {
      const expected = new Map(committedFields(parentPack).map((f) => [f.id, canonicalize(f.value)]));
      valuesOk = bundle.leaves.every((l) => expected.get(l.id) === canonicalize(l.value));
    }
    add("parent_binding", valuesOk ? "PASS" : "FAIL", parentOk ? (valuesOk ? "disclosed values match the parent pack" : "a disclosed value differs from the parent pack") : "the parent pack hash does not match the manifest");
  }
  const failed = checks.filter((c) => c.status === "FAIL").map((c) => c.name);
  return { ok: failed.length === 0, checks, failed, disclosed: bundle.leaves.map((l) => l.id) };
}
