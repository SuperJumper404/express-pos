const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const DomainError = require("./domainError");
const { assertRelativePath, badFile, MAX_ASSETS, MAX_EXPANDED_BYTES, tooLarge } = require("./catalogImportArchive");

const DRAFT_TTL = 45 * 60 * 1000;
const MAX_DRAFTS = 24;
const MAX_DRAFTS_PER_SHOP = 4;
const DRAFT_NAME = /^draft-[0-9a-f-]{36}$/u;
const notFound = () => new DomainError(404, "CATALOG_IMPORT_NOT_FOUND", "Cet aperçu d’import est introuvable ou a expiré.");
const busy = () => new DomainError(409, "CATALOG_IMPORT_BUSY", "Un traitement est déjà en cours pour cet aperçu.");

function createCatalogImportDrafts({ tempDirectory, now, logger }) {
  const drafts = new Map();

  async function removeFiles(directory) {
    try {
      await fs.rm(directory, { force: true, recursive: true });
    } catch (error) {
      logger.error("Catalog import temporary file cleanup failed:", error);
    }
  }

  async function discard(draft) {
    drafts.delete(draft.id);
    await removeFiles(draft.directory);
  }

  async function prune() {
    const cutoff = now();
    await Promise.all([...drafts.values()]
      .filter(draft => !draft.busy && draft.expiresAt <= cutoff)
      .map(discard));

    // Remove private upload directories left behind after a process restart.
    let entries;
    try {
      entries = await fs.readdir(tempDirectory, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return;
    }
    await Promise.all(entries.filter(entry => entry.isDirectory() && DRAFT_NAME.test(entry.name) &&
      !drafts.has(entry.name.slice(6))).map(async entry => {
      const directory = path.join(tempDirectory, entry.name);
      const info = await fs.stat(directory).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (info && info.mtimeMs + 24 * 60 * 60 * 1000 < cutoff) await removeFiles(directory);
    }));
  }

  const timer = setInterval(() => prune().catch(error => logger.error("Catalog import draft cleanup failed:", error)), 60 * 1000);
  timer.unref();

  async function stageAssets(draft, assets) {
    if (
      draft.assets.length + assets.length > MAX_ASSETS ||
      draft.assets.reduce((total, asset) => total + asset.bytes, 0) +
        assets.reduce((total, asset) => total + asset.buffer.length, 0) > MAX_EXPANDED_BYTES
    ) throw tooLarge();

    const added = [];
    try {
      for (const asset of assets) {
        const { buffer, ...metadata } = asset;
        const id = randomUUID();
        const filename = path.join(draft.directory, id);
        added.push({ ...metadata, id, filename, bytes: buffer.length });
        await fs.writeFile(filename, buffer, { flag: "wx", mode: 0o600 });
      }
      draft.assets.push(...added);
    } catch (error) {
      await Promise.all(added.map(asset => removeFiles(asset.filename)));
      throw error;
    }
  }

  async function create(actor, catalog, assets) {
    if (
      drafts.size >= MAX_DRAFTS ||
      [...drafts.values()].filter(draft => draft.shopId === actor.shopId).length >= MAX_DRAFTS_PER_SHOP
    ) {
      throw new DomainError(429, "CATALOG_IMPORT_DRAFT_LIMIT", "Trop d’aperçus d’import ouverts. Fermez un aperçu avant de recommencer.");
    }
    const id = randomUUID();
    const directory = path.join(tempDirectory, "draft-" + id);
    const draft = { id, directory, ...actor, catalog, assets: [], expiresAt: now() + DRAFT_TTL, busy: true };
    drafts.set(id, draft);
    try {
      await fs.mkdir(directory, { mode: 0o700, recursive: true });
      await stageAssets(draft, assets);
      return draft;
    } catch (error) {
      await discard(draft);
      throw error;
    } finally {
      draft.busy = false;
    }
  }

  async function access(id, actor) {
    const draft = drafts.get(id);
    if (!draft || draft.shopId !== actor.shopId || draft.userId !== actor.userId) throw notFound();
    if (!draft.busy && draft.expiresAt <= now()) {
      await discard(draft);
      throw notFound();
    }
    draft.expiresAt = now() + DRAFT_TTL;
    return draft;
  }

  async function withDraft(id, actor, callback) {
    const draft = await access(id, actor);
    if (draft.busy) throw busy();
    draft.busy = true;
    try {
      return await callback(draft);
    } finally {
      draft.busy = false;
    }
  }

  return { access, create, discard, stageAssets, withDraft };
}

function getAsset(draft, id) {
  return draft.assets.find(asset => asset.id === id);
}

function suggestAsset(draft, target, targets) {
  if (!target.sourcePath) return undefined;
  const sourcePath = assertRelativePath(target.sourcePath);
  const exact = draft.assets.filter(asset => asset.path === sourcePath);
  if (exact.length === 1) return exact[0];
  const basename = path.posix.basename(sourcePath);
  const pathIsAmbiguous = targets.some(candidate => candidate.sourcePath &&
    candidate.sourcePath !== sourcePath && path.posix.basename(candidate.sourcePath) === basename);
  if (pathIsAmbiguous) return undefined;
  const matches = draft.assets.filter(asset => asset.name === basename);
  return matches.length === 1 ? matches[0] : undefined;
}

function assetEnvelope(draft, preview) {
  return {
    draftId: draft.id,
    assets: draft.assets.map(({ id, name, path }) => ({ id, name, path })),
    preview: {
      ...preview,
      imageTargets: preview.imageTargets.map(target => ({
        ...target,
        suggestedAssetId: suggestAsset(draft, target, preview.imageTargets)?.id,
      })),
    },
  };
}

function selectImages(draft, targets, selections) {
  const targetKeys = new Set(targets.map(target => target.key));
  for (const [key, selection] of Object.entries(selections)) {
    if (!targetKeys.has(key)) throw badFile("L’emplacement de cette photo est introuvable dans l’aperçu.");
    if (!selection || typeof selection !== "object" || Array.isArray(selection) ||
      (selection.assetId !== undefined && selection.assetId !== null && !getAsset(draft, selection.assetId)) ||
      (selection.replace !== undefined && typeof selection.replace !== "boolean")) {
      throw badFile("La photo sélectionnée est introuvable dans cet aperçu.");
    }
  }
  return targets.flatMap(target => {
    const selected = Object.hasOwn(selections, target.key) ? selections[target.key] : undefined;
    if (target.existingImage && selected?.replace !== true) return [];
    const asset = selected ? getAsset(draft, selected.assetId) : suggestAsset(draft, target, targets);
    return asset ? [[target, asset]] : [];
  });
}

function createImageTransfer({ categoriesDirectory, productsDirectory, choicesDirectory, logger }) {
  const directories = { category: categoriesDirectory, product: productsDirectory, choice: choicesDirectory };
  const copied = [];
  return {
    async persist(selectedImages) {
      const filenames = Object.create(null);
      for (const [target, asset] of selectedImages) {
        const directory = directories[target.kind];
        await fs.mkdir(directory, { recursive: true });
        const filename = randomUUID() + asset.extension;
        const destination = path.join(directory, filename);
        await fs.copyFile(asset.filename, destination, fs.constants.COPYFILE_EXCL);
        copied.push(destination);
        filenames[target.key] = filename;
      }
      return filenames;
    },
    async rollback() {
      await Promise.all(copied.map(filename => fs.rm(filename, { force: true })
        .catch(error => logger.error("Catalog import image rollback failed:", error))));
    },
  };
}

module.exports = {
  assetEnvelope,
  createCatalogImportDrafts,
  createImageTransfer,
  getAsset,
  notFound,
  selectImages,
};
