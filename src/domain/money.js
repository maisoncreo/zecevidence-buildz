// Exact integer-zatoshi arithmetic. No floating point touches money.
import { ZecError } from "../errors/zecError.js";

export const ZAT_PER_TAZ = 100_000_000n;
const AMOUNT_RE = /^\d+(\.\d{1,8})?$/;

/** "0.001" -> 100000. Rejects more than 8 decimals, signs, exponents, empty and zero. */
export function parseZat(amount) {
  if (typeof amount !== "string" || !AMOUNT_RE.test(amount)) {
    throw new ZecError("invalid_amount", `amount must be a decimal string with at most 8 decimals`);
  }
  const [whole, frac = ""] = amount.split(".");
  const zat = BigInt(whole) * ZAT_PER_TAZ + BigInt((frac + "00000000").slice(0, 8));
  if (zat <= 0n) throw new ZecError("invalid_amount", "amount must be positive");
  if (zat > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZecError("invalid_amount", "amount too large");
  return Number(zat);
}

/** 100000 -> "0.00100000". */
export function formatZat(zat) {
  if (!Number.isSafeInteger(zat) || zat < 0) throw new ZecError("invalid_amount", "zat must be a non-negative safe integer");
  const s = String(zat).padStart(9, "0");
  return `${s.slice(0, -8)}.${s.slice(-8)}`;
}
