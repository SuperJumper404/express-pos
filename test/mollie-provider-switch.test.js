const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { encryptCredentials } = require("../src/services/mollieOAuth");
const { buildMollieApi } = require("../src/services/mollieApi");
const { getActivePaymentProvider, ensurePaymentProvider, buildProviderSwitcher } = require("../src/modules/m_paymentProvider");

test("only the configured staging shop uses bank QR methods independently of terminals", async (t) => {
  const { getMollieBankMethods, ensureQrPaymentProvider } = require("../src/modules/m_paymentProvider");
  t.mock.method(require("../src/services/mollieOAuth"), "readMollieConfig", () => ({ checkoutConfigured: true }));
  const names = ["APP_ENV", "MOLLIE_QR_BANK_SHOP", "MOLLIE_QR_BANK_ORGANIZATION"];
  const old = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, i) => { if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i]; }));
  process.env.APP_ENV = "staging";
  process.env.MOLLIE_QR_BANK_SHOP = "7";
  process.env.MOLLIE_QR_BANK_ORGANIZATION = "org_expected";
  let organization = "org_expected";
  let qrProvider = null;
  const db = { execute: async (sql) => [[sql.includes("mollie_connections")
    ? { organization_id: organization, profile_id: "pfl_current" } : {
      active_payment_provider: "stripe", qr_payment_provider: qrProvider,
    }]] };
  assert.deepEqual(await getMollieBankMethods(7, db), ["bancontact", "paybybank"]);
  await ensureQrPaymentProvider(7, "mollie", db);
  await assert.rejects(() => ensureQrPaymentProvider(7, "stripe", db), { code: "PAYMENT_PROVIDER_CHANGED" });
  await ensurePaymentProvider(7, "stripe", db);
  qrProvider = "stripe";
  assert.deepEqual(await getMollieBankMethods(7, db), []);
  await ensureQrPaymentProvider(7, "stripe", db);
  await assert.rejects(() => ensureQrPaymentProvider(7, "mollie", db), { code: "PAYMENT_PROVIDER_CHANGED" });
  qrProvider = null;
  assert.deepEqual(await getMollieBankMethods(8, db), []);
  organization = "org_other";
  assert.deepEqual(await getMollieBankMethods(7, db), []);
  process.env.APP_ENV = "production";
  organization = "org_expected";
  assert.deepEqual(await getMollieBankMethods(7, db), []);
});

test("existing shops use Stripe unless an explicit provider is selected", async () => {
  let current;
  const db = { execute: async (_sql, params) => {
    assert.deepEqual(params, [7]);
    return [[{ active_payment_provider: current }]];
  } };
  assert.equal(await getActivePaymentProvider(7, db), "stripe");
  await ensurePaymentProvider(7, "stripe", db);
  current = "mollie";
  await ensurePaymentProvider(7, "mollie", db);
  await assert.rejects(() => ensurePaymentProvider(7, "stripe", db), { code: "PAYMENT_PROVIDER_CHANGED" });
});

test("an activation with unavailable target terminals leaves the previous provider running", async () => {
  const saved = [];
  let coverage = false;
  const switchProvider = buildProviderSwitcher({
    load: async () => ({ activeProvider: "stripe", mollie: { organizationId: "org_t", profileId: "pfl_a" } }),
    checkMollie: async () => {},
    apply: async (change) => {
      if (!coverage) return false;
      saved.push(change.provider);
      return true;
    },
  });
  await assert.rejects(() => switchProvider(7, "mollie"), { code: "PAYMENT_TERMINALS_NOT_READY" });
  assert.deepEqual(saved, []);
  assert.equal(await switchProvider(7, "stripe"), "stripe");
  coverage = true;
  assert.equal(await switchProvider(7, "mollie"), "mollie");
  assert.deepEqual(saved, ["mollie"]);
});

test("the QR channel can switch independently of the provider selected for terminals", async () => {
  const changes = [];
  const switchProvider = buildProviderSwitcher({
    load: async () => ({ activeProvider: "mollie", qrProvider: "stripe", mollie: { profileId: "pfl_qr" } }),
    checkMollie: async (_shopId, _connection, channel) => assert.equal(channel, "qr"),
    apply: async ({ provider, channel }) => { changes.push({ provider, channel }); return true; },
  });
  assert.equal(await switchProvider(7, "mollie", "qr"), "mollie");
  assert.deepEqual(changes, [{ provider: "mollie", channel: "qr" }]);
  await assert.rejects(() => switchProvider(7, "stripe", "unknown"), { code: "PAYMENT_CHANNEL_INVALID" });
});

test("an existing shop keeps its QR provider when its terminals switch", async (t) => {
  const pool = require("../src/config/dbPool");
  const shop = { active_payment_provider: "stripe", qr_payment_provider: null, stripe_account_id: "acct_test" };
  let terminalChecks = 0;
  const execute = async (sql, params) => {
    if (sql.includes("SELECT active_payment_provider")) return [[{ ...shop }]];
    if (sql.includes("FROM mollie_connections")) return [[{ organization_id: "org_test", profile_id: "pfl_test" }]];
    if (sql.includes("FROM stripe_terminal_readers")) {
      terminalChecks++;
      return [[]];
    }
    if (sql.includes("COALESCE(qr_payment_provider")) {
      shop.qr_payment_provider ??= params[0];
      shop.active_payment_provider = params[1];
    } else {
      assert.match(sql, /UPDATE shop SET qr_payment_provider =/);
      shop.qr_payment_provider = params[0];
    }
    return [{ affectedRows: 1 }];
  };
  t.mock.method(pool, "execute", execute);
  t.mock.method(pool, "getConnection", async () => ({ execute,
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} }));
  const switchProvider = buildProviderSwitcher({ checkMollie: async () => {}, checkStripe: async () => {} });
  await switchProvider(7, "mollie", "terminal");
  assert.equal(shop.active_payment_provider, "mollie");
  assert.equal(shop.qr_payment_provider, "stripe");
  await switchProvider(7, "mollie", "qr");
  assert.equal(terminalChecks, 1, "only a terminal switch checks the reader assignments");
  assert.equal(shop.qr_payment_provider, "mollie");
  await switchProvider(7, "stripe", "terminal");
  assert.equal(shop.active_payment_provider, "stripe");
  assert.equal(shop.qr_payment_provider, "mollie");
});

test("refreshes a shop's OAuth token under lock and sends testmode only for its request", async () => {
  const config = { encryptionKey: createHash("sha256").update("test").digest(), clientId: "app_demo", clientSecret: "fixture", testMode: true };
  const now = 900000;
  let row = {
    organization_id: "org_t",
    profile_id: "pfl_a",
    encrypted_tokens: encryptCredentials(config, { accessToken: "old", refreshToken: "refresh", expiresAt: now - 1 }, 7, "org_t"),
  };
  let locks = 0;
  const fakeDb = { execute: async (sql, params) => {
    if (/SELECT/.test(sql)) {
      if (/FOR UPDATE/.test(sql)) locks++;
      assert.deepEqual(params, [7]);
      return [[{ ...row }]];
    }
    assert.match(sql, /UPDATE mollie_connections/);
    assert.deepEqual(params.slice(1), [7, "org_t"]);
    row.encrypted_tokens = params[0];
    return [{ affectedRows: 1 }];
  } };
  const calls = [];
  const api = buildMollieApi({
    db: fakeDb,
    transaction: async (work) => work(fakeDb),
    getConfig: () => config,
    now: () => now,
    fetcher: async (url, options) => {
      calls.push({ url: String(url), options });
      return { ok: true, json: async () => String(url).endsWith("/tokens")
        ? { access_token: "new", refresh_token: "rotated", expires_in: 3600 }
        : { id: "tr_q" } };
    },
  });
  assert.deepEqual(await api.getMollieConnection(7), { organizationId: "org_t", profileId: "pfl_a", testMode: true });
  assert.equal(locks, 0);
  const payment = await api.requestMollie(7, "/v2/payments", { method: "POST", body: { profileId: "pfl_a" }, testMode: true, idempotencyKey: "stable" });
  assert.equal(payment.id, "tr_q");
  assert.equal(locks, 1);
  assert.equal(calls[0].options.body.get("refresh_token"), "refresh");
  assert.equal(calls[1].options.headers.Authorization, "Bearer new");
  assert.equal(calls[1].options.headers["Idempotency-Key"], "stable");
  assert.deepEqual(JSON.parse(calls[1].options.body), { profileId: "pfl_a", testmode: true });
  await api.requestMollie(7, "/v2/payments/tr_q", { testMode: true });
  assert.match(calls[2].url, /testmode=true$/);
  assert.equal(locks, 1);
  await assert.rejects(() => api.requestMollie(7, "https://not-mollie.example/v2/payments"), /Mollie API path/);
});

test("activates Mollie only with a verified profile, card payments and all required grants", async () => {
  const { buildPaymentProviderController } = require("../src/controllers/c_paymentProvider");
  const grantIds = ["payments.read", "payments.write", "sessions.read", "sessions.write",
    "terminals.read", "terminals.write", "refunds.read", "refunds.write"];
  let haveRefunds = false;
  let payoutsReady = false;
  let qrProvider = "stripe";
  const changes = [];
  const requests = [];
  const controller = buildPaymentProviderController({
    getSettings: async () => ({
      activeProvider: "stripe",
      qrProvider,
      stripe: { accountId: "acct_demo", ready: true },
      mollie: { organizationId: "org_demo", profileId: "pfl_demo" },
    }),
    getMollieConfig: () => ({ checkoutConfigured: true, testMode: false }),
    mollie: async (shopId, path, options) => {
      assert.equal(shopId, 7);
      assert.equal(options.organizationId, "org_demo");
      requests.push(path);
      if (path === "/v2/permissions") {
        return { _embedded: { permissions: grantIds.map((id) => ({
          id, granted: id !== "refunds.write" || haveRefunds,
        })) } };
      }
      if (path === "/v2/profiles/pfl_demo") return { id: "pfl_demo", status: "verified" };
      if (path === "/v2/methods") {
        assert.equal(options.query.profileId, "pfl_demo");
        return { _embedded: { methods: [{ id: "creditcard" }] } };
      }
      if (path === "/v2/onboarding/me") return { canReceivePayments: true, canReceiveSettlements: payoutsReady };
      assert.fail(path);
    },
    apply: async ({ provider, channel, testMode }) => {
      changes.push({ provider, channel, testMode });
      qrProvider = provider;
      return true;
    },
  });
  const activate = () => controller.change({ shopid: 7, body: { provider: "mollie", channel: "qr" } }, {
    status(status) { return { json: (value) => ({ status, value }) }; },
  });
  const missingGrant = await activate();
  assert.equal(missingGrant.status, 409);
  assert.equal(missingGrant.value.data.code, "MOLLIE_REAUTHORIZE");
  haveRefunds = true;
  const missingPayouts = await activate();
  assert.equal(missingPayouts.value.data.code, "MOLLIE_PROFILE_NOT_READY");
  assert.deepEqual(changes, []);
  payoutsReady = true;
  const activated = (await activate()).value.data;
  assert.equal(activated.activeProvider, "stripe");
  assert.equal(activated.qrProvider, "mollie");
  assert.deepEqual(changes, [{ provider: "mollie", channel: "qr", testMode: false }]);
  assert.equal(requests.length, 12);
});

test("lists profiles available in test mode when the default Mollie list is empty", async () => {
  const { buildPaymentProviderController } = require("../src/controllers/c_paymentProvider");
  const configuration = { checkoutConfigured: true, testMode: true };
  const profile = { id: "pfl_test", name: "Profil de test", status: "unverified" };
  const calls = [];
  const controller = buildPaymentProviderController({
    getSettings: async () => ({ mollie: { organizationId: "org_demo" } }),
    getMollieConfig: () => configuration,
    mollie: async (shopId, path, options) => {
      assert.equal(shopId, 7);
      assert.equal(path, "/v2/profiles");
      assert.equal(options.organizationId, "org_demo");
      calls.push(Boolean(options.testMode));
      return { _embedded: { profiles: options.testMode ? [profile] : [] } };
    },
  });
  const response = { status: status => ({ json: value => ({ status, value }) }) };
  assert.deepEqual((await controller.profiles({ shopid: 7 }, response)).value.data, [profile]);
  assert.deepEqual(calls, [false, true]);
  configuration.testMode = false;
  calls.length = 0;
  assert.deepEqual((await controller.profiles({ shopid: 7 }, response)).value.data, []);
  assert.deepEqual(calls, [false]);
});

test("verifies a test-only Mollie profile against the original merchant before saving it", async () => {
  const { buildPaymentProviderController } = require("../src/controllers/c_paymentProvider");
  const attempts = [];
  const saves = [];
  const controller = buildPaymentProviderController({
    getSettings: async () => ({ mollie: { organizationId: "org_demo" } }),
    getMollieConfig: () => ({ testMode: true }),
    mollie: async (shopId, path, options) => {
      assert.equal(path, "/v2/profiles/pfl_test");
      assert.equal(options.organizationId, "org_demo");
      attempts.push(Boolean(options.testMode));
      if (!options.testMode) throw Object.assign(new Error("Unknown profile"), { providerStatus: 404 });
      return { id: "pfl_test", status: "unverified" };
    },
    saveProfile: async value => saves.push(value),
  });
  const response = { status: status => ({ json: value => ({ status, value }) }) };
  const result = await controller.changeProfile({ shopid: 7, body: { profileId: "pfl_test" } }, response);
  assert.equal(result.status, 200);
  assert.deepEqual(attempts, [false, true]);
  assert.deepEqual(saves, [{ shopId: 7, profileId: "pfl_test", organizationId: "org_demo" }]);
});
