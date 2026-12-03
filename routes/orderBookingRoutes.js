const router = require('express').Router();
const bookings = require('../controllers/orderBookingController');
const orders = require('../controllers/orderController');
const { authenticate, authorize } = require('../middleware/authMiddleware');

const customer = authorize('USER');
const manageBookings = authorize('ADMIN', 'CO_ADMIN');

router.use(authenticate);
router.get('/', customer, bookings.listMine);
router.post('/', customer, (req, res, next) => orders.create(req, res, next, 'create'));
router.get('/current', customer, bookings.getCurrent);
router.get('/admin', manageBookings, bookings.listAdmin);
router.post('/from-order/:id', manageBookings, bookings.convertPendingOrder);
router.get('/:id', customer, bookings.getMine);
router.put('/:id', customer, (req, res, next) => orders.create(req, res, next, 'edit'));
router.delete('/:id', authorize('ADMIN'), bookings.deleteCancelled);
router.post('/:id/cancel', customer, bookings.cancel);
router.post('/:id/extension', customer, bookings.requestExtension);
router.patch('/:id/extension', manageBookings, bookings.decideExtension);

module.exports = router;
