// Builds docs/verifier/zecevidence-verifier.html: one self-contained file, no external resources.
// The inline script and style are allowed by SHA-256 hash in the CSP, so no 'unsafe-inline' is needed.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const core = readFileSync(join(ROOT, "src/verifier/verifier-core.js"), "utf8");
const ui = readFileSync(join(ROOT, "src/verifier/verifier-ui.js"), "utf8");

// The core is an ES module for Node tests. In the page it is plain script, so exports are removed.
const script = (core + "\n" + ui)
  .replace(/^export \{[^}]*\};?\s*$/gm, "")
  .replace(/^export (async )?/gm, (_m, a) => (a ? "async " : ""));

const style = `
  :root { --navy:#14213d; --gold:#b8860b; --ink:#1b1f2a; --paper:#fbfaf7; --line:#d7d3c7; --pass:#1f6f43; --fail:#9b1c1c; --muted:#5a5f6b; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--paper); }
  header { background: var(--navy); color: #fff; padding: 20px 24px; border-bottom: 4px solid var(--gold); }
  header h1 { margin: 0; font-size: 1.5rem; }
  header p { margin: 4px 0 0; opacity: .9; }
  main { max-width: 860px; margin: 0 auto; padding: 24px; }
  fieldset { border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin: 0 0 16px; background: #fff; }
  legend { font-weight: 700; padding: 0 6px; }
  label { display: block; font-weight: 600; margin: 8px 0 4px; }
  .hint { color: var(--muted); font-size: .9rem; margin: 0 0 6px; }
  input[type=text] { width: 100%; padding: 8px; border: 1px solid #9aa0ad; border-radius: 6px; font: inherit; }
  input[type=file] { font: inherit; }
  button { background: var(--navy); color: #fff; border: 0; border-radius: 6px; padding: 10px 18px; font: inherit; font-weight: 600; cursor: pointer; }
  button:focus-visible, input:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }
  #status { min-height: 1.5em; font-weight: 600; margin: 12px 0; }
  table { width: 100%; border-collapse: collapse; background: #fff; margin: 12px 0; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { background: #f1efe7; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: .85rem; font-weight: 700; color: #fff; }
  .badge-pass { background: var(--pass); }
  .badge-fail { background: var(--fail); }
  .badge-not-checked { background: var(--muted); }
  .note { color: var(--muted); font-size: .95rem; }
  h2 { font-size: 1.2rem; }
  @media (max-width: 600px) {
    main { padding: 16px; }
    table, thead, tbody, tr, th, td { display: block; width: 100%; }
    thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
    tr { border-bottom: 1px solid var(--line); padding: 8px 0; }
    td { border: 0; padding: 2px 8px; }
  }
`;

const body = `
<header>
  <h1>ZecEvidence Verifier</h1>
  <p>Check a ZecEvidence document offline, one check at a time.</p>
</header>
<main>
  <p id="panel-note" class="note"></p>
  <details id="start-here" open>
    <summary><strong>Start here: try the demonstration files</strong></summary>
    <p class="hint">The demonstration files are in the <code>docs/examples</code> folder of the project. Nothing is sent anywhere. Choose the files listed below in the fields under each step. Trust comes only from the key file and key ID you enter in step 3.</p>
    <ol>
      <li><strong>Valid completion certificate.</strong> Document: <code>valid-certificate.json</code>. Companion: <code>fixture-pack.json</code>. Key file: <code>issuer-public.pem</code>. Key ID: <code>issuer-ed25519-local</code>. Expected: all performed checks pass.</li>
      <li><strong>Tampered certificate.</strong> Document: <code>tampered-certificate.json</code>, with the same companion and key. Expected: the content-integrity check fails.</li>
      <li><strong>Valid Merkle proof.</strong> Document: <code>merkle-proof.json</code>. Companions: <code>commitment-manifest.json</code> and <code>fixture-pack.json</code>. Key file and ID: as in step 1 (the proof itself is checked against the manifest). Expected: all performed checks pass.</li>
      <li><strong>Tampered Merkle proof.</strong> Document: <code>tampered-merkle-proof.json</code>, with the same companions. Expected: the shown-field check fails.</li>
      <li><strong>Evidence Seal receipt (no key needed).</strong> Document: <code>seal-receipt-fixture.json</code>. Companions: <code>fixture-pack.json</code> and <code>seal-opening-fixture.json</code>. Key file: leave empty. Expected: integrity, binding, commitment and memo pass; authenticity is shown as UNVERIFIED and the on-chain check is not performed.</li>
      <li><strong>Tampered Evidence Seal receipt.</strong> Document: <code>tampered-seal-receipt.json</code>, with the same companions. Expected: the memo check fails.</li>
    </ol>
    <p class="hint"><strong>Documents your own ZecEvidence server generated</strong> (for example a completion certificate or Merkle proof you downloaded) are signed by that server's issuer key, not by the demonstration key above. Obtain that key from the server's public key list (<code>/api/v1/keys</code>, or the Verification Center page), compare its SHA-256 fingerprint, and enter its Key ID as shown there. The demonstration key cannot verify those documents, and a failure against it does not mean the document is forged.</p>
    <p class="hint"><strong>Two keys can share a Key ID.</strong> The Key ID is a label. Trust rests on the key file and its fingerprint, so always compare the fingerprint.</p>
    <p class="hint"><strong>Key ID rule:</strong> the key ID must match exactly what you enter. A valid signature from a key you did not choose is refused. A key that appears inside a document is never trusted.</p>
  </details>
  <fieldset>
    <legend>1. Document to verify</legend>
    <p class="hint">An evidence pack, disclosure, completion certificate, Merkle proof, commitment manifest or seal (JSON).</p>
    <label for="doc">Document (JSON)</label>
    <input id="doc" type="file" accept=".json,application/json">
  </fieldset>
  <fieldset>
    <legend>2. Companion files (only when needed)</legend>
    <p class="hint">Parent evidence pack for disclosures, certificates and proofs. For a seal, the original document it commits to.</p>
    <label for="parent">Evidence pack or original document (JSON)</label>
    <input id="parent" type="file" accept=".json,application/json">
    <p class="hint">Commitment manifest, required for a Merkle proof.</p>
    <label for="manifest">Commitment manifest (JSON)</label>
    <input id="manifest" type="file" accept=".json,application/json">
  </fieldset>
  <fieldset>
    <legend>3. Key you trust</legend>
    <p class="hint">Use the public key that you obtained separately from the issuer, not one taken from the document. Enter its key ID exactly.</p>
    <label for="key-pem">Public key file (PEM)</label>
    <input id="key-pem" type="file" accept=".pem,.txt">
    <label for="key-id">Key ID</label>
    <input id="key-id" type="text" autocomplete="off" spellcheck="false" placeholder="for example issuer-ed25519-local">
    <p id="key-fingerprint" class="hint" role="status" aria-live="polite">No key file chosen yet. Compare the fingerprint shown here with the value you obtained separately from the issuer.</p>
  </fieldset>
  <button id="verify" type="button">Verify document</button>
  <button id="clear" type="button" class="secondary">Clear all files and results</button>
  <p id="status" role="status" aria-live="polite"></p>
  <section id="result" aria-live="polite"></section>
</main>`;

const styleHash = "sha256-" + createHash("sha256").update(style).digest("base64");
const scriptHash = "sha256-" + createHash("sha256").update(script).digest("base64");
const csp = `default-src 'none'; script-src '${scriptHash}'; style-src '${styleHash}'; connect-src 'none'; img-src 'none'; form-action 'none'; base-uri 'none'`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>ZecEvidence Verifier (offline)</title>
<style>${style}</style>
</head>
<body>${body}
<script>${script}</script>
</body>
</html>
`;

// Same file in two places: the repository copy for download, and the copy the local app serves at /verifier.html.
for (const out of [join(ROOT, "docs/verifier/zecevidence-verifier.html"), join(ROOT, "src/web/verifier/zecevidence-verifier.html")]) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html, "utf8");
  console.log(`wrote ${out} (${Buffer.byteLength(html)} bytes)`);
}
