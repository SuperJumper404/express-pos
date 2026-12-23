const crypto = require("crypto");
const pool = require("../config/dbPool");
const DomainError = require("../helpers/domainError");
const { parseMoney } = require("../helpers/money");
const { canonicalLinkedChoiceConfigurations, normalizeLinkedChoiceConfigurations } = require("../helpers/linkedChoiceConfigurations");
const {
  buildCustomizationSnapshot, orderedCustomizationSnapshots, selectionLineageFields, snapshotConfiguration,
} = require("../helpers/customizationSnapshots");
const { withTransaction } = require("../helpers/withTransaction");
const { envSTRIPESTOCKRESERVATIONMINUTES } = require("../helpers/env");
const { quoteOrderItems, quoteDeliveryOrder, quoteDeliveryItems } = require("./m_orderQuote");
const { getResolvedProductConfigurations } = require("./m_customizations");
const { buildDeliveryQuotes } = require("./m_deliveryQuotes");
const { buildDeliveryOrders } = require("./m_deliveryOrders");
const { isOrderTakerAccess } = require("../helpers/staffAccess");
const { isDeliveryOperator } = require("../helpers/deliveryAuthorization");
const { adjustProductStock } = require("../helpers/productStockMutation");
const { assertNoActiveTerminalPayment } = require("../helpers/terminalOrderPayment");
const { ORDER_STATUSES } = require("../helpers/orderStatus");
const { calculateDiscount } = require("../helpers/discount");

const EDITABLE_PAYMENT_STATUSES = new Set(["unpaid", "requires_payment"]);
const assertNoWeighedDetails = (details) => {
  // This editor replaces lines from current catalog prices and cannot preserve a weighing.
  if (details.some(detail => detail.weight_grams != null)) {
    throw new DomainError(409, "WEIGHTED_ORDER_NOT_EDITABLE", "Une commande contenant une pesée ne peut pas être modifiée.");
  }
};
const isOrderEditable = (order = {}) =>
  Number(order.status) === ORDER_STATUSES.PENDING
  && EDITABLE_PAYMENT_STATUSES.has(String(order.payment_status));

const allowsPreparingAdditions = (order) =>
  Number(order.status) === ORDER_STATUSES.PREPARING
  && order.payment_status === "unpaid"
  && order.delivery_id == null && order.fulfillment_type !== "delivery"
  && [null, "", "cash", "counter"].includes(order.payment_provider ?? null)
  && !order.counter_checkout_hold && !order.payment_parts
  && !order.stripe_payment_intent_id && !order.stripe_terminal_payment_id;

const queryResult = async (connection, sql, params = []) => {
  const [result] = await (connection || pool).query(sql, params);
  return result;
};

const readReservations = ({ orderId, shopId, connection }, forUpdate = false) => queryResult(
  connection,
  `SELECT reservations.*
   FROM order_stock_reservations reservations
   JOIN orders ON orders.id = reservations.order_id
   WHERE reservations.order_id = ? AND orders.shopid = ?
   ORDER BY reservations.product_id, reservations.id${forUpdate ? " FOR UPDATE" : ""}`,
  [orderId, shopId],
);

const sqlRepository = {
  assertNoActiveTerminalPayment,
  findOrder: ({ orderId, shopId, connection }) => queryResult(
    connection,
    "SELECT orders.*, CAST(delivery_id AS CHAR) AS delivery_id, CAST(customer_account_id AS CHAR) AS customer_account_id FROM orders WHERE id = ? AND shopid = ? LIMIT 1",
    [orderId, shopId],
  ).then((rows) => rows[0] || null),

  findOrderDetails: ({ orderId, shopId, connection }) => queryResult(
    connection,
    `SELECT orderdetail.id, orderdetail.orderid, orderdetail.productid,
            orderdetail.qty, orderdetail.price, orderdetail.total, orderdetail.weight_grams
     FROM orderdetail
     JOIN orders ON orders.id = orderdetail.orderid
     WHERE orderdetail.orderid = ? AND orders.shopid = ?
     ORDER BY orderdetail.id`,
    [orderId, shopId],
  ),

  findSnapshots: ({ detailIds, shopId, connection }) => (
    detailIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT snapshots.*
       FROM orderdetail_customization_snapshots snapshots
       JOIN orderdetail ON orderdetail.id = snapshots.orderdetail_id
       JOIN orders ON orders.id = orderdetail.orderid
       WHERE snapshots.orderdetail_id IN (?) AND orders.shopid = ?
       ORDER BY snapshots.orderdetail_id, snapshots.step_position,
                snapshots.choice_position, snapshots.id`,
      [detailIds, shopId],
    )
  ),

  findLegacyCustomizations: ({ detailIds, shopId, connection }) => (
    detailIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT orders_customization.order_details_id,
              orders_customization.product_choice_id,
              product_choice.name,
              product_choice.price
       FROM orders_customization
       JOIN orderdetail ON orderdetail.id = orders_customization.order_details_id
       JOIN orders ON orders.id = orderdetail.orderid
       LEFT JOIN product_choice
         ON product_choice.id = orders_customization.product_choice_id
       WHERE orders_customization.order_details_id IN (?) AND orders.shopid = ?
       ORDER BY orders_customization.order_details_id, orders_customization.id`,
      [detailIds, shopId],
    )
  ),

  lockOrder: ({ orderId, shopId, connection }) => queryResult(
    connection,
    `SELECT orders.*, CAST(delivery_id AS CHAR) AS delivery_id, CAST(customer_account_id AS CHAR) AS customer_account_id FROM orders
     WHERE id = ? AND shopid = ?
     LIMIT 1 FOR UPDATE`,
    [orderId, shopId],
  ).then((rows) => rows[0] || null),

  findDeliveryEditor: ({ userId, shopId, connection }) => queryResult(connection,
    "SELECT id, access, module_permissions FROM users WHERE id = ? AND shopid = ? AND status = 1", [userId, shopId]).then(rows => rows[0] || null),

  lockDetails: ({ orderId, shopId, connection }) => queryResult(
    connection,
    `SELECT orderdetail.*
     FROM orderdetail
     JOIN orders ON orders.id = orderdetail.orderid
     WHERE orderdetail.orderid = ? AND orders.shopid = ?
     ORDER BY orderdetail.id
     FOR UPDATE`,
    [orderId, shopId],
  ),

  lockSnapshots: ({ detailIds, shopId, connection }) => (
    detailIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT snapshots.*
       FROM orderdetail_customization_snapshots snapshots
       JOIN orderdetail ON orderdetail.id = snapshots.orderdetail_id
       JOIN orders ON orders.id = orderdetail.orderid
       WHERE snapshots.orderdetail_id IN (?) AND orders.shopid = ?
       ORDER BY snapshots.orderdetail_id, snapshots.step_position,
                snapshots.choice_position, snapshots.id
       FOR UPDATE`,
      [detailIds, shopId],
    )
  ),

  lockLegacyCustomizations: ({ detailIds, shopId, connection }) => (
    detailIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT orders_customization.order_details_id,
              orders_customization.product_choice_id,
              product_choice.name,
              product_choice.price
       FROM orders_customization
       JOIN orderdetail ON orderdetail.id = orders_customization.order_details_id
       JOIN orders ON orders.id = orderdetail.orderid
       LEFT JOIN product_choice
         ON product_choice.id = orders_customization.product_choice_id
       WHERE orders_customization.order_details_id IN (?) AND orders.shopid = ?
       ORDER BY orders_customization.order_details_id, orders_customization.id
       FOR UPDATE`,
      [detailIds, shopId],
    )
  ),

  findReservations: readReservations,
  lockReservations: (options) => readReservations(options, true),

  lockProducts: ({ shopId, productIds, connection }) => (
    productIds.length === 0 ? Promise.resolve([]) : queryResult(
      connection,
      `SELECT id, shopid, stock, track_stock, stock_zero_behavior
       FROM products
       WHERE shopid = ? AND id IN (?)
       ORDER BY id
       FOR UPDATE`,
      [shopId, productIds],
    )
  ),

  adjustStock: ({
    shopId, productId, delta, allowShortage, connection,
  }) => adjustProductStock({
    query: (sql, params) => queryResult(connection, sql, params),
    shopId,
    productId,
    delta,
    allowShortage,
  }),

  deleteSnapshots: ({ detailIds, connection }) => (
    detailIds.length === 0 ? Promise.resolve({ affectedRows: 0 }) : queryResult(
      connection,
      "DELETE FROM orderdetail_customization_snapshots WHERE orderdetail_id IN (?)",
      [detailIds],
    )
  ),

  deleteLegacyCustomizations: ({ orderId, shopId, connection }) => queryResult(
    connection,
    `DELETE orders_customization
     FROM orders_customization
     JOIN orders ON orders.id = orders_customization.order_id
     WHERE orders_customization.order_id = ? AND orders.shopid = ?`,
    [orderId, shopId],
  ),

  deleteDetails: ({ orderId, shopId, connection }) => queryResult(
    connection,
    `DELETE orderdetail
     FROM orderdetail
     JOIN orders ON orders.id = orderdetail.orderid
     WHERE orderdetail.orderid = ? AND orders.shopid = ?`,
    [orderId, shopId],
  ),

  insertDetail: ({ detail, connection }) => queryResult(
    connection,
    "INSERT INTO orderdetail SET ?",
    [detail],
  ),

  insertSnapshot: ({ snapshot, connection }) => queryResult(
    connection,
    "INSERT INTO orderdetail_customization_snapshots SET ?",
    [snapshot],
  ),

  updateOrder: ({ orderId, shopId, changes, connection }) => queryResult(
    connection,
    "UPDATE orders SET ? WHERE id = ? AND shopid = ?",
    [changes, orderId, shopId],
  ),

  upsertReservation: ({ reservation, connection }) => queryResult(
    connection,
    `INSERT INTO order_stock_reservations SET ?
     ON DUPLICATE KEY UPDATE
       quantity = VALUES(quantity),
       status = VALUES(status),
       expires_at = VALUES(expires_at),
       updated = VALUES(updated)`,
    [reservation],
  ),

  insertMovement: ({ movement, connection }) => queryResult(
    connection,
    "INSERT INTO stocks SET ?",
    [movement],
  ),
};

const groupBy = (rows, key) => rows.reduce((groups, row) => {
  const value = row[key];
  if (!groups.has(value)) groups.set(value, []);
  groups.get(value).push(row);
  return groups;
}, new Map());

const valueForRevision = (value) => (value == null ? null : String(value));
const sortedChoiceIds = (item) => (item.selections || [])
  .map((selection) => selection.product_customization_step_choice_id)
  .map(valueForRevision)
  .sort((left, right) => String(left).localeCompare(String(right)));

const buildContentRevision = (order = {}, items = []) => {
  const canonicalContent = {
    order_id: valueForRevision(order.id),
    ...(order.delivery_id && { delivery_id: String(order.delivery_id), delivery_version: order.delivery_version }),
    is_takeaway: [true, 1, "1"].includes(order.is_takeaway),
    items: [...items]
      .sort((left, right) => Number(left.orderdetail_id || left.id)
        - Number(right.orderdetail_id || right.id))
      .map((item) => ({
        orderdetail_id: valueForRevision(item.orderdetail_id || item.id),
        product_id: valueForRevision(item.product_id || item.productid),
        quantity: valueForRevision(item.quantity == null ? item.qty : item.quantity),
        product_customization_step_choice_ids: sortedChoiceIds(item),
        ...(item.linked_choice_configurations?.length && {
          linked_choice_configurations: canonicalLinkedChoiceConfigurations(item.linked_choice_configurations),
        }),
      })),
  };
  return crypto.createHash("sha256")
    .update(JSON.stringify(canonicalContent))
    .digest("hex");
};

const snapshotSelection = (snapshot) => ({
  product_customization_step_id: snapshot.product_customization_step_id,
  product_customization_step_choice_id: snapshot.product_customization_step_choice_id,
  step_name: snapshot.step_name,
  step_position: snapshot.step_position,
  choice_type: snapshot.choice_type,
  choice_name: snapshot.choice_name,
  choice_position: snapshot.choice_position,
  unit_extra_price: parseMoney(snapshot.unit_extra_price),
  linked_product_id: snapshot.linked_product_id,
  ...selectionLineageFields(snapshot),
});

const legacySelection = (selection) => ({
  product_customization_step_id: null,
  product_customization_step_choice_id: null,
  product_choice_id: selection.product_choice_id,
  name: selection.name,
  price: parseMoney(selection.price),
});

const formatDate = (value) => value.toISOString().slice(0, 19).replace("T", " ");
const cents = (value) => Math.round(Number(value) * 100);
const isPositiveId = (value) => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return false;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0;
};
const invalidEditRequest = (field) => new DomainError(
  400,
  "ORDER_EDIT_REQUEST_INVALID",
  "Requete de modification invalide.",
  { field },
);

const normalizeOptionalBoolean = (value, field) => {
  if (value === undefined) return undefined;
  if ([true, 1, "1"].includes(value)) return true;
  if ([false, 0, "0"].includes(value)) return false;
  throw invalidEditRequest(field);
};

const normalizeEditItems = (items) => {
  if (!Array.isArray(items)) throw invalidEditRequest("items");
  return items.map((item, index) => {
    if (!item || !isPositiveId(item.productId)) {
      throw invalidEditRequest(`items.${index}.product_id`);
    }
    if (!isPositiveId(item.quantity)) throw invalidEditRequest(`items.${index}.quantity`);
    const choiceIds = item.selectedChoiceIds == null ? [] : item.selectedChoiceIds;
    if (!Array.isArray(choiceIds)
      || choiceIds.some((choiceId) => !isPositiveId(choiceId))) {
      throw invalidEditRequest(`items.${index}.selected_product_step_choice_ids`);
    }
    const linked = normalizeLinkedChoiceConfigurations(item.linkedChoiceConfigurations,
      () => invalidEditRequest(`items.${index}.linked_choice_configurations`));
    return {
      productId: Number(item.productId),
      quantity: Number(item.quantity),
      selectedChoiceIds: choiceIds.map(Number),
      ...(linked.length && { linkedChoiceConfigurations: linked }),
    };
  });
};

const validateAmendInput = (input = {}) => {
  if (!isPositiveId(input.orderId)) throw invalidEditRequest("order_id");
  if (!isPositiveId(input.shopId)) throw invalidEditRequest("shop_id");
  if (!isPositiveId(input.operatorId)) throw invalidEditRequest("operator_id");
  if (typeof input.contentRevision !== "string" || !input.contentRevision.trim()) {
    throw invalidEditRequest("content_revision");
  }
  const expectedTotal = parseMoney(input.expectedTotal);
  if (expectedTotal == null || expectedTotal < 0) throw invalidEditRequest("expected_total");
  return {
    orderId: Number(input.orderId),
    shopId: Number(input.shopId),
    operatorId: Number(input.operatorId),
    contentRevision: input.contentRevision.trim(),
    expectedTotal,
    additionsOnly: normalizeOptionalBoolean(input.additionsOnly, "additions_only") === true,
    preparingEdit: normalizeOptionalBoolean(input.preparingEdit, "preparing_edit") === true,
    isTakeaway: normalizeOptionalBoolean(input.isTakeaway, "is_takeaway"),
    items: normalizeEditItems(input.items),
    deliveryQuoteToken: input.deliveryQuoteToken,
    addressResolutionToken: input.addressResolutionToken,
    deliveryExpectedVersion: input.deliveryExpectedVersion,
    deliveryIdempotencyKey: input.deliveryIdempotencyKey,
    deliveryEditScope: input.deliveryEditScope,
    discountType: input.discountType,
    discountValue: input.discountValue,
  };
};

const storedRequirements = (details, snapshots) => {
  const requirements = new Map();
  const add = (productId, quantity) => {
    const id = Number(productId);
    requirements.set(id, (requirements.get(id) || 0) + Number(quantity));
  };
  for (const detail of details) {
    add(detail.productid, detail.qty);
    for (const snapshot of snapshots) {
      if (Number(snapshot.orderdetail_id) !== Number(detail.id)) continue;
      if (snapshot.choice_type === "linked_product" && snapshot.linked_product_id != null) {
        add(snapshot.linked_product_id, detail.qty);
      }
    }
  }
  return requirements;
};

const activeReservationRequirements = (reservations) => {
  const requirements = new Map();
  for (const reservation of reservations) {
    if (reservation.status === "released") continue;
    const productId = Number(reservation.product_id);
    const quantity = Number(reservation.quantity);
    requirements.set(productId, (requirements.get(productId) || 0) + quantity);
  }
  return requirements;
};

const requirementDeltas = (before, after) => new Map(
  [...new Set([...before.keys(), ...after.keys()])]
    .sort((left, right) => left - right)
    .map((productId) => [
      productId,
      (after.get(productId) || 0) - (before.get(productId) || 0),
    ]),
);

const revisionItems = (details, snapshots, legacyCustomizations = []) => {
  return details.map((detail) => {
    const stored = snapshots.filter((snapshot) => Number(snapshot.orderdetail_id) === Number(detail.id));
    const configuration = snapshotConfiguration(stored);
    const selections = stored.length ? configuration.selectedChoiceIds.map((id) => ({
      product_customization_step_choice_id: id,
    })) : legacyCustomizations
      .filter((selection) => Number(selection.order_details_id) === Number(detail.id))
      .map(() => ({ product_customization_step_choice_id: null }));
    return {
      ...detail,
      selections,
      ...(configuration.linkedChoiceConfigurations.length && {
        linked_choice_configurations: configuration.linkedChoiceConfigurations,
      }),
    };
  });
};

const storedAddressQuoteItems = (details, snapshots) => {
  const snapshotsByDetail = groupBy(snapshots, "orderdetail_id");
  const storedFlatLinkedLines = new Set();
  const items = details.map((detail, index) => {
    const stored = snapshotsByDetail.get(detail.id) || [];
    const { selectedChoiceIds, linkedChoiceConfigurations } = snapshotConfiguration(stored);
    // Address-only changes can retain linked choices bought before child configuration was required.
    if (stored.some((snapshot) => snapshot.choice_type === "linked_product")
      && stored.every((snapshot) => snapshot.selection_path == null)) storedFlatLinkedLines.add(index);
    return {
      productId: Number(detail.productid),
      quantity: Number(detail.qty),
      selectedChoiceIds,
      ...(linkedChoiceConfigurations.length && { linkedChoiceConfigurations }),
    };
  });
  return { items, ...(storedFlatLinkedLines.size && { storedFlatLinkedLines }) };
};

const RECONFIGURATION_ERROR_CODES = new Set([
  "CUSTOMIZATION_CHOICE_NOT_ALLOWED",
  "CUSTOMIZATION_STEP_UNAVAILABLE",
  "CUSTOMIZATION_MIN_NOT_MET",
  "CUSTOMIZATION_MAX_EXCEEDED",
]);

const reconfigurationError = (error) => new DomainError(
  422,
  "ORDER_RECONFIGURATION_REQUIRED",
  "La personnalisation de la commande doit etre reconfiguree.",
  Object.keys(error).reduce((context, key) => {
    if (!["status", "code"].includes(key)) context[key] = error[key];
    return context;
  }, {}),
);

const buildOrderEditingModule = ({
  repository = sqlRepository,
  withTransaction: runInTransaction = withTransaction,
  quoteOrderItems: quoteItems = quoteOrderItems,
  getResolvedProductConfigurations: loadConfigurations = getResolvedProductConfigurations,
  now = () => new Date(),
  reservationTtlMinutes = envSTRIPESTOCKRESERVATIONMINUTES,
  deliveryQuotes = buildDeliveryQuotes(),
  deliveryOrders = buildDeliveryOrders({ clock: now }),
} = {}) => {
  const requireDeliveryEditor = async ({ shopId, operatorId, connection, addressOnly }) => {
    const account = await repository.findDeliveryEditor({ userId: operatorId, shopId, connection });
    const actor = account && { subject: "staff", shopId, ...account };
    if (!actor || !isOrderTakerAccess(actor.access) || (addressOnly && !isDeliveryOperator(actor))) {
      throw new DomainError(403, "DELIVERY_FORBIDDEN", "La modification de cette livraison n’est pas autorisée.");
    }
    return actor;
  };

  const quoteDeliveryAddress = ({ shopId, deliveryId, operatorId, addressResolutionToken }) => (
    runInTransaction(async (connection) => {
      await requireDeliveryEditor({ shopId, operatorId, connection, addressOnly: true });
      const current = await deliveryOrders.resolveDeliveryOrder({ shopId, deliveryId, connection });
      if (!current) throw new DomainError(404, "DELIVERY_NOT_FOUND", "Delivery not found");
      deliveryOrders.assertEditable(current);
      const { order } = current;
      if (current.orderKind === "archive" || order.payment_status !== "unpaid" || order.payment_provider) {
        throw new DomainError(409, "DELIVERY_EDIT_NOT_ALLOWED", "La livraison doit être à encaisser pour être modifiée.");
      }
      const orderId = order.id;
      const details = await repository.findOrderDetails({ orderId, shopId, connection });
      const detailIds = details.map((detail) => detail.id);
      const snapshots = await repository.findSnapshots({ detailIds, shopId, connection });
      const reservations = await repository.findReservations({ orderId, shopId, connection });
      return deliveryQuotes.createQuote({
        shopId, ...storedAddressQuoteItems(details, snapshots), addressResolutionToken, connection,
        discount: { type: order.discount_type || "none", value: Number(order.discount_value || 0) },
        stockCredit: activeReservationRequirements(reservations),
      });
    })
  );

  const getEditableOrder = async ({ orderId, shopId, connection, allowPreparingAdditions = false }) => {
    const order = await repository.findOrder({ orderId, shopId, connection });
    if (!order) return null;
    const additionsOnly = allowPreparingAdditions && allowsPreparingAdditions(order);
    if (order.delivery_id) {
      const resolved = await deliveryOrders.resolveDeliveryOrder({ shopId, deliveryId: order.delivery_id, connection });
      deliveryOrders.assertEditable(resolved);
      order.delivery_version = resolved.delivery.version;
      order.delivery_fee_cents = resolved.delivery.charge.feeCents;
    } else if (!additionsOnly && !isOrderEditable(order)) {
      throw new DomainError(
        422,
        "ORDER_NOT_EDITABLE",
        "Cette commande ne peut pas etre modifiee.",
      );
    }

    const details = await repository.findOrderDetails({ orderId, shopId, connection });
    assertNoWeighedDetails(details);
    const detailIds = details.map((detail) => detail.id);
    const snapshots = await repository.findSnapshots({ detailIds, shopId, connection });
    const snapshotsByDetail = groupBy(snapshots, "orderdetail_id");
    const legacyDetailIds = detailIds.filter((detailId) => !snapshotsByDetail.has(detailId));
    const legacyCustomizations = await repository.findLegacyCustomizations({
      detailIds: legacyDetailIds,
      shopId,
      connection,
    });
    const legacyByDetail = groupBy(legacyCustomizations, "order_details_id");
    const linkedDetailIds = new Set(snapshots
      .filter((snapshot) => snapshot.choice_type === "linked_product")
      .map((snapshot) => snapshot.orderdetail_id));
    const productIds = [...new Set(details.filter((detail) => linkedDetailIds.has(detail.id))
      .map((detail) => detail.productid))];
    let orderConfigurations = new Map();
    if (productIds.length && repository.findReservations) {
      const reservations = await repository.findReservations({ orderId, shopId, connection });
      const stockCredit = activeReservationRequirements(reservations);
      if (stockCredit.size) {
        orderConfigurations = await loadConfigurations({ shopId, productIds, connection, stockCredit });
      }
    }
    const items = details.map((detail) => {
      const historicalCustomizations = snapshotsByDetail.has(detail.id)
        ? orderedCustomizationSnapshots(snapshotsByDetail.get(detail.id)).map(snapshotSelection)
        : (legacyByDetail.get(detail.id) || []).map(legacySelection);
      const configuration = snapshotConfiguration(historicalCustomizations);
      const steps = orderConfigurations.get(detail.productid) || [];
      return {
        orderdetail_id: detail.id,
        product_id: detail.productid,
        quantity: Number(detail.qty),
        unit_price: parseMoney(detail.price),
        total: parseMoney(detail.total),
        selections: configuration.selectedChoiceIds.map((id) => ({
          product_customization_step_choice_id: id,
        })),
        historical_customizations: historicalCustomizations,
        ...(configuration.linkedChoiceConfigurations.length && {
          linked_choice_configurations: configuration.linkedChoiceConfigurations,
        }),
        ...(steps.some((step) => step.allow_repeated_choices
          || step.choices?.some((choice) => choice.linked_product_customization_steps?.length)) && { customization_steps: steps }),
        requires_reconfiguration: historicalCustomizations.some(
          (selection) => selection.product_customization_step_choice_id == null,
        ),
      };
    });

    return {
      order: {
        ...order,
        is_takeaway: [true, 1, "1"].includes(order.is_takeaway),
      },
      items,
      content_revision: buildContentRevision(order, items),
      ...(additionsOnly && { additions_only: true, preparing_edit: true }),
    };
  };

  const amendOrder = (input) => {
    const amendment = validateAmendInput(input);
    return runInTransaction(async (connection) => {
      if (repository === sqlRepository) {
        await queryResult(connection, 'SELECT id FROM shop WHERE id=? FOR UPDATE', [amendment.shopId]);
        const reserved = await queryResult(connection, "SELECT order_id FROM loyalty_orders WHERE shopid=? AND order_id=? AND status='reserved' FOR UPDATE", [amendment.shopId, amendment.orderId]);
        if (reserved.length) throw new DomainError(409, 'LOYALTY_ORDER_RESERVED', 'Libérez la récompense fidélité avant de modifier la commande.');
      }
      const order = await repository.lockOrder({
        orderId: amendment.orderId,
        shopId: amendment.shopId,
        connection,
      });
      const itemsOnly = amendment.deliveryEditScope === "items";
      const addressOnly = amendment.deliveryEditScope === "address";
      const deliveryEditorOptions = {
        shopId: amendment.shopId, operatorId: amendment.operatorId, connection, addressOnly,
      };
      if (!order) {
        if (typeof amendment.deliveryIdempotencyKey === "string") {
          await requireDeliveryEditor(deliveryEditorOptions);
          const requestHash = crypto.createHash("sha256").update(JSON.stringify(amendment)).digest("hex");
          const replay = await deliveryOrders.findEditReplay({ shopId: amendment.shopId, idempotencyKey: amendment.deliveryIdempotencyKey, requestHash, connection });
          if (replay) return replay;
        }
        throw new DomainError(404, "ORDER_NOT_FOUND", "Commande introuvable.");
      }
      if (repository.assertNoActiveTerminalPayment) {
        await repository.assertNoActiveTerminalPayment({ connection, shopId: amendment.shopId, orderId: order.id });
      }
      const { additionsOnly, preparingEdit } = amendment;
      const editingDuringPreparation = additionsOnly || preparingEdit;
      if (editingDuringPreparation) {
        if (input.allowPreparingAdditions !== true || !allowsPreparingAdditions(order)) {
          throw new DomainError(422, "ORDER_NOT_EDITABLE", "Cette commande en préparation doit être à encaisser pour être modifiée.");
        }
        if (!amendment.items.length || amendment.deliveryEditScope) throw invalidEditRequest("items");
        if (additionsOnly && preparingEdit) throw invalidEditRequest("preparing_edit");
      }
      let deliveryContext;
      let deliveryCheckout;
      if (amendment.deliveryEditScope && !order.delivery_id) throw invalidEditRequest("delivery_edit_scope");
      if (order.delivery_id) {
        deliveryContext = await deliveryOrders.resolveDeliveryOrder({ shopId: amendment.shopId, deliveryId: order.delivery_id, connection, forUpdate: true });
        order.delivery_version = deliveryContext.delivery.version;
        const actor = await requireDeliveryEditor(deliveryEditorOptions);
        const requestHash = crypto.createHash("sha256").update(JSON.stringify(amendment)).digest("hex");
        if (typeof amendment.deliveryIdempotencyKey === "string") {
          const replay = await deliveryOrders.findEditReplay({ shopId: amendment.shopId, idempotencyKey: amendment.deliveryIdempotencyKey, requestHash, connection });
          if (replay) return replay;
        }
        deliveryOrders.assertEditable(deliveryContext);
        if (amendment.deliveryEditScope && (order.payment_status !== "unpaid" || order.payment_provider)) {
          throw new DomainError(409, "DELIVERY_EDIT_NOT_ALLOWED", "La livraison doit être à encaisser pour être modifiée.");
        }
        if ((order.payment_provider === "stripe" && typeof input.prepareStripeReplacement !== "function")
          || (order.payment_status === "requires_payment" && order.payment_provider !== "stripe")) {
          throw new DomainError(409, "DELIVERY_EDIT_NOT_ALLOWED", "Engaged payment must be settled before delivery repricing");
        }
        if (!amendment.items.length) throw new DomainError(409, "DELIVERY_EDIT_NOT_ALLOWED", "Delivery cancellation requires its explicit workflow");
        if ((!itemsOnly && (typeof amendment.deliveryQuoteToken !== "string" || typeof amendment.addressResolutionToken !== "string"))
          || !Number.isInteger(amendment.deliveryExpectedVersion) || amendment.deliveryExpectedVersion < 1
          || typeof amendment.deliveryIdempotencyKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(amendment.deliveryIdempotencyKey)) {
          throw new DomainError(409, "DELIVERY_QUOTE_CHANGED", "An explicit quote and revision must be confirmed");
        }
        if (deliveryContext.delivery.version !== amendment.deliveryExpectedVersion) throw new DomainError(409, "DELIVERY_VERSION_CONFLICT", "Delivery changed");
        deliveryCheckout = {
          ...amendment, actorId: amendment.operatorId, sessionSubject: "staff", requestHash,
          actor,
          discountType: amendment.deliveryEditScope || amendment.discountType === undefined ? order.discount_type || "none" : amendment.discountType,
          discountValue: amendment.deliveryEditScope || amendment.discountValue === undefined ? Number(order.discount_value || 0) : amendment.discountValue,
        };
      } else if (!editingDuringPreparation && !isOrderEditable(order)) {
        throw new DomainError(
          422,
          "ORDER_NOT_EDITABLE",
          "Cette commande ne peut pas etre modifiee.",
          { order_status: order.status, payment_status: order.payment_status },
        );
      }

      const details = await repository.lockDetails({
        orderId: order.id,
        shopId: amendment.shopId,
        connection,
      });
      assertNoWeighedDetails(details);
      const detailIds = details.map((detail) => Number(detail.id));
      const reservations = await repository.lockReservations({
        orderId: order.id,
        shopId: amendment.shopId,
        connection,
      });
      const snapshots = await repository.lockSnapshots({
        detailIds,
        shopId: amendment.shopId,
        connection,
      });
      const snapshotDetailIds = new Set(
        snapshots.map((snapshot) => Number(snapshot.orderdetail_id)),
      );
      const legacyCustomizations = await repository.lockLegacyCustomizations({
        detailIds: detailIds.filter((detailId) => !snapshotDetailIds.has(detailId)),
        shopId: amendment.shopId,
        connection,
      });

      const currentItems = revisionItems(details, snapshots, legacyCustomizations);
      const currentRevision = buildContentRevision(order, currentItems);
      if (currentRevision !== amendment.contentRevision) {
        throw new DomainError(
          409,
          "ORDER_EDIT_CONFLICT",
          "La commande a ete modifiee depuis son chargement.",
          { content_revision: currentRevision },
        );
      }

      let storedFlatLinkedLines;
      if (addressOnly || preparingEdit) {
        const canonical = items => JSON.stringify(items.map(item => JSON.stringify(item)).sort());
        const stored = currentItems.map(item => [String(item.productid), String(item.qty), sortedChoiceIds(item),
          canonicalLinkedChoiceConfigurations(item.linked_choice_configurations)]);
        const submitted = amendment.items.map(item => [String(item.productId), String(item.quantity),
          item.selectedChoiceIds.map(String).sort((a, b) => a.localeCompare(b)),
          canonicalLinkedChoiceConfigurations(item.linkedChoiceConfigurations)]);
        const sameItems = canonical(stored) === canonical(submitted);
        if (preparingEdit && sameItems) {
          return {
            order_id: Number(order.id), total: parseMoney(order.subtotal), canceled: false,
            content_revision: currentRevision,
          };
        }
        if (addressOnly && !sameItems) {
          throw new DomainError(409, "DELIVERY_EDIT_CONTENT_CHANGED", "Rechargez la livraison. Les articles se modifient dans Commandes.");
        }
      }
      if (addressOnly) {
        const addressItems = storedAddressQuoteItems(details, snapshots);
        deliveryCheckout.items = addressItems.items;
        storedFlatLinkedLines = addressItems.storedFlatLinkedLines;
      }

      const stockCredit = activeReservationRequirements(reservations);
      const before = reservations.length ? stockCredit : storedRequirements(details, snapshots);
      let quote = {
        resolvedItems: [],
        total: 0,
        serverQuote: { total: 0, items: [] },
        requirements: new Map(),
      };
      const nextIsTakeaway = deliveryContext ? true : editingDuringPreparation || amendment.isTakeaway === undefined
        ? [true, 1, "1"].includes(order.is_takeaway)
        : amendment.isTakeaway;
      if (amendment.items.length) {
        try {
          if (deliveryContext) {
            const options = { checkout: deliveryCheckout, connection, quoteItems, stockCredit };
            quote = itemsOnly
              ? await quoteDeliveryItems({ ...options, feeCents: deliveryContext.delivery.charge.feeCents })
              : await quoteDeliveryOrder({ ...options, deliveryQuotes, storedFlatLinkedLines });
          } else {
            quote = await quoteItems({
              shopId: amendment.shopId,
              items: amendment.items,
              isTakeaway: nextIsTakeaway,
              connection,
              ...(additionsOnly ? {} : { stockCredit }),
            });
          }
        } catch (error) {
          if (error instanceof DomainError && RECONFIGURATION_ERROR_CODES.has(error.code)) {
            throw reconfigurationError(error);
          }
          throw error;
        }
      }
      if (cents(quote.total) !== cents(amendment.expectedTotal)) {
        throw new DomainError(
          409,
          "ORDER_REPRICE_REQUIRED",
          "Le prix de la commande a change.",
          { server_quote: quote.serverQuote },
        );
      }

      if (addressOnly) {
        if (quote.deliveryQuote.itemsTotalCents !== cents(order.subtotal_before_discount) ||
            cents(quote.discount.amount) !== cents(order.discount_amount || 0)) {
          throw new DomainError(409, "DELIVERY_EDIT_CONTENT_CHANGED", "Les prix des articles ont changé. Enregistrez d’abord la commande avec ses prix à jour.");
        }
        const orderUpdate = await repository.updateOrder({ orderId: order.id, shopId: amendment.shopId, changes: { subtotal: quote.total }, connection });
        if (!orderUpdate.affectedRows) throw new DomainError(409, "ORDER_EDIT_CONFLICT", "La commande a changé.");
        return deliveryOrders.reviseDeliveryForOrder({
          checkout: deliveryCheckout, previous: deliveryContext, quote: quote.deliveryQuote, connection,
          result: { order_id: Number(order.id), total: quote.total, canceled: false,
            content_revision: buildContentRevision({ ...order, delivery_version: order.delivery_version + 1 }, currentItems) },
        });
      }

      const deltas = additionsOnly ? quote.requirements : requirementDeltas(before, quote.requirements);
      const canceled = amendment.items.length === 0;
      const productIds = [...new Set([
        ...deltas.keys(),
        ...(!additionsOnly ? reservations.map((reservation) => Number(reservation.product_id)) : []),
      ])].sort((left, right) => left - right);
      const products = await repository.lockProducts({
        shopId: amendment.shopId,
        productIds,
        connection,
      });
      const shortages = [];
      for (const [productId, delta] of deltas) {
        const product = products.find((row) => Number(row.id) === productId);
        const available = product ? Number(product.stock) : 0;
        if (!product || (
          delta > 0
          && product.stock_zero_behavior !== "warn"
          && available < delta
        )) {
          shortages.push({
            product_id: productId,
            requested: Math.max(delta, 0),
            available,
          });
        }
      }
      if (shortages.length) {
        throw new DomainError(409, "INSUFFICIENT_STOCK", "Stock insuffisant.", { shortages });
      }

      if (input.prepareStripeReplacement && order.payment_provider === "stripe") {
        await input.prepareStripeReplacement({ order, connection });
      }

      for (const [productId, delta] of deltas) {
        if (delta === 0) continue;
        if (canceled && delta < 0) continue;
        const product = products.find((row) => Number(row.id) === productId);
        const result = await repository.adjustStock({
          shopId: amendment.shopId,
          productId,
          delta: -delta,
          allowShortage: product && product.stock_zero_behavior === "warn",
          connection,
        });
        if (!result.affectedRows) {
          const product = products.find((row) => Number(row.id) === productId);
          throw new DomainError(409, "INSUFFICIENT_STOCK", "Stock insuffisant.", {
            shortages: [{
              product_id: productId,
              requested: Math.max(delta, 0),
              available: product ? Number(product.stock) : 0,
            }],
          });
        }
      }

      const timestampDate = now();
      const timestamp = formatDate(timestampDate);
      if (!additionsOnly) {
        await repository.deleteSnapshots({ detailIds, connection });
        await repository.deleteLegacyCustomizations({
          orderId: order.id,
          shopId: amendment.shopId,
          connection,
        });
        await repository.deleteDetails({
          orderId: order.id,
          shopId: amendment.shopId,
          connection,
        });
      }

      const insertedDetails = [];
      const insertedSnapshots = [];
      for (const item of quote.resolvedItems) {
        const detail = {
          orderid: order.id,
          productid: item.productId,
          price: item.unitPrice,
          qty: item.quantity,
          total: item.lineTotal,
          vat_rate: item.vatRate,
          unit_price_ht: item.unitPriceHt,
          unit_vat: item.unitVat,
          total_ht: item.totalHt,
          total_vat: item.totalVat,
        };
        const detailResult = await repository.insertDetail({ detail, connection });
        insertedDetails.push({ id: detailResult.insertId, ...detail });
        for (const selectedChoice of item.selectedChoices) {
          const snapshot = buildCustomizationSnapshot({ detailId: detailResult.insertId, item, selection: selectedChoice, timestamp });
          const snapshotResult = await repository.insertSnapshot({ snapshot, connection });
          insertedSnapshots.push({ id: snapshotResult.insertId, ...snapshot });
        }
      }

      const preparationDiscount = preparingEdit && calculateDiscount({
        subtotal: quote.total, type: order.discount_type, value: order.discount_value,
      });
      const orderChanges = additionsOnly ? {
        subtotal: (cents(order.subtotal) + cents(quote.total)) / 100,
        subtotal_before_discount: (cents(order.subtotal_before_discount ?? order.subtotal) + cents(quote.total)) / 100,
        content_modified_at: timestamp,
      } : preparingEdit ? {
        subtotal: preparationDiscount.total,
        subtotal_before_discount: quote.total,
        discount_amount: preparationDiscount.amount,
        content_modified_at: timestamp,
      } : {
        subtotal: quote.total,
        subtotal_before_discount: deliveryContext ? quote.deliveryQuote.itemsTotalCents / 100 : quote.total,
        discount_type: deliveryContext ? quote.discount.type : "none",
        discount_value: deliveryContext ? quote.discount.value : 0,
        discount_amount: deliveryContext ? quote.discount.amount : 0,
        finished: timestamp,
        is_takeaway: nextIsTakeaway ? 1 : 0,
        ...(canceled && { status: 4 }),
      };
      const orderUpdate = await repository.updateOrder({
        orderId: order.id,
        shopId: amendment.shopId,
        changes: orderChanges,
        connection,
      });
      if (!orderUpdate.affectedRows) {
        throw new DomainError(409, "ORDER_EDIT_CONFLICT", "La commande a change.");
      }

      const reservationStatus = canceled
        ? "released"
        : order.payment_provider === "stripe" ? "reserved" : "committed";
      const expiresAt = reservationStatus === "reserved"
        ? formatDate(new Date(timestampDate.valueOf() + reservationTtlMinutes * 60 * 1000))
        : null;
      for (const productId of productIds) {
        await repository.upsertReservation({
          reservation: {
            order_id: order.id,
            product_id: productId,
            quantity: (additionsOnly ? before.get(productId) || 0 : 0) + (quote.requirements.get(productId) || 0),
            status: reservationStatus,
            expires_at: expiresAt,
            created: timestamp,
            updated: timestamp,
          },
          connection,
        });
        const delta = deltas.get(productId) || 0;
        if (!canceled && order.payment_provider !== "stripe" && delta !== 0) {
          await repository.insertMovement({
            movement: {
              productid: productId,
              category: delta > 0 ? "1" : "2",
              qty: Math.abs(delta),
              operator: amendment.operatorId,
              remark: `${canceled ? "Annulation" : "Modification"} commande #${order.ordernumber}`,
              created: timestamp,
              updated: timestamp,
            },
            connection,
          });
        }
      }

      const result = {
        order_id: Number(order.id),
        total: orderChanges.subtotal,
        canceled,
        content_revision: buildContentRevision(
          { ...order, ...orderChanges, ...(deliveryContext && { delivery_version: order.delivery_version + 1 }) },
          [...(additionsOnly ? currentItems : []), ...revisionItems(insertedDetails, insertedSnapshots)],
        ),
      };
      if (deliveryContext) return deliveryOrders.reviseDeliveryForOrder({
        checkout: deliveryCheckout, previous: deliveryContext, quote: quote.deliveryQuote, result, connection,
      });
      return result;
    });
  };

  return { amendOrder, getEditableOrder, quoteDeliveryAddress };
};

const orderEditingModule = buildOrderEditingModule();

module.exports = {
  buildContentRevision,
  buildOrderEditingModule,
  amendOrder: orderEditingModule.amendOrder,
  getEditableOrder: orderEditingModule.getEditableOrder,
  quoteDeliveryAddress: orderEditingModule.quoteDeliveryAddress,
  isOrderEditable,
  activeReservationRequirements,
  normalizeEditItems,
  requirementDeltas,
  storedRequirements,
};
