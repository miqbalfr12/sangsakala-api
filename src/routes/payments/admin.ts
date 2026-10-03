/**
 * @file payments/admin.ts
 * @description Route-route admin panel untuk manajemen pembayaran:
 *   GET  /payments/pending       — Daftar order pending, lunas, belum bayar
 *   POST /payments/validate      — Validasi manual pembayaran menjadi LUNAS
 *   POST /payments/reject        — Tolak bukti pembayaran
 *   POST /payments/upload-bukti  — Upload bukti transfer peserta
 *   POST /payments/free-bypass   — Set order/kategori sebagai Free (Rp 0)
 */

import { Hono } from "hono";
import { paymentLogger } from "../../utils/logger";
import { db } from "../../db";
import {
  events,
  participants,
  participantCategories,
  eventCategories,
  activityLogs,
  paymentTransactions,
} from "../../db/schema";
import { saveBase64File } from "../../lib/storage";
import { verifyPanitiaAccess } from "../../lib/auth-helper";
import { sendWhatsAppMessage } from "../../lib/wabot";
import { autoPackCategoryGBT } from "../../lib/gbt";
import { fulfillKtaPayment } from "./fulfillment";
import { eq, and, ne, sql, desc } from "drizzle-orm";

export const paymentsAdminRouter = new Hono();

// ==========================================
// 1. GET /payments/pending
// Mengambil daftar order: pending, lunas, belum bayar
// ==========================================
paymentsAdminRouter.get("/pending", async (c) => {
  try {
    const authCheck = await verifyPanitiaAccess(c, "validasi");
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak. PIN/Token tidak valid." }, 401);
    }

    const eventParam = c.req.query("event") || c.req.query("eventSlug");
    let targetEvent: any = null;
    if (eventParam) {
      const isEvUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventParam);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }

    const allParticipants = await db.query.participants.findMany({
      where: targetEvent ? eq(participants.eventId, targetEvent.id) : undefined,
    });
    const allPCats = await db.query.participantCategories.findMany();
    const allCats = await db.query.eventCategories.findMany({
      where: targetEvent ? eq(eventCategories.eventId, targetEvent.id) : undefined,
    });

    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const pCatByParticipant = new Map<string, typeof allPCats>();
    for (const pc of allPCats) {
      const list = pCatByParticipant.get(pc.participantId) || [];
      list.push(pc);
      pCatByParticipant.set(pc.participantId, list);
    }

    const orderGroups = new Map<string, typeof allParticipants>();
    for (const part of allParticipants) {
      const oid = part.orderId || `INDIVIDU-${part.uniqueId}`;
      const list = orderGroups.get(oid) || [];
      list.push(part);
      orderGroups.set(oid, list);
    }

    const pendingOrdersMap: Record<string, any> = {};
    const lunasOrdersMap: Record<string, any> = {};
    const belumBayarMap: Record<string, any> = {};
    const ditolakMap: Record<string, any> = {};

    for (const [oid, parts] of orderGroups.entries()) {
      let rawFreeBypass = parts.some((p) => p.isFreeBypass);
      const hasUnpaidNonFree = parts.some((p) => {
        const pCats = pCatByParticipant.get(p.id) || [];
        return pCats.some((pc) => !pc.isFreePass && pc.paymentStatus !== "LUNAS");
      });
      let isFreeBypass = rawFreeBypass && !hasUnpaidNonFree;
      let orderKoord = parts[0]?.koordinatorName || (parts[0]?.registrationType === "Individu" ? parts[0].name : "-");
      for (const p of parts) {
        if (p.koordinatorName && (!orderKoord || orderKoord === "-" || orderKoord === "Anonim")) {
          orderKoord = p.koordinatorName;
        }
      }

      let totalTagihan = 0;
      let totalBelumBayar = 0;
      let totalLunas = 0;
      let freePassCount = 0;
      let totalCategoriesCount = 0;

      const lunasPesertaList: any[] = [];
      const lunasBuktis: string[] = [];
      let lunasSlotsPeserta = 0;
      let lunasSlotsOfficial = 0;
      let lunasOrderSeq = 999999;
      let lunasFreePassCount = 0;
      let lunasCategoriesCount = 0;

      const unpaidPesertaList: any[] = [];
      const unpaidBuktis: string[] = [];
      let unpaidSlotsPeserta = 0;
      let unpaidSlotsOfficial = 0;
      let unpaidCategoriesCount = 0;
      let hasUnpaidMenungguValidasi = false;
      let hasUnpaidDitolak = false;

      for (const part of parts) {
        const pCats = pCatByParticipant.get(part.id) || [];
        const partLunasCatsDetail: any[] = [];
        let partLunasSlotsPeserta = 0;
        let partLunasSlotsOfficial = 0;

        const partUnpaidCatsDetail: any[] = [];
        let partUnpaidSlotsPeserta = 0;
        let partUnpaidSlotsOfficial = 0;

        for (const pc of pCats) {
          totalCategoriesCount++;
          const cat = catMap.get(pc.categoryId);
          const slug = cat?.slug?.toLowerCase() || "";
          const isOfficial = cat?.isOfficial || slug.includes("official") || slug.includes("pendamping");
          const nominalPrice = isOfficial ? 65000 : slug.includes("demo") ? 10000 : 185000;
          const price = pc.isFreePass ? 0 : (cat?.price ?? nominalPrice);

          const isSettled = isFreeBypass || pc.isFreePass || pc.paymentStatus === "LUNAS";

          const catDetail = {
            pCatId: pc.id,
            categoryId: pc.categoryId,
            name: cat?.name || "Kategori",
            slug,
            price,
            nominalPrice: cat?.price ?? nominalPrice,
            isFreePass: Boolean(pc.isFreePass),
            paymentStatus: pc.paymentStatus,
            gbtLabel: pc.gbtKualLabel || "-",
          };

          if (pc.isFreePass) {
            freePassCount++;
          } else {
            totalTagihan += price;
          }

          if (isSettled) {
            lunasCategoriesCount++;
            if (isOfficial) {
              lunasSlotsOfficial++;
              partLunasSlotsOfficial++;
            } else {
              lunasSlotsPeserta++;
              partLunasSlotsPeserta++;
            }

            if (pc.isFreePass) {
              lunasFreePassCount++;
            } else {
              totalLunas += price;
            }

            if (pc.buktiUrl) {
              const splitB = pc.buktiUrl.split(",").map((s) => s.trim()).filter(Boolean);
              for (const b of splitB) {
                if (!lunasBuktis.includes(b)) lunasBuktis.push(b);
              }
            }

            if (pc.paymentSeq && pc.paymentSeq < lunasOrderSeq) {
              lunasOrderSeq = pc.paymentSeq;
            }

            partLunasCatsDetail.push(catDetail);
          } else {
            unpaidCategoriesCount++;
            totalBelumBayar += price;

            if (isOfficial) {
              unpaidSlotsOfficial++;
              partUnpaidSlotsOfficial++;
            } else {
              unpaidSlotsPeserta++;
              partUnpaidSlotsPeserta++;
            }

            if (pc.paymentStatus === "DITOLAK") {
              hasUnpaidDitolak = true;
            } else if (pc.paymentStatus === "MENUNGGU_VALIDASI" || pc.buktiUrl) {
              hasUnpaidMenungguValidasi = true;
            }

            if (pc.buktiUrl) {
              const splitB = pc.buktiUrl.split(",").map((s) => s.trim()).filter(Boolean);
              for (const b of splitB) {
                if (!unpaidBuktis.includes(b)) unpaidBuktis.push(b);
              }
            }

            partUnpaidCatsDetail.push(catDetail);
          }
        }

        if (partLunasCatsDetail.length > 0) {
          lunasPesertaList.push({
            id: part.uniqueId,
            nama: part.name,
            kategori: partLunasCatsDetail.map((c) => c.name).join(", "),
            categories: partLunasCatsDetail,
            noKontak: part.whatsapp || "-",
            kontingen: part.kontingen || "-",
            sekolah: part.asalSekolah || "-",
            slotsPeserta: partLunasSlotsPeserta,
            slotsOfficial: partLunasSlotsOfficial,
          });
        }

        if (partUnpaidCatsDetail.length > 0) {
          unpaidPesertaList.push({
            id: part.uniqueId,
            nama: part.name,
            kategori: partUnpaidCatsDetail.map((c) => c.name).join(", "),
            categories: partUnpaidCatsDetail,
            noKontak: part.whatsapp || "-",
            kontingen: part.kontingen || "-",
            sekolah: part.asalSekolah || "-",
            slotsPeserta: partUnpaidSlotsPeserta,
            slotsOfficial: partUnpaidSlotsOfficial,
          });
        }
      }

      if (isFreeBypass) {
        totalTagihan = 0;
        totalBelumBayar = 0;
      }

      const hasPartialFreePass = freePassCount > 0 && freePassCount < totalCategoriesCount;
      const isEntirelySettled = unpaidCategoriesCount === 0;
      const hasLunasPortion = isFreeBypass || totalLunas > 0 || lunasPesertaList.length > 0;

      if (hasLunasPortion) {
        lunasOrdersMap[oid] = {
          orderId: oid,
          noUrut: lunasOrderSeq === 999999 ? null : lunasOrderSeq,
          tipe: parts[0]?.registrationType || (lunasSlotsPeserta > 1 ? "Kolektif" : "Individu"),
          koordinator: orderKoord,
          buktiUrl: lunasBuktis.join(","),
          total: isEntirelySettled && totalTagihan > 0 ? totalTagihan : totalLunas,
          totalTagihan: isEntirelySettled ? totalTagihan : totalLunas,
          totalBelumBayar: 0,
          totalLunas: isEntirelySettled && totalTagihan > 0 ? totalTagihan : totalLunas,
          statusTagihan: "LUNAS",
          jumlahPeserta: lunasPesertaList.length,
          jumlahSlotsPeserta: lunasSlotsPeserta,
          jumlahSlotsOfficial: lunasSlotsOfficial,
          pesertaList: lunasPesertaList,
          whatsapp: parts[0]?.koordinatorWhatsapp || parts[0]?.whatsapp || "-",
          email: parts[0]?.koordinatorEmail || parts[0]?.email || "-",
          klub: parts[0]?.koordinatorKlub || parts[0]?.kontingen || "-",
          isFreeBypass,
          hasPartialFreePass: isEntirelySettled ? hasPartialFreePass : (lunasFreePassCount > 0 && lunasFreePassCount < lunasCategoriesCount),
          freePassCount: lunasFreePassCount,
          totalCategoriesCount: lunasCategoriesCount,
        };
      }

      if (!isFreeBypass && unpaidCategoriesCount > 0 && totalBelumBayar > 0) {
        let unpaidStatus = "PENDING";
        let targetMap = belumBayarMap;

        if (hasUnpaidMenungguValidasi) {
          unpaidStatus = "MENUNGGU_VALIDASI";
          targetMap = pendingOrdersMap;
        } else if (hasUnpaidDitolak) {
          unpaidStatus = "DITOLAK";
          targetMap = ditolakMap;
        } else if (unpaidBuktis.length > 0) {
          unpaidStatus = "MENUNGGU_VALIDASI";
          targetMap = pendingOrdersMap;
        } else {
          unpaidStatus = "PENDING";
          targetMap = belumBayarMap;
        }

        targetMap[oid] = {
          orderId: oid,
          noUrut: null,
          tipe: parts[0]?.registrationType || (unpaidSlotsPeserta > 1 ? "Kolektif" : "Individu"),
          koordinator: orderKoord,
          buktiUrl: unpaidBuktis.join(","),
          total: totalBelumBayar,
          totalTagihan,
          totalBelumBayar,
          totalLunas,
          statusTagihan: unpaidStatus,
          jumlahPeserta: unpaidPesertaList.length,
          jumlahSlotsPeserta: unpaidSlotsPeserta,
          jumlahSlotsOfficial: unpaidSlotsOfficial,
          pesertaList: unpaidPesertaList,
          whatsapp: parts[0]?.koordinatorWhatsapp || parts[0]?.whatsapp || "-",
          email: parts[0]?.koordinatorEmail || parts[0]?.email || "-",
          klub: parts[0]?.koordinatorKlub || parts[0]?.kontingen || "-",
          isFreeBypass: false,
          hasPartialFreePass: false,
          freePassCount: 0,
          totalCategoriesCount: unpaidCategoriesCount,
        };
      }
    }

    // Sinkronisasi dengan paymentTransactions jika ada BUNDLE KTA
    for (const mapObj of [lunasOrdersMap, belumBayarMap, pendingOrdersMap, ditolakMap]) {
      for (const key of Object.keys(mapObj)) {
        const order = mapObj[key];
        const latestTx = await db.query.paymentTransactions.findFirst({
          where: eq(paymentTransactions.orderId, order.orderId),
          orderBy: [desc(paymentTransactions.createdAt)],
        });
        if (latestTx && latestTx.amount > order.totalTagihan) {
          const selisih = latestTx.amount - order.totalTagihan;
          order.totalTagihan = latestTx.amount;
          order.totalBelumBayar = latestTx.amount;
          order.total = latestTx.amount;

          if (latestTx.transactionType.startsWith("BUNDLE")) {
            order.ktaBundleInfo = {
              type: latestTx.transactionType === "BUNDLE_RENEWAL" ? "Perpanjangan KTA" : "Pembuatan KTA Baru",
              fee: selisih,
            };
          }
        }
      }
    }

    const sortedLunas = Object.values(lunasOrdersMap).sort((a: any, b: any) => {
      const seqA = a.noUrut ?? 999999;
      const seqB = b.noUrut ?? 999999;
      if (seqA !== seqB) return seqA - seqB;
      return a.orderId.localeCompare(b.orderId);
    });

    const sortedPending = Object.values(pendingOrdersMap).sort((a: any, b: any) =>
      a.orderId.localeCompare(b.orderId)
    );
    const sortedBelumBayar = Object.values(belumBayarMap).sort((a: any, b: any) =>
      a.orderId.localeCompare(b.orderId)
    );
    const sortedDitolak = Object.values(ditolakMap).sort((a: any, b: any) =>
      a.orderId.localeCompare(b.orderId)
    );

    return c.json({
      success: true,
      data: {
        pending: sortedPending,
        lunas: sortedLunas,
        belumBayar: sortedBelumBayar,
        ditolak: sortedDitolak,
      },
    });
  } catch (error: any) {
    paymentLogger.error("❌ [Payments Pending Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 2. POST /payments/validate
// Validasi status LUNAS + Auto-Pack G-BT
// ==========================================
paymentsAdminRouter.post("/validate", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { orderId, isResend, pin } = body;

    const authCheck = await verifyPanitiaAccess(c, "validasi", pin);
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak. PIN tidak valid." }, 401);
    }

    const targetId = (orderId || "").trim();
    if (!targetId) {
      return c.json({ success: false, message: "Order ID atau ID Peserta harus diisi." }, 400);
    }

    let affectedParticipants = await db.query.participants.findMany({
      where: eq(participants.orderId, targetId),
    });

    let isParticipantIdSearch = false;
    if (affectedParticipants.length === 0) {
      const singleParticipant = await db.query.participants.findFirst({
        where: eq(participants.uniqueId, targetId),
      });
      if (singleParticipant) {
        affectedParticipants = [singleParticipant];
        isParticipantIdSearch = true;
      }
    }

    if (affectedParticipants.length === 0) {
      return c.json({ success: false, message: `Tidak ada data ditemukan untuk Order ID / ID Peserta: "${targetId}".` }, 404);
    }

    const maxSeqRes = await db
      .select({ maxSeq: sql<number>`COALESCE(MAX(${participantCategories.paymentSeq}), 0)` })
      .from(participantCategories)
      .where(eq(participantCategories.paymentStatus, "LUNAS"));
    let currentSeq = maxSeqRes[0]?.maxSeq || 0;

    const affectedCategoryIds = new Set<string>();

    for (const part of affectedParticipants) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });

      for (const pc of pCats) {
        if (pc.paymentStatus === "LUNAS") continue;

        affectedCategoryIds.add(pc.categoryId);
        const assignedSeq = pc.paymentSeq || ++currentSeq;

        await db
          .update(participantCategories)
          .set({
            paymentStatus: "LUNAS",
            paymentSeq: assignedSeq,
            paymentVerifiedAt: new Date(),
          })
          .where(eq(participantCategories.id, pc.id));
      }
    }

    // Cek apakah ada transaksi BUNDLE terkait untuk order ini, penuhi KTA jika ada
    const targetOrderId = affectedParticipants[0]?.orderId;
    if (targetOrderId) {
      const tx = await db.query.paymentTransactions.findFirst({
        where: eq(paymentTransactions.orderId, targetOrderId),
        orderBy: [desc(paymentTransactions.createdAt)],
      });

      if (tx && tx.status === "WAITING_PAYMENT" && tx.transactionType.startsWith("BUNDLE")) {
        const existingPayload = (tx.webhookPayload as any) || {};
        const bundleKtaMemberIds: string[] = Array.isArray(existingPayload?.bundleKtaMemberIds) && existingPayload.bundleKtaMemberIds.length > 0
          ? existingPayload.bundleKtaMemberIds
          : (tx.ktaMemberId ? [tx.ktaMemberId] : []);

        for (const mId of bundleKtaMemberIds) {
          await fulfillKtaPayment(mId, {
            paymentChannel: "MANUAL_VALIDATION",
            transactionType: tx.transactionType,
            amount: tx.amount,
            orderId: targetOrderId,
          });
        }

        await db.update(paymentTransactions).set({
          status: "SUCCESS",
          paidAt: new Date(),
          paymentChannel: "MANUAL_VALIDATION",
        }).where(eq(paymentTransactions.id, tx.id));
      }
    }

    for (const catId of affectedCategoryIds) {
      await autoPackCategoryGBT(catId);
    }

    const allCats = await db.query.eventCategories.findMany();
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const firstEvId = affectedParticipants[0]?.eventId;
    const eventInfo = firstEvId
      ? await db.query.events.findFirst({ where: eq(events.id, firstEvId) })
      : null;
    const eventName = eventInfo?.name || "Indonesia Horsebow Competition 2026";
    const eventSlug = eventInfo?.slug || "indonesia-horsebow-competition-2026";

    const participantsPayload: any[] = [];
    for (const part of affectedParticipants) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });

      for (const pc of pCats) {
        const cat = catMap.get(pc.categoryId);
        participantsPayload.push({
          "ID Peserta": part.uniqueId,
          "Nama Atlet": part.name,
          "Name": part.name,
          "Nama Peserta": part.name,
          "Kategori": cat ? cat.name : "Kategori",
          "kategoriSlug": cat ? cat.slug : "",
          "eventName": eventName,
          "eventSlug": eventSlug,
          "Asal Kontingen": part.kontingen || "-",
          "Asal Sekolah": part.asalSekolah || "-",
          "asalSekolah": part.asalSekolah || "-",
          "Provinsi": part.provinsi || "-",
          "Kabupaten/Kota": part.kabupatenKota || "-",
          "Order ID": part.orderId,
          "No kontak": part.whatsapp || "",
          "WhatsApp": part.whatsapp || "",
          "Koordinator": part.koordinatorName || (part.registrationType === "Individu" ? part.name : "-"),
          "koordinatorWhatsapp": part.koordinatorWhatsapp || "",
          "Koordinator WhatsApp": part.koordinatorWhatsapp || "",
          "Gelombang": pc.gelombangKual || 1,
          "Bantalan": pc.bantalanKual || 1,
          "Target": pc.targetKual || "A",
          "gbtKualLabel": pc.gbtKualLabel || "1-1A",
        });
      }
    }

    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
    await db.insert(activityLogs).values({
      action: isResend ? "resend_payment_ticket" : "validate_payment",
      userName: authCheck.userName || "Panitia Validasi",
      ipAddress,
      detail: {
        targetId,
        orderId: affectedParticipants[0]?.orderId,
        participantCount: affectedParticipants.length,
        participantNames: affectedParticipants.map((p) => `${p.name} (${p.uniqueId})`).join(", "),
        isResend: Boolean(isResend),
        verifiedBy: authCheck.userName,
        role: authCheck.role,
      },
    });

    return c.json({
      success: true,
      message: isParticipantIdSearch
        ? `Validasi/kirim tiket berhasil untuk Peserta ${affectedParticipants[0].name} (${affectedParticipants[0].uniqueId}).`
        : "Validasi berhasil. Status LUNAS dan slot G-BT telah dialokasikan.",
      participants: participantsPayload,
    });
  } catch (error: any) {
    paymentLogger.error("❌ [Validate Payment Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 3. POST /payments/reject
// ==========================================
paymentsAdminRouter.post("/reject", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { orderId, pin, alasan } = body;

    const authCheck = await verifyPanitiaAccess(c, "validasi", pin);
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak. PIN tidak valid." }, 401);
    }

    if (!orderId) {
      return c.json({ success: false, message: "Order ID harus diisi." }, 400);
    }

    const affectedParts = await db.query.participants.findMany({
      where: eq(participants.orderId, orderId),
    });

    for (const part of affectedParts) {
      await db
        .update(participantCategories)
        .set({ paymentStatus: "DITOLAK" })
        .where(
          and(
            eq(participantCategories.participantId, part.id),
            ne(participantCategories.paymentStatus, "LUNAS")
          )
        );
    }

    const rejectReason = alasan || "Bukti transfer tidak valid, buram, atau nominal transfer tidak sesuai.";

    let waSent = false;
    let recipientPhone = "";
    let recipientName = "Peserta";

    if (affectedParts.length > 0) {
      const p0 = affectedParts[0];
      const ev = p0.eventId ? await db.query.events.findFirst({ where: eq(events.id, p0.eventId) }) : null;
      const eventSlug = ev?.slug || "indonesia-horsebow-competition-2026";
      recipientPhone = (p0.koordinatorWhatsapp || p0.whatsapp || "").toString().replace(/[^0-9]/g, "");
      recipientName = p0.koordinatorName || p0.name || "Peserta";
      const isIndividu = p0.registrationType === "Individu" || affectedParts.length === 1;
      const dashboardParam = isIndividu && p0.uniqueId
        ? `peserta=${p0.uniqueId}`
        : `kolektif=${orderId}`;

      const dashboardUrl = `https://${eventSlug}.sangsakala.com/dashboard?${dashboardParam}`;

      let rejectMsg = `❌ *BUKTI PEMBAYARAN DITOLAK* ❌\n\n`;
      rejectMsg += `Halo *${recipientName}*,\n\n`;
      rejectMsg += `Bukti pembayaran untuk Order ID: *${orderId}* ditolak oleh panitia.\n`;
      rejectMsg += `Alasan: _${rejectReason}_\n\n`;
      rejectMsg += `Harap segera MENGUNGGAH ULANG bukti pembayaran yang valid (struk transfer yang jelas dan terbaca) melalui link berikut:\n`;
      rejectMsg += `👉 ${dashboardUrl}\n\n`;
      rejectMsg += `Jika Anda merasa ada kekeliruan atau butuh bantuan, silakan hubungi admin panitia.\nTerima kasih.`;

      if (recipientPhone) {
        waSent = await sendWhatsAppMessage(recipientPhone, rejectMsg);
      }
    }

    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
    await db.insert(activityLogs).values({
      action: "reject_payment",
      userName: authCheck.userName || "Panitia Validasi",
      ipAddress,
      detail: {
        orderId,
        alasan: rejectReason,
        recipientName,
        recipientPhone,
        rejectedBy: authCheck.userName,
        role: authCheck.role,
      },
    });

    return c.json({
      success: true,
      message: waSent
        ? "Pembayaran berhasil ditolak dan notifikasi WhatsApp telah dikirim ke peserta."
        : "Pembayaran berhasil ditolak.",
      orderId,
      whatsapp: recipientPhone,
      recipientName,
      waSent,
    });
  } catch (error: any) {
    paymentLogger.error("❌ [Reject Payment Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 4. POST /payments/upload-bukti
// ==========================================
paymentsAdminRouter.post("/upload-bukti", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const {
      orderId,
      participantId,
      fileBase64,
      mimeType,
      fileName,
      files,
      koordinator,
      klub,
      provinsi,
      kabupatenKota,
      totalTagihan,
    } = body;

    if (!orderId || (!fileBase64 && (!files || files.length === 0))) {
      return c.json({ success: false, message: "Data bukti pembayaran tidak lengkap." }, 400);
    }

    const fileList =
      files && Array.isArray(files) && files.length > 0
        ? files
        : [{ fileBase64, mimeType, fileName }];

    const savedUrls: string[] = [];
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      const saved = await saveBase64File(
        "bukti",
        f.fileName || `Bukti_${orderId}_${i + 1}.jpg`,
        f.fileBase64,
        f.mimeType || "image/jpeg"
      );
      savedUrls.push(`https://api.sangsakala.com${saved.relativeUrl}`);
    }

    const allBuktiUrls = savedUrls.join(",");

    const parts = await db.query.participants.findMany({
      where: eq(participants.orderId, orderId),
    });

    for (const part of parts) {
      if (participantId && part.uniqueId !== participantId && part.id !== participantId) {
        continue;
      }

      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });

      for (const pc of pCats) {
        if (pc.paymentStatus !== "LUNAS") {
          await db
            .update(participantCategories)
            .set({
              paymentStatus: "MENUNGGU_VALIDASI",
              buktiUrl: allBuktiUrls,
            })
            .where(eq(participantCategories.id, pc.id));
        }
      }

      if (koordinator && !part.koordinatorName) {
        await db
          .update(participants)
          .set({ koordinatorName: koordinator })
          .where(eq(participants.id, part.id));
      }
    }

    const evId = parts[0]?.eventId;
    let eventInfo = null;
    if (evId) {
      eventInfo = await db.query.events.findFirst({ where: eq(events.id, evId) });
    }

    const participantDetails = [];
    const targetParts = participantId
      ? parts.filter((p) => p.uniqueId === participantId || p.id === participantId)
      : parts;
    const partsToUse = targetParts.length > 0 ? targetParts : parts;

    for (const part of partsToUse) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });

      const catNames: string[] = [];
      for (const pc of pCats) {
        const cat = await db.query.eventCategories.findFirst({
          where: eq(eventCategories.id, pc.categoryId),
        });
        if (cat) catNames.push(cat.slug || cat.name);
      }

      participantDetails.push({
        uniqueId: part.uniqueId,
        name: part.name,
        asalSekolah: part.asalSekolah,
        nisn: part.nisn,
        noKta: part.noKta,
        kategori: catNames.join(", "),
      });
    }

    return c.json({
      success: true,
      message: "Bukti berhasil diupload",
      fileUrl: allBuktiUrls,
      eventSlug: eventInfo?.slug || null,
      eventName: eventInfo?.name || null,
      participants: participantDetails,
    });
  } catch (error: any) {
    paymentLogger.error("❌ [Upload Bukti Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 5. POST /payments/free-bypass
// Tombol Free / Bypass untuk Order ID tertentu (Total Tagihan jadi Rp 0)
// ==========================================
paymentsAdminRouter.post("/free-bypass", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { orderId, pCatId, isFree = true, pin } = body;

    const authCheck = await verifyPanitiaAccess(c, "validasi", pin);
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak. PIN tidak valid." }, 401);
    }

    if (!orderId && !pCatId) {
      return c.json({ success: false, message: "Order ID atau ID Kategori Peserta (pCatId) wajib diisi" }, 400);
    }

    // Mode 1: Free Pass per Kategori Spesifik
    if (pCatId) {
      const pc = await db.query.participantCategories.findFirst({
        where: eq(participantCategories.id, pCatId),
      });

      if (!pc) {
        return c.json({ success: false, message: "Data kategori peserta tidak ditemukan." }, 404);
      }

      await db
        .update(participantCategories)
        .set({
          isFreePass: !!isFree,
          paymentStatus: isFree ? "LUNAS" : "PENDING",
        })
        .where(eq(participantCategories.id, pCatId));

      const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
      await db.insert(activityLogs).values({
        action: "toggle_category_free_pass",
        userName: authCheck.userName || "Panitia Validasi",
        ipAddress,
        detail: {
          pCatId,
          participantId: pc.participantId,
          categoryId: pc.categoryId,
          isFreePass: Boolean(isFree),
          source: "payments_free_bypass",
        },
      });

      return c.json({
        success: true,
        message: isFree
          ? "Kategori berhasil di-set sebagai Free Pass (Rp 0)!"
          : "Free Pass pada kategori telah dibatalkan.",
        isFreePass: !!isFree,
        pCatId,
      });
    }

    // Mode 2: Free Pass Seluruh Order
    const matchedParts = await db.query.participants.findMany({
      where: eq(participants.orderId, orderId),
    });

    if (matchedParts.length === 0) {
      return c.json({ success: false, message: `Order ID ${orderId} tidak ditemukan.` }, 404);
    }

    await db
      .update(participants)
      .set({
        isFreeBypass: !!isFree,
        totalPrice: isFree ? 0 : undefined,
      })
      .where(eq(participants.orderId, orderId));

    for (const part of matchedParts) {
      await db
        .update(participantCategories)
        .set({
          isFreePass: !!isFree,
          paymentStatus: isFree ? "LUNAS" : "PENDING",
        })
        .where(eq(participantCategories.participantId, part.id));
    }

    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
    await db.insert(activityLogs).values({
      action: "payments_order_free_bypass",
      userName: authCheck.userName || "Panitia Validasi",
      ipAddress,
      detail: {
        orderId,
        isFreeBypass: Boolean(isFree),
        affectedParticipantsCount: matchedParts.length,
        source: "payments_free_bypass",
      },
    });

    return c.json({
      success: true,
      message: isFree
        ? `Order ${orderId} berhasil di-bypass menjadi Free (Rp 0)!`
        : `Order ${orderId} bypass dinonaktifkan.`,
      isFreeBypass: !!isFree,
    });
  } catch (error: any) {
    paymentLogger.error("❌ [Free Bypass Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
