// ZCASH-012 Track 2: offline evidence commitment ("prepared seal"). It is NOT an on-chain seal.
// A prepared commitment becomes an on-chain seal only when a real Testnet transaction carrying it is found
// by the watch-only path and verified. This module never claims that by itself.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalize } from "./pack.js";

export const SEAL_PROTOCOL = "zecevidence-seal";
export const SEAL_VERSION = 1;
export const SEAL_DOMAIN = "ZecEvidence/seal/v1";
export const SEAL_STATES = Object.freeze(["UNSEALED", "PREPARED", "SUBMITTED", "CONFIRMED", "VERIFIED"]);

const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

/**
 * Commitment = SHA-256( domain || 0x00 || canonical(document) || salt ).
 * The salt is 32 random bytes; it is stored off-chain with the document and is never published.
 * A bare hash of a sensitive document is never published: without the salt it would be guessable for known documents.
 */
export function prepareSeal(document, { salt = randomBytes(32) } = {}) {
  if (!Buffer.isBuffer(salt) || salt.length !== 32) throw new Error("salt must be 32 random bytes");
  const saltHex = salt.toString("hex");
  const commitment = sha256hex(`${SEAL_DOMAIN}\u0000${canonicalize(document)}\u0000${saltHex}`);
  return {
    protocol: SEAL_PROTOCOL,
    version: SEAL_VERSION,
    domain: SEAL_DOMAIN,
    state: "PREPARED",
    commitment_sha256: commitment,
    // Kept OFF-CHAIN with the document. Never place this salt, or the document, in a memo or a public record.
    off_chain: { salt_hex: saltHex },
    claims: "The holder of this record prepared a commitment to this document at this time. No on-chain confirmation is claimed.",
  };
}

/** Recompute the commitment from the document and the off-chain salt. Constant-time comparison. */
export function checkSeal(seal, document) {
  if (seal?.protocol !== SEAL_PROTOCOL || seal.version !== SEAL_VERSION || seal.domain !== SEAL_DOMAIN) {
    return { ok: false, reason: "unknown protocol, version or domain" };
  }
  if (!/^[0-9a-f]{64}$/.test(seal.off_chain?.salt_hex ?? "")) return { ok: false, reason: "salt missing or malformed" };
  const recomputed = sha256hex(`${SEAL_DOMAIN}\u0000${canonicalize(document)}\u0000${seal.off_chain.salt_hex}`);
  const a = Buffer.from(recomputed, "hex"), b = Buffer.from(seal.commitment_sha256, "hex");
  const same = a.length === b.length && timingSafeEqual(a, b);
  return same ? { ok: true, reason: "the commitment matches the document (offline check; not an on-chain verification)" } : { ok: false, reason: "the document does not match the commitment" };
}

/** A state label is only as strong as the evidence for it. PREPARED is the highest state this module can reach. */
export function sealStateFor({ offlineOk, onChainTxid = null, onChainVerified = false }) {
  if (!offlineOk) return "UNSEALED";
  if (onChainVerified) return "VERIFIED";
  if (onChainTxid) return "SUBMITTED";
  return "PREPARED";
}

/** ZCASH-012 Track 3: a criteria snapshot has its own commitment, so a changed requirement is detectable. */
export function criteriaCommitment(criteria) {
  return sha256hex(`ZecEvidence/criteria/v1\u0000${canonicalize(criteria)}`);
}
