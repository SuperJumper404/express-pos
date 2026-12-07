const { MAX_LINKED_DEPTH } = require("./linkedChoiceConfigurations");

const selectionPath = (snapshot) => {
  const raw = snapshot.selection_path;
  if (raw == null) return null;
  const path = Array.isArray(raw) ? raw : JSON.parse(raw);
  return Array.isArray(path) && path.length && path.length <= MAX_LINKED_DEPTH + 1
    && path.every((index) => Number.isSafeInteger(index) && index >= 0) ? path : null;
};

const selectionLineageFields = (snapshot) => {
  const path = selectionPath(snapshot);
  if (!path) return {};
  const choiceId = snapshot.product_customization_step_choice_id;
  return {
    selection_path: path,
    ...(choiceId != null && { product_customization_step_choice_id: choiceId }),
  };
};

const orderedCustomizationSnapshots = (snapshots) => {
  const rows = snapshots.map((snapshot) => ({ snapshot, path: selectionPath(snapshot) }));
  return rows.sort((left, right) => {
    if (!left.path || !right.path) return Number(Boolean(right.path)) - Number(Boolean(left.path));
    const length = Math.min(left.path.length, right.path.length);
    for (let index = 0; index < length; index += 1) {
      if (left.path[index] !== right.path[index]) return left.path[index] - right.path[index];
    }
    return left.path.length - right.path.length;
  }).map(({ snapshot }) => snapshot);
};

const buildCustomizationSnapshot = ({ detailId, item, selection, timestamp }) => {
  const step = item.steps.find((candidate) => Number(candidate.product_step_id) === Number(selection.step_id));
  const choice = step?.choices?.find((candidate) => Number(candidate.product_step_choice_id)
    === Number(selection.product_step_choice_id));
  return {
    orderdetail_id: detailId,
    product_customization_step_id: selection.step_id,
    product_customization_step_choice_id: selection.product_step_choice_id,
    step_name: selection.step_name,
    step_position: selection.step_position ?? step?.position ?? 0,
    choice_type: selection.choice_type,
    choice_name: selection.choice_name,
    choice_position: selection.choice_position ?? choice?.position ?? 0,
    unit_extra_price: selection.extra_price,
    linked_product_id: selection.linked_product_id,
    ...(selection.selection_path && { selection_path: JSON.stringify(selection.selection_path) }),
    created: timestamp,
  };
};

const snapshotConfiguration = (snapshots) => {
  const byParent = new Map();
  for (const snapshot of orderedCustomizationSnapshots(snapshots)) {
    const path = selectionPath(snapshot);
    const parent = path?.slice(0, -1).join(".") || "";
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push({ snapshot, path });
  }
  const id = (snapshot) => snapshot.product_customization_step_choice_id;
  const build = (entries) => entries.flatMap(({ snapshot, path }) => {
    const children = path && byParent.get(path.join("."));
    if (!children?.length) return [];
    const linked = build(children);
    return [{
      choice_id: Number(id(snapshot)),
      selected_product_step_choice_ids: children.map((child) => Number(id(child.snapshot))).sort((left, right) => left - right),
      ...(linked.length && { linked_choice_configurations: linked }),
    }];
  });
  const roots = byParent.get("") || [];
  return {
    selectedChoiceIds: roots.map(({ snapshot }) => id(snapshot)),
    linkedChoiceConfigurations: build(roots),
  };
};

module.exports = {
  buildCustomizationSnapshot,
  orderedCustomizationSnapshots,
  selectionLineageFields,
  snapshotConfiguration,
};
