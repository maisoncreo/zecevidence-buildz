// Evidence collection. Source-agnostic: FixtureSource (offline, deterministic) or LiveGithubSource
// (src/github/client.js). Each record states its mode; the service refuses a mode mismatch.
import { createHash } from "node:crypto";
import { ZecError } from "../errors/zecError.js";

export { LiveGithubSource } from "../github/client.js";

export const EXCERPT_LIMIT = 4096;
// 2: paginated check-runs (filter=all) with a recorded completeness record. 1 was first page only.
export const COLLECTOR_VERSION = "2";
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

export function evidenceId(parts) {
  return `ev_${sha256(parts.join("|")).slice(0, 16)}`;
}

export class FixtureSource {
  constructor(snapshot) {
    if (snapshot.mode !== "fixture") throw new ZecError("fixture_mode_not_allowed", "FixtureSource requires mode fixture");
    this.snapshot = snapshot;
    this.mode = "fixture";
  }
  fetchCommit(sha) {
    if (this.snapshot.unreachable) throw new ZecError("evidence_source_unavailable", "fixture source marked unreachable");
    if (sha !== this.snapshot.commit.sha) throw new ZecError("evidence_source_unavailable", "commit not present in source");
    return this.snapshot.commit;
  }
  fetchFile(path) {
    const f = this.snapshot.files?.[path];
    return f ? { content: f.content, blob_sha: f.blob_sha ?? sha256(`blob:${path}`) } : null;
  }
  fetchCheckRuns() {
    const runs = this.snapshot.check_runs ?? [];
    return { runs, completeness: { source: "fixture", endpoint: "check-runs", filter: "all", pages_fetched: 1, runs_observed: runs.length, total_count: runs.length, complete: true, reason: null } };
  }
}

/**
 * Build evidence records for one review. Works with sync or async sources.
 * Oversized or unsupported file bodies are recorded with truncated=1 and no content,
 * so the engine answers UNKNOWN for content checks instead of guessing.
 */
export async function collectEvidence(args) {
  return (await collectEvidenceDetailed(args)).items;
}

/** Same as collectEvidence, plus the completeness record of the check-run collection. */
export async function collectEvidenceDetailed({ review, criteria, source, observedAt }) {
  const commit = await source.fetchCommit(review.commit_sha);
  const items = [];
  const metaExcerpt = JSON.stringify({ sha: commit.sha, author: commit.author, date: commit.date, message: commit.message, parents: commit.parents ?? [] });
  items.push(record({ review, kind: "commit_meta", path: null, blob_sha: null, content: metaExcerpt, source_url: commit.source_url ?? null, observedAt, mode: source.mode }));
  const paths = new Set();
  for (const item of criteria.items) if (item.check.path) paths.add(item.check.path);
  for (const path of paths) {
    const f = await source.fetchFile(path, review.commit_sha);
    if (!f) {
      items.push(record({ review, kind: "missing", path, blob_sha: null, content: "", source_url: null, observedAt, mode: source.mode }));
    } else if (f.content === null || f.content === undefined) {
      items.push({ ...record({ review, kind: "file", path, blob_sha: f.blob_sha, content: "", source_url: f.source_url ?? null, observedAt, mode: source.mode }),
        truncated: 1, content_sha256: sha256(`unavailable:${f.blob_sha}`), line_start: null, line_end: null });
    } else {
      items.push(record({ review, kind: "file", path, blob_sha: f.blob_sha, content: f.content, source_url: f.source_url ?? null, observedAt, mode: source.mode }));
    }
  }
  const { runs, completeness } = await source.fetchCheckRuns(review.commit_sha);
  for (const run of runs) {
    const excerpt = JSON.stringify({ name: run.name, status: run.status ?? null, conclusion: run.conclusion ?? null, url: run.html_url ?? null });
    items.push(record({ review, kind: "check_status", path: null, blob_sha: null, content: excerpt, source_url: run.html_url ?? null, observedAt, mode: source.mode }));
  }
  if (!completeness.complete) {
    // Consumed by the engine: an incomplete run list can never support a PASS.
    const excerpt = JSON.stringify({ name: "__truncated__", status: "unknown", conclusion: null, url: null, reason: completeness.reason, pages_fetched: completeness.pages_fetched, runs_observed: completeness.runs_observed, total_count: completeness.total_count });
    items.push(record({ review, kind: "check_status", path: null, blob_sha: null, content: excerpt, source_url: null, observedAt, mode: source.mode }));
  }
  return { items, completeness: { ...completeness, collector_version: COLLECTOR_VERSION } };
}

function record({ review, kind, path, blob_sha, content, source_url, observedAt, mode }) {
  const truncated = content.length > EXCERPT_LIMIT ? 1 : 0;
  const excerpt = truncated ? content.slice(0, EXCERPT_LIMIT) : content;
  const content_sha256 = kind === "file" ? sha256(content) : null;
  const lines = kind === "file" && content.length ? content.split("\n").length : null;
  return {
    // source_url is part of the identity: two distinct check runs with the same name and result stay distinct.
    id: evidenceId([review.id, kind, path ?? "", content_sha256 ?? sha256(excerpt), source_url ?? ""]),
    review_id: review.id,
    kind, path, blob_sha, content_sha256,
    line_start: lines ? 1 : null, line_end: lines,
    excerpt, truncated, source_url,
    observed_at: observedAt, mode,
  };
}
