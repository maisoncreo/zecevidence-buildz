#!/usr/bin/env node
// SEC-INC-002 sanitized audit. Scans tracked files, untracked-but-visible files, ignored local
// artifacts and the complete Git history for secret-shaped text. It prints ONLY:
//   scope, category, match counts, and commit identifiers.
// Matching text, lines and context are never printed or stored.
// Usage: node scripts/secret-audit.mjs [--repo <path>] [--spike <path>]
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, statSync, readdirSync, lstatSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { SECRET_RULES, scanForSecrets } from "../src/security/gateway.js";

// Categories that are public by design and therefore not secrets. Reported separately.
const PUBLIC_RULES = [
  { category: "public_testnet_address", re: /\butest1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{20,}/ },
  { category: "public_key_pem", re: /-----BEGIN PUBLIC KEY-----/ },
];

const args = process.argv.slice(2);
const flag = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(flag("--repo", path.join(here, "..")));
const SPIKE = flag("--spike", "/Users/talbek/Documents/projects/zecevidence-spike");

function git(cwd, gitArgs) {
  return spawnSync("git", gitArgs, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME } }).stdout ?? "";
}

// Returns category names only. Never the matched text.
function classify(text) {
  const secret = scanForSecrets(text);
  const pub = PUBLIC_RULES.filter((r) => r.re.test(text)).map((r) => r.category);
  return { secret, pub };
}

function tally(map, cats) {
  for (const c of cats) map.set(c, (map.get(c) ?? 0) + 1);
}

function scanFileList(root, files, label) {
  const secretCounts = new Map();
  const pubCounts = new Map();
  const perFile = new Map();
  for (const rel of files) {
    let text;
    try {
      const st = lstatSync(path.join(root, rel));
      if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
      text = readFileSync(path.join(root, rel), "utf8");
    } catch { continue; }
    if (text.includes("\u0000")) continue; // binary
    const cls = classify(text);
    if (cls.secret.length) { tally(secretCounts, cls.secret); perFile.set(rel, cls.secret); }
    tally(pubCounts, cls.pub);
  }
  return { label, files: files.length, secretCounts, pubCounts, perFile };
}

function printScope(r) {
  console.log(`\n== ${r.label}: ${r.files} files scanned`);
  if (r.secretCounts.size === 0) console.log("  secret-shaped categories: none");
  for (const [cat, n] of r.secretCounts) console.log(`  secret category ${cat}: ${n} file(s)`);
  for (const [cat, n] of r.pubCounts) console.log(`  public (not a secret) ${cat}: ${n} file(s)`);
  for (const [rel, cats] of r.perFile) console.log(`  file ${rel}: ${cats.join(", ")}`);
}

// 1. Tracked and visible untracked files in the project repo.
const trackedRepo = git(REPO, ["ls-files", "-co", "--exclude-standard"]).split("\n").filter(Boolean);
printScope(scanFileList(REPO, trackedRepo, "project tracked and visible files"));

// 2. Ignored local artifacts: presence and category only. Expected to contain runtime secrets.
const ignoredRepo = git(REPO, ["ls-files", "-o", "-i", "--exclude-standard"]).split("\n").filter(Boolean)

const ignoredScan = scanFileList(REPO, ignoredRepo, "project ignored local files (expected to hold runtime data)");
printScope(ignoredScan);

// 3. Spike directory (other project): tracked and visible files only.
try {
  if (statSync(SPIKE).isDirectory()) {
    const spikeFiles = git(SPIKE, ["ls-files", "-co", "--exclude-standard"]).split("\n").filter(Boolean);
    printScope(scanFileList(SPIKE, spikeFiles, "spike project tracked and visible files"));
  }
} catch { console.log("\n== spike project: not available"); }

// 4. Complete Git history: added lines only. Reports commit identifiers and categories.
async function scanHistory(cwd) {
  return new Promise((resolve) => {
    const child = spawn("git", ["log", "--all", "-p", "--no-color", "--full-history", "--format=commit %H"], {
      cwd, env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME }, stdio: ["ignore", "pipe", "ignore"],
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let commit = null;
    const hits = new Map(); // category -> Set(commit)
    const pub = new Map();
    const commits = new Set();
    rl.on("line", (line) => {
      if (line.startsWith("commit ")) { commit = line.slice(7).trim(); commits.add(commit); return; }
      if (!line.startsWith("+") || line.startsWith("+++")) return;
      const cls = classify(line.slice(1));
      for (const c of cls.secret) { if (!hits.has(c)) hits.set(c, new Set()); hits.get(c).add(commit); }
      for (const c of cls.pub) { if (!pub.has(c)) pub.set(c, new Set()); pub.get(c).add(commit); }
    });
    rl.on("close", () => resolve({ commits: commits.size, hits, pub }));
  });
}

const history = await scanHistory(REPO);
console.log(`\n== project complete Git history (added lines): ${history.commits} commits`);
if (history.hits.size === 0) console.log("  secret-shaped categories: none");
for (const [cat, set] of history.hits) {
  console.log(`  secret category ${cat}: ${set.size} commit(s): ${[...set].map((c) => c.slice(0, 9)).join(", ")}`);
}
for (const [cat, set] of history.pub) {
  console.log(`  public (not a secret) ${cat}: ${set.size} commit(s): ${[...set].map((c) => c.slice(0, 9)).join(", ")}`);
}

// Exit status: non-zero only if a secret category appears in tracked or history scope.
const trackedHit = scanFileList(REPO, trackedRepo, "tracked").secretCounts.size > 0;
const failed = trackedHit || history.hits.size > 0;
console.log(`\nresult: ${failed ? "FINDINGS PRESENT in tracked files or history" : "no secret-shaped content in tracked files or history"}`);
process.exitCode = failed ? 1 : 0;
