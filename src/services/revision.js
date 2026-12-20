// Revision logic (ZCASH-010-R1). Pure functions over stored records: no network, no provider, no writes.
// Evidence rows get new IDs in every review (IDs include the review id), so records are matched across
// revisions by CONTENT IDENTITY: what the record says, not its row id.
import { runChecks } from "../validation/engine.js";

const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** Stable identity of an evidence record across reviews of the same commit. */
export function identityKey(e) {
  if (e.kind === "file") return `file|${e.path}|${e.content_sha256 ?? `blob:${e.blob_sha ?? "unknown"}`}`;
  if (e.kind === "missing") return `missing|${e.path}`;
  if (e.kind === "commit_meta") return `commit_meta|${safeJson(e.excerpt)?.sha ?? "?"}`;
  if (e.kind === "check_status") {
    const v = safeJson(e.excerpt) ?? {};
    if (v.name === "__truncated__") return "marker|__truncated__";
    return `check|${v.name}|${v.status}|${v.conclusion}|${v.url}`;
  }
  return `other|${e.id}`;
}

function describe(e) {
  if (e.kind === "file") return `${e.path} (${e.content_sha256 ? e.content_sha256.slice(0, 12) : "content unavailable"})`;
  if (e.kind === "missing") return `${e.path} (absent at pinned commit)`;
  if (e.kind === "commit_meta") return "commit metadata";
  if (e.kind === "check_status") {
    const v = safeJson(e.excerpt) ?? {};
    return v.name === "__truncated__" ? `incomplete check-run list (${v.reason ?? "legacy: first page only"})` : `check "${v.name}": ${v.conclusion ?? v.status}`;
  }
  return e.kind;
}

/** Multiset comparison of evidence by identity. */
export function compareEvidence(baseItems, revItems) {
  const count = (items) => { const m = new Map(); for (const e of items) { const k = identityKey(e); m.set(k, (m.get(k) ?? 0) + 1); } return m; };
  const b = count(baseItems);
  const r = count(revItems);
  const added = []; const removed = []; let unchanged = 0;
  const seenR = new Map();
  for (const e of revItems) {
    const k = identityKey(e);
    const bc = b.get(k) ?? 0;
    const used = seenR.get(k) ?? 0;
    seenR.set(k, used + 1);
    if (used < bc) unchanged += 1; else added.push({ id: e.id, kind: e.kind, description: describe(e) });
  }
  const seenB = new Map();
  for (const e of baseItems) {
    const k = identityKey(e);
    const rc = r.get(k) ?? 0;
    const used = seenB.get(k) ?? 0;
    seenB.set(k, used + 1);
    if (used >= rc) removed.push({ id: e.id, kind: e.kind, description: describe(e) });
  }
  return { base_count: baseItems.length, revision_count: revItems.length, unchanged, added, removed };
}

/**
 * Re-map historical findings onto a revision's evidence. A finding is carried forward only when every
 * evidence ID it cites has a record with the same identity in the revision. Otherwise it is stale and the
 * unmapped IDs are listed. The claim text is never edited.
 */
export function revalidateFindings(findings, baseItems, revItems) {
  const byId = new Map(baseItems.map((e) => [e.id, e]));
  const revByKey = new Map();
  for (const e of revItems) {
    const k = identityKey(e);
    if (!revByKey.has(k)) revByKey.set(k, e.id);
  }
  return findings.map((f) => {
    const map = {};
    const unmapped = [];
    for (const id of f.evidence_ids) {
      const base = byId.get(id);
      const target = base ? revByKey.get(identityKey(base)) : undefined;
      if (target) map[id] = target; else unmapped.push(id);
    }
    const status = unmapped.length === 0 && f.evidence_ids.length > 0 ? "carried_forward" : "stale";
    const reason = status === "carried_forward"
      ? "every cited evidence record exists in the revision with the same identity"
      : `cited evidence not present in the revision with the same identity: ${unmapped.map((id) => (byId.get(id) ? describe(byId.get(id)) : id)).join("; ")}`;
    return { finding_id: f.id, status, evidence_map: map, unmapped_ids: unmapped, reason };
  });
}

/** Criterion-level comparison: stored base result, base re-evaluated now, and the revision's result. */
export function compareCriteria({ criteria, baseReview, baseItems, storedBase, revChecks }) {
  const recomputed = Object.fromEntries(runChecks({ review: baseReview, criteria, evidence: baseItems }).map((r) => [r.criterion_id, r]));
  const stored = Object.fromEntries(storedBase.map((r) => [r.criterion_id, r]));
  const rev = Object.fromEntries(revChecks.map((r) => [r.criterion_id, r]));
  return criteria.items.map((item) => {
    const s = stored[item.id] ?? null;
    const now = recomputed[item.id] ?? null;
    const r = rev[item.id] ?? null;
    return {
      criterion_id: item.id,
      title: item.title,
      base_stored: s ? { engine_version: s.engine_version, outcome: s.outcome, reason: s.reason } : null,
      base_reevaluated: now ? { engine_version: now.engine_version, outcome: now.outcome, reason: now.reason } : null,
      revision: r ? { engine_version: r.engine_version, outcome: r.outcome, reason: r.reason } : null,
      changed: !!(s && r && s.outcome !== r.outcome),
      // Same outcome but a different reason: the basis of the result changed (e.g. PASS from a complete run list instead of the first page).
      basis_changed: !!(s && r && s.outcome === r.outcome && s.reason !== r.reason),
    };
  });
}
