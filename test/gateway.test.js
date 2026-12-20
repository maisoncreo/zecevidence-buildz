// SEC-INC-002 secret-safe gateway tests. All secret-shaped values are SYNTHETIC and assembled at
// runtime; assertions never print them (only booleans and fixed error codes appear in test output).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, symlinkSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createGateway, scanForSecrets, FORBIDDEN_COMMANDS, GatewayError } from "../src/security/gateway.js";

// ---- synthetic secret-shaped fixtures (built at runtime, never stored in the repo) ----
const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const SYN = {
  uivk: "uivktest1" + B32.repeat(3),
  ufvk: "uviewtest1" + B32.repeat(3),
  spending: "secret-extended-key-" + "test" + "0".repeat(20),
  age: "AGE-SECRET-KEY-1" + "Q".repeat(58),
  pem: "-----BEGIN " + "PRIVATE" + " KEY-----",
  apikey: "sk-ant-" + "x".repeat(24),
  mnemonic: "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima",
};
const SYN_ADDRESS = "utest1" + B32.repeat(4); // format-valid synthetic address
const ALL_SYN = Object.values(SYN);

const tmpRoot = () => mkdtempSync(path.join(os.tmpdir(), "zec-gw-"));
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// Creates a stub "devtool" that prints fixed stdout/stderr and exits with a code. Writes an env snapshot.
function makeStub(dir, { stdout = "", stderr = "", code = 0, sleepMs = 0 } = {}) {
  const file = path.join(dir, "stub-devtool");
  const body = `#!${process.execPath}
const fs = require("fs");
fs.writeFileSync(${JSON.stringify(path.join(dir, "env.json"))}, JSON.stringify({ keys: Object.keys(process.env).sort(), argv: process.argv.slice(2) }));
const out = ${JSON.stringify(stdout)};
const err = ${JSON.stringify(stderr)};
const finish = () => { if (out) process.stdout.write(out); if (err) process.stderr.write(err); process.exit(${code}); };
${sleepMs ? `setTimeout(finish, ${sleepMs});` : "finish();"}
`;
  writeFileSync(file, body);
  chmodSync(file, 0o700);
  return file;
}

// Wallet directory with safe permissions under an allowed root.
function makeWallet(root, name = "watch") {
  const dir = path.join(root, name);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(path.join(dir, "data.sqlite"), "", { mode: 0o600 });
  chmodSync(path.join(dir, "data.sqlite"), 0o600);
  return dir;
}

function setup(stubOpts = {}, gwOpts = {}) {
  const root = tmpRoot();
  const exe = makeStub(root, stubOpts);
  const wallet = makeWallet(root);
  const events = [];
  const gateway = createGateway({
    executable: exe, executableSha256: sha(exe), allowedRoots: [root],
    auditSink: (e) => events.push(e), ...gwOpts,
  });
  return { root, exe, wallet, gateway, events, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function expectCode(promise, code) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof GatewayError, "error must be a GatewayError");
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`expected ${code}`);
}

// ---------- allowlist and injection ----------

test("G-1 every key-disclosing command is forbidden and never spawns the tool", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  try {
    for (const cmd of FORBIDDEN_COMMANDS) {
      await expectCode(t.gateway.run(`wallet.${cmd}`, { walletDir: t.wallet }), "forbidden_operation");
    }
    await expectCode(t.gateway.run("find-account", { walletDir: t.wallet }), "forbidden_operation");
    assert.equal(t.gateway.spawnCount(), 0);
  } finally { t.cleanup(); }
});

test("G-2 unknown operations and raw command strings are rejected", async () => {
  const t = setup();
  try {
    await expectCode(t.gateway.run("wallet.shell", { walletDir: t.wallet }), "forbidden_operation");
    await expectCode(t.gateway.run("sh -c id", { walletDir: t.wallet }), "forbidden_operation");
    assert.equal(t.gateway.spawnCount(), 0);
  } finally { t.cleanup(); }
});

test("G-3 injected parameters and argv fragments are rejected before spawn", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  try {
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet, argv: ["--json"] }), "invalid_input");
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet, cmd: "id" }), "invalid_input");
    await expectCode(t.gateway.run("wallet.balance", "not-an-object"), "invalid_input");
    await expectCode(t.gateway.run("wallet.balance", { walletDir: `${t.wallet};id` }), "path_rejected");
    assert.equal(t.gateway.spawnCount(), 0);
  } finally { t.cleanup(); }
});

test("G-4 path traversal, relative paths, NUL bytes and symlinks are rejected", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  try {
    await expectCode(t.gateway.run("wallet.balance", { walletDir: "relative/dir" }), "path_rejected");
    await expectCode(t.gateway.run("wallet.balance", { walletDir: `${t.wallet}/../../etc` }), "path_rejected");
    await expectCode(t.gateway.run("wallet.balance", { walletDir: `${t.wallet}\0x` }), "path_rejected");
    const link = path.join(t.root, "link");
    symlinkSync(t.wallet, link);
    await expectCode(t.gateway.run("wallet.balance", { walletDir: link }), "path_rejected");
    assert.equal(t.gateway.spawnCount(), 0);
  } finally { t.cleanup(); }
});

test("G-5 wallet directories outside the allowed roots are rejected", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  const outside = tmpRoot();
  try {
    const dir = makeWallet(outside, "elsewhere");
    await expectCode(t.gateway.run("wallet.balance", { walletDir: dir }), "path_rejected");
  } finally { rmSync(outside, { recursive: true, force: true }); t.cleanup(); }
});

test("G-6 incorrect permissions on wallet directory or files fail closed", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  try {
    chmodSync(t.wallet, 0o755);
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet }), "bad_permissions");
    chmodSync(t.wallet, 0o700);
    const f = path.join(t.wallet, "keys.toml");
    writeFileSync(f, "x", { mode: 0o644 });
    chmodSync(f, 0o644);
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet }), "bad_permissions");
    assert.equal(t.gateway.spawnCount(), 0);
  } finally { t.cleanup(); }
});

test("G-7 executable hash mismatch, relative executable path and missing config are refused", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  try {
    const wrong = createGateway({ executable: t.exe, executableSha256: "0".repeat(64), allowedRoots: [t.root] });
    await expectCode(wrong.run("wallet.balance", { walletDir: t.wallet }), "executable_mismatch");
    assert.throws(() => createGateway({ executable: "zcash-devtool", executableSha256: "0".repeat(64), allowedRoots: [t.root] }), /config_invalid/);
    assert.throws(() => createGateway({ executable: t.exe, executableSha256: "short", allowedRoots: [t.root] }), /config_invalid/);
    assert.throws(() => createGateway({ executable: t.exe, executableSha256: "0".repeat(64), allowedRoots: [] }), /config_invalid/);
  } finally { t.cleanup(); }
});

// ---------- execution, schema and output handling ----------

test("G-8 valid sync and balance return only schema fields", async () => {
  const t = setup({ stdout: '{"chain_tip_height":4762900}' });
  try {
    const r = await t.gateway.run("wallet.balance", { walletDir: t.wallet });
    assert.deepEqual(r, { chain_tip_height: 4762900 });
    const s = setup({ stdout: "", stderr: "progress line\n" });
    try {
      assert.deepEqual(await s.gateway.run("wallet.sync", { walletDir: s.wallet }), {});
    } finally { s.cleanup(); }
  } finally { t.cleanup(); }
});

test("G-9 the child process receives no parent secrets and no secret argv", async () => {
  // Canary: a synthetic API-key variable in the parent must never reach the wallet tool.
  process.env.OVERPAY_API_KEY = SYN.apikey;
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  try {
    await t.gateway.run("wallet.balance", { walletDir: t.wallet });
    const snap = JSON.parse(readFileSync(path.join(t.root, "env.json"), "utf8"));
    assert.equal(snap.keys.includes("OVERPAY_API_KEY"), false, "parent secret leaked into child env");
    // Only platform-injected variables may appear beyond HOME and PATH (macOS adds __CF_USER_TEXT_ENCODING).
    assert.deepEqual(snap.keys.filter((k) => !["HOME", "PATH", "__CF_USER_TEXT_ENCODING"].includes(k)), []);
    assert.deepEqual(snap.argv, ["wallet", "-w", t.wallet, "balance", "--json"]);
  } finally { t.cleanup(); }
});

test("G-10 unexpected JSON fields, missing fields and wrong types fail closed", async () => {
  for (const stdout of [
    '{"chain_tip_height":1,"extra_field":"x"}',
    '{"other":1}',
    '{"chain_tip_height":"1"}',
    "not json",
  ]) {
    const t = setup({ stdout });
    try {
      await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet }), "unexpected_output");
    } finally { t.cleanup(); }
  }
});

test("G-11 address output must be exactly one well-formed address", async () => {
  const ok = setup({ stdout: `${SYN_ADDRESS}\n` });
  try {
    assert.deepEqual(await ok.gateway.run("wallet.generate-address", { walletDir: ok.wallet }), { address: SYN_ADDRESS });
  } finally { ok.cleanup(); }
  const bad = setup({ stdout: `${SYN_ADDRESS}\nextra\n` });
  try {
    await expectCode(bad.gateway.run("wallet.generate-address", { walletDir: bad.wallet }), "unexpected_output");
  } finally { bad.cleanup(); }
});

test("G-12 stderr is unexpected for operations that do not allow it", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}', stderr: "warning text\n" });
  try {
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet }), "unexpected_output");
  } finally { t.cleanup(); }
});

test("G-13 non-zero exit codes return a generic code", async () => {
  const t = setup({ stdout: "", code: 3 });
  try {
    await expectCode(t.gateway.run("wallet.sync", { walletDir: t.wallet }), "nonzero_exit");
  } finally { t.cleanup(); }
});

test("G-14 timeout kills the child and returns a generic code", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}', sleepMs: 5000 }, { timeoutMs: 300 });
  try {
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet }), "timeout");
  } finally { t.cleanup(); }
});

test("G-15 oversized output is cut off and returns a generic code", async () => {
  const t = setup({ stdout: "a".repeat(20000) }, { maxOutputBytes: 1000 });
  try {
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet }), "output_too_large");
  } finally { t.cleanup(); }
});

// ---------- secret-bearing output ----------

const SECRET_STREAMS = [
  ["uivk stdout", { stdout: `label: ${SYN.uivk}` }],
  ["ufvk stdout", { stdout: `ufvk ${SYN.ufvk}` }],
  ["spending key stdout", { stdout: `key ${SYN.spending}` }],
  ["age identity stdout", { stdout: `${SYN.age}\n` }],
  ["PEM private key stdout", { stdout: `${SYN.pem}\n` }],
  ["api key stdout", { stdout: `token ${SYN.apikey}` }],
  ["multiline mnemonic stdout", { stdout: `line1\n${SYN.mnemonic}\n` }],
  ["uivk stderr", { stderr: `log ${SYN.uivk}` }],
  ["ufvk stderr", { stderr: `log ${SYN.ufvk}` }],
  ["age identity stderr", { stderr: `${SYN.age}` }],
];

for (const [name, streams] of SECRET_STREAMS) {
  test(`G-16 ${name} is refused with a generic code and never returned`, async () => {
    // balance does not allow stderr; sync allows stderr, so the secret scan must still refuse it.
    const isStderr = "stderr" in streams;
    const t = setup({ stdout: streams.stdout ?? "", stderr: streams.stderr ?? "" });
    try {
      const op = isStderr ? "wallet.sync" : "wallet.generate-address";
      const err = await expectCode(t.gateway.run(op, { walletDir: t.wallet }), "secret_detected");
      const everything = JSON.stringify({ message: err.message, code: err.code, stack: err.stack, events: t.events });
      assert.equal(ALL_SYN.some((v) => everything.includes(v)), false, "synthetic secret reached an error or audit record");
    } finally { t.cleanup(); }
  });
}

test("G-17 secret scanner detects each synthetic category and ignores ordinary text", () => {
  assert.ok(scanForSecrets(SYN.uivk).includes("uivk"));
  assert.ok(scanForSecrets(SYN.ufvk).includes("ufvk"));
  assert.ok(scanForSecrets(SYN.spending).includes("spending_key"));
  assert.ok(scanForSecrets(SYN.age).includes("age_identity"));
  assert.ok(scanForSecrets(SYN.pem).includes("pem_private_key"));
  assert.ok(scanForSecrets(SYN.apikey).includes("api_key"));
  assert.ok(scanForSecrets(SYN.mnemonic).includes("mnemonic_like"));
  // Public values and ordinary output must pass.
  assert.deepEqual(scanForSecrets(`${SYN_ADDRESS}\n`), []);
  assert.deepEqual(scanForSecrets('{"chain_tip_height":4762900}'), []);
  assert.deepEqual(scanForSecrets("Synced 1200 blocks in 12 seconds"), []);
  assert.deepEqual(scanForSecrets("-----BEGIN PUBLIC KEY-----"), []);
});

test("G-18 audit entries record op, outcome and timing only", async () => {
  const t = setup({ stdout: '{"chain_tip_height":1}' });
  try {
    await t.gateway.run("wallet.balance", { walletDir: t.wallet });
    await expectCode(t.gateway.run("wallet.find-account", { walletDir: t.wallet }), "forbidden_operation");
    assert.equal(t.events.length, 2);
    for (const e of t.events) {
      assert.deepEqual(Object.keys(e).sort(), ["ms", "op", "outcome", "ts"]);
    }
    assert.equal(t.events[0].outcome, "ok");
    assert.equal(t.events[1].outcome, "forbidden_operation");
    assert.equal(t.events.some((e) => JSON.stringify(e).includes(t.root)), false, "audit must not contain paths");
  } finally { t.cleanup(); }
});

test("G-19 the gateway sets a restrictive umask for sensitive operations", () => {
  const t = setup();
  try {
    assert.equal(process.umask(), 0o077);
  } finally { t.cleanup(); }
});

test("G-20 synthetic UIVK is never present in a successful response", async () => {
  // Even if a secret appears on stdout alongside valid JSON, the response contains only the schema fields.
  const t = setup({ stdout: `{"chain_tip_height":7}\n${SYN.uivk}` });
  try {
    await expectCode(t.gateway.run("wallet.balance", { walletDir: t.wallet }), "secret_detected");
  } finally { t.cleanup(); }
});

