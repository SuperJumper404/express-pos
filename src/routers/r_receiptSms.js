const express = require("express");
const { authentication, authorizeCashRegister, authorizeHistory } = require("../helpers/middleware/auth");
const { buildReceiptSms } = require("../services/receiptSms");
const DomainError = require("../helpers/domainError");
const { custom } = require("../helpers/response");

const service = buildReceiptSms();
const router = express.Router();
const route = (action, successStatus = 200) => async (req, res) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  try {
    return custom(res, successStatus, "Ticket de caisse.", null, await action(req));
  } catch (error) {
    if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
    console.error("Receipt SMS request failed", { code: error.code });
    return custom(res, 500, "Une erreur est survenue. Réessayez.", null, { code: "RECEIPT_SMS_ERROR" });
  }
};
const scope = (req, field) => {
  const id = Number(req.params.id);
  const shopId = Number(req.shopid);
  if (![id, shopId].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new DomainError(404, "RECEIPT_NOT_FOUND", "Ticket introuvable.");
  }
  return { [field]: id, shopId };
};
router.post("/receipt-sms/open", route(req => service.open(req.body?.token)));
for (const [path, field, authorize] of [
  ["/receipts/:id/sms", "archiveId", authorizeHistory],
  ["/cash-register/settlements/:id/sms", "settlementId", authorizeCashRegister],
  ["/terminal-payments/:id/sms", "terminalPaymentId", authorizeHistory],
]) {
  router.post(path, authentication, authorize,
    route(req => service.queue({ ...scope(req, field), phone: req.body?.phone, requestId: req.body?.requestId }), 202));
  router.get(`${path}/:requestId`, authentication, authorize,
    route(req => service.status({ ...scope(req, field), requestId: req.params.requestId })));
}

module.exports = { router, runReceiptSms: service.run };
