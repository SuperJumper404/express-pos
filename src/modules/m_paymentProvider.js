const pool = require("../config/dbPool");
const { withTransaction } = require("../helpers/withTransaction");
const DomainError = require("../helpers/domainError");

const providers = new Set(["stripe", "mollie"]);
const normalizePaymentProvider = (provider) => provider === "mollie" ? "mollie" : "stripe";
const missingShop = () => new DomainError(404, "PAYMENT_SHOP_NOT_FOUND", "Établissement introuvable.");
const changedProvider = () => new DomainError(409, "PAYMENT_PROVIDER_CHANGED", "Le prestataire de paiement a changé. Actualisez cette page.");

async function getActivePaymentProvider(shopId, db = pool, lock = false) {
  const [[shop]] = await db.execute(
    "SELECT active_payment_provider FROM shop WHERE id = ?" + (lock ? " FOR SHARE" : ""),
    [shopId],
  );
  if (!shop) throw missingShop();
  return normalizePaymentProvider(shop.active_payment_provider);
}

async function ensurePaymentProvider(shopId, expected, db = pool) {
  if (await getActivePaymentProvider(shopId, db, db !== pool) !== expected) throw changedProvider();
  return expected;
}

const mollieBankMethods = Object.freeze(["bancontact", "paybybank"]);

async function getMollieBankMethods(shopId, db = pool) {
  if (process.env.APP_ENV !== "staging" || String(shopId) !== process.env.MOLLIE_QR_BANK_SHOP ||
      !process.env.MOLLIE_QR_BANK_ORGANIZATION || !require("../services/mollieOAuth").readMollieConfig()?.checkoutConfigured) return [];
  const [[connection]] = await db.execute(
    "SELECT organization_id, profile_id FROM mollie_connections WHERE shopid = ?" + (db !== pool ? " FOR SHARE" : ""),
    [shopId],
  );
  return connection?.profile_id && connection.organization_id === process.env.MOLLIE_QR_BANK_ORGANIZATION ? mollieBankMethods : [];
}

async function ensureQrPaymentProvider(shopId, expected, db = pool) {
  if ((await getMollieBankMethods(shopId, db)).length) {
    if (expected !== "mollie") throw changedProvider();
    return expected;
  }
  return ensurePaymentProvider(shopId, expected, db);
}

async function getPaymentProviderSettings(shopId, db = pool, lock = false) {
  const [[shop]] = await db.execute(
    `SELECT active_payment_provider, stripe_account_id, stripe_charges_enabled, stripe_payouts_enabled
     FROM shop WHERE id = ? ${lock ? "FOR UPDATE" : ""}`,
    [shopId],
  );
  if (!shop) throw missingShop();
  const [[connection]] = await db.execute(
    `SELECT organization_id, organization_name, profile_id
     FROM mollie_connections WHERE shopid = ? ${lock ? "FOR UPDATE" : ""}`,
    [shopId],
  );
  return {
    activeProvider: normalizePaymentProvider(shop.active_payment_provider),
    stripe: {
      accountId: shop.stripe_account_id || null,
      ready: Boolean(shop.stripe_account_id && Number(shop.stripe_charges_enabled) && Number(shop.stripe_payouts_enabled)),
    },
    mollie: connection ? {
      organizationId: connection.organization_id,
      organizationName: connection.organization_name,
      profileId: connection.profile_id || null,
    } : null,
  };
}

function updateMollieProfile({ shopId, organizationId, profileId }) {
  return withTransaction(async (db) => {
    const current = await getPaymentProviderSettings(shopId, db, true);
    if (current.mollie?.organizationId !== organizationId) throw changedProvider();
    if (current.mollie.profileId === profileId) return;
    if (current.activeProvider === "mollie") {
      throw new DomainError(409, "MOLLIE_PROFILE_ACTIVE", "Passez sur Stripe avant de changer le profil Mollie actif.");
    }
    await db.execute("UPDATE mollie_connections SET profile_id = ? WHERE shopid = ? AND organization_id = ?",
      [profileId, shopId, organizationId]);
  });
}

async function hasTerminalCoverage(db, { shopId, previous, provider, profileId, testMode }) {
  const [[missing]] = await db.execute(
    `SELECT previous_reader.id FROM stripe_terminal_readers previous_reader
     LEFT JOIN users assigned_user ON assigned_user.shopid = previous_reader.shopid
       AND assigned_user.id = previous_reader.assigned_user_id
     WHERE previous_reader.shopid = ? AND previous_reader.provider = ? AND previous_reader.is_active = 1
       AND COALESCE(assigned_user.access, 0) <> 6
       AND COALESCE(previous_reader.assigned_user_id, previous_reader.assigned_service_point_id) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM stripe_terminal_readers target
         WHERE target.shopid = previous_reader.shopid AND target.provider = ?
           AND target.is_active = 1 AND target.status = 'online'
           AND target.assigned_user_id <=> previous_reader.assigned_user_id
           AND target.assigned_service_point_id <=> previous_reader.assigned_service_point_id
           AND (target.provider = 'stripe' OR (target.mollie_profile_id = ? AND target.mollie_test_mode = ?))
       ) LIMIT 1`,
    [shopId, previous, provider, profileId || null, Boolean(testMode)],
  );
  return !missing;
}

function applyPaymentProvider({ shopId, before, provider, testMode }) {
  return withTransaction(async (db) => {
    const current = await getPaymentProviderSettings(shopId, db, true);
    if (current.activeProvider === provider) return true;
    if (before.activeProvider !== current.activeProvider ||
        (provider === "stripe" && before.stripe.accountId !== current.stripe.accountId) ||
        (provider === "mollie" && (!current.mollie || before.mollie.organizationId !== current.mollie.organizationId ||
          before.mollie.profileId !== current.mollie.profileId))) throw changedProvider();
    if (!await hasTerminalCoverage(db, { shopId, previous: before.activeProvider, provider,
      profileId: current.mollie?.profileId, testMode })) return false;
    await db.execute("UPDATE shop SET active_payment_provider = ? WHERE id = ?", [provider, shopId]);
    return true;
  });
}

function buildProviderSwitcher({ load = getPaymentProviderSettings, checkStripe, checkMollie, apply = applyPaymentProvider } = {}) {
  return async (shopId, provider) => {
    if (!providers.has(provider)) throw new DomainError(422, "PAYMENT_PROVIDER_INVALID", "Choisissez Stripe ou Mollie.");
    const before = await load(shopId);
    if (before.activeProvider === provider) return provider;
    const readiness = provider === "stripe" ? await checkStripe(shopId, before.stripe) : await checkMollie(shopId, before.mollie);
    if (!await apply({ shopId, before, provider, testMode: readiness?.testMode })) {
      throw new DomainError(409, "PAYMENT_TERMINALS_NOT_READY",
        "Attribuez un terminal en ligne du nouveau prestataire à chaque caisse et borne utilisant actuellement un TPE.");
    }
    return provider;
  };
}

module.exports = {
  normalizePaymentProvider, getActivePaymentProvider, ensurePaymentProvider,
  getMollieBankMethods, ensureQrPaymentProvider,
  getPaymentProviderSettings, updateMollieProfile, buildProviderSwitcher,
};
