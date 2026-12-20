// ZCASH-019: regression checks for inaccurate privacy statements and onboarding copy.
// Reads the shipped source text only. No network, no wallet, no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../src/web/app.js", import.meta.url), "utf8");
const start = app.indexOf("function privacyPage() {");
const end = app.indexOf("\n}\n", start);
const privacy = app.slice(start, end);
const verifierTpl = readFileSync(new URL("../scripts/build-verifier.mjs", import.meta.url), "utf8");

test("P-1 the Privacy Center does not claim Merkle inclusion proofs are missing", () => {
  assert.ok(start > 0 && end > start, "privacyPage() located");
  assert.doesNotMatch(privacy, /Merkle inclusion proof[^.]*not implemented/i);
  assert.doesNotMatch(privacy, /not implemented[^.]*Merkle inclusion/i);
  assert.doesNotMatch(privacy, /No zero-knowledge proof, unlinkable credential or Merkle inclusion proof is implemented/);
  assert.match(privacy, /Salted Merkle commitments and inclusion proofs: "\), "implemented\./);
  assert.match(privacy, /does not prove that the undisclosed information is complete/);
  assert.match(privacy, /Not implemented: zero-knowledge proofs and unlinkable credentials/);
});

test("P-2 public observers are not described as able to read incoming shielded payments from the address", () => {
  assert.doesNotMatch(privacy, /recipient address, once known, can be watched/);
  assert.doesNotMatch(privacy, /if they know the address\. Nothing links/);
  assert.match(privacy, /Knowing a shielded receiving address does not let anyone decrypt incoming transactions/);
  assert.match(privacy, /Amounts, recipients and memos of shielded transactions are encrypted/);
});

test("P-3 memo statements separate the adapter limitation, historical retrieval, recipient-side matching and missing independent verification", () => {
  assert.doesNotMatch(privacy, /memos were not visible in the test/);
  assert.match(privacy, /Original merchant payment adapter/);
  assert.match(privacy, /Historical memo retrieval/);
  assert.match(privacy, /Evidence Seal memo matching: "[^]*recipient wallet \(Vizor\)/);
  assert.match(privacy, /Independent on-chain verification: "[^]*not implemented/);
  assert.match(privacy, /CONFIRMED, not VERIFIED/);
});

test("P-4 the Privacy Center makes no zero-knowledge or profitability or production claim", () => {
  assert.doesNotMatch(privacy, /zero-knowledge proof(s)? (is|are) implemented/i);
  assert.doesNotMatch(privacy, /production[- ]ready|self-funding|profitab/i);
});

test("V-1 the standalone verifier template names the files, companions, key file and key ID of the demonstration", () => {
  for (const needle of [
    "valid-certificate.json", "tampered-certificate.json", "merkle-proof.json", "tampered-merkle-proof.json",
    "commitment-manifest.json", "seal-receipt-fixture.json", "tampered-seal-receipt.json", "seal-opening-fixture.json",
    "issuer-public.pem", "issuer-ed25519-local", "is never trusted",
  ]) assert.ok(verifierTpl.includes(needle), `template mentions ${needle}`);
  assert.doesNotMatch(verifierTpl, /trust(ed)? the key (inside|in) the document/i);
});

test("V-2 Reviews landing copy carries the agreed value proposition and labels demonstrations as synthetic", () => {
  const dash = app.slice(app.indexOf("async function dashboard() {"), app.indexOf("// ---- new review ----"));
  assert.match(dash, /Trust the evidence, not the promise\./);
  assert.match(dash, /Verify completed grants, bounties and software deliverables with evidence-backed AI, private Zcash payments and accountable human decisions\./);
  assert.match(dash, /Synthetic FIXTURE repositories/);
  assert.match(dash, /href: "#\/verify"/);
  assert.match(dash, /href: "#\/privacy"/);
  assert.match(dash, /scroll-x/);
  assert.match(dash, /tabindex: "0"/);
});

// ZCASH-019B regression checks. Source-level, so they hold without a browser.
const fnBody = (name) => { const a = app.indexOf(`function ${name}(`); if (a < 0) return ""; const b = app.indexOf("\n}\n", a); return app.slice(a, b); };

test("B-1 the seal demonstration and empty state contain no transaction identifier, block height or fee", () => {
  const body = fnBody("sealDemoPage") + fnBody("sealEmptyState");
  assert.ok(body.length > 500, "functions located");
  assert.doesNotMatch(body, /\b[0-9a-f]{64}\b/, "no 64-hex identifier");
  assert.doesNotMatch(body, /\b47\d{5}\b/, "no Testnet block height");
  assert.doesNotMatch(body, /0\.00002|fee of/i, "no observed fee");
  assert.match(body, /UNVERIFIED/);
  assert.match(body, /Not performed/);
  assert.match(body, /CONFIRMED/);
  assert.match(body, /manual-wallet-display/);
  // A bare VERIFIED claim is never made; only negated or prefixed uses are allowed.
  assert.doesNotMatch(body.replace(/UNVERIFIED|OPERATOR_VERIFIED|not VERIFIED|and not VERIFIED/g, ""), /\bVERIFIED\b/);
});

test("B-2 no decision outcome is preselected", () => {
  const dec = fnBody("decisionSection");
  assert.ok(dec.length > 200);
  assert.doesNotMatch(dec, /checked: true/, "outcome radios carry no default");
  assert.match(dec, /Choose an outcome first/);
});

test("B-3 the review summary derives counts from stored checks and never hard-codes a sample", () => {
  const sum = fnBody("reviewSummary");
  assert.match(sum, /s\.checks/);
  assert.match(sum, /PASS · .*FAIL · .*UNKNOWN/s);
  assert.match(sum, /Automated PASS results never count as acceptance/);
  assert.doesNotMatch(sum, /example\/strong-sample|example\/defective-sample/);
  const rec = fnBody("recommendedAction");
  assert.match(rec, /Optional|optional/);
  assert.match(rec, /Confirm the acceptance criteria/);
});

test("B-4 Merkle selection reads identifiers from the server, labels them and keeps manual entry as advanced", () => {
  const m = fnBody("merkleBlock");
  assert.match(m, /merkle\/fields/);
  assert.match(m, /Exact identifiers \(advanced\)/);
  assert.match(m, /Select at least one field/);
  assert.match(m, /data-field-id/);
});

// ZCASH-019D regression checks: receipt wording, FIXTURE banner and proof-download gating.
test("C-1 the Evidence Seal receipt is never described as signed on the Reviews landing page", () => {
  const dash = app.slice(app.indexOf("async function dashboard() {"), app.indexOf("// ---- new review ----"));
  assert.doesNotMatch(app, /A signed receipt/);
  assert.doesNotMatch(app, /\bsigned (seal|receipt)\b(?! pack)/i, "no 'signed seal/receipt' claim outside 'signed pack'");
  assert.match(dash, /Evidence Seal demonstration and its limits/);
  assert.match(app, /An unsigned receipt recording a historical Zcash Testnet commitment linked to a signed evidence pack\. Receipt authenticity is unverified\./);
});

test("C-2 the global FIXTURE banner keeps its provenance label and separates historical observations", () => {
  assert.match(app, /"FIXTURE mode\. Technical provenance label\./);
  assert.match(app, /synthetic and deterministic, not live evidence/);
  assert.match(app, /Historical Testnet observations and earlier live records are labelled as such/);
  assert.match(app, /not independently verified blockchain evidence/);
});

test("C-3 the Merkle proof download is disabled until a commitment exists and a field is selected", () => {
  const m = fnBody("merkleBlock");
  assert.match(m, /prove\.disabled = true/);
  assert.match(m, /prove\.disabled = !ready/);
  assert.match(m, /committed && ids\.length > 0/);
  assert.match(m, /after you create the field commitment/);
  assert.match(m, /after you select at least one field/);
  assert.match(m, /Select at least one field to prove/, "the server-side style guard remains");
});
