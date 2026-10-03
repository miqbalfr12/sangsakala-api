/**
 * @file payments/checkout.ts
 * @description Route-route DOKU checkout session:
 *   POST /payments/checkout        — Buat DOKU session untuk pendaftaran event
 *   POST /payments/kta-checkout    — Buat DOKU session untuk aktivasi/perpanjangan KTA
 *   POST /payments/bundle-checkout — Buat DOKU session bundling event + KTA
 */

import { Hono } from "hono";
import { paymentLogger } from "../../utils/logger";
import { createHmac } from "node:crypto";
import { db } from "../../db";
import {
  participants,
  participantCategories,
  eventCategories,
  ktaMembers,
  paymentTransactions,
  fespatiClubs,
} from "../../db/schema";
import { sendWhatsAppMessage } from "../../lib/wabot";
import { dokuService } from "../../lib/doku";
import { parseSafeDate } from "./fulfillment";
import { eq, and, or, desc } from "drizzle-orm";

export const paymentsCheckoutRouter = new Hono();

// ==========================================
// 8. POST /payments/checkout (Event Registration DOKU Session)
// ==========================================
paymentsCheckoutRouter.post("/checkout", async (c) => {
  try {
    const body = await c.req.json();
    const { orderId, amount, callbackUrlResult } = body;

    if (!orderId) {
      return c.json({ success: false, message: "orderId wajib diisi." }, 400);
    }

    const participantsInOrder = await db.query.participants.findMany({
      where: eq(participants.orderId, orderId),
    });

    if (participantsInOrder.length === 0) {
      return c.json({ success: false, message: `Order ${orderId} tidak ditemukan.` }, 404);
    }

    const firstPart = participantsInOrder[0];
    const customerName = firstPart.koordinatorName || firstPart.name;
    const customerPhone = firstPart.koordinatorWhatsapp || firstPart.whatsapp || "08123456789";
    const customerEmail = firstPart.koordinatorEmail || firstPart.email || "";

    const payableAmount = amount ? Number(amount) : Number(firstPart.totalPrice) || 185000;

    const existingTx = await db.query.paymentTransactions.findFirst({
      where: and(
        eq(paymentTransactions.orderId, orderId),
        eq(paymentTransactions.status, "WAITING_PAYMENT")
      ),
      orderBy: [desc(paymentTransactions.createdAt)],
    });

    if (
      existingTx &&
      existingTx.dokuPaymentUrl &&
      existingTx.dokuExpiredDate &&
      new Date(existingTx.dokuExpiredDate) > new Date() &&
      Number(existingTx.amount) === payableAmount
    ) {
      return c.json({
        success: true,
        message: "Sesi checkout aktif ditemukan.",
        paymentUrl: existingTx.dokuPaymentUrl,
        tokenId: existingTx.dokuTokenId,
        invoiceNumber: existingTx.invoiceNumber,
      });
    }

    const invoiceNumber = `INV-EVT-${orderId}-${Date.now().toString().slice(-6)}`;

    const successToken = createHmac("sha256", process.env.DOKU_SECRET_KEY || "sangsakala_doku_secret_2026")
      .update(`${orderId}:${invoiceNumber}`)
      .digest("hex")
      .slice(0, 16);

    const baseCallback = callbackUrlResult || `https://sangsakala.com/checkout/success?order=${orderId}`;
    const finalCallbackUrl = `${baseCallback}${baseCallback.includes("?") ? "&" : "?"}success=${successToken}&inv=${invoiceNumber}`;

    const lineItems: { name: string; price: number; quantity: number }[] = [];
    const allOrderCatsDetailed = await db
      .select({
        participantName: participants.name,
        categoryName: eventCategories.name,
        paymentStatus: participantCategories.paymentStatus,
        isFreePass: participantCategories.isFreePass,
        price: eventCategories.price,
      })
      .from(participantCategories)
      .innerJoin(participants, eq(participantCategories.participantId, participants.id))
      .innerJoin(eventCategories, eq(participantCategories.categoryId, eventCategories.id))
      .where(eq(participants.orderId, orderId));

    for (const pc of allOrderCatsDetailed) {
      if (!pc.isFreePass && pc.paymentStatus !== "LUNAS") {
        const catPrice = pc.price ?? 30000;
        lineItems.push({
          name: `${pc.participantName} - ${pc.categoryName}`.slice(0, 50),
          price: catPrice,
          quantity: 1,
        });
      }
    }

    const currentLineSum = lineItems.reduce((acc, it) => acc + it.price * it.quantity, 0);

    if (currentLineSum < payableAmount) {
      const diff = payableAmount - currentLineSum;
      let ktaLabel = "Biaya Layanan KTA FESPATI";
      if (diff === 125000) {
        ktaLabel = "Pembuatan KTA Baru FESPATI";
      } else if (diff === 80000) {
        ktaLabel = "Perpanjangan KTA FESPATI";
      } else if (diff % 125000 === 0) {
        ktaLabel = `Pembuatan KTA Baru (${diff / 125000} Peserta)`;
      } else if (diff % 80000 === 0) {
        ktaLabel = `Perpanjangan KTA (${diff / 80000} Peserta)`;
      } else if (diff % 205000 === 0) {
        ktaLabel = "Pembuatan & Perpanjangan KTA FESPATI";
      }

      lineItems.push({
        name: `${firstPart.name} - ${ktaLabel}`.slice(0, 50),
        price: diff,
        quantity: 1,
      });
    } else if (currentLineSum > payableAmount) {
      lineItems.length = 0;
      lineItems.push({
        name: `Pendaftaran ${firstPart.name} - ${orderId}`.slice(0, 50),
        price: payableAmount,
        quantity: 1,
      });
    } else if (lineItems.length === 0 && payableAmount > 0) {
      lineItems.push({
        name: `Pendaftaran ${firstPart.name} - ${orderId}`.slice(0, 50),
        price: payableAmount,
        quantity: 1,
      });
    }

    const dokuResult = await dokuService.createCheckoutSession({
      invoiceNumber,
      amount: payableAmount,
      dueDateMinutes: 120,
      customer: {
        name: customerName,
        phone: customerPhone,
        email: customerEmail,
      },
      callbackUrlResult: finalCallbackUrl,
      lineItems,
    });

    await db.insert(paymentTransactions).values({
      invoiceNumber,
      transactionType: "EVENT_REGISTRATION",
      participantId: firstPart.id,
      eventId: firstPart.eventId,
      orderId,
      amount: payableAmount,
      dokuTokenId: dokuResult.tokenId,
      dokuPaymentUrl: dokuResult.paymentUrl,
      dokuExpiredDate: parseSafeDate(dokuResult.expiredDate),
      dokuRequestId: dokuResult.requestId,
      status: "WAITING_PAYMENT",
    });

    if (customerPhone) {
      const waMsg = `🏹 *LINK PEMBAYARAN EVENT — SANGSAKALA*

Halo *${customerName}*,

Pendaftaran event dengan Order ID *${orderId}* telah berhasil tercatat.
Nominal: *Rp ${payableAmount.toLocaleString("id-ID")}*

Silakan selesaikan pembayaran via QRIS / Virtual Account (BCA, Mandiri, BRI, BNI) melalui tautan berikut:
💳 ${dokuResult.paymentUrl}

_Link berlaku selama 2 jam._`;

      sendWhatsAppMessage(customerPhone, waMsg).catch((err) =>
        console.warn("⚠️ [Checkout WA] Gagal kirim WA:", err)
      );
    }

    return c.json({
      success: true,
      message: "Sesi pembayaran DOKU berhasil dibuat.",
      paymentUrl: dokuResult.paymentUrl,
      tokenId: dokuResult.tokenId,
      invoiceNumber,
    });
  } catch (err: any) {
    paymentLogger.error("❌ [Checkout Error]:", err);
    return c.json({ success: false, message: err.message || "Gagal membuat sesi pembayaran DOKU." }, 500);
  }
});

// ==========================================
// 9. POST /payments/kta-checkout (KTA Activation/Renewal DOKU Session)
// ==========================================
paymentsCheckoutRouter.post("/kta-checkout", async (c) => {
  try {
    const body = await c.req.json();
    const { ktaMemberId, isRenewal, callbackUrlResult } = body;

    if (!ktaMemberId) {
      return c.json({ success: false, message: "ktaMemberId wajib diisi." }, 400);
    }

    const member = await db.query.ktaMembers.findFirst({
      where: eq(ktaMembers.id, ktaMemberId),
    });

    if (!member) {
      return c.json({ success: false, message: "Anggota KTA tidak ditemukan." }, 404);
    }

    const activationPrice = parseInt(process.env.KTA_PRICE_ACTIVATION || "125000");
    const renewalPrice = parseInt(process.env.KTA_PRICE_RENEWAL || "80000");
    const amount = isRenewal ? renewalPrice : activationPrice;

    const invoiceNumber = `INV-KTA-${ktaMemberId.slice(0, 8)}-${Date.now().toString().slice(-6)}`;

    const lineItems = [
      {
        name: `${member.name} - ${isRenewal ? "Perpanjangan KTA" : "Aktivasi KTA Baru"}`.slice(0, 50),
        price: amount,
        quantity: 1,
      },
    ];

    const dokuResult = await dokuService.createCheckoutSession({
      invoiceNumber,
      amount,
      dueDateMinutes: 120,
      customer: {
        name: member.name,
        phone: member.whatsapp || "08123456789",
        email: member.email || "",
      },
      callbackUrlResult: callbackUrlResult || "https://sangsakala.com/kta",
      lineItems,
    });

    await db.insert(paymentTransactions).values({
      invoiceNumber,
      transactionType: isRenewal ? "KTA_RENEWAL" : "KTA_ACTIVATION",
      ktaMemberId,
      amount,
      dokuTokenId: dokuResult.tokenId,
      dokuPaymentUrl: dokuResult.paymentUrl,
      dokuExpiredDate: parseSafeDate(dokuResult.expiredDate),
      dokuRequestId: dokuResult.requestId,
      status: "WAITING_PAYMENT",
    });

    return c.json({
      success: true,
      message: "Sesi pembayaran KTA berhasil dibuat.",
      paymentUrl: dokuResult.paymentUrl,
      tokenId: dokuResult.tokenId,
      invoiceNumber,
      amount,
    });
  } catch (err: any) {
    paymentLogger.error("❌ [KTA Checkout Error]:", err);
    return c.json({ success: false, message: err.message || "Gagal membuat sesi pembayaran KTA." }, 500);
  }
});

// ==========================================
// 10. POST /payments/bundle-checkout (Event + KTA Bundling: New / Renewal)
// ==========================================
paymentsCheckoutRouter.post("/bundle-checkout", async (c) => {
  try {
    const body = await c.req.json();
    const { orderId, bundleType, ktaMemberId, bundleItems, eventAmount, callbackUrlResult } = body;

    if (!orderId) {
      return c.json({ success: false, message: "orderId wajib diisi." }, 400);
    }

    const participantsInOrder = await db.query.participants.findMany({
      where: eq(participants.orderId, orderId),
    });

    if (participantsInOrder.length === 0) {
      return c.json({ success: false, message: `Data pesanan ${orderId} tidak ditemukan.` }, 404);
    }

    const firstPart = participantsInOrder[0];

    const itemsToProcess: any[] = Array.isArray(bundleItems) && bundleItems.length > 0
      ? bundleItems
      : [{
          name: firstPart.name,
          whatsapp: firstPart.whatsapp || firstPart.koordinatorWhatsapp,
          email: firstPart.email || firstPart.koordinatorEmail,
          klub: firstPart.kontingen,
          provinsi: firstPart.provinsi,
          kabupatenKota: firstPart.kabupatenKota,
          asalSekolah: firstPart.asalSekolah,
          nisn: firstPart.nisn,
          bundleType: bundleType || "NEW",
          noKta: ktaMemberId,
        }];

    let totalBundleFee = 0;
    const finalKtaMemberIds: string[] = [];
    let hasAnyNew = false;
    let hasAnyRenewal = false;

    for (const item of itemsToProcess) {
      const rawKta = (item.noKta || item.ktaNumber) && (item.noKta || item.ktaNumber) !== "-" && (item.noKta || item.ktaNumber) !== "--" && (item.noKta || item.ktaNumber) !== "0" && (item.noKta || item.ktaNumber) !== "member-auto"
        ? String(item.noKta || item.ktaNumber).trim()
        : null;

      const isRenewal = item.bundleType === "RENEWAL" || Boolean(rawKta) || item.fee === 80000 || item.bundleFee === 80000 || item.actionLabel?.includes("Perpanjangan") || item.ktaActionLabel?.includes("Perpanjangan");

      let memberIdForThisItem: string | null = null;
      let itemFee = 0;

      if (isRenewal) {
        itemFee = item.fee ? Number(item.fee) : (item.bundleFee ? Number(item.bundleFee) : (item.ktaFee ? Number(item.ktaFee) : parseInt(process.env.KTA_PRICE_RENEWAL || "80000")));
        hasAnyRenewal = true;
      } else {
        itemFee = item.fee ? Number(item.fee) : (item.bundleFee ? Number(item.bundleFee) : (item.ktaFee ? Number(item.ktaFee) : parseInt(process.env.KTA_PRICE_ACTIVATION || "125000")));
        hasAnyNew = true;
      }

      if (rawKta) {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawKta);
        const existingMember = await db.query.ktaMembers.findFirst({
          where: isUuid ? or(eq(ktaMembers.id, rawKta), eq(ktaMembers.ktaNumber, rawKta)) : eq(ktaMembers.ktaNumber, rawKta),
        });

        if (existingMember) {
          memberIdForThisItem = existingMember.id;
        }
      }

      if (!memberIdForThisItem) {
        if (!isRenewal) {
          const clubToValidate = (item.klub || firstPart.kontingen || firstPart.koordinatorKlub || "").trim();
          const cleanClubName = clubToValidate.replace(/[\s\-_().]/g, "");
          if (!cleanClubName || cleanClubName === "test" || cleanClubName === "-") {
            return c.json({
              success: false,
              message: `Pembuatan KTA Baru FESPATI Garut tidak diizinkan untuk atlet ${item.name || firstPart.name}: Asal klub "${clubToValidate || '-'}" berada di luar naungan resmi FESPATI Garut. Layanan KTA FESPATI Garut khusus untuk klub anggota resmi FESPATI Garut.`,
            }, 400);
          }

          const allOfficialClubs = await db.query.fespatiClubs.findMany({
            where: eq(fespatiClubs.status, "ACTIVE"),
          });
          const isMatchedClub = allOfficialClubs.some((c) => {
            const cClean = c.name.trim().toLowerCase().replace(/[\s\-_().]/g, "");
            const targetClean = clubToValidate.toLowerCase().replace(/[\s\-_().]/g, "");
            if (cClean === targetClean) return true;
            const matchParen = c.name.match(/\((.*?)\)/);
            if (matchParen && matchParen[1]) {
              const parenClean = matchParen[1].trim().toLowerCase().replace(/[\s\-_().]/g, "");
              if (parenClean === targetClean) return true;
            }
            return false;
          });

          if (!isMatchedClub) {
            return c.json({
              success: false,
              message: `Pembuatan KTA Baru FESPATI Garut tidak diizinkan untuk atlet ${item.name || firstPart.name}: Asal klub "${clubToValidate}" tidak terdaftar dalam naungan resmi FESPATI Garut. Layanan KTA FESPATI Garut khusus untuk klub anggota resmi FESPATI Garut.`,
            }, 400);
          }
        }

        const cleanName = item.name?.trim() || firstPart.name;
        const cleanPhone = item.whatsapp || firstPart.whatsapp || firstPart.koordinatorWhatsapp || "";

        const existingPending = await db.query.ktaMembers.findFirst({
          where: and(
            eq(ktaMembers.name, cleanName),
            cleanPhone ? eq(ktaMembers.whatsapp, cleanPhone) : undefined
          ),
        });

        if (existingPending) {
          memberIdForThisItem = existingPending.id;
          const clubToSet = item.klub || item.kontingen || firstPart.kontingen || firstPart.koordinatorKlub || "";
          if (clubToSet && (!existingPending.kontingen || existingPending.kontingen === "-")) {
            await db
              .update(ktaMembers)
              .set({ kontingen: clubToSet })
              .where(eq(ktaMembers.id, existingPending.id))
              .catch(() => {});
          }
        } else {
          const [createdMember] = await db
            .insert(ktaMembers)
            .values({
              name: cleanName,
              ktaNumber: isRenewal && rawKta ? rawKta : null,
              email: item.email || firstPart.email || firstPart.koordinatorEmail || "",
              whatsapp: cleanPhone,
              kontingen: item.klub || item.kontingen || firstPart.kontingen || firstPart.koordinatorKlub || "",
              provinsi: item.provinsi || firstPart.provinsi || firstPart.koordinatorProvinsi || "",
              kabupatenKota: item.kabupatenKota || firstPart.kabupatenKota || firstPart.koordinatorKabupatenKota || "",
              asalSekolah: item.asalSekolah || firstPart.asalSekolah || "",
              nisn: item.nisn || firstPart.nisn || "",
              status: "PENDING_PAYMENT",
              membershipDuration: "1_TAHUN",
              memberRole: "ANGGOTA",
            })
            .returning();
          memberIdForThisItem = createdMember.id;
        }
      }

      totalBundleFee += itemFee;
      if (memberIdForThisItem) {
        finalKtaMemberIds.push(memberIdForThisItem);
      }
    }

    let calculatedUnpaidEventPrice = 0;
    const allOrderCats = await db
      .select({
        paymentStatus: participantCategories.paymentStatus,
        isFreePass: participantCategories.isFreePass,
        price: eventCategories.price,
      })
      .from(participantCategories)
      .innerJoin(participants, eq(participantCategories.participantId, participants.id))
      .innerJoin(eventCategories, eq(participantCategories.categoryId, eventCategories.id))
      .where(eq(participants.orderId, orderId));

    for (const pc of allOrderCats) {
      if (!pc.isFreePass && pc.paymentStatus !== "LUNAS") {
        calculatedUnpaidEventPrice += (pc.price ?? 30000);
      }
    }

    const baseEventPrice = calculatedUnpaidEventPrice;
    const totalBundleAmount = baseEventPrice + totalBundleFee;
    const txType = (hasAnyNew && hasAnyRenewal) ? "BUNDLE" : hasAnyRenewal ? "BUNDLE_RENEWAL" : "BUNDLE_NEW";

    const existingTx = await db.query.paymentTransactions.findFirst({
      where: and(
        eq(paymentTransactions.orderId, orderId),
        eq(paymentTransactions.status, "WAITING_PAYMENT")
      ),
      orderBy: [desc(paymentTransactions.createdAt)],
    });

    if (
      existingTx &&
      existingTx.dokuPaymentUrl &&
      existingTx.dokuExpiredDate &&
      new Date(existingTx.dokuExpiredDate) > new Date() &&
      Number(existingTx.amount) === totalBundleAmount
    ) {
      return c.json({
        success: true,
        message: "Sesi checkout bundling aktif ditemukan.",
        paymentUrl: existingTx.dokuPaymentUrl,
        tokenId: existingTx.dokuTokenId,
        invoiceNumber: existingTx.invoiceNumber,
        amount: totalBundleAmount,
      });
    }

    const invoiceNumber = `INV-BDL-${orderId}-${Date.now().toString().slice(-6)}`;

    const successToken = createHmac("sha256", process.env.DOKU_SECRET_KEY || "sangsakala_doku_secret_2026")
      .update(`${orderId}:${invoiceNumber}`)
      .digest("hex")
      .slice(0, 16);

    const baseCallback = callbackUrlResult || `https://sangsakala.com/checkout/success?order=${orderId}`;
    const finalCallbackUrl = `${baseCallback}${baseCallback.includes("?") ? "&" : "?"}success=${successToken}&inv=${invoiceNumber}`;

    const lineItems: { name: string; price: number; quantity: number }[] = [];

    const allOrderCatsDetailed = await db
      .select({
        participantName: participants.name,
        categoryName: eventCategories.name,
        paymentStatus: participantCategories.paymentStatus,
        isFreePass: participantCategories.isFreePass,
        price: eventCategories.price,
      })
      .from(participantCategories)
      .innerJoin(participants, eq(participantCategories.participantId, participants.id))
      .innerJoin(eventCategories, eq(participantCategories.categoryId, eventCategories.id))
      .where(eq(participants.orderId, orderId));

    for (const pc of allOrderCatsDetailed) {
      if (!pc.isFreePass && pc.paymentStatus !== "LUNAS") {
        const catPrice = pc.price ?? 30000;
        lineItems.push({
          name: `${pc.participantName} - ${pc.categoryName}`.slice(0, 50),
          price: catPrice,
          quantity: 1,
        });
      }
    }

    for (const item of itemsToProcess) {
      const rawKta = (item.noKta || item.ktaNumber) && (item.noKta || item.ktaNumber) !== "-" && (item.noKta || item.ktaNumber) !== "--" && (item.noKta || item.ktaNumber) !== "0" && (item.noKta || item.ktaNumber) !== "member-auto"
        ? String(item.noKta || item.ktaNumber).trim()
        : null;
      const isRenewal = item.bundleType === "RENEWAL" || Boolean(rawKta) || item.fee === 80000 || item.bundleFee === 80000 || item.actionLabel?.includes("Perpanjangan") || item.ktaActionLabel?.includes("Perpanjangan");
      const itemFee = isRenewal
        ? (item.fee ? Number(item.fee) : (item.bundleFee ? Number(item.bundleFee) : (item.ktaFee ? Number(item.ktaFee) : parseInt(process.env.KTA_PRICE_RENEWAL || "80000"))))
        : (item.fee ? Number(item.fee) : (item.bundleFee ? Number(item.bundleFee) : (item.ktaFee ? Number(item.ktaFee) : parseInt(process.env.KTA_PRICE_ACTIVATION || "125000"))));

      const ktaLabel = isRenewal ? "Perpanjangan KTA" : "Pembuatan KTA Baru";
      const pName = item.name || firstPart.name;
      lineItems.push({
        name: `${pName} - ${ktaLabel}`.slice(0, 50),
        price: itemFee,
        quantity: 1,
      });
    }

    const currentBundleSum = lineItems.reduce((acc, it) => acc + it.price * it.quantity, 0);
    if (currentBundleSum < totalBundleAmount) {
      const diff = totalBundleAmount - currentBundleSum;
      lineItems.push({
        name: `${firstPart.name} - Biaya Tambahan`.slice(0, 50),
        price: diff,
        quantity: 1,
      });
    } else if (currentBundleSum > totalBundleAmount && lineItems.length > 0) {
      lineItems.length = 0;
      lineItems.push({
        name: `Bundling Event & KTA - ${orderId}`.slice(0, 50),
        price: totalBundleAmount,
        quantity: 1,
      });
    } else if (lineItems.length === 0 && totalBundleAmount > 0) {
      lineItems.push({
        name: `Bundling Event & KTA - ${orderId}`.slice(0, 50),
        price: totalBundleAmount,
        quantity: 1,
      });
    }

    const dokuResult = await dokuService.createCheckoutSession({
      invoiceNumber,
      amount: totalBundleAmount,
      dueDateMinutes: 120,
      customer: {
        name: firstPart.koordinatorName || firstPart.name,
        phone: firstPart.koordinatorWhatsapp || firstPart.whatsapp || "08123456789",
        email: firstPart.koordinatorEmail || firstPart.email || "",
      },
      callbackUrlResult: finalCallbackUrl,
      lineItems,
    });

    await db.insert(paymentTransactions).values({
      invoiceNumber,
      transactionType: txType,
      participantId: firstPart.id,
      ktaMemberId: finalKtaMemberIds[0] || null,
      eventId: firstPart.eventId,
      orderId,
      amount: totalBundleAmount,
      dokuTokenId: dokuResult.tokenId,
      dokuPaymentUrl: dokuResult.paymentUrl,
      dokuExpiredDate: parseSafeDate(dokuResult.expiredDate),
      dokuRequestId: dokuResult.requestId,
      status: "WAITING_PAYMENT",
      webhookPayload: { bundleKtaMemberIds: finalKtaMemberIds },
    });

    const isActualNew = hasAnyNew || (!hasAnyRenewal);

    return c.json({
      success: true,
      message: `Sesi pembayaran bundling (Event + ${isActualNew ? "KTA Baru" : "Perpanjang KTA"}) berhasil dibuat.`,
      paymentUrl: dokuResult.paymentUrl,
      tokenId: dokuResult.tokenId,
      invoiceNumber,
      amount: totalBundleAmount,
    });
  } catch (err: any) {
    paymentLogger.error("❌ [Bundle Checkout Error]:", err);
    return c.json({ success: false, message: err.message || "Gagal membuat sesi bundling." }, 500);
  }
});
