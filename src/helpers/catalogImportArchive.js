const path = require("node:path");
const { TextDecoder } = require("node:util");
const yauzl = require("yauzl");
const DomainError = require("./domainError");

const MiB = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 25 * MiB;
const MAX_CATALOG_BYTES = 2 * MiB;
const MAX_IMAGE_BYTES = 5 * MiB;
const MAX_EXPANDED_BYTES = 60 * MiB;
const MAX_ASSETS = 120;
const MAX_ARCHIVE_ENTRIES = 400;
const IMAGE_TYPES = new Map([
  [".jpg", { extension: ".jpg", contentType: "image/jpeg" }],
  [".jpeg", { extension: ".jpg", contentType: "image/jpeg" }],
  [".png", { extension: ".png", contentType: "image/png" }],
  [".webp", { extension: ".webp", contentType: "image/webp" }],
]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const badFile = (message) => new DomainError(400, "CATALOG_IMPORT_FILE_INVALID", message);
const tooLarge = () => new DomainError(413, "CATALOG_IMPORT_FILE_TOO_LARGE", "Le catalogue ou ses photos dépassent la limite d’import.");

function assertRelativePath(value) {
  if (
    typeof value !== "string" ||
    value.length > 255 ||
    /[\x00-\x1f\x7f:\\]/u.test(value) ||
    value.split("/").some(part => !part || part === "." || part === "..")
  ) {
    throw badFile("Chemin de fichier invalide dans le catalogue.");
  }
  return value;
}

function readCatalog(buffer) {
  if (buffer.length > MAX_CATALOG_BYTES) throw tooLarge();
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } catch {
    throw badFile("Le fichier catalogue doit contenir du JSON UTF-8 valide.");
  }
}

function matchesImage(buffer, contentType) {
  if (contentType === "image/png") {
    return buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)
      && buffer.toString("ascii", 12, 16) === "IHDR";
  }
  if (contentType === "image/jpeg") {
    return buffer.length >= 4
      && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
  }
  return buffer.length >= 16
    && buffer.toString("ascii", 0, 4) === "RIFF"
    && buffer.toString("ascii", 8, 12) === "WEBP"
    && ["VP8 ", "VP8L", "VP8X"].includes(buffer.toString("ascii", 12, 16));
}

function readImageAsset(buffer, filename) {
  assertRelativePath(filename);
  if (buffer.length > MAX_IMAGE_BYTES) throw tooLarge();
  const type = IMAGE_TYPES.get(path.posix.extname(filename).toLowerCase());
  if (!type || !matchesImage(buffer, type.contentType)) {
    throw badFile("Image invalide : " + path.posix.basename(filename) + ". Formats acceptés : JPEG, PNG et WebP.");
  }
  return { path: filename, name: path.posix.basename(filename), ...type, buffer };
}

function openEntry(archive, entry) {
  return new Promise((resolve, reject) => {
    archive.openReadStream(entry, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

async function readEntry(archive, entry, limit) {
  if (entry.uncompressedSize > limit) throw tooLarge();
  const stream = await openEntry(archive, entry);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function readArchive(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, strictFileNames: true }, (openError, archive) => {
      if (openError) {
        reject(badFile("Le fichier ZIP est illisible."));
        return;
      }

      let catalog;
      let catalogFound = false;
      let expandedBytes = 0;
      const seen = new Set();
      const assets = [];
      const fail = (error) => {
        archive.close();
        reject(error instanceof DomainError ? error : badFile("Le fichier ZIP est illisible ou contient un chemin invalide."));
      };

      archive.on("error", fail);
      archive.on("end", () => {
        if (!catalogFound) reject(badFile("Le ZIP doit contenir catalogue.json à sa racine."));
        else resolve({ catalog, assets });
      });
      archive.on("entry", async (entry) => {
        try {
          const directory = entry.fileName.endsWith("/");
          const filename = assertRelativePath(directory ? entry.fileName.slice(0, -1) : entry.fileName);
          const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
          if (mode === 0xa000 || (entry.generalPurposeBitFlag & 1)) {
            throw badFile("Les liens et fichiers chiffrés ne sont pas acceptés dans le ZIP.");
          }
          expandedBytes += entry.uncompressedSize;
          if (expandedBytes > MAX_EXPANDED_BYTES) throw tooLarge();
          if (!directory) {
            if (seen.has(filename)) throw badFile("Le ZIP contient plusieurs fichiers avec le même chemin.");
            seen.add(filename);
            if (filename === "catalogue.json") {
              catalog = readCatalog(await readEntry(archive, entry, MAX_CATALOG_BYTES));
              catalogFound = true;
            } else if (!filename.startsWith("__MACOSX/") && IMAGE_TYPES.has(path.posix.extname(filename).toLowerCase())) {
              if (assets.length >= MAX_ASSETS) throw tooLarge();
              assets.push(readImageAsset(await readEntry(archive, entry, MAX_IMAGE_BYTES), filename));
            }
          }
          archive.readEntry();
        } catch (error) {
          fail(error);
        }
      });
      if (archive.entryCount > MAX_ARCHIVE_ENTRIES) fail(tooLarge());
      else archive.readEntry();
    });
  });
}

async function readCatalogUpload(file) {
  if (!file) throw badFile("Sélectionnez un fichier JSON ou ZIP.");
  switch (path.extname(file.originalname).toLowerCase()) {
    case ".json": return { catalog: readCatalog(file.buffer), assets: [] };
    case ".zip": return readArchive(file.buffer);
    default: throw badFile("Sélectionnez un fichier JSON ou ZIP.");
  }
}

module.exports = {
  MAX_ARCHIVE_BYTES,
  MAX_ASSETS,
  MAX_EXPANDED_BYTES,
  MAX_IMAGE_BYTES,
  assertRelativePath,
  badFile,
  readCatalogUpload,
  readImageAsset,
  tooLarge,
};
