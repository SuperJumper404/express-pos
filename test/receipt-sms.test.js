const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildReceiptSmsProviders } = require("../src/services/receiptSmsProviders");

const config = {
  apiKey: "test-key",
  accountSid: "AC" + "1".repeat(32), authToken: "test-token", from: "+33123456789",
};
const now = Date.parse("2026-12-03T18:00:00Z");
const device = (letter, minutes, fields = {}) => ({
  _id: letter.repeat(24), enabled: true, heartbeatIntervalMinutes: 5,
  lastHeartbeat: new Date(now - minutes * 60000).toISOString(), ...fields,
});
const list = (...devices) => ({ status: 200, body: { data: devices } });
const accepted = { status: 200, body: { data: { success: true, smsBatchId: "b".repeat(24) } } };

test("TextBee uses its configured host and chooses the device with the freshest heartbeat", async () => {
  const calls = [];
  const providers = buildReceiptSmsProviders({
    config: () => ({ apiKey: config.apiKey, textBeeBaseUrl: "https://sms.smarteat.fr/" }), now: () => now,
    request: async (url, init) => {
      calls.push(url.href);
      if (init.method === "GET") return list(
        device("a", 16, { isDefault: true }), device("b", 0, { enabled: false }),
        device("d", 0, { apiKeyRevoked: true }), device("e", 4), device("f", 1),
      );
      assert.equal(JSON.parse(init.body).deviceId, "f".repeat(24));
      return accepted;
    },
  });
  assert.equal(providers.available(), true);
  assert.deepEqual(await providers.textbee.send("+33612345678", "Ticket"), {
    state: "pending", id: "b".repeat(24), deviceId: "f".repeat(24),
  });
  assert.deepEqual(calls, [
    "https://sms.smarteat.fr/api/v1/gateway/devices",
    "https://sms.smarteat.fr/api/v1/gateway/send-sms",
  ]);
});

test("TextBee yields to Twilio without an SMS POST if every device is unavailable", async () => {
  const providers = buildReceiptSmsProviders({ config: () => config, now: () => now, request: async (_, init) => {
    assert.equal(init.method, "GET");
    return list(device("a", 12), device("b", 0, { enabled: false }));
  } });
  assert.deepEqual(await providers.textbee.send("+33612345678", "Ticket"), { state: "rejected" });
});

test("a device removed after discovery can be replaced when TextBee confirms there was no send", async () => {
  const attempts = [];
  const providers = buildReceiptSmsProviders({ config: () => config, now: () => now, request: async (_, init) => {
    if (init.method === "GET") return list(device("a", 0), device("c", 1));
    const { deviceId } = JSON.parse(init.body);
    attempts.push(deviceId);
    return deviceId === "a".repeat(24) ? { status: 404, body: { error: "Device not found." } } : accepted;
  } });
  assert.equal((await providers.textbee.send("+33612345678", "Ticket")).deviceId, "c".repeat(24));
  assert.deepEqual(attempts, ["a".repeat(24), "c".repeat(24)]);
});

test("TextBee availability is checked before a send and a lost POST stays ambiguous", async () => {
  const calls = [];
  const providers = buildReceiptSmsProviders({ config: () => config, now: () => now, request: async (url, init) => {
    calls.push([url.pathname, init.method]);
    if (init.method === "GET") return list(device("a", 0), device("c", 1));
    throw new Error("Response lost");
  } });
  assert.deepEqual(await providers.textbee.send("+33612345678", "Ticket"), { state: "uncertain" });
  assert.equal(calls.length, 2);
});

test("TextBee status distinguishes unavailable SIM from an ambiguous delivery", async () => {
  let message = { status: "failed", errorCode: "SIM_SLOT_EMPTY" };
  const providers = buildReceiptSmsProviders({
    config: () => ({ ...config, textBeeBaseUrl: "https://sms.smarteat.fr" }),
    request: async (url) => {
      assert.equal(url.origin, "https://sms.smarteat.fr");
      assert.match(url.pathname, /^\/api\/v1\/gateway\/devices\/[a-f0-9]+\/sms-batch\/[a-f0-9]+$/);
      return { status: 200, body: { data: { messages: [message] } } };
    },
  });
  assert.equal(await providers.textbee.status("a".repeat(24), "c".repeat(24)), "rejected");
  message = { status: "delivery_failed" };
  assert.equal(await providers.textbee.status("a".repeat(24), "c".repeat(24)), "uncertain");
});
