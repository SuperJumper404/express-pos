const assert = require("node:assert/strict");
const { test } = require("node:test");
const { withDeliveryDatabase } = require("./helpers/deliveryDatabase");
const { createTransactionRunner } = require("../src/helpers/withTransaction");
const { buildCashClosures } = require("../src/modules/m_cashClosures");

test("X and Z exclude hidden archives from sales, payment totals, reconciliation and VAT", {
  skip: !process.env.DELIVERY_TEST_DATABASE_URL && "requires disposable local MySQL",
}, async () => withDeliveryDatabase(async ({ pool, seedScenario }) => {
  await seedScenario();
  let now = "2026-12-01 20:00:00.000000";
  const service = buildCashClosures({
    runInTransaction: createTransactionRunner(pool),
    clock: () => now,
  });
  await pool.query(`UPDATE archives SET archived_at='2026-12-01 10:00:00',
    payment='Cash', hidden_from_history=1 WHERE id=32`);
  await pool.query(`INSERT INTO archives
    (id, shopid, ordernumber, customer, customerID, operator, subtotal, created, finished, token, payment, archived_at)
    VALUES (33, 7, 'VISIBLE', 'Guest', 10, 10, 12, '2026-12-01 11:00:00',
      '2026-12-01 11:00:00', 'visible', 'CB', '2026-12-01 11:00:00')`);
  await pool.query(`INSERT INTO archivesdetail
    (orderid, productid, price, qty, total, vat_rate, total_ht, total_vat)
    VALUES (32,21,12.5,1,12.5,10,11.36,1.14), (33,21,12,1,12,20,10,2)`);

  const x = await service.mGetCurrentCashClosure(7);
  const z = await service.mCloseCurrentCashClosure({ shopId: 7, userId: 10 });
  for (const ticket of [x, z]) {
    assert.equal(ticket.orders_count, 1);
    assert.equal(ticket.total_revenue, 12);
    assert.deepEqual(ticket.payments_summary, [{ payment: "Carte bancaire", orders_count: 1, total: 12 }]);
    assert.deepEqual(ticket.vat_summary, [{ vat_rate: "20.00", total_ht: 10, total_vat: 2, total_ttc: 12 }]);
    assert.equal(ticket.reconciliation.expected_cash_cents, 0);
    assert.equal(ticket.reconciliation.expected_card_cents, 1200);
  }

  // A second period with only hidden orders must not produce an empty Z.
  now = "2026-12-02 20:00:00.000000";
  await pool.query(`INSERT INTO archives
    (shopid, ordernumber, customer, customerID, operator, subtotal, created, finished, token, archived_at, hidden_from_history)
    VALUES (7, 'HIDDEN', 'Guest', 10, 10, 8, '2026-12-02 10:00:00',
      '2026-12-02 10:00:00', 'hidden', '2026-12-02 10:00:00', 1)`);
  const next = await service.mGetCurrentCashClosure(7);
  assert.equal(next.last_closure_id, z.id);
  assert.equal(next.orders_count, 0);
  assert.equal(next.total_revenue, 0);
  await assert.rejects(service.mCloseCurrentCashClosure({ shopId: 7, userId: 10 }),
    /aucune commande a cloturer/);
  const [rows] = await pool.query("SELECT id, orders_count, total_revenue FROM cash_closures WHERE shopid=7");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, z.id);
  assert.equal(rows[0].orders_count, 1);
  assert.equal(Number(rows[0].total_revenue), 12);
}));
