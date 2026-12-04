const express = require("express");
const pool = require("../config/dbPool");
const { withTransaction: transaction } = require("../helpers/withTransaction");
const { authentication, authAdmin, authorizeCashRegister } = require("../helpers/middleware/auth");
const { failed, custom } = require("../helpers/response");
const DomainError = require("../helpers/domainError");
const { buildStripeTerminalModule } = require("../modules/m_stripeTerminal");
const { buildLoyalty } = require("../modules/m_loyalty");
const { buildOrderArchiveModule } = require("../modules/m_orders");
const checkout = require("../modules/m_checkout");
const { ensurePaymentProvider } = require("../modules/m_paymentProvider");
const { getMollieConnection, requestMollie } = require("../services/mollieApi");
const { TerminalReaderError } = require("../services/stripeTerminalReaders");
const { buildMollieTerminalReaders } = require("../services/mollieTerminalReaders");
const { buildMollieTerminalPayments } = require("../services/mollieTerminalPayments");
const { buildMollieTerminalRefunds } = require("../services/mollieTerminalRefunds");
const { pickCheckoutPayload } = require("../controllers/c_stripeTerminal");

const options = { pool, transaction, buildStore: connection => buildStripeTerminalModule({ connection, provider: "mollie", loyalty: buildLoyalty() }),
  connectionInfo: getMollieConnection, api: requestMollie };
const payments = buildMollieTerminalPayments({ ...options, ensureProvider: ensurePaymentProvider, checkout,
  hideOrder: ({ shopId, orderId, connection }) => buildOrderArchiveModule({ withTransaction: work => work(connection) })
    .mArchiveOrder(orderId, undefined, shopId, { hiddenFromHistory: true, hiddenByUserId: 0, allowedStatuses: [1, 2, 3] }) });
const readers = buildMollieTerminalReaders(options);
const refunds = buildMollieTerminalRefunds(options);
const routers = express.Router();
const webhookRouter = express.Router();
const base = "/mollie/terminal";
const handle = (action, params = () => ({}), { kiosk = false, status = 200 } = {}) => async (req, res) => {
  if (!req.shopid || (kiosk ? req.sessionSubject !== "service_point" || !req.servicePointId || req.orderSource !== "borne"
    : req.sessionSubject === "service_point" || !req.id || req.access == null)) {
    return failed(res, "Accès au terminal refusé.", "TERMINAL_FORBIDDEN", 403);
  }
  try {
    const data = await action({ ...params(req), shopId: req.shopid, ...(kiosk
      ? { servicePointId: req.servicePointId } : { cashierUserId: req.id, actorUserId: req.id, userId: req.id }) });
    return custom(res, status, "Terminal mis à jour.", null, data);
  } catch (error) {
    if (error instanceof DomainError || error instanceof TerminalReaderError) {
      return failed(res, error.message, error.code, error.status || error.statusCode);
    }
    return failed(res, "Impossible de gérer le paiement terminal.", "TERMINAL_INTERNAL_ERROR", 500);
  }
};

routers.get(base + "/readers", authentication, authAdmin, handle(readers.listReaders));
routers.post(base + "/readers/refresh", authentication, authAdmin, handle(readers.refreshReaders));
routers.patch(base + "/readers/:id/assignment", authentication, authAdmin, handle(readers.assignReader, req => ({
  readerId: req.params.id, assignedUserId: req.body?.assignedUserId, assignedServicePointId: req.body?.assignedServicePointId })));
routers.patch(base + "/readers/:id/status", authentication, authAdmin, handle(readers.setReaderActive, req => ({
  readerId: req.params.id, isActive: req.body?.isActive })));
routers.get(base + "/current-reader", authentication, authorizeCashRegister, handle(readers.getCurrentReader));
routers.get(base + "/kiosk/current-reader", authentication, handle(readers.kioskReader, undefined, { kiosk: true }));
for (const [path, kind] of [["/payments", "order"], ["/standalone-payments", "standalone"], ["/kiosk/payments", "kiosk"]]) {
  const kiosk = kind === "kiosk";
  const auth = kiosk ? [authentication] : [authentication, authorizeCashRegister];
  routers.post(base + path, ...auth, handle(payments.start, req => ({ kind, ...(kiosk ? { checkoutPayload: pickCheckoutPayload(req.body) }
    : kind === "standalone" ? { amountCents: req.body?.amountCents, attemptKey: req.body?.attemptKey }
      : { orderIds: req.body?.orderIds, discountType: req.body?.discountType, discountValue: req.body?.discountValue }) }),
  { kiosk, status: kind === "standalone" ? 201 : 200 }));
  const params = req => ({ kind, paymentId: req.params.id });
  routers.get(base + path + "/:id", ...auth, handle(payments.status, params, { kiosk }));
  routers.post(base + path + "/:id/cancel", ...auth, handle(payments.cancel, params, { kiosk }));
}
routers.post(base + "/refunds/orders/:id", authentication, authAdmin, handle(refunds.refund, req => ({ orderId: req.params.id })));

webhookRouter.post("/", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
  try {
    const row = await payments.webhook({ shopId: req.query.shop, paymentId: req.query.payment, remoteId: req.body?.id });
    if (row) await refunds.webhook(row);
    return res.sendStatus(200);
  } catch (_) { return res.sendStatus(503); }
});
async function runMollieTerminalMaintenance() {
  const [rows] = await pool.query(`SELECT p.* FROM stripe_terminal_payments p WHERE p.provider='mollie'
    AND (p.mollie_last_checked_at IS NULL OR p.mollie_last_checked_at < NOW()-INTERVAL 1 MINUTE)
    AND ((p.status IN ('creating','processing') AND COALESCE(p.card_wait_started_at,p.created_at) < NOW()-INTERVAL 1 MINUTE)
      OR (p.status='succeeded' AND EXISTS (SELECT 1 FROM stripe_terminal_payment_orders a
        WHERE a.shopid=p.shopid AND a.terminal_payment_id=p.id AND a.refund_status IN ('creating','pending'))))
    ORDER BY p.mollie_last_checked_at,p.id LIMIT 25`);
  for (const row of rows) {
    const [claim] = await pool.query(`UPDATE stripe_terminal_payments SET mollie_last_checked_at=NOW()
      WHERE provider='mollie' AND shopid=? AND id=?
        AND (mollie_last_checked_at IS NULL OR mollie_last_checked_at < NOW()-INTERVAL 1 MINUTE)`, [row.shopid, row.id]);
    if (!claim.affectedRows) continue;
    try {
      if (row.status === 'succeeded') await refunds.webhook(row);
      else await payments.maintain(row);
    } catch (_) {
      console.error("V�rification du paiement Mollie � reprendre", { paymentId: row.id, shopId: row.shopid });
    }
  }
}

module.exports = { routers, webhookRouter, runMollieTerminalMaintenance };
