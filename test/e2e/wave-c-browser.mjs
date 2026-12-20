import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-012 Wave C browser test (share, verification center, business, privacy, decision lock) (FIXTURE mode): templates, editable criteria, validation, Evidence Explorer.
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
const SHOTS = join(ROOT, "out", "wave-c");
const PORT = await freePort();
const DEVTOOLS = await freePort();
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; browser workflow not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-wavec-"));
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
  const base = `http://127.0.0.1:${PORT}/api/v1`;
  const post = async (p, b) => (await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b ?? {}) }));
  const rev = await (await post("/reviews", { repo: "example/strong-sample", commit_sha: "1".repeat(40) })).json();
  const rid = rev.id;
  await post(`/reviews/${rid}/evidence`);
  await post(`/reviews/${rid}/checks`);
  await post(`/reviews/${rid}/decision`, { outcome: "accepted", reviewer: "Browser Test", justification: "Accepted in the browser check" });
  const packRes = await post(`/reviews/${rid}/pack`);
  check("setup: a signed pack exists for the accepted review", packRes.status === 201);
  const packBody = await (await fetch(`${base}/reviews/${rid}/pack`)).json();
  const parentFile = join(dir, "parent-pack.json");
  writeFileSync(parentFile, JSON.stringify(packBody));

  // Decision lock: no controls after a decision.
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/review/${rid}` });
  await waitFor(`!!document.getElementById('sec-decision')`, "decision section");
  await sleep(300);
  const recordBtn = await evaluate("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Record decision')");
  check("after a decision, the decision controls are gone and the reason is explained", recordBtn === false && (await text()).includes("A decision is on record and is not replaced"));
  await shot("c1-decision-locked");

  // Share: certificate.
  await waitFor(`!!document.getElementById('sec-share')`, "share section");
  await evaluate(`document.getElementById('sec-share').scrollIntoView()`);
  const certEnabled = await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.includes('Create and download certificate')).disabled === false");
  check("an accepted decision enables the certificate", certEnabled === true);
  await clickText("Create and download certificate", "button");
  await waitFor("document.body.innerText.includes('Certificate issued and downloaded')", "certificate toast");
  check("the certificate is issued through the UI", true);

  // Share: exact preview of the disclosure, no payment data.
  await clickText("Preview exact contents", "button");
  await waitFor("!!document.querySelector('pre[aria-label=\"Disclosure contents\"]')", "preview");
  const preview = await evaluate("document.querySelector('pre[aria-label=\"Disclosure contents\"]').textContent");
  check("the exact preview shows the disclosed scope and no payment address, TXID or amount", preview.includes('"scope"') && !/"address"|"txid"|"paid_txid"|"zat"|"confirmations"/.test(preview));
  await shot("c2-share-preview");
  await clickText("Sign and download this disclosure", "button");
  await waitFor("document.body.innerText.includes('Signed disclosure downloaded')", "disclosure toast");
  check("the signed disclosure is downloaded from the UI", true);

  // Verification center: valid certificate, then a tampered one.
  const cert = await post(`/reviews/${rid}/certificate`).then((r) => r.json());
  const certFile = join(dir, "certificate.json");
  writeFileSync(certFile, JSON.stringify(cert));
  const tampered = structuredClone(cert); tampered.decision.outcome = "accepted_with_changes";
  const tamperedFile = join(dir, "certificate-tampered.json");
  writeFileSync(tamperedFile, JSON.stringify(tampered));

  const setFiles = async (inputId, file) => {
    const doc = await send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: `#${inputId}` });
    await send("DOM.setFileInputFiles", { nodeId, files: [file] });
  };
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/verify` });
  await waitFor("!!document.getElementById('verify-doc')", "verify page");
  await setFiles("verify-doc", certFile);
  await setFiles("verify-parent", parentFile);
  await clickText("Verify", "button");
  await waitFor("document.body.innerText.includes('Certificate: all checks that were run passed')", "valid certificate verdict", 15000);
  const validRows = await evaluate("[...document.querySelectorAll('tbody tr')].map(r => r.innerText.replace(/\\s+/g,' '))");
  check("a valid certificate shows each question separately, with integrity, signature and pack binding passing", validRows.some((r) => r.includes("PASS")) && validRows.some((r) => r.includes("binds") || r.includes("names this evidence pack") || r.includes("names the evidence pack")) && validRows.length >= 6, `${validRows.length} rows`);
  await shot("c3-verify-valid");

  await setFiles("verify-doc", tamperedFile);
  await clickText("Verify", "button");
  await waitFor("document.body.innerText.includes('one or more checks failed')", "tampered verdict", 15000);
  const failRow = await evaluate("[...document.querySelectorAll('tbody tr')].find(r => r.innerText.includes('changed since it was signed'))?.innerText ?? ''");
  check("a tampered certificate fails the integrity question and says so", failRow.includes("FAIL"), failRow.replace(/\s+/g, " ").slice(0, 80));
  await shot("c4-verify-tampered");

  // Business and privacy.
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/business` });
  await waitFor("document.body.innerText.includes('Actual AI expenses')", "business");
  const biz = await text();
  check("business separates actual costs from hypothetical pricing and never calls TAZ revenue", biz.includes("Hypothetical pricing (not revenue)") && biz.includes("no monetary value") && !/revenue:\s*\$/i.test(biz));
  await shot("c5-business");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/privacy` });
  await waitFor("document.body.innerText.includes('Different protections, different limits')", "privacy");
  check("privacy center explains who can see what and the limits of each mechanism", (await text()).includes("Watch-only operator") && (await text()).includes("does not prove that the undisclosed information is complete"));
  await shot("c6-privacy");

  // Phone width on the verification center.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/verify` });
  await waitFor("!!document.getElementById('verify-doc')", "verify mobile");
  await sleep(300);
  check("verification center has no horizontal overflow at 390 px", (await evaluate("document.documentElement.scrollWidth > window.innerWidth + 1")) === false);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  check("no uncaught exceptions or console errors during the Wave C walkthrough", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
} catch (err) {
  check("Wave C browser walkthrough completed", false, err.message);
  await shot("c9-failure");
} finally {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nwave-c browser walkthrough: ${passed}/${results.length} checks passed. Screenshots: out/wave-c/`);
  ws.close();
  cleanup();
  process.exitCode = passed === results.length ? 0 : 1;
}
