const assert = require("node:assert/strict");
const test = require("node:test");
const { createCatalogImportStore } = require("../src/modules/m_catalogImport");

const catalog = {
  schemaVersion: 1,
  currency: "EUR",
  categories: [{ ref: "pizza", name: "Pizza" }],
  products: [{
    ref: "reine",
    name: "Reine",
    categoryRef: "pizza",
    variants: [{ ref: "standard", name: "Standard", priceCents: 900 }],
  }],
};

test("reclassification writes only categoryid on the same shop product and is idempotent", async () => {
  const rows = [{ id: 4, name: "Tomate", sort_order: 10 }];
  const product = { id: 3, catalog_ref: "reine", categoryid: 4, name: "Reine", price: 9, image: "kept.jpg" };
  const writes = [];
  const connection = {
    async query(sql, params) {
      if (/FROM shop/.test(sql)) return [[{ id: 1 }]];
      if (/FROM category/.test(sql)) return [rows];
      if (/FROM products p\s+WHERE/.test(sql)) return [[product]];
      if (/SELECT/.test(sql)) return [[]];
      if (/INSERT INTO/.test(sql) && params[0] === "category") {
        rows.push({ id: 5, ...params[1] });
        return [{ insertId: 5 }];
      }
      assert.match(sql, /UPDATE products SET .*WHERE id = \? AND shopid = \?/);
      writes.push(params);
      Object.assign(product, params[0]);
      return [{ affectedRows: 1 }];
    },
  };
  const store = createCatalogImportStore({ withTransaction: (work) => work(connection) });
  const input = { shopId: 1, catalog };
  for (let i = 0; i < 2; i++) {
    const preview = await store.preview(input);
    await store.apply({ ...input, revision: preview.revision });
  }
  assert.deepEqual(writes, [[{ categoryid: 5 }, 3, 1]]);
});

test("a stale preview aborts apply before asking for image writes", async () => {
  let price = 7;
  const connection = {
    query: async (sql) => {
      if (/FROM shop/.test(sql)) return [[{ id: 1 }]];
      if (/FROM category/.test(sql)) return [[{ id: 2, catalog_ref: "pizza", name: "Pizza", sort_order: 10 }]];
      if (/FROM products p\s+WHERE/.test(sql)) return [[{
        id: 3, catalog_ref: "reine", name: "Reine", categoryid: 2, price, sort_order: 10,
      }]];
      if (/SELECT/.test(sql)) return [[]];
      assert.fail(`unexpected query: ${sql}`);
    },
  };
  const store = createCatalogImportStore({ withTransaction: (work) => work(connection) });
  const result = await store.preview({ shopId: 1, catalog });
  price = 8;
  await assert.rejects(store.apply({
    shopId: 1,
    catalog,
    revision: result.revision,
    prepareImages: () => { assert.fail("stale preview must not write images"); },
  }), { status: 409, code: "CATALOG_IMPORT_STALE" });
});

test("a category photo changed since preview invalidates the replacement before file transfer", async () => {
  let image = "a.png";
  const connection = {
    async query(sql) {
      if (/FROM shop/.test(sql)) return [[{ id: 1 }]];
      if (/FROM category/.test(sql)) return [[{
        id: 2, catalog_ref: "pizza", name: "Pizza", sort_order: 10, image: /\bimage\b/.test(sql) ? image : undefined,
      }]];
      if (/SELECT/.test(sql)) return [[]];
      assert.fail(sql);
    },
  };
  const store = createCatalogImportStore({ withTransaction: work => work(connection) });
  const input = { shopId: 1, catalog };
  const { revision } = await store.preview(input);
  image = "b.png";
  await assert.rejects(store.apply({
    ...input, revision, prepareImages() { assert.fail("stale preview must not write images"); },
  }), { status: 409, code: "CATALOG_IMPORT_STALE" });
});

test("rejects unsafe category paths before suggesting matching assets", async () => {
  const store = createCatalogImportStore({ withTransaction: work => work({
    query: async sql => /FROM shop/.test(sql) ? [[{ id: 1 }]] : [[]],
  }) });
  const categories = [{ ref: "pizza", name: "Pizza", image: "../outside.png" }];
  await assert.rejects(store.preview({ shopId: 1, catalog: { ...catalog, categories } }),
    { status: 422, code: "CATALOG_IMPORT_INVALID" });
});
