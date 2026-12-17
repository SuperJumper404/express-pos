const SETTLEMENT_VERSION = "actual_fees_v1";

const realFeesEnabled = () => process.env.STRIPE_REAL_FEE_SETTLEMENT_ENABLED === "true";
const stripeId = (value) => typeof value === "string" ? value : value?.id;

const settlementRate = (percent) => {
  const rate = percent == null || percent === "" ? 5 : Number(percent);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new Error("Invalid Stripe settlement margin");
  }
  return Math.round(rate * 100);
};
const snapshotStripeMargin = (percent) => realFeesEnabled() ? settlementRate(percent) : null;

const buildSettlementParams = (params, percent) => {
  const { application_fee_amount, transfer_data, ...chargeParams } = params;
  return {
    ...chargeParams,
    metadata: {
      ...chargeParams.metadata,
      pos_settlement: SETTLEMENT_VERSION,
      pos_margin_bps: String(settlementRate(percent)),
    },
  };
};

const usesRealFees = (intent) => intent?.metadata?.pos_settlement === SETTLEMENT_VERSION;

const readSettlementTerms = (intent) => {
  if (!usesRealFees(intent) || intent.transfer_data || Number(intent.application_fee_amount || 0) !== 0) return null;
  const { shop_id: shop, pos_margin_bps: margin } = intent.metadata;
  const shopId = Number(shop);
  const rateBps = Number(margin);
  const accountId = stripeId(intent.on_behalf_of);
  if (!/^[1-9]\d*$/.test(shop || "") || !Number.isSafeInteger(shopId)
    || !/^\d{1,5}$/.test(margin || "") || rateBps > 10000
    || !/^acct_[A-Za-z0-9_]+$/.test(accountId || "")) return null;
  return { shopId, accountId, rateBps };
};

const isUnsignedInteger = (value) => Number.isSafeInteger(value) && value >= 0;

const calculateMerchantTarget = ({ gross, fee, rateBps, refunded = 0, refundFees = 0 }) => {
  if (![gross, fee, rateBps, refunded].every(isUnsignedInteger)
    || !Number.isSafeInteger(refundFees) || fee + refundFees < 0
    || gross <= 0 || refunded > gross || rateBps > 10000) {
    throw new Error("Invalid Stripe settlement amounts");
  }
  const remaining = gross - refunded;
  const margin = Number((BigInt(remaining) * BigInt(rateBps) + 5000n) / 10000n);
  return { margin, target: remaining - fee - refundFees - margin };
};

const planSettlementChange = ({ previous, target, debt }) => {
  const net = target - previous - debt;
  return { debt: Math.max(0, -net), transfer: Math.max(0, net) };
};

const refundTransferParams = (intent) => usesRealFees(intent)
  ? {}
  : { reverse_transfer: true, refund_application_fee: true };

module.exports = {
  realFeesEnabled, stripeId, settlementRate, snapshotStripeMargin, buildSettlementParams, readSettlementTerms,
  usesRealFees, calculateMerchantTarget, planSettlementChange, refundTransferParams,
};
