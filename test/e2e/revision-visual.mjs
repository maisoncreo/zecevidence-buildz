import { freePort, waitChrome } from "./harness-ports.mjs";
// Browser check of the revision workflow against a RUNNING LIVE server (read-only: no POST issued).
// usage: node test/e2e/revision-visual.mjs --root <rev_id> --rev <rev_id> [--base http://127.0.0.1:4410] [--out out/revision-shots]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://127.0.0.1:4410");
const ROOTID = arg("--root");
const REVID = arg("--rev");
const OUT = resolve(ROOT, arg("--out", "out/revision-shots"));
const DEVTOOLS = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
if (!ROOTID || !REVID || !existsSync(CHROME)) { console.error("needs --root, --rev and Google Chrome"); process.exit(2); }
import { existsSync } from "node:fs";
mkdirSync(OUT, { recursive: true });

const tmp = mkdtempSync(join(tmpdir(), "zec-rev-vis-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(tmp, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} };
process.on("exit", cleanup);
await waitChrome(DEVTOOLS);
const page = (await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pending = new Map(); const exceptions = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.method === "Runtime.exceptionThrown") exceptions.push(msg.params.exceptionDetails.text);
  if (msg.id && pending.has(msg.id)) { const { resolve: res, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : res(msg.result); }
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
const waitFor = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(200); } throw new Error(`timeout: ${expr}`); };
// Viewport capture only: full-page capture of the long evidence list is unreadable.
const shot = async (name, sectionId = null) => {
  if (sectionId) { await evaluate(`document.getElementById('${sectionId}').scrollIntoView({ block: 'start' })`); await sleep(300); }
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(OUT, name), Buffer.from(data, "base64"));
};
await send("Runtime.enable"); await send("Page.enable");
const text = () => evaluate("document.querySelector('main, #app, body').innerText");

// 1. Original review: revisions section and the create action
await send("Page.navigate", { url: `${BASE}/#/review/${ROOTID}` });
await waitFor(`!!document.getElementById("sec-revisions")`);
const rootText = await text();
check("original review shows a Revisions section", await evaluate(`!!document.getElementById("sec-revisions")`));
check("decided original disables Collect and Run checks, with the preservation reason", await evaluate(`[...document.querySelectorAll('button')].filter(b => /Collect from public GitHub|Run checks/.test(b.textContent)).every(b => b.disabled)`) && /cannot be replaced/.test(rootText));
check("original review lists the revision and offers Create revision", /Revision 2/.test(rootText) && await evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Create revision')`));
check("original review states that revisions create no invoice, payment or AI order", /no invoice, no payment and no AI order/.test(rootText));
await shot("01-original-revisions.png", "sec-revisions");

// 2. Revision: comparison, completeness and historical findings
await send("Page.navigate", { url: `${BASE}/#/review/${REVID}` });
await waitFor(`!!document.getElementById("sec-compare")`);
await sleep(400);
const revText = await text();
check("revision shows the comparison section and the link back to the original", await evaluate(`!!document.getElementById("sec-compare") && !!document.querySelector('#sec-compare a[href="#/review/${ROOTID}"]')`));
check("completeness: original recorded as not recorded, revision as complete with 3 pages and 292 of 292 runs", /not recorded/.test(revText) && /complete · 3 page\(s\) · 292 of 292 runs/.test(revText));
check("criteria table shows Z9 with a basis-only change", /Z9-ci-build[\s\S]*basis only/.test(revText) && /1 kept the same outcome on a different basis: Z9-ci-build/.test(revText));
check("evidence inventory states unchanged, added and removed counts", /Unchanged: 106 · Added in revision: 192 · Removed from original: 1/.test(revText));
check("historical findings are labelled carried forward and stale, not as new inference", /Carried forward/.test(revText) && /Stale/.test(revText) && /historical AI interpretation/.test(revText));
check("the original human decision is shown as belonging to the original only", /the original human decision applies only to the original review/.test(revText));
const noAiButton = !(await evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Run AI review')`));
check("no AI order can be started from a revision", noAiButton && /No new AI order is placed for a revision/.test(revText));
check("checkout states the revision inherits the original payment", /inherits the payment of the original review/.test(revText));
await shot("02-revision-comparison.png", "sec-compare");

// 3. Phone width: no horizontal overflow on the comparison page
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
await sleep(400);
check("revision page has no horizontal overflow at 390 px", await evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
await shot("03-revision-mobile.png", "sec-compare");

check("no uncaught exceptions during the revision journey", exceptions.length === 0, exceptions.slice(0, 2).join(" | "));
const passed = results.filter(Boolean).length;
console.log(`\nrevision browser check: ${passed}/${results.length} checks passed. Screenshots: ${OUT}`);
ws.close(); cleanup();
process.exit(passed === results.length ? 0 : 1);
