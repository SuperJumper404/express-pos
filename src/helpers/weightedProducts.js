const DomainError = require("./domainError");
const { isStockTrackedProduct } = require("./stockInventory");

const MAX_WEIGHT_GRAMS = 15000;
const MAX_PRICE_CENTS = 9999999999; // DECIMAL(10,2)

const customizationError = (productId) => new DomainError(
  422, "WEIGHTED_PRODUCT_CUSTOMIZATION", "Un produit au poids ne peut pas être personnalisé ni servir de choix.",
  { product_id: productId },
);

const assertProductSaleUnit = (product) => {
  if (product.sale_unit === undefined || product.sale_unit === "unit") return;
  if (product.sale_unit !== "kg") {
    throw new DomainError(422, "SALE_UNIT_INVALID", "Unité de vente invalide.");
  }
  if (isStockTrackedProduct(product)) {
    throw new DomainError(422, "WEIGHTED_PRODUCT_STOCK", "Désactivez le suivi de stock à la pièce pour ce produit.");
  }
  if (product.customization_config?.length || product.product_customization?.length) {
    throw customizationError(product.id);
  }
  if (product.price !== undefined) {
    const cents = Math.round(Number(product.price) * 100);
    if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_PRICE_CENTS) {
      throw new DomainError(422, "WEIGHTED_PRODUCT_PRICE", "Le prix au kilo doit être positif.");
    }
  }
};

const readWeight = (item) => {
  const { weightGrams, weight_grams } = item || {};
  const grams = weightGrams === undefined ? weight_grams : weightGrams;
  if (grams === undefined) return {};
  if ((weight_grams !== undefined && weight_grams !== grams)
    || !Number.isSafeInteger(grams) || grams < 1 || grams > MAX_WEIGHT_GRAMS) {
    throw new DomainError(422, "WEIGHT_INVALID", "Le poids doit être un nombre entier de 1 à 15 000 grammes.");
  }
  return { weightGrams: grams };
};

const weighLine = ({ product, item, steps, allowWeight }) => {
  const { weightGrams } = readWeight(item);
  if (product.sale_unit !== "kg") {
    if (weightGrams !== undefined) {
      throw new DomainError(422, "WEIGHT_UNEXPECTED", "Ce produit se vend à la pièce.", { product_id: product.id });
    }
    return null;
  }
  if (!allowWeight) throw weightForbidden();
  assertProductSaleUnit(product);
  if (steps.length || item.selectedChoiceIds?.length || item.linkedChoiceConfigurations?.length) {
    throw customizationError(product.id);
  }
  if (weightGrams === undefined || item.quantity !== 1) {
    throw new DomainError(422, "WEIGHT_REQUIRED", "Chaque pesée exige un poids et une quantité de 1.", { product_id: product.id });
  }
  const pricePerKg = Number(product.price);
  // Keep the entire multiplication in integer cents × grams. Round half up once per weighing.
  const totalCents = Math.floor((Math.round(pricePerKg * 100) * weightGrams + 500) / 1000);
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0 || totalCents > MAX_PRICE_CENTS) {
    throw new DomainError(422, "WEIGHTED_PRODUCT_PRICE", "Le montant de cette pesée est invalide.");
  }
  return { weightGrams, pricePerKg, unitPrice: totalCents / 100 };
};

const weightForbidden = () => new DomainError(
  403, "WEIGHT_FORBIDDEN", "La vente au poids est réservée à la caisse.",
);

const weightSnapshot = (item) => item.weightGrams === undefined
  ? {}
  : { weight_grams: item.weightGrams, price_per_kg: item.pricePerKg };

module.exports = { assertProductSaleUnit, customizationError, readWeight, weighLine, weightForbidden, weightSnapshot };
