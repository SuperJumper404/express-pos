const crypto = require('crypto');
const pool = require('../config/dbPool');
const { withTransaction } = require('../helpers/withTransaction');
const DomainError = require('../helpers/domainError');
const { isStripeRequiredBeforeOrder, QR_PAYMENT_WINDOW_MS } = require('../helpers/qrPaymentMode');
const { finalizeReservations } = require('../modules/m_checkout');
const { buildLoyalty } = require('../modules/m_loyalty');
const { sessionBody, trustedUrl, verifyResource, transitionForSession, bankPaymentBody, bankCheckoutUrl } = require('./mollieQrDomain');

const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
const complete = state => ['paid', 'counter', 'canceled'].includes(state);
const missing = () => new DomainError(404, 'MOLLIE_QR_NOT_FOUND', 'Tentative de paiement introuvable.');
const pending = (payment) => new DomainError(409, 'MOLLIE_QR_IN_PROGRESS',
  'Le paiement Mollie peut encore aboutir. Réessayez après sa confirmation ou son expiration.', payment);
const urls = () => ({ returnUrl: process.env.MOLLIE_QR_RETURN_URL, webhookBase: process.env.MOLLIE_QR_WEBHOOK_BASE_URL });
const api = () => require('./mollieApi');
const query = async (db, sql, params) => (await db.query(sql, params))[0];

async function reserveAttempt({ connection, checkout, orderId, total }, merchant, bankMethod) {
  const amount = Math.round(total * 100);
  if (!Number.isSafeInteger(amount) || amount < 1) throw new DomainError(422, 'MOLLIE_AMOUNT_INVALID', 'Montant de paiement invalide.');
  await connection.query(`INSERT INTO mollie_qr_attempts
    (order_id,shop_id,service_point_id,token_hash,attempt_key,organization_id,profile_id,test_mode,amount_cents,bank_method)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, [orderId, checkout.shopId, checkout.servicePointId, tokenHash(checkout.clientOrderToken),
    crypto.randomUUID(), merchant.organizationId, merchant.profileId, merchant.testMode ? 1 : 0, amount, bankMethod || null]);
}

async function findOwned(shopId, pointId, orderId, token) {
  if (!Number.isSafeInteger(Number(orderId)) || Number(orderId) < 1 || typeof token !== 'string' || !token) throw missing();
  const [row] = await query(pool, `SELECT * FROM mollie_qr_attempts WHERE shop_id=? AND service_point_id=?
    AND order_id=? AND token_hash=?`, [shopId, pointId, orderId, tokenHash(token)]);
  if (!row) throw missing();
  return row;
}

async function hasAttempt(shopId, pointId, token) {
  if (typeof token !== 'string' || !token.trim() || token.trim().length > 64) return false;
  const normalized = token.trim();
  const [row] = await query(pool, `SELECT 1 FROM orders o JOIN mollie_qr_attempts a ON a.order_id=o.id AND a.shop_id=o.shopid
    WHERE o.shopid=? AND o.client_order_token=? AND a.service_point_id=? AND a.token_hash=? LIMIT 1`,
    [shopId, normalized, pointId, tokenHash(normalized)]);
  return Boolean(row);
}

async function request(attempt, path, options = {}) {
  return api().requestMollie(attempt.shop_id, path, {
    ...options, organizationId: attempt.organization_id, testMode: Boolean(Number(attempt.test_mode)),
  });
}

async function fetchSession(attempt) {
  const session = attempt.session_id
    ? await request(attempt, '/v2/sessions/' + attempt.session_id)
    : await request(attempt, '/v2/sessions', {
      method: 'POST', idempotencyKey: attempt.attempt_key, body: sessionBody(attempt, urls()),
    });
  verifyResource(attempt, session, 'session');
  if (attempt.session_id && session.id !== attempt.session_id) throw pending();
  return session;
}

const response = (row, token) => ({
  provider: 'mollie', orderId: Number(row.order_id), state: row.state,
  ...(row.state === 'open' && token ? { clientAccessToken: token } : {}),
});

async function lockedAttempt(connection, key) {
  const [row] = await query(connection, 'SELECT * FROM mollie_qr_attempts WHERE attempt_key=? FOR UPDATE', [key]);
  if (!row) throw missing();
  return row;
}

async function finishOrder(connection, row, target, payment) {
  const [order] = await query(connection, `SELECT id, operator, customerID, payment_status, payment_provider, subtotal
    FROM orders WHERE shopid=? AND id=? FOR UPDATE`, [row.shop_id, row.order_id]);
  if (!order || order.payment_provider !== 'mollie' || order.payment_status !== 'requires_payment'
    || Math.round(Number(order.subtotal) * 100) !== Number(row.amount_cents)) throw pending();
  const orderId = Number(row.order_id);
  const shopId = Number(row.shop_id);
  await finalizeReservations({ connection, orderId, status: target === 'canceled' ? 'release' : 'commit',
    operator: Number(order.operator || order.customerID || 0), existingReservationsOnly: true });
  if (target === 'paid') {
    const method = { applepay: 'Apple Pay', googlepay: 'Google Pay', creditcard: 'Carte bancaire',
      bancontact: 'Bancontact', paybybank: 'Pay by Bank' }[payment.method] || 'Mollie';
    await connection.query("UPDATE orders SET payment_status='paid', payment=?, finished=UTC_TIMESTAMP() WHERE id=? AND shopid=?",
      [method, orderId, shopId]);
    await buildLoyalty().settlePaidOrder({ connection, shopId, orderId, paymentKey: 'mollie:' + payment.id, paidCents: Number(row.amount_cents) });
  } else if (target === 'counter') {
    await connection.query(`UPDATE orders SET payment_status='unpaid', payment_provider=NULL, payment='Paiement au comptoir',
      finished=UTC_TIMESTAMP() WHERE id=? AND shopid=?`, [orderId, shopId]);
  } else {
    await connection.query(`UPDATE orders SET payment_status='canceled', status=4, finished=UTC_TIMESTAMP(),
      client_order_token=NULL, client_order_payload_hash=NULL WHERE id=? AND shopid=?`, [orderId, shopId]);
    await buildLoyalty().release({ connection, shopId, orderId });
  }
}

async function recordPayment(attempt, paymentId) {
  if (!/^tr_[a-zA-Z0-9]+$/.test(paymentId)) throw missing();
  const payment = verifyResource(attempt, await request(attempt, '/v2/payments/' + paymentId), 'payment');
  if (payment.id !== paymentId) throw pending();
  return withTransaction(async connection => {
    const row = await lockedAttempt(connection, attempt.attempt_key);
    if (complete(row.state)) {
      if (payment.status === 'paid' && (row.state !== 'paid' || row.payment_id !== payment.id)) throw pending();
      return response(row);
    }
    const terminal = ['failed', 'expired', 'canceled'];
    if (row.payment_id && row.payment_id !== payment.id && payment.status !== 'paid'
      && !terminal.includes(row.payment_status)) return response(row);
    if (row.payment_id === payment.id && terminal.includes(row.payment_status)
      && !terminal.includes(payment.status) && payment.status !== 'paid') return response(row);
    if (payment.status === 'paid') await finishOrder(connection, row, 'paid', payment);
    const state = payment.status === 'paid' ? 'paid' : row.state;
    await connection.query('UPDATE mollie_qr_attempts SET payment_id=?, payment_status=?, state=? WHERE order_id=?',
      [payment.id, payment.status, state, row.order_id]);
    return response({ ...row, state });
  });
}

async function closeAttempt(connection, row, action) {
  const state = action === 'counter' ? 'counter' : 'canceled';
  if (state === 'counter') {
    const [shop] = await query(connection, 'SELECT qr_payment_mode FROM shop WHERE id=? FOR SHARE', [row.shop_id]);
    if (!shop || isStripeRequiredBeforeOrder(shop.qr_payment_mode)) throw new DomainError(422, 'QR_ONLINE_REQUIRED', 'Le paiement en ligne est obligatoire.');
  }
  await finishOrder(connection, row, state);
  return state;
}

async function closeUnpublished(attempt, action) {
  return withTransaction(async connection => {
    const row = await lockedAttempt(connection, attempt.attempt_key);
    if (complete(row.state)) return response(row);
    // Components cannot receive their credential before the session ID is committed.
    if (row.session_id || row.payment_id) return null;
    const state = await closeAttempt(connection, row, action);
    await connection.query('UPDATE mollie_qr_attempts SET state=?, session_id=? WHERE order_id=?', [state, null, row.order_id]);
    return response({ ...row, state });
  });
}

function verifyBankPayment(attempt, payment, paymentId) {
  verifyResource(attempt, payment, 'payment');
  if ((paymentId && payment.id !== paymentId) || (payment.method && payment.method !== attempt.bank_method) ||
      (payment.status === 'paid' && payment.method !== attempt.bank_method)) throw pending();
  return payment;
}

const canCancelBankPayment = (payment) =>
  ['open', 'pending'].includes(payment.status) && payment.isCancelable === true;
const bankPaymentDeadline = (payment) => {
  const createdAt = Date.parse(payment.createdAt);
  return Number.isFinite(createdAt) ? createdAt + QR_PAYMENT_WINDOW_MS : null;
};

async function recordBankPayment(attempt, payment, action) {
  const result = await withTransaction(async connection => {
    const row = await lockedAttempt(connection, attempt.attempt_key);
    if (row.payment_id && row.payment_id !== payment.id) throw pending();
    if (complete(row.state)) {
      if (payment.status === 'paid' && row.state !== 'paid') throw pending();
      return response(row);
    }
    let state = payment.status === 'open' ? 'open' : 'awaiting_payment';
    if (payment.status === 'paid') {
      await finishOrder(connection, row, 'paid', payment);
      state = 'paid';
    } else if (['failed', 'canceled', 'expired'].includes(payment.status)) {
      state = await closeAttempt(connection, row, action);
    } else if (row.state === 'awaiting_payment' && payment.status === 'open') {
      state = 'awaiting_payment';
    }
    await connection.query(`UPDATE mollie_qr_attempts SET payment_id=?, payment_status=?, state=?,
      next_check_at=DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 MINUTE) WHERE order_id=?`, [payment.id, payment.status, state, row.order_id]);
    return response({ ...row, state });
  });
  const canPayAtCounter = ['open', 'awaiting_payment'].includes(result.state) && canCancelBankPayment(payment);
  return {
    ...result,
    canPayAtCounter,
    ...(!complete(result.state) && { deadline: bankPaymentDeadline(payment) }),
    ...(result.state === 'open' && action === 'refresh' ? { checkoutUrl: bankCheckoutUrl(payment) } : {}),
  };
}

async function reconcileBankPayment(attempt, action) {
  const path = attempt.payment_id ? '/v2/payments/' + attempt.payment_id : '/v2/payments';
  let payment;
  try {
    payment = await request(attempt, path, attempt.payment_id ? {} : {
      method: 'POST', idempotencyKey: attempt.attempt_key, body: bankPaymentBody(attempt, urls()),
    });
  } catch (error) {
    if (!attempt.payment_id && error.code === 'MOLLIE_API_ERROR' && [400, 401, 403, 404, 422].includes(error.providerStatus)) {
      const result = await closeUnpublished(attempt, 'cancel');
      if (result?.state === 'canceled') throw new DomainError(422, 'MOLLIE_QR_SESSION_REJECTED',
        'Le restaurant ne peut pas accepter ce paiement Mollie pour le moment.');
    }
    throw error;
  }
  verifyBankPayment(attempt, payment, attempt.payment_id);
  const deadline = bankPaymentDeadline(payment);
  const timedOut = payment.status === 'open' && attempt.state !== 'awaiting_payment' &&
    deadline !== null && deadline <= Date.now();
  if ((action !== 'refresh' || timedOut) && canCancelBankPayment(payment)) {
    try {
      payment = verifyBankPayment(attempt, await request(attempt, '/v2/payments/' + payment.id, { method: 'DELETE' }), payment.id);
    } catch (error) {
      if (error.code !== 'MOLLIE_API_ERROR' || ![404, 422].includes(error.providerStatus)) throw error;
      payment = verifyBankPayment(attempt, await request(attempt, '/v2/payments/' + payment.id), payment.id);
    }
  }
  return recordBankPayment(attempt, payment, action);
}

// A Checkout Session has no payment ID. Walk one merchant page per check.
// Expiry starts its own scan before any inventory can be released.
async function scanSessionPayments(attempt, session) {
  const expired = session.status === 'expired';
  const cursorColumn = expired ? 'expiry_cursor' : 'recovery_cursor';
  const from = attempt[cursorColumn] || null;
  const page = await request(attempt, '/v2/payments', {
    query: { profileId: attempt.profile_id, limit: 100, ...(from && { from }) },
  });
  const payments = page?._embedded?.payments;
  if (!Array.isArray(payments)) throw pending();
  const matches = payments.filter(payment => {
    if (!payment || payment.metadata?.attempt !== attempt.attempt_key) return false;
    if (expired ? ['canceled', 'failed', 'expired'].includes(payment.status) : payment.status !== 'paid') return false;
    try {
      verifyResource(attempt, payment, 'payment');
      return true;
    } catch (error) {
      if (error.code === 'MOLLIE_QR_MISMATCH') return false;
      throw error;
    }
  });
  const paid = matches.filter(payment => payment.status === 'paid');
  if (paid.length > 1) throw pending();
  const match = paid[0] || matches[0];
  if (match) {
    const result = await recordPayment(attempt, match.id);
    if (result.state !== 'paid' && expired && from) {
      // A later failure of this payment must start a fresh absence check.
      await pool.query('UPDATE mollie_qr_attempts SET expiry_cursor=NULL WHERE order_id=? AND expiry_cursor=?', [attempt.order_id, from]);
    }
    return { result, exhausted: false };
  }

  // Mollie orders payments newest first. An older page cannot contain a
  // payment created by this session. The next pass can check new arrivals.
  const oldest = payments[payments.length - 1];
  const beforeSession = oldest && Date.parse(oldest.createdAt) < Date.parse(session.createdAt);
  let next = null;
  if (!beforeSession && page._links?.next !== null) {
    if (typeof page._links?.next?.href !== 'string') throw pending();
    next = new URL(page._links.next.href).searchParams.get('from');
    if (!/^tr_[a-zA-Z0-9]+$/.test(next) || next === from) throw pending();
  }
  if (next !== from) {
    await pool.query(`UPDATE mollie_qr_attempts SET ${cursorColumn}=? WHERE order_id=?
      AND ${cursorColumn} <=> ? AND state IN ('creating','open','awaiting_payment')`, [next, attempt.order_id, from]);
  }
  return { exhausted: next === null };
}

async function reconcile(attempt, action = 'refresh') {
  if (complete(attempt.state)) return response(attempt);
  if (!attempt.session_id && (action === 'counter' || action === 'cancel')) {
    const result = await closeUnpublished(attempt, action);
    if (result) return result;
  }
  if (attempt.bank_method) return reconcileBankPayment(attempt, action);
  if (attempt.payment_id) {
    const result = await recordPayment(attempt, attempt.payment_id);
    if (complete(result.state)) return result;
  }
  let session;
  try {
    session = await fetchSession(attempt);
  } catch (error) {
    if (!attempt.session_id && error.code === 'MOLLIE_API_ERROR' && [400, 401, 403, 404, 422].includes(error.providerStatus)) {
      const result = await closeUnpublished(attempt, 'cancel');
      if (result?.state === 'canceled') throw new DomainError(422, 'MOLLIE_QR_SESSION_REJECTED',
        'Le restaurant ne peut pas accepter ce paiement Mollie pour le moment.');
    }
    throw error;
  }
  let expiryVerified = false;
  if (session.status === 'expired' || (session.status === 'completed' && attempt.session_id === session.id)) {
    const scan = await scanSessionPayments(attempt, session);
    if (scan.result?.state === 'paid') return scan.result;
    expiryVerified = session.status === 'expired' && scan.exhausted;
  }
  return withTransaction(async connection => {
    const row = await lockedAttempt(connection, attempt.attempt_key);
    if (complete(row.state)) return response(row);
    // Only the persisted session can ever be passed to the browser.
    if (row.session_id && row.session_id !== session.id) throw pending();
    const remoteState = transitionForSession(session.status, row.payment_status);
    let state = remoteState === 'expired' && !expiryVerified ? 'awaiting_payment' : remoteState;
    if (state === 'expired') {
      state = await closeAttempt(connection, row, action);
    }
    await connection.query(`UPDATE mollie_qr_attempts SET state=?, session_id=?, next_check_at=DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 MINUTE)
      WHERE order_id=?`, [state, session.id, row.order_id]);
    return {
      ...response({ ...row, state }, session.clientAccessToken),
      ...(!complete(state) && { deadline: Date.parse(session.expiresAt) || null }),
    };
  });
}

async function webhook(attemptKey, paymentId) {
  if (!/^[0-9a-f-]{36}$/.test(attemptKey) || !/^tr_[a-zA-Z0-9]+$/.test(paymentId)) throw missing();
  const [row] = await query(pool, 'SELECT * FROM mollie_qr_attempts WHERE attempt_key=?', [attemptKey]);
  if (!row) throw missing();
  const result = row.bank_method
    ? await recordBankPayment(row, verifyBankPayment(row, await request(row, '/v2/payments/' + paymentId), paymentId), 'refresh')
    : await recordPayment(row, paymentId);
  if (row.state === 'paid' && row.payment_id === paymentId) {
    await require('./mollieQrRefunds').reconcileMollieQrRefund(row.shop_id, row.order_id);
  }
  return result;
}

async function runMollieQrMaintenance() {
  const rows = await query(pool, `SELECT *, (created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 15 MINUTE)) AS creation_expired
    FROM mollie_qr_attempts WHERE state IN ('creating','open','awaiting_payment')
    AND next_check_at <= UTC_TIMESTAMP() ORDER BY next_check_at, order_id LIMIT 50`, []);
  for (const row of rows) {
    try {
      await reconcile(row, (!row.session_id && row.creation_expired) ? 'cancel' : 'refresh');
    } catch (error) {
      await pool.query('UPDATE mollie_qr_attempts SET next_check_at=DATE_ADD(UTC_TIMESTAMP(), INTERVAL 5 MINUTE) WHERE order_id=?', [row.order_id]);
      console.error('Mollie QR reconciliation deferred', { orderId: row.order_id, code: error.code || 'UPSTREAM_ERROR' });
    }
  }
}

module.exports = { reserveAttempt, findOwned, hasAttempt, reconcile, webhook, pending, runMollieQrMaintenance,
  validateUrls() { trustedUrl(urls().returnUrl); trustedUrl(urls().webhookBase); } };
