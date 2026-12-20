// ZCASH-010-R1: bounded check-run pagination with completeness and rate-limit handling (fake transport, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveGithubSource, LIMITS } from "../src/github/client.js";

const SHA = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";
const HW = "octocat/Hello-World";
const runs = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ name: `job-${from + i}`, status: "completed", conclusion: "success", html_url: `https://example.invalid/r/${from + i}` }));
/** pages: array of responses per page number (1-based). A function entry may throw or return a custom Response. */
function transport(pages) {
  const requested = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (!u.pathname.endsWith("/check-runs")) return new Response("{}", { status: 404 });
    const page = Number(u.searchParams.get("page"));
    requested.push({ page, filter: u.searchParams.get("filter"), per_page: u.searchParams.get("per_page") });
    const entry = pages[page - 1];
    if (!entry) return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), { status: 200, headers: { "content-type": "application/json" } });
    if (typeof entry === "function") return entry();
    return new Response(JSON.stringify(entry.body), { status: 200, headers: { "content-type": "application/json", ...(entry.headers ?? {}) } });
  };
  return { fetchImpl, requested };
}
const src = (fetchImpl, limits = {}) => new LiveGithubSource({ repo: HW, fetchImpl, limits: { ...LIMITS, ...limits } });

test("P-1 three pages, 250 runs: complete, every page requested with filter=all", async () => {
  const t = transport([{ body: { total_count: 250, check_runs: runs(100) } }, { body: { total_count: 250, check_runs: runs(100, 100) } }, { body: { total_count: 250, check_runs: runs(50, 200) } }]);
  const { runs: all, completeness } = await src(t.fetchImpl).fetchCheckRuns(SHA);
  assert.equal(all.length, 250);
  assert.equal(completeness.complete, true);
  assert.equal(completeness.pages_fetched, 3);
  assert.equal(completeness.total_count, 250);
  assert.equal(completeness.reason, null);
  assert.deepEqual(t.requested.map((r) => r.page), [1, 2, 3]);
  assert.ok(t.requested.every((r) => r.filter === "all" && r.per_page === "100"));
});

test("P-2 a rate limit on page 2 keeps page 1 and marks the collection incomplete (not thrown)", async () => {
  const limited = () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" } });
  const t = transport([{ body: { total_count: 250, check_runs: runs(100) } }, limited]);
  const { runs: got, completeness } = await src(t.fetchImpl).fetchCheckRuns(SHA);
  assert.equal(got.length, 100);
  assert.equal(completeness.complete, false);
  assert.equal(completeness.reason, "github_rate_limited");
  assert.equal(completeness.pages_fetched, 1);
  assert.equal(completeness.total_count, 250);
});

test("P-3 the page cap stops collection and records it; observed runs are kept", async () => {
  const pages = [1, 2, 3].map((p) => ({ body: { total_count: 350, check_runs: runs(100, (p - 1) * 100) } }));
  const t = transport(pages);
  const { runs: got, completeness } = await src(t.fetchImpl, { maxCheckPages: 2 }).fetchCheckRuns(SHA);
  assert.equal(got.length, 200);
  assert.equal(completeness.reason, "page_cap_reached");
  assert.equal(completeness.complete, false);
  assert.equal(completeness.pages_fetched, 2);
  assert.deepEqual(t.requested.map((r) => r.page), [1, 2]);
});

test("P-4 remaining rate budget of 0 on a successful page: no further request is made", async () => {
  const t = transport([{ headers: { "x-ratelimit-remaining": "0" }, body: { total_count: 250, check_runs: runs(100) } }, { body: { total_count: 250, check_runs: runs(100, 100) } }]);
  const { completeness } = await src(t.fetchImpl).fetchCheckRuns(SHA);
  assert.equal(completeness.reason, "rate_limit_exhausted");
  assert.equal(completeness.pages_fetched, 1);
  assert.deepEqual(t.requested.map((r) => r.page), [1], "no request is sent once the budget is spent");
});

test("P-5 a timeout on page 3 keeps pages 1 and 2 and records github_timeout", async () => {
  const timeout = () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; };
  const t = transport([{ body: { total_count: 250, check_runs: runs(100) } }, { body: { total_count: 250, check_runs: runs(100, 100) } }, timeout]);
  const { runs: got, completeness } = await src(t.fetchImpl).fetchCheckRuns(SHA);
  assert.equal(got.length, 200);
  assert.equal(completeness.reason, "github_timeout");
  assert.equal(completeness.complete, false);
});

test("P-6 an invalid total_count is an incomplete collection, never a silent PASS basis", async () => {
  const t = transport([{ body: { total_count: "lots", check_runs: runs(3) } }]);
  const { completeness } = await src(t.fetchImpl).fetchCheckRuns(SHA);
  assert.equal(completeness.complete, false);
  assert.equal(completeness.reason, "invalid_total_count");
});

test("P-7 a non-collection error (host or bad SHA) still aborts instead of being recorded as incomplete", async () => {
  const t = transport([{ body: { total_count: 1, check_runs: runs(1) } }]);
  await assert.rejects(src(t.fetchImpl).fetchCheckRuns("not-a-sha"), { code: "invalid_commit_sha" });
});

test("P-8 zero runs is complete with an empty list", async () => {
  const t = transport([{ body: { total_count: 0, check_runs: [] } }]);
  const { runs: got, completeness } = await src(t.fetchImpl).fetchCheckRuns(SHA);
  assert.equal(got.length, 0);
  assert.equal(completeness.complete, true);
});
