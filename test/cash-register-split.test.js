const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { buildCashRegisterSplit } = require("../src/modules/m_cashRegisterSplit");
const { buildCashRegisterSettlementService } = require("../src/services/cashRegisterSettlements");
const { buildPaymentSummary } = require("../src/helpers/cashClosure");

test("keeps an exact balance through an interrupted Stripe request, a decline and two confirmed cards", async () => {
  const context = { shopId: 7, cashierId: 22, orderId: 12 };
  let order = { id: 12, shopid: 7, subtotal: "60.00", status: 3, payment_status: "unpaid", service_point_id: 1 };
  let settlement;
  const parts = [];
  const payments = new Map();
  const connection = {
    async query(sql, values) {
      if (sql.includes("FROM cash_register_split_parts p")) {
        return [parts.filter(row => row.shopid === values[0] && row.order_id === values[1]).map(row => {
          const payment = payments.get(row.terminal_key);
          return {
            ...row,
            terminal_payment_id: payment?.id,
            payment_status: row.terminal_key ? payment?.status || "creating" : "succeeded",
          };
        })];
      }
      if (sql.startsWith("INSERT INTO cash_register_split_parts")) {
        const [shopid, order_id, cashier_id, request_id, amount_cents, payment_method, terminal_key] = values;
        parts.push({ shopid, order_id, cashier_id, request_id, amount_cents, payment_method, terminal_key });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("FROM orders WHERE")) return [order && order.shopid === values[0] && order.id === values[1] ? [order] : []];
      if (sql.includes("FROM cash_register_settlements")) {
        return [settlement && settlement.shopid === values[0] && settlement.idempotency_key === values[1] ? [settlement] : []];
      }
      assert.match(sql, /FROM (shop|stripe_terminal_payment_orders)/);
      return [[]];
    },
  };
  const starts = [];
  const stripe = {
    async startStandalonePayment(input) {
      const { shopId, cashierUserId, attemptKey } = input;
      const key = `terminal:standalone:${shopId}:${cashierUserId}:${attemptKey}`;
      starts.push(input);
      if (starts.length === 1) throw new Error("Connection interrupted before the provider received the request");
      if (!payments.has(key)) payments.set(key, { id: payments.size + 1, status: "processing" });
    },
    getStandalonePaymentStatus: async () => {},
  };
  const split = buildCashRegisterSplit({
    connection,
    transaction: work => work(connection),
    terminal: () => stripe,
  });
  const store = {
    connection,
    withTransaction: work => work(store),
    lockShop: async () => {},
    lockOrders: async () => order ? [{ ...order }] : [],
    lockActiveTerminalAllocations: async () => [],
    findByIdempotencyKey: async () => settlement,
    insertSettlement: async data => (settlement = { ...data, id: 51 }),
    getSettlementReceipt: async () => ({ ...settlement, archivedOrders: [] }),
  };
  let archives = 0;
  const { createSettlement } = buildCashRegisterSettlementService({
    settlementStore: store,
    archiveOrderInTransaction: async (input) => {
      assert.equal(input.allowCashRegisterSplit, true);
      const archive = order;
      order = null;
      archives += 1;
      return { archive };
    },
  });
  const finish = (actorId = 22) => createSettlement({
    shopId: 7, actorId, orderIds: [12], selectionOnly: true, split: true,
    paymentMethod: "Mixte", idempotencyKey: "split-order:12",
  });
  const stripePart = amountCents => ({ requestId: randomUUID(), amountCents, paymentMethod: "TPE Stripe" });
  const cash = { requestId: randomUUID(), amountCents: 1000, paymentMethod: "Espèces" };
  assert.equal((await split.add(context, cash)).remainingCents, 5000);
  assert.equal((await split.add(context, cash)).remainingCents, 5000);

  const interrupted = stripePart(2000);
  const initial = await split.add(context, interrupted);
  assert.equal(initial.parts[1].status, "creating");
  assert.equal(initial.remainingCents, 5000);
  await assert.rejects(split.add(context, stripePart(3000)), { code: "CASH_SPLIT_PENDING" });
  await assert.rejects(finish(), { code: "CASH_SPLIT_INCOMPLETE" });

  const retry = await split.add(context, interrupted);
  assert.deepEqual(starts[0], starts[1]);
  assert.equal(retry.parts[1].status, "processing");
  assert.equal(retry.remainingCents, 5000);
  [...payments.values()][0].status = "failed";
  assert.equal((await split.get(context)).remainingCents, 5000);

  await split.add(context, stripePart(2000));
  [...payments.values()][1].status = "succeeded";
  assert.equal((await split.get(context)).remainingCents, 3000);
  await assert.rejects(split.add(context, stripePart(3001)), { code: "CASH_SPLIT_INVALID" });
  await split.add(context, stripePart(3000));
  [...payments.values()][2].status = "succeeded";
  assert.equal((await split.get(context)).remainingCents, 0);

  const receipt = await finish();
  assert.equal(receipt.totalAmount, 60);
  assert.deepEqual(receipt.paymentParts, [
    { paymentMethod: "Espèces", amountCents: 1000 },
    { paymentMethod: "TPE Stripe", amountCents: 2000 },
    { paymentMethod: "TPE Stripe", amountCents: 3000 },
  ]);
  assert.equal((await finish(23)).id, receipt.id);
  assert.equal(archives, 1);
  assert.deepEqual(await split.get(context), { receiptId: receipt.id });
  assert.deepEqual(buildPaymentSummary([{ payment_parts: settlement.payment_parts, subtotal: 60, payment: "Mixte" }]), [
    { payment: "Espèces", orders_count: 1, total: 10 },
    { payment: "TPE Stripe", orders_count: 1, total: 50 },
  ]);
});
