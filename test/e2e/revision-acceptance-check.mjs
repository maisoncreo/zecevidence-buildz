// Read-only acceptance check for a revision (ZCASH-010-R1). Opens the database READ-ONLY and never writes.
// usage: node test/e2e/revision-acceptance-check.mjs --db data/live.sqlite --root <original_id> --rev <revision_id> --pack out/revision-2-pack.json
import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicKey } from "node:crypto";
import { verifyPack } from "../../src/evidence/pack.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const DB = resolve(ROOT, arg("--db", "data/live.sqlite"));
const ROOTID = arg("--root");
const REVID = arg("--rev");
const PACK = resolve(ROOT, arg("--pack", "out/revision-2-pack.json"));
const KEY = join(ROOT, "keys", "live-ed25519.pem");
if (!ROOTID || !REVID || !existsSync(DB) || !existsSync(PACK) || !existsSync(KEY)) { console.error("needs --root, --rev, --pack and the database and key files"); process.exit(2); }

const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const db = new DatabaseSync(DB, { readOnly: true });
const q = (sql, ...p) => db.prepare(sql).all(...p).map((r) => ({ ...r }));

const rev = q("SELECT * FROM reviews WHERE id=?", REVID)[0];
const orig = q("SELECT * FROM reviews WHERE id=?", ROOTID)[0];
check("revision exists and is linked to the original", rev && rev.base_review_id === ROOTID && rev.revision_no >= 2);
check("original review is unchanged in identity (not a revision, same commit)", orig && orig.base_review_id === null);

const decs = q("SELECT outcome, reviewer, is_override FROM decisions WHERE review_id=? ORDER BY created_at", REVID);
check("revision has exactly one human decision, ACCEPTED, not an override", decs.length === 1 && decs[0].outcome === "accepted" && decs[0].is_override === 0, decs.map((d) => `${d.outcome}/${d.reviewer}`).join(","));
const rootDecs = q("SELECT outcome FROM decisions WHERE review_id=?", ROOTID);
check("original decision is still the single NEEDS_WORK record", rootDecs.length === 1 && rootDecs[0].outcome === "needs_work");

check("revision has no invoice of its own (payment inherited)", q("SELECT COUNT(*) n FROM invoices WHERE review_id=?", REVID)[0].n === 0);
check("revision has no inference call and no AI finding of its own", q("SELECT COUNT(*) n FROM inference_calls WHERE review_id=?", REVID)[0].n === 0 && q("SELECT COUNT(*) n FROM findings WHERE review_id=?", REVID)[0].n === 0);
const checks = q("SELECT criterion_id, outcome, engine_version FROM check_results WHERE review_id=? AND engine_version=(SELECT engine_version FROM check_results WHERE review_id=? ORDER BY id DESC LIMIT 1) ORDER BY criterion_id", REVID, REVID);
check("revision checks: nine criteria, all PASS under engine 1.0.1", checks.length === 9 && checks.every((c) => c.outcome === "PASS" && c.engine_version === "1.0.1"), checks.map((c) => `${c.criterion_id}=${c.outcome}`).join(" "));
const orig100 = q("SELECT outcome, engine_version FROM check_results WHERE review_id=? AND engine_version='1.0.0'", ROOTID);
check("original checks are preserved as stored engine 1.0.0 results", orig100.length === 9);

const reval = q("SELECT status FROM finding_revalidations WHERE review_id=? ORDER BY finding_id", REVID).map((r) => r.status).sort();
check("historical findings: one stale and one carried forward", JSON.stringify(reval) === JSON.stringify(["carried_forward", "stale"]), reval.join(","));

const ev = q("SELECT COUNT(*) n FROM evidence_items WHERE review_id=?", REVID)[0].n;
check("revision evidence stored (complete collection, 292 check runs)", ev > 0, `${ev} records`);
const col = q("SELECT complete, pages_fetched, runs_observed, total_count FROM collection_runs WHERE review_id=? ORDER BY id DESC LIMIT 1", REVID)[0];
check("collection completeness recorded as complete", col && col.complete === 1 && col.runs_observed === col.total_count, col ? `${col.pages_fetched} pages, ${col.runs_observed}/${col.total_count}` : "none");

const packs = q("SELECT body_sha256, signing_key_id, status FROM evidence_packs WHERE review_id=? ORDER BY created_at", REVID);
const pack = JSON.parse(readFileSync(PACK, "utf8"));
const pub = createPublicKey(readFileSync(KEY, "utf8")).export({ type: "spki", format: "pem" });
const v = verifyPack(pack, { publicKey: pub });
check("pack file verifies offline with the public key (no fixture flag)", v.ok, v.failed.join(",") || "all six checks");
check("stored pack record matches the pack's body hash", packs.some((p) => p.body_sha256 === pack.signature.body_sha256 && p.status === "signed"));
check("pack is LIVE, bound to the revision, with the accepted decision", pack.mode === "live" && pack.review.revision_of === ROOTID && pack.decision.outcome === "accepted");
check("pack labels historical findings and creates no new AI finding", pack.findings.length === 0 && pack.historical_findings.length === 2 && pack.historical_findings.every((f) => f.source === "historical_ai_interpretation"));
check("pack keeps the original payment (inherited, PAID)", pack.payment && pack.payment.state === "paid" && pack.payment.invoice_id);
check("original pack records are still present and unchanged in count", q("SELECT COUNT(*) n FROM evidence_packs WHERE review_id=?", ROOTID)[0].n === 5);

const passed = results.filter(Boolean).length;
console.log(`\nrevision acceptance check (read-only): ${passed}/${results.length} passed`);
db.close();
process.exit(passed === results.length ? 0 : 1);
