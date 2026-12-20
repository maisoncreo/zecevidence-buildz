// ZCASH-015C: the read-only Evidence Seal route. FIXTURE data only. No network, no wallet, no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { openDb } from "../src/store/db.js";
import { createApp } from "../src/api/app.js";
import { tempDbPath } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ex = (name) => JSON.parse(readFileSync(join(ROOT, "docs", "examples", name), "utf8"));
const SHA = "1".repeat(40);
const call = (app, method, path, body, headers = {}) => app.handle({ method, path: `/api/v1${path}`, body, headers });
const workdir = () => mkdtempSync(join(tmpdir(), "zec-seal-api-"));

async function fixtureReview(app) {
  const r = await call(app, "POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  assert.equal(r.status, 201);
  return r.body.id;
}

test("SA-1 with no receipt configured, the route says so and returns no seal", async () => {
  const db = openDb(tempDbPath());
  const app = createApp({ db, mode: "fixture", config: {} });
  const id = await fixtureReview(app);
  const r = await call(app, "GET", `/reviews/${id}/seal`);
  assert.equal(r.status, 200);
  assert.equal(r.body.seal, null);
  assert.match(r.body.note, /no Evidence Seal receipt is configured/);
});

test("SA-2 a receipt that names a pack this review does not hold is reported as not bound, never as bound", async () => {
  const dir = workdir();
  const file = join(dir, "receipt.json");
  writeFileSync(file, JSON.stringify(ex("seal-receipt-fixture.json")));
  const db = openDb(tempDbPath());
  const app = createApp({ db, mode: "fixture", config: { sealReceiptPath: file } });
  const id = await fixtureReview(app);
  const r = await call(app, "GET", `/reviews/${id}/seal`);
  assert.equal(r.status, 200);
  assert.equal(r.body.bound_to_this_review, false);
  assert.match(r.body.note, /not a signed pack of this review/);
});

test("SA-3 a receipt bound to a signed pack of this review passes the binding check", async () => {
  const dir = workdir();
  const file = join(dir, "receipt.json");
  const receipt = ex("seal-receipt-fixture.json");
  writeFileSync(file, JSON.stringify(receipt));
  const db = openDb(tempDbPath());
  const app = createApp({ db, mode: "fixture", config: { sealReceiptPath: file } });
  const id = await fixtureReview(app);
  db.prepare("INSERT INTO evidence_packs (id, review_id, body_sha256, signature_ed25519, signing_key_id, status, created_at) VALUES (?,?,?,?,?,?,?)")
    .run("pack_seal_test", id, receipt.bound_to.pack_sha256, "AA", "fixture-key", "signed", new Date().toISOString());
  const r = await call(app, "GET", `/reviews/${id}/seal`);
  assert.equal(r.body.bound_to_this_review, true);
  const binding = r.body.evidence.checks.find((c) => c.name === "pack_binding");
  assert.equal(binding.ok, true);
  assert.equal(r.body.evidence.checks.find((c) => c.name === "receipt_integrity").ok, true);
});

test("SA-4 a tampered receipt file is refused with a reason, and no seal is returned", async () => {
  const dir = workdir();
  const file = join(dir, "receipt.json");
  // Changed after writing: the digest no longer matches, so the route must refuse it.
  const t = ex("seal-receipt-fixture.json");
  t.network = "mainnet";
  writeFileSync(file, JSON.stringify(t));
  const db = openDb(tempDbPath());
  const app = createApp({ db, mode: "fixture", config: { sealReceiptPath: file } });
  const id = await fixtureReview(app);
  const r = await call(app, "GET", `/reviews/${id}/seal`);
  assert.equal(r.body.seal, null);
  assert.match(r.body.note, /failed its integrity check/);
  assert.equal(JSON.stringify(r.body).includes("mainnet"), false, "the changed value is not echoed back");
});

test("SA-5 the route never returns the commitment salt, even when the operator configures an opening", async () => {
  const dir = workdir();
  const file = join(dir, "receipt.json");
  const opening = join(dir, "opening.json");
  writeFileSync(file, JSON.stringify(ex("seal-receipt-fixture.json")));
  const o = ex("seal-opening-fixture.json");
  writeFileSync(opening, JSON.stringify(o));
  const db = openDb(tempDbPath());
  const app = createApp({ db, mode: "fixture", config: { sealReceiptPath: file, sealOpeningPath: opening } });
  const id = await fixtureReview(app);
  const r = await call(app, "GET", `/reviews/${id}/seal`);
  const text = JSON.stringify(r.body);
  assert.equal(text.includes(o.salt_hex), false, "the salt must not appear in any response");
  assert.equal(text.includes('"document"'), false, "the opening document must not appear in any response");
  const commit = r.body.evidence.checks.find((c) => c.name === "commitment_recomputation");
  assert.equal(commit.ok, true, "the opening reproduces the commitment; the pack binding is reported separately, as not bound");
  assert.equal(r.body.bound_to_this_review, false);
});

test("SA-6 a missing receipt file is reported without leaking the path", async () => {
  const db = openDb(tempDbPath());
  const app = createApp({ db, mode: "fixture", config: { sealReceiptPath: join(workdir(), "absent.json") } });
  const id = await fixtureReview(app);
  const r = await call(app, "GET", `/reviews/${id}/seal`);
  assert.equal(r.body.seal, null);
  assert.equal(JSON.stringify(r.body).includes("absent.json"), false);
});
