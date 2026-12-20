// AI output contract tests (findings-v1). Fixture responses only; no provider, no network, no spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateFindings, buildSystemPrompt, SEVERITIES, PROMPT_VERSION, FINDINGS_SCHEMA_VERSION, LIMITS } from "../src/ai/reviewer.js";
import { makeService, checkedReview, output, TX1 } from "./helpers.js";
import { FixtureWatchOnly } from "../src/chain/watchonly.js";

const IDS = ["ev_a", "ev_b"];
const f = (over = {}) => ({ severity: "minor", claim: "The file exists.", evidence_ids: ["ev_a"], limitation: "Content not checked.", remediation: null, ...over });
const body = (findings) => JSON.stringify({ findings });

test("K-1 the prompt is generated from the validator constants and names every severity", () => {
  const p = buildSystemPrompt();
  for (const v of SEVERITIES) assert.ok(p.includes(`"${v}"`), `severity ${v} missing from prompt`);
  assert.ok(p.includes(`at most ${LIMITS.claimMax} characters`));
  assert.ok(p.includes(`at most ${LIMITS.limitationMax} characters`));
  assert.ok(p.includes(`1 to ${LIMITS.evidenceIdsMax} strings`));
  assert.ok(p.includes("JSON only") || p.includes("Reply with JSON only"));
  assert.ok(p.includes(FINDINGS_SCHEMA_VERSION));
  assert.match(PROMPT_VERSION, /^review-prompt-v\d+\/findings-v\d+$/);
});
test("K-2 the prompt contains a minimal example that the validator accepts", () => {
  const example = buildSystemPrompt().split("MINIMAL VALID EXAMPLE")[1].split("\n").find((l) => l.startsWith("{"));
  const v = validateFindings(example.replace("<an evidence_id from the input>", "ev_a"), ["ev_a"]);
  assert.equal(v.accepted.length, 1);
});
test("K-3 the previously rejected medium severity is rejected, never remapped", () => {
  const v = validateFindings(body([f({ severity: "medium" })]), IDS);
  assert.equal(v.accepted.length, 0);
  assert.equal(v.rejected[0].code, "bad_severity");
});
test("K-4 every allowed severity is accepted as-is", () => {
  for (const sev of SEVERITIES) {
    const v = validateFindings(body([f({ severity: sev })]), IDS);
    assert.equal(v.accepted[0].severity, sev);
  }
});
test("K-5 Markdown fences and surrounding prose are rejected (JSON only)", () => {
  assert.throws(() => validateFindings("```json\n" + body([f()]) + "\n```", IDS), { code: "provider_schema_invalid" });
  assert.throws(() => validateFindings("Here is the review: " + body([f()]), IDS), { code: "provider_schema_invalid" });
});
test("K-6 a valid empty findings list is accepted as an explicit empty result", () => {
  const v = validateFindings(body([]), IDS);
  assert.equal(v.accepted.length, 0);
  assert.equal(v.rejected.length, 0);
});
test("K-7 top-level keys other than findings are rejected", () => {
  assert.throws(() => validateFindings(JSON.stringify({ findings: [], summary: "x" }), IDS), { code: "provider_schema_invalid" });
});
test("K-8 missing required keys, unknown keys and wrong types are rejected per finding", () => {
  const missing = validateFindings(body([{ severity: "info", claim: "c", evidence_ids: ["ev_a"] }]), IDS);
  assert.equal(missing.rejected[0].code, "unexpected_or_missing_keys");
  const extra = validateFindings(body([f({ verdict: "PASS" })]), IDS);
  assert.equal(extra.rejected[0].code, "unexpected_or_missing_keys");
  const type = validateFindings(body([f({ claim: 42 })]), IDS);
  assert.equal(type.rejected[0].code, "bad_claim");
  const lim = validateFindings(body([f({ limitation: "x".repeat(LIMITS.limitationMax + 1) })]), IDS);
  assert.equal(lim.rejected[0].code, "bad_limitation");
});
test("K-9 evidence references: unknown IDs rejected, empty and oversized lists rejected", () => {
  assert.equal(validateFindings(body([f({ evidence_ids: ["ev_zzz"] })]), IDS).rejected[0].code, "invalid_evidence_reference");
  assert.equal(validateFindings(body([f({ evidence_ids: [] })]), IDS).rejected[0].code, "bad_evidence_ids");
  const many = Array.from({ length: LIMITS.evidenceIdsMax + 1 }, () => "ev_a");
  assert.equal(validateFindings(body([f({ evidence_ids: many })]), IDS).rejected[0].code, "bad_evidence_ids");
});
test("K-10 a partial batch keeps valid findings and rejects only the bad ones", () => {
  const v = validateFindings(body([f(), f({ severity: "critical" })]), IDS);
  assert.equal(v.accepted.length, 1);
  assert.equal(v.rejected.length, 1);
});
test("K-11 a forbidden audit claim is rejected", () => {
  assert.equal(validateFindings(body([f({ claim: "This is a formal security audit." })]), IDS).rejected[0].code, "claims_audit");
});

test("K-12 service: all findings rejected is a failed call, not a successful AI review", async () => {
  const { svc, db } = makeService();
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({ tip: 100, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })] }));
  const bad = { name: "fixture", complete: async () => body([f({ severity: "medium" })]) };
  const err = await svc.runInference(review.id, { provider: bad, maxCents: 1 }).catch((e) => e);
  assert.equal(err.code, "findings_all_rejected");
  assert.equal(err.rejected[0].code, "bad_severity");
  const row = db.prepare("SELECT status, error_code FROM inference_calls WHERE review_id=?").get(review.id);
  assert.equal(row.status, "failed_final");
  assert.equal(row.error_code, "findings_all_rejected");
});
test("K-13 service: a valid empty result is recorded as succeeded with zero findings", async () => {
  const { svc, db } = makeService();
  const review = await checkedReview(svc);
  const inv = svc.createInvoice(review.id, { expected_zat: 100000 });
  svc.reconcile(new FixtureWatchOnly({ tip: 100, outputs: [output({ txid: TX1, height: 99, zat: 100000, pool: "ironwood", toAddress: inv.address })] }));
  const ok = { name: "fixture", complete: async () => body([]) };
  const r = await svc.runInference(review.id, { provider: ok, maxCents: 1 });
  assert.equal(r.accepted, 0);
  assert.equal(r.rejected.length, 0);
  assert.equal(db.prepare("SELECT status FROM inference_calls WHERE review_id=?").get(review.id).status, "succeeded");
});
