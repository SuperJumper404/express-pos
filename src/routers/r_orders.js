const orders = require("../controllers/c_orders");
const orderEditing = require("../controllers/c_orderEditing");
const cashClosures = require("../controllers/c_cashClosures");
const { authentication, authorizeCashRegister } = require("../helpers/middleware/auth");
const { attachOptionalCustomerSession, requireCustomerCsrfIfPresent } = require("../helpers/middleware/customerAuth");
const { buildLoyaltyPhoneCheckout } = require('../helpers/middleware/loyaltyPhoneCheckout');
const { recoverQrCheckout } = require("../modules/m_qrCheckoutRecovery");
const attachCheckoutCustomerSession = buildLoyaltyPhoneCheckout({ attachOptionalCustomerSession });
const express = require("express");
const routers = express.Router();

routers
  .get("/orders", authentication, orders.allOrder)
  .get("/cash-register/terminal-prepayments/:id", authentication, authorizeCashRegister, orders.terminalPrepayment)
  .get("/orders/:id/edit", authentication, orderEditing.getEditableOrder)
  .patch("/orders/:id/items", authentication, orderEditing.amendOrder)
  .get("/detailorder/:id", authentication, orders.detailOrder)
  .post("/orders/:id/loyalty-gift/accept", authentication, orders.acceptLoyaltyGift)
  .get("/orders/checkout/qr-table", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, authentication, recoverQrCheckout)
  .post("/orders/checkout", authentication, attachCheckoutCustomerSession, requireCustomerCsrfIfPresent, orders.checkout)
  .post("/orders/checkout/loyalty-preview", authentication, attachCheckoutCustomerSession, requireCustomerCsrfIfPresent, orders.previewLoyaltyCheckout)
  // Legacy split-write endpoints. New checkout clients must use /orders/checkout.
  .post("/orders", authentication, orders.addOrder)
  .post("/detailorder", authentication, orders.addDetailOrder)
  .post("/orders/collect/:id", authentication, orders.collectOrderPayment)
  .patch("/orders/:id", authentication, orders.updateOrder)
  .post("/orders/delete/:id", authentication, orders.deleteOrder)
  .get("/ordersbyUserId", authentication, orders.ordersbyUserId)
  .post("/orders/archive/:id", authentication, orders.archiveOrder)
  .get("/orders/archives", authentication, orders.allArchivedOrders)
  .get("/detailorder/archive/:id", authentication, orders.detailArchivedOrder)
  .get("/orderbytoken/:id", orders.orderByToken)
  .get("/reports/z/current", authentication, authorizeCashRegister, cashClosures.currentCashClosure)
  .post("/reports/z/close", authentication, authorizeCashRegister, cashClosures.closeCashClosure)
  .get("/reports/z", authentication, authorizeCashRegister, cashClosures.allCashClosures)
  .get("/reports/z/:id", authentication, authorizeCashRegister, cashClosures.cashClosureById)
  .get("/metrics", authentication, orders.metrics);
// URL : /metrics/abc123/2025-07-01/2025-07-22

// .get(
//   "/orders/archives/receipt/:id",
//   authentication,
//   orders.getReceiptTokenByOrder
// );

module.exports = routers;
