const DomainError = require("./domainError");

const MAX_LINKED_DEPTH = 8;
const MAX_LINKED_CHOICES = 500;
const configurationKeys = new Set([
  "choice_id",
  "selected_product_step_choice_ids",
  "linked_choice_configurations",
]);

const positiveId = (value) => (
  (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value.trim())))
  && Number.isSafeInteger(Number(value)) && Number(value) > 0
);

const compareConfigurations = (left, right) => left.choice_id - right.choice_id
  || Number(!left.selected_product_step_choice_ids.length) - Number(!right.selected_product_step_choice_ids.length)
  || JSON.stringify(left).localeCompare(JSON.stringify(right));

const normalizeLinkedChoiceConfigurations = (value, invalid = () => new DomainError(
  400, "CUSTOMIZATION_LINKED_CONFIGURATION_INVALID", "Invalid linked choice configuration",
)) => {
  let remaining = MAX_LINKED_CHOICES;
  const normalize = (entries, depth) => {
    if (entries === undefined) return [];
    if (!Array.isArray(entries) || (entries.length && depth > MAX_LINKED_DEPTH)
      || entries.length > remaining) throw invalid();
    remaining -= entries.length;
    return entries.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)
        || Object.keys(entry).some((key) => !configurationKeys.has(key))
        || !positiveId(entry.choice_id)) throw invalid();
      const selected = entry.selected_product_step_choice_ids;
      if (!Array.isArray(selected) || selected.length > remaining || !selected.every(positiveId)) {
        throw invalid();
      }
      remaining -= selected.length;
      const linked = normalize(entry.linked_choice_configurations, depth + 1);
      return {
        choice_id: Number(entry.choice_id),
        selected_product_step_choice_ids: selected.map(Number).sort((left, right) => left - right),
        ...(linked.length && { linked_choice_configurations: linked }),
      };
    }).sort(compareConfigurations);
  };
  return normalize(value, 1);
};

const withoutEmptyConfigurations = (entries) => entries
  .filter((entry) => entry.selected_product_step_choice_ids.length)
  .map(({ linked_choice_configurations: children, ...entry }) => {
    const linked = withoutEmptyConfigurations(children || []);
    return { ...entry, ...(linked.length && { linked_choice_configurations: linked }) };
  }).sort(compareConfigurations);

const canonicalLinkedChoiceConfigurations = (value) => withoutEmptyConfigurations(normalizeLinkedChoiceConfigurations(value));

module.exports = {
  MAX_LINKED_DEPTH,
  compareConfigurations,
  canonicalLinkedChoiceConfigurations,
  normalizeLinkedChoiceConfigurations,
};
