const DomainError = require("./domainError");
const { parseMoney } = require("./money");
const { compositionBreakdown, validateRules } = require("./superProducts");
const { compareConfigurations, normalizeLinkedChoiceConfigurations } = require("./linkedChoiceConfigurations");

const isDisabled = (value) => value === false || value === 0;
const MAX_DELIVERY_CHOICE_IDS = 100;
const repeatableStockLimit = Symbol("repeatableStockLimit");
const minimumLinkedExtra = Symbol("minimumLinkedExtra");
const flatCustomizationSteps = Symbol("flatCustomizationSteps");
const choiceMinimumPrice = (choice) => (Number(choice.extra_price) || 0) + (choice[minimumLinkedExtra] || 0);

const minimumRepeatableExtraPrice = (choices, minimum) => {
  if (minimum === 0) return 0;
  const pricedChoices = choices
    .map((choice) => ({ choice, price: choiceMinimumPrice(choice) }))
    .sort((left, right) => left.price - right.price);
  const usedLinkedProducts = new Set();
  let remaining = minimum;
  let total = 0;
  for (const { choice, price } of pricedChoices) {
    if (remaining === 0) break;
    const stockLimit = choice[repeatableStockLimit];
    if (stockLimit !== undefined) {
      // Choices linked to the same product draw from the same inventory.
      const productId = String(choice.linked_product_id);
      if (usedLinkedProducts.has(productId)) continue;
      usedLinkedProducts.add(productId);
    }
    const count = Math.min(remaining, stockLimit ?? remaining);
    total += count * price;
    remaining -= count;
  }
  return remaining === 0 ? total : null;
};

// A linked option can have mandatory child supplements even when its own price
// is included. Compute the cheapest valid selection, keeping those costs paired.
const minimumWithIncluded = (choices, step) => {
  const minimum = step.minimum_choices;
  const paid = Math.max(0, minimum - step.included_choices);
  if (!choices.some(choice => choice[minimumLinkedExtra])) {
    if (step.allow_repeated_choices) return minimumRepeatableExtraPrice(choices, paid);
    return choices.map(choiceMinimumPrice).sort((a, b) => a - b).slice(0, paid).reduce((a, b) => a + b, 0);
  }
  // For a fixed selection the lowest possible total includes the most expensive
  // parent choices first. This order is only used for the catalog starting price.
  const candidates = [...choices].sort((a, b) => Number(a.extra_price) - Number(b.extra_price));
  const seen = new Set();
  const options = candidates.filter(choice => {
    if (!step.allow_repeated_choices || choice[repeatableStockLimit] === undefined) return true;
    if (seen.has(choice.linked_product_id)) return false;
    seen.add(choice.linked_product_id);
    return true;
  });
  const costs = Array(minimum + 1).fill(Infinity);
  costs[0] = 0;
  for (const choice of options.reverse()) {
    const limit = step.allow_repeated_choices ? Math.min(minimum, choice[repeatableStockLimit] ?? minimum) : 1;
    for (let count = 0; count < limit; count++) {
      for (let n = minimum; n > 0; n--) {
        const cost = n <= step.included_choices ? (choice[minimumLinkedExtra] || 0) : choiceMinimumPrice(choice);
        costs[n] = Math.min(costs[n], costs[n - 1] + cost);
      }
    }
  }
  return costs[minimum];
};

const minimumConfigurationExtras = (steps) => steps.reduce((total, step) => {
  if (step.active === false || step.minimum_choices <= 0) return total;
  const availableChoices = (step.choices || []).filter((choice) => choice.active !== false && choice.available !== false);
  if (step.included_choices > 0) return total + minimumWithIncluded(availableChoices, step);
  if (step.allow_repeated_choices) return total + minimumRepeatableExtraPrice(availableChoices, step.minimum_choices);
  return total + availableChoices.map(choiceMinimumPrice).sort((left, right) => left - right)
    .slice(0, step.minimum_choices).reduce((stepTotal, price) => stepTotal + price, 0);
}, 0);

const unavailableStepError = (step, choice) => new DomainError(
  422,
  "CUSTOMIZATION_STEP_UNAVAILABLE",
  "Customization step is unavailable",
  {
    product_step_id: step.product_step_id,
    ...(choice && { product_step_choice_id: choice.product_step_choice_id }),
  },
);

const choiceNotAllowed = (choiceId) => new DomainError(
  422,
  "CUSTOMIZATION_CHOICE_NOT_ALLOWED",
  "Customization choice is not allowed",
  { product_step_choice_id: choiceId },
);

const validateLevel = (steps, selectedChoiceIds, linkedConfigurations, parentPath = [], skipLinked = false) => {
  const selectedIds = selectedChoiceIds || [];
  const choicesById = new Map();

  for (const step of steps) {
    for (const choice of step.choices || []) {
      choicesById.set(choice.product_step_choice_id, { step, choice });
    }
  }

  const seenChoiceIds = new Set();
  const selected = selectedIds.map((choiceId) => {
    const selection = choicesById.get(choiceId);
    if (!selection || (seenChoiceIds.has(choiceId) && selection.step.allow_repeated_choices !== true)) {
      throw choiceNotAllowed(choiceId);
    }
    seenChoiceIds.add(choiceId);
    return selection;
  });

  for (const step of steps) {
    if (isDisabled(step.active) || isDisabled(step.available)) {
      throw unavailableStepError(step);
    }
  }

  for (const { step, choice } of selected) {
    if (isDisabled(choice.active) || isDisabled(choice.available)) {
      throw unavailableStepError(step, choice);
    }
  }

  const selectedByStepId = new Map();
  for (const { step } of selected) {
    const stepId = step.product_step_id;
    selectedByStepId.set(stepId, (selectedByStepId.get(stepId) || 0) + 1);
  }

  for (const step of steps) {
    const count = selectedByStepId.get(step.product_step_id) || 0;
    if (count < step.minimum_choices) {
      throw new DomainError(
        422,
        "CUSTOMIZATION_MIN_NOT_MET",
        "Customization minimum is not met",
        { product_step_id: step.product_step_id, minimum_choices: step.minimum_choices, selected_choices: count },
      );
    }
    if (count > step.maximum_choices) {
      throw new DomainError(
        422,
        "CUSTOMIZATION_MAX_EXCEEDED",
        "Customization maximum is exceeded",
        { product_step_id: step.product_step_id, maximum_choices: step.maximum_choices, selected_choices: count },
      );
    }
  }

  const configurationsByChoice = new Map();
  for (const configuration of linkedConfigurations) {
    const choiceId = configuration.choice_id;
    if (!seenChoiceIds.has(choiceId) || choicesById.get(choiceId).choice.choice_type !== "linked_product") {
      throw choiceNotAllowed(choiceId);
    }
    const occurrences = configurationsByChoice.get(choiceId) || [];
    occurrences.push(configuration);
    configurationsByChoice.set(choiceId, occurrences);
  }

  const selectedChoices = [];
  const taken = new Map();
  const normalizedConfigurations = [];
  selected.forEach(({ step, choice }, index) => {
    const choiceId = choice.product_step_choice_id;
    const configuration = configurationsByChoice.get(choiceId)?.shift();
    const path = [...parentPath, index];
    const position = taken.get(step) || 0;
    taken.set(step, position + 1);
    selectedChoices.push({ step, choice, path, included: position < step.included_choices });
    if (skipLinked) return;
    const linkedSteps = choice.linked_product_customization_steps;
    if (!linkedSteps?.length && !configuration) return;
    const childIds = configuration?.selected_product_step_choice_ids || [];
    let child;
    try {
      child = validateLevel(linkedSteps || [], childIds, configuration?.linked_choice_configurations || [], path);
    } catch (error) {
      if (!parentPath.length && error instanceof DomainError) {
        error.root_product_step_id = step.product_step_id;
        error.root_product_step_choice_id = choiceId;
      }
      throw error;
    }
    selectedChoices.push(...child.selectedChoices);
    if (childIds.length) {
      normalizedConfigurations.push({
        choice_id: choiceId,
        selected_product_step_choice_ids: childIds,
        ...(child.linkedConfigurations.length && { linked_choice_configurations: child.linkedConfigurations }),
      });
    }
  });
  for (const [choiceId, occurrences] of configurationsByChoice) {
    if (occurrences.length) throw choiceNotAllowed(choiceId);
  }
  return { selectedChoices, linkedConfigurations: normalizedConfigurations.sort(compareConfigurations) };
};

// A shared step may have been modified after the pricing was saved. Never
// silently sell at a different price if a rule has become impossible.
const readSuperRules = (product, steps) => {
  if (product.super_rules == null) return null;
  try {
    const rules = typeof product.super_rules === "string" ? JSON.parse(product.super_rules) : product.super_rules;
    return validateRules(rules, steps);
  } catch {
    throw new DomainError(422, "SUPER_RULES_INVALID", "Les tarifs de ce produit doivent être vérifiés.");
  }
};

// A formula can span several steps, but only within this product. Keep internal
// names out of the catalogue and ignore rules belonging to other products.
const applicableFormulas = (stored, steps) => {
  if (!stored || !steps.length) return [];
  const rules = typeof stored === "string" ? JSON.parse(stored) : stored;
  const choices = new Map(steps.filter(step => !isDisabled(step.active)).map(step => [
    Number(step.step_id), new Set(step.choices.filter(c => !isDisabled(c.active)).map(c => Number(c.step_choice_id))),
  ]));
  return rules.filter(rule => rule.conditions.every(condition => {
    const ids = choices.get(condition.step_id);
    return ids?.size && (condition.step_choice_id == null || ids.has(condition.step_choice_id));
  })).map(({ name, price, mode, conditions }) => ({ name, price, mode, conditions }));
};

const validateConfiguredItem = ({ product, steps, selectedChoiceIds, linkedChoiceConfigurations, useStoredFlatConfiguration }) => {
  const linked = normalizeLinkedChoiceConfigurations(linkedChoiceConfigurations);
  const storedFlat = useStoredFlatConfiguration && !linked.length;
  const validationSteps = storedFlat ? steps[flatCustomizationSteps] || steps : steps;
  const configured = validateLevel(validationSteps, selectedChoiceIds, linked, [], storedFlat);
  const legacy = readSuperRules(product, validationSteps);
  if (legacy && !configured.selectedChoices.length) {
    throw new DomainError(422, "SUPER_PRODUCT_EMPTY", "Sélectionnez au moins un choix.");
  }
  const rules = [...applicableFormulas(product.choice_formulas, validationSteps), ...(legacy || [])];
  const roots = configured.selectedChoices.filter(({ path }) => path.length === 1)
    .map(({ step, choice, included }) => included ? null : { ...choice, step_id: step.step_id });
  const pricing = compositionBreakdown(rules, roots.filter(Boolean));
  const basePrice = parseMoney(product.price) + (legacy ? pricing.total : pricing.groupedPrice);
  const nested = configured.linkedConfigurations.length > 0;
  const keepOrder = nested || configured.selectedChoices.some(({ included }) => included);
  const selectedChoices = configured.selectedChoices.map(({ step, choice, path, included }) => ({
    product_step_choice_id: choice.product_step_choice_id,
    step_id: step.product_step_id,
    step_name: step.name,
    choice_type: choice.choice_type,
    choice_name: choice.choice_name,
    extra_price: included || (path.length === 1 && (legacy || !pricing.ungrouped.has(roots[path[0]])))
      ? 0 : parseMoney(choice.extra_price),
    linked_product_id: choice.linked_product_id,
    ...(choice.linked_product_track_stock !== undefined && {
      linked_product_track_stock: choice.linked_product_track_stock,
    }),
    ...(choice.linked_product_stock_zero_behavior !== undefined && {
      linked_product_stock_zero_behavior: choice.linked_product_stock_zero_behavior,
    }),
    ...(keepOrder && { selection_path: path, step_position: step.position, choice_position: choice.position }),
  }));

  const extraPrice = selectedChoices.reduce((total, choice) => total + choice.extra_price, 0);
  const unitPrice = parseMoney(basePrice + extraPrice);
  return { selectedChoices, unitPrice, ...(nested && { linkedChoiceConfigurations: configured.linkedConfigurations }) };
};

module.exports = {
  applicableFormulas,
  readSuperRules,
  MAX_DELIVERY_CHOICE_IDS,
  flatCustomizationSteps,
  minimumConfigurationExtras,
  minimumLinkedExtra,
  minimumRepeatableExtraPrice,
  repeatableStockLimit,
  validateConfiguredItem,
};
