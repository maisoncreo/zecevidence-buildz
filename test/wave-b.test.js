// ZCASH-012 Wave B: review templates, GitHub link resolution, task import, API gating (FIXTURE and LIVE with a fake transport).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb } from "../src/store/db.js";
import { createApp, toErrorResponse } from "../src/api/app.js";
import { ZecEvidence } from "../src/services/zecevidence.js";
import { TEMPLATES } from "../src/validation/templates.js";
import { validateCriteria } from "../src/validation/criteria.js";
import { parseGithubInput, resolveRevision, fetchTaskReference } from "../src/github/resolve.js";
import { tempDbPath } from "./helpers.js";

const SHA = "a".repeat(40);
const fakeFetch = (routes) => async (url) => {
  const u = new URL(url);
  const hit = routes.find(([re]) => re.test(u.pathname + u.search));
  if (!hit) return { ok: false, status: 404, headers: new Headers(), text: async () => "{}" };
  return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(hit[1]) };
};

test("W-1 parseGithubInput accepts supported links and refuses everything else", () => {
  assert.deepEqual(parseGithubInput("octocat/Hello-World"), { repo: "octocat/Hello-World", kind: "repository" });
  assert.deepEqual(parseGithubInput("https://github.com/a/b.git"), { repo: "a/b", kind: "repository" });
  assert.deepEqual(parseGithubInput("https://github.com/a/b/tree/feature/x"), { repo: "a/b", kind: "ref", ref: "feature/x" });
  assert.deepEqual(parseGithubInput(`https://github.com/a/b/commit/${SHA.toUpperCase()}`), { repo: "a/b", kind: "commit", sha: SHA });
  assert.deepEqual(parseGithubInput("https://github.com/a/b/pull/12"), { repo: "a/b", kind: "pull", number: 12 });
  assert.deepEqual(parseGithubInput("https://github.com/a/b/issues/3"), { repo: "a/b", kind: "issue", number: 3 });
  for (const bad of ["http://github.com/a/b", "https://evil.com/a/b", "https://user@github.com/a/b", "javascript:alert(1)", "", "a/b/c", "https://github.com/a", "https://github.com/a/b/pull/0", "https://github.com/a/b/tree/x..y", "https://github.com/a/b:443/tree/main"]) {
    assert.throws(() => parseGithubInput(bad), (e) => e.code === "invalid_repo", bad);
  }
});

test("W-2 every template is a valid criteria document with manual statements kept separate", () => {
  assert.deepEqual(TEMPLATES.map((t) => t.id), ["bounty", "grant-milestone", "zcash-integration", "custom"]);
  for (const t of TEMPLATES) {
    assert.doesNotThrow(() => validateCriteria(t.criteria));
    assert.ok(t.criteria.items.length >= 1 && t.criteria.items.length <= 10);
    for (const item of t.criteria.items) assert.ok(["file_exists", "file_contains", "commit_pinned", "check_status_success"].includes(item.check.type));
  }
  assert.ok(TEMPLATES.find((t) => t.id === "zcash-integration").criteria.manual_criteria.some((m) => /Testnet/.test(m)));
  assert.equal(TEMPLATES.find((t) => t.id === "custom").criteria.manual_criteria.length, 0);
});

test("W-3 manual criteria are validated and are separate from automated items", () => {
  const base = { criteria_version: "x-v1", items: [{ id: "A", title: "readme exists", check: { type: "file_exists", path: "README.md" } }] };
  assert.doesNotThrow(() => validateCriteria({ ...base, manual_criteria: ["Confirm scope"] }));
  assert.throws(() => validateCriteria({ ...base, manual_criteria: "not an array" }), (e) => e.code === "invalid_criteria");
  assert.throws(() => validateCriteria({ ...base, manual_criteria: ["x".repeat(201)] }), (e) => e.code === "invalid_criteria");
  assert.throws(() => validateCriteria({ ...base, manual_criteria: Array(11).fill("statement") }), (e) => e.code === "invalid_criteria");
  assert.throws(() => validateCriteria({ ...base, manual_criteria: [42] }), (e) => e.code === "invalid_criteria");
});

test("W-4 resolution turns branches, pull requests and repositories into an immutable commit", async () => {
  const fetchImpl = fakeFetch([
    [/^\/repos\/a\/b$/, { default_branch: "main" }],
    [/^\/repos\/a\/b\/commits\/main$/, { sha: SHA, commit: { message: "Fix\nmore" }, html_url: "https://github.com/a/b/commit/" + SHA }],
    [/^\/repos\/a\/b\/commits\/feature\/x$/, { sha: "b".repeat(40), commit: { message: "feat" } }],
    [/^\/repos\/a\/b\/pulls\/12$/, { title: "Add thing", head: { sha: "c".repeat(40) }, html_url: "https://github.com/a/b/pull/12" }],
  ]);
  const repo = await resolveRevision(parseGithubInput("https://github.com/a/b"), { fetchImpl });
  assert.equal(repo.commit_sha, SHA);
  assert.match(repo.resolved_from, /default branch \(main\)/);
  assert.equal((await resolveRevision(parseGithubInput("https://github.com/a/b/tree/feature/x"), { fetchImpl })).commit_sha, "b".repeat(40));
  const pr = await resolveRevision(parseGithubInput("https://github.com/a/b/pull/12"), { fetchImpl });
  assert.equal(pr.commit_sha, "c".repeat(40));
  assert.match(pr.resolved_from, /head at resolution time/);
  await assert.rejects(resolveRevision(parseGithubInput("https://github.com/a/nope"), { fetchImpl }), (e) => e.code === "evidence_source_unavailable");
});

test("W-5 task import extracts checklist items as source requirements, never as checks", async () => {
  const body = "Please:\n- [ ] Add the --json flag\n* [x] Document it in README\n- [ ] \n- not a task\n" + "x".repeat(25_000);
  const fetchImpl = fakeFetch([[/^\/repos\/a\/b\/issues\/3$/, { title: "Feature", state: "open", body, html_url: "https://github.com/a/b/issues/3" }]]);
  const t = await fetchTaskReference(parseGithubInput("https://github.com/a/b/issues/3"), { fetchImpl });
  assert.equal(t.requirements.length, 2);
  assert.deepEqual(t.requirements[0], { text: "Add the --json flag", checked_in_source: false, origin: "source" });
  assert.equal(t.requirements[1].checked_in_source, true);
  assert.equal(t.body_truncated, true);
  assert.equal(t.note.includes("none is an automated check"), true);
  await assert.rejects(fetchTaskReference(parseGithubInput("https://github.com/a/b"), { fetchImpl }), (e) => e.code === "invalid_repo");
});

test("W-6 FIXTURE never calls GitHub; LIVE routes resolve through the injected transport", async () => {
  const fixture = createApp({ db: openDb(tempDbPath()), mode: "fixture", config: { keyDir: join(tempDbPath(), "..", "keys") } });
  const tpl = await fixture.handle({ method: "GET", path: "/api/v1/templates" });
  assert.equal(tpl.body.templates.length, 4);
  const denied = await fixture.handle({ method: "POST", path: "/api/v1/github/resolve", body: { input: "octocat/Hello-World" } });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.error.code, "live_source_required");

  const live = createApp({
    db: openDb(tempDbPath()), mode: "live",
    config: { keyDir: join(tempDbPath(), "..", "keys"), fetchImpl: fakeFetch([[/^\/repos\/a\/b$/, { default_branch: "main" }], [/^\/repos\/a\/b\/commits\/main$/, { sha: SHA, commit: { message: "m" } }]]) },
  });
  const r = await live.handle({ method: "POST", path: "/api/v1/github/resolve", body: { input: "https://github.com/a/b" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.commit_sha, SHA);
  const bad = await live.handle({ method: "POST", path: "/api/v1/github/resolve", body: { input: "https://evil.com/x/y" } });
  assert.equal(bad.status, 400);
  assert.equal(typeof toErrorResponse, "function");
});

test("W-7 a changed criteria set cannot silently reuse an existing review (criteria_version_conflict)", () => {
  const db = openDb(tempDbPath());
  const svc = new ZecEvidence({ db, mode: "fixture" });
  const base = { criteria_version: "user-bounty-test-v1", items: [{ id: "C1", title: "README exists", check: { type: "file_exists", path: "README.md" } }], manual_criteria: [] };
  const first = svc.createReview({ repo: "a/b", commit_sha: SHA, criteria: base, mode: "fixture" });
  assert.equal(svc.createReview({ repo: "a/b", commit_sha: SHA, criteria: base, mode: "fixture" }).id, first.id, "identical criteria return the same review");
  const changed = { ...base, manual_criteria: ["Confirm the scope"] };
  assert.throws(() => svc.createReview({ repo: "a/b", commit_sha: SHA, criteria: changed, mode: "fixture" }), (e) => e.code === "criteria_version_conflict");
});
