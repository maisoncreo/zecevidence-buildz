// ZCASH-012 Track 2/3: offline seal commitments and criteria commitments. Nothing here touches a network or a wallet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { canonicalize } from "../src/evidence/pack.js";
import { prepareSeal, checkSeal, sealStateFor, criteriaCommitment, SEAL_STATES } from "../src/evidence/seal.js";

const doc = { review: "a/b", commit: "1".repeat(40), decision: "accepted" };

test("S-1 a prepared seal verifies against the same document and its salt, and is never labelled on-chain", () => {
  const seal = prepareSeal(doc, { salt: randomBytes(32) });
  assert.equal(seal.state, "PREPARED");
  assert.equal(checkSeal(seal, doc).ok, true);
  assert.match(checkSeal(seal, doc).reason, /not an on-chain verification/);
  assert.equal(sealStateFor({ offlineOk: true }), "PREPARED", "no transaction means PREPARED, not CONFIRMED or VERIFIED");
  assert.equal(sealStateFor({ offlineOk: true, onChainTxid: "t" }), "SUBMITTED", "a transaction seen is SUBMITTED, not VERIFIED");
  assert.equal(sealStateFor({ offlineOk: true, onChainTxid: "t", onChainVerified: true }), "VERIFIED");
  assert.equal(sealStateFor({ offlineOk: false }), "UNSEALED");
  assert.deepEqual(SEAL_STATES, ["UNSEALED", "PREPARED", "SUBMITTED", "CONFIRMED", "VERIFIED"]);
});

test("S-2 a changed document, a wrong salt, or a foreign protocol is detected", () => {
  const seal = prepareSeal(doc, { salt: randomBytes(32) });
  assert.equal(checkSeal(seal, { ...doc, decision: "rejected" }).ok, false);
  const wrongSalt = structuredClone(seal);
  wrongSalt.off_chain.salt_hex = "a".repeat(64);
  assert.equal(checkSeal(wrongSalt, doc).ok, false);
  const foreign = { ...seal, domain: "other/domain" };
  assert.equal(checkSeal(foreign, doc).ok, false);
  assert.equal(checkSeal({ ...seal, version: 2 }, doc).ok, false);
});

test("S-3 commitments are salted and domain-separated: the same document gives different commitments with different salts, and a bare hash is not published", () => {
  const a = prepareSeal(doc, { salt: randomBytes(32) });
  const b = prepareSeal(doc, { salt: randomBytes(32) });
  assert.notEqual(a.commitment_sha256, b.commitment_sha256);
  const bare = prepareSeal(doc, { salt: Buffer.alloc(32, 7) });
  const unsalted = createHash("sha256").update(canonicalize(doc)).digest("hex");
  assert.notEqual(bare.commitment_sha256, unsalted, "the commitment is not an unsalted hash of the document");
  assert.throws(() => prepareSeal(doc, { salt: Buffer.alloc(16) }), /32 random bytes/);
  // The public part of a seal carries no salt; the salt is only in off_chain.
  const { off_chain, ...publicPart } = a;
  assert.equal(JSON.stringify(publicPart).includes(off_chain.salt_hex), false);
});

test("S-4 a criteria commitment changes when any requirement changes (sealed criteria change detection)", () => {
  const c1 = { criteria_version: "x-v1", items: [{ id: "A", title: "readme exists", check: { type: "file_exists", path: "README.md" } }], manual_criteria: ["Scope agreed"] };
  const same = JSON.parse(JSON.stringify(c1));
  const changed = { ...c1, manual_criteria: ["Scope agreed, plus a demo"] };
  assert.equal(criteriaCommitment(c1), criteriaCommitment(same));
  assert.notEqual(criteriaCommitment(c1), criteriaCommitment(changed));
});
