import { ENGINE_VERSION } from "../src/validation/engine.js";
// HTTP API tests (FIXTURE). Calls the pure router directly, plus one real-socket test in http.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/store/db.js";
import { createApp, toErrorResponse, ROOT } from "../src/api/app.js";
import { ZecError } from "../src/errors/zecError.js";
import { tempDbPath } from "./helpers.js";
import { loadAddressFile } from "../src/services/addressPool.js";

const SHA_STRONG = "1".repeat(40);
const SHA_DEF = "2".repeat(40);
const mk = (mode = "fixture", extra = {}) => {
  const path = tempDbPath();
  const db = openDb(path);
  return { app: createApp({ db, mode, config: { keyDir: join(path, "..", "keys"), ...extra } }), db, path };
};
const call = (app, method, path, body, headers = {}) => app.handle({ method, path: `/api/v1${path}`, body, headers });
const expectErr = (r, status, code) => {
  assert.equal(r.status, status, `expected ${status} got ${r.status} ${JSON.stringify(r.body)}`);
  assert.equal(r.body.error.code, code);
};
async function strongReview(app) {
  const r = await call(app, "POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA_STRONG });
  assert.equal(r.status, 201);
  await call(app, "POST", `/reviews/${r.body.id}/evidence`);
  await call(app, "POST", `/reviews/${r.body.id}/checks`);
  return r.body.id;
}
const allBodies = (...objs) => JSON.stringify(objs);
const FORBIDDEN = /BEGIN [A-Z ]*PRIVATE KEY|AGE-SECRET-KEY|uivk[a-z0-9]{10,}|uview[a-z0-9]{10,}|OVERPAY_API_KEY|sk-[A-Za-z0-9]{10,}/i;

test("API1 health reports the mode and that live AI is disabled, with no secrets", async () => {
  const { app } = mk("fixture");
  const r = await call(app, "GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, "fixture");
  assert.equal(r.body.live_ai, false);
  assert.equal(r.body.live_github, false);
  assert.ok(!FORBIDDEN.test(JSON.stringify(r.body)));
});
test("API2 a review cannot be created in the other mode (no silent mixing)", async () => {
  const { app } = mk("fixture");
  expectErr(await call(app, "POST", "/reviews", { repo: "a/b", commit_sha: SHA_STRONG, mode: "live" }), 409, "mode_mismatch");
});
test("API3 malformed commit SHA and repo are 400 with stable codes", async () => {
  const { app } = mk();
  expectErr(await call(app, "POST", "/reviews", { repo: "example/strong-sample", commit_sha: "main" }), 400, "invalid_commit_sha");
  expectErr(await call(app, "POST", "/reviews", { repo: "nope", commit_sha: SHA_STRONG }), 400, "invalid_repo");
});
test("API4 unknown review is 404 review_not_found", async () => {
  const { app } = mk();
  expectErr(await call(app, "GET", "/reviews/rev_missing"), 404, "review_not_found");
});
test("API5 invoice before checks is 409 review_not_checked", async () => {
  const { app } = mk();
  const r = await call(app, "POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA_STRONG });
  expectErr(await call(app, "POST", `/reviews/${r.body.id}/invoices`, {}), 409, "review_not_checked");
});
test("API6 AI review before payment is 402 payment_required (server-side gate)", async () => {
  const { app } = mk();
  const id = await strongReview(app);
  expectErr(await call(app, "POST", `/reviews/${id}/ai-review`, {}), 402, "payment_required");
});
test("API7 Idempotency-Key replays the stored invoice: no second invoice, flagged as replayed", async () => {
  const { app, db } = mk();
  const id = await strongReview(app);
  const h = { "idempotency-key": "idem-test-0001" };
  const a = await call(app, "POST", `/reviews/${id}/invoices`, { expected_zec: "0.001" }, h);
  const b = await call(app, "POST", `/reviews/${id}/invoices`, { expected_zec: "0.002" }, h);
  assert.equal(a.status, 201);
  assert.equal(b.body.id, a.body.id);
  assert.equal(b.replayed, true);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM invoices WHERE review_id = ?").get(id).n, 1);
});
test("API8 Idempotency-Key must be 8 to 128 safe characters", async () => {
  const { app } = mk();
  const id = await strongReview(app);
  expectErr(await call(app, "POST", `/reviews/${id}/invoices`, {}, { "idempotency-key": "x" }), 400, "invalid_idempotency_key");
  expectErr(await call(app, "POST", `/reviews/${id}/invoices`, {}, { "idempotency-key": "bad key with spaces" }), 400, "invalid_idempotency_key");
});
test("API9 FIXTURE-only endpoints are refused on a LIVE server", async () => {
  const { app } = mk("live");
  expectErr(await call(app, "POST", "/fixture/payments", { invoice_id: "x" }), 403, "fixture_mode_not_allowed");
  expectErr(await call(app, "POST", "/fixture/advance", { blocks: 1 }), 403, "fixture_mode_not_allowed");
});
test("API10 a FIXTURE server collects only FIXTURE evidence (source is never live)", async () => {
  const { app } = mk("fixture");
  const r = await call(app, "POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA_STRONG });
  const ev = await call(app, "POST", `/reviews/${r.body.id}/evidence`);
  assert.equal(ev.body.source, "fixture");
  assert.equal(ev.body.mode, "fixture");
  const list = await call(app, "GET", `/reviews/${r.body.id}/evidence`);
  assert.ok(list.body.evidence.every((e) => e.mode === "fixture"));
});
test("API11 presets are filtered by server mode", async () => {
  const fx = await call(mk("fixture").app, "GET", "/criteria-presets");
  const lv = await call(mk("live").app, "GET", "/criteria-presets");
  assert.ok(fx.body.presets.every((p) => p.mode === "fixture"));
  assert.ok(lv.body.presets.every((p) => p.mode === "live"));
  assert.ok(lv.body.presets.some((p) => p.suggested.commit_sha === "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d"));
});
test("API12 a FAIL check needs a justification to accept (400 justification_required)", async () => {
  const { app } = mk();
  const r = await call(app, "POST", "/reviews", { repo: "example/defective-sample", commit_sha: SHA_DEF });
  await call(app, "POST", `/reviews/${r.body.id}/evidence`);
  await call(app, "POST", `/reviews/${r.body.id}/checks`);
  expectErr(await call(app, "POST", `/reviews/${r.body.id}/decision`, { outcome: "accepted", reviewer: "h" }), 400, "justification_required");
  const ok = await call(app, "POST", `/reviews/${r.body.id}/decision`, { outcome: "needs_work", reviewer: "h" });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.source, "human_decision");
});
test("API13 a pack before a decision is 409 not_decided", async () => {
  const { app } = mk();
  const id = await strongReview(app);
  expectErr(await call(app, "POST", `/reviews/${id}/pack`), 409, "not_decided");
});
test("API14 pack verification: tampered pack fails; fixture refused without the explicit flag", async () => {
  const { app } = mk("fixture", { keyDir: join(tempDbPath(), "..", "keys-api14") });
  const id = await strongReview(app);
  const pay = await call(app, "POST", `/reviews/${id}/invoices`, {});
  await call(app, "POST", "/fixture/payments", { invoice_id: pay.body.id });
  await call(app, "POST", `/invoices/${pay.body.id}/verify`);
  await call(app, "POST", "/fixture/advance", { blocks: 2 });
  await call(app, "POST", `/invoices/${pay.body.id}/verify`);
  await call(app, "POST", `/reviews/${id}/ai-review`, {});
  await call(app, "POST", `/reviews/${id}/decision`, { outcome: "accepted", reviewer: "h" });
  assert.equal((await call(app, "POST", `/reviews/${id}/pack`)).status, 201);
  const pack = (await call(app, "GET", `/reviews/${id}/pack`)).body;
  const refused = await call(app, "POST", "/packs/verify", { pack });
  assert.equal(refused.body.ok, false);
  assert.deepEqual(refused.body.failed, ["mode_allowed"]);
  const allowed = await call(app, "POST", "/packs/verify", { pack, allow_fixture: true });
  assert.equal(allowed.body.ok, true);
  assert.equal(allowed.body.banner, "FIXTURE pack: not live evidence");
  const tampered = structuredClone(pack);
  tampered.decision.reviewer = "someone else";
  const bad = await call(app, "POST", "/packs/verify", { pack: tampered, allow_fixture: true });
  assert.ok(bad.body.failed.includes("body_hash"));
});
test("API15 no endpoint leaks private keys, UFVK/UIVK, or provider keys (scan of every read)", async () => {
  const { app } = mk("fixture", { keyDir: join(tempDbPath(), "..", "keys-api15") });
  const id = await strongReview(app);
  const inv = await call(app, "POST", `/reviews/${id}/invoices`, {});
  const reads = [
    await call(app, "GET", "/health"), await call(app, "GET", "/reviews"), await call(app, "GET", `/reviews/${id}`),
    await call(app, "GET", `/reviews/${id}/evidence`), await call(app, "GET", `/reviews/${id}/checks`),
    await call(app, "GET", `/invoices/${inv.body.id}`), await call(app, "GET", `/invoices/${inv.body.id}/observations`),
    await call(app, "GET", `/reviews/${id}/findings`), await call(app, "GET", `/reviews/${id}/decision`),
    await call(app, "GET", "/criteria-presets"),
  ];
  const report = await app.handle({ method: "GET", path: `/api/v1/reviews/${id}/report`, headers: {} });
  const pack = await call(app, "GET", `/reviews/${id}/pack`);
  assert.ok(!FORBIDDEN.test(allBodies(...reads.map((r) => r.body))));
  assert.ok(!FORBIDDEN.test(report.text ?? ""));
  assert.ok(!FORBIDDEN.test(JSON.stringify(pack.body)));
});
test("API16 unknown paths are 404 and wrong methods are 405", async () => {
  const { app } = mk();
  assert.equal((await call(app, "GET", "/nope")).status, 404);
  expectErr(await call(app, "DELETE", "/reviews"), 405, "method_not_allowed");
});
test("API17 internal errors are generic: no message, no stack, no path to the client", () => {
  const r = toErrorResponse(new TypeError("secret internal detail /Users/x/y"));
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: { code: "internal_error", message: "internal error" } });
  assert.ok(!JSON.stringify(r.body).includes("secret"));
});
test("API18 verifying an unknown invoice is 404 invoice_not_found (live server)", async () => {
  const { app } = mk("live");
  expectErr(await call(app, "POST", "/invoices/inv-none/verify"), 404, "invoice_not_found");
});
test("API19 the FIXTURE chain and invoice state survive a restart on the same database", async () => {
  const path = tempDbPath();
  const db1 = openDb(path);
  const app1 = createApp({ db: db1, mode: "fixture", config: { keyDir: join(path, "..", "k1") } });
  const id = await strongReview(app1);
  const inv = await call(app1, "POST", `/reviews/${id}/invoices`, {});
  await call(app1, "POST", "/fixture/payments", { invoice_id: inv.body.id });
  await call(app1, "POST", `/invoices/${inv.body.id}/verify`);
  await call(app1, "POST", "/fixture/advance", { blocks: 2 });
  await call(app1, "POST", `/invoices/${inv.body.id}/verify`);
  db1.close();
  const app2 = createApp({ db: openDb(path), mode: "fixture", config: { keyDir: join(path, "..", "k1") } });
  const after = await call(app2, "GET", `/invoices/${inv.body.id}`);
  assert.equal(after.body.state, "paid");
  assert.equal(after.body.paid_txid.length, 64);
  await call(app2, "POST", `/invoices/${inv.body.id}/verify`);
  assert.equal((await call(app2, "GET", `/invoices/${inv.body.id}`)).body.state, "paid", "re-verify after restart is stable");
});
test("API20 live address file: only testnet unified addresses are accepted; mainnet is refused", () => {
  const path = tempDbPath();
  const good = "utest1" + "q".repeat(70);
  const mainnet = "u1" + "q".repeat(70);
  const dir = join(path, "..");
  const f1 = join(dir, "good.txt"); const f2 = join(dir, "main.txt");
  require_write(f1, `# public testnet addresses\n${good}\n`);
  require_write(f2, `${mainnet}\n`);
  assert.deepEqual(loadAddressFile(f1), [good]);
  assert.throws(() => loadAddressFile(f2), { code: "address_file_invalid" });
});
test("API21 live invoices with an empty address pool are 409 address_pool_empty", async () => {
  const { app } = mk("live");
  const r = await call(app, "POST", "/reviews", { repo: "octocat/Hello-World", commit_sha: "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d", mode: "live" });
  assert.equal(r.status, 201);
  const db = app.svc.db;
  db.prepare("INSERT INTO evidence_items (id, review_id, kind, path, blob_sha, content_sha256, line_start, line_end, excerpt, truncated, source_url, observed_at, mode) VALUES ('ev_x', ?, 'commit_meta', NULL, NULL, NULL, NULL, NULL, '{}', 0, NULL, 'x', 'live')").run(r.body.id);
  db.prepare(`INSERT INTO check_results (review_id, criterion_id, outcome, evidence_ids, reason, engine_version) VALUES (?, 'L4-commit-pinned', 'PASS', '["ev_x"]', 'x', '${ENGINE_VERSION}')`).run(r.body.id);
  expectErr(await call(app, "POST", `/reviews/${r.body.id}/invoices`, {}), 409, "address_pool_empty");
});
test("API22 the UI flow's endpoints all exist in the router (drift guard)", () => {
  const src = readFileSync(join(ROOT, "src", "web", "app.js"), "utf8");
  for (const p of ["/reviews", "/evidence", "/checks", "/invoices", "/verify", "/fixture/payments", "/fixture/advance", "/ai-review", "/findings", "/decision", "/pack", "/criteria-presets", "/health", "/report"]) {
    assert.ok(src.includes(p), `UI does not reference ${p}`);
  }
  const router = readFileSync(join(ROOT, "src", "api", "app.js"), "utf8");
  for (const p of ["/criteria-presets", "/fixture/payments", "/fixture/advance", "/packs/verify", "/report", "/verify", "/ai-review"]) {
    assert.ok(router.includes(p), `router lacks ${p}`);
  }
  assert.ok(ZecError);
});

import { writeFileSync } from "node:fs";
function require_write(p, s) { writeFileSync(p, s); }
