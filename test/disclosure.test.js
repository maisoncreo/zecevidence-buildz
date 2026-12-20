// ZCASH-012 C1/C2: selective disclosure and completion certificates (FIXTURE, through the HTTP router).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { openDb } from "../src/store/db.js";
import { createApp } from "../src/api/app.js";
import { tempDbPath } from "./helpers.js";
import { loadPublicKey } from "../src/keys.js";
import { signDisclosure, verifyDisclosure, verifyCertificate, FIELDS } from "../src/evidence/disclosure.js";

const SHA = "1".repeat(40);
function setup() {
  const path = tempDbPath();
  const keyDir = join(path, "..", "keys-" + Math.random().toString(36).slice(2));
  const db = openDb(path);
  const app = createApp({ db, mode: "fixture", config: { keyDir } });
  const call = (method, p, body) => app.handle({ method, path: `/api/v1${p}`, body, headers: {} });
  return { db, app, call, keyDir };
}
async function reviewWithPack(env, outcome = "accepted") {
  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA });
  const id = r.body.id;
  await env.call("POST", `/reviews/${id}/evidence`);
  await env.call("POST", `/reviews/${id}/checks`);
  await env.call("POST", `/reviews/${id}/decision`, { outcome, reviewer: "Test Reviewer", justification: "Checked by hand" });
  const packed = await env.call("POST", `/reviews/${id}/pack`);
  assert.equal(packed.status, 201);
  const pack = (await env.call("GET", `/reviews/${id}/pack`)).body;
  return { id, pack };
}
const issuerPub = (env) => loadPublicKey(env.keyDir, "issuer");

test("D-1 a preview contains only the selected sections and never payment or cost fields", async () => {
  const env = setup();
  const { id } = await reviewWithPack(env);
  const sel = { sections: ["review", "checks", "evidence", "decision", "payment_status"], evidence_ids: [] };
  const pv = await env.call("POST", `/reviews/${id}/disclosure/preview`, { ...sel });
  assert.equal(pv.status, 400, "checks cite evidence, so the cited records must be selected");
  const withEvidence = (await env.call("GET", `/reviews/${id}/pack`)).body.evidence.map((e) => e.id);
  const pv2 = await env.call("POST", `/reviews/${id}/disclosure/preview`, { sections: ["review", "checks", "evidence", "decision", "payment_status"], evidence_ids: withEvidence });
  assert.equal(pv2.status, 200);
  const text = JSON.stringify(pv2.body.preview);
  for (const forbidden of ['"address"', '"txid"', '"paid_txid"', '"zat"', '"confirmations"', '"cost_cents_observed"', '"provider"', '"model_id"', '"order_id"']) {
    assert.equal(text.includes(forbidden), false, `${forbidden} must not be disclosed`);
  }
  assert.ok(pv2.body.preview.scope.excluded.includes("payment address"), "the exclusions are stated in the scope");
  assert.deepEqual(Object.keys(pv2.body.preview.disclosed.payment_status), ["state"], "no payment fields: state only when there is no payment");
});

test("D-2 a field outside the allowlist, an unknown section, or an uncited evidence set is refused", async () => {
  const env = setup();
  const { id, pack } = await reviewWithPack(env);
  const ids = pack.evidence.map((e) => e.id);
  const badField = await env.call("POST", `/reviews/${id}/disclosure/preview`, { sections: ["evidence"], evidence_ids: ids, fields: { evidence: ["excerpt"] } });
  assert.equal(badField.status, 400);
  assert.equal(badField.body.error.code, "invalid_disclosure");
  assert.equal((await env.call("POST", `/reviews/${id}/disclosure/preview`, { sections: ["secrets"], evidence_ids: [] })).status, 400);
  assert.equal((await env.call("POST", `/reviews/${id}/disclosure/preview`, { sections: ["evidence"], evidence_ids: ["ev_not_in_pack"] })).status, 400);
  const uncited = await env.call("POST", `/reviews/${id}/disclosure/preview`, { sections: ["checks", "evidence"], evidence_ids: [] });
  assert.equal(uncited.status, 400, "checks cite records that are not selected: refused, not silently widened");
});

test("D-3 a signed disclosure verifies: integrity, signature, issuer, scope and parent binding all PASS", async () => {
  const env = setup();
  const { id, pack } = await reviewWithPack(env);
  const ids = pack.evidence.map((e) => e.id);
  const res = await env.call("POST", `/reviews/${id}/disclosure`, { sections: ["review", "checks", "evidence", "findings", "decision", "payment_status"], evidence_ids: ids });
  assert.equal(res.status, 201);
  const pub = issuerPub(env);
  const v = verifyDisclosure(res.body, { publicKey: pub.publicKey, keyId: pub.keyId, parentPack: pack });
  assert.equal(v.ok, true, JSON.stringify(v.failed));
  assert.ok(["content_integrity", "signature_validity", "issuer_trust", "disclosed_scope", "evidence_references", "parent_binding"].every((n) => v.checks.find((c) => c.name === n).status === "PASS"));
  const v2 = verifyDisclosure(res.body, { publicKey: pub.publicKey, keyId: pub.keyId });
  assert.equal(v2.checks.find((c) => c.name === "parent_binding").status, "NOT_CHECKED", "without the parent, binding is not claimed");
});

test("D-4 tampering is detected: edited content, substituted issuer, altered parent, and an edited parent record", async () => {
  const env = setup();
  const { id, pack } = await reviewWithPack(env);
  const ids = pack.evidence.map((e) => e.id);
  const doc = (await env.call("POST", `/reviews/${id}/disclosure`, { sections: ["review", "checks", "evidence"], evidence_ids: ids })).body;
  const pub = issuerPub(env);
  const opts = { publicKey: pub.publicKey, keyId: pub.keyId, parentPack: pack };

  const edited = structuredClone(doc);
  edited.disclosed.checks[0].reason = "edited after signing";
  const vEdited = verifyDisclosure(edited, opts);
  assert.equal(vEdited.ok, false);
  assert.ok(vEdited.failed.includes("content_integrity") && vEdited.failed.includes("signature_validity"));

  const other = generateKeyPairSync("ed25519");
  const { signature: _ignored, ...unsigned } = doc;
  const forged = signDisclosure(structuredClone(unsigned), { privateKey: other.privateKey, keyId: "attacker-key" });
  const vForged = verifyDisclosure(forged, opts);
  assert.equal(vForged.ok, false, "a valid signature from another key is not trusted");
  assert.ok(vForged.failed.includes("issuer_trust"));

  const alteredParent = structuredClone(pack);
  alteredParent.review.commit_sha = "2".repeat(40);
  assert.ok(verifyDisclosure(doc, { ...opts, parentPack: alteredParent }).failed.includes("parent_binding"));

  const recordEdited = structuredClone(pack);
  recordEdited.evidence[0].path = "changed/path.txt";
  const vRecord = verifyDisclosure(doc, { ...opts, parentPack: recordEdited });
  assert.ok(vRecord.failed.includes("parent_binding"), "a disclosed record that differs from the parent is caught");
});

test("D-5 evidence changed after the pack was signed is refused (pack_changed), and a review with no pack is refused (pack_required)", async () => {
  const env = setup();
  const { id } = await reviewWithPack(env);
  env.db.prepare("UPDATE evidence_packs SET body_sha256 = ? WHERE review_id = ?").run("f".repeat(64), id);
  const changed = await env.call("POST", `/reviews/${id}/disclosure/preview`, { sections: ["review"] });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, "pack_changed");

  const r = await env.call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: SHA, criteria: { criteria_version: "nopack-v1", items: [{ id: "A", title: "readme exists", check: { type: "file_exists", path: "README.md" } }] } });
  const noPack = await env.call("POST", `/reviews/${r.body.id}/disclosure/preview`, { sections: ["review"] });
  assert.equal(noPack.status, 409);
  assert.equal(noPack.body.error.code, "pack_required");
});

test("C-1 a certificate is refused for a rejected or needs-work decision", async () => {
  const env = setup();
  const { id } = await reviewWithPack(env, "needs_work");
  const res = await env.call("POST", `/reviews/${id}/certificate`);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, "not_accepted");
});

test("C-2 an accepted review yields a certificate that verifies, names the pack and states its limits", async () => {
  const env = setup();
  const { id, pack } = await reviewWithPack(env);
  const res = await env.call("POST", `/reviews/${id}/certificate`);
  assert.equal(res.status, 201);
  const cert = res.body;
  assert.equal(cert.decision.outcome, "accepted");
  assert.equal(cert.decision.reviewer, "Test Reviewer");
  assert.equal(cert.evidence_pack.body_sha256, pack.signature.body_sha256);
  assert.ok(cert.limitations.some((l) => /Not a formal security audit/.test(l)));
  const pub = issuerPub(env);
  const v = verifyCertificate(cert, { publicKey: pub.publicKey, keyId: pub.keyId, packBodySha256: pack.signature.body_sha256 });
  assert.equal(v.ok, true, JSON.stringify(v.failed));
  const altered = structuredClone(cert);
  altered.decision.outcome = "accepted_with_changes";
  assert.equal(verifyCertificate(altered, { publicKey: pub.publicKey, keyId: pub.keyId }).ok, false);
  const tamperedPack = structuredClone(pack);
  tamperedPack.review.commit_sha = "3".repeat(40);
  const viaRoute = await env.call("POST", "/verify/certificate", { document: cert, parent_pack: tamperedPack });
  assert.ok(viaRoute.body.failed.includes("pack_binding"), "a changed pack with its old signature block is not accepted as the certified pack");
  const otherPack = verifyCertificate(cert, { publicKey: pub.publicKey, keyId: pub.keyId, packBodySha256: "0".repeat(64) });
  assert.ok(otherPack.failed.includes("pack_binding"));
});

test("C-3 the public verification route uses only the issuer public key, and reports separate outcomes", async () => {
  const env = setup();
  const { id, pack } = await reviewWithPack(env);
  const cert = (await env.call("POST", `/reviews/${id}/certificate`)).body;
  const v = await env.call("POST", "/verify/certificate", { document: cert, parent_pack: pack });
  assert.equal(v.status, 200);
  // ZCASH-021: provenance is now a signed, checked statement
  assert.deepEqual(v.body.checks.map((c) => c.name).sort(), ["content_integrity", "decision_accepted", "issuer_trust", "limitations_present", "pack_binding", "provenance_stated", "signature_validity", "format", "disclosed_scope"].sort());
  const d = await env.call("POST", "/verify/disclosure", { document: { format: "x" } });
  assert.equal(d.body.ok, false);
  assert.ok(FIELDS.evidence.includes("content_sha256"));
});
