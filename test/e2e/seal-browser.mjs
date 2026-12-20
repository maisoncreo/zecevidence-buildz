import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-015C browser check of the Evidence Seal section. Read-only: issues no POST.
// usage: node test/e2e/seal-browser.mjs --rev <rev_id> --base http://127.0.0.1:4412 [--out out/seal-shots]
// The server must run with --seal-receipt (and optionally --seal-opening). A FIXTURE server without a receipt shows "no receipt".
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://127.0.0.1:4412");
const REVID = arg("--rev");
const OUT = resolve(ROOT, arg("--out", "out/seal-shots"));
const DEVTOOLS = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
if (!REVID || !existsSync(CHROME)) { console.error("needs --rev and Google Chrome"); process.exit(2); }
mkdirSync(OUT, { recursive: true });

const tmp = mkdtempSync(join(tmpdir(), "zec-seal-vis-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(tmp, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} };
process.on("exit", cleanup);
await waitChrome(DEVTOOLS);
const page = (await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pending = new Map(); const exceptions = []; const consoleErrors = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.method === "Runtime.exceptionThrown") exceptions.push(msg.params.exceptionDetails.text);
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
  if (msg.id && pending.has(msg.id)) { const { resolve: res, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : res(msg.result); }
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
const waitFor = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(200); } throw new Error(`timeout: ${expr}`); };
const shot = async (name, sectionId = null) => {
  if (sectionId) { await evaluate(`document.getElementById('${sectionId}').scrollIntoView({ block: 'start' })`); await sleep(300); }
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(OUT, name), Buffer.from(data, "base64"));
};
await send("Runtime.enable"); await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

await send("Page.navigate", { url: `${BASE}/#/review/${REVID}` });
await waitFor(`!!document.querySelector('h1')`);
await waitFor(`[...document.querySelectorAll('h2')].some(h => h.textContent.trim() === 'Evidence Seal')`);
const sealText = await evaluate(`(() => { const h = [...document.querySelectorAll('h2')].find(x => x.textContent.trim() === 'Evidence Seal'); return h.closest('section') ? h.closest('section').innerText : ''; })()`);
check("the Evidence Seal section is shown on the review page", sealText.length > 0);
const bindingOk = /Receipt integrity\s+Verified locally/.test(sealText) && /Evidence pack binding\s+Verified locally/.test(sealText);
check("integrity and binding are stated as verified locally", bindingOk, bindingOk ? "" : JSON.stringify(sealText.slice(0, 400)));
check("the commitment is recomputed locally from the configured opening", /recomputed locally from the opening/.test(sealText));
check("the transaction is labelled a Founder-observed confirmation, not an independent check", /Founder-observed confirmation/.test(sealText));
check("the shielded memo is labelled as matched in the recipient wallet, by visual comparison", /Matches the expected commitment memo in the recipient wallet \(visual comparison by the Founder\)/.test(sealText));
check("independent on-chain verification is stated as not performed", /Independent on-chain verification\s+Not performed/.test(sealText));
check("authenticity is stated as UNVERIFIED because the receipt is unsigned", /Authenticity\s+UNVERIFIED/.test(sealText));
check("the receipt status row shows CONFIRMED, not VERIFIED", /Receipt status\s+CONFIRMED/.test(sealText) && !/Receipt status\s+VERIFIED/.test(sealText));
check("the wallet status is not presented as an exact confirmation count", /no exact final count is recorded/.test(sealText));
check("a sender that differs from the plan is shown, and not verified", /differs from the planned sender/.test(sealText));
let fullTxid = null;
try { fullTxid = JSON.parse(readFileSync(resolve(ROOT, "data/seal-lab/receipt-v2.json"), "utf8")).transaction.txid; } catch { fullTxid = null; }
check("the full TXID does not appear on the page", fullTxid !== null && !(await evaluate(`document.body.innerText.includes(${JSON.stringify(fullTxid)})`)), fullTxid === null ? "receipt not readable" : "");
// The salt is read inside this process and never printed. The check fails if the page shows it.
const openingFile = resolve(ROOT, arg("--opening", "data/seal-lab/private-seal-lab.json"));
const salt = existsSync(openingFile) ? JSON.parse(readFileSync(openingFile, "utf8")).salt_hex : null;
if (salt) check("the salt is not on the page", !(await evaluate(`document.body.innerText.includes(${JSON.stringify(salt)})`)));
else check("the salt is not on the page", false, "opening file not readable");
check("no console errors or runtime exceptions", exceptions.length === 0 && consoleErrors.length === 0, [...exceptions, ...consoleErrors].join(" | ").slice(0, 200));
// Presentation copy only: the transaction reference is hidden in the screenshot, not in the product.
await evaluate(`[...document.querySelectorAll('dd')].forEach(d => { if (/Founder-observed confirmation/.test(d.textContent)) d.textContent = '[transaction reference hidden for this screenshot] · testnet · Founder-observed confirmation'; })`);
// ZCASH-017A presentation masking (approved): the commitment prefix is hidden in the screenshot only, after all checks.
await evaluate(`[...document.querySelectorAll('dd')].forEach(d => { if (/recomputed locally from the opening/.test(d.textContent)) d.textContent = '[commitment reference hidden for this screenshot] · recomputed locally from the opening'; })`);
await shot("seal-desktop.png", "sec-seal");

await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
await sleep(400);
const overflow = await evaluate(`document.documentElement.scrollWidth > window.innerWidth + 1`);
check("no horizontal overflow at 390 px", !overflow);
await shot("seal-mobile.png", "sec-seal");

const passed = results.filter(Boolean).length;
console.log(`\nseal browser check: ${passed} of ${results.length} checks passed. Screenshots: ${OUT}`);
cleanup();
process.exit(passed === results.length ? 0 : 1);
