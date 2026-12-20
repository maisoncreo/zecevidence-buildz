// ZCASH-012D Track B: Merkle commitments through the HTTP router (FIXTURE mode, temp keys and database).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readdirSync, statSync } from "node:fs";
import { openDb } from "../src/store/db.js";
import { createApp } from "../src/api/app.js";
import { tempDbPath } from "./helpers.js";

const SHA = "1".repeat(40);
function setup() {
  const path = tempDbPath();
  const keyDir = join(path, "..", "keys-merkle-" + Math.random().toString(36).slice(2));
  const db = openDb(path);
  const app = createApp({ db, mode: "fixture", config: { keyDir } });
  const call = (method, p, body) => app.handle({ method, path: `/api/v1${p}`, body, headers: {} });
  return { call, keyDir };
}
async function packedReview(env) {
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const id = r.body.id;
  await env.call("POST", `/reviews/${id}/evidence`);
  await env.call("POST", `/reviews/${id}/checks`);
  await env.call("POST", `/reviews/${id}/decision`, { outcome: "accepted", reviewer: "Test Reviewer", justification: "Checked by hand" });
  assert.equal((await env.call("POST", `/reviews/${id}/pack`)).status, 201);
  const pack = (await env.call("GET", `/reviews/${id}/pack`)).body;
  return { id, pack };
}

test("MA-1 commitment is created once per pack, returns the same manifest, and never re-salts", async () => {
  const env = setup();
  const { id } = await packedReview(env);
  const first = await env.call("POST", `/reviews/${id}/merkle`);
  assert.equal(first.status, 201);
  assert.equal(first.body.manifest.retroactive, true);
  const second = await env.call("POST", `/reviews/${id}/merkle`);
  assert.equal(second.status, 200);
  assert.equal(second.body.created, false);
  assert.equal(second.body.manifest.root, first.body.manifest.root);
  const got = await env.call("GET", `/reviews/${id}/merkle`);
  assert.equal(got.body.manifest.root, first.body.manifest.root);
});

test("MA-2 proof for chosen fields verifies against the parent pack; tampered proof fails", async () => {
  const env = setup();
  const { id, pack } = await packedReview(env);
  const { manifest } = (await env.call("POST", `/reviews/${id}/merkle`)).body;
  const criterion = pack.checks[0].criterion_id;
  const proof = await env.call("POST", `/reviews/${id}/merkle/proof`, { field_ids: ["review/repo", `checks/${criterion}/outcome`] });
  assert.equal(proof.status, 200);
  const ok = await env.call("POST", "/verify/merkle", { bundle: proof.body.bundle, manifest, parent_pack: pack });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body.checks));
  const tampered = JSON.parse(JSON.stringify(proof.body.bundle));
  tampered.leaves[1].value = "FAIL";
  const bad = await env.call("POST", "/verify/merkle", { bundle: tampered, manifest, parent_pack: pack });
  assert.equal(bad.body.ok, false);
});

test("MA-3 hidden salts and hidden values never appear in any commitment response", async () => {
  const env = setup();
  const { id } = await packedReview(env);
  const created = await env.call("POST", `/reviews/${id}/merkle`);
  const proof = await env.call("POST", `/reviews/${id}/merkle/proof`, { field_ids: ["review/repo"] });
  const text = JSON.stringify([created.body, proof.body]);
  assert.equal(text.includes('"witness"'), false);
  const hiddenSalt = (await env.call("POST", `/reviews/${id}/merkle/proof`, { field_ids: ["review/commit_sha"] })).body.bundle.leaves[0].salt;
  assert.equal(text.includes(hiddenSalt), false, "a hidden leaf salt must not leak through another response");
  assert.equal(JSON.stringify(created.body.manifest).includes('"salt"'), false);
});

test("MA-4 witness file is private (mode 0600) and kept under the git-ignored keys directory", async () => {
  const env = setup();
  const { id } = await packedReview(env);
  await env.call("POST", `/reviews/${id}/merkle`);
  const dir = join(env.keyDir, "merkle");
  const files = readdirSync(dir);
  const witness = files.find((f) => f.endsWith(".witness.json"));
  assert.ok(witness);
  assert.equal(statSync(join(dir, witness)).mode & 0o777, 0o600);
});

test("MA-5 proof and commitment routes refuse without a stored commitment or pack", async () => {
  const env = setup();
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const id = r.body.id;
  assert.equal((await env.call("POST", `/reviews/${id}/merkle`)).status, 409);
  assert.equal((await env.call("GET", `/reviews/${id}/merkle`)).status, 409);
  const { id: id2 } = await packedReview(env);
  assert.equal((await env.call("POST", `/reviews/${id2}/merkle/proof`, { field_ids: ["review/repo"] })).status, 409);
  const { id: id3 } = await packedReview(env);
  await env.call("POST", `/reviews/${id3}/merkle`);
  const unknown = await env.call("POST", `/reviews/${id3}/merkle/proof`, { field_ids: ["payment_status/txid"] });
  assert.equal(unknown.status, 400, "fields outside the commitment are refused as a bad request");
  assert.equal(unknown.body.error?.code ?? unknown.body.code, "field_not_committed");
  const malformed = await env.call("POST", `/reviews/${id3}/merkle/proof`, { field_ids: "review/repo" });
  assert.equal(malformed.status, 400);
});

// ZCASH-019B UAT-009: the field list the UI offers is identifiers only; a proof for a selected identifier verifies.
test("MA-9 the field list exposes identifiers only, and a proof for a selected identifier verifies against the manifest", async () => {
  const env = setup();
  const { id, pack } = await packedReview(env);
  const none = await env.call("GET", `/reviews/${id}/merkle/fields`);
  assert.equal(none.status, 200);
  assert.deepEqual(none.body, { commitment: false, field_ids: [] }, "no commitment yet: empty list, not an error");
  const made = await env.call("POST", `/reviews/${id}/merkle`);
  assert.equal(made.status, 201);
  const fields = await env.call("GET", `/reviews/${id}/merkle/fields`);
  assert.equal(fields.status, 200);
  assert.equal(fields.body.commitment, true);
  const text = JSON.stringify(fields.body);
  assert.ok(fields.body.field_ids.includes("review/repo"));
  assert.doesNotMatch(text, /salt|"value"|"hash"/, "no salts, values or hashes in the field list");
  const proof = await env.call("POST", `/reviews/${id}/merkle/proof`, { field_ids: ["review/repo"] });
  assert.equal(proof.status, 200);
  const verified = await env.call("POST", "/verify/merkle", { bundle: proof.body.bundle, manifest: made.body.manifest, parent_pack: pack });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.ok, true, "the selected proof verifies");
  const tampered = JSON.parse(JSON.stringify(proof.body.bundle));
  const leaf = tampered.leaves ? tampered.leaves[0] : null;
  if (leaf) leaf.value = "tampered";
  const bad = await env.call("POST", "/verify/merkle", { bundle: tampered, manifest: made.body.manifest, parent_pack: pack });
  assert.equal(bad.body.ok, false, "a changed value fails inclusion");
});
