// ZCASH-012D Track D: sealed criteria, criteria comparison, evidence challenges and linked reconsideration (FIXTURE).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb } from "../src/store/db.js";
import { createApp } from "../src/api/app.js";
import { tempDbPath } from "./helpers.js";
import { criteriaCommitment } from "../src/evidence/seal.js";
import { validateChallengeInput, diffCriteria, describeCheck } from "../src/services/governance.js";
import { ZecError } from "../src/errors/zecError.js";

const SHA = "1".repeat(40);
function setup() {
  const path = tempDbPath();
  const keyDir = join(path, "..", "keys-gov-" + Math.random().toString(36).slice(2));
  const db = openDb(path);
  const app = createApp({ db, mode: "fixture", config: { keyDir } });
  const call = (method, p, body) => app.handle({ method, path: `/api/v1${p}`, body, headers: {} });
  return { db, call };
}
async function decidedReview(env) {
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const id = r.body.id;
  await env.call("POST", `/reviews/${id}/evidence`);
  await env.call("POST", `/reviews/${id}/checks`);
  await env.call("POST", `/reviews/${id}/decision`, { outcome: "needs_work", reviewer: "Test Reviewer", justification: "Needs one more check" });
  return id;
}
const longText = "The README check passes but the install step is unclear to a new user.";

test("G-1 the criteria snapshot is readable, carries its commitment, and is stored locally only", async () => {
  const env = setup();
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const s = await env.call("GET", `/reviews/${r.body.id}/criteria`);
  assert.equal(s.status, 200);
  assert.equal(s.body.snapshot.anchored_on_zcash, false);
  assert.equal(s.body.snapshot.storage, "stored_locally");
  assert.equal(s.body.snapshot.commitment_sha256, s.body.status.commitment_sha256);
  assert.ok(s.body.snapshot.automated.length > 0);
  assert.ok(s.body.snapshot.automated.every((a) => typeof a.check === "string" && a.check.length > 5));
  assert.equal(s.body.status.confirmed, false);
});

test("G-2 confirmation needs the current commitment and a name; it records one person, not an agreement", async () => {
  const env = setup();
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const id = r.body.id;
  const snap = await env.call("GET", `/reviews/${id}/criteria`);
  const wrong = await env.call("POST", `/reviews/${id}/criteria/confirm`, { confirmed_by: "Ada Reviewer", commitment: "0".repeat(64) });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.body.error.code, "criteria_changed");
  const noName = await env.call("POST", `/reviews/${id}/criteria/confirm`, { confirmed_by: "A", commitment: snap.body.snapshot.commitment_sha256 });
  assert.equal(noName.status, 400);
  const ok = await env.call("POST", `/reviews/${id}/criteria/confirm`, { confirmed_by: "Ada Reviewer", commitment: snap.body.snapshot.commitment_sha256 });
  assert.equal(ok.status, 201);
  assert.match(ok.body.confirmation.scope_statement, /does not record the agreement of any other party/);
  assert.equal(ok.body.status.confirmed, true);
  assert.equal(ok.body.status.changed_since_confirmation, false);
});

test("G-3 a change to stored criteria after confirmation is detected", async () => {
  const env = setup();
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const id = r.body.id;
  const snap = await env.call("GET", `/reviews/${id}/criteria`);
  await env.call("POST", `/reviews/${id}/criteria/confirm`, { confirmed_by: "Ada Reviewer", commitment: snap.body.snapshot.commitment_sha256 });
  // Simulate an out-of-band change to the stored criteria (for example by a direct database edit).
  const row = env.db.prepare("SELECT criteria_json FROM reviews WHERE id=?").get(id);
  const changed = JSON.parse(row.criteria_json);
  changed.items[0].title = "A quietly edited requirement";
  env.db.prepare("UPDATE reviews SET criteria_json=? WHERE id=?").run(JSON.stringify(changed), id);
  const after = await env.call("GET", `/reviews/${id}/criteria`);
  assert.equal(after.body.status.changed_since_confirmation, true);
  assert.equal(after.body.status.confirmed, false);
  assert.notEqual(after.body.snapshot.commitment_sha256, snap.body.snapshot.commitment_sha256);
});

test("G-4 confirmations are append-only: they cannot be updated or deleted", async () => {
  const env = setup();
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const snap = await env.call("GET", `/reviews/${r.body.id}/criteria`);
  await env.call("POST", `/reviews/${r.body.id}/criteria/confirm`, { confirmed_by: "Ada Reviewer", commitment: snap.body.snapshot.commitment_sha256 });
  assert.throws(() => env.db.prepare("UPDATE criteria_confirmations SET confirmed_by='Someone else'").run(), /append-only/);
  assert.throws(() => env.db.prepare("DELETE FROM criteria_confirmations").run(), /append-only/);
});

test("G-5 comparison reports added, removed and changed requirements, and identical criteria are reported as identical", () => {
  const before = { criteria_version: "a-v1", items: [
    { id: "X1", title: "README exists", check: { type: "file_exists", path: "README.md" } },
    { id: "X2", title: "Tests pass", check: { type: "check_status_success", name: "test" } },
  ], manual_criteria: ["Demo is recorded"] };
  const after = { criteria_version: "a-v2", items: [
    { id: "X1", title: "README exists", check: { type: "file_exists", path: "docs/README.md" } },
    { id: "X3", title: "License present", check: { type: "file_exists", path: "LICENSE" } },
  ], manual_criteria: ["Demo is recorded", "Security review done"] };
  const d = diffCriteria(before, after);
  assert.deepEqual(d.automated.added.map((x) => x.id), ["X3"]);
  assert.deepEqual(d.automated.removed.map((x) => x.id), ["X2"]);
  assert.deepEqual(d.automated.changed.map((x) => x.id), ["X1"]);
  assert.deepEqual(d.automated.changed[0].fields, ["check"]);
  assert.deepEqual(d.manual_statements.added, ["Security review done"]);
  assert.equal(d.identical, false);
  assert.equal(diffCriteria(before, before).identical, true);
  assert.notEqual(d.commitments.before, d.commitments.after);
  assert.equal(criteriaCommitment(before), d.commitments.before);
});

test("G-6 challenge input is validated: criterion must exist, explanation must be specific, references must be public and clean", () => {
  const criteria = { items: [{ id: "C1", title: "t", check: { type: "file_exists", path: "README.md" } }], manual_criteria: [] };
  assert.throws(() => validateChallengeInput({ criterion_id: "NOPE", disagreement: longText }, criteria), (e) => e.code === "criterion_not_found");
  assert.throws(() => validateChallengeInput({ criterion_id: "C1", disagreement: "too short" }, criteria), (e) => e instanceof ZecError);
  assert.throws(() => validateChallengeInput({ criterion_id: "C1", disagreement: longText, references: ["http://insecure.example/x"] }, criteria), (e) => e instanceof ZecError);
  assert.throws(() => validateChallengeInput({ criterion_id: "C1", disagreement: longText, references: ["AGE-SECRET-KEY-1ABCDEFGHIJ"] }, criteria), (e) => e.code === "secret_material_refused");
  assert.throws(() => validateChallengeInput({ criterion_id: "C1", disagreement: longText, references: Array(6).fill("https://example.org/a") }, criteria), (e) => e instanceof ZecError);
  const ok = validateChallengeInput({ criterion_id: "C1", disagreement: longText, references: ["https://github.com/example/strong-sample/pull/1", "docs/install.md"] }, criteria);
  assert.equal(ok.criterion_id, "C1");
  assert.equal(ok.references.length, 2);
});

test("G-7 a challenge is recorded against the decision it was raised under, and the decision is untouched", async () => {
  const env = setup();
  const id = await decidedReview(env);
  const before = (await env.call("GET", `/reviews/${id}/decision`)).body;
  const crit = (await env.call("GET", `/reviews/${id}/criteria`)).body.snapshot.automated[0].id;
  const c = await env.call("POST", `/reviews/${id}/challenges`, { criterion_id: crit, disagreement: longText, references: ["https://github.com/example/strong-sample"], created_by: "Ada Reviewer" });
  assert.equal(c.status, 201);
  assert.equal(c.body.challenge.status, "open");
  const decRow = env.db.prepare("SELECT id FROM decisions WHERE review_id=? ORDER BY created_at DESC LIMIT 1").get(id);
  assert.ok(decRow, "the review has a recorded decision");
  assert.equal(c.body.challenge.decision_id_at_creation, decRow.id, "the challenge names the decision it was raised under");
  const after = (await env.call("GET", `/reviews/${id}/decision`)).body;
  assert.deepEqual(after, before, "raising a challenge never changes the decision");
  const list = (await env.call("GET", `/reviews/${id}/challenges`)).body;
  assert.equal(list.challenges.length, 1);
});

test("G-8 reconsideration creates a linked revision; the original review, decision and challenge history stay unchanged", async () => {
  const env = setup();
  const id = await decidedReview(env);
  const decisionBefore = JSON.stringify((await env.call("GET", `/reviews/${id}/decision`)).body);
  const crit = (await env.call("GET", `/reviews/${id}/criteria`)).body.snapshot.automated[0].id;
  const c = await env.call("POST", `/reviews/${id}/challenges`, { criterion_id: crit, disagreement: longText, created_by: "Ada Reviewer" });
  const cid = c.body.challenge.id;
  const rec = await env.call("POST", `/reviews/${id}/challenges/${cid}/reconsider`, {});
  assert.equal(rec.status, 201);
  assert.equal(rec.body.challenge.status, "reconsideration_requested");
  const revId = rec.body.revision_id;
  const revRow = env.db.prepare("SELECT base_review_id, revision_no FROM reviews WHERE id=?").get(revId);
  assert.equal(revRow.base_review_id, id);
  const linked = (await env.call("GET", `/reviews/${revId}/challenges`)).body;
  assert.equal(linked.linked_from.length, 1);
  assert.equal(linked.linked_from[0].id, cid);
  assert.equal(JSON.stringify((await env.call("GET", `/reviews/${id}/decision`)).body), decisionBefore);
  const again = await env.call("POST", `/reviews/${id}/challenges/${cid}/reconsider`, {});
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "challenge_not_open");
});

test("G-9 a withdrawn challenge cannot be reconsidered; an open one can be withdrawn", async () => {
  const env = setup();
  const id = await decidedReview(env);
  const crit = (await env.call("GET", `/reviews/${id}/criteria`)).body.snapshot.automated[0].id;
  const c = await env.call("POST", `/reviews/${id}/challenges`, { criterion_id: crit, disagreement: longText, created_by: "Ada Reviewer" });
  const w = await env.call("POST", `/reviews/${id}/challenges/${c.body.challenge.id}/withdraw`, {});
  assert.equal(w.body.challenge.status, "withdrawn");
  const r = await env.call("POST", `/reviews/${id}/challenges/${c.body.challenge.id}/reconsider`, {});
  assert.equal(r.status, 409);
  assert.throws(() => env.db.prepare("UPDATE evidence_challenges SET disagreement='rewritten'").run(), /immutable/);
  assert.throws(() => env.db.prepare("DELETE FROM evidence_challenges").run(), /never deleted/);
});

test("G-10 the comparison endpoint shows the difference between a review and its base", async () => {
  const env = setup();
  const id = await decidedReview(env);
  const rev = await env.call("POST", `/reviews/${id}/revisions`, {});
  const d = await env.call("GET", `/reviews/${rev.body.id ?? rev.body.revision_id}/criteria/diff`);
  assert.equal(d.status, 200);
  assert.equal(d.body.diff.identical, true, "a revision keeps the same criteria");
});
