const DomainError = require("./domainError");

const openCashSplitSql = (orderAlias) => `(${orderAlias}.payment_parts IS NULL AND EXISTS (
  SELECT 1 FROM cash_register_split_parts part
  LEFT JOIN stripe_terminal_payments split_payment
    ON split_payment.shopid = part.shopid AND split_payment.idempotency_key = part.terminal_key
  WHERE part.shopid = ${orderAlias}.shopid AND part.order_id = ${orderAlias}.id
    AND (part.terminal_key IS NULL OR COALESCE(split_payment.status,
      IF(part.failed_without_payment = 1, 'failed', 'creating')) IN ('creating','processing','succeeded'))
))`;

// Call inside the commercial mutation transaction, after locking its order.
// Terminal creation/finalization also locks orders before their payment rows.
const assertNoActiveTerminalPayment = async ({ connection, shopId, orderId, allowSplit = false }) => {
  const [pending] = await connection.query(
    `SELECT p.id FROM stripe_terminal_payment_orders a
     JOIN stripe_terminal_payments p ON p.id = a.terminal_payment_id AND p.shopid = a.shopid
     WHERE a.shopid = ? AND a.order_id = ?
       AND p.status IN ('creating','processing') LIMIT 1 FOR UPDATE`,
    [shopId, orderId],
  );
  if (pending.length) throw new DomainError(409, "TERMINAL_PAYMENT_IN_PROGRESS",
    "Terminez ou annulez le paiement TPE en cours avant de modifier cette commande.");
  if (!allowSplit) await assertNoOpenCashSplit({ connection, shopId, orderId });
};

const assertNoOpenCashSplit = async ({ connection, shopId, orderId }) => {
  const [parts] = await connection.query(`SELECT o.id FROM orders o
    WHERE o.shopid = ? AND o.id = ? AND ${openCashSplitSql("o")} LIMIT 1`,
  [shopId, orderId]);
  if (parts.length) throw new DomainError(409, "CASH_SPLIT_IN_PROGRESS", "Reprenez l’encaissement en plusieurs parts dans le tiroir-caisse.");
};

const assertTerminalOrderCanBeDiscarded = (order) => {
  if (order.counter_checkout_hold === "split" && order.payment_status === "paid") {
    throw new DomainError(409, "CASH_SPLIT_REFUND_REQUIRED", "Cette commande est encaissée. Utilisez le parcours de remboursement.");
  }
  if (order.stripe_terminal_payment_id != null) {
    throw new DomainError(409, "TERMINAL_PAYMENT_REFUND_REQUIRED",
      "Cette commande a ete encaissee par TPE. Utilisez le parcours de remboursement et conservez son historique.");
  }
};

module.exports = { assertNoActiveTerminalPayment, assertNoOpenCashSplit, assertTerminalOrderCanBeDiscarded, openCashSplitSql };
