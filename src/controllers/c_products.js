const fs = require("fs");
const path = require("path");
const productModule = require("../modules/m_products");
const DomainError = require("../helpers/domainError");
const { validateCustomizationOrderMode } = require("../modules/m_customizations");
const { createImageCopy } = require("../helpers/catalogDuplication");
const { envPUBLICIMAGEPATH } = require("../helpers/env");
const { isMissing, parseMoney } = require("../helpers/money");
const { toNonNegativeInteger } = require("../helpers/stockInventory");
const { assertProductSaleUnit } = require("../helpers/weightedProducts");
const { normalizeVatRate } = require("../helpers/vat");
const { success, custom, failed } = require("../helpers/response");

const normalizeProductCustomizations = (customizations) =>
  customizations.map((customization) => ({
    ...customization,
    items: (customization.items || []).map((item) => ({
      ...item,
      price: parseMoney(item.price) || 0,
    })),
  }));

const normalizeProductVisibility = (body) => {
  if (body.is_hidden === undefined) return;
  body.is_hidden = [true, 1, "1", "true"].includes(body.is_hidden) ? 1 : 0;
};

const servicePointProduct = (product) => product.super_rules ? {
  ...product,
  super_rules: product.super_rules.map(({ name, mode, price, conditions }) => ({ name, mode, price, conditions })),
} : product;

const parseArray = (value, code, message) => {
  if (value === undefined) return undefined;
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch (error) {
      throw new DomainError(422, code, message);
    }
  }
  if (!Array.isArray(parsed)) throw new DomainError(422, code, message);
  return parsed;
};

const normalizeStockQuantity = (value, fieldName) => {
  try {
    return toNonNegativeInteger(value, fieldName);
  } catch (error) {
    throw new DomainError(400, "PRODUCT_STOCK_INVALID", "Requête invalide.");
  }
};

const buildProductController = ({
  products = productModule,
  fileSystem = fs,
  logger = console,
  publicImagePath = envPUBLICIMAGEPATH,
} = {}) => {
  const productImagePath = (filename) => {
    if (typeof filename !== "string" || filename !== path.basename(filename)) return null;
    const directory = path.resolve(publicImagePath, "products");
    const resolved = path.resolve(directory, filename);
    return path.dirname(resolved) === directory ? resolved : null;
  };

  const removeImageBestEffort = (filename) => {
    if (filename === "default.png") return;
    const resolved = productImagePath(filename);
    if (!resolved) return;
    try {
      if (fileSystem.existsSync(resolved)) fileSystem.unlinkSync(resolved);
    } catch (error) {
      logger.error("Product image cleanup failed:", error);
    }
  };

  const sendConfigurationError = (res, error) => {
    if (!(error instanceof DomainError)) {
      logger.error("Unexpected product customization error:", error);
      return custom(res, 500, "Erreur serveur.", null, {
        code: "INTERNAL_ERROR",
        product_id: null,
        product_step_id: null,
        choice_id: null,
      });
    }
    return custom(res, error.status || 500, error.message, null, {
      code: error.code || "INTERNAL_ERROR",
      product_id: error.product_id || null,
      product_step_id: error.product_step_id || error.step_id || null,
      choice_id: error.choice_id || null,
    });
  };

  const normalizeWriteBody = (requestBody, { creation = false } = {}) => {
    const body = { ...(requestBody || {}) };
    if (Object.prototype.hasOwnProperty.call(body, "super_order")) {
      if (creation || body.super_rules === undefined) {
        throw new DomainError(400, "SUPER_RULES_INVALID", "Ordre des étapes invalide.");
      }
      if (typeof body.super_order === "string") {
        try {
          body.super_order = JSON.parse(body.super_order);
        } catch {
          throw new DomainError(400, "SUPER_RULES_INVALID", "Ordre des étapes invalide.");
        }
      }
    }
    normalizeProductVisibility(body);
    if (creation && Object.prototype.hasOwnProperty.call(body, "customization_order_mode")) {
      validateCustomizationOrderMode(body.customization_order_mode);
    }
    if (Object.prototype.hasOwnProperty.call(body, "product_customization")) {
      body.product_customization = normalizeProductCustomizations(parseArray(
        body.product_customization,
        "LEGACY_CUSTOMIZATION_INVALID",
        "La personnalisation legacy doit être un tableau.",
      ));
    }
    if (Object.prototype.hasOwnProperty.call(body, "customization_config")) {
      body.customization_config = parseArray(
        body.customization_config,
        "CUSTOMIZATION_CONFIG_INVALID",
        "La configuration produit doit être un tableau.",
      );
    }
    if (!isMissing(body.price)) {
      const parsedPrice = parseMoney(body.price);
      if (parsedPrice === null) {
        throw new DomainError(400, "PRODUCT_PRICE_INVALID", "Requête invalide.");
      }
      body.price = parsedPrice;
    }
    const hasLegacyVat = Object.prototype.hasOwnProperty.call(body, "vat_rate");
    const hasDineInVat = Object.prototype.hasOwnProperty.call(body, "vat_rate_dine_in");
    const hasTakeawayVat = Object.prototype.hasOwnProperty.call(body, "vat_rate_takeaway");
    if (creation || hasLegacyVat || hasDineInVat || hasTakeawayVat) {
      try {
        const legacyVat = normalizeVatRate(body.vat_rate, 10);
        body.vat_rate = legacyVat;
        body.vat_rate_dine_in = normalizeVatRate(body.vat_rate_dine_in, legacyVat);
        body.vat_rate_takeaway = normalizeVatRate(
          body.vat_rate_takeaway,
          body.vat_rate_dine_in,
        );
      } catch (error) {
        throw new DomainError(422, "VAT_RATE_INVALID", "Taux de TVA invalide.");
      }
    }
    const hasTrackStock = Object.prototype.hasOwnProperty.call(body, "track_stock");
    const hasZeroBehavior = Object.prototype.hasOwnProperty.call(body, "stock_zero_behavior");
    const hasStockUnit = Object.prototype.hasOwnProperty.call(body, "stock_unit");
    const hasStock = Object.prototype.hasOwnProperty.call(body, "stock");
    const hasMinimumStock = Object.prototype.hasOwnProperty.call(body, "minimum_stock");
    const hasTargetStock = Object.prototype.hasOwnProperty.call(body, "target_stock");

    if (creation && body.sale_unit === undefined) body.sale_unit = "unit";
    if (creation && !hasTrackStock) body.track_stock = body.sale_unit === "kg" ? 0 : 1;
    if (creation || hasTrackStock) body.track_stock = Number(body.track_stock) === 0 ? 0 : 1;
    assertProductSaleUnit(body);
    if (creation && !hasZeroBehavior) body.stock_zero_behavior = "block";
    if (creation || hasZeroBehavior) {
      body.stock_zero_behavior = body.stock_zero_behavior === "warn" ? "warn" : "block";
    }
    if (creation && !hasStockUnit) body.stock_unit = "piece";
    if (hasStockUnit) body.stock_unit = String(body.stock_unit || "piece").trim() || "piece";

    if (hasStock) {
      body.stock = body.stock === "" && body.track_stock === 0
        ? 0
        : normalizeStockQuantity(body.stock, "stock");
    } else if (creation && body.track_stock === 0) {
      body.stock = 0;
    }

    if (creation && !hasMinimumStock) body.minimum_stock = 1;
    if (creation || hasMinimumStock) {
      body.minimum_stock = normalizeStockQuantity(body.minimum_stock, "minimum_stock");
    }
    if (creation && !hasTargetStock) {
      body.target_stock = Math.max(Number(body.stock ?? 0), Number(body.minimum_stock ?? 0));
    }
    if (creation || hasTargetStock) {
      body.target_stock = normalizeStockQuantity(body.target_stock, "target_stock");
    }
    if (
      Object.prototype.hasOwnProperty.call(body, "minimum_stock")
      && Object.prototype.hasOwnProperty.call(body, "target_stock")
      && body.target_stock < body.minimum_stock
    ) {
      throw new DomainError(
        400,
        "PRODUCT_STOCK_TARGET_INVALID",
        "Le stock cible doit etre superieur ou egal au seuil minimum.",
      );
    }
    if (creation) body.is_hidden = body.is_hidden || 0;
    return body;
  };

  const addProduct = async (req, res) => {
    const uploadedFilename = req.file && req.file.filename;
    try {
      const body = normalizeWriteBody(req.body, { creation: true });
      body.image = uploadedFilename;
      body.shopid = req.shopid;
      body.created = new Date();
      if (
        !body.name
        || !body.categoryid
        || isMissing(body.price)
        || (body.track_stock === 1 && isMissing(body.stock))
        || !uploadedFilename
      ) {
        throw new DomainError(400, "PRODUCT_REQUEST_INVALID", "Requête invalide.");
      }
      await products.mAddProduct(body);
      return custom(res, 201, "Produit créé avec succès.", {}, null);
    } catch (error) {
      if (uploadedFilename) removeImageBestEffort(uploadedFilename);
      if (error instanceof DomainError) return sendConfigurationError(res, error);
      logger.error("Product creation failed:", error);
      return failed(res, "Erreur serveur.", error.message);
    }
  };

  const duplicateProduct = async (req, res) => {
    const images = createImageCopy({ fileSystem, resolveImagePath: productImagePath, removeImage: removeImageBestEffort });
    let result;
    try {
      result = await products.mDuplicateProduct({
        shopId: req.shopid, productId: req.params.id, copyImage: images.copy,
      });
    } catch (error) {
      images.discard();
      return sendConfigurationError(res, error);
    }
    return custom(res, 201, "Produit dupliqué.", null, { id: result.insertId });
  };

  const allProduct = async (req, res) => {
    try {
      const response = await products.mAllProduct(req.shopid);
      return success(res, "Produits récupérés.", null, req.sessionSubject === "service_point"
        ? response.filter(product => product.sale_unit !== "kg").map(servicePointProduct) : response);
    } catch (error) {
      return failed(res, "Erreur serveur.", error.message);
    }
  };

  const publicClickAndCollectProducts = async (req, res) => {
    try {
      const response = await products.mPublicClickAndCollectProducts(
        req.params.shopid,
      );
      return success(res, "Produits publics recuperes.", null, response);
    } catch (error) {
      return failed(res, "Erreur serveur.", error.message);
    }
  };

  const detailProduct = async (req, res) => {
    try {
      const response = await products.mDetailProduct(req.params.id, req.shopid);
      if (response.length > 0 && !(req.sessionSubject === "service_point" && response[0].sale_unit === "kg")) {
        return success(res, "Détail du produit récupéré.", null,
          req.sessionSubject === "service_point" ? response.map(servicePointProduct) : response);
      }
      return custom(res, 404, "Produit introuvable.", null, []);
    } catch (error) {
      return failed(res, "Erreur serveur.", error.message);
    }
  };

  const updateProduct = async (req, res) => {
    const uploadedFilename = req.file && req.file.filename;
    let previousImage = null;
    try {
      const body = normalizeWriteBody(req.body);
      body.updated = new Date();
      if (uploadedFilename) {
        const detail = await products.mDetailProduct(req.params.id, req.shopid);
        if (detail.length === 0) {
          throw new DomainError(404, "PRODUCT_NOT_FOUND", "Produit introuvable.");
        }
        previousImage = detail[0].image;
        body.image = uploadedFilename;
      }
      await products.mUpdateProduct(body, req.params.id, req.shopid);
      if (previousImage && previousImage !== uploadedFilename) {
        removeImageBestEffort(previousImage);
      }
      return success(
        res,
        uploadedFilename
          ? "Image du produit mise à jour avec succès."
          : "Produit mis à jour avec succès.",
        {},
        null,
      );
    } catch (error) {
      if (uploadedFilename) removeImageBestEffort(uploadedFilename);
      if (error instanceof DomainError) return sendConfigurationError(res, error);
      return failed(res, "Erreur serveur.", error.message);
    }
  };

  const updateProductCustomizationConfig = async (req, res) => {
    try {
      const body = req.body || {};
      const rawSteps = Array.isArray(body)
        ? body
        : (body.steps === undefined ? body.customization_config : body.steps);
      const steps = parseArray(
        rawSteps,
        "CUSTOMIZATION_CONFIG_INVALID",
        "La configuration produit doit être un tableau.",
      );
      const order = Array.isArray(body) ? undefined : body.order;
      if (steps === undefined && order === undefined) {
        throw new DomainError(
          422,
          "CUSTOMIZATION_CONFIG_INVALID",
          "La configuration produit doit être un tableau.",
          { product_id: req.params.id },
        );
      }
      await products.mReplaceProductCustomizationConfig({
        shopId: req.shopid,
        productId: req.params.id,
        steps,
        ...(body.append === true ? { append: true } : {}),
        ...(order === undefined ? {} : { order }),
      });
      return success(res, "Configuration du produit mise à jour.", null, null);
    } catch (error) {
      return sendConfigurationError(res, error);
    }
  };

  const reorderProducts = async (req, res) => {
    try {
      const ids = req.body && req.body.ids;
      await products.mReorderProducts(req.shopid, ids);
      return success(res, "Ordre des produits mis Ã  jour.", null, null);
    } catch (error) {
      return custom(res, 422, "Ordre des produits invalide.", null, null);
    }
  };

  const deleteProduct = async (req, res) => {
    try {
      const id = req.params.id;
      const detail = await products.mDetailProduct(id);
      if (detail.length === 0) return custom(res, 404, "Produit introuvable.", null, null);
      const usage = await products.mUsedProduct(id);
      if (usage[0].cnt > 0) {
        await products.mArchiveProduct(id);
        return success(res, "Produit archivé avec succès.", {}, null);
      }
      const result = await products.mDeleteProduct(id);
      if (!result.affectedRows) {
        return custom(res, 404, "Produit introuvable.", null, null);
      }
      removeImageBestEffort(detail[0].image);
      return success(res, "Produit supprimé avec succès.", {}, null);
    } catch (error) {
      return failed(res, "Erreur serveur.", error.message);
    }
  };

  return {
    addProduct,
    allProduct,
    deleteProduct,
    detailProduct,
    duplicateProduct,
    publicClickAndCollectProducts,
    reorderProducts,
    updateProduct,
    updateProductCustomizationConfig,
  };
};

module.exports = {
  ...buildProductController(),
  buildProductController,
};
