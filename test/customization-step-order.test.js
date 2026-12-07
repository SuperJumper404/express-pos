const assert = require("node:assert/strict");
const test = require("node:test");
const dbPool = require("../src/config/dbPool");
const router = require("../src/routers/r_customizations");
const { authentication, authAdmin } = require("../src/helpers/middleware/auth");
const {
  applyDefaultCustomizationOrder,
  getResolvedProductConfigurations,
  groupResolvedConfigurationRows,
  listCustomizationSteps,
  replaceProductConfiguration,
  updateDefaultCustomizationOrder,
} = require("../src/modules/m_customizations");
const { buildProductController } = require("../src/controllers/c_products");

test("shared catalog lists ranked steps first and breaks ties by ID", async () => {
  const rows = [
    { step_id: 1, step_default_position: null },
    { step_id: 4, step_default_position: 1 },
    { step_id: 5, step_default_position: 0 },
    { step_id: 2, step_default_position: 1 },
  ];
  const steps = await listCustomizationSteps(7, {
    async query(sql, params) {
      assert.match(sql, /step\.default_position AS step_default_position/);
      assert.deepEqual(params, [7]);
      return [rows];
    },
  });
  assert.deepEqual(steps.map(({ id, default_position }) => [id, default_position]), [
    [5, 0], [2, 1], [4, 1], [1, null],
  ]);
});

test("shared order overrides positions only for default-mode products at every linked level", async () => {
  const row = (product_id, step_id, step_position, step_default_position, customization_order_mode) => ({
    product_id, step_id, step_position, step_default_position, customization_order_mode,
    product_step_id: product_id * 100 + step_id, minimum_choices: 0, maximum_choices: 1,
  });
  const childRows = [
    row(40, 4, 0, null, "default"),
    row(40, 7, 1, 4, "default"),
    row(40, 3, 2, 4, "default"),
    row(40, 2, 3, null, "default"),
  ];
  const rootRows = [
    {
      ...row(30, 7, 8, 4, "custom"),
      product_step_choice_id: 99,
      choice_type: "linked_product",
      linked_product_id: 40,
      resolved_linked_product_id: 40,
      linked_stock: 3,
    },
    row(30, 3, 9, 0, "custom"),
  ];
  const queryRows = [...rootRows, ...childRows];
  const resolved = await getResolvedProductConfigurations({
    shopId: 7,
    productIds: [30],
    connection: {
      async query(sql, [shopId, ids]) {
        assert.equal(shopId, 7);
        assert.match(sql, /p\.customization_order_mode/);
        assert.match(sql, /step\.default_position AS step_default_position/);
        return [queryRows.filter(({ product_id }) => ids.includes(product_id))];
      },
    },
  });
  const orders = (steps) => steps.map(({ step_id, position }) => [step_id, position]);
  const rootSteps = resolved.get(30);
  assert.deepEqual(orders(rootSteps), [[7, 8], [3, 9]]);
  assert.deepEqual(orders(rootSteps[0].choices[0].linked_product_customization_steps), [
    [3, 0], [7, 1], [2, 2], [4, 3],
  ]);

  childRows[1].step_default_position = 1;
  assert.deepEqual(orders(groupResolvedConfigurationRows(childRows).get(40)), [
    [7, 0], [3, 1], [2, 2], [4, 3],
  ]);
});

test("saving the shared order accepts only a complete unique list of owned catalog IDs", async () => {
  const writes = [];
  const connection = {
    async query(sql, params) {
      if (/SELECT id FROM customization_steps/.test(sql)) {
        assert.match(sql, /shop_id = \?[\s\S]*FOR UPDATE/);
        assert.deepEqual(params, [7]);
        return [[{ id: 2 }, { id: 3 }]];
      }
      assert.match(sql, /UPDATE customization_steps[\s\S]*default_position[\s\S]*shop_id = \?/);
      writes.push(params);
      return [{ affectedRows: 1 }];
    },
  };
  const save = (stepIds) => Promise.resolve().then(() =>
    updateDefaultCustomizationOrder({ shopId: 7, stepIds, connection }));
  await assert.rejects(save([2, "02"]), { code: "CUSTOMIZATION_STEP_ORDER_INVALID" });
  await assert.rejects(save([2]), { code: "CUSTOMIZATION_STEP_ORDER_CHANGED" });
  await assert.rejects(save([2, 400]), { code: "CUSTOMIZATION_STEP_ORDER_CHANGED" });
  assert.deepEqual(writes, []);
  await save([3, 2]);
  assert.deepEqual(writes, [[0, 3, 7], [1, 2, 7]]);
});

test("bulk apply validates the whole tenant batch before changing only product modes", async () => {
  const writes = [];
  const connection = {
    async query(sql, params) {
      if (/SELECT id, archived FROM products/.test(sql)) {
        assert.match(sql, /WHERE shopid = \? AND id IN \(\?\)[\s\S]*FOR UPDATE/);
        assert.equal(params[0], 7);
        return [params[1].filter((id) => id !== 40).map((id) => ({ id }))];
      }
      assert.match(sql, /UPDATE products SET customization_order_mode = 'default'[\s\S]*shopid = \?/);
      writes.push(params);
      return [{ affectedRows: 2 }];
    },
  };
  const apply = (productIds) => Promise.resolve().then(() =>
    applyDefaultCustomizationOrder({ shopId: 7, productIds, connection }));
  await assert.rejects(apply([30, "030"]), { code: "CUSTOMIZATION_PRODUCTS_INVALID" });
  await assert.rejects(apply([30, 40]), { code: "CUSTOMIZATION_PRODUCTS_NOT_OWNED" });
  assert.deepEqual(writes, []);
  await apply([30, 35]);
  assert.deepEqual(writes, [[7, [30, 35]]]);
});

test("order-only PUT updates contextual positions and mode without replacing rows", async () => {
  const writes = [];
  const connection = {
    async query(sql, params) {
      if (/SELECT p\.id/.test(sql)) {
        assert.match(sql, /p\.shopid = \?[\s\S]*FOR UPDATE/);
        return [params[1] === 7 ? [{ id: 30 }] : []];
      }
      if (/SELECT product_step\.step_id/.test(sql)) {
        assert.match(sql, /JOIN customization_steps step[\s\S]*step\.shop_id = \?/);
        assert.match(sql, /FOR UPDATE OF product_step/);
        assert.deepEqual(params, [7, 30]);
        return [[{ step_id: 2 }, { step_id: 3 }]];
      }
      assert.doesNotMatch(sql, /\bDELETE\b|\bINSERT\b|product_customization_step_choices/);
      if (/UPDATE product_customization_steps/.test(sql)) {
        assert.match(sql, /SET position = \?[\s\S]*WHERE product_id = \? AND step_id = \?/);
      } else {
        assert.match(sql, /UPDATE products SET customization_order_mode = \?[\s\S]*WHERE id = \? AND shopid = \?/);
      }
      writes.push(params);
      return [{ affectedRows: 1 }];
    },
  };
  const save = (mode, step_ids, shopId = 7) => replaceProductConfiguration({
    shopId, productId: 30, order: { mode, step_ids }, connection,
  });
  await assert.rejects(save("custom", [3, 2], 8), { code: "CUSTOMIZATION_PRODUCT_NOT_FOUND" });
  await assert.rejects(save("custom", [3, 400]), { code: "CUSTOMIZATION_STEP_ORDER_CHANGED" });
  await assert.rejects(save("default", [2, 2]), { code: "CUSTOMIZATION_STEP_ORDER_INVALID" });
  await assert.rejects(save("other", [3, 2]), { code: "CUSTOMIZATION_ORDER_MODE_INVALID" });
  assert.deepEqual(writes, []);
  await save("custom", [3, 2]);
  assert.deepEqual(writes, [[0, 30, 3], [1, 30, 2], ["custom", 30, 7]]);
});

test("a combined PUT validates the post-mutation attachment set in the same transaction", async () => {
  const attached = [{ step_id: 2, position: 0 }];
  const writes = [];
  const connection = {
    async query(sql, params) {
      if (/SELECT p\.id/.test(sql)) return [[{ id: 30 }]];
      if (/SELECT step\.id/.test(sql)) return [[{ id: 3 }]];
      if (/SELECT step_id, position|SELECT product_step\.step_id/.test(sql)) {
        return [attached.slice()];
      }
      if (/INSERT INTO product_customization_steps/.test(sql)) {
        attached.push({ step_id: params[1], position: params[2] });
        return [{ insertId: 100 }];
      }
      assert.match(sql, /UPDATE product_customization_steps|UPDATE products SET customization_order_mode/);
      writes.push(params);
      return [{ affectedRows: 1 }];
    },
  };
  await replaceProductConfiguration({
    shopId: 7, productId: 30, connection, append: true,
    steps: [{ step_id: 3, minimum_choices: 0, maximum_choices: 1, choices: [] }],
    order: { mode: "custom", step_ids: [3, 2] },
  });
  assert.deepEqual(writes, [[0, 30, 3], [1, 30, 2], ["custom", 30, 7]]);
});

test("a stale order rolls back a config write through the production transaction wrapper", async (t) => {
  const events = [];
  t.mock.method(dbPool, "getConnection", async () => ({
    async beginTransaction() { events.push("begin"); },
    async commit() { events.push("commit"); },
    async rollback() { events.push("rollback"); },
    release() { events.push("release"); },
    async query(sql) {
      if (/SELECT p\.id/.test(sql)) return [[{ id: 30 }]];
      if (/SELECT step\.id/.test(sql)) return [[{ id: 3 }]];
      if (/SELECT step_id, position/.test(sql)) return [[{ step_id: 2, position: 0 }]];
      if (/INSERT INTO product_customization_steps/.test(sql)) {
        events.push("append");
        return [{ insertId: 100 }];
      }
      if (/SELECT product_step\.step_id/.test(sql)) return [[{ step_id: 2 }, { step_id: 3 }]];
      throw new Error("A stale order should have prevented order updates");
    },
  }));
  await assert.rejects(replaceProductConfiguration({
    shopId: 7, productId: 30, append: true,
    steps: [{ step_id: 3, minimum_choices: 0, maximum_choices: 1, choices: [] }],
    order: { mode: "custom", step_ids: [2] },
  }), { code: "CUSTOMIZATION_STEP_ORDER_CHANGED" });
  assert.deepEqual(events, ["begin", "append", "rollback", "release"]);
});

test("shared order write endpoints are authenticated and admin-only", () => {
  for (const [method, path] of [
    ["patch", "/customization-steps/default-order"],
    ["post", "/customization-steps/apply-default-order"],
  ]) {
    const route = router.stack.find(({ route }) => route?.path === path && route.methods[method]);
    assert.deepEqual(route.route.stack.slice(0, 2).map(({ handle }) => handle), [
      authentication, authAdmin,
    ]);
  }
});

test("product controller accepts order-only payloads and validates the optional creation mode", async () => {
  const calls = [];
  const controller = buildProductController({
    products: {
      async mAddProduct(data) { calls.push(data); },
      async mReplaceProductCustomizationConfig(data) { calls.push(data); },
    },
    fileSystem: { existsSync: () => false },
  });
  const fakeResponse = () => ({
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  });
  const order = { mode: "default", step_ids: [3, 2] };
  const orderResponse = fakeResponse();
  await controller.updateProductCustomizationConfig({
    shopid: 7, params: { id: "30" }, body: { order },
  }, orderResponse);
  assert.equal(orderResponse.statusCode, 200);
  assert.equal(calls[0].steps, undefined);
  assert.deepEqual(calls[0].order, order);
  const create = async (mode) => {
    const response = fakeResponse();
    await controller.addProduct({
      shopid: 7, file: { filename: "image.webp" },
      body: { name: "Menu", categoryid: "4", price: "5", stock: "10", customization_order_mode: mode },
    }, response);
    return response;
  };
  assert.equal((await create("default")).statusCode, 201);
  assert.equal(calls[1].customization_order_mode, "default");
  assert.equal((await create("automatic")).statusCode, 422);
  assert.equal(calls.length, 2);
});
