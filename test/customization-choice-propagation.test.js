const assert = require("assert");
const pool = require("../src/config/dbPool");
const {
  createCustomizationStep,
  createCustomizationChoice,
  deleteCustomizationChoicePermanently,
  getCustomizationStep,
  listCustomizationSteps,
  replaceProductConfiguration,
  updateCustomizationStep,
} = require("../src/modules/m_customizations");

const testStepPriceUpdate = async () => {
  const events = [];
  const productPriceWrites = [];
  const updateConnection = {
    async beginTransaction() { events.push("begin"); },
    async commit() { events.push("commit"); },
    async rollback() { events.push("rollback"); },
    release() { events.push("release"); },
    async query(sql, params) {
      if (/SELECT step\.id FROM customization_steps step/.test(sql)) {
        assert.match(sql, /FOR UPDATE/);
        assert.deepStrictEqual(params, [10, 7]);
        return [[{ id: 10 }]];
      }
      if (/SELECT[\s\S]*step\.id AS step_id/.test(sql)) {
        return [[{ step_id: 10, step_name: "Boissons", step_active: 1 }]];
      }
      if (/SELECT id FROM customization_step_choices/.test(sql)) {
        assert.match(sql, /WHERE step_id = \? AND id IN \(\?\)[\s\S]*FOR UPDATE/);
        assert.strictEqual(params[0], 10);
        return [params[1].filter((id) => [55, 56].includes(id)).map((id) => ({ id }))];
      }
      if (/UPDATE customization_steps/.test(sql)) return [{ affectedRows: 1 }];
      if (/UPDATE customization_step_choices/.test(sql)) {
        assert.match(sql, /SET default_extra_price = \?, updated = NOW\(\)\s+WHERE step_id = \? AND id = \?/);
        assert.deepStrictEqual(params, ["1.25", 10, 55]);
        return [{ affectedRows: 1 }];
      }
      if (/UPDATE product_customization_step_choices/.test(sql)) {
        assert.match(sql, /ON product_step\.id = product_choice\.product_customization_step_id/);
        assert.match(sql, /ON product\.id = product_step\.product_id/);
        assert.match(sql, /product\.super_rules IS NULL/, "Les suppléments partagés ne remplacent pas les prix unitaires");
        assert.match(sql, /SET product_choice\.extra_price = \?\s+WHERE product_step\.step_id = \? AND product_choice\.step_choice_id = \?\s+AND product\.shopid = \?/);
        productPriceWrites.push(params);
        return [{ affectedRows: 2 }];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const getConnection = pool.getConnection;
  pool.getConnection = async () => updateConnection;
  const change = (choicePrices) => updateCustomizationStep({
    shopId: 7,
    stepId: 10,
    data: { name: "Boissons fraîches", choice_prices: choicePrices },
  });
  try {
    await change([{ choice_id: 55, default_extra_price: "1.25" }]);
    assert.deepStrictEqual(productPriceWrites, [["1.25", 10, 55, 7]]);
    assert.deepStrictEqual(events.splice(0), ["begin", "commit", "release"]);
    await assert.rejects(
      change([
        { choice_id: 55, default_extra_price: "1.25" },
        { choice_id: 99, default_extra_price: "0.00" },
      ]),
      { code: "CUSTOMIZATION_CHOICE_STEP_MISMATCH" },
    );
    assert.deepStrictEqual(productPriceWrites, [["1.25", 10, 55, 7]]);
    assert.deepStrictEqual(events, ["begin", "rollback", "release"]);
  } finally {
    pool.getConnection = getConnection;
  }
};

const calls = [];
const testRepeatableStepCatalog = async () => {
  let stock = 3;
  let repeatable = true;
  let blockedProduct = null;
  const writes = [];
  const connection = {
    async query(sql, params) {
      if (/SELECT step\.id FROM customization_steps step/.test(sql)) return [[{ id: 10 }]];
      if (/step\.id AS step_id/.test(sql)) {
        return [[{
          step_id: 10, step_name: "Viandes", step_active: 1, allow_repeated_choices: repeatable ? 1 : 0,
          choice_id: 55, choice_active: 1, choice_type: "linked_product", linked_product_id: 12,
          linked_stock: stock, linked_product_track_stock: 1,
        }]];
      }
      if (/HAVING COUNT\(DISTINCT choice\.id\)/.test(sql)) {
        assert.deepStrictEqual(params, [10, 7]);
        assert.match(sql, /product_step\.active = 1/);
        assert.match(sql, /product_step\.minimum_choices > COUNT\(DISTINCT choice\.id\)|COUNT\(DISTINCT choice\.id\) < product_step\.minimum_choices/);
        return [blockedProduct ? [blockedProduct] : []];
      }
      if (/product_step\.minimum_choices > \?/.test(sql)) {
        assert.deepStrictEqual(params, [10, 7, 100]);
        return [blockedProduct ? [blockedProduct] : []];
      }
      if (/FROM product_customization_steps product_step/.test(sql)) {
        return [[{ product_step_id: 20, product_id: 40, product_name: "Taco", step_choice_id: 55 }]];
      }
      writes.push({ sql, params });
      return [{ insertId: 10, affectedRows: 1 }];
    },
  };
  assert.strictEqual((await listCustomizationSteps(7, connection))[0].allow_repeated_choices, true);
  assert.strictEqual((await getCustomizationStep({ shopId: 7, stepId: 10, connection })).allow_repeated_choices, true);
  await createCustomizationStep({ shopId: 7, data: { name: "Viandes", allow_repeated_choices: true }, connection });
  assert.match(writes[0].sql, /allow_repeated_choices/);
  assert.strictEqual(writes[0].params.at(-1), 1);
  await createCustomizationStep({ shopId: 7, data: { name: "Sauces" }, connection });
  assert.strictEqual(writes[1].params.at(-1), 0);

  const raiseMinimum = () => updateCustomizationStep({
    shopId: 7, stepId: 10, data: { minimum_choices: 3, maximum_choices: 3 }, connection,
  });
  await raiseMinimum();
  await assert.rejects(updateCustomizationStep({
    shopId: 7, stepId: 10, data: { minimum_choices: 101, maximum_choices: 101 }, connection,
  }), { code: "CUSTOMIZATION_LIMITS_INVALID" });
  const disableRepeat = () => updateCustomizationStep({
    shopId: 7, stepId: 10, data: { allow_repeated_choices: false }, connection,
  });
  blockedProduct = { id: 40, name: "Taco" };
  await assert.rejects(disableRepeat(), {
    code: "CUSTOMIZATION_PRODUCT_MINIMUM_UNAVAILABLE", product_id: 40,
  });
  assert.strictEqual(writes.length, 4);
  blockedProduct = null;
  await disableRepeat();
  assert.match(writes[4].sql, /allow_repeated_choices = \?/);
  assert.strictEqual(writes[4].params.at(-3), 0);
  assert.strictEqual(writes.length, 5, "a flag-only update leaves contextual limits intact");
  stock = 2;
  await assert.rejects(raiseMinimum(), { code: "CUSTOMIZATION_STEP_MINIMUM_UNAVAILABLE" });
  repeatable = false;
  blockedProduct = { id: 40, name: "Taco", minimum_choices: 101 };
  await assert.rejects(updateCustomizationStep({
    shopId: 7, stepId: 10, data: { allow_repeated_choices: true }, connection,
  }), { code: "CUSTOMIZATION_LIMITS_INVALID", product_id: 40 });
};

const testRepeatableProductLimits = async () => {
  const writes = [];
  const save = (stepOverrides) => replaceProductConfiguration({
    shopId: 7, productId: 40, append: true,
    steps: [{
      step_id: 10, minimum_choices: 0, maximum_choices: 1,
      inherit_minimum_choices: true, inherit_maximum_choices: true,
      choices: [{ step_choice_id: 55, active: true }],
      ...stepOverrides,
    }],
    connection: {
      async query(sql, params) {
        if (/SELECT p\.id/.test(sql)) return [[{ id: 40 }]];
        if (/SELECT step\.id/.test(sql)) {
          return [[{ id: 10, default_minimum_choices: 3, default_maximum_choices: 3, allow_repeated_choices: 1 }]];
        }
        if (/SELECT[\s\S]*choice\.linked_product_id/.test(sql)) {
          return [[{ id: 55, step_id: 10, choice_type: "simple", choice_active: 1 }]];
        }
        if (/SELECT step_id, position/.test(sql)) return [[]];
        writes.push(params);
        return [{ insertId: 20 }];
      },
    },
  });
  await save();
  assert.deepStrictEqual(writes[0], [40, 10, 0, 3, 3, 1]);
  await assert.rejects(save({
    minimum_choices: 101, maximum_choices: 101,
    inherit_minimum_choices: false, inherit_maximum_choices: false,
  }), { code: "CUSTOMIZATION_LIMITS_INVALID" });
};

const testStepChoiceLimits = async () => {
  const writes = [];
  let blockingProduct = null;
  let archivedChoices = false;
  const connection = {
    async query(sql, params) {
      if (/SELECT step\.id FROM customization_steps step/.test(sql)) {
        return [[{ id: 10 }]];
      }
      if (/SELECT[\s\S]*step\.id AS step_id/.test(sql)) {
        return [[55, 56].map((choice_id) => ({
          step_id: 10, step_name: "Boissons", step_active: 1, choice_id, choice_active: 1,
          ...(archivedChoices && { choice_type: "linked_product", linked_archived: 1 }),
        }))];
      }
      if (/HAVING COUNT/.test(sql)) {
        assert.deepStrictEqual(params, [[55, 56], 10, 7, 1]);
        return [blockingProduct ? [blockingProduct] : []];
      }
      if (/UPDATE customization_steps/.test(sql)) {
        assert.match(sql, /default_minimum_choices = \?, default_maximum_choices = \?/);
        assert.deepStrictEqual(params.slice(-5), [0, 1, 2, 10, 7]);
      } else {
        assert.match(sql, /UPDATE product_customization_steps product_step/);
        assert.match(sql, /SET product_step\.minimum_choices = \?, product_step\.maximum_choices = \?/);
        assert.deepStrictEqual(params, [1, 2, 10, 7]);
      }
      writes.push(sql);
      return [{ affectedRows: 1 }];
    },
  };
  const update = (minimum_choices, maximum_choices) => updateCustomizationStep({
    shopId: 7, stepId: 10, data: { minimum_choices, maximum_choices }, connection,
  });
  await update(1, 2);
  assert.equal(writes.length, 2);
  await assert.rejects(update(2, 1), { code: "CUSTOMIZATION_LIMITS_INVALID" });
  blockingProduct = { id: 40, name: "Burger" };
  await assert.rejects(update(1, 2), {
    code: "CUSTOMIZATION_PRODUCT_MINIMUM_UNAVAILABLE", product_id: 40,
  });
  archivedChoices = true;
  await assert.rejects(update(1, 2), { code: "CUSTOMIZATION_STEP_MINIMUM_UNAVAILABLE" });
  assert.equal(writes.length, 2);
};

const testStaleProductLimits = async () => {
  const connection = {
    async query(sql) {
      if (/SELECT p\.id/.test(sql)) return [[{ id: 18 }]];
      if (/SELECT step\.id/.test(sql)) return [[{ id: 20 }]];
      if (/SELECT[\s\S]*choice\.linked_product_id/.test(sql)) {
        return [[{ id: 55, step_id: 20, choice_type: "simple", choice_active: 1 }]];
      }
      if (/SELECT step_id, minimum_choices, maximum_choices/.test(sql)) {
        return [[{ step_id: 20, minimum_choices: 1, maximum_choices: 4 }]];
      }
      throw new Error("No writes expected for an incompatible draft");
    },
  };
  const save = (overrides) => replaceProductConfiguration({
    shopId: 7, productId: 18, connection,
    steps: [{
      step_id: 20,
      minimum_choices: 0,
      maximum_choices: 3,
      keep_minimum_choices: true,
      choices: [{ step_choice_id: 55, active: false }],
      ...overrides,
    }],
  });
  await assert.rejects(save(), { code: "CUSTOMIZATION_STEP_MINIMUM_UNAVAILABLE" });
  await assert.rejects(save({ expected_maximum_choices: 2 }), { code: "CUSTOMIZATION_LIMITS_CHANGED", status: 409 });
};

const testStepChoiceOrder = async () => {
  const updates = [];
  const connection = {
    async query(sql, params) {
      if (/SELECT step\.id FROM customization_steps step/.test(sql)) {
        assert.deepStrictEqual(params, [10, 7]);
        return [[{ id: 10 }]];
      }
      if (/SELECT[\s\S]*step\.id AS step_id/.test(sql)) {
        return [[55, 56, 57].map((choice_id) => ({
          step_id: 10, step_name: "Boissons", active: true, choice_id,
        }))];
      }
      if (/SELECT id FROM customization_step_choices/.test(sql)) {
        assert.match(sql, /FOR UPDATE/);
        return [[{ id: 55 }, { id: 56 }, { id: 57 }]];
      }
      if (/UPDATE customization_steps/.test(sql)) return [{ affectedRows: 1 }];
      if (/UPDATE customization_step_choices/.test(sql)) {
        assert.match(sql, /SET default_position = \?, updated = NOW\(\)/);
        updates.push(params);
        return [{ affectedRows: 1 }];
      }
      if (/UPDATE product_customization_step_choices/.test(sql)) {
        assert.match(sql, /ON choice\.id = product_choice\.step_choice_id AND choice\.step_id = product_step\.step_id/);
        assert.match(sql, /SET product_choice\.position = choice\.default_position\s+WHERE product_step\.step_id = \? AND product\.shopid = \?/);
        updates.push(params);
        return [{ affectedRows: 5 }];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const reorder = (choice_order) => updateCustomizationStep({
    shopId: 7, stepId: 10, data: { choice_order }, connection,
  });
  await reorder([57, 55, 56]);
  assert.deepStrictEqual(updates, [[0, 10, 57], [1, 10, 55], [2, 10, 56], [10, 7]]);
  await assert.rejects(reorder([55, 56]), { code: "CUSTOMIZATION_CHOICE_ORDER_CHANGED" });
  await assert.rejects(reorder([55, 56, 56]), { code: "CUSTOMIZATION_CHOICE_ORDER_INVALID" });
  assert.deepStrictEqual(updates, [[0, 10, 57], [1, 10, 55], [2, 10, 56], [10, 7]]);
};

const testPreservesUneditedProductPrice = async () => {
  const inserts = [];
  await replaceProductConfiguration({
    shopId: 7,
    productId: 18,
    steps: [{
      step_id: 20,
      minimum_choices: 0,
      maximum_choices: 2,
      keep_choice_order: true,
      keep_minimum_choices: true,
      choices: [
        { step_choice_id: 55, extra_price: "1.00", keep_extra_price: true },
        { step_choice_id: 56, extra_price: "4.00" },
      ],
    }],
    connection: {
      async query(sql, params) {
        if (/SELECT p\.id/.test(sql)) return [[{ id: 18 }]];
        if (/SELECT step\.id/.test(sql)) return [[{ id: 20 }]];
        if (/SELECT[\s\S]*choice\.linked_product_id/.test(sql)) {
          return [[55, 56].map((id) => ({ id, step_id: 20, choice_type: "simple" }))];
        }
        if (/SELECT product_choice\.step_choice_id, product_choice\.extra_price/.test(sql)) {
          assert.deepStrictEqual(params, [18, [55, 56]]);
          return [[
            { step_choice_id: 55, extra_price: "2.00", position: 9 },
            { step_choice_id: 56, extra_price: "3.00", position: 1 },
          ]];
        }
        if (/SELECT step_id, minimum_choices, maximum_choices/.test(sql)) {
          assert.deepStrictEqual(params, [18, [20]]);
          return [[{ step_id: 20, minimum_choices: 1, maximum_choices: 5 }]];
        }
        if (/DELETE FROM/.test(sql)) return [{ affectedRows: 1 }];
        if (/INSERT INTO product_customization_steps/.test(sql)) {
          assert.deepStrictEqual(params, [18, 20, 0, 1, 2, 1]);
          return [{ insertId: 1 }];
        }
        if (/INSERT INTO product_customization_step_choices/.test(sql)) {
          inserts.push(params);
          return [{ affectedRows: 1 }];
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
    },
  });
  assert.deepStrictEqual(inserts, [[1, 55, "2.00", 9, 1], [1, 56, "4.00", 1, 1]]);
};

const testAppendProductSteps = async () => {
  const inserts = [];
  await replaceProductConfiguration({
    shopId: 7,
    productId: 18,
    append: true,
    steps: [20, 30].map((step_id) => ({
      step_id, minimum_choices: 0, maximum_choices: 1, active: true, choices: [],
      ...(step_id === 20 ? { inherit_maximum_choices: true } : {}),
    })),
    connection: {
      async query(sql, params) {
        if (/SELECT p\.id/.test(sql)) return [[{ id: 18 }]];
        if (/SELECT step\.id/.test(sql)) return [[{ id: 20, default_maximum_choices: 4 }, { id: 30 }]];
        if (/SELECT step_id, position/.test(sql)) {
          assert.deepStrictEqual(params, [18]);
          return [[{ step_id: 10, position: 7 }]];
        }
        if (/INSERT INTO product_customization_steps/.test(sql)) {
          inserts.push(params);
          return [{ insertId: inserts.length }];
        }
        throw new Error(`Appending steps must preserve existing rows: ${sql}`);
      },
    },
  });
  assert.deepStrictEqual(inserts, [
    [18, 20, 8, 0, 4, 1],
    [18, 30, 9, 0, 1, 1],
  ]);
};

const connection = {
  async query(sql, params) {
    calls.push({ sql, params });
    if (/FROM customization_steps step/.test(sql)) return [[{ id: 10 }]];
    if (/INSERT INTO customization_step_choices/.test(sql)) return [{ insertId: 55 }];
    if (/FROM product_customization_steps product_step/.test(sql)) {
      return [[{ product_customization_step_id: 101 }, { product_customization_step_id: 202 }]];
    }
    if (/INSERT INTO product_customization_step_choices/.test(sql)) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected query: ${sql}`);
  },
};

(async () => {
  await testStepPriceUpdate();
  await testStepChoiceLimits();
  await testRepeatableStepCatalog();
  await testRepeatableProductLimits();
  await testStaleProductLimits();
  await testStepChoiceOrder();
  await testAppendProductSteps();
  await testPreservesUneditedProductPrice();
  const result = await createCustomizationChoice({
    shopId: 7,
    stepId: 10,
    data: {
      choice_type: "simple",
      name: "Citron",
      default_extra_price: "0.50",
      default_position: 3,
      active: true,
    },
    connection,
  });
  assert.strictEqual(result.insertId, 55);
  const productChoiceInserts = calls.filter(({ sql }) => /INSERT INTO product_customization_step_choices/.test(sql));
  assert.strictEqual(productChoiceInserts.length, 2);
  assert.deepStrictEqual(productChoiceInserts.map(({ params }) => params), [
    [101, 55, "0.50", 3, 1],
    [202, 55, "0.50", 3, 1],
  ]);

  const permanentDeleteCalls = [];
  const permanentDeleteConnection = {
    async query(sql, params) {
      permanentDeleteCalls.push({ sql, params });
      if (/FROM customization_step_choices choice/.test(sql)) {
        return [[{
          id: 55,
          step_id: 10,
          choice_type: "simple",
          name: "Citron",
          image: "citron.webp",
          linked_product_id: null,
          default_extra_price: "0.50",
          default_position: 3,
          active: 1,
        }]];
      }
      if (/SELECT choice\.image/.test(sql)) return [[{ image: "citron.webp" }]];
      if (/DELETE FROM product_customization_step_choices/.test(sql)) {
        return [{ affectedRows: 2 }];
      }
      if (/DELETE FROM customization_step_choices/.test(sql)) {
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected permanent delete query: ${sql}`);
    },
  };
  const permanentDeleteResult = await deleteCustomizationChoicePermanently({
    shopId: 7,
    choiceId: 55,
    connection: permanentDeleteConnection,
  });
  assert.strictEqual(permanentDeleteResult.affectedRows, 1);
  assert.deepStrictEqual(permanentDeleteResult.images, ["citron.webp"]);
  const permanentDeleteSql = permanentDeleteCalls.map(({ sql }) => sql);
  assert.ok(
    /DELETE FROM product_customization_step_choices/.test(permanentDeleteSql[2]),
    "permanent deletion must remove product-level choice links first",
  );
  assert.ok(
    /DELETE FROM customization_step_choices/.test(permanentDeleteSql[3]),
    "permanent deletion must remove the library choice after product links",
  );
  assert.deepStrictEqual(
    permanentDeleteCalls.slice(2).map(({ params }) => params),
    [[55], [55, 7]],
  );
  console.log("customization choice propagation tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
