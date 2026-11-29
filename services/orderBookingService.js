const { hasBookingSchema } = require('./stockReservationService');

const HOLD_HOURS = 48;
const EXTENSION_HOURS = 24;
const MAX_PRODUCTS = 25;

const readLimit = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value <= 10000 ? value : fallback;
};

const bookingPolicy = () => ({
  hold_hours: HOLD_HOURS,
  extension_hours: EXTENSION_HOURS,
  max_products: MAX_PRODUCTS,
  max_cartons_per_product: readLimit('BOOKING_MAX_CARTONS_PER_PRODUCT', 20),
  max_pairs_without_carton: readLimit('BOOKING_MAX_PAIRS_WITHOUT_CARTON', 100),
});

const bookingError = (statusCode, message, code) =>
  Object.assign(new Error(message), { statusCode, code });

const requireBookingSchema = async (execute) => {
  if (!(await hasBookingSchema(execute))) {
    throw bookingError(503, 'Stock bookings are unavailable. Ask an admin to apply migration 0006.', 'BOOKING_SCHEMA_REQUIRED');
  }
};

const normalizeBookingItems = (items) => {
  if (!Array.isArray(items) || !items.length || items.length > MAX_PRODUCTS) {
    throw bookingError(400, `Choose between 1 and ${MAX_PRODUCTS} products for a booking.`);
  }
  if (items.some((item) => !['number', 'string'].includes(typeof item?.finished_good_id) ||
    !['number', 'string'].includes(typeof item?.qty_ordered)
  )) throw bookingError(400, 'Enter a product and quantity in pairs for each booking line.');
  const normalized = items.map((item) => ({
    finished_good_id: Number(item?.finished_good_id),
    qty_ordered: Number(item?.qty_ordered),
  }));
  if (normalized.some(({ finished_good_id, qty_ordered }) =>
    !Number.isSafeInteger(finished_good_id) || finished_good_id <= 0 ||
    !Number.isSafeInteger(qty_ordered) || qty_ordered <= 0 || qty_ordered > 99999999
  ) || new Set(normalized.map((item) => item.finished_good_id)).size !== normalized.length) {
    throw bookingError(400, 'Each product must appear once and have a positive whole quantity in pairs.');
  }
  return normalized.sort((a, b) => a.finished_good_id - b.finished_good_id);
};

const lockOwnedBooking = async (client, id, userId, version) => {
  const bookingId = Number(id);
  if (!Number.isSafeInteger(bookingId) || bookingId <= 0) throw bookingError(400, 'Invalid booking number.');
  const rows = await client.query(
    `SELECT id, status, version, converted_order_id, extension_status
     FROM order_bookings WHERE id = ? AND user_id = ? FOR UPDATE`,
    [bookingId, userId]
  );
  const booking = rows[0];
  if (!booking) throw bookingError(404, 'Booking not found.');
  if (booking.status === 'CONVERTED') return booking;
  if (booking.status !== 'ACTIVE') throw bookingError(409, 'This booking is no longer active.', 'BOOKING_INACTIVE');
  if (version !== undefined && Number(version) !== Number(booking.version)) {
    throw bookingError(409, 'This booking changed. Open it again to see the latest quantities and expiry.', 'BOOKING_CHANGED');
  }
  await requireUnexpiredBooking(client, booking.id);
  return booking;
};

const requireUnexpiredBooking = async (client, id) => {
  const active = await client.query(
    "SELECT id FROM order_bookings WHERE id = ? AND status = 'ACTIVE' AND expires_at > UTC_TIMESTAMP(3)",
    [id]
  );
  if (!active.length) throw bookingError(409, 'This booking expired and its stock was released.', 'BOOKING_EXPIRED');
};

const getBookingItems = async (client, id) => {
  const rows = await client.query(
    'SELECT finished_good_id, qty_pairs AS qty_ordered FROM order_booking_items WHERE booking_id = ? ORDER BY finished_good_id',
    [id]
  );
  return rows.map((row) => ({ finished_good_id: Number(row.finished_good_id), qty_ordered: Number(row.qty_ordered) }));
};

const lockBookingCustomer = async (client, userId, message = 'Only customer accounts can reserve stock.') => {
  const users = await client.query("SELECT id FROM users WHERE id = ? AND role = 'USER' FOR UPDATE", [userId]);
  if (!users.length) throw bookingError(403, message);
};

const requireNoActiveBooking = async (client, userId, message = 'You already have an active booking. Add products to it in My Bookings.') => {
  const active = await client.query(
    `SELECT id FROM order_bookings
     WHERE user_id = ? AND status = 'ACTIVE' AND expires_at > UTC_TIMESTAMP(3) LIMIT 1`,
    [userId]
  );
  if (active.length) {
    throw bookingError(409, message, 'ACTIVE_BOOKING_EXISTS');
  }
};

const getBookingProductLimits = async (client, productIds, options) => {
  const placeholders = productIds.map(() => '?').join(',');
  const blocked = new Set();
  if (options.supportsAllocations) {
    const rows = await client.query(
      `SELECT DISTINCT finished_good_id FROM user_product_permissions
       WHERE allocation_quantity IS NOT NULL AND finished_good_id IN (${placeholders})`,
      productIds
    );
    rows.forEach((row) => blocked.add(Number(row.finished_good_id)));
  }
  if (options.supportsControlledPools) {
    const rows = await client.query(
      `SELECT finished_good_id FROM product_controlled_release_pools
       WHERE finished_good_id IN (${placeholders})`,
      productIds
    );
    rows.forEach((row) => blocked.add(Number(row.finished_good_id)));
  }
  return blocked;
};

const requireBookingQuantity = (product, quantity) => {
  const policy = bookingPolicy();
  const pairsPerCarton = Number(product.inner_boxes_per_outer_box || 0);
  const limit = pairsPerCarton > 0
    ? Math.floor(pairsPerCarton * policy.max_cartons_per_product)
    : policy.max_pairs_without_carton;
  if (quantity > limit) {
    throw bookingError(422, `${product.name} has a booking limit of ${limit} pairs.`, 'BOOKING_LIMIT');
  }
};

const saveBooking = async (client, { userId, items, priorBooking, sourceOrderId }) => {
  let id = priorBooking?.id;
  if (priorBooking) {
    const modified = await client.query(
      `UPDATE order_bookings SET version = version + 1
       WHERE id = ? AND status = 'ACTIVE' AND expires_at > UTC_TIMESTAMP(3)`,
      [id]
    );
    if (!modified.affectedRows) throw bookingError(409, 'This booking expired and its stock was released.', 'BOOKING_EXPIRED');
    await client.query('DELETE FROM order_booking_items WHERE booking_id = ?', [id]);
  } else {
    const created = await client.query(
      `INSERT INTO order_bookings (user_id, created_at, expires_at${sourceOrderId ? ', source_order_id' : ''})
       VALUES (?, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${HOLD_HOURS} HOUR)${sourceOrderId ? ', ?' : ''})`,
      sourceOrderId ? [userId, sourceOrderId] : [userId]
    );
    id = created.insertId;
  }

  await client.query(
    `INSERT INTO order_booking_items (booking_id, finished_good_id, qty_pairs)
     VALUES ${items.map(() => '(?, ?, ?)').join(',')}`,
    items.flatMap(({ finished_good_id, qty_ordered }) => [id, finished_good_id, qty_ordered])
  );
  return id;
};

const convertBooking = async (client, id, orderId) => {
  const result = await client.query(
    `UPDATE order_bookings
     SET status = 'CONVERTED', converted_order_id = ?, version = version + 1
     WHERE id = ? AND status = 'ACTIVE' AND expires_at > UTC_TIMESTAMP(3)`,
    [orderId, id]
  );
  if (!result.affectedRows) throw bookingError(409, 'This booking expired before checkout finished.', 'BOOKING_EXPIRED');
};

module.exports = {
  bookingError,
  bookingPolicy,
  convertBooking,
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
};
