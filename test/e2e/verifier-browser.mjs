import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-012D Track C browser test: the standalone verifier opened from the local filesystem, with no server.
// Drives the real file inputs and button over the Chrome DevTools Protocol and records every network request.
// Run: node test/e2e/verifier-browser.mjs   (requires Google Chrome; exits 0 with SKIP if absent)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "verifier");
const DEVTOOLS = await freePort();
const EX = join(ROOT, "docs", "examples");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; verifier browser test not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-verifier-"));
// Copy the verifier and the examples into a folder of their own, as a person who downloaded them would have.
const html = join(dir, "zecevidence-verifier.html");
copyFileSync(join(ROOT, "docs", "verifier", "zecevidence-verifier.html"), html);
const files = Object.fromEntries(["valid-certificate.json", "tampered-certificate.json", "fixture-pack.json", "valid-disclosure.json", "commitment-manifest.json", "merkle-proof.json", "tampered-merkle-proof.json", "seal.json", "tampered-disclosure.json", "issuer-public.pem", "seal-receipt-fixture.json", "tampered-seal-receipt.json", "seal-opening-fixture.json"].map((n) => {
  const p = join(dir, n); copyFileSync(join(EX, n), p); return [n, p];
}));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", "--window-size=1280,1000", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} };
process.on("exit", cleanup);

async function waitHttp(url, tries = 80) {
  for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return; } catch {} await sleep(250); }
  throw new Error(`timeout waiting for ${url}`);
}
await waitHttp(`http://127.0.0.1:${DEVTOOLS}/json/version`);
const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json();
const page = targets.find((t) => t.type === "page") ?? await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0;
const pending = new Map();
const consoleErrors = [];
const requests = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { const { resolve: res, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : res(msg.result); return; }
  if (msg.method === "Network.requestWillBeSent") requests.push(msg.params.request.url);
  if (msg.method === "Runtime.exceptionThrown") consoleErrors.push(msg.params.exceptionDetails?.exception?.description ?? "exception");
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") consoleErrors.push(msg.params.entry.text);
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable"); await send("Network.enable");
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
const waitFor = async (expr, label, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(120); }
  throw new Error(`timed out waiting for: ${label}`);
};
const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };
const setFile = async (inputId, file) => {
  const doc = await send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: `#${inputId}` });
  await send("DOM.setFileInputFiles", { nodeId, files: [file] });
};
const clearFile = (inputId) => evaluate(`(() => { const el = document.getElementById(${JSON.stringify(inputId)}); el.value = ''; return el.files.length === 0; })()`);
const setKeyId = (v) => evaluate(`(() => { const el = document.getElementById('key-id'); el.value = ${JSON.stringify(v)}; return true; })()`);
const runVerify = async () => { await evaluate(`document.getElementById('status').textContent = ''`); await evaluate(`document.getElementById('verify').click()`); await waitFor(`document.getElementById('status').textContent.trim() !== ''`, "status"); await sleep(300); };
const resultText = () => evaluate(`document.getElementById('result').innerText`);
const statusText = () => evaluate(`document.getElementById('status').textContent`);
const statusFor = (question) => evaluate(`(() => { const row = [...document.querySelectorAll('#result tbody tr')].find(r => r.cells[0].textContent.startsWith(${JSON.stringify(question)})); return row ? row.cells[1].textContent.trim() : null; })()`);

try {
  await send("Page.navigate", { url: pathToFileURL(html).href });
  await waitFor(`!!document.getElementById('verify')`, "verifier page");
  await sleep(300);
  check("1 the verifier opens from the local filesystem", (await evaluate("document.title")).includes("ZecEvidence Verifier"));
  const panel = await evaluate(`document.getElementById('panel-note').textContent`);
  check("2 the page states that nothing is uploaded and trust comes from the key entered", /No file is uploaded/.test(panel) && /never from a key inside a document/.test(panel));

  // Valid completion certificate with the trusted issuer key and the parent pack.
  await setFile("doc", files["valid-certificate.json"]);
  await setFile("parent", files["fixture-pack.json"]);
  await setFile("key-pem", files["issuer-public.pem"]);
  await setKeyId("issuer-ed25519-local");
  await runVerify();
  const okText = await resultText();
  check("3 valid certificate: all performed checks pass", /all performed checks passed/.test(okText), (await statusText()));
  check("4 valid certificate: issuer trust and pack binding are shown separately", (await statusFor("Was it signed by the key")) === "Pass" && (await statusFor("Does it name the evidence pack")) === "Pass");
  await shot("01-valid-certificate-desktop");

  // Tampered certificate: content integrity must fail.
  await setFile("doc", files["tampered-certificate.json"]);
  await runVerify();
  check("5 tampered certificate: content integrity fails and the verdict says so", (await statusFor("Has the document been changed")) === "Fail" && /one or more checks failed/.test(await resultText()));
  await shot("02-tampered-certificate");

  // Wrong key ID: valid signature but not the key the user chose to trust.
  await setFile("doc", files["valid-certificate.json"]);
  await setKeyId("someone-else");
  await runVerify();
  check("6 a signature from a key you did not choose to trust is refused", (await statusFor("Was it signed by the key")) === "Fail");

  // No trusted key at all: the verifier must refuse to proceed rather than trust the document.
  await setKeyId("issuer-ed25519-local");
  await clearFile("key-pem");
  await runVerify();
  check("7 no trusted key file: verification is refused with an explanation", /Enter the trusted key/.test(await statusText()));
  await setFile("key-pem", files["issuer-public.pem"]);

  // Merkle proof with manifest and parent pack.
  await setFile("doc", files["merkle-proof.json"]);
  await setFile("manifest", files["commitment-manifest.json"]);
  await setFile("parent", files["fixture-pack.json"]);
  await runVerify();
  check("8 Merkle proof verifies against the signed manifest and the pack", /all performed checks passed/.test(await resultText()) && (await statusFor("Do the shown fields reproduce")) === "Pass");
  await shot("03-merkle-proof-mobile-check");

  await setFile("doc", files["tampered-merkle-proof.json"]);
  await runVerify();
  check("9 tampered Merkle field value fails inclusion", (await statusFor("Do the shown fields reproduce")) === "Fail");

  // Local seal: offline commitment only; on-chain check is never passed.
  await setFile("doc", files["seal.json"]);
  await setFile("parent", files["valid-disclosure.json"]);
  await runVerify();
  const sealText = await resultText();
  check("10 seal: offline commitment passes and the on-chain check is 'Not checked'", (await statusFor("Does the document match the commitment")) === "Pass" && (await statusFor("Is it confirmed on the Zcash blockchain")) === "Not checked", "");
  check("11 seal result never says the seal is confirmed on-chain", !/confirmed on the blockchain: pass/i.test(sealText) && /not an on-chain seal|not a blockchain transaction/i.test(sealText));

  // ZCASH-015C: Evidence Seal receipt. Valid fixture receipt with its pack and opening; no trusted key is needed.
  await clearFile("key-pem");
  await setFile("doc", files["seal-receipt-fixture.json"]);
  await setFile("parent", files["fixture-pack.json"]);
  await setFile("manifest", files["seal-opening-fixture.json"]);
  await runVerify();
  const rcpText = await resultText();
  check("11a seal receipt: integrity, pack binding, commitment and memo pass without a trusted key, and authenticity is labelled UNVERIFIED", /internally consistent: authenticity not verified/.test(rcpText) && /UNVERIFIED/.test(rcpText) && (await statusFor("Does the recorded digest match")) === "Pass" && (await statusFor("Does it name the evidence pack")) === "Pass" && (await statusFor("Do the document and salt reproduce")) === "Pass" && (await statusFor("Does the recovered memo")) === "Pass", rcpText.replace(/\s+/g, " ").slice(0, 200));
  check("11b seal receipt: the page says what cannot be checked offline and never claims VERIFIED", /Not checked offline/.test(rcpText) && !/\bVERIFIED\b/.test(rcpText.replace(/OPERATOR_VERIFIED/g, "")));
  await shot("03-seal-receipt-valid-desktop");
  // Tampered fixture receipt: the recovered memo is changed, so the memo check fails.
  await setFile("doc", files["tampered-seal-receipt.json"]);
  await runVerify();
  check("11c tampered seal receipt: the memo check fails and the verdict says so", (await statusFor("Does the recovered memo")) === "Fail" && /one or more checks failed/.test(await resultText()));
  await shot("04-seal-receipt-tampered");

  // Missing companion: a Merkle proof without its manifest must be refused, not guessed.
  await setFile("key-pem", files["issuer-public.pem"]);
  await setKeyId("issuer-ed25519-local");
  await setFile("doc", files["merkle-proof.json"]);
  await clearFile("manifest");
  await runVerify();
  check("12 Merkle proof without its manifest is refused", /needs its commitment manifest/.test(await statusText()));

  // Unknown document type.
  await setFile("doc", files["issuer-public.pem"]);
  await runVerify();
  check("13 a file that is not a ZecEvidence document is refused", /not valid JSON|not a ZecEvidence document/.test(await statusText()));

  // Keyboard reachability and visible focus.
  const focusable = await evaluate(`(() => { const b = document.getElementById('verify'); b.focus(); return document.activeElement === b; })()`);
  check("14 the verify button is keyboard-focusable", focusable === true);

  // Mobile width.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await setFile("doc", files["valid-certificate.json"]);
  await setFile("parent", files["fixture-pack.json"]);
  await setFile("key-pem", files["issuer-public.pem"]);
  await setKeyId("issuer-ed25519-local");
  await runVerify();
  const overflow = await evaluate(`document.documentElement.scrollWidth > window.innerWidth + 1`);
  check("15 mobile width: no horizontal overflow", overflow === false);
  await shot("04-valid-certificate-mobile");
  await send("Emulation.clearDeviceMetricsOverride");

  // Network: every request the page made must be a local file or a data/blob URL.
  const external = requests.filter((u) => !/^(file:|data:|blob:)/.test(u));
  check("16 no network request leaves the local file (all requests were local)", external.length === 0, external.slice(0, 3).join(" "));
  check("17 no console errors or CSP violations", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
} catch (e) {
  check("browser run completed", false, e.message);
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  cleanup();
  process.exit(failed.length ? 1 : 0);
}
