const { createCipheriv, createHash, createHmac, randomBytes } = require("node:crypto");
const prefix = require("../config/prefix");

const baseScopes = [
  "organizations.read", "onboarding.read", "profiles.read",
  "payments.read", "payments.write", "terminals.read", "terminals.write",
];
const paymentScopes = ["sessions.read", "sessions.write", "refunds.read", "refunds.write"];

function httpsUrl(value, pathname) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.pathname === pathname && !url.username && !url.password &&
        !url.search && !url.hash) return url.href;
  } catch (_) { /* Missing or invalid environment configuration. */ }
  return null;
}

function readMollieConfig(env = process.env) {
  const clientId = env.MOLLIE_CLIENT_ID || "";
  const clientSecret = env.MOLLIE_CLIENT_SECRET;
  const redirectUri = httpsUrl(env.MOLLIE_OAUTH_REDIRECT_URI, `${prefix}/mollie/oauth/callback`);
  const returnUrl = httpsUrl(env.MOLLIE_CONNECT_RETURN_URL, "/settings");
  const rawKey = env.MOLLIE_TOKEN_ENCRYPTION_KEY || "";
  const encryptionKey = Buffer.from(rawKey, "base64");
  if (!/^app_[a-z0-9_-]+$/i.test(clientId) || !clientSecret || !redirectUri || !returnUrl ||
      encryptionKey.length !== 32 || encryptionKey.toString("base64") !== rawKey) return null;
  const clientLinksToken = (env.MOLLIE_CLIENT_LINKS_TOKEN || "").trim();
  const checkoutConfigured = Boolean(httpsUrl(env.MOLLIE_QR_RETURN_URL, "/cart") &&
    httpsUrl(env.MOLLIE_QR_WEBHOOK_BASE_URL, `${prefix}/mollie/payments/qr-table/webhook`));
  const testMode = env.MOLLIE_TEST_MODE === "true";
  return { clientId, clientSecret, redirectUri, returnUrl, encryptionKey, clientLinksToken, checkoutConfigured, testMode };
}

const newState = () => randomBytes(32).toString("base64url");
const stateHash = (state) => createHash("sha256").update(state).digest("hex");

const validClientLink = (id) => typeof id === "string" && /^(?:cl|csr)_[a-z0-9]{1,60}$/i.test(id);

function authorizeUrl(config, state, path = "/oauth2/authorize") {
  const url = new URL(path, "https://my.mollie.com");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: [...baseScopes, ...(config.checkoutConfigured ? paymentScopes : [])].join(" "),
    state,
  });
  return url.href;
}

async function readJson(request, url, options) {
  const response = await request(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Mollie OAuth request failed");
  return response.json();
}

function clientLinkAuthorizeUrl(config, state, clientLinkId) {
  if (!validClientLink(clientLinkId)) throw new Error("Invalid Mollie client link");
  return authorizeUrl(config, state, `/dashboard/client-link/${clientLinkId}`);
}

function shortText(value, maxLength) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(text) ? text : "";
}

function clientLinkDetails(body) {
  const name = shortText(body?.name, 255);
  const givenName = shortText(body?.givenName, 100);
  const familyName = shortText(body?.familyName, 100);
  const email = shortText(body?.email, 254);
  if (!name || !givenName || !familyName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return { name, owner: { email, givenName, familyName, locale: "fr_FR" }, address: { country: "FR" } };
}

async function createClientLink(config, shopId, details, request = fetch) {
  const idempotencyKey = createHmac("sha256", config.encryptionKey)
    .update(JSON.stringify(["mollie-client-link-v1", String(shopId), details]))
    .digest("hex");
  const link = await readJson(request, "https://api.mollie.com/v2/client-links", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.clientLinksToken}`,
      "Content-Type": "application/json",
      Accept: "application/hal+json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(details),
  });
  if (!validClientLink(link?.id) ||
      link._links?.clientLink?.href !== `https://my.mollie.com/dashboard/client-link/${link.id}`) {
    throw new Error("Invalid Mollie client link");
  }
  return link.id;
}

async function exchangeAuthorizationCode(config, code, request = fetch) {
  const tokens = await readJson(request, "https://api.mollie.com/oauth2/tokens", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: config.redirectUri }),
  });
  const expiresIn = Number(tokens.expires_in);
  if (typeof tokens.access_token !== "string" || !tokens.access_token ||
      typeof tokens.refresh_token !== "string" || !tokens.refresh_token ||
      !Number.isSafeInteger(expiresIn) || expiresIn <= 0) throw new Error("Invalid Mollie tokens");

  const organization = await readJson(request, "https://api.mollie.com/v2/organizations/me", {
    headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
  });
  if (!/^org_[a-z0-9_-]{1,60}$/i.test(organization.id || "") ||
      typeof organization.name !== "string" || !organization.name.trim() ||
      organization.name.length > 255) throw new Error("Invalid Mollie organization");

  return {
    organizationId: organization.id,
    organizationName: organization.name,
    credentials: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: Date.now() + expiresIn * 1000 },
  };
}

function encryptCredentials(config, credentials, shopId, organizationId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", config.encryptionKey, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(["mollie-oauth-v1", String(shopId), organizationId])));
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

module.exports = {
  readMollieConfig, newState, stateHash, authorizeUrl, exchangeAuthorizationCode, encryptCredentials,
  clientLinkAuthorizeUrl, clientLinkDetails, createClientLink,
};
