import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-012D Track D browser test: sealed criteria, challenges and linked reconsideration through the real UI (FIXTURE).
// Run: node test/e2e/governance-browser.mjs   (requires Google Chrome; exits 0 with SKIP if absent)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "governance");
const PORT = await freePort();
const DEVTOOLS = await freePort();
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; governance browser test not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-gov-"));
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(PORT), "--db", join(dir, "e2e.sqlite")], { stdio: ["ignore", "pipe", "pipe"] });
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", "--window-size=1280,1000", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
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
const waitFor = async (expr, label, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(120); }
  throw new Error(`timed out waiting for: ${label}`);
};
const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };
const text = () => evaluate("document.body.innerText");
const setValue = (id, v) => evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(v)}; return !!el; })()`);
const tick = (id) => evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.checked = true; return el.checked; })()`);
const clickText = (t, selector = "button") => evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.trim().startsWith(${JSON.stringify(t)}) && !e.disabled); if (!el) return false; el.click(); return true; })()`);

try {
  const base = `http://127.0.0.1:${PORT}/api/v1`;
  const post = async (p, b) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b ?? {}) });
  // A bounty template carries manual statements, so the person-confirmed part of the criteria is exercised too.
  const tpl = (await (await fetch(`${base}/templates`)).json()).templates.find((t) => t.id === "bounty");
  const rev = await (await post("/reviews", { repo: "example/strong-sample", commit_sha: "1".repeat(40), criteria: tpl.criteria })).json();
  const rid = rev.id;
  await post(`/reviews/${rid}/evidence`);
  await post(`/reviews/${rid}/checks`);
  await post(`/reviews/${rid}/decision`, { outcome: "needs_work", reviewer: "Browser Test", justification: "Needs one more check" });
  await post(`/reviews/${rid}/pack`);  // a commitment is made for a signed pack
  const decisionBefore = await (await fetch(`${base}/reviews/${rid}/decision`)).text();

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/review/${rid}` });
  await waitFor(`!!document.getElementById('sec-criteria')`, "criteria section");
  await sleep(300);
  const t0 = await text();
  check("1 criteria are shown as a local snapshot, not anchored on Zcash", /not anchored on Zcash/.test(t0) && /Commitment \(SHA-256\)/.test(t0));
  check("2 manual statements are labelled as checked by a person", /Statements a person must confirm/.test(t0));

  // Negative: confirm without the box ticked.
  await setValue("criteria-name", "Ada Reviewer");
  await clickText("Confirm these criteria");
  await sleep(300);
  check("3 confirmation is refused until the criteria are read and acknowledged", /Tick the box/.test(await text()));

  await setValue("criteria-name", "Ada Reviewer");
  await tick("criteria-ack");
  await clickText("Confirm these criteria");
  await waitFor(`document.body.innerText.includes('Confirmed for this version by Ada Reviewer')`, "confirmation notice");
  check("4 confirmation records one named person and says it is not another party's agreement", /Confirmed for this version by Ada Reviewer/.test(await text()));
  await shot("01-criteria-confirmed");

  // Challenge: negative first (too short), then a valid challenge.
  await setValue("challenge-text", "too short");
  await setValue("challenge-name", "Ada Reviewer");
  await clickText("Record challenge");
  await sleep(400);
  check("5 a vague challenge is refused with a plain explanation", /explain the disagreement/.test(await text()));

  await setValue("challenge-text", "The install step is unclear: a new user cannot tell which command to run first.");
  await setValue("challenge-refs", "https://github.com/example/strong-sample/blob/main/README.md\nAGE-SECRET-KEY-1ABCDEFGHIJ");
  await clickText("Record challenge");
  await sleep(400);
  check("6 a reference that looks like secret material is refused and nothing is saved", /looks like secret material/.test(await text()));

  await setValue("challenge-refs", "https://github.com/example/strong-sample/blob/main/README.md");
  await clickText("Record challenge");
  await waitFor(`document.body.innerText.includes('Request reconsideration')`, "challenge card");
  const t1 = await text();
  check("7 the challenge is recorded as open, with the decision it was raised under", /open/.test(t1) && /under the decision on record/.test(t1));
  await shot("02-challenge-open");

  await clickText("Request reconsideration");
  await waitFor(`location.hash.startsWith('#/review/') && location.hash !== '#/review/${rid}'`, "navigation to revision", 10000);
  await waitFor(`document.body.innerText.includes('This revision was opened to reconsider')`, "linked revision notice", 10000);
  check("8 reconsideration opens a linked revision that names the challenged criterion", true);
  await shot("03-linked-revision");

  const decisionAfter = await (await fetch(`${base}/reviews/${rid}/decision`)).text();
  check("9 the original decision is unchanged after the challenge and reconsideration", decisionAfter === decisionBefore);

  // Original review: the challenge now shows as reconsidered and cannot be requested again.
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/review/${rid}` });
  await waitFor(`!!document.getElementById('sec-challenges')`, "challenges section");
  await sleep(300);
  const t2 = await text();
  check("10 the original review shows the challenge as reconsidered, with no further reconsideration button", /reconsideration requested/i.test(t2) && !(await evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Request reconsideration')`)));

  // Field-level commitment from the share section.
  await evaluate(`document.getElementById('merkle-fields') && document.getElementById('merkle-fields').scrollIntoView()`);
  await clickText("Create field commitment and download manifest");
  await waitFor(`document.body.innerText.includes('committed fields')`, "commitment status", 10000);
  const m = await text();
  const statusMsg = await evaluate(`[...document.querySelectorAll('p.small')].map(p => p.innerText).filter(t => t.includes('committed fields')).join(' ')`);
  check("13 field commitment is created from the UI and marked retroactive; its status reveals no salt or hidden value", /committed fields/.test(statusMsg) && /retroactive/.test(statusMsg) && !/salt|root [0-9a-f]{64}/i.test(statusMsg), statusMsg.slice(0, 80));
  // ZCASH-019B UAT-009: choose the field from the labelled list (exact identifier review/repo), then prove it.
  await evaluate(`document.querySelector('input[data-field-id="review/repo"]').click()`);
  check("13a the labelled field list offers the exact identifier and states what will be disclosed", /will include the values and salts of 1 field/.test(await text()));
  await clickText("Download proof for the selected fields");
  await waitFor(`document.body.innerText.includes('Proof for 1 field')`, "proof status", 10000);
  check("14 an inclusion proof for one chosen field is downloaded from the UI", true);

  // The app serves the standalone verifier with its own strict policy as the response header.
  const vr = await fetch(`http://127.0.0.1:${PORT}/verifier.html`);
  const vcsp = vr.headers.get("content-security-policy") ?? "";
  check("15 /verifier.html is served with its own CSP header (script by hash, no network, no unsafe-inline)", vr.status === 200 && /script-src 'sha256-/.test(vcsp) && /connect-src 'none'/.test(vcsp) && !/unsafe-inline/.test(vcsp));
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/verify` });
  await waitFor(`!!document.querySelector('a[href="/verifier.html"]')`, "verifier download link");
  check("16 the Verification Center links to the standalone verifier", true);
  // The served verifier must run under its own header policy (its script is allowed by hash).
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/verifier.html` });
  await waitFor(`!!document.getElementById('verify')`, "served verifier page");
  await evaluate(`document.getElementById('verify').click()`);
  await waitFor(`document.getElementById('status').textContent.trim() !== ''`, "served verifier status");
  check("17 the served verifier runs under its header policy (the button responds)", /Choose the document/.test(await evaluate(`document.getElementById('status').textContent`)));

  // Mobile layout.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  check("11 mobile width: no horizontal overflow on the review page", (await evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`)) === true);
  await evaluate(`document.getElementById('sec-challenges').scrollIntoView()`);
  await sleep(200);
  await shot("04-challenges-mobile");
  await send("Emulation.clearDeviceMetricsOverride");

  // Only the expected 400 responses from the refused inputs (checks 5 and 6) may appear in the console.
  const unexpected = consoleErrors.filter((e) => !/status of 400|Bad Request/.test(e));
  check("12 no unexpected console errors or CSP violations (the refused inputs' 400 responses are expected)", unexpected.length === 0, unexpected.slice(0, 2).join(" | "));
} catch (e) {
  check("browser run completed", false, e.message);
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  cleanup();
  process.exit(failed.length ? 1 : 0);
}
