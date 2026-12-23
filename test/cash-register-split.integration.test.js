const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { withDeliveryDatabase } = require("./helpers/deliveryDatabase");
const { createTransactionRunner } = require("../src/helpers/withTransaction");
const { buildCashRegisterSplit } = require("../src/modules/m_cashRegisterSplit");
const { buildCashRegisterSettlementModule } = require("../src/modules/m_cashRegisterSettlements");
const { buildCashRegisterSettlementService } = require("../src/services/cashRegisterSettlements");
const { buildStripeTerminalModule } = require("../src/modules/m_stripeTerminal");
const { buildStripeTerminalPaymentService } = require("../src/services/stripeTerminalPayments");
const { buildPaymentSummary } = require("../src/helpers/cashClosure");

const localDb = process.env.DELIVERY_TEST_DATABASE_URL;

test("prepaid express split archives the original ledger and is recoverable by checkout id", { skip: !localDb }, async () => {
  const legacyDbPath = require.resolve("../src/config/db");
  require.cache[legacyDbPath] = { exports: { query() { throw new Error("Use the disposable connection"); } } };
  const { archiveOrderInTransaction } = require("../src/modules/m_orders");
  await withDeliveryDatabase(async ({ pool, seedScenario, readRows }) => {
    await seedScenario({ legacy: true });
    await pool.query(`UPDATE orders SET status=0, payment_status='unpaid', order_source='pos',
      payment_provider='counter', counter_checkout_hold='split', operator=10, taken_by_user_id=10 WHERE id=31`);
    await pool.query(`INSERT INTO orderdetail (orderid, productid, qty, price, total) VALUES (31,21,1,12.50,12.50)`);
    const transaction = createTransactionRunner(pool);
    const context = { shopId: 7, cashierId: 10, orderId: 31 };
    const archive = () => transaction(connection => archiveOrderInTransaction({ ...context, connection,
      paymentMethod: "Ticket restaurant", discount: { discountType: "amount", discountValue: 1 } }));
    await assert.rejects(archive(), { code: "COUNTER_PREPAYMENT_PENDING" });

    const split = buildCashRegisterSplit({ connection: pool, transaction });
    const [item] = (await split.get(context)).items;
    assert.equal(item.name, "Fixture product");
    const add = (amountCents, paymentMethod) => split.add(context, { requestId: randomUUID(), amountCents, paymentMethod });
    assert.equal((await add(500, "Espèces")).remainingCents, 750);
    const last = await split.add(context, { requestId: randomUUID(), amountCents: 750,
      paymentMethod: "Carte bancaire", items: [{ id: item.id, quantity: 1 }] });
    assert.equal(last.paid, true);
    assert.deepEqual(last.parts[1].items, [{ id: item.id, quantity: 1 }]);
    await pool.query(`UPDATE orders SET status=3, operator=11 WHERE id=31`);
    const closed = await archive();
    assert.equal(closed.archive.payment, "Mixte");
    assert.equal(Number(closed.archive.subtotal), 12.5);
    assert.equal(closed.archive.counter_split_order_id, 31);
    assert.equal((await readRows("SELECT id FROM orders WHERE id=31")).length, 0);
    assert.equal((await split.get(context)).paid, true);
    assert.deepEqual(buildPaymentSummary([closed.archive]), [
      { payment: "Espèces", orders_count: 1, total: 5 },
      { payment: "Carte bancaire", orders_count: 1, total: 7.5 },
    ]);
  });
});

test("the actual archive path closes a QR cash-register split exactly once", { skip: !localDb }, async () => {
  const legacyDbPath = require.resolve("../src/config/db");
  require.cache[legacyDbPath] = { exports: { query() { throw new Error("Use the disposable connection"); } } };
  const { archiveOrderInTransaction } = require("../src/modules/m_orders");
  await withDeliveryDatabase(async ({ pool, seedScenario, readRows }) => {
    await seedScenario({ legacy: true });
    await pool.query(`UPDATE orders SET status=3, payment_status='unpaid', order_source='table_qr'
      WHERE id=31`);
    await pool.query(`INSERT INTO orderdetail (orderid, productid, qty, price, total)
      VALUES (31,21,1,12.50,12.50)`);
    const split = buildCashRegisterSplit({ connection: pool, transaction: createTransactionRunner(pool) });
    const context = { shopId: 7, cashierId: 10, orderId: 31 };
    const add = amountCents => split.add(context, { requestId: randomUUID(), amountCents, paymentMethod: "Ticket restaurant" });
    assert.equal((await add(500)).remainingCents, 750);
    assert.equal((await add(750)).remainingCents, 0);
    const service = buildCashRegisterSettlementService({
      settlementStore: buildCashRegisterSettlementModule({ connection: pool }),
      archiveOrderInTransaction,
    });
    const finish = () => service.createSettlement({
      shopId: 7, actorId: 10, orderIds: [31], selectionOnly: true, split: true,
      paymentMethod: "Mixte", idempotencyKey: "split-order:31",
    });
    const result = await finish();
    assert.equal((await finish()).id, result.id);
    assert.equal(result.archivedOrders.length, 1);
    assert.equal(result.archivedOrders[0].details[0].name, "Fixture product");
    assert.equal(result.paymentParts.length, 2);
    assert.equal((await readRows("SELECT id FROM orders WHERE id=31")).length, 0);
  });
});

test("Comptoir and Click & Collect send successive Stripe parts to the assigned terminal", { skip: !localDb }, async () => {
  const { archiveOrderInTransaction } = require("../src/modules/m_orders");
  await withDeliveryDatabase(async ({ pool, seedScenario, readRows }) => {
    await seedScenario({ legacy: true });
    await pool.query(`INSERT INTO service_points (id, shopid, name, type, is_active, created)
      VALUES (7, 7, 'Comptoir de test', 'counter', 1, NOW()), (8, 7, 'Retrait de test', 'click_collect', 1, NOW())`);
    await pool.query(`UPDATE orders SET status=3, payment_status='unpaid', order_source='pos', service_point_id=7
      WHERE id=31`);
    await pool.query(`UPDATE orders SET status=3, payment_status='paid', payment_provider='counter',
      payment='Paiement au comptoir', order_source='web', service_point_id=8 WHERE id=33`);
    const intents = new Map();
    const handoffs = [];
    const reader = { id: "tmr_fixture", status: "online" };
    const terminalPaymentService = buildStripeTerminalPaymentService({
      terminalStore: {
        ...buildStripeTerminalModule({ connection: pool }),
        withTransaction: work => createTransactionRunner(pool)(connection => work(buildStripeTerminalModule({ connection }))),
      },
      shopStore: { findShop: async () => ({ id: 7, stripe_account_id: "acct_fixture", stripe_charges_enabled: 1 }) },
      stripe: {
        paymentIntents: {
          create: async params => {
            const intent = { ...params, id: `pi_fixture_${intents.size + 1}`, status: "requires_payment_method" };
            intents.set(intent.id, intent);
            return { ...intent };
          },
          retrieve: async id => ({ ...intents.get(id) }),
        },
        terminal: { readers: {
          retrieve: async () => ({ ...reader }),
          processPaymentIntent: async (id, params) => {
            assert.equal(id, reader.id);
            const intent = intents.get(params.payment_intent);
            handoffs.push(intent);
            reader.action = { type: "process_payment_intent", status: "in_progress", process_payment_intent: params };
            return { ...reader };
          },
        } },
      },
    });
    const split = buildCashRegisterSplit({
      connection: pool, transaction: createTransactionRunner(pool), terminal: () => terminalPaymentService,
    });
    const service = buildCashRegisterSettlementService({
      settlementStore: buildCashRegisterSettlementModule({ connection: pool }), archiveOrderInTransaction,
    });
    const cardPart = (context, amountCents) => split.add(context, { requestId: randomUUID(), amountCents, paymentMethod: "TPE Stripe" });
    const missing = await cardPart({ shopId: 7, cashierId: 10, orderId: 31 }, 500);
    assert.equal(missing.terminalError, "TERMINAL_NO_READER");
    assert.equal(missing.remainingCents, 1250);
    await pool.query(`INSERT INTO stripe_terminal_readers (shopid, terminal_location_id, stripe_reader_id, label, status, assigned_user_id)
      VALUES (7, 1, 'tmr_fixture', 'Caisse de test', 'online', 10)`);
    for (const orderId of [31, 33]) {
      const context = { shopId: 7, cashierId: 10, orderId };
      assert.equal((await split.get(context)).remainingCents, 1250);
      for (const amountCents of [500, 750]) {
        const started = await cardPart(context, amountCents);
        assert.equal(started.remainingCents, amountCents === 500 ? 1250 : 750);
        assert.equal(started.parts.at(-1).status, "processing", JSON.stringify(started));
        assert.equal(handoffs.at(-1).amount, amountCents);
        handoffs.at(-1).status = "succeeded";
        reader.action = null;
        assert.equal((await split.get(context)).remainingCents, amountCents === 500 ? 750 : 0);
      }
      const result = await service.createSettlement({
        shopId: 7, actorId: 10, orderIds: [orderId], selectionOnly: true, split: true,
        paymentMethod: "Mixte", idempotencyKey: `split-order:${orderId}`,
      });
      assert.equal(result.archivedOrders[0].payment, "Mixte");
    }
    assert.deepEqual(handoffs.map(intent => intent.amount), [500, 750, 500, 750]);
    assert.equal((await readRows("SELECT id FROM orders WHERE id IN (31, 33)")).length, 0);
  });
});
