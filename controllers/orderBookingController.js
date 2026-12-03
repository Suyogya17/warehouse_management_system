const { query, getClient } = require('../config/db');
const auditLog = require('../utils/auditLog');
const { clearCache } = require('../middleware/cacheMiddleware');
const { hasColumn, hasTable } = require('../utils/schemaSupport');
const {
  bookingError,
  bookingPolicy,
  getBookingItems,
  getBookingProductLimits,
  lockBookingCustomer,
  lockOwnedBooking,
  normalizeBookingItems,
  requireBookingQuantity,
  requireBookingSchema,
  requireNoActiveBooking,
  requireUnexpiredBooking,
  saveBooking,
} = require('../services/orderBookingService');

const bookingFields = `
  b.id, b.version, b.converted_order_id, b.extension_status, b.extension_reason,
  IF(b.status = 'ACTIVE' AND b.expires_at <= UTC_TIMESTAMP(3), 'EXPIRED', b.status) AS status,
  DATE_FORMAT(b.created_at, '%Y-%m-%dT%H:%i:%sZ') AS created_at,
  DATE_FORMAT(b.expires_at, '%Y-%m-%dT%H:%i:%sZ') AS expires_at
`;
const bookingHistoryFields = async () => `${bookingFields}, ${
  await hasColumn('order_bookings', 'source_order_id') ? 'b.source_order_id' : 'NULL AS source_order_id'
}`;
const visibleBookingCondition = async () =>
  await hasColumn('order_bookings', 'deleted_at') ? 'b.deleted_at IS NULL' : '1 = 1';

const execute = async (res, next, handler) => {
  try {
    await requireBookingSchema();
    return await handler();
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
    }
    return next(error);
  }
};

const loadItems = async (bookings) => {
  if (!bookings.length) return [];
  const ids = bookings.map(({ id }) => id);
  const items = await query(
    `SELECT i.booking_id, i.finished_good_id, i.qty_pairs, p.name, p.article_code,
            p.color, p.size, p.inner_boxes_per_outer_box
     FROM order_booking_items i JOIN finished_goods p ON p.id = i.finished_good_id
     WHERE i.booking_id IN (${ids.map(() => '?').join(',')})
     ORDER BY i.finished_good_id`,
    ids
  );
  const byBooking = new Map(ids.map((id) => [id, []]));
  items.forEach((item) => byBooking.get(item.booking_id).push(item));
  return bookings.map((row) => ({ ...row, items: byBooking.get(row.id) }));
};

const listMine = (req, res, next) => execute(res, next, async () => {
  const rows = await query(
    `SELECT ${await bookingHistoryFields()} FROM order_bookings b
     WHERE b.user_id = ? AND ${await visibleBookingCondition()}
     ORDER BY (b.status = 'ACTIVE' AND b.expires_at > UTC_TIMESTAMP(3)) DESC, b.id DESC LIMIT 100`,
    [req.user.id]
  );
  return res.json({ success: true, data: await loadItems(rows), policy: bookingPolicy() });
});

const getCurrent = (req, res, next) => execute(res, next, async () => {
  const rows = await query(
    `SELECT ${bookingFields} FROM order_bookings b
     WHERE b.user_id = ? AND b.status = 'ACTIVE' AND b.expires_at > UTC_TIMESTAMP(3)
     LIMIT 1`,
    [req.user.id]
  );
  return res.json({ success: true, data: rows[0] || null });
});

const listAdmin = (req, res, next) => execute(res, next, async () => {
  const rows = await query(
    `SELECT ${await bookingHistoryFields()}, u.name AS customer_name
     FROM order_bookings b JOIN users u ON u.id = b.user_id
     WHERE ${await visibleBookingCondition()}
     ORDER BY (b.status = 'ACTIVE' AND b.expires_at > UTC_TIMESTAMP(3)) DESC,
              (b.extension_status = 'REQUESTED') DESC, b.id DESC LIMIT 100`
  );
  return res.json({ success: true, data: await loadItems(rows) });
});

const bookingIdFrom = (req) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) throw bookingError(400, 'Invalid booking number.');
  return id;
};

const getMine = (req, res, next) => execute(res, next, async () => {
  const rows = await query(
    `SELECT ${await bookingHistoryFields()} FROM order_bookings b
     WHERE b.user_id = ? AND b.id = ? AND ${await visibleBookingCondition()}`,
    [req.user.id, bookingIdFrom(req)]
  );
  if (!rows.length) throw bookingError(404, 'Booking not found.');
  const [item] = await loadItems(rows);
  if (item.source_order_id) {
    const [details] = await query(
      `SELECT customer_name, customer_phone, customer_address, pan_number, transport_name, notes
       FROM orders WHERE id = ? AND created_by = ?`,
      [item.source_order_id, req.user.id]
    );
    item.customer_details = details || null;
  }
  return res.json({ success: true, data: item, policy: bookingPolicy() });
});

const convertPendingOrder = (req, res, next) => execute(res, next, async () => {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId < 1) throw bookingError(400, 'Invalid order number.');
  if (!(await hasColumn('order_bookings', 'source_order_id'))) {
    throw bookingError(503, 'Order conversion requires migration 0007.', 'BOOKING_CONVERSION_SCHEMA_REQUIRED');
  }

  const client = await getClient();
  let bookingId;
  try {
    const tx = client.query;
    await tx('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await tx('START TRANSACTION');
    const [owner] = await tx('SELECT created_by FROM orders WHERE id = ?', [orderId]);
    if (!owner) throw bookingError(404, 'Order not found.');

    await lockBookingCustomer(client, owner.created_by, 'Only orders placed by customer accounts can be converted.');
    const [order] = await tx('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!order || Number(order.is_deleted)) throw bookingError(404, 'Order not found.');
    if (Number(order.created_by) !== Number(owner.created_by)) {
      throw bookingError(409, 'The order changed. Reload it before converting.');
    }
    if (order.status === 'BOOKED') {
      const supportsDeletion = await hasColumn('order_bookings', 'deleted_at', tx);
      const [existing] = await tx(
        `SELECT id${supportsDeletion ? ', deleted_at' : ''} FROM order_bookings WHERE source_order_id = ?`,
        [orderId]
      );
      if (!existing) throw bookingError(409, 'This order was already converted to a booking.');
      if (existing.deleted_at) throw bookingError(409, 'This order was converted to a booking that was later deleted.');
      await tx('COMMIT');
      return res.json({ success: true, data: { order_id: orderId, booking_id: existing.id, status: 'BOOKED' } });
    }
    if (order.status !== 'PENDING' || Number(order.stock_deducted)) {
      throw bookingError(409, 'Only Pending orders with reserved stock can be converted.');
    }
    await requireNoActiveBooking(client, order.created_by, 'This customer already has an active booking. Resolve it before converting the order.');

    const supportsAllocations = await hasTable('order_item_warehouse_allocations', tx);
    if (supportsAllocations) {
      const hasAllocationStatus = await hasColumn('order_item_warehouse_allocations', 'allocation_status', tx);
      const [allocation] = await tx(
        `SELECT a.id
         FROM order_item_warehouse_allocations a JOIN order_items oi ON oi.id = a.order_item_id
         WHERE oi.order_id = ? ${hasAllocationStatus ? "AND COALESCE(a.allocation_status, '') <> 'RELEASED'" : ''}
         LIMIT 1`,
        [orderId]
      );
      if (allocation) throw bookingError(409, 'This order has warehouse activity and cannot be converted.');
    }

    const supportsOfferHistory = await hasColumn('order_items', 'ordered_from_offer', tx);
    const orderLines = await tx(
      `SELECT finished_good_id, SUM(qty_ordered) AS qty_ordered
              ${supportsOfferHistory ? ', MAX(ordered_from_offer) AS ordered_from_offer' : ''}
       FROM order_items WHERE order_id = ? GROUP BY finished_good_id`,
      [orderId]
    );
    if (orderLines.some((line) => Number(line.ordered_from_offer) === 1)) {
      throw bookingError(409, 'Orders placed under an offer must remain orders.', 'PRODUCT_NOT_BOOKABLE');
    }
    const items = normalizeBookingItems(orderLines);
    const productIds = items.map((item) => item.finished_good_id);
    const supportsOffer = await hasColumn('finished_goods', 'offer_enabled', tx);
    const products = await tx(
      `SELECT p.id, p.name, p.inner_boxes_per_outer_box, p.is_visible, p.is_deleted,
              ${supportsOffer ? 'p.offer_enabled = 1 AND (p.offer_ends_at IS NULL OR p.offer_ends_at >= NOW())' : '0'} AS active_offer,
              EXISTS (SELECT 1 FROM user_product_permissions
                WHERE user_id = ? AND finished_good_id = p.id AND can_view = 1)
              AND NOT EXISTS (SELECT 1 FROM user_product_permissions
                WHERE user_id = ? AND finished_good_id = p.id AND can_view = 0) AS can_view
       FROM finished_goods p
       WHERE p.id IN (${productIds.map(() => '?').join(',')})
       ORDER BY p.id FOR UPDATE`,
      [order.created_by, order.created_by, ...productIds]
    );
    if (products.length !== items.length) throw bookingError(409, 'An order product is no longer available.');
    const allocatedProducts = await getBookingProductLimits(client, productIds, {
      supportsAllocations: await hasColumn('user_product_permissions', 'allocation_quantity', tx),
      supportsControlledPools: await hasTable('product_controlled_release_pools', tx),
    });
    const productsById = new Map(products.map((product) => [Number(product.id), product]));
    for (const item of items) {
      const product = productsById.get(item.finished_good_id);
      if (Number(product.active_offer) || allocatedProducts.has(item.finished_good_id)) {
        throw bookingError(409, `${product.name} is subject to an offer or dealer allocation and must remain on the original order.`, 'PRODUCT_NOT_BOOKABLE');
      }
      if (Number(product.is_deleted) || Number(product.is_visible) !== 1 || Number(product.can_view) !== 1) {
        throw bookingError(409, `${product.name} is no longer available to this customer.`);
      }
      requireBookingQuantity(product, item.qty_ordered);
    }
    bookingId = await saveBooking(client, { userId: order.created_by, items, sourceOrderId: orderId });
    await tx("UPDATE orders SET status = 'BOOKED', updated_at = NOW() WHERE id = ?", [orderId]);
    await tx('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  clearCache();
  await auditLog({
    userId: req.user.id,
    userRole: req.user.role,
    module: 'orders',
    actionType: 'ORDER_CONVERTED_TO_BOOKING',
    entity_type: 'order',
    entity_id: orderId,
    description: `Converted order #${orderId} to booking #${bookingId}`,
    metadata: { previous_status: 'PENDING', status: 'BOOKED', booking_id: bookingId },
  });
  return res.status(201).json({ success: true, data: { order_id: orderId, booking_id: bookingId, status: 'BOOKED' } });
});

const mutate = (req, res, next, change, action) => execute(res, next, async () => {
  const id = bookingIdFrom(req);
  const client = await getClient();
  let changed;
  try {
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await client.query('START TRANSACTION');
    changed = await change(client, id);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  if (changed === false) return res.json({ success: true });
  clearCache();
  await auditLog({
    userId: req.user.id,
    userRole: req.user.role,
    module: 'bookings',
    actionType: action,
    entity_type: 'order_booking',
    entity_id: id,
    description: `${action} for booking #${id}`,
  });
  return res.json({ success: true });
});

const deleteCancelled = (req, res, next) => mutate(req, res, next, async (client, id) => {
  if (!(await hasColumn('order_bookings', 'deleted_at', client.query))) {
    throw bookingError(503, 'Deleting cancelled bookings requires migration 0008.', 'BOOKING_DELETION_SCHEMA_REQUIRED');
  }
  const [booking] = await client.query('SELECT status, deleted_at FROM order_bookings WHERE id = ? FOR UPDATE', [id]);
  if (!booking) throw bookingError(404, 'Booking not found.');
  if (booking.status !== 'CANCELLED') throw bookingError(409, 'Only cancelled bookings can be deleted.');
  if (booking.deleted_at) return false;

  await client.query(
    'UPDATE order_bookings SET deleted_at = UTC_TIMESTAMP(3), deleted_by = ?, version = version + 1 WHERE id = ?',
    [req.user.id, id]
  );
}, 'BOOKING_DELETED');

const cancel = (req, res, next) => mutate(req, res, next, async (client, id) => {
  const booking = await lockOwnedBooking(client, id, req.user.id);
  if (booking.status !== 'ACTIVE') throw bookingError(409, 'This booking already became an order.');
  const result = await client.query(
    `UPDATE order_bookings SET status = 'CANCELLED', version = version + 1
     WHERE id = ? AND expires_at > UTC_TIMESTAMP(3)`,
    [id]
  );
  if (!result.affectedRows) throw bookingError(409, 'This booking has already expired.');
}, 'BOOKING_CANCELLED');

const requestExtension = (req, res, next) => mutate(req, res, next, async (client, id) => {
  const reason = String(req.body?.reason || '').trim();
  if (reason.length > 500) throw bookingError(400, 'Enter a reason of 500 characters or fewer.');
  const booking = await lockOwnedBooking(client, id, req.user.id);
  if (booking.status !== 'ACTIVE' || booking.extension_status !== 'NONE') {
    throw bookingError(409, 'You can request one extension per active booking.');
  }
  const result = await client.query(
    `UPDATE order_bookings SET extension_status = 'REQUESTED', extension_reason = ?,
       extension_requested_at = UTC_TIMESTAMP(3)
     WHERE id = ? AND expires_at > UTC_TIMESTAMP(3)`,
    [reason || null, id]
  );
  if (!result.affectedRows) throw bookingError(409, 'This booking has already expired.');
}, 'BOOKING_EXTENSION_REQUESTED');

const decideExtension = (req, res, next) => {
  const decision = req.body?.decision;
  if (!['APPROVED', 'DECLINED'].includes(decision)) {
    return res.status(400).json({ success: false, message: 'Choose approve or decline.' });
  }
  return mutate(req, res, next, async (client, id) => {
    if (decision === 'APPROVED') {
      const [owner] = await client.query('SELECT user_id FROM order_bookings WHERE id = ?', [id]);
      if (!owner) throw bookingError(404, 'Booking not found.');
      // Prevent a new booking for this account from racing an extension across the expiry boundary.
      await client.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [owner.user_id]);
    }
    const rows = await client.query(
      'SELECT status, extension_status FROM order_bookings WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!rows.length) throw bookingError(404, 'Booking not found.');
    if (rows[0].status !== 'ACTIVE' || rows[0].extension_status !== 'REQUESTED') {
      throw bookingError(409, 'There is no pending extension for this active booking.');
    }
    if (decision === 'APPROVED') {
      const items = await getBookingItems(client, id);
      if (!items.length) throw bookingError(409, 'This booking has no products to extend.');
      // Serialize against checkout at the expiry boundary.
      await client.query(
        `SELECT id FROM finished_goods WHERE id IN (${items.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`,
        items.map((item) => item.finished_good_id)
      );
    }
    await requireUnexpiredBooking(client, id);
    const result = await client.query(
      `UPDATE order_bookings SET extension_status = ?,
         extension_decided_by = ?, extension_decided_at = UTC_TIMESTAMP(3),
         expires_at = IF(? = 'APPROVED', DATE_ADD(expires_at, INTERVAL ${bookingPolicy().extension_hours} HOUR), expires_at),
         version = version + 1
       WHERE id = ? AND expires_at > UTC_TIMESTAMP(3)`,
      [decision, req.user.id, decision, id]
    );
    if (!result.affectedRows) throw bookingError(409, 'This booking has already expired.');
  }, `BOOKING_EXTENSION_${decision}`);
};

module.exports = { cancel, convertPendingOrder, decideExtension, deleteCancelled, getCurrent, getMine, listAdmin, listMine, requestExtension };
