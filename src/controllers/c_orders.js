const {
  mAllOrder,
  mDetailOrder,
  mAddOrders,
  mAddDetailOrder,
  mReduceStock,
  mAddNewStocks,
  mUpdateOrders,
  mOrdersbyUserId,
  mArchiveOrder,
  mFindOrderById,
  mAllArchivedOrders,
  mDetailArchivedOrder,
  mDetailArchivedOrderByToken,
  mAllArchivedOrdersWithDetails,
  collectDeliveryOrderPayment,
  findLegacyReadIdentity,
} = require("../modules/m_orders");
const { trustedDeliveryStaff, isNewDelivery } = require("../modules/m_deliveryTracking");
const { normalizeDeliveryAddress } = require("../services/deliveryAddressViews");

const { custom, success, failed } = require("../helpers/response");
const pool = require("../config/dbPool");
const DomainError = require("../helpers/domainError");
const { envJWTKEY } = require("../helpers/env");
const { isMissing, parseMoney } = require("../helpers/money");
const { calculateDiscount } = require("../helpers/discount");
const { ORDER_STATUSES } = require("../helpers/orderStatus");
const { canManageOrderGift } = require("../helpers/middleware/loyaltyAccess");
const orderLoyalty = require("../modules/m_loyalty").buildLoyalty();
const { normalizePaymentMethod } = require("../helpers/paymentMethod");
const { buildOrderDetailStockEntry } = require("../helpers/orderDetailStock");
const {
  buildCashRegisterCollectionFields,
  buildCashRegisterArchiveFields,
  shouldCancelPendingStripePayment,
} = require("../helpers/cashRegisterPayment");
const { getStripe } = require("../config/stripe");
const {
  markPaymentCanceled,
  markPaymentAttemptFailed,
  markPaymentSucceeded,
  markStripeOrderPayAtCounter,
} = require("../modules/m_payments");
const {
  buildCheckoutController,
  createCheckout,
  previewLoyaltyCheckout,
} = require("../modules/m_checkout");
const {
  transitionOrderStatus,
} = require("../modules/m_orderTransitions");
const {
  buildRevenueByDayAndPayment,
  buildDeliverySalesSummary,
} = require("../helpers/orderMetrics");

const jwt = require("jsonwebtoken");
const response = require("../helpers/response");
const { mGetShopInfo } = require("../modules/m_shop");

exports.checkout = buildCheckoutController({
  checkout: { createCheckout },
});
exports.previewLoyaltyCheckout = buildCheckoutController({ checkout: { previewLoyaltyCheckout }, preview: true });

const buildAcceptLoyaltyGiftController = ({ loyalty = orderLoyalty } = {}) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!canManageOrderGift(req)) return custom(res, 403, 'Accès refusé.', null, { code: 'LOYALTY_FORBIDDEN' });
  try {
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
      throw new DomainError(422, 'LOYALTY_INVALID', 'Demande de cadeau fidélité invalide.');
    }
    const gift = await loyalty.acceptGift({ shopId: Number(req.shopid), orderId: req.params.id, actorId: Number(req.id) });
    return success(res, 'Cadeau fidélité accepté.', null, gift);
  } catch (error) {
    if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
    return custom(res, 503, 'Le service fidélité est indisponible.', null, { code: 'LOYALTY_UNAVAILABLE' });
  }
};
exports.buildAcceptLoyaltyGiftController = buildAcceptLoyaltyGiftController;
exports.acceptLoyaltyGift = buildAcceptLoyaltyGiftController();

const requireDeliveryStaff = (req, manualSettlement) => {
  const account = req.currentUser;
  const roles = manualSettlement ? [0, 1] : [0, 1, 4, 5];
  if (req.sessionSubject !== "staff" || !account || Number(account.status) !== 1 ||
    req.id == null || String(account.id) !== String(req.id) || String(account.shopid) !== String(req.shopid) ||
    !roles.includes(Number(account.access))) {
    throw new DomainError(403, "DELIVERY_FORBIDDEN", "Access denied");
  }
};

const moneyOrZero = (value) => {
  const parsed = parseMoney(value);
  return parsed === null ? 0 : parsed;
};

const buildOrderCollectionDiscountFields = (order = {}, discount = {}) => {
  if (
    discount.discountType === undefined &&
    discount.discountValue === undefined
  ) {
    return {};
  }

  const subtotalBeforeDiscount =
    order.subtotal_before_discount == null
      ? moneyOrZero(order.subtotal)
      : moneyOrZero(order.subtotal_before_discount);
  const discountResult = calculateDiscount({
    subtotal: subtotalBeforeDiscount,
    type: discount.discountType || "none",
    value: discount.discountValue || 0,
  });

  return {
    subtotal: discountResult.total,
    subtotal_before_discount: subtotalBeforeDiscount,
    discount_type: discountResult.type,
    discount_value: discountResult.value,
    discount_amount: discountResult.amount,
  };
};

const { isMolliePayment, assertMollieOrderSettled } = require("../helpers/mollieOrderPayment");

const hasPendingStripePayment = (order = {}) =>
  order.payment_provider === "stripe" &&
  order.payment_status === "requires_payment" &&
  order.stripe_payment_intent_id;

const stripePaymentNotSettledError = () => new DomainError(
  409,
  "STRIPE_PAYMENT_NOT_SETTLED",
  "Le paiement Stripe ne peut pas etre confirme pour cette commande.",
);

const cancelPendingStripePayment = async (order) => {
  if (!hasPendingStripePayment(order)) return;

  const stripe = getStripe();
  const paymentIntentId = order.stripe_payment_intent_id;
  const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

  if (paymentIntent.status === "succeeded") {
    throw new Error("Le paiement est deja confirme par Stripe.");
  }

  if (paymentIntent.status !== "canceled") {
    await stripe.paymentIntents.cancel(paymentIntentId);
  }

  return paymentIntentId;
};

const buildPendingStripeArchiveSync = ({
  getStripe: getStripeClient = getStripe,
  markPaymentSucceeded: commitSucceededPayment = markPaymentSucceeded,
  markStripeOrderPayAtCounter: commitPayAtCounter = markStripeOrderPayAtCounter,
  findOrderById = mFindOrderById,
} = {}) => async (order) => {
  assertMollieOrderSettled(order);
  if (!shouldCancelPendingStripePayment(order)) {
    if (order.payment_provider === "stripe" && order.payment_status !== "paid") {
      throw new Error("Commande Stripe annulee ou echouee non encaissable");
    }
    return order;
  }

  const stripe = getStripeClient();
  const paymentIntentId = order.stripe_payment_intent_id;
  const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

  if (paymentIntent.status === "succeeded") {
    const charge = paymentIntent.latest_charge
      ? await stripe.charges.retrieve(paymentIntent.latest_charge)
      : null;
    const transition = await commitSucceededPayment(paymentIntent, charge);
    if (!transition || (!transition.paid && !transition.alreadyPaid)) {
      throw stripePaymentNotSettledError();
    }

    const refreshedOrders = await findOrderById(order.id, order.shopid);
    const refreshedOrder = refreshedOrders[0];
    if (!refreshedOrder || refreshedOrder.payment_status !== "paid") {
      throw stripePaymentNotSettledError();
    }
    return refreshedOrder;
  }

  const canceledIntent = paymentIntent.status === "canceled"
    ? paymentIntent : await stripe.paymentIntents.cancel(paymentIntentId);
  if (!canceledIntent || canceledIntent.status !== "canceled") {
    throw stripePaymentNotSettledError();
  }

  const transition = await commitPayAtCounter(order.id, order.shopid, paymentIntentId);
  if (!transition || transition.ignored) {
    throw stripePaymentNotSettledError();
  }
  const refreshedOrders = await findOrderById(order.id, order.shopid);
  return refreshedOrders[0] || order;
};

const syncPendingStripeBeforeCashRegisterArchive = buildPendingStripeArchiveSync();
exports.buildPendingStripeArchiveSync = buildPendingStripeArchiveSync;

const withoutInternalCustomerProfile = row => {
  const result = { ...row };
  delete result.customer_profile_id;
  return result;
};

const isQrTableRead = req => req.sessionSubject === "service_point" && req.orderSource === "table_qr";
const serializePublicOrder = row => {
  const result = withoutInternalCustomerProfile(row);
  delete result.client_order_token;
  delete result.client_order_payload_hash;
  return result;
};

const readOrders = async (req, res, servicePointId) => {
  try {
    const options = { omitNewDeliveries: !trustedDeliveryStaff(req) };
    const tableQr = isQrTableRead(req);
    if (tableQr && !req.servicePointId) return custom(res, 403, "Session table requise.");
    const rows = tableQr
      ? await mOrdersbyUserId(req.servicePointId, req.shopid, { ...options, tableQrOnly: true })
      : servicePointId !== undefined
        ? await mOrdersbyUserId(servicePointId, req.shopid, options)
        : await mAllOrder(req.shopid, {
          ...options,
          includePendingSplits: req.query?.includePendingSplits === "1" &&
            req.sessionSubject === "staff" && [0, 1].includes(req.access),
        });
    return success(res, "Commandes récupérées.", null,
      rows.map(req.sessionSubject === "service_point" ? serializePublicOrder : withoutInternalCustomerProfile));
  } catch (error) {
    return failed(res, "Erreur serveur.", error.message);
  }
};

exports.allOrder = async (req, res) => {
  return readOrders(req, res);
};
exports.terminalPrepayment = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    return custom(res, 404, "Commande introuvable.", null, null);
  }

  try {
    const [[order]] = await pool.query(
      `SELECT o.id, o.ordernumber, o.status, o.customer, o.subtotal, o.subtotal_before_discount,
              o.discount_type, o.discount_value, o.discount_amount, o.is_takeaway,
              o.created, o.finished, o.payment, o.payment_status, o.payment_provider,
              o.operator, o.taken_by_user_id, o.taken_by_name, o.service_point_id,
              o.order_source, o.remark, service_point.name AS service_point_name,
              o.stripe_terminal_payment_id,
              IF(terminal.status = 'succeeded', allocation.amount_cents, NULL) AS stripe_terminal_amount_cents,
              terminal.mollie_payment_id AS provider_payment_id,
              terminal.mollie_terminal_id AS provider_terminal_id,
              terminal.reader_label AS terminal_reader_label,
              pending.id AS pending_terminal_payment_id, pending.provider AS terminal_provider
       FROM orders o
       LEFT JOIN service_points service_point ON service_point.id = o.service_point_id AND service_point.shopid = o.shopid
       LEFT JOIN stripe_terminal_payments pending ON pending.shopid = o.shopid AND pending.id = (
         SELECT active.id FROM stripe_terminal_payment_orders a
         JOIN stripe_terminal_payments active ON active.id = a.terminal_payment_id AND active.shopid = a.shopid
         WHERE a.shopid = o.shopid AND a.order_id = o.id AND active.status IN ('creating', 'processing')
         ORDER BY active.id DESC LIMIT 1)
       LEFT JOIN stripe_terminal_payment_orders allocation ON allocation.order_id = o.id
         AND allocation.shopid = o.shopid AND allocation.terminal_payment_id = o.stripe_terminal_payment_id
       LEFT JOIN stripe_terminal_payments terminal ON terminal.id = allocation.terminal_payment_id
         AND terminal.shopid = allocation.shopid
       WHERE o.shopid = ? AND o.id = ? AND COALESCE(o.taken_by_user_id, o.operator) = ?
         AND o.counter_checkout_hold = 'terminal'`,
      [req.shopid, orderId, req.id],
    );
    return order
      ? success(res, "Commande trouvée.", null, order)
      : custom(res, 404, "Commande introuvable.", null, null);
  } catch (error) {
    return failed(res, "Impossible de charger l’encaissement.", "TERMINAL_INTERNAL_ERROR");
  }
};

exports.ordersbyUserId = async (req, res) => {
  return readOrders(req, res, req.query.servicePointId || req.query.userId || null);
};
const buildPendingStripeOrderSync = ({
  getStripe: getStripeClient = getStripe,
  markPaymentSucceeded: commitSucceededPayment = markPaymentSucceeded,
  markPaymentAttemptFailed: commitPaymentAttempt = markPaymentAttemptFailed,
  logger = console,
} = {}) => async (order) => {
  if (order.payment_provider !== "stripe"
    || order.payment_status !== "requires_payment"
    || !order.stripe_payment_intent_id) return false;

  try {
    const stripe = getStripeClient();
    const paymentIntent = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
    if (paymentIntent.id !== order.stripe_payment_intent_id) return false;

    if (paymentIntent.status === "succeeded") {
      const charge = paymentIntent.latest_charge
        ? await stripe.charges.retrieve(paymentIntent.latest_charge)
        : null;
      await commitSucceededPayment(paymentIntent, charge);
      return true;
    }

    await commitPaymentAttempt(paymentIntent);
  } catch (error) {
    logger.error("Stripe order detail reconciliation failed", {
      order_id: order.id,
      shop_id: order.shopid,
      stripe_payment_intent_id: order.stripe_payment_intent_id,
      message: error.message,
    });
  }

  return false;
};
const buildDetailOrderController = ({ archived = false, findIdentity = findLegacyReadIdentity,
  readDetails = archived ? mDetailArchivedOrder : mDetailOrder,
  syncPendingStripeOrder = buildPendingStripeOrderSync(),
  customerPhone = require('../modules/m_customerPhone').buildCustomerPhoneService(),
  loyalty = orderLoyalty,
  readDelivery = require('../modules/m_deliveryOrders').resolveDeliveryOrder,
  addressViews = require('../services/deliveryAddressViews').buildDeliveryAddressViews() } = {}) => async (req, res) => {
  const id = req.params.id;
  try {
    const managesGift = canManageOrderGift(req);
    const identity = await findIdentity({ id, shopId: req.shopid, ...(archived && { archived: true }),
      ...(!archived && managesGift && { includeLoyaltyGift: true }) });
    if (!identity) return custom(res, 404, "Commande introuvable.", null, null);
    const tableQr = isQrTableRead(req);
    if (tableQr && (!req.servicePointId || String(identity.shopid) !== String(req.shopid) ||
        String(identity.service_point_id) !== String(req.servicePointId) || identity.order_source !== "table_qr")) {
      return custom(res, 404, "Commande introuvable.");
    }
    if (isNewDelivery(identity) && (!trustedDeliveryStaff(req) || (archived && String(identity.shopid) !== String(req.shopid)))) {
      return custom(res, 404, "Commande introuvable.", null, null);
    }
    let rows = await readDetails(id, req.shopid);
    if (!rows.length) return custom(res, 404, "Commande introuvable.", null, null);
    if (!archived && await syncPendingStripeOrder(rows[0])) {
      rows = await readDetails(id, req.shopid);
    }
    const shopId = Number(req.shopid);
    const sameShop = String(identity.shopid) === String(req.shopid) && rows.every(row => String(row.shopid) === String(req.shopid));
    const profileAllowed = sameShop && managesGift;
    const first = rows[0];
    const readDestination = async () => {
      if (!sameShop || !trustedDeliveryStaff(req) || first.delivery_id == null) return null;
      const context = await readDelivery({ shopId, deliveryId: String(first.delivery_id) });
      const dossier = context?.delivery;
      if (!dossier) return null;
      const { address_snapshot: stored, contact_snapshot: contact } = dossier;
      const recipient = typeof contact === 'string' ? JSON.parse(contact) : contact;
      const phone = typeof recipient?.phone === 'string' ? recipient.phone.trim() : '';
      if (!stored) return { phone };
      const source = normalizeDeliveryAddress(typeof stored === 'string' ? JSON.parse(stored) : stored);
      const { addressSnapshot } = await addressViews.hydrate({ shopId, addressSnapshot: source });
      const fields = ['street', 'postalCode', 'city', 'complement', 'apartment', 'building', 'floor', 'intercom', 'instructions'];
      const destination = Object.fromEntries(fields.filter(key => typeof addressSnapshot?.[key] === 'string' && addressSnapshot[key].trim())
        .map(key => [key, addressSnapshot[key]]));
      if (addressSnapshot?.provider === 'google_places' && destination.street) destination.provider = 'google_places';
      return { address: destination, phone };
    };
    const destinationRead = readDestination();
    const phone = String(first.phone ?? '').trim();
    const profileRead = async () => {
      if (!profileAllowed) return null;
      if (first.customer_profile_id) return customerPhone.getSummary({ shopId, customerId: String(first.customer_profile_id) });
      const number = phone || (await destinationRead)?.phone;
      return number ? customerPhone.findExisting({ shopId, phone: number }) : null;
    };
    const giftRead = !archived && profileAllowed && Number(identity.has_loyalty_gift) === 1
      ? loyalty.readGiftRequest({ shopId, orderId: id }) : null;
    const [clientProfile, destination, loyaltyGiftRequest] = await Promise.all([profileRead(), destinationRead, giftRead]);
    const response = rows.map((row, index) => {
      const result = req.sessionSubject === "service_point" ? serializePublicOrder(row) : withoutInternalCustomerProfile(row);
      if (clientProfile) result.clientProfile = clientProfile;
      if (index === 0 && loyaltyGiftRequest) result.loyaltyGiftRequest = loyaltyGiftRequest;
      if (index === 0 && destination?.address) result.deliveryAddress = destination.address;
      if (index === 0 && !phone && destination?.phone) result.phone = destination.phone;
      return result;
    });
    return success(res, "Détail de la commande récupéré.", null, response);
  } catch (error) { return failed(res, "Erreur serveur.", error.message); }
};
exports.buildDetailOrderController = buildDetailOrderController;
exports.buildPendingStripeOrderSync = buildPendingStripeOrderSync;
exports.detailOrder = buildDetailOrderController();
exports.addOrder = async (req, res) => {
  const body = req.body;
  if ((typeof body.fulfillment_type === "string"
    && body.fulfillment_type.trim().toLowerCase() === "delivery")
    || ["delivery_quote_token", "address_resolution_token", "delivery_confirmation_secret", "delivery_id"]
      .some((key) => Object.prototype.hasOwnProperty.call(body, key))) {
    return custom(res, 409, "Utilisez le checkout pour une livraison.", null, {
      code: "DELIVERY_CHECKOUT_REQUIRED",
    });
  }
  const subtotal = parseMoney(body.subtotal);
  const shopRows = await mGetShopInfo(req.shopid).catch((error) => {
    failed(res, "Erreur serveur.", error.message);
    return null;
  });
  if (!shopRows) return;

  const kitchenClosed = shopRows?.[0]?.kitchen_closed;
  if ([true, 1, "1", "true"].includes(kitchenClosed)) {
    return custom(
      res,
      422,
      "La cuisine est fermee, les nouvelles commandes sont bloquees.",
      null,
      null,
    );
  }

  if (
    !body.customer ||
    !body.customerID ||
    // !body.operator ||
    isMissing(body.subtotal) ||
    subtotal === null ||
    !body.payment ||
    !body.status
  ) {
    custom(res, 400, "Requête invalide.", null, null);
  } else {
    const timestamp = new Date().valueOf().toString();
    const randomValue = Math.floor(Math.random() * 100)
      .toString()
      .padStart(2, "0"); // génère un nombre aléatoire entre 00 et 99
    const combinedValue = timestamp + randomValue;
    const orderNumber = combinedValue.slice(-4); // prend les 4 derniers chiffres de la valeur combinée
    const data = {
      ordernumber: orderNumber,
      customer: body.customer,
      customerID: body.customerID,
      operator: body.operator,
      subtotal,
      payment: normalizePaymentMethod(body.payment),
      remark: body.remark,
      phone: body.phone,
      status: body.status,
      created: new Date().toISOString().slice(0, 19).replace("T", " "),
      finished: new Date().toISOString().slice(0, 19).replace("T", " "),
      shopid: req.shopid,
    };
    mAddOrders(data)
      .then((response) => {
        custom(res, 201, "Commande créée avec succès.", null, response);
      })
      .catch((error) => {
        failed(res, "Erreur serveur.", error.message);
      });
  }
};
const buildDeleteOrderController = ({
  findOrderById = mFindOrderById,
  archiveOrder = mArchiveOrder,
} = {}) => async (req, res) => {
  const id = req.params.id;
  console.log("DELETE orders", id);

  try {
    const orders = await findOrderById(id, req.shopid);
    if (!orders.length) {
      return custom(res, 404, "Commande introuvable.", null, null);
    }

    const response = await archiveOrder(id, undefined, req.shopid, {
      hiddenFromHistory: true,
      hiddenByUserId: req.id,
    });
    if (response.affectedRows) {
      return success(res, "Commande supprimee avec succes.", null, null);
    }

    return custom(res, 404, "Commande introuvable.", null, null);
  } catch (error) {
    console.log(error);
    if (error instanceof DomainError) {
      return custom(res, error.status, error.message, null, { code: error.code });
    }
    return failed(res, "Erreur serveur.", error.message);
  }
};
exports.buildDeleteOrderController = buildDeleteOrderController;
exports.deleteOrder = buildDeleteOrderController();
exports.addDetailOrder = (req, res) => {
  if (req.body.weight_grams !== undefined || req.body.weightGrams !== undefined) {
    return custom(res, 409, "Utilisez la caisse pour une pesée.", null, { code: "DETAIL_CHECKOUT_REQUIRED" });
  }
  const orderid = req.body.orderid;
  const productid = req.body.productid;
  const price = parseMoney(req.body.price);
  const qty = req.body.qty;
  const total = parseMoney(req.body.total);
  const operator = req.body.operator;
  const customizationList = req.body.customizationList;

  console.log("Liste des customization", req.body?.customizationList);

  if (
    !orderid ||
    !productid ||
    price === null ||
    !qty ||
    total === null ||
    !operator
  ) {
    custom(res, 400, "Requête invalide.", null, null);
  } else {
    if (!req.shopid) return custom(res, 404, "Commande introuvable.", null, null);
    return mFindOrderById(orderid, req.shopid)
      .then((orders) => {
        if (!orders.length) return custom(res, 404, "Commande introuvable.", null, null);
        const order = orders[0];
        if (order.counter_checkout_hold) {
          return custom(res, 409, "Cette commande doit être modifiée depuis la caisse.", null, {
            code: "COUNTER_PREPAYMENT_PENDING",
          });
        }
        if (order.delivery_id != null || order.fulfillment_type === "delivery") {
          return custom(res, 409, "Utilisez le checkout pour une livraison.", null, {
            code: "DELIVERY_CHECKOUT_REQUIRED",
          });
        }
        const dataDetail = {
          orderid,
          productid,
          price,
          qty,
          total,
        };
        return mAddDetailOrder(dataDetail, customizationList)
          .then(() => {
            mReduceStock(qty, productid)
              .then(() => {
                const addStock = buildOrderDetailStockEntry({
                  productid,
                  qty,
                  operator,
                });
                mAddNewStocks(addStock)
                  .then(() => {
                    success(res, "Détail de commande ajouté avec succès.", null, null);
                  })
                  .catch((error) => {
                    failed(res, "Erreur serveur.", error.message);
                  });
              })
              .catch((error) => {
                failed(res, "Erreur serveur.", error.message);
              });
          })
          .catch((error) => {
            if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
            failed(res, "Erreur serveur.", error.message);
          });
      })
      .catch((error) => {
        failed(res, "Erreur serveur.", error.message);
      });
  }
};
const buildUpdateOrderController = ({
  transitionOrderStatus: transitionStatus = transitionOrderStatus,
  cancelPendingStripePayment: syncCanceledPayment = cancelPendingStripePayment,
  markPaymentCanceled: settleCanceledPayment = markPaymentCanceled,
} = {}) => async (req, res) => {
  const orderId = Number(req.params.id);
  const shopId = Number(req.shopid);
  const operator = Number(req.id);
  const nextStatus = Number(req.body.status);
  if (!operator || !nextStatus) {
    return custom(res, 400, "Requête invalide.", null, null);
  }

  let cancellationError;
  try {
    const { result } = await transitionStatus({
      orderId,
      shopId,
      operator,
      nextStatus,
      ...(nextStatus === ORDER_STATUSES.CANCELED && {
        beforeTransition: async ({ order, connection }) => {
          try {
            const paymentIntentId = await syncCanceledPayment(order);
            if (paymentIntentId) {
              await settleCanceledPayment(
                paymentIntentId,
                { connection, order },
              );
            }
          } catch (error) {
            cancellationError = error;
            throw error;
          }
        },
      }),
    });
    if (!result.affectedRows) {
      return custom(res, 404, "Commande introuvable.", null, null);
    }
    return success(res, "Commande mise à jour avec succès.", null, null);
  } catch (error) {
    if (error === cancellationError) {
      return failed(
        res,
        "Erreur lors de l'annulation du paiement Stripe.",
        error.message,
      );
    }
    if (error instanceof DomainError) {
      return custom(res, error.status, error.message, null, { code: error.code });
    }
    return failed(res, "Erreur serveur.", error.message);
  }
};

exports.buildUpdateOrderController = buildUpdateOrderController;
exports.updateOrder = buildUpdateOrderController();

exports.collectOrderPayment = async (req, res) => {
  const id = req.params.id;
  let deliveryOrder = false;

  try {
    const orders = await mFindOrderById(id, req.shopid);
    if (!orders.length) {
      return custom(res, 404, "Commande introuvable.", null, null);
    }

    assertMollieOrderSettled(orders[0]);
    if (isMolliePayment(orders[0])) {
      throw new DomainError(409, "MOLLIE_PAYMENT_ALREADY_HANDLED", "Cette commande est gérée par son paiement Mollie.");
    }
    deliveryOrder = orders[0].delivery_id != null || orders[0].fulfillment_type === "delivery";
    if (deliveryOrder) requireDeliveryStaff(req, true);
    const result = deliveryOrder ? await collectDeliveryOrderPayment({
      orderId: id, shopId: req.shopid, paymentMethod: req.body.payment_method, operatorId: req.id,
      discount: { discountType: req.body.discount_type, discountValue: req.body.discount_value },
    }) : await mUpdateOrders(
      {
        ...buildCashRegisterCollectionFields(req.body.payment_method),
        ...buildOrderCollectionDiscountFields(orders[0], {
          discountType: req.body.discount_type,
          discountValue: req.body.discount_value,
        }),
      },
      id,
    );
    if (!result.affectedRows) {
      return custom(res, 404, "Commande introuvable.", null, null);
    }

    return success(res, "Commande encaissée avec succès.", null, null);
  } catch (error) {
    if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
    if (String(error.message || "").includes("Moyen de paiement requis")) {
      return custom(res, 422, error.message, null, null);
    }
    return deliveryOrder ? failed(res, "Impossible d'encaisser la livraison.") : failed(res, "Erreur serveur.", error.message);
  }
};

const buildArchiveOrderController = ({
  findOrderById = mFindOrderById,
  syncPendingStripeBeforeCashRegisterArchive: syncPendingStripe = (
    syncPendingStripeBeforeCashRegisterArchive
  ),
  archiveOrder = mArchiveOrder,
} = {}) => async (req, res) => {
  const id = req.params.id;
  const payment_method = req.body.payment_method;
  const discount = {
    discountType: req.body.discount_type,
    discountValue: req.body.discount_value,
  };
  console.log("ON archive :", id);
  let terminalOrder = false;
  let deliveryOrder = false;

  try {
    const orders = await findOrderById(id, req.shopid);
    if (!orders.length) {
      return custom(res, 404, "Commande introuvable.", null, null);
    }

    terminalOrder = orders[0].stripe_terminal_payment_id != null;
    deliveryOrder = orders[0].delivery_id != null || orders[0].fulfillment_type === "delivery";
    if (deliveryOrder) requireDeliveryStaff(req, !["paid", "refunded"].includes(orders[0].payment_status));
    if (terminalOrder) buildCashRegisterArchiveFields({ order: orders[0] });
    else if (!deliveryOrder) await syncPendingStripe(orders[0]);

    const response = await archiveOrder(id, payment_method, req.shopid, discount, req.id);
    if (response.affectedRows) {
      return success(res, "Commande archivée avec succès.", null, null);
    }

    return custom(res, 404, "Commande introuvable.", null, null);
  } catch (error) {
    if (deliveryOrder) {
      if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
      return failed(res, "Impossible d'archiver la livraison.");
    }
    if (terminalOrder) {
      if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
      return failed(res, "Impossible d'archiver la commande payee sur le terminal.");
    }
    if (error instanceof DomainError && [
      "STRIPE_PAYMENT_NOT_SETTLED", "MOLLIE_PAYMENT_NOT_SETTLED", "COUNTER_PREPAYMENT_PENDING", "COUNTER_PREPAYMENT_NOT_FINISHED",
    ].includes(error.code)) {
      return custom(res, error.status, error.message, null, { code: error.code });
    }
    if (String(error.message || "").includes("Moyen de paiement requis")) {
      return custom(res, 422, error.message, null, null);
    }

    return failed(res, "Erreur serveur.", error.message);
  }
};

exports.buildArchiveOrderController = buildArchiveOrderController;
exports.archiveOrder = buildArchiveOrderController();

exports.allArchivedOrders = async (req, res) => {
  console.log("Controler History");
  mAllArchivedOrders(req.shopid, { omitNewDeliveries: !trustedDeliveryStaff(req) })
    .then((response) => {
      success(res, "Commandes récupérées.", null, response.map(withoutInternalCustomerProfile));
    })
    .catch((error) => {
      failed(res, "Erreur serveur.", error.message);
    });
};

exports.detailArchivedOrder = buildDetailOrderController({ archived: true });
exports.orderByToken = async (req, res) => {
  const token = req.params.id;
  try {
    const response = await mDetailArchivedOrderByToken(token);
    if (response.length > 0) {
      const [shopInfo] = await require('../config/dbPool').query(
        `SELECT id, shop_name, shop_mail, shop_phone, shop_adress, shop_description,
          shop_profile_image, shop_siret, shop_naf, shop_vat_number, activate_tva,
          receipt_review_qr_url, receipt_review_qr_label, cash_register_number
         FROM shop WHERE id = ?`, [response[0].shopid]);
      const data = { orderDetail: response, shopInfo };
      success(res, "Détail de la commande récupéré.", null, data);
    } else {
      failed(res, "Ticket introuvable.", "Aucun Ticket Dispo", 404);
    }
  } catch (error) {
    failed(res, "Ticket indisponible.");
  }
};

const { mGetStandaloneReportPayments, standalonePaymentSummary, standaloneReportEntries } = require('../modules/m_terminalReports');
const { orderPaymentEntries } = require('../helpers/paymentMethod');

exports.metrics = async (req, res) => {

  const shopId = req.shopid || req.query.shopid; // Sécurité
  let { from, to } = req.query;

  if (!from) {
    console.warn("Paramètre 'from' manquant, utilisation de la date du jour");
    from = new Date().toISOString().split("T")[0]; // date du jour
  }

  if (!to) {
    console.warn("Paramètre 'to' manquant, utilisation de la date du jour");
    to = from; // tu peux modifier selon la logique métier
  }

  const allOrders = await mAllArchivedOrdersWithDetails(shopId, from, to);
  const standalone = await mGetStandaloneReportPayments({ shopId, from, to });
  const standaloneSummary = standalonePaymentSummary(standalone);
  const receiptEntries = [...allOrders.flatMap(orderPaymentEntries), ...standaloneReportEntries(standalone)];
  let metrics = {
    totalRevenue: Number(
      allOrders
        .reduce((total, current) => {
          return total + moneyOrZero(current.subtotal); // ou current.prix_total selon ton champ
        }, standaloneSummary.total)
        .toFixed(2),
    ),
    totalOrders: allOrders.length,
    standalonePaymentsCount: standaloneSummary.count,
    standalonePaymentsRevenue: standaloneSummary.total,
  };

  metrics.averageOrder =
    metrics.totalOrders > 0
      ? Number((allOrders.reduce((total, order) => total + moneyOrZero(order.subtotal), 0) / metrics.totalOrders).toFixed(2))
      : 0;

  metrics.averageOrderPreparationTime =
    getAverageOrderPreparationTime(allOrders);

  metrics.paymentsSummary = getPaymentsSummary(receiptEntries);
  metrics.revenueByDayAndPayment = buildRevenueByDayAndPayment(
    receiptEntries,
    from,
    to,
  );
  metrics.topProducts = getTopProducts(allOrders);
  Object.assign(metrics, buildDeliverySalesSummary(allOrders));
  // TODO: ta logique de récupération des métriques ici
  res.json({
    message: "Métriques récupérées avec succès",
    shopId,
    from,
    to,
    data: metrics, // mets ici les données récupérées
  });
};

function getPaymentsSummary(orders) {
  const paymentTotals = {};
  let totalPayments = 0;

  for (const order of orders) {
    const type = normalizePaymentMethod(order.payment, order.payment_provider);
    const montant = moneyOrZero(order.subtotal);

    if (!paymentTotals[type]) {
      paymentTotals[type] = 0;
    }

    paymentTotals[type] += montant;
    totalPayments += montant;
  }

  const result = [];

  for (const type in paymentTotals) {
    const amount = Number(paymentTotals[type].toFixed(2));
    const percentage =
      totalPayments > 0
        ? Number(((amount / totalPayments) * 100).toFixed(1))
        : 0;

    result.push({ name: type, amount, percentage });
  }

  return result;
}

function getTopProducts(allOrders) {
  const productStats = {};

  for (const order of allOrders) {
    if (!order.details || !Array.isArray(order.details)) continue;

    for (const item of order.details) {
      const name = item.name || "inconnu";
      const qty = Number(item.qty || 0);
      const revenue = moneyOrZero(item.total);

      if (!productStats[name]) {
        productStats[name] = {
          name,
          qty: 0,
          revenue: 0,
        };
      }

      productStats[name].qty += qty;
      productStats[name].revenue += revenue;
    }
  }

  // Convertir en tableau et trier par quantité ou revenu
  const topProducts = Object.values(productStats)
    .map((p) => ({
      ...p,
      revenue: Number(p.revenue.toFixed(2)),
    }))
    .sort((a, b) => b.qty - a.qty); // Tri par quantité vendue

  return topProducts;
}

function getAverageOrderPreparationTime(orders) {
  const validOrders = orders.filter(
    (o) =>
      o.created && o.finished && new Date(o.finished) > new Date(o.created),
  );

  if (validOrders.length === 0) return 0;

  const totalMinutes = validOrders.reduce((sum, order) => {
    const start = new Date(order.created);
    const end = new Date(order.finished);
    const diffMs = end - start;
    const diffMin = diffMs / 60000;
    return sum + diffMin;
  }, 0);

  return Number((totalMinutes / validOrders.length).toFixed(1));
}
