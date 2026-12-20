// ZCASH-019C: Merkle field selection on a mobile viewport (FIXTURE mode, temp DB, no credentials, no paid calls).
// Drives the real UI at 390 px: select a field from the labelled list, download its proof, and check the
// result with the server's verifier. Checks that the list shows identifiers and labels only (no salts or values).
// Run: node test/e2e/merkle-mobile-browser.mjs   (requires Google Chrome; SKIP with exit 0 if absent)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, waitChrome } from "./harness-ports.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "merkle-mobile");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; mobile Merkle check not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const PORT = await freePort();
const DEVTOOLS = await freePort();
const dir = mkdtempSync(join(tmpdir(), "zec-merkle-m-"));
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(PORT), "--db", join(dir, "m.sqlite")], { stdio: ["ignore", "pipe", "pipe"] });
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} try { server.kill(); } catch {} };
process.on("exit", cleanup);
const base = `http://127.0.0.1:${PORT}/api/v1`;
async function waitHttp(url, tries = 80) { for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return; } catch {} await sleep(250); } throw new Error(`timeout ${url}`); }
const api = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };

try {
  await waitHttp(`${base}/health`);
  await waitHttp(`http://127.0.0.1:${DEVTOOLS}/json/version`);
  // Set up a signed pack and commitment through the API (same steps a reviewer takes), so the UI has fields to show.
  const SHA = "1".repeat(40);
  const r = await api("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const id = r.body.id;
  await api("POST", `/reviews/${id}/evidence`);
  await api("POST", `/reviews/${id}/checks`);
  await api("POST", `/reviews/${id}/decision`, { outcome: "accepted", reviewer: "Mobile Check", justification: "Synthetic fixture for the mobile Merkle check" });
  const pk = await api("POST", `/reviews/${id}/pack`);
  const mk = await api("POST", `/reviews/${id}/merkle`);
  check("setup: fixture review has a signed pack and a field commitment", pk.status === 201 && mk.status === 201);

  const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nid = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && pending.has(msg.id)) { const { resolve: rs, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : rs(msg.result); return; }
    if (msg.method === "Runtime.exceptionThrown") errors.push("exception"); if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") errors.push(msg.params.entry.text); };
  const send = (method, params = {}) => new Promise((rs, rj) => { const i = ++nid; pending.set(i, { resolve: rs, reject: rj }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const waitFor = async (expr, label, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(150); } throw new Error(`timed out: ${label}`); };
  await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/review/${id}` });
  await waitFor(`!!document.querySelector('.field-group input[data-field-id]')`, "labelled Merkle field list");
  const listed = await evaluate(`[...document.querySelectorAll('input[data-field-id]')].map(e => e.dataset.fieldId)`);
  check("the field list is rendered on mobile with exact identifiers", listed.includes("review/repo") && listed.length > 5, `${listed.length} fields`);
  const dom = await evaluate(`(() => { const f = document.querySelector('.field-group').closest('fieldset'); return f ? f.innerText : ''; })()`);
  check("the list shows labels and identifiers only: no salt, hash or value", !/salt|sha-?256|hash|"value"/i.test(dom));
  await evaluate(`document.querySelector('input[data-field-id="review/repo"]').scrollIntoView({block:'center'})`);
  await evaluate(`document.querySelector('input[data-field-id="review/repo"]').click()`);
  await waitFor(`document.getElementById('merkle-summary').innerText.includes('1 field')`, "selection summary");
  const summary = await evaluate(`document.getElementById('merkle-summary').innerText`);
  check("the summary states what will be disclosed before the proof is made", /values and salts of 1 field/.test(summary) && /Values of all other fields stay out/.test(summary), summary.slice(0, 120));
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith('Download proof for the selected fields')).click()`);
  await waitFor(`document.body.innerText.includes('Proof for 1 field')`, "proof status");
  check("a proof is generated for the selected field from the mobile UI", true);
  // Verify the same selection with the server verifier, the same path the verifier uses.
  const proof = await api("POST", `/reviews/${id}/merkle/proof`, { field_ids: ["review/repo"] });
  const manifest = (await api("GET", `/reviews/${id}/merkle`)).body.manifest;
  const pack = (await api("GET", `/reviews/${id}/pack`)).body;
  const v = await api("POST", "/verify/merkle", { bundle: proof.body.bundle, manifest, parent_pack: pack });
  check("the proof for the selected field verifies against the signed manifest", v.body && v.body.ok === true);
  const tampered = JSON.parse(JSON.stringify(proof.body.bundle)); if (tampered.leaves?.[0]) tampered.leaves[0].value = "changed";
  const bad = await api("POST", "/verify/merkle", { bundle: tampered, manifest, parent_pack: pack });
  check("a changed disclosed value fails verification", bad.body && bad.body.ok === false);
  const overflow = await evaluate(`document.documentElement.scrollWidth > window.innerWidth + 1`);
  check("no horizontal page overflow at 390 px", overflow === false);
  const shot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(SHOTS, "merkle-selection-390.png"), Buffer.from(shot.data, "base64"));
  check("no console errors or exceptions", errors.length === 0, errors.slice(0, 2).join(" | "));
  ws.close();
} catch (err) {
  check("mobile Merkle check completed", false, err.message);
} finally {
  const passed = results.filter((x) => x.ok).length;
  console.log(`\nmobile Merkle check: ${passed}/${results.length} checks passed. Screenshots: out/merkle-mobile/`);
  cleanup();
  process.exitCode = passed === results.length ? 0 : 1;
}
