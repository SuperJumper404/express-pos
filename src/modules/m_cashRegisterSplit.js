const pool = require("../config/dbPool");
const { withTransaction } = require("../helpers/withTransaction");
const DomainError = require("../helpers/domainError");
const { assertNoActiveTerminalPayment } = require("../helpers/terminalOrderPayment");
const { isCashRegisterOrderDueAndArchivable } = require("../helpers/cashRegisterPayment");
const { selection, storedSelection, readItems, checkAmount } = require("../helpers/splitPaymentItems");

const methodOptions = ["Espèces", "Carte bancaire", "Ticket restaurant", "Chèque", "TPE Stripe"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const cents = value => Math.round(Number(value) * 100);
const query = async (connection, sql, args) => (await connection.query(sql, args))[0];
const fail = (status, code, message) => { throw new DomainError(status, code, message); };
const invalid = () => fail(422, "CASH_SPLIT_INVALID", "Vérifiez le montant et le mode de paiement de la part.");

const readParts = ({ shopId, orderId, connection = pool, lock = false }) => query(connection, `SELECT p.*, t.id terminal_payment_id,
  CASE WHEN p.terminal_key IS NULL THEN 'succeeded'
       ELSE COALESCE(t.status, IF(p.failed_without_payment = 1, 'failed', 'creating')) END AS payment_status
  FROM cash_register_split_parts p
  LEFT JOIN stripe_terminal_payments t ON t.shopid = p.shopid AND t.idempotency_key = p.terminal_key
  WHERE p.shopid = ? AND p.order_id = ? ORDER BY p.id${lock ? " FOR UPDATE" : ""}`, [shopId, orderId]);

const confirmedParts = (rows, { includeTerminalReferences = false } = {}) => rows.filter(row => row.payment_status === "succeeded").map(row => ({
  paymentMethod: row.payment_method,
  amountCents: Number(row.amount_cents),
  ...(includeTerminalReferences && row.terminal_payment_id != null && { terminalPaymentId: Number(row.terminal_payment_id) }),
}));
const isWaiting = row => ["creating", "processing"].includes(row.payment_status);
const splitTotal = rows => confirmedParts(rows).reduce((sum, part) => sum + part.amountCents, 0);
const isSplitCheckout = order => order?.counter_checkout_hold === "split";
const isCounterPrepayment = order => ["split", "terminal"].includes(order?.counter_checkout_hold);
const isPendingCheckout = order => Number(order.status) === 0 && order.payment_status === "unpaid";
const isPendingSplitCheckout = order => isSplitCheckout(order) && isPendingCheckout(order);
const isPaidSplitCheckout = order => isSplitCheckout(order) && order.payment_status === "paid";
const checkoutCashier = order => Number(order.taken_by_user_id ?? order.operator);
const getOrder = async ({ shopId, orderId }, db, lock = false) => (await query(db,
  `SELECT * FROM orders WHERE shopid = ? AND id = ?${lock ? " FOR UPDATE" : ""}`, [shopId, orderId]))[0];
const lockShop = (db, shopId) => query(db, "SELECT id FROM shop WHERE id = ? FOR UPDATE", [shopId]);
const linkedTerminal = async (db, { shopId, orderId }, lock = false) => {
  const [payment] = await query(db, `SELECT p.id, p.provider, p.status FROM stripe_terminal_payment_orders a
    JOIN stripe_terminal_payments p ON p.id = a.terminal_payment_id AND p.shopid = a.shopid
    WHERE a.shopid = ? AND a.order_id = ? AND p.status IN ('creating','processing','succeeded')
    ORDER BY (p.status = 'succeeded') DESC, p.id DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`, [shopId, orderId]);
  return payment ? { id: Number(payment.id), provider: payment.provider, status: payment.status } : null;
};
const defaultFinalize = input => require("./m_checkout").finalizeReservations(input);
const defaultLoyalty = () => require("./m_loyalty").buildLoyalty();

const completeCashRegisterPrepayment = async ({ connection, shopId, orderId,
  finalizeReservations = defaultFinalize, loyalty = defaultLoyalty }) => {
  const order = await getOrder({ shopId, orderId }, connection, true);
  if (!isPendingSplitCheckout(order)) return false;
  const rows = await readParts({ shopId, orderId, connection, lock: true });
  const totalCents = cents(order.subtotal);
  if (totalCents <= 0 || splitTotal(rows) !== totalCents || rows.some(isWaiting)) return false;

  const parts = confirmedParts(rows, { includeTerminalReferences: true });
  await finalizeReservations({ connection, shopId, orderId, status: "commit", operator: checkoutCashier(order), existingReservationsOnly: true });
  await loyalty().settlePaidOrder({ connection, shopId, orderId, paymentKey: `counter:split:${orderId}`, paidCents: totalCents });
  const result = await query(connection, `UPDATE orders SET status = 1, payment_status = 'paid', payment = ?, payment_parts = ?
    WHERE shopid = ? AND id = ? AND status = 0 AND counter_checkout_hold = 'split' AND payment_status = 'unpaid'`,
  [parts.length === 1 ? parts[0].paymentMethod : "Mixte", JSON.stringify(parts), shopId, orderId]);
  return result.affectedRows === 1;
};

const completeCashRegisterPrepaymentForTerminalKey = async ({ connection, shopId, terminalKey, ...dependencies }) => {
  const [part] = await query(connection, `SELECT order_id FROM cash_register_split_parts
    WHERE shopid = ? AND terminal_key = ? FOR UPDATE`, [shopId, terminalKey]);
  if (!part) return false;
  return completeCashRegisterPrepayment({ connection, shopId, orderId: Number(part.order_id), ...dependencies });
};

const assertOrderCanSplit = order => {
  if (!order) fail(404, "ORDER_NOT_FOUND", "Commande introuvable.");
  if (!isCashRegisterOrderDueAndArchivable(order) ||
      (order.payment_provider != null && order.payment_provider !== "counter") ||
      order.stripe_payment_intent_id != null || order.stripe_terminal_payment_id != null ||
      order.delivery_id != null || order.fulfillment_type === "delivery" || cents(order.subtotal) <= 0) {
    fail(409, "CASH_SPLIT_INELIGIBLE", "Cette commande ne peut pas être divisée.");
  }
};

const assertOwner = (order, context) => {
  if (checkoutCashier(order) !== context.cashierId) {
    fail(409, "CASH_SPLIT_CASHIER", "Reprenez le paiement sur la caisse qui l’a lancé.");
  }
};

const assertAccess = (order, context) => isCounterPrepayment(order) ? assertOwner(order, context) : assertOrderCanSplit(order);

const assertUnpaid = order => {
  if (isCounterPrepayment(order) && !isPendingCheckout(order)) {
    fail(409, "CASH_SPLIT_INELIGIBLE", "Cette commande ne peut pas être divisée.");
  }
};

const view = (order, rows) => ({
  orderId: Number(order.id),
  ...(isSplitCheckout(order) && { orderNumber: order.ordernumber }),
  totalCents: cents(order.subtotal),
  remainingCents: cents(order.subtotal) - splitTotal(rows),
  parts: rows.map(row => ({ requestId: row.request_id, paymentMethod: row.payment_method,
    ...(row.item_selection != null && { items: storedSelection(row) }),
    amountCents: Number(row.amount_cents), status: row.payment_status, canCancel: row.terminal_payment_id != null && isWaiting(row) })),
  ...(isPaidSplitCheckout(order) && { paid: true }),
});

const buildCashRegisterSplit = ({
  connection = pool,
  transaction = withTransaction,
  terminal = () => require("../controllers/c_stripeTerminal").getDefaultPaymentService(),
  finalizeReservations = defaultFinalize,
  loyalty = defaultLoyalty,
} = {}) => {
  const complete = (context, db) => completeCashRegisterPrepayment({ ...context, connection: db, finalizeReservations, loyalty });
  const getArchive = async ({ shopId, orderId }, db = connection) => (await query(db, `SELECT counter_split_order_id AS id,
    operator, taken_by_user_id, ordernumber, subtotal, 'split' AS counter_checkout_hold, payment_status
    FROM archives WHERE shopid = ? AND counter_split_order_id = ? AND payment_status = 'paid'`, [shopId, orderId]))[0];
  const get = async (context) => {
    let order = await getOrder(context, connection);
    if (!order) {
      const [receipt] = await query(connection, `SELECT id FROM cash_register_settlements
        WHERE shopid = ? AND idempotency_key = ? AND payment_parts IS NOT NULL`,
      [context.shopId, `split-order:${context.orderId}`]);
      if (receipt) return { receiptId: Number(receipt.id) };
      order = await getArchive(context);
    }
    assertAccess(order, context);
    if (!isPaidSplitCheckout(order)) assertUnpaid(order);
    let rows = await readParts({ ...context, connection });
    const pending = rows.find(isWaiting);
    if (pending?.terminal_payment_id) {
      try {
        await terminal().getStandalonePaymentStatus({ shopId: context.shopId, cashierUserId: pending.cashier_id, paymentId: pending.terminal_payment_id });
        rows = await readParts({ ...context, connection });
      } catch (_) { /* Keep the last known state if Stripe is unavailable. */ }
    }
    if (isPendingSplitCheckout(order) && !rows.some(isWaiting) && splitTotal(rows) === cents(order.subtotal)) {
      await transaction(async db => {
        await lockShop(db, context.shopId);
        await complete(context, db);
      });
      order = await getOrder(context, connection) || await getArchive(context);
      rows = await readParts({ ...context, connection });
    }
    const snapshot = view(order, rows);
    if (order.counter_checkout_hold === "terminal") {
      snapshot.terminalHold = true;
      snapshot.activeTerminal = await linkedTerminal(connection, context);
      if (!snapshot.activeTerminal && order.stripe_terminal_payment_id != null) {
        fail(409, "CASH_SPLIT_PENDING", "Un paiement TPE est associé à cette commande. Vérifiez son état.");
      }
    }
    if (!snapshot.paid) {
      snapshot.orderNumber = order.ordernumber;
      snapshot.customer = order.customer;
      snapshot.remark = order.remark;
      snapshot.takeaway = Number(order.is_takeaway) === 1;
      snapshot.items = await readItems(connection, context, rows);
    }
    return snapshot;
  };
  const list = async ({ shopId, cashierId }) => {
    const orders = await query(connection, `SELECT id, ordernumber, subtotal, counter_checkout_hold FROM orders
      WHERE shopid = ? AND COALESCE(taken_by_user_id, operator) = ? AND status = 0 AND payment_status = 'unpaid'
        AND counter_checkout_hold IN ('split', 'terminal') ORDER BY id DESC`, [shopId, cashierId]);
    return Promise.all(orders.map(async order => {
      const kind = order.counter_checkout_hold;
      const id = Number(order.id);
      const rows = kind === "split" ? await readParts({ shopId, orderId: id, connection }) : [];
      return { ...view(order, rows), id, orderNumber: order.ordernumber, kind };
    }));
  };
  const add = async (context, input = {}) => {
    const { requestId, amountCents, paymentMethod } = input;
    if (typeof requestId !== "string" || !uuid.test(requestId) ||
        !Number.isSafeInteger(amountCents) || amountCents <= 0 || !methodOptions.includes(paymentMethod) ||
        (paymentMethod === "TPE Stripe" && (amountCents < 50 || amountCents > 99999999))) invalid();
    const key = requestId.toLowerCase();
    const items = selection(input.items);
    const part = await transaction(async db => {
      await lockShop(db, context.shopId);
      const order = await getOrder(context, db, true) || await getArchive(context, db);
      assertAccess(order, context);
      const rows = await readParts({ ...context, connection: db, lock: true });
      const prior = rows.find(row => row.request_id === key);
      if (prior) {
        if (Number(prior.amount_cents) !== amountCents || prior.payment_method !== paymentMethod ||
            JSON.stringify(storedSelection(prior)) !== JSON.stringify(items)) {
          fail(409, "CASH_SPLIT_CONFLICT", "Cette tentative correspond à une autre part.");
        }
        return prior;
      }
      assertUnpaid(order);
      if (rows.some(isWaiting)) fail(409, "CASH_SPLIT_PENDING", "Attendez la réponse du terminal avant d’ajouter une part.");
      const balance = cents(order.subtotal) - splitTotal(rows);
      if (items) checkAmount(await readItems(db, context, rows), items, amountCents, balance);
      if (amountCents > balance) invalid();
      if (order.counter_checkout_hold === "terminal") {
        // Only a committed first part changes the hold. A read or a failed attempt must not start a TPE.
        if (order.stripe_terminal_payment_id != null || await linkedTerminal(db, context, true)) {
          fail(409, "CASH_SPLIT_PENDING", "Vérifiez le paiement TPE avant de changer de moyen de paiement.");
        }
        const result = await query(db, `UPDATE orders SET counter_checkout_hold = 'split'
          WHERE shopid = ? AND id = ? AND status = 0 AND counter_checkout_hold = 'terminal'
          AND payment_status = 'unpaid' AND stripe_terminal_payment_id IS NULL`, [context.shopId, context.orderId]);
        if (result.affectedRows !== 1) fail(409, "CASH_SPLIT_CONFLICT", "La commande a changé. Vérifiez le paiement.");
        order.counter_checkout_hold = "split";
      } else {
        await assertNoActiveTerminalPayment({ connection: db, shopId: context.shopId, orderId: context.orderId, allowSplit: true });
      }
      const terminalKey = paymentMethod === "TPE Stripe" ? `terminal:standalone:${context.shopId}:${context.cashierId}:${key}` : null;
      await query(db, `INSERT INTO cash_register_split_parts
        (shopid, order_id, cashier_id, request_id, amount_cents, payment_method, terminal_key, item_selection)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [context.shopId, context.orderId, context.cashierId, key, amountCents, paymentMethod, terminalKey,
        items ? JSON.stringify(items) : null]);
      if (!terminalKey && isPendingSplitCheckout(order) && amountCents === cents(order.subtotal) - splitTotal(rows)) {
        await complete(context, db);
      }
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
    const order = await getOrder(context, connection);
    if (!order) return get(context);
    assertAccess(order, context);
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
  const discard = (context) => transaction(async db => {
    await lockShop(db, context.shopId);
    const order = await getOrder(context, db, true);
    if (!order) fail(404, "ORDER_NOT_FOUND", "Commande introuvable.");
    if (isCounterPrepayment(order)) {
      assertOwner(order, context);
      if (order.payment_status === "canceled") return { discarded: true };
    }
    const notDiscardable = () => fail(409, "CASH_SPLIT_NOT_DISCARDABLE", "Reprenez le paiement de cette commande pour régler le solde.");
    if (!isCounterPrepayment(order) || !isPendingCheckout(order)) notDiscardable();
    const rows = await readParts({ ...context, connection: db, lock: true });
    if (splitTotal(rows) > 0 || rows.some(isWaiting)) notDiscardable();
    if (order.stripe_terminal_payment_id != null || await linkedTerminal(db, context, true)) {
      fail(409, "CASH_SPLIT_NOT_DISCARDABLE", "Vérifiez le paiement TPE avant d’annuler cette commande.");
    }
    await finalizeReservations({ connection: db, orderId: context.orderId, status: "release", operator: context.cashierId });
    await loyalty().release({ connection: db, shopId: context.shopId, orderId: context.orderId });
    await query(db, `UPDATE orders SET payment_status = 'canceled'
      WHERE shopid = ? AND id = ? AND status = 0 AND counter_checkout_hold IN ('split', 'terminal') AND payment_status = 'unpaid'`,
    [context.shopId, context.orderId]);
    return { discarded: true };
  });
  return { get, add, cancel, discard, list };
};

module.exports = { buildCashRegisterSplit, readParts, confirmedParts, isWaiting, assertOrderCanSplit,
  completeCashRegisterPrepayment, completeCashRegisterPrepaymentForTerminalKey };
