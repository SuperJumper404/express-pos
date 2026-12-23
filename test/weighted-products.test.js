const test = require("node:test");
const assert = require("node:assert/strict");
const { buildCheckoutController, buildCheckoutModule } = require("../src/modules/m_checkout");
const { buildOrderEditingModule } = require("../src/modules/m_orderEditing");
const { buildProductController } = require("../src/controllers/c_products");
const { buildProductModule } = require("../src/modules/m_products");
const { groupResolvedConfigurationRows } = require("../src/modules/m_customizations");

const response = () => ({
  status(code) { this.code = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const kg = { id: 21, shopid: 7, sale_unit: "kg", track_stock: 0, price: "12.35", vat_rate: 10 };
const unit = { ...kg, id: 22, sale_unit: "unit", price: 2 };
const line = { product_id: 21, quantity: 1, weight_grams: 500, price_per_kg: 1, price: 1 };
const cashier = { id: 5, access: 1, status: 1, module_permissions: ["cashregister"] };

function fixture({ actor = cashier, point = "counter", product = kg } = {}) {
  const details = [];
  let saved;
  const repository = {
    findUserById: async () => actor,
    findSystemPoint: async () => ({ id: 1, type: point, is_active: 1 }),
    findOrderByToken: async () => saved,
    getProducts: async ({ productIds }) => [product, unit].filter(row => productIds.includes(row.id)),
    insertOrder: async ({ order }) => {
      saved = { id: 42, ...order };
      return { insertId: saved.id };
    },
    lockExpiredReservations: async () => [],
    insertOrderDetail: async ({ detail }) => ({ insertId: details.push(detail) }),
  };
  const checkout = buildCheckoutModule({
    repository, withTransaction: work => work({}), getResolvedProductConfigurations: async () => new Map(),
  });
  const handler = buildCheckoutController({ checkout });
  const submit = async (items = [line], body = {}, session = {}) => {
    const res = response();
    await handler({
      shopid: 7, id: 5, sessionSubject: "staff", ...session,
      body: { items, customer: { name: "Client" }, expected_total: 6.18, payment_mode: "paiement au comptoir",
        client_order_token: "weight-token", ...body },
    }, res);
    return res.body;
  };
  return { details, submit };
}

test("checkout prices individual weighings in cents, snapshots grams, and binds retries to weight", async () => {
  const { submit, details } = fixture();
  const items = [line, { product_id: 21, quantity: 1, weightGrams: 250 }, { product_id: 22, quantity: 2 }];
  const changed = await submit(items);
  assert.equal(changed.data.code, "ORDER_REPRICE_REQUIRED");
  assert.deepEqual(changed.data.server_quote.items.map(row => [row.weight_grams, row.price_per_kg, row.unit_price]),
    [[500, 12.35, 6.18], [250, 12.35, 3.09], [undefined, undefined, 2]]);
  assert.equal(details.length, 0);
  const body = { expected_total: 13.27 };
  assert.equal((await submit(items, body)).code, 201);
  assert.deepEqual(details.map(row => [row.qty, row.price, row.total, row.weight_grams, row.price_per_kg]),
    [[1, 6.18, 6.18, 500, 12.35], [1, 3.09, 3.09, 250, 12.35], [2, 2, 4, undefined, undefined]]);
  assert.equal(details[0].total_ht + details[0].total_vat, 6.18);
  assert.equal((await submit([...items].reverse(), body)).data.idempotent_replay, true);
  assert.equal((await submit([{ ...line, weight_grams: 499 }, ...items.slice(1)], body)).data.code, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(details.length, 3);
});

test("checkout rejects invalid measurements, unit sales with grams and incompatible configurations", async () => {
  const { submit, details } = fixture();
  for (const weight_grams of [null, 0, -1, 0.1, "500", true, 15001]) {
    assert.equal((await submit([{ ...line, weight_grams }])).data.code, "WEIGHT_INVALID");
  }
  for (const [patch, code] of [
    [{ weight_grams: undefined }, "WEIGHT_REQUIRED"], [{ quantity: 2 }, "WEIGHT_REQUIRED"],
    [{ weightGrams: 501 }, "WEIGHT_INVALID"], [{ product_id: 22 }, "WEIGHT_UNEXPECTED"],
    [{ selected_choice_ids: [1] }, "WEIGHTED_PRODUCT_CUSTOMIZATION"],
  ]) assert.equal((await submit([{ ...line, ...patch }])).data.code, code);
  assert.equal(details.length, 0);
  assert.equal((await fixture({ product: { ...kg, track_stock: 1 } }).submit()).data.code, "WEIGHTED_PRODUCT_STOCK");
  assert.equal((await fixture({ product: { ...kg, price: 0.01 } }).submit([{ ...line, weight_grams: 1 }])).data.code, "WEIGHTED_PRODUCT_PRICE");
  assert.equal((await submit([{ ...line, weight_grams: 15000 }], { expected_total: 185.25 })).code, 201);
});

test("only authorized cashiers may submit or replay a weighing", async () => {
  for (const opts of [{ point: "kiosk" }, { actor: { ...cashier, module_permissions: ["orders"] } },
    { actor: { ...cashier, status: 0 } }, { actor: { ...cashier, access: 4 } }]) {
    assert.equal((await fixture(opts).submit()).data.code, "WEIGHT_FORBIDDEN");
  }
  const { submit } = fixture();
  assert.equal((await submit()).code, 201);
  assert.equal((await fixture({ actor: { ...cashier, access: 0 }, point: "table" }).submit()).code, 201);
  assert.equal((await fixture().submit([line], { payment_mode: "stripe_terminal_kiosk" })).data.code, "WEIGHT_FORBIDDEN");
  for (const orderSource of ["borne", "table_qr", "web"]) {
    const result = await submit([line], {}, { sessionSubject: "service_point", servicePointId: 2, orderSource });
    assert.equal(result.data.code, "WEIGHT_FORBIDDEN");
  }
});

test("a weighing cannot be silently removed or repriced during an edit", async () => {
  const order = async () => ({ id: 42, status: 1, payment_status: "unpaid" });
  const details = async () => [{ id: 1, weight_grams: 500 }];
  const editing = buildOrderEditingModule({
    repository: { findOrder: order, lockOrder: order, findOrderDetails: details, lockDetails: details },
    withTransaction: work => work({}),
  });
  const ids = { orderId: 42, shopId: 7 };
  await assert.rejects(editing.getEditableOrder(ids), { code: "WEIGHTED_ORDER_NOT_EDITABLE" });
  await assert.rejects(editing.amendOrder({ ...ids, operatorId: 5, contentRevision: "old", items: [], expectedTotal: 0 }),
    { code: "WEIGHTED_ORDER_NOT_EDITABLE" });
});

test("product controller enforces kg constraints and hides weighings from public service points", async () => {
  let created;
  const controller = buildProductController({
    products: { mAddProduct: async body => { created = body; }, mAllProduct: async () => [kg, unit], mDetailProduct: async () => [kg] },
    fileSystem: { existsSync: () => false }, publicImagePath: ".",
  });
  const add = async patch => {
    const res = response();
    await controller.addProduct({ shopid: 7, file: { filename: "product.jpg" },
      body: { name: "Fromage", categoryid: 1, sale_unit: "kg", price: "12,35", ...patch } }, res);
    return res.body;
  };
  assert.equal((await add({})).code, 201);
  assert.equal(created.price, 12.35);
  assert.equal(created.track_stock, 0);
  for (const patch of [{ price: 0 }, { sale_unit: "g" }, { track_stock: "1" }, { customization_config: "[{}]" }]) {
    assert.equal((await add(patch)).code, 422);
  }
  const req = { shopid: 7, sessionSubject: "service_point", params: { id: 21 } };
  for (const access of [0, 1]) {
    const staff = { ...req, access, sessionSubject: "staff" };
    assert.deepEqual((await controller.allProduct(staff, response())).body.data, [kg, unit]);
    assert.deepEqual((await controller.detailProduct(staff, response())).body.data, [kg]);
  }
  assert.deepEqual((await controller.allProduct(req, response())).body.data, [unit]);
  assert.equal((await controller.detailProduct(req, response())).code, 404);
});

test("partial product updates and linked choices cannot bypass kg restrictions", async () => {
  const connection = { query: async sql => {
    if (sql.includes("UPDATE products SET")) return [{ affectedRows: 1 }];
    if (sql.includes("SELECT products.*")) return [[kg]];
    if (sql.includes("FROM customization_step_choices")) return [[{ id: 1 }]];
    throw new Error("Unexpected query");
  } };
  const products = buildProductModule({ withTransaction: work => work(connection) });
  await assert.rejects(products.mUpdateProduct({ sale_unit: "kg" }, 21, 7), { code: "WEIGHTED_PRODUCT_CUSTOMIZATION" });
  const steps = groupResolvedConfigurationRows([{ product_id: 22, product_step_id: 3, product_step_choice_id: 4,
    choice_type: "linked_product", linked_product_id: 21, resolved_linked_product_id: 21,
    linked_sale_unit: "kg", linked_product_track_stock: 0 }]);
  assert.equal(steps.get(22)[0].choices[0].available, false);
});
