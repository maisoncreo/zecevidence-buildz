#!/usr/bin/env node
// ZCASH-017A: idempotent initialization of the two FIXTURE demonstration reviews
// (example/strong-sample and example/defective-sample) in a fixture database.
//
// usage: npm run seed:fixture [-- --db <path-to-fixture-database>]
//
// Guarantees:
// - FIXTURE only. Any --mode other than "fixture" is refused.
// - Refuses LIVE databases and protected locations (live*, backups, keys, quarantine, vault).
// - Takes a consistent backup (VACUUM INTO) before it changes anything.
// - Never deletes or changes existing reviews. Creation is keyed on repo, pinned commit, criteria version and revision 1.
// - Idempotent: a second run creates nothing and reports "already present".
// - No network, no wallet, no API credentials, no paid calls.
// The service calls are synchronous except evidence collection. A run that fails between steps leaves at most one
// review without evidence or checks, and the next run completes it.

import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { openDb, getRow } from "../src/store/db.js";
import { ZecEvidence } from "../src/services/zecevidence.js";
import { FixtureAddressProvider } from "../src/services/addressFixture.js";
import { FixtureSource } from "../src/evidence/collector.js";
import { ZecError } from "../src/errors/zecError.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DB = join(ROOT, "data", "fixture.sqlite");
const CRITERIA_FILE = join(ROOT, "fixtures", "criteria.json");
const SNAPSHOT_FILES = ["strong.json", "defective.json"].map((f) => join(ROOT, "fixtures", "repos", f));

function refuse(msg) {
  console.error(`seed:fixture refused: ${msg}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { db: null, mode: "fixture" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") out.db = argv[++i];
    else if (a === "--mode") out.mode = argv[++i];
    else refuse(`unknown argument ${a}`);
  }
  return out;
}

function checkMode(mode) {
  if (mode !== "fixture") refuse(`mode "${mode}" is not allowed. This command initializes FIXTURE data only; LIVE is never initialized here.`);
}

function checkDbPath(p) {
  const abs = resolve(p);
  const name = basename(abs).toLowerCase();
  if (/live/.test(name)) refuse("the database name contains 'live'. LIVE databases are never touched by this command.");
  if (abs === resolve(ROOT, "data", "live.sqlite")) refuse("data/live.sqlite is a protected LIVE database.");
  if (abs.split(sep).includes("backups")) refuse("backup directories are read-only archives.");
  if (abs.startsWith(resolve(ROOT, "keys") + sep)) refuse("the keys directory is protected.");
  if (abs.split(sep).some((s) => /quarantine/i.test(s))) refuse("quarantined wallet directories are protected.");
  if (abs.startsWith(join(homedir(), ".zecevidence-vault") + sep)) refuse("the vault directory is protected.");
  if (!name.endsWith(".sqlite") && !name.endsWith(".db")) refuse("the path must name a SQLite database file (.sqlite or .db).");
  return abs;
}

// Consistent copy taken through a read-only connection before any write. The copy goes into a "backups" folder beside the database.
function backupDatabase(abs) {
  if (!existsSync(abs) || statSync(abs).size === 0) return null;
  const dir = join(dirname(abs), "backups");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(dir, `pre-seed-fixture-${stamp}.sqlite`);
  const src = new DatabaseSync(abs, { readOnly: true });
  try {
    src.prepare("VACUUM INTO ?").run(target);
  } finally {
    src.close();
  }
  return target;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  checkMode(args.mode);
  const dbPath = checkDbPath(args.db ? args.db : DEFAULT_DB);
  const criteria = JSON.parse(readFileSync(CRITERIA_FILE, "utf8"));
  const snapshots = SNAPSHOT_FILES.map((f) => JSON.parse(readFileSync(f, "utf8")));

  mkdirSync(dirname(dbPath), { recursive: true });
  const backup = backupDatabase(dbPath);
  if (backup) console.log(`backup written: ${backup.replace(ROOT + sep, "")}`);

  const db = openDb(dbPath);
  const svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("seed-fixture"), mode: "fixture" });
  const summary = [];
  try {
    for (const snap of snapshots) {
      const repo = snap.label.split(" ")[0];
      const sha = snap.commit.sha;
      const [owner, name] = repo.split("/");
      const found = getRow(db, "SELECT id FROM reviews WHERE repo_owner=? AND repo_name=? AND commit_sha=? AND criteria_version=? AND revision_no=1", owner, name, sha, criteria.criteria_version);
      let id, created = false;
      if (found) id = found.id;
      else {
        const review = svc.createReview({ repo, commit_sha: sha, criteria, mode: "fixture" });
        id = review.id;
        created = true;
      }
      let collected = false, checked = false;
      if (svc.evidenceOf(id).length === 0) {
        await svc.collectEvidence(id, new FixtureSource(snap));
        collected = true;
      }
      if (svc.checksOf(id).length === 0) {
        svc.runChecks(id);
        checked = true;
      }
      const state = created ? "created" : (collected || checked ? "completed (was partial)" : "already present");
      summary.push(`${repo}: ${state}, review ${id}`);
    }
  } catch (err) {
    db.close();
    const msg = err instanceof ZecError ? `${err.code}: ${err.message}` : String(err && err.message ? err.message : err);
    console.error(`seed:fixture failed: ${msg}. Re-running this command completes any partial review; existing reviews were not changed.`);
    process.exitCode = 1;
    return;
  }
  db.close();
  for (const line of summary) console.log(`  ${line}`);
  console.log(`seed:fixture ok: both demonstration reviews are present in ${dbPath.replace(ROOT + sep, "")}. LIVE mode untouched.`);
}

main();
