const { hasColumn, hasTable } = require('../utils/schemaSupport');

const ACTIVE_RESERVATION_STATUSES = ['PENDING', 'CONFIRMED', 'PACKED'];

const hasBookingSchema = async (execute) => {
  const tables = await Promise.all([
    hasTable('order_bookings', execute),
    hasTable('order_booking_items', execute),
  ]);
  return tables.every(Boolean);
};

const getReservedByProduct = async (execute, productIds, { excludeBookingId } = {}) => {
  if (!productIds.length) return new Map();

  const [supportsDelivery, supportsBookings] = await Promise.all([
    hasColumn('order_item_warehouse_allocations', 'allocation_status', execute),
    hasBookingSchema(execute),
  ]);
  const statusPlaceholders = ACTIVE_RESERVATION_STATUSES.map(() => '?').join(',');
  const productPlaceholders = productIds.map(() => '?').join(',');
  const orderQuantity = supportsDelivery
    ? `GREATEST(0, item.qty_ordered - COALESCE((
         SELECT SUM(allocation.quantity)
         FROM order_item_warehouse_allocations allocation
         WHERE allocation.order_item_id = item.id
           AND allocation.allocation_status IN ('DEDUCTED', 'OUT_OF_STOCK')
       ), 0))`
    : 'item.qty_ordered';
  const bookingSql = supportsBookings
    ? `UNION ALL
       SELECT item.finished_good_id, SUM(item.qty_pairs) AS qty
       FROM order_booking_items item
       JOIN order_bookings booking ON booking.id = item.booking_id
       WHERE booking.status = 'ACTIVE'
         AND booking.expires_at > UTC_TIMESTAMP(3)
         AND item.finished_good_id IN (${productPlaceholders})
         ${excludeBookingId ? 'AND booking.id <> ?' : ''}
       GROUP BY item.finished_good_id`
    : '';
  // One statement gives catalogue reads a consistent view during conversion.
  const result = await execute(
    `SELECT finished_good_id, SUM(qty) AS reserved_qty
     FROM (
       SELECT item.finished_good_id, SUM(${orderQuantity}) AS qty
       FROM order_items item
       JOIN orders orders_row ON orders_row.id = item.order_id
       WHERE orders_row.status IN (${statusPlaceholders})
         AND item.finished_good_id IN (${productPlaceholders})
       GROUP BY item.finished_good_id
       ${bookingSql}
     ) AS stock_reservations
     GROUP BY finished_good_id`,
    [
      ...ACTIVE_RESERVATION_STATUSES, ...productIds,
      ...(supportsBookings ? productIds : []),
      ...(supportsBookings && excludeBookingId ? [excludeBookingId] : []),
    ]
  );
  return new Map(result.rows.map((row) => [Number(row.finished_good_id), Number(row.reserved_qty)]));
};

module.exports = { ACTIVE_RESERVATION_STATUSES, getReservedByProduct, hasBookingSchema };
