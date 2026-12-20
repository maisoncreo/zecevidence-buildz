// Inference ledger: at most one paid provider call per idempotency key (ARCHITECTURE.md 4.5).
import { createHash, randomUUID } from "node:crypto";
import { getRow, allRows } from "../store/db.js";
import { ZecError } from "../errors/zecError.js";

export function idempotencyKey(parts) {
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/**
 * Reserve a call before contacting the provider.
 * Returns { id, reuse: boolean }. reuse=true means a succeeded call exists: do NOT call again.
 */
/** Calls that may have reached a paid provider: counted against the live order budget. */
export function submittedCount(db, provider, excludeId = null) {
  const r = getRow(db, `SELECT COUNT(*) AS n FROM inference_calls WHERE provider = ? AND id IS NOT ?
    AND (provider_ref IS NOT NULL OR status IN ('in_flight','succeeded','unknown_outcome'))`, provider, excludeId);
  return Number(r.n);
}

function checkBudget(db, { provider, budget, excludeId }) {
  if (!budget) return;
  if (submittedCount(db, provider, excludeId) >= budget.max) {
    throw new ZecError("live_budget_exhausted", `live order budget of ${budget.max} paid order(s) is used up`);
  }
}

export function reserve(db, { key, reviewId, provider, modelId, promptVersion, maxCents, mode, now, capCents, budget = null }) {
  if (maxCents > capCents) throw new ZecError("cap_exceeded", `authorization ${maxCents}c exceeds per-call cap ${capCents}c`);
  const row = getRow(db, "SELECT * FROM inference_calls WHERE idempotency_key = ?", key);
  if (row) {
    if (row.status === "succeeded") return { id: row.id, reuse: true, row };
    if (row.status === "in_flight") throw new ZecError("inference_in_flight", "a call with this key is in flight");
    if (row.status === "unknown_outcome") throw new ZecError("unknown_outcome_requires_reconcile", "previous outcome unknown; reconcile before retry");
    if (row.status === "failed_final") throw new ZecError("provider_rejected", "previous attempt failed finally");
    if (row.status === "failed_retryable") {
      checkBudget(db, { provider, budget, excludeId: row.id });
      db.prepare("UPDATE inference_calls SET status='in_flight', attempt = attempt + 1, started_at = ?, error_code = NULL WHERE id = ?")
        .run(now, row.id);
      return { id: row.id, reuse: false, row: { ...row, status: "in_flight" } };
    }
  }
  checkBudget(db, { provider, budget, excludeId: null });
  const id = `inf_${randomUUID()}`;
  db.prepare(`INSERT INTO inference_calls (id, idempotency_key, review_id, provider, model_id, prompt_version,
      status, attempt, max_authorization_cents, started_at, mode)
      VALUES (?,?,?,?,?,?, 'in_flight', 1, ?, ?, ?)`)
    .run(id, key, reviewId, provider, modelId, promptVersion, maxCents, now, mode);
  return { id, reuse: false };
}

/** Record the order reference as soon as the provider accepted the order (before polling). */
export function setProviderRef(db, id, providerRef) {
  db.prepare("UPDATE inference_calls SET provider_ref = ? WHERE id = ? AND provider_ref IS NULL").run(providerRef, id);
}

/**
 * Move a call out of `from` (default in_flight) to a terminal or unknown status.
 * Provider references are kept once set. Illegal transitions throw.
 */
export function complete(db, id, { status, costCents = null, errorCode = null, finishedAt, providerRef = null, from = ["in_flight"] }) {
  const marks = from.map(() => "?").join(",");
  const r = db.prepare(`UPDATE inference_calls SET status=?, cost_cents_observed=COALESCE(?, cost_cents_observed), error_code=?,
      finished_at=?, provider_ref=COALESCE(?, provider_ref) WHERE id=? AND status IN (${marks})`)
    .run(status, costCents, errorCode, finishedAt, providerRef, id, ...from);
  if (Number(r.changes) !== 1) throw new ZecError("illegal_transition", "call was not in an expected state");
}

/** On process start: any in_flight call has an unknown outcome. It is never retried automatically. */
export function recoverStale(db, now) {
  const r = db.prepare("UPDATE inference_calls SET status='unknown_outcome', finished_at=? WHERE status='in_flight'").run(now);
  return Number(r.changes);
}

export function listCalls(db, reviewId) {
  return allRows(db, "SELECT id, status, attempt, provider, model_id, max_authorization_cents, cost_cents_observed, error_code, mode, provider_ref FROM inference_calls WHERE review_id = ? ORDER BY started_at", reviewId);
}
