import { freePort, waitChrome } from "./harness-ports.mjs";
// Visual inspection of the LIVE workflow against the RUNNING LIVE server (no fixture server, no spending).
// Drives headless Google Chrome over the DevTools Protocol, asserts what is rendered, and saves screenshots
// of the checkout, AI findings, human decision and evidence pack sections to out/live-screenshots/.
// Run: node test/e2e/live-visual.mjs --review <rev_id> [--base http://127.0.0.1:4410]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://127.0.0.1:4410");
const REVIEW = arg("--review");
const SHOTS = join(ROOT, "out", "live-screenshots");
const DEVTOOLS = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };

if (!REVIEW) { console.error("usage: --review <id>"); process.exit(2); }
if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; visual inspection not executed"); process.exit(1); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-vis-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", "--window-size=1280,1600", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} };
process.on("exit", cleanup);

async function waitHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return; } catch {} await sleep(250); }
  throw new Error(`timeout waiting for ${url}`);
}
await waitHttp(`${BASE}/api/v1/health`);
await waitHttp(`http://127.0.0.1:${DEVTOOLS}/json/version`);
const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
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
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await send("Runtime.enable"); await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1600, deviceScaleFactor: 1, mobile: false });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
const waitFor = async (expr, label, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(150); }
  throw new Error(`timed out waiting for: ${label}`);
};

// Element screenshot via clip from the layout box.
async function shotSection(sectionId, file) {
  const box = await evaluate(`(() => { const e = document.getElementById(${JSON.stringify(sectionId)}); if (!e) return null; e.scrollIntoView(); const r = e.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }; })()`);
  if (!box) return false;
  await sleep(150);
  const { data } = await send("Page.captureScreenshot", { format: "png", clip: { x: Math.max(0, box.x), y: Math.max(0, box.y), width: box.w, height: box.h, scale: 1 }, captureBeyondViewport: true });
  writeFileSync(join(SHOTS, file), Buffer.from(data, "base64"));
  return true;
}

await send("Page.navigate", { url: `${BASE}/#/review/${REVIEW}` });
await waitFor(`!!document.getElementById("sec-ai") && !!document.getElementById("sec-pack")`, "review sections");
await sleep(400);

const text = await evaluate(`document.body.innerText`);
const mode = await evaluate(`document.getElementById("mode-banner")?.textContent ?? ""`);
check("banner shows LIVE mode", /LIVE mode/.test(mode));
check("no FIXTURE banner on the live review", !/FIXTURE mode/.test(mode));
check("checkout shows the paid state", /paid/i.test(await evaluate(`document.getElementById("sec-checkout")?.innerText ?? ""`)));
const ai = await evaluate(`document.getElementById("sec-ai")?.innerText ?? ""`);
check("AI section shows two findings with evidence citations", /Findings \(2\)/.test(ai) && /Cites/.test(ai), ai.match(/Findings \(\d+\)/)?.[0] ?? "");
check("AI section labels output as interpretation, not evidence", /Interpretation layer/i.test(ai));
check("AI section shows the provider call table with costs", /observed cost/i.test(ai) && /0\.401 c/.test(ai) && /0\.1113 c/.test(ai));
const dec = await evaluate(`document.getElementById("sec-decision")?.innerText ?? ""`);
check("decision section shows the recorded human decision", /needs.work/i.test(dec), dec.split("\n").slice(0, 3).join(" | ").slice(0, 120));
check("decision is marked as a human decision, not an AI verdict", /human/i.test(dec));
const pack = await evaluate(`document.getElementById("sec-pack")?.innerText ?? ""`);
check("pack section is present", pack.length > 0);

// Sanitized screenshots: the page shows public data only. Scan the visible text for key material.
const SECRET = /uview1[a-z0-9]{10,}|uivk1[a-z0-9]{10,}|AGE-SECRET-KEY|PRIVATE KEY|\bsk-[A-Za-z0-9]{10,}/i;
check("visible page text contains no key material", !SECRET.test(text));
const apiKey = process.env.OVERPAY_API_KEY;
check("visible page text does not contain the Overpay key", !(apiKey && apiKey.length > 8 && text.includes(apiKey)));

await shotSection("sec-checkout", "2-checkout.png") && check("screenshot: checkout", true);
await shotSection("sec-ai", "3-ai-findings.png") && check("screenshot: AI findings", true);
await shotSection("sec-decision", "4-human-decision.png") && check("screenshot: human decision", true);
await shotSection("sec-pack", "5-evidence-pack.png") && check("screenshot: evidence pack", true);
const { data } = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(join(SHOTS, "0-review-top.png"), Buffer.from(data, "base64"));
// The Markdown report (the "Open report" button target), rendered as text in the browser.
await send("Page.navigate", { url: `${BASE}/api/v1/reviews/${REVIEW}/report` });
await waitFor(`document.body && document.body.innerText.length > 40`, "report text");
const report = await evaluate(`document.body.innerText`);
check("report is LIVE, carries the human decision (needs_work) and keeps AI interpretation in a separate section", /LIVE/.test(report) && /needs_work/.test(report) && /Решение человека/.test(report) && /Интерпретация AI \(не свидетельство\)/.test(report));
check("report contains no key material", !SECRET.test(report) && !(apiKey && apiKey.length > 8 && report.includes(apiKey)));
const rep = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(join(SHOTS, "6-verified-report.png"), Buffer.from(rep.data, "base64"));
check("screenshot: verified report", true);

check("no console or runtime errors during the visual inspection", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
const passed = results.filter((r) => r.ok).length;
console.log(`\nlive visual inspection: ${passed}/${results.length} checks passed. Screenshots: out/live-screenshots/`);
cleanup();
process.exitCode = passed === results.length ? 0 : 1;
