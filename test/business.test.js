// ZCASH-012 C4: the business summary reads the real ledgers and never treats Testnet TAZ as revenue.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/store/db.js";
import { ZecEvidence, actualCostState } from "../src/services/zecevidence.js";
import { tempDbPath } from "./helpers.js";

const SHA = "1".repeat(40);
test("B-1 an empty ledger reports zeros and no cost per review (no invented figures)", () => {
  const svc = new ZecEvidence({ db: openDb(tempDbPath()), mode: "fixture" });
  const b = svc.businessSummary();
  assert.equal(b.ai.calls_total, 0);
  assert.equal(b.ai.charged_cents, 0);
  assert.equal(b.reviews.decided, 0);
  assert.equal(b.cost_per_decided_review_cents, null);
  assert.match(b.units.testnet, /no monetary value/);
});

test("B-2 decided reviews are counted; with no AI calls the actual AI cost is zero", () => {
  const db = openDb(tempDbPath());
  const svc = new ZecEvidence({ db, mode: "fixture" });
  const r = svc.createReview({ repo: "a/b", commit_sha: SHA, criteria: { criteria_version: "biz-v1", items: [{ id: "A", title: "readme exists", check: { type: "file_exists", path: "README.md" } }] }, mode: "fixture" });
  svc.recordDecision(r.id, { outcome: "accepted", reviewer: "Tester", justification: null });
  const b = svc.businessSummary();
  assert.equal(b.reviews.root_reviews, 1);
  assert.equal(b.reviews.decided, 1);
  assert.equal(b.reviews.accepted, 1);
  assert.equal(b.cost_per_decided_review_cents, 0, "no AI calls: actual cost is zero, which is recorded, not estimated");
  assert.equal(b.testnet_payments.paid_invoices, 0);
});

// ZCASH-024-R1 B-2: the actual AI cost per decided original review has explicit states. An unknown cost is never zero.

test("B-2 actualCostState: unavailable denominator when no decided original review exists", () => {
  const s = actualCostState({ decidedCount: 0, callCount: 2, unknownCost: 1, chargedCents: 0 });
  assert.equal(s.state, "unavailable_denominator");
  assert.equal(s.cents, null);
});

test("B-2 actualCostState: a single unknown order makes the whole metric unknown, even when everything else is zero", () => {
  const s = actualCostState({ decidedCount: 1, callCount: 1, unknownCost: 1, chargedCents: 0 });
  assert.equal(s.state, "unknown");
  assert.equal(s.cents, null);
});

test("B-2 actualCostState: mixed known and unknown orders stay unknown, not the known subtotal", () => {
  const s = actualCostState({ decidedCount: 2, callCount: 3, unknownCost: 1, chargedCents: 0.5 });
  assert.equal(s.state, "unknown");
  assert.equal(s.cents, null);
});

test("B-2 actualCostState: confirmed zero when no orders are recorded, or every order was observed at zero", () => {
  const none = actualCostState({ decidedCount: 1, callCount: 0, unknownCost: 0, chargedCents: 0 });
  assert.equal(none.state, "confirmed_zero");
  assert.equal(none.cents, 0);
  const observedZero = actualCostState({ decidedCount: 1, callCount: 2, unknownCost: 0, chargedCents: 0 });
  assert.equal(observedZero.state, "confirmed_zero");
  assert.equal(observedZero.cents, 0);
});

test("B-2 actualCostState: known nonzero cost is divided by decided original reviews", () => {
  const s = actualCostState({ decidedCount: 2, callCount: 2, unknownCost: 0, chargedCents: 1 });
  assert.equal(s.state, "observed");
  assert.equal(s.cents, 0.5);
});

test("B-2 service: an order with unobserved cost makes the business cost UNKNOWN and marks release as partial", async () => {
  const db = openDb(tempDbPath());
  const svc = new ZecEvidence({ db, mode: "fixture" });
  const r = svc.createReview({ repo: "a/b", commit_sha: SHA, criteria: { criteria_version: "biz-v1", items: [{ id: "A", title: "readme exists", check: { type: "file_exists", path: "README.md" } }] }, mode: "fixture" });
  svc.recordDecision(r.id, { outcome: "accepted", reviewer: "Tester", justification: null });
  db.prepare("INSERT INTO inference_calls (id, idempotency_key, review_id, provider, model_id, prompt_version, status, max_authorization_cents, cost_cents_observed, started_at, mode) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run("call-unknown-1", "idem-unknown-1", r.id, "fixture", "m", "p", "failed_final", 1, null, new Date().toISOString(), "fixture");
  const b = svc.businessSummary();
  assert.equal(b.actual_cost.state, "unknown");
  assert.equal(b.cost_per_decided_review_cents, null, "unknown must not be published as zero");
  assert.equal(b.ai.calls_without_observed_cost, 1);
  assert.equal(b.ai.released_complete, false);
});

test("B-2 service: confirmed zero and observed cost show the correct state for a ledger with decided reviews", async () => {
  const db = openDb(tempDbPath());
  const svc = new ZecEvidence({ db, mode: "fixture" });
  const r = svc.createReview({ repo: "a/b", commit_sha: SHA, criteria: { criteria_version: "biz-v1", items: [{ id: "A", title: "readme exists", check: { type: "file_exists", path: "README.md" } }] }, mode: "fixture" });
  svc.recordDecision(r.id, { outcome: "accepted", reviewer: "Tester", justification: null });
  db.prepare("INSERT INTO inference_calls (id, idempotency_key, review_id, provider, model_id, prompt_version, status, max_authorization_cents, cost_cents_observed, started_at, mode) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run("call-known-1", "idem-known-1", r.id, "fixture", "m", "p", "succeeded", 1, 0.25, new Date().toISOString(), "fixture");
  const b = svc.businessSummary();
  assert.equal(b.actual_cost.state, "observed");
  assert.equal(b.cost_per_decided_review_cents, 0.25);
  assert.equal(b.ai.released_complete, true);
});

test("B-2 service: no decided original review gives an unavailable denominator, not zero", () => {
  const db = openDb(tempDbPath());
  const svc = new ZecEvidence({ db, mode: "fixture" });
  const b = svc.businessSummary();
  assert.equal(b.actual_cost.state, "unavailable_denominator");
  assert.equal(b.cost_per_decided_review_cents, null);
});
