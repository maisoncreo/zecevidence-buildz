// ZCASH-021: generates fresh FIXTURE artifacts through the real HTTP router, with its own temporary key directory
// and database. Nothing here reads the project's keys/ directory or the Founder database. Used by the issuer-trust
// tests (node) and the browser test (file:// verifier). Output is public documents and public keys only.
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { openDb } from "../../src/store/db.js";
import { createApp } from "../../src/api/app.js";
import { tempDbPath } from "../helpers.js";

const FIELDS = ["decision/outcome", "review/commit_sha", "review/repo"];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// The same seeded FIXTURE database the product ships with (scripts/seed-fixture.mjs), in a temporary location.
export function freshEnvironment(label = "trust") {
  const path = tempDbPath();
  execFileSync(process.execPath, [join(ROOT, "scripts", "seed-fixture.mjs"), "--db", path], { stdio: "ignore" });
  const keyDir = join(path, "..", `keys-${label}-${Math.random().toString(36).slice(2)}`);
  const db = openDb(path);
  const app = createApp({ db, mode: "fixture", config: { keyDir } });
  const call = (method, p, body) => app.handle({ method, path: `/api/v1${p}`, body, headers: {} });
  return { call, keyDir };
}

/** Runs the product workflow for one review and returns every document a user would download. */
export async function generateArtifacts(env, { repo = "example/strong-sample", reviewer = "Trust Reviewer" } = {}) {
  const id = (await env.call("GET", "/reviews")).body.reviews.find((r) => r.repo === repo).id;
  const steps = {};
  steps.decision = (await env.call("POST", `/reviews/${id}/decision`, { outcome: "accepted", reviewer, justification: "Checked by hand against the stored evidence." })).status;
  steps.pack = (await env.call("POST", `/reviews/${id}/pack`)).status;
  const pack = (await env.call("GET", `/reviews/${id}/pack`)).body;
  steps.merkle = (await env.call("POST", `/reviews/${id}/merkle`)).status;
  const manifest = (await env.call("GET", `/reviews/${id}/merkle`)).body.manifest;
  const proof = (await env.call("POST", `/reviews/${id}/merkle/proof`, { field_ids: FIELDS })).body.bundle;
  const disRes = await env.call("POST", `/reviews/${id}/disclosure`, { sections: ["review", "decision"] });
  steps.disclosure = disRes.status;
  const disclosure = disRes.body;
  const certRes = await env.call("POST", `/reviews/${id}/certificate`);
  steps.certificate = certRes.status;
  const certificate = certRes.body;
  const keys = (await env.call("GET", "/keys")).body.keys;
  const issuer = keys.find((k) => k.role === "issuer");
  const packKey = keys.find((k) => k.role === "pack");
  return { id, steps, pack, manifest, proof, disclosure, certificate, keys, issuer, packKey, fields: FIELDS };
}

/** Writes the generated documents and public keys into a folder, as a downloader would have them. */
export function writeArtifacts(dir, a) {
  mkdirSync(dir, { recursive: true });
  const put = (name, value) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value, null, 2));
  put("evidence-pack.json", a.pack);
  put("commitment-manifest.json", a.manifest);
  put("merkle-proof.json", a.proof);
  put("disclosure.json", a.disclosure);
  put("certificate.json", a.certificate);
  put("issuer-public.pem", a.issuer.public_key_pem);
  put("pack-public.pem", a.packKey.public_key_pem);
  return dir;
}
