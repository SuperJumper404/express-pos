const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture } = require('./loyalty-kiosk-checkout.test');
const { buildCheckoutController, canonicalPayloadHash } = require('../src/modules/m_checkout');
const { isCustomerCorsRequest } = require('../src/helpers/customerCors');
const { minimumQrAmountCents } = require('../src/services/mollieQrDomain');

function publicCheckout(source, rewardValue) {
  const f = fixture(rewardValue, { phoneCustomer: true });
  const pointType = source === 'table_qr' ? 'table' : 'click_collect';
  f.repository.findServicePoint = async ({ shopId, servicePointId }) => shopId === 7 && servicePointId === 5
    ? { id: 5, shopid: 7, type: pointType, is_active: 1 } : null;
  const { loyaltyMemberId, ...input } = f.input;
  return { ...f, input: { ...input, orderSource: source, paymentMode: 'paiement au comptoir',
    verifiedCustomer: { shopId: 7, customerId: '10', ...(source === 'table_qr' && { loyaltyPhone: true }) } } };
}

function staffCheckout({ access = 1, match = true } = {}) {
  const f = fixture(200, {
    customerPhone: {
      findExisting: async ({ phone }) => phone === '0612345678' ? profile : null,
      resolveForCheckout: async ({ phone }) => phone === '0612345678' ? profile : null,
    },
  });
  const profile = { customer: { id: '10' }, loyalty: { id: match ? f.input.loyaltyMemberId : 'other-member' } };
  f.repository.findServicePoint = async () => ({ id: 5, shopid: 7, type: 'counter', is_active: 1 });
  f.repository.findUserById = async () => ({ id: 8, access, status: 1, module_permissions: ['cashregister'] });
  return { ...f, input: { ...f.input, actorId: 8, sessionSubject: 'staff', paymentMode: 'counter_pay_before:Espèces' } };
}

test('table and click-and-collect preview the verified membership without order writes or points reservations', async () => {
  for (const source of ['table_qr', 'web']) {
    const { checkout, input, state } = publicCheckout(source);
    assert.deepEqual(await checkout.previewLoyaltyCheckout(input), {
      grossCents: 1000, discountCents: 200, totalCents: 800, pointsCost: 30, programVersion: 1, rewardId: 'coffee', eligible: true,
    });
    assert.equal(state().orders.length, 0);
    assert.equal(state().member.reserved, 0);
    await assert.rejects(checkout.previewLoyaltyCheckout({ ...input, verifiedCustomer: undefined }), { code: 'LOYALTY_FORBIDDEN' });
    await assert.rejects(checkout.previewLoyaltyCheckout({ ...input, loyaltyMemberId: state().member.id }), { code: 'CHECKOUT_REQUEST_INVALID' });
  }
});

test('checkout preview quotes before a customer enters their name and uses the authenticated point', async () => {
  const { checkout } = publicCheckout('web');
  const handle = buildCheckoutController({ checkout, preview: true });
  const response = { status(code) { this.code = code; return this; }, json(value) { this.body = value; } };
  await handle({ shopid: 7, sessionSubject: 'service_point', servicePointId: 5, orderSource: 'web',
    customerSession: { subject: 'customer', shopId: 7, customerId: '10' },
    body: { customer: { name: '', phone: '0612345678' }, service_point_id: 999,
      items: [{ product_id: 21, quantity: 1 }], expected_total: 10, loyalty_reward_id: 'coffee' },
  }, response);
  assert.equal(response.code, 200);
  assert.equal(response.body.data.totalCents, 800);
});

test('cashier quotation and settlement require the selected member to match the supplied phone profile', async () => {
  const good = staffCheckout();
  good.program.rewards[0].stackable = true;
  const input = { ...good.input, discountType: 'amount', discountValue: 1, expectedTotal: 9 };
  assert.deepEqual(await good.checkout.previewLoyaltyCheckout(input), {
    grossCents: 900, discountCents: 200, totalCents: 700, pointsCost: 30, programVersion: 1, rewardId: 'coffee', eligible: true,
  });
  const order = await good.checkout.createCheckout(input);
  assert.equal(order.total, 7);
  assert.equal(order.payment_status, 'paid');
  assert.equal(good.state().orders[0].customer_profile_id, '10');
  assert.equal(good.state().member.balance, 27);
  assert.equal(good.state().member.reserved, 0);

  for (const options of [{ match: false }, { access: 4 }]) {
    const { checkout, input, state } = staffCheckout(options);
    await assert.rejects(checkout.previewLoyaltyCheckout(input), { code: 'LOYALTY_FORBIDDEN' });
    await assert.rejects(checkout.createCheckout({ ...input, paymentMode: 'paiement au comptoir' }), { code: 'LOYALTY_FORBIDDEN' });
    assert.equal(state().orders.length, 0);
    assert.equal(state().member.reserved, 0);
  }
  const nonStackable = staffCheckout();
  await assert.rejects(nonStackable.checkout.previewLoyaltyCheckout({ ...nonStackable.input, discountType: 'amount', discountValue: 1, expectedTotal: 9 }), {
    code: 'LOYALTY_NOT_STACKABLE',
  });
});

test('a POS cashier cannot bypass the phone match by selecting a kiosk point without kiosk access', async () => {
  const { checkout, input, repository, state } = staffCheckout({ match: false });
  repository.findServicePoint = async () => ({ id: 5, shopid: 7, type: 'kiosk', is_active: 1 });
  await assert.rejects(checkout.previewLoyaltyCheckout(input), { code: 'LOYALTY_FORBIDDEN' });
  await assert.rejects(checkout.createCheckout(input), { code: 'LOYALTY_FORBIDDEN' });
  assert.equal(state().orders.length, 0);
});

test('verified checkout rejects stale quoted terms and binds every quote field to its idempotency hash', async () => {
  for (const source of ['table_qr', 'web']) {
    const { checkout, input, state } = publicCheckout(source);
    for (const [field, changed] of [['loyaltyExpectedDiscountCents', 100], ['loyaltyExpectedPointsCost', 40], ['loyaltyProgramVersion', 2]]) {
      const updated = { ...input, [field]: changed };
      assert.notEqual(canonicalPayloadHash(input), canonicalPayloadHash(updated));
      await assert.rejects(checkout.createCheckout(updated), { code: 'LOYALTY_REQUOTE_REQUIRED' });
    }
    assert.equal(state().orders.length, 0);
    assert.equal(state().member.reserved, 0);
    const order = await checkout.createCheckout(input);
    assert.equal(order.total, 8);
    assert.equal(state().member.balance, 50);
    assert.equal(state().member.reserved, 30);
    assert.equal((await checkout.createCheckout(input)).idempotent_replay, true);
    await assert.rejects(checkout.createCheckout({ ...input, loyaltyExpectedDiscountCents: 100 }), { code: 'IDEMPOTENCY_KEY_REUSED' });
  }
});

test('verified public checkout settles a fully rewarded order and rolls back an online amount below its minimum', async () => {
  const free = publicCheckout('table_qr', 1000);
  const input = { ...free.input, paymentMode: 'loyalty_zero_total' };
  const order = await free.checkout.createCheckout(input);
  assert.equal(order.total, 0);
  assert.equal(order.payment_status, 'paid');
  assert.equal(free.state().member.balance, 20);
  assert.equal(free.state().member.reserved, 0);
  await assert.rejects(free.checkout.createCheckout({ ...input, verifiedCustomer: undefined, clientOrderToken: 'attempt-2' }));

  const positive = publicCheckout('table_qr', 975);
  await assert.rejects(positive.checkout.createCheckout({ ...positive.input, paymentMode: 'loyalty_zero_total' }), { code: 'CHECKOUT_REQUEST_INVALID' });
  await assert.rejects(positive.checkout.createCheckout({ ...positive.input, paymentMode: 'stripe' }), { code: 'LOYALTY_COUNTER_PAYMENT_REQUIRED' });
  let attemptedPayment = false;
  await assert.rejects(positive.checkout.createCheckout({ ...positive.input, paymentMode: 'mollie',
    reserveMollieAttempt: async () => { attemptedPayment = true; } }), { code: 'LOYALTY_COUNTER_PAYMENT_REQUIRED' });
  assert.equal(attemptedPayment, false);
  assert.equal(positive.state().orders.length, 0);
  assert.equal(positive.state().member.reserved, 0);
});

test('credentialed loyalty preview uses the checkout origin allowlist for preflight and requests', () => {
  const path = '/baseurl/api/v1/orders/checkout/loyalty-preview';
  assert.equal(isCustomerCorsRequest({ path, headers: { 'access-control-request-headers': 'content-type,x-csrf-token' } }), true);
  assert.equal(isCustomerCorsRequest({ path, headers: { cookie: '__Host-smarteat_loyalty_7=signed' } }), true);
  assert.equal(isCustomerCorsRequest({ path, headers: { authorization: 'Bearer staff' } }), false);
});

test('Mollie bank methods use their payment amount minimum before creating an attempt', async () => {
  const f = publicCheckout('table_qr', 999);
  const attempts = [];
  const input = { ...f.input, paymentMode: 'mollie', reserveMollieAttempt: async ({ total }) => attempts.push(total) };
  await assert.rejects(f.checkout.createCheckout({ ...input, minimumMollieAmountCents: minimumQrAmountCents('bancontact') }), {
    code: 'LOYALTY_COUNTER_PAYMENT_REQUIRED', minimum_cents: 2,
  });
  assert.equal(f.state().orders.length, 0);
  const paidOnline = await f.checkout.createCheckout({ ...input, minimumMollieAmountCents: minimumQrAmountCents('paybybank') });
  assert.equal(paidOnline.total, 0.01);
  assert.equal(paidOnline.payment_status, 'requires_payment');
  assert.deepEqual(attempts, [0.01]);
});
