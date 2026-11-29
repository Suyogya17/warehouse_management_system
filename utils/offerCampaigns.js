const { hasColumn, hasTable } = require('./schemaSupport');

const hasOfferCampaignSchema = async (execute) => {
  const checks = await Promise.all([
    hasTable('finished_good_offer_campaigns', execute),
    hasTable('finished_good_offer_campaign_users', execute),
    hasColumn('finished_goods', 'offer_campaign_id', execute),
    hasColumn('order_items', 'offer_campaign_id', execute),
  ]);

  return checks.every(Boolean);
};

const getOfferCampaignUsage = async (
  queryFn,
  { campaignIds = [], userId, excludeOrderId = null } = {}
) => {
  const ids = [...new Set(campaignIds.map(Number).filter((id) => id > 0))];
  if (!ids.length || Number(userId) <= 0) return new Map();

  const placeholders = ids.map(() => '?').join(',');
  const params = [Number(userId), ...ids];
  let excludeSql = '';
  if (Number(excludeOrderId) > 0) {
    excludeSql = ' AND o.id <> ?';
    params.push(Number(excludeOrderId));
  }

  const result = await queryFn(
    `SELECT oi.offer_campaign_id, COALESCE(SUM(oi.qty_ordered), 0) AS used_quantity
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE o.created_by = ?
       AND o.status NOT IN ('CANCELLED', 'BOOKED')
       AND oi.ordered_from_offer = 1
       AND oi.offer_campaign_id IN (${placeholders})${excludeSql}
     GROUP BY oi.offer_campaign_id`,
    params
  );

  return new Map(
    result.rows.map((row) => [
      Number(row.offer_campaign_id),
      Number(row.used_quantity || 0),
    ])
  );
};

module.exports = {
  hasOfferCampaignSchema,
  getOfferCampaignUsage,
};
