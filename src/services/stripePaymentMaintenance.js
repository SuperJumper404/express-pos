const { getStripe } = require("../config/stripe");
const { releaseExpiredReservations } = require("../modules/m_checkout");
const {
  cancelOrphanedProvisionalStripeOrder,
  findExpiredStripePayments,
  findPendingStripePayments,
  markPaymentAttemptFailed,
  markPaymentCanceled,
  markPaymentSucceeded,
} = require("../modules/m_payments");

const buildStripePaymentMaintenance = ({
  findExpiredStripePayments: findExpiredPayments,
  findPendingStripePayments: findPendingPayments = async () => [],
  getStripe: getStripeClient,
  markPaymentAttemptFailed: markAttemptFailed = async () => null,
  markPaymentSucceeded: markSucceeded,
  markPaymentCanceled: markCanceled,
  cancelOrphanedProvisionalStripeOrder: cancelOrphanedProvisional,
  releaseExpiredReservations: releaseExpired,
  logger = console,
  now = () => new Date(),
}) => async () => {
  const pendingPayments = await findPendingPayments();

  for (const payment of pendingPayments) {
    let stripeStatus = null;
    try {
      const stripe = getStripeClient();
      const paymentIntent = await stripe.paymentIntents.retrieve(
        payment.stripe_payment_intent_id,
      );
      stripeStatus = paymentIntent.status;

      if (paymentIntent.status === "succeeded") {
        const charge = paymentIntent.latest_charge
          ? await stripe.charges.retrieve(paymentIntent.latest_charge)
          : null;
        await markSucceeded(paymentIntent, charge);
      } else {
        await markAttemptFailed(paymentIntent);
      }
    } catch (error) {
      logger.error("Stripe pending payment reconciliation failed", {
        order_id: payment.order_id,
        shop_id: payment.shop_id,
        stripe_payment_intent_id: payment.stripe_payment_intent_id,
        stripe_status: stripeStatus,
        message: error.message,
      });
    }
  }

  const expiredPayments = await findExpiredPayments(now());

  for (const payment of expiredPayments) {
    let stripeStatus = null;
    try {
      if (!payment.stripe_payment_intent_id) {
        await cancelOrphanedProvisional(payment.order_id, payment.shop_id);
        continue;
      }

      const stripe = getStripeClient();
      const paymentIntent = await stripe.paymentIntents.retrieve(
        payment.stripe_payment_intent_id,
      );
      stripeStatus = paymentIntent.status;

      if (paymentIntent.status === "succeeded") {
        const charge = paymentIntent.latest_charge
          ? await stripe.charges.retrieve(paymentIntent.latest_charge)
          : null;
        await markSucceeded(paymentIntent, charge);
        continue;
      }

      if (paymentIntent.status === "processing") {
        logger.info("Stripe payment maintenance left processing payment reserved", {
          order_id: payment.order_id,
          shop_id: payment.shop_id,
          stripe_payment_intent_id: payment.stripe_payment_intent_id,
          stripe_status: paymentIntent.status,
        });
        continue;
      }

      if (paymentIntent.status === "canceled") {
        await markCanceled(payment.stripe_payment_intent_id);
        continue;
      }

      const canceledPaymentIntent = await stripe.paymentIntents.cancel(
        payment.stripe_payment_intent_id,
      );
      stripeStatus = canceledPaymentIntent && canceledPaymentIntent.status;
      if (stripeStatus !== "canceled") {
        throw new Error("Stripe did not confirm PaymentIntent cancellation");
      }
      await markCanceled(payment.stripe_payment_intent_id);
    } catch (error) {
      logger.error("Stripe payment maintenance item failed", {
        order_id: payment.order_id,
        shop_id: payment.shop_id,
        stripe_payment_intent_id: payment.stripe_payment_intent_id,
        stripe_status: stripeStatus,
        message: error.message,
      });
    }
  }

  return releaseExpired();
};

const buildNonOverlappingRunner = (task, logger = console) => {
  let running = false;
  return async () => {
    if (running) {
      logger.info("Stripe payment maintenance tick skipped; process-local run in progress");
      return { skipped: true };
    }

    running = true;
    try {
      return await task();
    } finally {
      running = false;
    }
  };
};

const runStripePaymentMaintenance = buildStripePaymentMaintenance({
  cancelOrphanedProvisionalStripeOrder,
  findExpiredStripePayments,
  findPendingStripePayments,
  getStripe,
  markPaymentAttemptFailed,
  markPaymentSucceeded,
  markPaymentCanceled,
  releaseExpiredReservations,
});

module.exports = {
  buildNonOverlappingRunner,
  buildStripePaymentMaintenance,
  runStripePaymentMaintenance,
};
