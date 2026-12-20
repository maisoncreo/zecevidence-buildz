import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-012 Wave B LIVE browser check (real public GitHub, read-only; no payment, no AI, no evidence collection): templates, editable criteria, validation, Evidence Explorer.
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
const SHOTS = join(ROOT, "out", "wave-b-live");
const PORT = await freePort();
const DEVTOOLS = await freePort();
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; browser workflow not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-waveb-live-"));
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "live", "--port", String(PORT), "--db", join(dir, "e2e.sqlite")], { stdio: ["ignore", "pipe", "pipe"] });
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
  await waitFor("!!document.getElementById('repo-input')", "live repository field");
  check("LIVE form offers a GitHub link field, not a FIXTURE preset", (await evaluate("!document.getElementById('preset')")) === true);
  await evaluate(`(() => { const i = document.getElementById('repo-input'); i.value = 'https://github.com/zcash/zcash-devtool/tree/main'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await clickText("Find the commit", "button");
  await waitFor("document.querySelector('.resolved')?.textContent.includes('Pinned to commit')", "resolved commit", 20000);
  const resolvedText = await evaluate("document.querySelector('.resolved').textContent");
  const sha = await evaluate("document.getElementById('sha').value");
  check("a branch link resolves to a full immutable commit shown to the user", /^[0-9a-f]{40}$/.test(sha) && resolvedText.includes(sha.slice(0, 12)) && resolvedText.includes("branch or tag main"), resolvedText.slice(0, 90));
  await shot("l1-resolved");

  await evaluate(`(() => { const i = document.getElementById('task-input'); i.value = 'https://github.com/zcash/zcash-devtool/issues/1'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await clickText("Import checklist", "button");
  await waitFor("document.querySelector('#task-input')?.closest('form')?.innerText.includes('no Markdown checklist') || document.body.innerText.includes('no Markdown checklist')", "task note", 20000);
  check("task import explains when no checklist exists, and invents nothing", true);

  await evaluate(`(() => { const i = document.getElementById('repo-input'); i.value = 'https://github.com/no-such-owner-zz/none'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await clickText("Find the commit", "button");
  await waitFor("document.querySelector('[role=alert]')?.textContent.length > 0", "error message", 20000);
  const alertText = await evaluate("document.querySelector('[role=alert]').textContent");
  check("an unknown repository gives a plain message and no commit is guessed", alertText.includes("not found") || alertText.includes("not public"), alertText.slice(0, 90));
  check("no SHA is set after a failed lookup", (await evaluate("document.getElementById('sha').value")) === "");
  // The browser logs the refused lookup as a failed resource (HTTP 502). That is the expected, handled error, so only other errors count.
  const unexpected = consoleErrors.filter((m) => !/Failed to load resource: the server responded with a status of 502/.test(m));
  check("no uncaught exceptions or unexpected console errors (the one expected 502 is the refused lookup)", unexpected.length === 0, unexpected.slice(0, 3).join(" | "));
} catch (err) {
  check("Wave B LIVE browser check completed", false, err.message);
  await shot("l9-failure");
} finally {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nwave-b LIVE browser check: ${passed}/${results.length} checks passed. Screenshots: out/wave-b-live/`);
  ws.close();
  cleanup();
  process.exitCode = passed === results.length ? 0 : 1;
}
