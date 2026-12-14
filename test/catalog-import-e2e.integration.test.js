const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const express = require("express");
const mysql = require("mysql2/promise");
const jwt = require("jsonwebtoken");

const database = process.env.CATALOG_IMPORT_TEST_DATABASE_URL;
const fixture = process.env.CATALOG_IMPORT_TEST_JSON;
const zipFixture = process.env.CATALOG_IMPORT_TEST_ZIP;
const photoFixture = process.env.CATALOG_IMPORT_TEST_PHOTO;

const setupShop = async (pool, access = 0) => {
  const name = "catalogue-test-" + randomUUID();
  const [shop] = await pool.query("INSERT INTO shop SET ?", {
    shop_name: name,
    shop_mail: "shop@example.test",
    shop_phone: "",
    shop_description: "",
    shop_payment_methods: "",
    shop_adress: "",
    admin_user: 0,
    admin_phone: "",
    admin_mail: "admin@example.test",
    admin_password: "",
    shop_profile_image: "",
    shop_printer_ip: "",
  });
  const [user] = await pool.query("INSERT INTO users SET ?", {
    shopid: shop.insertId,
    username: "Administrateur",
    email: name + "@example.test",
    password: "",
    clearpass: "",
    phone: "",
    status: 1,
    access,
    created: new Date(),
  });
  return { shopId: shop.insertId, userId: user.insertId };
};

const postFile = (name, buffer, field = "file", mime = "application/octet-stream") => {
  const body = new FormData();
  body.append(field, new Blob([buffer], { type: mime }), name);
  return body;
};

test("pizza catalogue imports into MySQL with both real multipart photo workflows", {
  skip: !database || !fixture || !zipFixture || !photoFixture,
  timeout: 50000,
}, async (t) => {
  const db = new URL(database);
  assert.ok(["localhost", "127.0.0.1"].includes(db.hostname));
  assert.equal(db.pathname, "/catalogue_import_test");
  process.env.JWTKEY = randomUUID();
  process.env.ENV_FILE = ".env.catalogue-import-test-unused";
  const { createTransactionRunner } = require("../src/helpers/withTransaction");
  const { buildAuthentication, authAdmin } = require("../src/helpers/middleware/auth");
  const { createCatalogImportStore } = require("../src/modules/m_catalogImport");
  const { getResolvedProductConfigurations } = require("../src/modules/m_customizations");
  const { createCatalogImportRouter } = require("../src/routers/r_catalogImport");

  const pool = mysql.createPool(database);
  t.after(() => pool.end());
  const admin = await setupShop(pool);
  const external = await setupShop(pool, 1);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "smarteat-catalogue-e2e-"));
  const productsDirectory = path.join(tmp, "products");
  const choicesDirectory = path.join(tmp, "choices");
  await fs.mkdir(productsDirectory);
  await fs.mkdir(choicesDirectory);
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const authenticate = buildAuthentication({
    findUserByIdAndShop: async ({ id, shopId }) => {
      const [rows] = await pool.query("SELECT id, access, status FROM users WHERE id = ? AND shopid = ?", [id, shopId]);
      return rows[0];
    },
  });
  const app = express();
  app.use(express.json());
  app.use(createCatalogImportRouter({
    authenticate, authorize: authAdmin, productsDirectory, choicesDirectory,
    tempDirectory: path.join(tmp, "drafts"),
    store: createCatalogImportStore({ withTransaction: createTransactionRunner(pool) }),
  }));
  app.use("/imgproducts", express.static(productsDirectory));
  app.use("/imgchoices", express.static(choicesDirectory));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const tokenFor = ({ shopId, userId }) => jwt.sign({ id: userId, shopid: shopId, subject: "staff" }, process.env.JWTKEY);
  const request = async (suffix, { body, method = "POST", status = 200, actor = admin } = {}) => {
    const headers = { Authorization: "Bearer " + tokenFor(actor) };
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    const result = await fetch(base + "/catalog-import" + suffix, { method, headers, body });
    assert.equal(result.status, status, await result.clone().text());
    return result;
  };
  const uploadJson = async bytes => (await request("", {
    status: 201, body: postFile("catalogue.json", bytes, "file", "application/json"),
  })).json();
  const uploadZip = async bytes => (await request("", {
    status: 201, body: postFile("catalogue.zip", bytes, "file", "application/zip"),
  })).json();
  const confirm = (draft, images = {}, resolutions = {}, status = 200) =>
    request("/" + draft.draftId + "/apply", {
      body: { revision: draft.preview.revision, resolutions, images }, status,
    });
  const readProducts = async () => (await pool.query(
    "SELECT id, name, categoryid, catalog_ref, image, price FROM products WHERE shopid = ? ORDER BY id",
    [admin.shopId],
  ))[0];
  const getCalzone = async () => (await readProducts()).find(product => product.catalog_ref === "calzone");
  const [jsonBytes, zipBytes, photoBytes] = await Promise.all([
    fs.readFile(fixture), fs.readFile(zipFixture), fs.readFile(photoFixture),
  ]);
  const expected = JSON.parse(jsonBytes);
  assert.equal(expected.products.length, 34);
  assert.deepEqual(await readProducts(), []);

  const originalDraft = await uploadJson(jsonBytes);
  assert.deepEqual(originalDraft.preview.issues, []);
  assert.ok(originalDraft.preview.imageTargets.some(target => target.key === "product:calzone"));
  assert.equal((await readProducts()).length, 0);
  await request("/" + originalDraft.draftId + "/preview", { actor: external, status: 403, body: {} });
  const photoUpload = await (await request("/" + originalDraft.draftId + "/images", {
    body: postFile("photo-directe.png", photoBytes, "images", "image/png"),
  })).json();
  assert.equal(photoUpload.assets.length, 1);
  const directPhoto = photoUpload.assets[0];
  const directThumbnail = await request("/" + originalDraft.draftId + "/images/" + directPhoto.id, { method: "GET" });
  assert.deepEqual(Buffer.from(await directThumbnail.arrayBuffer()), photoBytes);
  const directImages = {
    "product:calzone": { assetId: directPhoto.id, replace: false },
    "choice:calzone:garniture:jambon": { assetId: directPhoto.id, replace: false },
  };
  const directPreview = await (await request("/" + originalDraft.draftId + "/preview", { body: { images: directImages } })).json();
  await confirm(directPreview, directImages);

  const actualProducts = await readProducts();
  assert.equal(actualProducts.length, 34);
  const [categories] = await pool.query("SELECT id, name FROM category WHERE shopid = ?", [admin.shopId]);
  assert.equal(categories.length, 1);
  assert.equal(categories[0].name, expected.categories[0].name);
  assert.ok(actualProducts.every(product => product.categoryid === categories[0].id));
  const [sizeRows] = await pool.query(
    "SELECT p.catalog_ref, p.price, c.name, pc.extra_price " +
    "FROM products p JOIN product_customization_steps ps ON ps.product_id = p.id " +
    "JOIN customization_steps s ON s.id = ps.step_id " +
    "JOIN product_customization_step_choices pc ON pc.product_customization_step_id = ps.id " +
    "JOIN customization_step_choices c ON c.id = pc.step_choice_id " +
    "WHERE p.shopid = ? AND s.name = 'Taille' AND pc.active = 1", [admin.shopId],
  );
  for (const product of expected.products) {
    const pricesBySize = new Map(sizeRows.filter(row => row.catalog_ref === product.ref).map(row => [
      row.name, Math.round((Number(row.price) + Number(row.extra_price)) * 100),
    ]));
    assert.deepEqual(pricesBySize, new Map(product.variants.map(item => [item.name, item.priceCents])));
  }
  const firstCalzone = await getCalzone();
  assert.notEqual(firstCalzone.image, "default.png");
  const firstPublicPhoto = await fetch(base + "/imgproducts/" + firstCalzone.image);
  assert.equal(firstPublicPhoto.status, 200);
  assert.deepEqual(Buffer.from(await firstPublicPhoto.arrayBuffer()), photoBytes);
  const configurations = await getResolvedProductConfigurations({ shopId: admin.shopId, productIds: [firstCalzone.id], connection: pool });
  const jambon = configurations.get(firstCalzone.id).flatMap(step => step.choices).find(option => option.name === "Jambon");
  assert.equal(jambon.image_kind, "choice");
  const publicChoicePhoto = await fetch(base + "/imgchoices/" + jambon.image);
  assert.equal(publicChoicePhoto.status, 200);
  assert.deepEqual(Buffer.from(await publicChoicePhoto.arrayBuffer()), photoBytes);

  const zipDraft = await uploadZip(zipBytes);
  assert.deepEqual(zipDraft.preview.issues, []);
  assert.equal(zipDraft.assets.length, 1);
  const zipPhoto = zipDraft.assets[0];
  const zipThumbnail = await request("/" + zipDraft.draftId + "/images/" + zipPhoto.id, { method: "GET" });
  const zipPhotoBytes = Buffer.from(await zipThumbnail.arrayBuffer());
  assert.notDeepEqual(zipPhotoBytes, photoBytes);
  assert.equal(zipDraft.preview.imageTargets.find(target => target.key === "product:calzone").existingImage, firstCalzone.image);
  await confirm(zipDraft, { "product:calzone": { assetId: zipPhoto.id, replace: false } });
  assert.equal((await getCalzone()).image, firstCalzone.image);
  assert.equal((await readProducts()).length, 34);

  const replacementDraft = await uploadZip(zipBytes);
  await confirm(replacementDraft, { "product:calzone": { assetId: replacementDraft.assets[0].id, replace: true } });
  const secondCalzone = await getCalzone();
  assert.equal(secondCalzone.id, firstCalzone.id);
  assert.notEqual(secondCalzone.image, firstCalzone.image);
  const secondPublicPhoto = await fetch(base + "/imgproducts/" + secondCalzone.image);
  assert.equal(secondPublicPhoto.status, 200);
  assert.deepEqual(Buffer.from(await secondPublicPhoto.arrayBuffer()), zipPhotoBytes);
  assert.equal((await readProducts()).length, 34);

  const menuCatalog = {
    schemaVersion: 1,
    currency: "EUR",
    categories: expected.categories,
    products: [{
      ref: "calzone", name: "Calzone", categoryRef: expected.categories[0].ref,
      variants: [{ ref: "junior", name: "Junior", priceCents: 1050 }],
      options: [{
        ref: "garniture", name: "Garniture", minChoices: 1, maxChoices: 1,
        choices: [{ ref: "thon", name: "Thon", extraPriceCents: 150 }],
      }],
    }, {
      ref: "menu-test", name: "Menu de test", categoryRef: expected.categories[0].ref,
      variants: [{ ref: "standard", name: "Standard", priceCents: 1200 }],
      options: [{
        ref: "accompagnement", name: "Accompagnement", minChoices: 1, maxChoices: 1,
        choices: [{ ref: "salade", name: "Salade", productRef: "salade-test", extraPriceCents: 200 }],
      }],
    }, {
      ref: "salade-test", name: "Salade test", categoryRef: expected.categories[0].ref,
      variants: [{ ref: "standard", name: "Standard", priceCents: 500 }],
    }],
  };
  const menuDraft = await uploadJson(Buffer.from(JSON.stringify(menuCatalog)));
  assert.deepEqual(menuDraft.preview.issues, []);
  assert.ok(menuDraft.preview.changes.some(change => change.before === 900 && change.after === 1050));
  assert.ok(menuDraft.preview.changes.some(change => change.before === 0 && change.after === 150));
  assert.equal((await readProducts()).length, 34);
  await confirm(menuDraft);
  const [choices] = await pool.query(
    "SELECT p.catalog_ref, p.price, s.name AS step, c.name, linked.catalog_ref AS linked_ref, pc.extra_price " +
    "FROM products p JOIN product_customization_steps ps ON ps.product_id = p.id " +
    "JOIN customization_steps s ON s.id = ps.step_id " +
    "JOIN product_customization_step_choices pc ON pc.product_customization_step_id = ps.id " +
    "JOIN customization_step_choices c ON c.id = pc.step_choice_id " +
    "LEFT JOIN products linked ON linked.id = c.linked_product_id " +
    "WHERE p.shopid = ? AND p.catalog_ref IN ('calzone', 'menu-test') AND pc.active = 1", [admin.shopId],
  );
  const revisedSizes = choices.filter(row => row.catalog_ref === "calzone" && row.step === "Taille");
  assert.deepEqual(new Map(revisedSizes.map(row => [
    row.name, Math.round((Number(row.price) + Number(row.extra_price)) * 100),
  ])), new Map([["Junior", 1050], ["Senior", 1550], ["Méga", 2050]]));
  const fillings = choices.filter(row => row.catalog_ref === "calzone" && row.step === "Garniture");
  assert.deepEqual(new Map(fillings.map(row => [row.name, Number(row.extra_price)])),
    new Map([["Jambon", 0], ["Thon", 1.5], ["Bœuf haché", 0]]));
  const menuChoices = choices.filter(row => row.catalog_ref === "menu-test");
  assert.deepEqual(menuChoices.map(row => [row.linked_ref, Number(row.extra_price)]), [["salade-test", 2]]);
  assert.equal((await readProducts()).length, 36);

});
