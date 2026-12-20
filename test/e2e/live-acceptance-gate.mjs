// END-TO-END LIVE ACCEPTANCE GATE (ZCASH-009B).
// Component tests passing does NOT imply this gate passed. This gate inspects the real live state:
// a running LIVE server, the live database (read-only), the signed pack, and an offline verification.
// It spends nothing: it never creates invoices, orders, payments or decisions.
//
// usage: node test/e2e/live-acceptance-gate.mjs --review <rev_…> --invoice <inv-…> [--base http://127.0.0.1:4410]
//        [--db data/live.sqlite] [--pack-out out/live-pack.json] [--result-out out/live-acceptance-gate.json]
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { createPublicKey, createPrivateKey } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://127.0.0.1:4410");
const DB = resolve(ROOT, arg("--db", "data/live.sqlite"));
const REVIEW = arg("--review");
const INVOICE = arg("--invoice");
const PACK_OUT = resolve(ROOT, arg("--pack-out", "out/live-pack.json"));
const RESULT_OUT = resolve(ROOT, arg("--result-out", "out/live-acceptance-gate.json"));
const KEY_DIR = join(ROOT, "keys");
const MIN_CONF = 2;
const CAP_CENTS = 1;
const EXPECTED_ZAT = 100000;

const results = [];
const check = (id, title, ok, detail = "") => {
  results.push({ id, title, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${title}${detail ? `  — ${detail}` : ""}`);
};

async function api(method, path, body) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method, headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

// Scan for key material. Patterns mirror src/ai/reviewer.js; the server's own key value is checked by membership only.
const SECRET_RE = [/uview[a-z0-9]{10,}/i, /uivk[a-z0-9]{10,}/i, /AGE-SECRET-KEY/, /PRIVATE KEY/, /\bsk-[A-Za-z0-9_-]{16,}/, /\bsecret-extended-key/i];

if (!REVIEW || !INVOICE) {
  console.error("usage: --review <id> --invoice <id>");
  process.exit(2);
}

// 1. Server is LIVE and live AI is enabled.
const health = await api("GET", "/health");
check("G1", "server runs in LIVE mode with live GitHub and watch-only", health.status === 200 && health.json.mode === "live" && health.json.live_github === true && health.json.live_watch_only === true);
check("G2", "server has live AI enabled (budget and cap are reported)", health.json?.live_ai === true, health.json?.live_ai_reason);

// 2. Review is live and pinned.
const rev = await api("GET", `/reviews/${REVIEW}`);
check("G3", "review is a LIVE review with a pinned full commit", rev.status === 200 && rev.json.mode === "live" && /^[0-9a-f]{40}$/.test(rev.json.commit_sha ?? ""), rev.json.repo ? `${rev.json.repo}@${rev.json.commit_sha?.slice(0, 12)}` : rev.text.slice(0, 120));

// 3. Invoice: paid by the real Testnet payment, exact amount, Ironwood, address match, confirmations.
const inv = await api("GET", `/invoices/${INVOICE}`);
const i = inv.json ?? {};
check("G4", "invoice belongs to this review and is LIVE", inv.status === 200 && i.review_id === REVIEW && i.mode === "live");
check("G5", "invoice state is paid", i.state === "paid", `state=${i.state}`);
check("G6", "paid txid is recorded", typeof i.paid_txid === "string" && /^[0-9a-f]{64}$/.test(i.paid_txid ?? ""), i.paid_txid ? `${i.paid_txid.slice(0, 10)}…` : "");
check("G7", `at least ${MIN_CONF} confirmations`, (i.confirmations ?? 0) >= MIN_CONF, `confirmations=${i.confirmations}`);
check("G8", "exact expected amount (100000 zatoshi) and Ironwood pool", i.expected_zat === EXPECTED_ZAT && i.pool === "ironwood");

// Database-level evidence (read-only).
const db = new DatabaseSync(DB, { readOnly: true });
const q = (sql, ...p) => db.prepare(sql).all(...p);

const obs = q("SELECT txid, invoice_id, zat, pool, to_address, confirmations, state, verdict FROM observations WHERE invoice_id = ? AND verdict = 'paid'", INVOICE);
check("G9", "exactly one paid observation, with txid matching the invoice", obs.length === 1 && obs[0].txid === i.paid_txid);
check("G10", "observation address equals the invoice address (address-based matching)", obs.length === 1 && obs[0].to_address === i.address);
check("G11", "observation amount and pool match", obs.length === 1 && obs[0].zat === EXPECTED_ZAT && obs[0].pool === "ironwood", obs[0] ? `zat=${obs[0].zat} pool=${obs[0].pool}` : "");

// 4. Paid AI orders. Gate v2 (ZCASH-009B, supersedes v1): the Founder authorized up to AI_ORDER_BUDGET paid orders.
//    Every submitted order must be accounted for, with its own reference and cost. Exactly one call must have produced
//    the accepted findings. v1 (exactly one successful order) is kept below as a superseded record, not a pass.
const AI_ORDER_BUDGET = 3;
const calls = q("SELECT id, status, provider, provider_ref, cost_cents_observed, max_authorization_cents, mode, error_code, attempt FROM inference_calls WHERE review_id = ? ORDER BY started_at", REVIEW);
const overpay = calls.filter((c) => c.provider === "overpay");
const submitted = overpay.filter((c) => c.provider_ref !== null || ["in_flight", "unknown_outcome", "succeeded"].includes(c.status));
const producing = q("SELECT DISTINCT inference_call_id AS id FROM findings WHERE review_id = ?", REVIEW).map((r) => r.id);
const producingCalls = overpay.filter((c) => producing.includes(c.id) && c.status === "succeeded");
check("G12", "exactly one paid call produced the accepted findings", producingCalls.length === 1 && producing.length === 1, `producing calls=${producingCalls.length}`);
check("G13", `submitted paid orders within the authorized budget (${AI_ORDER_BUDGET}) and none in an unresolved state`, submitted.length <= AI_ORDER_BUDGET && overpay.every((c) => !["in_flight", "unknown_outcome"].includes(c.status)), `submitted=${submitted.length}`);
check("G14", "every submitted paid order has its own provider reference", submitted.length > 0 && submitted.every((c) => /^[0-9a-f-]{36}$/.test(c.provider_ref ?? "")), `${submitted.filter((c) => c.provider_ref).length}/${submitted.length}`);
const badCost = submitted.filter((c) => !Number.isFinite(c.cost_cents_observed) || c.cost_cents_observed < 0 || c.cost_cents_observed > CAP_CENTS || c.max_authorization_cents !== CAP_CENTS);
check("G15", `every submitted order has a recorded cost within the ${CAP_CENTS}-cent cap`, badCost.length === 0, `costs=${submitted.map((c) => c.cost_cents_observed).join(", ")} c`);
check("G15b", "every paid call is live and none was retried automatically (attempt = 1)", overpay.every((c) => c.mode === "live" && c.attempt === 1));
check("G16", "no FIXTURE calls on the live review", calls.every((c) => c.mode === "live"));
console.log(`INFO  v1 (superseded, single-order rule): ${overpay.filter((c) => c.status === "succeeded").length} succeeded overpay call(s) of ${overpay.length} submitted; v1 required exactly one, so it FAILS by design and is not counted here.`);

// 5. Findings cite real evidence of this review.
const findings = q("SELECT id, inference_call_id, evidence_ids, limitation FROM findings WHERE review_id = ?", REVIEW);
const evIds = new Set(q("SELECT id FROM evidence_items WHERE review_id = ?", REVIEW).map((e) => e.id));
const badRefs = findings.flatMap((f) => JSON.parse(f.evidence_ids).filter((e) => !evIds.has(e)));
check("G17", "at least one AI finding, all citing existing evidence of this review", findings.length >= 1 && badRefs.length === 0, `findings=${findings.length}, dangling refs=${badRefs.length}`);
check("G18", "every finding carries a stated limitation", findings.every((f) => (f.limitation ?? "").trim().length > 0));

// 6. Human decision exists and is the latest.
const dec = q("SELECT outcome, reviewer, is_override, justification FROM decisions WHERE review_id = ? ORDER BY created_at, id", REVIEW);
const latest = dec[dec.length - 1];
check("G19", "a human decision exists (AI never decides)", !!latest && ["accepted", "rejected", "needs_work"].includes(latest.outcome), latest ? `outcome=${latest.outcome}` : "none");
db.close();

// 7. Signed pack: export, verify through the API, then verify offline with the public key only.
const packRes = await api("POST", `/reviews/${REVIEW}/pack`, {});
check("G20", "signed evidence pack is produced", packRes.status === 201 || packRes.status === 200, `HTTP ${packRes.status}`);
const packGet = await api("GET", `/reviews/${REVIEW}/pack`);
const pack = packGet.json?.pack ?? packGet.json;
mkdirSync(dirname(PACK_OUT), { recursive: true });
if (pack) writeFileSync(PACK_OUT, JSON.stringify(pack, null, 2));
check("G21", "pack is LIVE and not a FIXTURE pack", pack && pack.mode === "live" && pack.fixture !== true && !JSON.stringify(pack).includes("\"FIXTURE\""));
const apiVerify = await api("POST", "/packs/verify", { pack });
check("G22", "server-side verification of the pack passes", apiVerify.status === 200 && apiVerify.json?.ok === true, apiVerify.json?.failed?.join(",") ?? `HTTP ${apiVerify.status}`);

// Public key only, derived from the live signing key. No private material is printed or written to the pack.
const privPath = join(KEY_DIR, "live-ed25519.pem");
const pubPath = join(KEY_DIR, "live-public.pem");
if (existsSync(privPath) && !existsSync(pubPath)) {
  writeFileSync(pubPath, createPublicKey(createPrivateKey(readFileSync(privPath, "utf8"))).export({ type: "spki", format: "pem" }));
}
let offline = { ok: false };
if (existsSync(pubPath)) {
  const cleanEnv = { HOME: process.env.HOME, PATH: "/usr/bin:/bin" };
  try {
    const out = execFileSync(process.execPath, [join(ROOT, "src/cli.js"), "verify", PACK_OUT, "--pubkey", pubPath], { env: cleanEnv, encoding: "utf8" });
    offline = JSON.parse(out);
  } catch (err) {
    offline = { ok: false, error: String(err.stdout ?? err.message).slice(0, 200) };
  }
}
check("G23", "offline verification with the public key only passes (no server, no fixture flag)", offline.ok === true, offline.ok ? "" : JSON.stringify(offline).slice(0, 160));

// 8. Secrets: none in the pack, the report, or the API responses used above.
const report = await api("GET", `/reviews/${REVIEW}/report`);
const blob = JSON.stringify(pack ?? {}) + (report.text ?? "") + JSON.stringify(i) + JSON.stringify(findings);
const apiKey = process.env.OVERPAY_API_KEY;
const leaked = SECRET_RE.some((re) => re.test(blob)) || (apiKey && apiKey.length > 8 && blob.includes(apiKey));
check("G24", "no key material or API key value in pack, report or responses", !leaked);

const failed = results.filter((r) => !r.ok);
const summary = { gate: "ZCASH-009B live end-to-end acceptance", review: REVIEW, invoice: INVOICE, passed: results.length - failed.length, total: results.length, verdict: failed.length ? "FAIL" : "PASS", failed: failed.map((f) => f.id) };
console.log(JSON.stringify(summary));
mkdirSync(join(ROOT, "out"), { recursive: true });
mkdirSync(dirname(RESULT_OUT), { recursive: true });
writeFileSync(RESULT_OUT, JSON.stringify({ ...summary, checks: results }, null, 2));
process.exitCode = failed.length ? 1 : 0;
