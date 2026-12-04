const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { withDeliveryDatabase } = require("./helpers/deliveryDatabase");
const { buildReceiptSms } = require("../src/services/receiptSms");
const { buildCashRegisterSettlementModule } = require("../src/modules/m_cashRegisterSettlements");

test("receipt links are scoped and the SMS queue falls back only after a certain rejection", {
  skip: !process.env.DELIVERY_TEST_DATABASE_URL,
}, async () => {
  await withDeliveryDatabase(async ({ pool, seedScenario, readRows }) => {
    await seedScenario({ legacy: true });
    const calls = [];
    let textBeeState = "rejected";
    const mockSend = provider => async (phone, message) => {
      calls.push({ provider, phone, message });
      return provider === "textbee" ? { state: textBeeState } : { state: "sent", id: "SM" + "1".repeat(32) };
    };
    const service = buildReceiptSms({
      connection: pool,
      config: () => ({ origin: "https://staging.example.test", secret: "test".repeat(12) }),
      providers: { available: () => true, textbee: { send: mockSend("textbee") }, twilio: { send: mockSend("twilio") } },
      readDetails: async (id, shop) => {
        assert.deepEqual([id, shop], [32, 7]);
        return [{ ordernumber: "FIXTURE-32", archiveDetailsId: 31, name: "Test", total: 12.50,
          phone: "PRIVATE_PHONE", remark: "PRIVATE_NOTE", token: "PRIVATE_TOKEN" }];
      },
    });
    const input = { archiveId: 32, shopId: 7, requestId: randomUUID(), phone: "06 12 34 56 78" };
    await assert.rejects(service.queue({ ...input, shopId: 8 }), { code: "RECEIPT_NOT_FOUND" });
    const [queued, replay] = await Promise.all([service.queue(input), service.queue(input)]);
    assert.deepEqual(queued, replay);
    await assert.rejects(service.queue({ ...input, phone: "+33687654321" }), { code: "RECEIPT_SMS_CONFLICT" });
    await Promise.all([service.run(), service.run()]);
    await service.run();
    assert.deepEqual(calls.map(call => call.provider), ["textbee", "twilio"]);
    assert.equal(calls[0].phone, "+33612345678");
    const token = new URL(calls[1].message.split(" : ")[1]).hash.slice(1);
    const shared = await service.open(token);
    assert.equal(shared.order.ordernumber, "FIXTURE-32");
    assert.equal(shared.details[0].name, "Test");
    assert.doesNotMatch(JSON.stringify(shared), /PRIVATE_/);
    await assert.rejects(service.open(token + "A"), { code: "RECEIPT_NOT_FOUND" });
    assert.equal((await service.status(input)).status, "sent");

    textBeeState = "uncertain";
    const next = { ...input, phone: "+33687654321", requestId: randomUUID() };
    await service.queue(next);
    await service.run();
    await service.run();
    assert.equal((await service.status(next)).status, "uncertain");
    assert.deepEqual(calls.map(call => call.provider), ["textbee", "twilio", "textbee"]);
    assert.equal((await readRows("SELECT id FROM receipt_sms")).length, 2);
    await pool.query("UPDATE receipt_sms SET expires_at = UTC_TIMESTAMP()");
    await assert.rejects(service.open(token), { code: "RECEIPT_NOT_FOUND" });
  });
});

test("a grouped receipt has its own SMS scope and shares every order without private fields", {
  skip: !process.env.DELIVERY_TEST_DATABASE_URL,
}, async () => {
  await withDeliveryDatabase(async ({ pool, seedScenario, readRows }) => {
    await seedScenario({ legacy: true });
    const settlement = await buildCashRegisterSettlementModule({ connection: pool }).insertSettlement({
      shopid: 7, service_point_id: null, table_reference: "Table 2", payment_method: "Mixte",
      subtotal_before_discount: 34, discount_type: "fixed", discount_value: 4, discount_amount: 4, total_amount: 30,
      stripe_terminal_payment_id: null, idempotency_key: randomUUID(), request_fingerprint: "a".repeat(64),
      created_by_user_id: 10, payment_parts: JSON.stringify([{ paymentMethod: "Espèces", amountCents: 1500 },
        { paymentMethod: "Carte", amountCents: 1500 }]),
    });
    const settlementId = Number(settlement.id);
    const [order] = await readRows("SELECT * FROM archives WHERE id = 32");
    await pool.query("UPDATE archives SET cash_register_settlement_id = ? WHERE id = 32", [settlementId]);
    const second = { ...order, cash_register_settlement_id: settlementId, ordernumber: "GROUP-SMS-02", token: "PRIVATE_VALUE" };
    delete second.id;
    await pool.query("INSERT INTO archives SET ?", [second]);

    const sentLinks = [];
    const service = buildReceiptSms({
      connection: pool,
      config: () => ({ origin: "https://staging.example.test", secret: "test".repeat(12) }),
      providers: { available: () => true, textbee: { send: async (_, message) => {
        sentLinks.push(message.split(" : ")[1]);
        return { state: "sent" };
      } } },
    });
    const input = { settlementId, shopId: 7, requestId: randomUUID(), phone: "+33612345678" };
    await assert.rejects(service.queue({ ...input, shopId: 8 }), { code: "RECEIPT_NOT_FOUND" });
    assert.deepEqual(await service.queue(input), await service.queue(input));
    await assert.rejects(service.status({ ...input, shopId: 8 }), { code: "RECEIPT_NOT_FOUND" });
    await service.run();
    assert.equal(sentLinks.length, 1);
    assert.equal((await service.status(input)).status, "sent");
    const payload = await service.open(new URL(sentLinks[0]).hash.slice(1));
    assert.equal(payload.settlement.totalAmount, 30);
    assert.equal(payload.settlement.discountAmount, 4);
    assert.deepEqual(payload.settlement.paymentParts.map(part => part.amountCents), [1500, 1500]);
    assert.deepEqual(payload.settlement.archivedOrders.map(row => row.ordernumber), [order.ordernumber, "GROUP-SMS-02"]);
    assert.doesNotMatch(JSON.stringify(payload), /PRIVATE_VALUE/);
    const [share] = await readRows("SELECT archive_id, settlement_id FROM receipt_sms");
    assert.equal(share.archive_id, null);
    assert.equal(Number(share.settlement_id), settlementId);
  });
});

test("standalone TPE receipts share only confirmed payments and masked card details", {
  skip: !process.env.DELIVERY_TEST_DATABASE_URL,
}, async () => {
  await withDeliveryDatabase(async ({ pool, seedScenario }) => {
    await seedScenario({ legacy: true });
    const seedPayment = async (provider, overrides = {}) => {
      const [result] = await pool.query("INSERT INTO stripe_terminal_payments SET ?", [{
        shopid: 7, provider, terminal_reader_id: 21, cashier_user_id: 10, payment_kind: "standalone",
        idempotency_key: randomUUID(), stripe_connected_account_id: "PRIVATE_ACCOUNT",
        status: "succeeded", amount_cents: 233, application_fee_amount: 0, currency: "eur", reader_label: "Comptoir",
        confirmed_at: "2026-12-03 14:36:00",
        card_receipt_details: JSON.stringify({
          brand: "visa", funding: "credit", last4: "4242", pan: "PRIVATE_PAN", authorizationCode: "PRIVATE_AUTH",
        }),
        ...overrides,
      }]);
      return result.insertId;
    };
    const stripe = await seedPayment("stripe");
    const mollie = await seedPayment("mollie", { card_receipt_details: null, mollie_payment_id: "PRIVATE_MOLLIE_ID" });
    const pending = await seedPayment("stripe", { status: "processing" });
    const attached = await seedPayment("stripe", { payment_kind: "order" });
    const sentLinks = [];
    const service = buildReceiptSms({
      connection: pool,
      config: () => ({ origin: "https://staging.example.test", secret: "test".repeat(12) }),
      providers: { available: () => true, textbee: { send: async (_, message) => {
        sentLinks.push(message.split(" : ")[1]);
        return { state: "sent" };
      } } },
    });
    const input = { terminalPaymentId: stripe, shopId: 7, requestId: randomUUID(), phone: "+33612345678" };
    await assert.rejects(service.queue({ ...input, shopId: 8 }), { code: "RECEIPT_NOT_FOUND" });
    for (const id of [pending, attached]) {
      await assert.rejects(service.queue({ ...input, terminalPaymentId: id }), { code: "RECEIPT_NOT_FOUND" });
    }
    assert.deepEqual(await service.queue(input), await service.queue(input));
    const other = { ...input, terminalPaymentId: mollie, requestId: randomUUID() };
    await service.queue(other);
    await service.run();
    assert.equal(sentLinks.length, 2);
    assert.equal((await service.status(input)).status, "sent");
    await assert.rejects(service.status({ ...input, shopId: 8 }), { code: "RECEIPT_NOT_FOUND" });
    const tokens = sentLinks.map(url => new URL(url).hash.slice(1));
    const receipts = await Promise.all(tokens.map(token => service.open(token)));
    const card = receipts.find(receipt => receipt.terminalPayment.id === stripe).terminalPayment;
    assert.equal(card.amountCents, 233);
    assert.equal(card.readerLabel, "Comptoir");
    assert.deepEqual(card.cardTicket, { brand: "visa", last4: "4242", funding: "credit" });
    assert.deepEqual(receipts.find(receipt => receipt.terminalPayment.id === mollie).terminalPayment.cardTicket, {});
    assert.doesNotMatch(JSON.stringify(receipts), /PRIVATE_/);
  });
});
