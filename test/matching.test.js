import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../src/domain/matching.js";

const base = {
  toAddress: "addr-1", invoiceAddress: "addr-1", expectedZat: 100000, zat: 100000, pool: "ironwood",
  confirmations: 2, invoicePaid: false, invoicePaidTxid: null, txid: "t1", txidBoundElsewhere: false,
};
const v = (o) => classify({ ...base, ...o });

test("M1 exact, Ironwood, two confirmations -> paid", () => assert.equal(v({}), "paid"));
test("M2 one confirmation -> pending_confirmations", () => assert.equal(v({ confirmations: 1 }), "pending_confirmations"));
test("M3 underpayment is never paid", () => assert.equal(v({ zat: 99999 }), "underpaid"));
test("M4 overpayment goes to review", () => assert.equal(v({ zat: 1000000 }), "overpaid_review"));
test("M5 wrong pool is never paid", () => assert.equal(v({ pool: "orchard" }), "wrong_pool"));
test("M6 second payment to a paid invoice is ignored", () => {
  assert.equal(v({ invoicePaid: true, invoicePaidTxid: "t0" }), "ignored_invoice_already_paid");
});
test("M7 txid bound to another invoice is ignored", () => assert.equal(v({ txidBoundElsewhere: true }), "ignored_txid_bound_elsewhere"));
test("M8 amount problem outranks pool problem", () => assert.equal(v({ zat: 1000000, pool: "orchard" }), "overpaid_review"));
test("M9 unrelated address is ignored", () => assert.equal(v({ toAddress: "other" }), "ignored_unrelated"));
test("M10 re-scan of the paying txid stays paid", () => {
  assert.equal(v({ invoicePaid: true, invoicePaidTxid: "t1", txid: "t1" }), "paid");
});
test("M11 pending outranks txid-bound check when amount is exact", () => {
  assert.equal(v({ confirmations: 1, txidBoundElsewhere: false }), "pending_confirmations");
});
