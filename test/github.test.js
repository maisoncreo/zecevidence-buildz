// LIVE adapter tests with a MOCKED transport (no network). Real network runs are in
// docs/LIVE_GITHUB_CHECK.md and are NOT part of npm test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveGithubSource, LIMITS } from "../src/github/client.js";
import { collectEvidence } from "../src/evidence/collector.js";
import { runChecks } from "../src/validation/engine.js";
import { validateCriteria } from "../src/validation/criteria.js";
import { load, makeService, tempDbPath } from "./helpers.js";
import { ZecError } from "../src/errors/zecError.js";

const SHA = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

/** Routes requests by path suffix; records every call for assertions. */
function fakeGitHub(routes, calls = []) {
  const fetchImpl = async (url, opts) => {
    calls.push({ url: url.toString(), opts });
    for (const [pattern, handler] of Object.entries(routes)) {
      if ((url.pathname + url.search).endsWith(pattern)) return handler(url, opts);
    }
    return json(404, { message: "Not Found" });
  };
  return { fetchImpl, calls };
}
const commitRoute = () => json(200, {
  sha: SHA, html_url: "https://github.com/octocat/Hello-World/commit/" + SHA,
  commit: { author: { name: "The Octocat", date: "2012-03-06T23:06:50Z" }, message: "Merge pull request #6\n\nbody" },
  parents: [{ sha: "553c2077f0edc3d5dc5d17262f6aa498e69d6f8e" }],
});
const fileRoute = (content, sha = "980a0d5f19a64b4b30a87d4206aade58726b60e3") => () => json(200, {
  type: "file", encoding: "base64", size: Buffer.byteLength(content), sha, content: b64(content), html_url: "https://github.com/octocat/Hello-World/blob/" + SHA + "/README",
});
const HW = "octocat/Hello-World";
const CR = (page) => `/commits/${SHA}/check-runs?per_page=100&page=${page}&filter=all`;
const src = (routes, extra = {}) => { const g = fakeGitHub(routes); return { src: new LiveGithubSource({ repo: HW, fetchImpl: g.fetchImpl, ...extra }), calls: g.calls }; };

test("G1 refuses non-allowlisted hosts and plain http at construction", () => {
  assert.throws(() => new LiveGithubSource({ repo: HW, baseUrl: "https://evil.example" }), { code: "host_not_allowed" });
  assert.throws(() => new LiveGithubSource({ repo: HW, baseUrl: "http://api.github.com" }), { code: "host_not_allowed" });
  assert.throws(() => new LiveGithubSource({ repo: HW, baseUrl: "https://169.254.169.254" }), { code: "host_not_allowed" });
});
test("G2 requests use https, no redirects, no credentials, no token header", async () => {
  const { src: s, calls } = src({ [`/commits/${SHA}`]: commitRoute });
  await s.fetchCommit(SHA);
  const c = calls[0];
  assert.equal(new URL(c.url).protocol, "https:");
  assert.equal(new URL(c.url).hostname, "api.github.com");
  assert.equal(c.opts.redirect, "error");
  assert.equal(c.opts.credentials, "omit");
  assert.equal(c.opts.headers.authorization, undefined);
});
test("G3 commit metadata is parsed; a different SHA in the response is refused", async () => {
  const { src: s } = src({ [`/commits/${SHA}`]: commitRoute });
  const meta = await s.fetchCommit(SHA);
  assert.equal(meta.author, "The Octocat");
  assert.equal(meta.message, "Merge pull request #6");
  assert.deepEqual(meta.parents, ["553c2077f0edc3d5dc5d17262f6aa498e69d6f8e"]);
  const bad = src({ [`/commits/${SHA}`]: () => json(200, { sha: "f".repeat(40), commit: {}, parents: [] }) });
  await assert.rejects(bad.src.fetchCommit(SHA), { code: "commit_mismatch" });
});
test("G4 invalid SHA and repo are rejected before any request is made", async () => {
  const { src: s, calls } = src({});
  await assert.rejects(s.fetchCommit("main"), { code: "invalid_commit_sha" });
  await assert.rejects(s.fetchCommit("A".repeat(40)), { code: "invalid_commit_sha" });
  assert.throws(() => new LiveGithubSource({ repo: "no slash" }), { code: "invalid_repo" });
  assert.equal(calls.length, 0);
});
test("G5 an absent file is null (recorded as missing), not an error", async () => {
  const { src: s } = src({});
  assert.equal(await s.fetchFile("README.md", SHA), null);
});
test("G6 rate limit is surfaced with the reset time and is not retried", async () => {
  const reset = String(Math.floor(Date.parse("2026-12-19T13:00:00Z") / 1000));
  const { src: s, calls } = src({ [`/commits/${SHA}`]: () => json(403, { message: "rate limit" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }) });
  await assert.rejects(s.fetchCommit(SHA), (e) => e.code === "github_rate_limited" && e.message.includes("2026-12-19T13:00:00.000Z"));
  assert.equal(calls.length, 1, "no automatic retry");
});
test("G7 a timeout is reported as github_timeout", async () => {
  const fetchImpl = async () => { const e = new Error("aborted"); e.name = "TimeoutError"; throw e; };
  const s = new LiveGithubSource({ repo: HW, fetchImpl });
  await assert.rejects(s.fetchCommit(SHA), { code: "github_timeout" });
  assert.equal(LIMITS.timeoutMs, 10_000);
});
test("G8 a declared oversized response is refused before reading", async () => {
  const { src: s } = src({ [`/commits/${SHA}`]: () => new Response("{}", { status: 200, headers: { "content-length": String(LIMITS.maxJsonBytes + 1) } }) });
  await assert.rejects(s.fetchCommit(SHA), { code: "evidence_too_large" });
});
test("G9 a streamed body larger than the limit is cut off", async () => {
  const big = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("x".repeat(LIMITS.maxJsonBytes + 10))); c.close(); } });
  const { src: s } = src({ [`/commits/${SHA}`]: () => new Response(big, { status: 200 }) });
  await assert.rejects(s.fetchCommit(SHA), { code: "evidence_too_large" });
});
test("G10 a non-JSON body is an evidence error, not a partial result", async () => {
  const { src: s } = src({ [`/commits/${SHA}`]: () => new Response("<html>", { status: 200 }) });
  await assert.rejects(s.fetchCommit(SHA), { code: "evidence_source_unavailable" });
});
test("G11 a file over the size limit is recorded truncated: exists=PASS, content check=UNKNOWN", async () => {
  const huge = "a".repeat(LIMITS.maxFileBytes + 1);
  const { src: s } = src({
    [`/commits/${SHA}`]: commitRoute,
    ["/contents/README?ref=" + SHA]: () => json(200, { type: "file", encoding: "none", size: huge.length, sha: "b".repeat(40) }),
    [CR(1)]: () => json(200, { total_count: 0, check_runs: [] }),
  });
  const criteria = load("fixtures/criteria-hello-world.json");
  const review = { id: "rev_g11", commit_sha: SHA, repo_owner: "octocat", repo_name: "Hello-World" };
  const ev = await collectEvidence({ review, criteria, source: s, observedAt: "t" });
  const file = ev.find((e) => e.kind === "file" && e.path === "README");
  assert.equal(file.truncated, 1);
  const results = runChecks({ review, criteria: { items: criteria.items.filter((i) => i.id.startsWith("L1") || i.id.startsWith("L2")) }, evidence: ev });
  assert.equal(results.find((r) => r.criterion_id === "L1-readme").outcome, "PASS");
  assert.equal(results.find((r) => r.criterion_id === "L2-readme-hello").outcome, "UNKNOWN");
});
test("G12 check runs: none or incomplete is UNKNOWN, success is PASS, failure is FAIL", async () => {
  const run = async (checkRuns, total = checkRuns.length) => {
    const { src: s } = src({ [CR(1)]: () => json(200, { total_count: total, check_runs: checkRuns }) });
    const criteria = { criteria_version: "x", items: [{ id: "C", title: "check test", check: { type: "check_status_success", name: "test" } }] };
    const review = { id: "rev_g12", commit_sha: SHA, repo_owner: "o", repo_name: "r" };
    const ev = (await s.fetchCheckRuns(SHA)).runs.map((r, i) => ({ id: `ev_${i}`, kind: "check_status", excerpt: JSON.stringify(r) }));
    return runChecks({ review, criteria, evidence: ev })[0].outcome;
  };
  assert.equal(await run([]), "UNKNOWN");
  assert.equal(await run([{ name: "test", status: "in_progress", conclusion: null }]), "UNKNOWN");
  assert.equal(await run([{ name: "test", status: "completed", conclusion: "success" }]), "PASS");
  assert.equal(await run([{ name: "test", status: "completed", conclusion: "failure" }]), "FAIL");
});
test("G13 more check runs than returned is an incomplete collection, not silently complete", async () => {
  const { src: s } = src({
    [CR(1)]: () => json(200, { total_count: 150, check_runs: [{ name: "a", status: "completed", conclusion: "success" }] }),
    [CR(2)]: () => json(200, { total_count: 150, check_runs: [] }),
  });
  const { runs, completeness } = await s.fetchCheckRuns(SHA);
  assert.equal(runs.length, 1);
  assert.equal(completeness.complete, false);
  assert.equal(completeness.reason, "short_page");
});
test("G14 live review: collected evidence carries mode live, line references and the pinned SHA", async () => {
  const { svc } = makeService(tempDbPath());
  const criteria = load("fixtures/criteria-hello-world.json");
  const review = svc.createReview({ repo: HW, commit_sha: SHA, criteria, mode: "live" });
  const { src: s } = src({
    [`/commits/${SHA}`]: commitRoute,
    [CR(1)]: () => json(200, { total_count: 1, check_runs: [{ name: "copilot-pull-request-reviewer", status: "completed", conclusion: "success", html_url: "https://example.invalid/run/1" }] }),
    ["/contents/README?ref=" + SHA]: fileRoute("# Hello World!\n\nThis is a README.\nHello again.\n"),
    ["/contents/README.md?ref=" + SHA]: () => json(404, { message: "Not Found" }),
  });
  await svc.collectEvidence(review.id, s);
  const checks = svc.runChecks(review.id).results;
  const byId = Object.fromEntries(checks.map((c) => [c.criterion_id, c]));
  assert.equal(byId["L1-readme"].outcome, "PASS");
  assert.equal(byId["L2-readme-hello"].outcome, "PASS");
  assert.match(byId["L2-readme-hello"].reason, /at line 1/);
  assert.equal(byId["L3-readme-md"].outcome, "FAIL");
  assert.equal(byId["L4-commit-pinned"].outcome, "PASS");
  assert.equal(byId["L5-ci-test"].outcome, "UNKNOWN", "no observed check is UNKNOWN, never PASS");
  assert.equal(byId["L6-ci-copilot"].outcome, "PASS");
  const evidence = svc.evidenceOf(review.id);
  assert.ok(evidence.every((e) => e.mode === "live"));
  const readme = evidence.find((e) => e.path === "README");
  assert.equal(readme.line_start, 1);
  assert.equal(readme.line_end, 5);
});
test("G15 a fixture review cannot be filled from the live source (no silent mixing)", async () => {
  const { svc } = makeService(tempDbPath());
  const criteria = load("fixtures/criteria.json");
  const review = svc.createReview({ repo: "example/strong-sample", commit_sha: "1".repeat(40), criteria, mode: "fixture" });
  const { src: s } = src({});
  await assert.rejects(svc.collectEvidence(review.id, s), { code: "mode_mismatch" });
});
test("G16 with GitHub unreachable, collection fails and no PASS is produced", async () => {
  const { svc } = makeService(tempDbPath());
  const review = svc.createReview({ repo: HW, commit_sha: SHA, criteria: load("fixtures/criteria-hello-world.json"), mode: "live" });
  const s = new LiveGithubSource({ repo: HW, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(svc.collectEvidence(review.id, s), { code: "evidence_source_unavailable" });
  assert.equal(svc.evidenceOf(review.id).length, 0);
  assert.equal(svc.runChecks(review.id).results.every((r) => r.outcome === "UNKNOWN"), true);
});
test("G17 the Hello-World criteria file is valid", () => {
  assert.doesNotThrow(() => validateCriteria(load("fixtures/criteria-hello-world.json")));
  assert.ok(ZecError);
});
