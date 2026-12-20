// ZCASH-021 / UAT-023: issuer trust for freshly generated FIXTURE documents, verified by the offline verifier core
// (the same code the standalone HTML verifier runs). Fresh artifacts come from the product workflow with their own
// temporary key directory. Correct keys must pass; wrong keys, wrong Key IDs, tampering, substitution and embedded
// untrusted keys must fail. Nothing here reads the project's keys/ directory.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { verifyPack, verifyDisclosure, verifyCertificate, verifyMerkleProof, verifyManifest, canonicalize } from "../src/verifier/verifier-core.js";
import { freshEnvironment, generateArtifacts } from "./support/trust-artifacts.mjs";
import { pemFingerprint } from "../src/keys.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_ISSUER_PEM = readFileSync(join(ROOT, "docs", "examples", "issuer-public.pem"), "utf8");
const STATIC_PACK_PEM = readFileSync(join(ROOT, "docs", "examples", "fixture-pack-public.pem"), "utf8");

let A; // artifacts for the strong sample
let B; // artifacts for the defective sample, used for substitution cases
before(async () => {
  const env = freshEnvironment("issuer-trust");
  A = await generateArtifacts(env, { repo: "example/strong-sample" });
  B = await generateArtifacts(env, { repo: "example/defective-sample", reviewer: "Other Reviewer" });
});

const trustIssuer = () => ({ keyPem: A.issuer.public_key_pem, keyId: A.issuer.key_id });
const trustPack = () => ({ keyPem: A.packKey.public_key_pem, keyId: A.packKey.key_id });
const status = (r, name) => r.checks.find((c) => c.name === name)?.status;
const clone = (x) => JSON.parse(JSON.stringify(x));
const sha = (s) => createHash("sha256").update(s).digest("hex");

test("IT-0 the active issuer key and the static example key are different keys with the same Key ID", () => {
  assert.equal(A.issuer.key_id, "issuer-ed25519-local");
  assert.equal(STATIC_ISSUER_PEM.includes("BEGIN PUBLIC KEY"), true);
  assert.notEqual(A.issuer.sha256_pem, sha(STATIC_ISSUER_PEM), "fingerprints must differ: they are not one key");
  assert.equal(A.issuer.sha256_pem, pemFingerprint(A.issuer.public_key_pem));
  assert.notEqual(A.packKey.sha256_pem, sha(STATIC_PACK_PEM));
});

test("IT-1 evidence pack verifies with its own pack key", async () => {
  const r = await verifyPack(A.pack, trustPack());
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.status !== "PASS")));
});

test("IT-2 completion certificate verifies with the issuer key and names its pack, and states FIXTURE provenance", async () => {
  const r = await verifyCertificate(A.certificate, trustIssuer(), A.pack);
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.status === "FAIL")));
  assert.equal(status(r, "signature_validity"), "PASS");
  assert.equal(status(r, "issuer_trust"), "PASS");
  assert.equal(status(r, "pack_binding"), "PASS");
  assert.equal(status(r, "provenance_stated"), "PASS");
  assert.match(r.checks.find((c) => c.name === "provenance_stated").detail, /FIXTURE/);
});

test("IT-3 selective disclosure verifies with the issuer key and the parent pack", async () => {
  const r = await verifyDisclosure(A.disclosure, trustIssuer(), A.pack);
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.status === "FAIL")));
});

test("IT-4 commitment manifest verifies with the issuer key", async () => {
  const r = await verifyManifest(A.manifest, trustIssuer());
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.status !== "PASS")));
});

test("IT-5 Merkle inclusion proof verifies against the signed manifest and the parent pack", async () => {
  const r = await verifyMerkleProof(A.proof, { manifest: A.manifest, trusted: trustIssuer(), parentPack: A.pack });
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.status !== "PASS")));
  assert.equal(status(r, "inclusion"), "PASS");
});

test("IT-6 the static example issuer key is refused for documents this server signed", async () => {
  const wrong = { keyPem: STATIC_ISSUER_PEM, keyId: "issuer-ed25519-local" };
  const cert = await verifyCertificate(A.certificate, wrong, A.pack);
  assert.equal(cert.ok, false);
  assert.equal(status(cert, "signature_validity"), "FAIL");
  assert.equal(status(cert, "issuer_trust"), "FAIL");
  const manifest = await verifyManifest(A.manifest, wrong);
  assert.equal(status(manifest, "manifest_signature"), "FAIL");
  assert.equal(status(manifest, "issuer_trust"), "FAIL");
  const proof = await verifyMerkleProof(A.proof, { manifest: A.manifest, trusted: wrong, parentPack: A.pack });
  assert.equal(proof.ok, false);
  assert.equal(status(proof, "inclusion"), "PASS", "the inclusion path itself is still consistent; only the signature is refused");
  const pack = await verifyPack(A.pack, { keyPem: STATIC_PACK_PEM, keyId: "demo-ed25519-local" });
  assert.equal(pack.ok, false, "the static demo pack key does not verify this pack");
});

test("IT-7 a correct key with a wrong Key ID is refused", async () => {
  const r = await verifyCertificate(A.certificate, { keyPem: A.issuer.public_key_pem, keyId: "demo-ed25519-local" }, A.pack);
  assert.equal(r.ok, false);
  assert.equal(status(r, "issuer_trust"), "FAIL");
  const m = await verifyManifest(A.manifest, { keyPem: A.issuer.public_key_pem, keyId: "issuer-ed25519-wrong" });
  assert.equal(status(m, "issuer_trust"), "FAIL");
});

test("IT-8 a modified disclosed value fails inclusion", async () => {
  const bundle = clone(A.proof);
  const leaf = bundle.leaves.find((l) => l.id === "review/repo");
  leaf.value = "example/other-repo";
  const r = await verifyMerkleProof(bundle, { manifest: A.manifest, trusted: trustIssuer(), parentPack: A.pack });
  assert.equal(r.ok, false);
  assert.equal(status(r, "inclusion"), "FAIL");
});

test("IT-9 a modified sibling hash in the proof path fails inclusion", async () => {
  const bundle = clone(A.proof);
  const leaf = bundle.leaves.find((l) => l.id === "decision/outcome");
  leaf.proof[0].hash = "0".repeat(64);
  const r = await verifyMerkleProof(bundle, { manifest: A.manifest, trusted: trustIssuer(), parentPack: A.pack });
  assert.equal(r.ok, false);
  assert.equal(status(r, "inclusion"), "FAIL");
});

test("IT-10 a modified signature fails", async () => {
  const cert = clone(A.certificate);
  const bytes = Buffer.from(cert.signature.sig, "base64");
  bytes[0] ^= 0x01;
  cert.signature.sig = bytes.toString("base64");
  const r = await verifyCertificate(cert, trustIssuer(), A.pack);
  assert.equal(r.ok, false);
  assert.equal(status(r, "signature_validity"), "FAIL");
  const m = clone(A.manifest);
  const mb = Buffer.from(m.signature.sig, "base64");
  mb[0] ^= 0x01;
  m.signature.sig = mb.toString("base64");
  assert.equal(status(await verifyManifest(m, trustIssuer()), "manifest_signature"), "FAIL");
});

test("IT-11 a substituted manifest (another review's commitment) fails the proof", async () => {
  const r = await verifyMerkleProof(A.proof, { manifest: B.manifest, trusted: trustIssuer(), parentPack: A.pack });
  assert.equal(r.ok, false);
});

test("IT-12 a substituted parent evidence pack fails the binding checks", async () => {
  const cert = await verifyCertificate(A.certificate, trustIssuer(), B.pack);
  assert.equal(cert.ok, false);
  assert.equal(status(cert, "pack_binding"), "FAIL");
  const proof = await verifyMerkleProof(A.proof, { manifest: A.manifest, trusted: trustIssuer(), parentPack: B.pack });
  assert.equal(proof.ok, false);
});

test("IT-13 a public key embedded in an untrusted document is never used for trust", async () => {
  const attacker = generateKeyPairSync("ed25519");
  const attackerPem = attacker.publicKey.export({ type: "spki", format: "pem" });
  const forged = clone(A.certificate);
  forged.decision.reviewer = "Forged Reviewer";
  // The attacker embeds a key and signs the whole body, including the embedded key, with it.
  forged.public_key_pem = attackerPem;
  forged.issuer_public_key = { key_id: "issuer-ed25519-local", public_key_pem: attackerPem };
  const { signature, ...body } = forged;
  const hash = sha(canonicalize(body));
  forged.signature = { alg: "Ed25519", key_id: "issuer-ed25519-local", body_sha256: hash, sig: sign(null, Buffer.from(hash, "utf8"), attacker.privateKey).toString("base64") };
  const pinned = await verifyCertificate(forged, trustIssuer(), A.pack);
  assert.equal(pinned.ok, false, "a self-signed document with an embedded key must not pass against the pinned key");
  assert.equal(status(pinned, "signature_validity"), "FAIL");
  assert.equal(status(pinned, "issuer_trust"), "FAIL");
  // Supplying the attacker's key as the trusted key is the caller's own choice; the verifier only checks the key it is given.
  const selfTrusted = await verifyCertificate(forged, { keyPem: attackerPem, keyId: "issuer-ed25519-local" }, A.pack);
  assert.equal(status(selfTrusted, "signature_validity"), "PASS", "the check is only as trustworthy as the key the user pinned");
});

test("IT-14 verification makes no network request", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => { calls += 1; throw new Error("network disabled for this test"); };
  try {
    assert.equal((await verifyCertificate(A.certificate, trustIssuer(), A.pack)).ok, true);
    assert.equal((await verifyMerkleProof(A.proof, { manifest: A.manifest, trusted: trustIssuer(), parentPack: A.pack })).ok, true);
    assert.equal((await verifyPack(A.pack, trustPack())).ok, true);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);
});

test("IT-15 the public key endpoint returns public keys and fingerprints only, and never private material", async () => {
  const env = freshEnvironment("keys-endpoint");
  await generateArtifacts(env, { repo: "example/strong-sample" }); // creates the signing keys
  const r = await env.call("GET", "/keys");
  assert.equal(r.status, 200);
  const text = JSON.stringify(r.body);
  assert.equal(/PRIVATE KEY/.test(text), false, "no private key material may be returned");
  const issuer = r.body.keys.find((k) => k.role === "issuer");
  assert.equal(issuer.present, true);
  assert.equal(issuer.sha256_pem, pemFingerprint(issuer.public_key_pem));
  assert.equal(issuer.key_id, "issuer-ed25519-local");
  assert.equal(r.body.keys.some((k) => k.role === "live"), false, "a fixture server does not list live keys");
  assert.match(r.body.note, /does not by itself establish trust/);
});
