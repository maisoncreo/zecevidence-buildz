// LIVE invoice addresses come from a file of PUBLIC testnet unified addresses, generated offline.
// The runtime never holds spending keys and never derives addresses itself.
// Allocation is persistent: an address is bound to at most one invoice, forever (table address_pool).
import { readFileSync } from "node:fs";
import { getRow, allRows } from "../store/db.js";
import { ZecError } from "../errors/zecError.js";

const TESTNET_UA_RE = /^utest1[a-z0-9]{60,}$/;

export function loadAddressFile(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ZecError("address_file_not_found", `address file not found: ${path}. Generate public testnet addresses first (see the address generation step in docs/LIVE_SETUP.md)`);
  }
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  for (const a of lines) {
    if (!TESTNET_UA_RE.test(a)) throw new ZecError("address_file_invalid", "address file must contain only testnet unified addresses (utest1...)");
  }
  if (new Set(lines).size !== lines.length) throw new ZecError("address_file_invalid", "address file contains duplicate addresses");
  return lines;
}

export class FileAddressPool {
  /** Imports the addresses (idempotent: already known addresses keep their allocation state). */
  constructor({ db, addresses, now = () => new Date().toISOString() }) {
    this.db = db;
    this.now = now;
    const ins = db.prepare("INSERT OR IGNORE INTO address_pool (address, imported_at) VALUES (?, ?)");
    for (const a of addresses) ins.run(a, now());
  }

  /**
   * Allocates one unused address to invoiceId. MUST be called inside the caller's transaction,
   * so the invoice row and the allocation commit together.
   */
  allocate(invoiceId) {
    const row = getRow(this.db, "SELECT address FROM address_pool WHERE allocated_invoice_id IS NULL ORDER BY imported_at, address LIMIT 1");
    if (!row) throw new ZecError("address_pool_empty", "no unused invoice address left; generate more public addresses offline");
    const res = this.db.prepare("UPDATE address_pool SET allocated_invoice_id=?, allocated_at=? WHERE address=? AND allocated_invoice_id IS NULL")
      .run(invoiceId, this.now(), row.address);
    if (Number(res.changes) !== 1) throw new ZecError("address_allocation_conflict", "address was allocated concurrently");
    return row.address;
  }

  stats() {
    const r = allRows(this.db, "SELECT COUNT(*) AS total, SUM(CASE WHEN allocated_invoice_id IS NULL THEN 1 ELSE 0 END) AS free FROM address_pool");
    return { total: Number(r[0].total), free: Number(r[0].free ?? 0) };
  }
}
