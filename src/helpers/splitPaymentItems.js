const DomainError = require("./domainError");

const invalid = () => { throw new DomainError(422, "CASH_SPLIT_INVALID", "Vérifiez les articles de cette part."); };
const changed = () => { throw new DomainError(409, "CASH_SPLIT_ITEMS_CHANGED",
  "Les articles disponibles ou le solde ont changé. Vérifiez la sélection."); };

const selection = items => {
  if (items == null) return null;
  if (!Array.isArray(items) || !items.length) invalid();
  const ids = new Set();
  return items.map(item => {
    const { id, quantity } = item || {};
    if (!Number.isSafeInteger(id) || id < 1 || ids.has(id) || !Number.isSafeInteger(quantity) || quantity < 1) invalid();
    ids.add(id);
    return { id, quantity };
  }).sort((a, b) => a.id - b.id);
};

const storedSelection = row => selection(typeof row.item_selection === "string"
  ? JSON.parse(row.item_selection) : row.item_selection);

// Assign the extra cent to the first units so a line always adds up to its sold total.
const amountFor = (total, count, quantity) =>
  Math.floor(total / count) * quantity + Math.min(total % count, quantity);

const readItems = async (db, { shopId, orderId }, parts) => {
  const [lines] = await db.query(
    `SELECT od.id, od.qty, od.total, od.weight_grams, p.name, p.image, s.choice_name
     FROM orderdetail od
     JOIN orders o ON o.id = od.orderid
     LEFT JOIN products p ON p.id = od.productid AND p.shopid = o.shopid
     LEFT JOIN orderdetail_customization_snapshots s ON s.orderdetail_id = od.id
     WHERE o.shopid = ? AND od.orderid = ?
     ORDER BY od.id, s.step_position, s.choice_position, s.id`, [shopId, orderId]);
  const paid = new Map();
  for (const part of parts) {
    if (part.payment_status !== "succeeded") continue;
    for (const { id, quantity } of storedSelection(part) || []) {
      paid.set(id, (paid.get(id) || 0) + quantity);
    }
  }
  const byId = new Map();
  for (const line of lines) {
    const id = Number(line.id);
    if (!byId.has(id)) {
      const quantity = Number(line.qty);
      const totalCents = Math.round(Number(line.total) * 100);
      if (!Number.isSafeInteger(quantity) || quantity < 1 || !Number.isSafeInteger(totalCents) || totalCents < 0) return [];
      const paidQuantity = paid.get(id) || 0;
      byId.set(id, {
        id, quantity, totalCents, name: line.name || `Article #${id}`, image: line.image || null, choices: [],
        weightGrams: Number(line.weight_grams) || null,
        remainingQuantity: quantity - paidQuantity,
        remainingCents: totalCents - amountFor(totalCents, quantity, paidQuantity),
      });
    }
    if (line.choice_name) byId.get(id).choices.push(line.choice_name);
  }
  return [...byId.values()];
};

const checkAmount = (items, selected, amountCents, balance) => {
  const byId = new Map(items.map(item => [item.id, item]));
  let sum = 0;
  for (const { id, quantity } of selected) {
    const item = byId.get(id);
    if (!item || quantity > item.remainingQuantity || !item.remainingCents) changed();
    sum += amountFor(item.remainingCents, item.remainingQuantity, quantity);
  }
  // Manual payments reduce the balance without claiming any particular item.
  if (Math.min(sum, balance) !== amountCents) changed();
};

module.exports = { selection, storedSelection, readItems, checkAmount };
