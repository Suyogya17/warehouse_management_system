const { query, getClient } = require('../config/db');
const auditLog = require('../utils/auditLog');
const { hasColumn, hasTable } = require('../utils/schemaSupport');
const { appendFiscalInsertFields } = require('../utils/nepaliFiscalYear');
const { clearCache } = require('../middleware/cacheMiddleware');
const paginationUtils = require('../utils/pagination');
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
const { hasOfferCampaignSchema } = require('../utils/offerCampaigns');
const stockoutMonitoringService = require('../services/stockoutMonitoringService');
const STOCKOUT_WARNING_THRESHOLD = Number(
  stockoutMonitoringService.STOCKOUT_WARNING_THRESHOLD || 2
);
// Keep the catalogue usable during a rolling or incomplete deployment. The
// endpoint reports tracking_available=false until the matching service and
// schema reach the server, instead of crashing the entire dashboard with a
// TypeError.
const hasStockoutMonitoringSchema =
  typeof stockoutMonitoringService.hasStockoutMonitoringSchema === 'function'
    ? stockoutMonitoringService.hasStockoutMonitoringSchema
    : async () => false;
const loadStockoutMonitoring =
  typeof stockoutMonitoringService.loadStockoutMonitoring === 'function'
    ? stockoutMonitoringService.loadStockoutMonitoring
    : async () => new Map();

const DEFAULT_DISPLAY_QUANTITY = 450;

const getDisplayQuantityLimit = (quantity) =>
  Math.min(DEFAULT_DISPLAY_QUANTITY, Math.max(0, Math.floor(Number(quantity || 0))));

const getImagePath = (req) => (req.file ? `/uploads/${req.file.filename}` : null);

const getActor = (req) => ({
  userId: req.user?.id,
  userName: req.user?.name,
  userRole: req.user?.role,
  ipAddress: req.ip,
});

const getProductName = (product = {}) =>
  [product.name, product.article_code, product.color].filter(Boolean).join(' / ') || `Product #${product.id}`;

const getStockoutAlerts = async (req, res, next) => {
  try {
    if (!(await hasStockoutMonitoringSchema())) {
      return res.json({ success: true, data: [], tracking_available: false });
    }

    const supportsSoftDelete = await hasColumn('finished_goods', 'is_deleted');
    const products = await query(
      `SELECT id, name, article_code, sole_code, color, size, quantity
       FROM finished_goods
       WHERE COALESCE(quantity, 0) <= 0
         ${supportsSoftDelete ? 'AND COALESCE(is_deleted, 0) = 0' : ''}
       ORDER BY article_code, color, id`
    );
    const monitoring = await loadStockoutMonitoring(
      products.map((product) => product.id)
    );
    const alerts = products
      .map((product) => ({
        ...product,
        ...monitoring.get(Number(product.id)),
      }))
      .filter(
        (product) =>
          Number(product.stockout_cycles_since_check || 0) >=
          STOCKOUT_WARNING_THRESHOLD
      )
      .sort(
        (left, right) =>
          Number(right.stockout_cycles_since_check || 0) -
            Number(left.stockout_cycles_since_check || 0) ||
          Number(right.id) - Number(left.id)
      );

    return res.json({ success: true, data: alerts, tracking_available: true });
  } catch (err) {
    next(err);
  }
};

const markPhysicalCheck = async (req, res, next) => {
  try {
    if (!(await hasStockoutMonitoringSchema())) {
      return res.status(409).json({
        success: false,
        message:
          'Physical stock checks require sql/add-finished-good-stockout-monitoring.sql.',
      });
    }

    const finishedGoodId = Number(req.params.id);
    const note = String(req.body?.note || '').trim();
    if (!Number.isInteger(finishedGoodId) || finishedGoodId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid product ID.' });
    }
    if (note.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Physical check note can be up to 500 characters.',
      });
    }

    const supportsSoftDelete = await hasColumn('finished_goods', 'is_deleted');
    const products = await query(
      `SELECT id, name, article_code, color, quantity
       FROM finished_goods
       WHERE id = ? ${supportsSoftDelete ? 'AND COALESCE(is_deleted, 0) = 0' : ''}
       LIMIT 1`,
      [finishedGoodId]
    );
    if (!products.length) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    const monitoring = await loadStockoutMonitoring([finishedGoodId]);
    const current = monitoring.get(finishedGoodId) || {};
    const checkedCount = Number(current.stockout_cycles_since_check || 0);
    const result = await query(
      `INSERT INTO finished_good_physical_checks
         (finished_good_id, checked_by, stockout_count_at_check,
          last_stockout_event_id, note)
       VALUES (?, ?, ?, ?, ?)`,
      [
        finishedGoodId,
        req.user.id,
        checkedCount,
        current.last_stockout_event_id || null,
        note || null,
      ]
    );
    clearCache();

    const product = products[0];
    await auditLog({
      ...getActor(req),
      actionType: 'PHYSICAL_CHECK',
      module: 'finished_goods',
      entity_type: 'finished_good',
      entity_id: finishedGoodId,
      entityName: getProductName(product),
      description: `Physical stock checked after ${checkedCount} recorded stockout cycle${checkedCount === 1 ? '' : 's'}`,
      metadata: {
        stockout_cycles_checked: checkedCount,
        recorded_quantity: Number(product.quantity || 0),
        note: note || null,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Physical check recorded. The repeat-stockout counter has been reset.',
      data: {
        id: result.insertId,
        finished_good_id: finishedGoodId,
        stockout_cycles_checked: checkedCount,
      },
    });
  } catch (err) {
    next(err);
  }
};

const normalizeCommissionFlag = (value) =>
  value === true || value === 1 || value === '1' || value === 'true' ? 1 : 0;

const normalizeNClassification = (value) => {
  const normalized = String(value || '').trim().toUpperCase();
  return normalized === 'N1' || normalized === 'N2' ? normalized : null;
};

const normalizeBoolean = (value) =>
  value === true || value === 1 || value === '1' || value === 'true';

const getAllocationPublicationVisibilitySql = (
  supported,
  finishedGoodAlias = 'fg',
  permissionAlias = 'upp'
) =>
  supported
    ? `AND (
        (
          NOT EXISTS (
            SELECT 1 FROM user_product_permissions any_allocation
            WHERE any_allocation.finished_good_id = ${finishedGoodAlias}.id
              AND any_allocation.allocation_quantity IS NOT NULL
          )
          AND ${finishedGoodAlias}.is_visible = 1
        )
        OR (
          EXISTS (
            SELECT 1 FROM user_product_permissions any_allocation
            WHERE any_allocation.finished_good_id = ${finishedGoodAlias}.id
              AND any_allocation.allocation_quantity IS NOT NULL
          )
          AND (
            COALESCE(${finishedGoodAlias}.allocation_publication_status, 'ACTIVE') = 'ACTIVE'
            OR (
              ${finishedGoodAlias}.allocation_publication_status = 'SCHEDULED'
              AND ${finishedGoodAlias}.allocation_publish_at <= NOW()
            )
          )
          AND (
            ${finishedGoodAlias}.is_visible = 1
            OR ${permissionAlias}.allocation_quantity IS NOT NULL
          )
        )
      )`
    : `AND ${finishedGoodAlias}.is_visible = 1`;

const getFinishedGoodsOrderClause = async (alias = '') => {
  const prefix = alias ? `${alias}.` : '';
  const supportsDisplayOrder = await hasColumn('finished_goods', 'display_order');

  return supportsDisplayOrder
    ? `ORDER BY (${prefix}display_order IS NULL), ${prefix}display_order ASC, ${prefix}article_code, ${prefix}color, ${prefix}id`
    : `ORDER BY ${prefix}article_code, ${prefix}color, ${prefix}id`;
};

// ─── LIST ALL ───────────────────────────────────────────────────────────────
const getAll = async (req, res, next) => {
  try {
    const { article_code } = req.query;
    const search = String(req.query.search || '').trim();
    const productId = String(req.query.id || '').trim();
    const soleCode = String(req.query.sole_code || '').trim();
    const commission = String(req.query.commission || '').trim().toLowerCase();
    const pagination = getPagePagination(req.query, {
      defaultPageSize: 50,
      maxPageSize: 200,
    });
    const userId = req.user.id;
    const userRole = req.user.role;
    const supportsPercentageAllocations = await hasColumn(
      'user_product_permissions',
      'allocation_quantity'
    );
    const supportsAllocationScope = supportsPercentageAllocations
      ? await hasColumn('user_product_permissions', 'allocation_scope')
      : false;
    const supportsAllocationPublication =
      supportsPercentageAllocations &&
      (await hasColumn('finished_goods', 'allocation_publication_status')) &&
      (await hasColumn('finished_goods', 'allocation_publish_at'));

    let sql = '';
    let params = [];

    if (userRole === 'ADMIN' || userRole === 'CO_ADMIN' || userRole === 'MEMBER') {
      sql = `SELECT * FROM finished_goods WHERE is_deleted = 0`;

      if (article_code) {
        sql += ` AND article_code LIKE ?`;
        params.push(`%${article_code}%`);
      }
      if (productId) {
        sql += ` AND CAST(id AS CHAR) LIKE ?`;
        params.push(`%${productId}%`);
      }
      if (soleCode) {
        sql += ` AND sole_code = ?`;
        params.push(soleCode);
      }
      if (commission === 'commission' || commission === 'non_commission') {
        sql += ` AND is_commission = ?`;
        params.push(commission === 'commission' ? 1 : 0);
      }

      if (search) {
        sql += ` AND (
          name LIKE ?
          OR article_code LIKE ?
          OR sole_code LIKE ?
          OR color LIKE ?
        )`;
        const pattern = `%${search}%`;
        params.push(pattern, pattern, pattern, pattern);
      }

    } else if (userRole === 'USER' || userRole === 'ELDER') {
      sql = `
        SELECT fg.*
        FROM finished_goods fg
        INNER JOIN user_product_permissions upp
          ON upp.finished_good_id = fg.id
        WHERE upp.user_id = ?
          AND upp.can_view = 1
          ${getAllocationPublicationVisibilitySql(
            supportsAllocationPublication,
            'fg',
            'upp'
          )}
          AND fg.is_deleted = 0
          AND NOT EXISTS (
            SELECT 1 FROM user_product_permissions deny
            WHERE deny.finished_good_id = fg.id
              AND deny.user_id = ?
              AND deny.can_view = 0
          )
          ${supportsPercentageAllocations ? supportsAllocationScope ? `AND (
            NOT EXISTS (
              SELECT 1 FROM user_product_permissions allocated
              WHERE allocated.finished_good_id = fg.id
                AND allocated.allocation_quantity IS NOT NULL
                AND COALESCE(allocated.allocation_scope, 'EXCLUSIVE') = 'EXCLUSIVE'
            )
            OR (
              upp.allocation_quantity IS NOT NULL
              AND COALESCE(upp.allocation_scope, 'EXCLUSIVE') = 'EXCLUSIVE'
            )
          )` : `AND (
            NOT EXISTS (
              SELECT 1 FROM user_product_permissions allocated
              WHERE allocated.finished_good_id = fg.id
                AND allocated.allocation_quantity IS NOT NULL
            )
            OR upp.allocation_quantity IS NOT NULL
          )` : ''}
      `;

      params.push(userId, userId);

      if (article_code) {
        sql += ` AND fg.article_code LIKE ?`;
        params.push(`%${article_code}%`);
      }
      if (productId) {
        sql += ` AND CAST(fg.id AS CHAR) LIKE ?`;
        params.push(`%${productId}%`);
      }
      if (soleCode) {
        sql += ` AND fg.sole_code = ?`;
        params.push(soleCode);
      }
      if (commission === 'commission' || commission === 'non_commission') {
        sql += ` AND fg.is_commission = ?`;
        params.push(commission === 'commission' ? 1 : 0);
      }

      if (search) {
        sql += ` AND (
          fg.name LIKE ?
          OR fg.article_code LIKE ?
          OR fg.sole_code LIKE ?
          OR fg.color LIKE ?
        )`;
        const pattern = `%${search}%`;
        params.push(pattern, pattern, pattern, pattern);
      }

    } else {
      return res.json({ success: true, count: 0, data: [] });
    }

    const countSql = `SELECT COUNT(*) AS total FROM (${sql}) filtered_products`;
    const orderClause = await getFinishedGoodsOrderClause(
      userRole === 'USER' || userRole === 'ELDER' ? 'fg' : ''
    );
    const paginatedSql = `${sql} ${orderClause}${
      pagination.enabled ? ' LIMIT ? OFFSET ?' : ''
    }`;
    const [rowResult, countResult] = await Promise.all([
      query(
        paginatedSql,
        pagination.enabled
          ? [...params, pagination.pageSize, pagination.offset]
          : params
      ),
      pagination.enabled
        ? query(countSql, params)
        : Promise.resolve(null),
    ]);
    let rows = rowResult.rows || rowResult;

    const supportsOfferAudience = await hasColumn('finished_goods', 'offer_all_users');
    const supportsOfferUsers = await hasTable('finished_good_offer_users');
    const supportsOfferUserQuantity = supportsOfferUsers
      ? await hasColumn('finished_good_offer_users', 'display_quantity')
      : false;
    const supportsOfferUserPercentage = supportsOfferUsers
      ? await hasColumn('finished_good_offer_users', 'display_percentage')
      : false;
    if (supportsOfferAudience && supportsOfferUsers && rows.length) {
      const productIds = rows.map((row) => Number(row.id));
      const placeholders = productIds.map(() => '?').join(',');
      const audienceRows = await query(
        `SELECT finished_good_id, user_id${supportsOfferUserQuantity ? ', display_quantity' : ''}${supportsOfferUserPercentage ? ', display_percentage' : ''}
         FROM finished_good_offer_users WHERE finished_good_id IN (${placeholders})`,
        productIds
      );
      const audienceByProduct = new Map();
      audienceRows.forEach((row) => {
        const id = Number(row.finished_good_id);
        if (!audienceByProduct.has(id)) audienceByProduct.set(id, []);
        audienceByProduct.get(id).push({
          user_id: Number(row.user_id),
          display_quantity: supportsOfferUserQuantity ? Number(row.display_quantity || DEFAULT_DISPLAY_QUANTITY) : DEFAULT_DISPLAY_QUANTITY,
          display_percentage: supportsOfferUserPercentage && row.display_percentage !== null ? Number(row.display_percentage) : null,
        });
      });

      rows = rows.map((row) => {
        const offerTargets = audienceByProduct.get(Number(row.id)) || [];
        const targetUserIds = offerTargets.map((target) => target.user_id);
        if (userRole === 'ADMIN' || userRole === 'CO_ADMIN') {
          return { ...row, offer_target_user_ids: targetUserIds, offer_targets: offerTargets };
        }
        const userTarget = offerTargets.find((target) => target.user_id === Number(userId));
        const canSeeOffer = Number(row.offer_all_users) === 1 || Boolean(userTarget);
        return canSeeOffer
          ? { ...row, offer_display_quantity: userTarget?.display_quantity ?? null }
          : { ...row, offer_enabled: 0, offer_price: null, offer_label: null, offer_ends_at: null, offer_display_quantity: null };
      });
    }

    if (
      ['ADMIN', 'CO_ADMIN'].includes(userRole) &&
      rows.length &&
      (await hasOfferCampaignSchema())
    ) {
      const campaignIds = [
        ...new Set(
          rows
            .map((row) => Number(row.offer_campaign_id || 0))
            .filter((campaignId) => campaignId > 0)
        ),
      ];
      if (campaignIds.length) {
        const campaigns = await query(
          `SELECT id, stock_quantity_snapshot, pairs_per_carton_snapshot,
                  status, created_at, ended_at
           FROM finished_good_offer_campaigns
           WHERE id IN (${campaignIds.map(() => '?').join(',')})`,
          campaignIds
        );
        const campaignById = new Map(
          campaigns.rows.map((campaign) => [Number(campaign.id), campaign])
        );
        rows = rows.map((row) => {
          const campaign = campaignById.get(Number(row.offer_campaign_id));
          return campaign
            ? {
                ...row,
                offer_stock_quantity_snapshot: Number(
                  campaign.stock_quantity_snapshot || 0
                ),
                offer_pairs_per_carton_snapshot:
                  campaign.pairs_per_carton_snapshot === null
                    ? null
                    : Number(campaign.pairs_per_carton_snapshot),
                offer_campaign_status: campaign.status,
                offer_campaign_started_at: campaign.created_at,
                offer_campaign_ended_at: campaign.ended_at,
              }
            : row;
        });
      }
    }

    return res.json({
      success: true,
      count: rows.length,
      data: rows,
      ...(pagination.enabled
        ? {
            pagination: getPaginationMeta(
              pagination,
              countResult?.rows?.[0]?.total
            ),
          }
        : {}),
    });

  } catch (err) {
    next(err);
  }
};

const getFilters = async (req, res, next) => {
  try {
    const userRole = String(req.user?.role || '').toUpperCase();
    const userId = Number(req.user?.id);
    let sql = '';
    let params = [];
    const supportsAllocationPublication =
      (await hasColumn('user_product_permissions', 'allocation_quantity')) &&
      (await hasColumn('finished_goods', 'allocation_publication_status')) &&
      (await hasColumn('finished_goods', 'allocation_publish_at'));

    if (['ADMIN', 'CO_ADMIN', 'MEMBER'].includes(userRole)) {
      sql = `SELECT DISTINCT sole_code
             FROM finished_goods
             WHERE is_deleted = 0
               AND NULLIF(TRIM(sole_code), '') IS NOT NULL
             ORDER BY sole_code`;
    } else if (['USER', 'ELDER'].includes(userRole)) {
      sql = `SELECT DISTINCT fg.sole_code
             FROM finished_goods fg
             JOIN user_product_permissions upp
               ON upp.finished_good_id = fg.id
              AND upp.user_id = ?
              AND upp.can_view = 1
             WHERE fg.is_deleted = 0
               ${getAllocationPublicationVisibilitySql(
                 supportsAllocationPublication,
                 'fg',
                 'upp'
               )}
               AND NULLIF(TRIM(fg.sole_code), '') IS NOT NULL
             ORDER BY fg.sole_code`;
      params = [userId];
    } else {
      return res.json({ success: true, data: { series: [] } });
    }

    const rows = await query(sql, params);
    return res.json({
      success: true,
      data: {
        series: rows.map((row) => row.sole_code).filter(Boolean),
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET ONE ────────────────────────────────────────────────────────────────
const getOne = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;
    const supportsPercentageAllocations = await hasColumn(
      'user_product_permissions',
      'allocation_quantity'
    );
    const supportsAllocationScope = supportsPercentageAllocations
      ? await hasColumn('user_product_permissions', 'allocation_scope')
      : false;
    const supportsAllocationPublication =
      supportsPercentageAllocations &&
      (await hasColumn('finished_goods', 'allocation_publication_status')) &&
      (await hasColumn('finished_goods', 'allocation_publish_at'));

    let sql;
    let params = [req.params.id];

    if (userRole === 'ADMIN' || userRole === 'CO_ADMIN' || userRole === 'MEMBER') {
      sql = `SELECT * FROM finished_goods WHERE id = ?`;

    } else {
      sql = `
        SELECT fg.*
        FROM finished_goods fg
        INNER JOIN user_product_permissions upp
          ON upp.finished_good_id = fg.id
        WHERE fg.id = ?
          AND upp.user_id = ?
          AND upp.can_view = 1
          ${getAllocationPublicationVisibilitySql(
            supportsAllocationPublication,
            'fg',
            'upp'
          )}
          AND NOT EXISTS (
            SELECT 1 FROM user_product_permissions deny
            WHERE deny.finished_good_id = fg.id
              AND deny.user_id = ?
              AND deny.can_view = 0
          )
          ${supportsPercentageAllocations ? supportsAllocationScope ? `AND (
            NOT EXISTS (
              SELECT 1 FROM user_product_permissions allocated
              WHERE allocated.finished_good_id = fg.id
                AND allocated.allocation_quantity IS NOT NULL
                AND COALESCE(allocated.allocation_scope, 'EXCLUSIVE') = 'EXCLUSIVE'
            )
            OR (
              upp.allocation_quantity IS NOT NULL
              AND COALESCE(upp.allocation_scope, 'EXCLUSIVE') = 'EXCLUSIVE'
            )
          )` : `AND (
            NOT EXISTS (
              SELECT 1 FROM user_product_permissions allocated
              WHERE allocated.finished_good_id = fg.id
                AND allocated.allocation_quantity IS NOT NULL
            )
            OR upp.allocation_quantity IS NOT NULL
          )` : ''}
      `;
      params.push(userId, userId);
    }

    const rows = await query(sql, params);

    if (!rows || rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found or access denied'
      });
    }

    return res.json({ success: true, data: rows[0] });

  } catch (err) {
    next(err);
  }
};

// ─── CREATE ────────────────────────────────────────────────────────────────
const create = async (req, res, next) => {
  try {
    const {
      name,
      article_code,
      sole_code,
      color,
      size,
      unit,
      quantity,
      price,
      india_price,
      is_commission,
      n_classification,
      min_quantity,
      inner_box_per_pair,
      inner_boxes_per_outer_box
    } = req.body;

    const image_url = req.file ? `/uploads/${req.file.filename}` : null;

    const supportsDisplayOrder = await hasColumn('finished_goods', 'display_order');
    const supportsDisplayQuantity = await hasColumn('finished_goods', 'display_quantity');
    const supportsCommissionFlag = await hasColumn('finished_goods', 'is_commission');
    const supportsNClassification = await hasColumn('finished_goods', 'n_classification');
    const supportsIndiaPrice = await hasColumn('finished_goods', 'india_price');
    const parsedIndiaPrice =
      india_price === undefined || india_price === null || india_price === ''
        ? null
        : Number(india_price);

    if (parsedIndiaPrice !== null && (!Number.isFinite(parsedIndiaPrice) || parsedIndiaPrice < 0)) {
      return res.status(400).json({
        success: false,
        message: 'India price must be empty, 0, or more.',
      });
    }
    if (parsedIndiaPrice !== null && !supportsIndiaPrice) {
      return res.status(400).json({
        success: false,
        message: 'India pricing requires sql/add-finished-good-india-price.sql.',
      });
    }
    let nextDisplayOrder = null;

    if (supportsDisplayOrder) {
      const orderRows = await query(
        `SELECT COALESCE(MAX(display_order), 0) + 1 AS next_display_order FROM finished_goods`
      );
      nextDisplayOrder = orderRows[0]?.next_display_order || 1;
    }

    const baseColumns = [
      'name',
      'article_code',
      'sole_code',
      'color',
      'size',
      'unit',
      'quantity',
      'price',
      'min_quantity',
      'inner_box_per_pair',
      'inner_boxes_per_outer_box',
      'image_url',
      'is_visible',
    ];
    const baseValues = [
      name,
      article_code,
      sole_code || null,
      color || null,
      size || null,
      unit || 'pairs',
      Number(quantity || 0),
      Number(price || 0),
      min_quantity || 5,
      Number(inner_box_per_pair || 1),
      inner_boxes_per_outer_box ? Number(inner_boxes_per_outer_box) : null,
      image_url,
      0,
    ];

    if (supportsDisplayOrder) {
      baseColumns.push('display_order');
      baseValues.push(nextDisplayOrder);
    }

    if (supportsDisplayQuantity) {
      baseColumns.push('display_quantity');
      baseValues.push(getDisplayQuantityLimit(quantity));
    }

    if (supportsCommissionFlag) {
      baseColumns.push('is_commission');
      baseValues.push(normalizeCommissionFlag(is_commission));
    }

    if (n_classification && !supportsNClassification) {
      return res.status(400).json({
        success: false,
        message: 'N1/N2 classification requires sql/add-finished-good-n-classification.sql.',
      });
    }

    if (supportsNClassification) {
      baseColumns.push('n_classification');
      baseValues.push(normalizeNClassification(n_classification));
    }

    if (supportsIndiaPrice) {
      baseColumns.push('india_price');
      baseValues.push(parsedIndiaPrice);
    }

    const { columns, values } = await appendFiscalInsertFields('finished_goods', baseColumns, baseValues);
    const sql = `
      INSERT INTO finished_goods (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})
    `;

    const rows = await query(sql, values);
    const product = {
      id: rows.insertId,
      name,
      article_code,
      color,
      size,
      unit: unit || 'pairs',
    };

    await auditLog({
      ...getActor(req),
      actionType: 'CREATE',
      module: 'finished_goods',
      entity_type: 'finished_good',
      entity_id: rows.insertId,
      entityName: getProductName(product),
      description: `Created finished good ${getProductName(product)}`,
      metadata: product,
    });

    return res.status(201).json({
      success: true,
      id: rows.insertId
    });

  } catch (err) {
    next(err);
  }
};

// ─── UPDATE ────────────────────────────────────────────────────────────────
const update = async (req, res, next) => {
  try {
    const {
      name,
      article_code,
      sole_code,
      color,
      size,
      unit,
      price,
      india_price,
      is_commission,
      n_classification,
      min_quantity,
      inner_box_per_pair,           
      inner_boxes_per_outer_box
    } = req.body;
    const supportsCommissionFlag = await hasColumn('finished_goods', 'is_commission');
    const supportsNClassification = await hasColumn('finished_goods', 'n_classification');
    const supportsIndiaPrice = await hasColumn('finished_goods', 'india_price');
    if (
      india_price !== undefined &&
      india_price !== null &&
      india_price !== '' &&
      !supportsIndiaPrice
    ) {
      return res.status(400).json({
        success: false,
        message: 'India pricing requires sql/add-finished-good-india-price.sql.',
      });
    }

    const existingRows = await query(
      'SELECT id, name, article_code, color, size, unit FROM finished_goods WHERE id = ? AND is_deleted = 0',
      [req.params.id]
    );

    if (!existingRows.rows.length) {
      return res.status(404).json({ success: false, message: 'Not found' });
    }

    const image_url = req.file
      ? `/uploads/${req.file.filename}`
      : null;

    let sql = `
      UPDATE finished_goods
      SET name = ?,
          article_code = ?,
          sole_code = ?,
          color = ?,
          size = ?,
          unit = ?,
          price = ?,
          min_quantity = ?,
          inner_box_per_pair = ?,
          inner_boxes_per_outer_box = ?
    `;

    const parsedOuterBox =
  inner_boxes_per_outer_box !== undefined &&
  inner_boxes_per_outer_box !== null &&
  inner_boxes_per_outer_box !== ""
    ? Number(inner_boxes_per_outer_box)
    : null;

    const params = [
      name,
      article_code,
      sole_code || null,
      color || null,
      size || null,
      unit || 'pairs',
      Number(price || 0),
      min_quantity || 5,
      Number(inner_box_per_pair || 1),
      parsedOuterBox,

    ];

    if (supportsCommissionFlag) {
      sql += `, is_commission = ?`;
      params.push(normalizeCommissionFlag(is_commission));
    }

    if (n_classification && !supportsNClassification) {
      return res.status(400).json({
        success: false,
        message: 'N1/N2 classification requires sql/add-finished-good-n-classification.sql.',
      });
    }

    if (supportsNClassification) {
      sql += `, n_classification = ?`;
      params.push(normalizeNClassification(n_classification));
    }

    if (supportsIndiaPrice) {
      const parsedIndiaPrice =
        india_price === undefined || india_price === null || india_price === ''
          ? null
          : Number(india_price);
      if (parsedIndiaPrice !== null && (!Number.isFinite(parsedIndiaPrice) || parsedIndiaPrice < 0)) {
        return res.status(400).json({
          success: false,
          message: 'India price must be empty, 0, or more.',
        });
      }
      sql += `, india_price = ?`;
      params.push(parsedIndiaPrice);
    }

    if (image_url) {
      sql += `, image_url = ?`;
      params.push(image_url);
    }

    sql += ` WHERE id = ?`;
    params.push(req.params.id);

    const result = await query(sql, params);

    if (!result || result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Not found' });
    }

    const updatedProduct = {
      id: Number(req.params.id),
      name,
      article_code,
      color,
      size,
      unit: unit || 'pairs',
    };

    await auditLog({
      ...getActor(req),
      actionType: 'UPDATE',
      module: 'finished_goods',
      entity_type: 'finished_good',
      entity_id: req.params.id,
      entityName: getProductName(updatedProduct),
      description: `Edited finished good ${getProductName(updatedProduct)}`,
      metadata: {
        before: existingRows.rows[0],
        after: updatedProduct,
      },
    });

    return res.json({ success: true });

  } catch (err) {
    next(err);
  }
};
// ─── DELETE ────────────────────────────────────────────────────────────────
const remove = async (req, res, next) => {
   try {
    const { id } = req.params;
    const productRows = await query(
      'SELECT id, name, article_code, color, size, unit FROM finished_goods WHERE id = ?',
      [id]
    );

    const result = await query(
      "UPDATE finished_goods SET is_deleted = 1 WHERE id = ?",
      [id]
    );

    if (!result || result.affectedRows === 0){
      return res.status(404).json({
        success: false,
        message: "Item not found",
      });
    }

    const product = productRows.rows[0] || { id };
    await auditLog({
      ...getActor(req),
      actionType: 'DELETE',
      module: 'finished_goods',
      entity_type: 'finished_good',
      entity_id: id,
      entityName: getProductName(product),
      description: `Deleted finished good ${getProductName(product)}`,
      metadata: product,
    });

    res.json({
      success: true,
      message: "Item moved to deleted state",
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

// ─── VISIBILITY ────────────────────────────────────────────────────────────
const setVisibility = async (req, res, next) => {
  try {
    const { is_visible } = req.body;
    const productRows = await query(
      'SELECT id, name, article_code, color, size, unit, is_visible FROM finished_goods WHERE id = ? AND is_deleted = 0',
      [req.params.id]
    );

    if (!productRows.rows.length) {
      return res.status(404).json({ success: false });
    }

    const result = await query(
      `UPDATE finished_goods SET is_visible = ? WHERE id = ?`,
      [is_visible ? 1 : 0, req.params.id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false });
    }

    clearCache();

    const product = productRows.rows[0];
    const actionType = is_visible ? 'RELEASE_HOLD' : 'PLACE_ON_HOLD';
    await auditLog({
      ...getActor(req),
      actionType,
      module: 'product_visibility',
      entity_type: 'finished_good',
      entity_id: req.params.id,
      entityName: getProductName(product),
      description: `${is_visible ? 'Released hold for' : 'Placed on hold'} product ${getProductName(product)}`,
      metadata: {
        product,
        previous_visibility: Number(product.is_visible || 0),
        new_visibility: is_visible ? 1 : 0,
      },
    });

    return res.json({ success: true });

  } catch (err) {
    next(err);
  }
};

// ─── DISPLAY QUANTITY ──────────────────────────────────────────────────────
const setDisplayQuantity = async (req, res, next) => {
  try {
    const supportsDisplayQuantity = await hasColumn('finished_goods', 'display_quantity');

    if (!supportsDisplayQuantity) {
      return res.status(400).json({
        success: false,
        message: 'Display quantity is not enabled yet. Run sql/add-finished-good-display-quantity.sql first.',
      });
    }

    const displayQuantity = Number(req.body.display_quantity);

    if (!Number.isFinite(displayQuantity) || displayQuantity < 0) {
      return res.status(400).json({
        success: false,
        message: 'Display quantity must be 0 or more.',
      });
    }

    const productRows = await query(
      'SELECT id, quantity FROM finished_goods WHERE id = ? AND is_deleted = 0',
      [req.params.id]
    );

    if (!productRows.rows.length) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const physicalQuantity = Math.floor(Number(productRows.rows[0].quantity || 0));
    const savedDisplayQuantity = Math.min(Math.floor(displayQuantity), getDisplayQuantityLimit(physicalQuantity));
    const result = await query(
      `UPDATE finished_goods SET display_quantity = ? WHERE id = ? AND is_deleted = 0`,
      [savedDisplayQuantity, req.params.id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    return res.json({
      success: true,
      data: {
        id: Number(req.params.id),
        display_quantity: savedDisplayQuantity,
      },
    });
  } catch (err) {
    next(err);
  }
};

const resetDisplayQuantities = async (req, res, next) => {
  try {
    const supportsDisplayQuantity = await hasColumn('finished_goods', 'display_quantity');

    if (!supportsDisplayQuantity) {
      return res.status(400).json({
        success: false,
        message: 'Display quantity is not enabled yet. Run sql/add-finished-good-display-quantity.sql first.',
      });
    }

    const result = await query(
      `UPDATE finished_goods
       SET display_quantity = LEAST(GREATEST(FLOOR(COALESCE(quantity, 0)), 0), ?)
       WHERE is_deleted = 0`,
      [DEFAULT_DISPLAY_QUANTITY]
    );

    await auditLog({
      ...getActor(req),
      actionType: 'UPDATE',
      module: 'product_display',
      entity_type: 'finished_good',
      entity_id: null,
      entityName: 'Finished goods display quantity',
      description: `Reset user-visible quantity to actual stock up to ${DEFAULT_DISPLAY_QUANTITY}`,
      metadata: {
        display_quantity_max: DEFAULT_DISPLAY_QUANTITY,
        affected_rows: result.affectedRows || 0,
      },
    });

    return res.json({
      success: true,
      message: `Products now show actual stock up to ${DEFAULT_DISPLAY_QUANTITY} pairs.`,
      data: {
        display_quantity_max: DEFAULT_DISPLAY_QUANTITY,
        affected_rows: result.affectedRows || 0,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── PRICE ─────────────────────────────────────────────────────────────────
const setPrice = async (req, res, next) => {
  try {
    const hasNprPrice = req.body.price !== undefined;
    const hasIndiaPrice = req.body.india_price !== undefined;
    const price = hasNprPrice ? Number(req.body.price) : null;
    const indiaPrice =
      hasIndiaPrice && req.body.india_price !== null && req.body.india_price !== ''
        ? Number(req.body.india_price)
        : null;

    if (!hasNprPrice && !hasIndiaPrice) {
      return res.status(400).json({
        success: false,
        message: 'At least one price is required.',
      });
    }

    if (hasNprPrice && (!Number.isFinite(price) || price < 0)) {
      return res.status(400).json({
        success: false,
        message: 'Nepal price must be 0 or more.',
      });
    }

    if (indiaPrice !== null && (!Number.isFinite(indiaPrice) || indiaPrice < 0)) {
      return res.status(400).json({
        success: false,
        message: 'India price must be empty, 0, or more.',
      });
    }

    const supportsIndiaPrice = await hasColumn('finished_goods', 'india_price');
    if (hasIndiaPrice && !supportsIndiaPrice) {
      return res.status(400).json({
        success: false,
        message: 'India pricing requires sql/add-finished-good-india-price.sql.',
      });
    }

    const savedPrice = hasNprPrice ? Math.round(price * 100) / 100 : null;
    const savedIndiaPrice =
      indiaPrice === null ? null : Math.round(indiaPrice * 100) / 100;
    const updates = [];
    const params = [];

    if (hasNprPrice) {
      updates.push('price = ?');
      params.push(savedPrice);
    }
    if (hasIndiaPrice) {
      updates.push('india_price = ?');
      params.push(savedIndiaPrice);
    }
    params.push(req.params.id);

    const result = await query(
      `UPDATE finished_goods SET ${updates.join(', ')} WHERE id = ? AND is_deleted = 0`,
      params
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    clearCache();
    return res.json({
      success: true,
      data: {
        id: Number(req.params.id),
        ...(hasNprPrice ? { price: savedPrice } : {}),
        ...(hasIndiaPrice ? { india_price: savedIndiaPrice } : {}),
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── DISPLAY ORDER ─────────────────────────────────────────────────────────
const setDisplayOrder = async (req, res, next) => {
  try {
    const supportsDisplayOrder = await hasColumn('finished_goods', 'display_order');

    if (!supportsDisplayOrder) {
      return res.status(400).json({
        success: false,
        message: 'Product ordering is not enabled yet. Run sql/add-finished-good-display-order.sql first.',
      });
    }

    const orderedIds = Array.isArray(req.body.ordered_ids)
      ? req.body.ordered_ids.map((id) => Number(id)).filter((id) => id > 0)
      : [];

    if (!orderedIds.length) {
      return res.status(400).json({
        success: false,
        message: 'ordered_ids must contain at least one product id.',
      });
    }

    const caseSql = orderedIds.map(() => 'WHEN ? THEN ?').join(' ');
    const placeholders = orderedIds.map(() => '?').join(', ');
    const caseParams = orderedIds.flatMap((id, index) => [id, index + 1]);

    await query(
      `UPDATE finished_goods
       SET display_order = CASE id ${caseSql} ELSE display_order END
       WHERE id IN (${placeholders}) AND is_deleted = 0`,
      [...caseParams, ...orderedIds]
    );

    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ─── DASHBOARD FEATURED ─────────────────────────────────────────────────────
const setDashboardFeatured = async (req, res, next) => {
  try {
    const supportsDashboardFeatured = await hasColumn('finished_goods', 'dashboard_featured');
    const supportsDashboardFeaturedOrder = await hasColumn('finished_goods', 'dashboard_featured_order');

    if (!supportsDashboardFeatured || !supportsDashboardFeaturedOrder) {
      return res.status(400).json({
        success: false,
        message: 'Dashboard featured products are not enabled yet. Run sql/add-dashboard-featured-products.sql first.',
      });
    }

    const orderedIds = Array.isArray(req.body.ordered_ids)
      ? [...new Set(req.body.ordered_ids.map((id) => Number(id)).filter((id) => id > 0))].slice(0, 5)
      : [];

    await query(
      `UPDATE finished_goods
       SET dashboard_featured = 0,
           dashboard_featured_order = NULL
       WHERE is_deleted = 0`
    );

    if (orderedIds.length) {
      const caseSql = orderedIds.map(() => 'WHEN ? THEN ?').join(' ');
      const placeholders = orderedIds.map(() => '?').join(', ');
      const caseParams = orderedIds.flatMap((id, index) => [id, index + 1]);

      await query(
        `UPDATE finished_goods
         SET dashboard_featured = 1,
             dashboard_featured_order = CASE id ${caseSql} ELSE dashboard_featured_order END
         WHERE id IN (${placeholders}) AND is_deleted = 0`,
        [...caseParams, ...orderedIds]
      );
    }

    clearCache();

    await auditLog({
      ...getActor(req),
      actionType: 'UPDATE',
      module: 'product_display',
      entity_type: 'finished_good',
      entity_id: null,
      entityName: 'Dashboard featured products',
      description: `Updated dashboard featured carousel products`,
      metadata: { ordered_ids: orderedIds },
    });

    return res.json({
      success: true,
      data: { ordered_ids: orderedIds },
    });
  } catch (err) {
    next(err);
  }
};

// ─── DASHBOARD CUSTOM CAROUSEL SLIDES ──────────────────────────────────────
const getDashboardCarouselSlides = async (req, res, next) => {
  try {
    if (!(await hasTable('dashboard_carousel_slides'))) {
      return res.json({ success: true, data: [] });
    }

    const canManage = ['ADMIN', 'CO_ADMIN'].includes(req.user?.role);
    const rows = await query(
      `SELECT id, title, image_url, display_order, is_active, created_at
       FROM dashboard_carousel_slides
       ${canManage ? '' : 'WHERE is_active = 1'}
       ORDER BY display_order ASC, id ASC`
    );
    return res.json({ success: true, data: rows });
  } catch (err) {
    next(err);
  }
};

const createDashboardCarouselSlide = async (req, res, next) => {
  try {
    if (!(await hasTable('dashboard_carousel_slides'))) {
      return res.status(400).json({
        success: false,
        message: 'Custom carousel images are not enabled yet. Run sql/add-dashboard-carousel-slides.sql first.',
      });
    }
    const imageUrl = getImagePath(req);
    if (!imageUrl) {
      return res.status(400).json({ success: false, message: 'Choose an image to upload.' });
    }

    const title = String(req.body.title || '').trim() || null;
    const nextOrder = Number((await query(
      'SELECT COALESCE(MAX(display_order), 0) + 1 AS next_order FROM dashboard_carousel_slides'
    ))[0]?.next_order || 1);
    const rows = await query(
      `INSERT INTO dashboard_carousel_slides
         (title, image_url, display_order, is_active, created_by)
       VALUES (?, ?, ?, 1, ?)`,
      [title, imageUrl, nextOrder, req.user?.id || null]
    );

    clearCache();
    await auditLog({
      ...getActor(req), actionType: 'CREATE', module: 'product_display',
      entity_type: 'dashboard_carousel_slide', entity_id: rows.insertId,
      entityName: title || 'Custom dashboard carousel image',
      description: 'Uploaded a custom dashboard carousel image', metadata: { image_url: imageUrl },
    });
    return res.status(201).json({ success: true, data: { id: rows.insertId, title, image_url: imageUrl } });
  } catch (err) {
    next(err);
  }
};

const removeDashboardCarouselSlide = async (req, res, next) => {
  try {
    if (!(await hasTable('dashboard_carousel_slides'))) {
      return res.status(400).json({ success: false, message: 'Custom carousel images are not enabled yet.' });
    }
    const id = Number(req.params.id);
    const existing = (await query('SELECT id, title FROM dashboard_carousel_slides WHERE id = ?', [id]))[0];
    if (!existing) return res.status(404).json({ success: false, message: 'Custom carousel image not found.' });
    await query('DELETE FROM dashboard_carousel_slides WHERE id = ?', [id]);
    clearCache();
    await auditLog({
      ...getActor(req), actionType: 'DELETE', module: 'product_display',
      entity_type: 'dashboard_carousel_slide', entity_id: id,
      entityName: existing.title || 'Custom dashboard carousel image',
      description: 'Removed a custom dashboard carousel image', metadata: {},
    });
    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ─── OFFER ALLOCATION HISTORY ──────────────────────────────────────────────
const getOfferAllocationHistory = async (req, res, next) => {
  try {
    if (!(await hasOfferCampaignSchema())) {
      return res.status(400).json({
        success: false,
        message:
          'Offer history requires sql/add-offer-campaign-allowances.sql.',
      });
    }

    const [allocationResult, purchaseResult] = await Promise.all([
      query(
        `SELECT campaign.id AS offer_campaign_id,
                campaign.finished_good_id,
                campaign.offer_label,
                campaign.status AS campaign_status,
                campaign.created_at AS campaign_started_at,
                campaign.offer_ends_at AS campaign_planned_end_at,
                campaign.ended_at AS campaign_ended_at,
                campaign.stock_quantity_snapshot AS offer_starting_pairs,
                campaign.pairs_per_carton_snapshot AS pairs_per_carton,
                audience.user_id,
                audience.display_quantity AS assigned_pairs,
                audience.display_percentage AS assigned_percentage,
                account.name AS user_name,
                account.email AS user_email,
                product.name AS product_name,
                product.article_code,
                product.sole_code,
                product.color,
                product.size
         FROM finished_good_offer_campaigns campaign
         JOIN finished_good_offer_campaign_users audience
           ON audience.campaign_id = campaign.id
         JOIN users account ON account.id = audience.user_id
         JOIN finished_goods product ON product.id = campaign.finished_good_id
         ORDER BY campaign.created_at DESC, campaign.id DESC, account.name`
      ),
      query(
        `SELECT item.offer_campaign_id,
                item.finished_good_id,
                customer.id AS user_id,
                customer.name AS user_name,
                customer.email AS user_email,
                product.name AS product_name,
                product.article_code,
                product.sole_code,
                product.color,
                product.size,
                COALESCE(campaign.offer_label, MAX(item.offer_label_snapshot), 'Legacy offer') AS offer_label,
                COALESCE(campaign.status, 'LEGACY') AS campaign_status,
                COALESCE(campaign.created_at, MIN(orders.created_at)) AS campaign_started_at,
                campaign.offer_ends_at AS campaign_planned_end_at,
                campaign.ended_at AS campaign_ended_at,
                COALESCE(campaign.stock_quantity_snapshot, 0) AS offer_starting_pairs,
                COALESCE(campaign.pairs_per_carton_snapshot, MAX(item.offer_pairs_per_carton_snapshot), MAX(product.inner_boxes_per_outer_box)) AS pairs_per_carton,
                SUM(CASE WHEN orders.status = 'CANCELLED' THEN item.qty_ordered ELSE 0 END) AS cancelled_pairs,
                SUM(CASE WHEN orders.status NOT IN ('CANCELLED', 'BOOKED') THEN item.qty_ordered ELSE 0 END) AS ordered_pairs,
                COUNT(DISTINCT CASE WHEN orders.status NOT IN ('CANCELLED', 'BOOKED') THEN orders.id END) AS order_count,
                MIN(orders.created_at) AS first_order_at,
                MAX(orders.created_at) AS last_order_at
         FROM order_items item
         JOIN orders ON orders.id = item.order_id
         LEFT JOIN finished_good_offer_campaigns campaign
           ON campaign.id = item.offer_campaign_id
         JOIN finished_goods product ON product.id = item.finished_good_id
         LEFT JOIN users customer ON customer.id = orders.created_by
         WHERE item.ordered_from_offer = 1
         GROUP BY item.offer_campaign_id, item.finished_good_id,
                  customer.id, customer.name, customer.email,
                  product.name, product.article_code, product.sole_code,
                  product.color, product.size, campaign.offer_label,
                  campaign.status, campaign.created_at,
                  campaign.offer_ends_at, campaign.ended_at,
                  campaign.stock_quantity_snapshot,
                  campaign.pairs_per_carton_snapshot
         ORDER BY campaign.created_at DESC, campaign.id DESC, customer.name`
      ),
    ]);

    const historyByKey = new Map();
    const makeKey = (row) =>
      `${Number(row.offer_campaign_id)}::${Number(
        row.finished_good_id
      )}::${Number(row.user_id)}`;

    allocationResult.forEach((row) => {
      historyByKey.set(makeKey(row), {
        ...row,
        offer_campaign_id: Number(row.offer_campaign_id),
        finished_good_id: Number(row.finished_good_id),
        user_id: Number(row.user_id),
        offer_starting_pairs: Number(row.offer_starting_pairs || 0),
        pairs_per_carton: Number(row.pairs_per_carton || 0),
        assigned_pairs: Number(row.assigned_pairs || 0),
        assigned_percentage:
          row.assigned_percentage === null
            ? null
            : Number(row.assigned_percentage),
        ordered_pairs: 0,
        cancelled_pairs: 0,
        order_count: 0,
        first_order_at: null,
        last_order_at: null,
      });
    });

    purchaseResult.forEach((row) => {
      const key = makeKey(row);
      const existing = historyByKey.get(key) || {
        ...row,
        offer_campaign_id: Number(row.offer_campaign_id),
        finished_good_id: Number(row.finished_good_id),
        user_id: Number(row.user_id),
        offer_starting_pairs: Number(row.offer_starting_pairs || 0),
        pairs_per_carton: Number(row.pairs_per_carton || 0),
        assigned_pairs: 0,
        assigned_percentage: null,
      };
      historyByKey.set(key, {
        ...existing,
        ordered_pairs: Number(row.ordered_pairs || 0),
        cancelled_pairs: Number(row.cancelled_pairs || 0),
        order_count: Number(row.order_count || 0),
        first_order_at: row.first_order_at || null,
        last_order_at: row.last_order_at || null,
      });
    });

    return res.json({
      success: true,
      data: [...historyByKey.values()],
    });
  } catch (err) {
    next(err);
  }
};

// ─── PRODUCT OFFER ──────────────────────────────────────────────────────────
const setOffer = async (req, res, next) => {
  try {
    const offerColumns = ['offer_enabled', 'offer_price', 'offer_label', 'offer_ends_at'];
    const supported = await Promise.all(offerColumns.map((column) => hasColumn('finished_goods', column)));

    if (supported.some((value) => !value)) {
      return res.status(400).json({
        success: false,
        message: 'Product offers are not enabled yet. Run sql/add-finished-good-offers.sql first.',
      });
    }

    const supportsOfferCampaigns = await hasOfferCampaignSchema();
    const existingRows = await query(
      `SELECT id, name, article_code, color, quantity, inner_boxes_per_outer_box,
              offer_enabled, offer_ends_at${supportsOfferCampaigns ? ', offer_campaign_id' : ''}
       FROM finished_goods WHERE id = ?`,
      [req.params.id]
    );
    const product = existingRows.rows[0];

    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    const enabled = normalizeBoolean(req.body.offer_enabled);
    const supportsOfferAllUsers = await hasColumn('finished_goods', 'offer_all_users');
    const supportsOfferUsers = await hasTable('finished_good_offer_users');
    const supportsOfferUserQuantity = supportsOfferUsers
      ? await hasColumn('finished_good_offer_users', 'display_quantity')
      : false;
    const supportsOfferUserPercentage = supportsOfferUsers
      ? await hasColumn('finished_good_offer_users', 'display_percentage')
      : false;
    const offerPrice = null;

    const offerLabel = enabled ? String(req.body.offer_label || 'Special offer').trim().slice(0, 120) : null;
    const offerEndsAt = enabled && req.body.offer_ends_at ? req.body.offer_ends_at : null;
    const offerAllUsers = !enabled || req.body.offer_all_users !== false;
    const rawTargets = Array.isArray(req.body.offer_targets)
      ? req.body.offer_targets
      : Array.isArray(req.body.offer_target_user_ids)
        ? req.body.offer_target_user_ids.map((userId) => ({ user_id: userId, display_quantity: DEFAULT_DISPLAY_QUANTITY }))
        : [];
    const targetMap = new Map();
    if (enabled && !offerAllUsers) {
      rawTargets.forEach((target) => {
        const userId = Number(target.user_id);
        const displayQuantity = Number(target.display_quantity);
        const displayPercentage = target.display_percentage === null || target.display_percentage === undefined || target.display_percentage === ''
          ? null
          : Number(target.display_percentage);
        if (userId > 0) targetMap.set(userId, { display_quantity: displayQuantity, display_percentage: displayPercentage });
      });
    }
    const offerTargets = [...targetMap.entries()].map(([user_id, target]) => ({ user_id, ...target }));
    const targetUserIds = offerTargets.map((target) => target.user_id);

    if (enabled && !offerAllUsers && !targetUserIds.length) {
      return res.status(400).json({ success: false, message: 'Select at least one user for a targeted offer.' });
    }

    if (enabled && !offerAllUsers && offerTargets.some((target) => !Number.isInteger(target.display_quantity) || target.display_quantity < 1)) {
      return res.status(400).json({ success: false, message: 'Each selected user needs a whole-number offer quantity greater than zero.' });
    }

    const percentageTargets = offerTargets.filter((target) => target.display_percentage !== null);
    if (percentageTargets.some((target) => !Number.isFinite(target.display_percentage) || target.display_percentage <= 0 || target.display_percentage > 100)) {
      return res.status(400).json({ success: false, message: 'Each offer percentage must be greater than zero and no more than 100%.' });
    }
    if (percentageTargets.reduce((sum, target) => sum + target.display_percentage, 0) > 100.00001) {
      return res.status(400).json({ success: false, message: 'Selected user percentages cannot total more than 100%.' });
    }

    if (enabled && !offerAllUsers && (!supportsOfferAllUsers || !supportsOfferUsers)) {
      return res.status(400).json({
        success: false,
        message: 'Selected-user offers require sql/add-finished-good-offer-audience.sql.',
      });
    }

    if (enabled && !offerAllUsers && !supportsOfferUserQuantity) {
      return res.status(400).json({
        success: false,
        message: 'Personalized offer quantities require sql/add-offer-user-display-quantity.sql.',
      });
    }

    if (enabled && !offerAllUsers && percentageTargets.length && !supportsOfferUserPercentage) {
      return res.status(400).json({
        success: false,
        message: 'Editable offer percentages require sql/add-offer-user-display-percentage.sql.',
      });
    }

    if (enabled && !supportsOfferCampaigns) {
      return res.status(400).json({
        success: false,
        message:
          'Cumulative offer limits require sql/add-offer-campaign-allowances.sql.',
      });
    }

    const currentOfferIsActive =
      Number(product.offer_enabled) === 1 &&
      (!product.offer_ends_at ||
        new Date(product.offer_ends_at).getTime() >= Date.now()) &&
      Number(product.offer_campaign_id || 0) > 0;
    let offerCampaignId = currentOfferIsActive
      ? Number(product.offer_campaign_id)
      : null;

    if (
      enabled &&
      !currentOfferIsActive &&
      Number(product.offer_campaign_id || 0) > 0
    ) {
      await query(
        `UPDATE finished_good_offer_campaigns
         SET status = 'ENDED', ended_at = COALESCE(ended_at, NOW())
         WHERE id = ? AND status = 'ACTIVE'`,
        [Number(product.offer_campaign_id)]
      );
    }

    if (enabled && offerCampaignId) {
      const usageRows = await query(
        `SELECT o.created_by AS user_id, COALESCE(SUM(oi.qty_ordered), 0) AS used_quantity
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE oi.offer_campaign_id = ?
           AND oi.ordered_from_offer = 1
           AND o.status NOT IN ('CANCELLED', 'BOOKED')
         GROUP BY o.created_by`,
        [offerCampaignId]
      );
      const usageByUser = new Map(
        usageRows.rows.map((row) => [
          Number(row.user_id),
          Number(row.used_quantity || 0),
        ])
      );
      const belowUsedTarget = offerTargets.find(
        (target) =>
          Number(target.display_quantity) <
          Number(usageByUser.get(Number(target.user_id)) || 0)
      );
      if (belowUsedTarget) {
        return res.status(409).json({
          success: false,
          message:
            'A user has already ordered more than the new assigned quantity. Increase that user’s quantity or start a new offer period.',
        });
      }
    }

    if (enabled && !offerCampaignId) {
      const campaignResult = await query(
        `INSERT INTO finished_good_offer_campaigns (
           finished_good_id, offer_label, offer_ends_at, offer_all_users,
           stock_quantity_snapshot, pairs_per_carton_snapshot, status, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
        [
          product.id,
          offerLabel,
          offerEndsAt,
          offerAllUsers ? 1 : 0,
          Math.max(0, Number(product.quantity || 0)),
          Number(product.inner_boxes_per_outer_box || 0) || null,
          req.user?.id || null,
        ]
      );
      offerCampaignId = Number(campaignResult.insertId);
    }

    if (enabled && offerCampaignId) {
      await query(
        `UPDATE finished_good_offer_campaigns
         SET offer_label = ?, offer_ends_at = ?, offer_all_users = ?, status = 'ACTIVE',
             ended_at = NULL
         WHERE id = ?`,
        [offerLabel, offerEndsAt, offerAllUsers ? 1 : 0, offerCampaignId]
      );
      await query(
        'DELETE FROM finished_good_offer_campaign_users WHERE campaign_id = ?',
        [offerCampaignId]
      );
      if (offerTargets.length) {
        const valuesSql = offerTargets.map(() => '(?, ?, ?, ?)').join(', ');
        await query(
          `INSERT INTO finished_good_offer_campaign_users (
             campaign_id, user_id, display_quantity, display_percentage
           ) VALUES ${valuesSql}`,
          offerTargets.flatMap((target) => [
            offerCampaignId,
            target.user_id,
            target.display_quantity,
            target.display_percentage,
          ])
        );
      }
    } else if (!enabled && Number(product.offer_campaign_id || 0) > 0) {
      await query(
        `UPDATE finished_good_offer_campaigns
         SET status = 'REMOVED', ended_at = NOW()
         WHERE id = ? AND status = 'ACTIVE'`,
        [Number(product.offer_campaign_id)]
      );
    }

    const audienceUpdate = supportsOfferAllUsers ? ', offer_all_users = ?' : '';
    const campaignUpdate = supportsOfferCampaigns ? ', offer_campaign_id = ?' : '';
    const updateParams = [enabled ? 1 : 0, enabled && offerPrice !== null ? offerPrice : null, offerLabel, offerEndsAt];
    if (supportsOfferAllUsers) updateParams.push(offerAllUsers ? 1 : 0);
    if (supportsOfferCampaigns) updateParams.push(enabled ? offerCampaignId : null);
    updateParams.push(req.params.id);

    await query(
      `UPDATE finished_goods
       SET offer_enabled = ?, offer_price = ?, offer_label = ?, offer_ends_at = ?${audienceUpdate}${campaignUpdate}
       WHERE id = ?`,
      updateParams
    );

    if (supportsOfferUsers) {
      await query('DELETE FROM finished_good_offer_users WHERE finished_good_id = ?', [req.params.id]);
    }
    if (supportsOfferUsers && offerTargets.length) {
      const percentageColumn = supportsOfferUserPercentage ? ', display_percentage' : '';
      const valuesSql = offerTargets.map(() => supportsOfferUserPercentage ? '(?, ?, ?, ?)' : '(?, ?, ?)').join(', ');
      await query(
        `INSERT INTO finished_good_offer_users (finished_good_id, user_id, display_quantity${percentageColumn}) VALUES ${valuesSql}`,
        offerTargets.flatMap((target) => supportsOfferUserPercentage
          ? [req.params.id, target.user_id, target.display_quantity, target.display_percentage]
          : [req.params.id, target.user_id, target.display_quantity])
      );
    }

    clearCache();
    await auditLog({
      ...getActor(req),
      actionType: 'UPDATE',
      module: 'finished_goods',
      entity_type: 'finished_good',
      entity_id: Number(req.params.id),
      entityName: getProductName(product),
      description: `${enabled ? 'Enabled' : 'Removed'} offer for ${getProductName(product)}`,
      metadata: { offer_enabled: enabled, offer_price: enabled ? offerPrice : null, offer_label: offerLabel, offer_ends_at: offerEndsAt, offer_all_users: offerAllUsers, offer_campaign_id: enabled ? offerCampaignId : null, offer_targets: offerTargets },
    });

    return res.json({
      success: true,
      data: { offer_enabled: enabled ? 1 : 0, offer_price: enabled ? offerPrice : null, offer_label: offerLabel, offer_ends_at: offerEndsAt, offer_all_users: offerAllUsers ? 1 : 0, offer_campaign_id: enabled ? offerCampaignId : null, offer_target_user_ids: targetUserIds, offer_targets: offerTargets },
    });
  } catch (err) {
    next(err);
  }
};

const transferOfferBalance = async (req, res, next) => {
  const client = await getClient();
  try {
    const finishedGoodId = Number(req.params.id);
    const sourceUserId = Number(req.body.source_user_id);
    const destinationUserId = Number(req.body.destination_user_id);
    const cartons = Number(req.body.cartons);
    const reason = String(req.body.reason || '').trim().slice(0, 500);

    if (
      !Number.isInteger(finishedGoodId) ||
      finishedGoodId <= 0 ||
      !Number.isInteger(sourceUserId) ||
      sourceUserId <= 0 ||
      !Number.isInteger(destinationUserId) ||
      destinationUserId <= 0 ||
      sourceUserId === destinationUserId ||
      !Number.isInteger(cartons) ||
      cartons <= 0 ||
      !reason
    ) {
      return res.status(400).json({
        success: false,
        message: 'Select two different users, enter a whole-number CTN quantity, and provide a reason.',
      });
    }

    await client.query('START TRANSACTION');
    const products = await client.query(
      `SELECT id, name, article_code, color, offer_enabled, offer_all_users,
              offer_campaign_id, inner_boxes_per_outer_box
       FROM finished_goods
       WHERE id = ? AND is_deleted = 0
       FOR UPDATE`,
      [finishedGoodId]
    );
    const product = products.rows[0];
    if (!product || Number(product.offer_enabled) !== 1 || Number(product.offer_campaign_id || 0) <= 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'This product does not have an active offer period.' });
    }
    if (Number(product.offer_all_users) === 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Balance transfers are available only for offers separated between selected users.' });
    }

    const pairsPerCarton = Number(product.inner_boxes_per_outer_box || 0);
    if (!Number.isInteger(pairsPerCarton) || pairsPerCarton <= 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'This product needs a valid pairs-per-CTN value before transferring.' });
    }
    const transferQuantity = cartons * pairsPerCarton;
    const campaignId = Number(product.offer_campaign_id);

    const campaignRows = await client.query(
      `SELECT id, stock_quantity_snapshot
       FROM finished_good_offer_campaigns
       WHERE id = ? AND finished_good_id = ? AND status = 'ACTIVE'
       FOR UPDATE`,
      [campaignId, finishedGoodId]
    );
    const campaign = campaignRows.rows[0];
    if (!campaign) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'The active offer campaign could not be found.' });
    }

    const users = await client.query(
      `SELECT id, name, email FROM users
       WHERE role = 'USER' AND id IN (?, ?)`,
      [sourceUserId, destinationUserId]
    );
    if (users.rows.length !== 2) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Offer balance can only be transferred between valid USER accounts.' });
    }
    const userById = new Map(users.rows.map((user) => [Number(user.id), user]));

    const currentTargetRows = await client.query(
      `SELECT user_id, display_quantity, display_percentage
       FROM finished_good_offer_users
       WHERE finished_good_id = ? AND user_id IN (?, ?)
       FOR UPDATE`,
      [finishedGoodId, sourceUserId, destinationUserId]
    );
    const currentTargetByUser = new Map(
      currentTargetRows.rows.map((row) => [Number(row.user_id), row])
    );

    const targetRows = await client.query(
      `SELECT user_id, display_quantity
       FROM finished_good_offer_campaign_users
       WHERE campaign_id = ? AND user_id IN (?, ?)
       FOR UPDATE`,
      [campaignId, sourceUserId, destinationUserId]
    );
    const targetByUser = new Map(targetRows.rows.map((row) => [Number(row.user_id), row]));
    let sourceTarget = targetByUser.get(sourceUserId);
    const currentSourceTarget = currentTargetByUser.get(sourceUserId);

    // Offers created before campaign allocations were introduced can have a valid
    // live assignment without the matching campaign row. Reconcile that legacy
    // record here so the campaign remains the permanent transfer/audit source.
    if (!sourceTarget && currentSourceTarget) {
      await client.query(
        `INSERT INTO finished_good_offer_campaign_users (
           campaign_id, user_id, display_quantity, display_percentage
         ) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           display_quantity = VALUES(display_quantity),
           display_percentage = VALUES(display_percentage)`,
        [
          campaignId,
          sourceUserId,
          Number(currentSourceTarget.display_quantity || 0),
          currentSourceTarget.display_percentage,
        ]
      );
      sourceTarget = currentSourceTarget;
      targetByUser.set(sourceUserId, currentSourceTarget);
    }

    if (!sourceTarget) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'The source user is not assigned to this offer.' });
    }

    const usageRows = await client.query(
      `SELECT COALESCE(SUM(oi.qty_ordered), 0) AS used_quantity
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE oi.offer_campaign_id = ?
         AND oi.finished_good_id = ?
         AND oi.ordered_from_offer = 1
         AND o.created_by = ?
         AND o.status NOT IN ('CANCELLED', 'BOOKED')`,
      [campaignId, finishedGoodId, sourceUserId]
    );
    const sourceAssignedBefore = Number(sourceTarget.display_quantity || 0);
    const sourceUsed = Number(usageRows.rows[0]?.used_quantity || 0);
    const sourceBalance = Math.max(0, sourceAssignedBefore - sourceUsed);
    if (transferQuantity > sourceBalance) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        message: `Only ${Math.floor(sourceBalance / pairsPerCarton)} CTN remain available for transfer from this user.`,
      });
    }

    const destinationAssignedBefore = Number(
      targetByUser.get(destinationUserId)?.display_quantity ??
      currentTargetByUser.get(destinationUserId)?.display_quantity ??
      0
    );
    const sourceAssignedAfter = sourceAssignedBefore - transferQuantity;
    const destinationAssignedAfter = destinationAssignedBefore + transferQuantity;
    const startingQuantity = Math.max(1, Number(campaign.stock_quantity_snapshot || 0));
    const sourcePercentage = (sourceAssignedAfter / startingQuantity) * 100;
    const destinationPercentage = (destinationAssignedAfter / startingQuantity) * 100;

    if (sourceAssignedAfter > 0) {
      await client.query(
        `UPDATE finished_good_offer_campaign_users
         SET display_quantity = ?, display_percentage = ?
         WHERE campaign_id = ? AND user_id = ?`,
        [sourceAssignedAfter, sourcePercentage, campaignId, sourceUserId]
      );
      await client.query(
        `INSERT INTO finished_good_offer_users (
           finished_good_id, user_id, display_quantity, display_percentage
         ) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           display_quantity = VALUES(display_quantity),
           display_percentage = VALUES(display_percentage)`,
        [finishedGoodId, sourceUserId, sourceAssignedAfter, sourcePercentage]
      );
    } else {
      await client.query(
        'DELETE FROM finished_good_offer_campaign_users WHERE campaign_id = ? AND user_id = ?',
        [campaignId, sourceUserId]
      );
      await client.query(
        'DELETE FROM finished_good_offer_users WHERE finished_good_id = ? AND user_id = ?',
        [finishedGoodId, sourceUserId]
      );
    }

    await client.query(
      `INSERT INTO finished_good_offer_campaign_users (
         campaign_id, user_id, display_quantity, display_percentage
       ) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         display_quantity = VALUES(display_quantity),
         display_percentage = VALUES(display_percentage)`,
      [campaignId, destinationUserId, destinationAssignedAfter, destinationPercentage]
    );
    await client.query(
      `INSERT INTO finished_good_offer_users (
         finished_good_id, user_id, display_quantity, display_percentage
       ) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         display_quantity = VALUES(display_quantity),
         display_percentage = VALUES(display_percentage)`,
      [finishedGoodId, destinationUserId, destinationAssignedAfter, destinationPercentage]
    );

    await client.query('COMMIT');
    clearCache();

    const sourceUser = userById.get(sourceUserId);
    const destinationUser = userById.get(destinationUserId);
    try {
      await auditLog({
        ...getActor(req),
        actionType: 'TRANSFER',
        module: 'finished_goods',
        entity_type: 'finished_good',
        entity_id: finishedGoodId,
        entityName: getProductName(product),
        description: `Transferred ${cartons} CTN offer balance from ${sourceUser?.name || sourceUserId} to ${destinationUser?.name || destinationUserId}`,
        metadata: {
          offer_campaign_id: campaignId,
          source_user_id: sourceUserId,
          source_user_name: sourceUser?.name || null,
          destination_user_id: destinationUserId,
          destination_user_name: destinationUser?.name || null,
          cartons,
          quantity: transferQuantity,
          pairs_per_carton: pairsPerCarton,
          source_assigned_before: sourceAssignedBefore,
          source_ordered_quantity: sourceUsed,
          source_assigned_after: sourceAssignedAfter,
          destination_assigned_before: destinationAssignedBefore,
          destination_assigned_after: destinationAssignedAfter,
          reason: reason || null,
        },
      });
    } catch (auditError) {
      console.error('Could not record offer balance transfer audit log:', auditError);
    }

    return res.json({
      success: true,
      message: `${cartons} CTN transferred to ${destinationUser?.name || 'the selected user'}.`,
      data: {
        finished_good_id: finishedGoodId,
        offer_campaign_id: campaignId,
        source_user_id: sourceUserId,
        destination_user_id: destinationUserId,
        cartons,
        quantity: transferQuantity,
      },
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {}
    next(err);
  } finally {
    client.release();
  }
};

module.exports = {
  getAll,
  getFilters,
  getOne,
  create,
  update,
  remove,
  setVisibility,
  setDisplayQuantity,
  resetDisplayQuantities,
  setPrice,
  setDisplayOrder,
  setDashboardFeatured,
  getDashboardCarouselSlides,
  createDashboardCarouselSlide,
  removeDashboardCarouselSlide,
  getOfferAllocationHistory,
  getStockoutAlerts,
  markPhysicalCheck,
  setOffer,
  transferOfferBalance
};
