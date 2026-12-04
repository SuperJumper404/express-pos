const { randomUUID, createHmac, timingSafeEqual } = require("node:crypto");
const pool = require("../config/dbPool");
const { createTransactionRunner } = require("../helpers/withTransaction");
const { normalizeCustomerDestination } = require("../helpers/customerIdentity");
const DomainError = require("../helpers/domainError");
const { buildReceiptSmsProviders } = require("./receiptSmsProviders");
const { buildCashRegisterSettlementModule } = require("../modules/m_cashRegisterSettlements");
const { receiptDto } = require("./cashRegisterSettlements");
const { parseTerminalCardReceiptDetails } = require("../helpers/stripeTerminalCardTicket");

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const unavailable = () => new DomainError(503, "RECEIPT_SMS_UNAVAILABLE", "L’envoi de tickets par SMS est indisponible.");
const missing = () => new DomainError(404, "RECEIPT_NOT_FOUND", "Ce ticket est introuvable ou son lien a expiré.");
const query = async (db, sql, args) => (await db.query(sql, args))[0];
const pick = (source, fields) => Object.fromEntries(fields.filter(key => source?.[key] != null).map(key => [key, source[key]]));
const readSettings = () => ({
  origin: process.env.RECEIPT_SMS_PUBLIC_ORIGIN,
  secret: process.env.RECEIPT_SMS_LINK_SECRET,
  recipients: process.env.RECEIPT_SMS_TEST_RECIPIENTS,
  apiKey: process.env.TEXTBEE_API_KEY,
  textBeeBaseUrl: process.env.TEXTBEE_BASE_URL,
  accountSid: process.env.RECEIPT_SMS_TWILIO_ACCOUNT_SID || process.env.CUSTOMER_SMS_TWILIO_ACCOUNT_SID,
  authToken: process.env.RECEIPT_SMS_TWILIO_AUTH_TOKEN || process.env.CUSTOMER_SMS_TWILIO_AUTH_TOKEN,
  from: process.env.RECEIPT_SMS_TWILIO_FROM || process.env.CUSTOMER_SMS_FROM,
});
const linkOrigin = value => {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch (_) { /* A missing or invalid origin disables sending. */ }
  return null;
};
const makeProof = (id, secret) => createHmac("sha256", secret).update(`receipt-sms:${id}`).digest("base64url");
const publicShop = shop => pick(shop, ["shop_name", "shop_phone", "shop_adress", "shop_siret", "shop_naf",
  "shop_vat_number", "activate_tva", "cash_register_number", "receipt_review_qr_url", "receipt_review_qr_label"]);
const lineFields = ["name", "price", "qty", "total", "vat_rate", "unit_price_ht", "unit_vat", "total_ht", "total_vat"];

const publicReceipt = (rows, shopInfo) => {
  if (!rows.length || !shopInfo) throw missing();
  const first = rows[0];
  const order = pick(first, [
    "ordernumber", "created", "subtotal", "subtotal_before_discount", "discount_amount", "discount_type",
    "payment", "used_payment_method", "payment_provider", "is_takeaway", "fulfillment_type",
    "service_point_name", "username", "sale_mode", "cash_register_number",
  ]);
  if (first.financials) {
    order.financials = pick(first.financials, ["grand_total"]);
    order.financials.delivery_charge = pick(first.financials.delivery_charge, [
      "feeCents", "totalExclTaxCents", "taxCents", "vatRate", "fee_cents",
      "total_excl_tax_cents", "tax_cents", "vat_rate",
    ]);
  }
  return {
    order,
    details: rows.filter(item => item.archiveDetailsId != null).map(item => pick(item, lineFields)),
    shopInfo: publicShop(shopInfo),
  };
};

const publicSettlement = (receipt, shopInfo) => {
  if (!receipt?.archivedOrders?.length || !shopInfo) throw missing();
  const settlement = receiptDto(receipt, false);
  return {
    settlement: {
      ...pick(settlement, ["id", "tableReference", "createdAt", "paymentMethod", "subtotalBeforeDiscount",
        "discountType", "discountValue", "discountAmount", "totalAmount"]),
      paymentParts: (settlement.paymentParts || []).map(part => pick(part, ["paymentMethod", "amountCents"])),
      vatBreakdown: settlement.vatBreakdown.map(row => pick(row, ["vatRate", "totalHt", "totalVat", "totalTtc"])),
      archivedOrders: settlement.archivedOrders.map(order => ({
        ...pick(order, ["id", "ordernumber", "orderNumber"]),
        details: order.details.map(line => pick(line, lineFields)),
      })),
    },
    shopInfo: publicShop(shopInfo),
  };
};

const target = ({ archiveId, settlementId, terminalPaymentId }) => {
  if (terminalPaymentId != null) return { field: "terminal_payment_id", id: terminalPaymentId };
  if (settlementId != null) return { field: "settlement_id", id: settlementId };
  return { field: "archive_id", id: archiveId };
};
const dto = row => ({ requestId: row.request_id, provider: row.provider, status: row.state });

const buildReceiptSms = ({
  connection = pool,
  transaction = createTransactionRunner(connection),
  config = readSettings,
  providers = buildReceiptSmsProviders({ config }),
  readDetails = (archiveId, shopId) => require("../modules/m_orders").mDetailArchivedOrder(archiveId, shopId),
  readSettlement = buildCashRegisterSettlementModule({ connection }).getSettlementReceipt,
} = {}) => {
  const assertArchive = async (db, { archiveId, shopId }) => {
    const [row] = await query(db, `SELECT id FROM archives WHERE id = ? AND shopid = ?
      AND COALESCE(hidden_from_history, 0) = 0`, [archiveId, shopId]);
    if (!row) throw missing();
  };
  const loadTerminalPayment = async (db, { terminalPaymentId, shopId }) => {
    const [payment] = await query(db, `SELECT id, reader_label, amount_cents, created_at, confirmed_at, card_receipt_details
      FROM stripe_terminal_payments WHERE id = ? AND shopid = ? AND payment_kind = 'standalone' AND status = 'succeeded'`,
    [terminalPaymentId, shopId]);
    if (!payment) throw missing();
    return payment;
  };

  const assertTarget = async (db, scope) => {
    if (scope.terminalPaymentId != null) return loadTerminalPayment(db, scope);
    if (scope.settlementId == null) return assertArchive(db, scope);
    const [row] = await query(db, "SELECT id FROM cash_register_settlements WHERE id = ? AND shopid = ?",
      [scope.settlementId, scope.shopId]);
    if (!row) throw missing();
  };

  const getRequest = async (db, scope) => {
    const { field, id } = target(scope);
    return (await query(db, `SELECT * FROM receipt_sms WHERE ${field} = ? AND shop_id = ? AND request_id = ?`,
      [id, scope.shopId, scope.requestId]))[0];
  };

  const queue = ({ archiveId, settlementId, terminalPaymentId, shopId, phone, requestId }) => {
    const cfg = config();
    if (typeof requestId !== "string" || !uuid.test(requestId)) {
      throw new DomainError(422, "RECEIPT_SMS_INVALID", "Cette demande d’envoi est invalide.");
    }
    let destination;
    try { destination = normalizeCustomerDestination({ channel: "sms", value: phone, countryCode: "FR" }); }
    catch (_) { throw new DomainError(422, "RECEIPT_SMS_PHONE", "Vérifiez le numéro de téléphone."); }
    const scope = { archiveId, settlementId, terminalPaymentId, shopId, requestId };
    const { field, id } = target(scope);
    return transaction(async db => {
      await query(db, "SELECT id FROM shop WHERE id = ? FOR UPDATE", [shopId]);
      await assertTarget(db, scope);
      const current = await getRequest(db, scope);
      if (current) {
        if (current.destination !== destination) throw new DomainError(409, "RECEIPT_SMS_CONFLICT", "Ce numéro diffère de la demande d’envoi.");
        return dto(current);
      }
      if (!linkOrigin(cfg.origin) || !(cfg.secret?.length >= 32) || !providers.available()) throw unavailable();
      if (cfg.recipients && !cfg.recipients.split(",").map(value => value.trim()).includes(destination)) {
        throw new DomainError(422, "RECEIPT_SMS_TEST_RECIPIENT", "Ce numéro ne fait pas partie des destinataires de test.");
      }
      const [recent] = await query(db, `SELECT * FROM receipt_sms WHERE ${field} = ? AND shop_id = ?
        AND destination = ? AND expires_at > UTC_TIMESTAMP() AND
        (state IN ('queued','sending','pending','uncertain') OR created_at > UTC_TIMESTAMP() - INTERVAL 60 SECOND)
        ORDER BY created_at DESC LIMIT 1`, [id, shopId, destination]);
      if (recent) return dto(recent);
      await query(db, `INSERT INTO receipt_sms
        (id,shop_id,archive_id,settlement_id,terminal_payment_id,request_id,destination,created_at,next_check_at,expires_at)
        VALUES (?,?,?,?,?,?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP(),UTC_TIMESTAMP() + INTERVAL 30 DAY)`,
      [randomUUID(), shopId, archiveId ?? null, settlementId ?? null, terminalPaymentId ?? null, requestId, destination]);
      return { requestId, provider: "textbee", status: "queued" };
    });
  };

  const status = async (scope) => {
    const row = await getRequest(connection, scope);
    if (!row) throw missing();
    return dto(row);
  };
  const open = async (token) => {
    const [id, proof, extra] = typeof token === "string" && token.length < 100 ? token.split(".") : [];
    const { secret } = config();
    if (!uuid.test(id || "") || !/^[a-zA-Z0-9_-]{43}$/.test(proof || "") || extra !== undefined ||
        !(secret?.length >= 32) || !timingSafeEqual(Buffer.from(proof), Buffer.from(makeProof(id, secret)))) throw missing();
    const [share] = await query(connection, `SELECT archive_id, settlement_id, terminal_payment_id, shop_id FROM receipt_sms WHERE id = ?
      AND expires_at > UTC_TIMESTAMP() AND state IN ('sending','pending','sent','delivered','uncertain')`, [id]);
    if (!share) throw missing();
    const [shop] = await query(connection, `SELECT shop_name,shop_phone,shop_adress,shop_siret,shop_naf,
      shop_vat_number,activate_tva,cash_register_number,receipt_review_qr_url,receipt_review_qr_label
      FROM shop WHERE id = ?`, [share.shop_id]);
    if (share.terminal_payment_id != null) {
      if (!shop) throw missing();
      const payment = await loadTerminalPayment(connection, { terminalPaymentId: share.terminal_payment_id, shopId: share.shop_id });
      return {
        terminalPayment: {
          id: Number(payment.id),
          readerLabel: payment.reader_label,
          amountCents: Number(payment.amount_cents),
          createdAt: payment.created_at,
          confirmedAt: payment.confirmed_at,
          cardTicket: pick(parseTerminalCardReceiptDetails(payment.card_receipt_details), ["brand", "last4", "funding"]),
        },
        shopInfo: pick(shop, ["shop_name"]),
      };
    }
    if (share.settlement_id != null) {
      const receipt = await readSettlement({ settlementId: Number(share.settlement_id), shopId: share.shop_id });
      return publicSettlement(receipt, shop);
    }
    await assertArchive(connection, { archiveId: share.archive_id, shopId: share.shop_id });
    const rows = await readDetails(share.archive_id, share.shop_id);
    return publicReceipt(rows, shop);
  };

  const update = (row, fields, delay = 30) => query(connection, `UPDATE receipt_sms
    SET ?, next_check_at = TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP())
    WHERE id = ? AND provider = ? AND state = ?`, [fields, delay, row.id, row.provider, row.state]);
  const applyOutcome = (row, state, refs = {}) => {
    if (state === "rejected" && row.provider === "textbee" && row.state !== "sent") {
      return update(row, { provider: "twilio", state: "queued", ...refs }, 0);
    }
    // Keep an accepted send visible even if a subsequent status lookup is inconclusive.
    return update(row, { state: row.state === "sent" && !["delivered", "failed"].includes(state) ? "sent" : state, ...refs });
  };
  const send = async (row, cfg) => {
    const origin = linkOrigin(cfg.origin);
    if (!origin || !(cfg.secret?.length >= 32)) return update(row, { state: "failed" });
    const claim = await update(row, { state: "sending" });
    if (!claim.affectedRows) return;
    const url = `${origin}/ticket-sms/#${row.id}.${makeProof(row.id, cfg.secret)}`;
    const result = await providers[row.provider].send(row.destination, `Votre ticket SmartEat : ${url}`);
    const refs = row.provider === "textbee"
      ? { textbee_batch_id: result.id || null, textbee_device_id: result.deviceId || null }
      : { twilio_message_id: result.id || null };
    return applyOutcome({ ...row, state: "sending" }, result.state, refs);
  };

  const run = async () => {
    await query(connection, "DELETE FROM receipt_sms WHERE expires_at <= UTC_TIMESTAMP() LIMIT 100");
    await query(connection, `UPDATE receipt_sms SET state = 'failed'
      WHERE state = 'queued' AND created_at < UTC_TIMESTAMP() - INTERVAL 1 HOUR`);
    await query(connection, `UPDATE receipt_sms SET state = 'uncertain'
      WHERE state = 'pending' AND created_at < UTC_TIMESTAMP() - INTERVAL 1 DAY`);
    // A worker interrupted mid-POST cannot know whether the provider accepted it.
    await query(connection, `UPDATE receipt_sms SET state = 'uncertain'
      WHERE state = 'sending' AND next_check_at < UTC_TIMESTAMP() - INTERVAL 60 SECOND`);
    const rows = await query(connection, `SELECT * FROM receipt_sms WHERE next_check_at <= UTC_TIMESTAMP()
      AND expires_at > UTC_TIMESTAMP() AND (state = 'queued' OR
        (state IN ('pending','sent','uncertain') AND (
          (provider = 'textbee' AND textbee_batch_id IS NOT NULL) OR
          (provider = 'twilio' AND twilio_message_id IS NOT NULL)
        ) AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY))
      ORDER BY next_check_at LIMIT 20`);
    const cfg = config();
    for (const row of rows) {
      if (row.state === "queued") {
        await send(row, cfg);
      } else {
        const id = row.provider === "textbee" ? row.textbee_batch_id : row.twilio_message_id;
        const next = await providers[row.provider].status(id, row.textbee_device_id).catch(() => null);
        await applyOutcome(row, next || row.state);
      }
    }
  };
  return { queue, status, open, run };
};

module.exports = { buildReceiptSms, publicReceipt };
