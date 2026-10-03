import { Hono } from "hono";
import { paymentLogger } from "../utils/logger";
import { z } from "zod";
import { createHmac } from "node:crypto";
import { db } from "../db";
import {
  events,
  participants,
  participantCategories,
  eventCategories,
  activityLogs,
  ktaMembers,
  paymentTransactions,
  fespatiClubs,
} from "../db/schema";
import { autoPackCategoryGBT } from "../lib/gbt";
import { saveBase64File } from "../lib/storage";
import { verifyPanitiaAccess } from "../lib/auth-helper";
import { sendWhatsAppMessage } from "../lib/wabot";
import { dokuService } from "../lib/doku";
import { eq, and, ne, sql, desc, or, inArray } from "drizzle-orm";

export const paymentsRouter = new Hono();

function parseSafeDate(dateVal?: string | Date | null): Date {
  if (!dateVal) return new Date(Date.now() + 2 * 60 * 60 * 1000);
  if (dateVal instanceof Date && !isNaN(dateVal.getTime())) return dateVal;
  const s = String(dateVal);
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) return parsed;
  if (/^\d{14}$/.test(s)) {
    return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+07:00`);
  }
  return new Date(Date.now() + 2 * 60 * 60 * 1000);
}

// ==========================================
// 1. GET /payments/pending
// Mengambil daftar order: pending, lunas, belum bayar
// ==========================================
paymentsRouter.get("/pending", async (c) => {
  try {
    const authCheck = await verifyPanitiaAccess(c, "validasi");
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak. PIN/Token tidak valid." }, 401);
    }

    // Cek parameter event (Multi-Event Filter)
    const eventParam = c.req.query("event") || c.req.query("eventSlug");
    let targetEvent: any = null;
    if (eventParam) {
      const isEvUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventParam);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }

    // Ambil data peserta beserta kategori dan status bayar (difilter per event jika ditentukan)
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

    // Kelompokkan pCat berdasarkan participantId
    const pCatByParticipant = new Map<string, typeof allPCats>();
    for (const pc of allPCats) {
      const list = pCatByParticipant.get(pc.participantId) || [];
      list.push(pc);
      pCatByParticipant.set(pc.participantId, list);
    }

    // 1. Kelompokkan seluruh peserta dan kategori berdasarkan Order ID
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

      let totalTagihan = 0; // Total dari semua kategori berbayar
      let totalBelumBayar = 0; // Sisa tagihan dari kategori berbayar yang belum LUNAS
      let totalLunas = 0;
      let freePassCount = 0;
      let totalCategoriesCount = 0;

      // Kategori & Peserta Lunas
      const lunasPesertaList: any[] = [];
      const lunasBuktis: string[] = [];
      let lunasSlotsPeserta = 0;
      let lunasSlotsOfficial = 0;
      let lunasOrderSeq = 999999;
      let lunasFreePassCount = 0;
      let lunasCategoriesCount = 0;

      // Kategori & Peserta Belum Bayar / Menunggu Validasi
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
            // UNPAID category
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

      // 1. Masukkan ke DAFTAR LUNAS jika ada peserta/kategori yang lunas (atau bypass / free pass)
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

      // 2. Masukkan ke BELUM BAYAR atau ANTREAN VALIDASI jika ada bagian yang belum lunas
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
                fee: selisih
             };
          }
        }
      }
    }

    // Urutkan daftar lunas berdasarkan No Urut (payment sequence)
    const sortedLunas = Object.values(lunasOrdersMap).sort((a: any, b: any) => {
      const seqA = a.noUrut ?? 999999;
      const seqB = b.noUrut ?? 999999;
      if (seqA !== seqB) return seqA - seqB;
      return a.orderId.localeCompare(b.orderId);
    });

    const sortedPending = Object.values(pendingOrdersMap).sort((a: any, b: any) => {
      return a.orderId.localeCompare(b.orderId);
    });

    const sortedBelumBayar = Object.values(belumBayarMap).sort((a: any, b: any) => {
      return a.orderId.localeCompare(b.orderId);
    });

    const sortedDitolak = Object.values(ditolakMap).sort((a: any, b: any) => {
      return a.orderId.localeCompare(b.orderId);
    });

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
// Validasi status LUNAS + Auto-Pack G-BT + Enqueue GAS Sync
// ==========================================
paymentsRouter.post("/validate", async (c) => {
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

    // 1. Cari peserta berdasarkan Order ID (ORD-XXXXXX) atau ID Peserta (P-XXXXXX)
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

    // 2. Cari sequence pembayaran tertinggi saat ini
    const maxSeqRes = await db
      .select({ maxSeq: sql<number>`COALESCE(MAX(${participantCategories.paymentSeq}), 0)` })
      .from(participantCategories)
      .where(eq(participantCategories.paymentStatus, "LUNAS"));
    let currentSeq = maxSeqRes[0]?.maxSeq || 0;

    // 3. Update status pembayaran menjadi LUNAS untuk semua peserta yang terpengaruh
    const affectedCategoryIds = new Set<string>();

    for (const part of affectedParticipants) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });

      for (const pc of pCats) {
        // Jangan ubah atau timpa peserta yang sudah LUNAS sebelumnya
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

    // 3b. Cek apakah ada transaksi BUNDLE terkait untuk order ini, penuhi KTA jika ada
    const targetOrderId = affectedParticipants[0]?.orderId;
    if (targetOrderId) {
      const tx = await db.query.paymentTransactions.findFirst({
        where: eq(paymentTransactions.orderId, targetOrderId),
        orderBy: [desc(paymentTransactions.createdAt)]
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
             orderId: targetOrderId
           });
         }
         
         await db.update(paymentTransactions).set({ 
           status: "SUCCESS", 
           paidAt: new Date(),
           paymentChannel: "MANUAL_VALIDATION"
         }).where(eq(paymentTransactions.id, tx.id));
      }
    }

    // 4. Auto-Pack G-BT untuk seluruh kategori yang terpengaruh
    for (const catId of affectedCategoryIds) {
      await autoPackCategoryGBT(catId);
    }

    // 5. Query ulang data peserta yang telah terupdate lengkap dengan label G-BT baru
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

    // 6. Audit Trail Validasi Pembayaran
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
paymentsRouter.post("/reject", async (c) => {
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
        .set({
          paymentStatus: "DITOLAK",
        })
        .where(
          and(
            eq(participantCategories.participantId, part.id),
            ne(participantCategories.paymentStatus, "LUNAS")
          )
        );
    }

    const rejectReason = alasan || "Bukti transfer tidak valid, buram, atau nominal transfer tidak sesuai.";

    // Kirim notifikasi WA penolakan ke Koordinator / Peserta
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
      } else {
        console.warn(`⚠️ [Reject Payment] Tidak ada nomor WhatsApp untuk Order ID: ${orderId}`);
      }
    }

    // Audit Trail Penolakan Pembayaran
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
paymentsRouter.post("/upload-bukti", async (c) => {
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

    // Simpan seluruh file bukti ke disk lokal VPS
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

    // Update status di database lokal
    const parts = await db.query.participants.findMany({
      where: eq(participants.orderId, orderId),
    });

    for (const part of parts) {
      // Jika spesifik participantId dikirim dan bukan peserta ini, jangan sentuh peserta lain
      if (participantId && part.uniqueId !== participantId && part.id !== participantId) {
        continue;
      }

      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });

      for (const pc of pCats) {
        // PENTING: Jangan ubah status peserta yang sudah LUNAS!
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
      eventInfo = await db.query.events.findFirst({
        where: eq(events.id, evId),
      });
    }

    // Ambil detail data peserta untuk respon notifikasi WAG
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
paymentsRouter.post("/free-bypass", async (c) => {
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

    // Mode 2: Free Pass Seluruh Order (Semua peserta & kategori dalam order)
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

    // Sinkronkan juga ke semua kategori dalam order ini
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

// ==========================================
// 6. FULFILLMENT HELPER: EVENT REGISTRATION
// ==========================================
export async function fulfillEventRegistrationPayment(
  targetId: string,
  options: { paymentChannel?: string; verifiedBy?: string; amount?: number } = {}
) {
  let affectedParticipants = await db.query.participants.findMany({
    where: eq(participants.orderId, targetId),
  });

  if (affectedParticipants.length === 0) {
    const singleParticipant = await db.query.participants.findFirst({
      where: eq(participants.uniqueId, targetId),
    });
    if (singleParticipant) {
      affectedParticipants = [singleParticipant];
    }
  }

  if (affectedParticipants.length === 0) {
    console.warn(`⚠️ [Fulfill Event] Data tidak ditemukan untuk ID/Order: ${targetId}`);
    return { success: false, message: "Peserta tidak ditemukan" };
  }

  // ==========================================
  // [GUARD NOMINAL] Validasi jumlah bayar vs sisa tagihan aktual
  // ------------------------------------------
  // Invoice DOKU lama tetap hidup sampai kedaluwarsa alami (2 jam). Bila sisa
  // tagihan order berubah (mis. panitia melunaskan sebagian peserta secara
  // manual), peserta masih bisa membayar lewat tautan WhatsApp lama yang
  // nominalnya sudah usang. Tanpa guard ini, webhook akan melunaskan SELURUH
  // kategori yang belum LUNAS berapa pun nominal yang benar-benar masuk.
  //
  // Catatan kompatibilitas: bila `options.amount` tidak dikirim (pelunasan
  // manual panitia / FREE_BYPASS), perilaku lama dipertahankan persis.
  // ==========================================
  const paidAmount = options.amount != null ? Number(options.amount) : null;
  let outstandingBeforeFulfill = 0;
  let underpaidBlocked = false;

  const firstPart = affectedParticipants[0];

  // Ambil data transaksi & KTA bundling lebih awal agar harganya bisa dihitung di Guard
  const latestTx = firstPart ? await db.query.paymentTransactions.findFirst({
    where: eq(paymentTransactions.orderId, firstPart.orderId),
    orderBy: [desc(paymentTransactions.createdAt)],
  }) : null;

  const bundleKtaMemberIds: string[] = Array.isArray((latestTx?.webhookPayload as any)?.bundleKtaMemberIds)
    ? (latestTx?.webhookPayload as any).bundleKtaMemberIds
    : (latestTx?.ktaMemberId ? [latestTx.ktaMemberId] : []);

  let relatedKtaMembers: any[] = [];
  if (bundleKtaMemberIds.length > 0) {
    relatedKtaMembers = await db.query.ktaMembers.findMany({
      where: inArray(ktaMembers.id, bundleKtaMemberIds),
    });
  }
  // [FIX A] Fallback pencarian KTA by nama global dihilangkan dari guard nominal pembayaran.
  // Kalkulasi KTA hanya didasarkan pada bundleKtaMemberIds yang terdaftar secara eksplisit
  // di paymentTransactions (webhookPayload.bundleKtaMemberIds atau ktaMemberId).
  // Pencarian nama global berisiko false-positive: homonim, anggota dengan nama sama di
  // tabel kta_members yang berasal dari order/event berbeda akan salah masuk ke kalkulasi
  // outstanding dan memblokir pelunasan otomatis peserta yang bayar nominal yang benar.

  if (paidAmount != null && Number.isFinite(paidAmount)) {
    const allCatsForGuard = await db.query.eventCategories.findMany();
    const catMapForGuard = new Map(allCatsForGuard.map((c) => [c.id, c]));

    for (const part of affectedParticipants) {
      const eventInfo = await db.query.events.findFirst({ where: eq(events.id, part.eventId) });
      const isScoringEvent = (eventInfo?.slug || "").toLowerCase().includes("scoring");

      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });
      for (const pc of pCats) {
        if (pc.isFreePass || pc.paymentStatus === "LUNAS") continue;
        const cat = catMapForGuard.get(pc.categoryId);
        const slug = cat?.slug?.toLowerCase() || "";
        const isOfficial = cat?.isOfficial || slug.includes("official") || slug.includes("pendamping");
        
        let finalPrice = cat?.price;
        if (isOfficial) {
          finalPrice = 65000;
        } else if (slug.includes("demo")) {
          finalPrice = 10000;
        } else if (isScoringEvent) {
          finalPrice = 30000;
        } else {
          finalPrice = finalPrice ?? 185000;
        }

        outstandingBeforeFulfill += finalPrice;
      }
    }

    // Tambahkan harga KTA bundling ke outstanding (Sisa Tagihan Seharusnya)
    for (const km of relatedKtaMembers) {
      // [FIX B] Tambahkan "ACTIVE" (string DB) ke whitelist bersama "AKTIF" (legacy).
      // Sebelumnya hanya "AKTIF" yang dikecualikan, padahal DB menyimpan "ACTIVE" (Inggris),
      // sehingga KTA yang sudah aktif pun ikut dihitung sebagai biaya tertunggak.
      if (km.status !== "DALAM_PENGAJUAN" && km.status !== "AKTIF" && km.status !== "ACTIVE") {
        const isRenewal = Boolean(km.ktaNumber && km.ktaNumber !== "-" && km.ktaNumber !== "--");
        const ktaPrice = isRenewal 
          ? parseInt(process.env.KTA_PRICE_RENEWAL || "80000")
          : parseInt(process.env.KTA_PRICE_ACTIVATION || "125000");
        outstandingBeforeFulfill += ktaPrice;
      }
    }

    if (outstandingBeforeFulfill > 0 && paidAmount < outstandingBeforeFulfill) {
      underpaidBlocked = true;
      console.warn(
        `🚨 [Fulfill Event] KURANG BAYAR pada order ${targetId}: dibayar Rp ${paidAmount.toLocaleString(
          "id-ID"
        )} < sisa tagihan Rp ${outstandingBeforeFulfill.toLocaleString(
          "id-ID"
        )}. Pelunasan otomatis DIBATALKAN, menunggu verifikasi panitia.`
      );
    }
  }

  if (underpaidBlocked) {
    try {
      const firstPartWarn = affectedParticipants[0];
      const eventWarn = firstPartWarn?.eventId
        ? await db.query.events.findFirst({ where: eq(events.id, firstPartWarn.eventId) })
        : null;
      const slugWarn = (eventWarn?.slug || "").toLowerCase();
      const wagWarn =
        slugWarn.includes("selekcab") || slugWarn.includes("scoring-day")
          ? "120363429580179622@g.us"
          : slugWarn.includes("ihc") || slugWarn.includes("horsebow")
          ? "120363413734879078@g.us"
          : process.env.WAG_EVENT_NOTIFICATION || "120363429580179622@g.us";

      const warnMsg = `⚠️ *PEMBAYARAN KURANG — PERLU TINDAKAN PANITIA* ⚠️

Terdeteksi pembayaran masuk yang nominalnya *TIDAK SESUAI* sisa tagihan.

Order ID: ${firstPartWarn?.orderId || targetId}
Penanggung Jawab: ${firstPartWarn?.koordinatorName || firstPartWarn?.name || "-"}
> WhatsApp: ${firstPartWarn?.koordinatorWhatsapp || firstPartWarn?.whatsapp || "-"}

💸 Nominal Dibayar: *Rp ${paidAmount!.toLocaleString("id-ID")}*
🧾 Sisa Tagihan Seharusnya: *Rp ${outstandingBeforeFulfill.toLocaleString("id-ID")}*
📉 Kekurangan: *Rp ${(outstandingBeforeFulfill - paidAmount!).toLocaleString("id-ID")}*

Kemungkinan penyebab: peserta membayar melalui tautan invoice DOKU lama yang nominalnya sudah usang.

🛑 Status kategori *TIDAK* dilunaskan otomatis dan bantalan (G-BT) *TIDAK* diterbitkan.
Mohon verifikasi manual di Dashboard Panitia:
🔗 https://admin.sangsakala.com

_Sistem Notifikasi Otomatis Sangsakala_`;

      sendWhatsAppMessage(wagWarn, warnMsg).catch((err) =>
        console.warn(`⚠️ [Fulfill Event] Gagal kirim WA peringatan kurang bayar:`, err)
      );
    } catch (warnErr) {
      console.warn("⚠️ [Fulfill Event] Error menyiapkan notifikasi kurang bayar:", warnErr);
    }

    return {
      success: false,
      underpaid: true,
      paidAmount,
      outstanding: outstandingBeforeFulfill,
      message: "Nominal pembayaran kurang dari sisa tagihan. Pelunasan otomatis dibatalkan.",
    };
  }

  // Cari max sequence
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

  // Auto-pack G-BT untuk kategori terdampak
  for (const catId of affectedCategoryIds) {
    try {
      await autoPackCategoryGBT(catId);
    } catch (err) {
      paymentLogger.error(`❌ [Fulfill Event] Error auto-pack GBT cat ${catId}:`, err);
    }
  }

  // Kirim WhatsApp e-ticket otomatis
  const targetPhone = firstPart?.koordinatorWhatsapp || firstPart?.whatsapp;

  // Siapkan data detail peserta, kategori, dan bundling KTA untuk format WA lengkap
  const partIds = affectedParticipants.map((p) => p.id);
  const allPCats = await db.query.participantCategories.findMany();
  const pCatsByPart = new Map<string, typeof allPCats>();
  for (const pc of allPCats) {
    if (partIds.includes(pc.participantId)) {
      const list = pCatsByPart.get(pc.participantId) || [];
      list.push(pc);
      pCatsByPart.set(pc.participantId, list);
    }
  }

  const allCats = await db.query.eventCategories.findMany();
  const catMap = new Map(allCats.map((c) => [c.id, c]));

  let participantsDetailStr = "";
  const bundledParticipants: { name: string; action: string }[] = [];

  affectedParticipants.forEach((p, index) => {
    participantsDetailStr += `[${p.uniqueId}] ${p.name}\n`;
    const cleanSekolah = p.asalSekolah?.trim();
    if (cleanSekolah && cleanSekolah !== "-" && cleanSekolah.toLowerCase() !== "none") {
      participantsDetailStr += `> Asal sekolah : ${cleanSekolah}\n`;
    }
    const cleanNisn = p.nisn?.trim();
    if (cleanNisn && cleanNisn !== "-" && cleanNisn.toLowerCase() !== "none") {
      participantsDetailStr += `> NISN : ${cleanNisn}\n`;
    }
    const cleanKta = p.noKta?.trim();
    if (cleanKta && cleanKta !== "-" && cleanKta.toLowerCase() !== "none") {
      participantsDetailStr += `> KTA: ${cleanKta}\n`;
    }

    const pCats = pCatsByPart.get(p.id) || [];
    const catNames = pCats
      .map((pc: any) => catMap.get(pc.categoryId)?.slug || catMap.get(pc.categoryId)?.name || "Kategori")
      .join(", ");
    participantsDetailStr += `> Kategori : ${catNames || "-"}\n`;

    const km = relatedKtaMembers.find(
      (m: any) => (m.name || "").trim().toLowerCase() === (p.name || "").trim().toLowerCase()
    );
    if (km) {
      const isRenewal = Boolean(km.ktaNumber && km.ktaNumber !== "-" && km.ktaNumber !== "--");
      const ktaAction = isRenewal ? "Perpanjangan KTA (+ Rp 80.000)" : "Buat KTA Baru (+ Rp 125.000)";
      participantsDetailStr += `> Layanan KTA: ${ktaAction}\n`;
      bundledParticipants.push({
        name: p.name,
        action: isRenewal ? "Perpanjang (+ Rp 80.000)" : "Buat Baru (+ Rp 125.000)",
      });
    }

    if (index < affectedParticipants.length - 1) {
      participantsDetailStr += `\n`;
    }
  });

  let bundleSectionStr = "";
  if (bundledParticipants.length > 0) {
    bundleSectionStr = `\n*LAYANAN TAMBAHAN (KTA FESPATI GARUT):*\n` +
      bundledParticipants.map((bp) => `> ${bp.name}: ${bp.action}`).join("\n") + "\n";
  }

  const totalAmount = options.amount
    ? options.amount
    : latestTx?.amount
    ? Number(latestTx.amount)
    : affectedParticipants.reduce((sum, p) => sum + (p.totalPrice || 0), 0);
  const totalPaidStr = `Rp ${Number(totalAmount).toLocaleString("id-ID")}`;

  const eventInfo = firstPart?.eventId
    ? await db.query.events.findFirst({ where: eq(events.id, firstPart.eventId) })
    : null;
  const eventName = eventInfo?.name || "Event Panahan FESPATI";
  const eventSlug = eventInfo?.slug || "scoring-day-selekcab-garut-2026";

  if (targetPhone) {
    // Jika peserta hanya 1, link langsung ke dashboard peserta (?peserta=P-XXXXXX)
    // Jika kolektif / lebih dari 1, link ke dashboard kolektif (?kolektif=ORD-XXXXXX)
    const isSingle = affectedParticipants.length === 1;
    const dashboardParam = isSingle && firstPart.uniqueId
      ? `peserta=${firstPart.uniqueId}`
      : `kolektif=${firstPart.orderId}`;
    const dashboardUrl = `https://${eventSlug}.sangsakala.com/dashboard?${dashboardParam}`;

    const waMsg = `🏹 *PEMBAYARAN BERHASIL — SANGSAKALA*

Yth. *${firstPart.koordinatorName || firstPart.name}*,

Alhamdulillah, pembayaran untuk *${eventName}* telah kami terima secara lunas melalui ${options.paymentChannel || "DOKU Payment Gateway"}.

📋 *Nomor Order*: ${firstPart.orderId}
> Tipe: ${firstPart.registrationType || (affectedParticipants.length > 1 ? "Kolektif" : "Individu")}
> Klub: ${firstPart.kontingen || firstPart.koordinatorKlub || "-"}
> Wilayah: ${[firstPart.kabupatenKota, firstPart.provinsi].filter(Boolean).join(", ") || "-"}

*DATA PESERTA:*
${participantsDetailStr}
${bundleSectionStr}
*Total Pembayaran: ${totalPaidStr}*
> Metode/Channel: ${options.paymentChannel || "DOKU Payment Gateway"}
🎯 *Status*: LUNAS & Bantalan (G-BT) telah dialokasikan otomatis.

Buka E-Ticket & jadwal bantalan Anda di:
🔗 ${dashboardUrl}

Terima kasih atas partisipasinya!
_Panitia Pelaksana & Tim IT Sangsakala_`;

    sendWhatsAppMessage(targetPhone, waMsg).catch((err) =>
      console.warn("⚠️ [Fulfill Event] Gagal kirim WA notifikasi:", err)
    );
  }

  // 1b. Jika pendaftaran kolektif (> 1 peserta), kirimkan tanda terima & link dashboard individu per atlet
  if (affectedParticipants.length > 1) {
    const coordinatorPhone = (firstPart.koordinatorWhatsapp || firstPart.whatsapp || "").trim();
    const coordinatorName = firstPart.koordinatorName || firstPart.name || "Koordinator";
    const coordinatorClub = firstPart.kontingen || firstPart.koordinatorKlub || "-";
    const collectiveDashboardUrl = `https://${eventSlug}.sangsakala.com/dashboard?kolektif=${firstPart.orderId}`;

    const coordPhoneDigits = coordinatorPhone.replace(/[^0-9]/g, "");
    const normCoordPhone = coordPhoneDigits.startsWith("0") ? "62" + coordPhoneDigits.slice(1) : coordPhoneDigits;

    for (let i = 0; i < affectedParticipants.length; i++) {
      const p = affectedParticipants[i];
      if (!p) continue;
      const pCats = pCatsByPart.get(p.id) || [];
      const catNames = pCats
        .map((pc: any) => catMap.get(pc.categoryId)?.slug || catMap.get(pc.categoryId)?.name || "Kategori")
        .join(", ");

      const cleanSekolah = p.asalSekolah?.trim();
      const cleanNisn = p.nisn?.trim();
      const cleanKta = p.noKta?.trim();

      const km = relatedKtaMembers.find(
        (m: any) => (m.name || "").trim().toLowerCase() === (p.name || "").trim().toLowerCase()
      );
      let ktaActionStr = "";
      if (km) {
        const isRenewal = Boolean(km.ktaNumber && km.ktaNumber !== "-" && km.ktaNumber !== "--");
        ktaActionStr = isRenewal ? "Perpanjangan KTA (+ Rp 80.000)" : "Buat KTA Baru (+ Rp 125.000)";
      }

      const personalDashboardUrl = `https://${eventSlug}.sangsakala.com/dashboard?peserta=${p.uniqueId}`;
      const rawAthletePhone = (p.whatsapp || "").trim();
      const cleanDigits = rawAthletePhone.replace(/[^0-9]/g, "");
      const hasAthletePhone = cleanDigits.length >= 8 && rawAthletePhone !== "-" && rawAthletePhone !== "0";
      const normAthletePhone = cleanDigits.startsWith("0") ? "62" + cleanDigits.slice(1) : cleanDigits;

      // Jeda singkat antar pesan agar tidak membebani antrian WhatsApp gateway
      await new Promise((resolve) => setTimeout(resolve, 600));

      if (hasAthletePhone && normAthletePhone !== normCoordPhone) {
        // KASUS 1: Atlet mencantumkan nomor WhatsApp pribadi
        const athleteMsg = `🏹 *TANDA TERIMA PENDAFTARAN ATLET — SANGSAKALA*

Yth. *${p.name}*,

Alhamdulillah, pendaftaran Anda untuk event *${eventName}* telah resmi *LUNAS* dan terkonfirmasi dalam rombongan kolektif *${coordinatorClub}*.

📋 *RINCIAN ATLET:*
👤 *Nama Peserta*: ${p.name}
🪪 *ID Peserta*: ${p.uniqueId}
🎯 *Kategori*: ${catNames || "-"}
${cleanSekolah && cleanSekolah !== "-" && cleanSekolah.toLowerCase() !== "none" ? `🏫 *Asal Sekolah*: ${cleanSekolah}\n` : ""}${cleanNisn && cleanNisn !== "-" && cleanNisn.toLowerCase() !== "none" ? `🔢 *NISN*: ${cleanNisn}\n` : ""}${cleanKta && cleanKta !== "-" && cleanKta.toLowerCase() !== "none" ? `🪪 *No. KTA*: ${cleanKta}\n` : ""}${ktaActionStr ? `✨ *Layanan KTA*: ${ktaActionStr}\n` : ""}📋 *Nomor Order*: ${p.orderId}
👥 *Penanggung Jawab Kontingen*: ${coordinatorName}
🎯 *Status*: LUNAS & Bantalan (G-BT) telah dialokasikan otomatis.

Buka E-Ticket, QR Code absen, dan jadwal bantalan Anda di:
🔗 ${personalDashboardUrl}

*(Anda juga dapat melihat status seluruh kontingen di Dashboard Kolektif)*:
🔗 ${collectiveDashboardUrl}

Selamat bertanding dan junjung tinggi sportivitas!
_Panitia Pelaksana & Tim IT Sangsakala_`;

        sendWhatsAppMessage(rawAthletePhone, athleteMsg).catch((err) =>
          console.warn(`⚠️ [Fulfill Event] Gagal kirim WA ke atlet ${p.name} (${rawAthletePhone}):`, err)
        );
      } else if (coordinatorPhone) {
        // KASUS 2: Atlet TIDAK mengisi nomor WhatsApp pribadi (atau mengisi nomor koordinator)
        const isSelf = p.name.trim().toLowerCase() === coordinatorName.trim().toLowerCase();

        const coordForwardMsg = `🏹 *TANDA TERIMA PESERTA #${i + 1} (UNTUK DITERUSKAN) — SANGSAKALA*

Yth. *${coordinatorName}* (Penanggung Jawab Kontingen),

Berikut adalah data tanda terima dan link dashboard individu untuk atlet rombongan Anda:

👤 *Nama Peserta*: ${p.name}
🪪 *ID Peserta*: ${p.uniqueId}
🎯 *Kategori*: ${catNames || "-"}
${cleanSekolah && cleanSekolah !== "-" && cleanSekolah.toLowerCase() !== "none" ? `🏫 *Asal Sekolah*: ${cleanSekolah}\n` : ""}${cleanNisn && cleanNisn !== "-" && cleanNisn.toLowerCase() !== "none" ? `🔢 *NISN*: ${cleanNisn}\n` : ""}${cleanKta && cleanKta !== "-" && cleanKta.toLowerCase() !== "none" ? `🪪 *No. KTA*: ${cleanKta}\n` : ""}${ktaActionStr ? `✨ *Layanan KTA*: ${ktaActionStr}\n` : ""}📋 *Nomor Order*: ${p.orderId}
🎯 *Status*: LUNAS & Bantalan (G-BT) telah dialokasikan otomatis.

Link Dashboard Pribadi Atlet (E-Ticket, QR Absen, Jadwal Bantalan):
🔗 ${personalDashboardUrl}

${!isSelf ? `⚠️ *CATATAN PENTING UNTUK KOORDINATOR:*
Peserta ini *tidak mencantumkan nomor WhatsApp pribadi* pada saat pendaftaran kolektif.
Tolong *teruskan pesan ini ke peserta/wali yang bersangkutan*, atau *simpan pesan ini untuk keperluan absen/daftar ulang peserta* saat tiba di lokasi lomba.\n\n` : `💡 *CATATAN:* Ini adalah link dashboard individu Anda sebagai atlet peserta sekaligus koordinator.\n\n`}Sebagai pemegang tanggung jawab (koordinator), Anda disarankan untuk memonitoring seluruh data atlet, absensi, dan jadwal bantalan kontingen melalui:
🔗 *Dashboard Kolektif*: ${collectiveDashboardUrl}

_Panitia Pelaksana & Tim IT Sangsakala_`;

        sendWhatsAppMessage(coordinatorPhone, coordForwardMsg).catch((err) =>
          console.warn(`⚠️ [Fulfill Event] Gagal kirim WA forwarding ke koordinator untuk atlet ${p.name}:`, err)
        );
      }
    }
  }

  // 2. Notifikasi Uang Masuk ke WAG Panitia Event
  try {
    const eventConfig = (eventInfo?.config as any) || {};

    let wagPanitia = eventConfig?.wagNotification || eventConfig?.wagGroup;
    if (!wagPanitia && Array.isArray(eventConfig?.contacts)) {
      const found = eventConfig.contacts.find((c: any) =>
        c.phone && (c.phone.endsWith("@g.us") || c.phone.startsWith("120363"))
      );
      if (found?.phone) wagPanitia = found.phone;
    }
    if (!wagPanitia) {
      const slug = (eventInfo?.slug || "").toLowerCase();
      if (slug.includes("selekcab") || slug.includes("scoring-day")) {
        wagPanitia = "120363429580179622@g.us";
      } else if (slug.includes("ihc") || slug.includes("horsebow")) {
        wagPanitia = "120363413734879078@g.us";
      } else {
        wagPanitia = process.env.WAG_EVENT_NOTIFICATION || "120363429580179622@g.us";
      }
    }

    if (wagPanitia && firstPart) {
      const adminPanitiaMsg = `💰 *PEMBAYARAN DITERIMA (LUNAS)!* 💰

Alhamdulillah, ada pembayaran masuk untuk event *${eventName}*.

Order ID: ${firstPart.orderId}
> Tipe: ${firstPart.registrationType || (affectedParticipants.length > 1 ? "Kolektif" : "Individu")}
Penanggung Jawab: ${firstPart.koordinatorName || firstPart.name}
> Klub: ${firstPart.kontingen || firstPart.koordinatorKlub || "-"}
> Wilayah: ${[firstPart.kabupatenKota, firstPart.provinsi].filter(Boolean).join(", ") || "-"}
> WhatsApp: ${firstPart.koordinatorWhatsapp || firstPart.whatsapp || "-"}

*DATA PESERTA:*
${participantsDetailStr}
${bundleSectionStr}
*Total Tagihan: ${totalPaidStr}*
> Metode/Channel: ${options.paymentChannel || "DOKU Payment Gateway"}
> Status: *LUNAS (Terverifikasi Otomatis)*

Bantalan (G-BT) dan E-Ticket telah otomatis diterbitkan oleh sistem.
Pantau data selengkapnya di Dashboard Panitia:
🔗 https://admin.sangsakala.com

_Sistem Notifikasi Otomatis Sangsakala_`;

      sendWhatsAppMessage(wagPanitia, adminPanitiaMsg).catch((err) =>
        console.warn(`⚠️ [Fulfill Event] Gagal kirim WA ke WAG Panitia (${wagPanitia}):`, err)
      );
    }
  } catch (wagErr) {
    console.warn("⚠️ [Fulfill Event] Error preparing panitia notification:", wagErr);
  }

  // 3. Peringatan Kelebihan Bayar (overpaid) ke WAG Panitia
  // Pelunasan tetap dijalankan agar peserta tidak dirugikan, namun selisihnya
  // wajib diketahui panitia untuk proses refund / rekonsiliasi manual.
  if (
    paidAmount != null &&
    Number.isFinite(paidAmount) &&
    outstandingBeforeFulfill > 0 &&
    paidAmount > outstandingBeforeFulfill
  ) {
    try {
      const selisih = paidAmount - outstandingBeforeFulfill;
      const slugOver = (eventInfo?.slug || "").toLowerCase();
      const wagOver =
        slugOver.includes("selekcab") || slugOver.includes("scoring-day")
          ? "120363429580179622@g.us"
          : slugOver.includes("ihc") || slugOver.includes("horsebow")
          ? "120363413734879078@g.us"
          : process.env.WAG_EVENT_NOTIFICATION || "120363429580179622@g.us";

      const overMsg = `⚠️ *KELEBIHAN BAYAR TERDETEKSI* ⚠️

Pembayaran untuk event *${eventName}* telah *DILUNASKAN*, namun nominalnya melebihi sisa tagihan.

Order ID: ${firstPart?.orderId || targetId}
Penanggung Jawab: ${firstPart?.koordinatorName || firstPart?.name || "-"}
> WhatsApp: ${firstPart?.koordinatorWhatsapp || firstPart?.whatsapp || "-"}

💸 Nominal Dibayar: *Rp ${paidAmount.toLocaleString("id-ID")}*
🧾 Sisa Tagihan Seharusnya: *Rp ${outstandingBeforeFulfill.toLocaleString("id-ID")}*
📈 Kelebihan: *Rp ${selisih.toLocaleString("id-ID")}*

Kemungkinan penyebab: peserta membayar melalui tautan invoice DOKU lama bernominal lebih besar.

✅ Status peserta sudah LUNAS dan bantalan (G-BT) tetap diterbitkan.
🔁 Mohon tindak lanjuti proses pengembalian dana / rekonsiliasi:
🔗 https://admin.sangsakala.com

_Sistem Notifikasi Otomatis Sangsakala_`;

      sendWhatsAppMessage(wagOver, overMsg).catch((err) =>
        console.warn(`⚠️ [Fulfill Event] Gagal kirim WA kelebihan bayar:`, err)
      );
    } catch (overErr) {
      console.warn("⚠️ [Fulfill Event] Error menyiapkan notifikasi kelebihan bayar:", overErr);
    }
  }

  return { success: true, count: affectedParticipants.length };
}

// ==========================================
// 7. FULFILLMENT HELPER: KTA MEMBERSHIP
// ==========================================
export async function fulfillKtaPayment(
  ktaMemberId: string,
  options: { paymentChannel?: string; transactionType?: string; amount?: number; orderId?: string } = {}
) {
  const member = await db.query.ktaMembers.findFirst({
    where: eq(ktaMembers.id, ktaMemberId),
  });

  if (!member) {
    console.warn(`⚠️ [Fulfill KTA] Member tidak ditemukan: ${ktaMemberId}`);
    return { success: false, message: "Member KTA tidak ditemukan" };
  }

  // Update status ke DALAM_PENGAJUAN
  await db
    .update(ktaMembers)
    .set({
      status: "DALAM_PENGAJUAN",
      updatedAt: new Date(),
    })
    .where(eq(ktaMembers.id, ktaMemberId));

  const tipeKta = options.transactionType === "KTA_ACTIVATION"
    ? "Pembuatan KTA Baru"
    : options.transactionType === "KTA_RENEWAL"
    ? "Perpanjangan Masa Aktif KTA"
    : member.ktaNumber ? "Perpanjangan Masa Aktif KTA" : "Pembuatan KTA Baru";

  const nominalStr = options.amount
    ? `Rp ${options.amount.toLocaleString("id-ID")}`
    : tipeKta.includes("Baru") ? "Rp 125.000" : "Rp 80.000";

  let clubDisplay = member.kontingen || (member as any).clubName || "";
  if (!clubDisplay || clubDisplay === "-") {
    const relatedPart = await db.query.participants.findFirst({
      where: eq(participants.name, member.name),
    });
    clubDisplay = relatedPart?.kontingen || relatedPart?.koordinatorKlub || "-";
    if (clubDisplay && clubDisplay !== "-" && !member.kontingen) {
      await db
        .update(ktaMembers)
        .set({ kontingen: clubDisplay })
        .where(eq(ktaMembers.id, ktaMemberId))
        .catch(() => {});
    }
  }

  // Cari Order ID jika belum tersedia di options
  let displayOrderId = options.orderId;
  if (!displayOrderId) {
    const latestTx = await db.query.paymentTransactions.findFirst({
      where: eq(paymentTransactions.ktaMemberId, ktaMemberId),
      orderBy: (tx, { desc }) => [desc(tx.createdAt)],
    });
    if (latestTx?.orderId) {
      displayOrderId = latestTx.orderId;
    }
  }

  // 1. Notifikasi WhatsApp ke pendaftar KTA
  if (member.whatsapp) {
    const waMsg = `🪪 *PEMBAYARAN KTA DITERIMA — FESPATI GARUT*

Yth. *${member.name}*,

Alhamdulillah, pembayaran untuk *${tipeKta}* sebesar *${nominalStr}* sukses diverifikasi via ${options.paymentChannel || "DOKU Payment Gateway"}.

📋 *RINCIAN PENGAJUAN KTA:*
${displayOrderId ? `📋 *Nomor Order*: ${displayOrderId}\n` : ""}👤 *Nama Anggota*: ${member.name}
🪪 *Nomor KTA*: ${member.ktaNumber || "(Pengajuan Baru)"}
🏹 *Klub/Pangkalan*: ${clubDisplay || "-"}
📱 *WhatsApp*: ${member.whatsapp || "-"}
🏷️ *Jenis Layanan*: ${tipeKta}
💰 *Biaya KTA*: ${nominalStr}

📌 *Status*: DALAM PROSES PENGAJUAN KE FESPATI PUSAT
Pengurus FESPATI Garut sedang memproses pengajuan nomor KTA Anda ke Pengurus Pusat. Anda akan menerima notifikasi begitu KTA resmi aktif.

Pantau status KTA Anda di:
🔗 https://sangsakala.com/kta

Terima kasih.
_Pengurus FESPATI Kabupaten Garut_`;

    sendWhatsAppMessage(member.whatsapp, waMsg).catch((err) =>
      console.warn("⚠️ [Fulfill KTA] Gagal kirim WA notifikasi:", err)
    );
  }

  // 2. Tembusan Laporan ke WhatsApp Group Pengurus FESPATI Garut (Fire-and-Forget)
  const WAG_PENGURUS_KTA = process.env.WAG_KTA_NOTIFICATION || "120363428855563202@g.us";

  const groupMsg = `🔔 *NOTIFIKASI PEMBAYARAN KTA — PENGURUS FESPATI GARUT*

Alhamdulillah, telah diterima pembayaran biaya KTA:
${displayOrderId ? `📋 *Order ID*: ${displayOrderId}\n` : ""}👤 *Nama Anggota*: ${member.name}
🪪 *Nomor KTA*: ${member.ktaNumber || "(Pengajuan Baru)"}
🏹 *Klub/Pangkalan*: ${clubDisplay || "-"}
📱 *No. WhatsApp*: ${member.whatsapp || "-"}
🏷️ *Jenis Pengajuan*: ${tipeKta}
💰 *Nominal*: ${nominalStr}
💳 *Metode/Channel*: ${options.paymentChannel || "DOKU Gateway"}
⏱️ *Waktu*: ${new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB

📌 *Status*: DALAM PENGAJUAN (Menunggu Approval Pengurus & Pusat)
Silakan buka dashboard admin untuk memverifikasi dan mengaktifkan KTA:
🔗 https://admin.sangsakala.com/kta

_Sistem Notifikasi Otomatis Sangsakala_`;

  sendWhatsAppMessage(WAG_PENGURUS_KTA, groupMsg).catch((err) =>
    console.warn("⚠️ [Fulfill KTA] Gagal kirim WA ke WAG Pengurus:", err)
  );

  return { success: true, memberId: ktaMemberId };
}

// ==========================================
// 8. POST /payments/checkout (Event Registration DOKU Session)
// ==========================================
paymentsRouter.post("/checkout", async (c) => {
  try {
    const body = await c.req.json();
    const { orderId, amount, callbackUrlResult } = body;

    if (!orderId) {
      return c.json({ success: false, message: "orderId wajib diisi." }, 400);
    }

    // Cari peserta berdasarkan orderId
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

    // Tentukan nominal tagihan
    const payableAmount = amount ? Number(amount) : Number(firstPart.totalPrice) || 185000;

    // Cek apakah ada invoice yang masih valid (belum expired)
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

    // Rekonsiliasi Line Items agar persis sama dengan payableAmount (menampilkan item KTA / Layanan)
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
      // Jika terjadi anomali (misal diskon atau kategori melebihi tagihan payableAmount),
      // jadikan 1 item tunggal agar DOKU tetap merender rincian pesanan dan tidak menolak karena selisih.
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
      dueDateMinutes: 120, // 2 jam
      customer: {
        name: customerName,
        phone: customerPhone,
        email: customerEmail,
      },
      callbackUrlResult: finalCallbackUrl,
      lineItems,
    });

    // Simpan transaksi di database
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

    // Kirim WhatsApp berisi link pembayaran asinkron (anti-drop jika peserta close web)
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
paymentsRouter.post("/kta-checkout", async (c) => {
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
paymentsRouter.post("/bundle-checkout", async (c) => {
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

    // Dukung bundleItems (kolektif/multi-peserta) atau fallback ke single item
    const itemsToProcess: any[] = Array.isArray(bundleItems) && bundleItems.length > 0
      ? bundleItems
      : [{
          name: firstPart.name,
          whatsapp: firstPart.whatsapp || firstPart.koordinatorWhatsapp,
          email: firstPart.email || firstPart.koordinatorEmail,
          klub: firstPart.klub,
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

    // Hitung sisa event tagihan belum lunas dari database peserta & kategori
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

    let baseEventPrice = calculatedUnpaidEventPrice;
    
    const totalBundleAmount = baseEventPrice + totalBundleFee;
    const txType = (hasAnyNew && hasAnyRenewal) ? "BUNDLE" : hasAnyRenewal ? "BUNDLE_RENEWAL" : "BUNDLE_NEW";

    // Cek apakah ada invoice bundling yang masih aktif dan valid (belum expired < 2 jam)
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

    // 1. Rincian Kategori Event per Peserta yang belum lunas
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

    // 2. Rincian KTA (Baru / Perpanjangan) per Peserta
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

    // Rekonsiliasi Line Items pada Bundle Checkout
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

// ==========================================
// 11. GET & POST /payments/doku-notify (Webhook Notification dari DOKU)
// ==========================================
const DEBUG_ADMIN_PHONE = "0895396161325";

async function sendWebhookDebugToWa(data: {
  title: string;
  errorType: string;
  details: Record<string, any>;
  rawBody?: string;
}) {
  let msg = `🚨 *[DEBUG ERROR — DOKU WEBHOOK]* 🚨\n\n`;
  msg += `Terdeteksi kendala saat sistem memproses webhook notifikasi DOKU:\n\n`;
  msg += `> *Kategori*: ${data.errorType}\n`;
  msg += `> *Keterangan*: ${data.title}\n`;
  msg += `> *Waktu*: ${new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB\n\n`;
  msg += `*DETAIL DIAGNOSTIK:*\n`;

  for (const [key, value] of Object.entries(data.details)) {
    if (value !== undefined && value !== null && value !== "") {
      msg += `> *${key}*: ${value}\n`;
    }
  }

  if (data.rawBody) {
    const preview = data.rawBody.length > 350 ? data.rawBody.slice(0, 350) + "..." : data.rawBody;
    msg += `\n*Raw Payload (Snippet):*\n\`\`\`${preview}\`\`\`\n`;
  }

  msg += `\n_Sistem Notifikasi Debug Sangsakala API_`;

  sendWhatsAppMessage(DEBUG_ADMIN_PHONE, msg).catch((err) =>
    paymentLogger.error("⚠️ [Debug Alert WA] Gagal kirim ke WhatsApp:", err)
  );
}

paymentsRouter.get("/doku-notify", async (c) => {
  return c.json({
    status: "OK",
    service: "Sangsakala DOKU Webhook Notification Endpoint",
    time: new Date().toISOString(),
  });
});

paymentsRouter.post("/doku-notify", async (c) => {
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
      // Ambil nominal yang benar-benar di-report oleh DOKU (fallback ke tx.amount jika tidak ada)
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
paymentsRouter.get("/check-doku/:invoiceNumber", async (c) => {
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
        const dokuStatusRes = await dokuService.checkOrderStatus(tx.invoiceNumber);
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



