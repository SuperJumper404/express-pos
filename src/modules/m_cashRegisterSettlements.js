const pool = require("../config/dbPool");
const { createTransactionRunner } = require("../helpers/withTransaction");
const { orderedCustomizationSnapshots, selectionLineageFields } = require("../helpers/customizationSnapshots");
const {
  CASH_REGISTER_DUE_AND_ARCHIVABLE_SQL,
  isCashRegisterOrderDueAndArchivable,
} = require("../helpers/cashRegisterPayment");

const queryResult = async (connection, sql, params = []) => {
  const [result] = await connection.query(sql, params);
  return result;
};

const first = (rows) => rows[0] || null;
const decimal = (cents) => Number((cents / 100).toFixed(2));
const cents = (value) => Math.round(Number(value || 0) * 100);
const hasVatRate = (value) => value != null && String(value).trim() !== "";

const buildVatBreakdown = (details) => {
  const totals = new Map();
  for (const detail of details) {
    const numericRate = hasVatRate(detail.vat_rate) ? Number(detail.vat_rate) : NaN;
    const vatRate = Number.isFinite(numericRate) ? numericRate.toFixed(2) : "Non renseignee";
    const current = totals.get(vatRate) || {
      vatRate,
      totalHtCents: 0,
      totalVatCents: 0,
      totalTtcCents: 0,
    };
    current.totalHtCents += cents(detail.total_ht);
    current.totalVatCents += cents(detail.total_vat);
    current.totalTtcCents += cents(detail.total);
    totals.set(vatRate, current);
  }
  return [...totals.values()].map((row) => ({
    vatRate: row.vatRate,
    totalHt: decimal(row.totalHtCents),
    totalVat: decimal(row.totalVatCents),
    totalTtc: decimal(row.totalTtcCents),
  }));
};

const buildCashRegisterSettlementModule = ({ connection = pool } = {}) => {
  const query = (sql, params) => queryResult(connection, sql, params);

  const findByIdempotencyKey = async ({ shopId, idempotencyKey }) => first(await query(
    `SELECT * FROM cash_register_settlements
     WHERE shopid = ? AND idempotency_key = ?
     LIMIT 1`,
    [shopId, idempotencyKey],
  ));

  const getSettlementReceipt = async ({ shopId, settlementId }) => {
    const settlement = first(await query(
      `SELECT * FROM cash_register_settlements
       WHERE shopid = ? AND id = ?
       LIMIT 1`,
      [shopId, settlementId],
    ));
    if (!settlement) return null;

    const archivedOrders = await query(
      `SELECT * FROM archives
       WHERE shopid = ? AND cash_register_settlement_id = ?
       ORDER BY id`,
      [shopId, settlementId],
    );
    const archiveIds = archivedOrders.map((order) => order.id);
    const details = archiveIds.length ? await query(
      `SELECT archivesdetail.*,
              archivesdetail.id AS archiveDetailsId,
              archivesdetail.orderid AS orderId,
              products.name AS name
       FROM archivesdetail
       LEFT JOIN products ON products.id = archivesdetail.productid
       WHERE archivesdetail.orderid IN (?)
       ORDER BY archivesdetail.orderid, archivesdetail.id`,
      [archiveIds],
    ) : [];
    const detailIds = details.map((detail) => detail.archiveDetailsId);
    const snapshots = detailIds.length ? await query(
      `SELECT * FROM archivesdetail_customization_snapshots
       WHERE archivesdetail_id IN (?)
       ORDER BY archivesdetail_id, step_position, choice_position, id`,
      [detailIds],
    ) : [];
    const snapshotsByDetail = new Map();
    const orderedSnapshots = orderedCustomizationSnapshots([...snapshots].sort((left, right) => (
      Number(left.archivesdetail_id) - Number(right.archivesdetail_id)
      || Number(left.step_position) - Number(right.step_position)
      || Number(left.choice_position) - Number(right.choice_position)
      || Number(left.id) - Number(right.id)
    )));
    for (const snapshot of orderedSnapshots) {
      const customizations = snapshotsByDetail.get(snapshot.archivesdetail_id) || [];
      customizations.push({
        product_customization_step_id: snapshot.product_customization_step_id,
        step_name: snapshot.step_name,
        step_position: snapshot.step_position,
        name: snapshot.choice_name,
        choice_position: snapshot.choice_position,
        price: Number(snapshot.unit_extra_price),
        ...selectionLineageFields(snapshot),
      });
      snapshotsByDetail.set(snapshot.archivesdetail_id, customizations);
    }
    const detailsByOrder = new Map();
    for (const detail of details) {
      const orderDetails = detailsByOrder.get(detail.orderId) || [];
      orderDetails.push({
        ...detail,
        customizationList: snapshotsByDetail.get(detail.archiveDetailsId) || [],
      });
      detailsByOrder.set(detail.orderId, orderDetails);
    }

    return {
      ...settlement,
      archivedOrders: archivedOrders.map((order) => ({
        ...order,
        details: detailsByOrder.get(order.id) || [],
      })),
      vatBreakdown: buildVatBreakdown(details),
    };
  };

  return {
    connection,
    withTransaction: (work) => createTransactionRunner(connection)(
      (transactionConnection) => work(buildCashRegisterSettlementModule({
        connection: transactionConnection,
      })),
    ),
    lockShop: async ({ shopId }) => first(await query(
      "SELECT id FROM shop WHERE id = ? FOR UPDATE",
      [shopId],
    )),
    lockOrders: ({ shopId, orderIds }) => query(
      `SELECT orders.*, service_points.name AS service_point_name,
              service_points.type AS service_point_type,
              stock_reservations.stock_reservation_status
       FROM orders
       LEFT JOIN service_points ON service_points.id = orders.service_point_id
         AND service_points.shopid = orders.shopid
       LEFT JOIN (
         SELECT order_id, MAX(status) AS stock_reservation_status
         FROM order_stock_reservations
         GROUP BY order_id
       ) stock_reservations ON stock_reservations.order_id = orders.id
       WHERE orders.shopid = ? AND orders.id IN (?)
       ORDER BY orders.id FOR UPDATE`,
      [shopId, orderIds],
    ),
    listOrdersForSettlement: ({ shopId, orderIds }) => query(
      `SELECT orders.*, service_points.name AS service_point_name,
              service_points.type AS service_point_type,
              stock_reservations.stock_reservation_status
       FROM orders
       LEFT JOIN service_points ON service_points.id = orders.service_point_id
         AND service_points.shopid = orders.shopid
       LEFT JOIN (
         SELECT order_id, MAX(status) AS stock_reservation_status
         FROM order_stock_reservations
         GROUP BY order_id
       ) stock_reservations ON stock_reservations.order_id = orders.id
       WHERE orders.shopid = ? AND orders.id IN (?)
       ORDER BY orders.id`,
      [shopId, orderIds],
    ),
    lockActiveTerminalAllocations: ({ shopId, orderIds }) => query(
      `SELECT allocations.*, payments.status
       FROM stripe_terminal_payment_orders AS allocations
       JOIN stripe_terminal_payments AS payments
         ON payments.id = allocations.terminal_payment_id
        AND payments.shopid = allocations.shopid
       WHERE allocations.shopid = ?
         AND allocations.order_id IN (?)
         AND payments.status IN ('creating', 'processing')
       ORDER BY allocations.order_id, allocations.terminal_payment_id
       FOR UPDATE`,
      [shopId, orderIds],
    ),
    listEligibleTableOrders: async ({ shopId, servicePointId, customerId, forUpdate = true }) => {
      const tableClause = servicePointId == null
        ? "orders.service_point_id IS NULL AND orders.customerID = ?"
        : "orders.service_point_id = ?";
      const rows = await query(
        `SELECT orders.*, service_points.name AS service_point_name,
                service_points.type AS service_point_type,
                stock_reservations.stock_reservation_status
         FROM orders
         LEFT JOIN service_points ON service_points.id = orders.service_point_id
           AND service_points.shopid = orders.shopid
         LEFT JOIN (
           SELECT order_id, MAX(status) AS stock_reservation_status
           FROM order_stock_reservations
           GROUP BY order_id
         ) stock_reservations ON stock_reservations.order_id = orders.id
         WHERE orders.shopid = ? AND ${tableClause}
           AND orders.delivery_id IS NULL AND COALESCE(orders.fulfillment_type, '') <> 'delivery'
           AND orders.status = 3 AND ${CASH_REGISTER_DUE_AND_ARCHIVABLE_SQL}
         ORDER BY orders.id${forUpdate ? ' FOR UPDATE' : ''}`,
        [shopId, servicePointId == null ? customerId : servicePointId],
      );
      return rows.filter(order => order.delivery_id == null && order.fulfillment_type !== 'delivery'
        && isCashRegisterOrderDueAndArchivable(order));
    },
    findByIdempotencyKey,
    insertSettlement: async (data) => {
      const result = await query(
        `INSERT INTO cash_register_settlements
           (shopid, service_point_id, table_reference, payment_method,
            subtotal_before_discount, discount_type, discount_value,
            discount_amount, total_amount, stripe_terminal_payment_id,
            idempotency_key, request_fingerprint, created_by_user_id, payment_parts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.shopid,
          data.service_point_id,
          data.table_reference,
          data.payment_method,
          data.subtotal_before_discount,
          data.discount_type,
          data.discount_value,
          data.discount_amount,
          data.total_amount,
          data.stripe_terminal_payment_id,
          data.idempotency_key,
          data.request_fingerprint,
          data.created_by_user_id,
          data.payment_parts || null,
        ],
      );
      return first(await query(
        "SELECT * FROM cash_register_settlements WHERE shopid = ? AND id = ? LIMIT 1",
        [data.shopid, result.insertId],
      ));
    },
    findTerminalPayment: async ({ shopId, paymentId }) => first(await query(
      `SELECT * FROM stripe_terminal_payments
       WHERE shopid = ? AND id = ?
       LIMIT 1 FOR UPDATE`,
      [shopId, paymentId],
    )),
    listTerminalAllocations: ({ shopId, paymentId }) => query(
      `SELECT * FROM stripe_terminal_payment_orders
       WHERE shopid = ? AND terminal_payment_id = ?
       ORDER BY order_id FOR UPDATE`,
      [shopId, paymentId],
    ),
    getSettlementReceipt,
  };
};

module.exports = { buildCashRegisterSettlementModule };
