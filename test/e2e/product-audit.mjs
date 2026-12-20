import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-012F product audit (FIXTURE mode): every primary route at desktop (1280px) and mobile (390px) widths.
// Measures accessibility-name gaps, unlabeled fields, empty links, horizontal overflow, placeholder leaks
// ("undefined", "NaN", "[object") and console errors. Writes screenshots to out/product-12f/.
// Uses only Node 22 built-ins. Starts its own server on a temp DB. Exits 0 with SKIP when Chrome is absent.
// Run: node test/e2e/product-audit.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "product-12f");
const PORT = await freePort();
const DEVTOOLS = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VIEWPORTS = [["desktop", 1280, 900], ["mobile", 390, 844]];

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; product audit not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-audit-"));
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(PORT), "--db", join(dir, "audit.sqlite")], { stdio: ["ignore", "pipe", "pipe"] });
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} try { server.kill(); } catch {} };
process.on("exit", cleanup);

async function waitHttp(url, tries = 80) {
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
const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };

const base = `http://127.0.0.1:${PORT}/api/v1`;
const post = (p, b) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b ?? {}) });
const strong = await (await post("/reviews", { repo: "example/strong-sample", commit_sha: "1".repeat(40) })).json();
await post(`/reviews/${strong.id}/evidence`);
await post(`/reviews/${strong.id}/checks`);
const defective = await (await post("/reviews", { repo: "example/defective-sample", commit_sha: "2".repeat(40) })).json();
await post(`/reviews/${defective.id}/evidence`);
await post(`/reviews/${defective.id}/checks`);

const ROUTES = [
  ["overview", "#/"],
  ["new-review", "#/new"],
  ["verification-center", "#/verify"],
  ["business", "#/business"],
  ["privacy", "#/privacy"],
  ["review-strong", `#/review/${strong.id}`],
  ["review-defective", `#/review/${defective.id}`],
  ["standalone-verifier", "/verifier.html"],
];

const MEASURE = `(() => {
  const btn = [...document.querySelectorAll('button')].filter(b => !(b.textContent.trim() || b.getAttribute('aria-label') || b.getAttribute('title'))).length;
  const fields = [...document.querySelectorAll('input,select,textarea')].filter(i => i.type !== 'hidden' && !(i.labels && i.labels.length) && !i.getAttribute('aria-label') && !i.getAttribute('aria-labelledby')).length;
  const links = [...document.querySelectorAll('a')].filter(a => !(a.textContent.trim() || a.getAttribute('aria-label'))).length;
  const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
  const h1 = document.querySelector('h1') ? document.querySelector('h1').textContent.trim() : '';
  const text = document.body.innerText;
  const leaks = (text.match(/undefined|NaN|\\[object/g) || []).length;
  return { h1, unnamedButtons: btn, unlabeledFields: fields, emptyLinks: links, overflowX: overflow, placeholderLeaks: leaks, textChars: text.length };
})()`;

const report = [];
for (const [vpName, w, h] of VIEWPORTS) {
  await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: vpName === "mobile" });
  for (const [name, hash] of ROUTES) {
    consoleErrors.length = 0;
    await send("Page.navigate", { url: hash.startsWith("#") ? `http://127.0.0.1:${PORT}/${hash}` : `http://127.0.0.1:${PORT}${hash}` });
    await sleep(900);
    const m = await evaluate(MEASURE);
    await shot(`${name}-${vpName}`);
    report.push({ viewport: vpName, route: name, ...m, consoleErrors: consoleErrors.length });
  }
}

// Step navigation: every review step link and banner link must land on a real section and keep the review page.
const navReport = [];
for (const [vpName, w, h] of VIEWPORTS) {
  await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: vpName === "mobile" });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/review/${strong.id}` });
  await sleep(900);
  const links = await evaluate(`[...document.querySelectorAll('nav.steps a, .next-step a')].map(a => a.getAttribute('href'))`);
  for (const href of [...new Set(links)]) {
    const r = await evaluate(`(async () => {
      const id = ${JSON.stringify(href)}.slice(1);
      const exists = !!document.getElementById(id);
      document.querySelector('a[href="${href}"]').click();
      await new Promise(r => setTimeout(r, 250));
      const target = document.getElementById(id);
      const top = target ? Math.round(target.getBoundingClientRect().top) : null;
      const stillReview = !!document.querySelector('h1') && !document.body.innerText.includes('Page not found');
      const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 8;
      return { exists, top, stillReview, atBottom };
    })()`);
    navReport.push({ viewport: vpName, href, ...r, ok: r.exists && r.stillReview && r.top !== null && (r.top < 400 || r.atBottom) });
  }
}
console.log(JSON.stringify(report, null, 2));
const navFailures = navReport.filter((n) => !n.ok);
console.log(`\nSTEP NAVIGATION: ${navReport.length - navFailures.length} of ${navReport.length} links land on their section (${navFailures.map((n) => n.viewport + " " + n.href).join(", ") || "none failing"})`);
const problems = report.filter((r) => r.unnamedButtons || r.unlabeledFields || r.emptyLinks || r.overflowX || r.placeholderLeaks || r.consoleErrors || !r.h1);
console.log(`\nAUDIT ${problems.length === 0 && navFailures.length === 0 ? "PASS" : "ISSUES"}: ${report.length} page views, ${problems.length} with measured issues`);
cleanup();
process.exit(0);
