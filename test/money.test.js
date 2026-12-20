import { test } from "node:test";
import assert from "node:assert/strict";
import { parseZat, formatZat } from "../src/domain/money.js";

test("D1 parses 0.001 TAZ to 100000 zatoshi", () => assert.equal(parseZat("0.001"), 100000));
test("D2 parses the smallest unit", () => assert.equal(parseZat("0.00000001"), 1));
test("D3 rejects more than 8 decimals", () => assert.throws(() => parseZat("0.000000001"), { code: "invalid_amount" }));
test("D4 rejects sign, exponent, empty, zero, NaN, non-string", () => {
  for (const bad of ["-1", "1e3", "", "0", "0.0", "NaN", 0.001, "1,5", " 1"]) {
    assert.throws(() => parseZat(bad), { code: "invalid_amount" }, `accepted ${JSON.stringify(bad)}`);
  }
});
test("D5 formats integer zatoshi as fixed 8 decimals", () => {
  assert.equal(formatZat(100000), "0.00100000");
  assert.equal(formatZat(1), "0.00000001");
  assert.equal(formatZat(1000000000), "10.00000000");
});
test("D6 values stay exact integers (no float drift)", () => {
  assert.equal(parseZat("0.1") + parseZat("0.2"), parseZat("0.3"));
  assert.ok(Number.isSafeInteger(parseZat("21000000")));
});
test("D7 rejects values beyond safe integer range", () => {
  assert.throws(() => parseZat("100000000000"), { code: "invalid_amount" });
});
