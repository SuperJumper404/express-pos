const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildSmsTransport } = require('../src/services/customerSms');
const { normalizeCustomerDestination } = require('../src/helpers/customerIdentity');

test('SMS numbers use the existing international phone normalizer', () => {
  assert.equal(normalizeCustomerDestination({ channel: 'sms', value: '06 12 34 56 78', countryCode: 'FR' }), '+33612345678');
  assert.throws(() => normalizeCustomerDestination({ channel: 'sms', value: '123' }));
});
test('development SMS is explicit and cannot run in production', async () => {
  const transport = buildSmsTransport({ getConfig: () => ({ mode: 'development', nodeEnv: 'local' }) });
  assert.equal(transport.available(), true);
  assert.deepEqual(await transport.send({ destination: '+33612345678', code: '123456' }), { accepted: true, development: true });
  const production = buildSmsTransport({ getConfig: () => ({ mode: 'development', nodeEnv: 'production' }) });
  assert.equal(production.available(), false);
  await assert.rejects(production.send({ destination: '+33612345678', code: '123456' }));
});
test('Twilio requires complete credentials and validates provider acceptance', async () => {
  const config = { mode: 'twilio', accountSid: 'AC' + 'a'.repeat(32), authToken: 'fixture', from: '+33123456789' };
  let sent;
  const transport = buildSmsTransport({ getConfig: () => config, request: async input => { sent = input; return { statusCode: 201, body: { sid: 'SM' + 'b'.repeat(32), status: 'queued' } }; } });
  assert.equal(transport.available(), true);
  assert.equal((await transport.send({ destination: '+33612345678', code: '123456' })).accepted, true);
  assert.equal(sent.hostname, 'api.twilio.com');
  assert.equal(new URLSearchParams(sent.body).get('To'), '+33612345678');
  assert.match(new URLSearchParams(sent.body).get('Body'), /123456/);
  const failing = buildSmsTransport({ getConfig: () => config, request: async () => ({ statusCode: 400, body: { message: 'sensitive' } }) });
  await assert.rejects(failing.send({ destination: '+33612345678', code: '123456' }), error => error.code === 'CUSTOMER_CODE_UNAVAILABLE' && !error.message.includes('sensitive'));
});

test('verification codes use the configured gateway with fallback only after a definite rejection', async () => {
  const calls = [];
  let state = 'pending';
  const gateway = {
    available: () => true,
    textbee: { async send(destination, message) { calls.push(['textbee', destination, message]); return { state, id: 'batch' }; } },
    twilio: { async send(destination, message) { calls.push(['twilio', destination, message]); return { state: 'pending', id: 'fallback' }; } },
  };
  const sms = buildSmsTransport({ getConfig: () => ({ mode: 'gateway' }), gateway });
  const request = { destination: '+33612345678', code: '123456' };
  assert.equal(sms.available(), true);
  assert.deepEqual(await sms.send(request), { accepted: true, providerMessageId: 'batch' });
  assert.deepEqual(calls.map(call => call[0]), ['textbee']);
  assert.match(calls[0][2], /123456/);
  state = 'rejected';
  assert.equal((await sms.send(request)).providerMessageId, 'fallback');
  assert.deepEqual(calls.slice(1).map(call => call[0]), ['textbee', 'twilio']);
  state = 'uncertain';
  await assert.rejects(sms.send(request), { code: 'CUSTOMER_CODE_TIMEOUT' });
  assert.deepEqual(calls.slice(3).map(call => call[0]), ['textbee']);
});
