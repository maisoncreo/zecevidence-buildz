// Invoice state machine (ARCHITECTURE.md section 4.2). Pure, no I/O.
import { ZecError } from "../errors/zecError.js";

export const INVOICE_STATES = Object.freeze([
  "awaiting_payment",
  "pending_confirmations",
  "paid",
  "needs_review",
  "expired",
  "expired_pending",
  "closed_unpaid",
]);

// Edges. "paid" from needs_review is allowed only with actor "human".
const EDGES = {
  awaiting_payment: ["pending_confirmations", "needs_review", "expired"],
  pending_confirmations: ["paid", "awaiting_payment", "needs_review", "expired_pending"],
  paid: ["needs_review"], // reorg invalidation; never back to paid automatically
  needs_review: ["paid", "closed_unpaid"],
  expired: ["needs_review"],
  expired_pending: ["needs_review"], // late exact payment goes to review, never to paid
  closed_unpaid: [],
};

export const TERMINAL_STATES = Object.freeze(
  INVOICE_STATES.filter((s) => EDGES[s].length === 0),
);

export function canTransition(from, to, actor = "engine") {
  if (!EDGES[from]) throw new ZecError("illegal_transition", `unknown state ${from}`);
  if (!EDGES[from].includes(to)) return false;
  if (from === "needs_review" && to === "paid" && actor !== "human") return false;
  return true;
}

export function transition(from, to, actor = "engine") {
  if (!canTransition(from, to, actor)) {
    throw new ZecError("illegal_transition", `${from} -> ${to} not allowed for actor ${actor}`);
  }
  return to;
}
