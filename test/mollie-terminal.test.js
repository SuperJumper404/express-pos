const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { buildStripeTerminalModule } = require("../src/modules/m_stripeTerminal");
const { buildCashRegisterArchiveFields } = require("../src/helpers/cashRegisterPayment");
const { resolveCheckoutPaymentState } = require("../src/modules/m_checkout");

test("Mollie terminal orders retain their origin through kiosk checkout and archiving", () => {
  const pending = resolveCheckoutPaymentState("mollie_terminal_kiosk");
  assert.equal(pending.payment_provider, "mollie_terminal");
  assert.equal(pending.payment_status, "requires_payment");
  const paid = buildCashRegisterArchiveFields({ order: { ...pending, payment_status: "paid", stripe_terminal_payment_id: 14 } });
  assert.equal(paid.payment, "Carte bancaire - TPE Mollie");
  assert.equal(paid.payment_provider, "mollie_terminal");
});

test("each terminal store looks up only its own provider's readers, payments and maintenance work", async () => {
  for (const provider of ["stripe", "mollie"]) {
    const calls = [];
    const connection = { query: async (sql, params) => { calls.push(sql); return [[]]; } };
    const store = buildStripeTerminalModule({ connection, provider });
    await store.findAssignedReader({ shopId: 2, userId: 3 });
    await store.findPaymentSession({ shopId: 2, paymentId: 5 });
    await store.listExpiredCardWaitPayments();
    for (const sql of calls) assert.match(sql, new RegExp("provider = '" + provider + "'"));
  }
});

const session = { id: 5, shopid: 2, provider: "mollie", payment_kind: "standalone", cashier_user_id: 3,
  mollie_payment_id: "tr_abc", mollie_terminal_id: "term_abc", mollie_profile_id: "pfl_abc", mollie_test_mode: 1,
  amount_cents: 809, currency: "eur", idempotency_key: "stable" };
const domain = () => require("../src/services/mollieTerminalPayments");
test("requests use a stable local identity and a server-owned reader, profile and amount", () => {
  const body = domain().paymentBody(session, "https://example.com/terminal/webhook");
  assert.equal(body.method, "pointofsale");
  assert.equal(body.terminalId, session.mollie_terminal_id);
  assert.equal(body.profileId, session.mollie_profile_id);
  assert.deepEqual(body.amount, { value: "8.09", currency: "EUR" });
  assert.deepEqual(body.metadata, { shop_id: "2", terminal_payment_id: "5", payment_kind: "standalone" });
});

test("provider confirmation binds the amount, mode, profile, terminal, payment and metadata", () => {
  const { paymentBody, validatePayment } = domain();
  const remote = { ...paymentBody(session, "https://example.com"), id: "tr_abc", status: "paid", mode: "test",
    details: { terminalId: session.mollie_terminal_id } };
  assert.doesNotThrow(() => validatePayment(session, remote));
  for (const bad of [{ id: "tr_other" }, { amount: { value: "8.0901", currency: "EUR" } },
    { amount: { value: "8.09", currency: "USD" } }, { mode: "live" }, { profileId: "pfl_foreign" },
    { method: "creditcard" }, { metadata: { ...remote.metadata, terminal_payment_id: "42" } },
    { details: { terminalId: "term_foreign" } }]) {
    assert.throws(() => validatePayment(session, { ...remote, ...bad }), { code: "TERMINAL_RECOVERY_REQUIRED" });
  }
});

test("Mollie settlement and refunds use dedicated remote references", async () => {
  const migration = fs.readFileSync(require.resolve("../db/migrations/20261129100200_mollie_terminal.sql"), "utf8");
  for (const name of ["mollie_payment_id", "mollie_terminal_id", "mollie_refund_id", "mollie_profile_id"]) assert.ok(migration.includes(name));
  const fake = { query: async (sql, params) => {
    if (sql.includes("SELECT p.*")) return [[{ ...session, status: "processing" }]];
    assert.match(sql, /mollie_payment_id = \?/);
    assert.ok(params.includes(session.mollie_payment_id));
    assert.ok(!params.includes(undefined));
    return [{ affectedRows: 1 }];
  }};
  await buildStripeTerminalModule({ connection: fake, provider: "mollie" }).finalizeStandalonePaymentSucceeded({
    shopId: 2, paymentId: 5, providerPaymentId: "tr_abc", timestamp: new Date() });
});

const { buildMollieTerminalPayments, paymentBody, validatePayment } = domain();
const { validateRefund } = require("../src/services/mollieTerminalRefunds");
function fixture(overrides = {}) {
  const row = { ...session, created_at: new Date(), status: "creating", mollie_payment_id: null,
    terminal_reader_id: 1, reader_label: "Caisse", mollie_organization_id: "org_shop", ...overrides };
  let remote, posts = 0, settlements = 0, provider = "mollie", submitted = false;
  let submittedCredential, retryAllowed = false, credential = "fixture-token-digest";
  const store = {
    findPaymentSession: async ({ shopId, paymentId }) => Number(shopId) === row.shopid && Number(paymentId) === row.id ? { ...row } : null,
    lockPaymentSession: async () => ({ payment: { ...row }, allocations: [], orders: [] }),
    countPaymentAttachments: async () => 0, listPaymentAllocations: async () => [],
    finalizeStandalonePaymentSucceeded: async () => { settlements++; row.status = "succeeded"; },
  };
  const pool = { query: async (sql, params) => {
    if (sql.includes("FROM shop")) return [[{ id: row.shopid }]];
    if (sql.includes("idempotency_key=? FOR UPDATE")) return [[{ ...row }]];
    if (sql.includes("SET mollie_create_submitted_at")) {
      if (submitted && (!retryAllowed || submittedCredential !== params[0])) return [{ affectedRows: 0 }];
      submitted = true; submittedCredential = params[0]; row.mollie_create_submitted_at = new Date();
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("SET mollie_payment_id = ?")) {
      row.mollie_payment_id = remote.id; row.status = "processing"; return [{ affectedRows: 1 }];
    }
    throw Error("Unexpected SQL " + sql);
  }};
  const api = async (_shopId, path, options) => {
    assert.equal(options.organizationId, "org_shop");
    assert.equal(options.testMode, true);
    if (options.method === "POST") {
      if (!await options.claim(credential)) return null;
      posts++;
      if (row.simulateCrash && posts === 1) throw Error("Process stopped before sending to Mollie");
      assert.equal(path, "/v2/payments");
      assert.ok(options.idempotencyKey);
      remote = { ...options.body, status: "open", mode: "test", id: "tr_actual",
        details: { terminalId: options.body.terminalId }, createdAt: new Date().toISOString() };
      throw Error("Transport lost the create response");
    }
    if (path === "/v2/payments") return { _embedded: { payments: remote ? [remote] : [] } };
    assert.equal(path, "/v2/payments/tr_actual");
    return remote;
  };
  const service = buildMollieTerminalPayments({ pool, buildStore: () => store, transaction: work => work(pool),
    ensureProvider: () => { assert.equal(provider, "mollie"); }, connectionInfo: async () => ({ organizationId: "org_shop", profileId: row.mollie_profile_id, testMode: true }),
    api, webhookBase: "https://api.example.test/baseurl/api/v1/mollie/oauth/callback" });
  return { row, service, calls: () => ({ posts, settlements }), setProvider: value => { provider = value; },
    pay: () => { remote.status = "paid"; }, allowRetry: nextCredential => { retryAllowed = true; credential = nextCredential; } };
}
test("ambiguous standalone creation is recovered after switching without a second POST or second settlement", async () => {
  const f = fixture();
  const input = { shopId: 2, cashierUserId: 3, kind: "standalone", amountCents: 809, attemptKey: "bd5d5d86-a8d5-4210-9b66-b73e6e0ea780" };
  const first = await f.service.start(input);
  assert.equal(first.status, "creating");
  assert.equal(first.id, 5);
  f.setProvider("stripe");
  const recovered = await f.service.start(input);
  assert.equal(recovered.status, "processing");
  f.pay();
  const callback = { shopId: 2, paymentId: 5, remoteId: "tr_actual" };
  await f.service.webhook(callback);
  await f.service.webhook(callback);
  const paid = await f.service.status({ ...input, paymentId: 5 });
  assert.equal(paid.status, "succeeded");
  assert.equal(paid.providerPaymentId, "tr_actual");
  assert.equal(paid.cardTicket.providerTerminalId, "term_abc");
  assert.deepEqual(f.calls(), { posts: 1, settlements: 1 });
});
test("cashier, kiosk, shop and payment kind must own a status or cancellation request", async () => {
  const f = fixture();
  for (const input of [{ shopId: 8, cashierUserId: 3, kind: "standalone" },
    { shopId: 2, cashierUserId: 9, kind: "standalone" }, { shopId: 2, cashierUserId: 3, kind: "order" },
    { shopId: 2, servicePointId: 9, kind: "kiosk" }]) {
    await assert.rejects(f.service.cancel({ ...input, paymentId: 5 }), { code: "TERMINAL_PAYMENT_NOT_FOUND" });
  }
  assert.deepEqual(f.calls(), { posts: 0, settlements: 0 });
});
test("refund results must refer to the original exact allocation, payment, mode and attempt", () => {
  const a = { order_id: 15, amount_cents: 325, refund_generation: 3 };
  const refund = { id: "re_abc", paymentId: "tr_abc", mode: "test", status: "refunded", amount: { value: "3.25", currency: "EUR" },
    metadata: { shop_id: "2", terminal_payment_id: "5", order_id: "15", refund_attempt_generation: "3" } };
  assert.doesNotThrow(() => validateRefund(session, a, refund));
  for (const bad of [{ paymentId: "tr_different" }, { mode: "live" }, { status: "paid" },
    { amount: { value: "8.09", currency: "EUR" } }, { metadata: { ...refund.metadata, order_id: "16" } }]) {
    assert.throws(() => validateRefund(session, a, { ...refund, ...bad }), { code: "TERMINAL_RECOVERY_REQUIRED" });
  }
});
test("terminal validation rejects non-EUR sessions and unknown provider states before any write", () => {
  const remote = { ...paymentBody(session, "https://example.com"), id: "tr_abc", status: "paid", mode: "test", details: { terminalId: session.mollie_terminal_id } };
  assert.throws(() => domain().validatePayment({ ...session, currency: "usd" }, remote), { code: "TERMINAL_RECOVERY_REQUIRED" });
  assert.throws(() => domain().validatePayment(session, { ...remote, status: "unknown" }), { code: "TERMINAL_RECOVERY_REQUIRED" });
});

test("maintenance never initiates a new payment for a stale unsubmitted attempt", async () => {
  const row = { ...session, shopid: 2, id: 5, status: "creating", mollie_payment_id: null, mollie_create_submitted_at: null,
    created_at: new Date(0), mollie_organization_id: "org_shop" };
  const sql = [];
  const db = { query: async text => { sql.push(text); return [{ affectedRows: 1 }]; } };
  const store = { lockPaymentSession: async () => ({ payment: row, allocations: [] }),
    findPaymentSession: async () => row, updatePaymentSession: async ({ status }) => { row.status = status; } };
  const service = buildMollieTerminalPayments({ pool: db, buildStore: () => store, transaction: work => work(db),
    connectionInfo: async () => ({ organizationId: "org_shop" }), api: async () => assert.fail("remote charge attempted"),
    webhookBase: "https://example.test" });
  await service.maintain(row);
  assert.equal(row.status, "canceled");
});


test("kiosk polling distinguishes a saved counter order from an explicit cancellation", async () => {
  for (const [status, requested, expected] of [["canceled", 0, "counter"], ["failed", 0, "counter"], ["canceled", 1, "canceled"]]) {
    const row = { ...session, payment_kind: "order", status, mollie_service_point_id: 8, mollie_cancel_requested: requested };
    const store = { findPaymentSession: async () => row, listPaymentAllocations: async () => [{ order_id: 21, amount_cents: 809 }],
      findKioskTerminalOrder: async () => requested ? null : { id: 21, ordernumber: "A12", payment_status: "unpaid" } };
    const service = buildMollieTerminalPayments({ buildStore: () => store });
    const result = await service.status({ shopId: 2, paymentId: 5, kind: "kiosk", servicePointId: 8 });
    assert.equal(result.outcome, expected);
    assert.equal(result.cardTicket, null);
    await assert.rejects(service.status({ shopId: 2, paymentId: 5, kind: "kiosk", servicePointId: 9 }), { code: "TERMINAL_PAYMENT_NOT_FOUND" });
  }
});
test("refresh imports every page from the authorized profile and mode without overriding assignments", async () => {
  const { buildMollieTerminalReaders } = require("../src/services/mollieTerminalReaders");
  const pages = [], saved = [];
  const device = { profileId: "pfl_abc", mode: "test", description: "Caisse", model: "A35", status: "active" };
  const db = { query: async (sql, args) => {
    if (sql.includes("FROM users")) return [[{ id: 3, shopid: 2, access: 0, status: 1 }]];
    if (sql.includes("FROM mollie_connections")) return [[{ organization_id: "org_shop", profile_id: "pfl_abc" }]];
    if (sql.includes("INSERT INTO stripe_terminal_readers")) {
      assert.doesNotMatch(sql, /assigned_user_id|assigned_service_point_id/);
      saved.push(args);
    }
    return [[]];
  }};
  const readers = buildMollieTerminalReaders({ pool: db, transaction: work => work(db), buildStore: () => ({ listReaders: async () => [] }),
    connectionInfo: async () => ({ organizationId: "org_shop", profileId: "pfl_abc", testMode: true }),
    api: async (shopId, path, options) => {
      pages.push(options.query.from || null);
      assert.deepEqual([shopId, path, options.organizationId, options.testMode], [2, "/v2/terminals", "org_shop", true]);
      return options.query.from ? { _embedded: { terminals: [{ ...device, id: "term_2", status: "pending" }] } }
        : { _links: { next: { href: "https://api.mollie.com/v2/terminals?from=term_2" } }, _embedded: { terminals: [
          { ...device, id: "term_1" }, { ...device, id: "term_other", profileId: "pfl_other" }, { ...device, id: "term_live", mode: "live" }] } };
    } });
  await readers.refreshReaders({ shopId: 2, actorUserId: 3 });
  assert.deepEqual(pages, [null, "term_2"]);
  assert.deepEqual(saved.map(args => [args[1], args.at(-1)]), [["term_1", "online"], ["term_2", "offline"]]);
});

for (const kind of ["order", "standalone", "kiosk"]) {
  test(`a new ${kind} request reserves with the active shop before submitting its server-owned amount`, async () => {
    let row, remote, allowed = false, inside = false;
    const savedAllocations = [];
    const reader = { id: 42, label: "A35", status: "online", mollie_profile_id: "pfl_abc",
      mollie_terminal_id: "term_abc", mollie_test_mode: 1 };
    const order = { id: 37, subtotal: "8.09", service_point_id: 9, ordernumber: "A2", payment_status: "requires_payment", payment_provider: "mollie_terminal" };
    const db = { query: async (sql, args) => {
      if (sql.includes("FROM shop WHERE id=")) return [[{ id: 2 }]];
      if (sql.includes("FROM mollie_connections")) return [[{ organization_id: "org_shop", profile_id: "pfl_abc" }]];
      if (sql.startsWith("SELECT DISTINCT p.") || sql.includes("idempotency_key=? FOR UPDATE")) return [[]];
      if (sql.startsWith("INSERT INTO stripe_terminal_payments")) {
        assert(inside && allowed);
        row = { ...args[0], created_at: new Date(), id: 5 };
        return [{ insertId: 5, affectedRows: 1 }];
      }
      if (sql.includes("SET mollie_create_submitted_at")) { assert(!inside); row.mollie_create_submitted_at = new Date(); return [{ affectedRows: 1 }]; }
      if (sql.includes("SET mollie_payment_id = ?")) {
        assert(inside);
        row.mollie_payment_id = args[0]; row.status = "processing"; return [{ affectedRows: 1 }];
      }
      throw Error("unexpected SQL " + sql);
    }};
    const store = { connection: db, lockReaderAndOrders: async () => ({ reader, orders: [order], activePayment: null }),
      applyLoyaltyDiscounts: async ({ allocations }) => ({ allocations, totalCents: 809 }),
      createAllocations: async ({ allocations }) => savedAllocations.push(...allocations.map(a => ({ order_id: a.orderId, amount_cents: a.amountCents }))),
      lockPaymentSession: async () => ({ payment: { ...row }, allocations: savedAllocations, orders: [order] }),
      listPaymentAllocations: async () => savedAllocations, countPaymentAttachments: async () => 0,
      findPaymentSession: async () => ({ ...row }), findAssignedReader: async () => reader, findAssignedReaderByServicePoint: async () => reader,
      findActivePaymentForReader: async () => null, findPaymentByIdempotencyKey: async () => null, findKioskTerminalOrder: async () => order };
    const service = buildMollieTerminalPayments({ pool: db, transaction: async work => {
      inside = true; try { return await work(db); } finally { inside = false; }
    }, buildStore: () => store, ensureProvider: async (shopId, provider, tx) => {
      assert(inside); assert.deepEqual([shopId, provider, tx], [2, "mollie", db]); allowed = true;
    }, connectionInfo: async () => ({ organizationId: "org_shop", profileId: "pfl_abc", testMode: true }),
    checkout: { normalizeCheckoutRequestBody: a => a, buildCheckoutModule: ({ withTransaction }) => ({
      createCheckout: input => withTransaction(async tx => {
        assert(inside && tx === db); assert.equal(input.paymentMode, "mollie_terminal_kiosk"); return { orderId: 37 };
      }),
    }) }, webhookBase: "https://api.example.test/oauth", api: async (shopId, path, options) => {
      assert(!inside && allowed); assert.equal(path, "/v2/payments"); assert.equal(options.body.amount.value, "8.09");
      assert.equal(options.body.applicationFee, undefined);
      remote = { ...options.body, details: { terminalId: reader.mollie_terminal_id }, status: "open", mode: "test", id: "tr_new" };
      return remote;
    } });
    const result = await service.start({ kind, shopId: 2, ...(kind === "kiosk" ? { servicePointId: 9,
      checkoutPayload: { client_order_token: "checkout-example" } } : { cashierUserId: 3 }),
      orderIds: [37], amountCents: 809, attemptKey: "bd5d5d86-a8d5-4210-9b66-b73e6e0ea780" });
    assert.equal(result.status, "processing");
    assert.equal(result.providerPaymentId, remote.id);
    assert.equal(row.stripe_payment_intent_id, undefined);
    assert.equal(row.provider, "mollie");
    assert.equal(savedAllocations.length, kind === "standalone" ? 0 : 1);
  });
}

test("confirms a Mollie kiosk cancellation before releasing and hiding the order", async () => {
  const row = { ...session, payment_kind: "order", status: "processing", mollie_service_point_id: 8,
    mollie_create_submitted_at: new Date(), mollie_organization_id: "org_shop" };
  const orders = [{ order_id: 21, amount_cents: 809 }];
  const actions = [];
  const db = { query: async (sql, params) => {
    if (sql.includes("SET mollie_cancel_requested")) row.mollie_cancel_requested = 1;
    else if (sql.includes("UPDATE orders")) {
      assert.match(sql, /payment_status = 'canceled'/);
      assert.deepEqual(params, [row.shopid, 21, 8]);
      actions.push("order-canceled");
    }
    return [{ affectedRows: 1 }];
  } };
  const store = { connection: db, findPaymentSession: async () => ({ ...row }),
    lockPaymentSession: async () => ({ payment: { ...row }, allocations: orders }),
    listPaymentAllocations: async () => orders, findKioskTerminalOrder: async () => null,
    updatePaymentSession: async ({ status }) => { row.status = status; actions.push(status); } };
  const service = buildMollieTerminalPayments({ pool: db, buildStore: () => store, transaction: work => work(db),
    checkout: { finalizeReservations: async ({ orderId, status }) => { assert.equal(orderId, 21); actions.push(status); } },
    hideOrder: async ({ orderId, connection }) => { assert.equal(orderId, 21); assert.equal(connection, db); actions.push("archive"); },
    connectionInfo: async () => ({ organizationId: "org_shop" }),
    api: async () => ({ ...paymentBody(row, "https://example.com"), id: row.mollie_payment_id,
      status: "canceled", mode: "test", details: { terminalId: row.mollie_terminal_id } }) });
  const result = await service.cancel({ shopId: 2, paymentId: 5, kind: "kiosk", servicePointId: 8 });
  assert.equal(result.outcome, "canceled");
  assert.deepEqual(actions, ["canceled", "order-canceled", "release", "archive"]);
});

test("balances verified POS tip lines separately from the base order amount", () => {
  const remote = { ...paymentBody(session, "https://example.com"), id: "tr_abc", status: "paid", mode: "test",
    details: { terminalId: session.mollie_terminal_id }, amount: { value: "9.09", currency: "EUR" },
    lines: [{ type: "tip", totalAmount: { currency: "EUR", value: "1.00" } }] };
  assert.equal(validatePayment(session, remote), 100);
  assert.equal(validatePayment({ ...session, status: "succeeded", mollie_tip_cents: 100 }, remote), 100);
  assert.throws(() => validatePayment(session, { ...remote, lines: [] }), { code: "TERMINAL_RECOVERY_REQUIRED" });
  assert.throws(() => validatePayment({ ...session, status: "succeeded", mollie_tip_cents: 98 }, remote),
    { code: "TERMINAL_RECOVERY_REQUIRED" });
});


test("a submission interrupted before sending can retry only under the same Mollie credential", async () => {
  const f = fixture({ simulateCrash: true });
  const input = { shopId: 2, cashierUserId: 3, kind: "standalone", amountCents: 809,
    attemptKey: "bd5d5d86-a8d5-4210-9b66-b73e6e0ea780", paymentId: 5 };
  assert.equal((await f.service.start(input)).status, "creating");
  f.allowRetry("rotated-credential");
  assert.equal((await f.service.status(input)).status, "creating");
  assert.equal(f.calls().posts, 1);
  f.allowRetry("fixture-token-digest");
  assert.equal((await f.service.status(input)).status, "creating");
  assert.equal((await f.service.status(input)).status, "processing");
  assert.equal(f.calls().posts, 2);
});
