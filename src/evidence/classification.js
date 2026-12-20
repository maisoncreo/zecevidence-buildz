// ZCASH-022: artifact privacy classification. Three separate categories, deliberately not merged:
//  A. SECRET_KEYS / SECRET_PATTERNS: key material. Must never appear in any exported artifact.
//  B. METADATA_KEYS: confidential operational metadata (payment and inference records). Allowed only in the
//     internal Evidence Pack. Disclosures, certificates and Merkle proofs must not contain it.
//  C. Permitted disclosure fields are defined per artifact (see disclosure.js DISCLOSURE_FIELDS and merkle.js committedFields).
// The browser verifier (src/verifier/verifier-core.js) keeps a copy of these lists; test/evidence-privacy.test.js
// asserts that the two copies stay identical.
import { SECRET_PATTERNS } from "../ai/reviewer.js";

export const SECRET_KEYS = Object.freeze([
  "ufvk", "uivk", "uview", "seed", "seed_phrase", "mnemonic", "spending_key", "viewing_key",
  "private_key", "age_identity", "api_key", "api_token", "access_token", "auth_token", "password", "secret",
]);

export const METADATA_KEYS = Object.freeze([
  "address", "txid", "paid_txid", "zat", "height", "confirmations",
  "cost_cents_observed", "max_authorization_cents", "provider", "provider_ref", "model_id", "order_id",
]);

/** Object keys (at any depth) whose names appear in the list. */
export function keysIn(value, list, out = []) {
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (list.includes(k)) out.push(k);
      keysIn(v, list, out);
    }
  }
  return out;
}

/** True when the canonical text contains key-shaped material (the existing SECRET_PATTERNS, unchanged). */
export function secretPatternIn(text) {
  return SECRET_PATTERNS.some((p) => p.test(text));
}

/** Secret findings: forbidden key names and secret-shaped strings. Any finding fails the artifact. */
export function secretFindings(body, text) {
  return { keys: [...new Set(keysIn(body, SECRET_KEYS))], pattern: secretPatternIn(text) };
}

/** Metadata findings: confidential operational fields. Allowed in the internal pack, never in disclosures. */
export function metadataFindings(body) {
  return [...new Set(keysIn(body, METADATA_KEYS))];
}

/** Field identifiers such as "payment_status/state" are prohibited when their last segment is a prohibited key. */
export function prohibitedFieldId(id) {
  const last = String(id).split("/").pop();
  return SECRET_KEYS.includes(last) || METADATA_KEYS.includes(last);
}

/** Describes what an internal pack is and is not, in plain words. Used by the server and the browser verifier. */
export function packClassification(metadataKeys) {
  const present = metadataKeys.length > 0;
  return {
    artifact: "internal_evidence_pack",
    audience: "owner only",
    metadata_present: present,
    metadata_fields: metadataKeys,
    external_sharing: present
      ? "not suitable: contains operational metadata. Share a selective disclosure, a certificate or a Merkle proof instead."
      : "not established: an internal pack is not a disclosure artifact, even when it contains no metadata.",
  };
}
