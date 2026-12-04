const { Router } = require("express");
const { authentication, authAdmin } = require("../helpers/middleware/auth");
const provider = require("../controllers/c_paymentProvider");

const router = Router();
router.use("/payments/provider", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.get("/payments/provider", authentication, authAdmin, provider.status);
router.patch("/payments/provider", authentication, authAdmin, provider.change);
router.get("/payments/provider/mollie-profiles", authentication, authAdmin, provider.profiles);
router.patch("/payments/provider/mollie-profile", authentication, authAdmin, provider.changeProfile);

module.exports = router;
