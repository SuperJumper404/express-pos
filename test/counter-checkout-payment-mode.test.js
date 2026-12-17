const assert = require("assert");
const {
  normalizeCheckoutRequestBody,
  resolveCheckoutPaymentState,
} = require("../src/modules/m_checkout");

assert.deepStrictEqual(resolveCheckoutPaymentState("stripe"), {
  payment: "Stripe",
  payment_status: "requires_payment",
  payment_provider: "stripe",
});

assert.deepStrictEqual(resolveCheckoutPaymentState("cash"), {
  payment: "Espèces",
  payment_status: "unpaid",
  payment_provider: null,
});

assert.deepStrictEqual(resolveCheckoutPaymentState("counter_pay_before:Espèces"), {
  payment: "Espèces",
  payment_status: "paid",
  payment_provider: "counter",
});

assert.deepStrictEqual(resolveCheckoutPaymentState("counter_pay_before:Carte bancaire"), {
  payment: "Carte bancaire",
  payment_status: "paid",
  payment_provider: "counter",
});

for (const [mode, payment] of [
  ["counter_split_prepaid", "Mixte"],
  ["counter_terminal_prepaid", "Carte bancaire"],
]) {
  const submittedMode = ` ${mode.toUpperCase()} `;
  assert.deepStrictEqual(resolveCheckoutPaymentState(submittedMode), {
    payment,
    payment_status: "unpaid",
    payment_provider: "counter",
  });
  assert.strictEqual(normalizeCheckoutRequestBody({ payment_mode: submittedMode }).paymentMode, submittedMode);
  assert.throws(() => normalizeCheckoutRequestBody({ payment: submittedMode }), {
    code: "CHECKOUT_REQUEST_INVALID",
    field: "payment_mode",
  });
}

console.log("counter checkout payment mode tests passed");
