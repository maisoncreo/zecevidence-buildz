// Direct tests for ACCEPTANCE_TESTS.md IDs that earlier suites covered only indirectly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FixtureWatchOnly } from "../src/chain/watchonly.js";
import { validateFindings, FixtureProvider } from "../src/ai/reviewer.js";
import { reserve, recoverStale, idempotencyKey } from "../src/ai/inferenceLedger.js";
import { tx } from "../src/store/db.js";
import { openDb } from "../src/store/db.js";
import { validateCriteria } from "../src/validation/criteria.js";
import { runChecks } from "../src/validation/engine.js";
import { makeService, checkedReview, output, criteria, tempDbPath, TX1 } from "./helpers.js";
import { ZecEvidence } from "../src/services/zecevidence.js";
import { FixtureAddressProvider } from "../src/services/addressFixture.js";

async function payOne() {
  const { svc, db, path } = makeService();
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({ tip: 100, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })] }));
  return { svc, db, path, review, inv };
}

test("P2 three restarts in a row: one observation row, one transition", async () => {
  const path = tempDbPath();
  let db = openDb(path);
  let svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("p2"), mode: "fixture" });
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  const feed = () => new FixtureWatchOnly({ tip: 100, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })] });
  svc.reconcile(feed());
  for (let i = 0; i < 3; i++) {
    db.close();
    db = openDb(path);
    svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("p2"), mode: "fixture" });
    svc.reconcile(feed());
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM observations WHERE invoice_id = ?").get(inv.id).n, 1);
  assert.equal(svc.publicInvoice(inv.id).state, "paid");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM invoices WHERE state = 'paid'").get().n, 1);
});

test("P4 a second INSERT of the same (txid, invoice) conflicts; reconcile upserts only confirmations", async () => {
  const { svc, db, inv } = await payOne();
  assert.throws(() => db.prepare("INSERT INTO observations (txid, invoice_id, height, zat, pool, to_address, confirmations, state, verdict, first_seen_at, last_seen_tip) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(TX1, inv.id, 99, 100000, "ironwood", inv.address, 1, "seen_mined", "paid", "x", 1), /UNIQUE|constraint/i);
  const before = db.prepare("SELECT COUNT(*) n FROM observations").get().n;
  svc.reconcile(new FixtureWatchOnly({ tip: 150, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })] }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM observations").get().n, before);
});

test("P6 a failure in the middle of a transition block rolls the whole block back", async () => {
  const { db, review } = await payOne();
  const countBefore = db.prepare("SELECT COUNT(*) n FROM decisions").get().n;
  assert.throws(() => tx(db, () => {
    db.prepare("INSERT INTO decisions (id, review_id, reviewer, outcome, is_override, justification, engine_outcome_summary, created_at) VALUES ('rb1', ?, 'r', 'accepted', 0, NULL, 's', 'x')").run(review.id);
    throw new Error("simulated failure after the first write");
  }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM decisions").get().n, countBefore, "first write rolled back");
});

test("P3b a second paid transition for the same invoice changes zero rows", async () => {
  const { db, inv } = await payOne();
  const r = db.prepare("UPDATE invoices SET state='paid', paid_txid=?, paid_at='x' WHERE id=? AND state='pending_confirmations' AND paid_txid IS NULL").run("ff".repeat(32), inv.id);
  assert.equal(Number(r.changes), 0);
});

test("R5b an orphaned pending payment is recorded as orphaned, not deleted", async () => {
  const { svc, db, review } = await payOne();
  const inv2 = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({ tip: 100, outputs: [output({ txid: "dd".repeat(32), height: 100, zat: 100000, pool: "ironwood", toAddress: inv2.address })] }));
  svc.reconcile(new FixtureWatchOnly({ tip: 100, outputs: [] }));
  assert.equal(svc.publicInvoice(inv2.id).state, "awaiting_payment");
  assert.equal(db.prepare("SELECT state FROM observations WHERE invoice_id = ?").get(inv2.id).state, "orphaned");
});

test("E5 a check type outside the allowlist is rejected as invalid_criteria", () => {
  const c = criteria();
  c.items[0] = { ...c.items[0], check: { type: "run_script", path: "scripts/x.sh" } };
  assert.throws(() => validateCriteria(c), { code: "invalid_criteria" });
  const d = criteria();
  d.items[0] = { ...d.items[0], check: { type: "file_exists", path: "README.md", exec: "rm -rf /" } };
  assert.doesNotThrow(() => validateCriteria(d), "extra keys are ignored, never executed");
});

test("E6 determinism: two runs on the same evidence give identical results", async () => {
  const { svc, review } = await payOne();
  const ev = svc.evidenceOf(review.id);
  const c = svc.criteriaOf(review);
  const a = runChecks({ review, criteria: c, evidence: ev });
  const b = runChecks({ review, criteria: c, evidence: [...ev].reverse() });
  assert.deepEqual(a, b);
});

test("A4 the provider input contains no invoice address, no key-like material, no provider key", async () => {
  const { svc, review, inv } = await payOne();
  let captured;
  const provider = { name: "capture", async complete({ input }) { captured = JSON.stringify(input); return JSON.stringify({ findings: [] }); } };
  await svc.runInference(review.id, { provider });
  assert.ok(captured.length > 100);
  assert.ok(!captured.includes(inv.address), "invoice address must not reach the provider");
  assert.ok(!/uview|uivk|AGE-SECRET|PRIVATE KEY|OVERPAY/i.test(captured));
});

test("A8 an in-flight call found after a restart becomes unknown_outcome and is never retried automatically", async () => {
  const { db, review } = await payOne();
  const key = idempotencyKey(["manual", review.id]);
  reserve(db, { key, reviewId: review.id, provider: "fixture", modelId: "m", promptVersion: "p", maxCents: 1, mode: "fixture", now: "t", capCents: 25 });
  assert.equal(recoverStale(db, "t2"), 1);
  assert.equal(db.prepare("SELECT status FROM inference_calls WHERE idempotency_key = ?").get(key).status, "unknown_outcome");
  assert.throws(() => reserve(db, { key, reviewId: review.id, provider: "fixture", modelId: "m", promptVersion: "p", maxCents: 1, mode: "fixture", now: "t3", capCents: 25 }), { code: "unknown_outcome_requires_reconcile" });
});

test("A15 finding-level schema: an extra field or a missing limitation is rejected", () => {
  const extra = JSON.stringify({ findings: [{ severity: "info", claim: "ok", evidence_ids: ["ev_1"], limitation: "x", score: 9 }] });
  const missing = JSON.stringify({ findings: [{ severity: "info", claim: "ok", evidence_ids: ["ev_1"] }] });
  assert.equal(validateFindings(extra, ["ev_1"]).accepted.length, 0);
  assert.equal(validateFindings(missing, ["ev_1"]).rejected[0].code, "unexpected_or_missing_keys");
});

test("A16 a schema-invalid paid response is recorded as failed_final and not repeated", async () => {
  const { svc, db, review } = await payOne();
  let calls = 0;
  const provider = { name: "bad", async complete() { calls += 1; return "not json"; } };
  await assert.rejects(svc.runInference(review.id, { provider }), { code: "provider_schema_invalid" });
  assert.equal(db.prepare("SELECT status FROM inference_calls WHERE review_id = ?").get(review.id).status, "failed_final");
  await assert.rejects(svc.runInference(review.id, { provider }), { code: "provider_rejected" });
  assert.equal(calls, 1);
});

test("K2 a second decision is appended; the earlier one is kept; the latest is shown", async () => {
  const { svc, db, review } = await payOne();
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "first" });
  svc.recordDecision(review.id, { outcome: "accepted", reviewer: "second" });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM decisions WHERE review_id = ?").get(review.id).n, 2);
  assert.equal(svc.latestDecision(review.id).reviewer, "second");
});


test("L3 provider failure in the middle of a demo: retry once, then no re-payment and no repeated provider call", async () => {
  const { svc, review } = await payOne();
  let attempts = 0;
  const flakyThenGood = { name: "fixture", async complete(args) {
    attempts += 1;
    if (attempts === 1) { const e = new Error("upstream timeout"); e.code = "provider_timeout"; e.retryable = true; throw e; }
    return new FixtureProvider({ scenario: "good" }).complete(args);
  } };
  await assert.rejects(svc.runInference(review.id, { provider: flakyThenGood }), { code: "provider_timeout" });
  const retried = await svc.runInference(review.id, { provider: flakyThenGood });
  assert.equal(retried.accepted, 1);
  const again = await svc.runInference(review.id, { provider: flakyThenGood });
  assert.equal(again.reused, true);
  assert.equal(attempts, 2, "exactly one failed attempt and one successful call");
  assert.equal(svc.publicInvoice(svc.invoicesOf(review.id)[0].id).state, "paid", "the payment was not affected by the provider failure");
});
