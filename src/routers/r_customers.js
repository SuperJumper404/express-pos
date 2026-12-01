const express = require("express");

const buildCustomersRouter = ({ controller = require("../controllers/c_customers").buildCustomersController(),
  customerAuthController = require("../controllers/c_customers").buildCustomerAuthController(),
  phoneController = require('../controllers/c_customerPhone').buildCustomerPhoneController(),
  personalController = require("../controllers/c_customers").buildPersonalCustomersController(),
  customerMiddleware = require("../helpers/middleware/customerAuth"),
  authentication = require("../helpers/middleware/auth").authentication } = {}) => {
  const router = express.Router();
  const { requireCustomerSession, requireCustomerCsrf } = customerMiddleware;
  const directory = require('../controllers/c_clientDirectory').buildClientDirectoryController();
  router.post('/clients/resolve-phone', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, authentication, phoneController.resolve);
  router.get('/clients', authentication, directory.list);
  router.post('/clients', authentication, directory.create);
  router.get('/clients/export', authentication, directory.exportCsv);
  router.get('/clients/:id', authentication, directory.detail);
  router.patch('/clients/:id', authentication, directory.updateContact);
  router.get('/clients/:id/addresses', authentication, directory.addresses);
  router.get('/clients/:id/addresses/:addressId', authentication, directory.addressDisplay);
  router.post('/clients/reconcile', authentication, directory.reconcile);
  router.post('/clients/contacts/:contactKey/link', authentication, directory.linkContact);
  router.get("/customer-auth/channels", customerAuthController.channels);
  router.post("/customer-auth/challenges", customerAuthController.requestChallenge);
  router.post("/customer-auth/verify", customerAuthController.verify);
  router.get("/customer-auth/session", requireCustomerSession, customerAuthController.session);
  router.post("/customer-auth/logout", requireCustomerSession, requireCustomerCsrf, customerAuthController.logout);
  router.post("/customer-auth/link/challenges", requireCustomerSession, requireCustomerCsrf, customerAuthController.requestLinkChallenge);
  router.post("/customer-auth/link/verify", requireCustomerSession, requireCustomerCsrf, customerAuthController.verifyLink);
  router.get("/customer/profile", requireCustomerSession, personalController.getProfile);
  router.get("/customer/addresses", requireCustomerSession, personalController.listAddresses);
  router.post("/customer/addresses", requireCustomerSession, requireCustomerCsrf, personalController.saveAddress);
  router.patch("/customer/addresses/:addressId", requireCustomerSession, requireCustomerCsrf, personalController.saveAddress);
  router.delete("/customer/addresses/:addressId", requireCustomerSession, requireCustomerCsrf, personalController.deleteAddress);
  router.post("/customer/address-resolutions", requireCustomerSession, requireCustomerCsrf, personalController.resolveAddress);
  router.post("/customer/address-suggestions", requireCustomerSession, requireCustomerCsrf, personalController.suggestAddresses);
  router.get("/delivery/customers", authentication, controller.searchProfiles);
  router.post("/delivery/customers", authentication, controller.createProfile);
  router.get("/delivery/customers/:customerId/addresses", authentication, controller.listAddresses);
  router.post("/delivery/customers/:customerId/addresses", authentication, controller.saveAddress);
  router.patch("/delivery/customers/:customerId/addresses/:addressId", authentication, controller.saveAddress);
  router.delete("/delivery/customers/:customerId/addresses/:addressId", authentication, controller.deleteAddress);
  router.post("/delivery/customers/:customerId/addresses/:addressId/resolve", authentication, controller.resolveStoredAddress);
  return router;
};

module.exports = buildCustomersRouter();
module.exports.buildCustomersRouter = buildCustomersRouter;
