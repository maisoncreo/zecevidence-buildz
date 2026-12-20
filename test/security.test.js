// Security tests: subprocess environment, key handling, static guards, mainnet refusal, no secrets in source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync, chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { LiveWatchOnly } from "../src/chain/watchonly.js";
import { loadOrCreateSigningKey } from "../src/keys.js";
import { loadAddressFile } from "../src/services/addressPool.js";
import { tempDbPath, ROOT } from "./helpers.js";
import { ZecError } from "../src/errors/zecError.js";

function fakeDevtool(dir) {
  const script = join(dir, "fake-devtool.sh");
  // Dumps the environment the child process received into the wallet directory, then answers `balance`.
  writeFileSync(script, '#!/bin/sh\nprintenv > "$3/child-env.txt"\necho \'{"chain_tip_height": 42}\'\n');
  chmodSync(script, 0o755);
  return script;
}

test("X3 the watch-only subprocess gets a clean environment: no OVERPAY_API_KEY, no tokens", () => {
  const dir = join(tempDbPath(), "..", "wallet-x3");
  mkdirSync(dir, { recursive: true });
  const prev = { k: process.env.OVERPAY_API_KEY, t: process.env.GITHUB_TOKEN };
  process.env.OVERPAY_API_KEY = "test-only-overpay-key-value-1234567890";
  process.env.GITHUB_TOKEN = "ghp_test_only_1234567890";
  try {
    const feed = new LiveWatchOnly({ devtoolPath: fakeDevtool(dir), walletDir: dir });
    assert.equal(feed.tip(), 42);
    const childEnv = readFileSync(join(dir, "child-env.txt"), "utf8");
    assert.ok(!childEnv.includes("OVERPAY_API_KEY"));
    assert.ok(!childEnv.includes("GITHUB_TOKEN"));
    assert.ok(!childEnv.includes("test-only-overpay-key"));
    // Only HOME and PATH come from us; the shell adds PWD, SHLVL and _ on its own.
    const names = childEnv.split("\n").filter(Boolean).map((l) => l.split("=")[0]);
    assert.ok(names.every((n) => ["HOME", "PATH", "PWD", "SHLVL", "_"].includes(n)), `unexpected variables: ${names.join(",")}`);
  } finally {
    if (prev.k === undefined) delete process.env.OVERPAY_API_KEY; else process.env.OVERPAY_API_KEY = prev.k;
    if (prev.t === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prev.t;
  }
});
test("X5 only server.js reads the Overpay key, and only in the --enable-live-ai branch (static check)", () => {
  for (const f of ["src/api/app.js", "src/api/http.js", "src/services/zecevidence.js", "src/ai/overpay.js", "src/ai/inferenceLedger.js", "src/chain/watchonly.js", "src/cli.js"]) {
    assert.ok(!/OVERPAY_API_KEY|process\.env\.(?!HOME)/.test(readFileSync(join(ROOT, f), "utf8")), `${f} reads the environment`);
  }
  const server = readFileSync(join(ROOT, "src/server.js"), "utf8");
  assert.equal((server.match(/process\.env\.OVERPAY_API_KEY/g) ?? []).length, 1);
  assert.ok(server.indexOf("process.env.OVERPAY_API_KEY") > server.indexOf('args["enable-live-ai"] === "yes"'));
});
test("X6 signing keys are created with mode 0600 and never returned as text by the key loader's public view", () => {
  const dir = join(tempDbPath(), "..", "keys-x6");
  const key = loadOrCreateSigningKey(dir, "test");
  const mode = statSync(join(dir, "test-ed25519.pem")).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.match(key.publicKey, /BEGIN PUBLIC KEY/);
  assert.ok(!key.publicKey.includes("PRIVATE"));
});
test("X7 mainnet unified addresses are refused in the live address file", () => {
  const dir = join(tempDbPath(), "..", "addr-x7");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "mainnet.txt");
  writeFileSync(f, "u1" + "a".repeat(70) + "\n");
  assert.throws(() => loadAddressFile(f), { code: "address_file_invalid" });
  assert.ok(ZecError);
});
test("X8 the key-like scanner finds no secret material in the product source, docs or fixtures", () => {
  const pattern = /BEGIN [A-Z ]*PRIVATE KEY|AGE-SECRET-KEY|uivk[a-z0-9]{12,}|uview[a-z0-9]{12,}|OVERPAY_API_KEY\s*=\s*\S+|ghp_[A-Za-z0-9]{10,}/;
  // Exemptions are explicit: these files DEFINE or LIST the detector patterns, they do not contain secrets.
  // src/verifier/verifier-core.js and its two built copies DEFINE the same detector patterns for the browser verifier (ZCASH-022, copy of src/ai/reviewer.js SECRET_PATTERNS).
  // src/security/gateway.js DEFINES the secret detectors (SEC-INC-002). ZCASH-012D_REPORT.md mentions the bare format name in prose (verified: no key-shaped value).
  const EXEMPT = new Set(["src/ai/reviewer.js", "src/evidence/pack.js", "src/evidence/classification.js", "src/verifier/verifier-core.js", "docs/verifier/zecevidence-verifier.html", "src/web/verifier/zecevidence-verifier.html", "src/security/gateway.js", "ZCASH-008_REPORT.md", "ZCASH-009A_REPORT.md", "ZCASH-012D_REPORT.md"]);
  const hits = [];
  const walk = (d) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      if (["node_modules", ".git", "out", "keys", "data"].includes(name.name)) continue;
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else if (/\.(js|mjs|json|md|html|css)$/.test(name.name) && !p.includes("/test/")) {
        const rel = p.slice(ROOT.length + 1);
        if (!EXEMPT.has(rel) && pattern.test(readFileSync(p, "utf8"))) hits.push(rel);
      }
    }
  };
  walk(ROOT);
  assert.deepEqual(hits, []);
});
test("X9 the live GitHub client sends no credentials even if the environment holds a token", async () => {
  const { LiveGithubSource } = await import("../src/github/client.js");
  let seen;
  const s = new LiveGithubSource({ repo: "a/b", fetchImpl: async (u, o) => { seen = o; return new Response("{}", { status: 404 }); } });
  await s.fetchFile("README", "1".repeat(40));
  assert.equal(seen.credentials, "omit");
  assert.equal(seen.headers.authorization, undefined);
});

test("X1 the CLI demo output, its JSON summary and its written artifacts contain no key-like material", async () => {
  const { spawnSync } = await import("node:child_process");
  const { readdirSync, readFileSync: rf, statSync: st } = await import("node:fs");
  const r = spawnSync(process.execPath, [join(ROOT, "src", "cli.js"), "demo"], { encoding: "utf8", env: { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "" } });
  assert.equal(r.status, 0, r.stderr);
  const pattern = /BEGIN [A-Z ]*PRIVATE KEY|AGE-SECRET-KEY|uivk[a-z0-9]{12,}|uview[a-z0-9]{12,}|utest1[a-z0-9]{60,}/i;
  assert.ok(!pattern.test(r.stdout), "stdout contains key-like material");
  assert.ok(!pattern.test(r.stderr), "stderr contains key-like material");
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return st(p).isDirectory() ? walk(p) : [p]; });
  const demoFiles = walk(join(ROOT, "out", "demo")).filter((p) => /\.(json|md|pem)$/.test(p));
  assert.ok(demoFiles.length >= 2, "demo wrote its artifacts");
  for (const f of demoFiles) assert.ok(!pattern.test(rf(f, "utf8")), `${f} contains key-like material`);
});
