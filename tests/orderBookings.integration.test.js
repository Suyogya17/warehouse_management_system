const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');

const enabled = process.env.RUN_BOOKING_DB_INTEGRATION === 'true';

test('stock bookings and orders share inventory through the authenticated API', { skip: !enabled, timeout: 30000 }, async (t) => {
  assert.equal(process.env.DB_NAME, 'booking_test');
  assert.ok(process.env.DB_SOCKET_PATH, 'Use a disposable MySQL server over a local socket.');
  assert.ok(process.env.JWT_SECRET, 'Set a test-only JWT secret.');
  const { getClient, pool, query } = require('../config/db');
  t.after(() => pool.end());

  const [{ table_count: tableCount }] = await query(
    'SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_schema = DATABASE()'
  );
  assert.equal(Number(tableCount), 0, 'The booking test database must be empty.');
  const schema = [
    `CREATE TABLE users (
      id INT PRIMARY KEY, name VARCHAR(100), email VARCHAR(100), role VARCHAR(20), currency_code CHAR(3) DEFAULT 'NPR'
    ) ENGINE=InnoDB`,
    `CREATE TABLE finished_goods (
      id INT PRIMARY KEY, name VARCHAR(100), article_code VARCHAR(100), sole_code VARCHAR(100),
      color VARCHAR(50), size VARCHAR(20), unit VARCHAR(20) DEFAULT 'pairs', quantity INT, price DECIMAL(12,2),
      inner_boxes_per_outer_box INT, display_quantity INT DEFAULT 450,
      offer_enabled TINYINT DEFAULT 0, offer_label VARCHAR(100), offer_ends_at DATETIME, offer_all_users TINYINT DEFAULT 0,
      is_deleted TINYINT NOT NULL DEFAULT 0, is_visible TINYINT NOT NULL DEFAULT 1
    ) ENGINE=InnoDB`,
    `CREATE TABLE user_product_permissions (
      user_id INT, finished_good_id INT, can_view TINYINT,
      allocation_quantity INT, allocation_percentage DECIMAL(7,3), allocation_started_at DATETIME,
      PRIMARY KEY (user_id, finished_good_id)
    ) ENGINE=InnoDB`,
    `CREATE TABLE orders (
      id INT AUTO_INCREMENT PRIMARY KEY, created_by INT, customer_name VARCHAR(100),
      customer_phone VARCHAR(20), notes TEXT, pan_number VARCHAR(20), transport_name VARCHAR(100),
      customer_address VARCHAR(100), status VARCHAR(20) DEFAULT 'PENDING',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME, fiscal_year_id INT,
      cancellation_reason VARCHAR(500), stock_deducted TINYINT DEFAULT 0, delivery_note_number VARCHAR(50),
      confirmed_by INT, confirmed_at DATETIME, packed_by INT, packed_at DATETIME, delivered_by INT, delivered_at DATETIME,
      FOREIGN KEY (created_by) REFERENCES users (id)
    ) ENGINE=InnoDB`,
    `CREATE TABLE order_items (
      id INT AUTO_INCREMENT PRIMARY KEY, order_id INT, finished_good_id INT, qty_ordered INT,
      FOREIGN KEY (order_id) REFERENCES orders (id), FOREIGN KEY (finished_good_id) REFERENCES finished_goods (id)
    ) ENGINE=InnoDB`,
    `CREATE TABLE order_item_warehouse_allocations (
      id INT PRIMARY KEY, order_item_id INT, finished_good_id INT, warehouse_id INT,
      quantity INT, allocation_status VARCHAR(20)
    ) ENGINE=InnoDB`,
    `CREATE TABLE finished_good_warehouse_stock (
      finished_good_id INT, warehouse_id INT, quantity INT, PRIMARY KEY (finished_good_id, warehouse_id)
    ) ENGINE=InnoDB`,
    `CREATE TABLE production (
      id INT PRIMARY KEY, finished_good_id INT, qty_produced INT, created_at DATETIME, produced_by INT, notes TEXT
    ) ENGINE=InnoDB`,
    `CREATE TABLE fiscal_years (
      id INT PRIMARY KEY, code VARCHAR(10), bs_start_date VARCHAR(10), bs_end_date VARCHAR(10),
      ad_start_date DATE, ad_end_date DATE, status VARCHAR(20), is_locked TINYINT,
      created_by INT, created_at DATETIME, updated_at DATETIME
    ) ENGINE=InnoDB`,
    `CREATE TABLE audit_logs (
      id INT AUTO_INCREMENT PRIMARY KEY, user_id INT, action VARCHAR(100),
      table_name VARCHAR(100), record_id INT, detail TEXT
    ) ENGINE=InnoDB`,
  ];
  const migration = await readFile(path.join(__dirname, '../migrations/0006_order_bookings.sql'), 'utf8');
  for (const statement of [...schema, ...migration.split('-- migrate:split')]) await query(statement);
  const migrationConnection = await getClient();
  try {
    for (const filename of ['0007_pending_order_bookings.sql', '0008_cancelled_booking_deletion.sql']) {
      const sql = await readFile(path.join(__dirname, '../migrations', filename), 'utf8');
      for (const statement of sql.split('-- migrate:split')) await migrationConnection.query(statement);
    }
  } finally {
    migrationConnection.release();
  }
  await query(`INSERT INTO users (id, name, email, role) VALUES
    (1, 'Alice', 'a@example.test', 'USER'), (2, 'Bill', 'b@example.test', 'USER'),
    (3, 'Admin', 'c@example.test', 'ADMIN'), (4, 'Co-admin', 'd@example.test', 'CO_ADMIN')`);
  await query(`INSERT INTO finished_goods (id, name, article_code, quantity, price, inner_boxes_per_outer_box) VALUES
    (1, 'Product one', 'P1', 60, 10, 10), (2, 'Product two', 'P2', 50, 10, 10),
    (3, 'Race product', 'P3', 50, 10, 10), (4, 'Private product', 'P4', 50, 10, 10),
    (5, 'Offer product', 'P5', 50, 10, 10), (6, 'Dealer product', 'P6', 50, 10, 10)`);
  await query('UPDATE finished_goods SET offer_enabled = 1, offer_all_users = 1 WHERE id = 5');
  await query(`INSERT INTO user_product_permissions (user_id, finished_good_id, can_view) SELECT u.id, p.id, 1
    FROM users u CROSS JOIN finished_goods p WHERE u.id IN (1, 2) AND p.id <> 4`);
  await query(`UPDATE user_product_permissions SET allocation_quantity = 20, allocation_percentage = 40,
    allocation_started_at = UTC_TIMESTAMP() WHERE user_id = 2 AND finished_good_id = 6`);
  await query(`INSERT INTO fiscal_years (id, code, ad_start_date, ad_end_date, status, is_locked)
    VALUES (1, '2083/84', '2000-01-01', '2099-12-31', 'ACTIVE', 0)`);

  const jwt = require('jsonwebtoken');
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/orders', require('../routes/orderRoutes'));
  app.use('/bookings', require('../routes/orderBookingRoutes'));
  const { authenticate, authorize } = require('../middleware/authMiddleware');
  app.get('/production-orders', authenticate, authorize('ADMIN', 'CO_ADMIN'), require('../controllers/productionOrderReportController').getProductionOrderReport);
  app.use((error, _req, res, _next) => res.status(500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');

  const request = async (url, user, method = 'GET', body, expectedStatus = 200) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt.sign({ id: user }, process.env.JWT_SECRET)}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    const data = await response.json();
    if (expectedStatus !== null) assert.equal(response.status, expectedStatus, JSON.stringify(data));
    return { ...data, httpStatus: response.status };
  };
  const line = (id, qty) => ({ finished_good_id: id, qty_ordered: qty });
  const create = (user, items, status = 201) => request('/bookings', user, 'POST', { items }, status);
  const availability = async (id) => {
    const { data } = await request('/orders/availability', 2);
    return Number(data.find((product) => product.id === id).display_stock);
  };
  const orderDetails = {
    customer_name: 'Order customer', customer_phone: '9800000000', customer_address: 'Kathmandu',
    transport_name: 'Transport', pan_number: '123456789',
  };
  const getBooking = async (id) => (await request(`/bookings/${id}`, 1)).data;

  const doubleCreate = await Promise.all([
    create(1, [line(1, 50)], null), create(1, [line(1, 50)], null),
  ]);
  assert.deepEqual(doubleCreate.map((row) => row.httpStatus).sort(), [201, 409]);
  const { id } = doubleCreate.find((row) => row.httpStatus === 201).data;
  const booking = await getBooking(id);
  assert.equal(Date.parse(booking.expires_at) - Date.parse(booking.created_at), 48 * 60 * 60 * 1000);
  assert.equal(await availability(1), 10);
  await request(`/bookings/${id}`, 2, 'GET', undefined, 404);
  for (const roleUser of [3, 4]) {
    const { data } = await request('/bookings/admin', roleUser);
    assert.ok(data.some((row) => row.id === id));
  }
  await request('/bookings/admin', 2, 'GET', undefined, 403);
  const blocked = await create(2, [line(5, 10)], 409);
  assert.equal(blocked.code, 'PRODUCT_NOT_BOOKABLE');
  assert.equal(blocked.blocked_items[0].reason, 'ACTIVE_OFFER');
  const mixed = await create(2, [line(2, 10), line(5, 10), line(6, 10)], 409);
  assert.deepEqual(
    mixed.blocked_items.map((item) => [item.finished_good_id, item.reason]),
    [[5, 'ACTIVE_OFFER'], [6, 'DEALER_ALLOCATION']]
  );
  assert.equal((await request('/bookings/current', 2)).data, null);
  assert.equal(await availability(2), 50);
  const eligible = await create(2, [line(2, 10)]);
  assert.equal(await availability(2), 40);
  await request(`/bookings/${eligible.data.id}/cancel`, 2, 'POST');

  await request(`/bookings/${id}`, 1, 'PUT', {
    booking_version: booking.version, items: [line(1, 61), line(2, 10)],
  }, 422);
  assert.equal((await getBooking(id)).items.length, 1);
  await request(`/bookings/${id}`, 1, 'PUT', {
    booking_version: booking.version, items: [line(1, 30), line(2, 20)],
  });
  const edited = await getBooking(id);
  assert.equal(edited.expires_at, booking.expires_at);
  assert.equal(await availability(1), 30);
  assert.equal(await availability(2), 30);
  await request(`/bookings/${id}`, 1, 'PUT', {
    booking_version: booking.version, items: [line(1, 20)],
  }, 409);
  await request(`/bookings/${id}`, 1, 'PUT', {
    booking_version: edited.version, items: [line(1, 30), line(4, 10)],
  }, 404);
  await request(`/bookings/${id}`, 1, 'PUT', {
    booking_version: edited.version, items: [line(1, 30)],
  });
  assert.equal(await availability(2), 50);

  const extensionUrl = `/bookings/${id}/extension`;
  await request(extensionUrl, 1, 'POST', { reason: 'Still arranging transport' });
  assert.equal((await getBooking(id)).expires_at, booking.expires_at);
  await request(extensionUrl, 1, 'PATCH', { decision: 'APPROVED' }, 403);
  await request(extensionUrl, 4, 'PATCH', { decision: 'APPROVED' });
  await request(extensionUrl, 1, 'POST', {}, 409);
  const extended = await getBooking(id);
  assert.equal(Date.parse(extended.expires_at) - Date.parse(booking.expires_at), 24 * 60 * 60 * 1000);

  const conversion = { ...orderDetails, booking_id: id, booking_version: extended.version, items: [line(2, 1)] };
  await request('/orders', 2, 'POST', conversion, 404);
  const converted = await request('/orders', 1, 'POST', conversion, 201);
  const replay = await request('/orders', 1, 'POST', conversion, 200);
  assert.equal(replay.data.id, converted.data.id);
  assert.equal((await getBooking(id)).status, 'CONVERTED');
  const [orderItem] = await query('SELECT id, finished_good_id, qty_ordered FROM order_items WHERE order_id = ?', [converted.data.id]);
  assert.deepEqual([orderItem.finished_good_id, orderItem.qty_ordered], [1, 30]);
  assert.equal(await availability(1), 30);

  const pendingWarehouseOrder = converted.data.id;
  await query("UPDATE orders SET status = 'PACKED' WHERE id = ?", [pendingWarehouseOrder]);
  await query("INSERT INTO order_item_warehouse_allocations VALUES (1, ?, 1, 1, 30, 'PLANNED')", [orderItem.id]);
  await query('INSERT INTO finished_good_warehouse_stock VALUES (1, 1, 60)');
  const protectedHold = await create(1, [line(1, 25)]);
  await request(`/orders/${pendingWarehouseOrder}/warehouse-fulfillments/1/correct-items`, 3, 'PUT', {
    reason: 'Checked packs', items: [{ allocation_id: 1, pair_quantity: 40 }],
  }, 422);
  await request(`/orders/${pendingWarehouseOrder}/warehouse-fulfillments/1/correct-items`, 3, 'PUT', {
    reason: 'Checked packs', items: [{ allocation_id: 1, pair_quantity: 27 }],
  });
  assert.equal(await availability(1), 8);
  await request(`/bookings/${protectedHold.data.id}/cancel`, 1, 'POST');

  const expiring = await create(1, [line(2, 50)]);
  const expiringId = expiring.data.id;
  const expiringVersion = (await getBooking(expiringId)).version;
  assert.equal(await availability(2), 0);
  await request(`/bookings/${expiringId}/extension`, 1, 'POST', {});
  await query('UPDATE order_bookings SET expires_at = UTC_TIMESTAMP(3) WHERE id = ?', [expiringId]);
  await request(`/bookings/${expiringId}/extension`, 3, 'PATCH', { decision: 'APPROVED' }, 409);
  await request('/orders', 1, 'POST', { ...orderDetails, booking_id: expiringId, booking_version: expiringVersion }, 409);
  assert.equal((await getBooking(expiringId)).status, 'EXPIRED');
  assert.equal(await availability(2), 50);

  const race = await Promise.all([
    create(1, [line(3, 40)], null),
    request('/orders', 2, 'POST', { ...orderDetails, items: [line(3, 40)] }, null),
  ]);
  assert.deepEqual(race.map((response) => response.httpStatus).sort(), [201, 422]);
  assert.equal(await availability(3), 10);
  if (race[0].httpStatus === 201) await request(`/bookings/${race[0].data.id}/cancel`, 1, 'POST');
  const cancelled = await create(1, [line(2, 50)]);
  const beforeDecline = await getBooking(cancelled.data.id);
  const declinedUrl = `/bookings/${cancelled.data.id}/extension`;
  await request(declinedUrl, 1, 'POST', {});
  await request(declinedUrl, 3, 'PATCH', { decision: 'DECLINED' });
  assert.equal((await getBooking(cancelled.data.id)).expires_at, beforeDecline.expires_at);
  await request(`/bookings/${cancelled.data.id}/cancel`, 1, 'POST');
  assert.equal(await availability(2), 50);
  const [product] = await query('SELECT quantity FROM finished_goods WHERE id = 1');
  assert.equal(product.quantity, 60);

  const pending = await request('/orders', 1, 'POST', {
    ...orderDetails, notes: 'Check transport later', items: [line(2, 30)],
  }, 201);
  const sourceOrderId = pending.data.id;
  const convertUrl = `/bookings/from-order/${sourceOrderId}`;
  assert.equal(await availability(2), 20);
  await request(convertUrl, 1, 'POST', undefined, 403);
  await request(`/bookings/from-order/${pendingWarehouseOrder}`, 3, 'POST', undefined, 409);
  const existingBooking = await create(1, [line(1, 1)]);
  const conflict = await request(convertUrl, 3, 'POST', undefined, 409);
  assert.equal(conflict.code, 'ACTIVE_BOOKING_EXISTS');
  assert.equal((await query('SELECT status FROM orders WHERE id = ?', [sourceOrderId]))[0].status, 'PENDING');
  await request(`/bookings/${existingBooking.data.id}/cancel`, 1, 'POST');

  const attempts = await Promise.all([
    request(convertUrl, 4, 'POST', undefined, null),
    request(convertUrl, 3, 'POST', undefined, null),
  ]);
  assert.deepEqual(attempts.map((row) => row.httpStatus).sort(), [200, 201]);
  const sourceBookingId = attempts[0].data.booking_id;
  assert.ok(attempts.every((row) => row.data.booking_id === sourceBookingId && row.data.status === 'BOOKED'));
  const sourceBooking = await getBooking(sourceBookingId);
  assert.equal(sourceBooking.source_order_id, sourceOrderId);
  assert.equal(sourceBooking.customer_details.notes, 'Check transport later');
  assert.equal(Date.parse(sourceBooking.expires_at) - Date.parse(sourceBooking.created_at), 48 * 60 * 60 * 1000);
  assert.deepEqual(sourceBooking.items.map(({ finished_good_id, qty_pairs }) => [finished_good_id, qty_pairs]), [[2, 30]]);
  assert.equal(await availability(2), 20);
  const bookedOrders = await request('/orders?status=BOOKED&include_items=0', 4);
  assert.deepEqual(bookedOrders.data.map((order) => [order.id, order.status, order.stock_booking_id]), [[sourceOrderId, 'BOOKED', sourceBookingId]]);
  const [sourceItem] = await query('SELECT qty_ordered FROM order_items WHERE order_id = ?', [sourceOrderId]);
  assert.equal(sourceItem.qty_ordered, 30);

  const placedAgain = await request('/orders', 1, 'POST', {
    ...sourceBooking.customer_details, booking_id: sourceBookingId, booking_version: sourceBooking.version,
  }, 201);
  assert.equal(await availability(2), 20);
  const report = await request('/production-orders?level=PRODUCT&selection=2', 3);
  assert.equal(report.data.report.summary.ordered_pairs, 30);
  assert.deepEqual(report.data.report.order_details.map((order) => order.order_id), [placedAgain.data.id]);
  const finalBooking = await getBooking(sourceBookingId);
  assert.equal(finalBooking.converted_order_id, placedAgain.data.id);
  assert.equal(finalBooking.source_order_id, sourceOrderId);
  await request(`/bookings/${sourceBookingId}`, 3, 'DELETE', undefined, 409);
  await request(`/bookings/${expiringId}`, 3, 'DELETE', undefined, 409);

  const allocatedOrder = await request('/orders', 2, 'POST', { ...orderDetails, items: [line(6, 10)] }, 201);
  const allocatedConversion = await request(`/bookings/from-order/${allocatedOrder.data.id}`, 4, 'POST', undefined, 409);
  assert.equal(allocatedConversion.code, 'PRODUCT_NOT_BOOKABLE');
  assert.equal((await query('SELECT status FROM orders WHERE id = ?', [allocatedOrder.data.id]))[0].status, 'PENDING');

  const orderToCancel = await request('/orders', 1, 'POST', { ...orderDetails, items: [line(2, 10)] }, 201);
  const cancelConversionUrl = `/bookings/from-order/${orderToCancel.data.id}`;
  const pendingCancellation = await request(cancelConversionUrl, 3, 'POST', undefined, 201);
  const cancelledBookingId = pendingCancellation.data.booking_id;
  const cancelledBookingUrl = `/bookings/${cancelledBookingId}`;
  await request(cancelledBookingUrl, 3, 'DELETE', undefined, 409);
  assert.equal(await availability(2), 10);
  await request(`${cancelledBookingUrl}/cancel`, 1, 'POST');
  assert.equal(await availability(2), 20);
  assert.equal((await getBooking(cancelledBookingId)).status, 'CANCELLED');
  await request(cancelledBookingUrl, 1, 'DELETE', undefined, 403);
  await request(cancelledBookingUrl, 4, 'DELETE', undefined, 403);
  await Promise.all([
    request(cancelledBookingUrl, 3, 'DELETE'),
    request(cancelledBookingUrl, 3, 'DELETE'),
  ]);
  assert.equal(await availability(2), 20);
  await request(cancelledBookingUrl, 1, 'GET', undefined, 404);
  for (const { url, user } of [{ url: '/bookings', user: 1 }, { url: '/bookings/admin', user: 3 }]) {
    const { data } = await request(url, user);
    assert.ok(data.every((row) => row.id !== cancelledBookingId));
  }
  const [archivedBooking] = await query('SELECT status, deleted_by, source_order_id FROM order_bookings WHERE id = ?', [cancelledBookingId]);
  assert.deepEqual(
    [archivedBooking.status, archivedBooking.deleted_by, archivedBooking.source_order_id],
    ['CANCELLED', 3, orderToCancel.data.id]
  );
  const ordersAfterDeletion = await request('/orders?status=BOOKED&include_items=0', 1);
  const linkedOrder = ordersAfterDeletion.data.find((order) => order.id === orderToCancel.data.id);
  assert.equal(linkedOrder.stock_booking_id, cancelledBookingId);
  assert.equal(Number(linkedOrder.stock_booking_deleted), 1);
  await request(cancelConversionUrl, 3, 'POST', undefined, 409);
  const [deletionAudit] = await query(
    "SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'BOOKING_DELETED' AND record_id = ?",
    [cancelledBookingId]
  );
  assert.equal(Number(deletionAudit.count), 1);
});
