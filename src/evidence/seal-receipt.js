// ZCASH-015/015C: versioned Evidence Seal receipt and its state rules. Pure functions: no network, no wallet, no keys.
// A receipt reaches VERIFIED only through an independent method. Founder or operator observations never do.
// The verifier-side copy of this logic lives in src/verifier/verifier-core.js (verifySealReceiptDoc). Keep them in step.
import { createHash } from "node:crypto";
import { canonicalize } from "./pack.js";
import { checkSeal } from "./seal.js";

export const RECEIPT_PROTOCOL = "zecevidence-seal-receipt";
export const RECEIPT_VERSION = 1;
export const MEMO_PREFIX = "ZES1:";
export const MIN_CONFIRMATIONS = 2;
export const RECEIPT_STATES = Object.freeze([
  "UNSEALED", "PREPARED", "SUBMITTED", "CONFIRMED", "OPERATOR_VERIFIED", "VERIFIED", "FAILED", "REORG_SUSPECTED",
]);
// Methods that can support VERIFIED. Nothing in this list is reachable from a person's report alone.
export const INDEPENDENT_METHODS = Object.freeze(["independent-watch-only-memo"]);
// The operator decrypted the memo with a tool. Not independent: it rests on the operator's software and records.
export const OPERATOR_METHODS = Object.freeze(["operator-memo-decrypt"]);
// Wallet display, explorer observation, screenshots, and manual reports. They stop at CONFIRMED.
export const OBSERVATION_METHODS = Object.freeze([
  "operator-observation", "manual-wallet-display", "screenshot", "founder-observed-explorer", "public-explorer-observation",
]);

const HEX64 = /^[0-9a-f]{64}$/;

/** Memo = "ZES1:" + 64 lowercase hex characters (69 bytes). It carries only the salted commitment, never the document. */
export function encodeSealMemo(commitmentHex) {
  if (!HEX64.test(commitmentHex ?? "")) throw new Error("commitment must be 64 lowercase hex characters");
  return `${MEMO_PREFIX}${commitmentHex}`;
}

export function decodeSealMemo(memo) {
  if (typeof memo !== "string" || !memo.startsWith(MEMO_PREFIX)) return null;
  const body = memo.slice(MEMO_PREFIX.length);
  return HEX64.test(body) ? body : null;
}

/** Receipt identity: a digest of every field except the digest itself. Any changed field is detectable. */
export function receiptDigest(receipt) {
  const { receipt_sha256, ...rest } = receipt;
  return createHash("sha256").update(canonicalize(rest)).digest("hex");
}

/**
 * Decide the state from supplied facts. Each input is a fact, never a label chosen by the caller.
 *   offlineOk: the commitment matches its signed document (checked locally)
 *   txid, network, height, confirmations: observed values (null if not observed)
 *   memo: memo text recovered or displayed (null if none)
 *   commitment: the commitment the memo must carry
 *   method: how the on-chain facts and memo were obtained
 *   reorgSuspected, failure: as named
 */
export function evaluateSeal(e) {
  const reasons = [];
  if (!e.offlineOk) return { state: "UNSEALED", reasons: ["no offline commitment that matches the document"] };
  if (e.failure) return { state: "FAILED", reasons: [e.failure] };
  if (e.reorgSuspected) return { state: "REORG_SUSPECTED", reasons: ["a block seen earlier no longer matches the chain; re-verify"] };
  if (!e.txid) return { state: "PREPARED", reasons: ["no transaction; the commitment exists only offline"] };

  if (e.network !== "testnet") return { state: "FAILED", reasons: [`network must be testnet, observed ${e.network ?? "unknown"}`] };
  if (!Number.isInteger(e.confirmations)) reasons.push("confirmations not observed");
  if (!Number.isInteger(e.height)) reasons.push("block height not observed");

  const recovered = decodeSealMemo(e.memo);
  const memoMatches = recovered !== null && recovered === e.commitment;
  if (!memoMatches) reasons.push(e.memo == null ? "memo not recovered" : "memo does not carry the expected commitment");

  const independent = INDEPENDENT_METHODS.includes(e.method);
  if (!independent) reasons.push("on-chain facts were not obtained by an independent method");

  if (!memoMatches && e.memo != null) return { state: "FAILED", reasons };
  if (!Number.isInteger(e.confirmations) || e.confirmations < 1) return { state: "SUBMITTED", reasons };
  if (e.confirmations < MIN_CONFIRMATIONS || !memoMatches || !Number.isInteger(e.height)) {
    return { state: "CONFIRMED", reasons: reasons.length ? reasons : [`fewer than ${MIN_CONFIRMATIONS} confirmations`] };
  }
  if (!independent) {
    if (OPERATOR_METHODS.includes(e.method)) {
      return { state: "OPERATOR_VERIFIED", reasons: ["operator decrypted the memo and it matches; confirmations sufficient; NOT independent verification"] };
    }
    return { state: "CONFIRMED", reasons: [...reasons, "observation only; not independent verification"] };
  }
  return { state: "VERIFIED", reasons: ["independent method; memo matches the commitment; network testnet; confirmations sufficient"] };
}

/**
 * Build a versioned receipt. The state is computed here, never supplied by the caller.
 * A "Completed" wallet status is not a confirmation count: it requires an exact integer count, or it is refused.
 */
export function buildSealReceipt({ packSha256, commitment, network, txid = null, height = null, confirmations = null,
  memo = null, method = null, verifiedAt = null, offlineOk = true, reorgSuspected = false, failure = null,
  walletStatus = null, observations = null, provenance = null }) {
  if (!HEX64.test(packSha256 ?? "")) throw new Error("packSha256 must be 64 lowercase hex characters");
  if (!HEX64.test(commitment ?? "")) throw new Error("commitment must be 64 lowercase hex characters");
  if (txid !== null && !HEX64.test(txid)) throw new Error("txid must be 64 lowercase hex characters");
  if (walletStatus && /^completed$/i.test(walletStatus) && !Number.isInteger(confirmations)) {
    throw new Error("a Completed wallet status is not a confirmation count: an exact integer count is required");
  }
  const ev = evaluateSeal({ offlineOk, txid, network, height, confirmations, memo, commitment, method, reorgSuspected, failure });
  const receipt = {
    protocol: RECEIPT_PROTOCOL,
    version: RECEIPT_VERSION,
    bound_to: { pack_sha256: packSha256, commitment_domain: "ZecEvidence/seal/v1" },
    commitment_sha256: commitment,
    network: network ?? null,
    transaction: txid === null ? null : {
      txid, block_height: height, confirmations,
      memo_expected: encodeSealMemo(commitment),
      memo_observed: memo,
    },
    wallet_status: walletStatus,
    observations: observations ?? null,
    provenance: provenance ?? null,
    verification: { method, verified_at: verifiedAt, independent: INDEPENDENT_METHODS.includes(method) },
    status: ev.state,
    status_reasons: ev.reasons,
    trust_assumptions: [
      "The commitment binds to the signed pack only when bound_to.pack_sha256 equals the pack's body hash.",
      "A TXID does not prove the memo contents. The memo must be recovered and compared.",
      "Wallet and explorer observations are made by a person. They are not independent network verification.",
      "A Testnet result says nothing about Mainnet or about the value of the work reviewed.",
    ],
    claims_not_made: [
      "no independent cryptographic verification of the shielded transaction contents",
      "no zero-knowledge proof of the document",
      "no proof of sender identity or spending authority",
      "no legal agreement between parties",
    ],
  };
  receipt.receipt_sha256 = receiptDigest(receipt);
  return receipt;
}

/** Re-derive what can be re-derived from the receipt fields and check the digest. Returns { ok, reasons }. */
export function checkSealReceipt(receipt) {
  if (receipt?.protocol !== RECEIPT_PROTOCOL || receipt.version !== RECEIPT_VERSION) return { ok: false, reasons: ["unknown receipt protocol or version"] };
  if (receiptDigest(receipt) !== receipt.receipt_sha256) return { ok: false, reasons: ["receipt digest does not match its contents"] };
  if (!RECEIPT_STATES.includes(receipt.status)) return { ok: false, reasons: ["unknown status"] };
  if (receipt.verification?.independent === true || receipt.status === "VERIFIED") {
    // ZCASH-016: an unsigned receipt can be edited and its digest recomputed, so a claimed independent method
    // is unsupported here. No independent verification path exists in this product.
    return { ok: false, reasons: ["claims independent verification, which this product does not implement"] };
  }
  if (receipt.status === "OPERATOR_VERIFIED" && receipt.verification?.independent === true) {
    return { ok: false, reasons: ["OPERATOR_VERIFIED must not be marked independent"] };
  }
  return { ok: true, reasons: [] };
}

/**
 * Evidence checks for a receipt against a signed pack (and optional commitment opening). Each check is separate.
 *   pack: the signed evidence pack object (or null)
 *   opening: { document, salt_hex } (or null). Supplying it discloses the document and salt to the verifier.
 */
export function verifySealEvidence(receipt, { pack = null, opening = null } = {}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const integrity = checkSealReceipt(receipt);
  add("receipt_integrity", integrity.ok, integrity.ok ? "digest and status shape are consistent" : integrity.reasons.join("; "));

  if (!pack) add("pack_binding", null, "not checked: no pack supplied");
  else {
    const bound = pack?.signature?.body_sha256 === receipt.bound_to?.pack_sha256;
    add("pack_binding", bound, bound ? "the receipt names this pack's body hash" : "the receipt names a different pack");
  }

  if (!opening) add("commitment_recomputation", null, "not checked: no commitment opening supplied");
  else {
    const c = checkSeal({ protocol: "zecevidence-seal", version: 1, domain: "ZecEvidence/seal/v1", commitment_sha256: receipt.commitment_sha256, off_chain: { salt_hex: opening.salt_hex } }, opening.document);
    const boundDoc = pack ? opening.document?.bound_pack_body_sha256 === pack.signature?.body_sha256 : null;
    add("commitment_recomputation", c.ok && (boundDoc !== false), c.ok ? "the document and salt reproduce the commitment" : "the document and salt do not reproduce the commitment");
  }

  const expectedMemo = encodeSealMemo(receipt.commitment_sha256);
  const observed = receipt.transaction?.memo_observed ?? null;
  if (!receipt.transaction) add("memo_match", null, "no transaction recorded");
  else if (observed === null) add("memo_match", false, "no memo was recovered or displayed");
  else add("memo_match", observed === expectedMemo, observed === expectedMemo ? "the recovered memo equals the expected commitment memo" : "the recovered memo differs from the expected commitment memo");

  const method = receipt.verification?.method ?? null;
  const cls = INDEPENDENT_METHODS.includes(method) ? "independent"
    : OPERATOR_METHODS.includes(method) ? "operator-tool"
    : OBSERVATION_METHODS.includes(method) ? "observation" : "none";
  if (cls === "independent" || receipt.verification?.independent === true) {
    add("verification_method", false, "claims independent verification, which this product does not implement");
  } else {
    add("verification_method", cls !== "none", `method classified as ${cls}`);
  }
  // Authenticity is not established by any check here: the receipt is unsigned. These are reported as not checked.
  add("receipt_signature", null, "not checked: the receipt is unsigned, so there is no signature to verify");
  add("issuer_trust", null, "not checked: an unsigned receipt has no issuer whose trust could be assessed");
  add("independent_blockchain_verification", null, "not performed: no independent cryptographic check of the transaction contents");

  let rebuiltStatus = null, rebuildError = null;
  try {
    rebuiltStatus = buildSealReceipt({
      packSha256: receipt.bound_to?.pack_sha256, commitment: receipt.commitment_sha256, network: receipt.network,
      txid: receipt.transaction?.txid ?? null, height: receipt.transaction?.block_height ?? null,
      confirmations: receipt.transaction?.confirmations ?? null, memo: observed, method,
      verifiedAt: receipt.verification?.verified_at ?? null, walletStatus: receipt.wallet_status ?? null,
      observations: receipt.observations ?? null, provenance: receipt.provenance ?? null,
    }).status;
  } catch (err) { rebuildError = err.message; }
  const consistent = rebuiltStatus !== null && rebuiltStatus === receipt.status;
  add("status_consistency", consistent, rebuildError ? `facts refused: ${rebuildError}` : consistent ? `status ${receipt.status} follows from the recorded facts` : `recorded ${receipt.status}, facts give ${rebuiltStatus}`);

  const cannotCheckOffline = [
    "The transaction exists on the Zcash Testnet blockchain (observed, not checked offline)",
    "The recipient, amount and memo on chain (observed by a person, not independently verified)",
    "The number of confirmations at this moment",
  ];
  return {
    // ok means: internally consistent and every performed check passed. It does NOT mean the receipt is authentic.
    ok: checks.every((c) => c.ok !== false) && integrity.ok,
    checks, status: receipt.status, cannot_check_offline: cannotCheckOffline,
    authenticity: "UNVERIFIED: the receipt is unsigned, so anyone who edits its fields can recompute the digest. Internal consistency is not authenticity.",
  };
}
