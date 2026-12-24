const assert = require("node:assert/strict");
const { test } = require("node:test");
const db = {};
require.cache[require.resolve("../src/config/db")] = { exports: db };
const { allOrder } = require("../src/controllers/c_orders");

test("staff orders includes unpaid terminal and split holds even before the first payment", async () => {
  let sql;
  db.query = (statement, args, done) => {
    sql = statement;
    assert.deepEqual(args, [7]);
    done(null, []);
  };
  const res = { status() { return this; }, json() {} };
  const request = { shopid: 7, id: 22, access: 1, sessionSubject: "staff", query: { includePendingSplits: "1" },
    currentUser: { id: 22, shopid: 7, status: 1, access: 1 } };
  await allOrder(request, res);
  assert.match(sql, /orders.status = 0 AND orders.counter_checkout_hold IN \('split', 'terminal'\) AND orders.payment_status = 'unpaid'/);
  assert.match(sql, /SUM\(part.amount_cents\)/);
  assert.match(sql, /part.terminal_key IS NULL OR split_payment.status = 'succeeded'/);
  for (const override of [{ sessionSubject: "service_point" }, { access: 5 }, { query: {} }]) {
    await allOrder({ ...request, ...override }, res);
    assert.doesNotMatch(sql, /orders.counter_checkout_hold IN/);
  }
});
