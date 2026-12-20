import { test } from "node:test";
import assert from "node:assert/strict";
import { canTransition, transition, TERMINAL_STATES } from "../src/domain/invoiceStates.js";

test("S1 documented transitions are allowed", () => {
  const ok = [
    ["awaiting_payment", "pending_confirmations"], ["awaiting_payment", "needs_review"], ["awaiting_payment", "expired"],
    ["pending_confirmations", "paid"], ["pending_confirmations", "awaiting_payment"], ["pending_confirmations", "expired_pending"],
    ["paid", "needs_review"], ["expired", "needs_review"], ["expired_pending", "needs_review"],
  ];
  for (const [a, b] of ok) assert.ok(canTransition(a, b), `${a} -> ${b} should be allowed`);
});
test("S2 illegal transitions are rejected with a stable code", () => {
  assert.throws(() => transition("paid", "awaiting_payment"), { code: "illegal_transition" });
  assert.throws(() => transition("awaiting_payment", "paid"), { code: "illegal_transition" }); // must pass pending
  assert.throws(() => transition("expired", "paid"), { code: "illegal_transition" });
});
test("S3 terminal states have no outgoing edges", () => {
  assert.deepEqual([...TERMINAL_STATES].sort(), ["closed_unpaid"]);
});
test("S4 needs_review -> paid only by a human actor", () => {
  assert.equal(canTransition("needs_review", "paid", "engine"), false);
  assert.equal(canTransition("needs_review", "paid", "human"), true);
});
test("S5 paid is never re-entered automatically", () => {
  assert.equal(canTransition("needs_review", "paid", "engine"), false);
  assert.equal(canTransition("closed_unpaid", "paid", "human"), false);
});
