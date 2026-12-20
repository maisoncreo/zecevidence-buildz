// Watch-only chain adapters. Both expose the same shape:
//   tip(): number, outputs(): [{ txid, height, pool, zat, toAddress, isChange }]
// FIXTURE: deterministic in-memory data. LIVE: reads a view-only wallet with the official
// zcash-devtool, read-only, with a clean environment (no API keys, no tokens).
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { ZecError } from "../errors/zecError.js";

// Pool codes observed in zcash-devtool wallet views (SPIKE_REPORT_D/F).
export const POOL_NAMES = Object.freeze({ 2: "sapling", 3: "orchard", 4: "ironwood" });

export class FixtureWatchOnly {
  constructor({ tip, outputs }) {
    this._tip = tip;
    this._outputs = outputs.map((o) => ({ ...o }));
  }
  mode() { return "fixture"; }
  sync() { /* no network in fixture mode */ }
  tip() { return this._tip; }
  outputs() { return this._outputs.map((o) => ({ ...o })); }
  // test helpers
  setTip(t) { this._tip = t; }
  setOutputs(list) { this._outputs = list.map((o) => ({ ...o })); }
}

const CLEAN_ENV = Object.freeze({ HOME: process.env.HOME ?? "", PATH: "/usr/bin:/bin" });

export class LiveWatchOnly {
  constructor({ devtoolPath, walletDir }) {
    if (!devtoolPath || !walletDir) throw new ZecError("config_missing", "devtoolPath and walletDir are required");
    this.devtoolPath = devtoolPath;
    this.walletDir = walletDir;
  }
  mode() { return "live"; }
  _run(args) {
    return execFileSync(this.devtoolPath, ["wallet", "-w", this.walletDir, ...args], {
      env: CLEAN_ENV, stdio: ["ignore", "pipe", "pipe"], timeout: 600_000, encoding: "utf8",
    });
  }
  sync() { this._run(["sync", "-s", "zecrocks"]); }
  tip() {
    const line = this._run(["balance", "--json"]).trim().split("\n").pop();
    return JSON.parse(line).chain_tip_height;
  }
  outputs() {
    const db = new DatabaseSync(`${this.walletDir}/data.sqlite`, { readOnly: true });
    try {
      const rows = db.prepare(`SELECT txid, tx_mined_height, output_pool, value, to_address, is_change
        FROM v_tx_outputs WHERE to_account_uuid IS NOT NULL AND from_account_uuid IS NULL`).all();
      return rows.map((r) => ({
        txid: Buffer.from(r.txid).reverse().toString("hex"),
        height: r.tx_mined_height,
        pool: POOL_NAMES[r.output_pool] ?? `unknown_${r.output_pool}`,
        zat: Number(r.value),
        toAddress: r.to_address,
        isChange: r.is_change === 1,
      })).filter((o) => !o.isChange);
    } finally {
      db.close();
    }
  }
}
