const conn = require("../config/db");
const DomainError = require("../helpers/domainError");
const { withTransaction } = require("../helpers/withTransaction");

const MAX_MOVE_SIZE = 1000;
const isValidId = (id) => Number.isSafeInteger(id) && id > 0;

const normalizeOrderedIds = (ids) => {
  if (!Array.isArray(ids)) throw new Error("Invalid category order");
  const normalized = ids.map((id) => Number(id));
  const unique = new Set(normalized);
  if (
    normalized.length === 0
    || unique.size !== normalized.length
    || normalized.some((id) => !Number.isInteger(id) || id <= 0)
  ) {
    throw new Error("Invalid category order");
  }
  return normalized;
};

const query = (connection, sql, values) =>
  new Promise((resolve, reject) => {
    connection.query(sql, values, (err, result) => {
      if (!err) resolve(result);
      else reject(new Error(err));
    });
  });

const buildCategoryModule = ({
  connection = conn,
  withTransaction: runInTransaction = withTransaction,
} = {}) => ({
  mAddCategory: (data) => {
    return query(connection, "INSERT INTO category SET ?", data);
  },
  mAllCategory: (shopid) => {
    let sql = "SELECT * FROM category ORDER BY sort_order ASC, created ASC, id ASC";
    let values = [];
    if (shopid) {
      sql = "SELECT * FROM category WHERE shopid = ? ORDER BY sort_order ASC, created ASC, id ASC";
      values = [shopid];
    }
    return query(connection, sql, values);
  },
  mCategoryProducts: (shopid) => query(connection, `
    SELECT id, name, categoryid AS categoryId
    FROM products WHERE shopid = ? AND archived = 0
    ORDER BY sort_order, created, id
  `, [shopid]),
  mMoveCategoryProducts: async (shopid, body) => {
    const { sourceCategoryId, destinationCategoryId, productIds } = body || {};
    if (!isValidId(sourceCategoryId) || !isValidId(destinationCategoryId)
      || sourceCategoryId === destinationCategoryId) {
      throw new DomainError(422, "INVALID_CATEGORIES", "Choisissez deux catégories différentes.");
    }
    if (!Array.isArray(productIds) || !productIds.length || productIds.length > MAX_MOVE_SIZE
      || !productIds.every(isValidId) || new Set(productIds).size !== productIds.length) {
      throw new DomainError(422, "INVALID_PRODUCTS", `Sélectionnez entre 1 et ${MAX_MOVE_SIZE} produits distincts.`);
    }

    return runInTransaction(async (tx) => {
      const [categories] = await tx.query(`
        SELECT id FROM category WHERE shopid = ? AND id IN (?) ORDER BY id FOR UPDATE
      `, [shopid, [sourceCategoryId, destinationCategoryId]]);
      if (categories.length !== 2) {
        throw new DomainError(409, "CATEGORY_UNAVAILABLE", "Une catégorie est introuvable. Actualisez la liste.");
      }

      // The update locks matching rows. Throwing on a short count rolls back the full batch.
      const [result] = await tx.query(`
        UPDATE products SET categoryid = ?, updated = NOW()
        WHERE shopid = ? AND categoryid = ? AND archived = 0 AND id IN (?)
      `, [destinationCategoryId, shopid, sourceCategoryId, productIds]);
      if (result.affectedRows !== productIds.length) {
        throw new DomainError(409, "PRODUCT_SELECTION_STALE", "La sélection a changé. Aucun produit déplacé. Actualisez la liste.");
      }
      return { moved: result.affectedRows };
    });
  },
  mTotalCategory: () => {
    return query(connection, "SELECT COUNT (*) as total FROM category");
  },
  mDetailCategory: (id) => {
    return query(connection, "SELECT * FROM category WHERE id = ?", [id]);
  },
  mUpdateCategory: (data, id) => {
    return query(connection, "UPDATE category SET ? WHERE id = ?", [data, id]);
  },
  mReorderCategories: async (shopid, ids) => {
    const orderedIds = normalizeOrderedIds(ids);
    const categories = await query(
      connection,
      "SELECT id FROM category WHERE shopid = ? AND id IN (?)",
      [shopid, orderedIds],
    );
    if (categories.length !== orderedIds.length) throw new Error("Invalid category order");

    for (let index = 0; index < orderedIds.length; index += 1) {
      await query(
        connection,
        "UPDATE category SET sort_order = ?, updated = NOW() WHERE id = ? AND shopid = ?",
        [(index + 1) * 10, orderedIds[index], shopid],
      );
    }
    return { affectedRows: orderedIds.length };
  },
  mDeleteCategory: (id) => {
    return query(connection, "DELETE FROM category WHERE id = ?", [id]);
  },
});

module.exports = {
  ...buildCategoryModule(),
  buildCategoryModule,
};
