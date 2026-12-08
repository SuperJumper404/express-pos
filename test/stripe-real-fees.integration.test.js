const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { createPool } = require("mysql2/promise");
const { buildStripeSettlementStore } = require("../src/modules/m_stripeSettlements");
const { buildStripeSettlementWorker } = require("../src/services/stripeSettlements");
const { buildSettlementParams } = require("../src/helpers/stripeSettlement");

const database = process.env.STRIPE_SETTLEMENT_TEST_DB_URL;

test("MySQL serializes payouts, reconciles refunds and offsets unrecovered fees", { skip: !database }, async (t) => {
  const pool = createPool(database);
  t.after(() => pool.end());
  await pool.query("CREATE TABLE stripe_terminal_payments (id INT PRIMARY KEY)");
  await pool.query("CREATE TABLE delivery_checkout_sessions (id INT PRIMARY KEY)");
  const up = readFileSync("db/migrations/20261208120000_stripe_real_fee_settlement.sql", "utf8")
    .split("-- migrate:down")[0].replace("-- migrate:up", "");
  for (const statement of up.split(";").map((sql) => sql.trim()).filter(Boolean)) await pool.query(statement);

  const intents = new Map();
  const refunds = new Map();
  const transfers = [];
  const reversals = [];
  let canReverse = true;
  const stripe = {
    paymentIntents: { retrieve: async (id) => intents.get(id) },
    refunds: { list: async ({ charge }) => ({ data: refunds.get(charge) || [], has_more: false }) },
    transfers: {
      async create(params) {
        const result = { ...params, id: "tr_" + (transfers.length + 1) };
        transfers.push(result);
        return result;
      },
      async createReversal(transfer, { amount, metadata }) {
        if (!canReverse) throw Object.assign(new Error("Insufficient balance"), { code: "balance_insufficient" });
        const result = { id: "trr_" + (reversals.length + 1), currency: "eur", transfer, amount, metadata };
        reversals.push(result);
        return result;
      },
    },
  };
  const worker = buildStripeSettlementWorker({ store: buildStripeSettlementStore(pool), getStripe: () => stripe,
    logger: { error: (message, detail) => assert.fail(message + " " + detail.message) } });
  const event = (type, object) => worker.handleEvent({ type, data: { object } });
  const recordSale = async (id, rate = 5, withFee = true) => {
    const charge = { id: "ch_" + id, captured: true, amount_captured: 600, amount_refunded: 0 };
    const fee = { source: charge.id, amount: 600, currency: "eur", fee: 42 };
    charge.balance_transaction = withFee ? fee : null;
    const intent = { ...buildSettlementParams({ on_behalf_of: "acct_shop", metadata: { shop_id: "7" } }, rate),
      id: "pi_" + id, amount_received: 600, currency: "eur", status: "succeeded", latest_charge: charge };
    intents.set(intent.id, intent);
    await event("payment_intent.succeeded", intent);
    return { intent, charge, fee };
  };
  const refund = async ({ intent, charge }, amount) => {
    charge.amount_refunded = amount;
    const refundId = "re_" + intent.id;
    refunds.set(charge.id, [{ id: refundId, status: "succeeded", amount,
      balance_transaction: { amount: -amount, currency: "eur", fee: 0, source: refundId } }]);
    await event("refund.updated", { payment_intent: intent.id });
  };
  const outstanding = async () => {
    const [[account]] = await pool.query("SELECT debt_cents FROM stripe_settlement_accounts WHERE shop_id=7");
    return Number(account.debt_cents);
  };

  const first = await recordSale("first", 5, false);
  await worker.run();
  assert.equal(transfers.length, 0);
  first.charge.balance_transaction = first.fee;
  await event("charge.updated", { payment_intent: first.intent.id });
  await Promise.all([worker.run(), worker.run(), worker.run()]);
  assert.deepEqual(transfers.map((transfer) => transfer.amount), [528]);

  await refund(first, 600);
  await worker.run();
  assert.deepEqual(reversals.map((reversal) => reversal.amount), [528]);
  assert.equal(await outstanding(), 42);

  const second = await recordSale("second", 0);
  await worker.run();
  assert.deepEqual(transfers.map((transfer) => transfer.amount), [528, 516]);
  assert.equal(await outstanding(), 0);
  canReverse = false;
  await refund(second, 300);
  await worker.run();
  assert.equal(await outstanding(), 300);
  assert.equal(reversals.length, 1);

  await recordSale("third");
  await worker.run();
  assert.deepEqual(transfers.map((transfer) => transfer.amount), [528, 516, 228]);
  assert.equal(await outstanding(), 0);
  await worker.run();
  assert.equal(transfers.length, 3);
});
