const { createHash } = require("crypto");
const { canonicalLinkedChoiceConfigurations } = require("./linkedChoiceConfigurations");

const deliveryQuoteItemsHash = (items) => {
  const canonical = items.map((item) => {
    const linked = canonicalLinkedChoiceConfigurations(item.linkedChoiceConfigurations);
    return JSON.stringify({
      productId: Number(item.productId),
      quantity: Number(item.quantity),
      selectedChoiceIds: item.selectedChoiceIds.map(Number).sort((left, right) => left - right),
      ...(linked.length && { linkedChoiceConfigurations: linked }),
    });
  }).sort();
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
};

module.exports = { deliveryQuoteItemsHash };
