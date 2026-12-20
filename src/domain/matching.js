// Deterministic payment matching (ARCHITECTURE.md section 4.4). Pure function.
// Order of checks matters: amount problems are reviewed before pool or confirmation issues.

export const VERDICTS = Object.freeze([
  "ignored_unrelated",
  "underpaid",
  "overpaid_review",
  "wrong_pool",
  "ignored_invoice_already_paid",
  "ignored_txid_bound_elsewhere",
  "pending_confirmations",
  "late_payment_review",
  "paid",
]);

export const REQUIRED_POOL = "ironwood";
export const MIN_CONFIRMATIONS = 2;

/**
 * @param {object} o
 * @param {string} o.toAddress      receiving address of the output
 * @param {string} o.invoiceAddress address issued for the invoice
 * @param {number} o.zat            output value in zatoshi (integer)
 * @param {string} o.pool           pool name, e.g. "ironwood"
 * @param {number} o.confirmations  tip - mined_height + 1
 * @param {boolean} o.invoicePaid   invoice already in state paid
 * @param {string|null} o.invoicePaidTxid
 * @param {string} o.txid
 * @param {boolean} o.txidBoundElsewhere
 */
export function classify(o) {
  if (o.toAddress !== o.invoiceAddress) return "ignored_unrelated";
  if (o.zat < o.expectedZat) return "underpaid";
  if (o.zat > o.expectedZat) return "overpaid_review";
  if (o.pool !== REQUIRED_POOL) return "wrong_pool";
  if (o.invoicePaid && o.invoicePaidTxid !== o.txid) return "ignored_invoice_already_paid";
  if (o.invoicePaid && o.invoicePaidTxid === o.txid) return "paid";
  if (o.txidBoundElsewhere) return "ignored_txid_bound_elsewhere";
  if (o.confirmations < MIN_CONFIRMATIONS) return "pending_confirmations";
  return "paid";
}
