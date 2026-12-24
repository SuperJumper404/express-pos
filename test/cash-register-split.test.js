const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { buildCashRegisterSplit, completeCashRegisterPrepaymentForTerminalKey } = require("../src/modules/m_cashRegisterSplit");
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
      if (sql.includes("FROM orderdetail")) return [[]];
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

const heldCheckout = (details = []) => {
  const context = { shopId: 7, cashierId: 22, orderId: 12 };
  const order = { id: 12, shopid: 7, operator: 22, taken_by_user_id: 22, ordernumber: "POS-12", subtotal: "25.00",
    status: 0, payment_status: "unpaid", counter_checkout_hold: "split" };
  let archive;
  let terminalAllocationStatus;
  const parts = [];
  const stock = [];
  const loyalty = [];
  const connection = { async query(sql, values) {
    if (sql.includes("FROM orderdetail")) {
      assert.match(sql, /\bp\.image\b/);
      assert.deepEqual(values, [7, 12]);
      return [details];
    }
    if (sql.startsWith("SELECT * FROM orders WHERE")) return [archive || order.shopid !== values[0] || order.id !== values[1] ? [] : [order]];
    if (sql.includes("FROM archives WHERE")) return [archive && order.shopid === values[0] && order.id === values[1] ? [archive] : []];
    if (sql.includes("FROM cash_register_settlements")) return [[]];
    if (sql.includes("SELECT order_id FROM cash_register_split_parts")) {
      return [parts.filter(row => row.terminal_key === values[1]).map(() => ({ order_id: order.id }))];
    }
    if (sql.includes("WHERE shopid = ? AND COALESCE(taken_by_user_id, operator) = ?")) {
      if (order.shopid !== values[0] || order.taken_by_user_id !== values[1]) return [[]];
      const terminalOrder = { ...order, id: 13, ordernumber: "POS-13", counter_checkout_hold: "terminal" };
      return [order.status === 0 && order.payment_status === "unpaid" ? [order, terminalOrder] : [terminalOrder]];
    }
    if (sql.includes("p.status IN ('creating','processing','succeeded')")) {
      assert.deepEqual(values, [7, 12]);
      return [["creating", "processing", "succeeded"].includes(terminalAllocationStatus)
        ? [{ id: 42, status: terminalAllocationStatus, provider: "mollie" }] : []];
    }
    if (sql.startsWith("UPDATE orders SET counter_checkout_hold = 'split'")) {
      assert.equal(order.counter_checkout_hold, "terminal");
      assert.deepEqual(values, [7, 12]);
      order.counter_checkout_hold = "split";
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("FROM cash_register_split_parts p")) return [[...parts]];
    if (sql.startsWith("INSERT INTO cash_register_split_parts")) {
      const [, , cashier_id, request_id, amount_cents, payment_method, terminal_key, item_selection] = values;
      parts.push({ cashier_id, request_id, amount_cents, payment_method, terminal_key, item_selection,
        payment_status: terminal_key == null ? "succeeded" : "creating" });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith("UPDATE orders") && sql.includes("payment_parts")) {
      const [payment, paymentParts] = values;
      Object.assign(order, { status: 1, payment_status: "paid", payment, payment_parts: paymentParts });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith("UPDATE orders") && sql.includes("'canceled'")) {
      order.payment_status = "canceled";
      return [{ affectedRows: 1 }];
    }
    assert.match(sql, /FROM (shop|stripe_terminal_payment_orders)/);
    return [[]];
  } };
  const dependencies = {
    finalizeReservations: async input => stock.push(input.status),
    loyalty: () => ({ settlePaidOrder: async input => loyalty.push(input.paymentKey), release: async () => loyalty.push("released") }),
  };
  const split = buildCashRegisterSplit({ connection, transaction: work => work(connection), ...dependencies,
    terminal: () => ({ startStandalonePayment: async () => {} }),
  });
  const part = (amountCents, paymentMethod = "Carte bancaire") => ({ requestId: randomUUID(), amountCents, paymentMethod });
  const setArchived = () => { archive = { ...order }; };
  const setTerminalAllocationStatus = status => { terminalAllocationStatus = status; };
  return { context, order, parts, stock, loyalty, split, part, connection, dependencies, setArchived, setTerminalAllocationStatus };
};

const meal = [
  { id: 1, name: "Burger", image: "burger.jpg", qty: 1, total: "8.00", choice_name: "Sauce" },
  { id: 1, name: "Burger", image: "burger.jpg", qty: 1, total: "8.00", choice_name: "Fromage" },
  { id: 2, name: "Pizza", qty: 1, total: "5.00" },
  { id: 3, name: "Dessert", qty: 3, total: "12.00" },
];
const pick = (id, quantity = 1) => ({ id, quantity });

test("records only selected units, resumes the same order and caps the final selection after a free amount", async () => {
  const { split, context, part, order } = heldCheckout(meal);
  Object.assign(order, { customer: "Alex", remark: "Sans sel", is_takeaway: 1 });
  const initial = await split.get(context);
  assert.equal(initial.customer, "Alex");
  assert.equal(initial.remark, "Sans sel");
  assert.equal(initial.takeaway, true);
  assert.equal(initial.items.length, 3);
  assert.equal(initial.items[0].image, "burger.jpg");
  assert.equal(initial.items[1].image, null);
  assert.deepEqual(initial.items[0].choices, ["Sauce", "Fromage"]);
  const first = { ...part(1200), items: [pick(3), pick(1)] };
  await split.add(context, first);
  const again = await split.add(context, { ...first, items: first.items.slice().reverse() });
  assert.equal(again.parts.length, 1);
  assert.deepEqual(again.parts[0].items, [pick(1), pick(3)]);
  assert.deepEqual((await split.get(context)).items.map(item => item.remainingQuantity), [0, 1, 2]);
  await assert.rejects(split.add(context, { ...first, items: [pick(3, 3)] }), { code: "CASH_SPLIT_CONFLICT" });
  for (const items of [[pick(1)], [pick(4)], [pick(3, 3)], [pick(2)]]) {
    await assert.rejects(split.add(context, { ...part(800), items }), { code: "CASH_SPLIT_ITEMS_CHANGED" });
  }
  for (const items of [[], [pick(3, 0)], [pick(3, 1.5)], [pick(3), pick(3)]]) {
    await assert.rejects(split.add(context, { ...part(800), items }), { code: "CASH_SPLIT_INVALID" });
  }
  const manual = await split.add(context, part(300));
  assert.equal(manual.remainingCents, 1000);
  assert.equal(manual.items[2].remainingQuantity, 2);
  assert.equal((await split.add(context, { ...part(1000), items: [pick(2), pick(3, 2)] })).paid, true);
});

test("declined or cancelled TPE parts release the selection, with exact cents across three discounted units", async () => {
  const { split, context, part, parts } = heldCheckout([{ id: 1, name: "Dessert", qty: 3, total: "25.00" }]);
  for (const status of ["failed", "canceled"]) {
    const pending = await split.add(context, { ...part(834, "TPE Stripe"), items: [pick(1)] });
    assert.equal(pending.items[0].remainingQuantity, 3);
    await assert.rejects(split.add(context, part(834)), { code: "CASH_SPLIT_PENDING" });
    parts.at(-1).payment_status = status;
  }
  const paid = await split.add(context, { ...part(834), items: [pick(1)] });
  assert.equal(paid.items[0].remainingCents, 1666);
  await assert.rejects(split.add(context, { ...part(834), items: [pick(1)] }), { code: "CASH_SPLIT_ITEMS_CHANGED" });
  assert.equal((await split.add(context, { ...part(1666), items: [pick(1, 2)] })).paid, true);
});

test("holds a checkout until both same-method parts are confirmed and retries do not recollect it", async () => {
  const { context, order, stock, loyalty, split, part } = heldCheckout();
  assert.equal((await split.get(context)).remainingCents, 2500);
  await assert.rejects(split.get({ ...context, cashierId: 23 }), { code: "CASH_SPLIT_CASHIER" });
  assert.equal((await split.add(context, part(2000))).remainingCents, 500);
  assert.equal(order.status, 0);
  await assert.rejects(split.discard(context), { code: "CASH_SPLIT_NOT_DISCARDABLE" });
  const finalPart = part(500);
  const paid = await split.add(context, finalPart);
  assert.equal(paid.paid, true);
  assert.equal(paid.remainingCents, 0);
  assert.equal(paid.parts.length, 2);
  assert.equal(order.status, 1);
  assert.equal(order.payment_status, "paid");
  assert.deepEqual(await split.add(context, finalPart), paid);
  await assert.rejects(split.add(context, part(500)), { code: "CASH_SPLIT_INELIGIBLE" });
  assert.deepEqual(stock, ["commit"]);
  assert.deepEqual(loyalty, ["counter:split:12"]);
});

test("only discards a checkout when no part is confirmed or awaiting the terminal", async () => {
  const { context, order, parts, stock, loyalty, split, part } = heldCheckout();
  await split.add(context, part(500, "TPE Stripe"));
  await assert.rejects(split.discard(context), { code: "CASH_SPLIT_NOT_DISCARDABLE" });
  parts[0].payment_status = "failed";
  assert.deepEqual(await split.discard(context), { discarded: true });
  assert.deepEqual(await split.discard(context), { discarded: true });
  assert.equal(order.status, 0);
  assert.equal(order.payment_status, "canceled");
  assert.deepEqual(stock, ["release"]);
  assert.deepEqual(loyalty, ["released"]);
});

test("viewing a TPE hold never starts a card payment, and cancellation waits for any pending payment", async () => {
  const { context, order, stock, split, part, parts, setTerminalAllocationStatus } = heldCheckout(meal);
  order.counter_checkout_hold = "terminal";
  await assert.rejects(split.get({ ...context, cashierId: 23 }), { code: "CASH_SPLIT_CASHIER" });
  const snapshot = await split.get(context);
  assert.equal(snapshot.terminalHold, true);
  assert.equal(snapshot.items[0].name, "Burger");
  assert.equal(snapshot.activeTerminal, null);
  assert.equal(parts.length, 0);
  assert.equal(order.counter_checkout_hold, "terminal");
  await assert.rejects(split.discard({ ...context, cashierId: 23 }), { code: "CASH_SPLIT_CASHIER" });
  for (const status of ["creating", "processing", "succeeded"]) {
    setTerminalAllocationStatus(status);
    assert.deepEqual((await split.get(context)).activeTerminal, { id: 42, provider: "mollie", status });
    await assert.rejects(split.add(context, part(2500)), { code: "CASH_SPLIT_PENDING" });
    await assert.rejects(split.discard(context), { code: "CASH_SPLIT_NOT_DISCARDABLE" });
    assert.equal(order.counter_checkout_hold, "terminal");
    assert.equal(parts.length, 0);
  }
  setTerminalAllocationStatus("failed");
  assert.deepEqual(await split.discard(context), { discarded: true });
  assert.deepEqual(stock, ["release"]);
  await assert.rejects(split.get(context), { code: "CASH_SPLIT_INELIGIBLE" });
});

test("a former TPE hold accepts cash or partial amounts exactly once on the same order", async () => {
  for (const amount of [800, 2500]) {
    const { context, order, stock, split, part, parts, setTerminalAllocationStatus } = heldCheckout(meal);
    order.counter_checkout_hold = "terminal";
    setTerminalAllocationStatus("canceled");
    await assert.rejects(split.add({ ...context, cashierId: 23 }, part(amount)), { code: "CASH_SPLIT_CASHIER" });
    const first = { ...part(amount, "Espèces"), ...(amount === 800 && { items: [pick(1)] }) };
    const saved = await split.add(context, first);
    assert.equal(saved.orderId, 12);
    assert.equal(order.counter_checkout_hold, "split");
    assert.equal(saved.remainingCents, 2500 - amount);
    await split.add(context, first);
    assert.equal(parts.length, 1);
    await assert.rejects(split.discard(context), { code: "CASH_SPLIT_NOT_DISCARDABLE" });
    if (amount === 800) {
      assert.deepEqual(stock, []);
      assert.equal(saved.items[0].remainingQuantity, 0);
      await split.add(context, part(1700));
    }
    assert.equal(order.payment_status, "paid");
    assert.deepEqual(stock, ["commit"]);
  }
});

test("the terminal callback releases a fully paid checkout with distinct references even after the cashier leaves", async () => {
  const { context, order, parts, stock, loyalty, split, part, connection, dependencies, setArchived } = heldCheckout();
  await split.add(context, part(500, "Espèces"));
  const card = part(2000, "TPE Stripe");
  assert.equal((await split.add(context, card)).remainingCents, 2000);
  const terminal = parts[1];
  const notify = () => completeCashRegisterPrepaymentForTerminalKey({ connection, shopId: context.shopId,
    terminalKey: terminal.terminal_key, ...dependencies });
  assert.equal(await notify(), false);
  assert.equal(order.status, 0);
  Object.assign(terminal, { payment_status: "succeeded", terminal_payment_id: 46 });
  assert.equal(await notify(), true);
  assert.equal(order.status, 1);
  assert.equal(await notify(), false);
  assert.deepEqual(stock, ["commit"]);
  assert.deepEqual(loyalty, ["counter:split:12"]);
  assert.deepEqual(JSON.parse(order.payment_parts), [
    { paymentMethod: "Espèces", amountCents: 500 },
    { paymentMethod: "TPE Stripe", amountCents: 2000, terminalPaymentId: 46 },
  ]);
  const paid = await split.get(context);
  order.operator = 23;
  setArchived();
  assert.deepEqual(await split.get(context), paid);
  assert.deepEqual(await split.add(context, card), paid);
  await assert.rejects(split.get({ ...context, cashierId: 23 }), { code: "CASH_SPLIT_CASHIER" });
});

test("lists split and terminal checkouts only for the cashier and shop that own them", async () => {
  const { context, split, part } = heldCheckout();
  await split.add(context, part(500, "Espèces"));
  const list = await split.list(context);
  assert.deepEqual(list.map(({ id, orderNumber, remainingCents, kind }) => ({ id, orderNumber, remainingCents, kind })), [
    { id: 12, orderNumber: "POS-12", remainingCents: 2000, kind: "split" },
    { id: 13, orderNumber: "POS-13", remainingCents: 2500, kind: "terminal" },
  ]);
  assert.deepEqual(await split.list({ ...context, cashierId: 23 }), []);
  assert.deepEqual(await split.list({ ...context, shopId: 8 }), []);
});
