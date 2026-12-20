// Evidence Context Builder (ZCASH-009C).
// The complete raw inventory stays in the local database (evidence_items). This module produces a bounded,
// deterministic view for the AI provider. Rules:
//  - Nothing is dropped silently: check-runs are aggregated per check name with exact counts; every failing,
//    pending or non-success run keeps its evidence ID; every criterion's engine result is included.
//  - Successful runs of check names that no criterion references are summarised by count, not hidden.
//  - Only evidence IDs present in the context are citable. Anything else is rejected by validateFindings.
//  - The context is budgeted. If it exceeds the budget the builder fails closed (context_too_large); it never truncates
//    negative evidence to fit.
import { createHash } from "node:crypto";
import { ZecError } from "../errors/zecError.js";

export const CONTEXT_VERSION = "ctx-v1";
export const CONTEXT_TOKEN_BUDGET = 5000;
// Conservative estimate: about 3 characters per token for mixed JSON and English.
const estimateTokens = (s) => Math.ceil(s.length / 3);
const FAILING = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);
const MAX_IDS_PER_GROUP = 25;
const FILE_WINDOW_CHARS = 1200;

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Classify one check-run excerpt: negative (failure/pending/other) or success. */
function classify(run) {
  if (run.status !== "completed" || run.conclusion === null || run.conclusion === undefined) return "pending";
  if (run.conclusion === "success") return "success";
  if (FAILING.has(run.conclusion)) return "failure";
  return "other";
}

function parseRun(e) {
  try {
    const r = JSON.parse(e.excerpt ?? "{}");
    return { id: e.id, name: String(r.name ?? ""), status: r.status ?? null, conclusion: r.conclusion ?? null, url: r.url ?? null };
  } catch {
    return { id: e.id, name: "(unparseable)", status: null, conclusion: "other", url: null };
  }
}

/**
 * Build the bounded context.
 * Returns { context, citable_ids, inventory_sha256, stats }.
 */
export function buildEvidenceContext({ review, criteria, evidence, checks, budgetTokens = CONTEXT_TOKEN_BUDGET }) {
  // ---- 1. complete inventory fingerprint (audit) ----
  const inventory = evidence.map((e) => ({ id: e.id, kind: e.kind, path: e.path ?? null, sha: e.content_sha256 ?? null, blob: e.blob_sha ?? null, trunc: e.truncated === 1, excerpt_sha: sha256(e.excerpt ?? ""), source: e.source_url ?? null }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const inventory_sha256 = sha256(JSON.stringify(inventory));

  const referencedChecks = new Set(criteria.items.filter((c) => c.check.type === "check_status_success").map((c) => c.check.name));
  const referencedFiles = new Map();
  for (const c of criteria.items) {
    if (c.check.type === "file_exists" || c.check.type === "file_contains") {
      referencedFiles.set(c.check.path, c.check.type === "file_contains" ? c.check.pattern : null);
    }
  }

  const items = [];
  const citable = new Set();
  const push = (item) => { items.push(item); for (const id of item.evidence_ids) citable.add(id); };

  // ---- 2. files: metadata always; a bounded window only when a criterion matches content ----
  for (const e of evidence.filter((x) => x.kind === "file").sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const pattern = referencedFiles.get(e.path);
    const item = { evidence_id: e.id, evidence_ids: [e.id], kind: "file", path: e.path, sha256: e.content_sha256 ?? null, truncated: e.truncated === 1 };
    if (pattern !== undefined && pattern !== null && e.excerpt) {
      const at = e.excerpt.indexOf(pattern);
      item.window = at >= 0
        ? { pattern_found: true, line: e.excerpt.slice(0, at).split("\n").length, text: e.excerpt.slice(Math.max(0, at - 200), at + FILE_WINDOW_CHARS) }
        : { pattern_found: false, note: e.truncated === 1 ? "not in excerpt; file truncated" : "not found" };
      if (item.window.text) item.window.text = `<untrusted_repo_content id="${e.id}">${item.window.text.replace(/</g, "&lt;")}</untrusted_repo_content>`;
    }
    push(item);
  }
  for (const e of evidence.filter((x) => x.kind === "missing")) {
    push({ evidence_id: e.id, evidence_ids: [e.id], kind: "missing", path: e.path ?? null, note: "required file not present at pinned commit" });
  }
  for (const e of evidence.filter((x) => x.kind === "commit_meta")) {
    push({ evidence_id: e.id, evidence_ids: [e.id], kind: "commit_meta", sha: review.commit_sha });
  }

  // ---- 3. check-runs: aggregate per name, keep every negative run ----
  const runs = evidence.filter((x) => x.kind === "check_status").map(parseRun);
  const groups = new Map();
  for (const r of runs) {
    const g = groups.get(r.name) ?? { name: r.name, runs: 0, success: [], failure: [], pending: [], other: [], url: null };
    g.runs += 1;
    const cls = classify(r);
    g[cls === "success" ? "success" : cls].push(r.id);
    groups.set(r.name, g);
  }
  let omittedNames = 0;
  let omittedRuns = 0;
  for (const g of [...groups.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    for (const k of ["success", "failure", "pending", "other"]) g[k].sort();
    const firstNeg = [...g.failure, ...g.pending, ...g.other].sort()[0];
    g.url = firstNeg ? runs.find((r) => r.id === firstNeg).url : null;
    const negative = g.failure.length + g.pending.length + g.other.length;
    const relevant = referencedChecks.has(g.name);
    if (!relevant && negative === 0) { omittedNames += 1; omittedRuns += g.runs; continue; }
    const ids = [...g.failure, ...g.pending, ...g.other, ...g.success];
    push({
      evidence_id: ids[0], evidence_ids: ids.slice(0, MAX_IDS_PER_GROUP), kind: "check_group", name: g.name,
      runs: g.runs, success: g.success.length, failure: g.failure.length, pending: g.pending.length, other: g.other.length,
      referenced_by_criterion: relevant,
      first_negative_url: g.url,
      note: negative === 0 ? "all runs succeeded" : "contains non-success runs; these are the material negative results",
    });
    // Every negative ID must remain citable even if the list was capped for display.
    for (const id of [...g.failure, ...g.pending, ...g.other]) citable.add(id);
  }
  if (omittedNames) items.push({ kind: "omitted_success_summary", check_names: omittedNames, runs: omittedRuns, note: "successful runs of check names no criterion references; counted, not cited" });

  // ---- 4. engine results: every criterion, always ----
  const engine = checks.map((c) => ({ criterion_id: c.criterion_id, outcome: c.outcome, evidence_ids: c.evidence_ids.slice(0, MAX_IDS_PER_GROUP), reason: c.reason.slice(0, 200) }));
  for (const c of checks) for (const id of c.evidence_ids) citable.add(id);

  const context = {
    context_version: CONTEXT_VERSION,
    review: { repo: `${review.repo_owner}/${review.repo_name}`, commit_sha: review.commit_sha, criteria_version: review.criteria_version },
    raw_inventory: { items: evidence.length, by_kind: countKinds(evidence), inventory_sha256 },
    criteria: criteria.items.map((i) => ({ id: i.id, title: i.title })),
    engine_results: engine,
    evidence: items,
  };
  const text = JSON.stringify(context);
  const tokens = estimateTokens(text);
  if (tokens > budgetTokens) {
    throw new ZecError("context_too_large", `evidence context ${tokens} tokens exceeds the ${budgetTokens}-token budget; nothing was sent`);
  }
  return {
    context,
    citable_ids: [...citable].sort(),
    inventory_sha256,
    stats: { raw_items: evidence.length, included_items: items.length, omitted_success_check_names: omittedNames, omitted_success_runs: omittedRuns, estimated_tokens: tokens, budget_tokens: budgetTokens, context_sha256: sha256(text) },
  };
}

function countKinds(evidence) {
  const out = {};
  for (const e of evidence) out[e.kind] = (out[e.kind] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([x], [y]) => (x < y ? -1 : 1)));
}
