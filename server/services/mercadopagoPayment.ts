import { MercadoPagoConfig, Payment } from "mercadopago";
import { inngest } from "../inngest/index.js";
import { prisma } from "../config/prisma.js";

const paymentClient = process.env.MP_ACCESS_TOKEN
    ? new Payment(new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN }))
    : undefined;

export class MercadoPagoPaymentValidationError extends Error {}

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

export const processMercadoPagoPayment = async (
    paymentId: string,
    expectedOrderId?: string,
) => {
    if (!paymentClient) {
        throw new Error("Mercado Pago is missing MP_ACCESS_TOKEN");
    }

    const payment = await paymentClient.get({ id: paymentId });
    if (payment.status !== "approved") {
        return { approved: false as const, orderId: payment.external_reference };
    }

    const orderId = payment.external_reference;
    if (!orderId || (expectedOrderId && orderId !== expectedOrderId)) {
        throw new MercadoPagoPaymentValidationError(
            "Approved Mercado Pago payment does not match the expected order",
        );
    }

    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order || order.paymentMethod !== "card") {
        throw new MercadoPagoPaymentValidationError(
            "Approved Mercado Pago payment references an unknown card order",
        );
    }

    const paidAmount = Number(payment.transaction_amount);
    if (
        payment.currency_id !== "ARS" ||
        !Number.isFinite(paidAmount) ||
        Math.round(paidAmount * 100) !== Math.round(order.total * 100)
    ) {
        throw new MercadoPagoPaymentValidationError(
            "Mercado Pago payment amount or currency does not match the order",
        );
    }

    const orderItems = order.items;
    if (
        !Array.isArray(orderItems) ||
        orderItems.length === 0 ||
        !orderItems.every(isOrderItem)
    ) {
        throw new MercadoPagoPaymentValidationError(
            "Order items are invalid; cannot apply Mercado Pago payment",
        );
    }

    await prisma.$transaction(async (transaction) => {
        const result = await transaction.order.updateMany({
            where: {
                id: orderId,
                OR: [{ isPaid: false }, { isPaid: null }],
            },
            data: {
                isPaid: true,
                status: "Placed",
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

    return { approved: true as const, orderId };
};
