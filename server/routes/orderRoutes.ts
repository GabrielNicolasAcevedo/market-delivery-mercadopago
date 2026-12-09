import express from 'express'
import auth from '../middleware/auth.js';
import { confirmMercadoPagoOrder, createOrder, getAllOrders, getOrder, getOrderLocation, getUserOrders, updateOrderStatus } from '../controllers/orderController.js';
import admin from '../middleware/admin.js';

const orderRouter = express.Router();

orderRouter.get('/', auth, getUserOrders)
orderRouter.get('/all', auth, admin, getAllOrders)
orderRouter.get('/:id', auth, getOrder)
orderRouter.get('/:id/location', auth, getOrderLocation)

orderRouter.post('/', auth, createOrder);
orderRouter.post('/:id/confirm-payment', auth, confirmMercadoPagoOrder);
orderRouter.put('/:id/status', auth, admin, updateOrderStatus);

export default orderRouter;