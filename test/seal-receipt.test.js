// ZCASH-015: Evidence Seal receipt rules. Synthetic values only. No network, no wallet, no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  encodeSealMemo, decodeSealMemo, buildSealReceipt, checkSealReceipt, evaluateSeal, MEMO_PREFIX,
  receiptDigest, verifySealEvidence,
} from "../src/evidence/seal-receipt.js";

const h = (s) => createHash("sha256").update(s).digest("hex");
const PACK = h("synthetic pack");
const COMMIT = h("synthetic commitment");
const TXID = h("synthetic txid");
const base = {
  packSha256: PACK, commitment: COMMIT, network: "testnet", txid: TXID, height: 100, confirmations: 3,
  memo: encodeSealMemo(COMMIT), method: "independent-watch-only-memo", verifiedAt: "2026-12-20T00:00:00Z",
};

test("R-1 the state machine still builds VERIFIED for a complete independent check, but the product refuses to accept such a receipt", () => {
  // ZCASH-016: this product has no independent verification path, so a receipt claiming one is rejected as a whole.
  const r = buildSealReceipt(base);
  assert.equal(r.status, "VERIFIED");
  assert.equal(r.verification.independent, true);
  assert.equal(checkSealReceipt(r).ok, false);
  assert.match(checkSealReceipt(r).reasons.join(" "), /does not implement/);
});

test("R-18 a forged receipt that edits observations and recomputes the digest cannot pass as VERIFIED", () => {
  const forged = buildSealReceipt({ ...base, method: "operator-observation", memo: null });
  forged.verification.method = "independent-watch-only-memo";
  forged.verification.independent = true;
  forged.status = "VERIFIED";
  forged.receipt_sha256 = receiptDigest(forged);
  assert.equal(checkSealReceipt(forged).ok, false, "digest recomputation is not authenticity");
  assert.equal(verifySealEvidence(forged, {}).ok, false);
});

test("R-19 the verification result never claims authenticity for an unsigned receipt", () => {
  const r = verifySealEvidence(buildSealReceipt(base), {});
  assert.match(r.authenticity, /UNVERIFIED/);
  for (const name of ["receipt_signature", "issuer_trust", "independent_blockchain_verification"]) {
    const c = r.checks.find((x) => x.name === name);
    assert.ok(c, name);
    assert.equal(c.ok, null, `${name} must be reported as not checked, not as a pass`);
  }
});

test("R-2 a TXID alone is not VERIFIED, and neither is an operator observation with the same facts", () => {
  assert.equal(buildSealReceipt({ ...base, memo: null }).status, "CONFIRMED");
  assert.notEqual(buildSealReceipt({ ...base, memo: null }).status, "VERIFIED");
  const obs = buildSealReceipt({ ...base, method: "operator-observation" });
  assert.equal(obs.status, "CONFIRMED", "an operator observation stops at CONFIRMED");
  assert.equal(obs.verification.independent, false);
  assert.equal(buildSealReceipt({ ...base, method: "screenshot" }).status, "CONFIRMED");
});

test("R-3 a transaction with zero confirmations is SUBMITTED; one confirmation is CONFIRMED, never VERIFIED", () => {
  assert.equal(buildSealReceipt({ ...base, confirmations: 1 }).status, "CONFIRMED");
  assert.notEqual(buildSealReceipt({ ...base, confirmations: 1 }).status, "VERIFIED");
  assert.equal(buildSealReceipt({ ...base, confirmations: 0 }).status, "SUBMITTED");
  assert.equal(buildSealReceipt({ ...base, confirmations: null, height: null }).status, "SUBMITTED");
});

test("R-4 a memo carrying a different commitment fails", () => {
  const wrong = buildSealReceipt({ ...base, memo: encodeSealMemo(h("other")) });
  assert.equal(wrong.status, "FAILED");
  assert.match(wrong.status_reasons.join(" "), /does not carry the expected commitment/);
});

test("R-5 a transaction on Mainnet, or with unknown network, fails and is never VERIFIED", () => {
  assert.equal(buildSealReceipt({ ...base, network: "mainnet" }).status, "FAILED");
  assert.equal(buildSealReceipt({ ...base, network: null }).status, "FAILED");
});

test("R-6 no offline commitment matching the document means UNSEALED", () => {
  assert.equal(buildSealReceipt({ ...base, offlineOk: false }).status, "UNSEALED");
});

test("R-7 no transaction means PREPARED, the offline commitment only", () => {
  const r = buildSealReceipt({ packSha256: PACK, commitment: COMMIT, network: "testnet" });
  assert.equal(r.status, "PREPARED");
  assert.equal(r.transaction, null);
});

test("R-8 a previously seen block that no longer matches gives REORG_SUSPECTED, never VERIFIED", () => {
  const r = buildSealReceipt({ ...base, reorgSuspected: true });
  assert.equal(r.status, "REORG_SUSPECTED");
  assert.notEqual(r.status, "VERIFIED");
});

test("R-9 memo encoding is domain-prefixed, 69 bytes, and round-trips only valid commitments", () => {
  const m = encodeSealMemo(COMMIT);
  assert.equal(m.startsWith(MEMO_PREFIX), true);
  assert.equal(Buffer.byteLength(m), 69);
  assert.equal(decodeSealMemo(m), COMMIT);
  assert.equal(decodeSealMemo("ZES1:xyz"), null);
  assert.equal(decodeSealMemo("hello"), null);
  assert.equal(decodeSealMemo(null), null);
  assert.throws(() => encodeSealMemo("ABC"), /64 lowercase hex/);
  assert.throws(() => encodeSealMemo(COMMIT.toUpperCase()), /64 lowercase hex/);
});

test("R-10 a changed status, height, txid or bound pack is detected by the receipt digest", () => {
  const r = buildSealReceipt(base);
  const tamperedStatus = { ...r, status: "CONFIRMED" };
  assert.equal(checkSealReceipt(tamperedStatus).ok, false);
  const tamperedHeight = structuredClone(r);
  tamperedHeight.transaction.block_height = 101;
  assert.equal(checkSealReceipt(tamperedHeight).ok, false);
  const tamperedPack = structuredClone(r);
  tamperedPack.bound_to.pack_sha256 = h("other pack");
  assert.equal(checkSealReceipt(tamperedPack).ok, false);
});

test("R-11 a receipt relabelled VERIFIED without recomputing its digest is rejected", () => {
  const obs = buildSealReceipt({ ...base, method: "screenshot" });
  const forged = { ...obs, status: "VERIFIED" };
  assert.equal(checkSealReceipt(forged).ok, false, "the digest no longer matches the relabelled status");
  const relabelled = { ...obs, status: "VERIFIED", verification: { ...obs.verification, independent: false } };
  relabelled.receipt_sha256 = obs.receipt_sha256;
  assert.equal(checkSealReceipt(relabelled).ok, false);
  assert.equal(buildSealReceipt({ ...base, method: "screenshot" }).status, "CONFIRMED");
});

test("R-12 malformed inputs are refused before any receipt is produced", () => {
  assert.throws(() => buildSealReceipt({ ...base, packSha256: "x" }), /packSha256/);
  assert.throws(() => buildSealReceipt({ ...base, commitment: "x" }), /commitment/);
  assert.throws(() => buildSealReceipt({ ...base, txid: "not-a-txid" }), /txid/);
});

test("R-13 evaluateSeal refuses to produce VERIFIED without any independent method name", () => {
  const e = evaluateSeal({ offlineOk: true, txid: TXID, network: "testnet", height: 1, confirmations: 9, memo: encodeSealMemo(COMMIT), commitment: COMMIT, method: "" });
  assert.equal(e.state, "CONFIRMED");
});

test("R-14 every receipt states its trust assumptions and the claims it does not make", () => {
  const r = buildSealReceipt(base);
  assert.ok(r.trust_assumptions.some((t) => /TXID does not prove the memo/.test(t)));
  assert.ok(r.claims_not_made.some((c) => /no proof of sender identity/.test(c)));
});

test("R-15 an operator who decrypted the memo reaches OPERATOR_VERIFIED, never VERIFIED", () => {
  const op = buildSealReceipt({ ...base, method: "operator-memo-decrypt" });
  assert.equal(op.status, "OPERATOR_VERIFIED");
  assert.equal(op.verification.independent, false);
  assert.notEqual(op.status, "VERIFIED");
  assert.equal(checkSealReceipt(op).ok, true);
  assert.equal(buildSealReceipt({ ...base, method: "operator-memo-decrypt", confirmations: 1 }).status, "CONFIRMED", "below depth: not operator-verified");
  assert.equal(buildSealReceipt({ ...base, method: "operator-memo-decrypt", memo: encodeSealMemo(h("other")) }).status, "FAILED", "memo mismatch fails");
  assert.equal(buildSealReceipt({ ...base, method: "operator-memo-decrypt", memo: null }).status, "CONFIRMED", "no recovered memo is not operator-verified");
  assert.equal(buildSealReceipt({ ...base, method: "operator-memo-decrypt", network: "mainnet" }).status, "FAILED");
});

test("R-16 a screenshot or operator observation with a matching memo never reaches OPERATOR_VERIFIED", () => {
  assert.equal(buildSealReceipt({ ...base, method: "screenshot" }).status, "CONFIRMED");
  assert.equal(buildSealReceipt({ ...base, method: "manual-wallet-display" }).status, "CONFIRMED");
});

test("R-17 an OPERATOR_VERIFIED receipt that claims independence is rejected", () => {
  const op = buildSealReceipt({ ...base, method: "operator-memo-decrypt" });
  const claimed = { ...op, verification: { ...op.verification, independent: true } };
  claimed.receipt_sha256 = op.receipt_sha256;
  assert.equal(checkSealReceipt(claimed).ok, false);
});
