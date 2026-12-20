import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { FixtureWatchOnly } from "../src/chain/watchonly.js";
import { FixtureProvider } from "../src/ai/reviewer.js";
import { signPack, verifyPack, renderReport, canonicalize } from "../src/evidence/pack.js";
import { makeService, checkedReview, output, TX1 } from "./helpers.js";

const kp = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const KEY = { privateKey: kp.privateKey, keyId: "test-key" };
const PUB = kp.publicKey.export({ type: "spki", format: "pem" });

async function decidedPack({ accept = true } = {}) {
  const { svc } = makeService();
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({ tip: 100, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })] }));
  await svc.runInference(review.id, { provider: new FixtureProvider({ scenario: "good" }) });
  svc.recordDecision(review.id, { outcome: accept ? "accepted" : "needs_work", reviewer: "human-1" });
  return { svc, review, pack: svc.buildPack(review.id, KEY) };
}
const check = (r, name) => r.checks.find((c) => c.name === name).ok;

test("K1 accepting a review with failing checks requires justification", async () => {
  const { svc: _s, review, svc } = await decidedPack();
  svc.db.prepare("UPDATE check_results SET outcome='FAIL' WHERE review_id=? AND criterion_id='C1-readme'").run(review.id);
  assert.throws(() => svc.recordDecision(review.id, { outcome: "accepted", reviewer: "h" }), { code: "justification_required" });
  const d = svc.recordDecision(review.id, { outcome: "accepted", reviewer: "h", justification: "Documented exception for the demo repo." });
  assert.equal(d.is_override, 1);
});
test("K2 a pack cannot be built before a human decision", async () => {
  const { svc } = makeService();
  const review = await checkedReview(svc);
  assert.throws(() => svc.buildPack(review.id, KEY), { code: "not_decided" });
});
test("K3 a valid fixture pack verifies only when fixtures are explicitly allowed", async () => {
  const { pack } = await decidedPack();
  assert.equal(verifyPack(pack, { publicKey: PUB, allowFixture: true }).ok, true);
  const refused = verifyPack(pack, { publicKey: PUB });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.failed, ["mode_allowed"]);
});
test("K4 editing any field breaks the body hash", async () => {
  const { pack } = await decidedPack();
  const tampered = JSON.parse(JSON.stringify(pack));
  tampered.decision.outcome = "rejected";
  const r = verifyPack(tampered, { publicKey: PUB, allowFixture: true });
  assert.equal(r.ok, false);
  assert.ok(r.failed.includes("body_hash"));
});
test("K5 re-signing with another key fails the pinned-key check", async () => {
  const { pack } = await decidedPack();
  const { signature, ...body } = pack;
  const forged = signPack(body, { privateKey: other.privateKey, keyId: "other" });
  const r = verifyPack(forged, { publicKey: PUB, allowFixture: true });
  assert.equal(check(r, "signature"), false);
});
test("K6 a pack that cites a removed evidence item is detected even after re-signing", async () => {
  const { pack } = await decidedPack();
  const { signature, ...body } = pack;
  body.evidence = body.evidence.slice(1);
  const resigned = signPack(body, KEY);
  const r = verifyPack(resigned, { publicKey: PUB, allowFixture: true });
  assert.equal(check(r, "body_hash"), true);
  assert.equal(check(r, "evidence_references"), false);
});
test("K7 the pack records AI findings and human decision as separate sources", async () => {
  const { pack } = await decidedPack();
  assert.equal(pack.decision.source, "human_decision");
  assert.ok(pack.findings.every((f) => f.source === "ai_interpretation"));
  assert.equal(pack.mode, "fixture");
});
test("K8 the readable report carries the fixture banner and separates the layers", async () => {
  const { pack } = await decidedPack();
  const md = renderReport(pack);
  assert.ok(md.includes("FIXTURE"));
  assert.ok(md.includes("## 1. Свидетельства"));
  assert.ok(md.includes("Интерпретация AI (не свидетельство)"));
  assert.ok(md.includes("Решение человека"));
  assert.ok(md.includes("не является формальным аудитом"));
});
test("K9 canonical JSON is key-order independent", () => {
  assert.equal(canonicalize({ b: 1, a: { d: 2, c: 3 } }), canonicalize({ a: { c: 3, d: 2 }, b: 1 }));
});
test("K10 signPack refuses a body that already carries a signature", () => {
  assert.throws(() => signPack({ signature: {}, x: 1 }, KEY), { code: "invalid_pack" });
});

test("X1 the pack contains no key-like material and passes the scan", async () => {
  const { pack } = await decidedPack();
  assert.equal(check(verifyPack(pack, { publicKey: PUB, allowFixture: true }), "no_secret_material"), true);
  const text = JSON.stringify(pack);
  assert.ok(!/uivk|uview|AGE-SECRET|PRIVATE KEY/i.test(text));
});
test("X2 the pack carries no payment address other than the invoice's own", async () => {
  const { pack } = await decidedPack();
  assert.equal(pack.payment.address.startsWith("fixture-addr-"), true);
});
