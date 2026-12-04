const { test } = require('node:test');
const assert = require('node:assert/strict');
require.cache[require.resolve('../src/config/db')] = {
  exports: { query: () => { throw new Error('Unexpected legacy DB query'); } },
};
const { buildMarkQrTablePaymentAtCounter, buildGetStripeQrPaymentStatus } = require('../src/controllers/c_stripe');

test('Stripe QR status distinguishes a retryable decline and a payment in progress', async () => {
  const payment = { id: 'pi_qr', status: 'requires_payment_method', created: 900, last_payment_error: { code: 'card_declined' } };
  const handler = buildGetStripeQrPaymentStatus({
    findOrder: async () => ({ order_source: 'table_qr', service_point_id: 5, client_order_token: 'checkout',
      payment_provider: 'stripe', stripe_payment_intent_id: 'pi_qr' }),
    getStripeClient: () => ({ paymentIntents: { retrieve: async () => payment } }),
    now: () => 1000000,
  });
  const req = { params: { orderId: '42' }, shopid: 7, servicePointId: 5, orderSource: 'table_qr',
    sessionSubject: 'service_point', get: () => 'checkout' };
  const result = {};
  const res = { set() {}, status(code) { result.status = code; return this; }, json(body) { result.data = body.data; } };
  await handler(req, res);
  assert.equal(result.data.state, 'open');
  assert.equal(result.data.canRestart, true);
  assert.equal(result.data.deadline, 1020000);
  payment.status = 'processing';
  await handler(req, res);
  assert.equal(result.data.state, 'awaiting_payment');
  assert.equal(result.data.canRestart, false);
  payment.status = 'requires_action';
  payment.created = 100;
  await handler(req, res);
  assert.equal(result.data.canRestart, false);
  await handler({ ...req, get: () => 'another-attempt' }, res);
  assert.equal(result.status, 404);
});

async function counter(statuses, cancel) {
  const result = { transitions: 0 };
  const controller = buildMarkQrTablePaymentAtCounter({
    getShopInfo: async () => [{ qr_payment_mode: 'pay_at_counter' }],
    getPendingStripeOrderForCounter: async () => [{ stripe_payment_intent_id: 'pi_qr',
      order_source: 'table_qr', service_point_id: 5, client_order_token: 'checkout' }],
    getStripeOrderForCancellation: async () => ({ payment_status: 'requires_payment' }),
    getStripe: () => ({ paymentIntents: {
      retrieve: async () => ({ id: 'pi_qr', status: statuses.shift() }),
      cancel,
    } }),
    markStripeOrderPayAtCounter: async () => { result.transitions++; return { orderId: 42 }; },
  });
  await controller({ params: { orderId: '42' }, shopid: 7, servicePointId: 5,
    orderSource: 'table_qr', sessionSubject: 'service_point', get: () => 'checkout' }, {
    status(code) { result.status = code; return this; },
    json(body) { result.data = body.data; },
  });
  return result;
}

test('Stripe must confirm cancellation before accepting counter payment', async () => {
  const waiting = await counter(['processing'], async () => ({ id: 'pi_qr', status: 'processing' }));
  assert.equal(waiting.transitions, 0);
  assert.equal(waiting.status, 409);
  assert.equal(waiting.data.state, 'awaiting_payment');
  const canceled = await counter(['processing'], async () => ({ id: 'pi_qr', status: 'canceled' }));
  assert.equal(canceled.transitions, 1);
  assert.equal(canceled.data.state, 'counter');
});

test('Stripe status is re-read when the online payment finishes during cancellation', async () => {
  const paid = await counter(['processing', 'succeeded'], async () => { throw new Error('Cannot cancel'); });
  assert.equal(paid.transitions, 0);
  assert.equal(paid.status, 409);
  assert.equal(paid.data.state, 'awaiting_payment');
});
