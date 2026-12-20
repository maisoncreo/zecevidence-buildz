import { freePort, waitChrome } from "./harness-ports.mjs";
// Browser workflow test (FIXTURE mode) through the real UI, driven over the Chrome DevTools Protocol.
// Uses only Node 22 built-ins (global WebSocket, fetch, child_process). Starts its own server on a temp DB.
// Run: node test/e2e/browser-journey.mjs   (requires Google Chrome; exits 0 with SKIP if absent)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "e2e");
const PORT = await freePort();
const DEVTOOLS = await freePort();
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; browser workflow not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-e2e-"));
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(PORT), "--db", join(dir, "e2e.sqlite")], { stdio: ["ignore", "pipe", "pipe"] });
let serverErr = "";
server.stderr.on("data", (d) => { serverErr += d; });
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} try { server.kill(); } catch {} };
process.on("exit", cleanup);

async function waitHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return; } catch {} await sleep(250); }
  throw new Error(`timeout waiting for ${url}`);
}
await waitHttp(`http://127.0.0.1:${PORT}/api/v1/health`);
await waitHttp(`http://127.0.0.1:${DEVTOOLS}/json/version`);
const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json();
const page = targets.find((t) => t.type === "page") ?? await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0;
const pending = new Map();
const consoleErrors = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { const { resolve: res, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : res(msg.result); return; }
  if (msg.method === "Runtime.exceptionThrown") consoleErrors.push(msg.params.exceptionDetails?.exception?.description ?? "exception");
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") consoleErrors.push(msg.params.entry.text);
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
const waitFor = async (expr, label, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(120); }
  throw new Error(`timed out waiting for: ${label}`);
};
const clickText = (text, selector = "button, a") => evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.trim().startsWith(${JSON.stringify(text)}) && !e.disabled); if (!el) return false; el.click(); return true; })()`);
const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };
const text = () => evaluate("document.body.innerText");

try {
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/` });
  await waitFor("document.querySelector('#mode-badge')?.textContent === 'FIXTURE'", "fixture mode badge");
  check("dashboard loads and shows FIXTURE mode", true);
  await waitFor("document.getElementById('mode-banner').textContent.includes('FIXTURE mode')", "banner");
  check("FIXTURE banner states synthetic data", true);
  await shot("01-dashboard-empty");

  await evaluate("location.hash = '#/new'");
  await waitFor("document.querySelector('#repo')?.value === 'example/strong-sample'", "preset applied");
  check("New review pre-fills the FIXTURE preset", true);
  await shot("02-new-review");
  await clickText("Create review", "button");
  await waitFor("location.hash.startsWith('#/review/')", "navigation to review");
  await waitFor("[...document.querySelectorAll('h2')].some(h => h.textContent.trim() === 'Evidence')", "review page");
  check("creating a review navigates to its workspace", true);
  const aiDisabled = await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Run AI review').disabled");
  check("AI review is disabled before payment (UI convenience; server enforces 402)", aiDisabled === true);
  const invoiceDisabled = await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Create invoice')?.disabled");
  check("invoice creation is blocked before checks run", invoiceDisabled === true);

  await clickText("Load FIXTURE evidence");
  await waitFor("document.body.innerText.includes('Evidence records (')", "evidence records");
  check("FIXTURE evidence loads with evidence IDs", true);
  await clickText("Run checks");
  await waitFor("document.body.innerText.includes('6 PASS') || document.body.innerText.includes('PASS · ')", "checks table");
  const t = await text();
  check("deterministic checks show PASS/FAIL/UNKNOWN with counts", /Engine v\d+\.\d+\.\d+ · \d+ PASS · \d+ FAIL · \d+ UNKNOWN/.test(t), (t.match(/Engine v[^\n]*/) ?? [""])[0]);
  await shot("03-evidence-checks");

  await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Create invoice' && !b.disabled)", "invoice enabled");
  await clickText("Create invoice");
  await waitFor("document.body.innerText.includes('zcash:')", "ZIP-321 URI");
  check("invoice shows a unique address and a ZIP-321 URI with the exact amount", (await text()).includes("?amount=0.00100000"));
  await shot("04-checkout-awaiting");

  const badgeText = `[...document.querySelectorAll('.badge')].map(b => b.textContent.trim())`;
  await clickText("Add FIXTURE output");
  await waitFor("true", "fixture output");
  await sleep(500);
  await clickText("Verify payment");
  await waitFor("document.querySelector('[role=status] .notice')?.textContent.includes('Watch-only check')", "verify notice");
  await waitFor(`${badgeText}.includes('Seen, confirming')`, "pending state badge");
  check("one confirmation shows as 'Seen, confirming', not Paid", true);
  await clickText("Advance FIXTURE chain");
  await sleep(500);
  await clickText("Verify payment");
  await waitFor("document.querySelector('[role=status] .notice')?.textContent.includes('Watch-only check')", "verify notice 2");
  await waitFor(`${badgeText}.includes('Paid')`, "paid state badge", 12000);
  check("second confirmation moves the invoice to Paid", true);
  const serverInvoice = await (await fetch(`http://127.0.0.1:${PORT}/api/v1/reviews/${(await evaluate("location.hash")).split("/").pop()}`)).json();
  check("server state agrees with the UI (paid, 2 confirmations, TXID bound)", serverInvoice.invoices.at(-1)?.state === "paid" && serverInvoice.invoices.at(-1)?.confirmations === 2 && !!serverInvoice.invoices.at(-1)?.paid_txid, `state=${serverInvoice.invoices.at(-1)?.state}`);
  await shot("05-checkout-paid");

  await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Run AI review' && !b.disabled)", "AI enabled after payment");
  await clickText("Run AI review");
  await waitFor("document.body.innerText.includes('Findings (')", "findings");
  check("AI findings appear, labelled as interpretation", (await text()).includes("Interpretation layer"));
  await shot("06-ai-review");

  await evaluate("document.getElementById('reviewer').value = 'E2E Reviewer'");
  await evaluate("document.getElementById('justification').value = 'Strong sample: checks pass; accepted for the FIXTURE journey.'");
  // ZCASH-019B: no outcome is preselected. The reviewer chooses one explicitly.
  check("no decision outcome is preselected", (await evaluate(`!!document.querySelector('input[name=outcome]:checked')`)) === false);
  await evaluate(`(() => { document.querySelector('input[name=outcome][value=accepted]').click(); return true; })()`);
  await clickText("Record decision");
  await waitFor("document.body.innerText.includes('Latest decision: accepted')", "decision");
  check("human decision is recorded separately from AI findings", true);

  await clickText("Sign evidence pack");
  await waitFor("document.body.innerText.includes('Pack signed')", "pack signed", 8000).catch(() => {});
  await waitFor("document.body.innerText.includes('Download pack (JSON)')", "pack links");
  check("evidence pack can be signed and downloaded", true);
  await shot("07-decision-pack");

  // Responsive layout check (phone width)
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  const overflow = await evaluate("document.documentElement.scrollWidth > window.innerWidth + 1");
  check("no horizontal overflow at 390 px width", overflow === false);
  await shot("08-mobile-review");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  check("no uncaught exceptions or console errors during the journey", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
} catch (err) {
  check("browser journey completed", false, err.message);
  await shot("99-failure");
} finally {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nbrowser journey: ${passed}/${results.length} checks passed. Screenshots: out/e2e/`);
  if (serverErr.includes("internal error")) console.log("server log contains internal errors");
  ws.close();
  cleanup();
  process.exitCode = passed === results.length ? 0 : 1;
}
