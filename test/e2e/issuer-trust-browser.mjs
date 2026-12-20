// ZCASH-021 / UAT-023: the standalone verifier opened from the local filesystem, checking FRESHLY GENERATED documents
// with the correct and incorrect trusted keys. The documents come from the product workflow in a temporary FIXTURE
// environment; the verifier is the built docs/verifier file, copied into a folder of its own. No server is used
// by the verifier, and no request to the network is expected. Requires Google Chrome; SKIP with exit 0 if absent.
// Run: node test/e2e/issuer-trust-browser.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, copyFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { freePort } from "./harness-ports.mjs";
import { freshEnvironment, generateArtifacts, writeArtifacts } from "../support/trust-artifacts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "issuer-trust");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; issuer trust browser check not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });

// Fresh documents from the product workflow (own temporary key directory and database).
const env = freshEnvironment("browser");
const A = await generateArtifacts(env, { repo: "example/strong-sample" });
const dir = mkdtempSync(join(tmpdir(), "zec-issuer-"));
const docs = join(dir, "documents");
writeArtifacts(docs, A);
const tampered = JSON.parse(readFileSync(join(docs, "merkle-proof.json"), "utf8"));
tampered.leaves.find((l) => l.id === "review/repo").value = "example/other-repo";
writeFileSync(join(docs, "merkle-proof-tampered.json"), JSON.stringify(tampered, null, 2));
const html = join(dir, "zecevidence-verifier.html");
copyFileSync(join(ROOT, "docs", "verifier", "zecevidence-verifier.html"), html);
const STATIC_ISSUER = join(ROOT, "docs", "examples", "issuer-public.pem");
const issuerPemPath = join(docs, "issuer-public.pem");
const packPemPath = join(docs, "pack-public.pem");
const expectedFingerprint = createHash("sha256").update(A.issuer.public_key_pem, "utf8").digest("hex");
check("0 fresh documents generated through the product workflow", A.steps.decision === 201 && A.steps.certificate === 201 && A.steps.merkle === 201, JSON.stringify(A.steps));

const DEVTOOLS = await freePort();
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", "--window-size=1280,1000", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} };
process.on("exit", cleanup);

async function waitHttp(url, tries = 80) { for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return; } catch {} await sleep(250); } throw new Error(`timeout ${url}`); }

try {
  await waitHttp(`http://127.0.0.1:${DEVTOOLS}/json/version`);
  const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const requests = []; const errors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const { resolve: res, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : res(msg.result); return; }
    if (msg.method === "Network.requestWillBeSent") requests.push(msg.params.request.url);
    if (msg.method === "Runtime.exceptionThrown") errors.push("uncaught exception");
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") errors.push(msg.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const waitFor = async (expr, label, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(120); } throw new Error(`timed out: ${label}`); };
  await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable"); await send("Network.enable");
  const setFile = async (inputId, file) => {
    const doc = await send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: `#${inputId}` });
    if (!file) { await evaluate(`document.getElementById('${inputId}').value = ''`); return; }
    await send("DOM.setFileInputFiles", { nodeId, files: [file] });
  };
  const setKeyId = (v) => evaluate(`document.getElementById('key-id').value = ${JSON.stringify(v)}; true`);
  const runVerify = async () => { await evaluate(`document.getElementById('status').textContent = ''`); await evaluate(`document.getElementById('verify').click()`); await waitFor(`document.getElementById('status').textContent.trim() !== ''`, "status"); await sleep(400); };
  const resultText = () => evaluate(`document.getElementById('result').innerText`);
  const statusFor = (question) => evaluate(`(() => { const row = [...document.querySelectorAll('#result tbody tr')].find(r => r.cells[0].textContent.startsWith(${JSON.stringify(question)})); return row ? row.cells[1].textContent.trim() : null; })()`);
  const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };
  const fingerprintText = () => evaluate(`document.getElementById('key-fingerprint').textContent`);
  const waitFingerprint = (needle) => waitFor(`document.getElementById('key-fingerprint').textContent.includes(${JSON.stringify(needle)})`, `fingerprint ${needle.slice(0, 8)}`);

  await send("Page.navigate", { url: pathToFileURL(html).href });
  await waitFor(`!!document.getElementById('verify')`, "verifier page");
  await sleep(300);

  // 1. Certificate with the active issuer key, the Key ID it publishes, and its pack.
  await setFile("key-pem", issuerPemPath); await waitFingerprint(expectedFingerprint);
  check("1 the verifier shows the SHA-256 fingerprint of the chosen key file", (await fingerprintText()).includes(expectedFingerprint), expectedFingerprint.slice(0, 16) + "…");
  await setFile("doc", join(docs, "certificate.json")); await setFile("parent", join(docs, "evidence-pack.json"));
  await setKeyId(A.issuer.key_id); await runVerify();
  check("2 fresh certificate, correct issuer key and Key ID: all performed checks pass", /all performed checks passed/.test(await resultText()), await evaluate(`document.getElementById('status').textContent`));
  check("3 fresh certificate: signature and issuer trust are each Pass", (await statusFor("Is the signature valid")) === "Pass" && (await statusFor("Was it signed by the key")) === "Pass");
  const certText = await resultText();
  check("4 fresh certificate states FIXTURE provenance from its signed body", /FIXTURE/.test(certText), certText.match(/FIXTURE[^\n]{0,60}/)?.[0] ?? "");
  await shot("01-certificate-correct-key");

  // 5. Same document, the static demonstration key: refused.
  await setFile("key-pem", STATIC_ISSUER); await waitFingerprint("DEMONSTRATION");
  check("5 the static demonstration key is labelled as such", /DEMONSTRATION issuer key/.test(await fingerprintText()));
  await runVerify();
  check("6 fresh certificate against the static demonstration key: signature and trust Fail", (await statusFor("Is the signature valid")) === "Fail" && (await statusFor("Was it signed by the key")) === "Fail" && !/all performed checks passed/.test(await resultText()));
  await shot("02-certificate-demo-key-refused");

  // 7. Correct key file, wrong Key ID: refused.
  await setFile("key-pem", issuerPemPath); await waitFingerprint(expectedFingerprint);
  await setKeyId("demo-ed25519-local"); await runVerify();
  check("7 correct key file with a wrong Key ID: issuer trust Fails", (await statusFor("Was it signed by the key")) === "Fail");

  // 8. Merkle proof with the correct manifest and pack: passes.
  await setKeyId(A.issuer.key_id);
  await setFile("doc", join(docs, "merkle-proof.json")); await setFile("parent", join(docs, "evidence-pack.json")); await setFile("manifest", join(docs, "commitment-manifest.json"));
  await runVerify();
  check("8 fresh Merkle proof with its manifest and pack: all performed checks pass", /all performed checks passed/.test(await resultText()), await evaluate(`document.getElementById('status').textContent`));
  await shot("03-merkle-proof-correct");

  // 9. Modified disclosed value in the proof: inclusion fails.
  await setFile("doc", join(docs, "merkle-proof-tampered.json"));
  await runVerify();
  check("9 Merkle proof with a modified disclosed value: the inclusion check fails", /one or more checks failed/.test(await resultText()));
  await shot("04-merkle-proof-tampered");

  // 10. Disclosure document, correct key.
  await setFile("manifest", null);
  await setFile("doc", join(docs, "disclosure.json")); await setFile("parent", join(docs, "evidence-pack.json"));
  await runVerify();
  check("10 fresh selective disclosure with the correct key: all performed checks pass", /all performed checks passed/.test(await resultText()), await evaluate(`document.getElementById('status').textContent`));

  // 11. Network: nothing may be requested over http(s) during the run.
  const remote = requests.filter((u) => /^https?:/i.test(u));
  check("11 no http(s) request was made by the standalone verifier", remote.length === 0, remote.slice(0, 3).join(", "));
  check("12 no uncaught exception or console error", errors.length === 0, errors.slice(0, 2).join(" | "));
  ws.close();
} catch (err) {
  check("issuer trust browser check completed", false, err.message);
} finally {
  const passed = results.filter((x) => x.ok).length;
  console.log(`\nissuer trust browser check: ${passed}/${results.length} checks passed.`);
  cleanup();
  process.exitCode = passed === results.length ? 0 : 1;
}
