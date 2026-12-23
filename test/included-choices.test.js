const { test } = require("node:test");
const assert = require("node:assert/strict");
const { validateConfiguredItem, minimumConfigurationExtras, minimumLinkedExtra } = require("../src/helpers/customizationRules");
const { createCustomizationStep, updateCustomizationStep } = require("../src/modules/m_customizations");
const { groupResolvedConfigurationRows, groupCustomizationStepRows } = require("../src/modules/m_customizations");
const { snapshotConfiguration, buildCustomizationSnapshot } = require("../src/helpers/customizationSnapshots");

const step = {
  step_id: 8, product_step_id: 20, minimum_choices: 0, maximum_choices: 6,
  included_choices: 2, allow_repeated_choices: true,
  choices: [1, 2, 3].map(id => ({ product_step_choice_id: id, step_choice_id: id, extra_price: id * 0.5 })),
};
const price = (ids, steps = [step], product = { price: 8 }) =>
  validateConfiguredItem({ product, steps, selectedChoiceIds: ids });

test("first two selections included once, repeated and differently priced options retain order", () => {
  assert.equal(price([3]).unitPrice, 8);
  assert.equal(price([3, 1]).unitPrice, 8);
  assert.equal(price([3, 1, 2]).unitPrice, 9);
  assert.equal(price([1, 2, 3]).unitPrice, 9.5);
  const result = price([3, 1, 2, 3]);
  assert.equal(result.unitPrice, 10.5);
  assert.deepEqual(result.selectedChoices.map(c => c.extra_price), [0, 0, 1, 1.5]);
  const stored = result.selectedChoices.map(selection => buildCustomizationSnapshot({ item: { steps: [step] }, selection }));
  assert.deepEqual(snapshotConfiguration(stored.reverse()).selectedChoiceIds, [3, 1, 2, 3]);
  assert.equal(minimumConfigurationExtras([{ ...step, minimum_choices: 3 }]), 0.5);
  assert.equal(price([1, 2], [{ ...step, included_choices: 0 }]).unitPrice, 9.5);
})

test("each step has a separate allowance and only additional choices can form a paid bundle", () => {
  const side = { ...step, step_id: 9, product_step_id: 21, included_choices: 1,
    choices: [{ product_step_choice_id: 4, step_choice_id: 4, extra_price: 2 }] };
  assert.equal(price([4, 3, 1, 4, 2], [step, side]).unitPrice, 11);
  const product = { price: 8, choice_formulas: [{ name: "Duo", mode: "bundle", price: 1,
    conditions: [{ step_id: 8, step_choice_id: null, quantity: 2 }] }] };
  assert.equal(price([1, 2], [step], product).unitPrice, 8);
  assert.equal(price([1, 2, 3, 3], [step], product).unitPrice, 9);
})

test("catalog and product projections carry the inclusion count", () => {
  const row = { step_id: 8, product_id: 3, product_step_id: 20, included_choices: 2 };
  assert.equal(groupCustomizationStepRows([row])[0].included_choices, 2);
  assert.equal(groupResolvedConfigurationRows([row]).get(3)[0].included_choices, 2);
})

test("the minimum includes mandatory nested options on the same portions", () => {
  const mixed = { ...step, minimum_choices: 2, included_choices: 1, allow_repeated_choices: false,
    choices: [{ extra_price: 2 }, { extra_price: 3 }, { extra_price: 0, [minimumLinkedExtra]: 5 }] };
  assert.equal(minimumConfigurationExtras([mixed]), 2);
})

test("the editor stores the shared allowance without changing product limits and validates new maxima", async () => {
  const writes = [];
  const connection = { async query(sql, params) {
    if (sql.includes("SELECT step.id FROM customization_steps")) return [[{ id: 8 }]];
    if (sql.includes("step.id AS step_id")) return [[{ step_id: 8, included_choices: 2, default_maximum_choices: 6 }]];
    writes.push({ sql, params });
    return [{ insertId: 8, affectedRows: 1 }];
  } };
  await createCustomizationStep({ shopId: 1, data: { name: "Sauces", included_choices: 2 }, connection });
  assert.match(writes[0].sql, /included_choices/);
  assert.equal(writes[0].params.at(-2), 2);
  const update = data => updateCustomizationStep({ shopId: 1, stepId: 8, data, connection });
  for (const invalid of [-1, 0.1, null, 7]) {
    await assert.rejects(update({ included_choices: invalid }), { code: "CUSTOMIZATION_LIMITS_INVALID" });
  }
  await assert.rejects(update({ minimum_choices: 0, maximum_choices: 1 }), { code: "CUSTOMIZATION_LIMITS_INVALID" });
  await update({ included_choices: 0 });
  assert.equal(writes.length, 2);
  assert.match(writes[1].sql, /included_choices = \?/);
  assert.equal(writes[1].params.at(-3), 0);
})
