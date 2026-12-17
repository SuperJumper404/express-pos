const crypto = require('crypto');
const { normalizeLoyaltyLookup, generateCardNumber } = require('../helpers/loyaltyIdentity');
const DomainError = require('../helpers/domainError');
const { normalizeProgram, earnedPoints, rewardDiscount, evaluateLoyaltyReward, refundRestitution, allocateDiscount, integer, invalid, giftProgramView } = require('../helpers/loyalty');
const { ORDER_STATUSES } = require('../helpers/orderStatus');
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const sqlTime = date => new Date(date).toISOString().slice(0, 19).replace('T', ' ');
const missing = () => new DomainError(404, 'LOYALTY_NOT_FOUND', 'Loyalty membership not found');
const conflict = (code, message) => new DomainError(409, code, message);
const scopeValid = ({ shopId }) => integer(shopId, 1, 2147483647);
const orderValid = value => integer(Number(value), 1, 2147483647);
const eventValid = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,150}$/.test(value)) throw invalid();
  return value;
};
const pendingCard = member => member?.card_state === 'pending';
const protectedCard = member => pendingCard(member) || member?.card_state === 'verified';
const phoneVerificationRequired = () => new DomainError(403, 'LOYALTY_PHONE_VERIFICATION_REQUIRED', 'Vérifiez votre numéro pour accéder à vos points.');
const giftUnavailable = () => conflict('LOYALTY_GIFT_UNAVAILABLE', 'Ce cadeau fidélité n’est plus disponible pour cette commande.');
const giftCustomerRequired = () => conflict('LOYALTY_GIFT_CUSTOMER_REQUIRED', 'Cette commande n’est pas associée à un client avec des points fidélité.');
const giftView = ({ id, name, points, productId, conditions }) => ({ id, name, points, productId, conditions });
const giftRequestView = (request, canAccept = false) => {
  const { id: rewardId, ...offer } = giftView(parse(request.reward_snapshot));
  return { rewardId, ...offer, status: request.status, canAccept };
};

const buildSqlLoyaltyRepository = ({ pool = require('../config/dbPool') } = {}) => ({
  resolvePhoneProfile: scope => {
    const phone = require('./m_customerPhone');
    return phone.buildCustomerPhoneService({ repository: phone.buildSqlCustomerPhoneRepository({ pool }) }).resolve(scope);
  },
  async lockShop({ shopId, connection }) {
    const [[row]] = await connection.query('SELECT id FROM shop WHERE id=? FOR UPDATE', [shopId]);
    if (!row) throw missing();
  },
  async program({ shopId, connection }) {
    const [[row]] = await connection.query('SELECT config,version,wallet_asset_version FROM loyalty_programs WHERE shopid=?', [shopId]); return row;
  },
  async activeGiftProducts({ shopId, productIds, connection, lock = false }) {
    const [rows] = await connection.query(`SELECT id FROM products
      WHERE shopid=? AND id IN (?) AND archived=0 AND is_hidden=0 AND sale_unit='unit'
      ORDER BY id${lock ? ' FOR SHARE' : ''}`, [shopId, productIds]);
    return rows.map(({ id }) => Number(id));
  },
  async giftRequest({ shopId, orderId, connection, lock = false }) {
    const [[row]] = await connection.query(`SELECT status,reward_snapshot,CAST(customer_id AS CHAR) AS customer_id
      FROM loyalty_gift_requests WHERE shopid=? AND order_id=?${lock ? ' FOR UPDATE' : ''}`, [shopId, orderId]);
    return row;
  },
  insertGiftRequest: ({ shopId, orderId, customerId, reward, connection }) => connection.query(`INSERT INTO loyalty_gift_requests
    (shopid,order_id,customer_id,reward_snapshot) VALUES (?,?,?,?)`, [shopId, orderId, customerId, JSON.stringify(reward)]),
  acceptGiftRequest: ({ shopId, orderId, memberId, actorId, connection }) => connection.query(`UPDATE loyalty_gift_requests
    SET status='accepted',member_id=?,accepted_by=?,accepted_at=UTC_TIMESTAMP() WHERE shopid=? AND order_id=?`,
  [memberId, actorId, shopId, orderId]),
  async saveProgram({ shopId, program, connection }) {
    await connection.query(`INSERT INTO loyalty_programs (shopid,config) VALUES (?,?) ON DUPLICATE KEY UPDATE
      config=VALUES(config),version=version+1,updated_at=UTC_TIMESTAMP()`, [shopId, JSON.stringify(program)]);
    const [members] = await connection.query("SELECT id,revision FROM loyalty_members WHERE shopid=? AND card_state<>'pending' FOR UPDATE", [shopId]);
    for (const member of members) {
      await connection.query('UPDATE loyalty_members SET revision=revision+1 WHERE shopid=? AND id=?', [shopId, member.id]);
      await this.enqueue({ shopId, memberId: member.id, revision: Number(member.revision) + 1, connection });
    }
  },
  async customer({ shopId, customerId, connection }) {
    const [[row]] = await connection.query('SELECT CAST(id AS CHAR) AS id,contact_phone FROM customers WHERE shopid=? AND id=? FOR UPDATE', [shopId, customerId]); return row;
  },
  async member({ shopId, memberId, customerId, qr, connection, lock = true }) {
    const column = memberId ? 'id' : customerId ? 'customer_id' : 'qr';
    const [[row]] = await connection.query(`SELECT *, CAST(customer_id AS CHAR) AS customer_id FROM loyalty_members WHERE shopid=? AND ${column}=?${lock ? ' FOR UPDATE' : ''}`, [shopId, memberId || customerId || qr]);
    return row && { ...row, balance: Number(row.balance), reserved: Number(row.reserved), revision: Number(row.revision) };
  },
  insertMember: ({ id, shopid, customer_id, qr, phone_e164 = null, card_state = 'legacy', connection }) => connection.query(
    'INSERT INTO loyalty_members (id,shopid,customer_id,qr,phone_e164,card_state,created_at,updated_at) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP())',
    [id, shopid, customer_id, qr, phone_e164, card_state]),
  activateMember: ({ shopId, memberId, connection }) => connection.query(
    "UPDATE loyalty_members SET card_state='verified',updated_at=UTC_TIMESTAMP() WHERE shopid=? AND id=? AND card_state='pending'", [shopId, memberId]),
  async hasVerifiedPhoneSession({ shopId, customerId, sessionId, phone, connection }) {
    const [[row]] = await connection.query(`SELECT 1 AS verified FROM customer_sessions s
      JOIN customer_otp_challenges c ON c.shopid=s.shopid AND c.id=s.verified_challenge_id AND c.verified_customer_id=s.customer_id
      WHERE s.shopid=? AND s.customer_id=? AND s.id=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP()
        AND c.channel IN ('sms','whatsapp') AND c.destination=? AND c.verified_at IS NOT NULL AND c.consumed_at IS NOT NULL FOR SHARE`,
    [shopId, customerId, sessionId, phone]);
    return Boolean(row);
  },
  async setCardNumber({ shopId, memberId, cardNumber, connection }) {
    const [result] = await connection.query('UPDATE loyalty_members SET card_number=?,revision=revision+1 WHERE shopid=? AND id=? AND card_number IS NULL', [cardNumber, shopId, memberId]);
    if (result.affectedRows) await connection.query(`INSERT IGNORE INTO loyalty_wallet_jobs (shopid,member_id,revision,next_attempt_at,created_at)
      SELECT shopid,id,revision,UTC_TIMESTAMP(),UTC_TIMESTAMP() FROM loyalty_members WHERE shopid=? AND id=?`, [shopId, memberId]);
  },
  setMarketingConsent: ({ shopId, memberId, marketingConsent, connection }) => connection.query(`UPDATE loyalty_members SET marketing_consent=?,marketing_consent_at=UTC_TIMESTAMP(3),wallet_message=IF(?,'',wallet_message),
    marketing_consent_version=marketing_consent_version+1 WHERE shopid=? AND id=?`, [marketingConsent, !marketingConsent, shopId, memberId]),
  async lookupMembers({ shopId, kind, value, connection }) {
    const [rows] = kind === 'phone' ? await connection.query(`SELECT DISTINCT m.id FROM loyalty_members m
      JOIN customers c ON c.shopid=m.shopid AND c.id=m.customer_id WHERE m.shopid=? AND (
        m.phone_e164=? OR EXISTS(SELECT 1 FROM customer_identities i WHERE i.shopid=c.shopid AND i.customer_id=c.id AND i.channel IN ('sms','whatsapp') AND i.destination=? AND i.verified_at IS NOT NULL)
        OR EXISTS(SELECT 1 FROM customer_account_identities i WHERE i.account_id=c.global_customer_id AND i.channel='phone' AND i.destination=? AND i.verified_at IS NOT NULL)) LIMIT 2`, [shopId, value, value, value])
      : await connection.query(`SELECT id FROM loyalty_members WHERE shopid=? AND ${kind === 'card' ? 'card_number' : 'qr'}=? LIMIT 2`, [shopId, value]);
    return rows;
  },
  saveMember: ({ id, shopid, balance, reserved, revision, connection }) => connection.query(
    'UPDATE loyalty_members SET balance=?,reserved=?,revision=?,updated_at=UTC_TIMESTAMP() WHERE shopid=? AND id=?', [balance, reserved, revision, shopid, id]),
  async history({ shopId, memberId, connection }) {
    const [rows] = await connection.query(`SELECT CAST(id AS CHAR) AS id,kind,points,reason,order_id AS orderId,
      DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%sZ') AS createdAt FROM loyalty_ledger WHERE shopid=? AND member_id=? ORDER BY id DESC LIMIT 100`, [shopId, memberId]);
    return rows.map(row => ({ ...row, points: Number(row.points) }));
  },
  async members({ shopId, page = 1, pageSize = 25, search = '', connection }) {
    const pattern = `%${search.replace(/[!%_]/g, '!$&')}%`;
    const from = `FROM loyalty_members m JOIN customers c ON c.shopid=m.shopid AND c.id=m.customer_id WHERE m.shopid=? AND m.card_state<>'pending'
      ${search ? "AND (c.name LIKE ? ESCAPE '!' OR c.contact_phone LIKE ? ESCAPE '!' OR m.card_number LIKE ? ESCAPE '!')" : ''}`;
    const params = search ? [shopId, pattern, pattern, pattern] : [shopId];
    const [[count]] = await connection.query(`SELECT COUNT(*) AS total ${from}`, params);
    const [rows] = await connection.query(`SELECT m.id,CAST(m.customer_id AS CHAR) AS customerId,c.name,c.contact_phone AS phone,m.card_number AS cardNumber,m.balance,m.reserved,
      EXISTS(SELECT 1 FROM loyalty_wallet_passes p JOIN loyalty_wallet_registrations r ON r.serial=p.serial WHERE p.shopid=m.shopid AND p.member_id=m.id AND p.provider='apple') AS walletRegistered
      ${from} ORDER BY m.created_at DESC,m.id LIMIT ? OFFSET ?`, [...params, pageSize, (page - 1) * pageSize]);
    return { items: rows.map(row => ({ ...row, balance: Number(row.balance), reserved: Number(row.reserved), available: Number(row.balance) - Number(row.reserved), walletRegistered: !!Number(row.walletRegistered) })), total: Number(count.total), page, pageSize };
  },
  async order({ shopId, orderId, connection }) {
    const [[row]] = await connection.query(`SELECT *,DATE_FORMAT(reservation_expires_at,'%Y-%m-%dT%H:%i:%sZ') AS reservation_expires_at
      FROM loyalty_orders WHERE shopid=? AND order_id=? FOR UPDATE`, [shopId, orderId]);
    if (!row) return null;
    for (const key of ['points_cost', 'discount_cents', 'paid_cents', 'refunded_cents', 'restored_points']) row[key] = Number(row[key]);
    row.rule_snapshot = parse(row.rule_snapshot); row.reward_snapshot = parse(row.reward_snapshot);
    return row;
  },
  insertOrder: ({ shopid, order_id, member_id, rule_snapshot, connection }) => connection.query(
    'INSERT INTO loyalty_orders (shopid,order_id,member_id,rule_snapshot) VALUES (?,?,?,?)', [shopid, order_id, member_id, JSON.stringify(rule_snapshot)]),
  saveOrder: ({ shopid, order_id, rule_snapshot, reward_snapshot, points_cost, discount_cents, paid_cents, refunded_cents, restored_points, status, reservation_expires_at, connection }) => connection.query(
    `UPDATE loyalty_orders SET rule_snapshot=?,reward_snapshot=?,points_cost=?,discount_cents=?,paid_cents=?,refunded_cents=?,restored_points=?,status=?,reservation_expires_at=? WHERE shopid=? AND order_id=?`,
    [JSON.stringify(rule_snapshot), reward_snapshot ? JSON.stringify(reward_snapshot) : null, points_cost, discount_cents, paid_cents, refunded_cents, restored_points, status,
      reservation_expires_at ? sqlTime(reservation_expires_at) : null, shopid, order_id]),
  async sourceOrder({ shopId, orderId, connection, lock = true }) {
    const [[row]] = await connection.query(`SELECT *,CAST(customer_account_id AS CHAR) AS customer_account_id,CAST(customer_profile_id AS CHAR) AS customer_profile_id FROM orders WHERE shopid=? AND id=?${lock ? ' FOR UPDATE' : ''}`, [shopId, orderId]); return row;
  },
  async lines({ shopId, orderId, connection }) {
    const [rows] = await connection.query(`SELECT d.productid AS productId,d.qty AS quantity,d.price,d.total FROM orderdetail d
      JOIN orders o ON o.id=d.orderid WHERE o.shopid=? AND o.id=? ORDER BY d.id`, [shopId, orderId]);
    return rows.map(row => ({ productId: Number(row.productId), quantity: Number(row.quantity),
      unitCents: Math.round(Number(row.price) * 100), totalCents: Math.round(Number(row.total) * 100) }));
  },
  async checkoutLines({ shopId, orderId, connection }) {
    const [rows] = await connection.query(`SELECT d.* FROM orderdetail d JOIN orders o ON o.id=d.orderid
      WHERE o.shopid=? AND o.id=? ORDER BY d.id FOR UPDATE`, [shopId, orderId]); return rows;
  },
  async applyCheckoutPrice({ shopId, orderId, subtotalCents, subtotalBeforeDiscount, discountAmount, discountType, discountValue, lines, connection }) {
    await connection.query(`UPDATE orders SET subtotal=?,subtotal_before_discount=?,discount_amount=?,discount_type=?,discount_value=? WHERE shopid=? AND id=?`,
      [subtotalCents / 100, subtotalBeforeDiscount, discountAmount, discountType, discountValue, shopId, orderId]);
    for (const line of lines) await connection.query(`UPDATE orderdetail SET total=?,unit_price_ht=?,unit_vat=?,total_ht=?,total_vat=? WHERE orderid=? AND id=?`,
      [line.total, line.unit_price_ht, line.unit_vat, line.total_ht, line.total_vat, orderId, line.id]);
  },
  async event({ shopId, eventKey, connection }) {
    const [[row]] = await connection.query('SELECT id FROM loyalty_ledger WHERE shopid=? AND event_key=?', [shopId, eventKey]); return row;
  },
  ledger: ({ shopId, memberId, orderId = null, eventKey, kind, points, reason = '', actorId = null, connection }) => connection.query(
    'INSERT INTO loyalty_ledger (shopid,member_id,order_id,event_key,kind,points,reason,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?,UTC_TIMESTAMP())', [shopId, memberId, orderId, eventKey, kind, points, reason, actorId]),
  enqueue: ({ shopId, memberId, revision, connection }) => connection.query(
    'INSERT IGNORE INTO loyalty_wallet_jobs (shopid,member_id,revision,next_attempt_at,created_at) VALUES (?,?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP())', [shopId, memberId, revision]),
  async expired({ connection, now }) {
    const [rows] = await connection.query(`SELECT shopid,order_id FROM loyalty_orders l WHERE l.status='reserved' AND l.reservation_expires_at < ?
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.shopid=l.shopid AND o.id=l.order_id
        AND (o.payment_status='requires_payment' OR (o.status=0 AND o.counter_checkout_hold IS NOT NULL AND o.payment_status='unpaid')))
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.shop_id=l.shopid AND p.order_id=l.order_id AND p.status IN ('pending','processing'))
      AND NOT EXISTS (SELECT 1 FROM stripe_terminal_payment_orders a JOIN stripe_terminal_payments p ON p.id=a.terminal_payment_id
        WHERE a.shopid=l.shopid AND a.order_id=l.order_id AND p.status IN ('creating','processing')) LIMIT 100`, [sqlTime(now)]); return rows;
  },
  async paymentBusy({ shopId, orderId, connection }) {
    const [[row]] = await connection.query(`SELECT EXISTS(SELECT 1 FROM orders WHERE shopid=? AND id=?
      AND (payment_status='requires_payment' OR (status=0 AND counter_checkout_hold IS NOT NULL AND payment_status='unpaid')))
      OR EXISTS(SELECT 1 FROM stripe_terminal_payment_orders a JOIN stripe_terminal_payments p ON p.id=a.terminal_payment_id AND p.shopid=a.shopid
        WHERE a.shopid=? AND a.order_id=? AND p.status IN ('creating','processing')) AS busy`, [shopId, orderId, shopId, orderId]);
    return !!Number(row.busy);
  },
});

const buildLoyalty = ({ repository = buildSqlLoyaltyRepository(), runInTransaction = require('../helpers/withTransaction').withTransaction,
  customerPhone = typeof repository.resolvePhoneProfile === 'function' ? { resolve: scope => repository.resolvePhoneProfile(scope) } : null,
  clock = () => new Date() } = {}) => {
  const transaction = (scope, work) => {
    scopeValid(scope);
    return runInTransaction(async connection => {
      await repository.lockShop({ ...scope, connection }); return work(connection);
    });
  };
  const programFor = async scope => {
    const row = await repository.program(scope);
    const wallet = require('../services/loyaltyWallet').readConfig();
    const appleWalletAvailable = ['development', 'production'].includes(wallet.mode) && ['applePassTypeId', 'appleTeamId', 'appleCertificatePath', 'appleKeyPath', 'appleWwdrPath', 'appleAssetsPath', 'appleWebServiceUrl', 'offersBaseUrl'].every(key => !!wallet[key]);
    return { ...normalizeProgram(row ? parse(row.config) : {}), version: row ? row.version : 0, walletAssetVersion: row && row.wallet_asset_version || null, appleWalletAvailable };
  };
  const activeGifts = async (scope, rewardId) => {
    const row = await repository.program(scope);
    const program = normalizeProgram(row ? parse(row.config) : {});
    if (!program.enabled) return [];
    const now = clock().getTime();
    const offers = program.rewards.filter(reward => reward.type === 'product' && (!rewardId || reward.id === rewardId)
      && (!reward.expiresAt || Date.parse(reward.expiresAt) > now));
    if (!offers.length) return [];
    const productIds = [...new Set(offers.map(reward => reward.productId))];
    const activeIds = new Set(await repository.activeGiftProducts({ ...scope, productIds }));
    return offers.filter(reward => activeIds.has(reward.productId));
  };
  const giftMember = async (scope, request) => {
    const snapshot = parse(request.reward_snapshot);
    const source = await repository.sourceOrder(scope);
    const [current] = await activeGifts(scope, snapshot.id);
    const sameTerms = current && ['name', 'points', 'productId', 'conditions', 'minPaidCents'].every(key => current[key] === snapshot[key]);
    if (!source || Number(source.status) === ORDER_STATUSES.CANCELED || !sameTerms
      || Math.round(Number(source.subtotal) * 100) < current.minPaidCents) throw giftUnavailable();
    const member = request.customer_id && await repository.member({ ...scope, customerId: request.customer_id });
    if (!member) throw giftCustomerRequired();
    if (member.balance - member.reserved < snapshot.points) throw conflict('LOYALTY_INSUFFICIENT_POINTS', 'Ce client n’a pas assez de points disponibles.');
    return { member, snapshot };
  };
  const memberFor = async (scope, allowPending = false) => {
    const row = await repository.member(scope); if (!row || (pendingCard(row) && !allowPending)) throw missing(); return row;
  };
  const makeMember = ({ shopId, customerId, phone = null, cardState = 'legacy' }) => ({
    id: crypto.randomUUID(), shopid: shopId, customer_id: customerId, phone_e164: phone, card_state: cardState,
    qr: crypto.randomBytes(32).toString('hex'), balance: 0, reserved: 0, revision: 1,
  });
  const change = async (member, connection) => {
    integer(member.balance); integer(member.reserved);
    if (member.reserved > member.balance) throw conflict('LOYALTY_INSUFFICIENT_POINTS', 'Insufficient available points');
    member.revision++;
    await repository.saveMember({ ...member, connection });
    if (!pendingCard(member)) await repository.enqueue({ shopId: member.shopid, memberId: member.id, revision: member.revision, connection });
  };
  const view = async (member, connection, audience) => {
    const program = giftProgramView(await programFor({ shopId: member.shopid, connection }));
    const cardNumber = await service.ensureCardNumber({ connection, shopId: member.shopid, memberId: member.id });
    return { id: member.id, cardNumber, ...(audience !== 'kiosk' && { qr: member.qr, marketingConsent: !!Number(member.marketing_consent) }), balance: member.balance, reserved: member.reserved, available: member.balance - member.reserved,
      program, rewards: program.rewards.map(reward => ({ ...reward, available: program.enabled && reward.points <= member.balance - member.reserved
        && (!reward.expiresAt || Date.parse(reward.expiresAt) > clock().getTime()) })),
      ...(audience !== 'kiosk' && { history: await repository.history({ shopId: member.shopid, memberId: member.id, connection }) }) };
  };
  const orderFor = async scope => {
    orderValid(scope.orderId);
    const row = await repository.order(scope); if (!row) throw missing(); return row;
  };
  const attachTo = async ({ shopId, orderId, member, connection, program = null }) => {
    orderId = orderValid(orderId);
    const existing = await repository.order({ shopId, orderId, connection });
    if (existing && existing.member_id !== member.id) throw conflict('LOYALTY_ORDER_ASSIGNED', 'Order already belongs to another membership');
    if (existing) return { orderId, memberId: existing.member_id, status: existing.status, reward: existing.reward_snapshot,
      pointsCost: existing.points_cost, discountCents: existing.discount_cents, expiresAt: existing.reservation_expires_at };
    program ||= await programFor({ shopId, connection });
    if (!program.enabled) throw conflict('LOYALTY_DISABLED', 'Loyalty program disabled');
    const lines = await repository.lines({ shopId, orderId, connection });
    await repository.insertOrder({ shopid: shopId, order_id: orderId, member_id: member.id,
      rule_snapshot: { ...program, lines }, connection });
    return { orderId, memberId: member.id, status: 'attached' };
  };
  const releaseIn = async ({ shopId, orderId, connection, kind = 'release' }) => {
    scopeValid({ shopId }); orderId = orderValid(orderId);
    const order = await repository.order({ shopId, orderId, connection });
    if (!order || order.status !== 'reserved') return { released: false };
    const member = await memberFor({ shopId, memberId: order.member_id, connection });
    if (order.rule_snapshot.discountApplied && order.rule_snapshot.checkoutOriginal) {
      const original = order.rule_snapshot.checkoutOriginal;
      await repository.applyCheckoutPrice({ shopId, orderId, ...original, connection });
      delete order.rule_snapshot.discountApplied; delete order.rule_snapshot.checkoutOriginal;
    }
    member.reserved -= order.points_cost;
    await repository.ledger({ shopId, memberId: member.id, orderId, eventKey: `release:${crypto.randomUUID()}`, kind,
      points: 0, reason: 'Reservation released', connection });
    Object.assign(order, { status: 'released', points_cost: 0, discount_cents: 0, reward_snapshot: null, reservation_expires_at: null });
    await repository.saveOrder({ ...order, connection }); await change(member, connection);
    return { released: true };
  };
  const service = {
    listGiftOffers: ({ shopId }) => {
      scopeValid({ shopId });
      return runInTransaction(async connection => (await activeGifts({ shopId, connection })).map(giftView));
    },
    async requestGift({ connection, shopId, orderId, rewardId }) {
      scopeValid({ shopId }); orderId = orderValid(orderId);
      if (!connection || typeof rewardId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(rewardId)) throw invalid();
      const scope = { shopId, orderId, connection, lock: true };
      const [reward] = await activeGifts(scope, rewardId);
      if (!reward) throw giftUnavailable();
      const source = await repository.sourceOrder(scope);
      if (!source) throw giftUnavailable();
      let customerId = source.customer_account_id || source.customer_profile_id || null;
      if (!customerId && source.phone && customerPhone) {
        try {
          const profile = await customerPhone.resolve({ shopId, phone: source.phone, readOnly: true, connection });
          customerId = profile?.customer?.id || null;
        } catch (error) {
          if (!(error instanceof DomainError) || error.code !== 'CUSTOMER_PHONE_INVALID') throw error;
        }
      }
      await repository.insertGiftRequest({ ...scope, customerId, reward: { ...giftView(reward), minPaidCents: reward.minPaidCents } });
    },
    readGiftRequest({ shopId, orderId }) {
      scopeValid({ shopId }); orderId = orderValid(orderId);
      return runInTransaction(async connection => {
        const scope = { shopId, orderId, connection, lock: false };
        const request = await repository.giftRequest(scope);
        if (!request) return null;
        if (request.status === 'accepted') return giftRequestView(request);
        try {
          await giftMember(scope, request);
          return giftRequestView(request, true);
        } catch (error) {
          if (error instanceof DomainError && ['LOYALTY_GIFT_UNAVAILABLE', 'LOYALTY_GIFT_CUSTOMER_REQUIRED', 'LOYALTY_INSUFFICIENT_POINTS'].includes(error.code)) {
            return giftRequestView(request);
          }
          throw error;
        }
      });
    },
    acceptGift: ({ shopId, orderId, actorId }) => transaction({ shopId }, async connection => {
      orderId = orderValid(orderId);
      integer(actorId, 1, 2147483647);
      const scope = { shopId, orderId, connection, lock: true };
      const request = await repository.giftRequest(scope);
      if (!request) throw new DomainError(404, 'LOYALTY_GIFT_NOT_FOUND', 'Aucun cadeau fidélité n’a été demandé.');
      if (request.status === 'accepted') return giftRequestView(request);
      const { member, snapshot } = await giftMember(scope, request);
      member.balance -= snapshot.points;
      await change(member, connection);
      await repository.ledger({ ...scope, memberId: member.id, eventKey: `gift:${orderId}`, kind: 'spend',
        points: -snapshot.points, reason: snapshot.name, actorId });
      await repository.acceptGiftRequest({ ...scope, memberId: member.id, actorId });
      return giftRequestView({ ...request, status: 'accepted' });
    }),
    async ensureCardNumber({ connection, shopId, memberId }) {
      const member = await memberFor({ connection, shopId, memberId });
      if (typeof member.card_number === 'string' && /^\d{16}$/.test(member.card_number)) return member.card_number;
      for (let attempt = 0; attempt < 8; attempt++) {
        const cardNumber = generateCardNumber();
        try { await repository.setCardNumber({ connection, shopId, memberId, cardNumber }); member.card_number = cardNumber; return cardNumber; }
        catch (error) { if (error.code !== 'ER_DUP_ENTRY') throw error; }
      }
      throw new DomainError(503, 'LOYALTY_UNAVAILABLE', 'Unable to allocate card number');
    },
    getProgram: scope => transaction(scope, connection => programFor({ ...scope, connection })),
    saveProgram: ({ shopId, program }) => transaction({ shopId }, async connection => {
      const normalized = normalizeProgram(program);
      if (normalized.rewards.some(reward => reward.type !== 'product')) throw invalid();
      await repository.saveProgram({ shopId, program: normalized, connection }); return programFor({ shopId, connection });
    }),
    enrollPhone: ({ shopId, phone, countryCode = 'FR', marketingConsent = false, verifiedSessionId = null,
      restoreOnly = false, loyaltySession = null }) => transaction({ shopId }, async connection => {
      if (typeof marketingConsent !== 'boolean') throw invalid();
      const { value } = normalizeLoyaltyLookup({ kind: 'phone', value: phone, countryCode });
      if (!customerPhone) throw new DomainError(503, 'LOYALTY_UNAVAILABLE', 'Phone profile resolver unavailable');
      const profile = await customerPhone.resolve({ shopId, phone: value, countryCode, connection, ...(restoreOnly && { readOnly: true }) });
      if (restoreOnly && !profile) return { member: null };
      if (profile.status !== 'resolved' || !profile.customer) throw conflict('LOYALTY_LOOKUP_AMBIGUOUS', 'Multiple profiles match this contact');
      const matches = await repository.lookupMembers({ shopId, kind: 'phone', value, connection });
      if (matches.length > 1) throw conflict('LOYALTY_LOOKUP_AMBIGUOUS', 'Multiple memberships match this contact');
      let member = matches.length ? await memberFor({ shopId, memberId: matches[0].id, connection }, true) : null;
      if (member && String(member.customer_id) !== String(profile.customer.id)) throw conflict('LOYALTY_LOOKUP_AMBIGUOUS', 'Membership does not match the contact profile');
      if (!member) member = await repository.member({ shopId, customerId: profile.customer.id, connection });
      if (restoreOnly && (!member || pendingCard(member))) return { member: null };
      if (profile.staffEditedPhone && !matches.length && member && !protectedCard(member)) {
        throw conflict('LOYALTY_CONTACT_PHONE_UNVERIFIED', 'Utilisez le numéro associé à votre carte de fidélité.');
      }
      const restoringSameCard = restoreOnly && loyaltySession && member &&
        loyaltySession.memberId === member.id && String(loyaltySession.customerId) === String(profile.customer.id);
      if (protectedCard(member)) {
        if (member.phone_e164 !== value) throw phoneVerificationRequired();
        const verified = restoringSameCard || (verifiedSessionId && await repository.hasVerifiedPhoneSession({
          shopId, customerId: profile.customer.id, sessionId: verifiedSessionId, phone: value, connection,
        }));
        if (!verified) throw phoneVerificationRequired();
      }
      if (!member || pendingCard(member)) {
        if (!(await programFor({ shopId, connection })).enabled) throw conflict('LOYALTY_DISABLED', 'Loyalty program disabled');
        if (member) {
          await repository.activateMember({ shopId, memberId: member.id, connection });
          member.card_state = 'verified';
        } else {
          member = makeMember({ shopId, customerId: profile.customer.id, phone: value });
          await repository.insertMember({ ...member, connection });
        }
        if (marketingConsent) {
          await repository.setMarketingConsent({ shopId, memberId: member.id, marketingConsent, connection }); member.marketing_consent = 1;
        }
        await repository.enqueue({ shopId, memberId: member.id, revision: member.revision, connection });
      }
      return { member: await view(member, connection), customerId: String(member.customer_id) };
    }),
    enroll: ({ shopId, customerId, marketingConsent = false }) => transaction({ shopId }, async connection => {
      if (typeof marketingConsent !== 'boolean') throw invalid();
      if (!await repository.customer({ shopId, customerId, connection })) throw missing();
      const program = await programFor({ shopId, connection });
      if (!program.enabled) throw conflict('LOYALTY_DISABLED', 'Loyalty program disabled');
      let member = await repository.member({ shopId, customerId, connection });
      if (pendingCard(member)) throw phoneVerificationRequired();
      if (!member) {
        member = makeMember({ shopId, customerId });
        await repository.insertMember({ ...member, connection });
        if (marketingConsent) {
          await repository.setMarketingConsent({ shopId, memberId: member.id, marketingConsent, connection });
          member.marketing_consent = 1;
        }
        await repository.enqueue({ shopId, memberId: member.id, revision: member.revision, connection });
      }
      return view(member, connection);
    }),
    setMarketingConsent: ({ shopId, customerId, marketingConsent }) => transaction({ shopId }, async connection => {
      if (typeof marketingConsent !== 'boolean') throw invalid();
      const member = await memberFor({ shopId, customerId, connection });
      await repository.setMarketingConsent({ shopId, memberId: member.id, marketingConsent, connection });
      member.marketing_consent = Number(marketingConsent);
      await change(member, connection);
      return view(member, connection);
    }),
    getMember: scope => transaction(scope, async connection => {
      const member = await repository.member({ ...scope, connection });
      if (member && !pendingCard(member)) return view(member, connection);
      if (scope.customerId) return { member: null, program: giftProgramView(await programFor({ ...scope, connection })) };
      throw missing();
    }),
    listMembers: ({ shopId, page = 1, pageSize = 25, search = '' }) => transaction({ shopId }, async connection => {
      integer(page, 1, 1000000); integer(pageSize, 1, 100);
      if (typeof search !== 'string' || search.length > 128 || /[\x00-\x1f\x7f]/.test(search)) throw invalid();
      const result = await repository.members({ shopId, page, pageSize, search: search.trim(), connection });
      for (const member of result.items) if (!member.cardNumber) member.cardNumber = await service.ensureCardNumber({ shopId, memberId: member.id, connection });
      return result;
    }),
    lookup: ({ shopId, audience, ...input }) => transaction({ shopId }, async connection => {
      const lookup = normalizeLoyaltyLookup(input);
      if (lookup.kind === 'qr') return view(await memberFor({ shopId, qr: lookup.value, connection }), connection, audience);
      if (lookup.kind === 'phone' && audience === 'staff' && customerPhone) {
        const profile = await customerPhone.resolve({ shopId, phone: lookup.value, connection });
        if (profile.status !== 'resolved') throw conflict('LOYALTY_LOOKUP_AMBIGUOUS', 'Multiple profiles match this contact');
        return view(await memberFor({ shopId, customerId: profile.customer.id, connection }), connection, audience);
      }
      const matches = await repository.lookupMembers({ shopId, ...lookup, connection });
      if (!matches.length) throw missing();
      if (matches.length > 1) throw conflict('LOYALTY_LOOKUP_AMBIGUOUS', 'Multiple memberships match this contact');
      const member = await memberFor({ shopId, memberId: matches[0].id, connection });
      if (lookup.kind === 'phone' && protectedCard(member)) throw phoneVerificationRequired();
      return view(member, connection, audience);
    }),
    adjust: ({ shopId, memberId, points, reason, actorId }) => transaction({ shopId }, async connection => {
      integer(points, -1000000000); if (!points || typeof reason !== 'string' || !reason.trim() || reason.length > 1000 || /[\x00-\x1f\x7f]/.test(reason)) throw invalid();
      const member = await memberFor({ shopId, memberId, connection }); member.balance += points;
      await change(member, connection);
      await repository.ledger({ shopId, memberId, eventKey: `adjust:${crypto.randomUUID()}`, kind: 'adjustment', points, reason: reason.trim(), actorId, connection });
      return view(member, connection);
    }),
    attach: ({ shopId, orderId, qr }) => transaction({ shopId }, async connection => {
      const source = await repository.sourceOrder({ shopId, orderId: orderValid(orderId), connection });
      if (!source) throw missing();
      if (['paid', 'refunded'].includes(source.payment_status) || await repository.paymentBusy({ shopId, orderId, connection })) {
        throw conflict('LOYALTY_PAYMENT_ACTIVE', 'Payment already started or completed');
      }
      if (typeof qr !== 'string' || !/^[a-f0-9]{64}$/.test(qr)) throw missing();
      return attachTo({ shopId, orderId, member: await memberFor({ shopId, qr, connection }), connection });
    }),
    async attachCustomerOrder({ connection, shopId, orderId, customerId }) {
      scopeValid({ shopId });
      const source = await repository.sourceOrder({ shopId, orderId: orderValid(orderId), connection });
      if (!source || String(source.customer_account_id) !== String(customerId)) throw missing();
      const member = await repository.member({ shopId, customerId, connection });
      if (!member || pendingCard(member) || !(await programFor({ shopId, connection })).enabled) return null;
      return attachTo({ shopId, orderId, member, connection });
    },
    async attachProfileOrder({ connection, shopId, orderId, customerId }) {
      if (!connection) throw invalid(); scopeValid({ shopId });
      const source = await repository.sourceOrder({ shopId, orderId: orderValid(orderId), connection });
      if (!source || String(source.customer_profile_id) !== String(customerId)
        || (source.customer_account_id && String(source.customer_account_id) !== String(customerId))) throw missing();
      const member = await repository.member({ shopId, customerId, connection });
      if (!member || pendingCard(member) || !(await programFor({ shopId, connection })).enabled) return null;
      return attachTo({ shopId, orderId, member, connection });
    },
    async attachIdentifiedOrder({ connection, shopId, orderId, memberId }) {
      if (!connection) throw invalid(); scopeValid({ shopId });
      if (!await repository.sourceOrder({ shopId, orderId: orderValid(orderId), connection })) throw missing();
      return attachTo({ shopId, orderId, member: await memberFor({ shopId, memberId, connection }), connection });
    },
    async previewReward({ connection, shopId, memberId, customerId, expectedMemberId, rewardId, subtotalCents, otherDiscountCents, lines }) {
      if (!!memberId === !!customerId) throw invalid();
      const member = await memberFor({ shopId, memberId, customerId, connection });
      if (expectedMemberId && member.id !== expectedMemberId) throw missing();
      const program = await programFor({ shopId, connection });
      if (!program.enabled) throw conflict('LOYALTY_DISABLED', 'Loyalty disabled');
      return { ...(rewardId ? evaluateLoyaltyReward({ program, member, rewardId, subtotalCents, otherDiscountCents, lines, now: clock().getTime() })
        : { reward: null, pointsCost: 0, discountCents: 0 }), programVersion: Number(program.version) };
    },
    reserve: ({ shopId, orderId, rewardId, confirmed, expectedPointsCost, expectedProgramVersion, expectedDiscountCents, connection: existingConnection }) => {
      const reserveIn = async connection => {
      if (confirmed !== true) throw new DomainError(422, 'LOYALTY_CONFIRMATION_REQUIRED', 'Explicit confirmation required');
      const source = await repository.sourceOrder({ shopId, orderId: orderValid(orderId), connection }); if (!source) throw missing();
      if (!existingConnection && (['paid', 'refunded'].includes(source.payment_status) || await repository.paymentBusy({ shopId, orderId, connection }))) {
        throw conflict('LOYALTY_PAYMENT_ACTIVE', 'Payment already started or completed');
      }
      const order = await orderFor({ shopId, orderId, connection });
      if (order.status === 'paid') throw conflict('LOYALTY_ORDER_PAID', 'Order already paid');
      if (order.status === 'reserved') throw conflict('LOYALTY_ALREADY_RESERVED', 'Points already reserved');
      const program = await programFor({ shopId, connection });
      if (expectedProgramVersion !== undefined && Number(program.version) !== expectedProgramVersion) throw conflict('LOYALTY_REQUOTE_REQUIRED', 'Confirm updated loyalty reward');
      const member = await memberFor({ shopId, memberId: order.member_id, connection });
      const subtotalCents = Math.round(Number(source.subtotal) * 100);
      integer(subtotalCents);
      const lines = await repository.lines({ shopId, orderId, connection });
      const { reward, discountCents } = evaluateLoyaltyReward({ program, member, rewardId, subtotalCents, lines,
        otherDiscountCents: Math.round(Number(source.discount_amount || 0) * 100), now: clock().getTime() });
      if ((expectedPointsCost !== undefined && reward.points !== expectedPointsCost)
        || (expectedDiscountCents !== undefined && discountCents !== expectedDiscountCents)) {
        throw conflict('LOYALTY_REQUOTE_REQUIRED', 'Confirm updated loyalty reward');
      }
      const expiresAt = new Date(clock().getTime() + 15 * 60000).toISOString();
      Object.assign(order, { status: 'reserved', rule_snapshot: { ...program, lines }, reward_snapshot: reward, points_cost: reward.points,
        discount_cents: discountCents, reservation_expires_at: expiresAt });
      member.reserved += reward.points;
      await repository.saveOrder({ ...order, connection }); await change(member, connection);
      await repository.ledger({ shopId, memberId: member.id, orderId, eventKey: `reserve:${crypto.randomUUID()}`, kind: 'reserve', points: 0, reason: `${reward.points} points reserved`, connection });
      return { orderId: Number(orderId), discountCents, pointsCost: reward.points, expiresAt, reward };
      };
      return existingConnection ? reserveIn(existingConnection) : transaction({ shopId }, reserveIn);
    },
    async applyCheckoutReward({ connection, shopId, orderId, customerId, memberId, expectedMemberId, rewardId,
      confirmed, expectedPointsCost, expectedProgramVersion, expectedDiscountCents }) {
      if (!connection) throw invalid(); scopeValid({ shopId }); orderId = orderValid(orderId);
      if (!!customerId === !!memberId) throw invalid();
      const attached = memberId ? await service.attachIdentifiedOrder({ connection, shopId, orderId, memberId })
        : await service.attachCustomerOrder({ connection, shopId, orderId, customerId });
      if (!attached || (expectedMemberId && attached.memberId !== expectedMemberId)) throw missing();
      const source = await repository.sourceOrder({ shopId, orderId, connection });
      const lines = await repository.checkoutLines({ shopId, orderId, connection });
      const result = await service.reserve({ connection, shopId, orderId, rewardId, confirmed, expectedPointsCost, expectedProgramVersion, expectedDiscountCents });
      const subtotalCents = integer(Math.round(Number(source.subtotal) * 100));
      // Includes previous normal discounts but never delivery fees: delivery checkout must be rejected by its caller.
      const discountedLines = allocateDiscount(lines, result.discountCents);
      const totalCents = subtotalCents - result.discountCents;
      const original = { subtotalCents, subtotalBeforeDiscount: source.subtotal_before_discount == null ? source.subtotal : source.subtotal_before_discount,
        discountAmount: Number(source.discount_amount) || 0, discountType: source.discount_type || 'none', discountValue: Number(source.discount_value) || 0, lines };
      const combinedDiscount = (Math.round(original.discountAmount * 100) + result.discountCents) / 100;
      await repository.applyCheckoutPrice({ shopId, orderId, subtotalCents: totalCents, subtotalBeforeDiscount: original.subtotalBeforeDiscount,
        discountAmount: combinedDiscount, discountType: 'amount', discountValue: combinedDiscount, lines: discountedLines, connection });
      const order = await orderFor({ shopId, orderId, connection });
      order.rule_snapshot.discountApplied = true; order.rule_snapshot.checkoutOriginal = original;
      await repository.saveOrder({ ...order, connection });
      return { discountCents: result.discountCents, totalCents };
    },
    release: scope => scope.connection ? releaseIn(scope) : transaction(scope, async connection => {
      orderValid(scope.orderId);
      if (await repository.paymentBusy({ ...scope, connection })) throw conflict('LOYALTY_PAYMENT_ACTIVE', 'Payment is in progress');
      return releaseIn({ ...scope, connection });
    }),
    async getOrderDiscount({ connection, shopId, orderId, subtotalCents, otherDiscountCents = 0 }) {
      scopeValid({ shopId }); integer(subtotalCents); integer(otherDiscountCents);
      if (!connection) throw invalid();
      const order = await repository.order({ shopId, orderId: orderValid(orderId), connection });
      if (!order || order.status !== 'reserved') {
        if (order && order.discount_cents > 0 && order.status !== 'paid') throw conflict('LOYALTY_RESERVATION_EXPIRED', 'Loyalty reservation expired');
        return { discountCents: 0, pointsCost: 0, reward: null };
      }
      if (new Date(order.reservation_expires_at).getTime() <= clock().getTime()) throw conflict('LOYALTY_RESERVATION_EXPIRED', 'Loyalty reservation expired');
      if (order.rule_snapshot.discountApplied) {
        const source = await repository.sourceOrder({ shopId, orderId, connection });
        if (!source) throw missing();
        const currentPaid = Math.round(Number(source.subtotal) * 100);
        const originalPaid = order.rule_snapshot.checkoutOriginal.subtotalCents - order.discount_cents;
        if (currentPaid !== originalPaid) throw conflict('LOYALTY_REWARD_CONDITIONS', 'Order changed after loyalty reward was applied');
        // Both callers provide net requested as gross - otherDiscountCents. The gross may
        // include the already applied reward (archive) or be the saved net total (Terminal).
        if (subtotalCents - otherDiscountCents < currentPaid && !order.reward_snapshot.stackable) {
          throw conflict('LOYALTY_NOT_STACKABLE', 'Reward cannot be combined with another discount');
        }
        return { discountCents: 0, pointsCost: order.points_cost, reward: order.reward_snapshot };
      }
      if (otherDiscountCents > 0 && !order.reward_snapshot.stackable) throw conflict('LOYALTY_NOT_STACKABLE', 'Reward cannot be combined with another discount');
      // Reprice on current server lines to prevent cart edits after reservation changing the benefit.
      const lines = await repository.lines({ shopId, orderId, connection });
      const discountCents = rewardDiscount({ reward: order.reward_snapshot, subtotalCents: Math.max(0, subtotalCents - otherDiscountCents), lines });
      if (!discountCents || subtotalCents - otherDiscountCents < order.reward_snapshot.minPaidCents) throw conflict('LOYALTY_REWARD_CONDITIONS', 'Reward conditions no longer satisfied');
      order.discount_cents = discountCents; order.rule_snapshot.lines = lines;
      await repository.saveOrder({ ...order, connection });
      return { discountCents, pointsCost: order.points_cost, reward: order.reward_snapshot };
    },
    async settlePaidOrder({ connection, shopId, orderId, paymentKey, paidCents, tipCents = 0, allowUnissued = true }) {
      if (!connection) throw invalid(); scopeValid({ shopId }); orderId = orderValid(orderId); integer(paidCents); eventValid(paymentKey);
      let order = await repository.order({ shopId, orderId, connection });
      if (!order) {
        const source = await repository.sourceOrder({ shopId, orderId, connection });
        const owner = source?.customer_account_id || source?.customer_profile_id;
        if (!owner) return { credited: false };
        const program = await programFor({ shopId, connection });
        if (!program.enabled) return { credited: false };
        const customerId = String(owner);
        const customer = await repository.customer({ shopId, customerId, connection });
        if (!customer) return { credited: false };
        let member = await repository.member({ shopId, customerId, connection });
        if (!member && allowUnissued && paidCents > 0) {
          let phone;
          try { phone = normalizeLoyaltyLookup({ kind: 'phone', value: customer.contact_phone }).value; }
          catch (error) { if (!(error instanceof DomainError)) throw error; }
          if (phone) {
            member = makeMember({ shopId, customerId, phone, cardState: 'pending' });
            try { await repository.insertMember({ ...member, connection }); }
            catch (error) {
              if (error.code !== 'ER_DUP_ENTRY') throw error;
              // A legacy card can already own this phone under a different profile.
              member = await repository.member({ shopId, customerId, connection });
            }
          }
        }
        if (!member || (!allowUnissued && protectedCard(member))) return { credited: false };
        await attachTo({ shopId, orderId, member, connection, program });
        order = await repository.order({ shopId, orderId, connection });
      }
      if (!order || order.status === 'paid') return { credited: false };
      const eventKey = `earn:${paymentKey}:${orderId}`;
      if (await repository.event({ shopId, eventKey, connection })) return { credited: false };
      const member = await memberFor({ shopId, memberId: order.member_id, connection }, true);
      const program = order.rule_snapshot;
      if (order.status !== 'reserved') {
        const currentLines = await repository.lines({ shopId, orderId, connection });
        // Programs remain snapshotted; cart contents may legitimately have changed
        // after association when no reward was reserved. Archived orders have no rows.
        if (currentLines.length) program.lines = currentLines;
      }
      const excludedGross = (program.lines || []).filter(line => program.excludedProductIds.includes(Number(line.productId))).reduce((sum, line) => sum + line.totalCents, 0);
      const gross = (program.lines || []).reduce((sum, line) => sum + line.totalCents, 0);
      const excludedCents = gross ? Math.min(paidCents, Math.floor(paidCents * excludedGross / gross)) : 0;
      const points = earnedPoints({ program, paidCents, tipCents, excludedCents });
      if (order.status === 'reserved') {
        member.reserved -= order.points_cost; member.balance -= order.points_cost;
        await repository.ledger({ shopId, memberId: member.id, orderId, eventKey: `spend:${paymentKey}:${orderId}`, kind: 'spend', points: -order.points_cost, connection });
      }
      member.balance += points;
      Object.assign(order, { status: 'paid', paid_cents: paidCents, reservation_expires_at: null });
      await repository.saveOrder({ ...order, connection }); await change(member, connection);
      await repository.ledger({ shopId, memberId: member.id, orderId, eventKey, kind: 'earn', points, connection });
      return { credited: true, points };
    },
    async refundOrder({ connection, shopId, orderId, refundedCents = 0, cumulativeRefundedCents, refundKey }) {
      if (!connection) throw invalid(); scopeValid({ shopId }); orderId = orderValid(orderId); integer(refundedCents); eventValid(refundKey);
      const order = await repository.order({ shopId, orderId, connection });
      if (!order) return { restored: false };
      const eventKey = `refund:${refundKey}:${orderId}`;
      if (await repository.event({ shopId, eventKey, connection })) return { restored: false };
      if (order.status !== 'paid') throw conflict('LOYALTY_ORDER_UNPAID', 'Order is not paid');
      let targetRefunded = order.refunded_cents + refundedCents;
      if (cumulativeRefundedCents !== undefined) {
        integer(cumulativeRefundedCents);
        if (cumulativeRefundedCents > order.paid_cents) throw invalid();
        if (cumulativeRefundedCents <= order.refunded_cents) return { restored: false };
        targetRefunded = cumulativeRefundedCents;
      }
      if (targetRefunded > order.paid_cents) throw invalid();
      const member = await memberFor({ shopId, memberId: order.member_id, connection }, true);
      order.refunded_cents = targetRefunded;
      const restored = refundRestitution({ pointsCost: order.points_cost, paidCents: order.paid_cents, refundedCents: order.refunded_cents, restoredPoints: order.restored_points });
      order.restored_points += restored; member.balance += restored;
      await repository.saveOrder({ ...order, connection }); await change(member, connection);
      await repository.ledger({ shopId, memberId: member.id, orderId, eventKey, kind: 'refund', points: restored, reason: 'Spent points restored; earned points retained', connection });
      return { restored: true, points: restored };
    },
    async expireReservations() {
      const expired = await runInTransaction(connection => repository.expired({ connection, now: clock() }));
      for (const row of expired) await transaction({ shopId: row.shopid }, async connection => {
        const order = await repository.order({ shopId: row.shopid, orderId: row.order_id, connection });
        if (order && order.status === 'reserved' && Date.parse(order.reservation_expires_at) < clock().getTime()
          && !await repository.paymentBusy({ shopId: row.shopid, orderId: row.order_id, connection })) {
          await releaseIn({ shopId: row.shopid, orderId: row.order_id, connection, kind: 'expire' });
        }
      });
      return expired.length;
    },
  };
  return service;
};

module.exports = { buildLoyalty, buildSqlLoyaltyRepository };
