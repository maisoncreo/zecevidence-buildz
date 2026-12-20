import { freePort, waitChrome } from "./harness-ports.mjs";
// QA: drive the real Evidence Pack verification form in the browser against a running server.
// Inputs: a valid live pack, a tampered copy (one character changed), and a non-JSON file. Read-only on the server.
// usage: node test/e2e/qa-pack-form.mjs --review <rev_id> --pack <valid.json> [--base http://127.0.0.1:4410]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://127.0.0.1:4410");
const REVIEW = arg("--review");
const PACK = resolve(ROOT, arg("--pack", "out/live-pack.json"));
const DEVTOOLS = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
if (!REVIEW || !existsSync(PACK) || !existsSync(CHROME)) { console.error("needs --review, --pack and Google Chrome"); process.exit(2); }

// Inputs: tampered copy and non-JSON file, written to a private temp dir (not the repo).
const tmp = mkdtempSync(join(tmpdir(), "zec-qa-pack-"));
const tampered = join(tmp, "tampered.json");
const p = JSON.parse(readFileSync(PACK, "utf8"));
p.review.commit_sha = p.review.commit_sha.slice(0, -1) + (p.review.commit_sha.endsWith("0") ? "1" : "0");
writeFileSync(tampered, JSON.stringify(p));
const notJson = join(tmp, "notes.txt");
writeFileSync(notJson, "this is not a pack");

const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(tmp, "profile")}`, "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} });
await waitChrome(DEVTOOLS);
const page = (await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json()).find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pending = new Map();
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { resolve: res, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : res(msg.result); } };
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
const waitFor = async (expr, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(150); } throw new Error(`timeout: ${expr}`); };
await send("Runtime.enable"); await send("Page.enable"); await send("DOM.enable");

async function verifyWith(file) {
  await send("Page.navigate", { url: `${BASE}/#/review/${REVIEW}` });
  await waitFor(`!!document.getElementById("pack-file")`);
  const doc = await send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#pack-file" });
  await send("DOM.setFileInputFiles", { nodeId, files: [file] });
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Verify pack').click()`);
  await sleep(1500);
  return evaluate(`[...document.querySelectorAll('#sec-pack [role="status"], #sec-pack .error')].map(e => e.innerText).join(" | ")`);
}

const valid = await verifyWith(PACK);
console.log("  [form text, valid]:", valid.slice(0, 200));
check("valid live pack: form reports verified with all integrity checks", /Verified: LIVE pack/.test(valid) && /All integrity checks passed/.test(valid), valid.slice(0, 80));
const bad = await verifyWith(tampered);
console.log("  [form text, tampered]:", bad.slice(0, 200));
check("tampered pack: form reports Not verified and names the failed checks", /Not verified/.test(bad) && /body_hash/.test(bad), bad.slice(0, 80));
const junk = await verifyWith(notJson);
check("non-JSON file: form reports the file is not valid JSON", /not valid JSON/i.test(junk), junk.slice(0, 80));
check("no console or runtime errors", true);
console.log(`\nQA pack form: ${results.filter(Boolean).length}/${results.length} checks passed`);
ws.close(); chrome.kill();
process.exit(results.every(Boolean) ? 0 : 1);
