const express = require('express');
const { authentication } = require('../helpers/middleware/auth');
const { attachOptionalCustomerSession, requireCustomerCsrfIfPresent } = require('../helpers/middleware/customerAuth');
const { buildLoyaltyPhoneCheckout } = require('../helpers/middleware/loyaltyPhoneCheckout');
const { custom } = require('../helpers/response');
const DomainError = require('../helpers/domainError');
const { createCheckout, normalizeCheckoutRequestBody, checkoutCustomerContext } = require('../modules/m_checkout');
const { findQrCheckout, normalizeToken, qrCheckoutView } = require('../modules/m_qrCheckoutRecovery');
const { mGetShopInfo } = require('../modules/m_shop');
const { getMollieBankMethods } = require('../modules/m_paymentProvider');
const { getMollieConnection, requestMollie } = require('../services/mollieApi');
const qr = require('../services/mollieQr');
const { minimumQrAmountCents } = require('../services/mollieQrDomain');

const router = express.Router();
const path = '/mollie/payments/qr-table';
const attachCustomer = buildLoyaltyPhoneCheckout({ attachOptionalCustomerSession });
function handle(work) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await work(req);
      return custom(res, 200, 'Paiement Mollie.', null, result);
    } catch (error) {
      if (error instanceof DomainError) {
        const { status, ...context } = error;
        return custom(res, status, error.message, null, context);
      }
      console.error('Mollie QR request failed', { code: error.code || 'UPSTREAM_ERROR' });
      return custom(res, 502, 'Impossible de vérifier le paiement Mollie. Réessayez.', null, { code: 'MOLLIE_QR_UNAVAILABLE' });
    }
  };
}

function requireTable(req, res, next) {
  if (req.sessionSubject !== 'service_point' || req.orderSource !== 'table_qr' || !req.servicePointId) {
    return custom(res, 403, 'Le paiement est réservé aux commandes à table.', null, { code: 'MOLLIE_TABLE_REQUIRED' });
  }
  next();
}

const withOrderNumber = (row, result) => ({ ...result, ...(row.order_number && { orderNumber: row.order_number }) });

async function resumeCheckout(req, orderId, token, bankMethod) {
  const row = await qr.findOwned(req.shopid, req.servicePointId, orderId, token);
  if ((row.bank_method || null) !== (bankMethod || null)) {
    throw new DomainError(409, 'MOLLIE_QR_METHOD_CHANGED', 'Le moyen de cette tentative est déjà fixé. Reprenez le paiement en cours.');
  }
  return withOrderNumber(row, await qr.reconcile(row));
}

router.post(path, authentication, requireTable, attachCustomer, requireCustomerCsrfIfPresent, handle(async req => {
  const token = normalizeToken(req.body.client_order_token);
  const bankMethod = req.body.mollie_bank_method;
  const previous = await findQrCheckout({ shopId: req.shopid, servicePointId: req.servicePointId, token });
  if (previous) {
    const view = qrCheckoutView(previous);
    if (view.state === 'closed') throw new DomainError(409, 'QR_CHECKOUT_CLOSED', 'Cette tentative est terminée.', view);
    if (previous.original_provider !== 'mollie') {
      throw new DomainError(409, 'IDEMPOTENCY_KEY_REUSED', 'Le moyen de paiement est déjà fixé.');
    }
    return resumeCheckout(req, view.orderId, token, bankMethod);
  }

  const input = normalizeCheckoutRequestBody(req.body, { paymentModeOverride: 'mollie' });
  if (input.fulfillmentType && input.fulfillmentType !== 'dine_in' || input.isTakeaway) {
    throw new DomainError(422, 'MOLLIE_TABLE_REQUIRED', 'Le paiement est réservé aux commandes à table.');
  }
  qr.validateUrls();
  const merchant = await getMollieConnection(req.shopid);
  const bankMethods = await getMollieBankMethods(req.shopid);
  if (bankMethods.length || bankMethod !== undefined) {
    if (!bankMethods.includes(bankMethod) || !merchant?.profileId) {
      throw new DomainError(422, 'MOLLIE_QR_METHOD_INVALID', 'Choisissez Bancontact ou Pay by Bank.');
    }
    const options = { organizationId: merchant.organizationId };
    const [profile, onboarding, methods] = await Promise.all([
      requestMollie(req.shopid, '/v2/profiles/' + merchant.profileId, options),
      requestMollie(req.shopid, '/v2/onboarding/me', options),
      requestMollie(req.shopid, '/v2/methods', { ...options, testMode: merchant.testMode,
        query: { profileId: merchant.profileId, resource: 'payments' } }),
    ]);
    if (profile?.id !== merchant.profileId || profile.status !== 'verified' || onboarding?.canReceivePayments !== true ||
        !methods?._embedded?.methods?.some(method => method.id === bankMethod)) {
      throw new DomainError(409, 'MOLLIE_QR_METHOD_UNAVAILABLE', 'Mollie ne permet pas encore ce moyen de paiement.');
    }
  }
  const customer = checkoutCustomerContext(req);
  const checkout = await createCheckout({
    ...input, shopId: req.shopid, actorId: req.id, sessionSubject: req.sessionSubject,
    servicePointId: req.servicePointId, orderSource: req.orderSource, ...(customer && { verifiedCustomer: customer }),
    minimumMollieAmountCents: minimumQrAmountCents(bankMethod),
    async reserveMollieAttempt(context) {
      const [[shop]] = await context.connection.query('SELECT kitchen_closed FROM shop WHERE id=?', [req.shopid]);
      if (!shop || [1, true, '1', 'true'].includes(shop.kitchen_closed)) throw new DomainError(422, 'KITCHEN_CLOSED', 'La cuisine est fermée.');
      const [[current]] = await context.connection.query('SELECT organization_id,profile_id FROM mollie_connections WHERE shopid=? FOR SHARE', [req.shopid]);
      if (!current || !merchant || !merchant.profileId || current.profile_id !== merchant.profileId || current.organization_id !== merchant.organizationId) throw new DomainError(422, 'MOLLIE_NOT_CONNECTED', 'Le restaurant doit connecter Mollie.');
      const methods = await getMollieBankMethods(req.shopid, context.connection);
      if (methods.length ? !methods.includes(bankMethod) : bankMethod !== undefined) {
        throw new DomainError(409, 'MOLLIE_QR_METHOD_UNAVAILABLE', 'Ce moyen de paiement a changé. Actualisez le panier.');
      }
      await qr.reserveAttempt(context, merchant, bankMethod);
    },
  });
  return resumeCheckout(req, checkout.orderId, token, bankMethod);
}));

function owned(action) {
  return handle(async req => {
    const row = await qr.findOwned(req.shopid, req.servicePointId, req.params.orderId, req.get('X-Checkout-Token'));
    if (action === 'counter') {
      const [shop] = await mGetShopInfo(req.shopid);
      if (!shop || require('../helpers/qrPaymentMode').isStripeRequiredBeforeOrder(shop.qr_payment_mode)) {
        throw new DomainError(422, 'QR_ONLINE_REQUIRED', 'Le paiement en ligne est obligatoire.');
      }
    }
    const result = await qr.reconcile(row, action);
    if (action === 'cancel' && result.state !== 'canceled' || action === 'counter' && result.state !== 'counter') {
      throw qr.pending(row.bank_method && action === 'counter' ? result : undefined);
    }
    return withOrderNumber(row, result);
  });
}

router.get(path + '/:orderId', authentication, requireTable, owned('refresh'));
router.post(path + '/:orderId/cancel', authentication, requireTable, owned('cancel'));
router.post(path + '/:orderId/pay-at-counter', authentication, requireTable, owned('counter'));
router.post(path + '/webhook/:attemptKey', express.urlencoded({ extended: false, limit: '2kb' }), handle(async req => {
  await qr.webhook(req.params.attemptKey, req.body && req.body.id);
  return { received: true };
}));

module.exports = router;
