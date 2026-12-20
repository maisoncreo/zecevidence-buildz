// Static UI checks: no injection APIs, no inline styles (CSP), no external resources, banners for both modes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "web");
const js = readFileSync(join(WEB, "app.js"), "utf8");
const html = readFileSync(join(WEB, "index.html"), "utf8");
const css = readFileSync(join(WEB, "app.css"), "utf8");

test("U1 app.js parses", () => {
  const r = spawnSync(process.execPath, ["--check", join(WEB, "app.js")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});
test("U2 no HTML injection or code evaluation APIs in the UI", () => {
  for (const bad of [/\.innerHTML\s*=/, /insertAdjacentHTML/, /document\.write/, /\beval\(/, /new Function\(/, /outerHTML\s*=/]) {
    assert.ok(!bad.test(js), `forbidden: ${bad}`);
  }
});
test("U3 no inline style attributes or style props in the UI (CSP style-src 'self')", () => {
  assert.ok(!/\bstyle:\s*"/.test(js), "inline style prop found");
  assert.ok(!/<[a-z]+[^>]* style=/.test(html), "inline style in HTML");
});
test("U4 no external resources: no http(s) URLs in the shell, stylesheet or script", () => {
  assert.ok(!/https?:\/\//.test(html.replace(/<!--[\s\S]*?-->/g, "")), "external URL in index.html");
  assert.ok(!/@import|https?:\/\//.test(css), "external URL or @import in CSS");
  assert.ok(!/fetch\(\s*["'`]https?:/.test(js), "UI fetches an external URL");
});
test("U5 links in the UI that open external content use rel=noopener", () => {
  const external = js.match(/target: "_blank"[^}]*/g) ?? [];
  for (const e of external) assert.ok(e.includes("noopener"), e);
});
test("U6 both mode banners exist, so LIVE and FIXTURE are always distinguishable", () => {
  assert.ok(js.includes("FIXTURE mode."));
  assert.ok(js.includes("LIVE mode."));
  assert.ok(js.includes("FIXTURE") && js.includes("LIVE"));
});
test("U7 the AI section states it is interpretation, not evidence or an audit", () => {
  assert.ok(js.includes("Interpretation layer"));
  assert.ok(js.includes("not a formal security audit"));
});
test("U8 the shell has a skip link, a labelled main nav and a live region for status", () => {
  assert.ok(html.includes('class="skip"'));
  assert.ok(html.includes('aria-label="Main"'));
  assert.ok(html.includes('aria-live="polite"'));
});
test("U9 the stylesheet is responsive (mobile breakpoints present)", () => {
  assert.ok(/@media \(max-width: 640px\)/.test(css));
  assert.ok(/@media \(max-width: 860px\)/.test(css));
});
test("U10 every button handler captures the event target before awaiting", () => {
  const handlers = js.match(/onclick: async \(e\) => \{\n\s*const btn = e\.currentTarget/g) ?? [];
  const asyncHandlers = js.match(/onclick: async \(e\) => \{/g) ?? [];
  assert.equal(handlers.length, asyncHandlers.length);
});
