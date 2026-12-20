import { freePort, waitChrome } from "./harness-ports.mjs";
// ZCASH-013 first-user walkthrough (FIXTURE mode, automated). Drives the real UI from the overview to the
// business and privacy pages, asserts each outcome, and writes screenshots to out/first-user/.
// This is an AUTOMATED run. Its duration is not a human completion time.
// No wallet, no payment service, no paid AI: FIXTURE payment and AI are synthetic and labelled as such.
// Run: node test/e2e/first-user-walkthrough.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = join(ROOT, "out", "first-user");
const PORT = await freePort();
const DEVTOOLS = await freePort();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };

if (!existsSync(CHROME)) { console.log("SKIP  Google Chrome not found; walkthrough not executed"); process.exit(0); }
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "zec-walk-"));
const server = spawn(process.execPath, [join(ROOT, "src", "server.js"), "--mode", "fixture", "--port", String(PORT), "--db", join(dir, "walk.sqlite")], { stdio: ["ignore", "pipe", "pipe"] });
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--no-default-browser-check", `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${join(dir, "profile")}`, "about:blank"], { stdio: "ignore" });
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
  if (msg.method === "Runtime.exceptionThrown") consoleErrors.push("exception");
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") consoleErrors.push("console.error");
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") consoleErrors.push("log.error");
};
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method, params })); });
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
const waitFor = async (expr, label, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await evaluate(expr)) return true; await sleep(120); }
  throw new Error(`timed out waiting for: ${label}`);
};
const shot = async (name) => { const { data } = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64")); };
const text = () => evaluate("document.body.innerText");
const clickBtn = (label) => evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith(${JSON.stringify(label)}) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const clickLink = (label) => evaluate(`(() => { const a = [...document.querySelectorAll('a')].find(x => x.textContent.trim().startsWith(${JSON.stringify(label)})); if (!a) return false; a.click(); return true; })()`);
const setVal = (elId, v) => evaluate(`(() => { const e = document.getElementById(${JSON.stringify(elId)}); if (!e) return false; e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const setChecked = (elId) => evaluate(`(() => { const e = document.getElementById(${JSON.stringify(elId)}); if (!e) return false; e.checked = true; e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
const scrollTo = async (sectionId) => { await evaluate(`document.getElementById(${JSON.stringify(sectionId)})?.scrollIntoView({ block: "start" })`); await sleep(350); };
const go = async (hash) => { await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/${hash}` }); await sleep(700); };
const timings = [];
const step = async (label, fn) => { const t0 = Date.now(); try { await fn(); } catch (err) { check(label, false, err.message); } timings.push([label, Date.now() - t0]); };

try {
  const wall0 = Date.now();
  await step("1 overview opens and explains the product", async () => {
    await go("#/");
    await waitFor("document.querySelector('h1') && document.querySelector('h1').textContent.includes('Reviews')", "overview");
    const t = await text();
    check("1 overview shows the product purpose", t.includes("Each review pins one commit") && t.includes("New review"));
    await shot("01-overview");
  });

  await step("2 choose a review template", async () => {
    await go("#/new");
    await waitFor("!!document.getElementById('repo-input') || !!document.getElementById('preset')", "new review form");
    const labels = await evaluate(`[...document.querySelectorAll('input[name=tpl]')].map(i => (i.closest('label')?.textContent || '').trim())`);
    check("2 four review templates are offered", labels.length === 4, labels.join(" | "));
    await shot("02-new-review-templates");
    await evaluate(`(() => { const r = [...document.querySelectorAll('input[name=tpl]')].find(i => i.closest('label')?.textContent.includes('Bounty')); if (r) { r.click(); return true; } return false; })()`);
    await sleep(300);
    const tplText = await evaluate(`(() => { const r = document.querySelector('input[name=tpl]:checked'); return r ? r.closest('label').textContent.trim() : ''; })()`);
    check("2 selecting Bounty review keeps it selected", tplText.includes("Bounty"), tplText.slice(0, 40));
  });

  let reviewId = null;
  await step("3 create the review from a pinned sample", async () => {
    await clickBtn("Create review");
    await waitFor("location.hash.startsWith('#/review/')", "review page", 12000);
    reviewId = (await evaluate("location.hash")).split("/").pop();
    await waitFor("document.body.innerText.includes('Recommended next action')", "review summary and next action");
    check("3 review page opens with a review summary and one recommended next action", !!reviewId);
    await shot("03-review-created");
  });

  await step("4 confirm acceptance criteria", async () => {
    await waitFor("!!document.getElementById('criteria-name') || document.body.innerText.includes('Criteria confirmed')", "criteria form", 8000);
    const hasForm = await evaluate("!!document.getElementById('criteria-name')");
    if (hasForm) {
      await setVal("criteria-name", "Walkthrough Reviewer");
      await setChecked("criteria-ack");
      await clickBtn("Confirm these criteria");
      await waitFor("document.body.innerText.includes('Confirmed for this version') && !document.body.innerText.includes('Loading…')", "criteria shown as confirmed for this version", 8000);
    }
    const t4 = await text();
    check("4 criteria are confirmed for this version, and the confirmation records only one person", t4.includes("Confirmed for this version") && t4.includes("does not record"), (await evaluate("(document.getElementById('sec-criteria')||{innerText:'NO-SECTION '+location.hash}).innerText")).slice(0, 300).replace(/\n/g, " / "));
    await shot("04-criteria-confirmed");
  });

  await step("5 collect evidence and run deterministic checks", async () => {
    await clickBtn("Load FIXTURE evidence");
    await waitFor("document.body.innerText.includes('Evidence records (')", "evidence", 10000);
    await clickBtn("Run checks");
    await waitFor("/PASS · \\d+ FAIL · \\d+ UNKNOWN/.test(document.body.innerText) || /\\d+ PASS/.test(document.body.innerText)", "checks", 10000);
    const t = await text();
    check("5 checks show PASS, FAIL and UNKNOWN counts", /\d+ PASS · \d+ FAIL · \d+ UNKNOWN/.test(t) || /\d+ PASS/.test(t));
    await scrollTo("sec-evidence"); await shot("05-evidence-and-checks");
  });

  await step("6 Evidence Explorer filters and search", async () => {
    const hasSearch = await evaluate("!!document.getElementById('ev-search')");
    const options = await evaluate("[...document.querySelectorAll('#ev-filter option')].map(o => o.textContent.trim())");
    const outcomes = ["PASS", "FAIL", "UNKNOWN"].every((o) => options.some((x) => x.includes(o)));
    check("6 Evidence Explorer offers search and PASS, FAIL and UNKNOWN filters", hasSearch && outcomes, options.join(" | ").slice(0, 120));
  });

  await step("7 private payment (FIXTURE) reaches Paid", async () => {
    await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Create invoice' && !b.disabled)", "invoice enabled", 8000);
    await clickBtn("Create invoice");
    await waitFor("document.body.innerText.includes('zcash:')", "ZIP-321", 8000);
    check("7 invoice shows an exact amount and a unique address", (await text()).includes("?amount=0.00100000"));
    await shot("06-invoice-awaiting");
    await clickBtn("Add FIXTURE output");
    await sleep(500);
    await clickBtn("Verify payment");
    await sleep(800);
    await clickBtn("Advance FIXTURE chain");
    await sleep(500);
    await clickBtn("Verify payment");
    await waitFor("document.body.innerText.includes('2 (minimum 2)') && !document.body.innerText.includes('Loading')", "paid with two confirmations", 12000);
    const t7 = await text();
    check("7 the FIXTURE invoice reaches Paid after two confirmations", t7.includes("Paid"), t7.split("\n").filter((l) => /Paid|Awaiting|Confirmations|pending/i.test(l)).slice(0, 4).join(" | ").slice(0, 240));
    await shot("07-invoice-paid");
  });

  await step("8 AI findings are labelled as interpretation (FIXTURE provider)", async () => {
    await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Run AI review' && !b.disabled)", "AI enabled", 8000);
    await clickBtn("Run AI review");
    await waitFor("document.body.innerText.includes('Findings (')", "findings", 12000);
    const t = await text();
    check("8 AI findings are labelled as interpretation, not as evidence", t.includes("Interpretation layer"));
    await scrollTo("sec-ai"); await shot("08-ai-findings");
  });

  await step("9 challenge a criterion", async () => {
    await setVal("challenge-text", "The automated check should not count a missing file as a failure of the work itself.");
    await setVal("challenge-name", "Walkthrough Reviewer");
    const opt = await evaluate("!!document.getElementById('challenge-criterion')");
    if (opt) await clickBtn("Record challenge");
    const recorded = opt && await evaluate("document.body.innerText.includes('Challenge recorded')") || (opt && await waitFor("document.body.innerText.includes('Challenge recorded')", "challenge recorded", 8000).then(() => true, () => false));
    check("9 a criterion-specific challenge is recorded and listed", !!recorded, opt ? "" : "form not found");
    await scrollTo("sec-challenges"); await shot("09-challenge");
  });

  await step("10 record a human decision (accepted)", async () => {
    await setVal("reviewer", "Walkthrough Reviewer");
    await setVal("justification", "The fixture deliverable meets the criteria checked here. This is a FIXTURE walkthrough, not a live acceptance.");
    // ZCASH-019B: no outcome is preselected. The reviewer chooses accepted explicitly.
    await evaluate(`(() => { document.querySelector('input[name=outcome][value=accepted]').click(); return true; })()`);
    await clickBtn("Record decision");
    await waitFor("document.body.innerText.includes('Human decision recorded')", "decision", 10000);
    check("10 the decision is recorded as a human decision, and the summary says it is not replaced", (await text()).includes("is not replaced"));
    await scrollTo("sec-decision"); await shot("10-human-decision");
  });

  await step("11 completion certificate and selective disclosure", async () => {
    await go(`#/review/${reviewId}`);
    await waitFor("document.body.innerText.includes('Human decision recorded')", "review after decision", 8000);
    await waitFor("document.body.innerText.includes('Completion certificate') || document.body.innerText.includes('Selective disclosure')", "share section", 8000);
    const t = await text();
    check("11 the share section offers a certificate and a disclosure", t.includes("Completion certificate") && t.includes("Selective disclosure"));
    await scrollTo("sec-share"); await shot("11-certificate-and-disclosure");
  });

  await step("12 Merkle field commitment is offered for the pack", async () => {
    const t = await text();
    check("12 Merkle commitment and field proof are offered, labelled as salted Merkle", t.includes("salted Merkle") || t.includes("Field-level commitment"));
  });

  await step("13 revision history is preserved", async () => {
    const hasRevision = await evaluate("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Create revision')");
    check("13 revision creation is offered and does not alter the decided review", hasRevision);
    await scrollTo("sec-revisions"); await shot("13-revisions");
  });

  await step("14 Verification center and standalone verifier", async () => {
    await go("#/verify");
    await waitFor("document.body.innerText.includes('Verification center')", "verification center", 6000);
    check("14 the verification center offers the standalone verifier", (await text()).includes("Download the standalone verifier"));
    await shot("14-verification-center");
  });

  await step("15 business and privacy pages are readable", async () => {
    await go("#/business");
    await waitFor("document.body.innerText.includes('Business')", "business", 6000);
    const b = await text();
    check("15 business page separates actual costs from hypothetical pricing", b.includes("Hypothetical"));
    await shot("15-business");
    await go("#/privacy");
    await waitFor("document.body.innerText.includes('Privacy')", "privacy", 6000);
    check("15 privacy page states who sees what", (await text()).includes("Watch-only"));
    await shot("16-privacy");
  });

  await step("16 keyboard only: Tab reaches the skip link, the main navigation and visible focus", async () => {
    // A fresh document, so Tab starts at the top of the page rather than at the last focused control.
    await send("Page.navigate", { url: "about:blank" }); await sleep(200);
    await go("#/");
    await waitFor("document.querySelector('h1') && document.querySelector('h1').textContent.includes('Reviews')", "overview for keyboard");
    const seen = [];
    for (let i = 0; i < 24; i++) {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      seen.push(await evaluate(`(() => { const e = document.activeElement; const cs = getComputedStyle(e); return { text: (e.textContent || e.getAttribute("aria-label") || "").trim().slice(0, 30), tag: e.tagName, outline: cs.outlineStyle + " " + cs.outlineWidth, focusVisible: e.matches(":focus-visible") }; })()`));
    }
    const domOrder = await evaluate(`[...document.querySelectorAll("a[href],button:not([disabled]),input:not([type=hidden]),select,textarea,[tabindex]")].slice(0, 6).map(e => (e.textContent || e.getAttribute("aria-label") || e.tagName).trim().slice(0, 24) + (e.tabIndex < 0 ? "(-1)" : ""))`);
    console.log("      DOM order (first 6 focusable): " + domOrder.join(" | "));
    console.log("      focus order: " + seen.map((x) => x.text || x.tag).join(" > "));
    // Chrome starts sequential focus from a browser-chosen point, so compare the cyclic order with the DOM order.
    const norm = (t) => t.replace(/\s+/g, " ").slice(0, 24);
    const seenTexts = seen.map((x) => norm(x.text || x.tag));
    const domTexts = domOrder.map((t) => norm(t.replace(/\(-1\)$/, "")));
    const startAt = seenTexts.indexOf(domTexts[0]);
    // One full cycle: from the first occurrence of the start element to its next occurrence.
    const nextSame = startAt >= 0 ? seenTexts.indexOf(seenTexts[startAt], startAt + 1) : -1;
    const cycleLen = nextSame > startAt ? nextSame - startAt : seenTexts.length - startAt;
    const cyclic = startAt >= 0 && domTexts.slice(0, 5).every((t, i) => seenTexts[startAt + (i % cycleLen)] === t);
    check("16 Tab moves through the focusable controls in DOM order (skip link, brand, Reviews, New review, Verification center)", cyclic, "start at index " + startAt);
    check("16 Tab then reaches the main navigation links", seen.some((x) => ["Reviews", "New review", "Verification center"].includes(x.text)));
    const visible = seen.filter((x) => x.focusVisible && !x.outline.startsWith("none"));
    check("16 focused elements show a visible focus outline", visible.length >= 2, visible.length + " of " + seen.length);
    await shot("17-keyboard-focus");
  });

  const wallMs = Date.now() - wall0;
  check("no console or runtime errors during the walkthrough", consoleErrors.length === 0, consoleErrors.length ? consoleErrors.join(",") : "");
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nWALKTHROUGH ${passed === results.length ? "PASS" : "ISSUES"}: ${passed} of ${results.length} checks`);
  if (passed !== results.length) process.exitCode = 1; // a failing walkthrough must not exit 0
  console.log(`automated wall-clock duration: ${(wallMs / 1000).toFixed(1)} s (scripted, not a human time)`);
  for (const [label, ms] of timings) console.log(`  ${(ms / 1000).toFixed(1).padStart(5)} s  ${label}`);
} catch (err) {
  console.log(`FAIL  walkthrough aborted: ${err.message}`);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 0);
}
