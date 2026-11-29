const { query } = require("../config/db");
const { hasColumn, hasTable } = require("../utils/schemaSupport");
const paginationUtils = require("../utils/pagination");
const getPagePagination =
  paginationUtils.getPagePagination ||
  ((query = {}, { defaultPageSize = 50, maxPageSize = 200 } = {}) => {
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    const pageSize = Math.min(
      maxPageSize,
      Math.max(
        1,
        Number.parseInt(query.per_page ?? query.page_size, 10) ||
          defaultPageSize
      )
    );
    return {
      enabled:
        query.page !== undefined ||
        query.per_page !== undefined ||
        query.page_size !== undefined,
      page,
      pageSize,
      offset: (page - 1) * pageSize,
    };
  });
const getPaginationMeta =
  paginationUtils.getPaginationMeta ||
  (({ page, pageSize }, total) => ({
    page,
    per_page: pageSize,
    total: Number(total || 0),
    total_pages: Math.max(1, Math.ceil(Number(total || 0) / pageSize)),
  }));

const ACTIVE_ORDER_STATUSES = ["PENDING", "CONFIRMED", "PACKED"];

const activeStatusPlaceholders = ACTIVE_ORDER_STATUSES.map(() => "?").join(",");

const numeric = (value) => Number(value || 0);

const emptyUserWorkflowSummary = () => ({
  active_users: 0,
  confirmed_orders: 0,
  packed_orders: 0,
  delivered_orders: 0,
  confirmed_quantity: 0,
  packed_quantity: 0,
  delivered_quantity: 0,
});

const mapNumeric = (rows, fields) =>
  rows.map((row) =>
    fields.reduce(
      (acc, field) => ({
        ...acc,
        [field]: numeric(row[field]),
      }),
      { ...row }
    )
  );

const run = async (sql, params = []) => {
  const result = await query(sql, params);
  return result.rows || result;
};

const productLabel = (row) =>
  [row.article_code || row.name, row.color, row.size].filter(Boolean).join(" / ");

const getActiveReservationExpression = async (itemAlias = "oi") =>
  (await hasColumn(
    "order_item_warehouse_allocations",
    "allocation_status"
  ))
    ? `GREATEST(
         0,
         ${itemAlias}.qty_ordered - COALESCE((
           SELECT SUM(delivered_allocation.quantity)
           FROM order_item_warehouse_allocations delivered_allocation
           WHERE delivered_allocation.order_item_id = ${itemAlias}.id
             AND delivered_allocation.allocation_status IN ('DEDUCTED', 'OUT_OF_STOCK')
         ), 0)
       )`
    : `${itemAlias}.qty_ordered`;

const getSupport = async (req, res, next) => {
  try {
    const activeReservationExpression =
      await getActiveReservationExpression("oi");
    const [productSignals, materialRisks] = await Promise.all([
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                fg.quantity AS current_stock,
                fg.min_quantity,
                COALESCE(active_orders.reserved_quantity, 0) AS reserved_quantity,
                COALESCE(order_30.ordered_last_30_days, 0) AS ordered_last_30_days,
                COALESCE(order_90.ordered_last_90_days, 0) AS ordered_last_90_days,
                COALESCE(produced_30.produced_last_30_days, 0) AS produced_last_30_days,
                last_order.last_order_at
         FROM finished_goods fg
         LEFT JOIN (
           SELECT oi.finished_good_id, SUM(${activeReservationExpression}) AS reserved_quantity
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status IN (${activeStatusPlaceholders})
           GROUP BY oi.finished_good_id
         ) active_orders ON active_orders.finished_good_id = fg.id
         LEFT JOIN (
           SELECT oi.finished_good_id, SUM(oi.qty_ordered) AS ordered_last_30_days
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
             AND o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY)
           GROUP BY oi.finished_good_id
         ) order_30 ON order_30.finished_good_id = fg.id
         LEFT JOIN (
           SELECT oi.finished_good_id, SUM(oi.qty_ordered) AS ordered_last_90_days
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
             AND o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 90 DAY)
           GROUP BY oi.finished_good_id
         ) order_90 ON order_90.finished_good_id = fg.id
         LEFT JOIN (
           SELECT finished_good_id, SUM(qty_produced) AS produced_last_30_days
           FROM production
           WHERE created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY)
           GROUP BY finished_good_id
         ) produced_30 ON produced_30.finished_good_id = fg.id
         LEFT JOIN (
           SELECT oi.finished_good_id, MAX(o.created_at) AS last_order_at
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
           GROUP BY oi.finished_good_id
         ) last_order ON last_order.finished_good_id = fg.id
         ORDER BY fg.article_code, fg.color, fg.size`,
        ACTIVE_ORDER_STATUSES
      ),
      run(
        `SELECT id, name, article_code, category, color, unit, quantity, min_quantity
         FROM raw_materials
         WHERE quantity <= min_quantity
         ORDER BY quantity ASC, name ASC
         LIMIT 20`
      ),
    ]);

    const signals = mapNumeric(productSignals, [
      "current_stock",
      "min_quantity",
      "reserved_quantity",
      "ordered_last_30_days",
      "ordered_last_90_days",
      "produced_last_30_days",
    ]);

    const makeRecommendations = signals
      .map((row) => {
        const activeShortage = Math.max(row.reserved_quantity - row.current_stock, 0);
        const recentShortage = Math.max(row.ordered_last_30_days - row.current_stock, 0);
        const safetyShortage = row.current_stock <= row.min_quantity ? row.min_quantity - row.current_stock : 0;
        const suggested_quantity = Math.ceil(Math.max(activeShortage, recentShortage, safetyShortage));
        const priority_score =
          activeShortage * 3 +
          recentShortage * 2 +
          Math.max(row.ordered_last_90_days - row.current_stock, 0) +
          (row.current_stock <= row.min_quantity ? 25 : 0);

        const reasons = [];
        if (activeShortage > 0) reasons.push("active orders are above current stock");
        if (recentShortage > 0) reasons.push("last 30 days demand is above stock");
        if (row.current_stock <= row.min_quantity) reasons.push("stock is at or below minimum");

        return {
          ...row,
          product_name: productLabel(row),
          suggested_quantity,
          priority_score,
          reason: reasons.join(", "),
        };
      })
      .filter((row) => row.suggested_quantity > 0)
      .sort((a, b) => b.priority_score - a.priority_score)
      .slice(0, 20);

    const holdRecommendations = signals
      .map((row) => {
        const monthsOfStock = row.ordered_last_90_days > 0
          ? row.current_stock / Math.max(row.ordered_last_90_days / 3, 1)
          : row.current_stock;
        const priority_score =
          (row.ordered_last_90_days === 0 ? 100 : 0) +
          Math.max(row.current_stock - row.ordered_last_90_days, 0) +
          Math.max(monthsOfStock - 3, 0);

        const reasons = [];
        if (row.ordered_last_90_days === 0 && row.current_stock > 0) reasons.push("no orders in the last 90 days");
        if (row.current_stock > row.ordered_last_90_days && row.ordered_last_90_days > 0) {
          reasons.push("stock is higher than recent 90 day demand");
        }
        if (row.produced_last_30_days > 0 && row.ordered_last_30_days === 0) {
          reasons.push("recently produced with no 30 day sales");
        }

        return {
          ...row,
          product_name: productLabel(row),
          months_of_stock: Number(monthsOfStock.toFixed(1)),
          priority_score,
          reason: reasons.join(", "),
        };
      })
      .filter((row) => row.current_stock > 0 && row.reason)
      .sort((a, b) => b.priority_score - a.priority_score)
      .slice(0, 20);

    const urgentCount = makeRecommendations.filter((row) => row.reserved_quantity > row.current_stock).length;

    return res.json({
      success: true,
      data: {
        summary: {
          make_now_count: makeRecommendations.length,
          hold_count: holdRecommendations.length,
          raw_material_risk_count: materialRisks.length,
          urgent_order_shortage_count: urgentCount,
        },
        make_recommendations: makeRecommendations,
        hold_recommendations: holdRecommendations,
        raw_material_risks: mapNumeric(materialRisks, ["quantity", "min_quantity"]),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getDashboard = async (req, res, next) => {
  try {
    const activeReservationExpression =
      await getActiveReservationExpression("oi");
    const supportsFinishedGoodsSoftDelete = await hasColumn(
      "finished_goods",
      "is_deleted"
    );
    const activeFinishedGoodsWhere = supportsFinishedGoodsSoftDelete
      ? " WHERE is_deleted = 0"
      : "";
    const [
      rawMaterialTotal,
      finishedGoodsTotal,
      productionThisMonth,
      ordersThisMonth,
      reservedStock,
      lowStockRawMaterials,
      topSellingProducts,
      topDealers,
      countryVisibilitySummary,
      countryShownProducts,
      countryOnHoldProducts,
    ] = await Promise.all([
      run("SELECT COALESCE(SUM(quantity), 0) AS total_quantity FROM raw_materials"),
      run(
        `SELECT COALESCE(SUM(quantity), 0) AS total_quantity
         FROM finished_goods${activeFinishedGoodsWhere}`
      ),
      run(
        `SELECT COALESCE(SUM(qty_produced), 0) AS total_quantity
         FROM production
         WHERE created_at >= DATE_FORMAT(CURRENT_DATE(), '%Y-%m-01')`
      ),
      run(
        `SELECT COUNT(*) AS total_orders
         FROM orders
         WHERE created_at >= DATE_FORMAT(CURRENT_DATE(), '%Y-%m-01')
           AND status <> 'BOOKED'`
      ),
      run(
        `SELECT COALESCE(SUM(${activeReservationExpression}), 0) AS total_quantity
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.status IN (${activeStatusPlaceholders})`,
        ACTIVE_ORDER_STATUSES
      ),
      run(
        `SELECT id, name, article_code, category, color, unit, quantity, min_quantity
         FROM raw_materials
         WHERE quantity <= min_quantity
         ORDER BY quantity ASC, name ASC
         LIMIT 10`
      ),
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity,
                COUNT(DISTINCT oi.order_id) AS order_count
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN finished_goods fg ON fg.id = oi.finished_good_id
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit
         ORDER BY total_quantity DESC
         LIMIT 10`
      ),
      run(
        `SELECT COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                u.email AS dealer_email,
                COUNT(DISTINCT o.customer_name) AS customer_count,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN users u ON u.id = o.created_by
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY o.created_by, u.name, u.email
         ORDER BY total_quantity DESC
         LIMIT 10`
      ),
      run(
        `SELECT pc.country_code,
                pc.country_label,
                COUNT(*) AS total_product_count,
                COALESCE(SUM(pc.is_shown), 0) AS shown_product_count,
                COALESCE(SUM(CASE WHEN pc.is_shown = 0 THEN 1 ELSE 0 END), 0) AS on_hold_product_count,
                COALESCE(SUM(CASE WHEN pc.is_shown = 1 THEN pc.quantity ELSE 0 END), 0) AS shown_quantity,
                COALESCE(SUM(CASE WHEN pc.is_shown = 0 THEN pc.quantity ELSE 0 END), 0) AS on_hold_quantity
         FROM (
           SELECT COALESCE(u.country_code, 'NP') AS country_code,
                  CASE COALESCE(u.country_code, 'NP')
                    WHEN 'IN' THEN 'India'
                    WHEN 'NP' THEN 'Nepal'
                    ELSE COALESCE(u.country_code, 'NP')
                  END AS country_label,
                  fg.id,
                  fg.quantity,
                  MAX(CASE WHEN fg.is_visible = 1 AND upp.can_view = 1 THEN 1 ELSE 0 END) AS is_shown
           FROM users u
           JOIN finished_goods fg ON fg.is_deleted = 0
           LEFT JOIN user_product_permissions upp
             ON upp.user_id = u.id
            AND upp.finished_good_id = fg.id
           WHERE u.role IN ('USER', 'MEMBER', 'ELDER')
           GROUP BY COALESCE(u.country_code, 'NP'),
                    CASE COALESCE(u.country_code, 'NP')
                      WHEN 'IN' THEN 'India'
                      WHEN 'NP' THEN 'Nepal'
                      ELSE COALESCE(u.country_code, 'NP')
                    END,
                    fg.id, fg.quantity
         ) pc
         GROUP BY pc.country_code, pc.country_label
         ORDER BY pc.country_label`
      ),
      run(
        `SELECT pc.*
         FROM (
           SELECT COALESCE(u.country_code, 'NP') AS country_code,
                  CASE COALESCE(u.country_code, 'NP')
                    WHEN 'IN' THEN 'India'
                    WHEN 'NP' THEN 'Nepal'
                    ELSE COALESCE(u.country_code, 'NP')
                  END AS country_label,
                  fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                  fg.quantity, fg.min_quantity,
                  COUNT(DISTINCT u.id) AS country_user_count,
                  COUNT(DISTINCT CASE WHEN fg.is_visible = 1 AND upp.can_view = 1 THEN u.id END) AS visible_user_count,
                  MAX(CASE WHEN fg.is_visible = 1 AND upp.can_view = 1 THEN 1 ELSE 0 END) AS is_shown
           FROM users u
           JOIN finished_goods fg ON fg.is_deleted = 0
           LEFT JOIN user_product_permissions upp
             ON upp.user_id = u.id
            AND upp.finished_good_id = fg.id
           WHERE u.role IN ('USER', 'MEMBER', 'ELDER')
           GROUP BY COALESCE(u.country_code, 'NP'),
                    CASE COALESCE(u.country_code, 'NP')
                      WHEN 'IN' THEN 'India'
                      WHEN 'NP' THEN 'Nepal'
                      ELSE COALESCE(u.country_code, 'NP')
                    END,
                    fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit, fg.quantity, fg.min_quantity
         ) pc
         WHERE pc.is_shown = 1
         ORDER BY pc.country_label, pc.quantity DESC, pc.article_code, pc.color, pc.id`
      ),
      run(
        `SELECT pc.*
         FROM (
           SELECT COALESCE(u.country_code, 'NP') AS country_code,
                  CASE COALESCE(u.country_code, 'NP')
                    WHEN 'IN' THEN 'India'
                    WHEN 'NP' THEN 'Nepal'
                    ELSE COALESCE(u.country_code, 'NP')
                  END AS country_label,
                  fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                  fg.quantity, fg.min_quantity,
                  COUNT(DISTINCT u.id) AS country_user_count,
                  COUNT(DISTINCT CASE WHEN fg.is_visible = 1 AND upp.can_view = 1 THEN u.id END) AS visible_user_count,
                  MAX(CASE WHEN fg.is_visible = 1 AND upp.can_view = 1 THEN 1 ELSE 0 END) AS is_shown
           FROM users u
           JOIN finished_goods fg ON fg.is_deleted = 0
           LEFT JOIN user_product_permissions upp
             ON upp.user_id = u.id
            AND upp.finished_good_id = fg.id
           WHERE u.role IN ('USER', 'MEMBER', 'ELDER')
           GROUP BY COALESCE(u.country_code, 'NP'),
                    CASE COALESCE(u.country_code, 'NP')
                      WHEN 'IN' THEN 'India'
                      WHEN 'NP' THEN 'Nepal'
                      ELSE COALESCE(u.country_code, 'NP')
                    END,
                    fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit, fg.quantity, fg.min_quantity
         ) pc
         WHERE pc.is_shown = 0
         ORDER BY pc.country_label, pc.quantity DESC, pc.article_code, pc.color, pc.id`
      ),
    ]);
    return res.json({
      success: true,
      data: {
        totals: {
          raw_material_quantity: numeric(rawMaterialTotal[0]?.total_quantity),
          finished_goods_quantity: numeric(finishedGoodsTotal[0]?.total_quantity),
          production_this_month: numeric(productionThisMonth[0]?.total_quantity),
          orders_this_month: numeric(ordersThisMonth[0]?.total_orders),
          reserved_stock: numeric(reservedStock[0]?.total_quantity),
        },
        low_stock_raw_materials: mapNumeric(lowStockRawMaterials, ["quantity", "min_quantity"]),
        top_selling_products: mapNumeric(topSellingProducts, ["total_quantity", "order_count"]),
        top_dealers: mapNumeric(topDealers, ["total_quantity", "order_count", "customer_count"]),
        country_visibility_summary: mapNumeric(countryVisibilitySummary, [
          "total_product_count",
          "shown_product_count",
          "on_hold_product_count",
          "shown_quantity",
          "on_hold_quantity",
        ]),
        country_shown_products: mapNumeric(countryShownProducts, [
          "quantity",
          "min_quantity",
          "country_user_count",
          "visible_user_count",
          "is_shown",
        ]),
        country_on_hold_products: mapNumeric(countryOnHoldProducts, [
          "quantity",
          "min_quantity",
          "country_user_count",
          "visible_user_count",
          "is_shown",
        ]),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getInventory = async (req, res, next) => {
  try {
    const activeReservationExpression =
      await getActiveReservationExpression("oi");
    const hasWarehouseStock = await hasTable("finished_good_warehouse_stock");
    const hasWarehouses = await hasTable("warehouses");
    const hasWarehouseInventory = hasWarehouseStock && hasWarehouses;

    const finishedGoodsStockSummarySql = hasWarehouseInventory
      ? `SELECT COALESCE(w.name, 'Unassigned') AS warehouse_name,
                fg.unit,
                COUNT(DISTINCT fg.id) AS product_count,
                COALESCE(SUM(COALESCE(fgws.quantity, 0)), 0) AS total_quantity,
                COALESCE(SUM(CASE WHEN COALESCE(fgws.quantity, 0) <= fg.min_quantity THEN 1 ELSE 0 END), 0) AS low_stock_count
         FROM finished_goods fg
         LEFT JOIN finished_good_warehouse_stock fgws ON fgws.finished_good_id = fg.id
         LEFT JOIN warehouses w ON w.id = fgws.warehouse_id
         GROUP BY COALESCE(w.name, 'Unassigned'), fg.unit
         ORDER BY warehouse_name, fg.unit`
      : `SELECT NULL AS warehouse_name,
                unit,
                COUNT(*) AS product_count,
                COALESCE(SUM(quantity), 0) AS total_quantity,
                COALESCE(SUM(CASE WHEN quantity <= min_quantity THEN 1 ELSE 0 END), 0) AS low_stock_count
         FROM finished_goods
         GROUP BY unit
         ORDER BY unit`;

    const deadStockSql = hasWarehouseInventory
      ? `SELECT fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                COALESCE(stock.quantity, 0) AS quantity,
                MAX(o.created_at) AS last_order_at,
                COALESCE(SUM(CASE WHEN o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 90 DAY)
                                  AND o.status NOT IN ('CANCELLED', 'BOOKED')
                                  THEN oi.qty_ordered ELSE 0 END), 0) AS ordered_last_90_days,
                COALESCE(active_orders.reserved_quantity, 0) AS reserved_quantity,
                CASE
                  WHEN MAX(o.created_at) IS NULL THEN 'Check visibility, add photos, then bundle or clear at discount'
                  WHEN MAX(o.created_at) < DATE_SUB(CURRENT_DATE(), INTERVAL 180 DAY) THEN 'Run clearance offer or bundle with fast-moving products'
                  WHEN COALESCE(stock.quantity, 0) > fg.min_quantity * 3 THEN 'Pause production and move excess stock into promotion'
                  ELSE 'Review price, dealer demand, and product display before producing more'
                END AS suggested_action,
                CASE
                  WHEN COALESCE(stock.quantity, 0) > fg.min_quantity THEN 'Hold production'
                  ELSE 'Produce only against confirmed order'
                END AS production_action,
                CASE
                  WHEN MAX(o.created_at) IS NULL THEN 'No order history found'
                  ELSE CONCAT('No orders in the last 90 days; last order was ', DATE_FORMAT(MAX(o.created_at), '%Y-%m-%d'))
                END AS suggestion_reason
         FROM finished_goods fg
         LEFT JOIN (
           SELECT finished_good_id, SUM(quantity) AS quantity
           FROM finished_good_warehouse_stock
           GROUP BY finished_good_id
         ) stock ON stock.finished_good_id = fg.id
         LEFT JOIN order_items oi ON oi.finished_good_id = fg.id
         LEFT JOIN orders o ON o.id = oi.order_id
         LEFT JOIN (
           SELECT oi.finished_good_id, SUM(${activeReservationExpression}) AS reserved_quantity
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status IN (${activeStatusPlaceholders})
           GROUP BY oi.finished_good_id
         ) active_orders ON active_orders.finished_good_id = fg.id
         GROUP BY fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit, fg.min_quantity, stock.quantity, active_orders.reserved_quantity
         HAVING quantity > 0 AND ordered_last_90_days = 0
         ORDER BY quantity DESC, fg.name ASC`
      : `SELECT fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit, fg.quantity,
                MAX(o.created_at) AS last_order_at,
                COALESCE(SUM(CASE WHEN o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 90 DAY)
                                  AND o.status NOT IN ('CANCELLED', 'BOOKED')
                                  THEN oi.qty_ordered ELSE 0 END), 0) AS ordered_last_90_days,
                COALESCE(active_orders.reserved_quantity, 0) AS reserved_quantity,
                CASE
                  WHEN MAX(o.created_at) IS NULL THEN 'Check visibility, add photos, then bundle or clear at discount'
                  WHEN MAX(o.created_at) < DATE_SUB(CURRENT_DATE(), INTERVAL 180 DAY) THEN 'Run clearance offer or bundle with fast-moving products'
                  WHEN fg.quantity > fg.min_quantity * 3 THEN 'Pause production and move excess stock into promotion'
                  ELSE 'Review price, dealer demand, and product display before producing more'
                END AS suggested_action,
                CASE
                  WHEN fg.quantity > fg.min_quantity THEN 'Hold production'
                  ELSE 'Produce only against confirmed order'
                END AS production_action,
                CASE
                  WHEN MAX(o.created_at) IS NULL THEN 'No order history found'
                  ELSE CONCAT('No orders in the last 90 days; last order was ', DATE_FORMAT(MAX(o.created_at), '%Y-%m-%d'))
                END AS suggestion_reason
         FROM finished_goods fg
         LEFT JOIN order_items oi ON oi.finished_good_id = fg.id
         LEFT JOIN orders o ON o.id = oi.order_id
         LEFT JOIN (
           SELECT oi.finished_good_id, SUM(${activeReservationExpression}) AS reserved_quantity
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status IN (${activeStatusPlaceholders})
           GROUP BY oi.finished_good_id
         ) active_orders ON active_orders.finished_good_id = fg.id
         GROUP BY fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit, fg.quantity, fg.min_quantity, active_orders.reserved_quantity
         HAVING fg.quantity > 0 AND ordered_last_90_days = 0
         ORDER BY fg.quantity DESC, fg.name ASC`;

    const [
      rawMaterialStockSummary,
      finishedGoodsStockSummary,
      lowStockMaterials,
      deadStockFinishedGoods,
      reservedStock,
    ] = await Promise.all([
      run(
        `SELECT category, unit,
                COUNT(*) AS material_count,
                COALESCE(SUM(quantity), 0) AS total_quantity,
                COALESCE(SUM(CASE WHEN quantity <= min_quantity THEN 1 ELSE 0 END), 0) AS low_stock_count
         FROM raw_materials
         GROUP BY category, unit
         ORDER BY category, unit`
      ),
      run(
        finishedGoodsStockSummarySql
      ),
      run(
        `SELECT id, name, article_code, category, color, unit, quantity, min_quantity
         FROM raw_materials
         WHERE quantity <= min_quantity
         ORDER BY quantity ASC, name ASC`
      ),
      run(
        deadStockSql,
        ACTIVE_ORDER_STATUSES
      ),
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                COALESCE(SUM(${activeReservationExpression}), 0) AS reserved_quantity
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN finished_goods fg ON fg.id = oi.finished_good_id
         WHERE o.status IN (${activeStatusPlaceholders})
         GROUP BY fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit
         ORDER BY reserved_quantity DESC`,
        ACTIVE_ORDER_STATUSES
      ),
    ]);

    return res.json({
      success: true,
      data: {
        raw_material_stock_summary: mapNumeric(rawMaterialStockSummary, [
          "material_count",
          "total_quantity",
          "low_stock_count",
        ]),
        finished_goods_stock_summary: mapNumeric(finishedGoodsStockSummary, [
          "product_count",
          "total_quantity",
          "low_stock_count",
        ]),
        low_stock_materials: mapNumeric(lowStockMaterials, ["quantity", "min_quantity"]),
        dead_stock_finished_goods: mapNumeric(deadStockFinishedGoods, [
          "quantity",
          "ordered_last_90_days",
          "reserved_quantity",
        ]),
        reserved_stock: mapNumeric(reservedStock, ["reserved_quantity"]),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getProduction = async (req, res, next) => {
  try {
    const [
      monthlyProductionTrend,
      topProducedProducts,
      rawMaterialConsumption,
      productionByUser,
      latestProductProduction,
      dailyProduction,
    ] = await Promise.all([
      run(
        `SELECT DATE_FORMAT(created_at, '%Y-%m') AS month,
                COALESCE(SUM(qty_produced), 0) AS total_quantity,
                COUNT(*) AS production_runs
         FROM production
         WHERE created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 12 MONTH)
         GROUP BY DATE_FORMAT(created_at, '%Y-%m')
         ORDER BY month`
      ),
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                COALESCE(SUM(p.qty_produced), 0) AS total_quantity,
                COUNT(p.id) AS production_runs
         FROM production p
         JOIN finished_goods fg ON fg.id = p.finished_good_id
         GROUP BY fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit
         ORDER BY total_quantity DESC
         LIMIT 10`
      ),
      run(
        `SELECT rm.id, rm.name, rm.article_code, rm.category, rm.color, rm.unit,
                COALESCE(SUM(pi.qty_consumed), 0) AS total_consumed
         FROM production_items pi
         JOIN raw_materials rm ON rm.id = pi.raw_material_id
         JOIN production p ON p.id = pi.production_id
         WHERE p.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 12 MONTH)
         GROUP BY rm.id, rm.name, rm.article_code, rm.category, rm.color, rm.unit
         ORDER BY total_consumed DESC
         LIMIT 20`
      ),
      run(
        `SELECT COALESCE(u.name, 'Unknown user') AS user_name,
                COUNT(p.id) AS production_runs,
                COALESCE(SUM(p.qty_produced), 0) AS total_quantity
         FROM production p
         LEFT JOIN users u ON u.id = p.produced_by
         GROUP BY user_name
         ORDER BY total_quantity DESC`
      ),
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.sole_code, fg.color, fg.size, fg.unit,
                p.qty_produced AS latest_quantity,
                p.created_at AS latest_production_at,
                totals.total_quantity,
                totals.production_runs
         FROM finished_goods fg
         JOIN (
           SELECT finished_good_id,
                  COALESCE(SUM(qty_produced), 0) AS total_quantity,
                  COUNT(id) AS production_runs
           FROM production
           GROUP BY finished_good_id
         ) totals ON totals.finished_good_id = fg.id
         JOIN production p ON p.id = (
           SELECT p2.id
           FROM production p2
           WHERE p2.finished_good_id = fg.id
           ORDER BY p2.created_at DESC, p2.id DESC
           LIMIT 1
         )
         WHERE fg.is_deleted = 0
         ORDER BY p.created_at DESC, fg.article_code, fg.color`
      ),
      run(
        `SELECT DATE_FORMAT(p.created_at, '%Y-%m-%d') AS production_date,
                COALESCE(SUM(p.qty_produced), 0) AS total_quantity,
                ROUND(COALESCE(SUM(CASE
                  WHEN COALESCE(fg.inner_boxes_per_outer_box, 0) > 0
                  THEN p.qty_produced / fg.inner_boxes_per_outer_box
                  ELSE 0
                END), 0), 2) AS total_cartons,
                COUNT(p.id) AS production_runs,
                COUNT(DISTINCT p.finished_good_id) AS product_count,
                COUNT(DISTINCT p.produced_by) AS producer_count
         FROM production p
         JOIN finished_goods fg ON fg.id = p.finished_good_id
         GROUP BY DATE(p.created_at)
         ORDER BY production_date DESC`
      ),
    ]);

    return res.json({
      success: true,
      data: {
        monthly_production_trend: mapNumeric(monthlyProductionTrend, [
          "total_quantity",
          "production_runs",
        ]),
        top_produced_products: mapNumeric(topProducedProducts, [
          "total_quantity",
          "production_runs",
        ]),
        raw_material_consumption: mapNumeric(rawMaterialConsumption, ["total_consumed"]),
        production_by_user: mapNumeric(productionByUser, ["production_runs", "total_quantity"]),
        latest_product_production: mapNumeric(latestProductProduction, [
          "latest_quantity",
          "total_quantity",
          "production_runs",
        ]),
        daily_production: mapNumeric(dailyProduction, [
          "total_quantity",
          "total_cartons",
          "production_runs",
          "product_count",
          "producer_count",
        ]),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getSales = async (req, res, next) => {
  try {
    const supportsCancellationCode = await hasColumn(
      "orders",
      "cancellation_code"
    );
    const [
      monthlyOrderTrend,
      dailyOrderTrend,
      topSellingProducts,
      productDailyTrend,
      orderStatusSummary,
      fulfilledDeliveredOrders,
      productSalesOptions,
      seriesSales,
      cancellationBreakdown,
    ] = await Promise.all([
      run(
        `SELECT DATE_FORMAT(o.created_at, '%Y-%m') AS month,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 12 MONTH)
           AND o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY DATE_FORMAT(o.created_at, '%Y-%m')
         ORDER BY month`
      ),
      run(
        `SELECT DATE_FORMAT(o.created_at, '%Y-%m-%d') AS day,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 90 DAY)
           AND o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY DATE_FORMAT(o.created_at, '%Y-%m-%d')
         ORDER BY day`
      ),
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity,
                COUNT(DISTINCT oi.order_id) AS order_count
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN finished_goods fg ON fg.id = oi.finished_good_id
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit
         ORDER BY total_quantity DESC
         LIMIT 20`
      ),
      run(
        `SELECT fg.id AS finished_good_id,
                fg.name, fg.article_code, fg.color, fg.size, fg.unit,
                DATE_FORMAT(o.created_at, '%Y-%m-%d') AS day,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN finished_goods fg ON fg.id = oi.finished_good_id
         JOIN (
           SELECT oi2.finished_good_id
           FROM order_items oi2
           JOIN orders o2 ON o2.id = oi2.order_id
           WHERE o2.status NOT IN ('CANCELLED', 'BOOKED')
           GROUP BY oi2.finished_good_id
           ORDER BY COALESCE(SUM(oi2.qty_ordered), 0) DESC
           LIMIT 20
         ) top_products ON top_products.finished_good_id = oi.finished_good_id
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
           AND o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 180 DAY)
         GROUP BY fg.id, fg.name, fg.article_code, fg.color, fg.size, fg.unit, DATE_FORMAT(o.created_at, '%Y-%m-%d')
         ORDER BY fg.id, day`
      ),
      run(
        `SELECT status,
                COUNT(*) AS order_count
         FROM orders
         WHERE status <> 'BOOKED'
         GROUP BY status
         ORDER BY order_count DESC`
      ),
      run(
        `SELECT o.id, o.customer_name, o.customer_phone, o.status, o.created_at, o.delivered_at,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE o.status IN ('FULFILLED', 'DELIVERED')
         GROUP BY o.id, o.customer_name, o.customer_phone, o.status, o.created_at, o.delivered_at
         ORDER BY COALESCE(o.delivered_at, o.created_at) DESC
         LIMIT 50`
      ),
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.sole_code, fg.color, fg.size, fg.unit,
                COALESCE(SUM(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN oi.qty_ordered ELSE 0 END), 0) AS total_quantity,
                COUNT(DISTINCT CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.id END) AS order_count,
                MAX(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.created_at END) AS last_order_at
         FROM finished_goods fg
         LEFT JOIN order_items oi ON oi.finished_good_id = fg.id
         LEFT JOIN orders o ON o.id = oi.order_id
         WHERE fg.is_deleted = 0
         GROUP BY fg.id, fg.name, fg.article_code, fg.sole_code, fg.color, fg.size, fg.unit
         ORDER BY total_quantity DESC, fg.article_code, fg.color`
      ),
      run(
        `SELECT COALESCE(NULLIF(TRIM(fg.sole_code), ''), 'Unassigned') AS series,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity,
                COUNT(DISTINCT o.id) AS order_count,
                COUNT(DISTINCT fg.id) AS product_count
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN finished_goods fg ON fg.id = oi.finished_good_id
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY COALESCE(NULLIF(TRIM(fg.sole_code), ''), 'Unassigned')
         ORDER BY total_quantity DESC`
      ),
      supportsCancellationCode
        ? run(
            `SELECT COALESCE(NULLIF(cancellation_code, ''), 'OTHER') AS cancellation_code,
                    COUNT(DISTINCT o.id) AS order_count,
                    COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
             FROM orders o
             LEFT JOIN order_items oi ON oi.order_id = o.id
             WHERE o.status = 'CANCELLED'
             GROUP BY COALESCE(NULLIF(cancellation_code, ''), 'OTHER')
             ORDER BY total_quantity DESC`
          )
        : Promise.resolve([]),
    ]);

    return res.json({
      success: true,
      data: {
        monthly_order_trend: mapNumeric(monthlyOrderTrend, ["order_count", "total_quantity"]),
        daily_order_trend: mapNumeric(dailyOrderTrend, ["order_count", "total_quantity"]),
        top_selling_products: mapNumeric(topSellingProducts, ["total_quantity", "order_count"]),
        product_daily_order_trend: mapNumeric(productDailyTrend, ["order_count", "total_quantity"]),
        order_status_summary: mapNumeric(orderStatusSummary, ["order_count"]),
        fulfilled_delivered_orders: mapNumeric(fulfilledDeliveredOrders, ["total_quantity"]),
        product_sales_options: mapNumeric(productSalesOptions, ["total_quantity", "order_count"]),
        series_sales: mapNumeric(seriesSales, ["total_quantity", "order_count", "product_count"]),
        cancellation_breakdown: mapNumeric(cancellationBreakdown, [
          "order_count",
          "total_quantity",
        ]),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getProductSales = async (req, res, next) => {
  try {
    const productId = Number(req.params.id);
    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ success: false, message: "Valid product id required" });
    }
    const supportsCancellationCode = await hasColumn(
      "orders",
      "cancellation_code"
    );
    const genuineCancellationCondition = supportsCancellationCode
      ? "o.status = 'CANCELLED' AND COALESCE(o.cancellation_code, 'OTHER') <> 'DUPLICATE_ORDER'"
      : "o.status = 'CANCELLED'";
    const duplicateCancellationCondition = supportsCancellationCode
      ? "o.status = 'CANCELLED' AND o.cancellation_code = 'DUPLICATE_ORDER'"
      : "FALSE";

    const [summaryRows, dailyTrend, statusSummary] = await Promise.all([
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.sole_code, fg.color, fg.size, fg.unit,
                fg.quantity AS current_stock,
                COALESCE(SUM(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN oi.qty_ordered ELSE 0 END), 0) AS total_quantity,
                COUNT(DISTINCT CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.id END) AS order_count,
                COALESCE(SUM(CASE WHEN o.status = 'DELIVERED' THEN oi.qty_ordered ELSE 0 END), 0) AS delivered_quantity,
                COALESCE(SUM(CASE WHEN o.status IN ('PENDING', 'CONFIRMED', 'PACKED') THEN oi.qty_ordered ELSE 0 END), 0) AS active_quantity,
                COALESCE(SUM(CASE WHEN ${genuineCancellationCondition} THEN oi.qty_ordered ELSE 0 END), 0) AS cancelled_quantity,
                COALESCE(SUM(CASE WHEN ${duplicateCancellationCondition} THEN oi.qty_ordered ELSE 0 END), 0) AS duplicate_cancelled_quantity,
                MAX(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.created_at END) AS last_order_at
         FROM finished_goods fg
         LEFT JOIN order_items oi ON oi.finished_good_id = fg.id
         LEFT JOIN orders o ON o.id = oi.order_id
         WHERE fg.id = ? AND fg.is_deleted = 0
         GROUP BY fg.id, fg.name, fg.article_code, fg.sole_code, fg.color, fg.size, fg.unit, fg.quantity`,
        [productId]
      ),
      run(
        `SELECT DATE_FORMAT(o.created_at, '%Y-%m-%d') AS day,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity,
                COALESCE(SUM(CASE WHEN o.status = 'DELIVERED' THEN oi.qty_ordered ELSE 0 END), 0) AS delivered_quantity
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE oi.finished_good_id = ?
           AND o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY DATE_FORMAT(o.created_at, '%Y-%m-%d')
         ORDER BY day`,
        [productId]
      ),
      run(
        `SELECT o.status,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE oi.finished_good_id = ?
           AND o.status <> 'BOOKED'
         GROUP BY o.status
         ORDER BY total_quantity DESC`,
        [productId]
      ),
    ]);

    if (!summaryRows.length) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    return res.json({
      success: true,
      data: {
        summary: mapNumeric(summaryRows, [
          "current_stock",
          "total_quantity",
          "order_count",
          "delivered_quantity",
          "active_quantity",
          "cancelled_quantity",
          "duplicate_cancelled_quantity",
        ])[0],
        daily_trend: mapNumeric(dailyTrend, [
          "order_count",
          "total_quantity",
          "delivered_quantity",
        ]),
        status_summary: mapNumeric(statusSummary, ["order_count", "total_quantity"]),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getDealers = async (req, res, next) => {
  try {
    const [
      supportsProductInterest,
      supportsOfferSnapshots,
      supportsCancellationCode,
    ] = await Promise.all([
      hasTable("product_interest_events"),
      hasColumn("order_items", "ordered_from_offer"),
      hasColumn("orders", "cancellation_code"),
    ]);
    const analyticsOrderStatus = supportsCancellationCode
      ? "CASE WHEN o.status = 'CANCELLED' AND o.cancellation_code = 'DUPLICATE_ORDER' THEN 'DUPLICATE' ELSE o.status END"
      : "o.status";
    const [
      topDealersByQuantity,
      topDealersByOrderCount,
      dealerOrderStatusSummary,
      dealerMonthlyOrderTrend,
      dealerCustomerSummary,
      dealerOptions,
      offerDealerOptions,
    ] = await Promise.all([
      run(
        `SELECT COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                u.email AS dealer_email,
                COUNT(DISTINCT o.customer_name) AS customer_count,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN users u ON u.id = o.created_by
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY o.created_by, u.name, u.email
         ORDER BY total_quantity DESC
         LIMIT 20`
      ),
      run(
        `SELECT COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                u.email AS dealer_email,
                COUNT(DISTINCT o.customer_name) AS customer_count,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN users u ON u.id = o.created_by
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY o.created_by, u.name, u.email
         ORDER BY order_count DESC, total_quantity DESC
         LIMIT 20`
      ),
      run(
        `SELECT COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                ${analyticsOrderStatus} AS status,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN users u ON u.id = o.created_by
         WHERE o.status <> 'BOOKED'
         GROUP BY o.created_by, u.name, ${analyticsOrderStatus}
         ORDER BY dealer_name, order_count DESC`
      ),
      run(
        `SELECT DATE_FORMAT(o.created_at, '%Y-%m') AS month,
                COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN users u ON u.id = o.created_by
         WHERE o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 12 MONTH)
           AND o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY DATE_FORMAT(o.created_at, '%Y-%m'), o.created_by, u.name
         ORDER BY month, total_quantity DESC`
      ),
      run(
        `SELECT COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                o.customer_name,
                o.customer_phone,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN users u ON u.id = o.created_by
         WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY o.created_by, u.name, o.customer_name, o.customer_phone
         ORDER BY dealer_name, total_quantity DESC
         LIMIT 50`
      ),
      run(
        `SELECT u.id AS dealer_id,
                COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                u.email AS dealer_email,
                u.role AS dealer_role,
                COUNT(DISTINCT o.customer_name) AS customer_count,
                COUNT(DISTINCT CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.id END) AS order_count,
                COALESCE(SUM(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN oi.qty_ordered ELSE 0 END), 0) AS total_quantity,
                MAX(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.created_at END) AS last_order_at
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN users u ON u.id = o.created_by
         WHERE o.created_by IS NOT NULL
         GROUP BY o.created_by, u.id, u.name, u.email, u.role
         ORDER BY dealer_name`
      ),
      supportsOfferSnapshots
        ? run(
          `SELECT u.id AS dealer_id,
                  COALESCE(u.name, 'Unknown dealer') AS dealer_name,
                  u.email AS dealer_email,
                  u.role AS dealer_role,
                  COUNT(DISTINCT o.customer_name) AS customer_count,
                  COUNT(DISTINCT CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.id END) AS order_count,
                  COALESCE(SUM(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN oi.qty_ordered ELSE 0 END), 0) AS total_quantity,
                  MAX(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.created_at END) AS last_order_at
           FROM orders o
           JOIN order_items oi ON oi.order_id = o.id
           LEFT JOIN users u ON u.id = o.created_by
           WHERE oi.ordered_from_offer = 1
             AND o.created_by IS NOT NULL
           GROUP BY o.created_by, u.id, u.name, u.email, u.role
           ORDER BY dealer_name`
        )
        : Promise.resolve([]),
    ]);

    return res.json({
      success: true,
      data: {
        top_dealers_by_quantity: mapNumeric(topDealersByQuantity, [
          "order_count",
          "total_quantity",
          "customer_count",
        ]),
        top_dealers_by_order_count: mapNumeric(topDealersByOrderCount, [
          "order_count",
          "total_quantity",
          "customer_count",
        ]),
        dealer_order_status_summary: mapNumeric(dealerOrderStatusSummary, [
          "order_count",
          "total_quantity",
        ]),
        dealer_monthly_order_trend: mapNumeric(dealerMonthlyOrderTrend, [
          "order_count",
          "total_quantity",
        ]),
        dealer_customer_summary: mapNumeric(dealerCustomerSummary, [
          "order_count",
          "total_quantity",
        ]),
        dealer_options: mapNumeric(dealerOptions, ["dealer_id", "customer_count", "order_count", "total_quantity"]),
        offer_dealer_options: mapNumeric(offerDealerOptions, ["dealer_id", "customer_count", "order_count", "total_quantity"]),
        account_product_interest: [],
        account_search_terms: [],
        product_interest_tracking_ready: supportsProductInterest,
      },
    });
  } catch (err) {
    next(err);
  }
};

const getDealerDetail = async (req, res, next) => {
  try {
    const dealerId = Number(req.query.dealer_id);
    const offerOnly = String(req.query.mode || "").trim().toLowerCase() === "offers";
    const productPagination = getPagePagination(req.query, {
      defaultPageSize: 50,
      maxPageSize: 100,
    });
    const productSearch = String(req.query.product_search || "")
      .trim()
      .toLowerCase();
    const productStatus = String(req.query.product_status || "ALL")
      .trim()
      .toUpperCase();
    if (!Number.isInteger(dealerId) || dealerId <= 0) {
      return res.status(400).json({ success: false, message: "Valid dealer account required" });
    }
    const [
      supportsOfferSnapshots,
      supportsOfferQuantitySnapshot,
      supportsProductInterest,
      supportsCancellationCode,
    ] = await Promise.all([
      hasColumn("order_items", "ordered_from_offer"),
      hasColumn("order_items", "offer_display_quantity"),
      hasTable("product_interest_events"),
      hasColumn("orders", "cancellation_code"),
    ]);
    if (offerOnly && !supportsOfferSnapshots) {
      return res.status(409).json({
        success: false,
        message: "Offer-order snapshots are not installed on the backend.",
      });
    }

    const dealerMatch = "o.created_by = ?";
    const dealerParams = [dealerId];
    const genuineCancellationCondition = supportsCancellationCode
      ? "o.status = 'CANCELLED' AND COALESCE(o.cancellation_code, 'OTHER') <> 'DUPLICATE_ORDER'"
      : "o.status = 'CANCELLED'";
    const duplicateCancellationCondition = supportsCancellationCode
      ? "o.status = 'CANCELLED' AND o.cancellation_code = 'DUPLICATE_ORDER'"
      : "FALSE";
    const offerItemCondition = offerOnly ? "AND COALESCE(oi.ordered_from_offer, 0) = 1" : "";
    const productUniverseCondition = offerOnly
      ? `AND (
          (fg.offer_enabled = 1 AND (fg.offer_ends_at IS NULL OR fg.offer_ends_at >= CURRENT_TIMESTAMP))
          OR COALESCE(dealer_sales.total_quantity, 0) > 0
          OR COALESCE(dealer_sales.cancelled_quantity, 0) > 0
        )`
      : "";

    const interestSurfaceCondition = offerOnly
      ? "AND surface IN ('OFFERS', 'OFFER_GALLERY')"
      : "";
    const [
      summaryRows,
      monthlyTrend,
      rawProducts,
      dealerRows,
      customerRows,
      accountProductInterest,
      accountSearchTerms,
    ] = await Promise.all([
      run(
        `SELECT COUNT(DISTINCT CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.id END) AS order_count,
                COUNT(DISTINCT CASE WHEN ${genuineCancellationCondition} THEN o.id END) AS cancelled_order_count,
                COUNT(DISTINCT CASE WHEN ${duplicateCancellationCondition} THEN o.id END) AS duplicate_order_count,
                COALESCE(SUM(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN oi.qty_ordered ELSE 0 END), 0) AS total_quantity,
                COALESCE(SUM(CASE WHEN ${genuineCancellationCondition} THEN oi.qty_ordered ELSE 0 END), 0) AS cancelled_quantity,
                COALESCE(SUM(CASE WHEN ${duplicateCancellationCondition} THEN oi.qty_ordered ELSE 0 END), 0) AS duplicate_cancelled_quantity,
                MAX(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.created_at END) AS last_order_at
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE ${dealerMatch}
           ${offerItemCondition}`,
        dealerParams
      ),
      run(
        `SELECT DATE_FORMAT(o.created_at, '%Y-%m') AS month,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(oi.qty_ordered), 0) AS total_quantity
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE ${dealerMatch}
           ${offerItemCondition}
           AND o.status NOT IN ('CANCELLED', 'BOOKED')
           AND o.created_at >= DATE_SUB(CURRENT_DATE(), INTERVAL 12 MONTH)
         GROUP BY DATE_FORMAT(o.created_at, '%Y-%m')
         ORDER BY month`,
        dealerParams
      ),
      run(
        `SELECT fg.id, fg.name, fg.article_code, fg.sole_code, fg.color, fg.size,
                fg.quantity AS current_stock,
                fg.inner_boxes_per_outer_box AS pairs_per_carton,
                COALESCE(dealer_sales.total_quantity, 0) AS total_quantity,
                COALESCE(dealer_sales.order_count, 0) AS order_count,
                COALESCE(dealer_sales.historical_order_count, 0) AS historical_order_count,
                COALESCE(dealer_sales.cancelled_quantity, 0) AS cancelled_quantity,
                dealer_sales.last_order_at,
                dealer_sales.assigned_quantity,
                COALESCE(global_sales.global_quantity, 0) AS global_quantity,
                COALESCE(global_sales.global_order_count, 0) AS global_order_count,
                CASE
                  WHEN fg.offer_enabled = 1
                   AND (fg.offer_ends_at IS NULL OR fg.offer_ends_at >= CURRENT_TIMESTAMP)
                  THEN 1 ELSE 0
                END AS is_active_offer
         FROM finished_goods fg
         LEFT JOIN (
           SELECT oi.finished_good_id,
                  COALESCE(SUM(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN oi.qty_ordered ELSE 0 END), 0) AS total_quantity,
                  COUNT(DISTINCT CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.id END) AS order_count,
                  COUNT(DISTINCT o.id) AS historical_order_count,
                  COALESCE(SUM(CASE WHEN ${genuineCancellationCondition} THEN oi.qty_ordered ELSE 0 END), 0) AS cancelled_quantity,
                  MAX(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.created_at END) AS last_order_at,
                  ${supportsOfferSnapshots && supportsOfferQuantitySnapshot
                    ? "MAX(CASE WHEN COALESCE(oi.ordered_from_offer, 0) = 1 THEN oi.offer_display_quantity END)"
                    : "NULL"} AS assigned_quantity
           FROM orders o
           JOIN order_items oi ON oi.order_id = o.id
           WHERE ${dealerMatch}
             ${offerItemCondition}
           GROUP BY oi.finished_good_id
         ) dealer_sales ON dealer_sales.finished_good_id = fg.id
         LEFT JOIN (
           SELECT oi.finished_good_id,
                  COALESCE(SUM(oi.qty_ordered), 0) AS global_quantity,
                  COUNT(DISTINCT o.id) AS global_order_count
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status NOT IN ('CANCELLED', 'BOOKED')
             ${offerItemCondition}
           GROUP BY oi.finished_good_id
         ) global_sales ON global_sales.finished_good_id = fg.id
         WHERE fg.is_deleted = 0
           ${productUniverseCondition}
         ORDER BY total_quantity DESC, global_quantity DESC, fg.article_code, fg.color`,
        dealerParams
      ),
      run(
        `SELECT id, name, email, role
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [dealerId]
      ),
      run(
        `SELECT TRIM(o.customer_name) AS customer_name,
                MAX(NULLIF(TRIM(o.customer_phone), '')) AS customer_phone,
                COUNT(DISTINCT CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.id END) AS order_count,
                COALESCE(SUM(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN oi.qty_ordered ELSE 0 END), 0) AS total_quantity,
                COALESCE(SUM(CASE WHEN ${genuineCancellationCondition} THEN oi.qty_ordered ELSE 0 END), 0) AS cancelled_quantity,
                COALESCE(SUM(CASE WHEN ${duplicateCancellationCondition} THEN oi.qty_ordered ELSE 0 END), 0) AS duplicate_cancelled_quantity,
                MAX(CASE WHEN o.status NOT IN ('CANCELLED', 'BOOKED') THEN o.created_at END) AS last_order_at
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE ${dealerMatch}
           ${offerItemCondition}
           AND NULLIF(TRIM(o.customer_name), '') IS NOT NULL
         GROUP BY LOWER(TRIM(o.customer_name)),
                  REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(o.customer_phone, ''), ' ', ''), '-', ''), '+', ''), '.', '')
         ORDER BY total_quantity DESC, customer_name`,
        dealerParams
      ),
      supportsProductInterest
        ? run(
            `SELECT ? AS user_id,
                    fg.id AS finished_good_id,
                    fg.article_code, fg.sole_code, fg.color, fg.size,
                    interest.surface,
                    interest.interest_count,
                    interest.last_interested_at,
                    COUNT(DISTINCT CASE WHEN oi.id IS NOT NULL THEN o.id END) AS converted_order_count,
                    COALESCE(SUM(CASE WHEN oi.id IS NOT NULL THEN oi.qty_ordered ELSE 0 END), 0) AS converted_quantity
             FROM (
               SELECT finished_good_id, surface,
                      COUNT(*) AS interest_count,
                      MIN(created_at) AS first_interested_at,
                      MAX(created_at) AS last_interested_at
               FROM product_interest_events
               WHERE user_id = ?
                 AND event_type = 'PRODUCT_INTEREST'
                 ${interestSurfaceCondition}
               GROUP BY finished_good_id, surface
             ) interest
             JOIN finished_goods fg ON fg.id = interest.finished_good_id
             LEFT JOIN orders o ON o.created_by = ?
               AND o.status NOT IN ('CANCELLED', 'BOOKED')
               AND o.created_at >= interest.first_interested_at
             LEFT JOIN order_items oi ON oi.order_id = o.id
               AND oi.finished_good_id = interest.finished_good_id
             GROUP BY fg.id, fg.article_code, fg.sole_code, fg.color, fg.size,
                      interest.surface, interest.interest_count, interest.last_interested_at
             ORDER BY interest.interest_count DESC, interest.last_interested_at DESC
             LIMIT 100`,
            [dealerId, dealerId, dealerId]
          )
        : Promise.resolve([]),
      supportsProductInterest
        ? run(
            `SELECT ? AS user_id,
                    search_term, surface,
                    COUNT(*) AS search_count,
                    MAX(created_at) AS last_searched_at
             FROM product_interest_events
             WHERE user_id = ?
               AND event_type = 'SEARCH'
               ${interestSurfaceCondition}
             GROUP BY search_term, surface
             ORDER BY search_count DESC, last_searched_at DESC
             LIMIT 100`,
            [dealerId, dealerId]
          )
        : Promise.resolve([]),
    ]);

    if (!dealerRows.length) {
      return res.status(404).json({ success: false, message: "Dealer account not found" });
    }

    const numericProducts = mapNumeric(rawProducts, [
      "current_stock",
      "pairs_per_carton",
      "total_quantity",
      "order_count",
      "historical_order_count",
      "cancelled_quantity",
      "assigned_quantity",
      "global_quantity",
      "global_order_count",
      "is_active_offer",
    ]);
    const takenProducts = numericProducts.filter((row) => row.total_quantity > 0);
    const averageTakenQuantity = takenProducts.length
      ? takenProducts.reduce((sum, row) => sum + row.total_quantity, 0) / takenProducts.length
      : 0;
    const articleTaken = new Set(takenProducts.map((row) => String(row.article_code || "").toLowerCase()));
    const now = Date.now();
    const products = numericProducts.map((row) => {
      const lastOrderTime = row.last_order_at ? new Date(row.last_order_at).getTime() : 0;
      const inactiveDays = lastOrderTime
        ? Math.floor((now - lastOrderTime) / (24 * 60 * 60 * 1000))
        : null;
      let status = "LOW SALES";
      let reason = "Ordered below this dealer's normal product quantity.";

      if (row.current_stock <= 0) {
        status = "OUT OF STOCK";
        reason = "No current stock is available, so this is not counted as weak dealer demand.";
      } else if (row.total_quantity <= 0) {
        status = "NOT TAKEN";
        reason = articleTaken.has(String(row.article_code || "").toLowerCase())
          ? "Dealer buys another color of this article but has not taken this color."
          : row.global_quantity > 0
            ? "Other dealers order this product, but this dealer has not taken it."
            : "No recorded dealer orders for this product yet.";
      } else if (inactiveDays !== null && inactiveDays >= 60) {
        status = "STOPPED ORDERING";
        reason = `Previously ordered, but not reordered for ${inactiveDays} days.`;
      } else if (row.order_count >= 2 || row.total_quantity >= averageTakenQuantity) {
        status = "GREAT";
        reason = row.order_count >= 2
          ? "Repeatedly ordered by this dealer."
          : "Ordered above this dealer's average product quantity.";
      }

      return {
        ...row,
        status,
        reason,
        inactive_days: inactiveDays,
        ordered_cartons: row.pairs_per_carton > 0 ? row.total_quantity / row.pairs_per_carton : 0,
        assigned_cartons: row.pairs_per_carton > 0 && row.assigned_quantity > 0
          ? row.assigned_quantity / row.pairs_per_carton
          : 0,
        remaining_assigned_quantity: row.assigned_quantity > 0
          ? Math.max(0, row.assigned_quantity - row.total_quantity)
          : null,
        cancelled_cartons: row.pairs_per_carton > 0 ? row.cancelled_quantity / row.pairs_per_carton : 0,
      };
    });

    const summarizeDimension = (key) => {
      const grouped = new Map();
      takenProducts.forEach((row) => {
        const label = String(row[key] || "Unassigned").trim() || "Unassigned";
        const current = grouped.get(label) || { name: label, total_quantity: 0, order_count: 0 };
        current.total_quantity += row.total_quantity;
        current.order_count += row.order_count;
        grouped.set(label, current);
      });
      return [...grouped.values()].sort((a, b) => b.total_quantity - a.total_quantity);
    };

    const summary = mapNumeric(summaryRows, [
      "order_count",
      "cancelled_order_count",
      "duplicate_order_count",
      "total_quantity",
      "cancelled_quantity",
      "duplicate_cancelled_quantity",
    ])[0] || {};
    const totalAttempts = Number(summary.order_count || 0) + Number(summary.cancelled_order_count || 0);
    summary.cancellation_rate = totalAttempts
      ? (Number(summary.cancelled_order_count || 0) / totalAttempts) * 100
      : 0;
    summary.total_cartons = products.reduce(
      (sum, row) => sum + Number(row.ordered_cartons || 0),
      0
    );
    const normalizedAccountProductInterest = mapNumeric(accountProductInterest, [
      "interest_count",
      "converted_order_count",
      "converted_quantity",
    ]);
    const interestedProducts = normalizedAccountProductInterest.length;
    const convertedProducts = normalizedAccountProductInterest.filter(
      (row) => row.converted_order_count > 0
    ).length;
    const accountConversionRate = interestedProducts
      ? (convertedProducts / interestedProducts) * 100
      : 0;

    const filteredProducts = products.filter((row) => {
      const matchesStatus =
        productStatus === "ALL" || row.status === productStatus;
      const matchesSearch =
        !productSearch ||
        [row.article_code, row.sole_code, row.color, row.size]
          .map((value) => String(value || "").toLowerCase())
          .some((value) => value.includes(productSearch));
      return matchesStatus && matchesSearch;
    });
    const paginatedProducts = productPagination.enabled
      ? filteredProducts.slice(
          productPagination.offset,
          productPagination.offset + productPagination.pageSize
        )
      : filteredProducts;

    return res.json({
      success: true,
      data: {
        dealer: dealerRows[0],
        mode: offerOnly ? "offers" : "all",
        offer_snapshot_supported: supportsOfferSnapshots,
        summary,
        monthly_trend: mapNumeric(monthlyTrend, ["order_count", "total_quantity"]),
        products: paginatedProducts,
        product_pagination: productPagination.enabled
          ? getPaginationMeta(productPagination, filteredProducts.length)
          : null,
        product_status_counts: products.reduce((counts, row) => {
          counts[row.status] = Number(counts[row.status] || 0) + 1;
          return counts;
        }, {}),
        best_series: summarizeDimension("sole_code"),
        best_colors: summarizeDimension("color"),
        customers: mapNumeric(customerRows, [
          "order_count",
          "total_quantity",
          "cancelled_quantity",
          "duplicate_cancelled_quantity",
        ]),
        account_product_interest: normalizedAccountProductInterest.map(
          (row) => ({
            ...row,
            account_name: dealerRows[0].name,
            email: dealerRows[0].email,
            account_conversion_rate: accountConversionRate,
          })
        ),
        account_search_terms: mapNumeric(accountSearchTerms, ["search_count"]).map(
          (row) => ({
            ...row,
            account_name: dealerRows[0].name,
            email: dealerRows[0].email,
          })
        ),
        product_interest_tracking_ready: supportsProductInterest,
        suggestions: products
          .filter((row) =>
            row.current_stock > 0 &&
            (!offerOnly || row.is_active_offer === 1) &&
            ["NOT TAKEN", "LOW SALES", "STOPPED ORDERING"].includes(row.status)
          )
          .sort((a, b) => b.global_quantity - a.global_quantity)
          .slice(0, 12),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getDealerProductOrders = async (req, res, next) => {
  try {
    const dealerId = Number(req.query.dealer_id);
    const finishedGoodId = Number(req.query.finished_good_id);
    const offerOnly = String(req.query.mode || "").trim().toLowerCase() === "offers";

    if (!Number.isInteger(dealerId) || dealerId <= 0) {
      return res.status(400).json({ success: false, message: "Valid dealer account required" });
    }
    if (!Number.isInteger(finishedGoodId) || finishedGoodId <= 0) {
      return res.status(400).json({ success: false, message: "Valid product required" });
    }

    const supportsOfferSnapshots = await hasColumn("order_items", "ordered_from_offer");
    if (offerOnly && !supportsOfferSnapshots) {
      return res.status(409).json({
        success: false,
        message: "Offer-order snapshots are not installed on the backend.",
      });
    }

    const offerFlagExpression = supportsOfferSnapshots
      ? "COALESCE(oi.ordered_from_offer, 0)"
      : "0";
    const offerCondition = offerOnly
      ? "AND COALESCE(oi.ordered_from_offer, 0) = 1"
      : "";
    const rows = await run(
      `SELECT o.id AS order_id,
              o.customer_name,
              o.customer_phone,
              o.status,
              o.created_at,
              o.delivery_note_number,
              oi.qty_ordered,
              ${offerFlagExpression} AS ordered_from_offer
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       WHERE o.created_by = ?
         AND oi.finished_good_id = ?
         AND o.status <> 'BOOKED'
         ${offerCondition}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT 200`,
      [dealerId, finishedGoodId]
    );

    return res.json({
      success: true,
      data: mapNumeric(rows, ["order_id", "qty_ordered", "ordered_from_offer"]),
    });
  } catch (err) {
    next(err);
  }
};

const getUsers = async (req, res, next) => {
  try {
    const requiredWorkflowColumns = [
      "confirmed_by",
      "confirmed_at",
      "packed_by",
      "packed_at",
      "delivered_by",
      "delivered_at",
    ];
    const columnSupport = await Promise.all(
      requiredWorkflowColumns.map(async (column) => ({
        column,
        supported: await hasColumn("orders", column),
      }))
    );
    const missingWorkflowColumns = columnSupport
      .filter((item) => !item.supported)
      .map((item) => item.column);

    if (missingWorkflowColumns.length) {
      return res.json({
        success: true,
        data: {
          summary: emptyUserWorkflowSummary(),
          user_workflow_report: [],
          missing_workflow_columns: missingWorkflowColumns,
        },
      });
    }

    const userWorkflowReport = await run(
      `SELECT u.id,
              COALESCE(u.name, 'Unknown user') AS user_name,
              u.email,
              u.role,
              COALESCE(confirmed.confirmed_orders, 0) AS confirmed_orders,
              COALESCE(confirmed.confirmed_quantity, 0) AS confirmed_quantity,
              confirmed.last_confirmed_at,
              COALESCE(packed.packed_orders, 0) AS packed_orders,
              COALESCE(packed.packed_quantity, 0) AS packed_quantity,
              packed.last_packed_at,
              COALESCE(delivered.delivered_orders, 0) AS delivered_orders,
              COALESCE(delivered.delivered_quantity, 0) AS delivered_quantity,
              delivered.last_delivered_at
       FROM users u
       LEFT JOIN (
         SELECT o.confirmed_by AS user_id,
                COUNT(DISTINCT o.id) AS confirmed_orders,
                COALESCE(SUM(order_qty.total_quantity), 0) AS confirmed_quantity,
                MAX(o.confirmed_at) AS last_confirmed_at
         FROM orders o
         LEFT JOIN (
           SELECT order_id, SUM(qty_ordered) AS total_quantity
           FROM order_items
           GROUP BY order_id
         ) order_qty ON order_qty.order_id = o.id
         WHERE o.confirmed_by IS NOT NULL
         GROUP BY o.confirmed_by
       ) confirmed ON confirmed.user_id = u.id
       LEFT JOIN (
         SELECT o.packed_by AS user_id,
                COUNT(DISTINCT o.id) AS packed_orders,
                COALESCE(SUM(order_qty.total_quantity), 0) AS packed_quantity,
                MAX(o.packed_at) AS last_packed_at
         FROM orders o
         LEFT JOIN (
           SELECT order_id, SUM(qty_ordered) AS total_quantity
           FROM order_items
           GROUP BY order_id
         ) order_qty ON order_qty.order_id = o.id
         WHERE o.packed_by IS NOT NULL
         GROUP BY o.packed_by
       ) packed ON packed.user_id = u.id
       LEFT JOIN (
         SELECT o.delivered_by AS user_id,
                COUNT(DISTINCT o.id) AS delivered_orders,
                COALESCE(SUM(order_qty.total_quantity), 0) AS delivered_quantity,
                MAX(o.delivered_at) AS last_delivered_at
         FROM orders o
         LEFT JOIN (
           SELECT order_id, SUM(qty_ordered) AS total_quantity
           FROM order_items
           GROUP BY order_id
         ) order_qty ON order_qty.order_id = o.id
         WHERE o.delivered_by IS NOT NULL
         GROUP BY o.delivered_by
       ) delivered ON delivered.user_id = u.id
       WHERE confirmed.user_id IS NOT NULL
          OR packed.user_id IS NOT NULL
          OR delivered.user_id IS NOT NULL
       ORDER BY (
          COALESCE(confirmed.confirmed_orders, 0) +
          COALESCE(packed.packed_orders, 0) +
          COALESCE(delivered.delivered_orders, 0)
       ) DESC, user_name`
    );

    const rows = mapNumeric(userWorkflowReport, [
      "confirmed_orders",
      "confirmed_quantity",
      "packed_orders",
      "packed_quantity",
      "delivered_orders",
      "delivered_quantity",
    ]).map((row) => ({
      ...row,
      total_actions: row.confirmed_orders + row.packed_orders + row.delivered_orders,
      total_quantity_handled:
        row.confirmed_quantity + row.packed_quantity + row.delivered_quantity,
    }));

    const summary = rows.reduce(
      (acc, row) => ({
        active_users: acc.active_users + 1,
        confirmed_orders: acc.confirmed_orders + row.confirmed_orders,
        packed_orders: acc.packed_orders + row.packed_orders,
        delivered_orders: acc.delivered_orders + row.delivered_orders,
        confirmed_quantity: acc.confirmed_quantity + row.confirmed_quantity,
        packed_quantity: acc.packed_quantity + row.packed_quantity,
        delivered_quantity: acc.delivered_quantity + row.delivered_quantity,
      }),
      emptyUserWorkflowSummary()
    );

    return res.json({
      success: true,
      data: {
        summary,
        user_workflow_report: rows,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getDashboard,
  getInventory,
  getProduction,
  getSales,
  getProductSales,
  getDealers,
  getDealerDetail,
  getDealerProductOrders,
  getUsers,
  getSupport,
};
