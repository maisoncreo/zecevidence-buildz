// ZCASH-010-R1: revisions, migration, completeness, comparison and findings revalidation (FIXTURE data).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.js";
import { FixtureSource } from "../src/evidence/collector.js";
import { FixtureProvider } from "../src/ai/reviewer.js";
import { runChecks } from "../src/validation/engine.js";
import { load, criteria, makeService, checkedReview, output, TX1 } from "./helpers.js";
import { FixtureWatchOnly } from "../src/chain/watchonly.js";
import { identityKey, compareEvidence, revalidateFindings } from "../src/services/revision.js";

async function paidOriginal() {
  const { svc, db } = makeService();
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({ tip: 100, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })] }));
  return { svc, db, review, inv };
}
const snapshotVariant = (mutate) => {
  const s = load("fixtures/repos/strong.json");
  mutate(s);
  return s;
};

test("RV-1 migration from schema v1 keeps every row and foreign keys, and sets version 2", () => {
  const path = join(mkdtempSync(join(tmpdir(), "zec-mig-")), "v1.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO schema_meta VALUES ('schema_version','1');
    CREATE TABLE reviews (id TEXT PRIMARY KEY, repo_owner TEXT NOT NULL, repo_name TEXT NOT NULL,
      commit_sha TEXT NOT NULL, criteria_version TEXT NOT NULL, criteria_json TEXT NOT NULL,
      mode TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE (repo_owner, repo_name, commit_sha, criteria_version));
    CREATE TABLE decisions (id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES reviews(id), reviewer TEXT NOT NULL,
      outcome TEXT NOT NULL, is_override INTEGER NOT NULL, justification TEXT, engine_outcome_summary TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO reviews VALUES ('rev_old','o','r','${"a".repeat(40)}','v1','{}','fixture','decided','2026-01-01T00:00:00Z');
    INSERT INTO decisions VALUES ('dec_old','rev_old','founder','needs_work',0,NULL,'PASS=1;FAIL=0;UNKNOWN=0','2026-01-02T00:00:00Z');`);
  old.close();
  const db = openDb(path);
  const r = db.prepare("SELECT id, status, base_review_id, revision_no FROM reviews").all().map((x) => ({ ...x }));
  assert.deepEqual(r, [{ id: "rev_old", status: "decided", base_review_id: null, revision_no: 1 }]);
  assert.equal(db.prepare("SELECT outcome FROM decisions WHERE id='dec_old'").get().outcome, "needs_work");
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal(db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get().value, "2");
  // The unique key now includes revision_no: a revision of the same commit is possible, a duplicate revision is not.
  db.prepare("INSERT INTO reviews VALUES ('rev_2','o','r','" + "a".repeat(40) + "','v1','{}','fixture','draft','t','rev_old',2)").run();
  assert.throws(() => db.prepare("INSERT INTO reviews VALUES ('rev_3','o','r','" + "a".repeat(40) + "','v1','{}','fixture','draft','t','rev_old',2)").run(), /UNIQUE/);
});

test("RV-2 creating a revision links it to the original and leaves the original untouched", async () => {
  const { svc, review } = await paidOriginal();
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "founder-test" });
  const before = { evidence: svc.evidenceOf(review.id).map((e) => e.id).sort(), checks: JSON.stringify(svc.checksOf(review.id)), decision: svc.latestDecision(review.id).id };
  const rev = svc.createRevision(review.id);
  assert.equal(rev.base_review_id, review.id);
  assert.equal(rev.revision_no, 2);
  assert.equal(rev.commit_sha, review.commit_sha);
  assert.equal(svc.getReview(review.id).revision_no, 1);
  assert.deepEqual(svc.evidenceOf(review.id).map((e) => e.id).sort(), before.evidence);
  assert.equal(JSON.stringify(svc.checksOf(review.id)), before.checks);
  assert.equal(svc.latestDecision(review.id).id, before.decision);
  assert.equal(svc.createRevision(review.id).revision_no, 3, "each revision gets the next number");
});

test("RV-3 a decided review cannot be re-collected or re-checked in place", async () => {
  const { svc, review } = await paidOriginal();
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "founder-test" });
  await assert.rejects(svc.collectEvidence(review.id, new FixtureSource(load("fixtures/repos/strong.json"))), { code: "review_decided" });
  assert.throws(() => svc.runChecks(review.id), { code: "review_decided" });
});

test("RV-4 a revision inherits the original payment and cannot create an invoice or place an AI order", async () => {
  const { svc, review, inv } = await paidOriginal();
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "founder-test" });
  const rev = svc.createRevision(review.id);
  assert.throws(() => svc.createInvoice(rev.id, { expected_zat: 100000 }), { code: "payment_inherited" });
  const provider = new FixtureProvider({ scenario: "good" });
  await assert.rejects(svc.runInference(rev.id, { provider, maxCents: 1 }), { code: "revision_ai_not_authorized" });
  assert.equal(provider.calls, 0);
  const summary = svc.summaryOf(rev.id);
  assert.equal(summary.paid_invoice_id, inv.id, "the revision shows the original paid invoice");
  assert.equal(svc.summaryOf(rev.id).base_review_id, review.id);
});

test("RV-5 completeness is recorded per collection; an incomplete collection makes check criteria UNKNOWN", async () => {
  const { svc, db } = makeService();
  const snapshot = load("fixtures/repos/strong.json");
  const review = svc.createReview({ repo: "example/strong-sample", commit_sha: snapshot.commit.sha, criteria: criteria(), mode: "fixture" });
  const source = new FixtureSource(snapshot);
  source.fetchCheckRuns = () => ({ runs: [{ name: "test", status: "completed", conclusion: "success" }],
    completeness: { source: "fixture", endpoint: "check-runs", filter: "all", pages_fetched: 1, runs_observed: 1, total_count: 250, complete: false, reason: "rate_limit_exhausted" } });
  const r = await svc.collectEvidence(review.id, source);
  assert.equal(r.completeness.complete, false);
  assert.equal(r.completeness.reason, "rate_limit_exhausted");
  const results = svc.runChecks(review.id).results;
  assert.equal(results.find((x) => x.criterion_id === "C6-ci-green").outcome, "UNKNOWN", "an incomplete run list never supports PASS");
  assert.equal(db.prepare("SELECT complete FROM collection_runs WHERE review_id=?").get(review.id).complete, 0);
});

test("RV-6 comparison reports the exact criterion and evidence differences between revisions", async () => {
  const { svc, review } = await paidOriginal();
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "founder-test" });
  const rev = svc.createRevision(review.id);
  // The revision's commit has no README and its CI check failed: two criteria change.
  const changed = snapshotVariant((s) => { delete s.files["README.md"]; s.check_runs = [{ name: "test", conclusion: "failure" }]; });
  await svc.collectEvidence(rev.id, new FixtureSource(changed));
  svc.runChecks(rev.id);
  const cmp = svc.compareRevision(rev.id);
  const byId = Object.fromEntries(cmp.criteria.map((c) => [c.criterion_id, c]));
  assert.equal(byId["C1-readme"].base_stored.outcome, "PASS");
  assert.equal(byId["C1-readme"].revision.outcome, "FAIL");
  assert.equal(byId["C1-readme"].changed, true);
  assert.equal(byId["C5-commit-pinned"].changed, false);
  assert.ok(cmp.evidence.removed.some((e) => e.description.startsWith("README.md")), "removed README is listed");
  assert.ok(cmp.evidence.added.some((e) => e.description.includes("check \"test\": failure")), "new failing run is listed");
  assert.equal(cmp.base.decision.outcome, "needs_work", "the human decision of the original is shown, not copied");
  assert.equal(cmp.revision.checks_engine, "1.0.1");
});

test("RV-7 revalidation: findings are carried forward only when every cited record keeps its identity", async () => {
  const { svc, review } = await paidOriginal();
  await svc.runInference(review.id, { provider: new FixtureProvider({ scenario: "good" }), maxCents: 1 });
  const findings = svc.findingsOf(review.id);
  assert.ok(findings.length > 0, "fixture AI produced findings for the original");
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "founder-test" });
  const rev = svc.createRevision(review.id);
  const changed = snapshotVariant((s) => { s.files["README.md"].content = "# changed readme\n"; });
  await svc.collectEvidence(rev.id, new FixtureSource(changed));
  svc.runChecks(rev.id);
  const out = svc.revalidateRevision(rev.id);
  const baseItems = svc.evidenceOf(review.id);
  const revItems = svc.evidenceOf(rev.id);
  const revKeys = new Set(revItems.map(identityKey));
  for (const f of findings) {
    const row = svc.revalidationsOf(rev.id).find((r) => r.finding_id === f.id);
    const expectCarried = f.evidence_ids.every((id) => revKeys.has(identityKey(baseItems.find((e) => e.id === id))));
    assert.equal(row.status, expectCarried ? "carried_forward" : "stale", `finding ${f.id}`);
    assert.equal(row.source, "historical_ai_interpretation");
    assert.equal(row.claim, f.claim, "the historical claim text is not edited");
  }
  assert.equal(out.total, findings.length);
  assert.equal(svc.findingsOf(review.id).length, findings.length, "original findings are unchanged");
  assert.equal(svc.findingsOf(rev.id).length, 0, "no new AI finding is created for the revision");
});

test("RV-8 revalidation maps an identical record across revisions by content, not by row id", () => {
  const base = [{ id: "ev_base_1", kind: "file", path: "README.md", content_sha256: "abc", blob_sha: "b1", excerpt: "x" }];
  const rev = [{ id: "ev_rev_1", kind: "file", path: "README.md", content_sha256: "abc", blob_sha: "b1", excerpt: "x" }];
  const [row] = revalidateFindings([{ id: "fnd_1", evidence_ids: ["ev_base_1"], claim: "c" }], base, rev);
  assert.equal(row.status, "carried_forward");
  assert.deepEqual(row.evidence_map, { ev_base_1: "ev_rev_1" });
  const [stale] = revalidateFindings([{ id: "fnd_2", evidence_ids: ["ev_base_1"], claim: "c" }], base, []);
  assert.equal(stale.status, "stale");
  assert.deepEqual(stale.unmapped_ids, ["ev_base_1"]);
  const evalCmp = compareEvidence(base, rev);
  assert.equal(evalCmp.unchanged, 1);
  assert.equal(evalCmp.added.length + evalCmp.removed.length, 0);
});

test("RV-9 the revision engine result is recomputed from its own evidence (no reuse of the original)", async () => {
  const { svc, review } = await paidOriginal();
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "founder-test" });
  const rev = svc.createRevision(review.id);
  await svc.collectEvidence(rev.id, new FixtureSource(load("fixtures/repos/strong.json")));
  const results = svc.runChecks(rev.id).results;
  const direct = runChecks({ review: svc.getReview(rev.id), criteria: criteria(), evidence: svc.evidenceOf(rev.id) });
  assert.deepEqual(results.map((r) => r.outcome), direct.map((r) => r.outcome));
});

// ---- HTTP contract for revisions (FIXTURE mode) ------------------------------------------------
import { createApp } from "../src/api/app.js";
import { tempDbPath } from "./helpers.js";
test("API-R1 revision routes: create, guard, compare, revalidate; errors use the contract codes", async () => {
  const path = tempDbPath();
  const app = createApp({ db: openDb(path), mode: "fixture", config: { keyDir: join(path, "..", "keys-r1") } });
  const call = (method, p, body) => app.handle({ method, path: `/api/v1${p}`, body, headers: {} });
  const r = await call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: "1".repeat(40) });
  const id = r.body.id;
  assert.equal((await call("POST", `/reviews/${id}/evidence`)).status, 200);
  assert.equal((await call("POST", `/reviews/${id}/checks`)).status, 200);
  assert.equal((await call("POST", `/reviews/${id}/decision`, { outcome: "needs_work", reviewer: "h" })).status, 201);
  const created = await call("POST", `/reviews/${id}/revisions`);
  assert.equal(created.status, 201);
  assert.equal(created.body.base_review_id, id);
  assert.equal(created.body.revision_no, 2);
  const revId = created.body.id;
  assert.equal((await call("POST", `/reviews/${revId}/revisions`)).body.error.code, "revision_of_revision");
  assert.equal((await call("POST", `/reviews/${id}/comparison`)).status, 405, "comparison is GET only");
  assert.equal((await call("GET", `/reviews/${id}/comparison`)).body.error.code, "not_a_revision");
  assert.equal((await call("POST", `/reviews/${revId}/invoices`, {})).body.error.code, "payment_inherited");
  assert.equal((await call("POST", `/reviews/${id}/evidence`)).body.error.code, "review_decided");
  assert.equal((await call("POST", `/reviews/${revId}/evidence`)).status, 200, "the revision collects its own evidence");
  assert.equal((await call("POST", `/reviews/${revId}/checks`)).status, 200);
  const cmp = await call("GET", `/reviews/${revId}/comparison`);
  assert.equal(cmp.status, 200);
  assert.equal(cmp.body.criteria.length, 6);
  assert.equal(cmp.body.base.decision.outcome, "needs_work");
  const rv = await call("POST", `/reviews/${revId}/revalidate-findings`);
  assert.equal(rv.status, 200);
  assert.equal(rv.body.total, 0, "no findings on the original yet");
});

test("PK-1 a revision pack: human decision, historical findings labelled, references closed, original pack unchanged", async () => {
  const { verifyPack } = await import("../src/evidence/pack.js");
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pemPub = publicKey.export({ type: "spki", format: "pem" });
  const { svc, review } = await paidOriginal();
  await svc.runInference(review.id, { provider: new FixtureProvider({ scenario: "good" }), maxCents: 1 });
  svc.recordDecision(review.id, { outcome: "needs_work", reviewer: "founder-test" });
  const originalBefore = JSON.stringify(svc.buildPackBody(review.id));
  const rev = svc.createRevision(review.id);
  await svc.collectEvidence(rev.id, new FixtureSource(load("fixtures/repos/strong.json")));
  svc.runChecks(rev.id);
  svc.revalidateRevision(rev.id);
  assert.throws(() => svc.buildPackBody(rev.id), { code: "not_decided" }, "a pack needs a decision");
  svc.recordDecision(rev.id, { outcome: "accepted", reviewer: "founder-test", justification: "accepted within the defined criteria" });
  const body = svc.buildPackBody(rev.id);
  assert.equal(body.decision.outcome, "accepted");
  assert.deepEqual(body.findings, [], "no new AI finding in a revision pack");
  assert.ok(body.historical_findings.length > 0);
  assert.ok(body.historical_findings.every((f) => f.source === "historical_ai_interpretation"));
  assert.equal(body.inference.calls.length, 0);
  assert.equal(body.inference.historical_calls.length, 1, "the original AI call is listed as historical");
  const signed = svc.buildPack(rev.id, { privateKey, keyId: "test" });
  assert.equal(verifyPack(signed, { publicKey: pemPub, allowFixture: true }).ok, true);
  const tampered = JSON.parse(JSON.stringify(signed));
  tampered.historical_findings[0].claim += " ";
  assert.equal(verifyPack(tampered, { publicKey: pemPub, allowFixture: true }).ok, false, "altered historical claim fails the signature");
  const dangling = { ...signed, historical_findings: [{ ...signed.historical_findings[0], evidence_ids: ["ev_not_in_pack"] }] };
  const { signature: _sig, ...unsigned } = dangling;
  const resigned = { ...unsigned, signature: svc.buildPack(rev.id, { privateKey, keyId: "test" }).signature };
  const danglingResult = verifyPack(resigned, { publicKey: pemPub, allowFixture: true });
  assert.equal(danglingResult.ok, false, "a dangling reference fails the reference check");
  assert.ok(danglingResult.failed.includes("evidence_references") || danglingResult.failed.includes("signature") || danglingResult.failed.includes("body_hash"));
  assert.equal(JSON.stringify(svc.buildPackBody(review.id)), originalBefore, "the original pack body is unchanged");
});
