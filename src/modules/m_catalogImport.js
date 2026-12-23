const DomainError = require("../helpers/domainError");
const { optionChoiceIdentity, planCatalogImport, VARIANT_STEP_REF, variantNameKey } = require("../helpers/catalogImport");

const queryRows = async (connection, sql, parameters) => {
  const [rows] = await connection.query(sql, parameters);
  return rows;
};
const toCents = (money) => Math.round(Number(money) * 100);
const inEuros = (cents) => (cents / 100).toFixed(2);
const maxOrder = (rows) => rows.reduce((largest, row) => Math.max(largest, row.sortOrder), 0);
const asBoolean = (value) => Number(value) === 1;
const imageFor = (images, key) => (images instanceof Map ? images.get(key) : Object.hasOwn(images, key) ? images[key] : undefined);

const readCatalog = async (connection, shopId, { lock = false } = {}) => {
  const forUpdate = lock ? " FOR UPDATE" : "";
  const shops = await queryRows(connection, `SELECT id FROM shop WHERE id = ?${forUpdate}`, [shopId]);
  if (shops.length !== 1) throw new DomainError(404, "CATALOG_IMPORT_SHOP_NOT_FOUND", "Shop introuvable.");
  const categories = await queryRows(connection, `
    SELECT id, catalog_ref, name, image, sort_order FROM category WHERE shopid = ? ORDER BY id${forUpdate}
  `, [shopId]);
  const products = await queryRows(connection, `
    SELECT p.id, p.catalog_ref, p.name, p.categoryid, p.price, p.image, p.archived, p.sort_order, p.customization_order_mode, p.sale_unit
    FROM products p
    WHERE p.shopid = ?
    ORDER BY p.id${forUpdate}
  `, [shopId]);
  const steps = await queryRows(connection, `
    SELECT ps.id, ps.product_id, ps.step_id, ps.position, ps.minimum_choices, ps.maximum_choices,
      ps.active, s.name, cs.ref, s.catalog_import_shared_variants,
      (s.catalog_import_shared_variants IS NULL AND s.active = 1 AND s.updated IS NULL
        AND s.description IS NULL AND s.default_position IS NULL AND s.allow_repeated_choices = 0
      ) AS unmodified_template,
      (s.default_minimum_choices = 1 AND s.default_maximum_choices = 1 AND NOT EXISTS (
          SELECT 1 FROM product_customization_steps other WHERE other.step_id = s.id AND other.id <> ps.id
        )) AS can_share_variants
    FROM product_customization_steps ps
    JOIN products p ON p.id = ps.product_id
    JOIN customization_steps s ON s.id = ps.step_id AND s.shop_id = p.shopid
    LEFT JOIN catalog_import_steps cs ON cs.product_id = p.id AND cs.step_id = s.id
    WHERE p.shopid = ? AND p.archived = 0
    ORDER BY ps.id${forUpdate}
  `, [shopId]);
  const choices = await queryRows(connection, `
    SELECT pc.id, ps.id AS product_customization_step_id, c.id AS step_choice_id,
      COALESCE(pc.extra_price, c.default_extra_price) AS extra_price,
      COALESCE(pc.position, c.default_position) AS position, pc.active,
      c.choice_type, c.name, c.image, c.active AS template_active, c.linked_product_id, c.updated,
      linked.name AS linked_name, linked.image AS linked_image, cc.ref, cc.image AS override_image
    FROM product_customization_steps ps
    JOIN products p ON p.id = ps.product_id
    JOIN customization_steps s ON s.id = ps.step_id AND s.shop_id = p.shopid
    JOIN customization_step_choices c ON c.step_id = ps.step_id
    LEFT JOIN product_customization_step_choices pc
      ON pc.product_customization_step_id = ps.id AND pc.step_choice_id = c.id
    LEFT JOIN products linked ON linked.id = c.linked_product_id AND linked.shopid = p.shopid
    LEFT JOIN catalog_import_choices cc ON cc.product_id = p.id AND cc.choice_id = c.id
    WHERE p.shopid = ? AND p.archived = 0
    ORDER BY ps.id, c.id${forUpdate}
  `, [shopId]);
  const sharedSizes = await queryRows(connection, `
    SELECT s.id, s.active, c.id AS choice_id, c.name, c.active AS choice_active
    FROM customization_steps s
    LEFT JOIN customization_step_choices c ON c.step_id = s.id AND c.choice_type = 'simple' AND c.name IS NOT NULL
    WHERE s.shop_id = ? AND s.catalog_import_shared_variants = 1
    ORDER BY c.id${forUpdate}
  `, [shopId]);

  const result = {
    sharedVariants: sharedSizes.length ? {
      id: sharedSizes[0].id,
      active: asBoolean(sharedSizes[0].active),
      choices: sharedSizes.filter((row) => row.choice_id !== null)
        .map((row) => ({ id: row.choice_id, name: row.name, active: asBoolean(row.choice_active) })),
    } : null,
    categories: categories.map((row) => ({
      id: row.id, ref: row.catalog_ref, name: row.name, image: row.image, sortOrder: row.sort_order,
    })),
    products: products.map((row) => ({
      id: row.id, ref: row.catalog_ref, name: row.name, categoryId: row.categoryid,
      saleUnit: row.sale_unit,
      basePriceCents: toCents(row.price), image: row.image, archived: asBoolean(row.archived), sortOrder: row.sort_order,
      customizationOrderMode: row.customization_order_mode, steps: [],
    })),
  };
  const productsById = new Map(result.products.map((item) => [item.id, item]));
  const stepsById = new Map();
  for (const row of steps) {
    const step = {
      id: row.id, templateId: row.step_id, ref: row.ref, name: row.name, position: row.position,
      minChoices: row.minimum_choices, maxChoices: row.maximum_choices, active: asBoolean(row.active), choices: [], templateChoices: [],
      sharedVariants: asBoolean(row.catalog_import_shared_variants),
      canShareOptions: Boolean(row.ref && row.ref !== VARIANT_STEP_REF && asBoolean(row.unmodified_template)),
      canShareVariants: row.ref === VARIANT_STEP_REF && row.name === "Taille" && asBoolean(row.can_share_variants) && asBoolean(row.unmodified_template)
        && asBoolean(row.active) && row.minimum_choices === 1 && row.maximum_choices === 1,
    };
    productsById.get(row.product_id).steps.push(step);
    stepsById.set(step.id, step);
  }
  for (const row of choices) {
    const linked = row.choice_type === "linked_product";
    const step = stepsById.get(row.product_customization_step_id);
    const unassigned = row.id === null;
    if (unassigned || !(linked ? row.linked_name : row.name) || !row.ref || row.image || row.updated || !asBoolean(row.template_active)) {
      step.canShareOptions = false;
      step.canShareVariants = false;
    }
    if (linked) step.canShareVariants = false;
    if (unassigned && !asBoolean(row.template_active)) continue;
    const target = unassigned ? step.templateChoices : step.choices;
    target.push({
      id: unassigned ? row.step_choice_id : row.id, templateId: row.step_choice_id, ref: row.ref, position: row.position,
      ...(unassigned && { unassigned: true }),
      name: linked ? row.linked_name : row.name, choiceType: row.choice_type, linkedProductId: row.linked_product_id,
      image: row.override_image || (linked ? row.linked_image : row.image),
      imageKind: linked && !row.override_image ? "product" : "choice",
      extraPriceCents: toCents(row.extra_price), active: asBoolean(row.active) && asBoolean(row.template_active),
    });
  }
  return result;
};

const insert = (connection, table, row) => queryRows(connection, "INSERT INTO ?? SET ?, created = NOW()", [table, row]);

const writeCatalog = async ({ connection, shopId, snapshot, plan, images }) => {
  const categoryIds = new Map();
  const oldProducts = new Map(snapshot.products.map((row) => [row.id, row]));
  const productIds = new Map(snapshot.products.filter((row) => row.ref && !row.archived).map((row) => [row.ref, row.id]));
  let sharedVariantId = snapshot.sharedVariants?.id ?? null;
  const sharedChoices = new Map((snapshot.sharedVariants?.choices ?? []).filter((choice) => choice.active)
    .map((choice) => [variantNameKey(choice.name), choice.id]));
  const replacedSteps = new Map();
  let categoryOrder = maxOrder(snapshot.categories);
  let productOrder = maxOrder(snapshot.products);

  for (const category of plan.operations.categories) {
    const image = imageFor(images, `category:${category.ref}`);
    let categoryId = category.id;
    if (categoryId === null) {
      categoryOrder += 10;
      const result = await insert(connection, "category", {
        shopid: shopId, name: category.name, catalog_ref: category.ref, sort_order: categoryOrder,
        ...(image ? { image } : {}),
      });
      categoryId = result.insertId;
    } else if (!category.currentRef || image) {
      const updates = {};
      if (!category.currentRef) updates.catalog_ref = category.ref;
      if (image) updates.image = image;
      await queryRows(connection, `
        UPDATE category SET ?, updated = NOW() WHERE id = ? AND shopid = ?
      `, [updates, categoryId, shopId]);
    }
    categoryIds.set(category.ref, categoryId);
  }
  for (const product of plan.operations.products) {
    const image = imageFor(images, `product:${product.ref}`);
    let productId = product.id;
    if (productId === null) {
      productOrder += 10;
      const result = await insert(connection, "products", {
        shopid: shopId, catalog_ref: product.ref, name: product.name, description: product.description,
        categoryid: categoryIds.get(product.categoryRef), price: inEuros(product.basePriceCents),
        image: image || "default.png", stock: 0, track_stock: 0, sort_order: productOrder,
      });
      productId = result.insertId;
    } else {
      const current = oldProducts.get(productId);
      const updates = {};
      const categoryId = categoryIds.get(product.categoryRef);
      if (current.categoryId !== categoryId) updates.categoryid = categoryId;
      if (!current.ref) updates.catalog_ref = product.ref;
      if (current.basePriceCents !== product.basePriceCents) updates.price = inEuros(product.basePriceCents);
      if (image && image !== current.image) updates.image = image;
      if (Object.keys(updates).length) {
        await queryRows(connection, `
          UPDATE products SET ?, updated = NOW() WHERE id = ? AND shopid = ?
        `, [updates, productId, shopId]);
      }
    }
    productIds.set(product.ref, productId);
  }
  for (const product of plan.operations.products) {
    const productId = productIds.get(product.ref);
    for (const step of product.steps) {
      let templateId = step.templateId;
      let stepId = step.id;
      if (step.shareVariants && !sharedVariantId) {
        const shared = await insert(connection, "customization_steps", {
          shop_id: shopId, name: "Taille", default_minimum_choices: 1, default_maximum_choices: 1,
          catalog_import_shared_variants: 1,
        });
        sharedVariantId = shared.insertId;
      }
      if (step.shareVariants) templateId = sharedVariantId;
      else if (step.sharedOption) templateId = step.sharedOption.id;
      if (templateId === null) {
        const template = await insert(connection, "customization_steps", {
          shop_id: shopId, name: step.name, default_minimum_choices: step.minChoices, default_maximum_choices: step.maxChoices,
        });
        templateId = template.insertId;
        if (step.sharedOption) step.sharedOption.id = templateId;
      }
      const move = stepId !== null && step.templateId !== templateId;
      if (stepId === null) {
        const assigned = await insert(connection, "product_customization_steps", {
          product_id: productId, step_id: templateId, position: step.position,
          minimum_choices: step.minChoices, maximum_choices: step.maxChoices,
        });
        stepId = assigned.insertId;
      } else if (move) {
        await queryRows(connection, "UPDATE product_customization_steps SET step_id = ? WHERE id = ?", [templateId, stepId]);
        replacedSteps.set(step.templateId, templateId);
      }
      await queryRows(connection, `
        DELETE FROM catalog_import_steps
        WHERE product_id = ? AND ref = ? AND step_id <> ?
      `, [productId, step.ref, templateId]);
      await queryRows(connection, `
        INSERT INTO catalog_import_steps (product_id, step_id, ref)
        VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE ref = VALUES(ref)
      `, [productId, templateId, step.ref]);

      for (const choice of step.choices) {
        const approvedImage = choice.imageKey ? imageFor(images, choice.imageKey) : undefined;
        const shared = step.shareVariants ? sharedChoices : step.sharedOption?.choices;
        const identity = step.shareVariants ? variantNameKey(choice.name) : shared && optionChoiceIdentity(choice);
        let choiceTemplateId = move ? null : choice.templateId;
        if (shared && choiceTemplateId === null) choiceTemplateId = shared.get(identity) ?? null;
        if (choiceTemplateId === null) {
          const linkedId = choice.linkedProductId ?? (choice.linkedProductRef ? productIds.get(choice.linkedProductRef) : null);
          const template = await insert(connection, "customization_step_choices", {
            step_id: templateId, choice_type: linkedId ? "linked_product" : "simple",
            name: linkedId ? null : choice.name, linked_product_id: linkedId,
            default_extra_price: inEuros(step.shareVariants ? 0 : choice.extraPriceCents), default_position: choice.position,
          });
          choiceTemplateId = template.insertId;
          if (shared) shared.set(identity, choiceTemplateId);
        }
        if (choice.id === null) {
          await queryRows(connection, "INSERT INTO product_customization_step_choices SET ?", [{
            product_customization_step_id: stepId, step_choice_id: choiceTemplateId,
            extra_price: inEuros(choice.extraPriceCents), position: choice.position,
          }]);
        } else if (move || choice.previousExtraPriceCents !== choice.extraPriceCents) {
          await queryRows(connection, `
            UPDATE product_customization_step_choices SET step_choice_id = ?, extra_price = ?
            WHERE id = ? AND product_customization_step_id = ?
          `, [choiceTemplateId, inEuros(choice.extraPriceCents), choice.id, stepId]);
        }
        if (move && choice.id !== null) {
          await queryRows(connection, `
            UPDATE catalog_import_choices SET step_id = ?, choice_id = ?
            WHERE product_id = ? AND step_id = ? AND choice_id = ?
          `, [templateId, choiceTemplateId, productId, step.templateId, choice.templateId]);
        }
        if (choice.ref) {
          await queryRows(connection, `
            DELETE FROM catalog_import_choices
            WHERE product_id = ? AND step_id = ? AND ref = ? AND choice_id <> ?
          `, [productId, templateId, choice.ref, choiceTemplateId]);
          await queryRows(connection, `
            INSERT INTO catalog_import_choices (product_id, step_id, choice_id, ref, image)
            VALUES (?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE ref = VALUES(ref), image = COALESCE(VALUES(image), image)
          `, [productId, templateId, choiceTemplateId, choice.ref, approvedImage || null]);
        }
      }
    }
  }
  for (const [previous, replacement] of replacedSteps) {
    await queryRows(connection, `
      UPDATE customization_steps SET active = 0, catalog_import_replaced_by = ?, updated = NOW()
      WHERE id = ? AND shop_id = ? AND NOT EXISTS (
        SELECT 1 FROM product_customization_steps WHERE step_id = ?
      )
    `, [replacement, previous, shopId, previous]);
  }
  return { categoriesCreated: plan.operations.categories.filter((row) => row.id === null).length,
    productsCreated: plan.operations.products.filter((row) => row.id === null).length,
    productsMatched: plan.operations.products.filter((row) => row.id !== null).length };
};

const publicPlan = ({ operations, ...preview }) => preview;

const createCatalogImportStore = ({ withTransaction = require("../helpers/withTransaction").withTransaction } = {}) => ({
  preview: ({ shopId, catalog, resolutions }) => withTransaction(async (connection) => {
    const snapshot = await readCatalog(connection, shopId);
    return publicPlan(planCatalogImport({ catalog, snapshot, resolutions }));
  }),
  apply: async ({ shopId, catalog, resolutions, revision, prepareImages }) => {
    try {
      return await withTransaction(async (connection) => {
        const snapshot = await readCatalog(connection, shopId, { lock: true });
        const plan = planCatalogImport({ catalog, snapshot, resolutions });
        if (plan.revision !== revision) {
          throw new DomainError(409, "CATALOG_IMPORT_STALE", "Le catalogue a changé. Actualisez l’aperçu avant de confirmer.");
        }
        if (plan.issues.length) {
          throw new DomainError(409, "CATALOG_IMPORT_UNRESOLVED", "Résolvez les problèmes de l’aperçu avant de confirmer.");
        }
        const images = prepareImages ? await prepareImages(plan.imageTargets) : {};
        return writeCatalog({ connection, shopId, snapshot, plan, images: images ?? {} });
      });
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") {
        throw new DomainError(409, "CATALOG_IMPORT_STALE", "Le catalogue a changé. Actualisez l’aperçu avant de confirmer.");
      }
      throw error;
    }
  },
});

module.exports = {
  createCatalogImportStore,
  preview: (input) => createCatalogImportStore().preview(input),
  apply: (input) => createCatalogImportStore().apply(input),
};
