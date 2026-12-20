// Negative tests for the LIVE acceptance gate (ZCASH-010 QA).
// Each test copies the accepted live state, injects ONE defect into the copy, serves the copy from a separate
// LIVE server, and requires the gate to FAIL on the matching check. The untouched copy must PASS (control).
// Skipped when the local live state (data/live.sqlite) is absent. Nothing is sent to any external service:
// the server runs with a placeholder key that is never used, and the gate calls no paid endpoint.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOT } from "./helpers.js";

const LIVE_DB = join(ROOT, "data", "live.sqlite");
const REVIEW = "rev_9f13fafa-e73a-437d-977d-6e489b3be447";
const INVOICE = "inv-59abbeff";
const HAVE_STATE = existsSync(LIVE_DB);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let dir;
const servers = [];
let nextPort = 4700 + Math.floor(Math.random() * 200);

before(() => { dir = mkdtempSync(join(tmpdir(), "zec-gate-")); });
after(() => { for (const s of servers) { try { s.kill(); } catch {} } if (dir) rmSync(dir, { recursive: true, force: true }); });

async function serveCopy(mutate) {
  const db = join(dir, `copy-${nextPort}.sqlite`);
  // VACUUM INTO takes a consistent snapshot of a WAL-mode database (a plain file copy would miss -wal writes).
  const src = new DatabaseSync(LIVE_DB, { readOnly: true });
  src.exec(`VACUUM INTO '${db}'`);
  src.close();
  const d = new DatabaseSync(db);
  if (mutate) mutate(d);
  d.close();
  const port = nextPort++;
  const proc = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "live", "--port", String(port), "--db", db,
    "--address-file", join(ROOT, "data", "testnet-addresses.txt"), "--devtool", "/usr/bin/true", "--watch-wallet", dir,
    "--enable-live-ai", "yes", "--ai-max-orders", "3"],
  { stdio: "ignore", env: { HOME: process.env.HOME, PATH: process.env.PATH, OVERPAY_API_KEY: "placeholder-not-used-by-gate" } });
  servers.push(proc);
  for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/api/v1/health`); if (r.ok) break; } catch {} await sleep(200); }
  return { port, db, proc };
}

function runGate(port, db, label) {
  const result = join(dir, `${label}-result.json`);
  const res = spawnSync(process.execPath, [join(ROOT, "test", "e2e", "live-acceptance-gate.mjs"), "--review", REVIEW, "--invoice", INVOICE,
    "--base", `http://127.0.0.1:${port}`, "--db", db, "--pack-out", join(dir, `${label}-pack.json`), "--result-out", result], { encoding: "utf8", env: { HOME: process.env.HOME, PATH: process.env.PATH } });
  const summary = JSON.parse(res.stdout.trim().split("\n").pop());
  return { code: res.status, summary };
}

const cases = [
  ["control: the untouched accepted state passes every check", null, null],
  ["unpaid invoice cannot satisfy the gate", (d) => d.exec(`UPDATE invoices SET state='awaiting_payment', paid_txid=NULL WHERE id='${INVOICE}'`), "G5"],
  ["a paid observation with insufficient confirmations cannot satisfy the gate", (d) => d.exec("UPDATE observations SET confirmations = 1 WHERE verdict='paid'"), "G7"],
  ["a duplicate receipt for the same invoice cannot satisfy the gate", (d) => {
    const o = d.prepare("SELECT * FROM observations WHERE verdict='paid' LIMIT 1").get();
    d.prepare("INSERT INTO observations (txid, invoice_id, height, zat, pool, to_address, confirmations, state, verdict, first_seen_at, last_seen_tip) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("ab".repeat(32), o.invoice_id, o.height, o.zat, o.pool, o.to_address, 6, "confirmed", "paid", "2026-12-19T00:00:00Z", o.last_seen_tip);
  }, "G9"],
  ["a payment to a different address cannot satisfy the gate", (d) => d.exec("UPDATE observations SET to_address = 'utest1" + "z".repeat(70) + "' WHERE verdict='paid'"), "G10"],
  ["fixture data on the live review cannot satisfy the gate", (d) => d.exec("UPDATE inference_calls SET mode='fixture' WHERE provider='overpay'"), "G16"],
  ["AI findings that cite evidence outside the review cannot satisfy the gate", (d) => d.exec(`UPDATE findings SET evidence_ids='["ev_not_in_review"]' WHERE review_id='${REVIEW}'`), "G17"],
  ["findings without a producing paid call cannot satisfy the gate", (d) => d.exec("UPDATE findings SET inference_call_id = (SELECT id FROM inference_calls WHERE status='failed_final' LIMIT 1)"), "G12"],
  ["a paid order without its provider reference cannot satisfy the gate", (d) => d.exec("UPDATE inference_calls SET provider_ref=NULL WHERE provider='overpay' AND status='succeeded'"), "G14"],
  ["a paid order over the 1-cent cap cannot satisfy the gate", (d) => d.exec("UPDATE inference_calls SET cost_cents_observed = 1.5 WHERE provider='overpay' AND status='succeeded' AND cost_cents_observed < 1"), "G15"],
  ["a missing human decision cannot satisfy the gate", (d) => d.exec(`DELETE FROM decisions WHERE review_id='${REVIEW}'`), "G19"],
];

for (const [title, mutate, expectFail] of cases) {
  test(`GATE ${title}`, { skip: !HAVE_STATE && "no local live state (data/live.sqlite); gate negatives need it" }, async () => {
    const { port, db } = await serveCopy(mutate);
    const { code, summary } = runGate(port, db, expectFail ? expectFail.toLowerCase() : "control");
    if (!expectFail) {
      assert.equal(code, 0, `control must pass; failed: ${summary.failed}`);
      assert.equal(summary.verdict, "PASS");
    } else {
      assert.notEqual(code, 0, "gate must fail");
      assert.equal(summary.verdict, "FAIL");
      assert.ok(summary.failed.includes(expectFail), `expected ${expectFail} to fail; failed = ${summary.failed}`);
    }
  });
}
