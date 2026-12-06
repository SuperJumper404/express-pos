const DomainError = require('../helpers/domainError');
const { isIP } = require('node:net');

const minimumQrAmountCents = method => method === 'bancontact' ? 2 : method === 'paybybank' ? 1 : 50;

function trustedUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash) return url;
  } catch (_) {}
  throw new DomainError(503, 'MOLLIE_QR_CONFIGURATION', 'La configuration du paiement Mollie est incomplète.');
}

function sessionBody(attempt, urls) {
  const amount = { currency: 'EUR', value: (Number(attempt.amount_cents) / 100).toFixed(2) };
  const description = 'Commande ' + attempt.order_id;
  const redirect = trustedUrl(urls.returnUrl);
  redirect.searchParams.set('mollie_order', String(attempt.order_id));
  const webhook = trustedUrl(urls.webhookBase);
  webhook.pathname = webhook.pathname.replace(/\/$/, '') + '/' + attempt.attempt_key;
  return {
    amount, description, profileId: attempt.profile_id, redirectUrl: redirect.toString(),
    lines: [{ description, quantity: 1, unitPrice: amount, totalAmount: amount }],
    metadata: { order_id: String(attempt.order_id), shop_id: String(attempt.shop_id), attempt: attempt.attempt_key },
    payment: { webhookUrl: webhook.toString() },
  };
}

function verifyResource(attempt, remote, kind) {
  const metadata = remote && remote.metadata;
  const prefix = kind === 'session' ? /^sess_[a-zA-Z0-9]+$/ : /^tr_[a-zA-Z0-9]+$/;
  if (!remote || remote.resource !== kind || !prefix.test(remote.id)
    || !remote.amount || remote.amount.currency !== 'EUR'
    || remote.amount.value !== (Number(attempt.amount_cents) / 100).toFixed(2)
    || remote.profileId !== attempt.profile_id || remote.mode !== (Number(attempt.test_mode) ? 'test' : 'live')
    || !metadata || metadata.attempt !== attempt.attempt_key
    || metadata.order_id !== String(attempt.order_id) || metadata.shop_id !== String(attempt.shop_id)) {
    throw new DomainError(409, 'MOLLIE_QR_MISMATCH', 'Le paiement ne correspond pas à cette commande.');
  }
  return remote;
}

function bankPaymentBody(attempt, urls) {
  const { payment, ...body } = sessionBody(attempt, urls);
  return { ...body, webhookUrl: payment.webhookUrl, method: attempt.bank_method, locale: 'fr_FR' };
}

function bankCheckoutUrl(payment) {
  const url = trustedUrl(payment._links?.checkout?.href);
  // The authenticated Mollie payment response can point directly to its banking partner.
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (url.port || isIP(host) || !host.includes('.') || /\.(localhost|local|internal)$/.test(host)) {
    throw new DomainError(502, 'MOLLIE_QR_CHECKOUT_URL_INVALID', 'Le lien de paiement Mollie est invalide.');
  }
  return url.toString();
}

function transitionForSession(status, paymentStatus) {
  if (status === 'expired' && (!paymentStatus || ['failed', 'canceled', 'expired'].includes(paymentStatus))) return 'expired';
  if (status === 'open' && !['paid', 'authorized', 'pending', 'open'].includes(paymentStatus)) return 'open';
  return 'awaiting_payment';
}

module.exports = { sessionBody, trustedUrl, verifyResource, transitionForSession, bankPaymentBody, bankCheckoutUrl, minimumQrAmountCents };
