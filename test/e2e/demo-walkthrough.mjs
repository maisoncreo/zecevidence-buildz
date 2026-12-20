import { freePort, waitChrome } from "./harness-ports.mjs";
// Reproducible demo walkthrough of a RUNNING LIVE server. Read-only: only navigation, reads, and an optional
// offline-style pack check (POST /packs/verify; no state change). The checkout/payment section is never opened,
// so no invoice address or transaction data is shown or captured. Screenshots go to out/demo-live (git-ignored).
// usage: node test/e2e/demo-walkthrough.mjs --root <original_id> --rev <revision_id> [--pack <revision pack json>] [--base http://127.0.0.1:4410]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://127.0.0.1:4410");
const ROOTID = arg("--root");
const REVID = arg("--rev");
const PACK = arg("--pack") ? resolve(ROOT, arg("--pack")) : null;
const OUT = resolve(ROOT, "out", "demo-live");
const DEVTOOLS = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
if (!ROOTID || !REVID || !existsSync(CHROME)) { console.error("needs --root, --rev and Google Chrome"); process.exit(2); }
if (PACK && !existsSync(PACK)) { console.error("pack file not found"); process.exit(2); }
mkdirSync(OUT, { recursive: true });

const tmp = mkdtempSync(join(tmpdir(), "zec-demo-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--window-size=1280,1000", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(tmp, "profile")}`, "about:blank"], { stdio: "ignore" });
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
const text = () => evaluate("document.querySelector('main, #app, body').innerText");
const shot = async (name, sectionId) => {
  await evaluate(`(document.getElementById('${sectionId}') || document.body).scrollIntoView({ block: 'start' })`);
  await sleep(300);
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(OUT, name), Buffer.from(data, "base64"));
};
await send("Runtime.enable"); await send("Page.enable"); await send("DOM.enable");

// 1. Dashboard: both reviews, the revision listed under its original.
await send("Page.navigate", { url: `${BASE}/#/` });
await waitFor(`document.body.innerText.includes('zcash/zcash-devtool')`);
await sleep(400);
const dash = await text();
check("1 dashboard lists the original review and revision 2", /revision 2/.test(dash) && /zcash\/zcash-devtool/.test(dash));
await shot("01-dashboard.png", "main");

// 2. Original review: evidence and deterministic checks, then the revisions panel.
await send("Page.navigate", { url: `${BASE}/#/review/${ROOTID}` });
await waitFor(`!!document.getElementById("sec-evidence")`);
await sleep(400);
const orig = await text();
check("2 original review shows its nine checks and the NEEDS_WORK decision", /PASS/.test(orig) && /needs_work|NEEDS_WORK|needs work/i.test(orig));
await shot("02-original-evidence.png", "sec-evidence");
await shot("03-original-revisions.png", "sec-revisions");
check("3 original review offers revision and disables re-collection of a decided review", await evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Create revision')`) && await evaluate(`[...document.querySelectorAll('button')].filter(b => /Collect from public GitHub|Run checks/.test(b.textContent)).every(b => b.disabled)`));

// 3. Revision 2: comparison with the original.
await send("Page.navigate", { url: `${BASE}/#/review/${REVID}` });
await waitFor(`!!document.getElementById("sec-compare")`);
await sleep(400);
const rev = await text();
check("4 revision shows complete collection (3 pages, 292 of 292 runs)", /complete · 3 page\(s\) · 292 of 292 runs/.test(rev));
check("5 Z9 keeps PASS with a basis-only change", /1 kept the same outcome on a different basis: Z9-ci-build/.test(rev));
check("6 historical findings are labelled, one carried forward and one stale", /Carried forward/.test(rev) && /Stale/.test(rev) && /historical AI interpretation/.test(rev));
await shot("04-revision-comparison.png", "sec-compare");

// 4. Revision: no new AI order, human decision recorded as accepted.
check("7 revision offers no new AI order", /No new AI order is placed for a revision/.test(rev) && !(await evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Run AI review')`)));
check("8 revision decision is ACCEPTED, recorded by the Founder", /accepted/i.test(rev) && /Founder/.test(rev));
await shot("05-revision-decision.png", "sec-decision");

// 5. Evidence pack of the revision: verify the signed file in the form (optional).
if (PACK) {
  await waitFor(`!!document.getElementById("pack-file")`);
  const doc = await send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#pack-file" });
  await send("DOM.setFileInputFiles", { nodeId, files: [PACK] });
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Verify pack').click()`);
  await sleep(1500);
  const packText = await evaluate(`[...document.querySelectorAll('#sec-pack [role="status"], #sec-pack .error')].map(e => e.innerText).join(" | ")`);
  check("9 signed revision pack verifies in the browser form", /Verified: LIVE pack/.test(packText) && /All integrity checks passed/.test(packText), packText.slice(0, 60));
  await shot("06-revision-pack.png", "sec-pack");
} else {
  console.log("SKIP 9 pack verification (no --pack given)");
}

check("10 no uncaught exceptions during the walkthrough", exceptions.length === 0, exceptions.slice(0, 2).join(" | "));
const passed = results.filter(Boolean).length;
console.log(`\ndemo walkthrough (read-only): ${passed}/${results.length} checks passed. Screenshots: ${OUT}`);
ws.close(); cleanup();
process.exit(passed === results.length ? 0 : 1);
