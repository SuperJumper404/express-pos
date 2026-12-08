const { getStripe } = require("../config/stripe");
const {
  envSTRIPEPUBLISHABLEKEY,
  envSTRIPEREFRESHURL,
  envSTRIPERETURNURL,
  envSTRIPEWEBHOOKSECRET,
  envSTRIPEPAYMENTMETHODCONFIGURATIONID,
} = require("../helpers/env");
const DomainError = require("../helpers/domainError");
const { ORDER_STATUSES } = require("../helpers/orderStatus");
const { custom, failed, success } = require("../helpers/response");
const {
  isStripePaymentAllowed,
  isStripeRequiredBeforeOrder,
  QR_PAYMENT_WINDOW_MS,
} = require("../helpers/qrPaymentMode");
const {
  buildDestinationPaymentIntentParams,
  toStripeAmount,
} = require("../helpers/stripePayment");
const { realFeesEnabled, readSettlementTerms, refundTransferParams } = require("../helpers/stripeSettlement");
const { enqueueStripeSettlementEvent } = require("../services/stripeSettlements");
const {
  mGetShopInfo,
  mUpdateStripeAccount,
} = require("../modules/m_shop");
const {
  cancelProvisionalStripeOrder,
  getPaidOrderForRefund,
  getPendingStripeOrderForCounter,
  getStripeOrderForCancellation,
  markPaymentAttemptFailed,
  markPaymentCanceled,
  markPaymentProcessing,
  markPaymentSucceeded,
  markStripeOrderPayAtCounter,
  persistPaymentIntentForOrder,
  persistReplacementPaymentIntent,
  recordRefundState,
  reconcileStripeRefund,
} = require("../modules/m_payments");
const {
  createCheckout,
  normalizeCheckoutRequestBody,
} = require("../modules/m_checkout");
const {
  findQrCheckout, isTableCheckout, normalizeToken, qrCheckoutView, useStripeDefaultMethods,
} = require("../modules/m_qrCheckoutRecovery");

const getBaseUrl = (req) => `${req.protocol}://${req.get("host")}`;
const { mFindOrderById, findCommercialOrderById } = require("../modules/m_orders");
const deliveryOrders = require("../modules/m_deliveryOrders");
const { buildStripeTerminalModule } = require("../modules/m_stripeTerminal");
const { buildStripeTerminalWebhookHandler, retryTerminalTransaction } = require("../services/stripeTerminalWebhooks");

const getTerminalStore = () => {
  const connection = require("../config/dbPool");
  const { withTransaction } = require("../helpers/withTransaction");
  return {
    ...buildStripeTerminalModule({ connection }),
    withTransaction: (work) => withTransaction((transaction) => work(
      {
        ...buildStripeTerminalModule({ connection: transaction }),
        finalizeKioskPaymentSucceeded: buildStripeTerminalModule({
          connection: transaction, loyalty: require("../modules/m_loyalty").buildLoyalty(),
        }).finalizeKioskPaymentSucceeded,
      },
    )),
  };
};
const handleTerminalWebhookEvent = (event) => buildStripeTerminalWebhookHandler({
  terminalStore: getTerminalStore(), stripe: { get paymentIntents() { return getStripe().paymentIntents; } },
})(event);
const handleDeliveryCheckoutEvent = require("../services/deliveryCheckoutPayments").buildDeliveryCheckoutPayments().webhook;

const syncStripeAccountStatus = async (shop, stripeAccount) => {
  const status = {
    stripe_account_id: stripeAccount.id,
    stripe_onboarding_complete:
      stripeAccount.details_submitted &&
      stripeAccount.charges_enabled &&
      stripeAccount.payouts_enabled,
    stripe_charges_enabled: stripeAccount.charges_enabled,
    stripe_payouts_enabled: stripeAccount.payouts_enabled,
  };

  await mUpdateStripeAccount(shop.id, status);
  return status;
};

exports.createConnectOnboardingLink = async (req, res) => {
  try {
    const stripe = getStripe();
    const rows = await mGetShopInfo(req.shopid);
    const shop = rows[0];
    if (!shop) {
      return custom(res, 404, "Restaurant introuvable.", null, null);
    }

    let stripeAccountId = shop.stripe_account_id;
    if (!stripeAccountId) {
      const account = await stripe.accounts.create({
        type: "express",
        country: "FR",
        email: shop.admin_mail || shop.shop_mail,
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
        business_profile: {
          name: shop.shop_name,
        },
      });
      stripeAccountId = account.id;
      await syncStripeAccountStatus(shop, account);
    } else {
      const account = await stripe.accounts.retrieve(stripeAccountId);
      await syncStripeAccountStatus(shop, account);
    }

    const fallbackUrl = `${getBaseUrl(req)}/settings`;
    const accountLink = await stripe.accountLinks.create({
      account: stripeAccountId,
      refresh_url: envSTRIPEREFRESHURL || fallbackUrl,
      return_url: envSTRIPERETURNURL || fallbackUrl,
      type: "account_onboarding",
    });

    success(res, "Lien Stripe Connect genere.", null, {
      url: accountLink.url,
      stripe_account_id: stripeAccountId,
    });
  } catch (error) {
    failed(res, "Erreur Stripe Connect.", error.message);
  }
};

exports.getConnectStatus = async (req, res) => {
  try {
    const rows = await mGetShopInfo(req.shopid);
    const shop = rows[0];
    if (!shop) {
      return custom(res, 404, "Restaurant introuvable.", null, null);
    }

    if (!shop.stripe_account_id) {
      return success(res, "Stripe non connecte.", null, {
        connected: false,
        onboarding_complete: false,
        charges_enabled: false,
        payouts_enabled: false,
      });
    }

    const account = await getStripe().accounts.retrieve(shop.stripe_account_id);
    const status = await syncStripeAccountStatus(shop, account);

    success(res, "Statut Stripe Connect recupere.", null, {
      connected: true,
      onboarding_complete: Boolean(status.stripe_onboarding_complete),
      charges_enabled: Boolean(status.stripe_charges_enabled),
      payouts_enabled: Boolean(status.stripe_payouts_enabled),
      stripe_account_id: status.stripe_account_id,
    });
  } catch (error) {
    failed(res, "Erreur lors de la recuperation du statut Stripe.", error.message);
  }
};

const stripeConfigForCheckout = order => typeof order?.stripe_config === "string"
  ? JSON.parse(order.stripe_config) : order?.stripe_config;

const requirePendingStripeQrCheckout = order => {
  const view = qrCheckoutView(order);
  if (view.state !== "payment_pending") {
    throw new DomainError(409, view.state === "closed" ? "QR_CHECKOUT_CLOSED" : "QR_CHECKOUT_ALREADY_ACCEPTED",
      "Cette commande a déjà été traitée.", view);
  }
  if (view.paymentProvider !== "stripe") {
    throw new DomainError(409, "IDEMPOTENCY_KEY_REUSED", "Le moyen de paiement est déjà fixé.");
  }
  return view;
};

const buildQrTablePaymentIntentController = ({
  getShopInfo = mGetShopInfo,
  createCheckout: createStripeCheckout = createCheckout,
  resolveDeliveryOrder = deliveryOrders.resolveDeliveryOrder,
  getStripe: getStripeClient = getStripe,
  persistPaymentIntentForOrder: persistPaymentIntent = persistPaymentIntentForOrder,
  cancelProvisionalStripeOrder: cancelProvisional = cancelProvisionalStripeOrder,
  findQrCheckout: findTableCheckout = findQrCheckout,
  useStripeDefaultMethods: saveDefaultMethods = useStripeDefaultMethods,
  isStripePaymentAllowed: stripePaymentAllowed = isStripePaymentAllowed,
  publishableKey = envSTRIPEPUBLISHABLEKEY,
  paymentMethodConfigurationId = envSTRIPEPAYMENTMETHODCONFIGURATIONID,
  logger = console,
} = {}) => async (req, res) => {
  let provisionalOrderId = null;
  let paymentIntent = null;
  let deliveryOrder = false;
  let tableCheckout = false;
  const logFailure = (message, error) => {
    if (deliveryOrder || tableCheckout) logger.error(message);
    else logger.error(message, error);
  };
  const resumeAttachedIntent = async (order, view) => {
    const intent = await getStripeClient().paymentIntents.retrieve(order.stripe_payment_intent_id);
    if (intent?.id !== order.stripe_payment_intent_id || intent.status === "canceled" || !intent.client_secret) {
      throw new DomainError(409, "STRIPE_QR_PAYMENT_UNAVAILABLE", "Impossible de reprendre ce paiement.");
    }
    if (intent.status === "succeeded") {
      throw new DomainError(409, "STRIPE_PAYMENT_ALREADY_SUCCEEDED", "Le paiement est déjà confirmé par Stripe.");
    }
    return success(res, "Paiement Stripe retrouvé.", null, {
      ...view, paymentIntentId: intent.id, clientSecret: intent.client_secret, publishableKey,
    });
  };
  try {
    const body = req.body || {};
    deliveryOrder = String(body.fulfillment_type || "").trim().toLowerCase() === "delivery";
    tableCheckout = !deliveryOrder && isTableCheckout(req);
    const token = tableCheckout ? req.qrCheckoutRecoveryToken || normalizeToken(body.client_order_token) : body.client_order_token;
    const previous = tableCheckout && (req.qrCheckoutAttempt ||
      await findTableCheckout({ shopId: req.shopid, servicePointId: req.servicePointId, token }));
    if (previous) {
      const view = requirePendingStripeQrCheckout(previous);
      if (previous.stripe_payment_intent_id) {
        return await resumeAttachedIntent(previous, view);
      }
    }

    const storedConfig = stripeConfigForCheckout(previous);
    const [shop] = storedConfig ? [] : await getShopInfo(req.shopid);
    if (!shop && !storedConfig) {
      return custom(res, 404, "Restaurant introuvable.", null, {
        code: "SHOP_NOT_FOUND",
      });
    }

    if (!previous && [true, 1, "1", "true"].includes(shop.kitchen_closed)) {
      return custom(res, 422, "La cuisine est fermee.", null, {
        code: "KITCHEN_CLOSED",
      });
    }

    if (!previous && !stripePaymentAllowed(shop.qr_payment_mode)) {
      return custom(
        res,
        422,
        "Le paiement Stripe n'est pas actif pour ce restaurant.",
        null,
        { code: "STRIPE_PAYMENT_DISABLED" },
      );
    }

    if (
      !storedConfig && (!shop.stripe_account_id ||
      (!previous && ![true, 1, "1", "true"].includes(shop.stripe_charges_enabled)))
    ) {
      return custom(
        res,
        422,
        "Le restaurant doit connecter Stripe avant d'accepter les paiements.",
        null,
        { code: "STRIPE_CONNECT_INCOMPLETE" },
      );
    }

    let stripeConfig = storedConfig || {
      connectedAccountId: shop.stripe_account_id,
      commissionPercent: shop.stripe_commission_percent,
      paymentMethodConfigurationId,
      realFees: !previous && realFeesEnabled(),
    };
    let checkoutResult;
    if (previous) {
      checkoutResult = { orderId: previous.id, orderNumber: previous.ordernumber,
        total: previous.subtotal, payment_status: previous.payment_status };
    } else {
      const verifiedCustomer = require("../modules/m_checkout").checkoutCustomerContext(req);
      const checkoutInput = {
        shopId: req.shopid,
        actorId: req.id,
        ...normalizeCheckoutRequestBody(body, { paymentModeOverride: "stripe" }),
        ...(verifiedCustomer && { verifiedCustomer }),
        ...(tableCheckout && { qrStripeConfig: stripeConfig }),
      };
      if (req.sessionSubject === "service_point") {
        checkoutInput.sessionSubject = "service_point";
        checkoutInput.servicePointId = req.servicePointId;
        checkoutInput.orderSource = req.orderSource;
      }
      checkoutResult = await createStripeCheckout(checkoutInput);
    }
    deliveryOrder = deliveryOrder || Boolean(checkoutResult.delivery);
    let payableTotal = checkoutResult.total;
    if (tableCheckout && checkoutResult.idempotent_replay) {
      const winner = await findTableCheckout({ shopId: req.shopid, servicePointId: req.servicePointId, token });
      if (!winner || Number(winner.id) !== Number(checkoutResult.orderId)) {
        throw new DomainError(409, "STRIPE_QR_PAYMENT_UNAVAILABLE", "Impossible de reprendre ce paiement.");
      }
      const view = requirePendingStripeQrCheckout(winner);
      if (winner.stripe_payment_intent_id) return await resumeAttachedIntent(winner, view);
      stripeConfig = stripeConfigForCheckout(winner) || stripeConfig;
      payableTotal = winner.subtotal;
    }
    if (deliveryOrder) {
      // Accepted checkout replay is immutable; it is never payment authority.
      const current = checkoutResult.delivery && await resolveDeliveryOrder({ shopId: req.shopid, deliveryId: checkoutResult.delivery.id });
      if (!current || current.orderKind !== "active" || current.order.id !== checkoutResult.orderId
        || current.order.payment_status !== "requires_payment" || current.order.payment_provider !== "stripe") {
        const settled = current && Number(current.delivery.origin_order_id) === Number(checkoutResult.orderId)
          && ["paid", "refunded"].includes(current.order.payment_status);
        return custom(res, 409, "Cette commande a deja ete traitee.", null, { orderId: checkoutResult.orderId, code: "DELIVERY_PAYMENT_NOT_SETTLED",
          ...(settled ? { checkout_resolved: true, payment_status: current.order.payment_status } : {}) });
      }
      payableTotal = deliveryOrders.toDeliveryView(current).financials.grand_total;
      if (current.order.stripe_payment_intent_id) {
        const existing = await getStripeClient().paymentIntents.retrieve(current.order.stripe_payment_intent_id);
        if (!existing || ["succeeded", "canceled"].includes(existing.status)
          || existing.amount !== toStripeAmount(payableTotal) || existing.currency !== "eur") {
          return custom(res, 409, "Le paiement doit etre reconcilie.", null, { code: "DELIVERY_PAYMENT_NOT_SETTLED" });
        }
        return success(res, "Paiement Stripe cree.", null, { orderId: current.order.id, paymentIntentId: existing.id, clientSecret: existing.client_secret, publishableKey,
          delivery: checkoutResult.delivery });
      }
    }
    provisionalOrderId = checkoutResult.orderId;
    if (checkoutResult.payment_status !== "requires_payment") {
      provisionalOrderId = null;
      return custom(res, 409, "Cette commande a deja ete traitee.", null, {
        orderId: checkoutResult.orderId,
      });
    }

    const stripeParams = buildDestinationPaymentIntentParams({
      amount: payableTotal,
      currency: "eur",
      connectedAccountId: stripeConfig.connectedAccountId,
      orderId: provisionalOrderId,
      shopId: req.shopid,
      commissionPercent: stripeConfig.commissionPercent,
      paymentMethodConfigurationId: stripeConfig.defaultPaymentMethods ? undefined : stripeConfig.paymentMethodConfigurationId,
      realFees: stripeConfig.realFees,
    });

    const stripe = getStripeClient();
    const idempotencyKey = `qr-${req.shopid}-${token}`;
    const paymentConfigurationError = (error) => {
      const text = `${error && error.param ? error.param : ""} ${error && error.message ? error.message : ""}`
        .toLowerCase();
      return text.includes("payment_method_configuration")
        || text.includes("payment method configuration");
    };
    try {
      paymentIntent = await stripe.paymentIntents.create(stripeParams, {
        idempotencyKey: stripeConfig.defaultPaymentMethods ? `${idempotencyKey}:default-payment-methods` : idempotencyKey,
      });
    } catch (error) {
      if (!stripeParams.payment_method_configuration || !paymentConfigurationError(error)) {
        throw error;
      }
      logFailure("Stripe payment method configuration failed; retrying with defaults", error);
      if (tableCheckout) await saveDefaultMethods({ shopId: req.shopid, orderId: provisionalOrderId, config: stripeConfig });
      const fallbackStripeParams = { ...stripeParams };
      delete fallbackStripeParams.payment_method_configuration;
      paymentIntent = await stripe.paymentIntents.create(fallbackStripeParams, {
        idempotencyKey: `${idempotencyKey}:default-payment-methods`,
      });
    }
    const persistence = await persistPaymentIntent({
      orderId: provisionalOrderId,
      shopId: req.shopid,
      stripe_payment_intent_id: paymentIntent.id,
      amount: payableTotal,
      amount_cents: toStripeAmount(payableTotal),
      application_fee_amount: stripeParams.application_fee_amount ?? 0,
      currency: stripeParams.currency,
      status: paymentIntent.status,
    });
    if (!persistence.attached) {
      if (!deliveryOrder && !tableCheckout && paymentIntent.status !== "canceled") {
        try {
          await getStripeClient().paymentIntents.cancel(paymentIntent.id);
        } catch (cancelError) {
          logFailure("Stripe terminal PaymentIntent cleanup failed", cancelError);
        }
      }
      provisionalOrderId = null;
      return custom(res, 409, "Cette commande a deja ete traitee.", null, {
        orderId: checkoutResult.orderId,
        payment_status: persistence.payment_status || null,
      });
    }

    success(res, "Paiement Stripe cree.", null, {
      orderId: provisionalOrderId,
      ...(checkoutResult.orderNumber && { orderNumber: checkoutResult.orderNumber }),
      paymentIntentId: paymentIntent.id,
      clientSecret: paymentIntent.client_secret,
      publishableKey,
      ...(deliveryOrder ? { delivery: checkoutResult.delivery, ...(checkoutResult.tracking_url ? { tracking_url: checkoutResult.tracking_url } : {}) } : {}),
    });
  } catch (error) {
    if (provisionalOrderId && !deliveryOrder &&
        (!tableCheckout || (!paymentIntent && error.type === "StripeInvalidRequestError"))) {
      let externalCancellationConfirmed = !paymentIntent;
      if (paymentIntent && paymentIntent.status !== "canceled") {
        try {
          const canceledPaymentIntent = await getStripeClient().paymentIntents.cancel(
            paymentIntent.id,
          );
          externalCancellationConfirmed = canceledPaymentIntent
            && canceledPaymentIntent.status === "canceled";
        } catch (cancelError) {
          logger.error("Stripe PaymentIntent cleanup failed", cancelError);
        }
      } else if (paymentIntent) {
        externalCancellationConfirmed = true;
      }
      if (externalCancellationConfirmed) {
        try {
          await cancelProvisional(
            provisionalOrderId,
            req.shopid,
            paymentIntent ? paymentIntent.id : null,
          );
        } catch (cleanupError) {
          logger.error("Provisional Stripe order cleanup failed", cleanupError);
        }
      }
    }

    if (error instanceof DomainError) {
      const data = { code: error.code };
      for (const key of Object.keys(error)) {
        if (!["status", "code"].includes(key)) data[key] = error[key];
      }
      return custom(res, error.status, error.message, null, data);
    }

    logFailure("Stripe payment creation failed", error);
    return failed(res, "Erreur lors de la creation du paiement Stripe.");
  }
};

exports.buildQrTablePaymentIntentController = buildQrTablePaymentIntentController;
exports.createQrTablePaymentIntent = buildQrTablePaymentIntentController();

exports.resumeQrTablePaymentIntent = async (req, res, next) => {
  if (!isTableCheckout(req) || req.body?.fulfillment_type === "delivery") return next();
  res.set("Cache-Control", "no-store");
  const token = normalizeToken(req.get("X-Checkout-Token"));
  if (!token || (req.body?.client_order_token != null && normalizeToken(req.body.client_order_token) !== token)) return next();
  try {
    const previous = await findQrCheckout({ shopId: req.shopid, servicePointId: req.servicePointId, token });
    if (!previous) return next();
    req.qrCheckoutAttempt = previous;
    req.qrCheckoutRecoveryToken = token;
    return exports.createQrTablePaymentIntent(req, res);
  } catch (error) {
    console.error("Stripe QR checkout lookup failed", { code: error.code || "INTERNAL_ERROR" });
    return custom(res, 500, "Impossible de vérifier la commande.", null, { code: "INTERNAL_ERROR" });
  }
};

const buildRegenerateOrderPaymentIntent = ({
  getShopInfo = mGetShopInfo,
  resolveOrder = null,
  getStripe: getStripeClient = getStripe,
  persistReplacementPaymentIntent: persistReplacement = persistReplacementPaymentIntent,
  publishableKey = envSTRIPEPUBLISHABLEKEY,
  paymentMethodConfigurationId = envSTRIPEPAYMENTMETHODCONFIGURATIONID,
} = {}) => async ({ order, contentRevision }) => {
  const [current] = resolveOrder
    ? await resolveOrder(order.id, order.shopid)
    : order.delivery_id != null ? await findCommercialOrderById(order.id, order.shopid) : [];
  if (resolveOrder && !current) throw new DomainError(404, "ORDER_NOT_FOUND", "Order unavailable");
  if (order.delivery_id != null || (current && current.delivery_id != null)) {
    if (!current || current.archive_id != null || current.payment_provider !== "stripe"
      || !["unpaid", "requires_payment"].includes(current.payment_status)) {
      throw new DomainError(409, "DELIVERY_PAYMENT_NOT_SETTLED", "Delivery payment must be reconciled before starting payment");
    }
    if (order.stripe_replacement_attempt_token !== current.stripe_replacement_attempt_token
      || order.stripe_payment_intent_id !== current.stripe_payment_intent_id
      || toStripeAmount(order.subtotal) !== toStripeAmount(current.subtotal)) {
      throw new DomainError(409, "ORDER_EDIT_CONFLICT", "The accepted delivery payment attempt changed");
    }
    order = current;
  }
  const stripe = getStripeClient();
  const paymentResponse = (paymentIntent) => ({
    orderId: Number(order.id),
    paymentIntentId: paymentIntent.id,
    clientSecret: paymentIntent.client_secret,
    publishableKey,
  });
  const usable = (paymentIntent) => paymentIntent
    && !["canceled", "succeeded"].includes(paymentIntent.status)
    && paymentIntent.client_secret;

  if (order.stripe_payment_intent_id) {
    let attached;
    try {
      attached = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
    } catch (error) {
      throw new DomainError(
        409,
        "STRIPE_PAYMENT_INTENT_UNAVAILABLE",
        "Le paiement Stripe attache ne peut pas etre recupere.",
      );
    }
    if (!usable(attached)) {
      throw new DomainError(
        409,
        "STRIPE_PAYMENT_INTENT_TERMINAL",
        "Le paiement Stripe attache n'est plus utilisable.",
      );
    }
    return paymentResponse(attached);
  }

  if (!order.stripe_replacement_attempt_token) {
    throw new DomainError(
      409,
      "STRIPE_REPLACEMENT_ATTEMPT_MISSING",
      "La tentative de remplacement Stripe est introuvable.",
    );
  }
  const rows = await getShopInfo(order.shopid);
  const shop = rows[0];
  if (!shop
    || !shop.stripe_account_id
    || ![true, 1, "1", "true"].includes(shop.stripe_charges_enabled)) {
    throw new DomainError(
      422,
      "STRIPE_CONNECT_INCOMPLETE",
      "Le restaurant doit connecter Stripe avant d'accepter les paiements.",
    );
  }
  const params = buildDestinationPaymentIntentParams({
    amount: order.subtotal,
    currency: "eur",
    connectedAccountId: shop.stripe_account_id,
    orderId: order.id,
    shopId: order.shopid,
    commissionPercent: shop.stripe_commission_percent,
    paymentMethodConfigurationId,
    realFees: realFeesEnabled(),
  });
  const paymentIntent = await stripe.paymentIntents.create(params, {
    idempotencyKey: `order-edit:${order.shopid}:${order.id}:${contentRevision}`,
  });
  if (!usable(paymentIntent)) {
    throw new DomainError(
      409,
      "STRIPE_PAYMENT_INTENT_TERMINAL",
      "Le nouveau paiement Stripe n'est pas utilisable.",
    );
  }

  let persistence;
  try {
    persistence = await persistReplacement({
      orderId: order.id,
      shopId: order.shopid,
      stripe_payment_intent_id: paymentIntent.id,
      amount: order.subtotal,
      amount_cents: toStripeAmount(order.subtotal),
      application_fee_amount: params.application_fee_amount ?? 0,
      currency: params.currency,
      status: paymentIntent.status,
      replacement_attempt_token: order.stripe_replacement_attempt_token,
    });
  } catch (error) {
    // Keep the idempotent Stripe intent available for a later attachment retry.
    throw error;
  }
  if (!persistence.attached) {
    try {
      await stripe.paymentIntents.cancel(paymentIntent.id);
    } catch (error) {
      // A stale intent is never attached locally; webhook handling remains harmless.
    }
    throw new DomainError(409, "ORDER_EDIT_CONFLICT", "La commande a change.");
  }
  return paymentResponse(paymentIntent);
};

exports.buildRegenerateOrderPaymentIntent = buildRegenerateOrderPaymentIntent;
exports.regenerateOrderPaymentIntent = buildRegenerateOrderPaymentIntent({ resolveOrder: findCommercialOrderById });

const isPositiveOrderId = (value) => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return false;
  const number = Number(value.trim());
  return Number.isSafeInteger(number) && number > 0;
};
const isReleasedStripeOrder = (order) => order
  && order.payment_provider === "stripe"
  && ["canceled", "failed"].includes(order.payment_status);

const ownsStripeQrAttempt = (req, order) => req.sessionSubject === "service_point" &&
  req.orderSource === "table_qr" && Boolean(req.servicePointId) && order?.order_source === "table_qr" &&
  Number(req.servicePointId) === Number(order.service_point_id) &&
  Boolean(order.client_order_token) && req.get("X-Checkout-Token") === order.client_order_token;

const isStripeAwaitingPayment = (intent) => ["processing", "requires_capture"].includes(intent.status);
const canAutomaticallyCancelStripeQr = (intent) =>
  ["requires_payment_method", "requires_confirmation", "canceled"].includes(intent.status);

const buildGetStripeQrPaymentStatus = ({
  findOrder = getStripeOrderForCancellation,
  getStripeClient = getStripe,
  now = Date.now,
} = {}) => async (req, res) => {
  const orderId = Number(req.params.orderId);
  if (!isPositiveOrderId(req.params.orderId)) return custom(res, 404, "Paiement introuvable.");
  try {
    const order = await findOrder(orderId, req.shopid);
    if (!ownsStripeQrAttempt(req, order) || order.payment_provider !== "stripe" || !order.stripe_payment_intent_id) {
      return custom(res, 404, "Paiement introuvable.");
    }
    res.set("Cache-Control", "no-store");
    if (Number(order.status) !== 0 && Number(order.status) !== ORDER_STATUSES.CANCELED &&
        ["paid", "refunded", "refund_pending"].includes(order.payment_status)) {
      return success(res, "Statut du paiement.", null, {
        orderId, orderNumber: String(order.ordernumber), state: "paid", deadline: null, canRestart: false,
      });
    }
    const intent = await getStripeClient().paymentIntents.retrieve(order.stripe_payment_intent_id);
    if (intent?.id !== order.stripe_payment_intent_id) return custom(res, 502, "Impossible de vérifier le paiement.");
    const deadline = Number.isSafeInteger(intent.created) ? intent.created * 1000 + QR_PAYMENT_WINDOW_MS : null;
    const canceled = intent.status === "canceled";
    const awaiting = intent.status === "succeeded" || isStripeAwaitingPayment(intent);
    return success(res, "Statut du paiement.", null, {
      orderId,
      state: canceled ? "canceled" : awaiting ? "awaiting_payment" : "open",
      deadline,
      canRestart: !awaiting && canAutomaticallyCancelStripeQr(intent) &&
        (canceled || Boolean(intent.last_payment_error) || (deadline !== null && deadline <= now())),
    });
  } catch (_) {
    return custom(res, 502, "Impossible de vérifier le paiement.");
  }
};

exports.buildGetStripeQrPaymentStatus = buildGetStripeQrPaymentStatus;
exports.getStripeQrPaymentStatus = buildGetStripeQrPaymentStatus();
const canceledStripeResponse = (res, orderId, idempotentReplay) => custom(
  res,
  200,
  idempotentReplay ? "Paiement Stripe deja annule." : "Paiement Stripe annule.",
  null,
  {
    orderId,
    canceled: true,
    idempotent_replay: idempotentReplay,
  },
);

const buildCancelQrTablePaymentIntentController = ({
  getStripeOrderForCancellation: findOrder = getStripeOrderForCancellation,
  getStripe: getStripeClient = getStripe,
  cancelProvisionalStripeOrder: cancelProvisional = cancelProvisionalStripeOrder,
  findQrCheckout: findTableCheckout = findQrCheckout,
  logger = console,
} = {}) => async (req, res) => {
  const rawOrderId = req.params && req.params.orderId;
  if (!isPositiveOrderId(rawOrderId)) {
    return custom(res, 400, "Identifiant de commande invalide.", null, {
      code: "STRIPE_ORDER_CANCEL_INVALID",
      field: "order_id",
    });
  }

  const orderId = Number(rawOrderId);
  let order;
  try {
    order = await findOrder(orderId, req.shopid);
    if (isTableCheckout(req) && !ownsStripeQrAttempt(req, order)) {
      const previous = await findTableCheckout({
        shopId: req.shopid, servicePointId: req.servicePointId, token: req.get("X-Checkout-Token"),
      });
      if (Number(previous?.id) === orderId && previous.original_provider === "stripe" &&
          qrCheckoutView(previous).state === "closed") return canceledStripeResponse(res, orderId, true);
      return custom(res, 404, "Paiement introuvable.");
    }
  } catch (error) {
    logger.error("Stripe cancellation order lookup failed", error);
    return custom(res, 500, "Erreur lors de l'annulation du paiement Stripe.", null, {
      code: "INTERNAL_ERROR",
    });
  }

  if (!order) {
    return custom(res, 404, "Commande Stripe introuvable.", null, {
      code: "STRIPE_ORDER_NOT_FOUND",
    });
  }

  if ((req.body?.onlyUnprocessed === true || order.order_source === "table_qr" && req.sessionSubject === "service_point") &&
      !ownsStripeQrAttempt(req, order)) {
    return custom(res, 404, "Paiement introuvable.");
  }

  if (isReleasedStripeOrder(order) && (req.body?.onlyUnprocessed !== true || order.payment_status === "canceled")) {
    return canceledStripeResponse(res, orderId, true);
  }

  if (order.payment_provider !== "stripe" || order.payment_status !== "requires_payment") {
    return custom(res, 409, "Cette commande ne peut plus etre annulee.", null, {
      code: "STRIPE_ORDER_NOT_CANCELABLE",
      payment_status: order.payment_status || null,
    });
  }

  if (!order.stripe_payment_intent_id) {
    return custom(res, 409, "Le paiement Stripe ne peut pas etre annule.", null, {
      code: "STRIPE_PAYMENT_CANCEL_FAILED",
    });
  }

  let paymentIntent;
  let externalCancellationReplay = false;
  try {
    paymentIntent = await getStripeClient().paymentIntents.retrieve(
      order.stripe_payment_intent_id,
    );
    if (paymentIntent.status === "succeeded") {
      return custom(res, 409, "Le paiement est deja confirme par Stripe.", null, {
        code: "STRIPE_PAYMENT_ALREADY_SUCCEEDED",
      });
    }
    if (req.body?.onlyUnprocessed === true && !canAutomaticallyCancelStripeQr(paymentIntent)) {
      return custom(res, 409, "La banque vérifie encore le paiement.", null, {
        code: "STRIPE_QR_PAYMENT_IN_PROGRESS",
      });
    }
  } catch (error) {
    logger.error("Stripe PaymentIntent retrieval failed", error);
    return custom(res, 409, "Le paiement Stripe ne peut pas etre annule.", null, {
      code: "STRIPE_PAYMENT_CANCEL_FAILED",
    });
  }

  if (paymentIntent.status === "canceled") {
    externalCancellationReplay = true;
  } else {
    try {
      paymentIntent = await getStripeClient().paymentIntents.cancel(
        order.stripe_payment_intent_id,
      );
    } catch (cancelError) {
      logger.error("Stripe PaymentIntent cancellation failed", cancelError);
      try {
        paymentIntent = await getStripeClient().paymentIntents.retrieve(
          order.stripe_payment_intent_id,
        );
      } catch (refreshError) {
        logger.error("Stripe PaymentIntent cancellation refresh failed", refreshError);
        return custom(res, 409, "Le paiement Stripe ne peut pas etre annule.", null, {
          code: "STRIPE_PAYMENT_CANCEL_FAILED",
        });
      }

      if (paymentIntent.status === "succeeded") {
        return custom(res, 409, "Le paiement est deja confirme par Stripe.", null, {
          code: "STRIPE_PAYMENT_ALREADY_SUCCEEDED",
        });
      }
      if (paymentIntent.status !== "canceled") {
        return custom(res, 409, "Le paiement Stripe ne peut pas etre annule.", null, {
          code: "STRIPE_PAYMENT_CANCEL_FAILED",
        });
      }
      externalCancellationReplay = true;
    }
  }

  if (!paymentIntent || paymentIntent.status !== "canceled") {
    return custom(res, 409, "Le paiement Stripe ne peut pas etre annule.", null, {
      code: "STRIPE_PAYMENT_CANCEL_FAILED",
    });
  }

  try {
    const cancellation = await cancelProvisional(
      orderId,
      req.shopid,
      order.stripe_payment_intent_id,
    );
    if (cancellation && cancellation.missing) {
      return custom(res, 404, "Commande Stripe introuvable.", null, {
        code: "STRIPE_ORDER_NOT_FOUND",
      });
    }
    if (cancellation && cancellation.ignored) {
      const currentOrder = await findOrder(orderId, req.shopid);
      if (isReleasedStripeOrder(currentOrder)) {
        return canceledStripeResponse(res, orderId, true);
      }
    }
    if (!cancellation || !cancellation.canceled) {
      return custom(res, 409, "Cette commande ne peut plus etre annulee.", null, {
        code: "STRIPE_ORDER_NOT_CANCELABLE",
      });
    }
    return canceledStripeResponse(res, orderId, externalCancellationReplay);
  } catch (error) {
    logger.error("Provisional Stripe order cancellation failed", error);
    return custom(res, 500, "Erreur lors de l'annulation du paiement Stripe.", null, {
      code: "INTERNAL_ERROR",
    });
  }
};

exports.buildCancelQrTablePaymentIntentController = buildCancelQrTablePaymentIntentController;
exports.cancelQrTablePaymentIntent = buildCancelQrTablePaymentIntentController();

const buildMarkQrTablePaymentAtCounter = ({
  getShopInfo = mGetShopInfo,
  getPendingStripeOrderForCounter: findPendingOrder = getPendingStripeOrderForCounter,
  getStripeOrderForCancellation: findOrder = getStripeOrderForCancellation,
  getStripe: getStripeClient = getStripe,
  markStripeOrderPayAtCounter: markPayAtCounter = markStripeOrderPayAtCounter,
} = {}) => async (req, res) => {
  try {
    const orderId = req.params.orderId;
    const missing = () => custom(res, 404, "Commande Stripe en attente introuvable.");
    if (!isTableCheckout(req) || !isPositiveOrderId(orderId)) return missing();
    const [pendingOrder] = await findPendingOrder(orderId, req.shopid);
    if (!pendingOrder) {
      const order = await findOrder(orderId, req.shopid);
      if (!ownsStripeQrAttempt(req, order)) return missing();
      if (order.payment_provider === "stripe" && order.payment_status === "paid") {
        return custom(res, 409, "Le paiement a déjà été confirmé.", null, { orderId, state: "paid" });
      }
      if (!order.payment_provider && order.payment_status === "unpaid" && order.payment === "Paiement au comptoir") {
        return success(res, "Commande envoyée. Paiement au comptoir.", null, { orderId, state: "counter",
          orderNumber: String(order.ordernumber) });
      }
      return missing();
    }
    if (!ownsStripeQrAttempt(req, pendingOrder)) return missing();

    const [shop] = await getShopInfo(req.shopid);
    if (!shop) return custom(res, 404, "Restaurant introuvable.");
    if (isStripeRequiredBeforeOrder(shop.qr_payment_mode)) {
      return custom(res, 422, "Le paiement en ligne est obligatoire pour ce restaurant.");
    }

    const stripe = getStripeClient();
    const paymentIntentId = pendingOrder.stripe_payment_intent_id;
    let paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (paymentIntent?.id !== paymentIntentId) {
      return custom(res, 502, "Impossible de vérifier le paiement Stripe.");
    }
    if (!["succeeded", "canceled"].includes(paymentIntent.status)) {
      try {
        paymentIntent = await stripe.paymentIntents.cancel(paymentIntentId);
      } catch (_) {
        paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
      }
    }
    if (paymentIntent?.id !== paymentIntentId) {
      return custom(res, 502, "Impossible de vérifier le paiement Stripe.");
    }
    if (paymentIntent.status === "succeeded") {
      const current = await findOrder(orderId, req.shopid);
      return custom(res, 409, "Le paiement a déjà été confirmé.", null, {
        orderId, state: current?.payment_status === "paid" ? "paid" : "awaiting_payment",
      });
    }
    if (paymentIntent.status !== "canceled") {
      return custom(res, 409, "Le paiement peut encore aboutir.", null, {
        code: "STRIPE_PAYMENT_NOT_SETTLED", orderId, state: "awaiting_payment", canPayAtCounter: false,
      });
    }

    const transition = await markPayAtCounter(orderId, req.shopid, paymentIntentId);
    if (!transition || transition.ignored) {
      return custom(
        res,
        409,
        "Le paiement Stripe ne peut pas etre modifie pour cette commande.",
        null,
        { code: "STRIPE_PAYMENT_NOT_SETTLED" },
      );
    }

    success(res, "Commande envoyee. Paiement au comptoir a la fin.", null, {
      orderId, state: "counter", ...(pendingOrder.ordernumber != null && { orderNumber: String(pendingOrder.ordernumber) }),
    });
  } catch (error) {
    return custom(res, 502, "Impossible de vérifier le paiement en ligne. Réessayez.");
  }
};

const stripeObjectId = (value) => (
  typeof value === "string" ? value : value && value.id
);

const listStripeRefundsByCharge = async (
  stripe,
  chargeId,
  expectedRefundId,
) => {
  if (!stripe.refunds || typeof stripe.refunds.list !== "function") {
    throw new Error("Stripe refund listing is unavailable");
  }
  let startingAfter = null;
  let total = 0;
  const refunds = [];
  const seenCursors = new Set();
  const seenRefundIds = new Set();
  const refundStatuses = new Set([
    "pending",
    "requires_action",
    "succeeded",
    "failed",
    "canceled",
  ]);
  for (;;) {
    const params = { charge: chargeId, limit: 100 };
    if (startingAfter) params.starting_after = startingAfter;
    const page = await stripe.refunds.list(params);
    if (!page || !Array.isArray(page.data) || typeof page.has_more !== "boolean") {
      throw new Error("Stripe refund pagination is malformed");
    }
    for (const candidate of page.data) {
      const refundId = stripeObjectId(candidate);
      if (!refundId
        || seenRefundIds.has(refundId)
        || !refundStatuses.has(candidate.status)) {
        throw new Error("Stripe refund page contains invalid data");
      }
      seenRefundIds.add(refundId);
      refunds.push(candidate);
      if (candidate.status !== "succeeded") continue;
      const amount = Number(candidate.amount);
      if (!Number.isSafeInteger(amount) || amount < 0) {
        throw new Error("Stripe refund amount is invalid");
      }
      total += amount;
      if (!Number.isSafeInteger(total)) {
        throw new Error("Stripe cumulative refund amount is invalid");
      }
    }
    if (!page.has_more) {
      if (expectedRefundId && !seenRefundIds.has(expectedRefundId)) {
        throw new Error("Stripe refund list does not contain the current refund");
      }
      return {
        refunds,
        cumulativeSucceededAmount: total,
      };
    }
    const lastRefund = page.data[page.data.length - 1];
    const nextCursor = stripeObjectId(lastRefund);
    if (!nextCursor || seenCursors.has(nextCursor)) {
      throw new Error("Stripe refund pagination is incomplete");
    }
    seenCursors.add(nextCursor);
    startingAfter = nextCursor;
  }
};

const enrichRefundWithCumulativeAmount = async (
  stripe,
  refund,
  { paymentIntentId = null, chargeId: fallbackChargeId = null } = {},
) => {
  let chargeId = stripeObjectId(refund.charge) || fallbackChargeId;
  if (!chargeId
    && (refund.payment_intent || paymentIntentId)
    && stripe.paymentIntents
    && typeof stripe.paymentIntents.retrieve === "function") {
    const paymentIntent = await stripe.paymentIntents.retrieve(
      stripeObjectId(refund.payment_intent) || paymentIntentId,
    );
    chargeId = stripeObjectId(paymentIntent && paymentIntent.latest_charge);
  }
  if (!chargeId) return refund;
  const refundSnapshot = await listStripeRefundsByCharge(
    stripe,
    chargeId,
    stripeObjectId(refund),
  );
  return {
    ...refund,
    charge: refund.charge || chargeId,
    cumulative_succeeded_amount: refundSnapshot.cumulativeSucceededAmount,
  };
};

const getRefundAttemptGeneration = (refund, orderId, shopId, paymentIntentId) => {
  const metadata = refund.metadata || {};
  if (String(metadata.order_id || "") !== String(orderId)
    || String(metadata.shop_id || "") !== String(shopId)) {
    return null;
  }
  const refundPaymentIntentId = stripeObjectId(refund.payment_intent);
  if (refundPaymentIntentId && refundPaymentIntentId !== paymentIntentId) return null;
  const rawGeneration = metadata.refund_attempt_generation;
  if (rawGeneration == null || rawGeneration === "") return 0;
  if (!/^\d+$/.test(String(rawGeneration))) {
    throw new Error("Stripe refund attempt generation is invalid");
  }
  const generation = Number(rawGeneration);
  if (!Number.isSafeInteger(generation)) {
    throw new Error("Stripe refund attempt generation is invalid");
  }
  return generation;
};

const refundIdempotencyKey = (shopId, orderId, generation) => (
  generation === 0
    ? `refund-order-${shopId}-${orderId}`
    : `refund-order-${shopId}-${orderId}-g${generation}`
);

const buildStripeWebhookEventHandler = ({
  handleTerminalEvent = handleTerminalWebhookEvent,
  handleDeliveryEvent = handleDeliveryCheckoutEvent,
  reconcileTerminalRefund = (refund) => terminalOrderRefundService.reconcileTerminalRefund(refund),
  getStripe: getStripeClient = getStripe,
  markPaymentAttemptFailed: markAttemptFailed = markPaymentAttemptFailed,
  markPaymentCanceled: markCanceled = markPaymentCanceled,
  markPaymentProcessing: markProcessing = markPaymentProcessing,
  markPaymentSucceeded: markSucceeded = markPaymentSucceeded,
  reconcileStripeRefund: reconcileRefund = reconcileStripeRefund,
} = {}) => {
  const markSucceededWithCharge = async (paymentIntent) => {
    const charge = paymentIntent.latest_charge
      ? await getStripeClient().charges.retrieve(paymentIntent.latest_charge)
      : null;
    return markSucceeded(paymentIntent, charge);
  };

  const reconcileCurrentPaymentIntent = async (paymentIntentId) => {
    const paymentIntent = await getStripeClient().paymentIntents.retrieve(paymentIntentId);
    if (paymentIntent.status === "succeeded") {
      return markSucceededWithCharge(paymentIntent);
    }
    if (paymentIntent.status === "canceled") {
      return markCanceled(paymentIntent.id);
    }
    if (paymentIntent.status === "processing") {
      return markProcessing(paymentIntent.id);
    }
    return markAttemptFailed(paymentIntent);
  };

  return async (event) => {
    const deliveryResult = await handleDeliveryEvent(event);
    if (deliveryResult) return deliveryResult;
    const terminalResult = await handleTerminalEvent(event);
    if (terminalResult) return terminalResult;
    const paymentIntent = event.data.object;
    if (["refund.created", "refund.updated", "refund.failed"].includes(event.type)) {
      if (Object.prototype.hasOwnProperty.call(paymentIntent.metadata || {}, "terminal_payment_id")) {
        try {
          const refund = await getStripeClient().refunds.retrieve(paymentIntent.id);
          return await reconcileTerminalRefund(refund);
        } catch (error) {
          throw new Error("Impossible de rapprocher le remboursement terminal.");
        }
      }
      const stripe = getStripeClient();
      const refund = await stripe.refunds.retrieve(event.data.object.id);
      const authoritativeRefund = await enrichRefundWithCumulativeAmount(stripe, refund);
      return reconcileRefund(authoritativeRefund);
    }
    if (event.type === "payment_intent.succeeded") {
      return markSucceededWithCharge(paymentIntent);
    }
    if (["payment_intent.payment_failed", "payment_intent.processing"].includes(event.type)) {
      return reconcileCurrentPaymentIntent(paymentIntent.id);
    }
    if (event.type === "payment_intent.canceled") {
      return markCanceled(paymentIntent.id);
    }
    return null;
  };
};

exports.buildStripeWebhookEventHandler = buildStripeWebhookEventHandler;
const handleStripeWebhookEvent = buildStripeWebhookEventHandler();

exports.handleWebhook = async (req, res) => {
  try {
    const stripe = getStripe();
    const signature = req.headers["stripe-signature"];
    const event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      envSTRIPEWEBHOOKSECRET,
    );

    await enqueueStripeSettlementEvent(event);
    await handleStripeWebhookEvent(event);

    res.json({ received: true });
  } catch (error) {
    res.status(400).send(`Webhook Error: ${error.message}`);
  }
};

const buildRefundPaidOrderController = ({
  getPaidOrderForRefund: findPaidOrder = async (orderId, shopId) => {
    const payments = await getPaidOrderForRefund(orderId, shopId);
    if (payments.length) return payments;
    let orders = await mFindOrderById(orderId, shopId);
    if (!orders.length) orders = await findCommercialOrderById(orderId, shopId);
    return orders[0] && orders[0].stripe_terminal_payment_id != null ? orders : payments;
  },
  refundTerminalOrder: refundTerminal = (input) => terminalOrderRefundService.refundTerminalOrder(input),
  getStripe: getStripeClient = getStripe,
  recordRefundState: persistRefundState = recordRefundState,
} = {}) => async (req, res) => {
  try {
    const rawOrderId = req.params && req.params.id;
    if (typeof rawOrderId !== "string"
      || !/^[1-9]\d*$/.test(rawOrderId)
      || !Number.isSafeInteger(Number(rawOrderId))
      || String(Number(rawOrderId)) !== rawOrderId) {
      return custom(res, 400, "Identifiant de commande invalide.", null, {
        code: "STRIPE_REFUND_ORDER_INVALID",
        field: "order_id",
      });
    }
    const orderId = Number(rawOrderId);
    const rows = await findPaidOrder(orderId, req.shopid);

    if (!rows.length) {
      return custom(res, 404, "Commande payee introuvable.", null, null);
    }

    const payment = rows[0];
    if (payment.stripe_terminal_payment_id != null) {
      let data;
      try { data = await refundTerminal({ shopId: req.shopid, orderId, actorId: req.id }); }
      catch (error) {
        if (error instanceof DomainError && error.code === "TERMINAL_REFUND_BUSY") {
          return custom(res, 409, "Remboursement terminal en cours. Veuillez reessayer.", null, {
            code: "TERMINAL_REFUND_BUSY", retryable: true,
          });
        }
        throw error;
      }
      return success(res, data.refundStatus === "succeeded"
        ? "Commande remboursee." : "Demande de remboursement enregistree.", null, data);
    }
    const coherentRefunded = payment.payment_status === "refunded"
      && payment.payment_record_status === "refunded";
    const legacyUnknown = coherentRefunded
      && payment.refund_status === "legacy_unknown";
    const manualReview = () => custom(
      res,
      409,
      "Remboursement historique a verifier manuellement.",
      null,
      {
        code: "STRIPE_REFUND_LEGACY_UNKNOWN",
        refundId: payment.stripe_refund_id || null,
        refundStatus: "legacy_unknown",
        manual_review_required: true,
      },
    );
    if (coherentRefunded && !legacyUnknown && !payment.stripe_refund_id) {
      return success(res, "Commande deja remboursee.", null, {
        refundId: null,
        refundStatus: "succeeded",
        already_refunded: true,
      });
    }

    const stripe = getStripeClient();
    let refund;
    if (payment.stripe_refund_id) {
      try {
        refund = await stripe.refunds.retrieve(payment.stripe_refund_id);
      } catch (error) {
        refund = {
          id: payment.stripe_refund_id,
          status: payment.refund_status || "pending",
          failure_reason: payment.refund_failure_reason || null,
          payment_intent: payment.stripe_payment_intent_id,
          charge: payment.stripe_charge_id || null,
          metadata: {
            order_id: String(orderId),
            shop_id: String(req.shopid),
          },
        };
      }
      if (!legacyUnknown
        && refund
        && ["failed", "canceled"].includes(refund.status)) {
        refund = null;
      }
    } else if (legacyUnknown) {
      if (!payment.stripe_payment_intent_id) return manualReview();
      const listed = await stripe.refunds.list({
        payment_intent: payment.stripe_payment_intent_id,
        limit: 100,
      });
      if (listed && listed.has_more) return manualReview();
      const refunds = Array.isArray(listed && listed.data) ? listed.data : [];
      const paymentIntentId = (candidate) => (
        typeof candidate.payment_intent === "string"
          ? candidate.payment_intent
          : candidate.payment_intent && candidate.payment_intent.id
      );
      const fullCandidates = refunds.filter((candidate) => (
        paymentIntentId(candidate) === payment.stripe_payment_intent_id
        && Number(candidate.amount) === Number(payment.amount_cents)
      ));
      if (fullCandidates.length !== 1) return manualReview();
      const [candidate] = fullCandidates;
      {
        const metadata = candidate.metadata || {};
        const hasMetadata = metadata.order_id != null || metadata.shop_id != null;
        const metadataMatches = String(metadata.order_id || "") === String(orderId)
          && String(metadata.shop_id || "") === String(req.shopid);
        if (hasMetadata && !metadataMatches) return manualReview();
      }
      refund = candidate;
    }
    if (!refund) {
      let chargeId = payment.stripe_charge_id || null;
      let paymentIntent;
      if (!chargeId || Number(payment.application_fee_amount) === 0) {
        paymentIntent = await stripe.paymentIntents.retrieve(
          payment.stripe_payment_intent_id,
        );
        chargeId ||= stripeObjectId(paymentIntent && paymentIntent.latest_charge);
      }
      if (!chargeId) throw new Error("Stripe payment charge is unavailable");

      const snapshot = await listStripeRefundsByCharge(stripe, chargeId);
      const attempts = snapshot.refunds.map((candidate) => ({
        refund: candidate,
        generation: getRefundAttemptGeneration(
          candidate,
          orderId,
          req.shopid,
          payment.stripe_payment_intent_id,
        ),
      })).filter(({ generation }) => generation != null);
      const activeAttempts = attempts.filter(({ refund: candidate }) => (
        ["pending", "requires_action"].includes(candidate.status)
      ));
      if (activeAttempts.length > 1) {
        throw new Error("Multiple active Stripe refund attempts found");
      }

      if (snapshot.cumulativeSucceededAmount >= Number(payment.amount_cents)) {
        const succeededAttempts = attempts.filter(({ refund: candidate }) => (
          candidate.status === "succeeded"
        )).sort((left, right) => right.generation - left.generation);
        if (!succeededAttempts.length) {
          throw new Error("Completed Stripe refund has no matching attempt");
        }
        refund = succeededAttempts[0].refund;
      } else if (activeAttempts.length === 1) {
        refund = activeAttempts[0].refund;
      } else {
        const generation = attempts.length
          ? Math.max(...attempts.map((attempt) => attempt.generation)) + 1
          : 0;
        refund = await stripe.refunds.create({
          payment_intent: payment.stripe_payment_intent_id,
          ...(payment.delivery_id != null && { amount: payment.amount_cents }),
          ...refundTransferParams(paymentIntent),
          metadata: {
            order_id: String(orderId),
            shop_id: String(req.shopid),
            refund_attempt_generation: String(generation),
          },
        }, {
          idempotencyKey: refundIdempotencyKey(req.shopid, orderId, generation),
        });
      }
    }

    refund = await enrichRefundWithCumulativeAmount(stripe, refund, {
      paymentIntentId: payment.stripe_payment_intent_id,
      chargeId: payment.stripe_charge_id || null,
    });

    const persistence = await persistRefundState({
      orderId,
      shopId: req.shopid,
      refund,
    });
    let refundId = refund.id;
    let refundStatus;
    let alreadyRefunded = false;
    let partialRefund = false;
    if (persistence
      && persistence.partial_refund
      && ["pending", "requires_action", "failed", "canceled"].includes(refund.status)) {
      refundStatus = refund.status;
      partialRefund = true;
    } else if (persistence && persistence.status) {
      refundStatus = persistence.status;
      alreadyRefunded = Boolean(persistence.idempotent_replay);
    } else if (persistence && (persistence.ignored || persistence.missing)) {
      const currentRows = await findPaidOrder(orderId, req.shopid);
      const current = currentRows[0];
      if (!current) {
        return custom(res, 409, "Etat du remboursement incoherent.", null, {
          code: "STRIPE_REFUND_STATE_CONFLICT",
        });
      }
      if (current.refund_status === "legacy_unknown") {
        return custom(
          res,
          409,
          "Remboursement historique a verifier manuellement.",
          null,
          {
            code: "STRIPE_REFUND_LEGACY_UNKNOWN",
            refundId: current.stripe_refund_id || null,
            refundStatus: "legacy_unknown",
            manual_review_required: true,
          },
        );
      }
      if (current.payment_status === "refunded"
        && current.payment_record_status === "refunded") {
        refundId = current.stripe_refund_id || null;
        refundStatus = "succeeded";
        alreadyRefunded = true;
      } else if (current.stripe_refund_id === refund.id && current.refund_status) {
        refundId = current.stripe_refund_id;
        refundStatus = current.refund_status;
      } else if (current.stripe_refund_id !== refund.id
        && ["failed", "canceled"].includes(current.refund_status)
        && ["failed", "canceled"].includes(refund.status)) {
        refundId = refund.id;
        refundStatus = refund.status;
      } else {
        return custom(res, 409, "Etat du remboursement incoherent.", null, {
          code: "STRIPE_REFUND_STATE_CONFLICT",
        });
      }
    } else {
      refundStatus = refund.status;
    }
    const data = { refundId, refundStatus };
    if (alreadyRefunded) data.already_refunded = true;
    if (partialRefund) data.partial_refund = true;
    if (persistence && persistence.business_status_unchanged) {
      data.business_status_unchanged = true;
      data.orderStatus = persistence.order_status;
    }
    success(
      res,
      refundStatus === "succeeded"
        ? "Commande remboursee."
        : "Demande de remboursement enregistree.",
      null,
      data,
    );
  } catch (error) {
    failed(res, "Erreur lors du remboursement Stripe.");
  }
};

exports.buildMarkQrTablePaymentAtCounter = buildMarkQrTablePaymentAtCounter;
exports.markQrTablePaymentAtCounter = buildMarkQrTablePaymentAtCounter();

exports.buildRefundPaidOrderController = buildRefundPaidOrderController;
exports.refundPaidOrder = buildRefundPaidOrderController();

const buildTerminalOrderRefundService = ({
  getStripe: getStripeClient = getStripe,
  terminalStore,
  findOrderById = async (orderId, shopId) => {
    const rows = await mFindOrderById(orderId, shopId);
    return rows.length ? rows : findCommercialOrderById(orderId, shopId);
  },
} = {}) => {
  const context = async (shopId, orderId) => {
    const [order] = await findOrderById(orderId, shopId);
    if (!order || Number(order.shopid) !== shopId || Number(order.id) !== orderId
      || order.stripe_terminal_payment_id == null
      || !["paid", "refund_pending", "refunded"].includes(order.payment_status)) throw new Error("Invalid Terminal order");
    const paymentId = Number(order.stripe_terminal_payment_id);
    const store = terminalStore || getTerminalStore();
    const payment = await store.findPaymentSession({ shopId, paymentId });
    const allocation = await store.findOrderAllocation({ shopId, orderId, paymentId });
    if (!payment || payment.status !== "succeeded" || !payment.stripe_payment_intent_id || !payment.stripe_connected_account_id
      || Number(payment.shopid) !== shopId || Number(payment.id) !== paymentId
      || !allocation || !Number.isSafeInteger(allocation.amount_cents) || allocation.amount_cents < 0
      || Number(allocation.shopid) !== shopId || Number(allocation.order_id) !== orderId
      || Number(allocation.terminal_payment_id) !== paymentId) throw new Error("Invalid Terminal allocation");
    return { store, payment, allocation, scope: { shopId, orderId, paymentId } };
  };
  const validateOwnership = async ({ payment, scope }) => {
    const intent = await getStripeClient().paymentIntents.retrieve(payment.stripe_payment_intent_id);
    if (!intent || intent.id !== payment.stripe_payment_intent_id || intent.status !== "succeeded"
      || intent.amount !== payment.amount_cents || intent.currency !== payment.currency
      || stripeObjectId(intent.on_behalf_of) !== payment.stripe_connected_account_id
      || (readSettlementTerms(intent)?.accountId ?? stripeObjectId(intent.transfer_data?.destination)) !== payment.stripe_connected_account_id
      || !intent.metadata || intent.metadata.shop_id !== String(scope.shopId)
      || intent.metadata.terminal_payment_id !== String(scope.paymentId)) {
      throw new Error("Terminal payment ownership mismatch");
    }
    return intent;
  };
  const dto = (allocation) => ({ refundId: allocation.stripe_refund_id, refundStatus: allocation.refund_status });
  const persist = async ({ scope, store }, refund, generation, authoritative) => dto(await retryTerminalTransaction(
    store.withTransaction,
    (transaction) => transaction.recordOrderRefund({ ...scope, generation,
      refundId: refund.id, refundStatus: refund.status, authoritative }),
  ));
  const validateRefund = ({ scope, payment, allocation }, refund) => {
    const metadata = refund && refund.metadata || {};
    const generation = Number(metadata.refund_attempt_generation);
    if (!refund || !refund.id || metadata.shop_id !== String(scope.shopId)
      || metadata.order_id !== String(scope.orderId) || metadata.terminal_payment_id !== String(scope.paymentId)
      || !Number.isSafeInteger(generation) || generation < 0 || String(generation) !== metadata.refund_attempt_generation
      || refund.amount !== allocation.amount_cents || stripeObjectId(refund.payment_intent) !== payment.stripe_payment_intent_id
      || refund.currency !== payment.currency
      || !["succeeded", "pending", "requires_action", "failed", "canceled"].includes(refund.status)) {
      throw new Error("Terminal refund mismatch");
    }
    return generation;
  };
  const reconcileTerminalRefund = async (refund) => {
    try {
      const metadata = refund.metadata || {};
      const shopId = Number(metadata.shop_id);
      const orderId = Number(metadata.order_id);
      if (![shopId, orderId].every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error("Invalid refund scope");
      const current = await context(shopId, orderId);
      const generation = validateRefund(current, refund);
      await validateOwnership(current);
      return await persist(current, refund, generation, true);
    } catch (error) {
      throw new DomainError(502, "TERMINAL_REFUND_FAILED", "Impossible de confirmer le remboursement terminal.");
    }
  };
  const refundTerminalOrder = async ({ shopId, orderId, actorId }) => {
    let result;
    try {
      if (![shopId, orderId, actorId].every((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0)) {
        throw new Error("Invalid refund scope");
      }
      shopId = Number(shopId);
      orderId = Number(orderId);
      const current = await context(shopId, orderId);
      const { store, payment, allocation, scope } = current;
      const { paymentId } = scope;
      const intent = await validateOwnership(current);

      // Wait for the owner before comparing the observed attempt. Row locks are
      // released before Stripe calls, so webhooks can still reconcile in flight.
      result = await store.withOrderRefundLock(scope, async (lockedStore) => {
        const { attempt, matched } = await retryTerminalTransaction(lockedStore.withTransaction,
          (transaction) => transaction.reserveOrderRefund({ ...scope, generation: allocation.refund_generation,
            observedStatus: allocation.refund_status }));
        // A stale observer may report the current attempt, never create for it.
        if (!matched) return dto(attempt);
        const generation = attempt.refund_generation;
        const locked = { ...current, store: lockedStore };
        if (allocation.amount_cents === 0) return persist(locked, { id: null, status: "succeeded" }, generation, false);
        const stripe = getStripeClient();
        const metadata = { shop_id: String(shopId), order_id: String(orderId), terminal_payment_id: String(paymentId),
          refund_attempt_generation: String(generation) };
        const matches = (refund) => Object.keys(metadata).every((key) => (refund.metadata || {})[key] === metadata[key]);
        let refund = attempt.stripe_refund_id ? await stripe.refunds.retrieve(attempt.stripe_refund_id) : null;
        if (attempt.stripe_refund_id && (!refund || refund.id !== attempt.stripe_refund_id)) {
          throw new Error("Terminal refund identity mismatch");
        }
        let cursor;
        const seen = new Set();
        // Recover the refund from Stripe even after its idempotency cache expires.
        while (!attempt.stripe_refund_id) {
          const page = await stripe.refunds.list({ payment_intent: payment.stripe_payment_intent_id, limit: 100,
            ...(cursor ? { starting_after: cursor } : {}) });
          if (!page || !Array.isArray(page.data) || typeof page.has_more !== "boolean") throw new Error("Invalid refund list");
          for (const candidate of page.data) {
            if (!candidate.id || seen.has(candidate.id)) throw new Error("Invalid refund page");
            seen.add(candidate.id);
            if (matches(candidate)) {
              if (refund) throw new Error("Ambiguous Terminal refund");
              refund = candidate;
            }
          }
          if (!page.has_more) break;
          if (!page.data.length) throw new Error("Incomplete refund page");
          cursor = page.data[page.data.length - 1].id;
        }
        const authoritative = Boolean(refund);
        if (!refund) refund = await stripe.refunds.create({
          payment_intent: payment.stripe_payment_intent_id, amount: allocation.amount_cents,
          ...refundTransferParams(intent), metadata,
        }, { idempotencyKey: `terminal-refund:${shopId}:${paymentId}:${orderId}:g${generation}` });
        if (validateRefund(current, refund) !== generation) throw new Error("Terminal refund generation mismatch");
        return persist(locked, refund, generation, authoritative);
      });
    } catch (error) {
      throw new DomainError(502, "TERMINAL_REFUND_FAILED", "Impossible de confirmer le remboursement terminal.");
    }
    if (result === null) {
      throw new DomainError(409, "TERMINAL_REFUND_BUSY", "Remboursement terminal en cours. Veuillez reessayer.", { retryable: true });
    }
    return result;
  };
  return { refundTerminalOrder, reconcileTerminalRefund };
};

const terminalOrderRefundService = buildTerminalOrderRefundService();
exports.buildTerminalOrderRefundService = buildTerminalOrderRefundService;
exports.refundTerminalOrder = terminalOrderRefundService.refundTerminalOrder;
