const { once } = require('node:events');
const assert = require('node:assert/strict');
const express = require('express');
const { withDeliveryDatabase } = require('./helpers/deliveryDatabase');

async function main() {
  await withDeliveryDatabase(async db => {
    await db.seedScenario();
    await db.pool.query(`INSERT INTO service_points (id, shopid, name, type, created)
      VALUES (72, 7, 'Table fixture', 'table', NOW()), (73, 7, 'Other table', 'table', NOW())`);
    await db.pool.query('UPDATE products SET track_stock=1 WHERE id=21');
    require.cache[require.resolve('../src/config/dbPool')] = { exports: db.pool };
    require.cache[require.resolve('../src/config/db')] = { exports: db.pool.pool };
    process.env.JWTKEY = 'qr-checkout-test-only';
    const prefix = require('../src/config/prefix');
    const { signServicePointSessionToken } = require('../src/helpers/servicePointAccessToken');
    const { createCheckout } = require('../src/modules/m_checkout');
    const { mArchiveOrder } = require('../src/modules/m_orders');
    const { cancelProvisionalStripeOrder } = require('../src/modules/m_payments');
    const app = express().use(express.json()).use((req, res, next) => {
      if (req.method === 'POST' && req.get('X-Test-Drop-Acknowledgement')) {
        res.json = () => { res.destroy(); return res; };
      }
      next();
    }).use(prefix, require('../src/routers/r_orders'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + prefix;
    const token = 'counter-attempt-ack-lost';
    const auth = servicePointId => 'Bearer ' + signServicePointSessionToken({ shopId: 7, servicePointId, source: 'table_qr' });
    const body = { client_order_token: token, customer: { name: 'Table 72' },
      items: [{ product_id: 21, quantity: 1 }], expected_total: 12.5, payment_mode: 'paiement au comptoir' };
    const submit = async (drop = false, point = 72, request = body) => fetch(url + '/orders/checkout', {
      method: 'POST', headers: { authorization: auth(point), 'content-type': 'application/json',
        ...(drop && { 'X-Test-Drop-Acknowledgement': '1' }) }, body: JSON.stringify(request),
    });
    const read = async (path, point = 72, checkoutToken = token) => {
      const res = await fetch(url + path, { headers: { authorization: auth(point), 'X-Checkout-Token': checkoutToken } });
      return { status: res.status, data: (await res.json()).data };
    };
    const recover = (point = 72, checkoutToken = token) => read('/orders/checkout/qr-table', point, checkoutToken);
    try {
      assert.deepEqual(await recover(), { status: 404, data: { code: 'QR_CHECKOUT_NOT_FOUND' } });
      await assert.rejects(submit(true), { name: 'TypeError' });
      const outcome = await recover();
      assert.equal(outcome.status, 200);
      assert.equal(outcome.data.state, 'accepted');
      assert.equal(outcome.data.paymentProvider, 'counter');
      assert.match(outcome.data.orderNumber, /^\d{4}$/);
      assert.equal((await recover(73)).status, 404);

      const replays = await Promise.all([submit(), submit()]);
      for (const replay of replays) {
        assert.equal(replay.status, 200);
        const { data } = await replay.json();
        assert.equal(data.orderId, outcome.data.orderId);
        assert.equal(data.idempotent_replay, true);
      }
      assert.equal((await db.readRows("SELECT id FROM orders WHERE shopid=7 AND client_order_token=?", [token])).length, 1);
      assert.equal(Number((await db.readRows("SELECT stock FROM products WHERE id=21"))[0].stock), 19);

      const foreignCheckout = await submit(false, 73, { ...body, client_order_token: 'different-table-attempt' });
      const { data: foreign } = await foreignCheckout.json();
      assert.equal(foreignCheckout.status, 201);
      for (const path of ['/orders', '/ordersbyUserId?servicePointId=73']) {
        const { data } = await read(path);
        assert.deepEqual(data.map(order => order.id), [outcome.data.orderId]);
        assert(!Object.hasOwn(data[0], 'client_order_token'));
        assert(!Object.hasOwn(data[0], 'client_order_payload_hash'));
      }
      assert.equal((await read('/detailorder/' + foreign.orderId)).status, 404);
      const detail = await read('/detailorder/' + outcome.data.orderId);
      assert.equal(detail.status, 200);
      assert(!Object.hasOwn(detail.data[0], 'client_order_token'));
      assert(!Object.hasOwn(detail.data[0], 'client_order_payload_hash'));

      await mArchiveOrder(outcome.data.orderId, 'Carte bancaire', 7);
      assert.deepEqual(await recover(), outcome);
      assert.equal((await submit()).status, 409);
      assert.equal((await db.readRows("SELECT id FROM orders WHERE shopid=7 AND client_order_token=?", [token])).length, 0);

      const attempt = {
        shopId: 7, sessionSubject: 'service_point', servicePointId: 72, orderSource: 'table_qr',
        customer: { name: 'Table 72' }, items: [{ productId: 21, quantity: 1 }],
        expectedTotal: 12.5, paymentMode: 'stripe', clientOrderToken: 'stripe-canceled-attempt',
      };
      const pending = await createCheckout(attempt);
      assert.equal((await recover(72, attempt.clientOrderToken)).data.state, 'payment_pending');
      await cancelProvisionalStripeOrder(pending.orderId, 7, null);
      assert.equal((await recover(72, attempt.clientOrderToken)).data.state, 'closed');
      assert.equal((await db.readRows("SELECT client_order_token FROM orders WHERE id=?", [pending.orderId]))[0].client_order_token, null);
      await assert.rejects(createCheckout(attempt), { code: 'QR_CHECKOUT_CLOSED' });
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  console.log('PASS MySQL QR recovery, lost acknowledgement, exact table scope, single replay, archive and cancellation');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
