const express = require("express");
const multer = require("multer");
const path = require("node:path");
const os = require("node:os");
const DomainError = require("../helpers/domainError");
const { envPUBLICIMAGEPATH } = require("../helpers/env");
const { authentication, authAdmin } = require("../helpers/middleware/auth");
const {
  MAX_ARCHIVE_BYTES,
  MAX_IMAGE_BYTES,
  badFile,
  readCatalogUpload,
  readImageAsset,
  tooLarge,
} = require("../helpers/catalogImportArchive");
const {
  assetEnvelope,
  createCatalogImportDrafts,
  createImageTransfer,
  getAsset,
  notFound,
  selectImages,
} = require("../helpers/catalogImportMedia");

const defaultImageRoot = envPUBLICIMAGEPATH || path.resolve(__dirname, "../../public");
const base = "/catalog-import";

const draftUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ARCHIVE_BYTES, files: 1, parts: 1 },
}).single("file");
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 10, fields: 1, parts: 11 },
}).array("images", 10);

const applicationStore = {
  preview: (...args) => require("../modules/m_catalogImport").preview(...args),
  apply: (...args) => require("../modules/m_catalogImport").apply(...args),
};

const actor = req => ({ shopId: Number(req.shopid), userId: Number(req.id) });

function optionalMap(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badFile("Les décisions d’import doivent être un objet JSON.");
  }
  return value;
}

function readResolutionField(value) {
  if (value === undefined) return {};
  let resolved;
  try {
    resolved = JSON.parse(value);
  } catch {
    throw badFile("Les associations de l’aperçu sont invalides.");
  }
  return optionalMap(resolved);
}

function createCatalogImportRouter({
  store = applicationStore,
  tempDirectory = path.join(os.tmpdir(), "smarteat-catalog-import"),
  categoriesDirectory = path.join(defaultImageRoot, "categories"),
  productsDirectory = path.join(defaultImageRoot, "products"),
  choicesDirectory = path.join(defaultImageRoot, "customization-choices"),
  authenticate = authentication,
  authorize = authAdmin,
  now = Date.now,
  logger = console,
} = {}) {
  const router = express.Router();
  const drafts = createCatalogImportDrafts({ tempDirectory, now, logger });

  function sendError(res, error) {
    if (error instanceof DomainError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    logger.error("Catalog import failed:", error);
    return res.status(500).json({
      message: "L’import du catalogue a échoué.",
      code: "CATALOG_IMPORT_FAILED",
    });
  }

  const run = controller => (req, res, next) => {
    Promise.resolve().then(() => controller(req, res, next)).catch(error => sendError(res, error));
  };

  const upload = handler => (req, res, next) => {
    handler(req, res, error => {
      if (!error) return next();
      const responseError = error.code === "LIMIT_UNEXPECTED_FILE" || !(error instanceof multer.MulterError)
        ? badFile("Le formulaire de téléversement est invalide.")
        : tooLarge();
      return sendError(res, responseError);
    });
  };

  router.use(base, authenticate, authorize, (req, res, next) => {
    const { userId, shopId } = actor(req);
    if (!Number.isSafeInteger(shopId) || shopId < 1 || !Number.isSafeInteger(userId) || userId < 1) {
      return res.status(403).json({ message: "Le shop de cet import est introuvable." });
    }
    res.set("Cache-Control", "no-store");
    return next();
  });

  router.post(base, upload(draftUpload), run(async (req, res) => {
    const owner = actor(req);
    const { catalog, assets } = await readCatalogUpload(req.file);
    const preview = await store.preview({ shopId: owner.shopId, catalog, resolutions: {} });
    const draft = await drafts.create(owner, catalog, assets);
    try {
      res.status(201).json(assetEnvelope(draft, preview));
    } catch (error) {
      await drafts.discard(draft);
      throw error;
    }
  }));

  const draftRoute = base + "/:id";
  const verifyDraft = run(async (req, res, next) => {
    await drafts.access(req.params.id, actor(req));
    next();
  });

  router.post(draftRoute + "/images", verifyDraft, upload(imageUpload), run((req, res) =>
    drafts.withDraft(req.params.id, actor(req), async draft => {
      if (!req.files?.length) throw badFile("Sélectionnez au moins une photo.");
      const assets = req.files.map(file => readImageAsset(file.buffer, file.originalname));
      const resolutions = readResolutionField(req.body.resolutions);
      const preview = await store.preview({ shopId: draft.shopId, catalog: draft.catalog, resolutions });
      await drafts.stageAssets(draft, assets);
      res.json(assetEnvelope(draft, preview));
    })));

  router.get(draftRoute + "/images/:assetId", run(async (req, res, next) => {
    const draft = await drafts.access(req.params.id, actor(req));
    const asset = getAsset(draft, req.params.assetId);
    if (!asset) throw notFound();
    res.type(asset.contentType).set("X-Content-Type-Options", "nosniff");
    res.sendFile(path.resolve(asset.filename), { cacheControl: false }, error => {
      if (error && !res.headersSent) sendError(res, error.status === 404 ? notFound() : error);
      else if (error) next(error);
    });
  }));

  router.post(draftRoute + "/preview", run((req, res) =>
    drafts.withDraft(req.params.id, actor(req), async draft => {
      const resolutions = optionalMap(req.body?.resolutions);
      const images = optionalMap(req.body?.images);
      const preview = await store.preview({ shopId: draft.shopId, catalog: draft.catalog, resolutions });
      selectImages(draft, preview.imageTargets, images);
      res.json(assetEnvelope(draft, preview));
    })));

  router.post(draftRoute + "/apply", run((req, res) =>
    drafts.withDraft(req.params.id, actor(req), async draft => {
      const resolutions = optionalMap(req.body?.resolutions);
      const images = optionalMap(req.body?.images);
      const revision = req.body?.revision;
      if (typeof revision !== "string" || !revision) throw badFile("Actualisez l’aperçu avant de confirmer l’import.");
      const transfer = createImageTransfer({ categoriesDirectory, productsDirectory, choicesDirectory, logger });
      let result;
      try {
        result = await store.apply({
          shopId: draft.shopId,
          catalog: draft.catalog,
          resolutions,
          revision,
          prepareImages: targets => transfer.persist(selectImages(draft, targets, images)),
        });
      } catch (error) {
        await transfer.rollback();
        if (error.code !== "CATALOG_IMPORT_STALE" && error.code !== "CATALOG_IMPORT_UNRESOLVED" &&
          error.code !== "CATALOG_IMPORT_FILE_INVALID") {
          await drafts.discard(draft);
        }
        throw error;
      }
      await drafts.discard(draft);
      res.json({ result });
    })));

  router.delete(draftRoute, run((req, res) =>
    drafts.withDraft(req.params.id, actor(req), async draft => {
      await drafts.discard(draft);
      res.sendStatus(204);
    })));

  return router;
}

module.exports = createCatalogImportRouter();
module.exports.createCatalogImportRouter = createCatalogImportRouter;
