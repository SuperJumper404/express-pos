const express = require("express");
const cashRegisterSettlements = require("../controllers/c_cashRegisterSettlements");
const {
  authentication,
  authorizeCashRegister,
} = require("../helpers/middleware/auth");

const router = express.Router();
const splitPath = "/cash-register/orders/:id/split";

router
  .get("/cash-register/split-prepayments", authentication, authorizeCashRegister, cashRegisterSettlements.listSplitPrepayments)
  .get(splitPath, authentication, authorizeCashRegister, cashRegisterSettlements.getSplit)
  .post(`${splitPath}/parts`, authentication, authorizeCashRegister, cashRegisterSettlements.addSplitPart)
  .post(`${splitPath}/parts/:requestId/cancel`, authentication, authorizeCashRegister, cashRegisterSettlements.cancelSplitPart)
  .post(`${splitPath}/discard`, authentication, authorizeCashRegister, cashRegisterSettlements.discardSplit)
  .post(`${splitPath}/finish`, authentication, authorizeCashRegister, cashRegisterSettlements.finishSplit);

router
  .post(
    "/cash-register/settlements",
    authentication,
    authorizeCashRegister,
    cashRegisterSettlements.createSettlement,
  )
  .get(
    "/cash-register/settlements/:id",
    authentication,
    authorizeCashRegister,
    cashRegisterSettlements.getSettlement,
  );

module.exports = router;
