const test = require("node:test");
const assert = require("node:assert/strict");
const { app } = require("../app");
const bookingRouter = require("../routes/orderBookingRoutes");

test("app exposes liveness and readiness routes without identifying Express", () => {
  const routePaths = app._router.stack
    .map((layer) => layer.route?.path)
    .filter(Boolean);

  assert.equal(app.enabled("x-powered-by"), false);
  assert.ok(routePaths.includes("/api/health"));
  assert.ok(routePaths.includes("/api/ready"));
});

test("app mounts the stock booking router at its public API path", () => {
  assert.equal(typeof bookingRouter, "function");
  const bookingLayer = app._router.stack.find((layer) => layer.handle === bookingRouter);
  assert.ok(bookingLayer?.match("/api/order-bookings"));
});

test("a malformed booking route does not take the rest of the API down", (t) => {
  const appPath = require.resolve("../app");
  const bookingPath = require.resolve("../routes/orderBookingRoutes");
  const originalApp = require.cache[appPath];
  const originalRouter = require.cache[bookingPath].exports;
  require.cache[bookingPath].exports = {};
  delete require.cache[appPath];
  t.after(() => {
    require.cache[bookingPath].exports = originalRouter;
    require.cache[appPath] = originalApp;
  });
  const log = t.mock.method(console, "error", () => {});

  const { app: degradedApp } = require("../app");
  const layers = degradedApp._router.stack;
  assert.ok(layers.some((layer) => layer.route?.path === "/api/health"));
  const bookingLayer = layers.find((layer) => layer.handle.name === "bookingUnavailable");
  assert.ok(bookingLayer?.match("/api/order-bookings"));
  assert.equal(bookingLayer.match("/api/orders"), false);
  bookingLayer.handle({}, {
    status(code) {
      assert.equal(code, 503);
      return this;
    },
    json(body) {
      assert.equal(body.code, "BOOKING_ROUTE_UNAVAILABLE");
    },
  });
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0].arguments[1].message, /requires a middleware function/);
});
