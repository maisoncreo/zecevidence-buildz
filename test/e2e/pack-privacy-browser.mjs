// ZCASH-022: the Evidence Pack section states its audience before the download, in a real browser (FIXTURE, temp DB).
// Signs a fixture pack through the product API after a human decision, then checks the rendered #sec-pack section
// at desktop and mobile widths and saves sanitized screenshots. No credentials, wallet, paid AI or LIVE mode.
// Requires Google Chrome; exits 0 with SKIP when absent. Run: node test/e2e/pack-privacy-browser.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { freePort } from "./harness-ports.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "pack-privacy");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; pack privacy browser check not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-packpriv-"));
const cleanups = [];
const AUDIENCE = "Internal Evidence Pack — contains operational metadata. Use selective disclosure for external sharing.";

const db = join(dir, "pack.sqlite");
const seed = spawn(process.execPath, [join(ROOT, "scripts", "seed-fixture.mjs"), "--db", db], { stdio: "ignore" });
if ((await new Promise((r) => seed.on("exit", r))) !== 0) throw new Error("seed failed");
const port = await freePort();
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(port), "--db", db], { stdio: ["ignore", "pipe", "pipe"] });
cleanups.push(() => { try { server.kill(); } catch {} });
const base = `http://127.0.0.1:${port}/api/v1`;
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await sleep(250); }
const api = async (method, p, body) => {
  const h = { "content-type": "application/json" };
  if (method === "POST") h["idempotency-key"] = `pack-${randomUUID()}`;
  const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};

const reviews = (await api("GET", "/reviews")).body.reviews;
const strong = reviews.find((r) => r.repo === "example/strong-sample").id;
const crit = (await api("GET", `/reviews/${strong}/criteria`)).body;
await api("POST", `/reviews/${strong}/criteria/confirm`, { confirmed_by: "Pack Check", commitment: crit.snapshot.commitment_sha256 });
check("setup: a human decision is recorded before signing", (await api("POST", `/reviews/${strong}/decision`, { outcome: "accepted", reviewer: "Pack Check", justification: "Synthetic fixture check." })).status === 201);
check("setup: the fixture Evidence Pack is signed through the product API", (await api("POST", `/reviews/${strong}/pack`)).status === 201);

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
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") errors.push(msg.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((rs, rj) => { const i = ++nid; pending.set(i, { resolve: rs, reject: rj }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const waitFor = async (expr, label, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(150); } throw new Error(`timed out: ${label}`); };
  const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };

  await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
  for (const [label, width, height] of [["desktop", 1280, 900], ["mobile", 390, 844]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await send("Page.navigate", { url: `http://127.0.0.1:${port}/#/review/${strong}` });
    await waitFor(`!!document.getElementById('sec-checkout')`, "review page rendered");
    await waitFor(`!!document.getElementById('sec-pack')`, "pack section rendered");
    await evaluate(`document.getElementById('sec-pack').scrollIntoView()`);
    await sleep(500);
    const audience = await evaluate(`(() => { const n = document.getElementById('pack-audience'); return n ? n.innerText : ''; })()`);
    check(`${label}: the pack section states the internal audience`, audience.includes(AUDIENCE), audience.slice(0, 60));
    const order = await evaluate(`(() => { const s = document.getElementById('sec-pack'); const a = document.getElementById('pack-audience'); const d = [...s.querySelectorAll('a')].find(x => /Download pack/.test(x.textContent)); return !!(a && d && (a.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING)); })()`);
    check(`${label}: the audience statement comes before the pack download`, order === true);
    const overflow = await evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
    check(`${label}: no horizontal page overflow`, overflow === true);
    const pos = await evaluate(`(() => { const n = document.getElementById('pack-audience'); const r = n.getBoundingClientRect(); return { top: r.top, h: r.height }; })()`);
    if (pos.h > 0) await shot(`pack-audience-${label}`);
    check(`${label}: screenshot taken`, pos.h > 0);
  }
  // ZCASH-022 UX: a review without a human decision must not offer a failing pack download.
  const defective = reviews.find((r) => r.repo === "example/defective-sample").id;
  await send("Page.navigate", { url: `http://127.0.0.1:${port}/#/review/${defective}` });
  await waitFor(`!!document.getElementById('sec-pack')`, "defective review rendered");
  const disabledDl = await evaluate(`!!document.getElementById('pack-download-disabled') && !document.querySelector('#sec-pack a[href*="/pack"]')`);
  check("undecided review: pack download is disabled with an explanation, not a link", disabledDl === true);
  // ZCASH-024 B-3: the disabled controls must look disabled, not like working buttons, and must not be keyboard-focusable.
  const disabledLook = await evaluate(`(() => { const el = document.getElementById('pack-download-disabled'); return !!el && parseFloat(getComputedStyle(el).opacity) < 1 && el.tabIndex < 0 && !el.hasAttribute('href'); })()`);
  check("undecided review: disabled pack download is visually dimmed, unfocusable and has no href", disabledLook === true);
  const signDisabled = await evaluate(`(() => { const b = [...document.querySelectorAll('#sec-pack button')].find((x) => x.textContent.includes('Sign evidence pack')); return !!b && b.disabled === true; })()`);
  check("undecided review: Sign evidence pack button is disabled", signDisabled === true);

  // ZCASH-022 ledger: originals and revisions are labelled, and an unobserved AI cost is not shown as a confirmed zero.
  // ZCASH-024-R1 B-2: an order without an observed cost must make both derived outputs UNKNOWN, not zero.
  const writer = new DatabaseSync(db);
  const decidedRoot = writer.prepare("SELECT id FROM reviews WHERE repo_owner = 'example' AND repo_name = 'defective-sample' AND base_review_id IS NULL").get();
  writer.prepare("INSERT INTO inference_calls (id, idempotency_key, review_id, provider, model_id, prompt_version, status, max_authorization_cents, cost_cents_observed, started_at, mode) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(`call-b2-${randomUUID()}`, `idem-b2-${randomUUID()}`, decidedRoot.id, "fixture", "m", "p", "failed_final", 1, null, new Date().toISOString(), "fixture");
  writer.close();
  await send("Page.navigate", { url: `http://127.0.0.1:${port}/#/business` });
  await waitFor(`document.body.innerText.includes('Original reviews')`, "business page rendered");
  const biz = await evaluate(`document.body.innerText`);
  const unknownShown = await evaluate(`document.body.innerText.includes('Unknown — incomplete AI cost data')`);
  check("business: actual cost with an unobserved order is shown as Unknown", unknownShown === true);
  const hypUnknown = await evaluate(`(() => { const o = document.getElementById('h-out'); return !!o && o.textContent.includes('Unknown — incomplete AI cost data') && !o.textContent.includes('$0.000000'); })()`);
  check("business: hypothetical pricing does not use the incomplete cost as zero", hypUnknown === true);
  check("business: FIXTURE environment and original/revision counts are labelled", biz.includes("FIXTURE") && biz.includes("Original reviews") && biz.includes("Revisions"));

  check("no uncaught exceptions or console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
} finally {
  for (const c of cleanups) c();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`pack privacy browser check: ${results.length - failed}/${results.length} checks passed. Screenshots: ${SHOTS}`);
process.exit(failed ? 1 : 0);
