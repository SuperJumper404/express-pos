const pool = require("../config/dbPool");
const { withTransaction } = require("../helpers/withTransaction");
const DomainError = require("../helpers/domainError");
const { assertNoActiveTerminalPayment } = require("../helpers/terminalOrderPayment");
const { isCashRegisterOrderDueAndArchivable } = require("../helpers/cashRegisterPayment");

const methodOptions = ["Espèces", "Carte bancaire", "Ticket restaurant", "Chèque", "TPE Stripe"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const cents = value => Math.round(Number(value) * 100);
const query = async (connection, sql, args) => (await connection.query(sql, args))[0];
const fail = (status, code, message) => { throw new DomainError(status, code, message); };
const invalid = () => fail(422, "CASH_SPLIT_INVALID", "Vérifiez le montant et le mode de paiement de la part.");

const readParts = ({ shopId, orderId, connection = pool }) => query(connection, `SELECT p.*, t.id terminal_payment_id,
  CASE WHEN p.terminal_key IS NULL THEN 'succeeded'
       ELSE COALESCE(t.status, IF(p.failed_without_payment = 1, 'failed', 'creating')) END AS payment_status
  FROM cash_register_split_parts p
  LEFT JOIN stripe_terminal_payments t ON t.shopid = p.shopid AND t.idempotency_key = p.terminal_key
  WHERE p.shopid = ? AND p.order_id = ? ORDER BY p.id`, [shopId, orderId]);

const confirmedParts = rows => rows.filter(row => row.payment_status === "succeeded").map(row => ({
  paymentMethod: row.payment_method,
  amountCents: Number(row.amount_cents),
}));
const isWaiting = row => ["creating", "processing"].includes(row.payment_status);
const splitTotal = rows => confirmedParts(rows).reduce((sum, part) => sum + part.amountCents, 0);

const assertOrderCanSplit = order => {
  if (!order) fail(404, "ORDER_NOT_FOUND", "Commande introuvable.");
  if (!isCashRegisterOrderDueAndArchivable(order) ||
      (order.payment_provider != null && order.payment_provider !== "counter") ||
      order.stripe_payment_intent_id != null || order.stripe_terminal_payment_id != null ||
      order.delivery_id != null || order.fulfillment_type === "delivery" || cents(order.subtotal) <= 0) {
    fail(409, "CASH_SPLIT_INELIGIBLE", "Cette commande ne peut pas être divisée.");
  }
};

const view = (order, rows) => ({
  orderId: Number(order.id),
  totalCents: cents(order.subtotal),
  remainingCents: cents(order.subtotal) - splitTotal(rows),
  parts: rows.map(row => ({ requestId: row.request_id, paymentMethod: row.payment_method,
    amountCents: Number(row.amount_cents), status: row.payment_status, canCancel: row.terminal_payment_id != null && isWaiting(row) })),
});

const buildCashRegisterSplit = ({
  connection = pool,
  transaction = withTransaction,
  terminal = () => require("../controllers/c_stripeTerminal").getDefaultPaymentService(),
} = {}) => {
  const getOrder = async ({ shopId, orderId }, db = connection, lock = false) => (await query(db,
    `SELECT * FROM orders WHERE shopid = ? AND id = ?${lock ? " FOR UPDATE" : ""}`, [shopId, orderId]))[0];
  const get = async (context) => {
    const order = await getOrder(context);
    if (!order) {
      const [receipt] = await query(connection, `SELECT id FROM cash_register_settlements
        WHERE shopid = ? AND idempotency_key = ? AND payment_parts IS NOT NULL`,
      [context.shopId, `split-order:${context.orderId}`]);
      if (receipt) return { receiptId: Number(receipt.id) };
    }
    assertOrderCanSplit(order);
    let rows = await readParts({ ...context, connection });
    const pending = rows.find(isWaiting);
    if (pending?.terminal_payment_id) {
      try {
        await terminal().getStandalonePaymentStatus({ shopId: context.shopId, cashierUserId: pending.cashier_id, paymentId: pending.terminal_payment_id });
        rows = await readParts({ ...context, connection });
      } catch (_) { /* Keep the last known state if Stripe is unavailable. */ }
    }
    return view(order, rows);
  };
  const add = async (context, input = {}) => {
    const { requestId, amountCents, paymentMethod } = input;
    if (typeof requestId !== "string" || !uuid.test(requestId) ||
        !Number.isSafeInteger(amountCents) || amountCents <= 0 || !methodOptions.includes(paymentMethod) ||
        (paymentMethod === "TPE Stripe" && (amountCents < 50 || amountCents > 99999999))) invalid();
    const key = requestId.toLowerCase();
    const part = await transaction(async db => {
      await query(db, "SELECT id FROM shop WHERE id = ? FOR UPDATE", [context.shopId]);
      const order = await getOrder(context, db, true);
      assertOrderCanSplit(order);
      const rows = await readParts({ ...context, connection: db });
      const prior = rows.find(row => row.request_id === key);
      if (prior) {
        if (Number(prior.amount_cents) !== amountCents || prior.payment_method !== paymentMethod) {
          fail(409, "CASH_SPLIT_CONFLICT", "Cette tentative correspond à une autre part.");
        }
        return prior;
      }
      if (rows.some(isWaiting)) fail(409, "CASH_SPLIT_PENDING", "Attendez la réponse du terminal avant d’ajouter une part.");
      if (amountCents > cents(order.subtotal) - splitTotal(rows)) invalid();
      await assertNoActiveTerminalPayment({ connection: db, shopId: context.shopId, orderId: context.orderId, allowSplit: true });
      const terminalKey = paymentMethod === "TPE Stripe" ? `terminal:standalone:${context.shopId}:${context.cashierId}:${key}` : null;
      await query(db, `INSERT INTO cash_register_split_parts
        (shopid, order_id, cashier_id, request_id, amount_cents, payment_method, terminal_key) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [context.shopId, context.orderId, context.cashierId, key, amountCents, paymentMethod, terminalKey]);
      return { payment_status: terminalKey ? "creating" : "succeeded", cashier_id: context.cashierId };
    });
    let terminalError;
    if (paymentMethod === "TPE Stripe" && part.payment_status === "creating") {
      if (Number(part.cashier_id) !== context.cashierId) fail(409, "CASH_SPLIT_CASHIER", "Reprenez la part sur la caisse qui l’a lancée.");
      try {
        await terminal().startStandalonePayment({ shopId: context.shopId, cashierUserId: context.cashierId, amountCents, attemptKey: key });
      } catch (error) {
        terminalError = typeof error.code === "string" && error.statusCode ? error.code : "TERMINAL_RECOVERY_REQUIRED";
        // Only release a rejected attempt when no terminal payment was created.
        if (["TERMINAL_NO_READER", "TERMINAL_READER_BUSY", "TERMINAL_CONNECT_NOT_READY", "PAYMENT_PROVIDER_CHANGED"].includes(error.code)) {
          await query(connection, `UPDATE cash_register_split_parts p LEFT JOIN stripe_terminal_payments t
            ON t.shopid = p.shopid AND t.idempotency_key = p.terminal_key SET p.failed_without_payment = 1
            WHERE p.shopid = ? AND p.order_id = ? AND p.request_id = ? AND t.id IS NULL`,
          [context.shopId, context.orderId, key]);
        }
      }
    }
    const snapshot = await get(context);
    return terminalError ? { ...snapshot, terminalError } : snapshot;
  };
  const cancel = async (context, requestId) => {
    const rows = await readParts({ ...context, connection });
    const part = rows.find(row => row.request_id === requestId && isWaiting(row));
    if (!part?.terminal_payment_id) return get(context);
    try {
      await terminal().cancelStandalonePayment({
        shopId: context.shopId, cashierUserId: part.cashier_id, paymentId: part.terminal_payment_id,
      });
    } catch (error) {
      const snapshot = await get(context);
      return { ...snapshot, terminalError: typeof error.code === "string" && error.statusCode
        ? error.code : "TERMINAL_RECOVERY_REQUIRED" };
    }
    return get(context);
  };
  return { get, add, cancel };
};

module.exports = { buildCashRegisterSplit, readParts, confirmedParts, isWaiting, assertOrderCanSplit };
