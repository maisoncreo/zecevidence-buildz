// ZCASH-010 QA regressions: defects found by independent review, each with a test that failed before the fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runChecks } from "../src/validation/engine.js";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const run = (id, name, conclusion, status = "completed") => ({
  id, kind: "check_status", excerpt: JSON.stringify({ name, status, conclusion, url: null }), path: null,
});
const crit = (name) => ({ items: [{ id: "Z9", title: "ci", check: { type: "check_status_success", name } }] });

test("QA-1 a truncated check-run list never yields PASS (was PASS on the first page of runs)", () => {
  const evidence = [run("ev1", "Build", "success"), run("ev2", "Build", "success"), run("ev_t", "__truncated__", null, "unknown")];
  const res = runChecks({ criteria: crit("Build"), evidence, review: {} })[0];
  assert.equal(res.outcome, "UNKNOWN");
  assert.match(res.reason, /incomplete/);
});
test("QA-2 a complete run list with only successes still PASSES (no regression)", () => {
  const evidence = [run("ev1", "Build", "success"), run("ev2", "Build", "success")];
  assert.equal(runChecks({ criteria: crit("Build"), evidence, review: {} })[0].outcome, "PASS");
});
test("QA-3 a failed run still FAILS even when the list is complete", () => {
  const evidence = [run("ev1", "Build", "failure"), run("ev2", "Build", "success")];
  assert.equal(runChecks({ criteria: crit("Build"), evidence, review: {} })[0].outcome, "FAIL");
});

import { loadAddressFile } from "../src/services/addressPool.js";
import { ZecError } from "../src/errors/zecError.js";
test("QA-4 a missing address file is a clear error code and message, not a raw system error", () => {
  assert.throws(() => loadAddressFile("/definitely/not/here.txt"), (e) => e instanceof ZecError && e.code === "address_file_not_found" && /docs\/LIVE_SETUP/.test(e.message));
});

test("QA-5: every test Chrome launch uses an isolated temp profile and the mock keychain", () => {
  const dir = join(HERE, "e2e");
  const launches = readdirSync(dir).filter((f) => f.endsWith(".mjs"))
    .map((f) => ({ f, src: readFileSync(join(dir, f), "utf8") }))
    .filter((x) => x.src.includes("--remote-debugging-port"));
  assert.ok(launches.length >= 3, "expected at least three Chrome launch scripts");
  for (const { f, src } of launches) {
    assert.match(src, /--use-mock-keychain/, `${f} must pass --use-mock-keychain`);
    assert.match(src, /--password-store=basic/, `${f} must pass --password-store=basic`);
    assert.match(src, /--user-data-dir=\$\{join\((dir|tmp), "profile"\)\}/, `${f} must use a profile inside its temp dir`);
    assert.match(src, /mkdtempSync\(join\(tmpdir\(\)/, `${f} must create its profile from a fresh temp dir`);
  }
});
