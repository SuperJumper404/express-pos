const { resolveCommercialOrder } = require("./m_deliveryOrders");
const { toCents } = require("../helpers/deliveryMoney");
const { CARD_WAIT_TIMEOUT_MS, STALE_CREATION_TIMEOUT_MS } = require("../helpers/terminalCardWait");
const { openCashSplitSql } = require("../helpers/terminalOrderPayment");

const queryWith = async (connection, sql, params = []) => {
  if (typeof connection.promise === "function") {
    return new Promise((resolve, reject) => {
      connection.query(sql, params, (error, result) => {
        if (error) reject(error);
        else resolve(result);
      });
    });
  }
  const [result] = await connection.query(sql, params);
  return result;
};

const requireShopId = (shopId) => {
  if (!Number.isSafeInteger(Number(shopId)) || Number(shopId) <= 0) {
    throw new Error("shopId is required");
  }
};

const first = (rows) => rows[0] || null;
const activePaymentStatus = (payment) => ["creating", "processing"].includes(payment.status);
const staleCreatingPaymentSeconds = 120;

const isHeldCounterTerminal = (order) => Number(order.status) === 0
  && order.counter_checkout_hold === "terminal"
  && order.delivery_id == null && order.payment_provider === "counter";

const canCollectOrder = (order) => (order.delivery_id == null ? [1, 2, 3] : [3]).includes(Number(order.status));

const buildStripeTerminalModule = ({ connection, lockContext = null, loyalty = null, provider = "stripe" }) => {
  if (!connection || typeof connection.query !== "function") {
    throw new Error("A database connection is required");
  }
  if (!["stripe", "mollie"].includes(provider)) throw new Error("Invalid terminal provider");
  const mollie = provider === "mollie";
  const paymentIdColumn = mollie ? "mollie_payment_id" : "stripe_payment_intent_id";
  const refundIdColumn = mollie ? "mollie_refund_id" : "stripe_refund_id";
  const orderProvider = mollie ? "mollie_terminal" : "stripe_terminal";
  const paymentLabel = mollie ? "Carte bancaire - TPE Mollie" : "Carte bancaire - TPE Stripe";
  const query = (sql, params) => queryWith(connection, sql, params);
  const loyaltyConnection = { query: async (sql, values) => [await query(sql, values)] };

  // Named locks share a connection, without holding row locks
  // during Stripe calls or checking out another connection from a waiting pool.
  const withPaymentLock = async (lockName, waitSeconds, work) => {
    const dedicated = lockContext ? lockContext.connection : await connection.getConnection();
    const context = lockContext || { connection: dedicated, healthy: true };
    let acquired = false;
    let reusable = false;
    try {
      const rows = await queryWith(dedicated, `SELECT GET_LOCK(?, ${waitSeconds}) AS acquired`, [lockName]);
      acquired = String(rows[0].acquired) === "1";
      if (!acquired) {
        reusable = String(rows[0].acquired) === "0";
        if (reusable) return null;
        throw new Error("Terminal payment lock unavailable");
      }
      const store = buildStripeTerminalModule({ connection: dedicated, lockContext: context, loyalty, provider });
      store.withTransaction = async (transactionWork) => {
        try {
          await dedicated.beginTransaction();
          const result = await transactionWork(store);
          await dedicated.commit();
          return result;
        } catch (error) {
          try { await dedicated.rollback(); }
          catch (rollbackError) {
            context.healthy = false;
            throw new Error("Terminal transaction rollback failed");
          }
          throw error;
        }
      };
      return await work(store);
    } finally {
      if (acquired) {
        try {
          const rows = await queryWith(dedicated, "SELECT RELEASE_LOCK(?) AS released", [lockName]);
          reusable = String(rows[0].released) === "1";
        } catch (error) { reusable = false; }
      }
      context.healthy = context.healthy && reusable;
      if (!lockContext) {
        if (context.healthy) dedicated.release();
        else dedicated.destroy();
      }
    }
  };

  const withPaymentCreationLock = ({ shopId, paymentId }, work) => {
    requireShopId(shopId);
    if (!Number.isSafeInteger(paymentId) || paymentId <= 0) throw new Error("paymentId is required");
    return withPaymentLock(`pos:terminal-payment:${Number(shopId)}:${paymentId}`, 0, work);
  };

  const withReaderActionLock = ({ shopId, readerId }, work) => {
    requireShopId(shopId);
    if (!Number.isSafeInteger(Number(readerId)) || Number(readerId) <= 0) throw new Error("readerId is required");
    return withPaymentLock(`pos:terminal-reader:${Number(shopId)}:${Number(readerId)}`, 10, work);
  };

  const withOrderRefundLock = ({ shopId, paymentId, orderId }, work) => {
    requireShopId(shopId);
    if (![paymentId, orderId].every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error("Invalid refund scope");
    return withPaymentLock(`pos:terminal-refund:${Number(shopId)}:${paymentId}:${orderId}`, 10, work);
  };

  // A shop lock also serializes first-location creation across application instances.
  // Locked work never needs a second checkout from a pool occupied by waiters.
  const withRegistrationLock = async ({ shopId }, work) => {
    requireShopId(shopId);
    const dedicated = await connection.getConnection();
    const lockName = `pos:terminal-registration:${Number(shopId)}`;
    let acquired = false;
    let reusable = false;
    try {
      const rows = await queryWith(dedicated, "SELECT GET_LOCK(?, 10) AS acquired", [lockName]);
      acquired = String(rows[0].acquired) === "1";
      if (!acquired) {
        reusable = String(rows[0].acquired) === "0";
        const error = new Error("Terminal registration is busy");
        error.code = "TERMINAL_REGISTRATION_BUSY";
        throw error;
      }
      return await work({
        terminalStore: buildStripeTerminalModule({ connection: dedicated, loyalty, provider }),
        staffStore: {
          findUserByIdAndShop: async ({ id, shopId: userShopId }) => first(await queryWith(
            dedicated,
            "SELECT id, shopid, access, status FROM users WHERE id = ? AND shopid = ? LIMIT 1",
            [id, userShopId],
          )),
        },
      });
    } finally {
      if (acquired) {
        try {
          const rows = await queryWith(dedicated, "SELECT RELEASE_LOCK(?) AS released", [lockName]);
          reusable = String(rows[0].released) === "1";
        } catch (error) {
          reusable = false;
        }
      }
      // A connection with an uncertain lock must never return to the pool.
      if (reusable) dedicated.release();
      else dedicated.destroy();
    }
  };

  const findLocation = async ({ shopId }) => {
    requireShopId(shopId);
    return first(await query(
      "SELECT * FROM stripe_terminal_locations WHERE shopid = ? LIMIT 1",
      [shopId],
    ));
  };

  const createLocation = async ({ shopId, stripeLocationId, displayName, address }) => {
    requireShopId(shopId);
    return query("INSERT INTO stripe_terminal_locations SET ?", [{
      shopid: shopId,
      stripe_location_id: stripeLocationId,
      display_name: displayName,
      address_line1: address.line1,
      postal_code: address.postalCode,
      city: address.city,
      country: address.country || "FR",
    }]);
  };

  const updateLocation = async ({ shopId, stripeLocationId, displayName, address }) => {
    requireShopId(shopId);
    return query(
      `UPDATE stripe_terminal_locations SET stripe_location_id = ?, display_name = ?,
         address_line1 = ?, postal_code = ?, city = ?, country = ?
       WHERE shopid = ?`,
      [stripeLocationId, displayName, address.line1, address.postalCode,
        address.city, address.country || "FR", shopId],
    );
  };

  const listReaders = ({ shopId }) => {
    requireShopId(shopId);
    return query(
      `SELECT r.* FROM stripe_terminal_readers r
       WHERE r.provider = '${provider}' AND r.shopid = ? ORDER BY r.id`,
      [shopId],
    );
  };

  const findReader = async ({ shopId, readerId, forUpdate = false }) => {
    requireShopId(shopId);
    return first(await query(
      `SELECT r.* FROM stripe_terminal_readers r
       WHERE r.provider = '${provider}' AND r.shopid = ? AND r.id = ? LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [shopId, readerId],
    ));
  };

  const findAssignedReader = async ({ shopId, userId, forUpdate = false }) => {
    requireShopId(shopId);
    return first(await query(
      `SELECT r.* FROM stripe_terminal_readers r
       JOIN users u ON u.id = r.assigned_user_id AND u.shopid = r.shopid
       WHERE r.provider = '${provider}' AND r.shopid = ? AND r.assigned_user_id = ?
         AND r.is_active = 1 AND u.status = 1
       LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [shopId, userId],
    ));
  };

  const findAssignedReaderByServicePoint = async ({ shopId, servicePointId, forUpdate = false }) => {
    requireShopId(shopId);
    return first(await query(
      `SELECT r.* FROM stripe_terminal_readers r
       JOIN service_points sp ON sp.id = r.assigned_service_point_id
         AND sp.shopid = r.shopid
       WHERE r.provider = '${provider}' AND r.shopid = ? AND r.assigned_service_point_id = ?
         AND r.is_active = 1 AND sp.is_active = 1 AND sp.type = 'kiosk'
       LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [shopId, servicePointId],
    ));
  };

  const createReader = ({ shopId, locationId, stripeReaderId, serialNumber,
    deviceType, label, status, assignedUserId = null, assignedServicePointId = null }) => {
    requireShopId(shopId);
    return query(
      `INSERT INTO stripe_terminal_readers
         (shopid, terminal_location_id, stripe_reader_id, serial_number,
          device_type, label, status, assigned_user_id, assigned_service_point_id)
       SELECT l.shopid, l.id, ?, ?, ?, ?, ?, ?, ?
       FROM stripe_terminal_locations l
       WHERE l.shopid = ? AND l.id = ?`,
      [stripeReaderId, serialNumber || null, deviceType || null, label, status || "offline",
        assignedUserId, assignedServicePointId, shopId, locationId],
    );
  };

  const updateReader = ({ shopId, readerId, label, status,
    assignedUserId, assignedServicePointId, isActive }) => {
    requireShopId(shopId);
    const updates = [];
    const params = [];
    for (const [value, column] of [
      [label, "label"], [status, "status"], [assignedUserId, "assigned_user_id"],
      [assignedServicePointId, "assigned_service_point_id"], [isActive, "is_active"],
    ]) {
      if (value !== undefined) {
        updates.push(`${column} = ?`);
        params.push(value);
      }
    }
    if (!updates.length) throw new Error("No reader fields to update");
    return query(
      `UPDATE stripe_terminal_readers SET ${updates.join(", ")}
       WHERE shopid = ? AND id = ? AND provider = '${provider}'`,
      [...params, shopId, readerId],
    );
  };

  const findActivePaymentForReader = async ({ shopId, readerId, forUpdate = false }) => {
    requireShopId(shopId);
    await query(
      `UPDATE stripe_terminal_payments
       SET status = 'failed', failure_code = ?, failure_message = ?
       WHERE provider = 'stripe' AND shopid = ? AND terminal_reader_id = ?
         AND status = 'creating' AND stripe_payment_intent_id IS NULL
         AND payment_kind = 'order'
         AND created_at < DATE_SUB(NOW(), INTERVAL ? SECOND)`,
      [
        "TERMINAL_PAYMENT_FAILED",
        "La preparation du paiement terminal a expire.",
        shopId,
        readerId,
        staleCreatingPaymentSeconds,
      ],
    );
    return first(await query(
      `SELECT p.* FROM stripe_terminal_payments p
       WHERE p.provider = '${provider}' AND p.shopid = ? AND p.terminal_reader_id = ?
         AND p.status IN ('creating', 'processing')
       LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [shopId, readerId],
    ));
  };

  const createPaymentSession = async ({ shopId, readerId, cashierUserId, idempotencyKey, connectedAccountId,
    amountCents, applicationFeeAmount, currency = "eur", discountType = null,
    discountValue = null, marginBps = null }) => {
    requireShopId(shopId);
    const result = await query(
      `INSERT INTO stripe_terminal_payments
         (shopid, terminal_reader_id, reader_label, cashier_user_id, idempotency_key, stripe_connected_account_id,
          amount_cents, application_fee_amount, currency, discount_type,
          discount_value${marginBps == null ? "" : ", stripe_margin_bps"}, status)
       SELECT r.shopid, r.id, r.label, u.id, ?, ?, ?, ?, ?, ?, ?${marginBps == null ? "" : ", ?"}, 'creating'
       FROM stripe_terminal_readers r
       JOIN users u ON u.id = r.assigned_user_id AND u.shopid = r.shopid
       WHERE r.provider = '${provider}' AND r.shopid = ? AND r.id = ? AND r.assigned_user_id = ?
         AND r.is_active = 1 AND u.status = 1`,
      [idempotencyKey, connectedAccountId, amountCents, applicationFeeAmount, currency,
        discountType, discountValue, ...(marginBps == null ? [] : [marginBps]), shopId, readerId, cashierUserId],
    );
    if (result.affectedRows !== 1) throw new Error("Invalid Terminal reader assignment");
    return result;
  };

  const createKioskPaymentSession = async ({ shopId, readerId, servicePointId, idempotencyKey,
    connectedAccountId, amountCents, applicationFeeAmount, currency = "eur", marginBps = null }) => {
    requireShopId(shopId);
    const result = await query(
      `INSERT INTO stripe_terminal_payments
         (shopid, terminal_reader_id, reader_label, cashier_user_id, idempotency_key, stripe_connected_account_id,
          amount_cents, application_fee_amount, currency${marginBps == null ? "" : ", stripe_margin_bps"}, status)
       SELECT r.shopid, r.id, r.label, 0, ?, ?, ?, ?, ?${marginBps == null ? "" : ", ?"}, 'creating'
       FROM stripe_terminal_readers r
       JOIN service_points sp ON sp.id = r.assigned_service_point_id
         AND sp.shopid = r.shopid
       WHERE r.provider = '${provider}' AND r.shopid = ? AND r.id = ? AND r.assigned_service_point_id = ?
         AND r.is_active = 1 AND sp.is_active = 1 AND sp.type = 'kiosk'`,
      [idempotencyKey, connectedAccountId, amountCents, applicationFeeAmount,
        currency, ...(marginBps == null ? [] : [marginBps]), shopId, readerId, servicePointId],
    );
    if (result.affectedRows !== 1) throw new Error("Invalid Terminal reader assignment");
    return result;
  };

  const createStandalonePaymentSession = async ({ shopId, readerId, cashierUserId, idempotencyKey,
    connectedAccountId, amountCents, applicationFeeAmount, marginBps = null }) => {
    requireShopId(shopId);
    const result = await query(
      `INSERT INTO stripe_terminal_payments
         (shopid, terminal_reader_id, reader_label, cashier_user_id, idempotency_key, stripe_connected_account_id,
          amount_cents, application_fee_amount${marginBps == null ? "" : ", stripe_margin_bps"}, currency, status, payment_kind)
       SELECT r.shopid, r.id, r.label, u.id, ?, ?, ?, ?${marginBps == null ? "" : ", ?"}, 'eur', 'creating', 'standalone'
       FROM stripe_terminal_readers r
       JOIN users u ON u.id = r.assigned_user_id AND u.shopid = r.shopid
       WHERE r.provider = '${provider}' AND r.shopid = ? AND r.id = ? AND r.assigned_user_id = ?
         AND r.is_active = 1 AND u.status = 1`,
      [idempotencyKey, connectedAccountId, amountCents, applicationFeeAmount,
        ...(marginBps == null ? [] : [marginBps]), shopId, readerId, cashierUserId],
    );
    if (result.affectedRows !== 1) throw new Error("Invalid Terminal reader assignment");
    return result;
  };

  const countPaymentAttachments = async ({ shopId, paymentId }) => {
    requireShopId(shopId);
    const rows = await query(`SELECT COUNT(*) AS total FROM stripe_terminal_payment_attachments
      WHERE shopid = ? AND terminal_payment_id = ?`, [shopId, paymentId]);
    return Number(rows[0].total);
  };

  const findPaymentSession = async ({ shopId, paymentId, forUpdate = false, lockShop = false }) => {
    requireShopId(shopId);
    if (lockShop) await query("SELECT id FROM shop WHERE id = ? FOR UPDATE", [shopId]);
    return first(await query(
      `SELECT p.* FROM stripe_terminal_payments p
       WHERE p.provider = '${provider}' AND p.shopid = ? AND p.id = ? LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [shopId, paymentId],
    ));
  };

  const findPaymentByIntent = async ({ shopId, stripePaymentIntentId, forUpdate = false }) => {
    requireShopId(shopId);
    return first(await query(
      `SELECT p.* FROM stripe_terminal_payments p
       WHERE p.provider = '${provider}' AND p.shopid = ? AND p.stripe_payment_intent_id = ?
       LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [shopId, stripePaymentIntentId],
    ));
  };

  const findPaymentByIdempotencyKey = async ({ shopId, idempotencyKey }) => {
    requireShopId(shopId);
    return first(await query(
      `SELECT p.* FROM stripe_terminal_payments p
       WHERE p.provider = '${provider}' AND p.shopid = ? AND p.idempotency_key = ? LIMIT 1`,
      [shopId, idempotencyKey],
    ));
  };

  const findKioskTerminalOrder = async ({ shopId, orderId }) => {
    requireShopId(shopId);
    return first(await query(
      `SELECT id, shopid, ordernumber, subtotal, service_point_id,
              payment, payment_status, payment_provider, status,
              stripe_terminal_payment_id
       FROM orders
       WHERE shopid = ? AND id = ? LIMIT 1`,
      [shopId, orderId],
    ));
  };

  const findActiveKioskPaymentForOrder = async ({ shopId, orderId, servicePointId }) => {
    requireShopId(shopId);
    return first(await query(
      `SELECT p.* FROM stripe_terminal_payments p
       JOIN stripe_terminal_payment_orders a ON a.terminal_payment_id = p.id
         AND a.shopid = p.shopid
       JOIN orders o ON o.id = a.order_id AND o.shopid = a.shopid
       WHERE p.provider = '${provider}' AND p.shopid = ? AND a.order_id = ? AND o.service_point_id = ?
         AND p.status IN ('creating', 'processing', 'succeeded')
       LIMIT 1`,
      [shopId, orderId, servicePointId],
    ));
  };

  const updatePaymentSession = ({ shopId, paymentId, stripePaymentIntentId,
    stripeChargeId, cardReceiptDetails, status, failureCode, failureMessage, stripeCreateSubmittedAt, cardWaitStartedAt }) => {
    requireShopId(shopId);
    if (status === "succeeded") {
      throw new Error("Use finalizePaymentSucceeded for successful payments");
    }
    const updates = [];
    const params = [];
    if (cardWaitStartedAt !== undefined) {
      updates.push("card_wait_started_at = COALESCE(card_wait_started_at, ?)");
      params.push(cardWaitStartedAt);
    }
    for (const [value, column] of [
      [stripePaymentIntentId, "stripe_payment_intent_id"],
      [stripeCreateSubmittedAt, "stripe_create_submitted_at"],
      [stripeChargeId, "stripe_charge_id"], [cardReceiptDetails, "card_receipt_details"], [status, "status"],
      [failureCode, "failure_code"], [failureMessage, "failure_message"],
    ]) {
      if (value !== undefined) {
        updates.push(`${column} = ?`);
        params.push(value);
      }
    }
    if (!updates.length) throw new Error("No payment fields to update");
    return query(
      `UPDATE stripe_terminal_payments SET ${updates.join(", ")}
       WHERE shopid = ? AND id = ? AND provider = '${provider}' AND status <> 'succeeded'`,
      [...params, shopId, paymentId],
    );
  };

  const createAllocations = async ({ shopId, paymentId, allocations }) => {
    requireShopId(shopId);
    if (!Array.isArray(allocations) || allocations.length === 0) {
      throw new Error("Terminal allocations are required");
    }
    for (const { orderId, amountCents } of allocations) {
      const result = await query(
        `INSERT INTO stripe_terminal_payment_orders
           (terminal_payment_id, order_id, amount_cents, shopid)
         SELECT p.id, o.id, ?, p.shopid
         FROM stripe_terminal_payments p
         JOIN orders o ON o.id = ? AND o.shopid = p.shopid
         WHERE p.id = ? AND p.shopid = ?`,
        [amountCents, orderId, paymentId, shopId],
      );
      if (result.affectedRows !== 1) throw new Error("Invalid Terminal allocation");
    }
  };

  const listPaymentAllocations = ({ shopId, paymentId }) => {
    requireShopId(shopId);
    return query(
      `SELECT a.*, p.status AS terminal_payment_status FROM stripe_terminal_payment_orders a
       JOIN stripe_terminal_payments p ON p.id = a.terminal_payment_id
         AND p.shopid = a.shopid
       WHERE a.shopid = ? AND a.terminal_payment_id = ? AND p.shopid = ?
       ORDER BY a.order_id`,
      [shopId, paymentId, shopId],
    );
  };

  const findOrderAllocation = async ({ shopId, orderId, paymentId, forUpdate = false }) => {
    requireShopId(shopId);
    if (!Number.isSafeInteger(Number(paymentId)) || Number(paymentId) <= 0) {
      throw new Error("paymentId is required");
    }
    return first(await query(
      `SELECT a.* FROM stripe_terminal_payment_orders a
       JOIN stripe_terminal_payments p ON p.id = a.terminal_payment_id
         AND p.shopid = a.shopid
       WHERE a.shopid = ? AND a.order_id = ?
         AND a.terminal_payment_id = ? AND p.shopid = ?
         AND p.status = 'succeeded' LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
      [shopId, orderId, paymentId, shopId],
    ));
  };

  // The caller holds one transaction connection for all three locking reads.
  const lockReaderAndOrders = async ({ shopId, userId, orderIds, courierDelivery }) => {
    requireShopId(shopId);
    if (loyalty || courierDelivery) await query('SELECT id FROM shop WHERE id=? FOR UPDATE', [shopId]);
    if (!Array.isArray(orderIds) || !orderIds.length
      || orderIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
      || new Set(orderIds).size !== orderIds.length) {
      throw new Error("Invalid Terminal order selection");
    }
    const reader = await findAssignedReader({ shopId, userId, forUpdate: true });
    if (!reader) throw new Error("No active assigned Terminal reader");
    const sortedIds = [...orderIds].sort((a, b) => a - b);
    const orders = await query(
      `SELECT o.*, CAST(o.delivery_id AS CHAR) AS delivery_id,
              CAST(o.customer_account_id AS CHAR) AS customer_account_id,
              ${openCashSplitSql("o")} AS has_cash_split FROM orders o
       WHERE o.shopid = ? AND o.id IN (${sortedIds.map(() => "?").join(", ")})
       ORDER BY o.id FOR UPDATE`,
      [shopId, ...sortedIds],
    );
    if (orders.length !== sortedIds.length || orders.some((order, index) => (
      order.id !== sortedIds[index]
      || Number(order.shopid) !== Number(shopId)
      || !(canCollectOrder(order) || (sortedIds.length === 1 && !courierDelivery
        && isHeldCounterTerminal(order) && Number(order.operator) === Number(userId)))
      || order.payment_status !== "unpaid"
      || Number(order.has_cash_split) === 1
      || order.stripe_terminal_payment_id != null
      || (order.delivery_id != null && (order.payment_provider != null || order.stripe_payment_intent_id != null))
    ))) throw new Error("Invalid Terminal order selection");
    if (courierDelivery) {
      const mission = first(await query(
        `SELECT d.version FROM deliveries d
         JOIN users u ON u.id=d.courier_id AND u.shopid=d.shopid
         WHERE d.shopid=? AND d.id=? AND d.origin_order_id=? AND d.courier_id=?
           AND d.delivery_status='in_transit' AND d.closed_at IS NULL AND u.access=6 AND u.status=1 FOR UPDATE`,
        [shopId, courierDelivery.id, orderIds[0], userId],
      ));
      if (orders.length !== 1 || orders[0].delivery_id !== courierDelivery.id ||
        !mission || mission.version !== courierDelivery.expectedVersion) throw new Error("Invalid Terminal order selection");
    }
    const activePayment = await findActivePaymentForReader({
      shopId, readerId: reader.id, forUpdate: true,
    });
    const competingPayment = await query(
      `SELECT a.order_id FROM stripe_terminal_payment_orders a
       JOIN stripe_terminal_payments p ON p.id = a.terminal_payment_id
         AND p.shopid = a.shopid
       WHERE a.shopid = ? AND p.shopid = ?
         AND a.order_id IN (${sortedIds.map(() => "?").join(", ")})
         AND p.status IN ('creating', 'processing')
         AND p.terminal_reader_id <> ?
       LIMIT 1 FOR UPDATE`,
      [shopId, shopId, ...sortedIds, reader.id],
    );
    if (competingPayment.length) throw new Error("Order has an active Terminal payment");
    return { reader, orders, activePayment };
  };

  // Allocation amounts/order IDs are immutable. Lock their orders in the same
  // order as start, then read the current payment (never payment -> orders).
  const lockPaymentSession = async ({ shopId, paymentId }) => {
    requireShopId(shopId);
    if (loyalty) await query('SELECT id FROM shop WHERE id=? FOR UPDATE', [shopId]);
    const allocations = await listPaymentAllocations({ shopId, paymentId });
    const orderIds = allocations.map((allocation) => allocation.order_id).sort((a, b) => a - b);
    const orders = orderIds.length ? await query(
      `SELECT o.* FROM orders o
       WHERE o.shopid = ? AND o.id IN (${orderIds.map(() => "?").join(", ")})
       ORDER BY o.id FOR UPDATE`,
      [shopId, ...orderIds],
    ) : [];
    // Locate archived allocations by their durable commercial link. Keep order
    // locks before the payment lock and retain the original order IDs.
    if (allocations.some(allocation => allocation.terminal_payment_status === "succeeded")) {
      for (const orderId of orderIds) {
        if (orders.some(order => order.id === orderId)) continue;
        if (mollie) {
          const archived = first(await query(`SELECT ar.*, ar.id AS archive_id FROM archives ar
            JOIN stripe_terminal_payment_orders a ON a.mollie_archive_id=ar.id AND a.shopid=ar.shopid
            WHERE a.shopid=? AND a.order_id=? AND a.terminal_payment_id=? FOR UPDATE`, [shopId, orderId, paymentId]));
          if (archived) orders.push({ ...archived, id: orderId });
          continue;
        }
        const archived = await resolveCommercialOrder({ shopId, orderId, connection, forUpdate: true });
        if (archived && archived.archive_id != null) orders.push(archived);
      }
    }
    const payment = await findPaymentSession({ shopId, paymentId, forUpdate: true });
    return { payment, orders, allocations };
  };

  // The caller rolls back its transaction if any allocation or order update fails.
  const finalizePaymentSucceeded = async ({ shopId, paymentId,
    stripePaymentIntentId, providerPaymentId = stripePaymentIntentId, stripeChargeId = null, cardReceiptDetails = null, timestamp }) => {
    requireShopId(shopId);
    const { payment, orders: lockedOrders, allocations } = await lockPaymentSession({ shopId, paymentId });
    if (!payment) throw new Error("Terminal payment not found");
    if (!providerPaymentId || payment[paymentIdColumn] !== providerPaymentId) {
      throw new Error("Terminal payment cannot be finalized");
    }
    if (payment.status === "succeeded") return { finalized: false };
    const count = allocations.length;
    if (!count) throw new Error("Terminal payment has no allocations");
    const heldOrder = count === 1 && lockedOrders.find(isHeldCounterTerminal);
    const heldAllocationMatches = heldOrder && Number(heldOrder.operator) === Number(payment.cashier_user_id)
      && Number(allocations[0].order_id) === Number(heldOrder.id)
      && Number(allocations[0].amount_cents) === toCents(heldOrder.subtotal);
    if (lockedOrders.length !== count || lockedOrders.some((order) => (
      Number(order.shopid) !== Number(shopId)
      || !(canCollectOrder(order) || (order === heldOrder && heldAllocationMatches))
      || order.payment_status !== "unpaid" || order.stripe_terminal_payment_id != null
    ))) throw new Error("Terminal order finalization incomplete");
    if (lockedOrders.some(order => order.delivery_id != null && (
      !allocations.some(allocation => allocation.order_id === order.id && allocation.amount_cents === toCents(order.subtotal))
      || order.payment_provider != null || order.stripe_payment_intent_id != null
    ))) throw new Error("Terminal delivery allocation does not match accepted total");
    const orders = await query(
      `UPDATE orders o
       JOIN stripe_terminal_payment_orders a ON a.order_id = o.id
         AND a.shopid = o.shopid
       SET o.payment_status = 'paid',
           o.payment_provider = '${orderProvider}',
           o.payment = '${paymentLabel}',
           o.stripe_terminal_payment_id = ?,
           o.finished = CASE WHEN o.delivery_id IS NULL AND o.status = 3 THEN ? ELSE o.finished END,
           o.status = CASE WHEN o.status = 0 AND o.counter_checkout_hold = 'terminal' THEN 1 ELSE o.status END
       WHERE o.shopid = ? AND a.shopid = ? AND a.terminal_payment_id = ?
         AND o.payment_status = 'unpaid' AND o.stripe_terminal_payment_id IS NULL`,
      [paymentId, timestamp, shopId, shopId, paymentId],
    );
    if (orders.affectedRows !== count) throw new Error("Terminal order finalization incomplete");
    const result = await query(
      `UPDATE stripe_terminal_payments
       SET status = 'succeeded', stripe_charge_id = ?, card_receipt_details = ?
       WHERE stripe_terminal_payments.shopid = ? AND id = ?
         AND ${paymentIdColumn} = ? AND provider = '${provider}' AND status <> 'succeeded'`,
      [stripeChargeId, cardReceiptDetails, shopId, paymentId, providerPaymentId],
    );
    if (result.affectedRows !== 1) throw new Error("Terminal payment finalization incomplete");
    if (loyalty || heldOrder) {
      const paymentLoyalty = loyalty || require("./m_loyalty").buildLoyalty();
      for (const allocation of allocations) await paymentLoyalty.settlePaidOrder({ connection: loyaltyConnection,
        shopId: Number(shopId), orderId: allocation.order_id, paymentKey: `terminal:${paymentId}`, paidCents: allocation.amount_cents });
    }
    if (heldOrder) {
      await require("./m_checkout").finalizeReservations({
        orderId: heldOrder.id, status: "commit", operator: heldOrder.operator,
        existingReservationsOnly: true, connection,
      });
    }
    return { finalized: true };
  };

  const finalizeKioskPaymentSucceeded = async ({ shopId, paymentId,
    stripePaymentIntentId, providerPaymentId = stripePaymentIntentId, stripeChargeId = null, cardReceiptDetails = null, timestamp }) => {
    requireShopId(shopId);
    const { payment, orders: lockedOrders, allocations } = await lockPaymentSession({ shopId, paymentId });
    if (!payment) throw new Error("Terminal payment not found");
    if (!providerPaymentId || payment[paymentIdColumn] !== providerPaymentId) {
      throw new Error("Terminal payment cannot be finalized");
    }
    if (payment.status === "succeeded") return { finalized: false };
    const count = allocations.length;
    if (!count) throw new Error("Terminal payment has no allocations");
    if (lockedOrders.length !== count || lockedOrders.some((order) => (
      Number(order.shopid) !== Number(shopId)
      || order.payment_status !== "requires_payment"
      || order.payment_provider !== orderProvider
      || order.stripe_terminal_payment_id != null
    ))) throw new Error("Terminal order finalization incomplete");
    const orders = await query(
      `UPDATE orders o
       JOIN stripe_terminal_payment_orders a ON a.order_id = o.id
         AND a.shopid = o.shopid
       SET o.status = 3,
           o.payment_status = 'paid',
           o.payment_provider = '${orderProvider}',
           o.payment = '${paymentLabel}',
           o.stripe_terminal_payment_id = ?,
           o.finished = ?
       WHERE o.shopid = ? AND a.shopid = ? AND a.terminal_payment_id = ?
         AND o.payment_status = 'requires_payment'
         AND o.payment_provider = '${orderProvider}'
         AND o.stripe_terminal_payment_id IS NULL`,
      [paymentId, timestamp, shopId, shopId, paymentId],
    );
    if (orders.affectedRows !== count) throw new Error("Terminal order finalization incomplete");
    const result = await query(
      `UPDATE stripe_terminal_payments
       SET status = 'succeeded', stripe_charge_id = ?, card_receipt_details = ?
       WHERE stripe_terminal_payments.shopid = ? AND id = ?
         AND ${paymentIdColumn} = ? AND provider = '${provider}' AND status <> 'succeeded'`,
      [stripeChargeId, cardReceiptDetails, shopId, paymentId, providerPaymentId],
    );
    if (result.affectedRows !== 1) throw new Error("Terminal payment finalization incomplete");
    if (loyalty) for (const allocation of allocations) await loyalty.settlePaidOrder({ connection: loyaltyConnection,
      shopId: Number(shopId), orderId: allocation.order_id, paymentKey: `terminal:${paymentId}`, paidCents: allocation.amount_cents });
    // Kiosk checkout reserves only tracked ingredients. Settle existing rows
    // alongside the order, including a legitimate empty reservation set.
    for (const allocation of allocations) {
      await require("./m_checkout").finalizeReservations({
        orderId: allocation.order_id, status: "commit", operator: 0,
        existingReservationsOnly: true, connection,
      });
    }
    return { finalized: true };
  };

  const finalizeStandalonePaymentSucceeded = async ({ shopId, paymentId,
    stripePaymentIntentId, providerPaymentId = stripePaymentIntentId, stripeChargeId = null, cardReceiptDetails = null, timestamp }) => {
    const payment = await findPaymentSession({ shopId, paymentId, forUpdate: true, lockShop: !mollie });
    if (!payment || payment.payment_kind !== "standalone" || !providerPaymentId
      || payment[paymentIdColumn] !== providerPaymentId) throw new Error("Terminal payment cannot be finalized");
    if (payment.status === "succeeded") return { finalized: false };
    const result = await query(
      `UPDATE stripe_terminal_payments SET status = 'succeeded', stripe_charge_id = ?,
        card_receipt_details = ?, confirmed_at = COALESCE(confirmed_at, ?)
       WHERE shopid = ? AND id = ? AND payment_kind = 'standalone'
         AND ${paymentIdColumn} = ? AND provider = '${provider}' AND status <> 'succeeded'`,
      [stripeChargeId, cardReceiptDetails, timestamp, shopId, paymentId, providerPaymentId],
    );
    if (result.affectedRows !== 1) throw new Error("Terminal payment finalization incomplete");
    if (!mollie && payment.idempotency_key) {
      await require("./m_cashRegisterSplit").completeCashRegisterPrepaymentForTerminalKey({
        connection: loyaltyConnection, shopId, terminalKey: payment.idempotency_key,
      });
    }
    return { finalized: true };
  };

  const markKioskPaymentCounterFallback = async ({ shopId, paymentId, status, payment = "Paiement au comptoir" }) => {
    requireShopId(shopId);
    if (!["failed", "canceled"].includes(status)) throw new Error("Invalid Terminal fallback status");
    const { payment: terminalPayment, orders: lockedOrders, allocations } = await lockPaymentSession({ shopId, paymentId });
    if (!terminalPayment) throw new Error("Terminal payment not found");
    const count = allocations.length;
    if (!count || lockedOrders.length !== count || lockedOrders.some((order) => (
      Number(order.shopid) !== Number(shopId)
      || (order.payment_provider !== orderProvider && order.payment_provider != null)
      || order.payment_status === "paid"
    ))) throw new Error("Terminal order fallback incomplete");
    const orders = await query(
      `UPDATE orders o
       JOIN stripe_terminal_payment_orders a ON a.order_id = o.id
         AND a.shopid = o.shopid
       SET o.status = 3,
           o.payment_status = 'unpaid',
           o.payment_provider = NULL,
           o.payment = ?,
           o.stripe_terminal_payment_id = NULL
       WHERE o.shopid = ? AND a.shopid = ? AND a.terminal_payment_id = ?
         AND o.payment_status <> 'paid'`,
      [payment, shopId, shopId, paymentId],
    );
    if (orders.affectedRows !== count) throw new Error("Terminal order fallback incomplete");
    const result = await query(
      `UPDATE stripe_terminal_payments
       SET status = ?
       WHERE stripe_terminal_payments.shopid = ? AND id = ?
         AND status IN ('creating', 'processing')`,
      [status, shopId, paymentId],
    );
    if (result.affectedRows !== 1 && activePaymentStatus(terminalPayment)) throw new Error("Terminal fallback payment update incomplete");
    if (loyalty) for (const allocation of allocations) await loyalty.release({ connection: loyaltyConnection,
      shopId: Number(shopId), orderId: allocation.order_id });
    return { fallback: true };
  };

  const lockOrderRefund = async (scope) => {
    const { payment, orders } = await lockPaymentSession(scope);
    const order = orders.find((candidate) => Number(candidate.id) === Number(scope.orderId));
    if (!payment || payment.status !== "succeeded" || !order
      || Number(order.stripe_terminal_payment_id) !== Number(scope.paymentId)
      || !["paid", "refund_pending", "refunded"].includes(order.payment_status)) {
      throw new Error("Invalid Terminal refund order");
    }
    // Refund state is mutable: re-read it under a lock after orders/payment,
    // rather than using the allocation snapshot that identified the order IDs.
    const allocation = await findOrderAllocation({ ...scope, forUpdate: true });
    if (!allocation || !Number.isSafeInteger(allocation.refund_generation)) throw new Error("Invalid Terminal refund allocation");
    return { order, allocation };
  };

  const saveOrderRefund = async (scope, current, { generation, refundId, refundStatus }) => {
    const result = await query(
      `UPDATE stripe_terminal_payment_orders
       SET refund_generation = ?, ${refundIdColumn} = ?, refund_status = ?
       WHERE shopid = ? AND order_id = ? AND terminal_payment_id = ? AND refund_generation = ?`,
      [generation, refundId, refundStatus, scope.shopId, scope.orderId, scope.paymentId, current.allocation.refund_generation],
    );
    if (result.affectedRows !== 1) throw new Error("Terminal refund attempt update failed");
    const paymentStatus = refundStatus === "succeeded" ? "refunded"
      : ["failed", "canceled"].includes(refundStatus) ? "paid" : "refund_pending";
    if (current.order.payment_status !== paymentStatus) {
      const saved = await query(
        `UPDATE ${current.order.archive_id == null ? "orders" : "archives"} SET payment_status = ?
         WHERE shopid = ? AND id = ? AND stripe_terminal_payment_id = ?`,
        [paymentStatus, scope.shopId, current.order.archive_id == null ? scope.orderId : current.order.archive_id, scope.paymentId],
      );
      if (saved.affectedRows !== 1) throw new Error("Terminal refund order update failed");
    }
    if (loyalty && refundStatus === 'succeeded') await loyalty.refundOrder({ connection: loyaltyConnection,
      shopId: Number(scope.shopId), orderId: scope.orderId, refundedCents: current.allocation.amount_cents,
      refundKey: `terminal:${refundId || `${scope.paymentId}:${scope.orderId}`}` });
    return { ...current.allocation, refund_generation: generation, [refundIdColumn]: refundId, refund_status: refundStatus };
  };

  // The caller supplies one transaction; no Stripe call runs under these locks.
  const reserveOrderRefund = async ({ generation, observedStatus, ...scope }) => {
    const current = await lockOrderRefund(scope);
    const allocation = current.allocation;
    if (allocation.refund_generation !== generation || allocation.refund_status !== observedStatus) {
      return { attempt: allocation, matched: false };
    }
    const failed = ["failed", "canceled"].includes(observedStatus);
    if (observedStatus != null && !failed) return { attempt: allocation, matched: true };
    if (failed && generation === 4294967295) throw new Error("Terminal refund generation exhausted");
    const attempt = await saveOrderRefund(scope, current, {
      generation: failed ? generation + 1 : generation, refundId: null, refundStatus: "creating",
    });
    return { attempt, matched: true };
  };

  const recordOrderRefund = async ({ generation, refundId, refundStatus, authoritative = false, ...scope }) => {
    if (!Number.isSafeInteger(generation) || generation < 0
      || !["pending", "requires_action", "succeeded", "failed", "canceled"].includes(refundStatus)) {
      throw new Error("Invalid Terminal refund state");
    }
    const current = await lockOrderRefund(scope);
    const allocation = current.allocation;
    if (allocation.refund_generation !== generation || allocation.refund_status == null
      || (allocation[refundIdColumn] && allocation[refundIdColumn] !== refundId)) return allocation;
    if (!refundId && (allocation.amount_cents !== 0 || refundStatus !== "succeeded")) throw new Error("Missing Terminal refund identity");
    // A terminal failure seals this generation, even if an earlier HTTP result
    // arrives later. Only a fresh authoritative failure may correct success.
    if (["failed", "canceled"].includes(allocation.refund_status)) return allocation;
    if (allocation.refund_status === "succeeded" && !(authoritative
      && ["failed", "canceled"].includes(refundStatus) && allocation[refundIdColumn] === refundId)) return allocation;
    if (allocation.refund_status === refundStatus && allocation[refundIdColumn] === refundId) return allocation;
    return saveOrderRefund(scope, current, { generation, refundId, refundStatus });
  };

  const listExpiredCardWaitPayments = ({ now = new Date() } = {}) => query(
    `SELECT p.* FROM stripe_terminal_payments p
     WHERE p.provider = '${provider}' AND p.status IN ('creating', 'processing')
       AND (p.stripe_payment_intent_id IS NOT NULL OR (p.cashier_user_id = 0 AND p.status = 'creating'))
       AND (p.card_wait_started_at <= ? OR (p.status = 'creating' AND p.card_wait_started_at IS NULL
         AND p.created_at <= ?)) ORDER BY COALESCE(p.card_wait_started_at, p.created_at), p.id`,
    [new Date(now.getTime() - CARD_WAIT_TIMEOUT_MS), new Date(now.getTime() - STALE_CREATION_TIMEOUT_MS)],
  );

  return {
    connection, listExpiredCardWaitPayments,
    async applyLoyaltyDiscounts({ shopId, orders, allocations }) {
      if (!loyalty) return { allocations, totalCents: allocations.reduce((sum, row) => sum + row.amountCents, 0) };
      const adjusted = [];
      for (const allocation of allocations) {
        const order = orders.find(row => Number(row.id) === Number(allocation.orderId));
        if (isHeldCounterTerminal(order)) {
          adjusted.push(allocation);
          continue;
        }
        const gross = toCents(order.subtotal);
        const reward = await loyalty.getOrderDiscount({ connection: loyaltyConnection, shopId: Number(shopId), orderId: allocation.orderId,
          subtotalCents: gross, otherDiscountCents: gross - allocation.amountCents });
        if (reward.discountCents && order.delivery_id != null) throw new Error('Delivery loyalty reward requires a new quote');
        adjusted.push({ ...allocation, amountCents: allocation.amountCents - reward.discountCents });
      }
      return { allocations: adjusted, totalCents: adjusted.reduce((sum, row) => sum + row.amountCents, 0) };
    },
    withRegistrationLock, withPaymentCreationLock, withReaderActionLock, withOrderRefundLock,
    findLocation, createLocation, updateLocation,
    listReaders, findReader, findAssignedReader, findAssignedReaderByServicePoint,
    createReader, updateReader,
    findActivePaymentForReader, createPaymentSession, createKioskPaymentSession, createStandalonePaymentSession, countPaymentAttachments,
    findPaymentSession,
    findPaymentByIntent, findPaymentByIdempotencyKey, updatePaymentSession,
    createAllocations, listPaymentAllocations, findOrderAllocation,
    findKioskTerminalOrder, findActiveKioskPaymentForOrder,
    lockReaderAndOrders, lockPaymentSession, finalizePaymentSucceeded,
    finalizeKioskPaymentSucceeded, finalizeStandalonePaymentSucceeded, markKioskPaymentCounterFallback,
    reserveOrderRefund, recordOrderRefund,
  };
};

module.exports = { buildStripeTerminalModule };
