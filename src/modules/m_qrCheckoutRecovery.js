const { createHash } = require('node:crypto');
const pool = require('../config/dbPool');
const { ORDER_STATUSES } = require('../helpers/orderStatus');
const { custom } = require('../helpers/response');

const hashToken = token => createHash('sha256').update(token).digest('hex');
const normalizeToken = token => typeof token === 'string' && token.trim().length <= 64 ? token.trim() : '';
const isTableCheckout = req => req.sessionSubject === 'service_point' && req.orderSource === 'table_qr' &&
  Number.isSafeInteger(Number(req.shopid)) && Number(req.shopid) > 0 &&
  Number.isSafeInteger(Number(req.servicePointId)) && Number(req.servicePointId) > 0;

async function findQrCheckout({ shopId, token, servicePointId, connection }) {
  const normalized = normalizeToken(token);
  if (!normalized) return null;
  const scoped = servicePointId != null;
  const [rows] = await (connection || pool).query(
    `SELECT q.order_id AS id, q.order_number AS ordernumber, q.service_point_id, q.original_provider,
            q.stripe_config, o.id AS active_order_id, a.id AS archive_id, a.hidden_from_history,
            CASE WHEN o.id IS NOT NULL THEN o.status ELSE a.status END AS status,
            CASE WHEN o.id IS NOT NULL THEN o.payment_status ELSE a.payment_status END AS payment_status,
            CASE WHEN o.id IS NOT NULL THEN o.payment_provider ELSE a.payment_provider END AS payment_provider,
            COALESCE(o.subtotal, a.subtotal) AS subtotal, o.client_order_payload_hash, o.stripe_payment_intent_id
     FROM qr_checkout_attempts q
     ${scoped ? "JOIN service_points p ON p.id = q.service_point_id AND p.shopid = q.shop_id AND p.type = 'table' AND p.is_active = 1" : ""}
     LEFT JOIN orders o ON o.id = q.order_id AND o.shopid = q.shop_id AND o.service_point_id = q.service_point_id AND o.order_source = 'table_qr'
     LEFT JOIN archives a ON a.id = q.archive_id AND a.shopid = q.shop_id AND a.service_point_id = q.service_point_id AND a.order_source = 'table_qr'
     WHERE q.shop_id = ? AND q.token_hash = ?${scoped ? ' AND q.service_point_id = ?' : ''} LIMIT 1`,
    [shopId, hashToken(normalized), ...(scoped ? [servicePointId] : [])],
  );
  return rows[0] || null;
}

async function recordQrCheckout({ connection, checkout, orderId, orderNumber, provider, stripeConfig }) {
  await connection.query(
    `INSERT INTO qr_checkout_attempts
      (shop_id, token_hash, service_point_id, order_id, order_number, original_provider, stripe_config)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [checkout.shopId, hashToken(checkout.clientOrderToken), checkout.servicePointId, orderId,
      orderNumber, provider || 'counter', stripeConfig ? JSON.stringify(stripeConfig) : null],
  );
}

function linkQrCheckoutArchive({ connection, orderId, shopId, archiveId }) {
  return connection.query(
    'UPDATE qr_checkout_attempts SET archive_id = ? WHERE shop_id = ? AND order_id = ?',
    [archiveId, shopId, orderId],
  );
}

async function useStripeDefaultMethods({ shopId, orderId, config }) {
  await pool.query(
    `UPDATE qr_checkout_attempts
     SET stripe_config = JSON_SET(COALESCE(stripe_config, ?), '$.defaultPaymentMethods', TRUE)
     WHERE shop_id = ? AND order_id = ?`,
    [JSON.stringify(config), shopId, orderId],
  );
}

function qrCheckoutView(order) {
  const unavailable = !order.active_order_id && !order.archive_id;
  const closed = unavailable || Number(order.hidden_from_history) === 1 ||
    Number(order.status) === ORDER_STATUSES.CANCELED || ['canceled', 'failed'].includes(order.payment_status);
  const online = ['stripe', 'mollie'].includes(order.original_provider);
  const settledAtCounter = online && (!order.payment_provider || order.payment_provider === 'counter') &&
    ['unpaid', 'paid'].includes(order.payment_status);
  const paymentProvider = settledAtCounter ? 'counter' : order.original_provider;
  const paymentPending = Number(order.status) === 0 || (online && !settledAtCounter &&
    !['paid', 'refunded', 'refund_pending'].includes(order.payment_status));
  return {
    orderId: Number(order.id),
    orderNumber: String(order.ordernumber),
    state: closed ? 'closed' : paymentPending ? 'payment_pending' : 'accepted',
    paymentProvider,
  };
}

async function recoverQrCheckout(req, res) {
  if (!isTableCheckout(req)) return custom(res, 403, 'Session table requise.', null, { code: 'QR_TABLE_REQUIRED' });
  try {
    const order = await findQrCheckout({
      shopId: req.shopid, servicePointId: req.servicePointId, token: req.get('X-Checkout-Token'),
    });
    if (!order) return custom(res, 404, 'Commande introuvable.', null, { code: 'QR_CHECKOUT_NOT_FOUND' });
    return custom(res, 200, 'Commande retrouvée.', null, qrCheckoutView(order));
  } catch (error) {
    console.error('QR checkout lookup failed', { code: error.code || 'INTERNAL_ERROR' });
    return custom(res, 500, 'Impossible de vérifier la commande.', null, { code: 'INTERNAL_ERROR' });
  }
}

module.exports = {
  findQrCheckout, isTableCheckout, linkQrCheckoutArchive, normalizeToken, qrCheckoutView, recordQrCheckout,
  recoverQrCheckout, useStripeDefaultMethods,
};
