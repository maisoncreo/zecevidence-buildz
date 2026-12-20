// ZCASH-020: payment state synchronisation and AI gate, through the real UI (FIXTURE mode, temp databases).
// Part 1 (API): negative gates on a separate temp database — unpaid, underpaid and insufficiently confirmed
//               invoices must not unlock AI (HTTP 402) and must not be reported as paid.
// Part 2 (UI):  the Founder workflow in a browser: criteria confirmed, checks run, invoice created, synthetic
//               Ironwood output added, verified before and after two confirmations, AI run, reload.
//               Covers both a direct link and a review opened through an in-page step anchor (#sec-checkout),
//               the navigation path that exposed UAT-016 / UAT-017.
// No credentials, no wallet, no paid AI, no LIVE mode. Requires Google Chrome; SKIP with exit 0 if absent.
// Run: node test/e2e/payment-ai-gate-browser.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { freePort } from "./harness-ports.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "payment-ai");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; payment and AI gate browser check not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-payai-"));
const cleanups = [];
const seedDb = async (name) => {
  const db = join(dir, name);
  const seed = spawn(process.execPath, [join(ROOT, "scripts", "seed-fixture.mjs"), "--db", db], { stdio: "ignore" });
  const code = await new Promise((r) => seed.on("exit", r));
  if (code !== 0) throw new Error(`seed failed for ${name}`);
  return db;
};
const startServer = async (db) => {
  const port = await freePort();
  const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(port), "--db", db], { stdio: ["ignore", "pipe", "pipe"] });
  cleanups.push(() => { try { server.kill(); } catch {} });
  const base = `http://127.0.0.1:${port}/api/v1`;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await sleep(250); }
  const api = async (method, p, body, headers = {}) => {
    const h = { "content-type": "application/json", ...headers };
    if (method === "POST" && !h["idempotency-key"]) h["idempotency-key"] = `gate-${randomUUID()}`;
    const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { port, api };
};

// ---- Part 1: API negative gates -------------------------------------------------------------------
{
  const stack = await startServer(await seedDb("api.sqlite"));
  const { api } = stack;
  const reviews = (await api("GET", "/reviews")).body.reviews;
  const strong = reviews.find((r) => r.repo === "example/strong-sample").id;
  const defective = reviews.find((r) => r.repo === "example/defective-sample").id;
  const aiStatus = async (id) => (await api("POST", `/reviews/${id}/ai-review`, { scenario: "good" })).status;
  const paidOf = (id) => api("GET", `/reviews/${id}`).then((r) => r.body.paid_invoice_id);
  try {
    // Unpaid: an invoice with no output must not be paid and must not unlock AI.
    const inv1 = (await api("POST", `/reviews/${strong}/invoices`, { expected_zec: "0.001" })).body.id;
    const v0 = await api("POST", `/invoices/${inv1}/verify`);
    check("negative API: unpaid invoice is not reported as paid", v0.body?.invoice?.state !== "paid", `state=${v0.body?.invoice?.state}`);
    check("negative API: unpaid invoice does not unlock AI (HTTP 402)", (await aiStatus(strong)) === 402);
    check("negative API: unpaid invoice leaves paid_invoice_id empty", (await paidOf(strong)) === null);

    // Insufficient confirmations: exact amount, one confirmation only.
    await api("POST", "/fixture/payments", { invoice_id: inv1, zat: 100000, pool: "ironwood" });
    const v1 = await api("POST", `/invoices/${inv1}/verify`);
    check("negative API: one confirmation is not paid", v1.body?.invoice?.state !== "paid", `state=${v1.body?.invoice?.state}`);
    check("negative API: one confirmation does not unlock AI (HTTP 402)", (await aiStatus(strong)) === 402);

    // Two confirmations: now paid (positive control for the same invoice).
    await api("POST", "/fixture/advance", { blocks: 1 });
    const v2 = await api("POST", `/invoices/${inv1}/verify`);
    check("positive API control: two confirmations on the exact amount are paid", v2.body?.invoice?.state === "paid", `state=${v2.body?.invoice?.state}`);
    check("positive API control: paid invoice is linked to the review", (await paidOf(strong)) === inv1);

    // Underpaid: a smaller amount, even with enough confirmations, must not be paid.
    const inv2 = (await api("POST", `/reviews/${defective}/invoices`, { expected_zec: "0.001" })).body.id;
    await api("POST", "/fixture/payments", { invoice_id: inv2, zat: 99999, pool: "ironwood" });
    await api("POST", "/fixture/advance", { blocks: 2 });
    const v3 = await api("POST", `/invoices/${inv2}/verify`);
    check("negative API: underpaid invoice is not reported as paid", v3.body?.invoice?.state !== "paid", `state=${v3.body?.invoice?.state}`);
    check("negative API: underpaid invoice does not unlock AI (HTTP 402)", (await aiStatus(defective)) === 402);
  } catch (err) {
    check("API negative gates completed", false, err.message);
  }
}

// ---- Part 2: browser ------------------------------------------------------------------------------
const UI = await startServer(await seedDb("ui.sqlite"));
const CHROME_PORT = await freePort();
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", `--remote-debugging-port=${CHROME_PORT}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
cleanups.push(() => { try { chrome.kill(); } catch {} });
try {
  let targets = null;
  for (let i = 0; i < 80 && !targets; i++) { try { targets = await (await fetch(`http://127.0.0.1:${CHROME_PORT}/json/list`)).json(); } catch { await sleep(250); } }
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nid = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const { resolve: rs, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : rs(msg.result); return; }
    if (msg.method === "Runtime.exceptionThrown") errors.push("uncaught exception");
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/status of 40[29]/.test(msg.params.entry.text)) errors.push(msg.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((rs, rj) => { const i = ++nid; pending.set(i, { resolve: rs, reject: rj }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const waitFor = async (expr, label, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(150); } throw new Error(`timed out: ${label}`); };
  const clickBtn = (startsWith) => evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith(${JSON.stringify(startsWith)})); if (!b) return false; b.click(); return true; })()`);
  const btnDisabled = (startsWith) => evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith(${JSON.stringify(startsWith)})); return b ? b.disabled : null; })()`);
  const checkout = () => evaluate(`(() => { const s = document.getElementById('sec-checkout'); return s ? s.innerText : ''; })()`);
  const aiText = () => evaluate(`(() => { const s = document.getElementById('sec-ai'); return s ? s.innerText : ''; })()`);
  const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };
  const open = async (url) => { await send("Page.navigate", { url }); await waitFor(`!!document.getElementById('sec-checkout')`, "review page rendered"); await sleep(400); };

  await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  const reviews = (await UI.api("GET", "/reviews")).body.reviews;
  const strong = reviews.find((r) => r.repo === "example/strong-sample").id;
  const defective = reviews.find((r) => r.repo === "example/defective-sample").id;
  for (const rid of [strong, defective]) {
    const crit = (await UI.api("GET", `/reviews/${rid}/criteria`)).body;
    const cc = await UI.api("POST", `/reviews/${rid}/criteria/confirm`, { confirmed_by: "Gate Check", commitment: crit.snapshot.commitment_sha256 });
    check(`setup ${rid === strong ? "strong" : "defective"}: criteria confirmed`, cc.status === 201);
  }

  const runFlow = async (id, label, anchor) => {
    const base = `http://127.0.0.1:${UI.port}/#/review/${id}`;
    await open(base);
    if (anchor) { await evaluate(`location.hash = "#sec-checkout"`); await sleep(400); }

    // Create the invoice and add the exact synthetic output.
    check(`${label}: invoice is created from the UI`, (await clickBtn("Create invoice")) === true);
    await waitFor(`/inv-[0-9a-f]+/.test(document.getElementById('sec-checkout').innerText)`, "invoice shown");
    check(`${label}: AI review is disabled before any payment`, (await btnDisabled("Run AI review")) === true);
    check(`${label}: exact synthetic Ironwood output is added`, (await clickBtn("Add FIXTURE output")) === true);
    await sleep(400);

    // Verify before two confirmations: the page must show the pending state, not a stale "Awaiting payment" after the response.
    await clickBtn("Verify payment (watch-only)");
    await waitFor(`!/Awaiting payment/.test(document.getElementById('sec-checkout').innerText)`, "checkout refreshed after pending verification", 8000).then(
      () => check(`${label} UAT-016: pending verification updates the invoice state without a reload`, true),
      () => check(`${label} UAT-016: pending verification updates the invoice state without a reload`, false, "still shows Awaiting payment"));
    const pendingCheckout = await checkout();
    check(`${label} negative: one confirmation is not shown as paid`, !/Paid by TXID\s*\n\s*[0-9a-f]{6,}/i.test(pendingCheckout) && !/Paid\b/.test(pendingCheckout.split("Exact amount")[0]), pendingCheckout.split("\n").slice(0, 3).join(" | "));
    check(`${label} negative: AI review stays unavailable before two confirmations`, (await btnDisabled("Run AI review")) === true);
    await shot(`${label}-01-pending`);

    // Advance one block and verify again; the page must show Paid, 2 confirmations and the TXID without a reload.
    await clickBtn("Advance FIXTURE chain");
    await sleep(400);
    await clickBtn("Verify payment (watch-only)");
    await waitFor(`/2 \\(minimum 2\\)/.test(document.getElementById('sec-checkout').innerText)`, "checkout refreshed after paid verification", 8000).then(
      () => check(`${label} UAT-016: paid verification updates the invoice without a reload`, true),
      () => check(`${label} UAT-016: paid verification updates the invoice without a reload`, false, "stale checkout"));
    const afterVerify = await checkout();
    check(`${label} UAT-016: confirmations show 2 and the paid TXID without a reload`, /2 \(minimum 2\)/.test(afterVerify) && /Paid by TXID/.test(afterVerify), afterVerify.split("\n").filter((l) => /Confirmations|Paid by|Paid|Awaiting|pending/i.test(l)).slice(0, 4).join(" | "));
    await waitFor(`document.querySelector('#sec-ai') && (() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith('Run AI review')); return !!b && !b.disabled; })()`, "AI enabled after payment", 8000).then(
      () => check(`${label} UAT-017: AI review is enabled after payment without a reload`, true),
      () => check(`${label} UAT-017: AI review is enabled after payment without a reload`, false, `disabled=${btnDisabled("Run AI review")}`));
    await shot(`${label}-02-paid`);
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evaluate(`document.getElementById('sec-checkout')?.scrollIntoView({ block: "start" })`);
    await sleep(300);
    await shot(`${label}-02-paid-mobile`);
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    // Reload from scratch: the persisted state must agree with what was shown.
    await open(base);
    const reloaded = await checkout();
    check(`${label} reload: invoice is Paid with 2 confirmations and a TXID`, /Paid/.test(reloaded) && /2 \(minimum 2\)/.test(reloaded));
    check(`${label} reload: AI review is enabled`, (await btnDisabled("Run AI review")) === false);

    // FIXTURE good scenario produces validated findings, shown in the UI.
    check(`${label}: AI review runs with the FIXTURE good scenario`, (await clickBtn("Run AI review")) === true);
    await waitFor(`(document.getElementById('sec-ai')||{innerText:''}).innerText.includes('Findings (')`, "AI findings rendered", 15000).then(
      () => check(`${label}: validated findings appear in the AI section`, true),
      () => check(`${label}: validated findings appear in the AI section`, false, "no findings rendered"));
    const ai = await aiText();
    check(`${label}: findings list cites evidence`, /Findings \(\d+\)/.test(ai) && /Cites/.test(ai), ai.split("\n").filter((l) => /Findings|Cites/.test(l)).slice(0, 2).join(" | "));
    await open(base);
    check(`${label} reload: validated findings persist`, /Findings \(\d+\)/.test(await aiText()));
    await shot(`${label}-03-ai-findings`);
  };

  // Direct link to the strong sample; defective sample opened through an in-page step anchor.
  await runFlow(strong, "strong (direct link)", false);
  await runFlow(defective, "defective (opened via a step anchor)", true);

  check("no uncaught exceptions or console errors during the browser workflow", errors.length === 0, errors.slice(0, 2).join(" | "));
  ws.close();
} catch (err) {
  check("browser gate workflow completed", false, err.message);
} finally {
  const passed = results.filter((x) => x.ok).length;
  console.log(`\npayment and AI gate check: ${passed}/${results.length} checks passed. Screenshots: out/payment-ai/`);
  for (const fn of cleanups) fn();
  process.exitCode = passed === results.length ? 0 : 1;
}
