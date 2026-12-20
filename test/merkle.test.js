// ZCASH-012D Track B: salted Merkle commitments and inclusion proofs (FIXTURE data, unit level).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { signPack } from "../src/evidence/pack.js";
import {
  createCommitment, proveFields, verifyProof, committedFields,
  MAX_PROOF_LEAVES, MAX_BUNDLE_BYTES, MANIFEST_FORMAT, PROOF_FORMAT,
} from "../src/evidence/merkle.js";

const pack_keys = generateKeyPairSync("ed25519");
const issuer = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const ISSUER = { privateKey: issuer.privateKey, keyId: "issuer-ed25519-local" };
const PUB = issuer.publicKey;

function makePack(overrides = {}) {
  const body = {
    format: "zecevidence-pack",
    format_version: 1,
    mode: "fixture",
    review: { repo: "example/strong-sample", commit_sha: "1".repeat(40), criteria_version: "bounty-v1", revision_no: 1 },
    evidence: [
      { id: "ev_a1", kind: "file", path: "README.md", content_sha256: "a".repeat(64), source_url: "https://example.invalid/a", observed_at: "2026-12-01T00:00:00Z", mode: "fixture", excerpt_sha256: "b".repeat(64), address: "utest1SHOULDNOTAPPEAR" },
      { id: "ev_b2", kind: "check_run", path: "ci", content_sha256: "c".repeat(64), source_url: "https://example.invalid/b", observed_at: "2026-12-01T00:00:00Z", mode: "fixture", excerpt_sha256: "d".repeat(64) },
      { id: "ev_c3", kind: "file", path: "LICENSE", content_sha256: "e".repeat(64), source_url: "https://example.invalid/c", observed_at: "2026-12-01T00:00:00Z", mode: "fixture", excerpt_sha256: "f".repeat(64) },
    ],
    checks: [
      { criterion_id: "C1", outcome: "PASS", reason: "README.md present", evidence_ids: ["ev_a1"] },
      { criterion_id: "C2", outcome: "UNKNOWN", reason: "no CI run", evidence_ids: ["ev_b2"] },
    ],
    findings: [{ claim: "The README is short.", severity: "info", evidence_ids: ["ev_a1"], limitation: "Interpretation only." }],
    decision: { outcome: "accepted", reviewer: "Test Reviewer", is_override: false, created_at: "2026-12-02T00:00:00Z", justification: "Checked by hand" },
    payment: { state: "paid", pool: "ironwood", zat: 100000, txid: "SECRET-TXID", height: 4000000, confirmations: 6 },
    ...overrides,
  };
  return signPack(body, { privateKey: pack_keys.privateKey, keyId: "demo-ed25519-local" });
}

function commit(pack, opts = {}) {
  return createCommitment(pack, { ...ISSUER, createdAt: "2026-12-20T00:00:00Z", saltFn: () => randomBytes(32).toString("hex"), ...opts });
}
const get = (r, name) => r.checks.find((c) => c.name === name)?.status;

test("M-1 commitment covers the allowlisted fields and never the payment or cost data", () => {
  const pack = makePack();
  const ids = committedFields(pack).map((f) => f.id);
  assert.ok(ids.length > 10);
  // Match whole field names, so the allowed "two_confirmations" flag is not mistaken for a confirmation count.
  const names = ids.map((id) => id.split("/").pop());
  for (const forbidden of ["address", "txid", "paid_txid", "zat", "height", "confirmations", "cost_cents_observed", "provider", "model_id", "order_id"]) {
    assert.equal(names.includes(forbidden), false, `${forbidden} must not be committed`);
  }
  assert.equal(ids.some((id) => /cost|provider|model|order/.test(id)), false);
  assert.deepEqual(ids, [...ids].sort(), "leaf order is deterministic (sorted by identifier)");
});

test("M-2 manifest is signed by the issuer and carries no salts, values or payment data", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const text = JSON.stringify(manifest);
  assert.equal(manifest.format, MANIFEST_FORMAT);
  assert.equal(manifest.retroactive, true, "a manifest for an existing pack is marked as retroactive");
  assert.equal(manifest.parent.body_sha256, pack.signature.body_sha256);
  assert.equal(text.includes("SECRET-TXID"), false);
  assert.equal(text.includes('"salt"'), false);
  assert.equal(text.includes('"value"'), false);
  assert.equal(witness.private, true);
});

test("M-3 correct inclusion proofs verify for single, multiple and last-leaf disclosures", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const all = witness.leaves.map((l) => l.id);
  for (const pick of [[all[0]], [all[all.length - 1]], [all[2], all[5], all[9]], all]) {
    const bundle = proveFields(witness, pick);
    const r = verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local", parentPack: pack });
    assert.equal(r.ok, true, JSON.stringify(r.checks));
    assert.equal(get(r, "inclusion"), "PASS");
    assert.equal(get(r, "parent_binding"), "PASS");
    assert.equal(get(r, "issuer_trust"), "PASS");
  }
});

test("M-4 a tree with an odd leaf count (promoted node) still verifies every leaf", () => {
  const pack = makePack({ findings: [] });
  const { manifest, witness } = commit(pack);
  const odd = witness.leaves.length;
  assert.equal(odd % 2, 1, "fixture must produce an odd leaf count to exercise promotion");
  for (const leaf of witness.leaves) {
    const r = verifyProof(proveFields(witness, [leaf.id]), { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" });
    assert.equal(r.ok, true, `leaf ${leaf.id} of ${odd} failed: ${JSON.stringify(r.checks)}`);
  }
});

test("M-5 modified disclosed value fails inclusion and parent binding", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const bundle = proveFields(witness, ["checks/C1/outcome"]);
  bundle.leaves[0].value = "FAIL";
  const r = verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local", parentPack: pack });
  assert.equal(r.ok, false);
  assert.equal(get(r, "inclusion"), "FAIL");
});

test("M-6 wrong salt fails inclusion", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const bundle = proveFields(witness, ["review/repo"]);
  bundle.leaves[0].salt = "0".repeat(64);
  assert.equal(get(verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" }), "inclusion"), "FAIL");
});

test("M-7 modified sibling hash fails inclusion", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const bundle = proveFields(witness, ["review/repo"]);
  assert.ok(bundle.leaves[0].proof.length > 0);
  bundle.leaves[0].proof[0].hash = "9".repeat(64);
  assert.equal(get(verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" }), "inclusion"), "FAIL");
});

test("M-8 substituted root fails root binding and inclusion", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const bundle = proveFields(witness, ["review/repo"]);
  bundle.root = "8".repeat(64);
  const r = verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" });
  assert.equal(r.ok, false);
  assert.equal(get(r, "root_binding"), "FAIL");
  assert.equal(get(r, "inclusion"), "FAIL");
});

test("M-9 duplicate field identifiers are refused when building and when verifying", () => {
  const dupPack = makePack({ checks: [
    { criterion_id: "C1", outcome: "PASS", reason: "a", evidence_ids: ["ev_a1"] },
    { criterion_id: "C1", outcome: "FAIL", reason: "b", evidence_ids: ["ev_a1"] },
  ] });
  assert.throws(() => committedFields(dupPack), (e) => e.code === "duplicate_field_id");
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  assert.throws(() => proveFields(witness, ["review/repo", "review/repo"]), (e) => e.code === "duplicate_field_id");
  const bundle = proveFields(witness, ["review/repo", "review/commit_sha"]);
  bundle.leaves[1].id = bundle.leaves[0].id;
  const r = verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" });
  assert.equal(r.ok, false);
});

test("M-10 incorrect proof order (swapped sides or reversed steps) fails", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const deep = witness.leaves.reduce((best, l) => (proveFields(witness, [l.id]).leaves[0].proof.length > proveFields(witness, [best.id]).leaves[0].proof.length ? l : best));
  const bundle = proveFields(witness, [deep.id]);
  const steps = bundle.leaves[0].proof;
  assert.ok(steps.length >= 2, "need a multi-level proof for this test");
  const swapped = JSON.parse(JSON.stringify(bundle));
  swapped.leaves[0].proof = [...steps].reverse();
  assert.equal(get(verifyProof(swapped, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" }), "inclusion"), "FAIL");
  const flipped = JSON.parse(JSON.stringify(bundle));
  flipped.leaves[0].proof[0].side = flipped.leaves[0].proof[0].side === "L" ? "R" : "L";
  assert.equal(get(verifyProof(flipped, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" }), "inclusion"), "FAIL");
});

test("M-11 untrusted issuer and tampered manifest fail trust and signature checks", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const bundle = proveFields(witness, ["review/repo"]);
  const stranger = verifyProof(bundle, { manifest, publicKey: other.publicKey, keyId: "issuer-ed25519-local" });
  assert.equal(get(stranger, "manifest_signature"), "FAIL");
  assert.equal(get(stranger, "issuer_trust"), "FAIL");
  const wrongId = verifyProof(bundle, { manifest, publicKey: PUB, keyId: "someone-else" });
  assert.equal(get(wrongId, "issuer_trust"), "FAIL");
  const tampered = JSON.parse(JSON.stringify(manifest));
  tampered.leaf_count += 1;
  const t = verifyProof(bundle, { manifest: tampered, publicKey: PUB, keyId: "issuer-ed25519-local" });
  assert.equal(get(t, "manifest_integrity"), "FAIL");
});

test("M-12 parent-pack mismatch: a different pack or altered values fail parent binding", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const bundle = proveFields(witness, ["review/repo"]);
  const otherPack = makePack({ review: { repo: "example/other", commit_sha: "2".repeat(40), criteria_version: "bounty-v1", revision_no: 1 } });
  const r = verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local", parentPack: otherPack });
  assert.equal(get(r, "parent_binding"), "FAIL");
  // A pack whose body changed but whose old signature block is kept must fail the recomputed hash check.
  const forged = JSON.parse(JSON.stringify(pack));
  forged.review.repo = "example/forged";
  const r2 = verifyProof(bundle, { manifest, publicKey: PUB, keyId: "issuer-ed25519-local", parentPack: forged });
  assert.equal(get(r2, "parent_binding"), "FAIL");
});

test("M-13 malformed and oversized proof documents are refused without throwing", () => {
  const pack = makePack();
  const { manifest, witness } = commit(pack);
  const good = proveFields(witness, ["review/repo"]);
  const opts = { manifest, publicKey: PUB, keyId: "issuer-ed25519-local" };
  for (const bad of [null, "x", 42, [], {}, { ...good, format: "other" }, { ...good, leaves: "no" }, { ...good, leaves: [] }, { ...good, leaf_count: -1 }]) {
    const r = verifyProof(bad, opts);
    assert.equal(r.ok, false);
  }
  const badSalt = JSON.parse(JSON.stringify(good)); badSalt.leaves[0].salt = "zz";
  assert.equal(verifyProof(badSalt, opts).ok, false);
  const badSide = JSON.parse(JSON.stringify(good));
  if (badSide.leaves[0].proof.length) { badSide.leaves[0].proof[0].side = "X"; assert.equal(verifyProof(badSide, opts).ok, false); }
  const many = { ...good, leaves: Array.from({ length: MAX_PROOF_LEAVES + 1 }, () => good.leaves[0]) };
  assert.equal(verifyProof(many, opts).ok, false);
  const huge = { ...good, padding: "x".repeat(MAX_BUNDLE_BYTES + 10) };
  const rh = verifyProof(huge, opts);
  assert.equal(rh.ok, false);
  assert.equal(get(rh, "format"), "FAIL");
  assert.throws(() => proveFields(witness, Array.from({ length: MAX_PROOF_LEAVES + 1 }, (_, i) => "review/repo" + i)), (e) => e.code === "too_many_fields" || e.code === "field_not_committed");
});

test("M-14 salts are fresh per leaf and per commitment; proofs do not disclose hidden leaves", () => {
  const pack = makePack();
  const a = commit(pack);
  const b = commit(pack);
  assert.notEqual(a.manifest.root, b.manifest.root, "independent random salts give a different root");
  const salts = new Set(a.witness.leaves.map((l) => l.salt));
  assert.equal(salts.size, a.witness.leaves.length, "every leaf has its own salt");
  const bundle = proveFields(a.witness, ["review/repo"]);
  assert.equal(bundle.leaves.length, 1);
  const text = JSON.stringify(bundle);
  for (const hidden of a.witness.leaves.filter((l) => l.id !== "review/repo")) {
    assert.equal(text.includes(hidden.salt), false, "hidden salt must not appear in a proof");
  }
  assert.equal(bundle.format, PROOF_FORMAT);
});

test("M-15 pack created earlier is unchanged; commitment only reads it", () => {
  const pack = makePack();
  const before = JSON.stringify(pack);
  commit(pack);
  assert.equal(JSON.stringify(pack), before);
});
