const DomainError = require('../helpers/domainError');
const { invalid, giftProgramView } = require('../helpers/loyalty');
const { custom, failed } = require('../helpers/response');
const { buildLoyaltyPhoneSession, rawLoyaltyPhoneToken, setLoyaltyPhoneCookie, cookiePolicy } = require('../helpers/loyaltyPhoneSession');
const { rawCustomerToken } = require('../helpers/middleware/customerAuth');
const shopFor = req => {
  const query = req.query || {};
  if (Object.keys(query).some(key => key !== 'shopId') || typeof query.shopId !== 'string' || !/^[1-9]\d{0,9}$/.test(query.shopId) || Number(query.shopId) > 2147483647) throw invalid();
  return Number(query.shopId);
};
const fields = (req, allowed) => {
  const body = req.body || {};
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) throw invalid(); return body;
};
const denied = code => new DomainError(code === 'LOYALTY_SESSION_INVALID' ? 401 : 403, code, 'Loyalty access refused');
const buildLoyaltyPhoneController = ({ loyalty = require('../modules/m_loyalty').buildLoyalty(), sessions = buildLoyaltyPhoneSession(),
  customerSessions = require('../helpers/customerSession').buildCustomerSession(),
  tableContext = require('../helpers/middleware/loyaltyTableContext').buildLoyaltyTableContext(),
  access = require('../helpers/middleware/loyaltyAccess').buildLoyaltyAccess(), wallet, allowedOrigins } = {}) => {
  const originAllowed = req => (allowedOrigins === undefined ? require('../helpers/env').getCustomerSessionConfig().allowedOrigins : allowedOrigins).includes(req.headers.origin);
  const sessionFor = (req, shopId) => sessions.read({ rawToken: rawLoyaltyPhoneToken(req, shopId), shopId });
  const memberFor = async (shopId, session, { required = true } = {}) => {
    const member = session && await loyalty.getMember({ shopId, customerId: session.customerId });
    if (member && member.id === session.memberId) return member;
    if (required) throw denied('LOYALTY_SESSION_INVALID');
    return null;
  };
  const mutateSession = (req, shopId) => {
    const session = sessionFor(req, shopId);
    if (!session) throw denied('LOYALTY_SESSION_INVALID');
    if (!sessions.verifyCsrf({ session, token: req.headers['x-csrf-token'], origin: req.headers.origin })) throw denied('LOYALTY_CSRF_FORBIDDEN');
    return session;
  };
  const endpoint = work => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const shopId = shopFor(req);
      if (!cookiePolicy(req, shopId)) throw new DomainError(503, 'LOYALTY_UNAVAILABLE', 'Secure loyalty session unavailable');
      return custom(res, 200, 'OK', null, await work(req, res, shopId));
    }
    catch (error) { return error instanceof DomainError ? failed(res, error.message, error.code, error.status) : failed(res, 'Loyalty unavailable', 'LOYALTY_UNAVAILABLE', 503); }
  };
  return {
    read: endpoint(async (req, res, shopId) => {
      const session = sessionFor(req, shopId);
      const member = await memberFor(shopId, session, { required: false });
      return { member, program: member ? member.program : giftProgramView(await loyalty.getProgram({ shopId })), session: member ? sessions.describe(session) : null,
        canEnroll: !!await tableContext.read({ shopId, token: req.headers['x-table-session'] }) };
    }),
    enroll: endpoint(async (req, res, shopId) => {
      if (!originAllowed(req)) throw denied('LOYALTY_FORBIDDEN');
      const body = fields(req, ['phone', 'countryCode', 'marketingConsent', 'restoreOnly']);
      if (body.restoreOnly !== undefined && typeof body.restoreOnly !== 'boolean') throw invalid();
      const table = await tableContext.read({ shopId, token: req.headers['x-table-session'] });
      if (!table) throw denied('LOYALTY_TABLE_REQUIRED');
      await access.lookupQuota({ shopId, actorKey: `phone-ip:${req.ip}`, audience: 'kiosk' });
      await access.lookupQuota({ shopId, actorKey: `phone-table:${table.servicePointId}`, audience: 'staff' });
      const rawToken = req.headers['x-csrf-token'] && rawCustomerToken(req);
      const customer = rawToken ? await customerSessions.read({ rawToken, shopId }) : null;
      const verifiedSessionId = customer && customerSessions.verifyCsrf({
        session: customer, token: req.headers['x-csrf-token'], origin: req.headers.origin,
      }) ? customer.id : null;
      const loyaltySession = body.restoreOnly ? sessionFor(req, shopId) : null;
      const { member, customerId } = await loyalty.enrollPhone({ shopId, ...body,
        ...(verifiedSessionId && { verifiedSessionId }), ...(loyaltySession && { loyaltySession }) });
      if (!member) return { member: null, program: giftProgramView(await loyalty.getProgram({ shopId })), session: null, canEnroll: true };
      if (loyaltySession && loyaltySession.memberId === member.id && String(loyaltySession.customerId) === String(customerId)) {
        return { member, program: member.program, session: sessions.describe(loyaltySession), canEnroll: true };
      }
      const issued = sessions.create({ shopId, customerId, memberId: member.id });
      setLoyaltyPhoneCookie(req, res, issued);
      return { member, program: member.program, session: issued.session, canEnroll: true };
    }),
    preferences: endpoint(async (req, res, shopId) => {
      const session = mutateSession(req, shopId); const { marketingConsent } = fields(req, ['marketingConsent']);
      if (typeof marketingConsent !== 'boolean') throw invalid();
      await memberFor(shopId, session);
      const member = await loyalty.setMarketingConsent({ shopId, customerId: session.customerId, marketingConsent });
      return { member, program: member.program, session: sessions.describe(session) };
    }),
    wallet: endpoint(async (req, res, shopId) => {
      const session = mutateSession(req, shopId); fields(req, []);
      const provider = req.params.provider; if (!['apple', 'google'].includes(provider)) throw invalid();
      const member = await memberFor(shopId, session);
      return (wallet || require('../services/loyaltyWallet').buildLoyaltyWallet()).issueWallet({ shopId, provider, member, program: member.program });
    }),
  };
};
module.exports = { buildLoyaltyPhoneController };
