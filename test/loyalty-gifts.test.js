const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture } = require('./loyalty-kiosk-checkout.test');
const { normalizeCheckoutRequestBody } = require('../src/modules/m_checkout');
const { buildLoyaltyController } = require('../src/controllers/c_loyalty');
const callbackDbPath = require.resolve('../src/config/db');
require.cache[callbackDbPath] = { exports: { query: () => { throw new Error('unexpected legacy DB query'); } } };
const { buildDetailOrderController, buildAcceptLoyaltyGiftController } = require('../src/controllers/c_orders');

const offer = { id: 'pastry', name: 'Pâtisserie', type: 'product', points: 30, value: 0, productId: 22,
  expiresAt: null, stackable: false, minPaidCents: 500, conditions: 'Avec une commande.' };

const response = () => ({ set() {}, status(code) { this.code = code; return this; }, json(value) { this.body = value; } });
const tableSession = { shopid: 7, sessionSubject: 'service_point', servicePointId: 5, orderSource: 'table_qr' };
const staffSession = { shopid: 7, sessionSubject: 'staff', id: 8,
  currentUser: { id: 8, shopid: 7, status: 1, access: 5, module_permissions: ['orders'] } };

function giftCheckout(source = 'table_qr', customerId = '10') {
  const { checkout, loyalty, program, input, repository, state } = fixture(200, {
    customerPhone: { resolveForCheckout: async () => customerId ? { customer: { id: customerId } } : null },
    allowLegacyRewardCheckout: false,
  });
  const pointType = source === 'web' ? 'click_collect' : 'table';
  repository.findServicePoint = async () => ({ id: 5, shopid: 7, type: pointType, is_active: 1 });
  program.rewards.push({ ...offer });
  const order = { shopId: 7, servicePointId: 5, sessionSubject: 'service_point', orderSource: source,
    customer: input.customer, items: input.items, expectedTotal: 10, paymentMode: 'paiement au comptoir',
    clientOrderToken: input.clientOrderToken, loyaltyGiftRewardId: 'pastry' };
  return { checkout, loyalty, program, order, state };
}

test('the public gift catalogue exposes only enabled, available product offers', async () => {
  const { loyalty, program, state } = giftCheckout();
  program.rewards.push({ ...offer, id: 'old', expiresAt: '2020-01-01' }, { ...offer, id: 'missing', productId: 99 });
  assert.deepEqual(await loyalty.listGiftOffers({ shopId: 7 }), [
    { id: 'pastry', name: 'Pâtisserie', points: 30, productId: 22, conditions: 'Avec une commande.' },
  ]);
  assert.equal(state().member.balance, 50);
  program.enabled = false;
  assert.deepEqual(await loyalty.listGiftOffers({ shopId: 7 }), []);
});

test('gift checkout persists the request without altering prices, order items, payment, stock or points', async () => {
  for (const source of ['table_qr', 'web']) {
    const { checkout, loyalty, order, state } = giftCheckout(source);
    assert.equal(normalizeCheckoutRequestBody({ loyalty_gift_reward_id: 'pastry' }).loyaltyGiftRewardId, 'pastry');
    const created = await checkout.createCheckout(order);
    assert.equal(created.total, 10);
    assert.equal(created.payment_status, 'unpaid');
    assert.equal(state().orders[0].discount_amount, 0);
    assert.equal(state().details.length, 1);
    assert.equal(state().details[0].productid, 21);
    assert.equal(state().details[0].total, 10);
    assert.equal(state().member.balance, 50);
    assert.equal(state().member.reserved, 0);
    assert.equal(state().gifts.length, 1);
    assert.equal(state().gifts[0].customer_id, '10');
    assert.equal((await loyalty.readGiftRequest({ shopId: 7, orderId: created.orderId })).canAccept, true);
    assert.equal((await checkout.createCheckout(order)).idempotent_replay, true);
    await assert.rejects(checkout.createCheckout({ ...order, loyaltyGiftRewardId: 'other' }), { code: 'IDEMPOTENCY_KEY_REUSED' });
    assert.equal(state().gifts.length, 1);
  }
});

test('two staff acceptance attempts debit one gift independently from an unpaid order', async () => {
  const { checkout, loyalty, order, state } = giftCheckout();
  const created = await checkout.createCheckout(order);
  const scope = { shopId: 7, orderId: created.orderId, actorId: 42 };
  const expected = { rewardId: 'pastry', name: 'Pâtisserie', points: 30, productId: 22,
    conditions: 'Avec une commande.', status: 'accepted', canAccept: false };
  const before = structuredClone({ orders: state().orders, details: state().details });
  assert.deepEqual(await Promise.all([loyalty.acceptGift(scope), loyalty.acceptGift({ ...scope, actorId: 43 })]), [expected, expected]);
  assert.deepEqual({ orders: state().orders, details: state().details }, before);
  assert.equal(state().member.balance, 20);
  assert.equal(state().member.reserved, 0);
  assert.deepEqual(state().ledger.map(({ kind, points, actorId, eventKey }) => ({ kind, points, actorId, eventKey })),
    [{ kind: 'spend', points: -30, actorId: 42, eventKey: 'gift:1' }]);
  assert.equal(state().gifts[0].accepted_by, 42);
  await assert.rejects(loyalty.acceptGift({ ...scope, shopId: 8 }), { code: 'LOYALTY_GIFT_NOT_FOUND' });
});

test('a stale requested gift leaves the cart eligible for a full-price retry without a provider attempt', async () => {
  const { checkout, order, state } = giftCheckout();
  state().giftProducts = [21];
  let paymentStarts = 0;
  const mollieOrder = { ...order, paymentMode: 'mollie', reserveMollieAttempt: async () => { paymentStarts++; } };
  await assert.rejects(checkout.createCheckout(mollieOrder), { code: 'LOYALTY_GIFT_UNAVAILABLE' });
  assert.equal(paymentStarts, 0);
  assert.equal(state().orders.length, 0);
  assert.equal(state().details.length, 0);
  assert.equal(state().gifts.length, 0);
  assert.equal(state().member.balance, 50);
  const retry = await checkout.createCheckout({ ...mollieOrder, loyaltyGiftRewardId: undefined });
  assert.equal(retry.total, 10);
  assert.equal(paymentStarts, 1);
});

test('requests with missing members or insufficient points disclose no balance and cannot be accepted', async () => {
  for (const customerId of [null, '11', '10']) {
    const { checkout, loyalty, order, state } = giftCheckout('web', customerId);
    state().member.balance = 29;
    const created = await checkout.createCheckout(order);
    assert.equal(created.total, 10);
    assert.equal(Object.keys(created).some(key => /gift|balance/i.test(key)), false);
    const requested = await loyalty.readGiftRequest({ shopId: 7, orderId: created.orderId });
    assert.equal(requested.status, 'requested');
    assert.equal(requested.canAccept, false);
    await assert.rejects(loyalty.acceptGift({ shopId: 7, orderId: created.orderId, actorId: 42 }),
      { code: customerId === '10' ? 'LOYALTY_INSUFFICIENT_POINTS' : 'LOYALTY_GIFT_CUSTOMER_REQUIRED' });
    assert.equal(state().member.balance, 29);
    assert.equal(state().ledger.length, 0);
  }
});

test('a changed offer or order below its gift minimum cannot be accepted', async () => {
  const { checkout, loyalty, order, program, state } = giftCheckout();
  const created = await checkout.createCheckout(order);
  const scope = { shopId: 7, orderId: created.orderId, actorId: 42 };
  program.rewards[1].points = 31;
  assert.equal((await loyalty.readGiftRequest(scope)).canAccept, false);
  await assert.rejects(loyalty.acceptGift(scope), { code: 'LOYALTY_GIFT_UNAVAILABLE' });
  program.rewards[1].points = 30;
  state().orders[0].subtotal = 4;
  assert.equal((await loyalty.readGiftRequest(scope)).canAccept, false);
  await assert.rejects(loyalty.acceptGift(scope), { code: 'LOYALTY_GIFT_UNAVAILABLE' });
  assert.equal(state().member.balance, 50);
});

test('new programmes can save only product gifts and new checkouts cannot apply old monetary rewards', async () => {
  const { checkout, loyalty, order, state } = giftCheckout();
  await assert.rejects(loyalty.saveProgram({ shopId: 7, program: {
    rewards: [{ id: 'old', name: 'Old', type: 'fixed', points: 30, value: 200 }],
  } }), { code: 'LOYALTY_INVALID' });
  const saved = await loyalty.saveProgram({ shopId: 7, program: { enabled: true, rewards: [offer] } });
  assert.equal(saved.rewards[0].type, 'product');
  const legacyOrder = { ...order, loyaltyGiftRewardId: undefined, loyaltyRewardId: 'pastry',
    loyaltyConfirmed: true, verifiedCustomer: { shopId: 7, customerId: '10' } };
  await assert.rejects(checkout.previewLoyaltyCheckout(legacyOrder), { code: 'LOYALTY_GIFT_REQUEST_REQUIRED' });
  await assert.rejects(checkout.createCheckout(legacyOrder), { code: 'LOYALTY_GIFT_REQUEST_REQUIRED' });
  assert.equal(state().orders.length, 0);
});

test('gift offers are available to a valid table checkout without a customer session', async () => {
  const { loyalty } = giftCheckout();
  const controller = buildLoyaltyController({ loyalty, findServicePoint: async ({ shopId, servicePointId }) =>
    shopId === 7 && servicePointId === 5 ? { id: 5, shopid: 7, type: 'table', is_active: 1 } : null,
  });
  const result = response();
  await controller.giftOffers(tableSession, result);
  assert.equal(result.code, 200);
  assert.equal(result.body.data.offers[0].id, 'pastry');
  const foreignPoint = response();
  await controller.giftOffers({ ...tableSession, servicePointId: 10 }, foreignPoint);
  assert.equal(foreignPoint.code, 403);
});

test('gift acceptance and detail are restricted to the same-shop staff order permission', async () => {
  const { checkout, loyalty, order, state } = giftCheckout();
  const created = await checkout.createCheckout(order);
  const params = { id: String(created.orderId) };
  const identity = { shopid: 7, service_point_id: 5, order_source: 'table_qr', has_loyalty_gift: 1 };
  const detail = buildDetailOrderController({
    findIdentity: async () => identity, readDetails: async () => [state().orders[0], state().orders[0]],
    syncPendingStripeOrder: async () => false, customerPhone: { getSummary: async () => null }, loyalty,
  });
  const accept = buildAcceptLoyaltyGiftController({ loyalty });
  for (const actor of [tableSession, { ...staffSession, currentUser: { ...staffSession.currentUser, module_permissions: ['history'] } }]) {
    const read = response();
    await detail({ ...actor, params }, read);
    assert.equal(read.body.data[0].loyaltyGiftRequest, undefined);
    const rejected = response();
    await accept({ ...actor, params }, rejected);
    assert.equal(rejected.code, 403);
  }
  const read = response();
  await detail({ ...staffSession, params }, read);
  assert.equal(read.body.data[0].loyaltyGiftRequest.canAccept, true);
  assert.equal(read.body.data[1].loyaltyGiftRequest, undefined);
  const accepted = response();
  await accept({ ...staffSession, params }, accepted);
  assert.equal(accepted.code, 200);
  assert.equal(accepted.body.data.status, 'accepted');
});
