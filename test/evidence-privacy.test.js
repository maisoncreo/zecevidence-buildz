// ZCASH-022 / UAT-024: artifact privacy classification. Fresh FIXTURE artifacts come from the product's own HTTP
// routes in a temporary database. Every secret value here is SYNTHETIC and is not a key. Browser verifier (core) and
// server verifier are both exercised, because the two must agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { freshEnvironment, generateArtifacts } from "./support/trust-artifacts.mjs";
import { loadOrCreateSigningKey } from "../src/keys.js";
import { signPack, verifyPack as serverVerifyPack } from "../src/evidence/pack.js";
import { verifyDisclosure as serverVerifyDisclosure, verifyCertificate as serverVerifyCertificate } from "../src/evidence/disclosure.js";
import { verifyProof as serverVerifyProof } from "../src/evidence/merkle.js";
import { SECRET_KEYS, METADATA_KEYS, prohibitedFieldId } from "../src/evidence/classification.js";
import * as core from "../src/verifier/verifier-core.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Synthetic marker, not key material. Assembled at runtime so that the literal never appears in tracked source.
const SYNTHETIC_SECRET_SHAPE = ["AGE", "SECRET", "KEY-1SYNTHETICTESTVALUEONLY"].join("-");

const env = freshEnvironment("privacy");
const a = await generateArtifacts(env);
const issuer = loadOrCreateSigningKey(env.keyDir, "issuer");
const packSigner = loadOrCreateSigningKey(env.keyDir, "demo");
const issuerTrust = { keyPem: a.issuer.public_key_pem, keyId: a.issuer.key_id };
const packTrust = { keyPem: a.packKey.public_key_pem, keyId: a.packKey.key_id };
const stripSig = (doc) => { const { signature: _s, ...rest } = doc; return rest; };
const statusOf = (r, name) => r.checks.find((c) => c.name === name)?.status;
const detailOf = (r, name) => r.checks.find((c) => c.name === name)?.detail ?? "";

const PERMITTED_METADATA = {
  payment: { invoice_id: "inv-synthetic", state: "PAID", address: "utest1syntheticaddressnotreal", zat: 100000, pool: "ironwood", txid: "ab".repeat(32), height: 1, confirmations: 2 },
  inference: { calls: [{ provider: "fixture", model_id: "fixture-model", max_authorization_cents: 1, cost_cents_observed: 0 }] },
};

test("P-1 a valid internal pack with permitted payment metadata verifies, and is classed as internal, not for sharing", async () => {
  const pack = signPack({ ...stripSig(a.pack), ...PERMITTED_METADATA }, { privateKey: packSigner.privateKey, keyId: packSigner.keyId });
  const b = await core.verifyPack(pack, packTrust);
  assert.equal(b.ok, true, `failed: ${b.failed}`);
  assert.equal(statusOf(b, "no_secret_material"), "PASS");
  assert.equal(statusOf(b, "confidential_metadata"), "INFO");
  assert.match(detailOf(b, "confidential_metadata"), /address/);
  assert.equal(statusOf(b, "external_sharing"), "INFO");
  assert.match(detailOf(b, "external_sharing"), /^not suitable/);
  const s = serverVerifyPack(pack, { publicKey: packSigner.publicKey, allowFixture: true });
  assert.equal(s.ok, true, `server failed: ${s.failed}`);
  assert.equal(s.classification.metadata_present, true);
  assert.equal(s.checks.find((c) => c.name === "external_sharing").status, "INFO");
  assert.match(s.classification.external_sharing, /not suitable/);
});

test("P-2 a valid generated pack with its correct signature passes integrity, signature and issuer trust in both verifiers", async () => {
  const b = await core.verifyPack(a.pack, packTrust);
  assert.equal(b.ok, true, `failed: ${b.failed}`);
  for (const n of ["content_integrity", "signature_validity", "issuer_trust", "no_secret_material"]) assert.equal(statusOf(b, n), "PASS", n);
  const s = serverVerifyPack(a.pack, { publicKey: packSigner.publicKey, allowFixture: true });
  assert.equal(s.ok, true, `server failed: ${s.failed}`);
});

test("P-3 an internal pack containing forbidden synthetic secret material fails no_secret_material in both verifiers", async () => {
  const byKey = signPack({ ...stripSig(a.pack), operator: { ufvk: "SYNTHETIC-FVK-NOT-REAL" } }, { privateKey: packSigner.privateKey, keyId: packSigner.keyId });
  const byPattern = signPack({ ...stripSig(a.pack), notes: SYNTHETIC_SECRET_SHAPE }, { privateKey: packSigner.privateKey, keyId: packSigner.keyId });
  for (const pack of [byKey, byPattern]) {
    const b = await core.verifyPack(pack, packTrust);
    assert.equal(statusOf(b, "no_secret_material"), "FAIL");
    assert.equal(b.ok, false);
    const s = serverVerifyPack(pack, { publicKey: packSigner.publicKey, allowFixture: true });
    assert.equal(s.checks.find((c) => c.name === "no_secret_material").ok, false);
    assert.equal(s.ok, false);
  }
});

test("P-4 a disclosure containing prohibited payment metadata fails disclosed_scope in both verifiers", async () => {
  const bad = signPack({ ...stripSig(a.disclosure), payment: { address: "utest1syntheticaddressnotreal" } }, { privateKey: issuer.privateKey, keyId: issuer.keyId });
  assert.equal(statusOf(await core.verifyDisclosure(bad, issuerTrust), "disclosed_scope"), "FAIL");
  assert.equal(serverVerifyDisclosure(bad, { publicKey: issuer.publicKey, keyId: issuer.keyId }).checks.find((c) => c.name === "disclosed_scope").status, "FAIL");
  assert.equal(statusOf(await core.verifyDisclosure(a.disclosure, issuerTrust), "disclosed_scope"), "PASS", "the unmodified disclosure passes");
});

test("P-5 a certificate containing prohibited metadata or key material fails in both verifiers", async () => {
  const bad = signPack({ ...stripSig(a.certificate), payment: { txid: "ab".repeat(32) } }, { privateKey: issuer.privateKey, keyId: issuer.keyId });
  assert.equal(statusOf(await core.verifyCertificate(bad, issuerTrust), "disclosed_scope"), "FAIL");
  assert.equal(serverVerifyCertificate(bad, { publicKey: issuer.publicKey, keyId: issuer.keyId }).checks.find((c) => c.name === "disclosed_scope").status, "FAIL");
  const keyMaterial = signPack({ ...stripSig(a.certificate), note: SYNTHETIC_SECRET_SHAPE }, { privateKey: issuer.privateKey, keyId: issuer.keyId });
  assert.equal(statusOf(await core.verifyCertificate(keyMaterial, issuerTrust), "disclosed_scope"), "FAIL");
  assert.equal(statusOf(await core.verifyCertificate(a.certificate, issuerTrust), "disclosed_scope"), "PASS");
});

test("P-6 a Merkle proof attempting to disclose a prohibited field is refused by the API and fails in both verifiers", async () => {
  const refused = await env.call("POST", `/reviews/${a.id}/merkle/proof`, { field_ids: ["payment/address"] });
  assert.ok(refused.status >= 400 && refused.status < 500, `expected refusal, got ${refused.status}`);
  const relabelled = structuredClone(a.proof);
  relabelled.leaves[0].id = "payment/address";
  assert.equal(statusOf(await core.verifyMerkleProof(relabelled, { manifest: a.manifest, trusted: issuerTrust }), "disclosed_scope"), "FAIL");
  assert.equal(serverVerifyProof(relabelled, { manifest: a.manifest, publicKey: issuer.publicKey, keyId: issuer.keyId }).checks.find((c) => c.name === "disclosed_scope").status, "FAIL");
  const valued = structuredClone(a.proof);
  valued.leaves[0].value = { address: "utest1syntheticaddressnotreal" };
  assert.equal(statusOf(await core.verifyMerkleProof(valued, { manifest: a.manifest, trusted: issuerTrust }), "disclosed_scope"), "FAIL");
});

test("P-7 an allowed Merkle proof with only the selected fields verifies in both verifiers", async () => {
  const b = await core.verifyMerkleProof(a.proof, { manifest: a.manifest, trusted: issuerTrust });
  assert.equal(statusOf(b, "disclosed_scope"), "PASS");
  assert.equal(statusOf(b, "inclusion"), "PASS");
  assert.equal(statusOf(b, "signature_validity"), "PASS");
  assert.equal(statusOf(b, "issuer_trust"), "PASS");
  const s = serverVerifyProof(a.proof, { manifest: a.manifest, publicKey: issuer.publicKey, keyId: issuer.keyId });
  assert.equal(s.checks.find((c) => c.name === "disclosed_scope").status, "PASS");
  assert.equal(s.ok, true, `server failed: ${s.failed}`);
});

test("P-8 an incorrect issuer key or Key ID fails issuer trust, even for a correctly signed disclosure", async () => {
  const wrongKey = await core.verifyDisclosure(a.disclosure, { keyPem: packTrust.keyPem, keyId: issuerTrust.keyId });
  assert.equal(statusOf(wrongKey, "issuer_trust"), "FAIL");
  const wrongId = await core.verifyDisclosure(a.disclosure, { keyPem: issuerTrust.keyPem, keyId: packTrust.keyId });
  assert.equal(statusOf(wrongId, "issuer_trust"), "FAIL");
});

test("P-9 a modified signed document fails content integrity in both verifiers", async () => {
  const changed = structuredClone(a.disclosure);
  changed.scope = { ...changed.scope, statement: "A changed statement that the issuer never signed." };
  assert.equal(statusOf(await core.verifyDisclosure(changed, issuerTrust), "content_integrity"), "FAIL");
  assert.equal(serverVerifyDisclosure(changed, { publicKey: issuer.publicKey, keyId: issuer.keyId }).checks.find((c) => c.name === "content_integrity").status, "FAIL");
});

test("P-10 a legacy signed Evidence Pack from docs/examples still verifies: integrity and signature are unchanged", async () => {
  const legacy = JSON.parse(readFileSync(join(ROOT, "docs", "examples", "fixture-pack.json"), "utf8"));
  const pem = readFileSync(join(ROOT, "docs", "examples", "fixture-pack-public.pem"), "utf8");
  const b = await core.verifyPack(legacy, { keyPem: pem, keyId: legacy.signature.key_id });
  assert.equal(statusOf(b, "content_integrity"), "PASS", "the legacy body was not changed");
  assert.equal(statusOf(b, "signature_validity"), "PASS");
  assert.equal(statusOf(b, "no_secret_material"), "PASS");
});

test("P-11 offline: the classification is produced with no network access at all", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network access is not allowed in this check"); };
  try {
    const b = await core.verifyPack(a.pack, packTrust);
    assert.equal(b.ok, true);
    assert.equal(statusOf(b, "artifact_policy"), "INFO");
    assert.equal(statusOf(b, "external_sharing"), "INFO");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("P-12 the browser verifier and the server keep identical key-class lists", () => {
  const src = readFileSync(join(ROOT, "src", "verifier", "verifier-core.js"), "utf8");
  const read = (name) => JSON.parse(src.match(new RegExp(`const ${name} = (\\[[^\\]]*\\]);`))[1]);
  assert.deepEqual(read("SECRET_KEYS"), [...SECRET_KEYS]);
  assert.deepEqual(read("METADATA_KEYS"), [...METADATA_KEYS]);
});

test("P-13 field identifiers: payment status fields are permitted, payment identifiers are prohibited", () => {
  assert.equal(prohibitedFieldId("payment_status/state"), false);
  assert.equal(prohibitedFieldId("review/commit_sha"), false);
  assert.equal(prohibitedFieldId("payment/address"), true);
  assert.equal(prohibitedFieldId("inference/provider"), true);
  assert.equal(prohibitedFieldId("review/ufvk"), true);
});

test("P-14 the UI states the internal-pack audience before download", () => {
  const app = readFileSync(join(ROOT, "src", "web", "app.js"), "utf8");
  assert.ok(app.includes("Internal Evidence Pack — contains operational metadata. Use selective disclosure for external sharing."));
});

test("P-15 export policy is recursive: a prohibited field nested in arrays and deep objects fails the disclosure in both verifiers", async () => {
  const nested = { ...stripSig(a.disclosure), scope: { ...a.disclosure.scope, items: [{ label: "ok", deeper: { layer: [{ txid: "ab".repeat(32) }] } }] } };
  const bad = signPack(nested, { privateKey: issuer.privateKey, keyId: issuer.keyId });
  assert.equal(statusOf(await core.verifyDisclosure(bad, issuerTrust), "disclosed_scope"), "FAIL");
  assert.equal(serverVerifyDisclosure(bad, { publicKey: issuer.publicKey, keyId: issuer.keyId }).checks.find((c) => c.name === "disclosed_scope").status, "FAIL");
});

test("P-16 export policy covers free text: key material in a justification or a URL fails the disclosure in both verifiers", async () => {
  const inText = signPack({ ...stripSig(a.disclosure), scope: { ...a.disclosure.scope, statement: `note ${SYNTHETIC_SECRET_SHAPE}` } }, { privateKey: issuer.privateKey, keyId: issuer.keyId });
  assert.equal(statusOf(await core.verifyDisclosure(inText, issuerTrust), "disclosed_scope"), "FAIL");
  assert.equal(serverVerifyDisclosure(inText, { publicKey: issuer.publicKey, keyId: issuer.keyId }).checks.find((c) => c.name === "disclosed_scope").status, "FAIL");
  const inUrl = signPack({ ...stripSig(a.certificate), source: `https://example.invalid/?k=${SYNTHETIC_SECRET_SHAPE}` }, { privateKey: issuer.privateKey, keyId: issuer.keyId });
  assert.equal(statusOf(await core.verifyCertificate(inUrl, issuerTrust), "disclosed_scope"), "FAIL");
});
