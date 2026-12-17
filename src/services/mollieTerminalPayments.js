const { createHash, randomUUID } = require("node:crypto");
const DomainError = require("../helpers/domainError");
const { allocateTerminalOrderAmounts } = require("../helpers/stripeTerminal");
const { toCents } = require("../helpers/deliveryMoney");
const { standalonePaymentDto } = require("../helpers/standaloneTerminalPayment");
const { buildTerminalCardTicket } = require("../helpers/stripeTerminalCardTicket");
const { cardWaitExpired } = require("../helpers/terminalCardWait");
const prefix = require("../config/prefix");

const messages = {
  TERMINAL_PAYMENT_NOT_FOUND: [404, "Paiement terminal introuvable."],
  TERMINAL_INVALID_INPUT: [422, "Paramètres du paiement invalides."],
  TERMINAL_INVALID_ORDERS: [409, "Ces commandes ne peuvent pas être encaissées sur ce terminal."],
  TERMINAL_NO_READER: [409, "Aucun terminal actif ne vous est assigné."],
  TERMINAL_READER_BUSY: [409, "Le terminal est occupé."],
  TERMINAL_ORDER_BUSY: [409, "Une commande a déjà un paiement sur un autre terminal."],
  TERMINAL_MOLLIE_NOT_READY: [409, "Le compte Mollie du restaurant ne permet pas ce paiement."],
  TERMINAL_RECOVERY_REQUIRED: [409, "Ce paiement doit être vérifié avant une nouvelle tentative."],
};
const fail = code => { throw new DomainError(messages[code][0], code, messages[code][1]); };
const validId = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const validAmount = value => Number.isSafeInteger(value) && value >= 50 && value <= 99999999;
const amount = cents => ({ value: (cents / 100).toFixed(2), currency: "EUR" });
const paymentKind = session => session.mollie_service_point_id ? "kiosk" : session.payment_kind;
const metadata = session => ({
  shop_id: String(session.shopid), terminal_payment_id: String(session.id), payment_kind: paymentKind(session),
});
const matchesMetadata = (expected, actual) => actual && Object.entries(expected).every(([key, value]) => actual[key] === value);
function paymentBody(session, webhookUrl) {
  return {
    method: "pointofsale", terminalId: session.mollie_terminal_id, profileId: session.mollie_profile_id,
    description: `SmartEat TPE #${session.id}`, amount: amount(session.amount_cents),
    webhookUrl, metadata: metadata(session),
  };
}
function readEuroCents(money) {
  if (money?.currency !== "EUR" || !/^\d+\.\d{2}$/.test(money.value)) fail("TERMINAL_RECOVERY_REQUIRED");
  const cents = Number(money.value.replace(".", ""));
  if (!Number.isSafeInteger(cents)) fail("TERMINAL_RECOVERY_REQUIRED");
  return cents;
}
function validatePayment(session, remote) {
  if (session.provider !== "mollie" || String(session.currency).toUpperCase() !== "EUR" || !validAmount(session.amount_cents) ||
      !["open", "pending", "authorized", "failed", "expired", "canceled", "paid"].includes(remote?.status) ||
      !remote || !/^tr_[A-Za-z0-9]+$/.test(remote.id) ||
      (session.mollie_payment_id && remote.id !== session.mollie_payment_id) ||
      remote.method !== "pointofsale" || remote.profileId !== session.mollie_profile_id ||
      remote.mode !== (Number(session.mollie_test_mode) ? "test" : "live") ||
      remote.details?.terminalId !== session.mollie_terminal_id ||
      !matchesMetadata(metadata(session), remote.metadata)) fail("TERMINAL_RECOVERY_REQUIRED");
  const charged = readEuroCents(remote.amount);
  const tips = Array.isArray(remote.lines) ? remote.lines.filter(line => line.type === "tip") : [];
  const tipCents = tips.reduce((total, line) => total + readEuroCents(line.totalAmount), 0);
  if (charged - tipCents !== session.amount_cents || (tipCents && remote.status !== "paid") ||
      (session.status === "succeeded" && Number(session.mollie_tip_cents || 0) !== tipCents)) fail("TERMINAL_RECOVERY_REQUIRED");
  return tipCents;
}
function receiptDetails({ details = {} }) {
  const receipt = details.receipt || {};
  return JSON.stringify({ brand: details.cardLabel || null,
    last4: /^\d{4}$/.test(details.cardNumber || "") ? details.cardNumber : null,
    funding: details.cardFunding || null, authorizationCode: receipt.authorizationCode || null,
    dedicatedFileName: receipt.applicationIdentifier || null, readMethod: receipt.cardReadMethod || null,
    cardholderVerificationMethod: receipt.cardVerificationMethod || null });
}
const active = row => ["creating", "processing"].includes(row.status);
const query = async (db, sql, params) => (await db.query(sql, params))[0];
const keyFor = value => createHash("sha256").update(value).digest("hex");
const testMode = row => Boolean(Number(row.mollie_test_mode));
const paymentUrl = row => "/v2/payments/" + row.mollie_payment_id;

function buildMollieTerminalPayments({ pool, transaction, buildStore, ensureProvider, connectionInfo, api, checkout, hideOrder,
  webhookBase = process.env.MOLLIE_OAUTH_REDIRECT_URI }) {
  const store = buildStore(pool);
  const scope = row => ({ shopId: row.shopid, paymentId: row.id });
  const get = (store, row) => store.findPaymentSession(scope(row));
  const dto = async row => {
    const provider = { provider: "mollie", providerPaymentId: row.mollie_payment_id || null, providerTerminalId: row.mollie_terminal_id };
    if (row.payment_kind === "standalone") return { ...standalonePaymentDto({ ...row,
      attachments_count: await store.countPaymentAttachments(scope(row)) }), ...provider };
    const allocations = (await store.listPaymentAllocations(scope(row))).map(a => ({ orderId: a.order_id, amountCents: a.amount_cents }));
    const result = { ...provider, id: row.id, status: row.status, readerId: row.terminal_reader_id, readerLabel: row.reader_label,
      amountCents: row.amount_cents, currency: row.currency, orderIds: allocations.map(a => a.orderId),
      failureCode: row.failure_code, failureMessage: row.failure_message };
    if (row.status === "succeeded") {
      result.allocations = allocations;
      result.cardTicket = buildTerminalCardTicket(row);
    }
    if (row.mollie_service_point_id) {
      result.cardTicket ??= null;
      result.orderId = result.orderIds[0];
      const order = await store.findKioskTerminalOrder({ shopId: row.shopid, orderId: result.orderId });
      result.orderNumber = order?.ordernumber || null;
      result.outcome = active(row) ? "pending" : row.status === "succeeded" ? "paid"
        : row.mollie_cancel_requested ? "canceled" : "counter";
    }
    return result;
  };
  async function owned({ shopId, paymentId, cashierUserId, servicePointId, kind }) {
    if (!validId(shopId) || !validId(paymentId)) fail("TERMINAL_PAYMENT_NOT_FOUND");
    const row = await store.findPaymentSession({ shopId, paymentId });
    if (!row || paymentKind(row) !== kind || (kind === "kiosk"
      ? !validId(servicePointId) || Number(row.mollie_service_point_id) !== Number(servicePointId)
      : !validId(cashierUserId) || Number(row.cashier_user_id) !== Number(cashierUserId))) fail("TERMINAL_PAYMENT_NOT_FOUND");
    return row;
  }
  const verifyConnection = async row => {
    const info = await connectionInfo(row.shopid);
    if (!info || info.organizationId !== row.mollie_organization_id) fail("TERMINAL_MOLLIE_NOT_READY");
  };
  async function terminalFailure(locked, row, status) {
    if (!row.mollie_service_point_id) {
      return locked.updatePaymentSession({ ...scope(row), status, ...(status === "failed" && { failureCode: "TERMINAL_PAYMENT_FAILED" }) });
    }
    const allocations = await locked.listPaymentAllocations(scope(row));
    if (row.mollie_cancel_requested) {
      await locked.updatePaymentSession({ ...scope(row), status: "canceled" });
      for (const { order_id: orderId } of allocations) {
        const updated = await query(locked.connection, `UPDATE orders SET payment_status = 'canceled'
          WHERE shopid = ? AND id = ? AND service_point_id = ?
            AND payment_provider = 'mollie_terminal' AND payment_status = 'requires_payment'`,
        [row.shopid, orderId, row.mollie_service_point_id]);
        if (updated.affectedRows !== 1) fail("TERMINAL_RECOVERY_REQUIRED");
        await checkout.finalizeReservations({ orderId, status: "release", operator: 0, connection: locked.connection });
        await hideOrder({ orderId, shopId: row.shopid, connection: locked.connection });
      }
    } else {
      await locked.markKioskPaymentCounterFallback({ ...scope(row), status });
      for (const { order_id: orderId } of allocations) await checkout.finalizeReservations({
        orderId, status: "commit", operator: 0, existingReservationsOnly: true, connection: locked.connection });
    }
  }
  async function reconcile(row, remote) {
    validatePayment(row, remote);
    return transaction(async db => {
      const locked = buildStore(db);
      const { payment, allocations } = await locked.lockPaymentSession(scope(row));
      if (row.payment_kind !== "standalone" && (!allocations.length ||
        allocations.some(a => !Number.isSafeInteger(a.amount_cents) || a.amount_cents < 0) ||
        allocations.reduce((sum, a) => sum + a.amount_cents, 0) !== row.amount_cents)) fail("TERMINAL_RECOVERY_REQUIRED");
      if (!payment) fail("TERMINAL_PAYMENT_NOT_FOUND");
      const tipCents = validatePayment(payment, remote);
      if (!active(payment)) return payment;
      await query(db, `UPDATE stripe_terminal_payments SET mollie_payment_id = ?, mollie_tip_cents = ?, status = 'processing',
        card_wait_started_at = COALESCE(card_wait_started_at, NOW())
        WHERE provider = 'mollie' AND shopid = ? AND id = ?`, [remote.id, tipCents, row.shopid, row.id]);
      if (remote.status === "paid") {
        const method = row.payment_kind === "standalone" ? "finalizeStandalonePaymentSucceeded"
          : row.mollie_service_point_id ? "finalizeKioskPaymentSucceeded" : "finalizePaymentSucceeded";
        await locked[method]({ ...scope(row), providerPaymentId: remote.id,
          cardReceiptDetails: receiptDetails(remote), timestamp: new Date(remote.paidAt || Date.now()) });
      } else if (["failed", "expired", "canceled"].includes(remote.status)) {
        await terminalFailure(locked, payment, remote.status === "canceled" ? "canceled" : "failed");
      }
      return get(locked, row);
    });
  }
  async function recoverRemote(row) {
    // OAuth rotation invalidates remote idempotency keys. After an uncertain POST,
    // search the account for our exact immutable identity instead of charging again.
    let from;
    const seen = new Set();
    do {
      const page = await api(row.shopid, "/v2/payments", { organizationId: row.mollie_organization_id, testMode: testMode(row),
        query: { profileId: row.mollie_profile_id, limit: 250, ...(from && { from }) } });
      const list = page?._embedded?.payments;
      if (!Array.isArray(list)) fail("TERMINAL_RECOVERY_REQUIRED");
      const remote = list.find(item => matchesMetadata(metadata(row), item.metadata));
      if (remote) return remote;
      if (list.length && Date.parse(list[list.length - 1].createdAt) < new Date(row.created_at).getTime() - 60000) return null;
      const next = page._links?.next?.href;
      if (!next) return null;
      from = new URL(next).searchParams.get("from");
      if (!/^tr_[A-Za-z0-9]+$/.test(from) || seen.has(from)) fail("TERMINAL_RECOVERY_REQUIRED");
      seen.add(from);
    } while (from);
    return null;
  }
  async function advance(row, { cancel = false, webhookPaymentId, allowSubmission = true } = {}) {
    if (!active(row)) return row;
    await verifyConnection(row);
    if (cancel) {
      await query(pool, `UPDATE stripe_terminal_payments SET mollie_cancel_requested=1
        WHERE provider='mollie' AND shopid=? AND id=? AND status IN ('creating','processing')`, [row.shopid, row.id]);
    }
    let remote;
    if (webhookPaymentId || row.mollie_payment_id) {
      remote = await api(row.shopid, "/v2/payments/" + (webhookPaymentId || row.mollie_payment_id), { organizationId: row.mollie_organization_id, testMode: testMode(row) });
    } else {
      // Validate callback configuration before the single durable submission claim.
      const callback = new URL(prefix + "/mollie/terminal/webhook", webhookBase);
      if (callback.protocol !== "https:") fail("TERMINAL_MOLLIE_NOT_READY");
      callback.search = new URLSearchParams({ shop: row.shopid, payment: row.id }).toString();
      if (cancel && !row.mollie_create_submitted_at) return transaction(async db => {
        const locked = buildStore(db);
        const { payment } = await locked.lockPaymentSession(scope(row));
        if (active(payment) && !payment.mollie_create_submitted_at) await terminalFailure(locked, payment, "canceled");
        return get(locked, row);
      });
      const claim = async (credential) => {
        const updated = await query(pool, `UPDATE stripe_terminal_payments
          SET mollie_create_submitted_at=COALESCE(mollie_create_submitted_at, NOW()),
              mollie_create_credential=?, mollie_create_last_post_at=NOW()
          WHERE provider='mollie' AND shopid=? AND id=? AND status='creating' AND mollie_cancel_requested=0
            AND (mollie_create_submitted_at IS NULL OR (mollie_create_credential=?
              AND mollie_create_submitted_at > NOW()-INTERVAL 5 MINUTE
              AND mollie_create_last_post_at < NOW()-INTERVAL 15 SECOND))`,
          [credential, row.shopid, row.id, credential]);
        return updated.affectedRows === 1;
      };
      if (row.mollie_create_submitted_at) remote = await recoverRemote(row);
      if (!cancel && allowSubmission && !row.mollie_cancel_requested && !remote) {
        try {
          remote = await api(row.shopid, "/v2/payments", { method: "POST", body: paymentBody(row, callback.href),
            organizationId: row.mollie_organization_id, testMode: testMode(row),
            idempotencyKey: keyFor("mollie-pos:" + row.idempotency_key), claim });
        } catch (error) {
          if (!row.mollie_create_submitted_at && [400, 401, 403, 404, 422].includes(error.providerStatus)) {
            return transaction(async db => {
              const locked = buildStore(db);
              const { payment } = await locked.lockPaymentSession(scope(row));
              if (active(payment) && !payment.mollie_payment_id) await terminalFailure(locked, payment, "failed");
              return get(locked, row);
            });
          }
          // The merchant may already have received the charge. Keep the local
          // reference visible to the client so polling/webhook can recover it.
          return get(store, row);
        }
      }
      if (!remote) return get(store, row);
    }
    validatePayment(row, remote);
    if ((cancel || row.mollie_cancel_requested || cardWaitExpired(row)) && remote.isCancelable === true
        && ["open", "pending"].includes(remote.status)) {
      try { await api(row.shopid, "/v2/payments/" + remote.id, { method: "DELETE", organizationId: row.mollie_organization_id, testMode: testMode(row) }); }
      catch (_) { /* A competing terminal completion can win cancellation. Re-read below. */ }
      remote = await api(row.shopid, "/v2/payments/" + remote.id, { organizationId: row.mollie_organization_id, testMode: testMode(row) });
    }
    return reconcile(row, remote);
  }
  async function reserve(input) {
    const { shopId, cashierUserId, servicePointId, kind } = input;
    const info = await connectionInfo(shopId);
    if (kind === "order" && (!Array.isArray(input.orderIds) || !input.orderIds.length ||
      input.orderIds.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(input.orderIds).size !== input.orderIds.length)) fail("TERMINAL_INVALID_INPUT");
    if (kind === "standalone" && (!validAmount(input.amountCents) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.attemptKey || ""))) fail("TERMINAL_INVALID_INPUT");
    return transaction(async db => {
      const locked = buildStore(db);
      await query(db, "SELECT id FROM shop WHERE id=? FOR UPDATE", [shopId]);
      let reader, orders, existing, allocations = [], total = input.amountCents;
      let idempotencyKey = randomUUID();
      if (kind === "order") {
        // A lost start response can be replayed even after the provider or reader changes.
        const pending = await query(db, `SELECT DISTINCT p.* FROM stripe_terminal_payments p
          JOIN stripe_terminal_payment_orders a ON a.terminal_payment_id=p.id AND a.shopid=p.shopid
          JOIN orders o ON o.id=a.order_id AND o.shopid=p.shopid
          WHERE p.provider='mollie' AND p.shopid=? AND p.cashier_user_id=? AND p.payment_kind='order'
            AND a.order_id IN (?) AND (p.status IN ('creating','processing') OR
            (p.status='succeeded' AND o.stripe_terminal_payment_id=p.id))`, [shopId, cashierUserId, input.orderIds]);
        if (pending.length) {
          const prior = pending[0];
          const allocated = await locked.listPaymentAllocations(scope(prior));
          if (pending.length !== 1 || allocated.length !== input.orderIds.length ||
            allocated.some(a => !input.orderIds.includes(a.order_id)) || prior.discount_type !== (input.discountType || "none") ||
            Number(prior.discount_value) !== Number(input.discountValue || 0)) fail("TERMINAL_ORDER_BUSY");
          return prior;
        }
        try {
          ({ reader, orders, activePayment: existing } = await locked.lockReaderAndOrders({ shopId, userId: cashierUserId, orderIds: input.orderIds }));
        } catch (error) {
          const code = { "Invalid Terminal order selection": "TERMINAL_INVALID_ORDERS",
            "No active assigned Terminal reader": "TERMINAL_NO_READER", "Order has an active Terminal payment": "TERMINAL_ORDER_BUSY" }[error.message];
          if (code) fail(code);
          throw error;
        }
        if (orders.some(o => o.delivery_id != null || o.fulfillment_type === "delivery")) fail("TERMINAL_INVALID_ORDERS");
        if (orders.some(order => Number(order.status) === 0 && order.counter_checkout_hold === "terminal")
          && Number(input.discountValue || 0) !== 0) fail("TERMINAL_INVALID_INPUT");
        if (existing) {
          const old = await locked.listPaymentAllocations(scope(existing));
          if (existing.payment_kind !== "order" || Number(existing.cashier_user_id) !== Number(cashierUserId) ||
            old.length !== input.orderIds.length || old.some(a => !input.orderIds.includes(a.order_id)) ||
            existing.discount_type !== (input.discountType || "none") || Number(existing.discount_value) !== Number(input.discountValue || 0)) fail("TERMINAL_READER_BUSY");
          return existing;
        }
        let quoted;
        try { quoted = allocateTerminalOrderAmounts({ orders: orders.map(o => ({ id: o.id, amountCents: toCents(o.subtotal) })),
          discountType: input.discountType, discountValue: input.discountValue }); }
        catch (_) { fail("TERMINAL_INVALID_INPUT"); }
        ({ allocations, totalCents: total } = await locked.applyLoyaltyDiscounts({ shopId, orders, allocations: quoted.allocations }));
      } else {
        if (kind === "kiosk") {
          const token = input.checkoutPayload?.client_order_token;
          if (typeof token !== "string" || !token.trim()) fail("TERMINAL_INVALID_INPUT");
          idempotencyKey = "mollie-kiosk:" + keyFor(JSON.stringify([shopId, servicePointId, token]));
          const prior = await locked.findPaymentByIdempotencyKey({ shopId, idempotencyKey });
          if (prior) {
            if (prior.mollie_request_hash !== keyFor(JSON.stringify(input.checkoutPayload))) fail("TERMINAL_INVALID_INPUT");
            return prior;
          }
        }
        if (kind === "standalone") {
          idempotencyKey = `terminal:standalone:${shopId}:${cashierUserId}:${input.attemptKey.toLowerCase()}`;
          const [previous] = await query(db, "SELECT * FROM stripe_terminal_payments WHERE shopid=? AND idempotency_key=? FOR UPDATE", [shopId, idempotencyKey]);
          if (previous) {
            if (previous.provider !== "mollie" || previous.payment_kind !== "standalone" || previous.amount_cents !== total ||
              Number(previous.cashier_user_id) !== Number(cashierUserId)) fail("TERMINAL_RECOVERY_REQUIRED");
            return previous;
          }
          reader = await locked.findAssignedReader({ shopId, userId: cashierUserId, forUpdate: true });
        } else {
          reader = await locked.findAssignedReaderByServicePoint({ shopId, servicePointId, forUpdate: true });
        }
        if (!reader) fail("TERMINAL_NO_READER");
        existing = await locked.findActivePaymentForReader({ shopId, readerId: reader.id, forUpdate: true });
        if (kind === "kiosk") {
          const normalized = checkout.normalizeCheckoutRequestBody(input.checkoutPayload, { paymentModeOverride: "mollie_terminal_kiosk" });
          const result = await checkout.buildCheckoutModule({ withTransaction: work => work(db) }).createCheckout({
            ...normalized, shopId, servicePointId, mollieTerminalCheckout: true, sessionSubject: "service_point", orderSource: "borne", paymentMode: "mollie_terminal_kiosk" });
          const order = await locked.findKioskTerminalOrder({ shopId, orderId: result.orderId });
          if (order?.payment_provider !== "mollie_terminal" || order.payment_status !== "requires_payment" ||
            Number(order.service_point_id) !== Number(servicePointId)) fail("TERMINAL_INVALID_ORDERS");
          total = toCents(order.subtotal);
          allocations = [{ orderId: order.id, amountCents: total }];
        }
        if (existing) fail("TERMINAL_READER_BUSY");
      }
      await ensureProvider(shopId, "mollie", db);
      if (!info?.profileId || !info.organizationId) fail("TERMINAL_MOLLIE_NOT_READY");
      const [current] = await query(db, "SELECT organization_id,profile_id FROM mollie_connections WHERE shopid=? FOR SHARE", [shopId]);
      if (current?.organization_id !== info.organizationId || current.profile_id !== info.profileId) fail("TERMINAL_MOLLIE_NOT_READY");
      if (reader.status !== "online" || reader.mollie_profile_id !== info.profileId ||
        Boolean(Number(reader.mollie_test_mode)) !== info.testMode) fail("TERMINAL_NO_READER");
      if (!validAmount(total)) fail("TERMINAL_INVALID_INPUT");
      const saved = await query(db, "INSERT INTO stripe_terminal_payments SET ?", [{
        provider: "mollie", shopid: shopId, terminal_reader_id: reader.id, reader_label: reader.label,
        cashier_user_id: cashierUserId || 0, mollie_service_point_id: servicePointId || null,
        payment_kind: kind === "standalone" ? kind : "order", mollie_profile_id: info.profileId,
        mollie_request_hash: kind === "kiosk" ? keyFor(JSON.stringify(input.checkoutPayload)) : null,
        mollie_organization_id: info.organizationId, mollie_test_mode: Number(info.testMode),
        mollie_terminal_id: reader.mollie_terminal_id, idempotency_key: idempotencyKey, amount_cents: total,
        currency: "eur", application_fee_amount: 0,
        discount_type: input.discountType || "none", discount_value: input.discountValue || 0, status: "creating",
      }]);
      const paymentId = saved.insertId;
      if (allocations.length) await locked.createAllocations({ shopId, paymentId, allocations });
      return locked.findPaymentSession({ shopId, paymentId });
    });
  }
  return {
    maintain: row => advance(row, { cancel: !row.mollie_create_submitted_at, allowSubmission: false }),
    start: async input => dto(await advance(await reserve(input))),
    status: async input => dto(await advance(await owned(input))),
    cancel: async input => dto(await advance(await owned(input), { cancel: true })),
    async webhook({ shopId, paymentId, remoteId }) {
      if (!validId(shopId) || !validId(paymentId) || !/^tr_[A-Za-z0-9]+$/.test(remoteId)) return null;
      const row = await store.findPaymentSession({ shopId, paymentId });
      if (!row || !row.mollie_create_submitted_at || (row.mollie_payment_id && remoteId !== row.mollie_payment_id)) return null;
      return advance(row, { webhookPaymentId: remoteId });
    },
  };
}
module.exports = { buildMollieTerminalPayments, paymentBody, validatePayment, amount, matchesMetadata, keyFor, query, testMode, paymentUrl, fail };
