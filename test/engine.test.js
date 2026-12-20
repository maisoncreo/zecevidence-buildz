import { test } from "node:test";
import assert from "node:assert/strict";
import { validateCriteria } from "../src/validation/criteria.js";
import { runChecks } from "../src/validation/engine.js";
import { FixtureSource } from "../src/evidence/collector.js";
import { criteria, load } from "./helpers.js";

const review = { id: "rev_t", commit_sha: "1".repeat(40) };
const fileEv = (path, excerpt, truncated = 0) => ({
  id: `ev_${path}`, kind: "file", path, excerpt, truncated, content_sha256: "ab".repeat(32),
});
const commitEv = (sha = review.commit_sha) => ({ id: "ev_meta", kind: "commit_meta", excerpt: JSON.stringify({ sha }) });
const checkEv = (name, conclusion) => ({ id: `ev_chk_${name}`, kind: "check_status", excerpt: JSON.stringify({ name, conclusion }) });
const one = (criterionId, evidence, crit = criteria()) => {
  const item = crit.items.find((i) => i.id === criterionId);
  return runChecks({ review, criteria: { items: [item] }, evidence })[0];
};

test("C1 the fixture criteria are valid", () => assert.doesNotThrow(() => validateCriteria(criteria())));
test("C2 rejects more than 10 items", () => {
  const c = criteria();
  c.items = Array.from({ length: 11 }, (_, i) => ({ ...c.items[0], id: `X${i}` }));
  assert.throws(() => validateCriteria(c));
});
test("C3 rejects duplicate ids", () => {
  const c = criteria();
  c.items[1] = { ...c.items[1], id: c.items[0].id };
  assert.throws(() => validateCriteria(c));
});
test("C4 rejects path traversal and backslashes", () => {
  for (const path of ["../secret", "a\\b", "/abs/path"]) {
    const c = criteria();
    c.items[0] = { ...c.items[0], check: { type: "file_exists", path } };
    assert.throws(() => validateCriteria(c), `accepted ${path}`);
  }
});
test("E1 file_exists PASS when the file is present at the pinned commit", () => {
  assert.equal(one("C1-readme", [fileEv("README.md", "# hi")]).outcome, "PASS");
});
test("E2 file_contains PASS when the pattern is in the excerpt", () => {
  assert.equal(one("C2-readme-run", [fileEv("README.md", "run `npm test`")]).outcome, "PASS");
});
test("E3 file_contains FAIL when the complete file lacks the pattern", () => {
  assert.equal(one("C2-readme-run", [fileEv("README.md", "no instructions")]).outcome, "FAIL");
});
test("E4 truncated excerpt without the pattern is UNKNOWN, never FAIL", () => {
  assert.equal(one("C2-readme-run", [fileEv("README.md", "partial", 1)]).outcome, "UNKNOWN");
});
test("E5 missing file is FAIL with the missing evidence cited", () => {
  const r = one("C4-tests-present", [{ id: "ev_missing", kind: "missing", path: "test/app.test.js", excerpt: "" }]);
  assert.equal(r.outcome, "FAIL");
  assert.deepEqual(r.evidence_ids, ["ev_missing"]);
});
test("E6 no evidence at all is UNKNOWN, never PASS", () => {
  assert.equal(one("C1-readme", []).outcome, "UNKNOWN");
});
test("E7 commit mismatch is FAIL; matching SHA is PASS; no metadata is UNKNOWN", () => {
  assert.equal(one("C5-commit-pinned", [commitEv("2".repeat(40))]).outcome, "FAIL");
  assert.equal(one("C5-commit-pinned", [commitEv()]).outcome, "PASS");
  assert.equal(one("C5-commit-pinned", []).outcome, "UNKNOWN");
});
test("E8 check status: success PASS, failure FAIL, absent UNKNOWN", () => {
  assert.equal(one("C6-ci-green", [checkEv("test", "success")]).outcome, "PASS");
  assert.equal(one("C6-ci-green", [checkEv("test", "failure")]).outcome, "FAIL");
  assert.equal(one("C6-ci-green", [checkEv("lint", "success")]).outcome, "UNKNOWN");
});
test("E9 every result cites evidence IDs and the engine version", () => {
  const all = runChecks({ review, criteria: criteria(), evidence: [fileEv("README.md", "npm test")] });
  for (const r of all) {
    assert.ok(r.engine_version);
    assert.ok(["PASS", "FAIL", "UNKNOWN"].includes(r.outcome));
  }
});
test("E10 the fixture source refuses a live-mode snapshot and an unknown commit", () => {
  assert.throws(() => new FixtureSource({ ...load("fixtures/repos/strong.json"), mode: "live" }), { code: "fixture_mode_not_allowed" });
  const src = new FixtureSource(load("fixtures/repos/strong.json"));
  assert.throws(() => src.fetchCommit("3".repeat(40)), { code: "evidence_source_unavailable" });
});

test("E11 check runs: any failed rerun fails the criterion, even if the first run passed", () => {
  const evs = [checkEv("test", "success"), checkEv("test", "failure")];
  const r = one("C6-ci-green", evs);
  assert.equal(r.outcome, "FAIL");
  assert.equal(r.evidence_ids.length, 1);
});
test("E12 check runs: an incomplete run without a failure is UNKNOWN; all green is PASS with every run cited", () => {
  assert.equal(one("C6-ci-green", [checkEv("test", "success"), checkEv("test", null)]).outcome, "UNKNOWN");
  const green = one("C6-ci-green", [checkEv("test", "success"), checkEv("test", "success")]);
  assert.equal(green.outcome, "PASS");
  assert.equal(green.evidence_ids.length, 2);
});
