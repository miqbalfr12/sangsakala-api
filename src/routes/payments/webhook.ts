/**
 * @file payments/webhook.ts
 * @description Route-route DOKU webhook dan status inquiry:
 *   GET  /payments/doku-notify              — Health check endpoint
 *   POST /payments/doku-notify              — DOKU payment notification webhook
 *   GET  /payments/check-doku/:invoiceNumber — Status inquiry + auto-reconciliation
 */

import { Hono } from "hono";
import { paymentLogger } from "../../utils/logger";
import { db } from "../../db";
import {
  ktaMembers,
  paymentTransactions,
} from "../../db/schema";
import { dokuService } from "../../lib/doku";
import { fulfillEventRegistrationPayment, fulfillKtaPayment, sendWebhookDebugToWa } from "./fulfillment";
import { eq, or, desc } from "drizzle-orm";

export const paymentsWebhookRouter = new Hono();

// ==========================================
// 11. GET /payments/doku-notify (Health check)
// ==========================================
paymentsWebhookRouter.get("/doku-notify", async (c) => {
  return c.json({
    status: "OK",
    service: "Sangsakala DOKU Webhook Notification Endpoint",
    time: new Date().toISOString(),
  });
});

// ==========================================
// 11. POST /payments/doku-notify (Webhook from DOKU)
// ==========================================
paymentsWebhookRouter.post("/doku-notify", async (c) => {
  paymentLogger.info("==================================================");
  paymentLogger.info(`📥 [DOKU Webhook] INCOMING POST ${c.req.path} at ${new Date().toISOString()}`);
  let rawBody = "";
  try {
    const allHeaders = c.req.header();
    paymentLogger.info("📥 [DOKU Webhook Headers]:", JSON.stringify(allHeaders, null, 2));

    // 1. Ambil RAW text body (Kritis: jangan panggil c.req.json() dulu agar bytes utuh untuk digest)
    rawBody = await c.req.text();
    paymentLogger.info("📥 [DOKU Webhook Raw Body]:", rawBody);

    const signature = c.req.header("signature") || c.req.header("Signature") || "";
    const clientId = c.req.header("client-id") || c.req.header("Client-Id") || "";
    const requestId = c.req.header("request-id") || c.req.header("Request-Id") || "";
    const timestamp = c.req.header("request-timestamp") || c.req.header("Request-Timestamp") || "";

    // 2. Verifikasi signature HMAC-SHA256
    const verifyRes = dokuService.verifyWebhookSignatureDetail(
      signature,
      clientId,
      requestId,
      timestamp,
      rawBody,
      c.req.path
    );

    if (!verifyRes.isValid) {
      paymentLogger.error("🚨 [DOKU Webhook] Signature TIDAK VALID!", {
        reason: verifyRes.reason,
        debug: verifyRes.debug,
      });

      sendWebhookDebugToWa({
        title: "Signature DOKU Tidak Cocok / Tidak Valid",
        errorType: "SIGNATURE_MISMATCH",
        details: {
          "Alasan": verifyRes.reason || "Hash Mismatch",
          "Client-Id": clientId || "(Kosong)",
          "Request-Id": requestId || "(Kosong)",
          "Request-Timestamp": timestamp || "(Kosong)",
          "Signature Diterima": signature || "(Kosong)",
          "Signature Diharapkan": verifyRes.debug?.expectedSignature || "(N/A)",
          "Digest SHA256": verifyRes.debug?.digest || "(N/A)",
          "Target Path": verifyRes.debug?.targetPath || c.req.path,
          "Body Length": `${rawBody.length} bytes`,
        },
        rawBody,
      });

      return c.text("Invalid Signature", 401);
    }

    paymentLogger.info("✅ [DOKU Webhook] Signature VALID! Memproses payload...");

    // 3. Parse JSON payload
    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch (parseErr: any) {
      paymentLogger.error("🚨 [DOKU Webhook] JSON Parse Error:", parseErr);
      sendWebhookDebugToWa({
        title: "Payload Body Bukan Format JSON Valid",
        errorType: "INVALID_JSON_BODY",
        details: {
          "Error": parseErr.message,
          "Request-Id": requestId,
          "Body Length": `${rawBody.length} bytes`,
        },
        rawBody,
      });
      return c.text("Bad Request: Invalid JSON", 400);
    }

    const invoiceNumber = payload.order?.invoice_number;
    const paymentStatus = (payload.payment?.status || payload.transaction?.status || "").toUpperCase();
    const paymentChannel = payload.channel?.id || payload.acquirer?.id || "DOKU_VA_OR_QRIS";

    paymentLogger.info(`🔔 [DOKU Webhook] Notifikasi untuk ${invoiceNumber}: status=${paymentStatus}, channel=${paymentChannel}`);

    if (!invoiceNumber) {
      sendWebhookDebugToWa({
        title: "Order Invoice Number Tidak Ditemukan di Payload",
        errorType: "MISSING_INVOICE_NUMBER",
        details: {
          "Request-Id": requestId,
          "Payload Keys": Object.keys(payload).join(", "),
        },
        rawBody,
      });
      return c.text("Missing invoice_number", 400);
    }

    // 4. Cari transaksi di database (Idempotency Check)
    const tx = await db.query.paymentTransactions.findFirst({
      where: eq(paymentTransactions.invoiceNumber, invoiceNumber),
    });

    if (!tx) {
      console.warn(`⚠️ [DOKU Webhook] Transaksi ${invoiceNumber} tidak ditemukan di database.`);
      sendWebhookDebugToWa({
        title: `Invoice ${invoiceNumber} Tidak Ditemukan di Database`,
        errorType: "TRANSACTION_NOT_FOUND",
        details: {
          "Invoice Number": invoiceNumber,
          "Status DOKU": paymentStatus,
          "Channel": paymentChannel,
        },
        rawBody,
      });
      return c.text("OK", 200); // Return 200 agar DOKU tidak retry terus
    }

    if (tx.status === "SUCCESS") {
      paymentLogger.info(`ℹ️ [DOKU Webhook] Transaksi ${invoiceNumber} sudah diproses sebelumnya (Idempotent).`);
      return c.text("OK", 200);
    }

    // 5. Update status transaksi
    const isSuccess = paymentStatus === "SUCCESS";
    const newTxStatus = isSuccess ? "SUCCESS" : paymentStatus === "EXPIRED" ? "EXPIRED" : "FAILED";

    const existingPayload = (tx.webhookPayload as any) || {};
    const bundleKtaMemberIds: string[] = Array.isArray(existingPayload?.bundleKtaMemberIds) && existingPayload.bundleKtaMemberIds.length > 0
      ? existingPayload.bundleKtaMemberIds
      : (tx.ktaMemberId ? [tx.ktaMemberId] : []);

    await db
      .update(paymentTransactions)
      .set({
        status: newTxStatus,
        paymentChannel,
        webhookPayload: {
          ...existingPayload,
          ...payload,
          bundleKtaMemberIds,
        },
        webhookReceivedAt: new Date(),
        paidAt: isSuccess ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(paymentTransactions.invoiceNumber, invoiceNumber));

    // 6. Jalankan pemenuhan bisnis jika status SUCCESS
    if (isSuccess) {
      const actualPaidAmount = payload.order?.amount ? Number(payload.order.amount) : tx.amount;

      if (tx.transactionType === "EVENT_REGISTRATION" && tx.orderId) {
        await fulfillEventRegistrationPayment(tx.orderId, { paymentChannel, amount: actualPaidAmount });
      } else if ((tx.transactionType === "KTA_ACTIVATION" || tx.transactionType === "KTA_RENEWAL") && tx.ktaMemberId) {
        await fulfillKtaPayment(tx.ktaMemberId, {
          paymentChannel,
          transactionType: tx.transactionType,
          amount: actualPaidAmount,
          orderId: tx.orderId || undefined,
        });
      } else if (
        tx.transactionType === "BUNDLE" ||
        tx.transactionType === "BUNDLE_NEW" ||
        tx.transactionType === "BUNDLE_RENEWAL"
      ) {
        if (tx.orderId) await fulfillEventRegistrationPayment(tx.orderId, { paymentChannel, amount: actualPaidAmount });

        for (const mId of bundleKtaMemberIds) {
          const member = await db.query.ktaMembers.findFirst({
            where: eq(ktaMembers.id, mId),
          });
          const isRenewal = member?.status === "BERAKHIR" || Boolean(member?.ktaNumber);
          await fulfillKtaPayment(mId, {
            paymentChannel,
            transactionType: isRenewal ? "KTA_RENEWAL" : "KTA_ACTIVATION",
            amount: isRenewal ? 80000 : 125000,
            orderId: tx.orderId || undefined,
          });
        }
      }
    }

    return c.text("OK", 200);
  } catch (err: any) {
    paymentLogger.error("❌ [DOKU Webhook Exception]:", err);
    sendWebhookDebugToWa({
      title: "Unhandled Exception saat Memproses Webhook",
      errorType: "SERVER_EXCEPTION",
      details: {
        "Pesan": err.message || "Unknown Error",
        "Stack Snippet": err.stack?.slice(0, 250) || "-",
      },
      rawBody,
    });
    return c.text("Internal Error", 500);
  }
});

// ==========================================
// 12. GET /payments/check-doku/:invoiceNumber (Status Inquiry)
// ==========================================
paymentsWebhookRouter.get("/check-doku/:invoiceNumber", async (c) => {
  try {
    const param = c.req.param("invoiceNumber");
    let tx = await db.query.paymentTransactions.findFirst({
      where: or(
        eq(paymentTransactions.invoiceNumber, param),
        eq(paymentTransactions.orderId, param)
      ),
      orderBy: [desc(paymentTransactions.createdAt)],
    });

    if (!tx) {
      return c.json({ success: false, message: "Transaksi tidak ditemukan." }, 404);
    }

    // Auto-reconciliation fallback jika masih WAITING_PAYMENT
    if (tx.status === "WAITING_PAYMENT") {
      try {
        const dokuStatusRes = await dokuService.checkOrderStatus(tx.invoiceNumber) as any;
        const transStatus = (
          dokuStatusRes?.transaction?.status ||
          dokuStatusRes?.virtual_account_payment?.status ||
          dokuStatusRes?.order?.status ||
          ""
        ).toUpperCase();

        if (transStatus === "SUCCESS") {
          paymentLogger.info(`✅ [Check DOKU] Order ${tx.invoiceNumber} terverifikasi LUNAS di DOKU API! Menjalankan auto-reconciliation...`);
          const paymentChannel =
            dokuStatusRes.channel?.id ||
            dokuStatusRes.acquirer?.id ||
            dokuStatusRes.service?.id ||
            "DOKU_VA_OR_QRIS";

          const existingPayload = (tx.webhookPayload as any) || {};
          const bundleKtaMemberIds: string[] = Array.isArray(existingPayload?.bundleKtaMemberIds) && existingPayload.bundleKtaMemberIds.length > 0
            ? existingPayload.bundleKtaMemberIds
            : (tx.ktaMemberId ? [tx.ktaMemberId] : []);

          await db
            .update(paymentTransactions)
            .set({
              status: "SUCCESS",
              paymentChannel,
              webhookPayload: {
                ...existingPayload,
                dokuCheckStatus: dokuStatusRes,
                bundleKtaMemberIds,
              },
              webhookReceivedAt: new Date(),
              paidAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(paymentTransactions.invoiceNumber, tx.invoiceNumber));

          // Jalankan pemenuhan
          if (tx.transactionType === "EVENT_REGISTRATION" && tx.orderId) {
            await fulfillEventRegistrationPayment(tx.orderId, { paymentChannel, amount: tx.amount });
          } else if ((tx.transactionType === "KTA_ACTIVATION" || tx.transactionType === "KTA_RENEWAL") && tx.ktaMemberId) {
            await fulfillKtaPayment(tx.ktaMemberId, {
              paymentChannel,
              transactionType: tx.transactionType,
              amount: tx.amount,
              orderId: tx.orderId || undefined,
            });
          } else if (
            tx.transactionType === "BUNDLE" ||
            tx.transactionType === "BUNDLE_NEW" ||
            tx.transactionType === "BUNDLE_RENEWAL"
          ) {
            if (tx.orderId) await fulfillEventRegistrationPayment(tx.orderId, { paymentChannel, amount: tx.amount });
            for (const mId of bundleKtaMemberIds) {
              const member = await db.query.ktaMembers.findFirst({
                where: eq(ktaMembers.id, mId),
              });
              const isRenewal = member?.status === "BERAKHIR" || Boolean(member?.ktaNumber);
              await fulfillKtaPayment(mId, {
                paymentChannel,
                transactionType: isRenewal ? "KTA_RENEWAL" : "KTA_ACTIVATION",
                amount: isRenewal ? 80000 : 125000,
                orderId: tx.orderId || undefined,
              });
            }
          }

          tx = {
            ...tx,
            status: "SUCCESS",
            paymentChannel,
            paidAt: new Date(),
          };
        }
      } catch (checkErr: any) {
        console.warn(`⚠️ [Check DOKU] Gagal mengecek status ke DOKU API untuk ${tx.invoiceNumber}:`, checkErr.message);
      }
    }

    const currentStatus = tx.status;
    return c.json({
      success: true,
      status: currentStatus,
      data: {
        invoiceNumber: tx.invoiceNumber,
        orderId: tx.orderId,
        status: currentStatus,
        amount: tx.amount,
        paymentChannel: tx.paymentChannel,
        paymentUrl: tx.dokuPaymentUrl,
        paidAt: tx.paidAt,
        isExpired: tx.dokuExpiredDate ? new Date(tx.dokuExpiredDate) < new Date() : false,
      },
    });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});
