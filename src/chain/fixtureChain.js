// FIXTURE chain state, persisted in SQLite so restarts keep the same outputs. Labelled FIXTURE everywhere.
import { randomBytes } from "node:crypto";
import { getRow, allRows, tx } from "../store/db.js";
import { ZecError } from "../errors/zecError.js";
import { FixtureWatchOnly } from "./watchonly.js";

export const FIXTURE_START_TIP = 4762600;

export class FixtureChain {
  constructor(db) {
    this.db = db;
    this.db.prepare("INSERT OR IGNORE INTO fixture_chain (id, tip) VALUES (1, ?)").run(FIXTURE_START_TIP);
  }
  state() {
    const { tip } = getRow(this.db, "SELECT tip FROM fixture_chain WHERE id = 1");
    const outputs = allRows(this.db, "SELECT txid, to_address AS toAddress, height, zat, pool FROM fixture_outputs ORDER BY height, txid");
    return { tip, outputs: outputs.map((o) => ({ ...o, isChange: false })) };
  }
  feed() {
    const s = this.state();
    return new FixtureWatchOnly({ tip: s.tip, outputs: s.outputs });
  }
  advance(blocks = 1) {
    if (!Number.isInteger(blocks) || blocks < 1 || blocks > 1000) throw new ZecError("invalid_blocks", "blocks must be 1..1000");
    this.db.prepare("UPDATE fixture_chain SET tip = tip + ? WHERE id = 1").run(blocks);
    return this.state().tip;
  }
  /** Adds one output at the current tip. txid is random unless supplied (64 hex). */
  addOutput({ toAddress, zat, pool = "ironwood", txid, height }) {
    if (!Number.isSafeInteger(zat) || zat <= 0) throw new ZecError("invalid_amount", "zat must be a positive integer");
    const s = this.state();
    const id = txid ?? randomBytes(32).toString("hex");
    if (!/^[0-9a-f]{64}$/.test(id)) throw new ZecError("invalid_txid", "txid must be 64 lowercase hex");
    return tx(this.db, () => {
      this.db.prepare("INSERT INTO fixture_outputs (txid, to_address, height, zat, pool) VALUES (?,?,?,?,?)")
        .run(id, toAddress, height ?? s.tip, zat, pool);
      return { txid: id, height: height ?? s.tip };
    });
  }
}
