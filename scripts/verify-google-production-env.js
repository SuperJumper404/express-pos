const { X509Certificate, createPrivateKey, createPublicKey } = require("node:crypto");
const { isIP } = require("node:net");
const { readMollieConfig } = require("../src/services/mollieOAuth");

const env = process.env;
const missing = [];
const check = (name, valid) => { if (!valid) missing.push(name); };
const configured = key => Boolean(env[key]?.trim()) && !env[key].startsWith("encrypted:");
const productionOrigins = ["https://caisse.smarteat.fr", "https://app.smarteat.fr"];
const allowedOrigins = (env.CUSTOMER_ALLOWED_ORIGINS || "").split(",").map(value => value.trim());

for (const key of ["DATABASE_URL", "MYSQL_ROOT_PASSWORD", "GOOGLE_PLACES_API_KEY",
  "APPLE_WALLET_PASS_TYPE_ID", "APPLE_WALLET_TEAM_ID", "TEXTBEE_API_KEY"]) {
  check(key, configured(key));
}
for (const key of ["DELIVERY_TOKEN_SECRET", "CUSTOMER_AUTH_SECRET", "RECEIPT_SMS_LINK_SECRET"]) {
  check(key, configured(key) && Buffer.byteLength(env[key]) >= 32);
}
check("Customer session signing key separation", env.CUSTOMER_AUTH_SECRET !== env.JWTKEY);
check("CUSTOMER_TRUSTED_PROXIES", configured("CUSTOMER_TRUSTED_PROXIES")
  && env.CUSTOMER_TRUSTED_PROXIES.split(",").every(value => isIP(value.trim())));
check("CUSTOMER_ALLOWED_ORIGINS", productionOrigins.every(origin => allowedOrigins.includes(origin))
  && allowedOrigins.every(origin => productionOrigins.includes(origin)));
check("RECEIPT_SMS_PUBLIC_ORIGIN", productionOrigins.includes(env.RECEIPT_SMS_PUBLIC_ORIGIN));
check("RECEIPT_SMS_TEST_RECIPIENTS", !env.RECEIPT_SMS_TEST_RECIPIENTS?.trim());
check("TEXTBEE_BASE_URL", env.TEXTBEE_BASE_URL === "https://sms.smarteat.fr");

const mollie = readMollieConfig(env);
check("Mollie OAuth", mollie?.redirectUri === "https://api.smarteat.fr/baseurl/api/v1/mollie/oauth/callback"
  && productionOrigins.some(origin => mollie.returnUrl === origin + "/settings"));
check("Mollie checkout", mollie?.checkoutConfigured && env.MOLLIE_TEST_MODE === "false"
  && productionOrigins.some(origin => env.MOLLIE_QR_RETURN_URL === origin + "/cart")
  && env.MOLLIE_QR_WEBHOOK_BASE_URL === "https://api.smarteat.fr/baseurl/api/v1/mollie/payments/qr-table/webhook");

check("LOYALTY_WALLET_MODE", env.LOYALTY_WALLET_MODE === "production");
check("LOYALTY_OFFERS_BASE_URL", productionOrigins.includes(env.LOYALTY_OFFERS_BASE_URL));
check("APPLE_WALLET_WEB_SERVICE_URL", env.APPLE_WALLET_WEB_SERVICE_URL === "https://api.smarteat.fr/baseurl/api/v1/wallet/apple");
try {
  const certificate = new X509Certificate(Buffer.from(env.APPLE_WALLET_CERTIFICATE_BASE64, "base64"));
  const intermediate = new X509Certificate(Buffer.from(env.APPLE_WALLET_WWDR_BASE64, "base64"));
  const key = createPrivateKey({ key: Buffer.from(env.APPLE_WALLET_KEY_BASE64, "base64"),
    passphrase: env.APPLE_WALLET_KEY_PASSPHRASE });
  const now = Date.now();
  check("Apple Wallet signing material", [certificate, intermediate].every(item =>
    Date.parse(item.validFrom) <= now && now < Date.parse(item.validTo))
    && certificate.verify(intermediate.publicKey)
    && certificate.publicKey.equals(createPublicKey(key)));
} catch (_) {
  missing.push("Apple Wallet signing material");
}

if (missing.length) {
  console.error("Production configuration missing or invalid: " + missing.join(", "));
  process.exitCode = 1;
} else {
  console.log("Google VM production configuration verified: delivery, customer sessions, Apple Wallet, Mollie and TextBee.");
  const twilio = (env.RECEIPT_SMS_TWILIO_ACCOUNT_SID || env.CUSTOMER_SMS_TWILIO_ACCOUNT_SID)
    && (env.RECEIPT_SMS_TWILIO_AUTH_TOKEN || env.CUSTOMER_SMS_TWILIO_AUTH_TOKEN)
    && (env.RECEIPT_SMS_TWILIO_FROM || env.CUSTOMER_SMS_FROM);
  console.log("Receipt SMS Twilio fallback: " + (twilio ? "configured" : "not configured") + ".");
}
