const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildReceiptSmsProviders } = require("../src/services/receiptSmsProviders");

const config = {
  apiKey: "test-key", deviceId: "a".repeat(24),
  accountSid: "AC" + "1".repeat(32), authToken: "test-token", from: "+33123456789",
};

test("TextBee availability is checked before a send and a lost POST stays ambiguous", async () => {
  const calls = [];
  const providers = buildReceiptSmsProviders({ config: () => config, request: async (url, init) => {
    calls.push([url.pathname, init.method]);
    if (init.method === "GET") return { status: 200, body: { data: { enabled: true, lastHeartbeat: new Date().toISOString() } } };
    throw new Error("Response lost");
  } });
  assert.deepEqual(await providers.textbee.send("+33612345678", "Ticket"), { state: "uncertain" });
  assert.equal(calls.length, 2);
});

test("TextBee status distinguishes unavailable SIM from an ambiguous delivery", async () => {
  let message = { status: "failed", errorCode: "SIM_SLOT_EMPTY" };
  const providers = buildReceiptSmsProviders({ config: () => config, request: async () => ({
    status: 200, body: { data: { messages: [message] } },
  }) });
  assert.equal(await providers.textbee.status("a".repeat(24)), "rejected");
  message = { status: "delivery_failed" };
  assert.equal(await providers.textbee.status("a".repeat(24)), "uncertain");
});
