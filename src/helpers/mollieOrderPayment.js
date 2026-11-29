const DomainError = require("./domainError");

const isMolliePayment = (order) => ["mollie", "mollie_terminal"].includes(order.payment_provider);

function assertMollieOrderSettled(order) {
  if (isMolliePayment(order) && order.payment_status === "requires_payment") {
    throw new DomainError(409, "MOLLIE_PAYMENT_NOT_SETTLED", "Vérifiez d’abord le résultat du paiement Mollie.");
  }
}

module.exports = { isMolliePayment, assertMollieOrderSettled };
