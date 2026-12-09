
import { Request, Response } from "express";
import {
    WebhookSignatureValidator,
    InvalidWebhookSignatureError,
} from "mercadopago";
import {
    MercadoPagoPaymentValidationError,
    processMercadoPagoPayment,
} from "../services/mercadopagoPayment.js";

export const mercadopagoWebhook = async (req: Request, res: Response) => {
    try {
        const secret = process.env.MP_WEBHOOK_SECRET;
        const signature = req.headers["x-signature"];
        const requestId = req.headers["x-request-id"];
        const dataId = req.query["data.id"];
        const notificationType = req.query.type ?? req.body?.type;

        console.info("Mercado Pago webhook received", {
            requestId: typeof requestId === "string" ? requestId : undefined,
            notificationType,
            paymentId: typeof dataId === "string" ? dataId : undefined,
        });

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

        const result = await processMercadoPagoPayment(dataId);
        if (!result.approved) {
            return res.sendStatus(200);
        }

        console.info("Mercado Pago payment processed", {
            paymentId: dataId,
            orderId: result.orderId,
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

        if (error instanceof MercadoPagoPaymentValidationError) {
            console.error("Mercado Pago payment validation failed:", error.message);
            return res.sendStatus(200);
        }

        console.error("Mercado Pago webhook error:", error);
        return res.sendStatus(500);
    }
};
