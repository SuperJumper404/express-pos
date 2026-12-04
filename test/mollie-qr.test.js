const test = require('node:test');
const assert = require('node:assert/strict');
const { sessionBody, verifyResource, transitionForSession } = require('../src/services/mollieQrDomain');
const attempt = { order_id: 34, shop_id: 8, amount_cents: 1005, profile_id: 'pfl_a', test_mode: 1, attempt_key: 'ff' };
test('table loyalty checkout with Mollie receives the existing credentialed CORS handling', () => {
  const { isCustomerCorsRequest } = require('../src/helpers/customerCors');
  const req = { path: '/api/v1/mollie/payments/qr-table', headers: { 'access-control-request-headers': 'content-type,x-csrf-token' } };
  assert.equal(isCustomerCorsRequest(req, '/api/v1'), true);
});
const urls = { returnUrl: 'https://shop.example/cart', webhookBase: 'https://api.example/qr/webhook' };
test('Mollie session uses frozen server totals, profile, scoped webhook and trusted return URL', () => {
  const body = sessionBody(attempt, urls);
  assert.deepEqual(body.amount, { value: '10.05', currency: 'EUR' });
  assert.deepEqual(body.lines[0].totalAmount, body.amount);
  assert.equal(body.profileId, 'pfl_a');
  assert.equal(body.payment.webhookUrl, urls.webhookBase + '/ff');
  assert.equal(new URL(body.redirectUrl).searchParams.get('mollie_order'), '34');
  assert.throws(() => sessionBody(attempt, { ...urls, returnUrl: 'http://shop.example/cart' }));
});
test('settlement validates merchant, exact amount, mode and attempt metadata fetched through Mollie', () => {
  const body = sessionBody(attempt, urls);
  const payment = { ...body, resource: 'payment', id: 'tr_123', mode: 'test', status: 'paid' };
  assert.equal(verifyResource(attempt, payment, 'payment'), payment);
  for (const patch of [{ amount: {value:'10.04', currency:'EUR'} }, { profileId:'pfl_other' }, {mode:'live'}, {metadata:{}}, {resource:'session'}]) {
    assert.throws(() => verifyResource(attempt, { ...payment, ...patch }, 'payment'));
  }
});
test('session completion waits for payment verification and only expired sessions permit stock release', () => {
  assert.equal(transitionForSession('completed', null), 'awaiting_payment');
  assert.equal(transitionForSession('expired', 'pending'), 'awaiting_payment');
  assert.equal(transitionForSession('expired', 'failed'), 'expired');
  assert.equal(transitionForSession('open', 'failed'), 'open');
});

test('a Mollie checkout link can point to a payment partner over HTTPS', () => {
  const { bankCheckoutUrl } = require('../src/services/mollieQrDomain');
  const payment = href => ({ _links: { checkout: { href } } });
  assert.equal(bankCheckoutUrl(payment('https://www.mollie.com/checkout/7')), 'https://www.mollie.com/checkout/7');
  assert.equal(bankCheckoutUrl(payment('https://bank.example/consent/7')), 'https://bank.example/consent/7');
  for (const url of ['https://mollie.com@example.com/checkout/7', 'http://mollie.com/checkout/7',
    'https://127.0.0.1/checkout/7', 'https://localhost/checkout/7', 'https://bank.local/checkout/7']) {
    assert.throws(() => bankCheckoutUrl(payment(url)));
  }
});
