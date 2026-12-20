import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/store/db.js";
import { FixtureWatchOnly } from "../src/chain/watchonly.js";
import { makeService, checkedReview, criteria, tick, tempDbPath, output, TX1, TX2, TX3, now } from "./helpers.js";
import { ZecEvidence } from "../src/services/zecevidence.js";
import { FixtureAddressProvider } from "../src/services/addressFixture.js";

const TIP = 100;
const feed = (outputs, tip = TIP) => new FixtureWatchOnly({ tip, outputs });
async function setup() {
  const { svc, db, path } = makeService();
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  return { svc, db, path, review, inv };
}
const pay = (inv, o = {}) => output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address, ...o });

test("P1 same commit and criteria return the same review (no duplicate)", async () => {
  const { svc } = makeService();
  const c = criteria();
  const a = svc.createReview({ repo: "example/strong-sample", commit_sha: "1".repeat(40), criteria: c });
  const b = svc.createReview({ repo: "example/strong-sample", commit_sha: "1".repeat(40), criteria: c });
  assert.equal(a.id, b.id);
});
test("P2 rejects a short SHA, a bad repo name and a non-fixture-compatible mode", async () => {
  const { svc } = makeService();
  assert.throws(() => svc.createReview({ repo: "a/b", commit_sha: "abc", criteria: criteria() }), { code: "invalid_commit_sha" });
  assert.throws(() => svc.createReview({ repo: "no-slash", commit_sha: "1".repeat(40), criteria: criteria() }), { code: "invalid_repo" });
  assert.throws(() => svc.createReview({ repo: "a/b", commit_sha: "1".repeat(40), criteria: criteria(), mode: "bogus" }), { code: "invalid_mode" });
});
test("P3 invoice address is UNIQUE at the database level", async () => {
  const { db } = await setup();
  const existing = db.prepare("SELECT address, review_id FROM invoices LIMIT 1").get();
  assert.throws(() => db.prepare("INSERT INTO invoices (id, review_id, address, expected_zat, pool, state, expires_at, mode, created_at) VALUES ('dup', ?, ?, 1, 'ironwood', 'awaiting_payment', 'x', 'fixture', 'x')")
    .run(existing.review_id, existing.address));
});
test("P4 database rejects a non-Ironwood pool and a non-positive amount", async () => {
  const { db, svc, review } = await setup();
  const insert = (pool, zat) => db.prepare("INSERT INTO invoices (id, review_id, address, expected_zat, pool, state, expires_at, mode, created_at) VALUES (?, ?, ?, ?, ?, 'awaiting_payment', 'x', 'fixture', 'x')")
    .run(`bad-${pool}-${zat}`, review.id, `addr-${pool}-${zat}`, zat, pool);
  assert.throws(() => insert("orchard", 1));
  assert.throws(() => insert("ironwood", 0));
});
test("P5 a paid invoice survives a restart with the same txid", async () => {
  const { svc, db, path, inv, review } = await setup();
  svc.reconcile(feed([pay(inv)]));
  assert.equal(svc.publicInvoice(inv.id).state, "paid");
  db.close();
  const reopened = new ZecEvidence({ db: openDb(path), now, addressProvider: new FixtureAddressProvider("x") });
  const after = reopened.publicInvoice(inv.id);
  assert.equal(after.state, "paid");
  assert.equal(after.paid_txid, TX1);
  assert.equal(reopened.getReview(review.id).id, review.id);
});
test("P6 a decision cannot be an unjustified override (database CHECK)", async () => {
  const { db, review } = await setup();
  assert.throws(() => db.prepare("INSERT INTO decisions (id, review_id, reviewer, outcome, is_override, justification, engine_outcome_summary, created_at) VALUES ('d1', ?, 'r', 'accepted', 1, 'short', 's', 'x')").run(review.id));
});

test("R1 exact payment with two confirmations is PAID", async () => {
  const { svc, inv } = await setup();
  const s = svc.reconcile(feed([pay(inv)]));
  assert.equal(svc.publicInvoice(inv.id).state, "paid");
  assert.equal(s.applied.length, 1);
});
test("R2 one confirmation stays pending, then becomes PAID as the tip advances", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { height: 100 })], 100));
  assert.equal(svc.publicInvoice(inv.id).state, "pending_confirmations");
  svc.reconcile(feed([pay(inv, { height: 100 })], 101));
  assert.equal(svc.publicInvoice(inv.id).state, "paid");
});
test("R3 re-running the same snapshot is idempotent", async () => {
  const { svc, db, inv } = await setup();
  svc.reconcile(feed([pay(inv)]));
  const before = db.prepare("SELECT COUNT(*) n FROM observations").get().n;
  const s2 = svc.reconcile(feed([pay(inv)]));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM observations").get().n, before);
  assert.equal(s2.applied.length, 0);
  assert.equal(svc.publicInvoice(inv.id).state, "paid");
});
test("R4 reorg removes a paid transaction: invoice goes to needs_review, never silently paid", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv)]));
  const s = svc.reconcile(feed([]));
  assert.equal(svc.publicInvoice(inv.id).state, "needs_review");
  assert.equal(s.orphaned[0].action, "paid_invalidated_needs_review");
  svc.reconcile(feed([pay(inv)])); // transaction re-appears
  assert.notEqual(svc.publicInvoice(inv.id).state, "paid", "re-appearance must not auto-restore paid");
});
test("R5 reorg of a pending payment returns the invoice to awaiting_payment", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { height: 100 })], 100));
  svc.reconcile(feed([], 100));
  assert.equal(svc.publicInvoice(inv.id).state, "awaiting_payment");
});
test("R6 expiry without payment: awaiting_payment -> expired", async () => {
  const { svc, inv } = await setup();
  tick(25 * 3600_000);
  svc.reconcile(feed([]));
  assert.equal(svc.publicInvoice(inv.id).state, "expired");
});
test("R7 late exact payment after expiry goes to review, never to paid", async () => {
  const { svc, inv } = await setup();
  tick(25 * 3600_000);
  svc.reconcile(feed([]));
  svc.reconcile(feed([pay(inv)]));
  assert.equal(svc.publicInvoice(inv.id).state, "needs_review");
});
test("R8 pending payment that expires becomes expired_pending, then late payment is reviewed", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { height: 100 })], 100));
  tick(25 * 3600_000);
  svc.reconcile(feed([pay(inv, { height: 100 })], 100));
  assert.equal(svc.publicInvoice(inv.id).state, "expired_pending");
  svc.reconcile(feed([pay(inv, { height: 100 })], 105));
  assert.equal(svc.publicInvoice(inv.id).state, "needs_review");
});

test("N1 underpayment goes to review and never to paid", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { zat: 99999 })]));
  assert.equal(svc.publicInvoice(inv.id).state, "needs_review");
});
test("N2 overpayment goes to review and never to paid", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { zat: 1000000 })]));
  assert.equal(svc.publicInvoice(inv.id).state, "needs_review");
});
test("N3 wrong pool does not change the invoice", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { pool: "orchard" })]));
  assert.equal(svc.publicInvoice(inv.id).state, "awaiting_payment");
});
test("N4 unrelated address is ignored entirely", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { toAddress: "someone-else" })]));
  assert.equal(svc.publicInvoice(inv.id).state, "awaiting_payment");
});
test("N5 a second payment to a paid invoice does not change paid_txid", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv)]));
  svc.reconcile(feed([pay(inv), pay(inv, { txid: TX2 })]));
  const after = svc.publicInvoice(inv.id);
  assert.equal(after.state, "paid");
  assert.equal(after.paid_txid, TX1);
});
test("N6 the same txid cannot unlock a second invoice", async () => {
  const { svc, inv, review } = await setup();
  const second = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(feed([pay(inv)]));
  svc.reconcile(feed([pay(inv), pay(second, { txid: TX1 })]));
  assert.equal(svc.publicInvoice(inv.id).state, "paid");
  assert.notEqual(svc.publicInvoice(second.id).state, "paid");
});
test("N7 a txid that pays two of our addresses is never double-counted", async () => {
  const { svc, inv, review } = await setup();
  const second = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(feed([pay(inv, { txid: TX3 }), pay(second, { txid: TX3 })]));
  const states = [svc.publicInvoice(inv.id).state, svc.publicInvoice(second.id).state];
  assert.equal(states.filter((s) => s === "paid").length, 1);
});
test("N8 one confirmation is never PAID even for an exact Ironwood payment", async () => {
  const { svc, inv } = await setup();
  svc.reconcile(feed([pay(inv, { height: 100 })], 100));
  assert.notEqual(svc.publicInvoice(inv.id).state, "paid");
});
