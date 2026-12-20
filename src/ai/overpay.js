// Overpay live inference adapter (ZCASH-009B). Spends real merchant credits: one order per review, capped.
// Rules:
//  - The listing minimum authorization is verified (public GET) BEFORE any POST. Above the cap => nothing is sent.
//  - POST /orders is sent exactly once per call. Any outcome that is ambiguous after the request may have left
//    the process is reported as unknown_outcome, with the order id when known. Never retried automatically.
//  - Only a definite HTTP 4xx rejection of the POST (no order created) is final without an order reference.
//  - The API key is held in memory, sent only in the Authorization header to an allowlisted host, never logged.
import { ZecError } from "../errors/zecError.js";
import { SYSTEM_PROMPT } from "./reviewer.js";

export const OVERPAY_BASE_URL = "https://overpay.com/api/v1";
export const OVERPAY_HOSTS = Object.freeze(["overpay.com"]);
export const OVERPAY_LISTING_ID = "7d695e95-6c9c-5a26-a685-57fec7f8bfad"; // "AI Inference" (validated in SPIKE_REPORT_B)
export const OVERPAY_MODEL = "~anthropic/claude-haiku-latest";
// Output limit. Observed: the first order (max_tokens 1500) spent every output token on reasoning and returned empty text.
// Worst case at 4000 output tokens and a 5000-token input, using the rate card ($0.125/M input, $0.50/M output, +20%):
// about $0.0026, i.e. 0.26 cent, below the 1-cent authorization.
export const OVERPAY_MAX_TOKENS = 4000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const FAILED_FULFILLMENT = Object.freeze(["failed", "cancelled", "canceled", "rejected", "refunded"]);

function unknownOutcome(code, message, providerRef = null) {
  const e = new ZecError(code, message);
  e.unknownOutcome = true;
  e.providerRef = providerRef;
  return e;
}

function definiteFailure(code, message, { retryable = false, providerRef = null } = {}) {
  const e = new ZecError(code, message);
  e.retryable = retryable;
  e.providerRef = providerRef;
  return e;
}

export class OverpayProvider {
  constructor({
    apiKey, fetchImpl = globalThis.fetch, baseUrl = OVERPAY_BASE_URL, listingId = OVERPAY_LISTING_ID,
    timeoutMs = 10_000, pollIntervalMs = 1_000, pollTimeoutMs = 30_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {}) {
    if (!apiKey || typeof apiKey !== "string") throw new ZecError("live_ai_key_missing", "Overpay API key is not configured");
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || !OVERPAY_HOSTS.includes(url.hostname)) {
      throw new ZecError("host_not_allowed", "Overpay base URL must be https on an allowlisted host");
    }
    this.name = "overpay";
    this._apiKey = apiKey; // memory only: never logged, never serialized
    this._fetch = fetchImpl;
    this._base = baseUrl.replace(/\/$/, "");
    this._listingId = listingId;
    this._timeoutMs = timeoutMs;
    this._pollIntervalMs = pollIntervalMs;
    this._pollTimeoutMs = pollTimeoutMs;
    this._sleep = sleep;
  }

  toJSON() { return { name: this.name, listing_id: this._listingId, model: OVERPAY_MODEL }; }

  async _request(method, path, { body, idempotencyKey } = {}) {
    const headers = { Authorization: `Bearer ${this._apiKey}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    let res;
    try {
      res = await this._fetch(`${this._base}${path}`, {
        method, headers, redirect: "error", credentials: "omit",
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this._timeoutMs),
      });
    } catch (err) {
      // No HTTP response: the request may or may not have reached Overpay.
      throw { networkError: true, cause: err.name };
    }
    const text = await readBounded(res);
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json };
  }

  /** Public, free, read-only: listing minimum authorization. Nothing is spent. */
  async verifyListing(maxCents) {
    let r;
    try {
      r = await this._request("GET", `/listings/${this._listingId}`);
    } catch {
      throw definiteFailure("listing_unreachable", "could not verify the Overpay listing; nothing was sent", { retryable: true });
    }
    if (r.status !== 200 || !r.json) throw definiteFailure("listing_unverified", `listing check returned HTTP ${r.status}; nothing was sent`, { retryable: true });
    const min = r.json.min_authorization_cents ?? r.json.data?.min_authorization_cents;
    if (!Number.isFinite(min)) throw definiteFailure("listing_unverified", "listing has no min_authorization_cents; nothing was sent", { retryable: true });
    if (min > maxCents) throw definiteFailure("listing_min_exceeds_cap", `listing minimum ${min}c exceeds cap ${maxCents}c; nothing was sent`);
    return min;
  }

  /**
   * Complete one paid inference. Returns { text, meta } where text is the model output (to be schema-validated).
   * onSubmitted(ref) is called as soon as the order id is known, before polling.
   */
  async complete({ input, modelId = OVERPAY_MODEL, maxCents = 1, idempotencyKey, onSubmitted = () => {} }) {
    if (modelId !== OVERPAY_MODEL) throw new ZecError("model_not_allowed", "live model is fixed by configuration");
    if (!Number.isSafeInteger(maxCents) || maxCents < 1 || maxCents > 1) throw new ZecError("cap_exceeded", "live AI cap is exactly 1 cent (USD 0.01)");
    if (!/^[0-9a-f]{64}$/.test(idempotencyKey ?? "")) throw new ZecError("idempotency_key_invalid", "idempotency key must be a 64-char hex ledger key");

    await this.verifyListing(maxCents);

    const prompt = `${SYSTEM_PROMPT}\n\n${JSON.stringify(input)}`;
    const body = {
      listing_id: this._listingId,
      pay: "merchant_credits",
      authorization_cents: maxCents,
      buyer_note: JSON.stringify({ model: modelId, prompt, max_tokens: OVERPAY_MAX_TOKENS }),
    };

    // ---- the only paid request. Never repeated by this code. ----
    let r;
    try {
      r = await this._request("POST", "/orders", { body, idempotencyKey });
    } catch {
      throw unknownOutcome("order_outcome_unknown", "order request failed in transit; outcome unknown, reconcile before any retry");
    }
    if (r.status === 429) throw definiteFailure("provider_rate_limited", "Overpay rate limit; no order was created", { retryable: true });
    if (r.status >= 400 && r.status < 500) throw definiteFailure("provider_rejected", `Overpay rejected the order (HTTP ${r.status}); no order was created`);
    if (r.status !== 201 && r.status !== 200) throw unknownOutcome("order_outcome_unknown", `unexpected HTTP ${r.status} on order creation; reconcile before any retry`);
    const orderId = r.json?.data?.id;
    if (typeof orderId !== "string" || !orderId) throw unknownOutcome("order_outcome_unknown", "order response has no order id; reconcile before any retry");
    onSubmitted(orderId);

    // ---- poll (GET only) until delivered ----
    const deadline = Date.now() + this._pollTimeoutMs;
    for (;;) {
      let g;
      try {
        g = await this._request("GET", `/orders/${orderId}`);
      } catch {
        throw unknownOutcome("order_outcome_unknown", "order status check failed; order exists, reconcile later", orderId);
      }
      const order = g.json?.data;
      if (g.status === 200 && order) {
        if (order.fulfillment_status === "delivered") return parseDelivered(order, orderId);
        if (FAILED_FULFILLMENT.includes(order.fulfillment_status)) {
          throw definiteFailure("provider_order_failed", `order ended with fulfillment_status ${order.fulfillment_status}`, { providerRef: orderId });
        }
      }
      if (Date.now() >= deadline) {
        throw unknownOutcome("order_not_delivered", "order not delivered within the poll window; reconcile later", orderId);
      }
      await this._sleep(this._pollIntervalMs);
    }
  }

  /** GET-only reconciliation of an order whose outcome is unknown. Never creates an order. */
  async fetchOrder(ref) {
    if (!/^[0-9a-f-]{36}$/.test(ref ?? "")) throw new ZecError("provider_ref_invalid", "invalid order reference");
    const g = await this._request("GET", `/orders/${ref}`);
    const order = g.json?.data;
    if (g.status !== 200 || !order) throw new ZecError("reconcile_unavailable", `order status unavailable (HTTP ${g.status})`);
    if (order.fulfillment_status === "delivered") return { state: "delivered", ...parseDelivered(order, ref) };
    if (FAILED_FULFILLMENT.includes(order.fulfillment_status)) return { state: "failed", providerRef: ref, fulfillment: order.fulfillment_status };
    return { state: "pending", providerRef: ref, fulfillment: order.fulfillment_status ?? "unknown" };
  }
}

function parseDelivered(order, orderId) {
  let content = order.delivered_content;
  if (typeof content === "string") {
    try { content = JSON.parse(content); } catch { throw definiteFailure("provider_content_invalid", "delivered content is not JSON", { providerRef: orderId }); }
  }
  if (!content || typeof content.description !== "string") {
    throw definiteFailure("provider_content_invalid", "delivered content has no text", { providerRef: orderId });
  }
  const cost = Number.isFinite(order.captured_cents) ? order.captured_cents : (Number.isFinite(content.charged_cents) ? content.charged_cents : null);
  return {
    text: content.description,
    meta: { providerRef: orderId, costCents: cost, model: typeof content.model === "string" ? content.model : null, usage: content.usage ?? null },
  };
}

async function readBounded(res) {
  const reader = res.body?.getReader?.();
  if (!reader) return (await res.text()).slice(0, MAX_RESPONSE_BYTES);
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new ZecError("response_too_large", "Overpay response exceeds limit"); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}
