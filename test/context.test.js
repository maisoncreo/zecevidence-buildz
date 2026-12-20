// Evidence Context Builder tests (fixtures only, no network, no provider).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildEvidenceContext } from "../src/ai/context.js";
import { validateFindings } from "../src/ai/reviewer.js";

const REVIEW = { repo_owner: "zcash", repo_name: "x", commit_sha: "a".repeat(40), criteria_version: "v1" };
const run = (id, name, conclusion, status = "completed") => ({
  id, kind: "check_status", path: null, content_sha256: null, blob_sha: null, truncated: 0,
  excerpt: JSON.stringify({ name, status, conclusion, url: `https://example.invalid/${id}` }),
});
const file = (id, path, excerpt = "", extra = {}) => ({ id, kind: "file", path, excerpt, content_sha256: "f".repeat(64), blob_sha: "b".repeat(40), truncated: 0, ...extra });
const criteria = (items) => ({ items });

function fixture() {
  const evidence = [
    file("ev_cargo", "Cargo.toml", "[package]\nname = \"x\""),
    file("ev_readme", "README.md", "intro\ncargo build\n"),
    { id: "ev_commit", kind: "commit_meta", excerpt: "{}", truncated: 0 },
    run("ev_fail", "Build", "failure"),
    run("ev_pend", "Build", null, "in_progress"),
    run("ev_ok1", "Build", "success"),
    run("ev_ok2", "Build", "success"),
    run("ev_other_ok", "Lint", "success"),
    run("ev_other_ok2", "Lint", "success"),
    run("ev_unref_fail", "Deploy preview", "timed_out"),
  ];
  const crit = criteria([
    { id: "C1", title: "cargo manifest", check: { type: "file_exists", path: "Cargo.toml" } },
    { id: "C2", title: "readme builds", check: { type: "file_contains", path: "README.md", pattern: "cargo" } },
    { id: "C3", title: "build green", check: { type: "check_status_success", name: "Build" } },
  ]);
  const checks = [
    { criterion_id: "C1", outcome: "PASS", evidence_ids: ["ev_cargo"], reason: "present" },
    { criterion_id: "C2", outcome: "PASS", evidence_ids: ["ev_readme"], reason: "found" },
    { criterion_id: "C3", outcome: "FAIL", evidence_ids: ["ev_fail", "ev_pend"], reason: "a run failed" },
  ];
  return { evidence, crit, checks };
}

test("C1 the complete raw inventory is counted and fingerprinted", () => {
  const { evidence, crit, checks } = fixture();
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  assert.equal(b.context.raw_inventory.items, evidence.length);
  assert.equal(b.context.raw_inventory.by_kind.check_status, 7);
  const changed = fixture();
  changed.evidence[3] = run("ev_fail", "Build", "success");
  const b2 = buildEvidenceContext({ review: REVIEW, criteria: changed.crit, evidence: changed.evidence, checks: changed.checks });
  assert.notEqual(b.inventory_sha256, b2.inventory_sha256, "a changed raw item must change the inventory fingerprint");
});
test("C2 negative evidence is preserved and citable: failures, pending runs and their URLs", () => {
  const { evidence, crit, checks } = fixture();
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  const build = b.context.evidence.find((x) => x.kind === "check_group" && x.name === "Build");
  assert.equal(build.failure, 1);
  assert.equal(build.pending, 1);
  assert.equal(build.success, 2);
  assert.match(build.first_negative_url, /ev_fail|example/);
  assert.ok(b.citable_ids.includes("ev_fail"));
  assert.ok(b.citable_ids.includes("ev_pend"));
});
test("C3 unreferenced successful checks are counted, not cited; unreferenced failures are kept", () => {
  const { evidence, crit, checks } = fixture();
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  assert.ok(!b.citable_ids.includes("ev_other_ok"));
  assert.ok(!b.citable_ids.includes("ev_other_ok2"));
  const omitted = b.context.evidence.find((x) => x.kind === "omitted_success_summary");
  assert.ok(omitted, "Lint is all-success and unreferenced: it is summarised by count");
  assert.equal(omitted.check_names, 1);
  assert.equal(omitted.runs, 2);
  const deploy = b.context.evidence.find((x) => x.name === "Deploy preview");
  assert.ok(deploy && deploy.failure === 1, "a negative run of an unreferenced check is never dropped");
  assert.ok(b.citable_ids.includes("ev_unref_fail"));
  assert.ok(b.stats.omitted_success_check_names >= 1);
});
test("C4 every engine result is included, with its evidence IDs", () => {
  const { evidence, crit, checks } = fixture();
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  assert.deepEqual(b.context.engine_results.map((c) => c.criterion_id), ["C1", "C2", "C3"]);
  assert.equal(b.context.engine_results.find((c) => c.criterion_id === "C3").outcome, "FAIL");
});
test("C5 file windows: only criteria that match content get a window; file_exists gets metadata only", () => {
  const { evidence, crit, checks } = fixture();
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  const readme = b.context.evidence.find((x) => x.path === "README.md");
  const cargo = b.context.evidence.find((x) => x.path === "Cargo.toml");
  assert.equal(readme.window.pattern_found, true);
  assert.equal(readme.window.line, 2);
  assert.equal(cargo.window, undefined);
});
test("C6 the budget fails closed: nothing is truncated to fit", () => {
  const { evidence, crit, checks } = fixture();
  assert.throws(() => buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks, budgetTokens: 50 }), { code: "context_too_large" });
});
test("C7 the context is deterministic for identical inputs", () => {
  const { evidence, crit, checks } = fixture();
  const a = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence: [...evidence].reverse(), checks });
  assert.equal(a.stats.context_sha256, b.stats.context_sha256);
  assert.equal(a.inventory_sha256, b.inventory_sha256);
});
test("C8 the context fits the 5000-token target for the fixture review", () => {
  const { evidence, crit, checks } = fixture();
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  assert.ok(b.stats.estimated_tokens <= 5000);
});
test("C9 an unsupported citation is rejected, a supported one accepted", () => {
  const { evidence, crit, checks } = fixture();
  const b = buildEvidenceContext({ review: REVIEW, criteria: crit, evidence, checks });
  const raw = JSON.stringify({ findings: [
    { severity: "major", claim: "ok", evidence_ids: ["ev_fail"], limitation: "l", remediation: null },
    { severity: "major", claim: "bad", evidence_ids: ["ev_invented"], limitation: "l", remediation: null },
  ] });
  const v = validateFindings(raw, b.citable_ids);
  assert.equal(v.accepted.length, 1);
  assert.equal(v.rejected.length, 1);
});
test("C10 empty provider output is a schema failure, never an accepted empty result", () => {
  assert.throws(() => validateFindings("", ["ev_1"]), { code: "provider_schema_invalid" });
  assert.throws(() => validateFindings("   ", ["ev_1"]), { code: "provider_schema_invalid" });
});
test("C11 a secret-like string in the context is refused before any provider call", async () => {
  const { evidence, crit, checks } = fixture();
  evidence[0] = file("ev_cargo", "Cargo.toml", "[package]\nuview1abcdefghijklmnop");
  const { buildAiInput } = await import("../src/ai/reviewer.js");
  assert.throws(() => buildAiInput({ review: REVIEW, criteria: crit, evidence, checks }), { code: "secret_in_evidence" });
});
