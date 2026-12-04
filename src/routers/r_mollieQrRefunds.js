const { Router } = require("express");
const { authentication, authAdmin } = require("../helpers/middleware/auth");
const DomainError = require("../helpers/domainError");
const { custom, success } = require("../helpers/response");
const { refundMollieQrOrder } = require("../services/mollieQrRefunds");

const router = Router();
router.post("/mollie/payments/qr-table/:orderId/refund", authentication, authAdmin, async (req, res) => {
  const orderId = Number(req.params.orderId);
  if (!/^[1-9]\d*$/.test(req.params.orderId) || !Number.isSafeInteger(orderId)) {
    return custom(res, 400, "Identifiant de commande invalide.");
  }
  try {
    const result = await refundMollieQrOrder(req.shopid, orderId);
    return success(res, "État du remboursement Mollie", null, result);
  } catch (error) {
    if (error instanceof DomainError) return custom(res, error.status, error.message, null, { code: error.code });
    return custom(res, 502, "Impossible de vérifier le remboursement Mollie.");
  }
});
module.exports = router;
