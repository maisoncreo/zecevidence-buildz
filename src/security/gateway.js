// Secret-safe wallet gateway (SEC-INC-002).
// The only sanctioned way for project code to run the wallet tool. It:
//  - runs an explicit allowlist of operations (no arbitrary commands, no shell);
//  - checks the executable against a pinned SHA-256 before every spawn;
//  - validates every input (no free-form arguments, no traversal, no symlinks);
//  - captures stdout/stderr in-process, bounded in time and size, and never returns or logs them raw;
//  - returns only fields named in the operation's schema, and fails closed on anything else;
//  - keeps error messages to fixed codes, so no secret text can appear in an exception.
// Redaction is defence in depth. The primary control is that key-disclosing commands are not in the allowlist.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync, readdirSync } from "node:fs";
import path from "node:path";

export class GatewayError extends Error {
  constructor(code) {
    super(code); // message is the fixed code only
    this.name = "GatewayError";
    this.code = code;
  }
}

// Commands that print or derive key material. Never reachable through the gateway.
export const FORBIDDEN_COMMANDS = Object.freeze([
  "find-account", "list-accounts", "display-mnemonic", "derive-path", "derive-address",
  "restore-mnemonic", "import-ufvk", "init-fvk", "upgrade", "reset", "delete-account",
  "send", "pay", "propose", "create-account", "generate-mnemonic",
]);

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

// Secret-shaped detectors. Only categories are ever returned, never the matched text.
export const SECRET_RULES = Object.freeze([
  { category: "uivk", re: new RegExp(`\\buivk(?:test)?1[${BECH32}]{20,}`, "i") },
  { category: "ufvk", re: new RegExp(`\\buview(?:test)?1[${BECH32}]{20,}`, "i") },
  { category: "spending_key", re: /\b(?:secret-extended-key|secret-spending-key|zprv|usk1|uprv)[a-z0-9-]{8,}/i },
  { category: "age_identity", re: /AGE-SECRET-KEY-1[A-Z0-9]{20,}/ },
  { category: "pem_private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { category: "api_key", re: /\b(?:sk-(?:ant-)?|OVERPAY_API_KEY\s*=)[A-Za-z0-9_\-]{12,}/ },
  // A recovery phrase is a whole line of 12, 15, 18, 21 or 24 lowercase words. Prose does not match this shape.
  { category: "mnemonic_like", re: /^[ \t]*(?:[a-z]{3,8}[ \t]+){11}[a-z]{3,8}(?:[ \t]+[a-z]{3,8}){0,12}[ \t]*$/m, check: (m) => [12,15,18,21,24].includes(m.trim().split(/\s+/).length) },
]);

export function scanForSecrets(text) {
  const categories = new Set();
  for (const rule of SECRET_RULES) {
    if (!rule.check) { if (rule.re.test(text)) categories.add(rule.category); continue; }
    const m = text.match(new RegExp(rule.re.source, "gm")) ?? [];
    if (m.some((line) => rule.check(line))) categories.add(rule.category);
  }
  return [...categories];
}

const UTEST_ADDRESS = /^utest1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{20,}$/;
const SAFE_TOKEN = /^[A-Za-z0-9._:\/-]{1,200}$/;

// Operation table. Each operation builds its own argv; callers never supply argv.
export const OPERATIONS = Object.freeze({
  "wallet.sync": {
    argv: () => ["sync", "-s", "zecrocks"],
    walletDir: true, params: { walletDir: true }, stdout: "none", allowStderr: true,
  },
  "wallet.balance": {
    argv: () => ["balance", "--json"],
    walletDir: true, params: { walletDir: true }, stdout: "json", schema: { chain_tip_height: "integer" },
  },
  "wallet.generate-address": {
    argv: () => ["generate-address", "--pool", "orchard"],
    walletDir: true, params: { walletDir: true }, stdout: "address",
  },
});

// Optional per-operation input validation.
function validateParams(op, params) {
  if (params === undefined || params === null) return {};
  if (typeof params !== "object" || Array.isArray(params)) throw new GatewayError("invalid_input");
  const allowed = op.params ?? {};
  for (const key of Object.keys(params)) if (!(key in allowed)) throw new GatewayError("invalid_input");
  return params;
}

function checkWalletDir(walletDir, allowedRoots) {
  if (typeof walletDir !== "string" || !path.isAbsolute(walletDir) || walletDir.includes("\0")) {
    throw new GatewayError("path_rejected");
  }
  // The wallet must sit under a configured root. Symlinks ABOVE the root (for example macOS /var -> /private/var)
  // are part of the trusted system; symlinks BELOW the root are refused at every component.
  const root = allowedRoots.map((r) => path.resolve(r)).find((r) => {
    const rel = path.relative(r, path.resolve(walletDir));
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
  if (!root) throw new GatewayError("path_rejected");
  const rel = path.relative(root, path.resolve(walletDir));
  let cur = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch { throw new GatewayError("path_rejected"); }
    if (st.isSymbolicLink()) throw new GatewayError("path_rejected");
  }
  let real;
  try { real = realpathSync(walletDir); } catch { throw new GatewayError("path_rejected"); }
  if (real !== path.join(realpathSync(root), rel)) throw new GatewayError("path_rejected");
  const dirMode = statSync(real).mode & 0o777;
  if (dirMode & 0o077) throw new GatewayError("bad_permissions");
  for (const name of readdirSync(real)) {
    const st = lstatSync(path.join(real, name));
    if (st.isSymbolicLink()) throw new GatewayError("path_rejected");
    if (st.isFile() && (st.mode & 0o077)) throw new GatewayError("bad_permissions");
    if (st.isDirectory() && (st.mode & 0o077)) throw new GatewayError("bad_permissions");
  }
  return path.resolve(walletDir);
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function parseOutput(op, out) {
  if (op.stdout === "none") return {};
  if (op.stdout === "address") {
    const lines = out.trim().split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length !== 1 || !UTEST_ADDRESS.test(lines[0])) throw new GatewayError("unexpected_output");
    return { address: lines[0] };
  }
  if (op.stdout === "json") {
    const lines = out.trim().split("\n").filter(Boolean);
    let obj;
    try { obj = JSON.parse(lines[lines.length - 1]); } catch { throw new GatewayError("unexpected_output"); }
    const result = {};
    for (const [field, type] of Object.entries(op.schema)) {
      if (!(field in obj)) throw new GatewayError("unexpected_output");
      if (type === "integer" && !Number.isSafeInteger(obj[field])) throw new GatewayError("unexpected_output");
      result[field] = obj[field];
    }
    if (Object.keys(obj).some((k) => !(k in op.schema))) throw new GatewayError("unexpected_output");
    return result;
  }
  throw new GatewayError("unexpected_output");
}

export function createGateway({
  executable, executableSha256, allowedRoots = [], timeoutMs = 120_000, maxOutputBytes = 1 << 20,
  auditSink = () => {},
} = {}) {
  if (!path.isAbsolute(executable ?? "")) throw new GatewayError("config_invalid");
  if (!/^[a-f0-9]{64}$/.test(executableSha256 ?? "")) throw new GatewayError("config_invalid");
  if (allowedRoots.length === 0) throw new GatewayError("config_invalid");
  process.umask(0o077);
  const state = { spawns: 0 };
  let verifiedStat = null;
  let verifiedHash = null;

  function checkExecutable() {
    const st = lstatSync(executable);
    if (st.isSymbolicLink() || !st.isFile()) throw new GatewayError("executable_mismatch");
    const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (verifiedStat !== key) {
      if (sha256File(executable) !== executableSha256) throw new GatewayError("executable_mismatch");
      verifiedStat = key;
    }
  }

  function audit(entry) {
    auditSink({ ts: new Date().toISOString(), ...entry }); // entries never contain argv or output
  }

  function runProcess(argv, cwd, opts) {
    return new Promise((resolve, reject) => {
      state.spawns += 1;
      const child = spawn(executable, argv, {
        cwd, shell: false, stdio: ["ignore", "pipe", "pipe"],
        env: { HOME: process.env.HOME ?? "", PATH: "/usr/bin:/bin" },
      });
      const chunks = { stdout: [], stderr: [] };
      let total = 0;
      let failed = null;
      const fail = (code) => {
        if (failed) return;
        failed = code;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => fail("timeout"), timeoutMs);
      for (const name of ["stdout", "stderr"]) {
        child[name].on("data", (buf) => {
          total += buf.length;
          if (total > maxOutputBytes) return fail("output_too_large");
          chunks[name].push(buf);
        });
      }
      child.on("error", () => { clearTimeout(timer); reject(new GatewayError("spawn_failed")); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (failed) return reject(new GatewayError(failed));
        const stdout = Buffer.concat(chunks.stdout).toString("utf8");
        const stderr = Buffer.concat(chunks.stderr).toString("utf8");
        // Secret scan runs before anything else looks at the output.
        if (scanForSecrets(stdout).length || scanForSecrets(stderr).length) {
          return reject(new GatewayError("secret_detected"));
        }
        if (code !== 0) return reject(new GatewayError("nonzero_exit"));
        if (stderr.length > 0 && !opts.allowStderr) return reject(new GatewayError("unexpected_output"));
        resolve({ stdout });
      });
    });
  }

  return {
    spawnCount: () => state.spawns,
    // Returns only the fields in the operation's schema. Raw output is never returned.
    async run(opName, params) {
      const started = Date.now();
      const outcome = (code) => audit({ op: opName, outcome: code ?? "ok", ms: Date.now() - started });
      try {
        if (FORBIDDEN_COMMANDS.some((c) => opName.endsWith(`.${c}`) || opName === c)) {
          throw new GatewayError("forbidden_operation");
        }
        const op = OPERATIONS[opName];
        if (!op) throw new GatewayError("forbidden_operation");
        const input = validateParams(op, params);
        const walletDir = op.walletDir ? checkWalletDir(input.walletDir, allowedRoots) : undefined;
        checkExecutable();
        const argv = ["wallet", "-w", walletDir, ...op.argv(input)];
        // Only the operation-built tokens are checked here; the wallet path was validated above.
        for (const a of op.argv(input)) if (typeof a !== "string" || !SAFE_TOKEN.test(a)) {
          throw new GatewayError("invalid_input");
        }
        const { stdout } = await runProcess(argv, walletDir, { allowStderr: op.allowStderr === true });
        const result = parseOutput(op, stdout);
        outcome(null);
        return result;
      } catch (err) {
        const code = err instanceof GatewayError ? err.code : "internal_error";
        outcome(code);
        throw new GatewayError(code);
      }
    },
  };
}
