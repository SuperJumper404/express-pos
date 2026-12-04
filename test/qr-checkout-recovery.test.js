const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.JWTKEY = 'qr-recovery-test-signing-key';
require.cache[require.resolve('../src/config/db')] = {
  exports: { query: () => { throw new Error('Unexpected legacy DB query'); } },
};

const prefix = require('../src/config/prefix');
const pool = require('../src/config/dbPool');
const { signServicePointSessionToken } = require('../src/helpers/servicePointAccessToken');
const orders = require('../src/routers/r_orders');
const { buildQrTablePaymentIntentController } = require('../src/controllers/c_stripe');

const attemptToken = 'qr-attempt-MQJCF1';
const digest = createHash('sha256').update(attemptToken).digest('hex');
const table = { servicePointId: 13, shopId: 7, source: 'table_qr' };
const order = { id: 42, ordernumber: '0042', original_provider: 'stripe',
  payment_provider: 'stripe', payment_status: 'requires_payment', status: 1, active_order_id: 42 };

test('checkout lookup is private to the exact QR attempt and works with a renewed table session', async t => {
  const snapshots = new Map();
  t.mock.method(pool, 'query', async (sql, parameters) => {
    assert.match(sql, /FROM qr_checkout_attempts/);
    const [shopId, tokenDigest, servicePointId] = parameters;
    return [[snapshots.get([shopId, tokenDigest, servicePointId].join(':'))].filter(Boolean)];
  });
  const app = express().use(prefix, orders);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + prefix + '/orders/checkout/qr-table';
  async function recover(credentials = table, token = attemptToken, query = '') {
    const authorization = 'Bearer ' + signServicePointSessionToken(credentials);
    const response = await fetch(url + query, { headers: { authorization, 'X-Checkout-Token': token } });
    return { status: response.status, cache: response.headers.get('cache-control'), data: (await response.json()).data };
  }

  const absent = { status: 404, cache: 'no-store', data: { code: 'QR_CHECKOUT_NOT_FOUND' } };
  assert.deepEqual(await recover(), absent);
  const key = [table.shopId, digest, table.servicePointId].join(':');
  snapshots.set(key, { ...order, original_provider: 'counter', payment_provider: null, payment_status: 'unpaid' });
  const accepted = { status: 200, cache: 'no-store', data: {
    orderId: 42, orderNumber: '0042', state: 'accepted', paymentProvider: 'counter',
  } };
  assert.deepEqual(await recover(), accepted);
  assert.deepEqual(await recover(), accepted);
  assert.deepEqual(await recover({ ...table, shopId: 8 }, attemptToken, '?shopId=7'), absent);
  assert.deepEqual(await recover({ ...table, servicePointId: 14 }, attemptToken, '?servicePointId=13'), absent);
  assert.deepEqual(await recover(table, attemptToken.toLowerCase()), absent);
  assert.deepEqual(await recover(table, '', '?token=' + attemptToken), absent);
  assert.equal((await recover({ ...table, source: 'web' })).status, 403);

  snapshots.set(key, { ...order });
  assert.deepEqual((await recover()).data, { ...accepted.data, state: 'payment_pending', paymentProvider: 'stripe' });
  snapshots.set(key, { ...order, active_order_id: null, archive_id: 77, payment_status: 'paid' });
  assert.deepEqual((await recover()).data, { ...accepted.data, paymentProvider: 'stripe' });
  snapshots.set(key, { ...order, active_order_id: null, archive_id: 77, hidden_from_history: 1, payment_status: 'canceled' });
  assert.deepEqual((await recover()).data, { ...accepted.data, state: 'closed', paymentProvider: 'stripe' });
});

function stripeRequest() {
  return {
    sessionSubject: 'service_point', orderSource: 'table_qr', servicePointId: 13, shopid: 7,
    body: { client_order_token: attemptToken, customer: { name: 'Table' }, expected_total: 10,
      items: [{ product_id: 5, quantity: 1 }] },
  };
}

const invoke = async (handler, req = stripeRequest()) => {
  const result = {};
  await handler(req, {
    set() {},
    status(code) { result.status = code; return this; },
    json(body) { result.data = body.data; },
  });
  return result;
};

test('Stripe replay resumes the stored intent when the kitchen closed after the original checkout', async () => {
  let created = 0;
  let retrieved = 0;
  const controller = buildQrTablePaymentIntentController({
    findQrCheckout: async () => ({ ...order, stripe_payment_intent_id: 'pi_original' }),
    getShopInfo: async () => [{ kitchen_closed: 1, stripe_account_id: null, stripe_charges_enabled: 0 }],
    createCheckout: async () => { created++; throw new Error('Checkout must not be started twice'); },
    getStripe: () => ({ paymentIntents: {
      retrieve: async id => {
        retrieved++;
        assert.equal(id, 'pi_original');
        return { id, status: 'requires_payment_method', client_secret: 'test-client-secret' };
      },
    } }),
    logger: { error() {} },
  });
  assert.equal((await invoke(controller)).data?.paymentIntentId, 'pi_original');
  assert.equal(created, 0);
  assert.equal(retrieved, 1);
});

test('ambiguous Stripe setup remains recoverable and the retried provider call uses the original idempotency key', async () => {
  let reserved = false;
  let intentId;
  let created = 0;
  let canceled = 0;
  const keys = [];
  const controller = buildQrTablePaymentIntentController({
    findQrCheckout: async () => reserved ? { ...order, subtotal: 10, stripe_payment_intent_id: intentId } : null,
    getShopInfo: async () => [{ id: 7, stripe_account_id: 'acct_restaurant', stripe_charges_enabled: 1 }],
    createCheckout: async () => {
      created++;
      reserved = true;
      return { orderId: 42, total: 10, payment_status: 'requires_payment' };
    },
    getStripe: () => ({ paymentIntents: {
      create: async (params, options) => {
        keys.push(options.idempotencyKey);
        if (keys.length === 1) throw Object.assign(new Error('Connection lost'), { type: 'StripeConnectionError' });
        return { id: 'pi_original', status: 'requires_payment_method', client_secret: 'test-client-secret' };
      },
    } }),
    persistPaymentIntentForOrder: async input => { intentId = input.stripe_payment_intent_id; return { attached: true }; },
    cancelProvisionalStripeOrder: async () => { canceled++; },
    logger: { error() {} },
  });
  assert.equal((await invoke(controller)).status, 500);
  assert.equal(canceled, 0);
  assert.equal((await invoke(controller)).data?.paymentIntentId, 'pi_original');
  assert.equal(created, 1);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test('Stripe status waits for the local order to be transmitted after provider success', async () => {
  const { buildGetStripeQrPaymentStatus } = require('../src/controllers/c_stripe');
  const request = { ...stripeRequest(), params: { orderId: '42' }, get: () => attemptToken };
  let paymentStatus = 'requires_payment';
  const handler = buildGetStripeQrPaymentStatus({
    findOrder: async () => ({ id: 42, order_source: 'table_qr', service_point_id: 13,
      client_order_token: attemptToken, stripe_payment_intent_id: 'pi_original', payment_provider: 'stripe',
      payment_status: paymentStatus, ordernumber: '0042' }),
    getStripeClient: () => ({ paymentIntents: { retrieve: async id => ({ id, status: 'succeeded' }) } }),
  });
  assert.equal((await invoke(handler, request)).data.state, 'awaiting_payment');
  paymentStatus = 'paid';
  const settled = await invoke(handler, request);
  assert.equal(settled.data.state, 'paid');
  assert.equal(settled.data.orderNumber, '0042');
});

test('Stripe counter conversion never contacts the provider on behalf of a different QR checkout', async () => {
  const { buildMarkQrTablePaymentAtCounter } = require('../src/controllers/c_stripe');
  let calls = 0;
  const handler = buildMarkQrTablePaymentAtCounter({
    getShopInfo: async () => [{ qr_payment_mode: 'pay_at_counter' }],
    getPendingStripeOrderForCounter: async () => [{ stripe_payment_intent_id: 'pi_original',
      order_source: 'table_qr', service_point_id: 13, client_order_token: attemptToken }],
    getStripe: () => ({ paymentIntents: { retrieve: async id => { calls++; return { id, status: 'succeeded' }; } } }),
  });
  const request = { ...stripeRequest(), params: { orderId: '42' }, get: () => 'another-checkout' };
  assert.equal((await invoke(handler, request)).status, 404);
  assert.equal(calls, 0);
});

test('Mollie checkout replay resumes the pinned merchant attempt without reading current payment settings', async t => {
  const qr = require('../src/services/mollieQr');
  const merchantApi = require('../src/services/mollieApi');
  t.mock.method(pool, 'query', async sql => {
    assert.match(sql, /FROM qr_checkout_attempts/);
    return [[{ ...order, original_provider: 'mollie', payment_provider: 'mollie' }]];
  });
  t.mock.method(merchantApi, 'getMollieConnection', async () => { throw new Error('Current merchant settings unavailable'); });
  t.mock.method(qr, 'validateUrls', () => {});
  t.mock.method(qr, 'findOwned', async (shopId, pointId, orderId, token) => {
    assert.deepEqual([shopId, pointId, orderId, token], [7, 13, 42, attemptToken]);
    return { order_id: 42, bank_method: 'bancontact', organization_id: 'org_original' };
  });
  t.mock.method(qr, 'reconcile', async saved => ({ orderId: saved.order_id, state: 'open', checkoutUrl: 'https://checkout.example/pinned' }));
  const mollie = require('../src/routers/r_mollieQr');
  const server = express().use(express.json()).use(prefix, mollie).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const response = await fetch('http://127.0.0.1:' + server.address().port + prefix + '/mollie/payments/qr-table', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + signServicePointSessionToken(table), 'content-type': 'application/json' },
    body: JSON.stringify({ client_order_token: attemptToken, mollie_bank_method: 'bancontact' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.orderId, 42);
});

test('regular Stripe cancellation requires the checkout token and closed replay still checks durable ownership', async () => {
  const { buildCancelQrTablePaymentIntentController } = require('../src/controllers/c_stripe');
  let closed = false;
  let providerCalls = 0;
  const handler = buildCancelQrTablePaymentIntentController({
    getStripeOrderForCancellation: async () => ({ id: 42, order_source: 'table_qr', service_point_id: 13,
      client_order_token: closed ? null : attemptToken, stripe_payment_intent_id: 'pi_original',
      payment_provider: 'stripe', payment_status: closed ? 'canceled' : 'requires_payment' }),
    findQrCheckout: async ({ token }) => token === attemptToken && closed ? { ...order, payment_status: 'canceled' } : null,
    getStripe: () => ({ paymentIntents: { retrieve: async id => { providerCalls++; return { id, status: 'canceled' }; } } }),
    cancelProvisionalStripeOrder: async () => { closed = true; return { canceled: true }; },
    logger: { error() {} },
  });
  const request = { ...stripeRequest(), params: { orderId: '42' }, body: {} };
  assert.equal((await invoke(handler, { ...request, get: () => 'wrong' })).status, 404);
  assert.equal(providerCalls, 0);
  assert.equal((await invoke(handler, { ...request, get: () => attemptToken })).data.canceled, true);
  assert.equal((await invoke(handler, { ...request, get: () => attemptToken })).data.idempotent_replay, true);
  assert.equal((await invoke(handler, { ...request, get: () => 'wrong' })).status, 404);
  assert.equal(providerCalls, 1);
});

test('a concurrently reserved Stripe order uses its persisted configuration instead of the losing request settings', async () => {
  const calls = [];
  let reads = 0;
  const controller = buildQrTablePaymentIntentController({
    findQrCheckout: async () => ++reads === 1 ? null : {
      ...order, subtotal: 10, stripe_config: { connectedAccountId: 'acct_original', commissionPercent: 5 },
    },
    getShopInfo: async () => [{ id: 7, stripe_account_id: 'acct_changed', stripe_charges_enabled: 1,
      stripe_commission_percent: 12 }],
    createCheckout: async () => ({ orderId: 42, total: 10, payment_status: 'requires_payment', idempotent_replay: true }),
    getStripe: () => ({ paymentIntents: {
      create: async params => {
        calls.push(params.transfer_data.destination);
        return { id: 'pi_original', status: 'requires_payment_method', client_secret: 'test-client-secret' };
      },
    } }),
    persistPaymentIntentForOrder: async () => ({ attached: true }),
    logger: { error() {} },
  });
  assert.equal((await invoke(controller)).data?.paymentIntentId, 'pi_original');
  assert.deepEqual(calls, ['acct_original']);
});
