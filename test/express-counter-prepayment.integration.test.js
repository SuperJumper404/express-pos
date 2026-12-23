const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { withDeliveryDatabase } = require("./helpers/deliveryDatabase");
const { createTransactionRunner } = require("../src/helpers/withTransaction");
const { buildCheckoutModule } = require("../src/modules/m_checkout");
const { buildCashRegisterSplit } = require("../src/modules/m_cashRegisterSplit");
const { buildStripeTerminalModule } = require("../src/modules/m_stripeTerminal");
const { buildStripeTerminalWebhookHandler } = require("../src/services/stripeTerminalWebhooks");

test("express checkout withholds partial orders and publishes once when Stripe confirms the last part", {
  skip: !process.env.DELIVERY_TEST_DATABASE_URL,
}, async () => {
  await withDeliveryDatabase(async ({ pool, readRows, seedScenario }) => {
    const { shopId, cashierId, productId } = await seedScenario({ legacy: true });
    const run = createTransactionRunner(pool);
    const checkout = buildCheckoutModule({ withTransaction: run });
    const terminalStore = buildStripeTerminalModule({ connection: pool });
    const withTerminalTransaction = work => run(connection => work(buildStripeTerminalModule({ connection })));
    const webhook = buildStripeTerminalWebhookHandler({
      terminalStore: { withTransaction: withTerminalTransaction },
    });
    const [point] = await pool.query("INSERT INTO service_points (shopid,name,type,is_active,created) VALUES (?,'Caisse','counter',1,UTC_TIMESTAMP())", [shopId]);
    const [reader] = await pool.query(`
      INSERT INTO stripe_terminal_readers (shopid, terminal_location_id, stripe_reader_id, label, status, assigned_user_id)
      VALUES (?, 1, 'tmr_express', 'Caisse express', 'online', ?)`, [shopId, cashierId]);
    await pool.query("UPDATE products SET track_stock = 1 WHERE id = ?", [productId]);
    await pool.query("UPDATE users SET module_permissions = ? WHERE id = ?", [JSON.stringify(["cashregister"]), cashierId]);

    const createOrder = (paymentMode, clientOrderToken = randomUUID()) => checkout.createCheckout({
      shopId, actorId: cashierId, sessionSubject: "staff", servicePointId: point.insertId,
      orderSource: "pos", customer: { name: "Test" }, paymentMode, clientOrderToken,
      expectedTotal: 25, isTakeaway: true, requestedReadyTime: "19:30",
      items: [{ productId, quantity: 2, selectedChoiceIds: [] }],
    });

    const confirm = (paymentId, remoteId, amount, kind) => webhook({
      type: "payment_intent.succeeded", created: 1800000000,
      data: { object: {
        id: remoteId, amount, status: "succeeded", currency: "eur",
        metadata: { shop_id: String(shopId), terminal_payment_id: String(paymentId), ...(kind && { payment_kind: kind }) },
      } },
    });

    const makeSession = (idempotencyKey, amountCents) => ({
      shopId, cashierUserId: cashierId, readerId: reader.insertId, connectedAccountId: "acct_fixture",
      idempotencyKey, amountCents, applicationFeeAmount: 0,
    });
    const paymentIntents = [];
    const split = buildCashRegisterSplit({
      connection: pool, transaction: run, terminal: () => ({
        getStandalonePaymentStatus: async () => null,
        startStandalonePayment: async ({ amountCents, attemptKey }) => {
          const key = `terminal:standalone:${shopId}:${cashierId}:${attemptKey}`;
          const { insertId: paymentId } = await terminalStore.createStandalonePaymentSession(makeSession(key, amountCents));
          const stripePaymentIntentId = `pi_express_${paymentId}`;
          await terminalStore.updatePaymentSession({ shopId, paymentId, stripePaymentIntentId, status: "processing" });
          paymentIntents.push({ paymentId, stripePaymentIntentId, amountCents });
        },
      }),
    });
    const getOrder = async orderId => (await readRows("SELECT status, payment_status, payment_parts, requested_ready_time FROM orders WHERE id = ?", [orderId]))[0];
    const stockState = async orderId => (await readRows("SELECT status FROM order_stock_reservations WHERE order_id = ?", [orderId]))[0].status;

    const deferred = await createOrder("Paiement au comptoir");
    assert.equal((await getOrder(deferred.orderId)).status, 1);
    assert.equal((await getOrder(deferred.orderId)).payment_status, "unpaid");
    assert.equal((await getOrder(deferred.orderId)).requested_ready_time, "19:30:00");

    const [webPoint] = await pool.query("INSERT INTO service_points (shopid,name,type,is_active,created) VALUES (?,'Retrait', 'click_collect', 1, UTC_TIMESTAMP())", [shopId]);
    const web = await checkout.createCheckout({
      shopId, sessionSubject: "service_point", servicePointId: webPoint.insertId, orderSource: "web",
      customer: { name: "Client Click & Collect" }, paymentMode: "Paiement au comptoir", clientOrderToken: randomUUID(),
      expectedTotal: 12.5, isTakeaway: true, requestedReadyTime: "20:15",
      items: [{ productId, quantity: 1, selectedChoiceIds: [] }],
    });
    assert.equal((await getOrder(web.orderId)).requested_ready_time, "20:15:00");

    for (const [firstMethod, firstCents, secondCents] of [["TPE Stripe", 2000, 500], ["Espèces", 500, 2000]]) {
      const { orderId } = await createOrder("counter_split_prepaid");
      const context = { shopId, cashierId, orderId };
      assert.equal((await getOrder(orderId)).status, 0);
      assert.equal(await stockState(orderId), "reserved");
      const addPart = (paymentMethod, amountCents) => split.add(context, { paymentMethod, amountCents, requestId: randomUUID() });
      await addPart(firstMethod, firstCents);
      if (firstMethod === "TPE Stripe") {
        const { paymentId, stripePaymentIntentId } = paymentIntents.at(-1);
        assert.equal((await confirm(paymentId, stripePaymentIntentId, firstCents, "standalone")).finalized, true);
      }
      assert.equal((await getOrder(orderId)).status, 0);
      assert.equal((await split.get(context)).remainingCents, secondCents);
      await addPart("TPE Stripe", secondCents);
      assert.equal((await getOrder(orderId)).status, 0);
      const { paymentId, stripePaymentIntentId } = paymentIntents.at(-1);
      const deliveries = await Promise.all([
        confirm(paymentId, stripePaymentIntentId, secondCents, "standalone"),
        confirm(paymentId, stripePaymentIntentId, secondCents, "standalone"),
      ]);
      assert.equal(deliveries.filter(event => event.finalized).length, 1);
      const paid = await getOrder(orderId);
      assert.equal(paid.status, 1);
      assert.equal(paid.payment_status, "paid");
      assert.deepEqual(paid.payment_parts.map(part => [part.paymentMethod, part.amountCents]),
        [[firstMethod, firstCents], ["TPE Stripe", secondCents]]);
      assert.equal(await stockState(orderId), "committed");
      assert.equal((await split.get(context)).paid, true);
    }

    const held = await createOrder("counter_terminal_prepaid");
    const heldContext = { shopId, cashierId, orderId: held.orderId };
    const snapshot = await split.get(heldContext);
    assert.equal(snapshot.terminalHold, true);
    assert.equal(snapshot.activeTerminal, null);
    assert.equal(snapshot.remainingCents, 2500);
    assert.deepEqual(await split.discard(heldContext), { discarded: true });
    assert.equal((await getOrder(held.orderId)).payment_status, "canceled");
    assert.equal(await stockState(held.orderId), "released");

    const cash = await createOrder("counter_terminal_prepaid");
    const cashContext = { shopId, cashierId, orderId: cash.orderId };
    const cashPart = { paymentMethod: "Espèces", amountCents: 2500, requestId: randomUUID() };
    assert.equal((await split.add(cashContext, cashPart)).paid, true);
    assert.equal(await stockState(cash.orderId), "committed");

    const checkoutToken = randomUUID();
    const { orderId } = await createOrder("counter_terminal_prepaid", checkoutToken);
    const paymentId = await withTerminalTransaction(async locked => {
      await locked.lockReaderAndOrders({ shopId, userId: cashierId, orderIds: [orderId] });
      const { insertId } = await locked.createPaymentSession(makeSession("fixture-terminal-express", 2500));
      await locked.createAllocations({ shopId, paymentId: insertId, allocations: [{ orderId, amountCents: 2500 }] });
      await locked.updatePaymentSession({ shopId, paymentId: insertId, stripePaymentIntentId: "pi_express_order", status: "processing" });
      return insertId;
    });
    assert.equal((await getOrder(orderId)).status, 0);
    const active = { shopId, cashierId, orderId };
    assert.equal((await split.get(active)).activeTerminal.id, paymentId);
    await assert.rejects(split.discard(active), { code: "CASH_SPLIT_NOT_DISCARDABLE" });
    await assert.rejects(split.add(active, { ...cashPart, requestId: randomUUID() }), { code: "CASH_SPLIT_PENDING" });
    assert.equal((await confirm(paymentId, "pi_express_order", 2500)).finalized, true);
    assert.equal((await getOrder(orderId)).status, 1);
    assert.equal((await getOrder(orderId)).payment_status, "paid");
    assert.equal(await stockState(orderId), "committed");

    await pool.query("UPDATE orders SET status = 3 WHERE id = ?", [orderId]);
    const legacyDbPath = require.resolve("../src/config/db");
    require.cache[legacyDbPath] = { exports: { query() { throw new Error("Use the disposable connection"); } } };
    const { archiveOrderInTransaction } = require("../src/modules/m_orders");
    const archived = await run(connection => archiveOrderInTransaction({ connection, shopId, orderId, operatorId: cashierId }));
    const [receipt] = await readRows("SELECT requested_ready_time FROM archives WHERE id = ?", [archived.archiveId]);
    assert.equal(receipt.requested_ready_time, "19:30:00");
    await assert.rejects(() => createOrder("counter_terminal_prepaid", checkoutToken), { code: "COUNTER_CHECKOUT_CLOSED" });
    assert.equal(await getOrder(orderId), undefined);
    assert.deepEqual(await readRows("SELECT id FROM orders WHERE shopid = ? AND client_order_token = ?", [shopId, checkoutToken]), []);
  });
});
