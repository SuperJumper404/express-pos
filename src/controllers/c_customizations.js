const fs = require("fs");
const path = require("path");
const catalogModule = require("../modules/m_customizations");
const DomainError = require("../helpers/domainError");
const { createImageCopy } = require("../helpers/catalogDuplication");
const { envPUBLICIMAGEPATH } = require("../helpers/env");
const { custom } = require("../helpers/response");

const buildCustomizationController = ({
  catalog = catalogModule,
  fileSystem = fs,
  logger = console,
  publicImagePath = envPUBLICIMAGEPATH,
} = {}) => {
  const imageDirectory = path.resolve(publicImagePath, "customization-choices");

  const imagePath = (filename) => {
    if (typeof filename !== "string" || filename !== path.basename(filename)) return null;
    const resolved = path.resolve(imageDirectory, filename);
    return path.dirname(resolved) === imageDirectory ? resolved : null;
  };

  const removeImageBestEffort = (filename) => {
    const resolved = imagePath(filename);
    if (!resolved) return;
    try {
      if (fileSystem.existsSync(resolved)) fileSystem.unlinkSync(resolved);
    } catch (error) {
      logger.error("Customization choice image cleanup failed:", error);
    }
  };

  const sendError = (res, error, uploadedFilename = null) => {
    if (uploadedFilename) removeImageBestEffort(uploadedFilename);
    if (!(error instanceof DomainError)) {
      logger.error("Unexpected customization controller error:", error);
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
      product_step_id: error.product_step_id || null,
      choice_id: error.choice_id || null,
    });
  };

  const validationError = (code, message, context = {}) => (
    new DomainError(422, code, message, context)
  );

  const missingError = (resource, id) => {
    if (resource === "step") {
      return new DomainError(
        404,
        "CUSTOMIZATION_STEP_NOT_FOUND",
        "Étape de personnalisation introuvable.",
        { step_id: id },
      );
    }
    return new DomainError(
      404,
      "CUSTOMIZATION_CHOICE_NOT_FOUND",
      "Choix de personnalisation introuvable.",
      { choice_id: id },
    );
  };

  const normalizeStepData = (body, partial = false) => {
    const data = { ...body };
    if ((!partial || Object.prototype.hasOwnProperty.call(data, "name"))
      && (typeof data.name !== "string" || data.name.trim() === "")) {
      throw validationError(
        "CUSTOMIZATION_STEP_NAME_REQUIRED",
        "Le nom de l'étape de personnalisation est requis.",
      );
    }
    if (typeof data.name === "string") data.name = data.name.trim();
    if (Object.prototype.hasOwnProperty.call(data, "allow_repeated_choices")
      && typeof data.allow_repeated_choices !== "boolean") {
      throw validationError(
        "CUSTOMIZATION_STEP_REPEAT_SETTING_INVALID",
        "L’autorisation de répéter un choix doit être un booléen.",
      );
    }
    return data;
  };

  const normalizeChoiceData = (body, file, partial = false) => {
    const data = { ...body };
    delete data.image;
    if (
      Object.prototype.hasOwnProperty.call(data, "default_extra_price")
      && data.default_extra_price !== ""
      && !Number.isFinite(Number(data.default_extra_price))
    ) {
      throw validationError(
        "CUSTOMIZATION_CHOICE_DEFAULT_PRICE_INVALID",
        "Le prix par dÃ©faut du choix est invalide.",
      );
    }
    if (data.default_extra_price === "") data.default_extra_price = 0;
    const isLinkedProduct = data.choice_type === "linked_product";
    const requiresSimpleName = !isLinkedProduct
      && (!partial
        || Object.prototype.hasOwnProperty.call(data, "name"));
    if (requiresSimpleName
      && (typeof data.name !== "string" || data.name.trim() === "")) {
      throw validationError(
        "CUSTOMIZATION_CHOICE_NAME_REQUIRED",
        "Le nom d'un choix simple est requis.",
      );
    }
    if (typeof data.name === "string") data.name = data.name.trim();
    if (file) data.image = file.filename;
    return data;
  };

  const findOwnedChoice = async (shopId, choiceId) => {
    const steps = await catalog.listCustomizationSteps(shopId);
    for (const step of steps) {
      const choice = (step.choices || []).find(({ id }) => String(id) === String(choiceId));
      if (choice) return choice;
    }
    return null;
  };

  const listCustomizationSteps = async (req, res) => {
    try {
      const steps = await catalog.listCustomizationSteps(req.shopid);
      return custom(res, 200, "Étapes de personnalisation récupérées.", null, steps);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const updateDefaultCustomizationOrder = async (req, res) => {
    try {
      const result = await catalog.updateDefaultCustomizationOrder({
        shopId: req.shopid,
        stepIds: req.body?.step_ids,
      });
      return custom(res, 200, "Ordre par défaut enregistré.", null, result);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const applyDefaultCustomizationOrder = async (req, res) => {
    try {
      const result = await catalog.applyDefaultCustomizationOrder({
        shopId: req.shopid,
        productIds: req.body?.product_ids,
      });
      return custom(res, 200, "Ordre par défaut appliqué.", null, result);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const detailCustomizationStep = async (req, res) => {
    try {
      const step = await catalog.getCustomizationStep({
        shopId: req.shopid,
        stepId: req.params.id,
      });
      if (!step) throw missingError("step", req.params.id);
      return custom(res, 200, "Étape de personnalisation récupérée.", null, step);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const createCustomizationStep = async (req, res) => {
    try {
      const data = normalizeStepData(req.body || {});
      const result = await catalog.createCustomizationStep({
        shopId: req.shopid,
        data,
      });
      return custom(res, 201, "Étape de personnalisation créée.", null, {
        id: result.insertId,
      });
    } catch (error) {
      return sendError(res, error);
    }
  };

  const duplicateCustomizationStep = async (req, res) => {
    const images = createImageCopy({ fileSystem, resolveImagePath: imagePath, removeImage: removeImageBestEffort });
    let result;
    try {
      result = await catalog.duplicateCustomizationStep({
        shopId: req.shopid, stepId: req.params.id, copyImage: images.copy,
      });
    } catch (error) {
      images.discard();
      return sendError(res, error);
    }
    return custom(res, 201, "Étape dupliquée.", null, { id: result.insertId });
  };

  const attachCustomizationStepToProducts = async (req, res) => {
    try {
      const result = await catalog.attachCustomizationStepToProducts({
        shopId: req.shopid,
        stepId: req.params.id,
        productIds: req.body && req.body.product_ids,
      });
      return custom(res, 200, "Rattachements enregistrés.", null, result);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const removeCustomizationStepFromProducts = async (req, res) => {
    try {
      const result = await catalog.removeCustomizationStepFromProducts({
        shopId: req.shopid,
        stepId: req.params.id,
        productIds: req.body && req.body.product_ids,
      });
      return custom(res, 200, "Étape retirée des produits sélectionnés.", null, result);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const updateCustomizationStep = async (req, res) => {
    try {
      const data = normalizeStepData(req.body || {}, true);
      const result = await catalog.updateCustomizationStep({
        shopId: req.shopid,
        stepId: req.params.id,
        data,
      });
      if (!result || result.affectedRows === 0) throw missingError("step", req.params.id);
      return custom(res, 200, "Étape de personnalisation mise à jour.", null, null);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const deleteCustomizationStep = async (req, res) => {
    try {
      const result = await catalog.deleteCustomizationStep({
        shopId: req.shopid,
        stepId: req.params.id,
      });
      if (!result || result.affectedRows === 0) throw missingError("step", req.params.id);
      (result.images || []).forEach(removeImageBestEffort);
      return custom(res, 200, "Étape de personnalisation supprimée.", null, null);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const createCustomizationChoice = async (req, res) => {
    const uploadedFilename = req.file && req.file.filename;
    let persisted = false;
    try {
      const data = normalizeChoiceData(req.body || {}, req.file);
      if (data.choice_type === "linked_product" && req.file) {
        throw validationError(
          "CUSTOMIZATION_LINKED_PRODUCT_IMAGE_NOT_ALLOWED",
          "L'image d'un produit lié est héritée du produit.",
        );
      }
      const result = await catalog.createCustomizationChoice({
        shopId: req.shopid,
        stepId: req.params.id,
        data,
      });
      persisted = true;
      return custom(res, 201, "Choix de personnalisation créé.", null, {
        id: result.insertId,
      });
    } catch (error) {
      return sendError(res, error, persisted ? null : uploadedFilename);
    }
  };

  const updateCustomizationChoice = async (req, res) => {
    const uploadedFilename = req.file && req.file.filename;
    let currentChoice = null;
    let persisted = false;
    try {
      const data = normalizeChoiceData(req.body || {}, req.file, true);
      if (req.file) {
        currentChoice = await findOwnedChoice(req.shopid, req.params.id);
        if (!currentChoice) throw missingError("choice", req.params.id);
        const finalType = data.choice_type || currentChoice.choice_type;
        if (finalType === "linked_product") {
          throw validationError(
            "CUSTOMIZATION_LINKED_PRODUCT_IMAGE_NOT_ALLOWED",
            "L'image d'un produit lié est héritée du produit.",
          );
        }
      }
      const result = await catalog.updateCustomizationChoice({
        shopId: req.shopid,
        choiceId: req.params.id,
        data,
      });
      if (!result || result.affectedRows === 0) throw missingError("choice", req.params.id);
      persisted = true;
      if (currentChoice
        && currentChoice.choice_type === "simple"
        && currentChoice.image
        && currentChoice.image !== uploadedFilename) {
        removeImageBestEffort(currentChoice.image);
      }
      return custom(res, 200, "Choix de personnalisation mis à jour.", null, null);
    } catch (error) {
      return sendError(res, error, persisted ? null : uploadedFilename);
    }
  };

  const deleteCustomizationChoice = async (req, res) => {
    try {
      const result = await catalog.deleteCustomizationChoice({
        shopId: req.shopid,
        choiceId: req.params.id,
      });
      if (!result || result.affectedRows === 0) throw missingError("choice", req.params.id);
      return custom(res, 200, "Choix de personnalisation désactivé.", null, null);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const deleteCustomizationChoicePermanently = async (req, res) => {
    try {
      const result = await catalog.deleteCustomizationChoicePermanently({
        shopId: req.shopid,
        choiceId: req.params.id,
      });
      if (!result || result.affectedRows === 0) throw missingError("choice", req.params.id);
      (result.images || []).forEach(removeImageBestEffort);
      return custom(res, 200, "Choix de personnalisation supprimé.", null, null);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const getStepFormulas = async (req, res) => {
    try {
      const rules = await catalog.getStepFormulas({ shopId: req.shopid });
      return custom(res, 200, "Formules chargées.", null, rules);
    } catch (error) {
      return sendError(res, error);
    }
  };

  const replaceStepFormulas = async (req, res) => {
    try {
      const rules = await catalog.replaceStepFormulas({ shopId: req.shopid, rules: req.body?.rules });
      return custom(res, 200, "Formules enregistrées.", null, rules);
    } catch (error) {
      return sendError(res, error);
    }
  };

  return {
    getStepFormulas,
    replaceStepFormulas,
    applyDefaultCustomizationOrder,
    attachCustomizationStepToProducts,
    createCustomizationChoice,
    createCustomizationStep,
    deleteCustomizationChoice,
    deleteCustomizationChoicePermanently,
    deleteCustomizationStep,
    detailCustomizationStep,
    duplicateCustomizationStep,
    listCustomizationSteps,
    removeCustomizationStepFromProducts,
    updateCustomizationChoice,
    updateCustomizationStep,
    updateDefaultCustomizationOrder,
  };
};

module.exports = {
  ...buildCustomizationController(),
  buildCustomizationController,
};
