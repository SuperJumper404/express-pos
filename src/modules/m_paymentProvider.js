const pool = require("../config/dbPool");
const { withTransaction } = require("../helpers/withTransaction");
const DomainError = require("../helpers/domainError");

const providers = new Set(["stripe", "mollie"]);
const channels = new Set(["qr", "terminal"]);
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

const hasBankConfiguration = (shopId) => process.env.APP_ENV === "staging" &&
  String(shopId) === process.env.MOLLIE_QR_BANK_SHOP && Boolean(process.env.MOLLIE_QR_BANK_ORGANIZATION &&
    require("../services/mollieOAuth").readMollieConfig()?.checkoutConfigured);

function resolveBankMethods(connection) {
  return connection?.profile_id && connection.organization_id === process.env.MOLLIE_QR_BANK_ORGANIZATION ? mollieBankMethods : [];
}

function resolveQrSettings(shop, bankMethods) {
  const qrProvider = shop.qr_payment_provider ||
    (bankMethods.length ? "mollie" : normalizePaymentProvider(shop.active_payment_provider));
  return { qrProvider, qrBankMethods: qrProvider === "mollie" ? bankMethods : [] };
}

async function getQrPaymentSettings(shopId, db = pool, shop) {
  const lock = db !== pool ? " FOR SHARE" : "";
  if (!shop) {
    [[shop]] = await db.execute(
      "SELECT active_payment_provider, qr_payment_provider FROM shop WHERE id = ?" + lock,
      [shopId],
    );
    if (!shop) throw missingShop();
  }
  let bankMethods = [];
  if (shop.qr_payment_provider !== "stripe" && hasBankConfiguration(shopId)) {
    const [[connection]] = await db.execute(
      "SELECT organization_id, profile_id FROM mollie_connections WHERE shopid = ?" + lock,
      [shopId],
    );
    bankMethods = resolveBankMethods(connection);
  }
  return resolveQrSettings(shop, bankMethods);
}

async function getMollieBankMethods(shopId, db) {
  return (await getQrPaymentSettings(shopId, db)).qrBankMethods;
}

async function ensureQrPaymentProvider(shopId, expected, db = pool) {
  if ((await getQrPaymentSettings(shopId, db)).qrProvider !== expected) throw changedProvider();
  return expected;
}

async function getPaymentProviderSettings(shopId, db = pool, lock = false) {
  const [[shop]] = await db.execute(
    `SELECT active_payment_provider, qr_payment_provider, stripe_account_id, stripe_charges_enabled, stripe_payouts_enabled
     FROM shop WHERE id = ? ${lock ? "FOR UPDATE" : ""}`,
    [shopId],
  );
  if (!shop) throw missingShop();
  const [[connection]] = await db.execute(
    `SELECT organization_id, organization_name, profile_id
     FROM mollie_connections WHERE shopid = ? ${lock ? "FOR UPDATE" : ""}`,
    [shopId],
  );
  const availableQrBankMethods = hasBankConfiguration(shopId) ? resolveBankMethods(connection) : [];
  return {
    activeProvider: normalizePaymentProvider(shop.active_payment_provider),
    ...resolveQrSettings(shop, availableQrBankMethods),
    availableQrBankMethods,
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
    if (current.activeProvider === "mollie" || current.qrProvider === "mollie") {
      throw new DomainError(409, "MOLLIE_PROFILE_ACTIVE", "Passez les QR codes et les TPE sur Stripe avant de modifier le profil Mollie.");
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

const providerForChannel = (settings, channel) => channel === "qr" ? settings.qrProvider : settings.activeProvider;

function applyPaymentProvider({ shopId, before, provider, channel, testMode }) {
  return withTransaction(async (db) => {
    const current = await getPaymentProviderSettings(shopId, db, true);
    if (providerForChannel(current, channel) === provider) return true;
    if (providerForChannel(before, channel) !== providerForChannel(current, channel) ||
        (provider === "stripe" && before.stripe.accountId !== current.stripe.accountId) ||
        (provider === "mollie" && (!current.mollie || before.mollie.organizationId !== current.mollie.organizationId ||
          before.mollie.profileId !== current.mollie.profileId))) throw changedProvider();
    if (channel === "qr") {
      await db.execute("UPDATE shop SET qr_payment_provider = ? WHERE id = ?", [provider, shopId]);
      return true;
    }
    if (!await hasTerminalCoverage(db, { shopId, previous: before.activeProvider, provider,
      profileId: current.mollie?.profileId, testMode })) return false;
    // Before a shop selects a QR provider, it inherits the legacy setting.
    await db.execute("UPDATE shop SET qr_payment_provider = COALESCE(qr_payment_provider, ?), active_payment_provider = ? WHERE id = ?",
      [current.qrProvider, provider, shopId]);
    return true;
  });
}

function buildProviderSwitcher({ load = getPaymentProviderSettings, checkStripe, checkMollie, apply = applyPaymentProvider } = {}) {
  return async (shopId, provider, channel = "terminal") => {
    if (!providers.has(provider)) throw new DomainError(422, "PAYMENT_PROVIDER_INVALID", "Choisissez Stripe ou Mollie.");
    if (!channels.has(channel)) throw new DomainError(422, "PAYMENT_CHANNEL_INVALID", "Choisissez les QR codes ou les TPE.");
    const before = await load(shopId);
    if (providerForChannel(before, channel) === provider) return provider;
    const readiness = provider === "stripe" ? await checkStripe(shopId, before.stripe) :
      await checkMollie(shopId, before.mollie, channel, before.availableQrBankMethods || []);
    if (!await apply({ shopId, before, provider, channel, testMode: readiness?.testMode })) {
      throw new DomainError(409, "PAYMENT_TERMINALS_NOT_READY",
        "Attribuez un terminal en ligne du nouveau prestataire à chaque caisse et borne utilisant actuellement un TPE.");
    }
    return provider;
  };
}

module.exports = {
  normalizePaymentProvider, getActivePaymentProvider, ensurePaymentProvider,
  getQrPaymentSettings, getMollieBankMethods, ensureQrPaymentProvider,
  getPaymentProviderSettings, updateMollieProfile, buildProviderSwitcher,
};
