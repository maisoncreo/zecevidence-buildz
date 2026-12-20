// UAT-019: section headings stay visible below the sticky top bar after in-page navigation, keyboard activation
// and state-changing actions (recording a human decision). Desktop 1280x900 and mobile 390x844, FIXTURE mode,
// temp database. No credentials, no wallet, no paid calls. Requires Google Chrome; SKIP with exit 0 if absent.
// Run: node test/e2e/anchor-offset-browser.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./harness-ports.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; anchor offset browser check not executed"); process.exit(0); }

const dir = mkdtempSync(join(tmpdir(), "zec-anchor-"));
const DB = join(dir, "anchor.sqlite");
const seed = spawn(process.execPath, [join(ROOT, "scripts", "seed-fixture.mjs"), "--db", DB], { stdio: "ignore" });
if ((await new Promise((r) => seed.on("exit", r))) !== 0) { console.log("FAIL  seed failed"); process.exit(1); }
const PORT = await freePort();
const DEVTOOLS = await freePort();
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(PORT), "--db", DB], { stdio: ["ignore", "pipe", "pipe"] });
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => { try { chrome.kill(); } catch {} try { server.kill(); } catch {} };
process.on("exit", cleanup);
const base = `http://127.0.0.1:${PORT}/api/v1`;
const api = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { "content-type": "application/json", "idempotency-key": `anchor-${Math.random().toString(36).slice(2, 12)}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};

try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await sleep(250); }
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${DEVTOOLS}/json/version`)).ok) break; } catch {} await sleep(250); }
  const reviewId = (await api("GET", "/reviews")).body.reviews.find((r) => r.repo === "example/strong-sample").id;
  const crit = (await api("GET", `/reviews/${reviewId}/criteria`)).body;
  check("setup: criteria confirmed through the API", (await api("POST", `/reviews/${reviewId}/criteria/confirm`, { confirmed_by: "Anchor Check", commitment: crit.snapshot.commitment_sha256 })).status === 201);

  const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nid = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const { resolve: rs, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : rs(msg.result); return; }
    if (msg.method === "Runtime.exceptionThrown") errors.push("uncaught exception");
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/status of 40[29]/.test(msg.params.entry.text)) errors.push(msg.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((rs, rj) => { const i = ++nid; pending.set(i, { resolve: rs, reject: rj }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const waitFor = async (expr, label, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(150); } throw new Error(`timed out: ${label}`); };
  await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");

  // Geometry: heading top must be below the bottom of the sticky top bar. At the very bottom of a short page the
  // browser cannot scroll further, so that case is reported separately rather than counted as an overlap.
  const measure = (key) => evaluate(`(() => {
    const sec = document.getElementById('sec-${key}');
    if (!sec) return { missing: true };
    const h = sec.querySelector('h2') || sec;
    const bar = document.querySelector('.topbar').getBoundingClientRect();
    const r = h.getBoundingClientRect();
    const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    return { top: Math.round(r.top), barBottom: Math.round(bar.bottom), inView: r.top >= bar.bottom - 1 && r.top < window.innerHeight, atBottom, text: h.innerText.slice(0, 40) };
  })()`);
  const verdict = (m) => m.missing ? "missing section" : (m.inView || m.atBottom ? "" : `heading top ${m.top}px is under the bar (bottom ${m.barBottom}px)`);

  const viewports = [["desktop 1280x900", 1280, 900, false], ["mobile 390x844", 390, 844, true]];
  for (const [vlabel, w, h, mobile] of viewports) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/#/review/${reviewId}` });
    await waitFor(`!!document.getElementById('sec-criteria')`, "review page");
    await sleep(400);

    // Sidebar targets, reached by pointer-equivalent activation of the link.
    const navKeys = await evaluate(`[...document.querySelectorAll('nav.steps a')].map(a => a.getAttribute('href').replace('#sec-', ''))`);
    check(`${vlabel}: sidebar lists the eight review sections`, navKeys.length === 8, navKeys.join(", "));
    for (const key of navKeys) {
      await evaluate(`document.querySelector('nav.steps a[href="#sec-${key}"]').click()`);
      await sleep(450);
      const m = await measure(key);
      const v = verdict(m);
      check(`${vlabel}: sidebar → ${key} heading visible below the top bar`, v === "", v || `"${m.text}" at ${m.top}px`);
    }

    // Keyboard activation (Enter on a focused sidebar link) to the decision section.
    await evaluate(`document.querySelector('nav.steps a[href="#sec-decision"]').focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await sleep(450);
    const kb = await measure("decision");
    check(`${vlabel}: keyboard Enter on "Human decision" shows its heading below the bar`, verdict(kb) === "", verdict(kb) || `top ${kb.top}px`);
    const focusVisible = await evaluate(`(() => { const a = document.activeElement; return !!a && a.getAttribute('href') === '#sec-decision' && a.matches(':focus-visible'); })()`);
    check(`${vlabel}: keyboard focus stays on the activated link with a visible focus indicator`, focusVisible === true, `active=${await evaluate('document.activeElement?.outerHTML?.slice(0,90)')}`);

    // State-changing action from the decision section: record an accepted decision (the FIXTURE checks are PASS).
    await evaluate(`document.querySelector('nav.steps a[href="#sec-decision"]').click()`);
    await sleep(450);
    const before = await measure("decision");
    check(`${vlabel}: before the decision, the heading is visible`, verdict(before) === "", verdict(before));
    await evaluate(`(() => { const r = document.querySelector('input[name=outcome][value=accepted]'); if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); } const n = document.getElementById('reviewer'); if (n) { n.value = 'Anchor Check'; n.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
    await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Record decision').click()`);
    await waitFor(`!!document.querySelector('#sec-decision') && document.getElementById('sec-decision').innerText.includes('Latest decision')`, "decision recorded and shown", 10000);
    await sleep(500);
    const after = await measure("decision");
    check(`${vlabel}: after recording the decision, the heading is visible below the bar`, verdict(after) === "", verdict(after) || `top ${after.top}px`);
    check(`${vlabel}: the scroll position is at the decision section after the refresh`, after.inView || after.atBottom);

    // Action from another section: evidence checks re-run (state change) while the view is anchored to Evidence.
    await evaluate(`document.querySelector('nav.steps a[href="#sec-evidence"]').click()`);
    await sleep(450);
    await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith('Run checks'))?.click()`);
    await sleep(900);
    const ev = await measure("evidence");
    check(`${vlabel}: after running checks, the Evidence heading is visible below the bar`, verdict(ev) === "", verdict(ev) || `top ${ev.top}px`);

  }

  check("no uncaught exceptions or console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  ws.close();
} catch (err) {
  check("anchor offset check completed", false, err.message);
} finally {
  const passed = results.filter((x) => x.ok).length;
  console.log(`\nanchor offset check: ${passed}/${results.length} checks passed.`);
  cleanup();
  process.exitCode = passed === results.length ? 0 : 1;
}
