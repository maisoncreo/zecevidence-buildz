// ZCASH-015C: Evidence Seal receipts in the standalone verifier core, compared with the Node rules.
// Synthetic and fixture values only. No network, no wallet, no keys. The live receipt is not used here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { verifySealReceiptDoc, detectType } from "../src/verifier/verifier-core.js";
import { buildSealReceipt, verifySealEvidence, encodeSealMemo, receiptDigest, checkSealReceipt } from "../src/evidence/seal-receipt.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ex = (name) => JSON.parse(readFileSync(join(ROOT, "docs", "examples", name), "utf8"));
const h = (s) => createHash("sha256").update(s).digest("hex");

const receipt = () => ex("seal-receipt-fixture.json");
const pack = () => ex("fixture-pack.json");
const opening = () => ex("seal-opening-fixture.json");

test("SR-1 the fixture receipt is recognised and passes every local check with its pack and opening", async () => {
  assert.equal(detectType(receipt()), "seal-receipt");
  const r = await verifySealReceiptDoc(receipt(), { pack: pack(), opening: opening() });
  assert.equal(r.ok, true, JSON.stringify(r.failed));
  assert.equal(r.status, "CONFIRMED");
  const authenticity = new Set(["receipt_signature", "issuer_trust", "independent_blockchain_verification"]);
  for (const c of r.checks) {
    if (authenticity.has(c.name)) assert.equal(c.status, "NOT_CHECKED", c.name);
    else assert.equal(c.status, "PASS", c.name);
  }
  assert.match(r.authenticity, /UNVERIFIED/);
});

test("SR-18 an observation edited without recomputing the digest fails integrity in the browser verifier", async () => {
  const t = ex("tampered-seal-receipt-no-rehash.json");
  const r = await verifySealReceiptDoc(t, { pack: pack(), opening: opening() });
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.name === "receipt_integrity").status, "FAIL");
});

test("SR-17 a forged receipt that claims independent verification and recomputes its digest is rejected in the browser verifier", async () => {
  const f = receipt();
  f.verification.method = "independent-watch-only-memo";
  f.verification.independent = true;
  f.status = "VERIFIED";
  f.receipt_sha256 = receiptDigest(f);
  const r = await verifySealReceiptDoc(f, { pack: pack(), opening: opening() });
  assert.equal(r.ok, false);
  assert.ok(r.checks.some((c) => c.status === "FAIL" && /does not implement/.test(c.detail)));
});

test("SR-2 the browser-side checks agree with the Node rules on the same receipt and on tampered copies", async () => {
  const cases = [
    { name: "valid", doc: receipt() },
    { name: "tampered memo", doc: (() => { const t = receipt(); t.transaction.memo_observed = "ZES1:" + "f".repeat(64); return t; })() },
    { name: "wrong status", doc: (() => { const t = receipt(); t.status = "VERIFIED"; return t; })() },
  ];
  for (const c of cases) {
    const core = await verifySealReceiptDoc(c.doc, { pack: pack(), opening: opening() });
    const node = verifySealEvidence(c.doc, { pack: pack(), opening: { document: opening().document, salt_hex: opening().salt_hex } });
    assert.equal(core.ok, node.ok, `${c.name}: overall result differs`);
  }
});

test("SR-3 a modified receipt fails the integrity check, whatever else is still right", async () => {
  const t = receipt();
  t.network = "mainnet";
  const r = await verifySealReceiptDoc(t, { pack: pack() });
  assert.equal(r.ok, false);
  assert.ok(r.failed.includes("receipt_integrity"));
});

test("SR-4 a recovered memo that differs from the expected commitment memo fails the memo check", async () => {
  const t = receipt();
  t.transaction.memo_observed = "ZES1:" + "0".repeat(64);
  t.receipt_sha256 = receiptDigest(t);
  const r = await verifySealReceiptDoc(t, { pack: pack() });
  assert.equal(r.ok, false);
  assert.ok(r.failed.includes("memo_match"));
});

test("SR-5 a receipt that names a different pack fails the binding check", async () => {
  const other = pack();
  other.signature = { ...other.signature, body_sha256: h("another pack") };
  const r = await verifySealReceiptDoc(receipt(), { pack: other });
  assert.equal(r.ok, false);
  assert.ok(r.failed.includes("pack_binding"));
});

test("SR-6 an incorrect opening (wrong salt or document) fails commitment recomputation", async () => {
  const wrongSalt = { ...opening(), salt_hex: "a".repeat(64) };
  const r1 = await verifySealReceiptDoc(receipt(), { pack: pack(), opening: wrongSalt });
  assert.ok(r1.failed.includes("commitment_recomputation"), "wrong salt");
  const wrongDoc = opening();
  wrongDoc.document = { ...wrongDoc.document, purpose: "changed" };
  const r2 = await verifySealReceiptDoc(receipt(), { pack: pack(), opening: wrongDoc });
  assert.ok(r2.failed.includes("commitment_recomputation"), "wrong document");
});

test("SR-7 without an opening, the commitment is reported as NOT_CHECKED, not as a pass", async () => {
  const r = await verifySealReceiptDoc(receipt(), { pack: pack() });
  const c = r.checks.find((x) => x.name === "commitment_recomputation");
  assert.equal(c.status, "NOT_CHECKED");
  assert.equal(r.ok, true, "a receipt without an opening is still consistent, but the claim is not checked");
});

test("SR-8 an unconfirmed transaction is SUBMITTED and never CONFIRMED or VERIFIED", () => {
  const r = buildSealReceipt({ packSha256: h("p"), commitment: h("c"), network: "testnet", txid: h("t"), height: 10, confirmations: 0, memo: encodeSealMemo(h("c")), method: "manual-wallet-display" });
  assert.equal(r.status, "SUBMITTED");
});

test("SR-9 the wrong network is FAILED, even with a matching memo", () => {
  const r = buildSealReceipt({ packSha256: h("p"), commitment: h("c"), network: "mainnet", txid: h("t"), height: 10, confirmations: 5, memo: encodeSealMemo(h("c")), method: "manual-wallet-display" });
  assert.equal(r.status, "FAILED");
});

test("SR-10 an unsupported verification claim is rejected: VERIFIED without an independent method", async () => {
  const t = receipt();
  t.status = "VERIFIED";
  t.receipt_sha256 = receiptDigest(t);
  const r = await verifySealReceiptDoc(t, { pack: pack() });
  assert.equal(r.ok, false);
  assert.ok(r.failed.includes("status_shape"));
  assert.equal(checkSealReceipt(t).ok, false, "the Node rule rejects it too");
});

test("SR-11 a Founder or screenshot observation is never elevated to VERIFIED", () => {
  for (const method of ["manual-wallet-display", "screenshot", "founder-observed-explorer", "operator-observation"]) {
    const r = buildSealReceipt({ packSha256: h("p"), commitment: h("c"), network: "testnet", txid: h("t"), height: 10, confirmations: 9, memo: encodeSealMemo(h("c")), method });
    assert.notEqual(r.status, "VERIFIED", method);
    assert.equal(r.verification.independent, false, method);
  }
});

test("SR-12 a Completed wallet status without an exact integer count is refused", () => {
  assert.throws(() => buildSealReceipt({ packSha256: h("p"), commitment: h("c"), network: "testnet", txid: h("t"), height: 10, confirmations: null, memo: encodeSealMemo(h("c")), method: "manual-wallet-display", walletStatus: "Completed" }), /exact integer count/);
  const ok = buildSealReceipt({ packSha256: h("p"), commitment: h("c"), network: "testnet", txid: h("t"), height: 10, confirmations: 2, memo: encodeSealMemo(h("c")), method: "manual-wallet-display", walletStatus: "Completed" });
  assert.equal(ok.status, "CONFIRMED");
});

test("SR-13 the fixture is labelled as a fixture and claims no independent verification", () => {
  const r = receipt();
  assert.match(JSON.stringify(r.observations), /FIXTURE/);
  assert.equal(r.verification.independent, false);
  assert.ok(r.claims_not_made.some((c) => /independent cryptographic verification/.test(c)));
});

test("SR-14 the tampered example fails in the verifier core", async () => {
  const r = await verifySealReceiptDoc(ex("tampered-seal-receipt.json"), { pack: pack() });
  assert.equal(r.ok, false);
});

test("SR-15 a receipt check does not need a trusted key and never reports the chain as checked", async () => {
  const r = await verifySealReceiptDoc(receipt(), { pack: pack() });
  assert.ok(r.cannot_check_offline.length >= 2);
  assert.ok(r.cannot_check_offline.some((t) => /not checked offline/.test(t)));
  assert.ok(r.cannot_check_offline.some((t) => /not independently verified/.test(t)));
});

test("SR-16 a receipt with a non-hex commitment is refused before any state is computed", async () => {
  const t = receipt();
  t.commitment_sha256 = "not-hex";
  const r = await verifySealReceiptDoc(t, { pack: pack() });
  assert.equal(r.ok, false);
  assert.ok(r.failed.includes("format"));
});
