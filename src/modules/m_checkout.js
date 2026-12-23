const crypto = require("crypto");
const pool = require("../config/dbPool");
const DomainError = require("../helpers/domainError");
const { parseMoney } = require("../helpers/money");
const { readWeight, weightForbidden, weightSnapshot } = require("../helpers/weightedProducts");
const { custom } = require("../helpers/response");
const { withTransaction } = require("../helpers/withTransaction");
const { validateConfiguredItem } = require("../helpers/customizationRules");
const { normalizeLinkedChoiceConfigurations } = require("../helpers/linkedChoiceConfigurations");
const { buildCustomizationSnapshot } = require("../helpers/customizationSnapshots");
const { buildStockRequirements } = require("../helpers/stockRequirements");
const { isStockTrackedProduct } = require("../helpers/stockInventory");
const { adjustProductStock } = require("../helpers/productStockMutation");
const { isOrderTakerAccess } = require("../helpers/staffAccess");
const { nextReservationStatus } = require("../helpers/reservationLifecycle");
const { envSTRIPESTOCKRESERVATIONMINUTES } = require("../helpers/env");
const {
  getResolvedProductConfigurations,
} = require("./m_customizations");
const { buildOrderQuoteModule, quoteDeliveryOrder } = require("./m_orderQuote");
const { buildDeliveryQuotes } = require("./m_deliveryQuotes");
const { buildDeliveryOrders } = require("./m_deliveryOrders");
const { hashTrackingToken } = require("../helpers/deliveryTrackingToken");
const { calculateDiscount } = require("../helpers/discount");
const { LOYALTY_PAYMENT_METHOD, normalizePaymentMethod } = require("../helpers/paymentMethod");
const { parseModulePermissions } = require("../helpers/staffPermissions");
const {
  assertCheckoutPaymentAuthority, counterPaymentForbidden, getCounterCheckoutHold, isCheckoutCashier,
} = require("../helpers/checkoutPaymentAuthority");
const { registerMethod, recordRegisterSettlement } = require("./m_deliveryRegisterPayments");
const { findQrCheckout, qrCheckoutView, recordQrCheckout } = require("./m_qrCheckoutRecovery");

const RESERVATION_TTL_MS = envSTRIPESTOCKRESERVATIONMINUTES * 60 * 1000;

const formatDate = (value) => value.toISOString().slice(0, 19).replace("T", " ");
const cents = (value) => Math.round(Number(value) * 100);
const isPositiveId = (value) => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return false;
  const number = Number(value.trim());
  return Number.isSafeInteger(number) && number > 0;
};
const uniqueSortedIds = (values) => [...new Set(values.map(Number))].sort((a, b) => a - b);
const recoveryProof = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const proofHash = value => recoveryProof(value) ? value.slice(7) : hashTrackingToken(value);

const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.keys(value).sort().reduce((result, key) => {
      if (value[key] !== undefined) result[key] = stableValue(value[key]);
      return result;
    }, {});
  }
  return value;
};

const canonicalPayload = (input) => {
  const items = (input.items || []).map((item) => {
    const linked = normalizeLinkedChoiceConfigurations(item.linkedChoiceConfigurations);
    return {
      product_id: Number(item.productId),
      quantity: Number(item.quantity),
      ...(item.weightGrams !== undefined && { weight_grams: item.weightGrams }),
      selected_choice_ids: (item.selectedChoiceIds || []).map(Number).sort((a, b) => a - b),
      ...(linked.length && { linked_choice_configurations: linked }),
    };
  }).sort((left, right) => (
    left.product_id - right.product_id
    || left.quantity - right.quantity
    || (left.weight_grams || 0) - (right.weight_grams || 0)
    || JSON.stringify(left.selected_choice_ids).localeCompare(JSON.stringify(right.selected_choice_ids))
    || JSON.stringify(left.linked_choice_configurations || []).localeCompare(JSON.stringify(right.linked_choice_configurations || []))
  ));
  const customer = input.customer || {};
  return stableValue({
    service_point_id: input.servicePointId == null ? null : Number(input.servicePointId),
    order_source: input.orderSource || "pos",
    customer: {
      id: Number(customer.id),
      name: typeof customer.name === "string" ? customer.name.trim() : customer.name,
      phone: customer.phone == null ? null : String(customer.phone).trim(),
      remark: customer.remark == null ? null : String(customer.remark).trim(),
    },
    expected_total: parseMoney(input.expectedTotal),
    discount_type: input.discountType || "none",
    discount_value: input.fulfillmentType === "delivery" ? input.discountValue : parseMoney(input.discountValue) || 0,
    is_takeaway: input.isTakeaway === true,
    ...(input.requestedReadyTime && { requested_ready_time: input.requestedReadyTime }),
    items,
    payment_mode: typeof input.paymentMode === "string"
      ? input.paymentMode.trim().toLowerCase()
      : input.paymentMode,
    ...(getCounterCheckoutHold(input.paymentMode) && { actor_id: input.actorId }),
    ...(input.verifiedCustomer && { customer_account_id: input.verifiedCustomer.customerId }),
    ...(input.loyaltyGiftRewardId && { loyalty_gift_reward_id: input.loyaltyGiftRewardId }),
    ...(input.loyaltyRewardId && { loyalty_reward_id: input.loyaltyRewardId, loyalty_confirmed: input.loyaltyConfirmed }),
    ...(input.loyaltyMemberId && { loyalty_member_id: input.loyaltyMemberId }),
    ...((input.loyaltyRewardId || input.loyaltyMemberId) && {
      loyalty_expected_discount_cents: input.loyaltyExpectedDiscountCents,
      loyalty_expected_points_cost: input.loyaltyExpectedPointsCost, loyalty_program_version: input.loyaltyProgramVersion }),
    ...(input.fulfillmentType === "delivery" && {
      fulfillment_type: "delivery",
      actor_id: input.actorId,
      session_subject: input.sessionSubject,
      delivery_quote_hash: proofHash(input.deliveryQuoteToken),
      address_resolution_hash: proofHash(input.addressResolutionToken),
      confirmation_secret_hash: hashTrackingToken(input.deliveryConfirmationSecret),
      ...(input.deliveryDetails && Object.keys(input.deliveryDetails).length && { delivery_address_details: input.deliveryDetails }),
    }),
  });
};

const canonicalPayloadHash = (input) => crypto
  .createHash("sha256")
  .update(JSON.stringify(canonicalPayload(input)))
  .digest("hex");

const COUNTER_PAY_BEFORE_PREFIX = "counter_pay_before:";

const resolveCheckoutPaymentState = (paymentMode) => {
  const normalizedPaymentMode = typeof paymentMode === "string"
    ? paymentMode.trim()
    : "";
  const comparablePaymentMode = normalizedPaymentMode.toLowerCase();
  if (comparablePaymentMode === 'loyalty_zero_total') return { payment: LOYALTY_PAYMENT_METHOD, payment_status: 'paid', payment_provider: 'loyalty' };

  if (comparablePaymentMode === "mollie") {
    return { payment: "Mollie", payment_status: "requires_payment", payment_provider: "mollie" };
  }

  if (comparablePaymentMode === "stripe") {
    return {
      payment: "Stripe",
      payment_status: "requires_payment",
      payment_provider: "stripe",
    };
  }

  if (["stripe_terminal_kiosk", "mollie_terminal_kiosk"].includes(comparablePaymentMode)) {
    const mollie = comparablePaymentMode === "mollie_terminal_kiosk";
    return {
      payment: mollie ? "Carte bancaire - TPE Mollie" : "Carte bancaire - TPE Stripe",
      payment_status: "requires_payment",
      payment_provider: mollie ? "mollie_terminal" : "stripe_terminal",
    };
  }

  const hold = getCounterCheckoutHold(comparablePaymentMode);
  if (hold) {
    return {
      payment: hold === "split" ? "Mixte" : "Carte bancaire",
      payment_status: "unpaid",
      payment_provider: "counter",
    };
  }

  if (comparablePaymentMode.startsWith(COUNTER_PAY_BEFORE_PREFIX)) {
    const method = normalizedPaymentMode.slice(COUNTER_PAY_BEFORE_PREFIX.length).trim();
    return {
      payment: normalizePaymentMethod(method || "Carte bancaire"),
      payment_status: "paid",
      payment_provider: "counter",
    };
  }

  return {
    payment: normalizePaymentMethod(comparablePaymentMode),
    payment_status: "unpaid",
    payment_provider: null,
  };
};

const invalidRequest = (field) => new DomainError(
  400,
  "CHECKOUT_REQUEST_INVALID",
  "Invalid checkout request",
  { field },
);

const loyaltyForbidden = () => new DomainError(403, 'LOYALTY_FORBIDDEN', 'Loyalty checkout access denied');
const loyaltyRequote = () => new DomainError(409, 'LOYALTY_REQUOTE_REQUIRED', 'Confirm updated loyalty reward');
const loyaltyUnavailable = () => new DomainError(503, 'LOYALTY_UNAVAILABLE', 'Loyalty unavailable');
const giftRequestRequired = () => new DomainError(409, 'LOYALTY_GIFT_REQUEST_REQUIRED', 'Choisissez un cadeau fidélité distinct de la commande.');

const checkoutCustomerContext = req => {
  const phone = req.loyaltyCustomerContext;
  if (phone && phone.shopId === Number(req.shopid) && req.sessionSubject === 'service_point' && req.orderSource === 'table_qr') {
    return { shopId: phone.shopId, customerId: phone.customerId, loyaltyPhone: true, loyaltyPhoneMemberId: phone.memberId };
  }
  const session = req.customerSession;
  return session && session.subject === "customer" && session.shopId === req.shopid
    ? { shopId: session.shopId, customerId: session.customerId } : undefined;
};

const normalizeDeliveryDetails = value => {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !["complement", "instructions"].includes(key))) throw invalidRequest("delivery_address_details");
  const result = {};
  for (const key of Object.keys(value)) {
    if (typeof value[key] !== "string" || value[key].length > (key === "instructions" ? 500 : 200)
      || /[\x00-\x1f]/.test(value[key])) throw invalidRequest(`delivery_address_details.${key}`);
    result[key] = value[key];
  }
  return result;
};

const normalizeBoolean = (value, field, fallback = false) => {
  if (value === undefined || value === null || value === "") return fallback;
  if ([true, 1, "1"].includes(value)) return true;
  if ([false, 0, "0"].includes(value)) return false;
  throw invalidRequest(field);
};

const comparableChoiceIds = (values) => {
  if (!Array.isArray(values)) return values;
  return values.map((value) => {
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      return Number(value.trim());
    }
    return value;
  }).sort((left, right) => String(left).localeCompare(String(right)));
};

const normalizeCheckoutRequestBody = (body = {}, { paymentModeOverride } = {}) => {
  if (paymentModeOverride === undefined && body.payment_mode === undefined && getCounterCheckoutHold(body.payment)) {
    throw invalidRequest("payment_mode");
  }
  const customer = body.customer && typeof body.customer === "object"
    ? {
      id: body.customer.id,
      name: body.customer.name,
      phone: body.customer.phone,
      remark: body.customer.remark,
    }
    : {
      id: body.customerID,
      name: body.customer,
      phone: body.phone,
      remark: body.remark,
    };
  const items = Array.isArray(body.items) ? body.items.map((item, itemIndex) => {
    const publicChoiceIds = item && item.selected_product_step_choice_ids;
    const compatibilityChoiceIds = item && item.selected_choice_ids;
    if (publicChoiceIds !== undefined && compatibilityChoiceIds !== undefined
      && JSON.stringify(comparableChoiceIds(publicChoiceIds))
        !== JSON.stringify(comparableChoiceIds(compatibilityChoiceIds))) {
      throw invalidRequest(`items.${itemIndex}.selected_product_step_choice_ids`);
    }
    return {
      productId: item && item.product_id,
      quantity: item && item.quantity,
      ...readWeight(item),
      selectedChoiceIds: publicChoiceIds !== undefined
        ? publicChoiceIds
        : compatibilityChoiceIds,
      ...(item?.linked_choice_configurations !== undefined && { linkedChoiceConfigurations: item.linked_choice_configurations }),
    };
  }) : body.items;

  return {
    customer,
    ...(body.service_point_id === undefined
      ? {}
      : { servicePointId: body.service_point_id }),
    items,
    expectedTotal: body.expected_total,
    ...(body.loyalty_gift_reward_id !== undefined && { loyaltyGiftRewardId: body.loyalty_gift_reward_id }),
    ...(body.loyalty_reward_id !== undefined && { loyaltyRewardId: body.loyalty_reward_id, loyaltyConfirmed: body.loyalty_confirmed }),
    ...(body.loyalty_member_id !== undefined && { loyaltyMemberId: body.loyalty_member_id }),
    ...(body.loyalty_expected_discount_cents !== undefined && { loyaltyExpectedDiscountCents: body.loyalty_expected_discount_cents }),
    ...(body.loyalty_expected_points_cost !== undefined && { loyaltyExpectedPointsCost: body.loyalty_expected_points_cost }),
    ...(body.loyalty_program_version !== undefined && { loyaltyProgramVersion: body.loyalty_program_version }),
    ...(body.discount_type === undefined
      ? {}
      : { discountType: body.discount_type }),
    ...(body.discount_value === undefined
      ? {}
      : { discountValue: body.discount_value }),
    isTakeaway: normalizeBoolean(body.is_takeaway, "is_takeaway"),
    ...(body.requested_ready_time !== undefined && { requestedReadyTime: body.requested_ready_time }),
    clientOrderToken: body.client_order_token,
    ...(body.fulfillment_type !== undefined && { fulfillmentType: body.fulfillment_type }),
    ...(body.delivery_quote_token !== undefined && { deliveryQuoteToken: body.delivery_quote_token }),
    ...(body.address_resolution_token !== undefined && { addressResolutionToken: body.address_resolution_token }),
    ...(body.delivery_confirmation_secret !== undefined && { deliveryConfirmationSecret: body.delivery_confirmation_secret }),
    ...(body.delivery_address_details !== undefined && { deliveryDetails: normalizeDeliveryDetails(body.delivery_address_details) }),
    paymentMode: paymentModeOverride !== undefined
      ? paymentModeOverride
      : body.payment_mode !== undefined ? body.payment_mode : body.payment,
  };
};

const validateCheckoutInput = (input = {}, { preview = false } = {}) => {
  if (!isPositiveId(input.shopId)) throw invalidRequest("shop_id");
  if (getCounterCheckoutHold(input.paymentMode) && (input.sessionSubject !== "staff" || input.fulfillmentType === "delivery")) {
    throw counterPaymentForbidden();
  }
  const publicServicePointSession = input.sessionSubject === "service_point";
  if (!publicServicePointSession && !isPositiveId(input.actorId)) {
    throw invalidRequest("actor_id");
  }
  if (publicServicePointSession && !isPositiveId(input.servicePointId)) {
    throw invalidRequest("service_point_id");
  }
  if (
    input.servicePointId !== undefined &&
    input.servicePointId !== null &&
    !isPositiveId(input.servicePointId)
  ) {
    throw invalidRequest("service_point_id");
  }
  if (!input.customer || typeof input.customer !== "object") throw invalidRequest("customer");
  if (
    input.customer.id !== undefined &&
    input.customer.id !== null &&
    input.customer.id !== "" &&
    !isPositiveId(input.customer.id)
  ) {
    throw invalidRequest("customer.id");
  }
  const customerName = typeof input.customer.name === 'string' ? input.customer.name.trim() : input.customer.name;
  const quotedName = preview && (customerName == null || customerName === '') ? 'Client' : customerName;
  if (typeof quotedName !== "string" || !quotedName) {
    throw invalidRequest("customer.name");
  }
  if (!Array.isArray(input.items) || input.items.length === 0) throw invalidRequest("items");

  const items = input.items.map((item, itemIndex) => {
    if (!item || !isPositiveId(item.productId)) throw invalidRequest(`items.${itemIndex}.product_id`);
    if (!isPositiveId(item.quantity)) throw invalidRequest(`items.${itemIndex}.quantity`);
    const choiceIds = item.selectedChoiceIds == null ? [] : item.selectedChoiceIds;
    if (!Array.isArray(choiceIds) || choiceIds.some((choiceId) => !isPositiveId(choiceId))) {
      throw invalidRequest(`items.${itemIndex}.selected_choice_ids`);
    }
    const linked = normalizeLinkedChoiceConfigurations(item.linkedChoiceConfigurations,
      () => invalidRequest(`items.${itemIndex}.linked_choice_configurations`));
    return {
      productId: Number(item.productId),
      quantity: Number(item.quantity),
      ...readWeight(item),
      selectedChoiceIds: choiceIds.map(Number),
      ...(linked.length && { linkedChoiceConfigurations: linked }),
    };
  });

  const expectedTotal = parseMoney(input.expectedTotal);
  if (expectedTotal === null || expectedTotal < 0) throw invalidRequest("expected_total");
  const discountType = input.discountType == null || input.discountType === ""
    ? "none"
    : String(input.discountType).trim().toLowerCase();
  if (!["none", "percent", "amount"].includes(discountType)) {
    throw invalidRequest("discount_type");
  }
  const discountValue = input.discountValue == null || input.discountValue === ""
    ? 0
    : input.fulfillmentType === "delivery"
      ? typeof input.discountValue === "number" ? input.discountValue
        : typeof input.discountValue === "string" && /^\d+(\.\d+)?$/.test(input.discountValue) ? Number(input.discountValue) : null
      : parseMoney(input.discountValue);
  if (discountValue === null || !Number.isFinite(discountValue) || discountValue < 0
    || (discountType === "percent" && discountValue > 100)) {
    throw invalidRequest("discount_value");
  }
  if (typeof input.clientOrderToken !== "string"
    || !input.clientOrderToken.trim()
    || input.clientOrderToken.trim().length > 64) {
    throw invalidRequest("client_order_token");
  }
  if (typeof input.paymentMode !== "string" || !input.paymentMode.trim()) {
    throw invalidRequest("payment_mode");
  }
  const isTakeaway = normalizeBoolean(input.isTakeaway, "is_takeaway");
  const delivery = input.fulfillmentType === "delivery";
  const requestedReadyTime = input.requestedReadyTime;
  const canRequestReadyTime = !publicServicePointSession || (!delivery && input.orderSource === "web");
  if (requestedReadyTime != null && (!canRequestReadyTime || typeof requestedReadyTime !== "string"
    || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(requestedReadyTime))) {
    throw invalidRequest("requested_ready_time");
  }
  const verifiedCustomer = input.verifiedCustomer;
  const paymentMode = input.paymentMode.trim().toLowerCase();
  const zeroTotal = paymentMode === 'loyalty_zero_total';
  if (input.loyaltyGiftRewardId !== undefined && (delivery || zeroTotal || input.loyaltyRewardId !== undefined
    || typeof input.loyaltyGiftRewardId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.loyaltyGiftRewardId))) {
    throw invalidRequest('loyalty_gift_reward_id');
  }
  if (input.loyaltyMemberId !== undefined && (verifiedCustomer || delivery || typeof input.loyaltyMemberId !== 'string'
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.loyaltyMemberId)
    || (publicServicePointSession && input.orderSource !== 'borne'))) throw invalidRequest('loyalty_member');
  if (input.loyaltyRewardId !== undefined && (delivery || typeof input.loyaltyRewardId !== 'string'
    || !/^[A-Za-z0-9_-]{1,64}$/.test(input.loyaltyRewardId) || (!preview && input.loyaltyConfirmed !== true))) throw invalidRequest('loyalty_reward');
  if (!preview && input.loyaltyRewardId) {
    if (!verifiedCustomer && !input.loyaltyMemberId) throw invalidRequest('loyalty_reward');
    const discountQuoteRequired = input.loyaltyMemberId || zeroTotal || input.loyaltyExpectedDiscountCents !== undefined
      || (!verifiedCustomer?.loyaltyPhone && [input.loyaltyExpectedPointsCost, input.loyaltyProgramVersion].some(value => value !== undefined));
    if (discountQuoteRequired && (!Number.isSafeInteger(input.loyaltyExpectedDiscountCents)
      || input.loyaltyExpectedDiscountCents < 0 || input.loyaltyExpectedDiscountCents > 1000000000)) throw loyaltyRequote();
    if ((discountQuoteRequired || verifiedCustomer?.loyaltyPhone) && [input.loyaltyExpectedPointsCost, input.loyaltyProgramVersion]
      .some(value => !Number.isSafeInteger(value) || value < 1 || value > 2147483647)) throw loyaltyRequote();
  }
  if (zeroTotal && !input.loyaltyRewardId) throw invalidRequest('loyalty_zero_total');
  if (verifiedCustomer && (verifiedCustomer.shopId !== Number(input.shopId)
    || typeof verifiedCustomer.customerId !== "string" || !/^[1-9]\d{0,19}$/.test(verifiedCustomer.customerId)
    || BigInt(verifiedCustomer.customerId) > 18446744073709551615n)) throw invalidRequest("customer_session");
  if (verifiedCustomer && verifiedCustomer.loyaltyPhone && (!publicServicePointSession || input.orderSource !== 'table_qr' || delivery)) throw invalidRequest('loyalty_phone');
  if (input.fulfillmentType !== undefined && !["dine_in", "takeaway", "delivery"].includes(input.fulfillmentType)) throw invalidRequest("fulfillment_type");
  if (delivery) {
    for (const key of ["deliveryQuoteToken", "addressResolutionToken"]) {
      if (typeof input[key] !== "string" || !input[key] || input[key].length > 20000) throw invalidRequest(key);
    }
    if ([input.deliveryQuoteToken, input.addressResolutionToken].some(value => value.startsWith("sha256:"))
      && ![input.deliveryQuoteToken, input.addressResolutionToken].every(recoveryProof)) throw invalidRequest("delivery_recovery_proofs");
    if (typeof input.deliveryConfirmationSecret !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(input.deliveryConfirmationSecret)) throw invalidRequest("delivery_confirmation_secret");
  }

  return {
    shopId: Number(input.shopId),
    actorId: publicServicePointSession ? null : Number(input.actorId),
    sessionSubject: publicServicePointSession ? "service_point" : "staff",
    servicePointId: input.servicePointId == null ? null : Number(input.servicePointId),
    orderSource: publicServicePointSession ? input.orderSource : "pos",
    customer: {
      id: input.customer.id == null || input.customer.id === ""
        ? 0
        : Number(input.customer.id),
      name: quotedName,
      phone: input.customer.phone == null ? null : String(input.customer.phone).trim(),
      remark: input.customer.remark == null ? null : String(input.customer.remark).trim(),
    },
    items,
    expectedTotal,
    discountType: discountValue > 0 ? discountType : "none",
    discountValue: discountValue > 0 ? discountValue : 0,
    isTakeaway: delivery ? true : isTakeaway,
    ...(requestedReadyTime && { requestedReadyTime }),
    ...(delivery && {
      fulfillmentType: "delivery", deliveryQuoteToken: input.deliveryQuoteToken,
      addressResolutionToken: input.addressResolutionToken, deliveryConfirmationSecret: input.deliveryConfirmationSecret,
      deliveryRecoveryOnly: recoveryProof(input.addressResolutionToken),
    }),
    clientOrderToken: input.clientOrderToken.trim(),
    paymentMode,
    ...(input.loyaltyGiftRewardId && { loyaltyGiftRewardId: input.loyaltyGiftRewardId }),
    ...(verifiedCustomer && { verifiedCustomer: { shopId: verifiedCustomer.shopId, customerId: verifiedCustomer.customerId,
      ...(verifiedCustomer.loyaltyPhone && { loyaltyPhone: true, loyaltyPhoneMemberId: verifiedCustomer.loyaltyPhoneMemberId }) } }),
    ...(input.loyaltyRewardId && { loyaltyRewardId: input.loyaltyRewardId, loyaltyConfirmed: true }),
    ...(input.loyaltyMemberId && { loyaltyMemberId: input.loyaltyMemberId }),
    ...((input.loyaltyRewardId || input.loyaltyMemberId) && { loyaltyExpectedDiscountCents: input.loyaltyExpectedDiscountCents,
      loyaltyExpectedPointsCost: input.loyaltyExpectedPointsCost, loyaltyProgramVersion: input.loyaltyProgramVersion }),
    ...(delivery && input.deliveryDetails !== undefined && { deliveryDetails: normalizeDeliveryDetails(input.deliveryDetails) }),
  };
};

const queryResult = async (connection, sql, params = []) => {
  const [result] = await (connection || pool).query(sql, params);
  return result;
};

const sqlRepository = {
  lockShopForCounterCheckout: ({ shopId, connection }) => queryResult(
    connection,
    "SELECT id FROM shop WHERE id = ? FOR UPDATE",
    [shopId],
  ),

  findUserById: ({ userId, shopId, connection }) => queryResult(
    connection,
    `SELECT id, shopid, username, access, status, module_permissions
     FROM users
     WHERE id = ? AND shopid = ?
     LIMIT 1`,
    [userId, shopId],
  ).then((rows) => rows[0] || null),

  findServicePoint: ({ servicePointId, shopId, connection }) => queryResult(
    connection,
    `SELECT id, shopid, name, type, system_key, is_active
     FROM service_points
     WHERE id = ? AND shopid = ?
     LIMIT 1`,
    [servicePointId, shopId],
  ).then((rows) => rows[0] || null),

  findSystemPoint: ({ shopId, systemKey, connection }) => queryResult(
    connection,
    `SELECT id, shopid, name, type, system_key, is_active
     FROM service_points
     WHERE shopid = ? AND system_key = ?
     LIMIT 1`,
    [shopId, systemKey],
  ).then((rows) => rows[0] || null),

  findOrderByToken: async ({ shopId, token, connection }) => {
    const [active] = await queryResult(connection,
      `SELECT id, shopid, subtotal, payment_status, client_order_payload_hash, order_source, client_order_token,
              CASE WHEN counter_checkout_hold IS NOT NULL THEN ordernumber END AS ordernumber
       FROM orders WHERE shopid = ? AND client_order_token = ? LIMIT 1`, [shopId, token]);
    if (active && active.order_source !== "table_qr") return active;
    if (active && active.client_order_token !== token) return { id: active.id };
    const qr = await findQrCheckout({ shopId, token, connection });
    if (qr) return qr;
    if (active) return active;
    // A delivery checkout token remains occupied after its active order is archived.
    const [durable] = await queryResult(connection,
      `SELECT d.origin_order_id AS id, d.shopid, e.request_hash AS client_order_payload_hash,
       JSON_UNQUOTE(JSON_EXTRACT(e.result, '$.total')) AS subtotal,
       JSON_UNQUOTE(JSON_EXTRACT(e.result, '$.payment_status')) AS payment_status
       FROM deliveries d JOIN delivery_events e ON e.shopid = d.shopid AND e.delivery_id = d.id
       AND e.event_type = 'checkout_created' WHERE d.shopid = ? AND d.client_order_token = ? LIMIT 1`, [shopId, token]);
    return durable || null;
  },

  findArchivedCounterCheckoutByToken: async ({ shopId, token, connection }) => {
    const [archive] = await queryResult(connection,
      `SELECT counter_checkout_payload_hash FROM archives
       WHERE shopid = ? AND counter_checkout_token_hash = ? LIMIT 1`,
      [shopId, crypto.createHash("sha256").update(token).digest("hex")]);
    return archive || null;
  },

  getProducts: ({ shopId, productIds, connection }) => queryResult(
    connection,
    `SELECT id, shopid, name, price, vat_rate, vat_rate_dine_in, vat_rate_takeaway,
            stock, track_stock, archived, is_hidden, sale_unit, super_rules,
            (SELECT rules FROM shop_customization_formulas WHERE shop_id = products.shopid) AS choice_formulas
     FROM products
     WHERE shopid = ? AND id IN (?)
     ORDER BY id`,
    [shopId, productIds],
  ),

  lockExpiredReservations: ({ now, connection }) => queryResult(
    connection,
    `SELECT reservations.id, reservations.order_id, reservations.product_id,
            reservations.quantity, reservations.status, reservations.expires_at
     FROM order_stock_reservations reservations
     JOIN orders ON orders.id = reservations.order_id
     WHERE reservations.status = 'reserved'
       AND reservations.expires_at IS NOT NULL
       AND reservations.expires_at <= ?
       AND NOT (
         COALESCE(orders.payment_provider, '') = 'stripe'
         AND COALESCE(orders.payment_status, '') = 'requires_payment'
       )
       AND NOT (
         COALESCE(orders.payment_provider, '') IN ('mollie', 'mollie_terminal')
         AND COALESCE(orders.payment_status, '') = 'requires_payment'
       )
       AND NOT (
         COALESCE(orders.payment_provider, '') = 'stripe_terminal'
         AND COALESCE(orders.payment_status, '') = 'requires_payment'
       )
     ORDER BY reservations.product_id, reservations.id
     FOR UPDATE`,
    [now],
  ),

  lockReservationsByOrder: ({ orderId, connection }) => queryResult(
    connection,
    `SELECT id, order_id, product_id, quantity, status, expires_at
     FROM order_stock_reservations
     WHERE order_id = ?
     ORDER BY product_id, id
     FOR UPDATE`,
    [orderId],
  ),

  lockOrderForReservationBackfill: ({ orderId, connection }) => queryResult(
    connection,
    `SELECT id, shopid, operator, customerID, client_order_token
     FROM orders
     WHERE id = ?
     LIMIT 1
     FOR UPDATE`,
    [orderId],
  ).then((rows) => rows[0] || null),

  getLegacyOrderDetails: ({ orderId, connection }) => queryResult(
    connection,
    `SELECT productid, SUM(qty) AS quantity
     FROM orderdetail
     WHERE orderid = ?
     GROUP BY productid
     ORDER BY productid`,
    [orderId],
  ),

  lockProducts: ({ shopId, productIds, connection }) => {
    const shopClause = shopId == null ? "" : " AND shopid = ?";
    const params = shopId == null ? [productIds] : [productIds, shopId];
    return queryResult(
      connection,
      `SELECT id, shopid, stock, track_stock, stock_zero_behavior
       FROM products
       WHERE id IN (?)${shopClause}
       ORDER BY id
       FOR UPDATE`,
      params,
    );
  },

  adjustStock: ({
    shopId, productId, delta, allowShortage, connection,
  }) => adjustProductStock({
    query: (sql, params) => queryResult(connection, sql, params),
    shopId,
    productId,
    delta,
    allowShortage,
  }),

  insertOrder: ({ order, connection }) => queryResult(
    connection,
    "INSERT INTO orders SET ?",
    [order],
  ),

  insertOrderDetail: ({ detail, connection }) => queryResult(
    connection,
    "INSERT INTO orderdetail SET ?",
    [detail],
  ),

  insertSnapshot: ({ snapshot, connection }) => queryResult(
    connection,
    "INSERT INTO orderdetail_customization_snapshots SET ?",
    [snapshot],
  ),

  insertReservation: ({ reservation, connection }) => queryResult(
    connection,
    "INSERT INTO order_stock_reservations SET ?",
    [reservation],
  ),

  updateReservationStatus: ({
    reservationId, fromStatus, toStatus, now, connection,
  }) => queryResult(
    connection,
    `UPDATE order_stock_reservations
     SET status = ?, updated = ?
     WHERE id = ? AND status = ?`,
    [toStatus, now, reservationId, fromStatus],
  ),

  insertMovement: ({ movement, connection }) => queryResult(
    connection,
    "INSERT INTO stocks SET ?",
    [movement],
  ),
};

const findById = (rows, id) => rows.find((row) => String(row.id) === String(id));
const replayResult = (order) => ({
  orderId: order.id,
  ...(order.ordernumber != null && { orderNumber: String(order.ordernumber) }),
  total: parseMoney(order.subtotal),
  idempotent_replay: true,
  payment_status: order.payment_status,
});

const checkoutReplay = (order, checkout, payloadHash) => {
  if (order.original_provider && checkout.sessionSubject === "service_point" &&
      checkout.orderSource === "table_qr" && checkout.servicePointId === Number(order.service_point_id)) {
    const view = qrCheckoutView(order);
    if (view.state === "closed") {
      throw new DomainError(409, "QR_CHECKOUT_CLOSED", "Cette tentative est terminée.", view);
    }
    if (order.archive_id != null) {
      throw new DomainError(409, "QR_CHECKOUT_ALREADY_ACCEPTED", "Cette commande a déjà été transmise.", view);
    }
  }
  if (String(order.client_order_payload_hash) !== payloadHash) {
    throw new DomainError(409, "IDEMPOTENCY_KEY_REUSED", "The client order token was already used for another payload");
  }
  return replayResult(order);
};

const applyDiscountToItems = (items, discountAmount) => {
  const discountCents = Math.round(Number(discountAmount || 0) * 100);
  if (discountCents <= 0) return items.map((item) => ({
    ...item,
    discountedTotal: item.lineTotal,
    discountAmount: 0,
  }));

  const grossCents = items.reduce((sum, item) => sum + cents(item.lineTotal), 0);
  let remainingDiscount = discountCents;
  return items.map((item, index) => {
    const lineCents = cents(item.lineTotal);
    const lineDiscount = index === items.length - 1
      ? remainingDiscount
      : Math.min(
        lineCents,
        Math.round((discountCents * lineCents) / grossCents),
      );
    remainingDiscount -= lineDiscount;
    const discountedCents = lineCents - lineDiscount;
    const rate = Number(item.vatRate);
    const divisor = 10000 + Math.round(rate * 100);
    const totalHtCents = Math.round((discountedCents * 10000) / divisor);
    const unitPriceHt = Number((totalHtCents / 100 / item.quantity).toFixed(2));
    const totalHt = Number((totalHtCents / 100).toFixed(2));
    const totalVat = Number(((discountedCents - totalHtCents) / 100).toFixed(2));
    return {
      ...item,
      discountedTotal: Number((discountedCents / 100).toFixed(2)),
      discountAmount: Number((lineDiscount / 100).toFixed(2)),
      unitPriceHt,
      unitVat: Number((totalVat / item.quantity).toFixed(2)),
      totalHt,
      totalVat,
    };
  });
};

const priceCheckoutItems = ({ checkout, quote, resolvedItems, subtotalBeforeDiscount, deliveryPricing }) => {
  const discount = deliveryPricing ? deliveryPricing.discount : calculateDiscount({
    subtotal: subtotalBeforeDiscount, type: checkout.discountType, value: checkout.discountValue,
  });
  const discountedItems = deliveryPricing ? resolvedItems : applyDiscountToItems(resolvedItems, discount.amount);
  if (cents(discount.total) !== cents(checkout.expectedTotal)) {
    const serverQuote = {
      ...quote,
      total: discount.total,
      subtotal_before_discount: subtotalBeforeDiscount,
      discount_type: discount.type,
      discount_value: discount.value,
      discount_amount: discount.amount,
      items: discountedItems.map((item, index) => ({
        ...quote.items[index], total: item.discountedTotal, total_ht: item.totalHt,
        total_vat: item.totalVat, unit_price_ht: item.unitPriceHt, unit_vat: item.unitVat,
      })),
    };
    throw new DomainError(409, 'ORDER_REPRICE_REQUIRED', 'The order price changed', { server_quote: serverQuote });
  }
  return { discount, discountedItems };
};

const loyaltyCheckoutChannel = ({ checkout, actor, servicePoint }) => {
  const staff = checkout.sessionSubject === 'staff' && actor && actor.access != null && Number(actor.status) === 1;
  const permissions = staff && (parseModulePermissions(actor.module_permissions, actor.access) || []);
  const cashier = staff && (Number(actor.access) === 0 || (Number(actor.access) === 1 && permissions.includes('cashregister')));
  const publicCheckout = checkout.sessionSubject === 'service_point';
  if (checkout.loyaltyMemberId && servicePoint.type === 'kiosk') {
    if ((staff && (Number(actor.access) === 0 || permissions.includes('borne'))) || (publicCheckout && checkout.orderSource === 'borne')) return 'kiosk';
  }
  if (checkout.loyaltyMemberId && cashier && servicePoint.type !== 'kiosk') return 'cashier';
  if (checkout.verifiedCustomer && publicCheckout && ['web', 'table_qr'].includes(checkout.orderSource)) return 'customer';
  throw loyaltyForbidden();
};

const assertProfileLoyaltyMember = (profile, memberId) => {
  if (!profile?.customer || profile.loyalty?.id !== memberId) throw loyaltyForbidden();
};

const isDuplicateKeyError = (error) => error && (
  error.code === "ER_DUP_ENTRY" || error.errno === 1062
);

const buildCheckoutController = ({ checkout, preview = false, logger = console }) => async (req, res) => {
  const body = req.body || {};

  try {
    const normalized = normalizeCheckoutRequestBody(body);
    const verifiedCustomer = req.sessionSubject === 'staff' && normalized.loyaltyMemberId ? undefined : checkoutCustomerContext(req);
    const checkoutInput = {
      shopId: req.shopid,
      actorId: req.id,
      ...(req.sessionSubject && { sessionSubject: req.sessionSubject }),
      ...normalized,
      ...(verifiedCustomer && { verifiedCustomer }),
    };
    if (req.sessionSubject === "service_point") {
      checkoutInput.servicePointId = req.servicePointId;
      checkoutInput.orderSource = req.orderSource;
    }
    if (preview) {
      const result = await checkout.previewLoyaltyCheckout(checkoutInput);
      return custom(res, 200, 'OK', null, result);
    }
    const result = await checkout.createCheckout(checkoutInput);
    return custom(
      res,
      result.idempotent_replay ? 200 : 201,
      result.idempotent_replay ? "Commande existante récupérée." : "Commande créée avec succès.",
      null,
      result,
    );
  } catch (error) {
    if (error instanceof DomainError) {
      const data = { code: error.code };
      for (const key of Object.keys(error)) {
        if (!["status", "code"].includes(key)) data[key] = error[key];
      }
      return custom(res, error.status, error.message, null, data);
    }
    if (body.fulfillment_type === "delivery") logger.error("Transactional delivery checkout failed");
    else if (req.sessionSubject === "service_point" && req.orderSource === "table_qr") {
      logger.error("Transactional table checkout failed", { code: error.code || "INTERNAL_ERROR" });
    }
    else logger.error("Transactional checkout failed", error);
    return custom(res, 500, "Erreur serveur.", null, { code: "INTERNAL_ERROR" });
  }
};

const buildCheckoutModule = ({
  repository = sqlRepository,
  withTransaction: runInTransaction = withTransaction,
  getResolvedProductConfigurations: loadConfigurations = getResolvedProductConfigurations,
  validateConfiguredItem: validateItem = validateConfiguredItem,
  buildStockRequirements: stockRequirements = buildStockRequirements,
  now = () => new Date(),
  reservationTtlMs = RESERVATION_TTL_MS,
  deliveryQuotes = buildDeliveryQuotes(),
  deliveryOrders = buildDeliveryOrders({ clock: now }),
  loyalty = repository === sqlRepository ? require('./m_loyalty').buildLoyalty() : null,
  allowLegacyRewardCheckout = false,
  customerPhone = repository === sqlRepository ? require('./m_customerPhone').buildCustomerPhoneService() : null,
  customers = repository === sqlRepository ? require('./m_customers').buildCustomers({ clock: now }) : null,
} = {}) => {
  const runWithConnection = (connection, work) => (
    connection ? work(connection) : runInTransaction(work)
  );
  const { quoteOrderItems } = buildOrderQuoteModule({
    repository,
    getResolvedProductConfigurations: loadConfigurations,
    validateConfiguredItem: validateItem,
    buildStockRequirements: stockRequirements,
  });
  const findCheckoutActor = (checkout, connection) => checkout.actorId && typeof repository.findUserById === 'function'
    ? repository.findUserById({ userId: checkout.actorId, shopId: checkout.shopId, connection }) : null;

  const findCheckoutPoint = async (checkout, connection) => {
    const servicePoint = checkout.servicePointId
      ? await repository.findServicePoint({ servicePointId: checkout.servicePointId, shopId: checkout.shopId, connection })
      : await repository.findSystemPoint({ shopId: checkout.shopId, systemKey: 'counter', connection });
    const publicPointType = checkout.orderSource === 'table_qr' ? 'table' : checkout.orderSource === 'web' ? 'click_collect' : null;
    if (!servicePoint || Number(servicePoint.is_active) !== 1 || (publicPointType && servicePoint.type !== publicPointType)) {
      throw new DomainError(422, 'SERVICE_POINT_INVALID', 'Point de service indisponible.');
    }
    return servicePoint;
  };

  const releaseExpiredReservations = (options = {}) => runWithConnection(
    options.connection,
    async (connection) => {
      const timestamp = formatDate(now());
      const reservations = await repository.lockExpiredReservations({
        now: timestamp,
        connection,
      });
      const releasable = reservations.filter((row) => row.status === "reserved");
      const productIds = uniqueSortedIds(releasable.map((row) => row.product_id));
      if (productIds.length) await repository.lockProducts({ productIds, connection });

      let released = 0;
      for (const reservation of releasable) {
        const update = await repository.updateReservationStatus({
          reservationId: reservation.id,
          fromStatus: "reserved",
          toStatus: "released",
          now: timestamp,
          connection,
        });
        if (!update.affectedRows) continue;
        await repository.adjustStock({
          productId: reservation.product_id,
          delta: Number(reservation.quantity),
          connection,
        });
        released += 1;
      }
      return released;
    },
  );

  const finalizeReservations = ({
    orderId, status, operator, connection: suppliedConnection, existingReservationsOnly = false,
  } = {}) => {
    if (!isPositiveId(orderId)) return Promise.reject(invalidRequest("order_id"));
    const action = status === "committed" ? "commit" : status === "released" ? "release" : status;
    if (!Object.prototype.hasOwnProperty.call({ commit: true, release: true }, action)) {
      return Promise.reject(invalidRequest("status"));
    }
    if (action === "commit" && !isPositiveId(operator) && Number(operator) !== 0) {
      return Promise.reject(invalidRequest("operator"));
    }

    return runWithConnection(suppliedConnection, async (connection) => {
      const reservations = await repository.lockReservationsByOrder({
        orderId: Number(orderId),
        connection,
      });
      if (action === "commit" && reservations.length === 0 && !existingReservationsOnly) {
        const order = await repository.lockOrderForReservationBackfill({
          orderId: Number(orderId),
          connection,
        });
        if (!order || order.client_order_token !== null) {
          throw new DomainError(
            409,
            "RESERVATION_INTEGRITY_ERROR",
            "Checkout stock reservations are missing",
            { order_id: Number(orderId) },
          );
        }

        const details = await repository.getLegacyOrderDetails({
          orderId: Number(orderId),
          connection,
        });
        const requirements = details.map((detail) => ({
          productId: Number(detail.productid),
          quantity: Number(detail.quantity),
        })).filter((detail) => (
          Number.isSafeInteger(detail.productId)
          && detail.productId > 0
          && Number.isSafeInteger(detail.quantity)
          && detail.quantity > 0
        ));
        if (requirements.length === 0 || requirements.length !== details.length) {
          throw new DomainError(
            409,
            "RESERVATION_INTEGRITY_ERROR",
            "Legacy order stock requirements cannot be reconstructed",
            { order_id: Number(orderId) },
          );
        }

        const productIds = uniqueSortedIds(requirements.map((detail) => detail.productId));
        const products = await repository.lockProducts({
          shopId: order.shopid,
          productIds,
          connection,
        });
        const trackedRequirements = requirements.filter((requirement) => {
          const product = findById(products, requirement.productId);
          return product && isStockTrackedProduct(product);
        });
        const shortages = requirements.reduce((result, requirement) => {
          const product = findById(products, requirement.productId);
          const available = product ? Number(product.stock) : 0;
          if (!product || (
            isStockTrackedProduct(product)
            && product.stock_zero_behavior !== "warn"
            && available < requirement.quantity
          )) {
            result.push({
              product_id: requirement.productId,
              requested: requirement.quantity,
              available,
            });
          }
          return result;
        }, []);
        if (shortages.length) {
          throw new DomainError(409, "INSUFFICIENT_STOCK", "Insufficient stock", {
            shortages,
          });
        }

        const timestamp = formatDate(now());
        for (const requirement of trackedRequirements) {
          const product = findById(products, requirement.productId);
          const stockUpdate = await repository.adjustStock({
            shopId: order.shopid,
            productId: requirement.productId,
            delta: -requirement.quantity,
            allowShortage: product.stock_zero_behavior === "warn",
            connection,
          });
          if (!stockUpdate.affectedRows) {
            throw new DomainError(409, "INSUFFICIENT_STOCK", "Insufficient stock", {
              shortages: [{
                product_id: requirement.productId,
                requested: requirement.quantity,
                available: 0,
              }],
            });
          }
          await repository.insertReservation({
            reservation: {
              order_id: Number(orderId),
              product_id: requirement.productId,
              quantity: requirement.quantity,
              status: "committed",
              expires_at: null,
              created: timestamp,
              updated: timestamp,
            },
            connection,
          });
          await repository.insertMovement({
            movement: {
              productid: requirement.productId,
              category: "1",
              qty: requirement.quantity,
              operator: Number(operator),
              remark: "Legacy checkout reservation committed",
              created: timestamp,
              updated: timestamp,
            },
            connection,
          });
        }
        return {
          orderId: Number(orderId),
          status: action,
          changed: requirements.length,
          compatibility_backfill: true,
        };
      }
      const transitions = reservations.map((reservation) => ({
        reservation,
        nextStatus: nextReservationStatus(reservation.status, action),
      })).filter(({ reservation, nextStatus }) => reservation.status !== nextStatus);

      if (action === "release" && transitions.length) {
        await repository.lockProducts({
          productIds: uniqueSortedIds(transitions.map(({ reservation }) => reservation.product_id)),
          connection,
        });
      }

      const timestamp = formatDate(now());
      let changed = 0;
      for (const { reservation, nextStatus } of transitions) {
        const update = await repository.updateReservationStatus({
          reservationId: reservation.id,
          fromStatus: reservation.status,
          toStatus: nextStatus,
          now: timestamp,
          connection,
        });
        if (!update.affectedRows) continue;
        if (action === "release") {
          await repository.adjustStock({
            productId: reservation.product_id,
            delta: Number(reservation.quantity),
            connection,
          });
        } else {
          await repository.insertMovement({
            movement: {
              productid: reservation.product_id,
              category: "1",
              qty: reservation.quantity,
              operator: Number(operator),
              remark: "Checkout reservation committed",
              created: timestamp,
              updated: timestamp,
            },
            connection,
          });
        }
        changed += 1;
      }
      return { orderId: Number(orderId), status: action, changed };
    });
  };

  const createCheckout = async (input) => {
    const checkout = validateCheckoutInput(input);
    const hasWeight = checkout.items.some(item => item.weightGrams !== undefined);
    if (hasWeight && (input.sessionSubject !== "staff" || checkout.fulfillmentType === "delivery"
      || ["stripe", "mollie", "stripe_terminal_kiosk", "mollie_terminal_kiosk"].includes(checkout.paymentMode))) {
      throw weightForbidden();
    }
    if (checkout.paymentMode.toLowerCase() === "mollie_terminal_kiosk" && (input.mollieTerminalCheckout !== true ||
      checkout.sessionSubject !== "service_point" || checkout.orderSource !== "borne" || checkout.fulfillmentType === "delivery")) {
      throw invalidRequest("payment_mode");
    }
    if (checkout.paymentMode.toLowerCase() === 'mollie' && (typeof input.reserveMollieAttempt !== 'function'
      || checkout.sessionSubject !== 'service_point' || checkout.orderSource !== 'table_qr' || checkout.fulfillmentType === 'delivery')) {
      throw invalidRequest('payment_mode');
    }
    const payloadHash = canonicalPayloadHash(checkout);
    const hold = getCounterCheckoutHold(checkout.paymentMode);
    const isDelivery = checkout.fulfillmentType === "delivery";
    const publicWeb = checkout.sessionSubject === "service_point" && checkout.orderSource === "web";
    const deliveryReplay = connection => deliveryOrders.findCheckoutReplay({
      shopId: checkout.shopId, token: checkout.clientOrderToken, requestHash: payloadHash, connection,
    });
    const transactionWork = async (connection) => {
      // Archiving takes the same shop lock before moving the token out of orders.
      if (hold) await repository.lockShopForCounterCheckout({ shopId: checkout.shopId, connection });
      const heldActor = hold || hasWeight ? await findCheckoutActor(checkout, connection) : null;
      const weightPoint = hasWeight ? await findCheckoutPoint(checkout, connection) : null;
      if (hasWeight && (!isCheckoutCashier({ ...checkout, actor: heldActor })
        || !["counter", "table"].includes(weightPoint.type))) throw weightForbidden();
      if (hold) assertCheckoutPaymentAuthority({ ...checkout, actor: heldActor });
      const qrOnline = !isDelivery && checkout.sessionSubject === 'service_point' && checkout.orderSource === 'table_qr'
        && ['stripe', 'mollie'].includes(checkout.paymentMode.toLowerCase()) && repository === sqlRepository;
      const guestPickup = customerPhone && publicWeb && !isDelivery && !checkout.verifiedCustomer;
      if (!hold && (qrOnline || checkout.loyaltyGiftRewardId || checkout.loyaltyRewardId || checkout.loyaltyMemberId || guestPickup)) await queryResult(connection, 'SELECT id FROM shop WHERE id=? FOR UPDATE', [checkout.shopId]);
      if (isDelivery) {
        await queryResult(connection, "SELECT id FROM shop WHERE id=? FOR UPDATE", [checkout.shopId]);
        if (checkout.paymentMode.toLowerCase().startsWith(COUNTER_PAY_BEFORE_PREFIX)) {
          registerMethod(checkout.paymentMode.slice(COUNTER_PAY_BEFORE_PREFIX.length));
          const operator = await repository.findUserById({ userId: checkout.actorId, shopId: checkout.shopId, connection });
          if (checkout.sessionSubject !== "staff" || !operator || operator.access == null || Number(operator.status) !== 1 || !isOrderTakerAccess(operator.access)) {
            throw new DomainError(403, "DELIVERY_FORBIDDEN", "Delivery checkout is not authorized");
          }
        }
        const replay = await deliveryReplay(connection);
        if (replay) return replay;
        // Persisted Google proofs retain only digests: recovery can never create a new order.
        if (checkout.deliveryRecoveryOnly) throw new DomainError(409, "DELIVERY_CHECKOUT_RECOVERY_REQUIRED", "No accepted checkout found; reconcile this attempt before retrying");
      }
      const existing = await repository.findOrderByToken({
        shopId: checkout.shopId,
        token: checkout.clientOrderToken,
        connection,
      });
      if (existing) {
        if (isDelivery) throw new DomainError(409, "DELIVERY_IDEMPOTENCY_CONFLICT", "Checkout token is already used");
        return checkoutReplay(existing, checkout, payloadHash);
      }
      if (hold) {
        const archive = await repository.findArchivedCounterCheckoutByToken({
          shopId: checkout.shopId, token: checkout.clientOrderToken, connection,
        });
        if (archive) {
          if (archive.counter_checkout_payload_hash !== payloadHash) {
            throw new DomainError(409, "IDEMPOTENCY_KEY_REUSED", "The client order token was already used for another payload");
          }
          throw new DomainError(409, "COUNTER_CHECKOUT_CLOSED", "Cette commande est déjà encaissée et clôturée.");
        }
      }

      if (checkout.loyaltyRewardId && !allowLegacyRewardCheckout) throw giftRequestRequired();

      if (qrOnline) {
        await require('./m_paymentProvider').ensureQrPaymentProvider(checkout.shopId, checkout.paymentMode.toLowerCase(), connection);
      }

      if (repository === sqlRepository && ["stripe_terminal_kiosk", "mollie_terminal_kiosk"].includes(checkout.paymentMode)) {
        const provider = checkout.paymentMode === "mollie_terminal_kiosk" ? "mollie" : "stripe";
        await require("./m_paymentProvider").ensurePaymentProvider(checkout.shopId, provider, connection);
      }
      if (checkout.verifiedCustomer && isDelivery) {
        await queryResult(connection, "SELECT id FROM shop WHERE id=? FOR SHARE", [checkout.shopId]);
        const [owner] = await queryResult(connection, "SELECT CAST(id AS CHAR) AS id FROM customers WHERE shopid=? AND id=? FOR SHARE",
          [checkout.shopId, checkout.verifiedCustomer.customerId]);
        if (!owner) throw invalidRequest("customer_session");
      }
      let deliveryPricing;
      let deliveryActor;
      if (isDelivery) {
        const actor = checkout.actorId ? await repository.findUserById({ userId: checkout.actorId, shopId: checkout.shopId, connection }) : null;
        const point = checkout.sessionSubject === "service_point" ? await repository.findServicePoint({ servicePointId: checkout.servicePointId, shopId: checkout.shopId, connection }) : null;
        const staff = checkout.sessionSubject === "staff" && actor && isOrderTakerAccess(actor.access);
        const web = checkout.sessionSubject === "service_point" && checkout.orderSource === "web" && point && point.type === "click_collect" && Number(point.is_active) === 1;
        if ((!staff && !web) || (!staff && checkout.discountType !== "none")
          || (!staff && resolveCheckoutPaymentState(checkout.paymentMode).payment_status === "paid")
          || ["stripe_terminal_kiosk", "mollie_terminal_kiosk"].includes(checkout.paymentMode)) throw new DomainError(403, "DELIVERY_FORBIDDEN", "Delivery checkout is not authorized");
        deliveryActor = { subject: checkout.sessionSubject, id: checkout.actorId || checkout.servicePointId, shopId: checkout.shopId, access: actor && actor.access };
        deliveryPricing = await quoteDeliveryOrder({ checkout, connection, deliveryQuotes, allowFeeOverride: Boolean(staff), quoteItems: quoteOrderItems });
      }
      const {
        resolvedItems,
        total: subtotalBeforeDiscount,
        serverQuote: quote,
        requirements,
      } = deliveryPricing ? { ...deliveryPricing, total: deliveryPricing.deliveryQuote.itemsTotalCents / 100 } : await quoteOrderItems({
        shopId: checkout.shopId,
        items: checkout.items,
        allowWeight: checkout.sessionSubject === "staff",
        isTakeaway: checkout.isTakeaway,
        connection,
      });
      const { discount, discountedItems } = priceCheckoutItems({ checkout, quote, resolvedItems, subtotalBeforeDiscount, deliveryPricing });
      let total = discount.total;

      const timestampDate = now();
      const timestamp = formatDate(timestampDate);
      const paymentState = resolveCheckoutPaymentState(checkout.paymentMode);
      const pendingExternalPayment = ["stripe", "mollie", "stripe_terminal", "mollie_terminal"].includes(paymentState.payment_provider);
      const actor = heldActor || await findCheckoutActor(checkout, connection);
      if (!hold) assertCheckoutPaymentAuthority({ ...checkout, actor });
      const takenBy = actor && isOrderTakerAccess(actor.access)
        ? { id: Number(actor.id), name: actor.username }
        : { id: null, name: null };
      const servicePoint = weightPoint || await findCheckoutPoint(checkout, connection);
      if (hold && !["counter", "table"].includes(servicePoint.type)) throw counterPaymentForbidden();
      if (checkout.loyaltyGiftRewardId && checkout.sessionSubject === 'service_point'
        && !(checkout.orderSource === 'table_qr' || checkout.orderSource === 'web' || (checkout.orderSource === 'borne' && servicePoint.type === 'kiosk'))) {
        throw loyaltyForbidden();
      }
      const loyaltyChannel = (checkout.loyaltyMemberId || checkout.loyaltyRewardId)
        ? loyaltyCheckoutChannel({ checkout, actor, servicePoint }) : null;
      const staffPermissions = actor && parseModulePermissions(actor.module_permissions, actor.access);
      const profileCashier = checkout.sessionSubject === 'staff' && actor && Number(actor.status) === 1 && isOrderTakerAccess(actor.access)
        && (Number(actor.access) === 0 || (staffPermissions || []).some(key => ['orders', 'cashregister'].includes(key)
          || (isDelivery && key === 'delivery')))
        && servicePoint.type !== 'kiosk' && checkout.orderSource !== 'borne';
      const profileTable = checkout.sessionSubject === 'service_point' && checkout.orderSource === 'table_qr' && servicePoint.type === 'table';
      const profileWeb = publicWeb && servicePoint.type === 'click_collect';
      // A signed-in web/delivery customer can supply a different recipient's phone.
      // Keep that order on the authenticated account without adopting the recipient's fiche.
      const profileByPhone = profileTable || (profileCashier && !isDelivery)
        || (!checkout.verifiedCustomer && (profileWeb || profileCashier));
      const phoneProfile = customerPhone && profileByPhone
        ? await customerPhone.resolveForCheckout({ shopId: checkout.shopId, phone: checkout.customer.phone,
          name: checkout.customer.name, connection }) : null;
      if (loyaltyChannel === 'cashier') assertProfileLoyaltyMember(phoneProfile, checkout.loyaltyMemberId);
      if (phoneProfile && checkout.verifiedCustomer && String(phoneProfile.customer.id) !== String(checkout.verifiedCustomer.customerId)) {
        throw new DomainError(409, 'CUSTOMER_PHONE_CONTEXT_CHANGED', 'The phone no longer matches the customer context');
      }
      if (checkout.verifiedCustomer && !isDelivery) {
        // Resolve first: its Shop -> customer lock order must precede identity locks.
        await queryResult(connection, "SELECT id FROM shop WHERE id=? FOR SHARE", [checkout.shopId]);
        const [owner] = await queryResult(connection, "SELECT CAST(id AS CHAR) AS id FROM customers WHERE shopid=? AND id=? FOR SHARE",
          [checkout.shopId, checkout.verifiedCustomer.customerId]);
        if (!owner) throw invalidRequest("customer_session");
      }
      const orderNumber = String(timestampDate.valueOf()).slice(-4).padStart(4, "0");
      const tableQr = checkout.sessionSubject === "service_point" && checkout.orderSource === "table_qr";
      const orderResult = await repository.insertOrder({
        order: {
          shopid: checkout.shopId,
          ordernumber: orderNumber,
          customer: checkout.customer.name,
          phone: checkout.customer.phone,
          customerID: checkout.customer.id,
          service_point_id: servicePoint.id,
          order_source: checkout.orderSource,
          operator: checkout.actorId || 0,
          taken_by_user_id: takenBy.id,
          taken_by_name: takenBy.name,
          subtotal: total,
          subtotal_before_discount: subtotalBeforeDiscount,
          discount_type: discount.type,
          discount_value: discount.value,
          discount_amount: discount.amount,
          payment: paymentState.payment,
          payment_status: paymentState.payment_status,
          payment_provider: paymentState.payment_provider,
          status: hold ? 0 : 1,
          ...(hold && { counter_checkout_hold: hold }),
          created: timestamp,
          finished: timestamp,
          remark: checkout.customer.remark,
          is_takeaway: checkout.isTakeaway ? 1 : 0,
          ...(checkout.requestedReadyTime && { requested_ready_time: checkout.requestedReadyTime }),
          client_order_token: checkout.clientOrderToken,
          client_order_payload_hash: payloadHash,
          ...(checkout.verifiedCustomer && { customer_account_id: checkout.verifiedCustomer.customerId }),
          ...(phoneProfile && { customer_profile_id: phoneProfile.customer.id }),
        },
        connection,
      });
      const orderId = orderResult.insertId;
      if (checkout.loyaltyGiftRewardId) {
        if (!loyalty) throw loyaltyUnavailable();
        await loyalty.requestGift({ connection, shopId: checkout.shopId, orderId, rewardId: checkout.loyaltyGiftRewardId });
      }
      if (tableQr && repository === sqlRepository) {
        await recordQrCheckout({ connection, checkout, orderId, orderNumber,
          provider: paymentState.payment_provider, stripeConfig: input.qrStripeConfig });
      }

      await releaseExpiredReservations({ connection });

      const stockProductIds = uniqueSortedIds([...requirements.keys()]);
      const lockedProducts = stockProductIds.length
        ? await repository.lockProducts({
          shopId: checkout.shopId,
          productIds: stockProductIds,
          connection,
        })
        : [];
      const shortages = stockProductIds.reduce((result, productId) => {
        const row = findById(lockedProducts, productId);
        const requested = requirements.get(productId);
        const available = row ? Number(row.stock) : 0;
        if (!row || (row.stock_zero_behavior !== "warn" && available < requested)) {
          result.push({ product_id: productId, requested, available });
        }
        return result;
      }, []);
      if (shortages.length) {
        throw new DomainError(409, "INSUFFICIENT_STOCK", "Insufficient stock", { shortages });
      }

      for (const productId of stockProductIds) {
        const quantity = requirements.get(productId);
        const product = findById(lockedProducts, productId);
        const result = await repository.adjustStock({
          shopId: checkout.shopId,
          productId,
          delta: -quantity,
          allowShortage: product && product.stock_zero_behavior === "warn",
          connection,
        });
        if (!result.affectedRows) {
          throw new DomainError(409, "INSUFFICIENT_STOCK", "Insufficient stock", {
            shortages: [{ product_id: productId, requested: quantity, available: 0 }],
          });
        }
      }

      for (const item of discountedItems) {
        const detailResult = await repository.insertOrderDetail({
          detail: {
            orderid: orderId,
            productid: item.productId,
            price: item.unitPrice,
            ...weightSnapshot(item),
            qty: item.quantity,
            total: item.discountedTotal,
            vat_rate: item.vatRate,
            unit_price_ht: item.unitPriceHt,
            unit_vat: item.unitVat,
            total_ht: item.totalHt,
            total_vat: item.totalVat,
          },
          connection,
        });
        for (const selectedChoice of item.selectedChoices) {
          await repository.insertSnapshot({
            snapshot: buildCustomizationSnapshot({ detailId: detailResult.insertId, item, selection: selectedChoice, timestamp }),
            connection,
          });
        }
      }

      const expiresAt = pendingExternalPayment
        ? formatDate(new Date(timestampDate.valueOf() + reservationTtlMs))
        : null;
      for (const productId of stockProductIds) {
        await repository.insertReservation({
          reservation: {
            order_id: orderId,
            product_id: productId,
            quantity: requirements.get(productId),
            status: "reserved",
            expires_at: expiresAt,
            created: timestamp,
            updated: null,
          },
          connection,
        });
      }

      const loyaltyScope = { connection, shopId: checkout.shopId, orderId };
      if (loyaltyChannel && !loyalty) throw loyaltyUnavailable();
      if (checkout.loyaltyRewardId) {
        const applied = await loyalty.applyCheckoutReward({ ...loyaltyScope,
          ...(checkout.loyaltyMemberId ? { memberId: checkout.loyaltyMemberId } : { customerId: checkout.verifiedCustomer.customerId }),
          expectedMemberId: checkout.verifiedCustomer?.loyaltyPhoneMemberId,
          rewardId: checkout.loyaltyRewardId, confirmed: checkout.loyaltyConfirmed,
          expectedPointsCost: checkout.loyaltyExpectedPointsCost, expectedProgramVersion: checkout.loyaltyProgramVersion,
          expectedDiscountCents: checkout.loyaltyExpectedDiscountCents,
        });
        total = applied.totalCents / 100;
      } else if (checkout.loyaltyMemberId) {
        await loyalty.attachIdentifiedOrder({ ...loyaltyScope, memberId: checkout.loyaltyMemberId });
      } else if (loyalty && checkout.verifiedCustomer) {
        await loyalty.attachCustomerOrder({ ...loyaltyScope, customerId: checkout.verifiedCustomer.customerId });
      } else if (loyalty && phoneProfile) {
        await loyalty.attachProfileOrder({ ...loyaltyScope, customerId: phoneProfile.customer.id });
      }
      if (checkout.paymentMode === 'loyalty_zero_total' && total !== 0) throw invalidRequest('loyalty_zero_total');
      if (hold && cents(total) <= 0) {
        throw new DomainError(409, 'COUNTER_PAYMENT_AMOUNT_REQUIRED', 'Le montant à encaisser doit être positif.');
      }
      const minimumOnlineCents = paymentState.payment_provider === 'mollie' ? input.minimumMollieAmountCents ?? 50 : 50;
      if ((checkout.loyaltyRewardId || loyaltyChannel === 'kiosk') && pendingExternalPayment && cents(total) < minimumOnlineCents) {
        throw new DomainError(409, 'LOYALTY_COUNTER_PAYMENT_REQUIRED', 'Use counter payment for this amount', { minimum_cents: minimumOnlineCents });
      }
      if (paymentState.payment_provider === 'mollie') {
        await input.reserveMollieAttempt({ connection, checkout, orderId, total });
      }
      if (!hold && !pendingExternalPayment && stockProductIds.length) {
        await finalizeReservations({ orderId, status: 'commit', operator: checkout.actorId, connection });
      }
      if (loyalty && paymentState.payment_status === 'paid') await loyalty.settlePaidOrder({ connection,
        shopId: checkout.shopId, orderId, paymentKey: `counter:${orderId}`, paidCents: Math.round(total * 100) });
      const result = {
        orderId,
        ...((hold || (tableQr && repository === sqlRepository)) && { orderNumber }),
        total,
        idempotent_replay: false,
        payment_status: paymentState.payment_status,
      };
      if (isDelivery) {
        const addressSnapshot = { ...deliveryPricing.deliveryQuote.addressSnapshot, ...checkout.deliveryDetails };
        const delivery = await deliveryOrders.createDeliveryForOrder({
          checkout: {
            ...checkout, orderId, orderReference: String(timestampDate.valueOf()).slice(-4).padStart(4, "0"),
            requestHash: payloadHash, actor: deliveryActor, result,
          },
          quote: { ...deliveryPricing.deliveryQuote, addressSnapshot }, connection,
        });
        if (checkout.verifiedCustomer) {
          await queryResult(connection, "UPDATE orders SET customer_account_id=? WHERE shopid=? AND id=?",
            [checkout.verifiedCustomer.customerId, checkout.shopId, orderId]);
          await queryResult(connection, "UPDATE deliveries SET customer_account_id=? WHERE shopid=? AND id=?",
            [checkout.verifiedCustomer.customerId, checkout.shopId, delivery.delivery.id]);
        }
        if (paymentState.payment_status === "paid" && paymentState.payment_provider === "counter") {
          const current = await deliveryOrders.resolveDeliveryOrder({ shopId: checkout.shopId, deliveryId: delivery.delivery.id, connection, forUpdate: true });
          await recordRegisterSettlement({ current, operatorId: checkout.actorId,
            paymentMethod: checkout.paymentMode.slice(COUNTER_PAY_BEFORE_PREFIX.length), connection });
        }
        const customerId = checkout.verifiedCustomer?.customerId || phoneProfile?.customer.id;
        if (customerId && customers) await customers.recordDeliveryAddress({
          shopId: checkout.shopId, customerId, snapshot: addressSnapshot, personal: Boolean(checkout.verifiedCustomer), deliveryId: delivery.delivery.id, connection,
        });
        return { ...result, ...delivery };
      }
      return result;
    };

    try {
      return await runInTransaction(transactionWork);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      if (isDelivery) {
        const replay = await deliveryReplay();
        if (replay) return replay;
        throw new DomainError(409, "DELIVERY_IDEMPOTENCY_CONFLICT", "Checkout token is already used");
      }
      const winner = await repository.findOrderByToken({
        shopId: checkout.shopId,
        token: checkout.clientOrderToken,
      });
      if (!winner) {
        throw new DomainError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "The client order token was already used for another payload",
        );
      }
      return checkoutReplay(winner, checkout, payloadHash);
    }
  };

  return {
    createCheckout,
    async previewLoyaltyCheckout(input) {
      const checkout = validateCheckoutInput({
        ...input, customer: input.customer ?? {},
        paymentMode: 'paiement au comptoir', clientOrderToken: 'loyalty-preview',
        loyaltyMemberId: input.loyaltyMemberId === undefined ? input.memberId : input.loyaltyMemberId,
        loyaltyRewardId: input.loyaltyRewardId === undefined ? input.rewardId : input.loyaltyRewardId,
      }, { preview: true });
      if (checkout.fulfillmentType === 'delivery') throw invalidRequest('fulfillment_type');
      if (checkout.loyaltyRewardId && !allowLegacyRewardCheckout) throw giftRequestRequired();
      return runInTransaction(async connection => {
        await queryResult(connection, 'SELECT id FROM shop WHERE id=? FOR SHARE', [checkout.shopId]);
        const actor = await findCheckoutActor(checkout, connection);
        const servicePoint = await findCheckoutPoint(checkout, connection);
        const channel = loyaltyCheckoutChannel({ checkout, actor, servicePoint });
        const rewardId = checkout.loyaltyRewardId;
        if (!rewardId && channel !== 'kiosk') throw invalidRequest('loyalty_reward');
        assertCheckoutPaymentAuthority({ ...checkout, actor });
        if (!loyalty) throw loyaltyUnavailable();
        if (channel === 'cashier') {
          const profile = await customerPhone?.findExisting({ shopId: checkout.shopId, phone: checkout.customer.phone, connection });
          assertProfileLoyaltyMember(profile, checkout.loyaltyMemberId);
        }
        const { total: subtotalBeforeDiscount, resolvedItems, serverQuote: quote } = await quoteOrderItems({
          ...checkout, connection, allowWeight: channel === 'cashier' && ['counter', 'table'].includes(servicePoint.type),
        });
        const { discount, discountedItems } = priceCheckoutItems({ checkout, quote, resolvedItems, subtotalBeforeDiscount });
        const grossCents = cents(discount.total);
        const lines = discountedItems.map(item => ({
          productId: item.productId, quantity: item.quantity, unitCents: cents(item.unitPrice), totalCents: cents(item.discountedTotal),
        }));
        const reward = await loyalty.previewReward({ connection, shopId: checkout.shopId, memberId: checkout.loyaltyMemberId,
          customerId: checkout.verifiedCustomer?.customerId, expectedMemberId: checkout.verifiedCustomer?.loyaltyPhoneMemberId,
          rewardId, subtotalCents: grossCents, otherDiscountCents: cents(discount.amount), lines,
        });
        return { grossCents, discountCents: reward.discountCents, totalCents: grossCents - reward.discountCents, pointsCost: reward.pointsCost, programVersion: reward.programVersion, rewardId: rewardId || null, eligible: true };
      });
    },
    finalizeReservations,
    releaseExpiredReservations,
  };
};

const checkoutModule = buildCheckoutModule();

module.exports = {
  buildCheckoutController,
  buildCheckoutModule,
  canonicalPayloadHash,
  checkoutCustomerContext,
  createCheckout: checkoutModule.createCheckout,
  previewLoyaltyCheckout: checkoutModule.previewLoyaltyCheckout,
  finalizeReservations: checkoutModule.finalizeReservations,
  normalizeCheckoutRequestBody,
  releaseExpiredReservations: checkoutModule.releaseExpiredReservations,
  resolveCheckoutPaymentState,
};
