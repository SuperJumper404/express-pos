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
