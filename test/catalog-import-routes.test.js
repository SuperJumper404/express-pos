const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { PNG } = require("pngjs");
const { createCatalogImportRouter } = require("../src/routers/r_catalogImport");
const { createCatalogImportStore } = require("../src/modules/m_catalogImport");

const png = (color) => PNG.sync.write({
  width: 1,
  height: 1,
  data: Buffer.from([...color, 255]),
});
const red = png([255, 0, 0]);
const blue = png([0, 0, 255]);
const catalog = { schemaVersion: 1, currency: "EUR", products: [] };

const crc32 = (data) => {
  let crc = -1;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
};

const zip = (entries) => {
  const localRecords = [];
  const centralRecords = [];
  let offset = 0;
  let centralSize = 0;
  for (const [filename, buffer] of entries) {
    const name = Buffer.from(filename);
    const checksum = crc32(buffer);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(buffer.length, 18);
    local.writeUInt32LE(buffer.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(buffer.length, 20);
    central.writeUInt32LE(buffer.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    localRecords.push(local, name, buffer);
    centralRecords.push(central, name);
    offset += local.length + name.length + buffer.length;
    centralSize += central.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localRecords, ...centralRecords, end]);
};

const multipart = (field, buffer, filename) => {
  const form = new FormData();
  form.append(field, new Blob([buffer]), filename);
  return form;
};
const json = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function fixture(t, { targets = [], apply, connection } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "smarteat-catalog-test-"));
  const tempDirectory = path.join(root, "preview");
  const productsDirectory = path.join(root, "products");
  const choicesDirectory = path.join(root, "choices");
  const categoriesDirectory = path.join(root, "categories");
  const result = {};
  const store = connection ? createCatalogImportStore({ withTransaction: work => work(connection) }) : {
    async preview({ shopId, catalog: parsed }) {
      assert.equal(shopId, 17);
      assert.deepEqual(parsed, catalog);
      return { revision: "revision-1", changes: [], issues: [], imageTargets: targets };
    },
    async apply({ revision, prepareImages }) {
      assert.equal(revision, "revision-1");
      result.images = await prepareImages(targets);
      return apply ? apply() : { created: 1 };
    },
  };
  const authenticate = (req, res, next) => {
    const actor = req.get("x-test-actor");
    if (actor === "anonymous") return res.sendStatus(401);
    req.access = actor === "cashier" ? 1 : 0;
    req.id = actor === "other-admin" ? 91 : 90;
    req.shopid = actor === "other-shop" ? 18 : 17;
    next();
  };
  const app = express();
  app.use(express.json());
  app.use(createCatalogImportRouter({
    store, tempDirectory, productsDirectory, choicesDirectory, categoriesDirectory, authenticate, logger: { error() {} },
  }));
  const server = await new Promise(resolve => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { force: true, recursive: true });
  });
  const request = (url, options) => fetch("http://127.0.0.1:" + server.address().port + "/catalog-import" + url, options);
  return { request, result, tempDirectory, productsDirectory, choicesDirectory, categoriesDirectory };
}

async function start(request, file = multipart("file", JSON.stringify(catalog), "catalogue.json")) {
  const response = await request("", { method: "POST", body: file });
  assert.equal(response.status, 201);
  return response.json();
}

test("imports a category photo from a ZIP even without products and ignores unused categories without photos", async t => {
  const inserted = [];
  const connection = {
    async query(sql, params) {
      if (/FROM shop/.test(sql)) return [[{ id: 17 }]];
      if (/SELECT/.test(sql)) return [[]];
      if (/INSERT/.test(sql)) {
        inserted.push(params);
        return [{ insertId: 31 }];
      }
      assert.fail(sql);
    },
  };
  const { request, categoriesDirectory } = await fixture(t, { connection });
  const source = { ...catalog, categories: [
    { ref: "pizza", name: "Pizza", image: "photos/pizza.png" },
    { ref: "drinks", name: "Boissons" },
  ] };
  const archive = zip([
    ["catalogue.json", Buffer.from(JSON.stringify(source))],
    ["photos/pizza.png", red],
  ]);
  const draft = await start(request, multipart("file", archive, "catalogue.zip"));
  const [target] = draft.preview.imageTargets;
  assert.equal(target.kind, "category");
  assert.equal(target.key, "category:pizza");
  assert.equal(target.sourcePath, "photos/pizza.png");
  assert.equal(target.suggestedAssetId, draft.assets[0].id);
  const response = await request("/" + draft.draftId + "/apply", json({ revision: draft.preview.revision }));
  assert.equal(response.status, 200);
  assert.equal(inserted.length, 1);
  const [[table, category]] = inserted;
  assert.equal(table, "category");
  assert.equal(category.catalog_ref, "pizza");
  assert.equal(category.shopid, 17);
  assert.deepEqual(await fs.readFile(path.join(categoriesDirectory, category.image)), red);
});

test("manual category photo replacement requires confirmation and rolls back only new files on failure", async t => {
  const updates = [];
  let fail = false;
  const connection = {
    async query(sql, params) {
      if (/FROM shop/.test(sql)) return [[{ id: 17 }]];
      if (/FROM category/.test(sql)) return [[{
        id: 42, catalog_ref: "pizza", name: "Pizza", sort_order: 10, image: "old.png",
      }]];
      if (/FROM products p\s+WHERE/.test(sql)) return [[{
        id: 9, catalog_ref: "reine", name: "Reine", categoryid: 42, price: 9, sort_order: 10,
      }]];
      if (/SELECT/.test(sql)) return [[]];
      if (/UPDATE category SET/.test(sql)) {
        if (fail) throw new Error("simulate rollback");
        updates.push(params);
        return [{ affectedRows: 1 }];
      }
      assert.fail(sql);
    },
  };
  const { request, categoriesDirectory } = await fixture(t, { connection });
  await fs.mkdir(categoriesDirectory);
  await fs.writeFile(path.join(categoriesDirectory, "old.png"), red);
  const source = { ...catalog, categories: [{ ref: "pizza", name: "Pizza" }],
    products: [{ ref: "reine", name: "Reine", categoryRef: "pizza" }] };
  for (const [replace, rollback] of [[false, false], [true, true], [true, false]]) {
    fail = rollback;
    const { draftId } = await start(request, multipart("file", JSON.stringify(source), "menu.json"));
    const added = await request("/" + draftId + "/images", {
      method: "POST", body: multipart("images", blue, "new.png"),
    });
    const { preview, assets } = await added.json();
    const target = preview.imageTargets.find(row => row.key === "category:pizza");
    assert.equal(target.targetId, 42);
    assert.equal(target.existingImage, "old.png");
    assert.equal(target.existingImageKind, "category");
    const response = await request("/" + draftId + "/apply", json({
      revision: preview.revision, images: { [target.key]: { assetId: assets[0].id, replace } },
    }));
    assert.equal(response.status, rollback ? 500 : 200);
    if (!replace || rollback) {
      assert.deepEqual(updates, []);
      assert.deepEqual(await fs.readdir(categoriesDirectory), ["old.png"]);
    }
  }
  assert.equal(updates.length, 1);
  const [[fields, id, shopId]] = updates;
  assert.deepEqual([id, shopId], [42, 17]);
  assert.deepEqual(Object.keys(fields), ["image"]);
  assert.deepEqual(await fs.readFile(path.join(categoriesDirectory, fields.image)), blue);
  assert.deepEqual(await fs.readFile(path.join(categoriesDirectory, "old.png")), red);
});

test("imports a ZIP image and a photo uploaded directly in the preview", async (t) => {
  const targets = [
    { key: "product:calzone", label: "Calzone", kind: "product", sourcePath: "images/calzone.png" },
    { key: "choice:calzone:garniture:thon", label: "Thon", kind: "choice", sourcePath: "images/thon.png" },
  ];
  const { request, result, productsDirectory, choicesDirectory, tempDirectory } = await fixture(t, { targets });
  const archive = zip([
    ["catalogue.json", Buffer.from(JSON.stringify(catalog))],
    ["images/calzone.png", red],
    ["__MACOSX/images/._calzone.png", Buffer.from("archive metadata")],
  ]);
  const draft = await start(request, multipart("file", archive, "catalogue.zip"));
  const [productAsset] = draft.assets;
  assert.equal(productAsset.path, "images/calzone.png");
  assert.equal(draft.preview.imageTargets[0].suggestedAssetId, productAsset.id);
  const added = await request("/" + draft.draftId + "/images", {
    method: "POST",
    body: multipart("images", blue, "thon.png"),
  });
  assert.equal(added.status, 200);
  const updated = await added.json();
  const choiceAsset = updated.assets.find(asset => asset.name === "thon.png");
  assert.equal(updated.preview.imageTargets[1].suggestedAssetId, choiceAsset.id);
  const blob = await request("/" + draft.draftId + "/images/" + choiceAsset.id);
  assert.equal(blob.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), blue);
  const confirmation = await request("/" + draft.draftId + "/apply", json({
    revision: updated.preview.revision,
    images: {
      "product:calzone": { assetId: productAsset.id },
      "choice:calzone:garniture:thon": { assetId: choiceAsset.id },
    },
  }));
  assert.equal(confirmation.status, 200);
  assert.deepEqual(await fs.readFile(path.join(productsDirectory, result.images["product:calzone"])), red);
  assert.deepEqual(await fs.readFile(path.join(choicesDirectory, result.images["choice:calzone:garniture:thon"])), blue);
  assert.deepEqual(await fs.readdir(tempDirectory), []);
});

test("only replaces existing image after an explicit opt-in", async (t) => {
  const key = "product:calzone";
  const { request, result, productsDirectory } = await fixture(t, {
    targets: [{ key, label: "Calzone", kind: "product", existingImage: "old.png" }],
  });
  await fs.mkdir(productsDirectory, { recursive: true });
  await fs.writeFile(path.join(productsDirectory, "old.png"), red);
  for (const replace of [false, true]) {
    const { draftId } = await start(request);
    const add = await request("/" + draftId + "/images", { method: "POST", body: multipart("images", blue, "new.png") });
    assert.equal(add.status, 200);
    const { assets, preview } = await add.json();
    const response = await request("/" + draftId + "/apply", json({
      revision: preview.revision,
      images: { [key]: { assetId: assets[0].id, replace } },
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await fs.readFile(path.join(productsDirectory, "old.png")), red);
    if (replace) assert.deepEqual(await fs.readFile(path.join(productsDirectory, result.images[key])), blue);
    else assert.equal(result.images[key], undefined);
  }
});

test("a direct upload with an ambiguous basename requires manual assignment", async (t) => {
  const targets = [
    { key: "product:calzone", label: "Calzone", kind: "product", sourcePath: "pizzas/photo.png" },
    { key: "product:frites", label: "Frites", kind: "product", sourcePath: "snacks/photo.png" },
  ];
  const { request, result, productsDirectory } = await fixture(t, { targets });
  const { draftId } = await start(request);
  const uploaded = await request("/" + draftId + "/images", {
    method: "POST",
    body: multipart("images", red, "photo.png"),
  });
  const { assets, preview } = await uploaded.json();
  assert.ok(preview.imageTargets.every(target => target.suggestedAssetId === undefined));
  const response = await request("/" + draftId + "/apply", json({
    revision: preview.revision,
    images: { "product:frites": { assetId: assets[0].id } },
  }));
  assert.equal(response.status, 200);
  assert.equal(result.images["product:calzone"], undefined);
  assert.deepEqual(await fs.readFile(path.join(productsDirectory, result.images["product:frites"])), red);
});

test("protects the draft by user and shop and rejects non-admin uploads", async (t) => {
  const { request, tempDirectory } = await fixture(t);
  const { draftId } = await start(request);
  for (const actor of ["other-shop", "other-admin"]) {
    const response = await request("/" + draftId + "/preview", {
      ...json({}), headers: { "content-type": "application/json", "x-test-actor": actor },
    });
    assert.equal(response.status, 404);
  }
  const forbidden = await request("", {
    method: "POST", body: multipart("file", JSON.stringify(catalog), "catalogue.json"),
    headers: { "x-test-actor": "cashier" },
  });
  assert.equal(forbidden.status, 403);
  const cancelled = await request("/" + draftId, { method: "DELETE" });
  assert.equal(cancelled.status, 204);
  assert.deepEqual(await fs.readdir(tempDirectory), []);
});

test("rejects unsafe ZIP paths and bogus images and removes failed import files", async (t) => {
  const key = "product:calzone";
  const { request, tempDirectory, productsDirectory } = await fixture(t, {
    targets: [{ key, label: "Calzone", kind: "product" }],
    apply: () => { throw new Error("simulate rollback"); },
  });
  const unsafe = zip([["catalogue.json", Buffer.from(JSON.stringify(catalog))], ["../outside.png", red]]);
  const rejected = await request("", { method: "POST", body: multipart("file", unsafe, "bad.zip") });
  assert.equal(rejected.status, 400);
  const { draftId } = await start(request);
  const badPhoto = await request("/" + draftId + "/images", {
    method: "POST", body: multipart("images", "not a photo", "looks-valid.png"),
  });
  assert.equal(badPhoto.status, 400);
  const goodPhoto = await request("/" + draftId + "/images", {
    method: "POST", body: multipart("images", red, "real.png"),
  });
  const { assets, preview } = await goodPhoto.json();
  assert.equal(assets.length, 1);
  const failure = await request("/" + draftId + "/apply", json({
    revision: preview.revision, images: { [key]: { assetId: assets[0].id } },
  }));
  assert.equal(failure.status, 500);
  assert.deepEqual(await fs.readdir(productsDirectory), []);
  assert.deepEqual(await fs.readdir(tempDirectory), []);
});
