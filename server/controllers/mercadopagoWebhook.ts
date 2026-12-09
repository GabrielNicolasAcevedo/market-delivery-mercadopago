
import { Request, Response } from "express";
import {
    MercadoPagoConfig,
    Payment,
    WebhookSignatureValidator,
    InvalidWebhookSignatureError,
} from "mercadopago";
import { prisma } from "../config/prisma.js";
import { inngest } from "../inngest/index.js";

const client = new MercadoPagoConfig({
    accessToken: process.env.MP_ACCESS_TOKEN!,
});

const paymentClient = new Payment(client);

export const mercadopagoWebhook = async (req: Request, res: Response) => {
    try {
        const secret = process.env.MP_WEBHOOK_SECRET;
        const signature = req.headers["x-signature"];
        const requestId = req.headers["x-request-id"];
        const dataId = req.query["data.id"];

        if (!secret || typeof signature !== "string" ||
            typeof requestId !== "string" || typeof dataId !== "string") {
            return res.sendStatus(400);
        }

        // Verify that the notification comes from Mercado Pago.
        WebhookSignatureValidator.validate({
            xSignature: signature,
            xRequestId: requestId,
            dataId,
            secret,
        });

        // Only process payment notifications.
        if (req.query.type !== "payment") {
            return res.sendStatus(200);
        }

        // Retrieve the actual payment from Mercado Pago.
        const payment = await paymentClient.get({ id: dataId });

        if (payment.status !== "approved") {
            return res.sendStatus(200);
        }

        const orderId = payment.external_reference;

        if (!orderId) {
            return res.sendStatus(400);
        }

        // Find the corresponding order.
        const order = await prisma.order.findUnique({
            where: { id: orderId },
        });

        if (!order) {
            return res.sendStatus(404);
        }

        // Confirm that the payment matches the order.
        const paidAmount = Math.round(Number(payment.transaction_amount) * 100);
        const orderAmount = Math.round(order.total * 100);

        if (payment.currency_id !== "ARS" || paidAmount !== orderAmount) {
            console.error("Payment amount or currency does not match order:", orderId);
            return res.sendStatus(400);
        }

        // Mark as paid only once. This prevents duplicate stock deductions.
        const result = await prisma.order.updateMany({
            where: {
                id: orderId,
                isPaid: false,
            },
            data: {
                isPaid: true,
            },
        });

        // Another notification may already have processed this payment.
        if (result.count === 0) {
            return res.sendStatus(200);
        }

        // Decrease stock.
        const orderItems = Array.isArray(order.items) ? order.items as any[] : [];

        for (const item of orderItems) {
            await prisma.product.update({
                where: { id: item.product },
                data: { stock: { decrement: item.quantity } },
            });

            await inngest.send({
                name: "inventory/stock.updated",
                data: { productId: item.product },
            });
        }

        // Trigger order fulfillment.
        await inngest.send({
            name: "order/placed",
            data: { orderId },
        });

        return res.sendStatus(200);

    } catch (error) {
    if (error instanceof InvalidWebhookSignatureError) {
        return res.sendStatus(401);
    }

    console.error("Mercado Pago webhook error:", error);
    return res.sendStatus(500);
}
};
