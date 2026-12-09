import { Request, Response } from "express";
import { prisma } from "../config/prisma.js";
import { inngest } from "../inngest/index.js";
import { MercadoPagoConfig, Preference } from "mercadopago";
import {
    MercadoPagoPaymentValidationError,
    processMercadoPagoPayment,
} from "../services/mercadopagoPayment.js";

const preference = process.env.MP_ACCESS_TOKEN
    ? new Preference(new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN }))
    : undefined;

// Create order
// POST /api/orders
export const createOrder = async (req: Request, res: Response) => {
    const { items, shippingAddress, paymentMethod } = req.body ?? {};

    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: "No order items" })
    }

    if (paymentMethod !== "card" && paymentMethod !== "cash") {
        return res.status(400).json({ message: "Invalid payment method" });
    }

    const quantities = new Map<string, number>();
    for (const item of items) {
        if (
            !item ||
            typeof item.product !== "string" ||
            item.product.trim().length === 0 ||
            !Number.isInteger(item.quantity) ||
            item.quantity <= 0
        ) {
            return res.status(400).json({ message: "Invalid order items" });
        }

        quantities.set(item.product, (quantities.get(item.product) ?? 0) + item.quantity);
    }

    let checkoutUrls: { frontendUrl: string; notificationUrl: string } | undefined;
    if (paymentMethod === "card") {
        const backendUrl = process.env.SERVER_URL;
        const frontendUrl = process.env.CLIENT_URL;

        if (!preference || !backendUrl || !frontendUrl) {
            const missingConfiguration = [
                !preference && "MP_ACCESS_TOKEN",
                !backendUrl && "SERVER_URL",
                !frontendUrl && "CLIENT_URL",
            ].filter(Boolean);
            console.error("Mercado Pago checkout configuration is incomplete", {
                missing: missingConfiguration,
            });
            return res.status(500).json({ message: "Payment service is not configured" });
        }

        try {
            new URL(backendUrl);
            new URL(frontendUrl);
        } catch {
            console.error("Mercado Pago checkout URLs are invalid");
            return res.status(500).json({ message: "Payment service is not configured" });
        }

        checkoutUrls = {
            frontendUrl: frontendUrl.replace(/\/+$/, ""),
            notificationUrl: `${backendUrl.replace(/\/+$/, "")}/api/mercadopago/webhook`,
        };
    }

    const productIds = [...quantities.keys()];
    const products = await prisma.product.findMany({ where: { id: { in: productIds } } })
    const productMap = new Map(products.map((product) => [product.id, product]));

    for (const [productId, quantity] of quantities) {
        const product = productMap.get(productId)
        if (!product || (product.stock ?? 0) < quantity) {
            return res.status(404).json({ message: "Product out of stock" });
        }
    }

    const orderItems = [...quantities].map(([productId, quantity]) => {
        const dbProduct = productMap.get(productId);
        if (!dbProduct) {
            throw new Error(`Product ${productId} not found`);
        }

        return {
            product: dbProduct.id,
            name: dbProduct.name,
            image: dbProduct.image,
            price: dbProduct.price,
            quantity,
            unit: dbProduct.unit,
        };
    });

    const subtotal = orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const deliveryFee = subtotal > 20 ? 0 : 2;
    const tax = Math.round(subtotal * 0.08 * 100) / 100;
    const total = Math.round((subtotal + deliveryFee + tax) * 100) / 100;

    const order = await prisma.order.create({
        data: {
            userId: req.user!.id,
            items: orderItems,
            shippingAddress,
            paymentMethod,
            subtotal,
            deliveryFee,
            tax,
            total,
            statusHistory: [{ status: "Placed", note: "Order placed successfully", timestamp: new Date() }]
        }
    })

    if (checkoutUrls && preference) {
        const frontendUrl = new URL(checkoutUrls.frontendUrl);
        const returnUrls = frontendUrl.protocol === "https:"
            ? {
                back_urls: {
                    success: `${checkoutUrls.frontendUrl}/orders?clearCart=true&order_id=${encodeURIComponent(order.id)}`,
                    failure: `${checkoutUrls.frontendUrl}/checkout`,
                    pending: `${checkoutUrls.frontendUrl}/checkout`,
                },
                auto_return: "approved",
            }
            : {};

        const preferenceResponse = await preference.create({
            body: {
                items: [
                    {
                        id: order.id,
                        title: "Payment Groceries",
                        quantity: 1,
                        unit_price: total,
                        currency_id: "ARS",
                    },
                ],
                payment_methods: {
                    installments: 1,
                    default_installments: 1,
                },
                external_reference: order.id,
                notification_url: checkoutUrls.notificationUrl,
                ...returnUrls,
            },
        });

        if (!preferenceResponse.init_point) {
            console.error("Mercado Pago preference response has no init_point", {
                orderId: order.id,
            });
            return res.status(502).json({ message: "Unable to create payment checkout" });
        }

        console.info("Mercado Pago preference created", {
            orderId: order.id,
            preferenceId: preferenceResponse.id,
            notificationUrl: checkoutUrls.notificationUrl,
        });

        return res.json({
            url: preferenceResponse.init_point,
        });
    }

    res.json({ order })

    // Decrease stock
    for (const item of orderItems) {
        await prisma.product.update({
            where: { id: item.product },
            data: { stock: { decrement: item.quantity } }
        });
    }

    // Send stock update events for each product in order
    for (const item of orderItems) {
        await inngest.send({
            name: "inventory/stock.updated",
            data: { productId: item.product }
        })
    }

    // Send auto assign rider after 5min
    await inngest.send({
        name: "order/placed",
        data: {
            orderId: order.id
        }
    });
}

export const confirmMercadoPagoOrder = async (req: Request, res: Response) => {
    const orderId = req.params.id as string;
    const paymentId = req.body?.paymentId;

    if (typeof paymentId !== "string" || paymentId.length === 0) {
        return res.status(400).json({ message: "Missing Mercado Pago payment ID" });
    }

    const order = await prisma.order.findFirst({
        where: {
            id: orderId,
            userId: req.user!.id,
            paymentMethod: "card",
        },
    });

    if (!order) {
        return res.status(404).json({ message: "Order not found" });
    }

    try {
        const result = await processMercadoPagoPayment(paymentId, order.id);
        if (!result.approved) {
            return res.status(409).json({ message: "Mercado Pago has not approved this payment yet" });
        }

        const updatedOrder = await prisma.order.findUnique({
            where: { id: order.id },
        });

        if (!updatedOrder?.isPaid) {
            console.error("Approved Mercado Pago payment did not update its order", {
                orderId: order.id,
                paymentId,
            });
            return res.status(500).json({ message: "Unable to confirm the order payment" });
        }

        return res.json({ order: updatedOrder });
    } catch (error) {
        if (error instanceof MercadoPagoPaymentValidationError) {
            console.warn("Rejected Mercado Pago return confirmation", {
                orderId: order.id,
                paymentId,
                reason: error.message,
            });
            return res.status(409).json({ message: "Payment does not match this order" });
        }

        console.error("Mercado Pago return confirmation error:", error);
        return res.status(502).json({ message: "Unable to verify payment with Mercado Pago" });
    }
};

// Get user's orders
// GET /api/orders
export const getUserOrders = async (req: Request, res: Response) => {
    const { status } = req.query;

    const where: any = {
        userId: req.user!.id,
        NOT: [{ paymentMethod: "card", isPaid: false }]
    }

    if (status && status !== "all") {
        where.status = status;
    }

    const orders = await prisma.order.findMany({
        where,
        include: { deliveryPartner: { select: { name: true, phone: true } } },
        orderBy: { createdAt: "desc" },
    })
    res.json({ orders })
}

// Get Single Order
// GET /api/orders/:id
export const getOrder = async (req: Request, res: Response) => {
    const order = await prisma.order.findFirst({
        where: { id: req.params.id as string, userId: req.user!.id },
        include: { deliveryPartner: { select: { name: true, phone: true, avatar: true, vehicleType: true } } }
    })

    if (!order) {
        return res.status(404).json({ message: "Order not found" });
    }
    res.json({ order })
}

// Update order status (admin)
// PUT /api/orders/:id/status
export const updateOrderStatus = async (req: Request, res: Response) => {
    const { status, note } = req.body;
    const order = await prisma.order.findUnique({ where: { id: req.params.id as string } })

    if (!order) {
        return res.status(404).json({ message: "Order not found" })
    }

    const history = (Array.isArray(order.statusHistory) ? order.statusHistory : []) as any[];
    history.push({ status, note: note || `Order ${status.toLowerCase()}`, timestamp: new Date() })

    const updateOrder = await prisma.order.update({
        where: { id: req.params.id as string },
        data: { status, statusHistory: history }
    })

    res.json({ order: updateOrder })
}

// Get all orders (admin)
// GET /api/orders/all
export const getAllOrders = async (req: Request, res: Response) => {

    const orders = await prisma.order.findMany({
        where: { NOT: [{ paymentMethod: "card", isPaid: false }] },
        include: {
            user: { select: { name: true, email: true } },
            deliveryPartner: { select: { name: true, phone: true, email: true } }
        },
        orderBy: { createdAt: "desc" },
    })
    res.json({ orders })
}

// Get Order Location
// GET /api/orders/:id/location
export const getOrderLocation = async (req: Request, res: Response) => {

    const order = await prisma.order.findFirst({
        where: { id: req.params.id as string, userId: req.user!.id },
        select: { liveLocation: true, status: true }
    })

    if (!order) return res.status(404).json({ message: "Order not found" });
    res.json({ liveLocation: order.liveLocation, status: order.status })
}