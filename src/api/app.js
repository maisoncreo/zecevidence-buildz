// HTTP API (API_CONTRACT.md). Pure router: handle({method, path, body, headers}) -> {status, body, headers}.
// No secrets in any response: no private keys, no UFVK/UIVK, no provider keys, no stack traces.
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { getRow, allRows } from "../store/db.js";
import { ZecEvidence } from "../services/zecevidence.js";
import { FixtureAddressProvider } from "../services/addressFixture.js";
import { FileAddressPool, loadAddressFile } from "../services/addressPool.js";
import { FixtureChain } from "../chain/fixtureChain.js";
import { FixtureSource } from "../evidence/collector.js";
import { LiveGithubSource } from "../github/client.js";
import { LiveWatchOnly } from "../chain/watchonly.js";
import { FixtureProvider } from "../ai/reviewer.js";
import { OverpayProvider, OVERPAY_MODEL } from "../ai/overpay.js";
import { verifyPack, renderReport } from "../evidence/pack.js";
import { previewDisclosure, signDisclosure, verifyDisclosure, certificateBody, verifyCertificate, packBodyHash, SECTIONS } from "../evidence/disclosure.js";
import { loadOrCreateSigningKey, loadPublicKey, publicKeyCatalog } from "../keys.js";
import { createCommitment, proveFields, verifyProof } from "../evidence/merkle.js";
import { verifySealEvidence, checkSealReceipt } from "../evidence/seal-receipt.js";
import { criteriaSnapshot, criteriaStatus, confirmCriteria, diffCriteria, createChallenge, listChallenges, challengesLinkedTo, requestReconsideration, withdrawChallenge } from "../services/governance.js";
import { parseZat, formatZat } from "../domain/money.js";
import { ZecError } from "../errors/zecError.js";
import { ENGINE_VERSION } from "../validation/engine.js";
import { TEMPLATES } from "../validation/templates.js";
import { parseGithubInput, resolveRevision, fetchTaskReference } from "../github/resolve.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const APP_VERSION = "0.2.0";
const FIXTURE_SCENARIOS = ["good", "bad_reference", "injection_follow", "audit_claim", "malformed", "timeout", "final_error"];
const STATUS_BY_CODE = {
  invalid_commit_sha: 400, invalid_repo: 400, invalid_criteria: 400, invalid_amount: 400, invalid_txid: 400,
  invalid_blocks: 400, invalid_json: 400, invalid_outcome: 400, invalid_reviewer: 400, justification_required: 400,
  invalid_pack: 400, invalid_idempotency_key: 400, invalid_body: 400,
  review_not_found: 404, invoice_not_found: 404, not_found: 404,
  payment_required: 402, cap_exceeded: 429, findings_all_rejected: 502, live_budget_exhausted: 409, reconcile_not_needed: 409, reconcile_no_reference: 409, live_ai_disabled: 503, live_ai_key_missing: 500, model_not_allowed: 400, idempotency_key_invalid: 400, address_allocation_conflict: 409, listing_unverified: 502, listing_min_exceeds_cap: 502, listing_unreachable: 502, provider_rate_limited: 429, provider_order_failed: 502, provider_content_invalid: 502, order_outcome_unknown: 502, order_not_delivered: 504, reconcile_unavailable: 502, provider_ref_invalid: 400, response_too_large: 502, inference_not_found: 404, github_rate_limited: 429,
  review_not_checked: 409, illegal_transition: 409, inference_in_flight: 409, unknown_outcome_requires_reconcile: 409,
  not_decided: 409, mode_mismatch: 409, address_pool_empty: 409, watch_not_configured: 409, fixture_snapshot_not_found: 409,
  address_file_invalid: 500, fixture_mode_not_allowed: 403, live_disabled: 503, live_source_not_approved: 503,
  host_not_allowed: 500, evidence_source_unavailable: 502, evidence_too_large: 502, github_timeout: 504,
  commit_mismatch: 502, provider_schema_invalid: 502, provider_rejected: 502, provider_timeout: 504, provider_error: 502,
  provider_failed: 502, config_missing: 500,
  live_source_required: 409, criteria_version_conflict: 409, pack_required: 409, pack_changed: 409, commitment_required: 409, criteria_changed: 409, challenge_not_open: 409, challenge_not_found: 404, criterion_not_found: 400, invalid_governance_input: 400, secret_material_refused: 400, not_accepted: 409, issuer_key_missing: 409, review_decided: 409, revision_of_revision: 409, revision_ai_not_authorized: 409, payment_inherited: 409, not_a_revision: 409,
};

export function createApp({ db, mode = "fixture", config = {}, now = () => new Date().toISOString() }) {
  if (mode !== "fixture" && mode !== "live") throw new ZecError("config_missing", "mode must be fixture or live");
  const keyDir = config.keyDir ?? join(ROOT, "keys");
  const fixtureDir = config.fixtureDir ?? join(ROOT, "fixtures", "repos");
  const defaultCriteria = JSON.parse(readFileSync(config.criteriaFile ?? join(ROOT, "fixtures", "criteria.json"), "utf8"));
  const addresses = mode === "live" && config.addressFile ? loadAddressFile(config.addressFile) : null;
  const addressProvider = mode === "fixture"
    ? new FixtureAddressProvider("fixture-addr")
    : (addresses ? new FileAddressPool({ db, addresses, now }) : { allocate() { throw new ZecError("address_pool_empty", "no address file configured for live invoices"); } });
  const svc = new ZecEvidence({ db, now, addressProvider, mode });
  // Live paid AI exists only when the server was started with --enable-live-ai (config.liveAi).
  const liveAi = mode === "live" && config.liveAi
    ? { provider: new OverpayProvider({ apiKey: config.liveAi.apiKey }), maxOrders: config.liveAi.maxOrders ?? 1 }
    : null;
  const chain = mode === "fixture" ? new FixtureChain(db) : null;

  // ---- helpers ------------------------------------------------------------
  const ok = (body, status = 200) => ({ status, body });
  const need = (cond, code, msg) => { if (!cond) throw new ZecError(code, msg); };
  const reviewOf = (id) => svc.getReview(id);
  const sameMode = (review) => need(review.mode === mode, "mode_mismatch", `review is ${review.mode}; this server runs ${mode}`);
  const fixtureOnly = () => need(mode === "fixture", "fixture_mode_not_allowed", "this endpoint exists only in FIXTURE mode");

  function fixtureSnapshotFor(repo) {
    for (const f of readdirSync(fixtureDir).filter((n) => n.endsWith(".json"))) {
      const snap = JSON.parse(readFileSync(join(fixtureDir, f), "utf8"));
      if (snap.label?.split(" ")[0] === repo) return snap;
    }
    throw new ZecError("fixture_snapshot_not_found", `no FIXTURE snapshot for ${repo}`);
  }

  function watchFeed() {
    if (mode === "fixture") return chain.feed();
    need(config.devtoolPath && config.watchDir, "watch_not_configured", "live watch-only needs --devtool and --watch-wallet");
    return new LiveWatchOnly({ devtoolPath: config.devtoolPath, walletDir: config.watchDir });
  }

  function invoiceView(id) {
    const v = svc.publicInvoice(id);
    return { ...v, zip321: `zcash:${v.address}?amount=${formatZat(v.expected_zat)}`, mode };
  }

  /** Idempotency-Key replay for POST endpoints named in API_CONTRACT.md section 4. */
  async function idempotent(scope, headers, fn) {
    const key = headers["idempotency-key"];
    if (key === undefined) return fn();
    need(typeof key === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(key), "invalid_idempotency_key", "Idempotency-Key must be 8..128 safe characters");
    const prev = getRow(db, "SELECT status, response FROM api_idempotency WHERE scope = ? AND idem_key = ?", scope, key);
    if (prev) return { status: prev.status, body: JSON.parse(prev.response), replayed: true };
    const result = await fn();
    if (result.status >= 200 && result.status < 300) {
      db.prepare("INSERT INTO api_idempotency (scope, idem_key, status, response, created_at) VALUES (?,?,?,?,?)")
        .run(scope, key, result.status, JSON.stringify(result.body), now());
    }
    return result;
  }

  // ---- routes -------------------------------------------------------------
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });

  route("GET", "/health", () => ok({
    app: "ZecEvidence by MaisonCreo", version: APP_VERSION, mode, engine_version: ENGINE_VERSION,
    live_github: mode === "live", live_watch_only: mode === "live" && !!(config.devtoolPath && config.watchDir),
    live_ai: !!liveAi, live_ai_reason: liveAi ? `Overpay, cap 1 cent per order, budget ${liveAi.maxOrders} paid order(s)` : "start with --enable-live-ai to allow one capped paid order",
    address_pool_size: addresses ? addresses.length : 0,
  }));

  // Criteria presets are filtered by server mode: a FIXTURE server never offers LIVE criteria, and vice versa.
  const PRESETS = [
    { id: "fixture-strong", mode: "fixture", label: "FIXTURE: example/strong-sample", file: "criteria.json",
      suggested: { repo: "example/strong-sample", commit_sha: "1111111111111111111111111111111111111111" } },
    { id: "fixture-defective", mode: "fixture", label: "FIXTURE: example/defective-sample", file: "criteria.json",
      suggested: { repo: "example/defective-sample", commit_sha: "2222222222222222222222222222222222222222" } },
    { id: "live-hello-world", mode: "live", label: "LIVE: octocat/Hello-World (public, pinned commit)", file: "criteria-hello-world.json",
      suggested: { repo: "octocat/Hello-World", commit_sha: "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d" } },
  ];
  route("GET", "/criteria-presets", () => ok({
    presets: PRESETS.filter((p) => p.mode === mode).map((p) => ({ ...p, criteria: JSON.parse(readFileSync(join(ROOT, "fixtures", p.file), "utf8")) })),
  }));

  // ZCASH-012 F01: templates are ordinary criteria documents. Editing one creates a new criteria document.
  // UAT-023: public keys this server signs with, for distribution to verifiers. Public metadata only; the
  // private key files are never returned. Compare the SHA-256 of the PEM text out of band before you trust a key.
  route("GET", "/keys", () => ok({
    mode,
    keys: publicKeyCatalog(keyDir, mode),
    note: "Public keys only. Obtaining a key from this server does not by itself establish trust in the issuer: compare the SHA-256 of the PEM file with a value you received through another channel.",
  }));
  route("GET", "/templates", () => ok({ templates: TEMPLATES }));

  // ZCASH-012 F01/F13: read-only GitHub lookups for the guided form. LIVE only; FIXTURE never calls GitHub.
  route("POST", "/github/resolve", ({ body }) => {
    need(mode === "live", "live_source_required", "resolving a GitHub link needs a LIVE server; FIXTURE uses synthetic repositories");
    need(body && typeof body === "object", "invalid_body", "JSON object expected");
    const parsed = parseGithubInput(body.input);
    need(parsed.kind !== "issue", "invalid_repo", "an issue link is for task import, not for resolving a commit");
    return resolveRevision(parsed, { fetchImpl: config.fetchImpl, githubBase: config.githubBase }).then((r) => ok(r));
  });
  route("POST", "/github/task", ({ body }) => {
    need(mode === "live", "live_source_required", "task import needs a LIVE server");
    need(body && typeof body === "object", "invalid_body", "JSON object expected");
    const parsed = parseGithubInput(body.input);
    return fetchTaskReference(parsed, { fetchImpl: config.fetchImpl, githubBase: config.githubBase }).then((r) => ok(r));
  });

  route("GET", "/business", () => ok(svc.businessSummary()));

  route("GET", "/reviews", () => ok({ reviews: svc.listReviews().filter((r) => r.mode === mode) }));

  route("POST", "/reviews", ({ body }) => {
    need(body && typeof body === "object", "invalid_body", "JSON object expected");
    const m = body.mode ?? mode;
    need(m === mode, "mode_mismatch", `this server runs ${mode}; cannot create a ${m} review`);
    const criteria = body.criteria ?? defaultCriteria;
    const review = svc.createReview({ repo: body.repo, commit_sha: body.commit_sha, criteria, mode });
    return ok(svc.summaryOf(review.id), 201);
  });

  route("GET", "/reviews/([^/]+)", ({ params: [id] }) => { const r = reviewOf(id); sameMode(r); return ok(svc.summaryOf(id)); });

  route("GET", "/reviews/([^/]+)/evidence", ({ params: [id] }) => { sameMode(reviewOf(id)); return ok({ evidence: svc.evidenceSummary(id) }); });

  route("POST", "/reviews/([^/]+)/evidence", ({ params: [id] }) => {
    const review = reviewOf(id);
    sameMode(review);
    const repo = `${review.repo_owner}/${review.repo_name}`;
    const source = mode === "fixture"
      ? new FixtureSource(fixtureSnapshotFor(repo))
      : new LiveGithubSource({ repo, fetchImpl: config.fetchImpl, baseUrl: config.githubBase });
    return svc.collectEvidence(id, source).then((r) => ok({ ...r, source: source.mode }));
  });

  // ZCASH-010-R1: a revision re-collects the same commit under the current engine. The original is preserved.
  route("POST", "/reviews/([^/]+)/revisions", ({ params: [id] }) => {
    const review = reviewOf(id);
    sameMode(review);
    const rev = svc.createRevision(id);
    return ok(svc.summaryOf(rev.id), 201);
  });

  route("POST", "/reviews/([^/]+)/revalidate-findings", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    return ok(svc.revalidateRevision(id));
  });

  route("GET", "/reviews/([^/]+)/comparison", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    return ok(svc.compareRevision(id));
  });

  route("POST", "/reviews/([^/]+)/checks", ({ params: [id] }) => { sameMode(reviewOf(id)); return ok({ checks: svc.runChecks(id).results }); });

  route("GET", "/reviews/([^/]+)/checks", ({ params: [id] }) => { sameMode(reviewOf(id)); return ok({ checks: svc.checksOf(id) }); });

  route("POST", "/reviews/([^/]+)/invoices", ({ params: [id], body, headers }) => {
    sameMode(reviewOf(id));
    return idempotent(`invoice:${id}`, headers, async () => {
      const b = body ?? {};
      const expected = b.expected_zat ?? parseZat(String(b.expected_zec ?? "0.001"));
      const inv = svc.createInvoice(id, { expected_zat: expected, ttl_hours: b.ttl_hours ?? 24 });
      return ok(invoiceView(inv.id), 201);
    });
  });

  route("GET", "/invoices/([^/]+)", ({ params: [id] }) => { const inv = svc.invoiceRow(id); need(inv, "invoice_not_found", `no invoice ${id}`); sameMode(reviewOf(inv.review_id)); return ok(invoiceView(id)); });

  route("GET", "/invoices/([^/]+)/observations", ({ params: [id] }) => {
    const inv = svc.invoiceRow(id); need(inv, "invoice_not_found", `no invoice ${id}`);
    const rows = allRows(db, "SELECT txid, height, zat, pool, to_address, confirmations, state, verdict, first_seen_at, last_seen_tip FROM observations WHERE invoice_id = ? ORDER BY first_seen_at, txid", id);
    return ok({ observations: rows });
  });

  route("POST", "/invoices/([^/]+)/verify", ({ params: [id] }) => {
    const inv = svc.invoiceRow(id); need(inv, "invoice_not_found", `no invoice ${id}`);
    sameMode(reviewOf(inv.review_id));
    const feed = watchFeed();
    feed.sync?.();
    const summary = svc.reconcile(feed);
    return ok({ mode, checked_at: now(), tip: summary.tip, applied: summary.applied.filter((a) => a.invoice_id === id), invoice: invoiceView(id) });
  });

  route("POST", "/fixture/payments", ({ body }) => {
    fixtureOnly();
    need(body && typeof body === "object", "invalid_body", "JSON object expected");
    const inv = svc.invoiceRow(body.invoice_id);
    need(inv, "invoice_not_found", `no invoice ${body.invoice_id}`);
    const zat = body.zat ?? inv.expected_zat;
    const out = chain.addOutput({ toAddress: inv.address, zat, pool: body.pool ?? "ironwood", txid: body.txid, height: body.height });
    return ok({ fixture: true, added: out, zat });
  });

  route("POST", "/fixture/advance", ({ body }) => {
    fixtureOnly();
    return ok({ fixture: true, tip: chain.advance(body?.blocks ?? 1) });
  });

  route("POST", "/reviews/([^/]+)/ai-review", ({ params: [id], body, headers }) => {
    sameMode(reviewOf(id));
    return idempotent(`ai:${id}`, headers, async () => {
      // Payment is checked first (402 before payment), then the live switch.
      need(getRow(db, "SELECT 1 AS x FROM invoices WHERE review_id = ? AND state = 'paid'", id), "payment_required", "AI review runs only after an invoice is paid");
      if (mode === "live") need(liveAi, "live_ai_disabled", "live AI is off: start the server with --enable-live-ai");
      const provider = mode === "fixture"
        ? new FixtureProvider({ scenario: FIXTURE_SCENARIOS.includes(body?.scenario) ? body.scenario : "good" })
        : liveAi.provider;
      const r = await svc.runInference(id, {
        provider, modelId: mode === "fixture" ? "fixture-model" : OVERPAY_MODEL, maxCents: 1,
        liveOrderBudget: mode === "live" ? liveAi.maxOrders : null,
      });
      const cost = r.cost_cents ?? null;
      return ok({ ...r, provider: provider.name, mode,
        cost: mode === "fixture"
          ? { status: "not_billed", note: "FIXTURE provider: no billed cost" }
          : { status: cost === null ? "not_reported" : "reported", cost_cents: cost, cap_cents: 1 } });
    });
  });

  route("POST", "/reviews/([^/]+)/ai-reconcile", ({ params: [id], body }) => {
    sameMode(reviewOf(id));
    need(mode === "live" && liveAi, "live_ai_disabled", "reconcile needs live AI enabled");
    need(typeof body?.call_id === "string" && /^inf_[0-9a-f-]{36}$/.test(body.call_id), "invalid_body", "call_id is required");
    return svc.reconcileInference(id, body.call_id, liveAi.provider).then((r) => ok(r));
  });

  route("GET", "/reviews/([^/]+)/findings", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    return ok({
      findings: svc.findingsOf(id),
      calls: allRows(db, "SELECT id, status, attempt, provider, model_id, max_authorization_cents, cost_cents_observed, error_code, mode, provider_ref FROM inference_calls WHERE review_id = ? ORDER BY started_at", id),
      source_label: "AI interpretation (not evidence)",
    });
  });

  route("POST", "/reviews/([^/]+)/decision", ({ params: [id], body }) => {
    sameMode(reviewOf(id));
    need(body && typeof body === "object", "invalid_body", "JSON object expected");
    const d = svc.recordDecision(id, { outcome: body.outcome, reviewer: body.reviewer, justification: body.justification ?? null });
    return ok({ id: d.id, outcome: d.outcome, is_override: d.is_override === 1, reviewer: d.reviewer, created_at: d.created_at, source: "human_decision" }, 201);
  });

  route("GET", "/reviews/([^/]+)/decision", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    const d = svc.latestDecision(id);
    return ok(d ? { outcome: d.outcome, is_override: d.is_override === 1, reviewer: d.reviewer, justification: d.justification, created_at: d.created_at } : null);
  });

  // ZCASH-012 C1/C2: disclosures and certificates are issued from the pack that the server stored, and only when
  // a fresh rebuild of that pack still matches the stored hash. Otherwise the evidence changed and the user must re-pack.
  function storedPackHash(id) {
    const row = getRow(db, "SELECT body_sha256 FROM evidence_packs WHERE review_id=? ORDER BY created_at DESC LIMIT 1", id);
    need(row, "pack_required", "sign an evidence pack for this review first");
    return row.body_sha256;
  }
  function currentPack(id) {
    sameMode(reviewOf(id));
    storedPackHash(id); // refuse first when no pack has been signed, before any rebuild
    const key = signingKey();
    const pack = svc.buildPack(id, { privateKey: key.privateKey, keyId: key.keyId });
    need(verifyPack(pack, { publicKey: key.publicKey, allowFixture: true }).ok, "pack_changed", "the pack no longer verifies; sign a new pack first");
    need(pack.signature.body_sha256 === storedPackHash(id), "pack_changed", "the evidence changed after the stored pack was signed; sign a new pack first");
    return pack;
  }
  function issuerKey() {
    return loadOrCreateSigningKey(keyDir, "issuer");
  }

  route("POST", "/reviews/([^/]+)/disclosure/preview", ({ params: [id], body }) => {
    need(body && typeof body === "object", "invalid_body", "JSON object expected");
    const pack = currentPack(id);
    return ok({ preview: previewDisclosure(pack, body), sections_available: SECTIONS, parent_body_sha256: pack.signature.body_sha256 });
  });
  route("POST", "/reviews/([^/]+)/disclosure", ({ params: [id], body }) => {
    need(body && typeof body === "object", "invalid_body", "JSON object expected");
    const pack = currentPack(id);
    const key = issuerKey();
    const doc = signDisclosure(previewDisclosure(pack, body), { privateKey: key.privateKey, keyId: key.keyId });
    return ok(doc, 201);
  });
  route("POST", "/reviews/([^/]+)/certificate", ({ params: [id] }) => {
    const review = reviewOf(id);
    sameMode(review);
    const decision = svc.latestDecision(id);
    need(decision && decision.outcome === "accepted", "not_accepted", "a certificate needs an accepted human decision on this review");
    const packHash = storedPackHash(id);
    const current = currentPack(id);
    const key = issuerKey();
    const body = certificateBody({
      review: { repo: `${review.repo_owner}/${review.repo_name}`, commit_sha: review.commit_sha, criteria_version: review.criteria_version },
      decision: { outcome: decision.outcome, reviewer: decision.reviewer, is_override: decision.is_override === 1, justification: decision.justification, created_at: decision.created_at },
      checks: svc.checksOf(id),
      criteria: svc.criteriaOf(review),
      packBodySha256: current.signature.body_sha256 === packHash ? packHash : null,
      revision: { review_id: id, revision_no: review.revision_no ?? 1, revision_of: review.base_review_id ?? null },
      provenance: { mode, statement: mode === "fixture" ? "FIXTURE: synthetic demonstration data generated by this server. Not live evidence." : "LIVE: generated from live evidence on this server." },
    });
    return ok(signDisclosure(body, { privateKey: key.privateKey, keyId: key.keyId }), 201);
  });
  // Public verification: uses only the pinned issuer PUBLIC key. No credentials, no paid calls.
  // ZCASH-012D Track B: salted Merkle commitment for the stored pack. Witness (salts, hidden values) stays under keys/
  // (git-ignored, mode 0600). One commitment per pack hash: repeated calls return the same manifest and never re-salt.
  const merkleDir = join(keyDir, "merkle");
  const witnessPath = (packHash) => join(merkleDir, `${packHash}.witness.json`);
  const manifestPath = (packHash) => join(merkleDir, `${packHash}.manifest.json`);
  function storedCommitment(id) {
    const packHash = storedPackHash(id);
    const mPath = manifestPath(packHash);
    if (!existsSync(mPath)) return null;
    return { packHash, manifest: JSON.parse(readFileSync(mPath, "utf8")), witness: JSON.parse(readFileSync(witnessPath(packHash), "utf8")) };
  }
  route("POST", "/reviews/([^/]+)/merkle", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    const pack = currentPack(id);
    const existing = storedCommitment(id);
    if (existing) return ok({ manifest: existing.manifest, created: false });
    const key = issuerKey();
    const { manifest, witness } = createCommitment(pack, { privateKey: key.privateKey, keyId: key.keyId });
    mkdirSync(merkleDir, { recursive: true, mode: 0o700 });
    writeFileSync(witnessPath(pack.signature.body_sha256), JSON.stringify(witness), { mode: 0o600, flag: "wx" });
    writeFileSync(manifestPath(pack.signature.body_sha256), JSON.stringify(manifest, null, 2), { flag: "wx" });
    return ok({ manifest, created: true }, 201);
  });
  route("GET", "/reviews/([^/]+)/merkle", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    const existing = storedCommitment(id);
    need(existing, "commitment_required", "create a Merkle commitment for this review first");
    return ok({ manifest: existing.manifest });
  });
  // ZCASH-019B UAT-009: identifiers only (no values, no salts) so the UI can offer the committed fields.
  route("GET", "/reviews/([^/]+)/merkle/fields", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    // No signed pack yet means no commitment yet: answer with an empty list, not an error.
    let existing = null;
    try { existing = storedCommitment(id); } catch (err) { if (err?.code !== "pack_required") throw err; }
    if (!existing) return ok({ commitment: false, field_ids: [] });
    return ok({ commitment: true, field_ids: existing.witness.leaves.map((l) => l.id) });
  });
  route("POST", "/reviews/([^/]+)/merkle/proof", ({ params: [id], body }) => {
    sameMode(reviewOf(id));
    const existing = storedCommitment(id);
    need(existing, "commitment_required", "create a Merkle commitment for this review first");
    need(body && Array.isArray(body.field_ids), "invalid_body", "field_ids must be a list of field identifiers");
    return ok({ bundle: proveFields(existing.witness, body.field_ids) });
  });
  // ZCASH-015C: Evidence Seal receipt for this review. Read-only. The receipt is checked against this review's packs.
  route("GET", "/reviews/([^/]+)/seal", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    if (!config.sealReceiptPath) return ok({ seal: null, note: "no Evidence Seal receipt is configured on this server" });
    let receipt;
    try { receipt = JSON.parse(readFileSync(config.sealReceiptPath, "utf8")); }
    catch { return ok({ seal: null, note: "the configured Evidence Seal receipt could not be read" }); }
    const integrity = checkSealReceipt(receipt);
    if (!integrity.ok) return ok({ seal: null, note: "the configured Evidence Seal receipt failed its integrity check", reasons: integrity.reasons });
    const packRow = getRow(db, "SELECT body_sha256 FROM evidence_packs WHERE review_id=? AND body_sha256=?", id, receipt.bound_to?.pack_sha256);
    // The opening (document and salt) is read only when the operator configures it. It is never returned by this route.
    let opening = null;
    if (config.sealOpeningPath) {
      try { opening = JSON.parse(readFileSync(config.sealOpeningPath, "utf8")); } catch { opening = null; }
    }
    const evidence = verifySealEvidence(receipt, { pack: packRow ? { signature: { body_sha256: packRow.body_sha256 } } : null, opening: opening ? { document: opening.document, salt_hex: opening.salt_hex } : null });
    return ok({ seal: receipt, bound_to_this_review: !!packRow, evidence, note: packRow ? null : "the receipt names a pack that is not a signed pack of this review" });
  });

  // ZCASH-012D Track D: sealed criteria (local snapshot, explicit confirmation, change detection, comparison).
  route("GET", "/reviews/([^/]+)/criteria", ({ params: [id] }) => {
    const review = reviewOf(id); sameMode(review);
    const criteria = svc.criteriaOf(review);
    return ok({ snapshot: criteriaSnapshot(criteria), status: criteriaStatus(db, review, criteria) });
  });
  route("POST", "/reviews/([^/]+)/criteria/confirm", ({ params: [id], body }) => {
    const review = reviewOf(id); sameMode(review);
    const criteria = svc.criteriaOf(review);
    const row = confirmCriteria(db, review, criteria, { confirmed_by: body?.confirmed_by, commitment: body?.commitment }, now());
    return ok({ confirmation: row, status: criteriaStatus(db, review, criteria) }, 201);
  });
  route("GET", "/reviews/([^/]+)/criteria/diff", ({ params: [id], query }) => {
    const review = reviewOf(id); sameMode(review);
    const other = reviewOf(query?.against ?? review.base_review_id ?? "");
    sameMode(other);
    return ok({ diff: diffCriteria(svc.criteriaOf(other), svc.criteriaOf(review)), against: other.id });
  });
  route("GET", "/reviews/([^/]+)/challenges", ({ params: [id] }) => {
    const review = reviewOf(id); sameMode(review);
    return ok({ challenges: listChallenges(db, id), linked_from: challengesLinkedTo(db, id) });
  });
  route("POST", "/reviews/([^/]+)/challenges", ({ params: [id], body }) => {
    const review = reviewOf(id); sameMode(review);
    const row = createChallenge(db, review, svc.criteriaOf(review), body ?? {}, { now: now(), created_by: body?.created_by });
    return ok({ challenge: listChallenges(db, id).find((c) => c.id === row.id) }, 201);
  });
  route("POST", "/reviews/([^/]+)/challenges/([^/]+)/reconsider", ({ params: [id, cid] }) => {
    const review = reviewOf(id); sameMode(review);
    const out = requestReconsideration(db, svc, review, cid);
    return ok({ challenge: out.challenge, revision_id: out.revision.id, revision_no: out.revision.revision_no }, 201);
  });
  route("POST", "/reviews/([^/]+)/challenges/([^/]+)/withdraw", ({ params: [id, cid] }) => {
    const review = reviewOf(id); sameMode(review);
    return ok({ challenge: withdrawChallenge(db, review, cid) });
  });

  route("POST", "/verify/merkle", ({ body }) => {
    const pub = loadPublicKey(keyDir, "issuer");
    need(pub, "issuer_key_missing", "no issuer public key is available to verify against");
    need(body && body.bundle && body.manifest, "invalid_body", "bundle and manifest are required");
    return ok(verifyProof(body.bundle, { manifest: body.manifest, publicKey: pub.publicKey, keyId: pub.keyId, parentPack: body.parent_pack ?? null }));
  });

  route("POST", "/verify/disclosure", ({ body }) => {
    const pub = loadPublicKey(keyDir, "issuer");
    need(pub, "issuer_key_missing", "no issuer public key is available to verify against");
    need(body && body.document, "invalid_body", "document required");
    const parent = body.parent_pack ?? null;
    return ok(verifyDisclosure(body.document, { publicKey: pub.publicKey, keyId: pub.keyId, parentPack: parent }));
  });
  route("POST", "/verify/certificate", ({ body }) => {
    const pub = loadPublicKey(keyDir, "issuer");
    need(pub, "issuer_key_missing", "no issuer public key is available to verify against");
    need(body && body.document, "invalid_body", "document required");
    const packHash = body.parent_pack ? packBodyHash(body.parent_pack) : null; // recomputed, never trusted as stated
    return ok(verifyCertificate(body.document, { publicKey: pub.publicKey, keyId: pub.keyId, packBodySha256: packHash }));
  });

  function signingKey() {
    return loadOrCreateSigningKey(keyDir, mode === "fixture" ? "demo" : "live");
  }

  route("POST", "/reviews/([^/]+)/pack", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    const key = signingKey();
    const pack = svc.buildPack(id, { privateKey: key.privateKey, keyId: key.keyId });
    db.prepare("INSERT INTO evidence_packs (id, review_id, body_sha256, signature_ed25519, signing_key_id, status, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(`pack_${randomUUID()}`, id, pack.signature.body_sha256, pack.signature.sig, pack.signature.key_id, "signed", now());
    return ok({ mode, body_sha256: pack.signature.body_sha256, key_id: pack.signature.key_id, download: `/api/v1/reviews/${id}/pack` }, 201);
  });

  route("GET", "/reviews/([^/]+)/pack", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    const key = signingKey();
    return ok(svc.buildPack(id, { privateKey: key.privateKey, keyId: key.keyId }));
  });

  route("GET", "/reviews/([^/]+)/report", ({ params: [id] }) => {
    sameMode(reviewOf(id));
    const key = signingKey();
    return { status: 200, text: renderReport(svc.buildPack(id, { privateKey: key.privateKey, keyId: key.keyId })), contentType: "text/markdown; charset=utf-8" };
  });

  route("POST", "/packs/verify", ({ body }) => {
    need(body && typeof body === "object" && body.pack, "invalid_body", "body must contain a pack");
    const pinned = loadPublicKey(keyDir, body.pack.mode === "fixture" ? "demo" : "live");
    need(pinned, "invalid_pack", "no pinned public key for this pack's mode on this machine");
    const result = verifyPack(body.pack, { publicKey: pinned.publicKey, allowFixture: body.allow_fixture === true });
    return ok({ ...result, pack_mode: body.pack.mode, banner: body.pack.mode === "fixture" ? "FIXTURE pack: not live evidence" : "LIVE pack" });
  });

  // ---- dispatch -----------------------------------------------------------
  async function handle({ method, path, body, headers = {}, query = {} }) {
    try {
      const m = path.match(/^\/api\/v1(\/.*)?$/);
      if (!m) return { status: 404, body: { error: { code: "not_found", message: "unknown path" } } };
      const sub = m[1] ?? "/health";
      for (const r of routes) {
        if (r.method !== method) continue;
        const match = sub.match(r.re);
        if (!match) continue;
        const out = await r.handler({ params: match.slice(1), body, headers, path: sub, match, query });
        return out;
      }
      const anyPath = routes.some((r) => r.re.test(sub));
      return anyPath
        ? { status: 405, body: { error: { code: "method_not_allowed", message: "method not allowed" } } }
        : { status: 404, body: { error: { code: "not_found", message: "unknown path" } } };
    } catch (err) {
      return toErrorResponse(err);
    }
  }

  return { handle, mode, svc };
}

export function toErrorResponse(err) {
  if (err instanceof ZecError) {
    const status = STATUS_BY_CODE[err.code] ?? 400;
    return { status, body: { error: { code: err.code, message: err.message } } };
  }
  // Unexpected errors: generic message only. Details go to the server log, never to the client.
  console.error("internal error:", basename(String(err?.stack ?? "unknown")).slice(0, 200));
  return { status: 500, body: { error: { code: "internal_error", message: "internal error" } } };
}
