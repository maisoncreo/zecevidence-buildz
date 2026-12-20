#!/usr/bin/env node
// CLI: demo (FIXTURE only), verify (offline), live-watch-check (LIVE, read-only).
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, allRows } from "./store/db.js";
import { ZecEvidence } from "./services/zecevidence.js";
import { FixtureAddressProvider } from "./services/addressFixture.js";
import { FixtureSource } from "./evidence/collector.js";
import { FixtureWatchOnly, LiveWatchOnly } from "./chain/watchonly.js";
import { LiveGithubSource } from "./github/client.js";
import { FixtureProvider } from "./ai/reviewer.js";
import { verifyPack, renderReport } from "./evidence/pack.js";
import { verifyDisclosure, verifyCertificate, packBodyHash } from "./evidence/disclosure.js";
import { parseZat, formatZat } from "./domain/money.js";
import { classify } from "./domain/matching.js";
import { ZecError } from "./errors/zecError.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "fixtures");
const OUT = join(ROOT, "out");
const KEYS = join(ROOT, "keys");

function loadJson(p) { return JSON.parse(readFileSync(p, "utf8")); }

function labelled(mode, msg) {
  return `[${mode.toUpperCase()}] ${msg}`;
}

/** Create or load the local demo signing key. Private key lives in keys/ (gitignored, mode 600). */
function demoKey() {
  mkdirSync(KEYS, { recursive: true });
  const priv = join(KEYS, "demo-ed25519.pem");
  if (!existsSync(priv)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    chmodSync(priv, 0o600);
  }
  const privateKey = readFileSync(priv, "utf8");
  const pub = createPublicKey(privateKey).export({ type: "spki", format: "pem" });
  return { privateKey, publicKey: pub, keyId: "demo-ed25519-local" };
}

async function runExample({ svc, name, snapshotPath, criteria, addrProvider, prov }) {
  const snapshot = loadJson(snapshotPath);
  const review = svc.createReview({ repo: snapshot.label.split(" ")[0], commit_sha: snapshot.commit.sha, criteria, mode: "fixture" });
  const ev = await svc.collectEvidence(review.id, new FixtureSource(snapshot));
  const checks = svc.runChecks(review.id).results;
  console.log(labelled("fixture", `${name}: evidence ${ev.evidence_count} items, checks ${checks.map((c) => c.outcome).join(" ")}`));

  const inv = svc.createInvoice(review.id, { expected_zat: parseZat("0.001") });
  const tip = 4762600;
  const payTxid = (name === "strong" ? "a" : "b").repeat(64);
  const feed1 = new FixtureWatchOnly({ tip, outputs: [{ txid: payTxid, height: tip, pool: "ironwood", zat: 100000, toAddress: inv.address }] });
  const r1 = svc.reconcile(feed1);
  console.log(labelled("fixture", `${name}: invoice ${inv.id} ${formatZat(inv.expected_zat)} TAZ -> ${svc.publicInvoice(inv.id).state} (1 conf) applied=${r1.applied.length}`));
  const feed2 = new FixtureWatchOnly({ tip: tip + 1, outputs: [{ txid: payTxid, height: tip, pool: "ironwood", zat: 100000, toAddress: inv.address }] });
  svc.reconcile(feed2);
  const paidInv = svc.publicInvoice(inv.id);
  console.log(labelled("fixture", `${name}: invoice ${inv.id} -> ${paidInv.state} (confirmations ${paidInv.confirmations})`));

  const ai = svc.runInference(review.id, { provider: prov, maxCents: 25 }).then((r) => r);
  return { review, paidInv, ai, checks, payTxid };
}

async function demo() {
  mkdirSync(OUT, { recursive: true });
  const key = demoKey();
  const criteria = loadJson(join(FIX, "criteria.json"));
  const results = [];
  for (const name of ["strong", "defective"]) {
    const dir = join(OUT, "demo", name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const db = openDb(join(dir, "zecevidence.sqlite"));
    const addr = new FixtureAddressProvider(`fixture-addr-${name}`);
    const svc = new ZecEvidence({ db, addressProvider: addr, mode: "fixture" });
    const ex = await runExampleAsync({ svc, name, snapshotPath: join(FIX, "repos", `${name}.json`), criteria, prov: new FixtureProvider({ scenario: "good" }) });
    const decision = svc.recordDecision(ex.review.id, {
      outcome: name === "strong" ? "accepted" : "needs_work",
      reviewer: "reviewer-demo",
      justification: name === "strong" ? null : null,
    });
    const pack = svc.buildPack(ex.review.id, { privateKey: key.privateKey, keyId: key.keyId });
    const v = verifyPack(pack, { publicKey: key.publicKey, allowFixture: true });
    writeFileSync(join(dir, "pack.json"), JSON.stringify(pack, null, 2));
    writeFileSync(join(dir, "report.md"), renderReport(pack));
    writeFileSync(join(dir, "public-key.pem"), key.publicKey);
    console.log(labelled("fixture", `${name}: decision ${decision.outcome}, pack verify ${v.ok ? "OK" : "FAILED " + v.failed.join(",")}`));
    results.push({ name, verify: v.ok, decision: decision.outcome, invoice: ex.paidInv.state });
    db.close();
  }
  console.log(labelled("fixture", "negative payment scenarios on the strong review:"));
  await negatives();
  console.log(JSON.stringify({ mode: "fixture", results }, null, 2));
}

async function runExampleAsync(args) {
  const ex = await runExample({ ...args, addrProvider: null });
  const r = await ex.ai;
  console.log(labelled("fixture", `${args.name}: AI review call ${r.call_id} accepted=${r.accepted ?? 0} rejected=${(r.rejected ?? []).length}`));
  return ex;
}

async function negatives() {
  // Each case gets its own invoice so that one case cannot influence another.
  const file = join(OUT, "demo", "negatives.sqlite");
  rmSync(file, { force: true });
  const db = openDb(file);
  const svc = new ZecEvidence({ db, addressProvider: new FixtureAddressProvider("fixture-neg"), mode: "fixture" });
  const snapshot = loadJson(join(FIX, "repos", "strong.json"));
  const review = svc.createReview({ repo: "example/strong-sample", commit_sha: snapshot.commit.sha, criteria: loadJson(join(FIX, "criteria.json")), mode: "fixture" });
  await svc.collectEvidence(review.id, new FixtureSource(snapshot));
  svc.runChecks(review.id);
  const tip = 4762700;
  const cases = [
    { name: "underpay 0.0005", zat: 50000, pool: "ironwood", toFor: "inv", h: tip - 5 },
    { name: "overpay 0.01", zat: 1000000, pool: "ironwood", toFor: "inv", h: tip - 5 },
    { name: "unrelated address", zat: 100000, pool: "ironwood", toFor: "other", h: tip - 5 },
    { name: "wrong pool (orchard)", zat: 100000, pool: "orchard", toFor: "inv", h: tip - 5 },
    { name: "exact amount, 1 confirmation", zat: 100000, pool: "ironwood", toFor: "inv", h: tip },
  ];
  cases.forEach((c, i) => {
    const inv = svc.createInvoice(review.id, { expected_zat: parseZat("0.001") });
    const to = c.toFor === "inv" ? inv.address : "fixture-unrelated-address";
    const txid = String(i + 1).padStart(2, "0").repeat(32);
    svc.reconcile(new FixtureWatchOnly({ tip, outputs: [{ txid, height: c.h, pool: c.pool, zat: c.zat, toAddress: to }] }));
    console.log(labelled("fixture", `  ${c.name}: invoice state ${svc.publicInvoice(inv.id).state}`));
  });
  const idle = svc.createInvoice(review.id, { expected_zat: parseZat("0.001") });
  svc.reconcile(new FixtureWatchOnly({ tip, outputs: [] }));
  console.log(labelled("fixture", `  no payment seen: invoice state ${svc.publicInvoice(idle.id).state}`));
  db.close();
}

function verifyCmd(args) {
  const packPath = args[0];
  const pubIdx = args.indexOf("--pubkey");
  const allowFixture = args.includes("--allow-fixture");
  if (!packPath || pubIdx < 0) throw new ZecError("usage", "usage: verify <pack.json> --pubkey <pem> [--allow-fixture]");
  const pack = loadJson(packPath);
  const publicKey = readFileSync(args[pubIdx + 1], "utf8");
  const v = verifyPack(pack, { publicKey, allowFixture });
  console.log(JSON.stringify(v, null, 2));
  process.exitCode = v.ok ? 0 : 1;
}

// ZCASH-012 C3: offline verification of a disclosure or certificate with a pinned issuer public key.
// The verifier must supply both the key file and the expected key id: nothing is trusted from the document itself.
function verifyDocCmd(args) {
  const docPath = args[0];
  const pubIdx = args.indexOf("--pubkey");
  const kidIdx = args.indexOf("--key-id");
  const parentIdx = args.indexOf("--parent");
  if (!docPath || pubIdx < 0 || kidIdx < 0) throw new ZecError("usage", "usage: verify-doc <disclosure|certificate.json> --pubkey <pem> --key-id <id> [--parent <pack.json>]");
  const doc = loadJson(docPath);
  const publicKey = readFileSync(args[pubIdx + 1], "utf8");
  const keyId = args[kidIdx + 1];
  const parentPack = parentIdx >= 0 ? loadJson(args[parentIdx + 1]) : null;
  const v = doc.format === "zecevidence-disclosure"
    ? verifyDisclosure(doc, { publicKey, keyId, parentPack })
    : doc.format === "zecevidence-certificate"
      ? verifyCertificate(doc, { publicKey, keyId, packBodySha256: parentPack ? packBodyHash(parentPack) : null })
      : { ok: false, checks: [{ name: "format", status: "FAIL", detail: "not a disclosure or certificate" }], failed: ["format"] };
  console.log(JSON.stringify(v, null, 2));
  process.exitCode = v.ok ? 0 : 1;
}

function liveWatchCheck(args) {
  const get = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const walletDir = get("--wallet");
  const devtool = get("--devtool");
  const address = get("--invoice-address");
  const expected = get("--expected-zec") ?? "0.001";
  if (!walletDir || !devtool || !address) throw new ZecError("usage", "usage: live-watch-check --wallet <dir> --devtool <bin> --invoice-address <addr> [--expected-zec 0.001]");
  const expectedZat = parseZat(expected);
  const feed = new LiveWatchOnly({ devtoolPath: devtool, walletDir });
  feed.sync();
  const tip = feed.tip();
  const outs = feed.outputs();
  const mine = outs.filter((o) => o.toAddress === address);
  console.log(labelled("live", `tip ${tip}; received outputs ${outs.length}; to invoice address ${mine.length}`));
  for (const o of mine) {
    const conf = tip - o.height + 1;
    const v = classify({ toAddress: o.toAddress, invoiceAddress: address, expectedZat, zat: o.zat, pool: o.pool, confirmations: conf, invoicePaid: false, invoicePaidTxid: null, txid: o.txid, txidBoundElsewhere: false });
    console.log(labelled("live", `txid ${o.txid.slice(0, 12)}… height ${o.height} pool ${o.pool} zat ${o.zat} confirmations ${conf} -> verdict ${v}`));
  }
}

/** LIVE: read-only collection from public GitHub at a pinned commit. Not part of npm test. */
async function liveGithubCheck(args) {
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
  const repo = opt("repo");
  const sha = opt("sha");
  const criteriaPath = opt("criteria") ?? join(FIX, "criteria-hello-world.json");
  if (!repo || !sha) throw new ZecError("usage", "usage: live-github-check --repo owner/name --sha <40-hex> [--criteria file]");
  const criteria = loadJson(criteriaPath);
  mkdirSync(join(OUT, "live-github"), { recursive: true });
  const dbPath = join(OUT, "live-github", `check-${Date.now()}.sqlite`);
  const { openDb: open } = await import("./store/db.js");
  const db = open(dbPath);
  const svc = new ZecEvidence({ db, now: () => new Date().toISOString(), addressProvider: new FixtureAddressProvider("unused"), mode: "live" });
  const review = svc.createReview({ repo, commit_sha: sha, criteria, mode: "live" });
  const source = new LiveGithubSource({ repo });
  const ev = await svc.collectEvidence(review.id, source);
  const checks = svc.runChecks(review.id).results;
  const out = {
    mode: "live", label: "LIVE: public GitHub, read-only, no token", repo, commit_sha: sha,
    criteria_version: criteria.criteria_version, requests: source.requests, collected: ev,
    evidence: svc.evidenceSummary(review.id).map(({ excerpt_preview, ...e }) => e),
    checks,
  };
  const file = join(OUT, "live-github", `check-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(labelled("live", `${repo}@${sha.slice(0, 12)}: evidence ${ev.evidence_count} items, requests ${source.requests}`));
  for (const c of checks) console.log(labelled("live", `${c.criterion_id}: ${c.outcome} — ${c.reason}`));
  console.log(labelled("live", `wrote ${file.replace(ROOT + "/", "")}`));
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === "demo") await demo();
  else if (cmd === "verify") verifyCmd(rest);
  else if (cmd === "verify-doc") verifyDocCmd(rest);
  else if (cmd === "live-watch-check") liveWatchCheck(rest);
  else if (cmd === "live-github-check") await liveGithubCheck(rest);
  else console.log("usage: node src/cli.js <demo|verify|live-watch-check|live-github-check>");
} catch (err) {
  console.error(err instanceof ZecError ? `error ${err.code}: ${err.message}` : err);
  process.exitCode = 1;
}
