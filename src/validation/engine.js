// Deterministic validation engine: PASS / FAIL / UNKNOWN. No AI, no network.
// UNKNOWN means "insufficient evidence" and is never treated as PASS.
export const ENGINE_VERSION = "1.0.1"; // 1.0.1: a truncated check-run list is UNKNOWN, never PASS (QA-1)

export function runChecks({ review, criteria, evidence }) {
  return criteria.items.map((item) => evaluate(item, review, evidence));
}

function evaluate(item, review, evidence) {
  const c = item.check;
  const id = item.id;
  if (c.type === "file_exists" || c.type === "file_contains") {
    const file = evidence.find((e) => e.kind === "file" && e.path === c.path);
    const missing = evidence.find((e) => e.kind === "missing" && e.path === c.path);
    if (file) {
      if (c.type === "file_exists") {
        return result(id, "PASS", [file.id], `file present at pinned commit (sha256 ${file.content_sha256.slice(0, 12)}…)`);
      }
      const at = file.excerpt.indexOf(c.pattern);
      if (at >= 0) {
        const line = file.excerpt.slice(0, at).split("\n").length;
        return result(id, "PASS", [file.id], `pattern found in ${c.path} at line ${line}`);
      }
      if (file.truncated) {
        return result(id, "UNKNOWN", [file.id], `"${c.pattern}" not found in the first ${file.excerpt.length} characters of ${c.path}; the file is truncated, so the result is UNKNOWN`);
      }
      return result(id, "FAIL", [file.id], `${c.path} does not contain "${c.pattern}" at the pinned commit`);
    }
    if (missing) return result(id, "FAIL", [missing.id], `${c.path} not present at pinned commit`);
    return result(id, "UNKNOWN", [], `no evidence collected for ${c.path}`);
  }
  if (c.type === "commit_pinned") {
    const meta = evidence.find((e) => e.kind === "commit_meta");
    if (!meta) return result(id, "UNKNOWN", [], "no commit metadata collected");
    const sha = JSON.parse(meta.excerpt).sha;
    return sha === review.commit_sha
      ? result(id, "PASS", [meta.id], `commit matches pinned SHA ${sha.slice(0, 12)}`)
      : result(id, "FAIL", [meta.id], `commit ${sha.slice(0, 12)} differs from pinned SHA`);
  }
  if (c.type === "check_status_success") {
    // Every observed run with this name counts. Any failed run fails the criterion (conservative:
    // a red rerun at the pinned commit is a finding); any incomplete run without a failure is UNKNOWN.
    // The collector marks an incomplete run list (total_count > fetched). Runs of this name may be missing,
    // so a PASS cannot be concluded from the fetched subset: UNKNOWN, never PASS.
    const incomplete = evidence.find((e) => e.kind === "check_status" && JSON.parse(e.excerpt).name === "__truncated__");
    if (incomplete) return result(id, "UNKNOWN", [incomplete.id], `check-run list is incomplete (not all runs were collected); "${c.name}" cannot be concluded`);
    const runs = evidence.filter((e) => e.kind === "check_status" && JSON.parse(e.excerpt).name === c.name);
    if (!runs.length) return result(id, "UNKNOWN", [], `no observed check named "${c.name}"`);
    const ids = runs.map((r) => r.id);
    const outcomes = runs.map((r) => JSON.parse(r.excerpt).conclusion ?? null);
    const failed = runs.filter((r, i) => outcomes[i] !== null && outcomes[i] !== "success");
    if (failed.length) return result(id, "FAIL", failed.map((r) => r.id), `check "${c.name}" concluded ${[...new Set(failed.map((r, i) => JSON.parse(r.excerpt).conclusion))].join(", ")} in ${failed.length} of ${runs.length} run(s)`);
    if (outcomes.some((o) => o === null)) return result(id, "UNKNOWN", ids, `check "${c.name}" not completed in ${outcomes.filter((o) => o === null).length} run(s)`);
    return result(id, "PASS", ids, `check "${c.name}" concluded success in ${runs.length} run(s)`);
  }
  return result(id, "UNKNOWN", [], "unsupported check type");
}

function result(criterion_id, outcome, evidence_ids, reason) {
  return { criterion_id, outcome, evidence_ids, reason, engine_version: ENGINE_VERSION };
}
