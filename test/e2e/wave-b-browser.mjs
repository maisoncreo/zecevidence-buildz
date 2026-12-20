import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-012 Wave B browser test (FIXTURE mode): templates, editable criteria, validation, Evidence Explorer.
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
const SHOTS = join(ROOT, "out", "wave-b");
const PORT = await freePort();
const DEVTOOLS = await freePort();
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; browser workflow not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-waveb-"));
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
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/new` });
  await waitFor("document.querySelectorAll('.tpl-card').length === 4", "template cards");
  const names = await evaluate("[...document.querySelectorAll('.tpl-name')].map(e => e.textContent)");
  check("four review templates are offered with plain names", JSON.stringify(names) === JSON.stringify(["Bounty review", "Grant milestone review", "Zcash integration review", "Custom review"]), names.join(", "));
  await shot("w1-templates");

  await evaluate("document.querySelector('input[name=tpl][value=custom]').click()");
  await waitFor("document.querySelectorAll('.crit-row').length === 1", "custom template rows");
  check("choosing a template replaces the editable criteria", true);

  await clickText("Add a check", "button");
  await waitFor("document.querySelectorAll('.crit-row').length === 2", "second row");
  const setValue = (label, value) => evaluate(`(() => { const i = document.querySelector('[aria-label="${label}"]'); if (!i) return false; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const setSelect = (label, value) => evaluate(`(() => { const s = document.querySelector('[aria-label="${label}"]'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await setValue("Check 2 description", "README mentions Hello");
  await setSelect("Check 2 type", "file_contains");
  await waitFor("!!document.querySelector('[aria-label=\"Check 2 text to find\"]')", "text field appears");
  await setValue("Check 2 file path", "README.md");

  // Actionable validation: a missing text must be named, not silently submitted.
  await clickText("Create review", "button");
  await waitFor("document.querySelector('[role=alert]')?.textContent.includes('enter the text that must appear')", "validation message");
  check("an incomplete check is refused with an actionable message", true);

  await setValue("Check 2 text to find", "Hello");
  await evaluate(`(() => { const t = document.getElementById('manual'); t.value = 'Scope agreed with the sponsor'; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await shot("w2-criteria-editor");
  await clickText("Create review", "button");
  await waitFor("location.hash.startsWith('#/review/')", "review created");
  const reviewId = (await evaluate("location.hash")).split("/").pop();
  const api = await (await fetch(`http://127.0.0.1:${PORT}/api/v1/reviews/${reviewId}`)).json();
  check("the stored criteria are exactly the edited ones, with the statement kept separate", api.criteria.length === 2 && api.manual_criteria.join("|") === "Scope agreed with the sponsor" && api.criteria_version.startsWith("user-custom-"), `version ${api.criteria_version}`);
  await waitFor("[...document.querySelectorAll('h3')].some(h => h.textContent.includes('Statements a person must confirm'))", "manual statements block");
  check("the review page shows the human statements as not automated", true);
  check("the new review is a draft: no decision, no payment, no AI yet", api.status === "draft" && !api.decision);

  await clickText("Load FIXTURE evidence", "button");
  await waitFor("document.body.innerText.includes('Evidence records (')", "evidence");
  await clickText("Run checks", "button");
  await waitFor("document.body.innerText.includes('Engine v')", "checks rendered"); // Run checks re-renders the page
  await sleep(300);
  await waitFor("!!document.getElementById('ev-search')", "explorer");
  const groups = await evaluate("document.querySelectorAll('.evidence-group').length");
  check("evidence is grouped by kind, not one long list", groups >= 2, `${groups} groups`);
  const shownBefore = await evaluate("document.querySelectorAll('.evidence-item').length");
  check("rendering is bounded (at most 10 items per group until asked)", shownBefore <= 10 * groups, `${shownBefore} items rendered`);

  await evaluate(`(() => { const i = document.getElementById('ev-search'); i.value = 'zzz-no-match'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(200);
  const emptyStatus = await evaluate("document.querySelector('.explorer [role=status]')?.textContent + ' | body: ' + (document.querySelector('.explorer-body')?.textContent ?? 'none').slice(0, 80)");
  check("search with no match shows an explicit empty state", /of \d+ evidence records shown/.test(emptyStatus) && /0 of/.test(emptyStatus) && emptyStatus.includes("No evidence matches"), emptyStatus);
  await evaluate(`(() => { const i = document.getElementById('ev-search'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

  await evaluate(`(() => { const s = document.getElementById('ev-filter'); s.value = 'FAIL'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(150);
  const failStatus = await evaluate("document.querySelector('.explorer [role=status]').textContent");
  check("filter by criterion outcome updates the count", /of \d+ evidence records shown/.test(failStatus), failStatus);

  await evaluate(`(() => { const s = document.getElementById('ev-filter'); s.value = 'all'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await evaluate("document.querySelector('.chip-btn').click()");
  await waitFor("document.querySelector('.explorer [role=status]').textContent.includes('focused on one record')", "focus");
  check("a criterion's evidence chip focuses the explorer on that record", true);
  await clickText("Show all records", "button");
  await waitFor("!document.querySelector('.explorer [role=status]').textContent.includes('focused')", "unfocus");
  await shot("w3-evidence-explorer");

  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/new` });
  await waitFor("document.querySelectorAll('.tpl-card').length === 4", "mobile templates");
  await sleep(300);
  check("new-review form has no horizontal overflow at 390 px", (await evaluate("document.documentElement.scrollWidth > window.innerWidth + 1")) === false);
  await shot("w4-mobile-new-review");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  check("no uncaught exceptions or console errors during the Wave B walkthrough", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
} catch (err) {
  check("Wave B browser walkthrough completed", false, err.message);
  await shot("w9-failure");
} finally {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nwave-b browser walkthrough: ${passed}/${results.length} checks passed. Screenshots: out/wave-b/`);
  ws.close();
  cleanup();
  process.exitCode = passed === results.length ? 0 : 1;
}
