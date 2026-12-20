// Service layer. Maps 1:1 to the service interfaces in API_CONTRACT.md section 1.
import { randomUUID, createHash } from "node:crypto";
import { tx, getRow, allRows, changes } from "../store/db.js";
import { ZecError } from "../errors/zecError.js";
import { parseZat, formatZat } from "../domain/money.js";
import { classify } from "../domain/matching.js";
import { canTransition } from "../domain/invoiceStates.js";
import { validateCriteria } from "../validation/criteria.js";
import { runChecks, ENGINE_VERSION } from "../validation/engine.js";
import { collectEvidenceDetailed, COLLECTOR_VERSION } from "../evidence/collector.js";
import { compareEvidence, compareCriteria, revalidateFindings } from "./revision.js";
import { signPack, canonicalize } from "../evidence/pack.js";
import { buildAiInput, validateFindings, PROMPT_VERSION } from "../ai/reviewer.js";
import { idempotencyKey, reserve, complete as completeCall, listCalls, setProviderRef } from "../ai/inferenceLedger.js";

const COMMIT_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Delivered output that failed validation: final, with the rejection codes kept for the audit. */
function findingsRejected(rejected) {
  const e = new ZecError("findings_all_rejected", `provider delivered output but no finding passed validation (${rejected.map((r) => r.code).join(", ")})`);
  e.rejected = rejected;
  return e;
}

const round = (x) => Math.round(x * 1e6) / 1e6;

export class ZecEvidence {
  constructor({ db, now = () => new Date().toISOString(), addressProvider, aiCapCents = 25, aiContextBudget = 5000, mode = "fixture" }) {
    this.aiContextBudget = aiContextBudget;
    this.db = db;
    this.now = now;
    this.addressProvider = addressProvider;
    this.aiCapCents = aiCapCents;
    this.mode = mode;
  }

  // ---- 1. review job -------------------------------------------------------
  createReview({ repo, commit_sha, criteria, mode = this.mode }) {
    if (typeof repo !== "string" || !REPO_RE.test(repo)) throw new ZecError("invalid_repo", "repo must be owner/name");
    if (typeof commit_sha !== "string" || !COMMIT_RE.test(commit_sha)) throw new ZecError("invalid_commit_sha", "commit must be a full lowercase 40-hex SHA");
    validateCriteria(criteria);
    if (mode !== "live" && mode !== "fixture") throw new ZecError("invalid_mode", "mode must be live or fixture");
    const [owner, name] = repo.split("/");
    const existing = getRow(this.db, "SELECT * FROM reviews WHERE repo_owner=? AND repo_name=? AND commit_sha=? AND criteria_version=? AND revision_no=1",
      owner, name, commit_sha, criteria.criteria_version);
    if (existing) {
      // Same pinned commit and version label but different criteria text: refuse rather than silently return the old review.
      if (existing.criteria_json !== JSON.stringify(criteria)) throw new ZecError("criteria_version_conflict", "this criteria version already exists with different content; change criteria_version");
      return existing; // same pinned state and criteria: same review
    }
    const row = {
      id: `rev_${randomUUID()}`, repo_owner: owner, repo_name: name, commit_sha,
      criteria_version: criteria.criteria_version, criteria_json: JSON.stringify(criteria), mode,
      status: "draft", created_at: this.now(),
    };
    this.db.prepare(`INSERT INTO reviews (id, repo_owner, repo_name, commit_sha, criteria_version, criteria_json, mode, status, created_at)
      VALUES (@id, @repo_owner, @repo_name, @commit_sha, @criteria_version, @criteria_json, @mode, @status, @created_at)`).run(row);
    return row;
  }

  getReview(id) {
    const r = getRow(this.db, "SELECT * FROM reviews WHERE id=?", id);
    if (!r) throw new ZecError("review_not_found", `no review ${id}`);
    return r;
  }

  criteriaOf(review) { return JSON.parse(review.criteria_json); }

  /** The original review that owns the payment. A revision inherits it; it never gets its own invoice. */
  rootOf(review) { return review.base_review_id ? this.getReview(review.base_review_id) : review; }

  /**
   * A new revision of an original review: same repo, commit and criteria, linked by base_review_id.
   * The original review, its evidence, results, decision and pack are not touched.
   */
  createRevision(reviewId) {
    const base = this.getReview(reviewId);
    if (base.base_review_id) throw new ZecError("revision_of_revision", "create the revision from the original review");
    return tx(this.db, () => {
      const next = getRow(this.db, "SELECT MAX(revision_no) + 1 AS n FROM reviews WHERE id=? OR base_review_id=?", base.id, base.id).n;
      const row = {
        id: `rev_${randomUUID()}`, repo_owner: base.repo_owner, repo_name: base.repo_name, commit_sha: base.commit_sha,
        criteria_version: base.criteria_version, criteria_json: base.criteria_json, mode: base.mode, status: "draft",
        created_at: this.now(), base_review_id: base.id, revision_no: next,
      };
      this.db.prepare(`INSERT INTO reviews (id, repo_owner, repo_name, commit_sha, criteria_version, criteria_json, mode, status, created_at, base_review_id, revision_no)
        VALUES (@id, @repo_owner, @repo_name, @commit_sha, @criteria_version, @criteria_json, @mode, @status, @created_at, @base_review_id, @revision_no)`).run(row);
      return row;
    });
  }

  revisionsOf(reviewId) {
    return allRows(this.db, "SELECT id, revision_no, created_at, status FROM reviews WHERE base_review_id=? ORDER BY revision_no", reviewId);
  }

  /** A human decision freezes a review: its evidence and checks are never replaced in place. */
  assertNotDecided(reviewId) {
    if (this.latestDecision(reviewId)) {
      throw new ZecError("review_decided", "this review has a human decision and is preserved; create a revision to re-check it");
    }
  }

  // ---- 2. evidence ---------------------------------------------------------
  async collectEvidence(reviewId, source) {
    const review = this.getReview(reviewId);
    if (source.mode !== review.mode) throw new ZecError("mode_mismatch", `review is ${review.mode}, source is ${source.mode}; no silent fallback`);
    this.assertNotDecided(reviewId);
    const observedAt = this.now();
    const { items, completeness } = await collectEvidenceDetailed({ review, criteria: this.criteriaOf(review), source, observedAt });
    return tx(this.db, () => {
      this.db.prepare(`INSERT INTO collection_runs (review_id, collector_version, endpoint, filter, pages_fetched, runs_observed, total_count, complete, reason, mode, observed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(reviewId, completeness.collector_version, completeness.endpoint, completeness.filter ?? null,
        completeness.pages_fetched, completeness.runs_observed, completeness.total_count, completeness.complete ? 1 : 0, completeness.reason, source.mode, observedAt);
      let inserted = 0;
      for (const e of items) {
        const r = this.db.prepare(`INSERT OR IGNORE INTO evidence_items
          (id, review_id, kind, path, blob_sha, content_sha256, line_start, line_end, excerpt, truncated, source_url, observed_at, mode)
          VALUES (@id, @review_id, @kind, @path, @blob_sha, @content_sha256, @line_start, @line_end, @excerpt, @truncated, @source_url, @observed_at, @mode)`).run(e);
        inserted += changes(r);
      }
      this.db.prepare("UPDATE reviews SET status='evidence_collected' WHERE id=?").run(reviewId);
      return { evidence_count: items.length, inserted, mode: source.mode, completeness: this.collectionOf(reviewId) };
    });
  }

  evidenceOf(reviewId) {
    return allRows(this.db, "SELECT * FROM evidence_items WHERE review_id=? ORDER BY kind, path, id", reviewId);
  }

  // ---- 3. checks -----------------------------------------------------------
  runChecks(reviewId) {
    const review = this.getReview(reviewId);
    this.assertNotDecided(reviewId);
    const criteria = this.criteriaOf(review);
    const results = runChecks({ review, criteria, evidence: this.evidenceOf(reviewId) });
    return tx(this.db, () => {
      this.db.prepare("DELETE FROM check_results WHERE review_id=? AND engine_version=?").run(reviewId, ENGINE_VERSION);
      for (const r of results) {
        this.db.prepare(`INSERT INTO check_results (review_id, criterion_id, outcome, evidence_ids, reason, engine_version)
          VALUES (?,?,?,?,?,?)`).run(reviewId, r.criterion_id, r.outcome, JSON.stringify(r.evidence_ids), r.reason, r.engine_version);
      }
      this.db.prepare("UPDATE reviews SET status='checked' WHERE id=?").run(reviewId);
      return { results };
    });
  }

  /** Results of the most recently stored engine for this review (stored results are never overwritten by a newer engine). */
  checksOf(reviewId) {
    const latest = getRow(this.db, "SELECT engine_version FROM check_results WHERE review_id=? ORDER BY id DESC LIMIT 1", reviewId);
    if (!latest) return [];
    return allRows(this.db, "SELECT criterion_id, outcome, evidence_ids, reason, engine_version FROM check_results WHERE review_id=? AND engine_version=? ORDER BY criterion_id", reviewId, latest.engine_version)
      .map((r) => ({ ...r, evidence_ids: JSON.parse(r.evidence_ids) }));
  }

  /** Completeness of the latest check-run collection, or null for collections made before it was recorded. */
  collectionOf(reviewId) {
    const r = getRow(this.db, "SELECT * FROM collection_runs WHERE review_id=? ORDER BY id DESC LIMIT 1", reviewId);
    if (!r) return null;
    return { collector_version: r.collector_version, endpoint: r.endpoint, filter: r.filter, pages_fetched: r.pages_fetched, runs_observed: r.runs_observed, total_count: r.total_count, complete: r.complete === 1, reason: r.reason, observed_at: r.observed_at };
  }

  // ---- 4. invoices ---------------------------------------------------------
  createInvoice(reviewId, { expected_zat, expected_zec, ttl_hours = 24 }) {
    const review = this.getReview(reviewId);
    if (review.base_review_id) throw new ZecError("payment_inherited", "this revision inherits the payment of its original review; no invoice is created for it");
    if (!this.checksOf(reviewId).length) throw new ZecError("review_not_checked", "run checks before creating an invoice");
    const zat = expected_zat ?? (expected_zec !== undefined ? parseZat(expected_zec) : null);
    if (!Number.isSafeInteger(zat) || zat <= 0) throw new ZecError("invalid_amount", "expected amount must be a positive integer zatoshi");
    // Address allocation and the invoice row commit together, or not at all.
    return tx(this.db, () => {
      const id = `inv-${randomUUID().slice(0, 8)}`;
      const address = this.addressProvider.allocate(id);
      const createdAt = this.now();
      const expiresAt = new Date(Date.parse(createdAt) + ttl_hours * 3600_000).toISOString();
      const row = {
        id, review_id: reviewId, address, expected_zat: zat, pool: "ironwood",
        state: "awaiting_payment", expires_at: expiresAt, mode: this.mode, created_at: createdAt,
      };
      this.db.prepare(`INSERT INTO invoices (id, review_id, address, expected_zat, pool, state, expires_at, mode, created_at)
        VALUES (@id, @review_id, @address, @expected_zat, @pool, @state, @expires_at, @mode, @created_at)`).run(row);
      this.db.prepare("UPDATE reviews SET status='awaiting_payment' WHERE id=?").run(reviewId);
      return this.publicInvoice(row.id);
    });
  }

  invoicesOf(reviewId) {
    const root = this.rootOf(this.getReview(reviewId));
    return allRows(this.db, "SELECT * FROM invoices WHERE review_id=? ORDER BY created_at", root.id);
  }

  publicInvoice(id) {
    const r = getRow(this.db, "SELECT * FROM invoices WHERE id=?", id);
    if (!r) throw new ZecError("invoice_not_found", `no invoice ${id}`);
    const obs = getRow(this.db, "SELECT confirmations, verdict FROM observations WHERE invoice_id=? AND verdict='paid' ORDER BY confirmations DESC LIMIT 1", id);
    return {
      id: r.id, review_id: r.review_id, address: r.address, expected_zat: r.expected_zat,
      expected_zec: formatZat(r.expected_zat), pool: r.pool, state: r.state,
      confirmations: obs ? obs.confirmations : 0, paid_txid: r.paid_txid, expires_at: r.expires_at, mode: r.mode,
      zip321: `zcash:${r.address}?amount=${formatZat(r.expected_zat)}`,
    };
  }

  // ---- 5. watch-only reconciliation ---------------------------------------
  /**
   * Apply one snapshot of watch-only outputs. Deterministic and idempotent: running it twice
   * on the same snapshot changes nothing the second time.
   */
  reconcile(feed) {
    const tip = feed.tip();
    const outs = feed.outputs();
    const now = this.now();
    return tx(this.db, () => {
      const summary = { tip, applied: [], unchanged: [], orphaned: [], expired: [] };
      this.db.prepare("INSERT INTO sync_runs (chain_tip, mode, started_at, finished_at, outcome) VALUES (?,?,?,?,?)")
        .run(tip, feed.mode(), now, now, "ok");
      const byAddress = new Map(allRows(this.db, "SELECT * FROM invoices").map((i) => [i.address, i]));
      const seenByInvoice = new Map();

      for (const o of outs) {
        const inv = byAddress.get(o.toAddress);
        if (!inv) continue; // not one of our invoice addresses: never considered
        const conf = tip - o.height + 1;
        const bound = getRow(this.db, "SELECT 1 AS x FROM invoices WHERE paid_txid=? AND id<>?", o.txid, inv.id);
        let verdict = classify({
          toAddress: o.toAddress, invoiceAddress: inv.address, expectedZat: inv.expected_zat,
          zat: o.zat, pool: o.pool, confirmations: conf, invoicePaid: inv.state === "paid",
          invoicePaidTxid: inv.paid_txid, txid: o.txid, txidBoundElsewhere: !!bound,
        });
        if (["expired", "expired_pending"].includes(inv.state) && (verdict === "paid" || verdict === "pending_confirmations")) {
          verdict = "late_payment_review";
        }
        const state = conf >= 2 ? "confirmed" : "seen_mined";
        const prev = getRow(this.db, "SELECT verdict, state FROM observations WHERE txid=? AND invoice_id=?", o.txid, inv.id);
        this.db.prepare(`INSERT INTO observations (txid, invoice_id, height, zat, pool, to_address, confirmations, state, verdict, first_seen_at, last_seen_tip)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(txid, invoice_id) DO UPDATE SET confirmations=excluded.confirmations, state=excluded.state,
            last_seen_tip=excluded.last_seen_tip, verdict=excluded.verdict`)
          .run(o.txid, inv.id, o.height, o.zat, o.pool, o.toAddress, conf, state, verdict, now, tip);
        const applied = this.applyVerdict(inv, o, verdict, now);
        if (!seenByInvoice.has(inv.id)) seenByInvoice.set(inv.id, new Set());
        seenByInvoice.get(inv.id).add(o.txid);
        const entry = { txid: o.txid, invoice_id: inv.id, verdict: applied.verdict, zat: o.zat, confirmations: conf };
        if (!prev || prev.verdict !== applied.verdict || prev.state !== state) summary.applied.push(entry);
        else summary.unchanged.push(entry);
        byAddress.set(inv.address, this.invoiceRow(inv.id));
      }

      // Reorg: observations no longer present in the snapshot are orphaned.
      for (const o of allRows(this.db, "SELECT * FROM observations WHERE state <> 'orphaned'")) {
        if (seenByInvoice.get(o.invoice_id)?.has(o.txid)) continue;
        this.db.prepare("UPDATE observations SET state='orphaned', verdict=verdict WHERE txid=? AND invoice_id=?").run(o.txid, o.invoice_id);
        const inv = this.invoiceRow(o.invoice_id);
        if (inv.state === "pending_confirmations") this.setState(inv, "awaiting_payment", "engine");
        if (inv.state === "paid" && inv.paid_txid === o.txid) {
          this.setState(inv, "needs_review", "engine");
          summary.orphaned.push({ txid: o.txid, invoice_id: inv.id, action: "paid_invalidated_needs_review" });
        } else {
          summary.orphaned.push({ txid: o.txid, invoice_id: inv.id, action: "observation_orphaned" });
        }
      }

      // Expiry (time-based only; never a substitute for chain confirmations).
      for (const inv of allRows(this.db, "SELECT * FROM invoices WHERE state IN ('awaiting_payment','pending_confirmations') AND expires_at <= ?", now)) {
        const next = inv.state === "awaiting_payment" ? "expired" : "expired_pending";
        this.setState(inv, next, "engine");
        summary.expired.push({ invoice_id: inv.id, state: next });
      }
      return summary;
    });
  }

  invoiceRow(id) { return getRow(this.db, "SELECT * FROM invoices WHERE id=?", id); }

  setState(inv, to, actor) {
    if (!canTransition(inv.state, to, actor)) {
      throw new ZecError("illegal_transition", `${inv.id}: ${inv.state} -> ${to} not allowed for ${actor}`);
    }
    const r = this.db.prepare("UPDATE invoices SET state=? WHERE id=? AND state=?").run(to, inv.id, inv.state);
    if (changes(r) !== 1) throw new ZecError("illegal_transition", `${inv.id}: state changed concurrently`);
    inv.state = to;
  }

  applyVerdict(inv, o, verdict, now) {
    const current = this.invoiceRow(inv.id);
    if (verdict === "pending_confirmations" && current.state === "awaiting_payment") {
      this.setState(current, "pending_confirmations", "engine");
    }
    if (verdict === "paid") {
      if (current.state === "paid" && current.paid_txid === o.txid) return { verdict: "paid" };
      if (current.state === "awaiting_payment") this.setState(current, "pending_confirmations", "engine");
      const cur = this.invoiceRow(inv.id);
      if (cur.state === "pending_confirmations") {
        const r = this.db.prepare("UPDATE invoices SET state='paid', paid_txid=?, paid_at=? WHERE id=? AND state='pending_confirmations' AND paid_txid IS NULL")
          .run(o.txid, now, inv.id);
        if (changes(r) === 1) {
          this.db.prepare("UPDATE observations SET verdict='paid' WHERE txid=? AND invoice_id=?").run(o.txid, inv.id);
          return { verdict: "paid" };
        }
      }
      this.db.prepare("UPDATE observations SET verdict='ignored_invoice_already_paid' WHERE txid=? AND invoice_id=?").run(o.txid, inv.id);
      return { verdict: "ignored_invoice_already_paid" };
    }
    if (["underpaid", "overpaid_review", "late_payment_review"].includes(verdict)) {
      if (["awaiting_payment", "pending_confirmations", "expired", "expired_pending"].includes(current.state)) {
        this.setState(current, "needs_review", "engine");
      }
      // An extra payment to an already-paid invoice is recorded for review; the paid state is kept.
    }
    return { verdict };
  }

  /** Human resolution of needs_review (the only route to paid from review). */
  resolveInvoice(invoiceId, { to, reviewer, justification }) {
    if (!justification || justification.length < 20) throw new ZecError("justification_required", "resolution needs a justification of at least 20 characters");
    const inv = this.invoiceRow(invoiceId);
    if (!inv) throw new ZecError("invoice_not_found", `no invoice ${invoiceId}`);
    if (!canTransition(inv.state, to, "human")) throw new ZecError("illegal_transition", `${inv.state} -> ${to} not allowed`);
    if (to === "paid") throw new ZecError("illegal_transition", "paid from review requires a matching on-chain observation; not supported by this build");
    this.setState(inv, to, "human");
    return { invoice_id: invoiceId, state: to, reviewer };
  }

  // ---- 6. AI review (gated by payment) ------------------------------------
  async runInference(reviewId, { provider, modelId = "fixture-model", maxCents = 25, liveOrderBudget = null }) {
    const review = this.getReview(reviewId);
    if (review.base_review_id) {
      throw new ZecError("revision_ai_not_authorized", "no new AI order is placed for a revision; its original findings are revalidated against the revision evidence");
    }
    const paid = getRow(this.db, "SELECT * FROM invoices WHERE review_id=? AND state='paid'", reviewId);
    if (!paid) throw new ZecError("payment_required", "AI review runs only after an invoice is paid");
    const criteria = this.criteriaOf(review);
    const evidence = this.evidenceOf(reviewId);
    const checks = this.checksOf(reviewId);
    const built = buildAiInput({ review, criteria, evidence, checks, budgetTokens: this.aiContextBudget });
    const input = built.input;
    const citable = built.citable_ids;
    const evidencePackHash = sha256(canonicalize(evidence.map((e) => [e.id, e.content_sha256, e.truncated])));
    const key = idempotencyKey([reviewId, review.criteria_version, evidencePackHash, modelId, PROMPT_VERSION, built.stats.context_sha256]);
    const budget = provider.name === "overpay" ? { provider: "overpay", max: liveOrderBudget ?? 0 } : null;
    const reservation = reserve(this.db, {
      key, reviewId, provider: provider.name, modelId, promptVersion: PROMPT_VERSION,
      maxCents, mode: this.mode, now: this.now(), capCents: this.aiCapCents, budget,
    });
    if (reservation.reuse) return { call_id: reservation.id, reused: true, findings: this.findingsOf(reviewId, reservation.id) };
    let meta = {};
    let accepted;
    let rejected;
    try {
      const res = await provider.complete({
        input, modelId, maxCents, idempotencyKey: key,
        onSubmitted: (ref) => setProviderRef(this.db, reservation.id, ref),
      });
      const raw = typeof res === "string" ? res : res.text;
      meta = typeof res === "string" ? {} : (res.meta ?? {});
      ({ accepted, rejected } = validateFindings(raw, citable));
      // Delivery succeeded, validation did not: a response whose findings are all rejected is not an AI review.
      if (accepted.length === 0 && rejected.length > 0) {
        throw findingsRejected(rejected);
      }
    } catch (err) {
      // Ambiguous after a possible submission: never retried automatically; reconcile reads the order only.
      // Definite pre-send failure: retryable. Anything else (schema-invalid, rejected order): final.
      const status = err.unknownOutcome ? "unknown_outcome" : err.retryable ? "failed_retryable" : "failed_final";
      completeCall(this.db, reservation.id, {
        status, errorCode: err.code ?? "provider_error", finishedAt: this.now(),
        providerRef: err.providerRef ?? meta.providerRef ?? null, costCents: meta.costCents ?? null,
      });
      throw err;
    }
    return tx(this.db, () => {
      this.storeFindings(reviewId, reservation.id, accepted);
      completeCall(this.db, reservation.id, {
        status: "succeeded", costCents: meta.costCents ?? null, providerRef: meta.providerRef ?? null, finishedAt: this.now(),
      });
      return { call_id: reservation.id, reused: false, accepted: accepted.length, rejected, cost_cents: meta.costCents ?? null, context: built.stats };
    });
  }

  /** Citable IDs for a review: the same deterministic context the provider was given. */
  citableFor(reviewId) {
    const review = this.getReview(reviewId);
    return buildAiInput({ review, criteria: this.criteriaOf(review), evidence: this.evidenceOf(reviewId), checks: this.checksOf(reviewId), budgetTokens: this.aiContextBudget }).citable_ids;
  }

  storeFindings(reviewId, callId, accepted) {
    for (const f of accepted) {
      this.db.prepare(`INSERT INTO findings (id, review_id, inference_call_id, severity, claim, evidence_ids, limitation, remediation)
        VALUES (?,?,?,?,?,?,?,?)`).run(`fnd_${randomUUID()}`, reviewId, callId, f.severity, f.claim, JSON.stringify(f.evidence_ids), f.limitation, f.remediation);
    }
  }

  /**
   * Read-only reconciliation of an unknown_outcome call: GET the existing order, never POST.
   * Delivered => findings are stored as the call's result. Failed => final. Still pending => stays unknown.
   */
  async reconcileInference(reviewId, callId, provider) {
    const row = getRow(this.db, "SELECT * FROM inference_calls WHERE id=? AND review_id=?", callId, reviewId);
    if (!row) throw new ZecError("inference_not_found", "no such inference call for this review");
    if (row.status !== "unknown_outcome") throw new ZecError("reconcile_not_needed", `call status is ${row.status}`);
    if (!row.provider_ref) throw new ZecError("reconcile_no_reference", "no provider order reference was recorded; nothing to reconcile");
    const evidence = this.evidenceOf(reviewId);
    const r = await provider.fetchOrder(row.provider_ref);
    if (r.state === "pending") return { call_id: callId, status: "unknown_outcome", fulfillment: r.fulfillment };
    if (r.state === "failed") {
      completeCall(this.db, callId, { status: "failed_final", errorCode: "provider_order_failed", finishedAt: this.now(), from: ["unknown_outcome"] });
      return { call_id: callId, status: "failed_final", fulfillment: r.fulfillment };
    }
    const { accepted, rejected } = validateFindings(r.text, this.citableFor(reviewId));
    if (accepted.length === 0 && rejected.length > 0) {
      completeCall(this.db, callId, { status: "failed_final", errorCode: "findings_all_rejected", costCents: r.meta.costCents, providerRef: r.meta.providerRef, finishedAt: this.now(), from: ["unknown_outcome"] });
      throw findingsRejected(rejected);
    }
    return tx(this.db, () => {
      this.storeFindings(reviewId, callId, accepted);
      completeCall(this.db, callId, { status: "succeeded", costCents: r.meta.costCents, providerRef: r.meta.providerRef, finishedAt: this.now(), from: ["unknown_outcome"] });
      return { call_id: callId, status: "succeeded", accepted: accepted.length, rejected, cost_cents: r.meta.costCents };
    });
  }

  findingsOf(reviewId, callId = null) {
    const rows = callId
      ? allRows(this.db, "SELECT * FROM findings WHERE review_id=? AND inference_call_id=? ORDER BY id", reviewId, callId)
      : allRows(this.db, "SELECT * FROM findings WHERE review_id=? ORDER BY id", reviewId);
    return rows.map((r) => ({ ...r, evidence_ids: JSON.parse(r.evidence_ids), source: "ai_interpretation" }));
  }

  // ---- 7. human decision ---------------------------------------------------
  recordDecision(reviewId, { outcome, reviewer, justification = null }) {
    this.getReview(reviewId);
    if (!["accepted", "rejected", "needs_work"].includes(outcome)) throw new ZecError("invalid_outcome", "outcome must be accepted, rejected or needs_work");
    if (!reviewer || typeof reviewer !== "string") throw new ZecError("invalid_reviewer", "reviewer identifier required");
    const checks = this.checksOf(reviewId);
    const failing = checks.filter((c) => c.outcome !== "PASS");
    const isOverride = outcome === "accepted" && failing.length > 0 ? 1 : 0;
    if (isOverride && (!justification || justification.length < 20)) {
      throw new ZecError("justification_required", "accepting despite FAIL or UNKNOWN checks needs a justification of at least 20 characters");
    }
    const summary = `PASS=${checks.filter((c) => c.outcome === "PASS").length};FAIL=${checks.filter((c) => c.outcome === "FAIL").length};UNKNOWN=${checks.filter((c) => c.outcome === "UNKNOWN").length}`;
    const row = { id: `dec_${randomUUID()}`, review_id: reviewId, reviewer, outcome, is_override: isOverride, justification, engine_outcome_summary: summary, created_at: this.now() };
    this.db.prepare(`INSERT INTO decisions (id, review_id, reviewer, outcome, is_override, justification, engine_outcome_summary, created_at)
      VALUES (@id, @review_id, @reviewer, @outcome, @is_override, @justification, @engine_outcome_summary, @created_at)`).run(row);
    this.db.prepare("UPDATE reviews SET status='decided' WHERE id=?").run(reviewId);
    return row;
  }

  latestDecision(reviewId) {
    return getRow(this.db, "SELECT * FROM decisions WHERE review_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", reviewId);
  }

  // ---- read models for the API and UI -------------------------------------
  /**
   * ZCASH-012 C4: actual ledgers only. Costs are USD cents as recorded by the provider (usage.cost).
   * Testnet TAZ is counted separately and carries no monetary value. Nothing here is a forecast.
   */
  businessSummary() {
    const calls = allRows(this.db, "SELECT ic.status AS status, ic.max_authorization_cents AS max_authorization_cents, ic.cost_cents_observed AS cost_cents_observed FROM inference_calls ic JOIN reviews r ON r.id = ic.review_id WHERE r.mode = ?", this.mode);
    const byStatus = {};
    let charged = 0, released = 0, unknownCost = 0;
    for (const c of calls) {
      byStatus[c.status] = (byStatus[c.status] ?? 0) + 1;
      if (c.cost_cents_observed === null || c.cost_cents_observed === undefined) { unknownCost += 1; continue; }
      charged += c.cost_cents_observed;
      released += Math.max(0, c.max_authorization_cents - c.cost_cents_observed);
    }
    const roots = allRows(this.db, "SELECT id FROM reviews WHERE mode = ? AND base_review_id IS NULL", this.mode);
    const decided = roots.filter((r) => this.latestDecision(r.id));
    const actualCost = actualCostState({ decidedCount: decided.length, callCount: calls.length, unknownCost, chargedCents: charged });
    const accepted = decided.filter((r) => this.latestDecision(r.id).outcome === "accepted").length;
    const paid = allRows(this.db, "SELECT i.id FROM invoices i JOIN reviews r ON r.id = i.review_id WHERE r.mode = ? AND i.state = 'paid'", this.mode).length;
    const failedAttempts = (byStatus.failed_final ?? 0) + (byStatus.failed_retryable ?? 0) + (byStatus.unknown_outcome ?? 0);
    return {
      mode: this.mode,
      units: { money: "USD cents (provider-reported usage.cost)", testnet: "Testnet TAZ: no monetary value, never revenue" },
      ai: {
        calls_total: calls.length, by_status: byStatus, failed_or_unknown_attempts: failedAttempts,
        charged_cents: round(charged), released_cents: round(released), released_complete: unknownCost === 0, calls_without_observed_cost: unknownCost,
      },
      // ZCASH-022: originals and revisions are counted separately. A revision carries no invoice or AI order of its own.
      reviews: { root_reviews: roots.length, revisions: allRows(this.db, "SELECT id FROM reviews WHERE mode = ? AND base_review_id IS NOT NULL", this.mode).length, decided: decided.length, accepted, not_accepted: decided.length - accepted },
      // ZCASH-024-R1: explicit states. An unknown order makes the whole derived cost UNKNOWN, never zero.
      actual_cost: actualCost,
      cost_per_decided_review_cents: actualCost.cents,
      testnet_payments: { paid_invoices: paid },
      note: "Historical spike orders run before this server are not in this ledger and are reported separately in the README.",
    };
  }

  listReviews() {
    return allRows(this.db, "SELECT id FROM reviews ORDER BY created_at DESC, id").map((r) => this.summaryOf(r.id));
  }

  /** Derived, never stored: the status is computed from the records that actually exist. */
  summaryOf(reviewId) {
    const review = this.getReview(reviewId);
    const evidence = this.evidenceOf(reviewId);
    const checks = this.checksOf(reviewId);
    const invoices = this.invoicesOf(reviewId).map((i) => this.publicInvoice(i.id));
    const calls = listCalls(this.db, reviewId);
    const decision = this.latestDecision(reviewId);
    const findings = this.findingsOf(reviewId);
    const paid = invoices.find((i) => i.state === "paid");
    const openInvoice = invoices.find((i) => ["awaiting_payment", "pending_confirmations"].includes(i.state));
    const reviewInvoice = invoices.find((i) => ["needs_review", "expired", "expired_pending"].includes(i.state));
    let status = "draft";
    if (review.base_review_id) {
      // A revision has no invoice or AI step of its own: its status reflects only its own records.
      if (decision) status = `decided_${decision.outcome}`;
      else if (checks.length) status = "checked";
      else if (evidence.length) status = "evidence_collected";
    } else if (decision) status = `decided_${decision.outcome}`;
    else if (paid && (calls.some((c) => c.status === "succeeded") || findings.length)) status = "ai_review_done";
    else if (paid) status = "paid_ready_for_ai";
    else if (reviewInvoice) status = "payment_needs_review";
    else if (openInvoice) status = openInvoice.state === "awaiting_payment" ? "awaiting_payment" : "payment_pending";
    else if (checks.length) status = "checked";
    else if (evidence.length) status = "evidence_collected";
    return {
      id: review.id, repo: `${review.repo_owner}/${review.repo_name}`, commit_sha: review.commit_sha,
      criteria_version: review.criteria_version, mode: review.mode, created_at: review.created_at,
      criteria: this.criteriaOf(review).items.map((i) => ({ id: i.id, title: i.title })),
      manual_criteria: this.criteriaOf(review).manual_criteria ?? [],
      status, evidence_count: evidence.length, checks, invoices, paid_invoice_id: paid?.id ?? null,
      base_review_id: review.base_review_id, revision_no: review.revision_no, revisions: this.revisionsOf(reviewId), collection: this.collectionOf(reviewId),
      ai_calls: calls, findings_count: findings.length, decision: decision ? { outcome: decision.outcome, reviewer: decision.reviewer, is_override: decision.is_override === 1, justification: decision.justification, created_at: decision.created_at } : null,
    };
  }

  evidenceSummary(reviewId) {
    return this.evidenceOf(reviewId).map(({ excerpt, ...e }) => ({ ...e, excerpt_preview: excerpt.slice(0, 600) }));
  }

  // ---- 7b. revisions: revalidation and comparison (no provider, no payment, no decision) ----
  revalidateRevision(revisionId) {
    const rev = this.getReview(revisionId);
    if (!rev.base_review_id) throw new ZecError("not_a_revision", "revalidation runs on a revision of an original review");
    const base = this.getReview(rev.base_review_id);
    const results = revalidateFindings(this.findingsOf(base.id), this.evidenceOf(base.id), this.evidenceOf(rev.id));
    return tx(this.db, () => {
      this.db.prepare("DELETE FROM finding_revalidations WHERE review_id=?").run(rev.id);
      for (const r of results) {
        this.db.prepare(`INSERT INTO finding_revalidations (review_id, finding_id, status, evidence_map, unmapped_ids, reason, created_at)
          VALUES (?,?,?,?,?,?,?)`).run(rev.id, r.finding_id, r.status, JSON.stringify(r.evidence_map), JSON.stringify(r.unmapped_ids), r.reason, this.now());
      }
      return { revision_id: rev.id, total: results.length, carried_forward: results.filter((r) => r.status === "carried_forward").length, stale: results.filter((r) => r.status === "stale").length };
    });
  }

  revalidationsOf(revisionId) {
    return allRows(this.db, `SELECT r.status, r.evidence_map, r.unmapped_ids, r.reason, f.id AS finding_id, f.severity, f.claim, f.limitation, f.inference_call_id
      FROM finding_revalidations r JOIN findings f ON f.id = r.finding_id WHERE r.review_id=? ORDER BY f.id`, revisionId)
      .map((r) => ({ ...r, evidence_map: JSON.parse(r.evidence_map), unmapped_ids: JSON.parse(r.unmapped_ids), source: "historical_ai_interpretation" }));
  }

  /** Old versus new: criteria, evidence inventory, collection completeness and findings. */
  compareRevision(revisionId) {
    const rev = this.getReview(revisionId);
    if (!rev.base_review_id) throw new ZecError("not_a_revision", "comparison runs on a revision of an original review");
    const base = this.getReview(rev.base_review_id);
    const criteria = this.criteriaOf(base);
    const baseDecision = this.latestDecision(base.id);
    return {
      base: { id: base.id, created_at: base.created_at, checks_engine: this.checksOf(base.id)[0]?.engine_version ?? null, collection: this.collectionOf(base.id),
        decision: baseDecision ? { outcome: baseDecision.outcome, reviewer: baseDecision.reviewer, created_at: baseDecision.created_at } : null },
      revision: { id: rev.id, revision_no: rev.revision_no, created_at: rev.created_at, checks_engine: this.checksOf(rev.id)[0]?.engine_version ?? null, collection: this.collectionOf(rev.id) },
      criteria: compareCriteria({ criteria, baseReview: base, baseItems: this.evidenceOf(base.id), storedBase: this.checksOf(base.id), revChecks: this.checksOf(rev.id) }),
      evidence: compareEvidence(this.evidenceOf(base.id), this.evidenceOf(rev.id)),
      findings: this.revalidationsOf(rev.id),
    };
  }

  // ---- 8. evidence pack ----------------------------------------------------
  buildPackBody(reviewId) {
    const review = this.getReview(reviewId);
    const decision = this.latestDecision(reviewId);
    if (!decision) throw new ZecError("not_decided", "a human decision is required before packing");
    const root = this.rootOf(review);
    const paid = getRow(this.db, "SELECT * FROM invoices WHERE review_id=? AND state='paid'", root.id);
    const obs = paid ? getRow(this.db, "SELECT * FROM observations WHERE txid=? AND invoice_id=?", paid.paid_txid, paid.id) : null;
    const callsOf = (id) => allRows(this.db, "SELECT id, status, attempt, provider, model_id, max_authorization_cents, cost_cents_observed, mode FROM inference_calls WHERE review_id=? ORDER BY started_at", id);
    const calls = callsOf(reviewId);
    const isRevision = !!review.base_review_id;
    return {
      format: "zecevidence-pack",
      format_version: 1,
      mode: review.mode === "fixture" || this.mode === "fixture" ? "fixture" : "live",
      review: { repo: `${review.repo_owner}/${review.repo_name}`, commit_sha: review.commit_sha, criteria_version: review.criteria_version, created_at: review.created_at,
        ...(review.base_review_id ? { revision_of: review.base_review_id, revision_no: review.revision_no } : {}) },
      evidence: this.evidenceOf(reviewId).map(({ excerpt, ...e }) => ({ ...e, excerpt_sha256: sha256(excerpt ?? "") })),
      checks: this.checksOf(reviewId),
      // A revision creates no AI finding of its own. The original findings appear only as historical, revalidated records.
      findings: isRevision ? [] : this.findingsOf(reviewId).map((f) => ({ ...f, source: "ai_interpretation" })),
      historical_findings: isRevision ? this.historicalFindingsForPack(reviewId) : undefined,
      payment: paid ? { invoice_id: paid.id, state: paid.state, address: paid.address, zat: paid.expected_zat, pool: paid.pool, txid: paid.paid_txid, height: obs?.height ?? null, confirmations: obs?.confirmations ?? null } : null,
      decision: { source: "human_decision", id: decision.id, outcome: decision.outcome, is_override: decision.is_override === 1, justification: decision.justification, reviewer: decision.reviewer, created_at: decision.created_at },
      inference: isRevision ? { calls: [], original_review_id: root.id, historical_calls: callsOf(root.id) } : { calls },
    };
  }

  /** Revalidated original findings for a revision pack. evidence_ids are the REVISION's records; original IDs are kept for audit. */
  historicalFindingsForPack(revisionId) {
    const root = this.rootOf(this.getReview(revisionId));
    return this.revalidationsOf(revisionId).map((r) => ({
      finding_id: r.finding_id, severity: r.severity, claim: r.claim, limitation: r.limitation,
      status: r.status, source: "historical_ai_interpretation",
      original_review_id: root.id, original_inference_call_id: r.inference_call_id,
      evidence_ids: Object.values(r.evidence_map),
      original_evidence_ids: [...Object.keys(r.evidence_map), ...r.unmapped_ids],
      reason: r.reason,
    })).sort((a, b) => (a.finding_id < b.finding_id ? -1 : 1));
  }

  buildPack(reviewId, { privateKey, keyId }) {
    const body = this.buildPackBody(reviewId);
    return signPack(body, { privateKey, keyId });
  }
}

/**
 * ZCASH-024-R1: the actual AI cost per decided original review, with an explicit state.
 * - unavailable_denominator: no decided original review, so no per-review value exists.
 * - unknown: at least one AI order has no observed cost; the value is null, never zero.
 * - confirmed_zero: no AI orders recorded, or every recorded order was observed at zero cost.
 * - observed: charged cost is nonzero and every order has an observed cost.
 */
export function actualCostState({ decidedCount, callCount, unknownCost, chargedCents }) {
  if (decidedCount === 0) return { state: "unavailable_denominator", cents: null, reason: "no decided original review" };
  if (unknownCost > 0) return { state: "unknown", cents: null, reason: `${unknownCost} AI order(s) have no observed cost` };
  if (callCount === 0) return { state: "confirmed_zero", cents: 0, reason: "no AI orders recorded" };
  if (chargedCents === 0) return { state: "confirmed_zero", cents: 0, reason: "every recorded order was observed at zero cost" };
  return { state: "observed", cents: round(chargedCents / decidedCount), reason: "all recorded orders have an observed cost" };
}

