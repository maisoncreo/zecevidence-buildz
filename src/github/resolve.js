// ZCASH-012 F01/F13: turn what a non-technical user pastes into a pinned commit and task requirements.
// Read-only GitHub REST calls through LiveGithubSource. Nothing from the repository or the task is executed;
// task text is treated as untrusted data and returned as plain text only.
import { ZecError } from "../errors/zecError.js";
import { LiveGithubSource } from "./client.js";

const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const REF = /^[A-Za-z0-9._\/-]{1,200}$/;
const TASK_BODY_MAX = 20_000;
const MAX_REQUIREMENTS = 10;
const MAX_REQUIREMENT_CHARS = 200;

/**
 * Accepts "owner/name", "https://github.com/owner/name[/tree/<ref>|/commit/<sha>|/pull/<n>|/issues/<n>]".
 * Only github.com over https is accepted. Anything else is refused with a plain message.
 */
export function parseGithubInput(input) {
  if (typeof input !== "string" || input.trim().length === 0 || input.length > 300) {
    throw new ZecError("invalid_repo", "paste a GitHub repository, commit, pull request or issue link");
  }
  const text = input.trim();
  let owner, name, rest = "";
  if (/^[^/\s:]+\/[^/\s:]+$/.test(text)) {
    [owner, name] = text.split("/");
  } else {
    let u;
    try { u = new URL(text); } catch { throw new ZecError("invalid_repo", "that is not a valid link; paste a full https://github.com/... address"); }
    if (u.protocol !== "https:" || u.hostname !== "github.com" || u.username || u.password || u.port) {
      throw new ZecError("invalid_repo", "only https://github.com links are supported");
    }
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 2) throw new ZecError("invalid_repo", "the link must include the owner and repository name");
    [owner, name] = parts;
    rest = parts.slice(2);
  }
  name = name.replace(/\.git$/, "");
  if (!REPO_PART.test(owner) || !REPO_PART.test(name)) throw new ZecError("invalid_repo", "owner or repository name has invalid characters");
  const repo = `${owner}/${name}`;
  if (rest.length === 0) return { repo, kind: "repository" };
  if (rest[0] === "commit" && rest.length === 2 && SHA.test(rest[1].toLowerCase())) {
    return { repo, kind: "commit", sha: rest[1].toLowerCase() };
  }
  if (rest[0] === "tree" && rest.length >= 2) {
    const ref = rest.slice(1).join("/");
    if (!REF.test(ref) || ref.includes("..")) throw new ZecError("invalid_repo", "branch or tag name is not supported");
    return { repo, kind: "ref", ref };
  }
  if ((rest[0] === "pull" || rest[0] === "issues") && rest.length === 2 && /^[1-9][0-9]{0,8}$/.test(rest[1])) {
    return { repo, kind: rest[0] === "pull" ? "pull" : "issue", number: Number(rest[1]) };
  }
  throw new ZecError("invalid_repo", "supported links: repository, /tree/<branch>, /commit/<sha>, /pull/<n>, /issues/<n>");
}

/**
 * Resolves a mutable reference (branch, tag, pull request head) to an immutable full commit SHA.
 * A pull request is resolved to its head commit; if that commit is not reachable in the repository, GitHub
 * returns not-found and the caller receives a clear message instead of a guessed SHA.
 */
export async function resolveRevision(parsed, { fetchImpl, githubBase } = {}) {
  if (parsed.kind === "commit") {
    const src = new LiveGithubSource({ repo: parsed.repo, fetchImpl, baseUrl: githubBase });
    const c = await src.fetchCommit(parsed.sha);
    return { repo: parsed.repo, commit_sha: c.sha, resolved_from: "commit link", title: c.message, source_url: c.source_url };
  }
  const src = new LiveGithubSource({ repo: parsed.repo, fetchImpl, baseUrl: githubBase });
  if (parsed.kind === "repository") {
    const r = await src.request("");
    if (!r) throw new ZecError("evidence_source_unavailable", "repository not found or not public");
    const c = await src.request(`/commits/${encodeURIComponent(r.default_branch)}`);
    if (!c || !SHA.test(c.sha)) throw new ZecError("evidence_source_unavailable", "could not resolve the default branch");
    return { repo: parsed.repo, commit_sha: c.sha, resolved_from: `default branch (${r.default_branch})`, title: String(c.commit?.message ?? "").split("\n")[0].slice(0, 200), source_url: c.html_url ?? null };
  }
  if (parsed.kind === "ref") {
    const c = await src.request(`/commits/${parsed.ref.split("/").map(encodeURIComponent).join("/")}`);
    if (!c || !SHA.test(c.sha)) throw new ZecError("evidence_source_unavailable", "branch or tag not found");
    return { repo: parsed.repo, commit_sha: c.sha, resolved_from: `branch or tag ${parsed.ref}`, title: String(c.commit?.message ?? "").split("\n")[0].slice(0, 200), source_url: c.html_url ?? null };
  }
  if (parsed.kind === "pull") {
    const pr = await src.request(`/pulls/${parsed.number}`);
    if (!pr) throw new ZecError("evidence_source_unavailable", "pull request not found");
    const head = pr.head?.sha;
    if (!SHA.test(head ?? "")) throw new ZecError("evidence_source_unavailable", "pull request has no resolvable head commit");
    return { repo: parsed.repo, commit_sha: head, resolved_from: `pull request #${parsed.number} (head at resolution time)`, title: String(pr.title ?? "").slice(0, 200), source_url: pr.html_url ?? null };
  }
  throw new ZecError("invalid_repo", "this link does not name a commit; use a repository, branch, commit or pull request");
}

/**
 * Reads an issue or pull request and extracts Markdown task-list items as SOURCE requirements.
 * Items are returned verbatim (truncated) and are never converted into automated checks.
 */
export async function fetchTaskReference(parsed, { fetchImpl, githubBase } = {}) {
  if (parsed.kind !== "issue" && parsed.kind !== "pull") throw new ZecError("invalid_repo", "task import needs an issue or pull request link");
  const src = new LiveGithubSource({ repo: parsed.repo, fetchImpl, baseUrl: githubBase });
  const item = await src.request(`/${parsed.kind === "pull" ? "pulls" : "issues"}/${parsed.number}`);
  if (!item) throw new ZecError("evidence_source_unavailable", "issue or pull request not found");
  const body = String(item.body ?? "").slice(0, TASK_BODY_MAX);
  const requirements = [];
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s+\[( |x|X)\]\s+(.+)$/);
    if (!m) continue;
    const text = m[2].trim().slice(0, MAX_REQUIREMENT_CHARS);
    if (text.length >= 3) requirements.push({ text, checked_in_source: m[1].toLowerCase() === "x", origin: "source" });
    if (requirements.length >= MAX_REQUIREMENTS) break;
  }
  return {
    repo: parsed.repo,
    kind: parsed.kind,
    number: parsed.number,
    title: String(item.title ?? "").slice(0, 200),
    state: item.state ?? null,
    source_url: item.html_url ?? null,
    body_truncated: String(item.body ?? "").length > TASK_BODY_MAX,
    requirements,
    note: requirements.length
      ? "Items come from the task's checklist. Each one is a statement for a person to confirm; none is an automated check."
      : "The task has no Markdown checklist. Write the requirements yourself; nothing was inferred.",
  };
}
