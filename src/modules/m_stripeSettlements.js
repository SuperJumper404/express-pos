const { randomUUID, createHash } = require("node:crypto");
const { createTransactionRunner } = require("../helpers/withTransaction");
const { planSettlementChange } = require("../helpers/stripeSettlement");

const query = async (connection, sql, values) => (await connection.query(sql, values))[0];
const first = async (connection, sql, values) => (await query(connection, sql, values))[0];
const scope = (row) => [row.shop_id, row.stripe_account_id];

const buildStripeSettlementStore = (pool) => ({
  enqueue(id, { shopId, accountId, rateBps }) {
    return query(pool, `INSERT INTO stripe_settlements
      (payment_intent_id, shop_id, stripe_account_id, margin_bps, due_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP(6))
      ON DUPLICATE KEY UPDATE revision=revision+1, due_at=CURRENT_TIMESTAMP(6)`,
    [id, shopId, accountId, rateBps]);
  },

  refresh(id) {
    return query(pool, `UPDATE stripe_settlements SET revision=revision+1, due_at=CURRENT_TIMESTAMP(6)
      WHERE payment_intent_id=?`, [id]);
  },

  listDue() {
    return query(pool, `SELECT payment_intent_id, shop_id, stripe_account_id FROM stripe_settlements
      WHERE due_at<=CURRENT_TIMESTAMP(6) ORDER BY due_at, payment_intent_id LIMIT 100`);
  },

  defer({ payment_intent_id, revision }, seconds = 60) {
    return query(pool, `UPDATE stripe_settlements SET due_at=DATE_ADD(CURRENT_TIMESTAMP(6), INTERVAL ? SECOND)
      WHERE payment_intent_id=? AND revision=?`, [seconds, payment_intent_id, revision]);
  },

  async withAccount(row, work) {
    const connection = await pool.getConnection();
    const key = "pos:stripe:" + createHash("sha256").update(scope(row).join(":")).digest("hex").slice(0, 40);
    let reusable = false;
    try {
      const { acquired } = await first(connection, "SELECT GET_LOCK(?, 0) acquired", [key]);
      if (Number(acquired) === 0) {
        reusable = true;
        return;
      }
      if (Number(acquired) !== 1) throw new Error("Unable to lock Stripe settlement account");
      try {
        return await work(buildAccountStore(connection, row));
      } finally {
        const { released } = await first(connection, "SELECT RELEASE_LOCK(?) released", [key]);
        reusable = Number(released) === 1;
      }
    } finally {
      if (reusable) connection.release();
      else connection.destroy();
    }
  },
});

const buildAccountStore = (connection, account) => {
  const accountScope = scope(account);
  const transaction = createTransactionRunner({
    getConnection: async () => ({
      beginTransaction: () => connection.beginTransaction(),
      commit: () => connection.commit(),
      rollback: () => connection.rollback(),
      release() {},
    }),
  });
  const setDebt = (debt) => query(connection, `INSERT INTO stripe_settlement_accounts
    (shop_id, stripe_account_id, debt_cents) VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE debt_cents=VALUES(debt_cents)`, [...accountScope, debt]);
  const getDebt = async () => Number((await first(connection, `SELECT debt_cents FROM stripe_settlement_accounts
    WHERE shop_id=? AND stripe_account_id=?`, accountScope))?.debt_cents || 0);

  return {
    readDue(id) {
      return first(connection, `SELECT * FROM stripe_settlements WHERE payment_intent_id=?
        AND due_at<=CURRENT_TIMESTAMP(6)`, [id]);
    },

    pendingMovement() {
      return first(connection, `SELECT m.*, s.charge_id,
        TIMESTAMPDIFF(SECOND, m.submitted_at, CURRENT_TIMESTAMP(6)) AS age_seconds
        FROM stripe_settlement_movements m
        JOIN stripe_settlements s ON s.payment_intent_id=m.payment_intent_id
        WHERE m.shop_id=? AND m.stripe_account_id=? AND m.status='pending' LIMIT 1`, accountScope);
    },

    markSubmitted(id) {
      return query(connection, `UPDATE stripe_settlement_movements SET submitted_at=CURRENT_TIMESTAMP(6)
        WHERE id=? AND status='pending' AND submitted_at IS NULL`, [id]);
    },

    finishMovement(movement, stripeReference) {
      return transaction(async () => {
        const success = Boolean(stripeReference);
        const result = await query(connection, `UPDATE stripe_settlement_movements SET status=?, stripe_movement_id=?
          WHERE id=? AND status='pending'`,
        [success ? "succeeded" : "insufficient_balance", stripeReference, movement.id]);
        if (result.affectedRows !== 1) throw new Error("Stripe settlement movement changed");
        if (success && movement.kind === "reversal") {
          const outstanding = await getDebt();
          if (outstanding < movement.amount_cents) throw new Error("Invalid Stripe reversal balance");
          await setDebt(outstanding - movement.amount_cents);
        }
      });
    },

    apply(row, snapshot) {
      return transaction(async () => {
        const current = await first(connection, `SELECT revision FROM stripe_settlements
          WHERE payment_intent_id=? FOR UPDATE`, [row.payment_intent_id]);
        if (String(current.revision) !== String(row.revision)) return;
        const previous = Number(row.merchant_target_cents);
        const next = planSettlementChange({ previous, target: snapshot.target, debt: await getDebt() });
        let reversal;
        if (snapshot.target < previous && row.charge_id) {
          reversal = await first(connection, `SELECT t.stripe_movement_id,
            t.amount_cents-COALESCE((SELECT SUM(r.amount_cents) FROM stripe_settlement_movements r
              WHERE r.payment_intent_id=t.payment_intent_id AND r.kind='reversal' AND r.status='succeeded'
              AND r.reversed_transfer_id=t.stripe_movement_id),0) available_cents
            FROM stripe_settlement_movements t WHERE t.payment_intent_id=? AND t.kind='transfer'
              AND t.status='succeeded' HAVING available_cents>0 ORDER BY t.created_at DESC LIMIT 1`,
          [row.payment_intent_id]);
        }
        const reversalAmount = reversal ? Math.min(Number(reversal.available_cents), previous - snapshot.target) : 0;
        const pending = next.transfer > 0 || reversalAmount > 0;
        await query(connection, `UPDATE stripe_settlements SET charge_id=?, gross_cents=?, processing_fee_cents=?,
          refunded_cents=?, refund_fee_cents=?, margin_cents=?, merchant_target_cents=?,
          due_at=${pending ? "CURRENT_TIMESTAMP(6)" : "NULL"} WHERE payment_intent_id=?`,
        [snapshot.chargeId, snapshot.gross, snapshot.fee, snapshot.refunded, snapshot.refundFees,
          snapshot.margin, snapshot.target, row.payment_intent_id]);
        await setDebt(next.debt);
        if (pending) {
          await query(connection, `INSERT INTO stripe_settlement_movements
            (id, payment_intent_id, shop_id, stripe_account_id, amount_cents, kind, reversed_transfer_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [randomUUID(), row.payment_intent_id, ...accountScope, next.transfer || reversalAmount,
            next.transfer > 0 ? "transfer" : "reversal", reversal?.stripe_movement_id || null]);
        }
      });
    },
  };
};

module.exports = { buildStripeSettlementStore };
