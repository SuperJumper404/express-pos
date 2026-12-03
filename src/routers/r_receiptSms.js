const express = require("express");
const { authentication, authorizeHistory } = require("../helpers/middleware/auth");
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
const scope = req => {
  const archiveId = Number(req.params.id);
  const shopId = Number(req.shopid);
  if (![archiveId, shopId].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new DomainError(404, "RECEIPT_NOT_FOUND", "Ticket introuvable.");
  }
  return { archiveId, shopId };
};
router.post("/receipt-sms/open", route(req => service.open(req.body?.token)));
router.post("/receipts/:id/sms", authentication, authorizeHistory,
  route(req => service.queue({ ...scope(req), phone: req.body?.phone, requestId: req.body?.requestId }), 202));
router.get("/receipts/:id/sms/:requestId", authentication, authorizeHistory,
  route(req => service.status({ ...scope(req), requestId: req.params.requestId })));

module.exports = { router, runReceiptSms: service.run };
