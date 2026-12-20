// Builds the public, sanitized verification examples in docs/examples from SYNTHETIC FIXTURE data only.
// Uses a temporary database and a temporary key directory, so no live record, wallet or real key is read or written.
// Output: valid and tampered certificates, disclosures and Merkle proofs, the commitment manifest, a local seal, the parent FIXTURE pack and the PUBLIC keys.
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/store/db.js";
import { createApp } from "../src/api/app.js";
import { loadPublicKey, loadOrCreateSigningKey } from "../src/keys.js";
import { prepareSeal } from "../src/evidence/seal.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "docs", "examples");
const dir = mkdtempSync(join(tmpdir(), "zec-examples-"));
try {
  const keyDir = join(dir, "keys");
  const app = createApp({ db: openDb(join(dir, "examples.sqlite")), mode: "fixture", config: { keyDir } });
  const call = async (method, path, body) => {
    const r = await app.handle({ method, path: `/api/v1${path}`, body, headers: {} });
    if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const rev = await call("POST", "/reviews", { repo: "example/strong-sample", commit_sha: "1".repeat(40) });
  await call("POST", `/reviews/${rev.id}/evidence`);
  await call("POST", `/reviews/${rev.id}/checks`);
  await call("POST", `/reviews/${rev.id}/decision`, { outcome: "accepted", reviewer: "Example Reviewer", justification: "Synthetic example for documentation" });
  await call("POST", `/reviews/${rev.id}/pack`, undefined);
  const pack = await call("GET", `/reviews/${rev.id}/pack`);
  const ids = pack.evidence.map((e) => e.id);
  const disclosure = await call("POST", `/reviews/${rev.id}/disclosure`, { sections: ["review", "checks", "evidence", "decision", "payment_status"], evidence_ids: ids });
  const certificate = await call("POST", `/reviews/${rev.id}/certificate`);
  const tampered = structuredClone(certificate);
  tampered.decision.outcome = "accepted_with_changes";
  const issuer = loadPublicKey(keyDir, "issuer");
  const demo = loadOrCreateSigningKey(keyDir, "demo");
  // Merkle commitment (issuer-signed manifest) and a proof for two fields. The tampered proof changes one disclosed value.
  const commitment = await call("POST", `/reviews/${rev.id}/merkle`, undefined);
  const proofFields = ["review/repo", `checks/${pack.checks[0].criterion_id}/outcome`];
  const proof = (await call("POST", `/reviews/${rev.id}/merkle/proof`, { field_ids: proofFields })).bundle;
  const tamperedProof = structuredClone(proof);
  tamperedProof.leaves[1].value = "FAIL";
  // Local seal over the disclosure document (offline commitment only; not an on-chain seal).
  const seal = prepareSeal(disclosure);
  const tamperedDisclosure = structuredClone(disclosure);
  tamperedDisclosure.disclosed.decision = { ...tamperedDisclosure.disclosed.decision, outcome: "rejected" };

  mkdirSync(OUT, { recursive: true });
  const write = (name, obj) => writeFileSync(join(OUT, name), JSON.stringify(obj, null, 2) + "\n");
  write("fixture-pack.json", pack);
  write("valid-disclosure.json", disclosure);
  write("valid-certificate.json", certificate);
  write("tampered-certificate.json", tampered);
  write("commitment-manifest.json", commitment.manifest);
  write("merkle-proof.json", proof);
  write("tampered-merkle-proof.json", tamperedProof);
  write("seal.json", seal);
  write("tampered-disclosure.json", tamperedDisclosure);
  writeFileSync(join(OUT, "issuer-public.pem"), issuer.publicKey);
  writeFileSync(join(OUT, "fixture-pack-public.pem"), demo.publicKey);
  writeFileSync(join(OUT, "KEY_IDS.txt"), `issuer key id: ${issuer.keyId}\nfixture pack key id: ${demo.keyId}\n`);
  console.log(`examples written to docs/examples (synthetic FIXTURE data; public keys only)`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
