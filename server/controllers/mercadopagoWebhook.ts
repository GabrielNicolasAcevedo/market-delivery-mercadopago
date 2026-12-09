
import { Request, Response } from "express";
import {
    MercadoPagoConfig,
    Payment,
    WebhookSignatureValidator,
    InvalidWebhookSignatureError,
} from "mercadopago";
import { prisma } from "../config/prisma.js";
import { inngest } from "../inngest/index.js";

const paymentClient = process.env.MP_ACCESS_TOKEN
    ? new Payment(new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN }))
    : undefined;

const isOrderItem = (item: unknown): item is { product: string; quantity: number } =>
    item !== null &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    "product" in item &&
    typeof item.product === "string" &&
    "quantity" in item &&
    typeof item.quantity === "number" &&
    Number.isInteger(item.quantity) &&
    item.quantity > 0;

export const mercadopagoWebhook = async (req: Request, res: Response) => {
    try {
        const secret = process.env.MP_WEBHOOK_SECRET;
        const signature = req.headers["x-signature"];
        const requestId = req.headers["x-request-id"];
        const dataId = req.query["data.id"];
        const notificationType = req.query.type ?? req.body?.type;

        if (!secret) {
            console.error("Mercado Pago webhook is missing MP_WEBHOOK_SECRET");
            return res.sendStatus(500);
        }

        if (typeof signature !== "string" ||
            typeof requestId !== "string" || typeof dataId !== "string") {
            return res.sendStatus(400);
        }

        WebhookSignatureValidator.validate({
            xSignature: signature,
            xRequestId: requestId,
            dataId,
            secret,
        });

        if (notificationType !== "payment") {
            return res.sendStatus(200);
        }

        if (!paymentClient) {
            console.error("Mercado Pago webhook is missing MP_ACCESS_TOKEN");
            return res.sendStatus(500);
        }

        const payment = await paymentClient.get({ id: dataId });

        if (payment.status !== "approved") {
            return res.sendStatus(200);
        }

        const orderId = payment.external_reference;

        if (!orderId) {
            console.error("Approved Mercado Pago payment has no external_reference", {
                paymentId: dataId,
                requestId,
            });
            return res.sendStatus(200);
        }

        const order = await prisma.order.findUnique({
            where: { id: orderId },
        });

        if (!order) {
            console.error("Mercado Pago payment references an unknown order", {
                paymentId: dataId,
                orderId,
                requestId,
            });
            return res.sendStatus(200);
        }

        const paidAmount = Number(payment.transaction_amount);
        const orderAmount = Math.round(order.total * 100);

        if (
            payment.currency_id !== "ARS" ||
            !Number.isFinite(paidAmount) ||
            Math.round(paidAmount * 100) !== orderAmount
        ) {
            console.error("Mercado Pago payment amount or currency does not match order", {
                paymentId: dataId,
                orderId,
                requestId,
            });
            return res.sendStatus(200);
        }

        const orderItems = order.items;
        if (
            !Array.isArray(orderItems) ||
            orderItems.length === 0 ||
            !orderItems.every(isOrderItem)
        ) {
            console.error("Order has invalid items; cannot apply Mercado Pago payment", {
                paymentId: dataId,
                orderId,
                requestId,
            });
            return res.sendStatus(500);
        }

        const statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
        await prisma.$transaction(async (transaction) => {
            const result = await transaction.order.updateMany({
                where: {
                    id: orderId,
                    OR: [{ isPaid: false }, { isPaid: null }],
                },
                data: {
                    isPaid: true,
                    status: "Confirmed",
                    statusHistory: [
                        ...statusHistory,
                        {
                            status: "Confirmed",
                            note: "Payment approved by Mercado Pago",
                            timestamp: new Date().toISOString(),
                        },
                    ],
                },
            });

            if (result.count === 0) {
                return;
            }

            for (const item of orderItems) {
                await transaction.product.update({
                    where: { id: item.product },
                    data: { stock: { decrement: item.quantity } },
                });
            }
        });

        for (const item of orderItems) {
            await inngest.send({
                name: "inventory/stock.updated",
                id: `mp-stock-${orderId}-${item.product}`,
                data: { productId: item.product },
            });
        }

        await inngest.send({
            name: "order/placed",
            id: `mp-order-placed-${orderId}`,
            data: { orderId },
        });

        console.info("Mercado Pago payment processed", {
            paymentId: dataId,
            orderId,
            requestId,
        });
        return res.sendStatus(200);

    } catch (error) {
        if (error instanceof InvalidWebhookSignatureError) {
            console.warn("Rejected Mercado Pago webhook signature", {
                requestId: error.requestId,
                reason: error.reason,
            });
            return res.sendStatus(401);
        }

        console.error("Mercado Pago webhook error:", error);
        return res.sendStatus(500);
    }
};
