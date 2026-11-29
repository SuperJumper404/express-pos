const assert = require("node:assert/strict");
const { createDecipheriv } = require("node:crypto");
const { test } = require("node:test");
const { readMollieConfig, exchangeAuthorizationCode, stateHash } = require("../src/services/mollieOAuth");
const { buildMollieController } = require("../src/controllers/c_mollie");
const DomainError = require("../src/helpers/domainError");

const env = {
  MOLLIE_CLIENT_ID: "app_demo",
  MOLLIE_CLIENT_SECRET: "fake-secret",
  MOLLIE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 42).toString("base64"),
  MOLLIE_OAUTH_REDIRECT_URI: "https://api.example.test/baseurl/api/v1/mollie/oauth/callback",
  MOLLIE_CONNECT_RETURN_URL: "https://pos.example.test/settings",
};
const config = readMollieConfig(env);

function response() {
  return {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    redirect(code, url) { this.statusCode = code; this.location = new URL(url); return this; },
  };
}

test("uses the registered callback and exchanges the code through the Mollie API", async () => {
  assert.equal(readMollieConfig({}), null);
  assert.equal(readMollieConfig({ ...env, MOLLIE_TOKEN_ENCRYPTION_KEY: "invalid" }), null);
  assert.equal(readMollieConfig({ ...env, MOLLIE_OAUTH_REDIRECT_URI: "https://api.example.test/api/mollie" }), null);

  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => url.endsWith("/tokens")
      ? { access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 }
      : { id: "org_123456", name: "Restaurant pilote" } };
  };
  const entity = await exchangeAuthorizationCode(config, "auth-code", request);
  assert.equal(entity.organizationId, "org_123456");
  assert.equal(calls[0].url, "https://api.mollie.com/oauth2/tokens");
  assert.equal(calls[0].options.body.get("grant_type"), "authorization_code");
  assert.equal(calls[0].options.body.get("code"), "auth-code");
  assert.equal(calls[0].options.body.get("redirect_uri"), env.MOLLIE_OAUTH_REDIRECT_URI);
  assert.equal(calls[0].options.headers.Authorization,
    `Basic ${Buffer.from("app_demo:fake-secret").toString("base64")}`);
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[1].url, "https://api.mollie.com/v2/organizations/me");
  assert.equal(calls[1].options.headers.Authorization, "Bearer fake-access");
});

test("a callback is single-use and requires the initiating shop administrator to confirm", async () => {
  let attempt;
  let exchanges = 0;
  let pending;
  let linked;
  const controller = buildMollieController({
    getConfig: () => config,
    exchange: async () => {
      exchanges += 1;
      return { organizationId: "org_123456", organizationName: "Restaurant pilote",
        credentials: { accessToken: "fake-access", refreshToken: "fake-refresh", expiresAt: 123 } };
    },
    repository: {
      async beginAttempt(data) { attempt = data; },
      async claimAttempt(hash) {
        if (hash !== attempt.stateHash || attempt.claimed) return null;
        attempt.claimed = true;
        return attempt.shopId;
      },
      async stageConnection(data) { pending = data; return true; },
      async confirmConnection({ shopId, staffId, pendingId }) {
        if (shopId !== attempt.shopId || staffId !== attempt.staffId || pendingId !== pending?.stateHash) return "expired";
        linked = pending.organizationId;
        pending = null;
        return "connected";
      },
    },
  });
  const admin = { shopid: 5, id: 9 };
  const start = response();
  await controller.authorize(admin, start);
  const url = new URL(start.body.data.url);
  const state = url.searchParams.get("state");
  assert.equal(url.origin, "https://my.mollie.com");
  assert.equal(url.searchParams.get("redirect_uri"), env.MOLLIE_OAUTH_REDIRECT_URI);
  assert.match(url.searchParams.get("scope"), /terminals\.write/);
  assert.equal(attempt.stateHash, stateHash(state));
  assert.notEqual(attempt.stateHash, state);

  const invalid = response();
  await controller.callback({ query: { state: "A".repeat(43), code: "other" } }, invalid);
  assert.equal(invalid.location.searchParams.get("mollie"), "expired");
  assert.equal(exchanges, 0);

  const callback = response();
  await controller.callback({ query: { state, code: "fake-code" } }, callback);
  assert.equal(callback.location.href, `${env.MOLLIE_CONNECT_RETURN_URL}?mollie=confirm`);
  assert.equal(exchanges, 1);
  assert.equal(linked, undefined);
  assert.equal(pending.shopId, 5);
  assert.doesNotMatch(pending.encryptedTokens, /fake-access|fake-refresh/);
  const [version, iv, tag, ciphertext] = pending.encryptedTokens.split(".");
  assert.equal(version, "v1");
  const decipher = createDecipheriv("aes-256-gcm", config.encryptionKey, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(JSON.stringify(["mollie-oauth-v1", "5", "org_123456"])));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]);
  assert.equal(JSON.parse(decrypted).refreshToken, "fake-refresh");

  const replay = response();
  await controller.callback({ query: { state, code: "fake-code" } }, replay);
  assert.equal(replay.location.searchParams.get("mollie"), "expired");
  assert.equal(exchanges, 1);

  const body = { pendingId: pending.stateHash };
  for (const requester of [{ shopid: 6, id: 9 }, { shopid: 5, id: 10 }]) {
    const rejected = response();
    await controller.confirm({ ...requester, body }, rejected);
    assert.equal(rejected.statusCode, 409);
    assert.equal(linked, undefined);
  }
  const confirmed = response();
  await controller.confirm({ ...admin, body }, confirmed);
  assert.equal(confirmed.statusCode, 200);
  assert.equal(linked, "org_123456");
});

test("creates a Mollie Client Link with the merchant's details and protects the redirect", async () => {
  const { createClientLink, clientLinkAuthorizeUrl, clientLinkDetails } = require("../src/services/mollieOAuth");
  const onboardingConfig = readMollieConfig({ ...env, MOLLIE_CLIENT_LINKS_TOKEN: "fixture-partner-token" });
  const form = { name: " Café Démo ", givenName: "Lou", familyName: "Martin", email: "lou@example.test" };
  const details = clientLinkDetails(form);
  assert.equal(clientLinkDetails({ ...form, email: "bad-email" }), null);
  const requests = [];
  const request = async (endpoint, options) => {
    requests.push({ endpoint, options });
    return { ok: true, json: async () => ({
      id: "csr_ayCz46QLwCbxpTaSYQQZH",
      _links: { clientLink: { href: "https://my.mollie.com/dashboard/client-link/csr_ayCz46QLwCbxpTaSYQQZH" } },
    }) };
  };
  const first = await createClientLink(onboardingConfig, 5, details, request);
  await createClientLink(onboardingConfig, 5, details, request);
  assert.equal(first, "csr_ayCz46QLwCbxpTaSYQQZH");
  assert.equal(requests[0].endpoint, "https://api.mollie.com/v2/client-links");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers.Authorization, "Bearer fixture-partner-token");
  assert.equal(requests[0].options.headers["Idempotency-Key"], requests[1].options.headers["Idempotency-Key"]);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    name: "Café Démo",
    owner: { email: "lou@example.test", givenName: "Lou", familyName: "Martin", locale: "fr_FR" },
    address: { country: "FR" },
  });
  const redirect = new URL(clientLinkAuthorizeUrl(onboardingConfig, "state-to-return", first));
  assert.equal(redirect.pathname, "/dashboard/client-link/csr_ayCz46QLwCbxpTaSYQQZH");
  assert.equal(redirect.searchParams.get("state"), "state-to-return");
  assert.equal(redirect.searchParams.get("redirect_uri"), env.MOLLIE_OAUTH_REDIRECT_URI);
  await assert.rejects(() => createClientLink(onboardingConfig, 5, details, async () => ({
    ok: true, json: async () => ({
      id: "csr_ayCz46QLwCbxpTaSYQQZH",
      _links: { clientLink: { href: "https://redirect.example.test/dashboard/client-link/csr_ayCz46QLwCbxpTaSYQQZH" } },
    }),
  })), /Invalid Mollie client link/);
});

test("creates or resumes hosted onboarding without replacing an associated merchant", async () => {
  const onboardingConfig = readMollieConfig({ ...env, MOLLIE_CLIENT_LINKS_TOKEN: "fixture-partner-token" });
  const admin = { shopid: 5, id: 9 };
  let condition = "details";
  let calls = 0;
  let stateHashSeen;
  const repository = {
    getStatus: async () => ({ connection: null, pending: null, onboardingStarted: true }),
    async beginOnboarding({ shopId, staffId, stateHash: hash }, create) {
      assert.equal(shopId, admin.shopid);
      assert.equal(staffId, admin.id);
      stateHashSeen = hash;
      if (condition === "connected") throw new DomainError(409, "CONNECTED", "Compte déjà associé.");
      if (condition === "pending") throw new DomainError(409, "PENDING", "Compte en attente.");
      if (condition === "resume") return "cl_Merchant1";
      if (!create) throw new DomainError(422, "DETAILS", "Renseignez les coordonnées.");
      return create();
    },
  };
  const controller = buildMollieController({
    getConfig: () => onboardingConfig,
    repository,
    createLink: async (_config, shopId, details) => {
      assert.equal(shopId, 5);
      assert.equal(details.name, "Restaurant Démo");
      calls += 1;
      return "cl_Merchant1";
    },
  });
  const status = response();
  await controller.status(admin, status);
  assert.equal(status.body.data.accountCreationAvailable, true);
  assert.equal(status.body.data.onboardingStarted, true);

  const unconfigured = buildMollieController({ getConfig: () => config, repository });
  const unavailableLink = response();
  await unconfigured.onboardingLink(admin, unavailableLink);
  assert.equal(unavailableLink.statusCode, 503);

  const incomplete = response();
  await controller.onboardingLink({ ...admin, body: {} }, incomplete);
  assert.equal(incomplete.statusCode, 422);

  const body = { name: "Restaurant Démo", givenName: "Lou", familyName: "Martin", email: "lou@example.test" };
  const created = response();
  await controller.onboardingLink({ ...admin, body }, created);
  assert.equal(created.statusCode, 200);
  const createdUrl = new URL(created.body.data.url);
  assert.equal(stateHash(createdUrl.searchParams.get("state")), stateHashSeen);

  condition = "resume";
  const resumed = response();
  await controller.onboardingLink({ ...admin, body: {} }, resumed);
  assert.equal(resumed.statusCode, 200);
  const resumedUrl = new URL(resumed.body.data.url);
  assert.equal(resumedUrl.pathname, createdUrl.pathname);
  assert.notEqual(resumedUrl.searchParams.get("state"), createdUrl.searchParams.get("state"));
  assert.equal(calls, 1);

  for (const conflict of ["connected", "pending"]) {
    condition = conflict;
    const rejected = response();
    await controller.onboardingLink({ ...admin, body }, rejected);
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.body.data, null);
  }
  assert.equal(calls, 1);
});

test("repository keeps the invitation expiry on resume and rolls back a blocked signup", async (t) => {
  const pool = require("../src/config/dbPool");
  const { beginOnboarding } = require("../src/modules/m_mollie");
  const input = { shopId: 5, staffId: 9, stateHash: "a".repeat(64) };
  let attempt = { active_client_link: null, pending_confirmation: 0 };
  let connection;
  const writes = [];
  let commits = 0;
  let rollbacks = 0;
  let creates = 0;
  t.mock.method(pool, "getConnection", async () => ({
    async beginTransaction() {},
    async commit() { commits += 1; },
    async rollback() { rollbacks += 1; },
    release() {},
    async execute(sql, params) {
      if (sql.includes("INSERT INTO mollie_oauth_attempts")) return [];
      if (sql.includes("AS active_client_link")) return [[attempt]];
      if (sql.includes("FROM mollie_connections")) return [[connection]];
      if (sql.includes("UPDATE mollie_oauth_attempts")) {
        writes.push(params);
        return [];
      }
      throw new Error("Unexpected query");
    },
  }));

  const create = async () => {
    creates += 1;
    return "cl_Merchant1";
  };
  assert.equal(await beginOnboarding(input, create), "cl_Merchant1");
  assert.deepEqual(writes[0], [9, input.stateHash, "cl_Merchant1", false, 5]);

  attempt = { active_client_link: "cl_Merchant1", pending_confirmation: 0 };
  assert.equal(await beginOnboarding(input, null), "cl_Merchant1");
  assert.deepEqual(writes[1], [9, input.stateHash, "cl_Merchant1", true, 5]);

  connection = { shopid: 5 };
  await assert.rejects(() => beginOnboarding(input, create), { code: "MOLLIE_ALREADY_CONNECTED" });
  assert.equal(writes.length, 2);
  assert.equal(creates, 1);
  assert.equal(commits, 2);
  assert.equal(rollbacks, 1);
});
