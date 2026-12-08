const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  buildSettlementParams, readSettlementTerms, calculateMerchantTarget, planSettlementChange,
} = require("../src/helpers/stripeSettlement");

test("snapshots the merchant rate on Stripe without creating a destination transfer", () => {
  const params = buildSettlementParams({
    application_fee_amount: 35,
    transfer_data: { destination: "acct_shop" },
    on_behalf_of: "acct_shop",
    metadata: { shop_id: "7", order_id: "12" },
  }, "7.25");
  assert.equal(params.application_fee_amount, undefined);
  assert.equal(params.transfer_data, undefined);
  assert.equal(params.on_behalf_of, "acct_shop");
  assert.equal(params.metadata.order_id, "12");
  assert.deepEqual(readSettlementTerms(params), { shopId: 7, accountId: "acct_shop", rateBps: 725 });
  assert.equal(readSettlementTerms({ ...params, transfer_data: { destination: "acct_other" } }), null);
});

test("web and Terminal use identical settlement terms with independent restaurant margins", () => {
  const { buildDestinationPaymentIntentParams } = require("../src/helpers/stripePayment");
  const { buildTerminalPaymentIntentParams } = require("../src/helpers/stripeTerminal");
  const { refundTransferParams } = require("../src/helpers/stripeSettlement");
  const web = buildDestinationPaymentIntentParams({
    amount: 6, connectedAccountId: "acct_shop", orderId: 12, shopId: 7, commissionPercent: "3.25", realFees: true,
  });
  const terminal = buildTerminalPaymentIntentParams({
    totalCents: 600, connectedAccountId: "acct_2", applicationFeeAmount: 0, terminalPaymentId: 4, shopId: 9, marginBps: 0,
  });
  assert.deepEqual(readSettlementTerms(web), { shopId: 7, accountId: "acct_shop", rateBps: 325 });
  assert.deepEqual(readSettlementTerms(terminal), { shopId: 9, accountId: "acct_2", rateBps: 0 });
  assert.deepEqual(refundTransferParams(terminal), {});
  assert.deepEqual(refundTransferParams(null), { reverse_transfer: true, refund_application_fee: true });
});

test("deducts the actual Stripe fee and the chosen margin from the captured cents", () => {
  assert.deepEqual(calculateMerchantTarget({ gross: 600, fee: 42, rateBps: 500 }), {
    margin: 30, target: 528,
  });
  assert.deepEqual(calculateMerchantTarget({ gross: 1750, fee: 35, rateBps: 725 }), {
    margin: 127, target: 1588,
  });
  assert.deepEqual(calculateMerchantTarget({ gross: 600, fee: 42, rateBps: 0 }), {
    margin: 0, target: 558,
  });
});

test("keeps the original and additional Stripe fees payable on partial and full refunds", () => {
  assert.deepEqual(calculateMerchantTarget({ gross: 600, fee: 42, rateBps: 500, refunded: 300, refundFees: 3 }), {
    margin: 15, target: 240,
  });
  assert.deepEqual(calculateMerchantTarget({ gross: 600, fee: 42, rateBps: 500, refunded: 600, refundFees: 3 }), {
    margin: 0, target: -45,
  });
  assert.throws(() => calculateMerchantTarget({ gross: 600, fee: null, rateBps: 500 }));
});

test("collects refund debt from the next net payout and never transfers a negative amount", () => {
  assert.deepEqual(planSettlementChange({ previous: 528, target: -42, debt: 0 }), { debt: 570, transfer: 0 });
  assert.deepEqual(planSettlementChange({ previous: 0, target: 240, debt: 570 }), { debt: 330, transfer: 0 });
  assert.deepEqual(planSettlementChange({ previous: 0, target: 528, debt: 330 }), { debt: 0, transfer: 198 });
});

test("uses payment and succeeded refund balance transactions before transferring", async () => {
  const { readSettlementSnapshot } = require("../src/services/stripeSettlements");
  const intent = {
    id: "pi_real", status: "succeeded", amount_received: 600, currency: "eur", on_behalf_of: "acct_shop",
    metadata: { pos_settlement: "actual_fees_v1", pos_margin_bps: "500", shop_id: "7" },
    latest_charge: { id: "ch_sale", captured: true, amount_captured: 600, amount_refunded: 300, balance_transaction: null },
  };
  const storeRow = { payment_intent_id: "pi_real", shop_id: 7, stripe_account_id: "acct_shop", margin_bps: 500 };
  const stripe = { paymentIntents: { retrieve: async () => intent }, refunds: { list: async () => ({
    has_more: false, data: [{ id: "re_1", status: "succeeded", amount: 300,
      balance_transaction: { amount: -300, currency: "eur", fee: 3, source: "re_1" } }],
  }) } };
  assert.equal(await readSettlementSnapshot(stripe, storeRow), null);
  intent.latest_charge.balance_transaction = { amount: 600, currency: "eur", fee: 42, source: "ch_sale" };
  const result = await readSettlementSnapshot(stripe, storeRow);
  assert.deepEqual(result, { chargeId: "ch_sale", gross: 600, fee: 42, refunded: 300, refundFees: 3, margin: 15, target: 240 });
});

test("reconciles an ambiguous transfer from Stripe instead of sending it twice", async () => {
  const { performMovement } = require("../src/services/stripeSettlements");
  const movement = { id: "op_1", kind: "transfer", payment_intent_id: "pi_real", charge_id: "ch_sale",
    stripe_account_id: "acct_shop", amount_cents: 528, submitted_at: new Date(), age_seconds: 120 };
  const stripe = { transfers: {
    list: async (params) => {
      assert.equal(params.transfer_group, "pos_settlement_pi_real");
      return { data: [{ id: "tr_found", amount: 528, currency: "eur", destination: "acct_shop",
        source_transaction: "ch_sale", metadata: { pos_settlement_movement: "op_1" } }], has_more: false };
    },
    create: async () => assert.fail("duplicate transfer"),
  } };
  assert.equal(await performMovement(stripe, movement), "tr_found");
  assert.equal(await performMovement(stripe, { ...movement, age_seconds: 90000 }), "tr_found");
});
