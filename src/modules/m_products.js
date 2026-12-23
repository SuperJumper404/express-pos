const pool = require("../config/dbPool");
const DomainError = require("../helpers/domainError");
const { copyName } = require("../helpers/catalogDuplication");
const { minimumConfigurationExtras, readSuperRules, applicableFormulas } = require("../helpers/customizationRules");
const { validateRules } = require("../helpers/superProducts");
const { withTransaction } = require("../helpers/withTransaction");
const {
  getProductCustomizationState,
  getResolvedProductConfigurations,
  replaceProductConfiguration,
} = require("./m_customizations");
const { isStockTrackedProduct } = require("../helpers/stockInventory");
const { assertProductSaleUnit, customizationError } = require("../helpers/weightedProducts");

const queryRows = async (connection, sql, params) => {
  const [rows] = await connection.query(sql, params);
  return rows;
};

const normalizeOrderedIds = (ids) => {
  if (!Array.isArray(ids)) throw new Error("Invalid product order");
  const normalized = ids.map((id) => Number(id));
  const unique = new Set(normalized);
  if (
    normalized.length === 0
    || unique.size !== normalized.length
    || normalized.some((id) => !Number.isInteger(id) || id <= 0)
  ) {
    throw new Error("Invalid product order");
  }
  return normalized;
};

const projectLegacyCustomizations = (steps) => (steps || []).map((step) => ({
  name: step.name,
  description: step.description,
  limit_choice: step.maximum_choices,
  mandatory: step.minimum_choices > 0,
  allow_repeated_choices: step.allow_repeated_choices === true,
  items: (step.choices || [])
    .filter((choice) => choice.active !== false && choice.available !== false)
    .map((choice) => ({
      id: choice.product_step_choice_id,
      name: choice.name,
      price: Number(choice.extra_price),
    })),
}));

const minimumCommandablePrice = (price, steps, customizationAvailable) => {
  if (!customizationAvailable) return null;
  const minimumExtras = minimumConfigurationExtras(steps || []);
  return Number((Number(price) + minimumExtras).toFixed(2));
};

const productConfiguration = (configurations, productId) => (
  configurations.get(productId) || configurations.get(Number(productId)) || configurations.get(String(productId)) || []
);

const decodeRules = (value) => typeof value === "string" ? JSON.parse(value) : value;

const upsertProductStockItem = async (connection, productId, data) => {
  const products = await queryRows(connection, `
    SELECT products.*,
      si.unit AS stock_unit,
      si.minimum_stock,
      si.target_stock
    FROM products
    LEFT JOIN stock_items si ON si.id = products.stock_item_id
    WHERE products.id = ?
  `, [productId]);
  const product = products[0];
  if (!product) return;
  // Validate the effective record after a partial update, still inside the write transaction.
  assertProductSaleUnit(product);
  if (product.sale_unit === "kg") {
    if (data.customization_config?.length || data.product_customization?.length) throw customizationError(productId);
    const linked = await queryRows(connection, `
      SELECT id FROM customization_step_choices WHERE linked_product_id = ? LIMIT 1 FOR UPDATE
    `, [productId]);
    if (linked.length) throw customizationError(productId);
    if (data.customization_config === undefined && data.product_customization === undefined) {
      const steps = await queryRows(connection, `
        SELECT id FROM product_customization_steps WHERE product_id = ? LIMIT 1 FOR UPDATE
      `, [productId]);
      if (steps.length) throw customizationError(productId);
    }
  }

  const minimumStock = Number(data.minimum_stock ?? product.minimum_stock ?? 1);
  const targetStock = Number(data.target_stock ?? product.target_stock ?? product.stock ?? 0);
  if (targetStock < minimumStock) {
    throw new DomainError(
      400,
      "PRODUCT_STOCK_TARGET_INVALID",
      "Le stock cible doit etre superieur ou egal au seuil minimum.",
    );
  }

  const stockItemData = {
    shop_id: product.shopid,
    item_type: "product",
    product_id: productId,
    name: product.name,
    unit: data.stock_unit ?? product.stock_unit ?? "piece",
    current_stock: Number(product.stock ?? 0),
    minimum_stock: minimumStock,
    target_stock: targetStock,
    archived: Number(product.archived ?? 0),
  };

  if (product.stock_item_id) {
    await queryRows(connection, "UPDATE stock_items SET ? WHERE id = ?", [
      stockItemData,
      product.stock_item_id,
    ]);
    return;
  }

  const result = await queryRows(connection, "INSERT INTO stock_items SET ?", stockItemData);
  await queryRows(connection, "UPDATE products SET stock_item_id = ? WHERE id = ?", [
    result.insertId,
    productId,
  ]);
};

const removeConfigurationAssociations = async (connection, productId) => {
  await queryRows(connection, `
    DELETE FROM product_customization_step_choices
    WHERE product_customization_step_id IN (
      SELECT id FROM product_customization_steps WHERE product_id = ?
    )
  `, [productId]);
  await queryRows(
    connection,
    "DELETE FROM product_customization_steps WHERE product_id = ?",
    [productId],
  );
};

const writeLegacyConfiguration = async ({
  connection,
  shopId,
  productId,
  customizations,
}) => {
  for (let stepIndex = 0; stepIndex < customizations.length; stepIndex += 1) {
    const customization = customizations[stepIndex];
    const items = Array.isArray(customization.items) ? customization.items : [];
    const requestedMaximum = Number(customization.limit_choice);
    const maximumChoices = Number.isInteger(requestedMaximum) && requestedMaximum > 0
      ? requestedMaximum
      : Math.max(items.length, 1);
    const stepResult = await queryRows(connection, `
      INSERT INTO customization_steps (
        shop_id, name, description, active, created, updated
      ) VALUES (?, ?, ?, 1, NOW(), NULL)
    `, [shopId, customization.name, customization.description || null]);
    const productStepResult = await queryRows(connection, `
      INSERT INTO product_customization_steps (
        product_id, step_id, position, minimum_choices, maximum_choices,
        active, created, updated
      ) VALUES (?, ?, ?, ?, ?, 1, NOW(), NULL)
    `, [
      productId,
      stepResult.insertId,
      stepIndex,
      customization.mandatory ? 1 : 0,
      maximumChoices,
    ]);

    for (let choiceIndex = 0; choiceIndex < items.length; choiceIndex += 1) {
      const item = items[choiceIndex];
      const choiceResult = await queryRows(connection, `
        INSERT INTO customization_step_choices (
          step_id, choice_type, name, image, linked_product_id,
          default_position, active, created, updated
        ) VALUES (?, 'simple', ?, NULL, NULL, ?, 1, NOW(), NULL)
      `, [stepResult.insertId, item.name, choiceIndex]);
      await queryRows(connection, `
        INSERT INTO product_customization_step_choices (
          product_customization_step_id, step_choice_id, extra_price,
          position, active
        ) VALUES (?, ?, ?, ?, 1)
      `, [
        productStepResult.insertId,
        choiceResult.insertId,
        Number(item.price) || 0,
        choiceIndex,
      ]);
    }
  }
};

const buildProductModule = ({
  connection = pool,
  withTransaction: runInTransaction = withTransaction,
  getResolvedProductConfigurations: resolveConfigurations = getResolvedProductConfigurations,
  getProductCustomizationState: resolveCustomizationState = getProductCustomizationState,
  replaceProductConfiguration: replaceConfiguration = replaceProductConfiguration,
} = {}) => {
  // Read back effective limits, repeats and IDs in this transaction. Never trust
  // a caller's copy of the step library or publish rules before the steps exist.
  const saveRules = async (data, productId, shopId, connection) => {
    if (data.super_rules === undefined) return;
    const configurations = await resolveConfigurations({ shopId, productIds: [Number(productId)], connection });
    const steps = productConfiguration(configurations, productId);
    let rules;
    try {
      const input = decodeRules(data.super_rules);
      if (input !== null && (data.sale_unit !== "unit" || Number(data.price) !== 0)) {
        throw new Error("Une formule se vend à l’unité, sans prix de base.");
      }
      rules = input === null ? null : validateRules(input, steps);
    } catch (error) {
      throw new DomainError(400, "SUPER_RULES_INVALID", error.message);
    }
    await queryRows(connection, "UPDATE products SET super_rules = ? WHERE id = ? AND shopid = ?",
      [rules && JSON.stringify(rules), productId, shopId]);
  };

  const formatProducts = async (products, shopId) => {
    const configurations = await resolveConfigurations({
      shopId,
      productIds: products.map(({ id }) => id),
      connection,
    });
    return products.map(({ choice_formulas, ...product }) => {
      const steps = productConfiguration(configurations, product.id);
      const formulas = applicableFormulas(choice_formulas, steps);
      const state = resolveCustomizationState(steps);
      if (product.super_rules) {
        try {
          readSuperRules(product, steps);
        } catch (error) {
          if (error.code !== "SUPER_RULES_INVALID") throw error;
          state.customization_available = false;
          state.reason = error.message;
        }
      }
      return {
        ...product,
        ...(formulas.length && { choice_formulas: formulas }),
        ...(product.super_rules && { super_rules: decodeRules(product.super_rules) }),
        customization_steps: steps,
        product_customization: projectLegacyCustomizations(steps),
        customization_available: state.customization_available,
        customization_blocking: {
          product_step_id: state.product_step_id,
          reason: state.reason,
        },
        blocking_product_step_id: state.product_step_id,
        customization_unavailable_reason: state.reason,
        minimum_commandable_price: product.super_rules || formulas.length ? null : minimumCommandablePrice(
          product.price,
          steps,
          state.customization_available,
        ),
      };
    });
  };

  const mAllProduct = async (shopId) => {
    const products = await queryRows(connection, `
      SELECT products.*, category.name AS category, category.id AS categoryid,
        (SELECT rules FROM shop_customization_formulas WHERE shop_id = products.shopid) AS choice_formulas,
        category.image AS category_image,
        si.unit AS stock_unit, si.minimum_stock, si.target_stock
      FROM products
      LEFT JOIN category ON products.categoryId = category.id
      LEFT JOIN stock_items si ON si.id = products.stock_item_id
      WHERE products.shopid = ?
      ORDER BY products.sort_order ASC, products.created ASC, products.id ASC
    `, [shopId]);
    return formatProducts(products, shopId);
  };

  const mPublicClickAndCollectProducts = async (shopId) => {
    const products = await queryRows(connection, `
      SELECT products.id, products.name, products.description,
        IF(products.super_rules IS NULL, products.price, NULL) AS price,
        products.super_rules IS NOT NULL AS is_super_product,
        products.image, products.categoryId, products.stock,
        products.track_stock, products.stock_zero_behavior,
        category.name AS category, category.id AS categoryid,
        category.image AS category_image
      FROM products
      LEFT JOIN category ON products.categoryId = category.id
      WHERE products.shopid = ?
        AND products.sale_unit = 'unit'
        AND COALESCE(products.archived, 0) = 0
        AND COALESCE(products.is_hidden, 0) = 0
      ORDER BY products.sort_order ASC, products.created ASC, products.id ASC
      LIMIT 12
    `, [shopId]);
    return products.filter((product) => {
      const tracksStock = isStockTrackedProduct(product);
      const blocksAtZero = (product.stock_zero_behavior || "block") === "block";
      return !(tracksStock && blocksAtZero && Number(product.stock) <= 0);
    });
  };

  const mDetailProduct = async (id, shopId) => {
    const products = await queryRows(connection, `
      SELECT products.*, category.name AS category, category.id AS categoryid,
        (SELECT rules FROM shop_customization_formulas WHERE shop_id = products.shopid) AS choice_formulas,
        category.image AS category_image,
        si.unit AS stock_unit, si.minimum_stock, si.target_stock
      FROM products
      LEFT JOIN category ON products.categoryId = category.id
      LEFT JOIN stock_items si ON si.id = products.stock_item_id
      WHERE products.id = ?${shopId == null ? "" : " AND products.shopid = ?"}
    `, shopId == null ? [id] : [id, shopId]);
    if (products.length === 0) return [];
    return formatProducts(products, products[0].shopid);
  };

  const mAddProduct = (data) => runInTransaction(async (transactionConnection) => {
    const productData = { ...data };
    delete productData.super_rules;
    delete productData.customization_config;
    delete productData.product_customization;
    delete productData.stock_unit;
    delete productData.minimum_stock;
    delete productData.target_stock;
    const result = await queryRows(
      transactionConnection,
      "INSERT INTO products SET ?",
      productData,
    );
    await upsertProductStockItem(transactionConnection, result.insertId, data);
    if (Object.prototype.hasOwnProperty.call(data, "customization_config")) {
      await replaceConfiguration({
        shopId: data.shopid,
        productId: result.insertId,
        steps: data.customization_config,
        connection: transactionConnection,
      });
    } else if (Object.prototype.hasOwnProperty.call(data, "product_customization")) {
      await writeLegacyConfiguration({
        connection: transactionConnection,
        shopId: data.shopid,
        productId: result.insertId,
        customizations: data.product_customization || [],
      });
    }
    await saveRules(data, result.insertId, data.shopid, transactionConnection);
    return result;
  });

  const mDuplicateProduct = ({ shopId, productId, copyImage }) => runInTransaction(async (connection) => {
    const [source] = await queryRows(connection, `
      SELECT p.name, p.description, p.categoryid, p.price, p.image, p.track_stock, p.sale_unit,
        p.stock_zero_behavior, p.vat_rate, p.vat_rate_dine_in, p.vat_rate_takeaway,
        p.customization_order_mode, p.super_rules,
        si.unit AS stock_unit, COALESCE(si.minimum_stock, 1) AS minimum_stock,
        COALESCE(si.target_stock, p.stock) AS target_stock
      FROM products p LEFT JOIN stock_items si ON si.id = p.stock_item_id
      WHERE p.id = ? AND p.shopid = ? FOR UPDATE
    `, [productId, shopId]);
    if (!source) throw new DomainError(404, "PRODUCT_NOT_FOUND", "Produit introuvable.");
    const [{ next_position }] = await queryRows(connection, `
      SELECT COALESCE(MAX(sort_order), 0) + 10 AS next_position
      FROM products WHERE shopid = ? AND archived = 0
    `, [shopId]);
    const { stock_unit, minimum_stock, target_stock, ...product } = source;
    const result = await queryRows(connection, "INSERT INTO products SET ?, created = NOW()", {
      ...product,
      ...(product.super_rules && { super_rules: JSON.stringify(decodeRules(product.super_rules)) }),
      name: copyName(product.name),
      image: copyImage(product.image) || "",
      stock: 0,
      is_hidden: 1,
      shopid: shopId,
      sort_order: next_position,
    });
    await upsertProductStockItem(connection, result.insertId, {
      stock_unit,
      minimum_stock,
      target_stock: Math.max(Number(target_stock), Number(minimum_stock)),
    });
    const steps = await queryRows(connection, `
      SELECT id, step_id, position, minimum_choices, maximum_choices, active
      FROM product_customization_steps WHERE product_id = ?
      ORDER BY position, id FOR UPDATE
    `, [productId]);
    if (source.sale_unit === "kg" && steps.length) throw customizationError(productId);
    for (const step of steps) {
      const copy = await queryRows(connection, `
        INSERT INTO product_customization_steps (
          product_id, step_id, position, minimum_choices, maximum_choices, active, created, updated
        ) VALUES (?, ?, ?, ?, ?, ?, NOW(), NULL)
      `, [result.insertId, step.step_id, step.position, step.minimum_choices, step.maximum_choices, step.active]);
      await queryRows(connection, `
        INSERT INTO product_customization_step_choices (
          product_customization_step_id, step_choice_id, extra_price, position, active
        )
        SELECT ?, step_choice_id, extra_price, position, active
        FROM product_customization_step_choices WHERE product_customization_step_id = ?
      `, [copy.insertId, step.id]);
    }
    return result;
  });

  const mUpdateProduct = (data, id, shopId) => runInTransaction(async (transactionConnection) => {
    const productData = { ...data };
    delete productData.super_rules;
    delete productData.super_order;
    delete productData.shopid;
    delete productData.id;
    delete productData.customization_order_mode;
    delete productData.customization_config;
    delete productData.product_customization;
    delete productData.stock_unit;
    delete productData.minimum_stock;
    delete productData.target_stock;
    const result = await queryRows(
      transactionConnection,
      `UPDATE products SET ? WHERE id = ?${shopId == null ? "" : " AND shopid = ?"}`,
      shopId == null ? [productData, id] : [productData, id, shopId],
    );
    if (shopId != null && !result.affectedRows) throw new DomainError(404, "PRODUCT_NOT_FOUND", "Produit introuvable.");
    await upsertProductStockItem(transactionConnection, id, data);
    if (Object.prototype.hasOwnProperty.call(data, "customization_config") || data.super_order) {
      const products = await queryRows(
        transactionConnection,
        "SELECT shopid FROM products WHERE id = ?",
        [id],
      );
      if (products.length > 0) {
        await replaceConfiguration({
          shopId: products[0].shopid,
          productId: id,
          steps: data.customization_config,
          ...(data.super_order && { order: data.super_order }),
          connection: transactionConnection,
        });
      }
    } else if (Object.prototype.hasOwnProperty.call(data, "product_customization")) {
      const products = await queryRows(
        transactionConnection,
        "SELECT shopid FROM products WHERE id = ?",
        [id],
      );
      if (products.length > 0) {
        await removeConfigurationAssociations(transactionConnection, id);
        await writeLegacyConfiguration({
          connection: transactionConnection,
          shopId: products[0].shopid,
          productId: id,
          customizations: data.product_customization || [],
        });
      }
    }
    await saveRules(data, id, shopId, transactionConnection);
    return result;
  });

  const mReplaceProductCustomizationConfig = (configuration) => (
    replaceConfiguration(configuration)
  );

  const mDeleteProduct = (id) => runInTransaction(async (transactionConnection) => {
    await removeConfigurationAssociations(transactionConnection, id);
    return queryRows(transactionConnection, "DELETE FROM products WHERE id = ?", [id]);
  });

  const mUsedProduct = async (id) => queryRows(
    connection,
    "SELECT COUNT(*) AS cnt FROM archivesdetail WHERE productid = ?",
    [id],
  );

  const mArchiveProduct = async (id) => queryRows(
    connection,
    "UPDATE products SET archived = 1 WHERE id = ?",
    [id],
  );

  const mReorderProducts = (shopId, ids) => runInTransaction(async (transactionConnection) => {
    const orderedIds = normalizeOrderedIds(ids);
    const products = await queryRows(
      transactionConnection,
      "SELECT id FROM products WHERE shopid = ? AND id IN (?)",
      [shopId, orderedIds],
    );
    if (products.length !== orderedIds.length) throw new Error("Invalid product order");

    for (let index = 0; index < orderedIds.length; index += 1) {
      await queryRows(
        transactionConnection,
        "UPDATE products SET sort_order = ?, updated = NOW() WHERE id = ? AND shopid = ?",
        [(index + 1) * 10, orderedIds[index], shopId],
      );
    }
    return { affectedRows: orderedIds.length };
  });

  return {
    mAddProduct,
    mAllProduct,
    mArchiveProduct,
    mDeleteProduct,
    mDetailProduct,
    mDuplicateProduct,
    mReplaceProductCustomizationConfig,
    mPublicClickAndCollectProducts,
    mReorderProducts,
    mUpdateProduct,
    mUsedProduct,
  };
};

module.exports = {
  ...buildProductModule(),
  buildProductModule,
  minimumCommandablePrice,
  projectLegacyCustomizations,
};
