const assert = require("assert");
const { validateConfiguredItem } = require("../src/helpers/customizationRules");

const product = { id: 10, price: 8 };

const linkedChoice = (id, price, productId, children) => ({
  product_step_choice_id: id,
  available: true,
  extra_price: price,
  choice_name: `Choice ${id}`,
  choice_type: productId ? "linked_product" : "simple",
  linked_product_id: productId,
  ...(children && { linked_product_customization_steps: children }),
});
const nestedStep = (id, choices, repeat = false) => ({
  product_step_id: id,
  minimum_choices: repeat ? 2 : 1,
  maximum_choices: repeat ? 2 : 1,
  allow_repeated_choices: repeat,
  available: true,
  choices,
});
const nestedSteps = [nestedStep(201, [linkedChoice(301, 1, 11, [nestedStep(202, [
  linkedChoice(302, 2, 12, [nestedStep(203, [linkedChoice(304, 3)])]),
  linkedChoice(303, 4),
])])], true)];
const nestedConfiguration = [{
  choice_id: 301,
  selected_product_step_choice_ids: [303],
}, {
  choice_id: 301,
  selected_product_step_choice_ids: [302],
  linked_choice_configurations: [{ choice_id: 302, selected_product_step_choice_ids: [304] }],
}];
const nestedItem = validateConfiguredItem({
  product, steps: nestedSteps, selectedChoiceIds: [301, 301], linkedChoiceConfigurations: nestedConfiguration,
});
assert.strictEqual(nestedItem.unitPrice, 19, "Each linked occurrence contributes its own supplements");
assert.deepStrictEqual(nestedItem.selectedChoices.map((choice) => [choice.product_step_choice_id, choice.selection_path]), [
  [301, [0]], [302, [0, 0]], [304, [0, 0, 0]], [301, [1]], [303, [1, 0]],
]);
assert.throws(
  () => validateConfiguredItem({ product, steps: nestedSteps, selectedChoiceIds: [301, 301], linkedChoiceConfigurations: nestedConfiguration.slice(0, 1) }),
  (error) => error.code === "CUSTOMIZATION_MIN_NOT_MET" && error.product_step_id === 202,
);
assert.throws(
  () => validateConfiguredItem({ product, steps: nestedSteps, selectedChoiceIds: [301, 301], linkedChoiceConfigurations: [...nestedConfiguration, nestedConfiguration[0]] }),
  (error) => error.code === "CUSTOMIZATION_CHOICE_NOT_ALLOWED" && error.product_step_choice_id === 301,
);
const steps = [{
  product_step_id: 20,
  name: "Boisson",
  minimum_choices: 1,
  maximum_choices: 1,
  available: true,
  choices: [
    { product_step_choice_id: 30, available: true, extra_price: 0.5, choice_type: "linked_product", choice_name: "Cola", linked_product_id: 2 },
    { product_step_choice_id: 31, available: false, extra_price: 0, choice_type: "linked_product", choice_name: "Eau", linked_product_id: 3 },
  ],
}];

const configuredItem = validateConfiguredItem({
  product,
  steps,
  selectedChoiceIds: [30],
});

assert.strictEqual(configuredItem.unitPrice, 8.5);
assert.deepStrictEqual(configuredItem.selectedChoices, [{
  product_step_choice_id: 30,
  step_id: 20,
  step_name: "Boisson",
  choice_type: "linked_product",
  choice_name: "Cola",
  extra_price: 0.5,
  linked_product_id: 2,
}]);

const configuredItemWithStockPolicy = validateConfiguredItem({
  product,
  steps: [{
    ...steps[0],
    choices: [{
      ...steps[0].choices[0],
      linked_product_track_stock: 0,
      linked_product_stock_zero_behavior: "warn",
    }],
  }],
  selectedChoiceIds: [30],
});
assert.strictEqual(
  configuredItemWithStockPolicy.selectedChoices[0].linked_product_track_stock,
  0,
);
assert.strictEqual(
  configuredItemWithStockPolicy.selectedChoices[0].linked_product_stock_zero_behavior,
  "warn",
);

assert.throws(
  () => validateConfiguredItem({ product, steps, selectedChoiceIds: [] }),
  (error) => error.code === "CUSTOMIZATION_MIN_NOT_MET" && error.product_step_id === 20,
);
assert.throws(
  () => validateConfiguredItem({ product, steps, selectedChoiceIds: [31] }),
  (error) => error.code === "CUSTOMIZATION_STEP_UNAVAILABLE" && error.product_step_id === 20 && error.product_step_choice_id === 31,
);
assert.throws(
  () => validateConfiguredItem({ product, steps, selectedChoiceIds: [30, 30] }),
  (error) => error.code === "CUSTOMIZATION_CHOICE_NOT_ALLOWED" && error.product_step_choice_id === 30,
);
const repeatableSteps = [{
  ...steps[0],
  minimum_choices: 3,
  maximum_choices: 3,
  allow_repeated_choices: true,
  choices: [steps[0].choices[0], { ...steps[0].choices[1], available: true, extra_price: 1 }],
}];
const repeatedConfiguration = validateConfiguredItem({
  product, steps: repeatableSteps, selectedChoiceIds: [30, 31, 30],
});
assert.strictEqual(repeatedConfiguration.unitPrice, 10);
assert.deepStrictEqual(repeatedConfiguration.selectedChoices.map((choice) => choice.product_step_choice_id), [30, 31, 30]);
assert.throws(
  () => validateConfiguredItem({ product, steps: repeatableSteps, selectedChoiceIds: [30, 30] }),
  (error) => error.code === "CUSTOMIZATION_MIN_NOT_MET" && error.selected_choices === 2,
);
assert.throws(
  () => validateConfiguredItem({ product, steps: repeatableSteps, selectedChoiceIds: [30, 30, 30, 31] }),
  (error) => error.code === "CUSTOMIZATION_MAX_EXCEEDED" && error.selected_choices === 4,
);
assert.throws(
  () => validateConfiguredItem({ product, steps, selectedChoiceIds: [99] }),
  (error) => error.code === "CUSTOMIZATION_CHOICE_NOT_ALLOWED" && error.product_step_choice_id === 99,
);
assert.throws(
  () => validateConfiguredItem({
    product,
    steps: [{ ...steps[0], available: false }],
    selectedChoiceIds: [30],
  }),
  (error) => error.code === "CUSTOMIZATION_STEP_UNAVAILABLE" && error.product_step_id === 20,
);
assert.throws(
  () => validateConfiguredItem({
    product,
    steps: [{ ...steps[0], active: 0 }],
    selectedChoiceIds: [30],
  }),
  (error) => error.code === "CUSTOMIZATION_STEP_UNAVAILABLE" && error.product_step_id === 20,
);
assert.throws(
  () => validateConfiguredItem({
    product,
    steps: [{
      ...steps[0],
      choices: [{ ...steps[0].choices[0], available: 0 }],
    }],
    selectedChoiceIds: [30],
  }),
  (error) => error.code === "CUSTOMIZATION_STEP_UNAVAILABLE" && error.product_step_choice_id === 30,
);
assert.throws(
  () => validateConfiguredItem({
    product,
    steps: [{ ...steps[0], maximum_choices: 0 }],
    selectedChoiceIds: [30],
  }),
  (error) => error.code === "CUSTOMIZATION_MAX_EXCEEDED" && error.product_step_id === 20,
);
assert.strictEqual(validateConfiguredItem({
  product: { id: 10, price: "8.005" },
  steps: [{
    ...steps[0],
    minimum_choices: 0,
    maximum_choices: 2,
    choices: [{ ...steps[0].choices[0], extra_price: "0.005" }],
  }],
  selectedChoiceIds: [30],
}).unitPrice, 8.02);

console.log("customization rule tests passed");
