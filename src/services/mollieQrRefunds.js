const { randomUUID } = require("node:crypto");
const pool = require("../config/dbPool");
const DomainError = require("../helpers/domainError");
const { withTransaction } = require("../helpers/withTransaction");
const { ORDER_STATUSES } = require("../helpers/orderStatus");
const { requestMollie } = require("./mollieApi");
const { verifyResource } = require("./mollieQrDomain");
const { buildLoyalty } = require("../modules/m_loyalty");

const pendingStatuses = new Set(["queued", "pending", "processing"]);
const validStatuses = new Set([...pendingStatuses, "refunded", "failed", "canceled"]);
const pendingLocalStatuses = new Set(["pending", "submitting"]);
const mismatch = () => new DomainError(409, "MOLLIE_REFUND_MISMATCH", "Le remboursement Mollie doit être vérifié.");
const notFound = () => new DomainError(404, "MOLLIE_REFUND_ORDER_NOT_FOUND", "Commande Mollie payée introuvable.");
const query = async (db, sql, params) => (await db.query(sql, params))[0];
const mode = (attempt) => ({ testMode: Boolean(Number(attempt.test_mode)), organizationId: attempt.organization_id });
const basePath = (attempt) => "/v2/payments/" + attempt.payment_id;
const refundPath = (attempt) => basePath(attempt) + "/refunds";
const amount = (cents) => ({ value: (cents / 100).toFixed(2), currency: "EUR" });

function summarizeRefunds(attempt, refunds) {
  let refundedCents = 0;
  let pending = null;
  const observed = new Set();
  const normalized = refunds.map((refund) => {
    if (refund.resource !== "refund" || !/^re_[a-z0-9]+$/i.test(refund.id || "") ||
        (refund.paymentId != null && refund.paymentId !== attempt.payment_id) ||
        (refund.mode != null && refund.mode !== (Number(attempt.test_mode) ? "test" : "live")) ||
        observed.has(refund.id) || !validStatuses.has(refund.status) ||
        refund.amount?.currency !== "EUR" || !/^\d+\.\d{2}$/.test(refund.amount.value)) throw mismatch();
    observed.add(refund.id);
    const cents = Number(refund.amount.value.replace(".", ""));
    if (!Number.isSafeInteger(cents) || cents <= 0 || cents > Number(attempt.amount_cents)) throw mismatch();
    const record = { ...refund, cents };
    if (refund.status === "refunded") refundedCents += cents;
    if (pendingStatuses.has(refund.status) && !pending) pending = record;
    return record;
  });
  const reserved = normalized.reduce((total, refund) => pendingStatuses.has(refund.status) ? total + refund.cents : total, 0);
  const remainingCents = Number(attempt.amount_cents) - refundedCents;
  if (remainingCents < reserved) throw mismatch();
  return { list: normalized, refundedCents, remainingCents, pending };
}

async function findAttempt(shopId, orderId, db = pool) {
  const [attempt] = await query(db, "SELECT * FROM mollie_qr_attempts WHERE shop_id=? AND order_id=?", [shopId, orderId]);
  if (!attempt || attempt.state !== "paid" || !/^tr_[a-z0-9]+$/i.test(attempt.payment_id || "")) throw notFound();
  return attempt;
}

async function remoteRefunds(attempt) {
  const payment = verifyResource(attempt, await requestMollie(attempt.shop_id, basePath(attempt), mode(attempt)), "payment");
  if (payment.id !== attempt.payment_id || payment.status !== "paid") throw mismatch();
  const result = await requestMollie(attempt.shop_id, refundPath(attempt), { ...mode(attempt), query: { limit: 250 } });
  if (!Array.isArray(result?._embedded?.refunds) || result._links?.next) throw mismatch();
  return summarizeRefunds(attempt, result._embedded.refunds);
}

function applySnapshot(attempt, snapshot, reserve = false) {
  return withTransaction(async (db) => {
    const [shop] = await query(db, "SELECT id FROM shop WHERE id=? FOR UPDATE", [attempt.shop_id]);
    if (!shop) throw notFound();
    const currentAttempt = await findAttempt(attempt.shop_id, attempt.order_id, db);
    if (currentAttempt.payment_id !== attempt.payment_id) throw mismatch();
    const orderTable = currentAttempt.archive_id == null ? "orders" : "archives";
    const orderId = currentAttempt.archive_id ?? currentAttempt.order_id;
    const [order] = await query(db,
      `SELECT payment_status FROM ${orderTable} WHERE shopid=? AND id=? AND payment_provider='mollie' FOR UPDATE`,
      [attempt.shop_id, orderId]);
    if (!order || !["paid", "refunded"].includes(order.payment_status)) throw notFound();

    const [existing] = await query(db, "SELECT * FROM mollie_qr_refunds WHERE order_id=? AND shop_id=? FOR UPDATE",
      [attempt.order_id, attempt.shop_id]);
    if (Number(existing?.refunded_cents || 0) > snapshot.refundedCents) throw mismatch();

    const tracked = existing?.request_key
      ? snapshot.list.find((refund) => refund.id === existing.refund_id
        || refund.metadata?.smarteat_refund_key === existing.request_key)
      : null;
    if (tracked && tracked.cents !== Number(existing.requested_cents)) throw mismatch();

    let refundId = tracked?.id || snapshot.pending?.id || existing?.refund_id || null;
    let requestKey = existing?.request_key || null;
    let requested = Number(existing?.requested_cents || 0);
    let status = "idle";

    if (snapshot.refundedCents > Number(existing?.refunded_cents || 0)) {
      const delta = snapshot.refundedCents - Number(existing?.refunded_cents || 0);
      await buildLoyalty().refundOrder({ connection: db, shopId: Number(attempt.shop_id), orderId: Number(attempt.order_id),
        refundedCents: delta, cumulativeRefundedCents: snapshot.refundedCents,
        refundKey: `mollie:${attempt.payment_id}:total:${snapshot.refundedCents}` });
    }
    if (snapshot.remainingCents === 0) {
      const finalRefund = snapshot.list.find((refund) => refund.status === "refunded");
      refundId = tracked?.id || finalRefund?.id || refundId;
      status = "succeeded";
      if (order.payment_status === "paid") {
        await query(db, `UPDATE ${orderTable} SET payment_status='refunded', status=? WHERE shopid=? AND id=?
          AND payment_provider='mollie' AND payment_status='paid'`, [ORDER_STATUSES.CANCELED, attempt.shop_id, orderId]);
      }
    } else if (snapshot.pending) {
      status = "pending";
      // An unrelated refund must not steal the identity of a previously submitted request.
      if (requestKey && !tracked) refundId = existing.refund_id;
    } else if (requestKey && pendingLocalStatuses.has(existing.status) && !tracked) {
      status = "submitting";
    } else if (tracked && ["failed", "canceled"].includes(tracked.status)) {
      status = tracked.status;
    }

    let submit = false;
    if (reserve && snapshot.remainingCents > 0 && !pendingLocalStatuses.has(status)) {
      requestKey = randomUUID();
      requested = snapshot.remainingCents;
      refundId = null;
      status = "submitting";
      submit = true;
    }

    if (existing || status !== "idle" || snapshot.refundedCents > 0) {
      await query(db, `INSERT INTO mollie_qr_refunds
        (order_id, shop_id, request_key, refund_id, requested_cents, refunded_cents, status, next_check_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 MINUTE))
        ON DUPLICATE KEY UPDATE request_key=VALUES(request_key), refund_id=VALUES(refund_id),
          requested_cents=VALUES(requested_cents), refunded_cents=VALUES(refunded_cents),
          status=VALUES(status), next_check_at=VALUES(next_check_at)`,
      [attempt.order_id, attempt.shop_id, requestKey, refundId, requested, snapshot.refundedCents, status]);
    }
    if (submit) await query(db, `UPDATE mollie_qr_refunds SET submitted_at=NULL, submitted_credential=NULL,
      last_post_at=NULL WHERE order_id=? AND shop_id=?`, [attempt.order_id, attempt.shop_id]);
    const retry = reserve && status === "submitting" && !tracked && snapshot.remainingCents === requested;
    return { submit: submit || retry, submitted: !submit && existing?.submitted_at,
      requestKey, requested, refundId, refundStatus: status === "submitting" ? "pending" : status };
  });
}

function publicResult({ refundId, refundStatus }) {
  return { refundId, refundStatus };
}

async function refundMollieQrOrder(shopId, orderId) {
  const attempt = await findAttempt(shopId, orderId);
  const snapshot = await remoteRefunds(attempt);
  const reservation = await applySnapshot(attempt, snapshot, true);
  if (!reservation.submit) return publicResult(reservation);
  const claim = async (credential) => {
    const saved = await query(pool, `UPDATE mollie_qr_refunds SET submitted_at=COALESCE(submitted_at, UTC_TIMESTAMP()),
      submitted_credential=?, last_post_at=UTC_TIMESTAMP()
      WHERE shop_id=? AND order_id=? AND request_key=? AND status='submitting' AND refund_id IS NULL
        AND (submitted_at IS NULL OR (submitted_credential=? AND submitted_at > UTC_TIMESTAMP()-INTERVAL 5 MINUTE
          AND last_post_at < UTC_TIMESTAMP()-INTERVAL 15 SECOND))`,
    [credential, shopId, orderId, reservation.requestKey, credential]);
    return saved.affectedRows === 1;
  };
  let refund;
  try {
    refund = await requestMollie(shopId, refundPath(attempt), {
      ...mode(attempt), method: "POST", idempotencyKey: reservation.requestKey, claim,
      body: { amount: amount(reservation.requested), metadata: { smarteat_refund_key: reservation.requestKey } },
    });
  } catch (error) {
    if (reservation.submitted || ![400, 401, 403, 404, 422].includes(error.providerStatus)) {
      return { refundId: null, refundStatus: "requires_action" };
    }
    await query(pool, `UPDATE mollie_qr_refunds SET status='failed' WHERE shop_id=? AND order_id=?
      AND request_key=? AND status='submitting' AND refund_id IS NULL`, [shopId, orderId, reservation.requestKey]);
    return { refundId: null, refundStatus: "failed" };
  }
  if (!refund) return publicResult(reservation);
  if (refund.metadata?.smarteat_refund_key !== reservation.requestKey) throw mismatch();
  const combined = summarizeRefunds(attempt, [...snapshot.list.filter((entry) => entry.id !== refund.id), refund]);
  return publicResult(await applySnapshot(attempt, combined));
}

async function reconcileMollieQrRefund(shopId, orderId) {
  const attempt = await findAttempt(shopId, orderId);
  return publicResult(await applySnapshot(attempt, await remoteRefunds(attempt)));
}

async function runMollieQrRefundMaintenance() {
  const selected = await query(pool, `SELECT shop_id, order_id FROM mollie_qr_refunds
    WHERE status IN ('pending', 'submitting') AND next_check_at <= UTC_TIMESTAMP()
    ORDER BY next_check_at LIMIT 20`, []);
  for (const { shop_id: shopId, order_id: orderId } of selected) {
    try {
      await reconcileMollieQrRefund(shopId, orderId);
    } catch (_) {
      await query(pool, `UPDATE mollie_qr_refunds SET next_check_at=DATE_ADD(UTC_TIMESTAMP(), INTERVAL 5 MINUTE)
        WHERE shop_id=? AND order_id=?`, [shopId, orderId]);
    }
  }
}

module.exports = { summarizeRefunds, refundMollieQrOrder, reconcileMollieQrRefund, runMollieQrRefundMaintenance };
