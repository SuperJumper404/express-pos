const assert = require("assert");
const {
  CANONICAL_PAYMENT_METHODS,
  normalizePaymentMethod,
  normalizePaymentMethods,
} = require("../src/helpers/paymentMethod");

assert.strictEqual(normalizePaymentMethod("carte bancaire"), "Carte bancaire");
assert.strictEqual(normalizePaymentMethod("CB"), "Carte bancaire");
assert.strictEqual(normalizePaymentMethod("especes"), "Espèces");
assert.strictEqual(normalizePaymentMethod("Tickets Restaurants"), "Ticket restaurant");
assert.strictEqual(normalizePaymentMethod("cheques"), "Chèque");
assert.strictEqual(normalizePaymentMethod("stripe", "stripe"), "Stripe");
assert.strictEqual(normalizePaymentMethod("stripe_terminal", "stripe_terminal"), "TPE Stripe");
assert.strictEqual(normalizePaymentMethod("carte bancaire", "stripe"), "Stripe");
assert.strictEqual(normalizePaymentMethod("Paiement inhabituel"), "Carte bancaire");
assert.deepStrictEqual(normalizePaymentMethods(["CB", "carte bancaire", "Especes"]), [
  "Carte bancaire",
  "Espèces",
]);
assert.deepStrictEqual(CANONICAL_PAYMENT_METHODS, [
  "Carte bancaire",
  "Stripe",
  "TPE Stripe",
  "Espèces",
  "Chèque",
  "Ticket restaurant",
]);

assert.strictEqual(normalizePaymentMethod("Apple Pay", "mollie"), "Mollie");
assert.strictEqual(normalizePaymentMethod("Mollie"), "Mollie");
const { buildCashReconciliation } = require("../src/helpers/cashReconciliation");
assert.strictEqual(buildCashReconciliation({ payments_summary: [
  { payment: "TPE Mollie", total: 10 }, { payment: "Mollie", total: 20 },
] }).expected_card_cents, 1000);

console.log("payment method standardization tests passed");
