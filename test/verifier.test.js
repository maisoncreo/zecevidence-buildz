// ZCASH-012D Track C: the standalone verifier core, run against artifacts created by the server (FIXTURE examples).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  verifyPack, verifyDisclosure, verifyCertificate, verifyMerkleProof, verifyManifest, verifySeal, canonicalize, detectType,
} from "../src/verifier/verifier-core.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ex = (name) => JSON.parse(readFileSync(join(ROOT, "docs/examples", name), "utf8"));
const pem = (name) => readFileSync(join(ROOT, "docs/examples", name), "utf8");
const ISSUER = () => ({ keyPem: pem("issuer-public.pem"), keyId: "issuer-ed25519-local" });
const PACK_KEY = () => ({ keyPem: pem("fixture-pack-public.pem"), keyId: "demo-ed25519-local" });
const status = (r, name) => r.checks.find((c) => c.name === name)?.status;

test("V-1 the offline core accepts the server-created certificate and disclosure with the trusted key", async () => {
  const cert = await verifyCertificate(ex("valid-certificate.json"), ISSUER(), ex("fixture-pack.json"));
  assert.equal(cert.ok, true, JSON.stringify(cert.checks));
  assert.equal(status(cert, "pack_binding"), "PASS");
  const disc = await verifyDisclosure(ex("valid-disclosure.json"), ISSUER(), ex("fixture-pack.json"));
  assert.equal(disc.ok, true, JSON.stringify(disc.checks));
  assert.equal(status(disc, "parent_binding"), "PASS");
});

test("V-2 a server-created evidence pack verifies with its pack key", async () => {
  const r = await verifyPack(ex("fixture-pack.json"), PACK_KEY());
  assert.equal(r.ok, true, JSON.stringify(r.checks));
});

test("V-3 tampered certificate and disclosure fail content integrity", async () => {
  const cert = await verifyCertificate(ex("tampered-certificate.json"), ISSUER(), ex("fixture-pack.json"));
  assert.equal(cert.ok, false);
  assert.equal(status(cert, "content_integrity"), "FAIL");
  const disc = await verifyDisclosure(ex("tampered-disclosure.json"), ISSUER(), ex("fixture-pack.json"));
  assert.equal(disc.ok, false);
  assert.equal(status(disc, "content_integrity"), "FAIL");
});

test("V-4 without a trusted key the document cannot be trusted, even though its own key ID is present", async () => {
  const wrongKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  const r = await verifyCertificate(ex("valid-certificate.json"), { keyPem: wrongKey, keyId: "issuer-ed25519-local" });
  assert.equal(status(r, "signature_validity"), "FAIL");
  assert.equal(status(r, "issuer_trust"), "FAIL");
  const noKey = await verifyCertificate(ex("valid-certificate.json"), { keyPem: "", keyId: "" });
  assert.equal(noKey.ok, false);
});

test("V-5 a different key ID is not trusted even with a valid signature", async () => {
  const r = await verifyCertificate(ex("valid-certificate.json"), { keyPem: pem("issuer-public.pem"), keyId: "someone-else" });
  assert.equal(status(r, "issuer_trust"), "FAIL");
  assert.equal(status(r, "signature_validity"), "PASS", "signature is valid, but the signer is not the one trusted");
});

test("V-6 a document signed by an attacker key carrying the issuer key ID fails signature validity", async () => {
  const attacker = generateKeyPairSync("ed25519");
  const doc = ex("valid-certificate.json");
  const { signature, ...body } = doc;
  const hash = createHash("sha256").update(canonicalize(body)).digest("hex");
  const sig = sign(null, Buffer.from(hash, "utf8"), attacker.privateKey).toString("base64");
  const forged = { ...body, signature: { alg: "Ed25519", key_id: "issuer-ed25519-local", body_sha256: hash, sig } };
  const r = await verifyCertificate(forged, ISSUER(), ex("fixture-pack.json"));
  assert.equal(r.ok, false);
  assert.equal(status(r, "signature_validity"), "FAIL");
});

test("V-7 the parent pack must match: a different pack fails parent binding", async () => {
  const other = structuredClone(ex("fixture-pack.json"));
  other.review.repo = "example/different";
  const r = await verifyDisclosure(ex("valid-disclosure.json"), ISSUER(), other);
  assert.equal(status(r, "parent_binding"), "FAIL");
  const none = await verifyDisclosure(ex("valid-disclosure.json"), ISSUER(), null);
  assert.equal(status(none, "parent_binding"), "NOT_CHECKED", "absence of a pack is reported, never a pass");
});

test("V-8 Merkle: the server proof verifies against its signed manifest and the parent pack", async () => {
  const manifest = ex("commitment-manifest.json");
  const r = await verifyMerkleProof(ex("merkle-proof.json"), { manifest, trusted: ISSUER(), parentPack: ex("fixture-pack.json") });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(status(r, "inclusion"), "PASS");
  const m = await verifyManifest(manifest, ISSUER());
  assert.equal(m.ok, true, JSON.stringify(m.checks));
});

test("V-9 Merkle: tampered proof value, changed manifest and wrong parent each fail on their own check", async () => {
  const manifest = ex("commitment-manifest.json");
  const tp = await verifyMerkleProof(ex("tampered-merkle-proof.json"), { manifest, trusted: ISSUER() });
  assert.equal(status(tp, "inclusion"), "FAIL");
  const changed = structuredClone(manifest);
  changed.leaf_count += 1;
  const mm = await verifyManifest(changed, ISSUER());
  assert.equal(status(mm, "manifest_integrity"), "FAIL");
  const wrongParent = structuredClone(ex("fixture-pack.json"));
  wrongParent.review.commit_sha = "2".repeat(40);
  const wp = await verifyMerkleProof(ex("merkle-proof.json"), { manifest, trusted: ISSUER(), parentPack: wrongParent });
  assert.equal(status(wp, "parent_binding"), "FAIL");
});

test("V-10 malformed, oversized and wrong-type inputs are refused without throwing", async () => {
  const inputs = [null, undefined, "x", 1, [], {}, { format: "zecevidence-merkle-proof" }, { format: "zecevidence-merkle-proof", scheme: "zecevidence-merkle-v1", leaves: "no", leaf_count: 1, root: "x" }];
  for (const bad of inputs) {
    const r = await verifyMerkleProof(bad, { manifest: ex("commitment-manifest.json"), trusted: ISSUER() });
    assert.equal(r.ok, false);
  }
  const proof = ex("merkle-proof.json");
  const many = { ...proof, leaves: Array.from({ length: 65 }, () => proof.leaves[0]) };
  assert.equal((await verifyMerkleProof(many, { manifest: ex("commitment-manifest.json"), trusted: ISSUER() })).ok, false);
  const badSalt = structuredClone(proof); badSalt.leaves[0].salt = "not-hex";
  assert.equal((await verifyMerkleProof(badSalt, { manifest: ex("commitment-manifest.json"), trusted: ISSUER() })).ok, false);
  const badSide = structuredClone(proof); if (badSide.leaves[0].proof.length) badSide.leaves[0].proof[0].side = "X";
  assert.equal((await verifyMerkleProof(badSide, { manifest: ex("commitment-manifest.json"), trusted: ISSUER() })).ok, false);
  const deep = structuredClone(proof); deep.leaves[0].index = 99999;
  assert.equal((await verifyMerkleProof(deep, { manifest: ex("commitment-manifest.json"), trusted: ISSUER() })).ok, false);
});

test("V-11 seal: offline commitment matches the document; on-chain is never claimed", async () => {
  const seal = ex("seal.json");
  const ok = await verifySeal(seal, ex("valid-disclosure.json"));
  assert.equal(status(ok, "offline_commitment"), "PASS");
  assert.equal(status(ok, "on_chain"), "NOT_CHECKED");
  assert.equal(ok.checks.some((c) => c.status === "PASS" && c.name === "on_chain"), false);
  const bad = await verifySeal(seal, ex("tampered-disclosure.json"));
  assert.equal(status(bad, "offline_commitment"), "FAIL");
  assert.equal(detectType(seal), "seal", "seals are identified by protocol, not format");
  assert.equal(detectType(ex("commitment-manifest.json")), "manifest");
});

test("V-12 the verifier core makes no network calls and does not import Node-only modules", () => {
  const src = readFileSync(join(ROOT, "src/verifier/verifier-core.js"), "utf8");
  assert.equal(/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|from ["']node:/.test(src), false);
});

test("V-13 the standalone HTML has no external resources and its CSP hashes match the inline code", () => {
  const path = join(ROOT, "docs/verifier/zecevidence-verifier.html");
  assert.ok(existsSync(path), "run npm run verifier:build");
  const html = readFileSync(path, "utf8");
  assert.equal(/\b(src|href)\s*=\s*["']?https?:/i.test(html), false);
  assert.equal(/https?:\/\//.test(html.replace(/<meta[^>]*>/g, "")), false, "no URL that a browser could fetch");
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /default-src 'none'/);
  assert.equal(/unsafe-inline|unsafe-eval|\*/.test(csp), false);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const scriptHash = "sha256-" + createHash("sha256").update(script).digest("base64");
  assert.ok(csp.includes(`'${scriptHash}'`), "the inline script hash matches the CSP");
});

test("V-14 the app serves the same verifier file, under its own policy, and the copies are identical", async () => {
  const { readFileSync: rf } = await import("node:fs");
  const served = rf(join(ROOT, "src/web/verifier/zecevidence-verifier.html"));
  const shipped = rf(join(ROOT, "docs/verifier/zecevidence-verifier.html"));
  assert.equal(Buffer.compare(served, shipped), 0, "run npm run verifier:build after changing the verifier");
});
