// Persistent, non-reusable invoice address allocation (ZCASH-009B).
import { test } from "node:test";
import assert from "node:assert/strict";
import { FileAddressPool } from "../src/services/addressPool.js";
import { ZecEvidence } from "../src/services/zecevidence.js";
import { openDb } from "../src/store/db.js";
import { checkedReview, now, tempDbPath } from "./helpers.js";

const addr = (i) => `utest1${String(i).padStart(2, "0")}${"q".repeat(70)}`;

function service(path, addresses) {
  const db = openDb(path);
  const svc = new ZecEvidence({ db, now, addressProvider: new FileAddressPool({ db, addresses, now }), mode: "live" });
  return { db, svc };
}

test("P-A1 each invoice gets a distinct address and the allocation is recorded", async () => {
  const path = tempDbPath();
  const { db, svc } = service(path, [addr(1), addr(2)]);
  const review = await checkedReview(svc);
  const a = svc.createInvoice(review.id, { expected_zat: 100000 });
  const b = svc.createInvoice(review.id, { expected_zat: 100000 });
  assert.notEqual(a.address, b.address);
  const rows = db.prepare("SELECT allocated_invoice_id FROM address_pool ORDER BY address").all();
  assert.deepEqual(rows.map((r) => r.allocated_invoice_id).sort(), [a.id, b.id].sort());
});
test("P-A2 allocation survives restart: a reopened pool never hands out an allocated address", async () => {
  const path = tempDbPath();
  const first = service(path, [addr(1), addr(2)]);
  const review = await checkedReview(first.svc);
  const a = first.svc.createInvoice(review.id, { expected_zat: 100000 });
  const second = service(path, [addr(1), addr(2)]); // re-import the same file
  const review2 = await checkedReview(second.svc);
  const b = second.svc.createInvoice(review2.id, { expected_zat: 100000 });
  assert.notEqual(a.address, b.address);
  assert.equal(second.db.prepare("SELECT COUNT(*) AS n FROM address_pool").get().n, 2);
});
test("P-A3 exhausted pool refuses the invoice and creates no invoice row", async () => {
  const path = tempDbPath();
  const { db, svc } = service(path, [addr(1)]);
  const review = await checkedReview(svc);
  svc.createInvoice(review.id, { expected_zat: 100000 });
  await assert.rejects(async () => svc.createInvoice(review.id, { expected_zat: 100000 }), { code: "address_pool_empty" });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoices").get().n, 1);
});
test("P-A4 importing the same address twice keeps one pool row", () => {
  const db = openDb(tempDbPath());
  const pool = new FileAddressPool({ db, addresses: [addr(1), addr(1)], now });
  assert.equal(pool.stats().total, 1);
});
