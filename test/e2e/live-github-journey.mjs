import { freePort } from "./harness-ports.mjs";
// LIVE validation (network, read-only, public GitHub, no token). NOT part of npm test.
// Starts a LIVE server on a temp DB and drives the real API path: review -> real evidence -> checks ->
// invoice (expected to be refused: no address file) -> AI gate (402) -> decision -> pack -> verify.
// Run: node test/e2e/live-github-journey.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = await freePort();
const B = `http://127.0.0.1:${PORT}/api/v1`;
const dir = mkdtempSync(join(tmpdir(), "zec-live-"));
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "live", "--port", String(PORT), "--db", join(dir, "live.sqlite")], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (m, p, body, headers = {}) => {
  const r = await fetch(B + p, { method: m, headers: body !== undefined ? { "content-type": "application/json", ...headers } : headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const rows = [];
const log = (name, ok, detail) => { rows.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + "/health")).ok) break; } catch {} await sleep(200); }
  const h = await call("GET", "/health");
  log("LIVE server reports live GitHub, AI disabled", h.body.mode === "live" && h.body.live_github === true && h.body.live_ai === false, JSON.stringify({ live_watch_only: h.body.live_watch_only, live_ai: h.body.live_ai }));
  const presets = await call("GET", "/criteria-presets");
  log("LIVE presets offer only live criteria", presets.body.presets.every((p) => p.mode === "live") && presets.body.presets.length > 0);
  const commit = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";
  const crit = presets.body.presets.find((p) => p.id === "live-hello-world").criteria;
  const rev = await call("POST", "/reviews", { repo: "octocat/Hello-World", commit_sha: commit, criteria: crit });
  log("LIVE review created with a pinned SHA", rev.status === 201 && rev.body.mode === "live", `status ${rev.status}`);
  const id = rev.body.id;
  const ev = await call("POST", `/reviews/${id}/evidence`);
  log("LIVE evidence collected from public GitHub", ev.status === 200 && ev.body.source === "live", `${ev.body.evidence_count} records`);
  const checks = await call("POST", `/reviews/${id}/checks`);
  const byId = Object.fromEntries(checks.body.checks.map((c) => [c.criterion_id, c]));
  log("LIVE L1 README exists (PASS, cites evidence)", byId["L1-readme"]?.outcome === "PASS" && byId["L1-readme"].evidence_ids.length === 1);
  log("LIVE L2 README contains 'Hello' (PASS, line reference)", byId["L2-readme-hello"]?.outcome === "PASS" && /at line \d+/.test(byId["L2-readme-hello"].reason), byId["L2-readme-hello"]?.reason);
  log("LIVE L3 README.md absent at pinned commit (FAIL with missing-evidence reference)", byId["L3-readme-md"]?.outcome === "FAIL");
  log("LIVE L4 commit matches pinned SHA (PASS)", byId["L4-commit-pinned"]?.outcome === "PASS");
  log("LIVE L5 check 'test' absent (UNKNOWN, never PASS)", byId["L5-ci-test"]?.outcome === "UNKNOWN", byId["L5-ci-test"]?.reason);
  log("LIVE L6 observed copilot check (PASS over all runs)", byId["L6-ci-copilot"]?.outcome === "PASS", byId["L6-ci-copilot"]?.reason);
  const inv = await call("POST", `/reviews/${id}/invoices`, {});
  log("LIVE invoice refused without a configured address pool (no address file)", inv.status === 409 && inv.body.error.code === "address_pool_empty", `status ${inv.status}`);
  const ai = await call("POST", `/reviews/${id}/ai-review`, {});
  log("LIVE AI review gated: 402 before payment", ai.status === 402, `status ${ai.status}`);
  const fx = await call("POST", "/fixture/payments", { invoice_id: "x" });
  log("LIVE fixture payment endpoint refused", fx.status === 403, `status ${fx.status}`);
  const dec = await call("POST", `/reviews/${id}/decision`, { outcome: "needs_work", reviewer: "live-check", justification: "Live check: UNKNOWN and FAIL items remain by design." });
  log("LIVE human decision recorded (needs_work)", dec.status === 201);
  const pk = await call("POST", `/reviews/${id}/pack`);
  log("LIVE evidence pack signed", pk.status === 201, `body ${String(pk.body.body_sha256 ?? "").slice(0, 12)}…`);
  const pack = await call("GET", `/reviews/${id}/pack`);
  const v = await call("POST", "/packs/verify", { pack: pack.body });
  log("LIVE pack verifies offline (live pack needs no fixture flag)", v.body.ok === true, `failed: ${JSON.stringify(v.body.failed)}`);
  const summary = await call("GET", `/reviews/${id}`);
  log("LIVE status derived from records: decided_needs_work", summary.body.status === "decided_needs_work", summary.body.status);
  const out = join(ROOT, "out", "live-github");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `journey-${Date.now()}.json`), JSON.stringify({ mode: "live", repo: "octocat/Hello-World", commit_sha: commit, requests_note: "public read-only GitHub API, no token", checks: checks.body.checks, evidence: ev.body, results: rows }, null, 2));
} finally {
  server.kill();
  const passed = rows.filter((r) => r.ok).length;
  console.log(`\nlive journey: ${passed}/${rows.length} checks passed`);
  process.exitCode = passed === rows.length ? 0 : 1;
}
