// ZCASH-012D Track D: sealed criteria snapshots, human confirmations, change detection, criterion challenges.
// Everything here is a LOCAL record. A confirmation records one person's confirmation; it never records that two
// parties agreed. Nothing here is anchored on Zcash. Existing reviews, decisions and signed packs are never edited:
// a reconsideration creates a new linked revision through the existing revision model.
import { randomUUID } from "node:crypto";
import { ZecError } from "../errors/zecError.js";
import { criteriaCommitment } from "../evidence/seal.js";
import { canonicalize } from "../evidence/pack.js";
import { SECRET_PATTERNS } from "../ai/reviewer.js";
import { getRow, allRows } from "../store/db.js";

const bad = (msg) => new ZecError("invalid_governance_input", msg);
const SCOPE = "Records that this person confirmed these criteria as the review scope. It does not record the agreement of any other party and it is not a legal agreement.";

export function describeCheck(check) {
  switch (check?.type) {
    case "file_exists": return `The file ${check.path} exists at the pinned commit`;
    case "file_contains": return `The file ${check.path} contains the text "${check.pattern}"`;
    case "commit_pinned": return "Evidence is collected for the pinned commit";
    case "check_status_success": return `The CI check "${check.name}" concluded with success`;
    default: return "Unrecognised check";
  }
}

/** Human-readable snapshot of a criteria document, with its commitment. Stored locally; not anchored on Zcash. */
export function criteriaSnapshot(criteria) {
  return {
    criteria_version: criteria.criteria_version,
    commitment_sha256: criteriaCommitment(criteria),
    storage: "stored_locally",
    anchored_on_zcash: false,
    automated: criteria.items.map((i) => ({ id: i.id, title: i.title, check: describeCheck(i.check) })),
    manual_statements: (criteria.manual_criteria ?? []).map((text) => ({ text, checked_by_tool: false })),
  };
}

/** Confirmation status for the current criteria, including whether they changed since the last confirmation. */
export function criteriaStatus(db, review, criteria) {
  const commitment = criteriaCommitment(criteria);
  const confirmations = allRows(db, "SELECT id, criteria_commitment, confirmed_by, confirmed_at, scope_statement FROM criteria_confirmations WHERE review_id=? ORDER BY confirmed_at", review.id);
  const last = confirmations[confirmations.length - 1] ?? null;
  return {
    commitment_sha256: commitment,
    confirmations,
    confirmed: !!last && last.criteria_commitment === commitment,
    changed_since_confirmation: !!last && last.criteria_commitment !== commitment,
  };
}

export function confirmCriteria(db, review, criteria, { confirmed_by, commitment }, now) {
  const name = typeof confirmed_by === "string" ? confirmed_by.trim() : "";
  if (name.length < 2 || name.length > 80) throw bad("enter the name of the person confirming (2 to 80 characters)");
  const current = criteriaCommitment(criteria);
  if (commitment !== current) throw new ZecError("criteria_changed", "the criteria changed since you read them; reload and confirm the current version");
  const row = { id: `cc_${randomUUID()}`, review_id: review.id, criteria_commitment: current, confirmed_by: name, scope_statement: SCOPE, confirmed_at: now };
  db.prepare("INSERT INTO criteria_confirmations (id, review_id, criteria_commitment, confirmed_by, scope_statement, confirmed_at) VALUES (@id, @review_id, @criteria_commitment, @confirmed_by, @scope_statement, @confirmed_at)").run(row);
  return row;
}

/**
 * Compares two criteria documents item by item. Reports added, removed and changed automated items and manual
 * statements. Identifiers are the join key, so a renamed title counts as a change, not as a new item.
 */
export function diffCriteria(before, after) {
  const a = new Map(before.items.map((i) => [i.id, i]));
  const b = new Map(after.items.map((i) => [i.id, i]));
  const added = [], removed = [], changed = [];
  for (const [id, item] of b) {
    if (!a.has(id)) { added.push({ id, title: item.title }); continue; }
    const old = a.get(id);
    const fields = [];
    if (old.title !== item.title) fields.push("title");
    if (canonicalize(old.check) !== canonicalize(item.check)) fields.push("check");
    if (fields.length) changed.push({ id, fields, before: { title: old.title, check: describeCheck(old.check) }, after: { title: item.title, check: describeCheck(item.check) } });
  }
  for (const [id, item] of a) if (!b.has(id)) removed.push({ id, title: item.title });
  const ma = new Set(before.manual_criteria ?? []);
  const mb = new Set(after.manual_criteria ?? []);
  return {
    criteria_version: { before: before.criteria_version, after: after.criteria_version },
    automated: { added, removed, changed },
    manual_statements: { added: [...mb].filter((t) => !ma.has(t)), removed: [...ma].filter((t) => !mb.has(t)) },
    identical: added.length === 0 && removed.length === 0 && changed.length === 0 && canonicalize([...ma].sort()) === canonicalize([...mb].sort()),
    commitments: { before: criteriaCommitment(before), after: criteriaCommitment(after) },
  };
}

const MAX_REFS = 5;
export function validateChallengeInput(input, criteria) {
  const criterion = (criteria.items ?? []).find((i) => i.id === input?.criterion_id);
  if (!criterion) throw new ZecError("criterion_not_found", "choose an automated criterion of this review");
  const disagreement = typeof input.disagreement === "string" ? input.disagreement.trim() : "";
  if (disagreement.length < 20 || disagreement.length > 1000) throw bad("explain the disagreement in 20 to 1000 characters");
  const refs = Array.isArray(input.references) ? input.references.map((r) => (typeof r === "string" ? r.trim() : "")).filter(Boolean) : [];
  if (refs.length > MAX_REFS) throw bad(`attach at most ${MAX_REFS} references`);
  for (const r of refs) {
    if (r.length < 8 || r.length > 300) throw bad("each reference must be 8 to 300 characters");
    if (!/^https:\/\/|^[A-Za-z0-9._\/-]+$/.test(r)) throw bad("a reference must be an https link or a repository path");
    if (SECRET_PATTERNS.some((p) => p.test(r))) throw new ZecError("secret_material_refused", "a reference looks like secret material and was refused");
  }
  if (SECRET_PATTERNS.some((p) => p.test(disagreement))) throw new ZecError("secret_material_refused", "the explanation looks like secret material and was refused");
  return { criterion_id: criterion.id, disagreement, references: refs };
}

export function createChallenge(db, review, criteria, input, { now, created_by }) {
  const name = typeof created_by === "string" && created_by.trim().length >= 2 ? created_by.trim().slice(0, 80) : null;
  if (!name) throw bad("enter your name (2 to 80 characters)");
  const v = validateChallengeInput(input, criteria);
  const decision = getRow(db, "SELECT id FROM decisions WHERE review_id=? ORDER BY created_at DESC LIMIT 1", review.id);
  const row = {
    id: `ch_${randomUUID()}`, review_id: review.id, criterion_id: v.criterion_id, disagreement: v.disagreement,
    references_json: JSON.stringify(v.references), status: "open", created_by: name, created_at: now,
    decision_id_at_creation: decision?.id ?? null, revision_review_id: null,
  };
  db.prepare(`INSERT INTO evidence_challenges (id, review_id, criterion_id, disagreement, references_json, status, created_by, created_at, decision_id_at_creation, revision_review_id)
    VALUES (@id, @review_id, @criterion_id, @disagreement, @references_json, @status, @created_by, @created_at, @decision_id_at_creation, @revision_review_id)`).run(row);
  return row;
}

export function listChallenges(db, reviewId) {
  return allRows(db, "SELECT * FROM evidence_challenges WHERE review_id=? ORDER BY created_at", reviewId).map(viewChallenge);
}
export function challengesLinkedTo(db, revisionId) {
  return allRows(db, "SELECT * FROM evidence_challenges WHERE revision_review_id=? ORDER BY created_at", revisionId).map(viewChallenge);
}
export function viewChallenge(r) {
  return { id: r.id, review_id: r.review_id, criterion_id: r.criterion_id, disagreement: r.disagreement, references: JSON.parse(r.references_json), status: r.status, created_by: r.created_by, created_at: r.created_at, decision_id_at_creation: r.decision_id_at_creation, revision_review_id: r.revision_review_id };
}

/**
 * Requests reconsideration: creates a NEW linked revision through the existing revision model. The original review,
 * its decision and its signed packs are left unchanged. Only an open challenge can be reconsidered, once.
 */
export function requestReconsideration(db, svc, review, challengeId) {
  const ch = getRow(db, "SELECT * FROM evidence_challenges WHERE id=? AND review_id=?", challengeId, review.id);
  if (!ch) throw new ZecError("challenge_not_found", "no such challenge on this review");
  if (ch.status !== "open") throw new ZecError("challenge_not_open", `this challenge is ${ch.status}`);
  const revision = svc.createRevision(review.id);
  db.prepare("UPDATE evidence_challenges SET status='reconsideration_requested', revision_review_id=? WHERE id=? AND status='open'").run(revision.id, challengeId);
  return { revision, challenge: viewChallenge(getRow(db, "SELECT * FROM evidence_challenges WHERE id=?", challengeId)) };
}

export function withdrawChallenge(db, review, challengeId) {
  const ch = getRow(db, "SELECT * FROM evidence_challenges WHERE id=? AND review_id=?", challengeId, review.id);
  if (!ch) throw new ZecError("challenge_not_found", "no such challenge on this review");
  if (ch.status !== "open") throw new ZecError("challenge_not_open", `this challenge is ${ch.status}`);
  db.prepare("UPDATE evidence_challenges SET status='withdrawn' WHERE id=? AND status='open'").run(challengeId);
  return viewChallenge(getRow(db, "SELECT * FROM evidence_challenges WHERE id=?", challengeId));
}
