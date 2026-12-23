const DomainError = require('./domainError');
const { parseModulePermissions } = require('./staffPermissions');
const counterCheckoutHolds = new Map([
  ['counter_split_prepaid', 'split'],
  ['counter_terminal_prepaid', 'terminal'],
]);
const getCounterCheckoutHold = paymentMode => typeof paymentMode === 'string'
  ? counterCheckoutHolds.get(paymentMode.trim().toLowerCase())
  : undefined;
const counterPaymentForbidden = () => new DomainError(
  403, 'CHECKOUT_PAYMENT_FORBIDDEN', 'An authorized cashier must confirm payment or manual discounts',
);
const isCheckoutCashier = ({ sessionSubject, actor }) => {
  const permissions = actor && (parseModulePermissions(actor.module_permissions, actor.access)
    || []);
  return sessionSubject === 'staff' && actor && actor.access != null && Number(actor.status) === 1 && (Number(actor.access) === 0
    || (Number(actor.access) === 1 && permissions.includes('cashregister')));
};
const assertCheckoutPaymentAuthority = ({ paymentMode, discountValue = 0, sessionSubject, actor }) => {
  if (!getCounterCheckoutHold(paymentMode) && !String(paymentMode).toLowerCase().startsWith('counter_pay_before:')
    && Number(discountValue) === 0) return;
  if (!isCheckoutCashier({ sessionSubject, actor })) throw counterPaymentForbidden();
};
module.exports = { assertCheckoutPaymentAuthority, counterPaymentForbidden, getCounterCheckoutHold, isCheckoutCashier };
