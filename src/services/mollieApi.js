const { createDecipheriv, createHash } = require("node:crypto");
const pool = require("../config/dbPool");
const { withTransaction } = require("../helpers/withTransaction");
const DomainError = require("../helpers/domainError");
const { encryptCredentials, readMollieConfig } = require("./mollieOAuth");

const apiOrigin = "https://api.mollie.com";
const oauthUrl = apiOrigin + "/oauth2/tokens";
const authorizeAgain = () => new DomainError(409, "MOLLIE_REAUTHORIZE", "Relancez la connexion Mollie de cet établissement.");
const validCredentials = (credentials) =>
  typeof credentials?.accessToken === "string" && Boolean(credentials.accessToken) &&
  typeof credentials.refreshToken === "string" && Boolean(credentials.refreshToken) &&
  Number.isSafeInteger(credentials.expiresAt);

function decryptCredentials(config, row, shopId) {
  try {
    const [version, iv, tag, data, extra] = row.encrypted_tokens.split(".");
    if (version !== "v1" || !iv || !tag || !data || extra !== undefined) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm", config.encryptionKey, Buffer.from(iv, "base64url"));
    cipher.setAAD(Buffer.from(JSON.stringify(["mollie-oauth-v1", String(shopId), row.organization_id])));
    cipher.setAuthTag(Buffer.from(tag, "base64url"));
    const credentials = JSON.parse(Buffer.concat([cipher.update(Buffer.from(data, "base64url")), cipher.final()]).toString("utf8"));
    if (!validCredentials(credentials)) throw new Error();
    return credentials;
  } catch (_) {
    throw authorizeAgain();
  }
}

function buildMollieApi({ db = pool, transaction = withTransaction, getConfig = readMollieConfig,
  now = Date.now, fetcher = fetch } = {}) {
  const readRow = async (shopId, connection = db, locked = false) => {
    const [[row]] = await connection.execute(
      `SELECT organization_id, profile_id, encrypted_tokens FROM mollie_connections
       WHERE shopid = ? ${locked ? "FOR UPDATE" : ""}`, [shopId]);
    return row || null;
  };
  const send = async (url, options) => {
    try {
      return await fetcher(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
    } catch (_) {
      throw new DomainError(502, "MOLLIE_UNREACHABLE", "Mollie ne répond pas. Le dernier état du paiement doit être vérifié.");
    }
  };
  const parse = async (response) => {
    try {
      return await response.json();
    } catch (_) {
      throw new DomainError(502, "MOLLIE_RESPONSE_INVALID", "La réponse de Mollie est invalide.");
    }
  };
  const usable = (credentials, rejectedToken) =>
    credentials.expiresAt > now() + 60_000 && credentials.accessToken !== rejectedToken;

  async function tokenFor(shopId, config, expectedOrganization, rejectedToken) {
    const check = (row) => {
      if (!row || (expectedOrganization && expectedOrganization !== row.organization_id)) throw authorizeAgain();
      return decryptCredentials(config, row, shopId);
    };
    const initial = await readRow(shopId);
    const credentials = check(initial);
    if (usable(credentials, rejectedToken)) return credentials.accessToken;
    return transaction(async (connection) => {
      const row = await readRow(shopId, connection, true);
      const fresh = check(row);
      if (usable(fresh, rejectedToken)) return fresh.accessToken;
      const response = await send(oauthUrl, {
        method: "POST",
        headers: {
          Authorization: "Basic " + Buffer.from(config.clientId + ":" + config.clientSecret).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: fresh.refreshToken }),
      });
      if ([400, 401, 403].includes(response.status)) throw authorizeAgain();
      if (!response.ok) throw new DomainError(502, "MOLLIE_REFRESH_FAILED", "Le renouvellement de l’autorisation Mollie a échoué.");
      const renewed = await parse(response);
      const seconds = Number(renewed.expires_in);
      const next = { accessToken: renewed.access_token, refreshToken: renewed.refresh_token || fresh.refreshToken,
        expiresAt: now() + seconds * 1000 };
      if (!Number.isSafeInteger(seconds) || seconds <= 0 || !validCredentials(next)) {
        throw new DomainError(502, "MOLLIE_RESPONSE_INVALID", "La réponse de Mollie est invalide.");
      }
      await connection.execute("UPDATE mollie_connections SET encrypted_tokens = ? WHERE shopid = ? AND organization_id = ?",
        [encryptCredentials(config, next, shopId, row.organization_id), shopId, row.organization_id]);
      return next.accessToken;
    });
  }

  async function getMollieConnection(shopId) {
    const config = getConfig();
    if (!config) return null;
    const row = await readRow(shopId);
    return row && { organizationId: row.organization_id, profileId: row.profile_id || null, testMode: Boolean(config.testMode) };
  }

  async function requestMollie(shopId, path, { method = "GET", body, query, idempotencyKey, testMode, organizationId, claim } = {}) {
    if (!/^\/v2\/[a-z0-9._/-]+$/i.test(path) || path.includes("..")) throw new Error("Invalid Mollie API path");
    const url = new URL(path, apiOrigin);
    for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));
    if (typeof testMode === "boolean") {
      if (method === "GET") url.searchParams.set("testmode", String(testMode));
      else body = { ...body, testmode: testMode };
    }
    const config = getConfig();
    if (!config) throw new DomainError(503, "MOLLIE_UNAVAILABLE", "Mollie est indisponible.");
    const request = (token) => send(url, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/hal+json",
        ...(body && { "Content-Type": "application/json" }),
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    const token = await tokenFor(shopId, config, organizationId);
    if (claim) {
      if (method !== "POST" || !idempotencyKey) throw new TypeError("Mollie submission requires idempotency");
      const fingerprint = createHash("sha256").update(token).digest("hex");
      if (!await claim(fingerprint)) return null;
    }
    let response = await request(token);
    // Mutations are never replayed here. Payment attempts own their idempotency and reconciliation.
    if (method === "GET" && response.status === 401) {
      response = await request(await tokenFor(shopId, config, organizationId, token));
    }
    if (!response.ok) {
      const status = response.status;
      const message = [401, 403].includes(status) ? "L’autorisation Mollie ne permet pas cette opération." : "Mollie a refusé la demande.";
      throw new DomainError(status === 404 ? 404 : 502, "MOLLIE_API_ERROR", message, { providerStatus: status });
    }
    return response.status === 204 ? null : parse(response);
  }

  return { getMollieConnection, requestMollie };
}

module.exports = { buildMollieApi, ...buildMollieApi() };
