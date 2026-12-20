// LIVE evidence source: public GitHub REST data, read-only, pinned to an immutable commit SHA.
// Guards: https only, host allowlist, timeout per request, bounded response bytes, no tokens,
// no repository code execution, rate-limit errors surfaced (never retried silently).
import { ZecError } from "../errors/zecError.js";

export const ALLOWED_HOSTS = Object.freeze(["api.github.com"]);
export const LIMITS = Object.freeze({ timeoutMs: 10_000, maxJsonBytes: 512 * 1024, maxFileBytes: 128 * 1024, maxCheckPages: 10 });
export const CHECK_PER_PAGE = 100;
// Errors that end check-run pagination with an incomplete (never PASS-capable) collection instead of aborting.
const COLLECTION_ERRORS = new Set(["github_rate_limited", "github_timeout", "evidence_source_unavailable", "evidence_too_large"]);
const COMMIT_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export class LiveGithubSource {
  /**
   * @param {object} o
   * @param {string} o.repo          "owner/name"
   * @param {Function} [o.fetchImpl] injected transport (tests); defaults to global fetch
   * @param {string}  [o.baseUrl]    must resolve to an allowlisted https host
   */
  constructor({ repo, fetchImpl = globalThis.fetch, baseUrl = "https://api.github.com", limits = LIMITS }) {
    if (typeof repo !== "string" || !REPO_RE.test(repo)) throw new ZecError("invalid_repo", "repo must be owner/name");
    const base = new URL(baseUrl);
    if (base.protocol !== "https:" || !ALLOWED_HOSTS.includes(base.hostname)) {
      throw new ZecError("host_not_allowed", `GitHub host ${base.hostname} is not on the allowlist`);
    }
    this.repo = repo;
    this.base = base;
    this.fetchImpl = fetchImpl;
    this.limits = limits;
    this.mode = "live";
    this.requests = 0;
  }

  url(path) {
    const u = new URL(`/repos/${this.repo}${path}`, this.base);
    if (u.protocol !== "https:" || !ALLOWED_HOSTS.includes(u.hostname)) {
      throw new ZecError("host_not_allowed", `refusing request to ${u.hostname}`);
    }
    return u;
  }

  async request(path) {
    const u = this.url(path);
    this.requests += 1;
    let res;
    try {
      res = await this.fetchImpl(u, {
        method: "GET", redirect: "error", credentials: "omit",
        headers: { accept: "application/vnd.github+json", "user-agent": "zecevidence-evidence-collector", "x-github-api-version": "2022-11-28" },
        signal: AbortSignal.timeout(this.limits.timeoutMs),
      });
    } catch (err) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") throw new ZecError("github_timeout", `GitHub did not answer within ${this.limits.timeoutMs} ms`);
      throw new ZecError("evidence_source_unavailable", "GitHub is unreachable");
    }
    const remaining = res.headers.get("x-ratelimit-remaining");
    this.lastRemaining = remaining === null ? null : Number(remaining);
    const retryAfter = res.headers.get("retry-after");
    if ((res.status === 403 || res.status === 429) && (remaining === "0" || retryAfter)) {
      const reset = res.headers.get("x-ratelimit-reset");
      const when = reset ? new Date(Number(reset) * 1000).toISOString() : `after ${retryAfter ?? "a while"} s`;
      throw new ZecError("github_rate_limited", `GitHub rate limit reached; retry ${when}`);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new ZecError("evidence_source_unavailable", `GitHub answered HTTP ${res.status}`);
    const text = await readBounded(res, this.limits.maxJsonBytes);
    try {
      return JSON.parse(text);
    } catch {
      throw new ZecError("evidence_source_unavailable", "GitHub returned a non-JSON body");
    }
  }

  async fetchCommit(sha) {
    if (typeof sha !== "string" || !COMMIT_RE.test(sha)) throw new ZecError("invalid_commit_sha", "commit must be a full lowercase 40-hex SHA");
    const c = await this.request(`/commits/${sha}`);
    if (!c) throw new ZecError("evidence_source_unavailable", "commit not found in repository");
    if (c.sha !== sha) throw new ZecError("commit_mismatch", "GitHub returned a different commit than requested");
    return {
      sha: c.sha,
      author: c.commit?.author?.name ?? null,
      date: c.commit?.author?.date ?? null,
      message: String(c.commit?.message ?? "").split("\n")[0].slice(0, 200),
      parents: (c.parents ?? []).map((p) => p.sha),
      source_url: c.html_url ?? null,
    };
  }

  /** Returns null when the file is absent at the pinned commit (recorded as `missing`). */
  async fetchFile(path, sha) {
    if (!COMMIT_RE.test(sha)) throw new ZecError("invalid_commit_sha", "commit must be a full lowercase 40-hex SHA");
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const meta = await this.request(`/contents/${encodedPath}?ref=${sha}`);
    if (!meta || Array.isArray(meta) || meta.type !== "file") return null;
    if (meta.size > this.limits.maxFileBytes || meta.encoding !== "base64" || typeof meta.content !== "string") {
      return { content: null, blob_sha: meta.sha, reason: "too_large_or_unsupported" };
    }
    const content = Buffer.from(meta.content, "base64").toString("utf8");
    return { content, blob_sha: meta.sha, source_url: meta.html_url ?? null };
  }

  /**
   * All check-runs of the commit, paginated (filter=all, 100 per page, at most limits.maxCheckPages pages).
   * Returns { runs, completeness }. completeness.complete is true only when every observed run was collected
   * and the count matches GitHub's total_count. Otherwise the reason is recorded (rate limit, timeout,
   * page cap, short page) and the caller must not conclude PASS from the subset.
   */
  async fetchCheckRuns(sha) {
    if (!COMMIT_RE.test(sha)) throw new ZecError("invalid_commit_sha", "commit must be a full lowercase 40-hex SHA");
    const runs = [];
    const completeness = {
      source: "github", endpoint: "check-runs", filter: "all", per_page: CHECK_PER_PAGE,
      pages_fetched: 0, runs_observed: 0, total_count: null, complete: false, reason: null,
    };
    for (let page = 1; ; page += 1) {
      if (page > this.limits.maxCheckPages) { completeness.reason = "page_cap_reached"; break; }
      if (page > 1 && this.lastRemaining === 0) { completeness.reason = "rate_limit_exhausted"; break; }
      let body;
      try {
        body = await this.request(`/commits/${sha}/check-runs?per_page=${CHECK_PER_PAGE}&page=${page}&filter=all`);
      } catch (err) {
        if (!COLLECTION_ERRORS.has(err.code)) throw err;
        completeness.reason = err.code;
        break;
      }
      if (!body) { completeness.reason = "not_found"; break; }
      completeness.pages_fetched += 1;
      const total = Number(body.total_count);
      if (!Number.isSafeInteger(total) || total < 0) { completeness.reason = "invalid_total_count"; break; }
      completeness.total_count = total;
      const list = Array.isArray(body.check_runs) ? body.check_runs : [];
      for (const r of list) runs.push({ name: r.name, status: r.status, conclusion: r.conclusion ?? null, html_url: r.html_url ?? null });
      completeness.runs_observed = runs.length;
      if (runs.length >= total) { completeness.complete = true; break; }
      if (list.length === 0) { completeness.reason = "short_page"; break; }
    }
    return { runs, completeness };
  }
}

/** Reads at most `max` bytes; aborts instead of buffering an unbounded body. */
async function readBounded(res, max) {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) throw new ZecError("evidence_too_large", `GitHub response of ${declared} bytes exceeds ${max}`);
  if (!res.body) {
    const t = await res.text();
    if (Buffer.byteLength(t) > max) throw new ZecError("evidence_too_large", "GitHub response exceeds limit");
    return t;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new ZecError("evidence_too_large", `GitHub response exceeds ${max} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}
