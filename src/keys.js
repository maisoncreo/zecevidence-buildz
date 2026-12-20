// Local signing keys for evidence packs. Private keys stay on disk (mode 0600, gitignored)
// and are never returned by any API or written to a pack or report.
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPairSync, createPublicKey, createHash } from "node:crypto";

export function loadOrCreateSigningKey(dir, name) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}-ed25519.pem`);
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  const privateKey = readFileSync(file, "utf8");
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" });
  return { privateKey, publicKey, keyId: `${name}-ed25519-local` };
}

/** Reads a public key only; never creates one. Returns null when absent. */
export function loadPublicKey(dir, name) {
  const file = join(dir, `${name}-ed25519.pem`);
  if (!existsSync(file)) return null;
  const publicKey = createPublicKey(readFileSync(file, "utf8")).export({ type: "spki", format: "pem" });
  return { publicKey, keyId: `${name}-ed25519-local` };
}

/** SHA-256 of the PEM text, lowercase hex. Matches `shasum -a 256 <file>.pem` for the file as served. */
export function pemFingerprint(pem) {
  return createHash("sha256").update(pem, "utf8").digest("hex");
}

/**
 * Public metadata for the signing keys this server uses. Never returns private material: it reads the public key
 * through loadPublicKey only. `purpose` says what the key signs, so documents can be matched to the right key.
 */
export function publicKeyCatalog(dir, mode) {
  const entries = [
    { role: "issuer", name: "issuer", purpose: "Derived document issuer key: signs completion certificates, selective disclosures and Merkle commitment manifests." },
    { role: "pack", name: mode === "fixture" ? "demo" : "live", purpose: mode === "fixture" ? "Evidence Pack signing key (FIXTURE): signs fixture evidence packs." : "Evidence Pack signing key (LIVE): signs live evidence packs." },
  ];
  return entries.map(({ role, name, purpose }) => {
    const pub = loadPublicKey(dir, name);
    if (!pub) return { role, present: false, purpose, key_id: `${name}-ed25519-local` };
    return { role, present: true, purpose, mode, algorithm: "Ed25519", key_id: pub.keyId, sha256_pem: pemFingerprint(pub.publicKey), public_key_pem: pub.publicKey };
  });
}
