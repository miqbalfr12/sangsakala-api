/**
 * @file payments/index.ts
 * @description Barrel router — mount semua sub-modul payments ke satu Hono router.
 *   Re-export fungsi fulfillment yang dipanggil dari router lain (misal: register/).
 *
 * Struktur modul:
 *   admin.ts       → GET /pending, POST /validate, /reject, /upload-bukti, /free-bypass
 *   checkout.ts    → POST /checkout, /kta-checkout, /bundle-checkout
 *   webhook.ts     → GET|POST /doku-notify, GET /check-doku/:invoiceNumber
 *   fulfillment.ts → Helper functions (tidak ada route HTTP)
 */

import { Hono } from "hono";
import { paymentsAdminRouter } from "./admin";
import { paymentsCheckoutRouter } from "./checkout";
import { paymentsWebhookRouter } from "./webhook";

const paymentsRouter = new Hono();

paymentsRouter.route("/", paymentsAdminRouter);
paymentsRouter.route("/", paymentsCheckoutRouter);
paymentsRouter.route("/", paymentsWebhookRouter);

export { paymentsRouter };

// Re-export fungsi fulfillment untuk digunakan oleh modul lain yang memerlukannya
export { fulfillEventRegistrationPayment, fulfillKtaPayment, parseSafeDate } from "./fulfillment";
