const test = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../src/config/dbPool');
const { sessionBody } = require('../src/services/mollieQrDomain');
const merchantApi = require('../src/services/mollieApi');
const checkout = require('../src/modules/m_checkout');
const loyalty = require('../src/modules/m_loyalty');

function harness(t) {
  const key = 'fdf6ddf5-8ff0-47ba-a707-eccda4a15df3';
  const row = { shop_id: 4, order_id: 70, service_point_id: 3, state: 'creating', organization_id: 'org_shop',
    profile_id: 'pfl_shop', amount_cents: 1250, test_mode: 1, attempt_key: key };
  const order = { id: 70, operator: 0, customerID: null, payment_provider: 'mollie', payment_status: 'requires_payment', subtotal: '12.50' };
  const paymentPages = new Map();
  const calls = { stock: [], loyalty: [], requests: [], orders: [], refunds: [] };
  t.mock.method(require('../src/services/mollieQrRefunds'), 'reconcileMollieQrRefund', async (...scope) => { calls.refunds.push(scope); });
  const urls = { returnUrl: 'https://shop.example/cart', webhookBase: 'https://api.example/payments/webhook' };
  const oldUrls = [process.env.MOLLIE_QR_WEBHOOK_BASE_URL, process.env.MOLLIE_QR_RETURN_URL];
  process.env.MOLLIE_QR_WEBHOOK_BASE_URL = urls.webhookBase;
  process.env.MOLLIE_QR_RETURN_URL = urls.returnUrl;
  t.after(() => {
    for (const [index, name] of ['MOLLIE_QR_WEBHOOK_BASE_URL', 'MOLLIE_QR_RETURN_URL'].entries()) {
      if (oldUrls[index] == null) delete process.env[name];
      else process.env[name] = oldUrls[index];
    }
  });
  const body = sessionBody(row, urls);
  const session = { ...body, mode: 'test', resource: 'session', id: 'sess_scope', status: 'open', clientAccessToken: 'client-only' };
  const payment = { ...body, mode: 'test', resource: 'payment', id: 'tr_scope', status: 'pending', method: 'creditcard' };
  const query = async (sql, params) => {
    if (sql.startsWith('SELECT id FROM shop')) return [[{ id: row.shop_id }]];
    if (sql.startsWith('SELECT * FROM mollie_qr_attempts')) return [[{ ...row }]];
    if (sql.startsWith('SELECT qr_payment_mode FROM shop')) return [[{ qr_payment_mode: 'pay_at_counter' }]];
    if (sql.includes('FROM orders WHERE shopid=? AND id=? FOR UPDATE')) return [[{ ...order }]];
    if (sql.startsWith('UPDATE orders SET')) { calls.orders.push(sql); return [{ affectedRows: 1 }]; }
    if (sql.startsWith('UPDATE mollie_qr_attempts SET payment_id=')) {
      [row.payment_id, row.payment_status, row.state] = params;
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE mollie_qr_attempts SET expiry_cursor=')) {
      row.expiry_cursor = sql.includes('SET expiry_cursor=NULL') ? null : params[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE mollie_qr_attempts SET recovery_cursor=')) {
      row.recovery_cursor = params[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE mollie_qr_attempts SET state=')) {
      [row.state, row.session_id] = params;
      return [{ affectedRows: 1 }];
    }
    throw new Error(sql);
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'getConnection', async () => ({ query, beginTransaction() {}, commit() {}, rollback() {}, release() {} }));
  t.mock.method(checkout, 'finalizeReservations', async opts => { calls.stock.push(opts.status); });
  t.mock.method(loyalty, 'buildLoyalty', () => ({
    settlePaidOrder: async opts => { calls.loyalty.push(opts.paymentKey); },
    release: async () => { calls.loyalty.push('release'); },
  }));
  t.mock.method(merchantApi, 'requestMollie', async (shop, path, opts) => {
    assert.equal(shop, 4);
    assert.equal(opts.testMode, true);
    assert.equal(opts.organizationId, 'org_shop');
    calls.requests.push([path, opts]);
    if (opts.method === 'DELETE') return calls.cancelPayment();
    if (path === '/v2/payments' && opts.method !== 'POST') return paymentPages.get(opts.query.from) || { _embedded: { payments: [] }, _links: { next: null } };
    if (path === '/v2/payments') return { ...payment };
    return { ...(path.startsWith('/v2/payments/') ? payment : session) };
  });
  delete require.cache[require.resolve('../src/services/mollieQr')];
  return { qr: require('../src/services/mollieQr'), row, order, session, payment, calls, paymentPages };
}

test('reload, completed session, delayed paid webhook and repeated webhook settle the reserved order exactly once', async t => {
  const { qr, row, session, payment, calls } = harness(t);
  assert.equal((await qr.reconcile({ ...row })).clientAccessToken, 'client-only');
  assert.equal(calls.requests[0][1].idempotencyKey, row.attempt_key);
  assert.equal(calls.requests[0][1].body.amount.value, '12.50');
  session.status = 'completed';
  const result = await qr.reconcile({ ...row });
  assert.equal(result.state, 'awaiting_payment');
  assert.equal(result.clientAccessToken, undefined);
  assert.equal(calls.orders.length, 0);
  await qr.webhook(row.attempt_key, payment.id);
  payment.status = 'paid';
  await qr.webhook(row.attempt_key, payment.id);
  await qr.webhook(row.attempt_key, payment.id);
  assert.equal(calls.requests.filter(([path]) => path === '/v2/sessions').length, 1);
  assert.equal(calls.requests.filter(([path]) => path === '/v2/payments/tr_scope').length, 3);
  assert.deepEqual(calls.stock, ['commit']);
  assert.deepEqual(calls.loyalty, ['mollie:tr_scope']);
  assert.equal(calls.orders.length, 1);
  assert.equal(row.state, 'paid');
  assert.deepEqual(calls.refunds, [[4, 70]]);
});

test('a bank checkout publishes one verified Mollie URL, resumes pending, and settles once', async t => {
  const { qr, row, payment, calls } = harness(t);
  row.bank_method = 'paybybank';
  payment.method = 'paybybank';
  payment.status = 'open';
  payment._links = { checkout: { href: 'https://www.mollie.com/checkout/example' } };
  const first = await qr.reconcile({ ...row });
  assert.equal(first.checkoutUrl, payment._links.checkout.href);
  assert.equal(calls.requests[0][1].body.method, 'paybybank');
  assert.equal(calls.requests[0][1].idempotencyKey, row.attempt_key);
  assert.equal(row.payment_id, payment.id);
  payment.status = 'pending';
  const pending = await qr.reconcile({ ...row }, 'counter');
  assert.equal(pending.state, 'awaiting_payment');
  assert.equal(pending.canPayAtCounter, false);
  assert.deepEqual(calls.stock, []);
  payment.status = 'paid';
  await qr.webhook(row.attempt_key, payment.id);
  assert.equal((await qr.reconcile({ ...row })).state, 'paid');
  assert.deepEqual(calls.stock, ['commit']);
  assert.equal(calls.requests.filter(([path]) => path === '/v2/payments').length, 1);
});

test('counter checkout cancels a bank payment Mollie marks cancelable and waits for confirmation', async t => {
  const { qr, row, payment, calls } = harness(t);
  row.bank_method = 'paybybank';
  row.payment_id = payment.id;
  payment.method = 'paybybank';
  payment.isCancelable = true;
  assert.equal((await qr.reconcile({ ...row })).canPayAtCounter, true);
  calls.cancelPayment = () => ({ ...payment, status: 'canceled', isCancelable: false });
  assert.equal((await qr.reconcile({ ...row }, 'counter')).state, 'counter');
  assert.deepEqual(calls.requests.map(([, options]) => options.method || 'GET'), ['GET', 'GET', 'DELETE']);
  assert.deepEqual(calls.stock, ['commit']);
  assert.equal(calls.loyalty.length, 0);
});

test('counter checkout preserves a bank payment that became paid during cancellation', async t => {
  const { qr, row, payment, calls } = harness(t);
  row.bank_method = 'bancontact';
  row.payment_id = payment.id;
  payment.method = 'bancontact';
  payment.isCancelable = true;
  calls.cancelPayment = () => {
    payment.status = 'paid';
    throw Object.assign(new Error('Payment cannot be canceled'), { code: 'MOLLIE_API_ERROR', providerStatus: 422 });
  };
  assert.equal((await qr.reconcile({ ...row }, 'counter')).state, 'paid');
  assert.deepEqual(calls.requests.map(([, options]) => options.method || 'GET'), ['GET', 'DELETE', 'GET']);
  assert.deepEqual(calls.loyalty, ['mollie:tr_scope']);
});

test('a server-confirmed failed bank payment releases inventory without creating another payment', async t => {
  const { qr, row, payment, calls } = harness(t);
  row.bank_method = 'bancontact';
  row.payment_id = payment.id;
  payment.method = 'bancontact';
  payment.status = 'failed';
  assert.equal((await qr.reconcile({ ...row })).state, 'canceled');
  assert.equal((await qr.reconcile({ ...row })).state, 'canceled');
  assert.deepEqual(calls.stock, ['release']);
  assert.deepEqual(calls.requests.map(([path]) => path), ['/v2/payments/tr_scope']);
});

test('Mollie closes an abandoned open bank payment after two minutes but follows a payment in progress', async t => {
  const { qr, row, payment, calls } = harness(t);
  row.bank_method = 'paybybank';
  row.payment_id = payment.id;
  payment.method = 'paybybank';
  payment.createdAt = new Date(Date.now() - 121000).toISOString();
  payment.isCancelable = true;
  assert.equal((await qr.reconcile({ ...row })).state, 'awaiting_payment');
  assert.equal(calls.requests.some(([, options]) => options.method === 'DELETE'), false);
  row.state = 'open';
  row.payment_status = 'open';
  payment.status = 'open';
  calls.cancelPayment = () => ({ ...payment, status: 'canceled' });
  assert.equal((await qr.reconcile({ ...row })).state, 'canceled');
  assert.equal(calls.requests.filter(([, options]) => options.method === 'DELETE').length, 1);
  assert.deepEqual(calls.stock, ['release']);
});

test('completed session recovers its paid payment on a later profile page without a webhook', async t => {
  const { qr, row, session, payment, calls, paymentPages } = harness(t);
  await qr.reconcile({ ...row });
  session.status = 'completed';
  payment.status = 'paid';
  paymentPages.set(undefined, { _embedded: { payments: [
    { ...payment, id: 'tr_other', metadata: { ...payment.metadata, attempt: 'another' } },
    { ...payment, id: 'tr_foreign', profileId: 'pfl_foreign' },
    { ...payment, id: 'tr_wrongmode', mode: 'live' },
  ] }, _links: { next: { href: 'https://api.mollie.com/v2/payments?from=tr_cursor' } } });
  paymentPages.set('tr_cursor', { _embedded: { payments: [payment] }, _links: { next: null } });
  assert.equal((await qr.reconcile({ ...row })).state, 'awaiting_payment');
  assert.equal(row.recovery_cursor, 'tr_cursor');
  assert.equal((await qr.reconcile({ ...row })).state, 'paid');
  assert.equal((await qr.reconcile({ ...row })).state, 'paid');
  assert.deepEqual(calls.requests.filter(([path]) => path === '/v2/payments').map(([, opts]) => opts.query),
    [{ profileId: 'pfl_shop', limit: 100 }, { profileId: 'pfl_shop', limit: 100, from: 'tr_cursor' }]);
  assert.deepEqual(calls.requests.filter(([path]) => path.startsWith('/v2/payments/')).map(([path]) => path), ['/v2/payments/tr_scope']);
  assert.deepEqual(calls.stock, ['commit']);
  assert.deepEqual(calls.loyalty, ['mollie:tr_scope']);
});

test('expiry holds inventory through all profile pages and a pending payment without a webhook', async t => {
  const { qr, row, session, payment, calls, paymentPages } = harness(t);
  await qr.reconcile({ ...row });
  session.status = 'expired';
  const firstPage = { _embedded: { payments: [] }, _links: { next: { href: 'https://api.mollie.com/v2/payments?from=tr_older' } } };
  paymentPages.set(undefined, firstPage);
  paymentPages.set('tr_older', { _embedded: { payments: [payment] }, _links: { next: null } });
  assert.equal((await qr.reconcile({ ...row }, 'cancel')).state, 'awaiting_payment');
  assert.equal(row.expiry_cursor, 'tr_older');
  assert.equal((await qr.reconcile({ ...row }, 'counter')).state, 'awaiting_payment');
  assert.equal(row.payment_id, payment.id);
  assert.deepEqual(calls.stock, []);
  payment.status = 'failed';
  assert.equal((await qr.reconcile({ ...row })).state, 'awaiting_payment');
  assert.equal((await qr.reconcile({ ...row })).state, 'canceled');
  assert.deepEqual(calls.stock, ['release']);
  assert.deepEqual(calls.loyalty, ['release']);
});

test('incomplete pagination metadata cannot authorize stock release', async t => {
  const { qr, row, session, calls, paymentPages } = harness(t);
  await qr.reconcile({ ...row });
  session.status = 'expired';
  paymentPages.set(undefined, { _embedded: { payments: [] }, _links: {} });
  await assert.rejects(qr.reconcile({ ...row }), { code: 'MOLLIE_QR_IN_PROGRESS' });
  assert.deepEqual(calls.stock, []);
});

test('a checkout without a published session can convert to counter without creating a remote session', async t => {
  const { qr, row, calls } = harness(t);
  assert.equal((await qr.reconcile({ ...row }, 'counter')).state, 'counter');
  assert.deepEqual(calls.stock, ['commit']);
  assert.equal(calls.requests.length, 0);
});

test('live session cannot release inventory and only authenticated Mollie expiry releases once', async t => {
  const { qr, row, session, payment, calls } = harness(t);
  await qr.reconcile({ ...row });
  assert.equal((await qr.reconcile({ ...row }, 'cancel')).state, 'open');
  assert.equal((await qr.reconcile({ ...row }, 'counter')).state, 'open');
  payment.profileId = 'pfl_foreign';
  payment.status = 'paid';
  await assert.rejects(qr.webhook(row.attempt_key, payment.id), { code: 'MOLLIE_QR_MISMATCH' });
  assert.equal(calls.orders.length, 0);
  session.status = 'expired';
  assert.equal((await qr.reconcile({ ...row })).state, 'canceled');
  assert.equal((await qr.reconcile({ ...row })).state, 'canceled');
  assert.deepEqual(calls.stock, ['release']);
  assert.deepEqual(calls.loyalty, ['release']);
  assert.equal(calls.orders.length, 1);
});
