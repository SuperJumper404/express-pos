const express = require("express");
const path = require("path");
const bodyParser = require("body-parser");
const { failed } = require("./src/helpers/response");
const routerUsers = require("./src/routers/r_users");
const routerProducts = require("./src/routers/r_products");
const routerCatalogImport = require("./src/routers/r_catalogImport");
const routerCategory = require("./src/routers/r_category");
const routerStock = require("./src/routers/stocks");
const routerStockInventory = require("./src/routers/r_stockInventory");
const routerOrders = require("./src/routers/r_orders");
const routerCashRegisterSettlements = require("./src/routers/r_cashRegisterSettlements");
const routerShop = require("./src/routers/r_shop");
const routerPrinting = require("./src/routers/r_printing");
const routerStripe = require("./src/routers/r_stripe");
const routerMollie = require("./src/routers/r_mollie");
const routerMollieQr = require("./src/routers/r_mollieQr");
const routerMollieQrRefunds = require("./src/routers/r_mollieQrRefunds");
const routerMollieTerminal = require("./src/routers/r_mollieTerminal");
const { runMollieQrMaintenance } = require("./src/services/mollieQr");
const { runMollieQrRefundMaintenance } = require("./src/services/mollieQrRefunds");
const routerPaymentProvider = require("./src/routers/r_paymentProvider");
const routerCustomizations = require("./src/routers/r_customizations");
const routerServicePoints = require("./src/routers/r_servicePoints");
const routerDelivery = require("./src/routers/r_delivery");
const routerCourier = require("./src/routers/r_courier");
const routerCustomers = require("./src/routers/r_customers");
const {
  buildNonOverlappingRunner,
  runStripePaymentMaintenance,
} = require("./src/services/stripePaymentMaintenance");
const dbPool = require("./src/config/dbPool");
const { runStripeTerminalMaintenance } = require("./src/services/stripeTerminalMaintenance");
const { runStripeSettlementMaintenance } = require("./src/services/stripeSettlements");
const { waitForDatabase } = require("./src/helpers/waitForDatabase");
const { envPORT, envPUBLICIMAGEPATH } = require("./src/helpers/env");
const prefix = require("./src/config/prefix");

const fs = require("fs");

const productsPath = path.join(envPUBLICIMAGEPATH, "products");
const categoriesPath = path.join(envPUBLICIMAGEPATH, "categories");
const shopPath = path.join(envPUBLICIMAGEPATH, "shop");
const customizationChoicesPath = path.join(envPUBLICIMAGEPATH, "customization-choices");

if (!fs.existsSync(productsPath)) {
  fs.mkdirSync(productsPath, { recursive: true });
}
if (!fs.existsSync(categoriesPath)) {
  fs.mkdirSync(categoriesPath, { recursive: true });
}
if (!fs.existsSync(shopPath)) {
  fs.mkdirSync(shopPath, { recursive: true });
}
if (!fs.existsSync(customizationChoicesPath)) {
  fs.mkdirSync(customizationChoicesPath, { recursive: true });
}

const app = express();
const { buildCustomerCors, configureCustomerTrustProxy, isCustomerCorsRequest } = require("./src/helpers/customerCors");
configureCustomerTrustProxy(app);
app.use(buildCustomerCors());
const runScheduledStripePaymentMaintenance = buildNonOverlappingRunner(
  runStripePaymentMaintenance,
  console,
);

app.use((req, res, next) => {
  if (isCustomerCorsRequest(req)) return next();
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  res.header(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept, Authorization, Authentication, X-Checkout-Token",
  );
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});
app.use(
  `${prefix}/stripe/webhook`,
  bodyParser.raw({ type: "application/json" }),
  routerStripe.webhookRouter,
);
app.use(bodyParser.json({ limit: "1mb" }));
app.use(bodyParser.urlencoded({ extended: true, limit: "1mb" }));
app.use((error, req, res, next) => {
  if (error && error.type === "entity.parse.failed") {
    return failed(res, "Corps JSON invalide.", "INVALID_JSON", 400);
  }
  return next(error);
});
// Personal API is independent of any stale staff bearer carried by this browser.
app.use(`${prefix}`, routerCustomers);
const { router: routerReceiptSms, runReceiptSms } = require("./src/routers/r_receiptSms");
app.use(`${prefix}`, routerReceiptSms);
app.use(`${prefix}`, require('./src/routers/r_loyalty'));
app.use(`${prefix}/wallet/apple`, require('./src/routers/r_loyaltyWallet'));
app.use(`${prefix}/mollie/terminal/webhook`, routerMollieTerminal.webhookRouter);
app.use(`${prefix}`, require("./src/helpers/middleware/auth").authenticationIfPresent);
app.get(`${prefix}`, function (req, res) {
  res.json({ msg: "Hai" });
});
app.use(`${prefix}`, routerUsers);
app.use(`${prefix}`, routerProducts);
app.use(`${prefix}`, routerCatalogImport);
app.use(`${prefix}`, routerCategory);
app.use(`${prefix}`, routerStock);
app.use(`${prefix}`, routerStockInventory);
app.use(`${prefix}`, routerOrders);
app.use(`${prefix}`, routerCashRegisterSettlements);
app.use(`${prefix}`, routerShop);
app.use(`${prefix}`, routerPrinting);
app.use(`${prefix}`, routerStripe.routers);
app.use(`${prefix}`, routerMollie);
app.use(`${prefix}`, routerMollieQr);
app.use(`${prefix}`, routerMollieQrRefunds);
app.use(`${prefix}`, routerMollieTerminal.routers);
app.use(`${prefix}`, routerPaymentProvider);
app.use(`${prefix}`, routerCustomizations);
app.use(`${prefix}`, routerServicePoints);
app.use(`${prefix}`, routerDelivery);
app.use(`${prefix}`, routerCourier);
app.get(`${prefix}/testapi`, (req, res) => {
  res.json({ success: true, message: "API redirigée correctement 👌" });
});
console.log("Public Image Path:", envPUBLICIMAGEPATH);
app.use(
  "/api/v1/imgproducts",
  express.static(path.join(envPUBLICIMAGEPATH, "products"), {
    maxAge: "7d",
  }),
);
app.get("/api/v1/imgproducts/default.png", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "products", "default.png"));
});
app.use(
  "/api/v1/imgcategories",
  express.static(categoriesPath),
);

app.use(
  "/api/v1/imgprofile",
  express.static(path.join(envPUBLICIMAGEPATH, "shop")),
);
app.use(
  "/api/v1/imgcustomizations",
  express.static(customizationChoicesPath),
);
const startServer = async () => {
  await waitForDatabase({
    checkConnection: () => dbPool.query("SELECT 1"),
    logger: console,
  });

  const reservationReleaseTimer = setInterval(() => {
    runScheduledStripePaymentMaintenance().catch((error) => {
      console.error("Stripe payment maintenance failed", error);
    });
  }, 60 * 1000);
  reservationReleaseTimer.unref();
  const runSettlement = buildNonOverlappingRunner(runStripeSettlementMaintenance, { info() {} });
  const settlementTimer = setInterval(() => runSettlement().catch(() => {
    console.error("Stripe settlement maintenance unavailable; retrying");
  }), 15 * 1000);
  settlementTimer.unref();
  const mollieMaintenance = [
    runMollieQrMaintenance,
    runMollieQrRefundMaintenance,
    routerMollieTerminal.runMollieTerminalMaintenance,
  ].map((task) => buildNonOverlappingRunner(task, { info() {} }));
  const mollieTimer = setInterval(() => {
    for (const run of mollieMaintenance) {
      run().catch(() => console.error("Mollie payment maintenance unavailable; retrying"));
    }
  }, 60 * 1000);
  mollieTimer.unref();
  const runTerminalMaintenance = buildNonOverlappingRunner(runStripeTerminalMaintenance, { info() {} });
  const terminalTimer = setInterval(() => runTerminalMaintenance().catch(() => {
    console.error('Terminal card wait maintenance unavailable; retrying');
  }), 1000);
  terminalTimer.unref();
  const runLoyaltyMaintenance = buildNonOverlappingRunner(async () => {
    await require('./src/modules/m_loyalty').buildLoyalty().expireReservations();
    await require('./src/services/loyaltyWalletWorker').runLoyaltyWalletMaintenance();
    await require('./src/services/loyaltyCampaignWorker').runLoyaltyCampaignMaintenance();
  }, { error: () => console.error('Loyalty maintenance failed; queued changes will be retried') });
  const loyaltyTimer = setInterval(() => runLoyaltyMaintenance().catch(() => {
    console.error('Loyalty maintenance unavailable');
  }), 60 * 1000);
  loyaltyTimer.unref();
  const runSmsMaintenance = buildNonOverlappingRunner(runReceiptSms, { info() {} });
  const smsTimer = setInterval(() => runSmsMaintenance().catch(() => {
    console.error("Receipt SMS queue unavailable");
  }), 5000);
  smsTimer.unref();

  app.listen(envPORT, "0.0.0.0", () => {
    console.log(`Server is running onn  http://localhosst:${envPORT || 5005}`);
  });
};

startServer().catch((error) => {
  console.error("Database startup failed:", error);
  process.exitCode = 1;
});
