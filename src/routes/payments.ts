import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
import {
  participants,
  participantCategories,
  eventCategories,
} from "../db/schema";
import { autoPackCategoryGBT } from "../lib/gbt";
import { saveBase64File } from "../lib/storage";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { verifyPanitiaAccess } from "../lib/auth-helper";
import { sendWhatsAppMessage } from "../lib/wabot";
import { eq, and, sql } from "drizzle-orm";

export const paymentsRouter = new Hono();

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";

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

    // Ambil data peserta beserta kategori dan status bayar
    const allParticipants = await db.query.participants.findMany();
    const allPCats = await db.query.participantCategories.findMany();
    const allCats = await db.query.eventCategories.findMany();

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

    for (const [oid, parts] of orderGroups.entries()) {
      let isFreeBypass = parts.some((p) => p.isFreeBypass);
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
      let slotsPeserta = 0;
      let slotsOfficial = 0;
      let orderSeq = 999999;
      const allBuktis: string[] = [];
      const pesertaList: any[] = [];

      let hasPending = false;
      let hasMenungguValidasi = false;
      let hasDitolak = false;
      let allSettled = true;

      for (const part of parts) {
        const pCats = pCatByParticipant.get(part.id) || [];
        const partCatsDetail: any[] = [];
        let partSlotsPeserta = 0;
        let partSlotsOfficial = 0;

        for (const pc of pCats) {
          totalCategoriesCount++;
          const cat = catMap.get(pc.categoryId);
          const slug = cat?.slug?.toLowerCase() || "";
          const isOfficial = cat?.isOfficial || slug.includes("official") || slug.includes("pendamping");
          const nominalPrice = isOfficial ? 65000 : slug.includes("demo") ? 10000 : 185000;
          const price = pc.isFreePass ? 0 : (cat?.price ?? nominalPrice);

          if (isOfficial) {
            slotsOfficial++;
            partSlotsOfficial++;
          } else {
            slotsPeserta++;
            partSlotsPeserta++;
          }

          if (pc.isFreePass) {
            freePassCount++;
          } else {
            totalTagihan += price;
            if (pc.paymentStatus === "LUNAS") {
              totalLunas += price;
            } else {
              totalBelumBayar += price;
              allSettled = false;
              if (pc.paymentStatus === "MENUNGGU_VALIDASI" || pc.buktiUrl) {
                hasMenungguValidasi = true;
              } else if (pc.paymentStatus === "DITOLAK") {
                hasDitolak = true;
              } else {
                hasPending = true;
              }
            }
          }

          if (pc.buktiUrl) {
            const splitB = pc.buktiUrl.split(",").map((s) => s.trim()).filter(Boolean);
            for (const b of splitB) {
              if (!allBuktis.includes(b)) allBuktis.push(b);
            }
          }

          if (pc.paymentSeq && pc.paymentSeq < orderSeq) {
            orderSeq = pc.paymentSeq;
          }

          partCatsDetail.push({
            pCatId: pc.id,
            categoryId: pc.categoryId,
            name: cat?.name || "Kategori",
            slug,
            price,
            nominalPrice: cat?.price ?? nominalPrice,
            isFreePass: Boolean(pc.isFreePass),
            paymentStatus: pc.paymentStatus,
            gbtLabel: pc.gbtKualLabel || "-",
          });
        }

        pesertaList.push({
          id: part.uniqueId,
          nama: part.name,
          kategori: partCatsDetail.map((c) => c.name).join(", "),
          categories: partCatsDetail,
          noKontak: part.whatsapp || "-",
          kontingen: part.kontingen || "-",
          sekolah: part.asalSekolah || "-",
          slotsPeserta: partSlotsPeserta,
          slotsOfficial: partSlotsOfficial,
        });
      }

      if (isFreeBypass) {
        totalTagihan = 0;
        totalBelumBayar = 0;
        allSettled = true;
      }

      const hasPartialFreePass = freePassCount > 0 && freePassCount < totalCategoriesCount;
      const orderBukti = allBuktis.join(",");

      let statusTagihan = "PENDING";
      let targetMap = belumBayarMap;
      let orderTotal = totalBelumBayar > 0 ? totalBelumBayar : totalTagihan;

      if (allSettled || isFreeBypass) {
        statusTagihan = "LUNAS";
        targetMap = lunasOrdersMap;
        orderTotal = totalTagihan;
      } else if (hasMenungguValidasi || orderBukti) {
        statusTagihan = "MENUNGGU_VALIDASI";
        targetMap = pendingOrdersMap;
        orderTotal = totalBelumBayar;
      } else if (hasDitolak) {
        statusTagihan = "DITOLAK";
        targetMap = belumBayarMap;
        orderTotal = totalBelumBayar;
      } else {
        statusTagihan = "PENDING";
        targetMap = belumBayarMap;
        orderTotal = totalBelumBayar;
      }

      targetMap[oid] = {
        orderId: oid,
        noUrut: orderSeq === 999999 ? null : orderSeq,
        tipe: parts[0]?.registrationType || (slotsPeserta > 1 ? "Kolektif" : "Individu"),
        koordinator: orderKoord,
        buktiUrl: orderBukti,
        total: orderTotal,
        totalTagihan,
        totalBelumBayar,
        totalLunas,
        statusTagihan,
        jumlahPeserta: parts.length,
        jumlahSlotsPeserta: slotsPeserta,
        jumlahSlotsOfficial: slotsOfficial,
        pesertaList,
        whatsapp: parts[0]?.koordinatorWhatsapp || parts[0]?.whatsapp || "-",
        email: parts[0]?.koordinatorEmail || parts[0]?.email || "-",
        klub: parts[0]?.koordinatorKlub || parts[0]?.kontingen || "-",
        isFreeBypass,
        hasPartialFreePass,
        freePassCount,
        totalCategoriesCount,
      };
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

    return c.json({
      success: true,
      data: {
        pending: sortedPending,
        lunas: sortedLunas,
        belumBayar: sortedBelumBayar,
      },
    });
  } catch (error: any) {
    console.error("❌ [Payments Pending Error]:", error);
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

    if (!orderId) {
      return c.json({ success: false, message: "Order ID harus diisi." }, 400);
    }

    // 1. Cari semua peserta dengan Order ID ini
    const affectedParticipants = await db.query.participants.findMany({
      where: eq(participants.orderId, orderId),
    });

    if (affectedParticipants.length === 0) {
      return c.json({ success: false, message: "Tidak ada peserta ditemukan untuk Order ID ini." }, 404);
    }

    // 2. Cari sequence pembayaran tertinggi saat ini
    const maxSeqRes = await db
      .select({ maxSeq: sql<number>`COALESCE(MAX(${participantCategories.paymentSeq}), 0)` })
      .from(participantCategories)
      .where(eq(participantCategories.paymentStatus, "LUNAS"));
    let currentSeq = maxSeqRes[0]?.maxSeq || 0;

    // 3. Update status pembayaran menjadi LUNAS untuk semua peserta dalam order ini
    const affectedCategoryIds = new Set<string>();

    for (const part of affectedParticipants) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });

      for (const pc of pCats) {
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

    // 6. Enqueue Dual-Write sync ke Google Sheets via BullMQ (hanya untuk kategori resmi)
    const isOnlyDemo = Array.from(affectedCategoryIds).every(
      (catId) => catMap.get(catId)?.slug === "demo-template"
    );

    if (!isOnlyDemo) {
      enqueueGasSync("validate-payment", {
        action: "validate-payment",
        orderId,
        spreadsheetId: MASTER_SPREADSHEET_ID,
        isMaster: true,
        isResend: !!isResend,
        verifiedBy: authCheck.userName,
      }).catch((err) => console.warn("⚠️ [Payments] GAS sync enqueue warning:", err));
    } else {
      console.log("🛡️ [Payments Sandbox] Validasi pembayaran kategori simulasi, TIDAK mengantrekan sync ke Google Sheets live (Aman).");
    }

    return c.json({
      success: true,
      message: "Validasi berhasil. Status LUNAS dan slot G-BT telah dialokasikan.",
      participants: participantsPayload,
    });
  } catch (error: any) {
    console.error("❌ [Validate Payment Error]:", error);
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
        .where(eq(participantCategories.participantId, part.id));
    }

    const rejectReason = alasan || "Bukti transfer tidak valid, buram, atau nominal transfer tidak sesuai.";

    // Enqueue dual-write sync ke GAS (backup)
    enqueueGasSync("reject-pembayaran", {
      action: "reject-pembayaran",
      orderId,
      spreadsheetId: MASTER_SPREADSHEET_ID,
      isMaster: true,
      alasan: rejectReason,
    }).catch((err) => console.warn("⚠️ [Reject Payment] GAS sync warning:", err));

    // Kirim notifikasi WA penolakan ke Koordinator / Peserta
    let waSent = false;
    let recipientPhone = "";
    let recipientName = "Peserta";

    if (affectedParts.length > 0) {
      const p0 = affectedParts[0];
      recipientPhone = (p0.koordinatorWhatsapp || p0.whatsapp || "").toString().replace(/[^0-9]/g, "");
      recipientName = p0.koordinatorName || p0.name || "Peserta";
      const isIndividu = p0.registrationType === "Individu" || affectedParts.length === 1;
      const dashboardParam = isIndividu && p0.uniqueId
        ? `peserta=${p0.uniqueId}`
        : `kolektif=${orderId}`;

      const dashboardUrl = `https://indonesia-horsebow-competition-2026.sangsakala.com/dashboard?${dashboardParam}`;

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
    console.error("❌ [Reject Payment Error]:", error);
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

    // Enqueue dual-write sync ke GAS
    const firstFile = fileList[0];
    enqueueGasSync("upload-bukti", {
      action: "upload-bukti",
      orderId,
      spreadsheetId: MASTER_SPREADSHEET_ID,
      isMaster: true,
      files: fileList,
      fileBase64: firstFile?.fileBase64,
      mimeType: firstFile?.mimeType || "image/jpeg",
      fileName: firstFile?.fileName || `Bukti_${orderId}.jpg`,
    }).catch((err) => console.warn("⚠️ [Upload Bukti] GAS sync warning:", err));

    return c.json({
      success: true,
      message: "Bukti berhasil diupload",
      fileUrl: allBuktiUrls,
    });
  } catch (error: any) {
    console.error("❌ [Upload Bukti Error]:", error);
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

    return c.json({
      success: true,
      message: isFree
        ? `Order ${orderId} berhasil di-bypass menjadi Free (Rp 0)!`
        : `Order ${orderId} bypass dinonaktifkan.`,
      isFreeBypass: !!isFree,
    });
  } catch (error: any) {
    console.error("❌ [Free Bypass Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

