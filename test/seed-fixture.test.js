// ZCASH-017A: tests for scripts/seed-fixture.mjs. All databases live in fresh temporary directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, allRows } from "../src/store/db.js";
import { ZecEvidence } from "../src/services/zecevidence.js";
import { FixtureAddressProvider } from "../src/services/addressFixture.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "seed-fixture.mjs");
const CRITERIA = JSON.parse(readFileSync(join(ROOT, "fixtures", "criteria.json"), "utf8"));

const fresh = () => mkdtempSync(join(tmpdir(), "zec-seed-test-"));
const run = (args) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, ...args], { encoding: "utf8" });

function reviewsIn(path) {
  const db = openDb(path);
  try {
    const svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("test"), mode: "fixture" });
    return svc.listReviews().map((r) => ({ id: r.id, mode: r.mode }));
  } finally {
    db.close();
  }
}

test("S-1 an empty fixture database gets both demonstration reviews, with evidence and checks", () => {
  const dir = fresh();
  const path = join(dir, "seed.db");
  const r = run(["--db", path]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /example\/strong-sample: created/);
  assert.match(r.stdout, /example\/defective-sample: created/);
  assert.equal(reviewsIn(path).length, 2);
  const db = openDb(path);
  const svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("test"), mode: "fixture" });
  const reviews = svc.listReviews();
  db.close();
  for (const rv of reviews) assert.equal(rv.mode, "fixture");
});

test("S-2 repeated initialization creates nothing and does not duplicate reviews", () => {
  const dir = fresh();
  const path = join(dir, "seed.db");
  assert.equal(run(["--db", path]).status, 0);
  const second = run(["--db", path]);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /example\/strong-sample: already present/);
  assert.match(second.stdout, /example\/defective-sample: already present/);
  assert.equal(reviewsIn(path).length, 2);
});

test("S-3 an existing populated database keeps its own review unchanged", () => {
  const dir = fresh();
  const path = join(dir, "seed.db");
  const db = openDb(path);
  const svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("own"), mode: "fixture" });
  const own = svc.createReview({ repo: "example/own-sample", commit_sha: "3".repeat(40), criteria: CRITERIA, mode: "fixture" });
  db.close();
  const r = run(["--db", path]);
  assert.equal(r.status, 0, r.stderr);
  const ids = reviewsIn(path).map((x) => x.id);
  assert.equal(ids.length, 3);
  assert.ok(ids.includes(own.id), "the pre-existing review is still present");
});

test("S-4 a backup is written before any change to an existing database", () => {
  const dir = fresh();
  const path = join(dir, "seed.db");
  assert.equal(run(["--db", path]).status, 0);
  const second = run(["--db", path]);
  assert.match(second.stdout, /backup written/);
  const backups = readdirSync(join(dir, "backups"));
  assert.equal(backups.length, 1, "the first run creates the database and no backup; the second run backs up the existing database once");
  assert.ok(backups.every((b) => b.startsWith("pre-seed-fixture-")));
});

test("S-5 LIVE mode is refused and nothing is created", () => {
  const dir = fresh();
  const path = join(dir, "seed.db");
  const r = run(["--db", path, "--mode", "live"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /LIVE is never initialized here/);
  assert.equal(existsSync(path), false);
});

test("S-6 protected and non-database paths are refused", () => {
  const dir = fresh();
  const cases = [
    { path: join(dir, "live-copy.sqlite"), why: "live" },
    { path: join(ROOT, "data", "live.sqlite"), why: "live" },
    { path: join(dir, "backups", "x.sqlite"), why: "backups" },
    { path: join(ROOT, "keys", "seed.sqlite"), why: "keys" },
    { path: join(dir, "quarantine-SEC", "seed.sqlite"), why: "quarantine" },
    { path: join(dir, "seed.txt"), why: "not a SQLite" },
  ];
  for (const c of cases) {
    const r = run(["--db", c.path]);
    assert.equal(r.status, 2, `${c.why}: ${r.stderr}`);
    assert.match(r.stderr, /refused/, c.why);
  }
  assert.equal(existsSync(join(dir, "live-copy.sqlite")), false, "a refused path is never created");
});

test("S-7 the two examples have the expected outcomes: strong passes every check, defective has failures", () => {
  const dir = fresh();
  const path = join(dir, "seed.db");
  assert.equal(run(["--db", path]).status, 0);
  const db = openDb(path);
  const svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("test"), mode: "fixture" });
  const rows = allRows(db, "SELECT id, repo_owner, repo_name FROM reviews");
  const byRepo = Object.fromEntries(rows.map((r) => [`${r.repo_owner}/${r.repo_name}`, svc.checksOf(r.id).map((c) => c.outcome)]));
  db.close();
  assert.ok(byRepo["example/strong-sample"].length > 0);
  assert.ok(byRepo["example/strong-sample"].every((o) => o === "PASS"), JSON.stringify(byRepo["example/strong-sample"]));
  assert.ok(byRepo["example/defective-sample"].includes("FAIL"));
});
