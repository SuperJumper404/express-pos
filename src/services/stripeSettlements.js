const {
  stripeId, readSettlementTerms, usesRealFees, calculateMerchantTarget,
} = require("../helpers/stripeSettlement");

const request = { timeout: 8000, maxNetworkRetries: 0 };

async function* listPages(list, params) {
  let startingAfter;
  for (;;) {
    const page = await list({ ...params, limit: 100, ...(startingAfter && { starting_after: startingAfter }) });
    yield* page.data;
    if (!page.has_more) return;
    const next = page.data.at(-1)?.id;
    if (!next || next === startingAfter) throw new Error("Incomplete Stripe settlement page");
    startingAfter = next;
  }
}

const readBalanceFee = (transaction, { id, amount }) => {
  if (!transaction || typeof transaction !== "object") return null;
  if (stripeId(transaction.source) !== id || transaction.amount !== amount
    || transaction.currency !== "eur" || !Number.isSafeInteger(transaction.fee)) {
    throw new Error("Stripe settlement balance transaction mismatch");
  }
  return transaction.fee;
};

const readSettlementSnapshot = async (stripe, row) => {
  const intent = await stripe.paymentIntents.retrieve(row.payment_intent_id,
    { expand: ["latest_charge.balance_transaction"] }, request);
  const terms = readSettlementTerms(intent);
  if (intent.id !== row.payment_intent_id || !terms || terms.shopId !== Number(row.shop_id)
    || terms.accountId !== row.stripe_account_id || terms.rateBps !== Number(row.margin_bps)
    || intent.status !== "succeeded" || intent.currency !== "eur") {
    throw new Error("Stripe settlement does not match the captured payment");
  }

  const charge = intent.latest_charge;
  const gross = intent.amount_received;
  if (!charge?.id || !charge.captured || charge.amount_captured !== gross
    || (row.charge_id && charge.id !== row.charge_id)) throw new Error("Stripe settlement capture mismatch");
  const fee = readBalanceFee(charge.balance_transaction, { id: charge.id, amount: gross });
  if (fee === null) return null;

  let refunded = 0;
  let refundFees = 0;
  if (charge.amount_refunded > 0) {
    const refunds = listPages((params) => stripe.refunds.list(params, request),
      { charge: charge.id, expand: ["data.balance_transaction"] });
    for await (const refund of refunds) {
      if (["pending", "requires_action"].includes(refund.status)) return null;
      if (refund.status !== "succeeded") continue;
      const refundFee = readBalanceFee(refund.balance_transaction, { id: refund.id, amount: -refund.amount });
      if (refundFee === null) return null;
      refunded += refund.amount;
      refundFees += refundFee;
    }
  }
  if (refunded !== charge.amount_refunded) return null;
  const { margin, target } = calculateMerchantTarget({ gross, fee, rateBps: terms.rateBps, refunded, refundFees });
  return { chargeId: charge.id, gross, fee, refunded, refundFees, margin, target };
};

const performMovement = async (stripe, movement) => {
  const transfer = movement.kind === "transfer";
  const stripeTransferId = movement.reversed_transfer_id;
  const group = "pos_settlement_" + movement.payment_intent_id;
  const metadata = { pos_settlement_movement: movement.id, payment_intent_id: movement.payment_intent_id };
  const amount = movement.amount_cents;
  const verify = (result) => {
    if (!result?.id || result.amount !== amount || result.currency !== "eur"
      || result.metadata?.pos_settlement_movement !== movement.id
      || (transfer && (stripeId(result.destination) !== movement.stripe_account_id
        || stripeId(result.source_transaction) !== movement.charge_id))
      || (!transfer && stripeId(result.transfer) !== stripeTransferId)) {
      throw new Error("Stripe settlement movement response mismatch");
    }
    return result.id;
  };
  const expired = Number(movement.age_seconds) >= 23 * 60 * 60;
  if (expired || movement.submitted_at != null) {
    const results = transfer
      ? listPages((params) => stripe.transfers.list(params, request), { transfer_group: group })
      : listPages((params) => stripe.transfers.listReversals(stripeTransferId, params, request), {});
    for await (const result of results) {
      if (result.metadata?.pos_settlement_movement === movement.id) return verify(result);
    }
    // Past Stripe's idempotency window, creating another movement is ambiguous.
    if (expired) throw new Error("Expired Stripe settlement movement requires reconciliation");
  }
  const options = { ...request, idempotencyKey: "pos-settlement:" + movement.id };
  if (transfer) return verify(await stripe.transfers.create({
    amount, currency: "eur", source_transaction: movement.charge_id,
    destination: movement.stripe_account_id, transfer_group: group, metadata,
  }, options));
  try {
    return verify(await stripe.transfers.createReversal(stripeTransferId, { amount, metadata }, options));
  } catch (error) {
    if (error.code === "balance_insufficient") return null;
    throw error;
  }
};

const buildStripeSettlementWorker = ({ store, getStripe, logger = console }) => ({
  async handleEvent({ type, data, account }) {
    if (account) return;
    const object = data.object;
    if (type === "payment_intent.succeeded" && usesRealFees(object)) {
      const terms = readSettlementTerms(object);
      if (!terms || !object.id) throw new Error("Invalid Stripe settlement metadata");
      await store.enqueue(object.id, terms);
    } else if (["refund.created", "refund.updated", "refund.failed", "charge.refunded", "charge.updated"].includes(type)) {
      const id = stripeId(object.payment_intent);
      if (id) await store.refresh(id);
    }
  },

  async run() {
    const queue = await store.listDue();
    for (const scheduled of queue) {
      let row;
      try {
        await store.withAccount(scheduled, async (merchant) => {
          row = await merchant.readDue(scheduled.payment_intent_id);
          if (!row) return;
          const stripe = getStripe();
          const payPending = async () => {
            const movement = await merchant.pendingMovement();
            if (!movement) return;
            if (movement.submitted_at == null) await merchant.markSubmitted(movement.id);
            await merchant.finishMovement(movement, await performMovement(stripe, movement));
          };
          await payPending();
          const snapshot = await readSettlementSnapshot(stripe, row);
          if (!snapshot) {
            await store.defer(row);
            return;
          }
          await merchant.apply(row, snapshot);
          await payPending();
        });
      } catch (error) {
        if (row) await store.defer(row, 120);
        logger.error("Stripe settlement requires retry", {
          payment_intent_id: scheduled.payment_intent_id, message: error.message,
        });
      }
    }
  },
});

let worker;
const getWorker = () => {
  if (!worker) {
    const { buildStripeSettlementStore } = require("../modules/m_stripeSettlements");
    worker = buildStripeSettlementWorker({
      store: buildStripeSettlementStore(require("../config/dbPool")),
      getStripe: require("../config/stripe").getStripe,
    });
  }
  return worker;
};

module.exports = {
  readSettlementSnapshot, performMovement, buildStripeSettlementWorker,
  enqueueStripeSettlementEvent: (event) => getWorker().handleEvent(event),
  runStripeSettlementMaintenance: () => getWorker().run(),
};
