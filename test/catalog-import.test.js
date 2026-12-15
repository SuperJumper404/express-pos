const assert = require("node:assert/strict");
const test = require("node:test");
const { planCatalogImport } = require("../src/helpers/catalogImport");
const { validateConfiguredItem } = require("../src/helpers/customizationRules");

const category = { id: 5, name: "Pizzas", ref: "pizzas" };
const size = (ref, priceCents) => ({ ref, name: ref, priceCents });
const product = (variants, additions = {}) => ({
  ref: "reine",
  name: "Reine",
  categoryRef: "pizzas",
  variants,
  ...additions,
});
const catalog = (...products) => ({
  schemaVersion: 1,
  currency: "EUR",
  categories: [{ ref: category.ref, name: category.name }],
  products,
});
const snapshot = (...products) => ({ categories: [category], products });
const existing = (additions = {}) => ({
  id: 8,
  categoryId: 5,
  name: "Reine",
  ref: null,
  image: "ancienne.png",
  basePriceCents: 900,
  steps: [],
  ...additions,
});
const choice = (ref, extraPriceCents, additions = {}) => ({
  id: 14,
  templateId: 25,
  ref,
  name: ref,
  extraPriceCents,
  choiceType: "simple",
  position: 0,
  active: true,
  ...additions,
});

test("creates categories and prices each size through the normal checkout rules", () => {
  const plan = planCatalogImport({
    catalog: catalog(product([size("junior", 900), size("senior", 1550), size("mega", 2050)])),
    snapshot: { categories: [], products: [] },
  });
  assert.deepEqual(plan.operations.categories, [{ ref: "pizzas", name: "Pizzas", id: null }]);
  assert.deepEqual(plan.issues, []);
  const [write] = plan.operations.products;
  const [sizes] = write.steps;
  assert.equal(write.basePriceCents, 900);
  assert.equal(sizes.minChoices, 1);
  assert.equal(sizes.maxChoices, 1);
  for (const [index, entry] of sizes.choices.entries()) {
    const expected = [9, 15.5, 20.5][index];
    const result = validateConfiguredItem({
      product: { price: write.basePriceCents / 100 },
      selectedChoiceIds: [index],
      steps: [{
        ...sizes,
        product_step_id: 1,
        minimum_choices: sizes.minChoices,
        maximum_choices: sizes.maxChoices,
        choices: [{ product_step_choice_id: index, extra_price: entry.extraPriceCents / 100 }],
      }],
    });
    assert.equal(result.unitPrice, expected);
  }
});

test("associates a single legacy product, previews its price and offers explicit resolution for a duplicate", () => {
  const input = catalog(product([size("standard", 950)]));
  const result = planCatalogImport({ catalog: input, snapshot: snapshot(existing()) });
  assert.equal(result.operations.products[0].id, 8);
  assert.deepEqual(result.changes.find((row) => row.action === "match"), {
    key: "product:reine", label: "Produit · Reine (n°8)", action: "match",
  });
  assert.deepEqual(result.changes.find((row) => row.before === 900), {
    key: "price:reine:standard", label: "Reine · standard", action: "update", before: 900, after: 950,
  });
  const doubled = snapshot(existing(), existing({ id: 9 }));
  const conflict = planCatalogImport({ catalog: input, snapshot: doubled });
  assert.deepEqual(conflict.issues[0].candidates.map(({ id }) => id), [8, 9]);
  const key = conflict.issues[0].key;
  assert.deepEqual(planCatalogImport({ catalog: input, snapshot: doubled, resolutions: { [key]: 9 } }).issues, []);
  assert.equal(planCatalogImport({ catalog: input, snapshot: doubled, resolutions: { [key]: 9 } }).operations.products[0].id, 9);
  assert.ok(planCatalogImport({ catalog: input, snapshot: doubled, resolutions: { [key]: 55 } }).issues.length);
});

test("preserves absolute prices of omitted sizes and keeps existing choices across a merge", () => {
  const productSteps = [{
    id: 9,
    templateId: 12,
    ref: "@variants",
    name: "Taille",
    minChoices: 1,
    maxChoices: 1,
    position: 0,
    choices: [choice("junior", 0), choice("senior", 650, { id: 15, templateId: 26 })],
  }, {
    id: 10,
    templateId: 13,
    ref: "supplements",
    name: "Suppléments",
    minChoices: 0,
    maxChoices: 2,
    position: 1,
    choices: [choice("olive", 100), choice("ail", 200, { id: 16, templateId: 27 })],
  }];
  const input = catalog(product([size("junior", 850)], {
    image: "images/new.png",
    options: [{
      ref: "supplements", name: "Suppléments", minChoices: 0, maxChoices: 2,
      choices: [{ ref: "olive", name: "olive", extraPriceCents: 0 }, { ref: "oeuf", name: "Œuf", extraPriceCents: 80 }],
    }],
  }));
  const result = planCatalogImport({ catalog: input, snapshot: snapshot(existing({ steps: productSteps })) });
  assert.deepEqual(result.issues, []);
  const [write] = result.operations.products;
  assert.equal(write.basePriceCents, 850);
  assert.equal(write.steps[0].choices.find((entry) => entry.ref === "senior").extraPriceCents, 700);
  assert.equal(write.steps[1].choices.find((entry) => entry.ref === "olive").extraPriceCents, 0);
  assert.equal(write.steps[1].choices.find((entry) => entry.ref === "oeuf").extraPriceCents, 80);
  assert.ok(!write.steps[1].choices.some((entry) => entry.ref === "ail"));
  assert.deepEqual(result.imageTargets[0], {
    key: "product:reine", label: "Reine", kind: "product", targetId: 8,
    existingImage: "ancienne.png", existingImageKind: "product", sourcePath: "images/new.png",
  });
});

test("validates linked products from the same import and validates constraints before applying", () => {
  const options = [{
    ref: "accompagnement", name: "Accompagnement", minChoices: 1, maxChoices: 1,
    choices: [{ ref: "frites", name: "Frites", productRef: "frites", extraPriceCents: 0 }],
  }];
  const base = product([size("standard", 1200)], { options });
  const frites = product([size("standard", 400)], { ref: "frites", name: "Frites" });
  const makePlan = (...products) => planCatalogImport({ catalog: catalog(...products), snapshot: snapshot() });
  assert.equal(makePlan(base, frites).operations.products[0].steps[0].choices[0].linkedProductRef, "frites");
  assert.ok(makePlan(base).issues.some((issue) => /lié/.test(issue.message)));
  assert.throws(() => makePlan(product([size("standard", 1200.5)])), { code: "CATALOG_IMPORT_INVALID" });
  assert.throws(() => makePlan({ ...base, options: [{ ...options[0], minChoices: 2 }] }, frites),
    { code: "CATALOG_IMPORT_INVALID" });
});

test("reuses uniquely named options and choices even if an updated file uses different refs", () => {
  const productSteps = [{
    id: 11,
    templateId: 12,
    ref: "ancien-supplement",
    name: "Suppléments",
    minChoices: 0,
    maxChoices: 1,
    position: 0,
    choices: [choice("ancienne-olive", 100, { name: "Olive" })],
  }];
  const item = product([size("standard", 900)], {
    options: [{
      ref: "supplements", name: "Suppléments", minChoices: 0, maxChoices: 1,
      choices: [{ ref: "olive", name: "Olive", extraPriceCents: 150 }],
    }],
  });
  const result = planCatalogImport({ catalog: catalog(item), snapshot: snapshot(existing({ steps: productSteps })) });
  const [step] = result.operations.products[0].steps;
  assert.equal(step.id, 11);
  assert.equal(step.ref, "ancien-supplement");
  assert.equal(step.choices[0].id, 14);
  assert.equal(step.choices[0].ref, "ancienne-olive");
  assert.equal(step.choices[0].extraPriceCents, 150);
  assert.equal(result.changes.some((edit) => edit.action === "create"), false);
});

test("attaches an existing unassigned choice from a shared step instead of recreating its template", () => {
  const productSteps = [{
    id: 11,
    templateId: 12,
    ref: "accompagnement",
    name: "Accompagnement",
    minChoices: 0,
    maxChoices: 1,
    position: 0,
    choices: [],
    templateChoices: [{
      id: 25, templateId: 25, ref: null, name: "Frites", unassigned: true,
      choiceType: "linked_product", linkedProductId: 30, extraPriceCents: 50, position: 0,
    }],
  }];
  const item = product([size("standard", 900)], {
    options: [{
      ref: "accompagnement", name: "Accompagnement", minChoices: 0, maxChoices: 1,
      choices: [{ ref: "frites", name: "Frites", productRef: "frites", extraPriceCents: 150 }],
    }],
  });
  const result = planCatalogImport({ catalog: catalog(item), snapshot: snapshot(
    existing({ steps: productSteps }), existing({ id: 30, ref: "frites", name: "Frites" }),
  ) });
  const [step] = result.operations.products[0].steps;
  assert.equal(step.choices[0].id, null);
  assert.equal(step.choices[0].templateId, 25);
  assert.equal(step.choices[0].extraPriceCents, 150);
  assert.deepEqual(result.issues, []);
});

test("shares an option only for the same name and the same choice identities", () => {
  const stage = (ref, name, productRef) => ({
    ref, name, choices: [{ ref: "frites", name: "Frites", ...(productRef && { productRef }) }],
  });
  const configured = (ref, options) => product([size("standard", 900)], { ref, name: ref, options });
  const plan = planCatalogImport({
    catalog: catalog(
      configured("one", [stage("side", "Accompagnement", "frites"), stage("side-2", "Accompagnement", "frites")]),
      configured("two", [stage("garnish", "Accompagnement", "frites")]),
      configured("three", [stage("side", "Garniture", "frites")]),
      configured("four", [stage("side", "Accompagnement", "other-fries")]),
      configured("five", [stage("side", "Accompagnement")]),
      product([size("standard", 400)], { ref: "frites", name: "Frites" }),
      product([size("standard", 400)], { ref: "other-fries", name: "Autres frites" }),
    ),
    snapshot: snapshot(),
  });
  assert.deepEqual(plan.issues, []);
  const [one, two, three, four, five] = plan.operations.products;
  assert.equal(one.steps[0].sharedOption, two.steps[0].sharedOption);
  assert.notEqual(one.steps[0].sharedOption, one.steps[1].sharedOption);
  assert.notEqual(one.steps[0].sharedOption, three.steps[0].sharedOption);
  assert.notEqual(one.steps[0].sharedOption, four.steps[0].sharedOption);
  assert.notEqual(one.steps[0].sharedOption, five.steps[0].sharedOption);
});
