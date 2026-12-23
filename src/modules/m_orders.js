const { createHash } = require("node:crypto");
const { nanoid } = require("nanoid");
const conn = require("../config/db");
const pool = require("../config/dbPool");
const {
  buildCashRegisterArchiveFields,
  buildCashRegisterCollectionFields,
  assertDeliveryCollectionAllowed,
  assertDeliverySettlementDiscount,
} = require("../helpers/cashRegisterPayment");
const { calculateDiscount } = require("../helpers/discount");
const { parseMoney } = require("../helpers/money");
const { orderedCustomizationSnapshots, selectionLineageFields } = require("../helpers/customizationSnapshots");
const { withTransaction } = require("../helpers/withTransaction");
const { buildStripeTerminalModule } = require("./m_stripeTerminal");
const DomainError = require("../helpers/domainError");
const { assertMollieOrderSettled } = require("../helpers/mollieOrderPayment");
const deliveryOrders = require("./m_deliveryOrders");
const { toCents, assertCents } = require("../helpers/deliveryMoney");
const { recordRegisterSettlement } = require("./m_deliveryRegisterPayments");
const { assertNoActiveTerminalPayment, assertTerminalOrderCanBeDiscarded, openCashSplitSql } = require("../helpers/terminalOrderPayment");
const { linkQrCheckoutArchive } = require("./m_qrCheckoutRecovery");

const queryResult = async (connection, sql, params = []) => {
  const [result] = await (connection || pool).query(sql, params);
  return result;
};

const assertNoPendingDeliveryTerminal = async ({ orderId, shopId, connection }) => {
  const pending = await queryResult(connection, `SELECT p.id FROM stripe_terminal_payment_orders a
    JOIN stripe_terminal_payments p ON p.id = a.terminal_payment_id AND p.shopid = a.shopid
    WHERE a.shopid = ? AND a.order_id = ? AND p.status IN ('creating','processing') LIMIT 1 FOR UPDATE`, [shopId, orderId]);
  if (pending.length) throw new DomainError(409, "DELIVERY_PAYMENT_NOT_SETTLED", "Delivery payment must be reconciled before collection");
};

const archiveSqlRepository = {
  assertNoActiveTerminalPayment,
  linkQrCheckoutArchive,
  findTerminalAllocationForArchive: ({ shopId, orderId, paymentId, connection }) => (
    buildStripeTerminalModule({ connection }).findOrderAllocation({ shopId, orderId, paymentId })
  ),
  lockShopForArchive: ({ shopId, connection }) => queryResult(
    connection,
    "SELECT id FROM shop WHERE id = ? FOR UPDATE",
    [shopId],
  ).then((rows) => rows[0] || null),
  findOrderForArchive: ({ orderId, shopId, connection }) => {
    const shopClause = shopId == null ? "" : " AND shopid = ?";
    const params = shopId == null ? [orderId] : [orderId, shopId];
    return queryResult(
      connection,
      `SELECT orders.*, CAST(delivery_id AS CHAR) AS delivery_id,
              CAST(customer_account_id AS CHAR) AS customer_account_id,
              CAST(customer_profile_id AS CHAR) AS customer_profile_id FROM orders
       WHERE id = ?${shopClause}
       LIMIT 1 FOR UPDATE`,
      params,
    ).then((rows) => rows[0] || null);
  },
  insertArchive: ({ archive, connection }) => queryResult(
    connection,
    "INSERT INTO archives SET ?",
    [archive],
  ),
  linkMollieAllocationToArchive: ({ shopId, orderId, paymentId, archiveId, connection }) => queryResult(connection,
    "UPDATE stripe_terminal_payment_orders SET mollie_archive_id=? WHERE shopid=? AND order_id=? AND terminal_payment_id=?",
    [archiveId, shopId, orderId, paymentId]),
  linkMollieQrToArchive: ({ shopId, orderId, archiveId, connection }) => queryResult(connection,
    "UPDATE mollie_qr_attempts SET archive_id=? WHERE shop_id=? AND order_id=? AND state='paid'",
    [archiveId, shopId, orderId]),
  linkTerminalAttachmentsToArchive: ({ shopId, orderId, archiveId, connection }) => queryResult(connection,
    "UPDATE stripe_terminal_payment_attachments SET archive_id = ? WHERE shopid = ? AND order_id = ? AND archive_id IS NULL",
    [archiveId, shopId, orderId]),
  findArchiveById: ({ archiveId, connection }) => queryResult(
    connection,
    "SELECT * FROM archives WHERE id = ? LIMIT 1",
    [archiveId],
  ).then((rows) => rows[0] || null),
  findArchiveDetailsByArchiveId: ({ archiveId, connection }) => queryResult(
    connection,
    "SELECT * FROM archivesdetail WHERE orderid = ? ORDER BY id",
    [archiveId],
  ),
  findOrderDetails: ({ orderId, connection }) => queryResult(
    connection,
    "SELECT * FROM orderdetail WHERE orderid = ? ORDER BY id FOR UPDATE",
    [orderId],
  ),
  findActiveSnapshots: ({ detailIds, connection }) => (
    detailIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT * FROM orderdetail_customization_snapshots
       WHERE orderdetail_id IN (?)
       ORDER BY orderdetail_id, step_position, choice_position, id`,
      [detailIds],
    )
  ),
  insertArchiveDetail: ({ detail, connection }) => queryResult(
    connection,
    "INSERT INTO archivesdetail SET ?",
    [detail],
  ),
  insertArchiveSnapshot: ({ snapshot, connection }) => queryResult(
    connection,
    "INSERT INTO archivesdetail_customization_snapshots SET ?",
    [snapshot],
  ),
  deleteActiveSnapshots: ({ detailIds, connection }) => (
    detailIds.length === 0 ? Promise.resolve({ affectedRows: 0 }) : queryResult(
      connection,
      "DELETE FROM orderdetail_customization_snapshots WHERE orderdetail_id IN (?)",
      [detailIds],
    )
  ),
  deleteLegacyCustomizations: ({ orderId, connection }) => queryResult(
    connection,
    "DELETE FROM orders_customization WHERE order_id = ?",
    [orderId],
  ),
  deleteOrderDetails: ({ orderId, connection }) => queryResult(
    connection,
    "DELETE FROM orderdetail WHERE orderid = ?",
    [orderId],
  ),
  deleteOrder: ({ orderId, connection }) => queryResult(
    connection,
    "DELETE FROM orders WHERE id = ?",
    [orderId],
  ),
  findActiveOrderDetails: ({ orderId, shopId, connection }) => queryResult(
    connection,
    `SELECT *, orders.id AS id, orders.shopid AS shopid, orderdetail.id AS orderDetailsId,
            IF(orderdetail.weight_grams IS NULL, 'unit', 'kg') AS sale_unit,
            IF(orderdetail.weight_grams IS NULL, products.price, orderdetail.price) AS price,
            orderdetail.price AS sold_unit_price,
            orderdetail.vat_rate AS vat_rate,
            orderdetail.unit_price_ht AS unit_price_ht,
            orderdetail.unit_vat AS unit_vat,
            orderdetail.total_ht AS total_ht,
            orderdetail.total_vat AS total_vat,
            CAST(orders.delivery_id AS CHAR) AS delivery_id,
            CAST(orders.customer_account_id AS CHAR) AS customer_account_id,
            CAST(orders.customer_profile_id AS CHAR) AS customer_profile_id,
            (SELECT p.reader_label FROM stripe_terminal_payments p
             WHERE p.id = orders.stripe_terminal_payment_id AND p.shopid = orders.shopid
               AND p.status = 'succeeded') AS terminal_reader_label
     FROM orders
     LEFT JOIN orderdetail ON orders.id = orderdetail.orderid
     LEFT JOIN products ON orderdetail.productid = products.id AND products.shopid = orders.shopid
     WHERE orders.id = ? AND orders.shopid = ?
     ORDER BY orders.created DESC`,
    [orderId, shopId],
  ),
  findLegacyCustomizations: ({ orderId, detailIds, connection }) => (
    detailIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT orders_customization.order_id,
              orders_customization.order_details_id,
              orders_customization.product_id,
              orders_customization.product_choice_id,
              product_choice.name,
              product_choice.price
       FROM orders_customization
       LEFT JOIN product_choice
         ON product_choice.id = orders_customization.product_choice_id
       WHERE orders_customization.order_id = ?
         AND orders_customization.order_details_id IN (?)
       ORDER BY orders_customization.order_details_id, orders_customization.id`,
      [orderId, detailIds],
    )
  ),
  findArchivedOrderDetailsById: ({ archiveId, shopId, connection }) => queryResult(
    connection,
    `SELECT *, archives.id AS id, archives.shopid AS shopid, archivesdetail.id AS archiveDetailsId,
            IF(archivesdetail.weight_grams IS NULL, 'unit', 'kg') AS sale_unit,
            IF(archivesdetail.weight_grams IS NULL, products.price, archivesdetail.price) AS price,
            archivesdetail.price AS sold_unit_price,
            archivesdetail.vat_rate AS vat_rate,
            archivesdetail.unit_price_ht AS unit_price_ht,
            archivesdetail.unit_vat AS unit_vat,
            archivesdetail.total_ht AS total_ht,
            archivesdetail.total_vat AS total_vat,
            CAST(archives.delivery_id AS CHAR) AS delivery_id,
            CAST(archives.customer_account_id AS CHAR) AS customer_account_id,
            CAST(archives.customer_profile_id AS CHAR) AS customer_profile_id,
            (SELECT p.reader_label FROM stripe_terminal_payments p
             WHERE p.id = archives.stripe_terminal_payment_id AND p.shopid = archives.shopid
               AND p.status = 'succeeded') AS terminal_reader_label
     FROM archives
     LEFT JOIN archivesdetail ON archives.id = archivesdetail.orderId
     LEFT JOIN products ON archivesdetail.productid = products.id AND products.shopid = archives.shopid
     WHERE archives.id = ?
       ${shopId == null ? "" : "AND (archives.delivery_id IS NULL AND COALESCE(archives.fulfillment_type,'') <> 'delivery' OR archives.shopid = ?)"}
       AND COALESCE(archives.hidden_from_history, 0) = 0
     ORDER BY archives.created DESC`,
    shopId == null ? [archiveId] : [archiveId, shopId],
  ),
  findArchivedOrderDetailsByToken: ({ token, connection }) => queryResult(
    connection,
    `SELECT *, archives.id AS id, archivesdetail.id AS archiveDetailsId,
            IF(archivesdetail.weight_grams IS NULL, 'unit', 'kg') AS sale_unit,
            IF(archivesdetail.weight_grams IS NULL, products.price, archivesdetail.price) AS price,
            archivesdetail.price AS sold_unit_price,
            archivesdetail.vat_rate AS vat_rate,
            archivesdetail.unit_price_ht AS unit_price_ht,
            archivesdetail.unit_vat AS unit_vat,
            archivesdetail.total_ht AS total_ht,
            archivesdetail.total_vat AS total_vat,
            CAST(archives.delivery_id AS CHAR) AS delivery_id,
            CAST(archives.customer_account_id AS CHAR) AS customer_account_id,
            (SELECT p.reader_label FROM stripe_terminal_payments p
             WHERE p.id = archives.stripe_terminal_payment_id AND p.shopid = archives.shopid
               AND p.status = 'succeeded') AS terminal_reader_label
     FROM archives
     LEFT JOIN archivesdetail ON archives.id = archivesdetail.orderId
     LEFT JOIN products ON archivesdetail.productid = products.id
     WHERE archives.token = ?
       AND COALESCE(archives.hidden_from_history, 0) = 0`,
    [token],
  ),
  findArchiveSnapshots: ({ detailIds, connection }) => (
    detailIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT * FROM archivesdetail_customization_snapshots
       WHERE archivesdetail_id IN (?)
       ORDER BY archivesdetail_id, step_position, choice_position, id`,
      [detailIds],
    )
  ),
};

const groupBy = (rows, key) => rows.reduce((groups, row) => {
  const value = row[key];
  if (!groups.has(value)) groups.set(value, []);
  groups.get(value).push(row);
  return groups;
}, new Map());

const ARCHIVE_ORDER_FIELDS = [
  "shopid",
  "ordernumber",
  "customer",
  "phone",
  "customerID",
  "service_point_id",
  "order_source",
  "operator",
  "taken_by_user_id",
  "taken_by_name",
  "prepared_by_user_id",
  "prepared_by_name",
  "subtotal",
  "subtotal_before_discount",
  "discount_type",
  "discount_value",
  "discount_amount",
  "payment",
  "status",
  "created",
  "finished",
  "remark",
  "is_takeaway",
  "requested_ready_time",
  "delivery_id",
  "customer_account_id",
  "customer_profile_id",
  "fulfillment_type",
];

const pickArchiveOrderFields = (order = {}) => ARCHIVE_ORDER_FIELDS.reduce(
  (archive, field) => {
    if (Object.prototype.hasOwnProperty.call(order, field)) {
      archive[field] = order[field];
    }
    return archive;
  },
  {},
);

const cents = (value) => Math.round(Number(value || 0) * 100);

const normalizeArchiveDiscount = (discount = {}) => {
  if (discount.discountType === undefined && discount.discountValue === undefined) {
    return null;
  }

  const type = discount.discountType == null || discount.discountType === ""
    ? "none"
    : String(discount.discountType).trim().toLowerCase();
  if (!["none", "percent", "amount"].includes(type)) {
    throw new Error("Type de remise invalide");
  }

  const value = discount.discountValue == null || discount.discountValue === ""
    ? 0
    : parseMoney(discount.discountValue);
  if (value === null || value < 0 || (type === "percent" && value > 100)) {
    throw new Error("Valeur de remise invalide");
  }

  return {
    type: value > 0 ? type : "none",
    value: value > 0 ? value : 0,
  };
};

const archiveTimestamp = () => new Date().toISOString().slice(0, 19).replace("T", " ");

const assertNotHeldCounterCheckout = (order) => {
  if (Number(order.status) === 0 && order.counter_checkout_hold) {
    throw new DomainError(409, "COUNTER_PREPAYMENT_PENDING", "Reprenez l’encaissement depuis la caisse express.");
  }
};

const buildHiddenArchiveVisibilityFields = (options = {}) => {
  if (!options.hiddenFromHistory) return {};
  return {
    hidden_from_history: 1,
    hidden_from_history_at: archiveTimestamp(),
    hidden_from_history_by_user_id: options.hiddenByUserId || null,
  };
};

const buildHiddenArchivePaymentFields = (order = {}) => ({
  payment: order.payment || "Cash",
  payment_status: order.payment_status || "unpaid",
  payment_provider: order.payment_provider || null,
  stripe_payment_intent_id: order.stripe_payment_intent_id || null,
  stripe_terminal_payment_id: order.stripe_terminal_payment_id || null,
  used_payment_method: order.used_payment_method || order.payment || null,
});

const applyArchiveDiscountToDetails = ({ order, orderDetails, discount }) => {
  const requestedDiscount = normalizeArchiveDiscount(discount);
  if (!requestedDiscount) {
    return {
      archiveDiscountFields: {
        subtotal: parseMoney(order.subtotal),
        subtotal_before_discount:
          order.subtotal_before_discount == null
            ? order.subtotal_before_discount
            : parseMoney(order.subtotal_before_discount),
        discount_type: order.discount_type || "none",
        discount_value: parseMoney(order.discount_value) || 0,
        discount_amount: parseMoney(order.discount_amount) || 0,
      },
      details: orderDetails,
    };
  }

  const subtotalBeforeDiscount = orderDetails.reduce(
    (sum, detail) => sum + (parseMoney(detail.total) || 0),
    0,
  );
  const discountResult = calculateDiscount({
    subtotal: subtotalBeforeDiscount,
    type: requestedDiscount.type,
    value: requestedDiscount.value,
  });
  const discountCents = cents(discountResult.amount);
  const grossCents = orderDetails.reduce((sum, detail) => (
    sum + cents(detail.total)
  ), 0);
  let remainingDiscount = discountCents;
  const details = orderDetails.map((detail, index) => {
    if (discountCents <= 0 || grossCents <= 0) return detail;
    const lineCents = cents(detail.total);
    const lineDiscount = index === orderDetails.length - 1
      ? remainingDiscount
      : Math.min(lineCents, Math.round((discountCents * lineCents) / grossCents));
    remainingDiscount -= lineDiscount;
    const discountedCents = lineCents - lineDiscount;
    const vatRate = Number(detail.vat_rate);
    if (!Number.isFinite(vatRate)) {
      return {
        ...detail,
        total: Number((discountedCents / 100).toFixed(2)),
      };
    }
    const quantity = Number(detail.qty) || 1;
    const divisor = 10000 + Math.round(vatRate * 100);
    const totalHtCents = Math.round((discountedCents * 10000) / divisor);
    const totalVat = Number(((discountedCents - totalHtCents) / 100).toFixed(2));
    return {
      ...detail,
      total: Number((discountedCents / 100).toFixed(2)),
      unit_price_ht: Number((totalHtCents / 100 / quantity).toFixed(2)),
      unit_vat: Number((totalVat / quantity).toFixed(2)),
      total_ht: Number((totalHtCents / 100).toFixed(2)),
      total_vat: totalVat,
    };
  });

  return {
    archiveDiscountFields: {
      subtotal: discountResult.total,
      subtotal_before_discount: Number(subtotalBeforeDiscount.toFixed(2)),
      discount_type: discountResult.type,
      discount_value: discountResult.value,
      discount_amount: discountResult.amount,
    },
    details,
  };
};

const mapSnapshotCustomization = (row) => ({
  product_customization_step_id: row.product_customization_step_id,
  step_name: row.step_name,
  step_position: row.step_position,
  name: row.choice_name,
  choice_position: row.choice_position,
  price: parseMoney(row.unit_extra_price),
  product_choice_id: null,
  ...selectionLineageFields(row),
});

const mapLegacyCustomization = (row) => ({
  name: row.name,
  product_choice_id: row.product_choice_id,
  price: parseMoney(row.price),
});

const detailWithSnapshots = ({ super_rules, sold_unit_price, ...detail }, snapshots) => {
  if (!snapshots?.length) return detail;
  detail.customizationList = orderedCustomizationSnapshots(snapshots).map(mapSnapshotCustomization);
  if (sold_unit_price != null) {
    // History displays the base and the option supplements separately.
    const extras = detail.customizationList.reduce((sum, choice) => sum + cents(choice.price), 0);
    detail.price = (cents(sold_unit_price) - extras) / 100;
  }
  return detail;
};

const buildOrderArchiveModule = ({
  repository = archiveSqlRepository,
  withTransaction: runInTransaction = withTransaction,
  createToken = nanoid,
  loyalty = repository === archiveSqlRepository ? require('./m_loyalty').buildLoyalty() : null,
} = {}) => {
  const legacyArchiveCall = Symbol("legacyArchiveCall");

  const hydrateActiveDetails = async (rows, orderId, connection) => {
    const detailIds = rows.map((row) => row.orderDetailsId).filter(Boolean);
    const snapshots = await repository.findActiveSnapshots({ detailIds, connection });
    const snapshotsByDetail = groupBy(snapshots, "orderdetail_id");
    const legacyDetailIds = detailIds.filter((detailId) => !snapshotsByDetail.has(detailId));
    const legacyRows = await repository.findLegacyCustomizations({
      orderId,
      detailIds: legacyDetailIds,
      connection,
    });
    const legacyByDetail = groupBy(legacyRows, "order_details_id");

    return rows.map((row) => {
      const result = detailWithSnapshots(row, snapshotsByDetail.get(row.orderDetailsId));
      if (!result.customizationList && legacyByDetail.has(row.orderDetailsId)) {
        result.customizationList = legacyByDetail
          .get(row.orderDetailsId)
          .map(mapLegacyCustomization);
      }
      return result;
    });
  };

  const hydrateArchivedDetails = async (rows, connection) => {
    const detailIds = rows.map((row) => row.archiveDetailsId).filter(Boolean);
    const snapshots = await repository.findArchiveSnapshots({ detailIds, connection });
    const snapshotsByDetail = groupBy(snapshots, "archivesdetail_id");
    return rows.map((row) => {
      const { counter_checkout_token_hash, counter_checkout_payload_hash, ...result } = row;
      return detailWithSnapshots(result, snapshotsByDetail.get(row.archiveDetailsId));
    });
  };

  const archiveOrderInTransaction = async ({
    connection,
    orderId,
    paymentMethod,
    shopId,
    discount = {},
    settlementId,
    allowCashRegisterSplit = false,
    operatorId,
    lockedOrder,
  }, callMode) => {
    if (!connection) {
      throw new TypeError("archiveOrderInTransaction requires a connection");
    }
    if (lockedOrder && Number(lockedOrder.id) !== Number(orderId)) {
      throw new Error("Locked order does not match orderId");
    }
    if (lockedOrder && shopId != null && Number(lockedOrder.shopid) !== Number(shopId)) {
      throw new Error("Locked order does not match shopId");
    }
    if (!lockedOrder && shopId != null && repository.lockShopForArchive) {
      await repository.lockShopForArchive({ shopId, connection });
    }
    const order = lockedOrder || await repository.findOrderForArchive({
      orderId,
      shopId,
      connection,
    });
    if (!order) throw new Error("Commande introuvable");
    assertNotHeldCounterCheckout(order);
    assertMollieOrderSettled(order);

    if (order.delivery_id == null && repository.assertNoActiveTerminalPayment) {
      await repository.assertNoActiveTerminalPayment({ connection, shopId: order.shopid, orderId: order.id, ...(allowCashRegisterSplit && { allowSplit: true }) });
    }

    let deliveryContext;
    if (order.delivery_id != null) {
      if (discount.hiddenFromHistory) {
        throw new DomainError(409, "DELIVERY_ARCHIVE_NOT_ALLOWED", "Annulez la livraison depuis le menu Livraison.");
      }
      deliveryContext = await deliveryOrders.resolveDeliveryOrder({ shopId: order.shopid, deliveryId: order.delivery_id, connection, forUpdate: true });
      if (order.payment_status === "unpaid" && deliveryContext.delivery.delivery_status === "issue") {
        throw new DomainError(409, "DELIVERY_TRANSITION_INVALID", "Resolve the delivery issue before manual settlement");
      }
      if (Number(order.status) !== 3) {
        throw new DomainError(409, "DELIVERY_PREPARATION_NOT_FINISHED", "Delivery preparation must be finished before archive");
      }
      assertDeliverySettlementDiscount(order, discount);
      buildCashRegisterArchiveFields({ order, paymentMethod });
      await assertNoPendingDeliveryTerminal({ orderId: order.id, shopId: order.shopid, connection });
    }

    const hiddenFromHistory = Boolean(discount.hiddenFromHistory);
    const paidCounterPrepayment = ["split", "terminal"].includes(order.counter_checkout_hold) && order.payment_status === "paid";
    const paidSplit = paidCounterPrepayment && order.counter_checkout_hold === "split";
    if (paidCounterPrepayment && Number(order.status) !== 3) {
      throw new DomainError(409, "COUNTER_PREPAYMENT_NOT_FINISHED", "Terminez la préparation de la commande avant de la clôturer.");
    }
    if (hiddenFromHistory) assertTerminalOrderCanBeDiscarded(order);
    if (hiddenFromHistory && Array.isArray(discount.allowedStatuses)) {
      const allowedStatuses = new Set(discount.allowedStatuses.map(Number));
      if (!allowedStatuses.has(Number(order.status))) {
        throw new DomainError(
          409,
          "ORDER_DELETE_NOT_ALLOWED",
          "Seules les commandes non pretes peuvent etre supprimees.",
        );
      }
    }
    let terminalAllocation;
    if (!hiddenFromHistory && order.stripe_terminal_payment_id != null) {
      buildCashRegisterArchiveFields({ order });
      terminalAllocation = await repository.findTerminalAllocationForArchive({
        shopId: order.shopid, orderId: order.id, paymentId: order.stripe_terminal_payment_id, connection,
      });
      if (!terminalAllocation || !Number.isSafeInteger(terminalAllocation.amount_cents)
        || terminalAllocation.amount_cents < 0) {
        throw new DomainError(409, "TERMINAL_PAYMENT_NOT_SETTLED", "Le paiement terminal ne peut pas etre archive.");
      }
    }

    const orderDetails = await repository.findOrderDetails({
      orderId,
      connection,
    });
    if (deliveryContext) {
      const view = deliveryOrders.toDeliveryView(deliveryContext);
      const products = orderDetails.reduce((sum, detail) => assertCents(sum + toCents(detail.total)), 0);
      if (assertCents(products + view.financials.delivery_charge.feeCents) !== toCents(order.subtotal)
        || (terminalAllocation && terminalAllocation.amount_cents !== toCents(order.subtotal))) {
        throw new DomainError(409, "DELIVERY_TOTAL_MISMATCH", "Delivery settlement must match its accepted total");
      }
    }
    let loyaltyDiscount;
    if (loyalty && !hiddenFromHistory && !terminalAllocation && order.payment_status !== 'paid') {
      const base = applyArchiveDiscountToDetails({ order, orderDetails, discount: deliveryContext ? {} : discount });
      const subtotalCents = cents(base.archiveDiscountFields.subtotal == null ? order.subtotal : base.archiveDiscountFields.subtotal);
      loyaltyDiscount = await loyalty.getOrderDiscount({ connection, shopId: Number(order.shopid), orderId: order.id,
        subtotalCents: subtotalCents + cents(base.archiveDiscountFields.discount_amount || 0), otherDiscountCents: cents(base.archiveDiscountFields.discount_amount || 0) });
      if (loyaltyDiscount.discountCents && deliveryContext) throw new DomainError(409, 'LOYALTY_DELIVERY_REQUOTE_REQUIRED', 'Reward requires a new confirmed delivery quote');
      if (loyaltyDiscount.discountCents) {
        const gross = orderDetails.length ? orderDetails.reduce((sum, detail) => sum + cents(detail.total), 0) : cents(order.subtotal);
        discount = { ...discount, discountType: 'amount', discountValue: (gross - subtotalCents + loyaltyDiscount.discountCents) / 100 };
      }
    }
    const discountApplication = applyArchiveDiscountToDetails({
      order,
      orderDetails,
      discount: deliveryContext || paidCounterPrepayment ? {} : terminalAllocation && orderDetails.length ? {
        discountType: "amount",
        discountValue: (orderDetails.reduce((sum, detail) => sum + cents(detail.total), 0)
          - terminalAllocation.amount_cents) / 100,
      } : terminalAllocation ? {} : discount,
    });
    if (!deliveryContext && !paidCounterPrepayment && terminalAllocation && !orderDetails.length) {
      const discountAmount = (cents(order.subtotal) - terminalAllocation.amount_cents) / 100;
      discountApplication.archiveDiscountFields = {
        subtotal: terminalAllocation.amount_cents / 100, subtotal_before_discount: parseMoney(order.subtotal),
        discount_type: "amount", discount_value: discountAmount, discount_amount: discountAmount,
      };
    }
    const archivePaymentFields = hiddenFromHistory
      ? buildHiddenArchivePaymentFields(order)
      : buildCashRegisterArchiveFields({
        order,
        paymentMethod,
      });
    const archive = {
      ...pickArchiveOrderFields(order),
      ...discountApplication.archiveDiscountFields,
      ...archivePaymentFields,
      ...buildHiddenArchiveVisibilityFields(discount),
      ...(paidCounterPrepayment && order.client_order_token && order.client_order_payload_hash && {
        counter_checkout_token_hash: createHash("sha256").update(order.client_order_token.trim()).digest("hex"),
        counter_checkout_payload_hash: order.client_order_payload_hash,
      }),
      ...(paidSplit && {
        counter_split_order_id: order.id,
        payment_parts: typeof order.payment_parts === "string" ? order.payment_parts : JSON.stringify(order.payment_parts),
      }),
      token: createToken(),
    };
    if (settlementId != null) archive.cash_register_settlement_id = settlementId;
    if (deliveryContext && order.payment_status === "unpaid") {
      await recordRegisterSettlement({ current: deliveryContext, operatorId, paymentMethod, connection });
    }
    if (loyalty) {
      if (hiddenFromHistory) await loyalty.release({ connection, shopId: Number(order.shopid), orderId: order.id });
      else if (archive.payment_status === 'paid' && !paidCounterPrepayment) await loyalty.settlePaidOrder({ connection,
        shopId: Number(order.shopid), orderId: order.id, paymentKey: `counter:${order.id}`, paidCents: cents(archive.subtotal),
        ...(order.payment_status !== 'paid' && { allowUnissued: true }) });
    }
    const archiveResult = await repository.insertArchive({ archive, connection });
    const archiveOrderId = archiveResult.insertId;
    if (order.order_source === "table_qr" && repository.linkQrCheckoutArchive) {
      await repository.linkQrCheckoutArchive({ shopId: order.shopid, orderId: order.id, archiveId: archiveOrderId, connection });
    }
    if (order.payment_provider === "mollie") {
      const linked = await repository.linkMollieQrToArchive({ shopId: order.shopid, orderId: order.id,
        archiveId: archiveOrderId, connection });
      if (linked.affectedRows !== 1) throw new Error("Missing Mollie QR payment");
    }
    if (order.payment_provider === "mollie_terminal" && order.stripe_terminal_payment_id != null) {
      const linked = await repository.linkMollieAllocationToArchive({ shopId: order.shopid, orderId: order.id,
        paymentId: order.stripe_terminal_payment_id, archiveId: archiveOrderId, connection });
      if (linked.affectedRows !== 1) throw new Error("Missing Mollie terminal allocation");
    }
    if (repository.linkTerminalAttachmentsToArchive) {
      await repository.linkTerminalAttachmentsToArchive({ shopId: order.shopid, orderId: order.id, archiveId: archiveOrderId, connection });
    }
    if (deliveryContext) {
      await deliveryOrders.archiveDeliveryOrder({ shopId: order.shopid, deliveryId: order.delivery_id,
        archiveId: archiveOrderId, preparationStatus: order.status, connection });
    }

    const detailIds = orderDetails.map((detail) => detail.id);
    const activeSnapshots = await repository.findActiveSnapshots({
      detailIds,
      connection,
    });
    const snapshotsByDetail = groupBy(activeSnapshots, "orderdetail_id");

    const archivedDetails = [];

    for (const detail of discountApplication.details) {
      const archiveDetail = {
        orderId: archiveOrderId,
        productid: detail.productid,
        qty: detail.qty,
        total: detail.total,
        price: detail.price,
        ...(detail.weight_grams != null && {
          weight_grams: detail.weight_grams,
          price_per_kg: detail.price_per_kg,
        }),
        vat_rate: detail.vat_rate,
        unit_price_ht: detail.unit_price_ht,
        unit_vat: detail.unit_vat,
        total_ht: detail.total_ht,
        total_vat: detail.total_vat,
      };
      const archiveDetailResult = await repository.insertArchiveDetail({
        detail: archiveDetail,
        connection,
      });
      archivedDetails.push({ id: archiveDetailResult.insertId, ...archiveDetail });
      for (const snapshot of orderedCustomizationSnapshots(snapshotsByDetail.get(detail.id) || [])) {
        const { selection_path: path } = selectionLineageFields(snapshot);
        await repository.insertArchiveSnapshot({
          snapshot: {
            archivesdetail_id: archiveDetailResult.insertId,
            product_customization_step_id: snapshot.product_customization_step_id,
            product_customization_step_choice_id:
              snapshot.product_customization_step_choice_id,
            step_name: snapshot.step_name,
            step_position: snapshot.step_position,
            choice_type: snapshot.choice_type,
            choice_name: snapshot.choice_name,
            choice_position: snapshot.choice_position,
            unit_extra_price: snapshot.unit_extra_price,
            linked_product_id: snapshot.linked_product_id,
            ...(path && { selection_path: JSON.stringify(path) }),
            created: snapshot.created,
          },
          connection,
        });
      }
    }

    let persistedArchive = { id: archiveOrderId, ...archive };
    let persistedDetails = archivedDetails;
    if (callMode !== legacyArchiveCall) {
      if (typeof repository.findArchiveById !== "function"
        || typeof repository.findArchiveDetailsByArchiveId !== "function") {
        throw new TypeError("Archive repository requires read-back interfaces");
      }
      persistedArchive = await repository.findArchiveById({
        archiveId: archiveOrderId,
        connection,
      });
      persistedDetails = await repository.findArchiveDetailsByArchiveId({
        archiveId: archiveOrderId,
        connection,
      });
      if (!persistedArchive) throw new Error("Archive introuvable apres insertion");
    }

    await repository.deleteActiveSnapshots({ detailIds, connection });
    await repository.deleteLegacyCustomizations({ orderId, connection });
    await repository.deleteOrderDetails({ orderId, connection });
    await repository.deleteOrder({ orderId, connection });

    return {
      archiveId: archiveOrderId,
      token: persistedArchive.token,
      archive: persistedArchive,
      details: persistedDetails,
    };
  };

  const mArchiveOrder = (id, paymentMethod, shopId, discount = {}, operatorId) => runInTransaction(
    async (connection) => {
      await archiveOrderInTransaction({
        connection,
        orderId: id,
        paymentMethod,
        shopId,
        discount,
        operatorId,
      }, legacyArchiveCall);
      return { affectedRows: 1 };
    },
  );

  const mDetailOrder = async (id, shopId) => {
    const rows = await repository.findActiveOrderDetails({ orderId: id, shopId });
    return hydrateActiveDetails(rows, Number(id));
  };

  const mDetailArchivedOrder = async (id, shopId) => {
    const rows = await repository.findArchivedOrderDetailsById({ archiveId: id, shopId });
    return hydrateArchivedDetails(rows);
  };

  const mDetailArchivedOrderByToken = async (token) => {
    const rows = await repository.findArchivedOrderDetailsByToken({ token });
    const details = await hydrateArchivedDetails(rows);
    return details.map(row => {
      const result = { ...row };
      delete result.customer_profile_id;
      return result;
    });
  };

  return {
    archiveOrderInTransaction,
    hydrateArchivedDetails,
    mArchiveOrder,
    mDetailArchivedOrder,
    mDetailArchivedOrderByToken,
    mDetailOrder,
  };
};

const orderArchiveModule = buildOrderArchiveModule();

module.exports = {
  mAllOrder: (shopid, { omitNewDeliveries = false, includePendingSplits = false } = {}) => {
    return new Promise((resolve, reject) => {
      conn.query(
        `SELECT orders.*, CAST(orders.delivery_id AS CHAR) AS delivery_id,
                CAST(orders.customer_account_id AS CHAR) AS customer_account_id,
                service_points.name AS service_point_name,
                stock_reservations.stock_reservation_status,
                ${openCashSplitSql("orders")} AS has_cash_split,
                ${includePendingSplits ? `COALESCE((
                  SELECT SUM(part.amount_cents) FROM cash_register_split_parts part
                  LEFT JOIN stripe_terminal_payments split_payment ON split_payment.shopid = part.shopid
                    AND split_payment.idempotency_key = part.terminal_key
                  WHERE part.shopid = orders.shopid AND part.order_id = orders.id
                    AND (part.terminal_key IS NULL OR split_payment.status = 'succeeded')
                ), 0) AS split_paid_cents,` : ""}
                pending_terminal.id AS pending_terminal_payment_id, pending_terminal.provider AS terminal_provider,
                CASE WHEN orders.payment_status = 'paid'
                  AND (orders.payment_provider = 'stripe_terminal' OR orders.payment_provider = 'mollie_terminal')
                  AND terminal_payment.status = 'succeeded'
                THEN terminal_allocation.amount_cents ELSE NULL END AS stripe_terminal_amount_cents,
                terminal_payment.mollie_payment_id AS provider_payment_id, terminal_payment.mollie_terminal_id AS provider_terminal_id,
                terminal_payment.reader_label AS terminal_reader_label
         FROM orders
         LEFT JOIN stripe_terminal_payments pending_terminal ON pending_terminal.shopid=orders.shopid
           AND pending_terminal.id=(SELECT active.id FROM stripe_terminal_payment_orders a
             JOIN stripe_terminal_payments active ON active.id=a.terminal_payment_id AND active.shopid=a.shopid
             WHERE a.shopid=orders.shopid AND a.order_id=orders.id AND active.status IN ('creating','processing') LIMIT 1)
         LEFT JOIN service_points ON service_points.id = orders.service_point_id
         LEFT JOIN stripe_terminal_payment_orders terminal_allocation
           ON terminal_allocation.order_id = orders.id
           AND terminal_allocation.shopid = orders.shopid
           AND terminal_allocation.terminal_payment_id = orders.stripe_terminal_payment_id
         LEFT JOIN stripe_terminal_payments terminal_payment
           ON terminal_payment.id = terminal_allocation.terminal_payment_id
           AND terminal_payment.shopid = orders.shopid
         LEFT JOIN (
           SELECT order_id, MAX(status) AS stock_reservation_status
           FROM order_stock_reservations
           GROUP BY order_id
         ) stock_reservations ON stock_reservations.order_id = orders.id
         WHERE orders.shopid = ? AND (orders.status <> 0
           ${includePendingSplits ? "OR (orders.status = 0 AND orders.counter_checkout_hold IN ('split', 'terminal') AND orders.payment_status = 'unpaid')" : ""})
           ${omitNewDeliveries ? "AND orders.delivery_id IS NULL AND COALESCE(orders.fulfillment_type,'') <> 'delivery'" : ""}
         ORDER BY orders.created DESC`,
        [shopid],
        (err, result) => {
          if (!err) {
            resolve(result);
          } else {
            reject(new Error(err));
          }
        },
      );
    });
  },
  mFindOrderById: (id, shopid) => {
    return new Promise((resolve, reject) => {
      const query = shopid
        ? "SELECT * FROM orders WHERE id = ? AND shopid = ? LIMIT 1"
        : "SELECT * FROM orders WHERE id = ? LIMIT 1";
      const params = shopid ? [id, shopid] : [id];

      conn.query(query, params, (err, result) => {
        if (!err) {
          resolve(result);
        } else {
          reject(new Error(err));
        }
      });
    });
  },
  mOrdersbyUserId: (servicePointId, shopid, { omitNewDeliveries = false, tableQrOnly = false } = {}) => {
    return new Promise((resolve, reject) => {
      const query = `SELECT orders.*, users.username
        FROM orders
        LEFT JOIN users ON orders.customerID = users.id
        WHERE orders.shopid = ?
          ${omitNewDeliveries ? "AND orders.delivery_id IS NULL AND COALESCE(orders.fulfillment_type,'') <> 'delivery'" : ""}
          ${tableQrOnly ? "AND orders.service_point_id = ? AND orders.order_source = 'table_qr' AND orders.status <> 0" : `AND (
            orders.service_point_id = ?
            OR (orders.service_point_id IS NULL AND orders.customerID = ?)
          ) AND (orders.status <> 0 OR orders.counter_checkout_hold IS NULL)`}
        ORDER BY orders.created DESC`;
      const parameters = tableQrOnly ? [shopid, servicePointId] : [shopid, servicePointId, servicePointId];
      conn.query(query, parameters, (err, result) => {
        if (!err) {
          resolve(result);
        } else {
          reject(new Error(err));
        }
      });
    });
  },
  mTotalOrders: () => {
    return new Promise((resolve, reject) => {
      conn.query(`SELECT COUNT (*) as total FROM orders`, (err, result) => {
        if (!err) {
          resolve(result);
        } else {
          reject(new Error(err));
        }
      });
    });
  },
  // LEFT JOIN orders_customization ON orders_customization.order_id=orders.id AND orders_customization.product_id=orderdetail.productid LEFT JOIN orders_customization.product_choic
  // `SELECT *, orders.id as id FROM orders LEFT JOIN orderdetail ON orders.id=orderdetail.orderId LEFT JOIN products ON orderdetail.productid=products.id LEFT JOIN orders_customization ON orders_customization.order_id=orders.id AND orders_customization.product_id=orderdetail.productid LEFT JOIN orders_customization.product_choic WHERE orders.id='${id}' ORDER BY orders.created DESC`,
  mDetailOrder: (id) => {
    return new Promise((resolve, reject) => {
      conn.query(
        `SELECT *, orders.id as id, service_points.name AS service_point_name, orderdetail.id as orderDetailsId FROM orders LEFT JOIN orderdetail ON orders.id=orderdetail.orderId LEFT JOIN products ON orderdetail.productid=products.id LEFT JOIN service_points ON service_points.id=orders.service_point_id WHERE orders.id='${id}' ORDER BY orders.created DESC`,
        (err, result) => {
          if (!err) {
            const customizationPromises = [];

            result.forEach((row) => {
              console.log("ROW FIRST", row);
              const customizationPromise = new Promise(
                (subresolve, subreject) => {
                  conn.query(
                    `SELECT * FROM orders_customization  LEFT JOIN product_choice ON product_choice.id=orders_customization.product_choice_id WHERE order_id='${row.id}' AND product_id='${row.productid}' AND order_details_id='${row.orderDetailsId}' `,
                    (err, result) => {
                      console.log(
                        "CUSTOMIZATION RESULT",
                        JSON.stringify(result, null, 2),
                      );
                      if (!err) {
                        const mappedResult = {};
                        result.forEach((item) => {
                          console.log("ITEM", item);
                          if (!mappedResult.order_id) {
                            mappedResult.order_id = item.order_id;
                            mappedResult.product_id = item.product_id;
                            mappedResult.price = item.price;
                            mappedResult.order_details_id =
                              item.order_details_id;
                            mappedResult.customizationList = [];
                          }

                          // Ajoutez chaque personnalisation à la liste customList
                          mappedResult.customizationList.push({
                            name: item.name,
                            product_choice_id: item.product_choice_id,
                            price: item.price,
                          });
                        });
                        console.log("SUB ROW", mappedResult);
                        subresolve(mappedResult);
                      } else {
                        subreject(new Error(err));
                      }
                    },
                  );
                },
              );
              customizationPromises.push(customizationPromise);
            });
            Promise.all(customizationPromises)
              .then((customizationResults) => {
                // Maintenant, nous parcourons le tableau de résultat principal
                // et ajoutons les données de personnalisation correspondantes
                console.log(
                  "Customization Results",
                  JSON.stringify(customizationResults, null, 2),
                );
                const mergedResults = result.map((mainRow) => {
                  console.log("MAIN ROW", mainRow);
                  const customizationResult = customizationResults.find(
                    (customRow) => {
                      return (
                        customRow.order_id === mainRow.id &&
                        customRow.product_id === mainRow.productid &&
                        customRow.order_details_id === mainRow.orderDetailsId
                      );
                    },
                  );
                  console.log("FOUND CUSTOMIZATION", customizationResult);
                  if (customizationResult) {
                    mainRow.customizationList =
                      customizationResult.customizationList;
                  }
                  console.log("MERGED ROW", mainRow);
                  return mainRow;
                });

                console.log(
                  "Merged Results",
                  JSON.stringify(mergedResults, null, 2),
                );
                resolve(mergedResults);
              })
              .catch((err) => {
                reject(err);
              });
          } else {
            reject(new Error(err));
          }
        },
      );
    });
  },
  mAddOrders: (data) => {
    return new Promise((resolve, reject) => {
      conn.query("INSERT INTO orders SET ? ", data, (err, result) => {
        if (!err) {
          resolve(result);
        } else {
          reject(new Error(err));
        }
      });
    });
  },
  mAddDetailOrder: (data, customizationList) => {
    return new Promise((resolve, reject) => {
      // The legacy split writer has no server quote and cannot accept a weighing.
      conn.query(`INSERT INTO orderdetail (orderid, productid, price, qty, total)
          SELECT o.id, p.id, ?, ?, ?
          FROM orders o JOIN products p ON p.shopid = o.shopid
          LEFT JOIN orderdetail d ON d.orderid = o.id AND d.weight_grams IS NOT NULL
          WHERE o.id = ? AND p.id = ? AND p.sale_unit = 'unit' AND d.id IS NULL`,
        [data.price, data.qty, data.total, data.orderid, data.productid], (err, result) => {
        if (!err && !result.affectedRows) {
          return reject(new DomainError(409, "DETAIL_CHECKOUT_REQUIRED", "Ajoutez les produits depuis la caisse."));
        }
        if (!err) {
          let insertPromises = [];
          console.log("FLAG", customizationList);
          if (customizationList) {
            customizationList.forEach((element) => {
              const orderCustomizationData = {
                order_id: data.orderid,
                order_details_id: result.insertId,
                product_id: data.productid,
                product_choice_id: element.id,
              };

              const promise = new Promise((innerResolve, innerReject) => {
                conn.query(
                  "INSERT INTO orders_customization SET ?",
                  orderCustomizationData,
                  (err, result) => {
                    if (!err) {
                      innerResolve(result);
                    } else {
                      innerReject(new Error(err));
                    }
                  },
                );
              });
              insertPromises.push(promise);
            });
          }
          Promise.all(insertPromises)
            .then((results) => {
              resolve(results);
            })
            .catch((err) => {
              reject(err);
            });
        } else {
          reject(new Error(err));
        }
      });
    });
  },
  mReduceStock: (qty, productid) => {
    return new Promise((resolve, reject) => {
      conn.query(
        `UPDATE products SET stock=stock-'${qty}' WHERE id='${productid}'`,
        (err, result) => {
          if (!err) {
            resolve(result);
          } else {
            reject(new Error(err));
          }
        },
      );
    });
  },
  mAddNewStocks: (data) => {
    return new Promise((resolve, reject) => {
      conn.query("INSERT INTO stocks SET ? ", data, (err, result) => {
        if (!err) {
          resolve(result);
        } else {
          reject(new Error(err));
        }
      });
    });
  },
  mUpdateOrders: (data, id) => withTransaction(async (connection) => {
    const order = await archiveSqlRepository.findOrderForArchive({ orderId: id, connection });
    if (!order) return { affectedRows: 0 };
    assertNotHeldCounterCheckout(order);
    await assertNoActiveTerminalPayment({ connection, shopId: order.shopid, orderId: order.id });
    if (order.counter_checkout_hold === "split" && order.payment_status === "paid") {
      throw new DomainError(409, "CASH_SPLIT_ALREADY_PAID", "Cette commande est déjà encaissée.");
    }
    if (order.stripe_terminal_payment_id != null) {
      throw new DomainError(409, "TERMINAL_PAYMENT_ALREADY_COLLECTED", "Cette commande a deja ete encaissee par TPE.");
    }
    return queryResult(connection, "UPDATE orders SET ? WHERE id = ?", [data, id]);
  }),
  mDeleteOrder: (id) => {
    return new Promise((resolve, reject) => {
      console.log("delete", id);
      conn.query(`DELETE FROM orders WHERE id = ${id}`, (err, result1) => {
        if (err) {
          reject(err);
          return;
        }
        conn.query(
          `DELETE FROM orderdetail WHERE orderid = ${id}`,
          (err, result2) => {
            if (err) {
              reject(err);
              return;
            }
            resolve([result1, result2]);
          },
        );
      });
    });
  },
  // mArchiveOrder: (id) => {
  //   return new Promise((resolve, reject) => {
  //     conn.beginTransaction((err) => {
  //       if (err) {
  //         reject(err);
  //         return;
  //       }

  //       // Récupérer les détails de la commande
  //       conn.query(`SELECT * FROM orders WHERE id = ?`, [id], (err, order) => {
  //         if (err) {
  //           conn.rollback(() => {
  //             reject(err);
  //           });
  //           return;
  //         }

  //         console.log("ORders selected", order);

  //         // Insérer la commande dans la table archives
  //         conn.query(`INSERT INTO archives SET ?`, order[0], (err, result) => {
  //           if (err) {
  //             conn.rollback(() => {
  //               console.log("Error in Archive", err);
  //               reject(err);
  //             });
  //             return;
  //           }

  //           console.log("Result", result);

  //           // Récupérer les détails de la commande
  //           conn.query(
  //             `SELECT * FROM orderdetail WHERE orderId = ?`,
  //             [id],
  //             (err, orderDetails) => {
  //               if (err) {
  //                 conn.rollback(() => {
  //                   reject(err);
  //                 });
  //                 return;
  //               }

  //               // Insérer les détails de la commande dans la table archives
  //               if (orderDetails.length > 0) {
  //                 conn.query(
  //                   `INSERT INTO archivesdetail (orderId, productid, qty, total, price) VALUES ?`,
  //                   [
  //                     orderDetails.map((detail) => [
  //                       detail.orderId,
  //                       detail.productid,
  //                       detail.qty,
  //                       detail.total,
  //                       detail.price,
  //                     ]),
  //                   ],
  //                   (err, result) => {
  //                     if (err) {
  //                       conn.rollback(() => {
  //                         reject(err);
  //                       });
  //                       return;
  //                     }
  //                   }
  //                 );
  //               }

  //               // Supprimer la commande de la table orders et orderdetail
  //               conn.query(
  //                 `DELETE FROM orders WHERE id = ?`,
  //                 [id],
  //                 (err, result) => {
  //                   if (err) {
  //                     conn.rollback(() => {
  //                       reject(err);
  //                     });
  //                     return;
  //                   }
  //                   conn.query(
  //                     `DELETE FROM orderdetail WHERE orderId = ?`,
  //                     [id],
  //                     (err, result) => {
  //                       if (err) {
  //                         conn.rollback(() => {
  //                           reject(err);
  //                         });
  //                         return;
  //                       }

  //                       // Commit la transaction
  //                       conn.commit((err) => {
  //                         if (err) {
  //                           conn.rollback(() => {
  //                             reject(err);
  //                           });
  //                         } else {
  //                           resolve(result);
  //                         }
  //                       });
  //                     }
  //                   );
  //                 }
  //               );
  //             }
  //           );
  //         });
  //       });
  //     });
  //   });
  // },
  mArchiveOrder: (id, payment_method, shopid) => {
    return new Promise((resolve, reject) => {
      const orderQuery = shopid
        ? "SELECT * FROM orders WHERE id = ? AND shopid = ? LIMIT 1"
        : "SELECT * FROM orders WHERE id = ? LIMIT 1";
      const orderParams = shopid ? [id, shopid] : [id];

      conn.query(orderQuery, orderParams, (err, orders) => {
        if (err) {
          reject(err);
          return;
        }

        if (!orders || orders.length === 0) {
          reject(new Error("Commande introuvable"));
          return;
        }

        const archivePaymentFields = buildCashRegisterArchiveFields({
          order: orders[0],
          paymentMethod: payment_method,
        });
        const orderData = { ...orders[0], ...archivePaymentFields };
        delete orderData.id;

        orderData.token = nanoid();

        conn.query(`INSERT INTO archives SET ?`, orderData, (err, result) => {
          if (err) {
            console.log("Error in Archive", err);
            reject(err);
            return;
          }

          console.log("Result archive", result);

          // id généré dans la table archives
          const archiveOrderId = result.insertId;

          conn.query(
            `SELECT * FROM orderdetail WHERE orderId = ?`,
            [id],
            (err, orderDetails) => {
              if (err) {
                reject(err);
                return;
              }

              console.log("orderDetails", orderDetails);

              const deleteOriginalData = () => {
                conn.query(
                  `DELETE FROM orderdetail WHERE orderId = ?`,
                  [id],
                  (err) => {
                    if (err) {
                      reject(err);
                      return;
                    }

                    conn.query(
                      `DELETE FROM orders WHERE id = ?`,
                      [id],
                      (err, result) => {
                        if (err) {
                          reject(err);
                          return;
                        }

                        resolve(result);
                      },
                    );
                  },
                );
              };

              if (orderDetails.length > 0) {
                conn.query(
                  `INSERT INTO archivesdetail (orderId, productid, qty, total, price) VALUES ?`,
                  [
                    orderDetails.map((detail) => [
                      archiveOrderId, // <- ici on met l'id de archives
                      detail.productid,
                      detail.qty,
                      detail.total,
                      detail.price,
                    ]),
                  ],
                  (err, result) => {
                    if (err) {
                      console.log("Error in Archive Details", err);
                      reject(err);
                      return;
                    }

                    console.log("orders detail archive", result);

                    deleteOriginalData();
                  },
                );
              } else {
                deleteOriginalData();
              }
            },
          );
        });
      });
    });
  },
  mAllArchivedOrders: (shopid, { omitNewDeliveries = false } = {}) => {
    return new Promise((resolve, reject) => {
      const { sql, params } = buildAllArchivedOrdersQuery(shopid, { omitNewDeliveries });
      conn.query(
        sql,
        params,
        (err, result) => {
          if (!err) {
            resolve(result);
          } else {
            reject(new Error(err));
          }
        },
      );
    });
  },
  mDetailArchivedOrder: (id) => {
    return new Promise((resolve, reject) => {
      conn.query(
        `SELECT *, archives.id as id FROM archives LEFT JOIN archivesdetail ON archives.id=archivesdetail.orderId LEFT JOIN products ON archivesdetail.productid=products.id WHERE archives.id='${id}' AND COALESCE(archives.hidden_from_history, 0) = 0 ORDER BY archives.created DESC`,
        (err, result) => {
          if (!err) {
            //   const customizationPromises = [];

            // result.forEach((row) => {
            //   const customizationPromise = new Promise(
            //     (subresolve, subreject) => {
            //       conn.query(
            //         `SELECT * FROM orders_customization  LEFT JOIN product_choice ON product_choice.id=orders_customization.product_choice_id WHERE order_id='${row.id}' AND product_id='${row.productid}' `,
            //         (err, result) => {
            //           if (!err) {
            //             const mappedResult = {};
            //             result.forEach((item) => {
            //               // Si l'objet result n'a pas encore été initialisé pour cette commande, faites-le maintenant
            //               if (!mappedResult.order_id) {
            //                 mappedResult.order_id = item.order_id;
            //                 mappedResult.product_id = item.product_id;
            //                 mappedResult.price = item.price;
            //                 mappedResult.customizationList = [];
            //               }

            //               // Ajoutez chaque personnalisation à la liste customList
            //               mappedResult.customizationList.push({
            //                 name: item.name,
            //                 product_choice_id: item.product_choice_id,
            //                 price: item.price,
            //               });
            //             });
            //             console.log("SUB ROW", mappedResult);
            //             subresolve(mappedResult);
            //           } else {
            //             subreject(new Error(err));
            //           }
            //         }
            //       );
            //     }
            //   );
            //   customizationPromises.push(customizationPromise);
            // });
            console.log("DEtail Order", result);
            resolve(result);
            // Promise.all(customizationPromises)
            //   .then((customizationResults) => {
            //     // Maintenant, nous parcourons le tableau de résultat principal
            //     // et ajoutons les données de personnalisation correspondantes
            //     const mergedResults = result.map((mainRow) => {
            //       const customizationResult = customizationResults.find(
            //         (customRow) => {
            //           return (
            //             customRow.order_id === mainRow.id &&
            //             customRow.product_id === mainRow.productid
            //           );
            //         }
            //       );

            //       if (customizationResult) {
            //         mainRow.customizationList =
            //           customizationResult.customizationList;
            //       }

            //       return mainRow;
            //     });

            //     console.log("Merged Results", mergedResults);
            //     resolve(mergedResults);
            //   })
            //   .catch((err) => {
            //     reject(err);
            //   });
          } else {
            reject(new Error(err));
          }
        },
      );
    });
  },
  mDetailArchivedOrderByToken: (token) => {
    return new Promise((resolve, reject) => {
      conn.query(
        `SELECT *, archives.id as id FROM archives LEFT JOIN archivesdetail ON archives.id=archivesdetail.orderId LEFT JOIN products ON archivesdetail.productid=products.id WHERE archives.token='${token}' AND COALESCE(archives.hidden_from_history, 0) = 0`,
        (err, result) => {
          if (!err) {
            console.log("DEtail Order", result);
            resolve(result);
          } else {
            reject(new Error(err));
          }
        },
      );
    });
  },

  mAllArchivedOrdersWithDetails: (shopId, from, to) => {
    return new Promise((resolve, reject) => {
      // Étape 1 : Récupérer les commandes archivées dans la plage de dates
      const query1 = `
      SELECT archives.*, CAST(archives.delivery_id AS CHAR) AS delivery_id,
        CAST(archives.customer_account_id AS CHAR) AS customer_account_id, service_points.name AS service_point_name,
        COALESCE(archives.payment_parts, settlements.payment_parts) AS payment_parts
      FROM archives 
      LEFT JOIN service_points ON service_points.id = archives.service_point_id
      LEFT JOIN cash_register_settlements settlements
        ON settlements.id = archives.cash_register_settlement_id AND settlements.shopid = archives.shopid
      WHERE archives.shopid = ? 
        AND DATE(archives.created) BETWEEN ? AND ? 
        AND COALESCE(archives.hidden_from_history, 0) = 0
      ORDER BY archives.created DESC`;

      conn.query(query1, [shopId, from, to], (err, orders) => {
        if (err) return reject(err);
        if (!orders.length) return resolve([]);

        const orderIds = orders.map((order) => order.id);

        // Étape 2 : Récupérer les détails pour ces commandes
        const query2 = `
        SELECT 
            archivesdetail.*, 
            products.*, 
            archivesdetail.id AS archiveDetailsId,
            archivesdetail.orderId, 
            archivesdetail.qty, 
            archivesdetail.price AS detailPrice, 
            archivesdetail.vat_rate AS vat_rate,
            archivesdetail.unit_price_ht AS unit_price_ht,
            archivesdetail.unit_vat AS unit_vat,
            archivesdetail.total_ht AS total_ht,
            archivesdetail.total_vat AS total_vat,
            products.price AS productPrice 
        FROM archivesdetail 
        LEFT JOIN products ON archivesdetail.productid = products.id 
        WHERE archivesdetail.orderId IN (?)`;

        conn.query(query2, [orderIds], (err, details) => {
          if (err) return reject(err);

          // Étape 3 : Organiser les détails par commande
          const detailsMap = {};
          for (const detail of details) {
            if (!detailsMap[detail.orderId]) {
              detailsMap[detail.orderId] = [];
            }
            detailsMap[detail.orderId].push(detail);
          }

          // Étape 4 : Associer les détails aux commandes
          const enrichedOrders = orders.map((order) => ({
            ...order,
            details: detailsMap[order.id] || [],
          }));

          resolve(enrichedOrders);
        });
      });
    });
  },
};

const buildAllArchivedOrdersQuery = (shopid, { omitNewDeliveries = false } = {}) => ({
  sql: `SELECT archives.*, CAST(archives.delivery_id AS CHAR) AS delivery_id,
                CAST(archives.customer_account_id AS CHAR) AS customer_account_id,
                service_points.name AS service_point_name,
                CASE WHEN archives.payment_provider IN ('stripe_terminal','mollie_terminal')
                  AND terminal_payment.status = 'succeeded'
                THEN ROUND(archives.subtotal * 100) ELSE NULL END AS stripe_terminal_amount_cents,
                CASE WHEN archives.payment_provider = 'stripe_terminal'
                  AND terminal_payment.status = 'succeeded'
                THEN terminal_payment.stripe_charge_id ELSE NULL END AS stripe_terminal_charge_id
                ,CASE WHEN archives.payment_provider IN ('stripe_terminal','mollie_terminal')
                  AND terminal_payment.status = 'succeeded'
                THEN terminal_payment.card_receipt_details ELSE NULL END AS stripe_terminal_card_receipt_details,
                terminal_payment.mollie_payment_id AS provider_payment_id, terminal_payment.mollie_terminal_id AS provider_terminal_id,
                terminal_payment.reader_label AS terminal_reader_label,
                COALESCE(
                  (SELECT original.order_id FROM stripe_terminal_payment_orders original WHERE original.shopid=archives.shopid
                     AND original.mollie_archive_id=archives.id),
                  (SELECT qr.order_id FROM mollie_qr_attempts qr WHERE qr.shop_id=archives.shopid AND qr.archive_id=archives.id)
                ) AS payment_order_id,
                settlements.table_reference AS settlement_table_reference,
                settlements.total_amount AS settlement_total_amount,
                settlements.payment_method AS settlement_payment_method,
                settlements.created_at AS settlement_created_at
         FROM archives
         LEFT JOIN service_points ON service_points.id = archives.service_point_id
         LEFT JOIN stripe_terminal_payments terminal_payment
           ON terminal_payment.id = archives.stripe_terminal_payment_id
           AND terminal_payment.shopid = archives.shopid
         LEFT JOIN cash_register_settlements AS settlements
           ON settlements.id = archives.cash_register_settlement_id
           AND settlements.shopid = archives.shopid
         WHERE archives.shopid = ?
           ${omitNewDeliveries ? "AND archives.delivery_id IS NULL AND COALESCE(archives.fulfillment_type,'') <> 'delivery'" : ""}
           AND COALESCE(archives.hidden_from_history, 0) = 0
         ORDER BY archives.archived_at DESC, archives.id DESC`,
  params: [shopid],
});

const legacyAllArchivedOrdersWithDetails = module.exports.mAllArchivedOrdersWithDetails;
const legacyAllArchivedOrders = module.exports.mAllArchivedOrders;
const legacyAllOrders = module.exports.mAllOrder;
// Preflight reads contain no address/details and never use a caller-less shop fallback.
module.exports.findLegacyReadIdentity = async ({ id, shopId, archived = false, includeLoyaltyGift = false }) => {
  const rows = await queryResult(null, `SELECT shopid, service_point_id, order_source, CAST(delivery_id AS CHAR) delivery_id,fulfillment_type
    ${!archived && includeLoyaltyGift ? ",EXISTS (SELECT 1 FROM loyalty_gift_requests g WHERE g.shopid=orders.shopid AND g.order_id=orders.id) AS has_loyalty_gift" : ""}
    FROM ${archived ? "archives" : "orders"} WHERE id=?${archived ? "" : " AND shopid=? AND (status <> 0 OR counter_checkout_hold IS NULL)"} LIMIT 1`,
    archived ? [id] : [id, shopId]);
  return rows[0] || null;
};
const withDeliveryFinancials = async (rows) => {
  const contexts = new Map();
  return Promise.all(rows.map(async row => {
    if (row.delivery_id == null) return row;
    const key = `${row.shopid}:${row.delivery_id}`;
    if (!contexts.has(key)) contexts.set(key, deliveryOrders.resolveDeliveryOrder({ shopId: row.shopid, deliveryId: row.delivery_id }));
    const resolved = await contexts.get(key);
    if (!resolved) throw new DomainError(409, "DELIVERY_ORDER_MISSING", "Delivery commercial order is unavailable");
    const { financials, deliveryStatus } = deliveryOrders.toDeliveryView(resolved);
    return { ...row, delivery_id: resolved.delivery.id, customer_account_id: resolved.delivery.customer_account_id,
      originalorderID: resolved.delivery.origin_order_id, payment_order_id: resolved.delivery.origin_order_id,
      delivery_status: deliveryStatus, financials, ...financials };
  }));
};
module.exports.findCommercialOrderById = async (orderId, shopId) => {
  const order = await deliveryOrders.resolveCommercialOrder({ orderId, shopId });
  return order ? [order] : [];
};
module.exports.collectDeliveryOrderPayment = ({ orderId, shopId, paymentMethod, discount, operatorId }) => withTransaction(async connection => {
  await queryResult(connection, "SELECT id FROM shop WHERE id=? FOR UPDATE", [shopId]);
  const order = await deliveryOrders.resolveCommercialOrder({ orderId, shopId, connection, forUpdate: true });
  if (!order || order.delivery_id == null || order.archive_id != null) throw new DomainError(404, "ORDER_NOT_FOUND", "Order unavailable");
  const context = await deliveryOrders.resolveDeliveryOrder({ shopId, deliveryId: order.delivery_id, connection, forUpdate: true });
  if (context.delivery.delivery_status === "issue") {
    throw new DomainError(409, "DELIVERY_TRANSITION_INVALID", "Resolve the delivery issue before manual settlement");
  }
  deliveryOrders.toDeliveryView(context);
  assertDeliverySettlementDiscount(order, discount);
  assertDeliveryCollectionAllowed(order);
  await assertNoPendingDeliveryTerminal({ orderId, shopId, connection });
  await recordRegisterSettlement({ current: context, operatorId, paymentMethod, connection });
  await require('./m_loyalty').buildLoyalty().settlePaidOrder({ connection, shopId: Number(shopId), orderId,
    paymentKey: `counter:${orderId}`, paidCents: toCents(order.subtotal) });
  return queryResult(connection, "UPDATE orders SET ? WHERE shopid = ? AND id = ? AND payment_status = 'unpaid'", [buildCashRegisterCollectionFields(paymentMethod), shopId, orderId]);
});
module.exports.archiveOrderInTransaction = orderArchiveModule.archiveOrderInTransaction;
module.exports.buildAllArchivedOrdersQuery = buildAllArchivedOrdersQuery;
module.exports.buildOrderArchiveModule = buildOrderArchiveModule;
module.exports.pickArchiveOrderFields = pickArchiveOrderFields;
module.exports.mArchiveOrder = orderArchiveModule.mArchiveOrder;
module.exports.mDetailArchivedOrder = async (...args) => withDeliveryFinancials(await orderArchiveModule.mDetailArchivedOrder(...args));
module.exports.mDetailArchivedOrderByToken = async (...args) => withDeliveryFinancials(await orderArchiveModule.mDetailArchivedOrderByToken(...args));
module.exports.mDetailOrder = async (...args) => withDeliveryFinancials(await orderArchiveModule.mDetailOrder(...args));
module.exports.mAllArchivedOrders = async (...args) => withDeliveryFinancials(await legacyAllArchivedOrders(...args));
module.exports.mAllOrder = async (...args) => withDeliveryFinancials(await legacyAllOrders(...args));
module.exports.mAllArchivedOrdersWithDetails = async (...args) => {
  const orders = await legacyAllArchivedOrdersWithDetails(...args);
  return withDeliveryFinancials(await Promise.all(orders.map(async (order) => ({
    ...order,
    details: await orderArchiveModule.hydrateArchivedDetails(order.details || []),
  }))));
};
