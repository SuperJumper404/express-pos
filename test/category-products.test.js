const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const prefix = require("../src/config/prefix");

// Keep the real authentication, routes and transaction runner. Record the SQL
// at the two database boundaries without connecting to a configured shop.
const key = "category-products-test";
const rows = [{ id: 21, name: "Pizza", categoryId: 3 }];
let calls, categories, affectedRows;
const record = (sql, params) => calls.push([sql.trim().replace(/\s+/g, " "), params]);
const transaction = {
  beginTransaction: async () => calls.push("begin"),
  commit: async () => calls.push("commit"),
  rollback: async () => calls.push("rollback"),
  release: () => calls.push("release"),
  async query(sql, params) {
    record(sql, params);
    if (sql.includes("FROM category")) return [categories];
    if (sql.includes("UPDATE products")) return [{ affectedRows }];
    throw new Error("Unexpected query");
  },
};
require.cache[require.resolve("../src/helpers/env")] = { loaded: true, exports: { envJWTKEY: key } };
require.cache[require.resolve("../src/config/dbPool")] = { exports: {
  getConnection: async () => transaction,
  query: async (sql, [id, shopid]) => {
    if (!sql.includes("FROM users")) throw new Error("Unexpected query");
    return [[{ id, shopid, status: 1, access: id === 10 ? 0 : 1 }]];
  },
} };
require.cache[require.resolve("../src/config/db")] = { exports: {
  query(sql, params, callback) {
    record(sql, params);
    callback(null, rows);
  },
} };

let server;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use(prefix, require("../src/routers/r_category"));
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
});
after(() => server.close());
beforeEach(() => {
  calls = [];
  categories = [{ id: 3 }, { id: 4 }];
  affectedRows = 2;
});

const move = { sourceCategoryId: 3, destinationCategoryId: 4, productIds: [21, 22] };
const request = (method, body, actor = { id: 10 }) => {
  const headers = { "content-type": "application/json" };
  if (actor) headers.authorization = "Bearer " + jwt.sign({ shopid: 7, ...actor }, key);
  const url = "http://127.0.0.1:" + server.address().port + prefix + "/categories/products?shopid=99";
  return fetch(url, { method, headers, body: JSON.stringify(body) });
};

test("both endpoints require an authenticated staff administrator", async () => {
  for (const method of ["GET", "PATCH"]) {
    const body = method === "PATCH" ? move : undefined;
    assert.equal((await request(method, body, null)).status, 401);
    assert.equal((await request(method, body, { id: 11 })).status, 403);
    assert.equal((await request(method, body, { subject_type: "service_point", access: 0 })).status, 403);
  }
  assert.deepEqual(calls, []);
});

test("lists only active product summaries for the authenticated shop", async () => {
  const response = await request("GET");
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, rows);
  const [[sql, params]] = calls;
  assert.match(sql, /SELECT id, name, categoryid AS categoryId FROM products WHERE shopid = \? AND archived = 0/i);
  assert.deepEqual(params, [7]);
});

test("locks both shop categories and updates only the selected product categories in place", async () => {
  const response = await request("PATCH", { ...move, shopid: 99, image: "ignored" });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, { moved: 2 });
  const [begin, [lock, lockParams], [update, updateParams], commit, release] = calls;
  assert.deepEqual([begin, commit, release], ["begin", "commit", "release"]);
  assert.match(lock, /FROM category WHERE shopid = \? AND id IN \(\?\) ORDER BY id FOR UPDATE/i);
  assert.deepEqual(lockParams, [7, [3, 4]]);
  assert.match(update, /^UPDATE products SET categoryid = \?, updated = NOW\(\) WHERE shopid = \? AND categoryid = \? AND archived = 0 AND id IN \(\?\)$/i);
  assert.deepEqual(updateParams, [4, 7, 3, [21, 22]]);
});

test("rejects malformed or duplicate IDs and oversized batches before starting a transaction", async () => {
  for (const changes of [
    { sourceCategoryId: 0 }, { destinationCategoryId: 3 }, { destinationCategoryId: "4" },
    { productIds: null }, { productIds: [] }, { productIds: [21, 21] }, { productIds: [true] },
    { productIds: [1.5] }, { productIds: [-1] }, { productIds: [Number.MAX_SAFE_INTEGER + 1] },
    { productIds: Array.from({ length: 1001 }, (_, index) => index + 1) },
  ]) {
    assert.equal((await request("PATCH", { ...move, ...changes })).status, 422);
  }
  assert.deepEqual(calls, []);
});

test("an absent or foreign category aborts the transaction before any update", async () => {
  categories = [{ id: 3 }];
  const response = await request("PATCH", move);
  assert.equal(response.status, 409);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.slice(2), ["rollback", "release"]);
});

test("a stale, archived or foreign product rolls back the entire batch", async () => {
  affectedRows = 1;
  const response = await request("PATCH", move);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).data, null);
  assert.deepEqual(calls.slice(3), ["rollback", "release"]);
});
