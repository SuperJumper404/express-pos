const DomainError = require("../helpers/domainError");
const { validatePayment, amount, keyFor, matchesMetadata, query, testMode, paymentUrl, fail } = require("./mollieTerminalPayments");

const statuses = { queued: "pending", pending: "pending", processing: "pending", refunded: "succeeded",
  failed: "failed", canceled: "canceled", cancelled: "canceled" };
const dto = allocation => ({ refundId: allocation.mollie_refund_id || null, refundStatus: allocation.refund_status });
const refundMetadata = (session, allocation) => ({
  shop_id: String(session.shopid), terminal_payment_id: String(session.id), order_id: String(allocation.order_id),
  refund_attempt_generation: String(allocation.refund_generation),
});
function validateRefund(session, allocation, refund) {
  if (!/^re_[A-Za-z0-9]+$/.test(refund?.id) || refund.paymentId !== session.mollie_payment_id ||
    refund.amount?.value !== amount(allocation.amount_cents).value || refund.amount.currency !== "EUR" ||
    (refund.mode && refund.mode !== (testMode(session) ? "test" : "live")) || !Object.hasOwn(statuses, refund.status) ||
    (allocation.mollie_refund_id && refund.id !== allocation.mollie_refund_id) ||
    !matchesMetadata(refundMetadata(session, allocation), refund.metadata)) fail("TERMINAL_RECOVERY_REQUIRED");
}

function buildMollieTerminalRefunds({ pool, transaction, buildStore, api }) {
  const store = buildStore(pool);
  async function process(session, allocation, initiate) {
    const scope = { shopId: session.shopid, paymentId: session.id, orderId: allocation.order_id };
    const options = { testMode: testMode(session), organizationId: session.mollie_organization_id };
    const base = paymentUrl(session);
    const remotePayment = await api(scope.shopId, base, options);
    validatePayment(session, remotePayment);
    if (remotePayment.status !== "paid") fail("TERMINAL_RECOVERY_REQUIRED");
    if (initiate) {
      const reserved = await transaction(async db => {
        const locked = buildStore(db);
        const result = await locked.reserveOrderRefund({ ...scope, generation: allocation.refund_generation,
          observedStatus: allocation.refund_status });
        if (result.attempt.refund_generation !== allocation.refund_generation) await query(db,
          `UPDATE stripe_terminal_payment_orders SET mollie_refund_submitted_at=NULL,
           mollie_refund_credential=NULL, mollie_refund_last_post_at=NULL
           WHERE shopid=? AND terminal_payment_id=? AND order_id=? AND refund_generation=?`,
          [scope.shopId, scope.paymentId, scope.orderId, result.attempt.refund_generation]);
        return result;
      });
      allocation = reserved.attempt;
      if (!reserved.matched) return dto(allocation);
    }
    if (!allocation.refund_status) return null;
    const generation = allocation.refund_generation;
    const persist = (id, status) => transaction(async db => dto(await buildStore(db).recordOrderRefund({
      ...scope, generation, refundId: id, refundStatus: status, authoritative: true })));
    if (allocation.amount_cents === 0) return persist(null, "succeeded");
    const path = base + "/refunds";
    let remote;
    if (allocation.mollie_refund_id) {
      remote = await api(scope.shopId, path + "/" + allocation.mollie_refund_id, options);
    } else {
      if (initiate) {
        const claim = async (credential) => {
          const saved = await query(pool, `UPDATE stripe_terminal_payment_orders
            SET mollie_refund_submitted_at=COALESCE(mollie_refund_submitted_at, NOW()),
              mollie_refund_credential=?, mollie_refund_last_post_at=NOW()
            WHERE shopid=? AND terminal_payment_id=? AND order_id=? AND refund_generation=? AND refund_status='creating'
              AND mollie_refund_id IS NULL AND (mollie_refund_submitted_at IS NULL OR (mollie_refund_credential=?
                AND mollie_refund_submitted_at > NOW()-INTERVAL 5 MINUTE
                AND mollie_refund_last_post_at < NOW()-INTERVAL 15 SECOND))`,
            [credential, scope.shopId, scope.paymentId, scope.orderId, generation, credential]);
          return saved.affectedRows === 1;
        };
        try {
          remote = await api(scope.shopId, path, { ...options, method: "POST",
            body: { amount: amount(allocation.amount_cents), metadata: refundMetadata(session, allocation) },
            idempotencyKey: keyFor(`mollie-pos-refund:${scope.shopId}:${scope.paymentId}:${scope.orderId}:${generation}`), claim });
        } catch (error) {
          // The provider definitively rejected this creation. Clearing this claim
          // permits another authorized attempt after the issue has been resolved.
          if (!allocation.mollie_refund_submitted_at && [400, 401, 403, 404, 422].includes(error.providerStatus)) {
            await query(pool, `UPDATE stripe_terminal_payment_orders SET mollie_refund_submitted_at=NULL,
         mollie_refund_credential=NULL, mollie_refund_last_post_at=NULL
              WHERE shopid=? AND terminal_payment_id=? AND order_id=? AND refund_generation=? AND mollie_refund_id IS NULL`,
              [scope.shopId, scope.paymentId, scope.orderId, generation]);
            throw error;
          }
        }
      }
      if (!remote) {
        let from;
        const seen = new Set();
        do {
          const page = await api(scope.shopId, path, { ...options, query: { limit: 250, ...(from && { from }) } });
          if (!Array.isArray(page?._embedded?.refunds)) fail("TERMINAL_RECOVERY_REQUIRED");
          remote = page._embedded.refunds.find(r => matchesMetadata(refundMetadata(session, allocation), r.metadata));
          if (remote || !page._links?.next?.href) break;
          from = new URL(page._links.next.href).searchParams.get("from");
          if (!/^re_[A-Za-z0-9]+$/.test(from) || seen.has(from)) fail("TERMINAL_RECOVERY_REQUIRED");
          seen.add(from);
        } while (from);
        if (!remote) return { refundId: null, refundStatus: "pending" };
      }
    }
    validateRefund(session, allocation, remote);
    return persist(remote.id, statuses[remote.status]);
  }
  return {
    async refund({ shopId, orderId }) {
      if (!/^[1-9]\d*$/.test(String(orderId)) || !Number.isSafeInteger(Number(orderId))) fail("TERMINAL_INVALID_INPUT");
      const [row] = await query(pool, `SELECT p.* FROM stripe_terminal_payments p JOIN stripe_terminal_payment_orders a
        ON a.shopid=p.shopid AND a.terminal_payment_id=p.id
        WHERE a.shopid=? AND a.order_id=? AND p.provider='mollie' AND p.status='succeeded' LIMIT 1`, [shopId, orderId]);
      if (!row) throw new DomainError(404, "TERMINAL_PAYMENT_NOT_FOUND", "Commande payée introuvable.");
      const allocation = await store.findOrderAllocation({ shopId, orderId, paymentId: row.id });
      if (!allocation) fail("TERMINAL_RECOVERY_REQUIRED");
      return process(row, allocation, true);
    },
    async webhook(row) {
      if (!row || row.status !== "succeeded" || row.payment_kind === "standalone") return;
      const allocations = await store.listPaymentAllocations({ shopId: row.shopid, paymentId: row.id });
      for (const allocation of allocations) {
        if (allocation.refund_status && !["failed", "canceled"].includes(allocation.refund_status)) await process(row, allocation, false);
      }
    },
  };
}
module.exports = { buildMollieTerminalRefunds, validateRefund };
