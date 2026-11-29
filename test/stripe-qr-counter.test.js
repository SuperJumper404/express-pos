const { test } = require('node:test');
const assert = require('node:assert/strict');
require.cache[require.resolve('../src/config/db')] = {
  exports: { query: () => { throw new Error('Unexpected legacy DB query'); } },
};
const { buildMarkQrTablePaymentAtCounter } = require('../src/controllers/c_stripe');

async function counter(statuses, cancel) {
  const result = { transitions: 0 };
  const controller = buildMarkQrTablePaymentAtCounter({
    getShopInfo: async () => [{ qr_payment_mode: 'pay_at_counter' }],
    getPendingStripeOrderForCounter: async () => [{ stripe_payment_intent_id: 'pi_qr' }],
    getStripe: () => ({ paymentIntents: {
      retrieve: async () => ({ id: 'pi_qr', status: statuses.shift() }),
      cancel,
    } }),
    markStripeOrderPayAtCounter: async () => { result.transitions++; return { orderId: 42 }; },
  });
  await controller({ params: { orderId: '42' }, shopid: 7 }, {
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
  assert.equal(paid.data.state, 'paid');
});
