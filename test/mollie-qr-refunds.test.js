const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarizeRefunds } = require('../src/services/mollieQrRefunds');

const payment = { payment_id: 'tr_pilot', amount_cents: 1200, test_mode: 1 };
const makeRefund = (id, value, status) => ({
  id, resource: 'refund', paymentId: 'tr_pilot', status,
  amount: { value, currency: 'EUR' },
});

test('separates partial, pending and completed Mollie refunds', () => {
  const snapshot = summarizeRefunds(payment, [
    makeRefund('re_1', '3.00', 'refunded'),
    makeRefund('re_2', '9.00', 'processing'),
  ]);
  assert.equal(snapshot.refundedCents, 300);
  assert.equal(snapshot.pending.id, 're_2');
  assert.equal(snapshot.remainingCents, 900);
});

test('rejects duplicate, mismatched and over-refunded records', () => {
  assert.throws(() => summarizeRefunds(payment, [
    makeRefund('re_1', '7.00', 'refunded'),
    makeRefund('re_1', '5.00', 'refunded'),
  ]), { code: 'MOLLIE_REFUND_MISMATCH' });
  assert.throws(() => summarizeRefunds(payment, [
    { ...makeRefund('re_2', '10.00', 'refunded'), paymentId: 'tr_other' },
  ]), { code: 'MOLLIE_REFUND_MISMATCH' });
  assert.throws(() => summarizeRefunds(payment, [makeRefund('re_3', '21.00', 'refunded')]),
    { code: 'MOLLIE_REFUND_MISMATCH' });
});
