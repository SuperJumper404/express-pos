const DomainError = require("../helpers/domainError");
const { custom, success } = require("../helpers/response");
const { getStripe } = require("../config/stripe");
const { readMollieConfig } = require("../services/mollieOAuth");
const { requestMollie } = require("../services/mollieApi");
const {
  getPaymentProviderSettings, updateMollieProfile, buildProviderSwitcher,
} = require("../modules/m_paymentProvider");

const requiredMolliePermissions = [
  "payments.read", "payments.write", "refunds.read", "refunds.write",
];

const validProfile = (profile) => typeof profile === "string" && /^pfl_[a-z0-9]{1,60}$/i.test(profile);
const unavailable = (code, message) => new DomainError(409, code, message);
const unavailableStripe = () => unavailable("STRIPE_NOT_READY", "Terminez la configuration Stripe avant de l’activer.");

function buildPaymentProviderController({
  getSettings = getPaymentProviderSettings,
  saveProfile = updateMollieProfile,
  getStripeClient = getStripe,
  getMollieConfig = readMollieConfig,
  mollie = requestMollie,
  apply,
} = {}) {
  const fetchProfile = async (shopId, connection, profileId, testMode) => {
    const path = "/v2/profiles/" + profileId;
    const options = { organizationId: connection.organizationId };
    try {
      return await mollie(shopId, path, options);
    } catch (error) {
      if (!testMode || error.providerStatus !== 404) throw error;
      return mollie(shopId, path, { ...options, testMode: true });
    }
  };

  const checkStripe = async (_shopId, stripe) => {
    if (!stripe.accountId) throw unavailableStripe();
    const account = await getStripeClient().accounts.retrieve(stripe.accountId);
    if (!account || account.id !== stripe.accountId || !account.charges_enabled || !account.payouts_enabled) throw unavailableStripe();
  };
  const checkMollie = async (shopId, connection, channel, qrBankMethods) => {
    const config = getMollieConfig();
    const usesBankCheckout = channel === "qr" && qrBankMethods.length > 0;
    if (channel === "qr" && !config?.checkoutConfigured) {
      throw unavailable("MOLLIE_QR_NOT_CONFIGURED", "La configuration du panier Mollie n’est pas encore disponible.");
    }
    if (!config) throw unavailable("MOLLIE_NOT_CONFIGURED", "La connexion Mollie est indisponible.");
    if (!connection || !validProfile(connection.profileId)) {
      throw unavailable("MOLLIE_PROFILE_REQUIRED", "Associez le compte Mollie et choisissez son profil de paiement.");
    }
    const options = { organizationId: connection.organizationId };
    const [permissions, profile, methods, onboarding] = await Promise.all([
      mollie(shopId, "/v2/permissions", options),
      fetchProfile(shopId, connection, connection.profileId, config.testMode),
      channel === "terminal" ? null : mollie(shopId, "/v2/methods", { ...options, testMode: config.testMode,
        query: { profileId: connection.profileId, resource: "payments" } }),
      config.testMode ? null : mollie(shopId, "/v2/onboarding/me", options),
    ]);
    const granted = new Set((permissions?._embedded?.permissions || [])
      .filter((permission) => permission.granted === true).map((permission) => permission.id));
    const channelPermissions = channel === "terminal" ? ["terminals.read", "terminals.write"] :
      usesBankCheckout ? [] : ["sessions.read", "sessions.write"];
    if ([...requiredMolliePermissions, ...channelPermissions].some((permission) => !granted.has(permission))) {
      throw unavailable("MOLLIE_REAUTHORIZE", "Relancez la connexion Mollie pour accorder les droits de paiement et de remboursement.");
    }
    if (profile?.id !== connection.profileId || profile.status === "blocked" ||
        (!config.testMode && (profile.status !== "verified" || onboarding?.canReceivePayments !== true ||
          (!usesBankCheckout && onboarding?.canReceiveSettlements !== true)))) {
      throw unavailable("MOLLIE_PROFILE_NOT_READY", "Terminez la vérification du compte et du profil auprès de Mollie.");
    }
    if (channel === "qr") {
      const enabledMethods = new Set((methods?._embedded?.methods || []).map(method => method.id));
      if (usesBankCheckout && qrBankMethods.some(method => !enabledMethods.has(method))) {
        throw unavailable("MOLLIE_QR_METHOD_UNAVAILABLE", "Activez Bancontact et Pay by Bank sur le profil Mollie choisi.");
      }
      if (!usesBankCheckout && !enabledMethods.has("creditcard")) {
        throw unavailable("MOLLIE_CARD_NOT_READY", "Activez les paiements par carte sur le profil Mollie choisi.");
      }
    }
    return { testMode: config.testMode };
  };
  const activate = buildProviderSwitcher({ load: getSettings, checkStripe, checkMollie, apply });

  const status = async (shopId) => {
    const settings = await getSettings(shopId);
    return {
      activeProvider: settings.activeProvider,
      qrProvider: settings.qrProvider,
      qrBankMethods: settings.qrBankMethods,
      stripe: { connected: Boolean(settings.stripe.accountId), ready: settings.stripe.ready },
      mollie: {
        connected: Boolean(settings.mollie),
        organizationName: settings.mollie?.organizationName || null,
        profileId: settings.mollie?.profileId || null,
        checkoutConfigured: Boolean(getMollieConfig()?.checkoutConfigured),
      },
    };
  };

  const handle = (operation) => async (req, res) => {
    try {
      return success(res, "Prestataires de paiement", null, await operation(req.shopid, req.body || {}));
    } catch (error) {
      if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
      return custom(res, 502, "Impossible de vérifier le prestataire de paiement.");
    }
  };

  return {
    status: handle(status),
    profiles: handle(async (shopId) => {
      const settings = await getSettings(shopId);
      if (!settings.mollie) return [];
      const options = { organizationId: settings.mollie.organizationId, query: { limit: 250 } };
      const list = async (parameters) => (await mollie(shopId, "/v2/profiles", parameters))?._embedded?.profiles || [];
      let profiles = await list(options);
      if (!profiles.length && getMollieConfig()?.testMode) {
        try {
          profiles = await list({ ...options, testMode: true });
        } catch (error) {
          if (![400, 404, 422].includes(error.providerStatus)) throw error;
        }
      }
      return profiles.filter((profile) => validProfile(profile.id))
        .map(({ id, name, status }) => ({ id, name, status }));
    }),
    changeProfile: handle(async (shopId, { profileId }) => {
      if (!validProfile(profileId)) throw new DomainError(422, "MOLLIE_PROFILE_INVALID", "Choisissez un profil Mollie.");
      const { mollie: connection } = await getSettings(shopId);
      if (!connection) throw unavailable("MOLLIE_PROFILE_REQUIRED", "Associez d’abord le compte Mollie.");
      const profile = await fetchProfile(shopId, connection, profileId, getMollieConfig()?.testMode);
      if (profile?.id !== profileId) throw unavailable("MOLLIE_PROFILE_INVALID", "Profil Mollie introuvable.");
      if (profile.status === "blocked") throw unavailable("MOLLIE_PROFILE_NOT_READY", "Ce profil de paiement est bloqué chez Mollie.");
      await saveProfile({ shopId, profileId, organizationId: connection.organizationId });
      return { profileId };
    }),
    change: handle(async (shopId, { provider, channel }) => {
      const selected = await activate(shopId, provider, channel);
      return channel === undefined ? { activeProvider: selected } : status(shopId);
    }),
  };
}

module.exports = { ...buildPaymentProviderController(), buildPaymentProviderController };
