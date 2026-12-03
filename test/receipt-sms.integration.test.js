const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { withDeliveryDatabase } = require("./helpers/deliveryDatabase");
const { buildReceiptSms } = require("../src/services/receiptSms");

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
