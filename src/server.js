// Entry point: node src/server.js --mode fixture|live [--port 4410] [--db path] [--address-file f]
//                                  [--devtool bin --watch-wallet dir]
// Binds 127.0.0.1 only. The mode is fixed at start: a LIVE server never serves FIXTURE data and vice versa.
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./store/db.js";
import { recoverStale } from "./ai/inferenceLedger.js";
import { createApp, ROOT } from "./api/app.js";
import { createHttpServer } from "./api/http.js";

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k?.startsWith("--")) throw new Error(`unexpected argument ${k}`);
    out[k.slice(2)] = argv[i + 1];
  }
  return out;
}

export function start(args = parseArgs(process.argv.slice(2))) {
  const mode = args.mode ?? "fixture";
  if (mode !== "fixture" && mode !== "live") throw new Error("--mode must be fixture or live");
  const port = Number(args.port ?? 4410);
  const dbPath = args.db ?? join(ROOT, "data", `${mode}.sqlite`);
  mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  const db = openDb(dbPath);
  // Calls still in_flight belong to a previous process: their outcome is unknown. They are never retried.
  const stale = recoverStale(db, new Date().toISOString());
  const config = { addressFile: args["address-file"], devtoolPath: args.devtool, watchDir: args["watch-wallet"], sealReceiptPath: args["seal-receipt"], sealOpeningPath: args["seal-opening"] };
  if (args["enable-live-ai"] === "yes") {
    if (mode !== "live") throw new Error("--enable-live-ai is allowed only with --mode live");
    const maxOrders = Number(args["ai-max-orders"] ?? 1);
    if (!Number.isSafeInteger(maxOrders) || maxOrders < 1 || maxOrders > 5) throw new Error("--ai-max-orders must be 1..5");
    // The key is read here only, handed to the provider in memory, and never printed or passed to subprocesses.
    const apiKey = process.env.OVERPAY_API_KEY;
    if (!apiKey) throw new Error("OVERPAY_API_KEY must be set in the server environment for --enable-live-ai");
    config.liveAi = { apiKey, maxOrders };
  }
  const app = createApp({ db, mode, config });
  const server = createHttpServer({ app, port });
  server.listen(port, "127.0.0.1", () => {
    console.log(`ZecEvidence ${mode.toUpperCase()} server on http://127.0.0.1:${port}  (db: ${dbPath})`);
    if (stale) console.log(`recovered ${stale} in-flight AI call(s) as unknown_outcome (not retried)`);
    if (config.liveAi) console.log(`live AI enabled: max ${config.liveAi.maxOrders} paid order(s), cap 1 cent each`);
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    start();
  } catch (err) {
    // Operator-facing failure: a code and a message, never a stack trace (stacks can show local paths).
    console.error(`error ${err.code ?? "startup_failed"}: ${err.message}`);
    process.exit(2);
  }
}
