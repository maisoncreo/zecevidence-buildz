// Overpay live adapter and live AI budget tests. All transports are fakes: no network, no spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FixtureWatchOnly } from "../src/chain/watchonly.js";
import { OverpayProvider, OVERPAY_LISTING_ID, OVERPAY_MODEL } from "../src/ai/overpay.js";
import { FixtureProvider, validateFindings } from "../src/ai/reviewer.js";
import { makeService, checkedReview, output, TX1, TX2 } from "./helpers.js";
import { ZecError } from "../src/errors/zecError.js";

const KEY = "test-only-not-real-key-0123456789";
const ORDER = "c41333f8-3f2b-48f9-af58-9b94e7e91cdb";
const IKEY = "a".repeat(64);
const GOOD_TEXT = JSON.stringify({ findings: [] });
const delivered = (text = GOOD_TEXT, extra = {}) => ({
  data: { id: ORDER, fulfillment_status: "delivered", captured_cents: 0.0009,
    delivered_content: JSON.stringify({ description: text, model: "anthropic/claude-haiku-5.5", usage: { cost: 9e-6 } }), ...extra },
});
// Lazy: every request gets a fresh Response (bodies are single-use).
const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Scripted transport: routes by method + path; records every call. */
function transport(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname.replace(/^\/api\/v1/, "");
    calls.push({ method: init.method, path });
    const r = routes[`${init.method} ${path}`] ?? routes[`${init.method} *`];
    let out = r ?? json(404, { error: "not found" });
    while (typeof out === "function") out = out(path, init);
    if (out instanceof Error) throw out;
    return out;
  };
  return { fetchImpl, calls, posts: () => calls.filter((c) => c.method === "POST").length };
}
const listingOk = { [`GET /listings/${OVERPAY_LISTING_ID}`]: json(200, { id: OVERPAY_LISTING_ID, min_authorization_cents: 1 }) };
const provider = (fetchImpl, extra = {}) => new OverpayProvider({ apiKey: KEY, fetchImpl, pollIntervalMs: 0, pollTimeoutMs: 0, sleep: async () => {}, ...extra });
const call = (p, opts = {}) => p.complete({ input: { task: "t" }, modelId: OVERPAY_MODEL, maxCents: 1, idempotencyKey: IKEY, ...opts });

test("O1 listing minimum above the cap sends no order", async () => {
  const t = transport({ [`GET /listings/${OVERPAY_LISTING_ID}`]: json(200, { min_authorization_cents: 5 }) });
  await assert.rejects(call(provider(t.fetchImpl)), { code: "listing_min_exceeds_cap" });
  assert.equal(t.posts(), 0);
});
test("O2 success: one POST with ledger idempotency key, poll GET, parsed text and cost", async () => {
  const seen = [];
  const t = transport({
    ...listingOk,
    "POST /orders": (path, init) => {
      assert.equal(init.headers["Idempotency-Key"], IKEY);
      const body = JSON.parse(init.body);
      assert.equal(body.authorization_cents, 1);
      assert.equal(body.pay, "merchant_credits");
      assert.equal(JSON.parse(body.buyer_note).model, OVERPAY_MODEL);
      return json(201, { data: { id: ORDER, fulfillment_status: "awaiting_seller" }, payment: { status: "fully_paid" } });
    },
    [`GET /orders/${ORDER}`]: json(200, delivered()),
  });
  const res = await call(provider(t.fetchImpl), { onSubmitted: (ref) => seen.push(ref) });
  assert.equal(t.posts(), 1);
  assert.deepEqual(seen, [ORDER]);
  assert.equal(res.text, GOOD_TEXT);
  assert.equal(res.meta.providerRef, ORDER);
  assert.equal(res.meta.costCents, 0.0009);
});
test("O3 definite HTTP 4xx on POST is final and carries no order reference", async () => {
  const t = transport({ ...listingOk, "POST /orders": json(402, { error: "insufficient" }) });
  const err = await call(provider(t.fetchImpl)).catch((e) => e);
  assert.equal(err.code, "provider_rejected");
  assert.ok(!err.unknownOutcome);
  assert.ok(!err.retryable);
  assert.equal(err.providerRef, null);
});
test("O4 network failure on POST is unknown_outcome, never a definite failure", async () => {
  const t = transport({ ...listingOk, "POST /orders": new Error("socket hang up") });
  const err = await call(provider(t.fetchImpl)).catch((e) => e);
  assert.equal(err.unknownOutcome, true);
  assert.equal(t.posts(), 1);
});
test("O5 order created but never delivered in the poll window is unknown_outcome with the reference", async () => {
  const t = transport({
    ...listingOk,
    "POST /orders": json(201, { data: { id: ORDER } }),
    [`GET /orders/${ORDER}`]: json(200, { data: { id: ORDER, fulfillment_status: "awaiting_seller" } }),
  });
  const err = await call(provider(t.fetchImpl)).catch((e) => e);
  assert.equal(err.code, "order_not_delivered");
  assert.equal(err.unknownOutcome, true);
  assert.equal(err.providerRef, ORDER);
  assert.equal(t.posts(), 1);
});
test("O6 base URL must be https on an allowlisted host", () => {
  assert.throws(() => new OverpayProvider({ apiKey: KEY, baseUrl: "https://example.com/api/v1" }), { code: "host_not_allowed" });
  assert.throws(() => new OverpayProvider({ apiKey: KEY, baseUrl: "http://overpay.com/api/v1" }), { code: "host_not_allowed" });
});
test("O7 the key never appears in serialized state or in error messages", async () => {
  const p = provider(transport({ ...listingOk, "POST /orders": json(500, { leaked: KEY }) }).fetchImpl);
  assert.ok(!JSON.stringify(p).includes(KEY));
  const err = await call(p).catch((e) => e);
  assert.ok(!String(err.message).includes(KEY));
  assert.ok(!JSON.stringify(err).includes(KEY));
});
test("O8 authorization above 1 cent is refused before any request", async () => {
  const t = transport({ ...listingOk });
  await assert.rejects(call(provider(t.fetchImpl), { maxCents: 2 }), { code: "cap_exceeded" });
  assert.equal(t.calls.length, 0);
});
test("O9 a redirect or unexpected host in the transport is refused by fetch options", async () => {
  let opts;
  const t = transport({ ...listingOk, "POST /orders": json(201, { data: { id: ORDER } }), [`GET /orders/${ORDER}`]: json(200, delivered()) });
  const spy = async (u, init) => { opts ??= init; return t.fetchImpl(u, init); };
  await call(provider(spy));
  assert.equal(opts.redirect, "error");
  assert.equal(opts.credentials, "omit");
});

// ---- service-level budget and reconciliation -------------------------------------------------
async function paidReview() {
  const { svc, db } = makeService();
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({
    tip: 100, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })],
  }));
  return { svc, db, review };
}
const runLive = (svc, review, p) => svc.runInference(review.id, { provider: p, modelId: OVERPAY_MODEL, maxCents: 1, liveOrderBudget: 1 });

test("O10 budget of one paid order: a second live review is refused with no second POST", async () => {
  const { svc, review } = await paidReview();
  const okT = transport({ ...listingOk, "POST /orders": json(201, { data: { id: ORDER } }), [`GET /orders/${ORDER}`]: json(200, delivered()) });
  const r1 = await runLive(svc, review, provider(okT.fetchImpl));
  assert.equal(r1.reused, false);
  assert.equal(r1.cost_cents, 0.0009);
  assert.equal(okT.posts(), 1);

  // Same database (the budget is per server): a second paid review on the same service.
  const review2 = await checkedReview(svc, "defective");
  const inv2 = svc.createInvoice(review2.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({
    tip: 101, outputs: [output({ txid: TX2, height: 100, zat: 100000, pool: "ironwood", toAddress: inv2.address })],
  }));
  const t2 = transport({ ...listingOk, "POST /orders": json(201, { data: { id: "d0000000-0000-4000-8000-000000000000" } }) });
  await assert.rejects(runLive(svc, review2, provider(t2.fetchImpl)), { code: "live_budget_exhausted" });
  assert.equal(t2.posts(), 0);
});
test("O11 an unknown outcome is never retried automatically; the same key is refused", async () => {
  const { svc, review } = await paidReview();
  const t = transport({ ...listingOk, "POST /orders": new Error("reset") });
  await assert.rejects(runLive(svc, review, provider(t.fetchImpl)), { unknownOutcome: true });
  const row = svc.db.prepare("SELECT status FROM inference_calls WHERE review_id=?").get(review.id);
  assert.equal(row.status, "unknown_outcome");
  await assert.rejects(runLive(svc, review, provider(t.fetchImpl)), { code: "unknown_outcome_requires_reconcile" });
  assert.equal(t.posts(), 1);
});
test("O12 reconcile reads the existing order with GET only and settles the call", async () => {
  const { svc, review } = await paidReview();
  const created = transport({
    ...listingOk,
    "POST /orders": json(201, { data: { id: ORDER } }),
    [`GET /orders/${ORDER}`]: json(200, { data: { id: ORDER, fulfillment_status: "awaiting_seller" } }),
  });
  await assert.rejects(runLive(svc, review, provider(created.fetchImpl)), { code: "order_not_delivered" });
  const callId = svc.db.prepare("SELECT id FROM inference_calls WHERE review_id=?").get(review.id).id;
  assert.equal(svc.db.prepare("SELECT provider_ref FROM inference_calls WHERE id=?").get(callId).provider_ref, ORDER);

  const later = transport({ [`GET /orders/${ORDER}`]: json(200, delivered()) });
  const r = await svc.reconcileInference(review.id, callId, provider(later.fetchImpl));
  assert.equal(r.status, "succeeded");
  assert.equal(later.posts(), 0);
  assert.equal(svc.db.prepare("SELECT status FROM inference_calls WHERE id=?").get(callId).status, "succeeded");
});
test("O13 a pre-send failure is retryable and does not consume the live budget", async () => {
  const { svc, review } = await paidReview();
  const down = transport({ [`GET /listings/${OVERPAY_LISTING_ID}`]: new Error("dns") });
  await assert.rejects(runLive(svc, review, provider(down.fetchImpl)), { code: "listing_unreachable" });
  assert.equal(svc.db.prepare("SELECT status FROM inference_calls WHERE review_id=?").get(review.id).status, "failed_retryable");
  const up = transport({ ...listingOk, "POST /orders": json(201, { data: { id: ORDER } }), [`GET /orders/${ORDER}`]: json(200, delivered()) });
  const r = await runLive(svc, review, provider(up.fetchImpl));
  assert.equal(r.reused, false);
  assert.equal(up.posts(), 1);
});
test("O14 a successful fixture provider still reports no billed cost and no provider reference", async () => {
  const { svc, review } = await paidReview();
  const r = await svc.runInference(review.id, { provider: new FixtureProvider({ scenario: "good" }) });
  assert.equal(r.cost_cents ?? null, null);
  assert.equal(svc.db.prepare("SELECT provider_ref FROM inference_calls WHERE id=?").get(r.call_id).provider_ref, null);
});
test("O15 model outside the configured allowlist is refused before any request", async () => {
  const t = transport({ ...listingOk });
  await assert.rejects(provider(t.fetchImpl).complete({ input: {}, modelId: "openai/gpt-x", maxCents: 1, idempotencyKey: IKEY }), { code: "model_not_allowed" });
  assert.equal(t.calls.length, 0);
});
test("O16 validateFindings still gates live output: a delivered non-schema text is final, not accepted", async () => {
  const { svc, review } = await paidReview();
  const t = transport({ ...listingOk, "POST /orders": json(201, { data: { id: ORDER } }), [`GET /orders/${ORDER}`]: json(200, delivered("not json")) });
  await assert.rejects(runLive(svc, review, provider(t.fetchImpl)), { code: "provider_schema_invalid" });
  assert.equal(svc.db.prepare("SELECT status FROM inference_calls WHERE review_id=?").get(review.id).status, "failed_final");
  assert.equal(svc.db.prepare("SELECT provider_ref FROM inference_calls WHERE review_id=?").get(review.id).provider_ref, ORDER);
  assert.ok(validateFindings);
  assert.ok(ZecError);
});
