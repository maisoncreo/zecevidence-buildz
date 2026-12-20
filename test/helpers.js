import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/store/db.js";
import { ZecEvidence } from "../src/services/zecevidence.js";
import { FixtureAddressProvider } from "../src/services/addressFixture.js";
import { FixtureSource } from "../src/evidence/collector.js";
import { FixtureWatchOnly } from "../src/chain/watchonly.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const load = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
export const criteria = () => load("fixtures/criteria.json");

let clock = Date.parse("2026-12-19T12:00:00Z");
export function tick(ms = 1000) { clock += ms; }
export const now = () => new Date(clock).toISOString();

export function tempDbPath() {
  return join(mkdtempSync(join(tmpdir(), "zec-test-")), "z.sqlite");
}

export function makeService(path = tempDbPath()) {
  const db = openDb(path);
  const svc = new ZecEvidence({ db, now, addressProvider: new FixtureAddressProvider("fixture-addr"), mode: "fixture" });
  return { svc, db, path };
}

export async function checkedReview(svc, snapshotName = "strong") {
  const snapshot = load(`fixtures/repos/${snapshotName}.json`);
  const review = svc.createReview({ repo: snapshot.label.split(" ")[0], commit_sha: snapshot.commit.sha, criteria: criteria(), mode: "fixture" });
  await svc.collectEvidence(review.id, new FixtureSource(snapshot));
  svc.runChecks(review.id);
  return review;
}

export function output({ txid, height, zat = 100000, pool = "ironwood", toAddress }) {
  return { txid, height, zat, pool, toAddress };
}

export const TX1 = "aa".repeat(32);
export const TX2 = "bb".repeat(32);
export const TX3 = "cc".repeat(32);
export { FixtureWatchOnly };
