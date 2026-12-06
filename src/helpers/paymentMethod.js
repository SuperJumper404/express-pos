const CANONICAL_PAYMENT_METHODS = Object.freeze([
  "Carte bancaire",
  "Stripe",
  "TPE Stripe",
  "Espèces",
  "Chèque",
  "Ticket restaurant",
]);
const LOYALTY_PAYMENT_METHOD = "Récompense fidélité";

const foldPaymentText = (value) => String(value || "")
  .trim()
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/\s+/g, " ");

const normalizePaymentMethod = (payment, provider) => {
  const paymentKey = foldPaymentText(payment);
  const providerKey = foldPaymentText(provider);
  if (providerKey === "loyalty") return LOYALTY_PAYMENT_METHOD;

  if (providerKey === "mollie_terminal" || paymentKey.includes("tpe mollie")) return "TPE Mollie";
  if (
    providerKey.includes("stripe terminal")
    || providerKey.includes("stripe_terminal")
    || paymentKey.includes("stripe terminal")
    || paymentKey.includes("stripe_terminal")
    || paymentKey.includes("tpe stripe")
  ) {
    return "TPE Stripe";
  }
  if (providerKey === "mollie" || paymentKey === "mollie") return "Mollie";
  if (providerKey.includes("stripe") || paymentKey.includes("stripe")) {
    return "Stripe";
  }
  if (["carte", "carte bancaire", "cb", "carte bleu", "card", "credit card"]
    .includes(paymentKey)) {
    return "Carte bancaire";
  }
  if (["espece", "especes", "cash"].includes(paymentKey)) {
    return "Espèces";
  }
  if (paymentKey === "mixte") return "Mixte";
  if (["cheque", "cheques"].includes(paymentKey)) {
    return "Chèque";
  }
  if ([
    "ticket",
    "ticket resto",
    "ticket restaurant",
    "tickets resto",
    "tickets restaurants",
    "tickets restaurant",
  ].includes(paymentKey)) {
    return "Ticket restaurant";
  }
  return paymentKey ? "Carte bancaire" : "";
};

const normalizePaymentMethods = (methods) => [...new Set(
  (Array.isArray(methods) ? methods : [])
    .map((method) => normalizePaymentMethod(method))
    .filter(Boolean),
)];

const orderPaymentEntries = (order = {}) => {
  const { payment_parts: savedParts } = order;
  const parts = typeof savedParts === "string" ? JSON.parse(savedParts) : savedParts;
  if (!Array.isArray(parts) || !parts.length) return [order];
  return parts.map(({ paymentMethod, amountCents }) => ({
    ...order, subtotal: amountCents / 100, payment: paymentMethod, payment_provider: null,
  }));
};

module.exports = {
  CANONICAL_PAYMENT_METHODS,
  LOYALTY_PAYMENT_METHOD,
  normalizePaymentMethod,
  normalizePaymentMethods,
  orderPaymentEntries,
};
