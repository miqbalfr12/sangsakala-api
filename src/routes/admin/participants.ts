import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  scoreQueue,
  rankings,
  gasSyncLog,
  activityLogs,
  panitiaUsers,
  scoreRecords,
  aduanMatches,
} from "../../db/schema";
import { autoPackCategoryGBT, getNextPaymentSeq } from "../../lib/gbt";
import { verifyPanitiaAccess } from "../../lib/auth-helper";
import { eq, and, desc, asc, sql, ilike, or, count, inArray } from "drizzle-orm";
import Papa from "papaparse";
import bcrypt from "bcryptjs";
import { clearPinCache } from "../auth";
import { sortCategoriesCanonical } from "../../lib/categoryOrder";
import { sendWhatsAppMessage } from "../../lib/wabot";
import { generateBroadcastMessage } from "../../lib/broadcastTemplates";
import type { UserTokenPayload } from "../../lib/jwt";
import { invalidateViewerCache } from "../scores";
import {
  isUUID,
  notifyViewerRealtime,
  notifySocketLiveScore,
  normalizeProvince,
  cleanString,
  parseDateToISO,
  normalizeCategorySlug,
  getActiveEvent,
} from "./_helpers";

export const participantsRouter = new Hono();

// ==========================================
// 2. GET /admin/participants
// List Peserta dengan Filter & Search
// ==========================================
participantsRouter.get("/participants", async (c) => {
  try {
    const search = c.req.query("q") || "";
    const categoryId = c.req.query("categoryId") || "";
    const status = c.req.query("status") || "";
    const eventSlugQuery = c.req.query("eventSlug");

    let activeEvent = null;
    if (eventSlugQuery) {
      activeEvent = await db.query.events.findFirst({
        where: eq(events.slug, eventSlugQuery.trim()),
      });
    }
    if (!activeEvent) {
      activeEvent = await getActiveEvent();
    }
    const eventId = activeEvent?.id;

    const allCats = await db.query.eventCategories.findMany({
      where: eventId ? eq(eventCategories.eventId, eventId) : undefined,
    });
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const allParts = await db.query.participants.findMany({
      where: eventId ? eq(participants.eventId, eventId) : undefined,
      orderBy: [asc(participants.createdAt), asc(participants.uniqueId)],
    });

    const activePartIds = allParts.map((p) => p.id);
    const allPCats = activePartIds.length > 0
      ? await db.query.participantCategories.findMany({
          where: inArray(participantCategories.participantId, activePartIds),
        })
      : [];
    const pCatMap = new Map<string, typeof allPCats>();
    for (const pc of allPCats) {
      const list = pCatMap.get(pc.participantId) || [];
      list.push(pc);
      pCatMap.set(pc.participantId, list);
    }

    const orderCountMap = new Map<string, number>();
    for (const p of allParts) {
      if (p.orderId) {
        orderCountMap.set(p.orderId, (orderCountMap.get(p.orderId) || 0) + 1);
      }
    }

    let filtered = allParts.map((p, idx) => {
      const pCats = pCatMap.get(p.id) || [];
      const primary = pCats[0];
      const catsInfo = pCats.map((pc) => {
        const cat = catMap.get(pc.categoryId);
        const slug = cat?.slug || "-";
        const isOfficial = Boolean(cat?.isOfficial) || slug.includes("official") || slug.includes("pendamping");
        return {
          pCatId: pc.id,
          categoryId: pc.categoryId,
          categoryName: cat?.name || "-",
          categorySlug: slug,
          isOfficial,
          isFreePass: Boolean(pc.isFreePass),
          paymentStatus: pc.paymentStatus,
          paymentSeq: pc.paymentSeq,
          buktiUrl: pc.buktiUrl || null,
          hadir: pc.hadir,
          fotoAbsenUrl: pc.fotoAbsenUrl || null,
          gbtLabel: pc.gbtKualLabel || "-",
          gelombang: pc.gelombangKual,
          bantalan: pc.bantalanKual,
          target: pc.targetKual,
          isManual: pc.isGbtKualManual,
        };
      });

      const isOfficial =
        catsInfo.some((c) => c.isOfficial) ||
        (p.registrationType || "").toLowerCase().includes("official");
      const primaryBukti = pCats.find((pc) => pc.buktiUrl)?.buktiUrl || primary?.buktiUrl || null;
      const primaryFotoAbsen = pCats.find((pc) => pc.fotoAbsenUrl)?.fotoAbsenUrl || primary?.fotoAbsenUrl || null;

      // Evaluasi status pembayaran atlet: jika seluruh kategori lunas atau free pass => LUNAS
      const allLunasOrFree = pCats.length > 0 && pCats.every((pc) => pc.isFreePass || pc.paymentStatus === "LUNAS");
      const hasRevisi = pCats.some((pc) => !pc.isFreePass && (pc.paymentStatus === "REVISI_BUKTI" || pc.paymentStatus === "PENGAJUAN_ULANG"));
      const hasMenunggu = pCats.some((pc) => !pc.isFreePass && (pc.paymentStatus === "MENUNGGU_VALIDASI" || (pc.buktiUrl && pc.paymentStatus !== "DITOLAK")));
      const hasDitolak = pCats.some((pc) => !pc.isFreePass && pc.paymentStatus === "DITOLAK");

      let computedStatus = primary?.paymentStatus || "PENDING";
      if (allLunasOrFree || p.isFreeBypass) {
        computedStatus = "LUNAS";
      } else if (hasRevisi) {
        computedStatus = "REVISI_BUKTI";
      } else if (hasMenunggu) {
        computedStatus = "MENUNGGU_VALIDASI";
      } else if (hasDitolak) {
        computedStatus = "DITOLAK";
      } else {
        computedStatus = primary?.paymentStatus || "PENDING";
      }

      return {
        id: p.id,
        regNum: idx + 1,
        uniqueId: p.uniqueId,
        name: p.name,
        orderId: p.orderId,
        orderMembersCount: orderCountMap.get(p.orderId) || 1,
        kontingen: p.kontingen || "-",
        sekolah: p.asalSekolah || "-",
        asalSekolah: p.asalSekolah || "-",
        nisn: p.nisn || "-",
        noKta: p.noKta || "-",
        birthDate: p.birthDate || null,
        whatsapp: p.whatsapp || "-",
        email: p.email || "-",
        gender: p.gender || "-",
        provinsi: p.provinsi || "-",
        kabupatenKota: p.kabupatenKota || "-",
        koordinatorName: p.koordinatorName || "-",
        koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
        koordinatorEmail: p.koordinatorEmail || "-",
        koordinatorKlub: p.koordinatorKlub || "-",
        koordinatorProvinsi: p.koordinatorProvinsi || "-",
        koordinatorKabupatenKota: p.koordinatorKabupatenKota || "-",
        registrationType: p.registrationType || "Individu",
        totalPrice: p.totalPrice || 0,
        fotoUrl: p.fotoUrl || null,
        buktiUrl: primaryBukti,
        fotoAbsenUrl: primaryFotoAbsen,
        isOfficial,
        isFreeBypass: p.isFreeBypass || false,
        evaluationTag: p.evaluationTag || null,
        primaryStatus: computedStatus,
        primaryHadir: primary?.hadir || false,
        primaryGbt: primary?.gbtKualLabel || "-",
        categories: catsInfo,
      };
    });

    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.uniqueId.toLowerCase().includes(q) ||
          p.kontingen.toLowerCase().includes(q) ||
          p.orderId.toLowerCase().includes(q) ||
          (p.nisn && p.nisn.toLowerCase().includes(q)) ||
          (p.koordinatorName && p.koordinatorName.toLowerCase().includes(q)) ||
          (p.koordinatorWhatsapp && p.koordinatorWhatsapp.toLowerCase().includes(q)) ||
          (p.koordinatorKlub && p.koordinatorKlub.toLowerCase().includes(q)) ||
          (p.whatsapp && p.whatsapp.toLowerCase().includes(q)) ||
          (p.provinsi && p.provinsi.toLowerCase().includes(q)) ||
          (p.kabupatenKota && p.kabupatenKota.toLowerCase().includes(q)) ||
          (p.evaluationTag && p.evaluationTag.toLowerCase().includes(q))
      );
    }

    if (categoryId) {
      filtered = filtered.filter((p) =>
        p.categories.some((c) => c.categoryId === categoryId || c.categorySlug === categoryId)
      );
    }

    if (status) {
      const s = status.toUpperCase();
      filtered = filtered.filter(
        (p) =>
          p.primaryStatus.toUpperCase() === s ||
          p.categories.some((c) => c.paymentStatus && c.paymentStatus.toUpperCase() === s)
      );
    }

    return c.json({
      success: true,
      count: filtered.length,
      eventSlug: activeEvent?.slug || "scoring-day-selekcab-garut-2026",
      eventName: activeEvent?.name || "Scoring Day Selekcab Garut 2026",
      participants: filtered,
    });
  } catch (error: any) {
    console.error("❌ [Admin Participants Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 2B. GET /admin/orders-summary
// Daftar Ringkasan Order ID untuk Pilihan Gabung / Tambah Peserta
// ==========================================
participantsRouter.get("/orders-summary", async (c) => {
  try {
    const eventSlugQuery = c.req.query("eventSlug");
    let targetEvent = null;
    if (eventSlugQuery) {
      targetEvent = await db.query.events.findFirst({
        where: eq(events.slug, eventSlugQuery.trim()),
      });
    }
    if (!targetEvent) {
      targetEvent = await getActiveEvent();
    }
    const eventId = targetEvent?.id;

    const allParts = await db.query.participants.findMany({
      where: eventId ? eq(participants.eventId, eventId) : undefined,
      columns: {
        orderId: true,
        koordinatorName: true,
        koordinatorWhatsapp: true,
        koordinatorEmail: true,
        koordinatorKlub: true,
        koordinatorProvinsi: true,
        koordinatorKabupatenKota: true,
        registrationType: true,
      },
    });

    const orderMap = new Map<string, any>();
    for (const p of allParts) {
      if (!p.orderId) continue;
      if (!orderMap.has(p.orderId)) {
        orderMap.set(p.orderId, {
          orderId: p.orderId,
          koordinatorName: p.koordinatorName || "-",
          koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
          koordinatorEmail: p.koordinatorEmail || "-",
          koordinatorKlub: p.koordinatorKlub || "-",
          koordinatorProvinsi: p.koordinatorProvinsi || "-",
          koordinatorKabupatenKota: p.koordinatorKabupatenKota || "-",
          registrationType: p.registrationType || "Individu",
          count: 0,
        });
      }
      orderMap.get(p.orderId).count += 1;
    }

    const orders = Array.from(orderMap.values()).sort((a, b) => b.count - a.count);
    return c.json({
      success: true,
      eventSlug: targetEvent?.slug,
      eventName: targetEvent?.name,
      orders,
    });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});

// ==========================================
// 2C. POST /admin/participants
// Tambah Peserta / Official Manual (Bisa gabung ke Order existing atau buat Order baru)
// ==========================================
participantsRouter.post("/participants", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const {
      name,
      gender = "L",
      birthDate,
      nisn,
      noKta,
      whatsapp,
      email,
      kontingen,
      asalSekolah,
      provinsi,
      kabupatenKota,
      categoryIds, // string[] atau string
      paymentStatus = "LUNAS",
      targetMode = "NEW_ORDER", // "EXISTING_ORDER" | "NEW_ORDER"
      orderId,
      koordinatorName,
      koordinatorWhatsapp,
      koordinatorEmail,
      koordinatorKlub,
      koordinatorProvinsi,
      koordinatorKabupatenKota,
      evaluationTag,
      eventSlug: customEventSlug,
    } = body;

    if (!name || !name.trim()) {
      return c.json({ success: false, message: "Nama peserta wajib diisi" }, 400);
    }

    let event = null;
    if (customEventSlug && typeof customEventSlug === "string") {
      event = await db.query.events.findFirst({
        where: eq(events.slug, customEventSlug.trim()),
      });
    }
    if (!event) {
      event = await getActiveEvent();
    }
    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    let finalOrderId = orderId ? orderId.trim() : "";
    let finalKoordName = koordinatorName;
    let finalKoordWa = koordinatorWhatsapp;
    let finalKoordMail = koordinatorEmail;
    let finalKoordKlub = koordinatorKlub;
    let finalKoordProv = koordinatorProvinsi;
    let finalKoordKabKota = koordinatorKabupatenKota;
    let regType = "Individu";

    if (targetMode === "EXISTING_ORDER" && finalOrderId) {
      // Ambil data order tujuan dari salah satu anggota yang sudah ada dalam event yang sama
      const existingOrderPart = await db.query.participants.findFirst({
        where: and(
          eq(participants.orderId, finalOrderId),
          eq(participants.eventId, event.id)
        ),
      });
      if (existingOrderPart) {
        finalKoordName = finalKoordName || existingOrderPart.koordinatorName;
        finalKoordWa = finalKoordWa || existingOrderPart.koordinatorWhatsapp;
        finalKoordMail = finalKoordMail || existingOrderPart.koordinatorEmail;
        finalKoordKlub = finalKoordKlub || existingOrderPart.koordinatorKlub;
        finalKoordProv = finalKoordProv || existingOrderPart.koordinatorProvinsi;
        finalKoordKabKota = finalKoordKabKota || existingOrderPart.koordinatorKabupatenKota;
        regType = "Kolektif";
      }
    } else {
      if (!finalOrderId) {
        finalOrderId = `ORD-ADM-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
      }
      finalKoordName = finalKoordName || name;
      finalKoordWa = finalKoordWa || whatsapp || null;
      finalKoordMail = finalKoordMail || email || null;
      finalKoordKlub = finalKoordKlub || kontingen || null;
      finalKoordProv = finalKoordProv || provinsi || null;
      finalKoordKabKota = finalKoordKabKota || kabupatenKota || null;
    }

    // Generate Unique ID Atlet: P-XXXXXX
    const uniqueId = `P-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

    // Simpan peserta baru
    const [newParticipant] = await db
      .insert(participants)
      .values({
        uniqueId,
        eventId: event.id,
        orderId: finalOrderId,
        name: name.trim(),
        gender: gender || "L",
        birthDate: birthDate ? (parseDateToISO(birthDate) || null) : null,
        nisn: nisn ? nisn.trim() : null,
        noKta: noKta ? noKta.trim() : null,
        whatsapp: whatsapp || null,
        email: email || null,
        kontingen: kontingen || finalKoordKlub || null,
        asalSekolah: asalSekolah || null,
        provinsi: provinsi || finalKoordProv || null,
        kabupatenKota: kabupatenKota || finalKoordKabKota || null,
        koordinatorName: finalKoordName,
        koordinatorWhatsapp: finalKoordWa,
        koordinatorEmail: finalKoordMail,
        koordinatorKlub: finalKoordKlub,
        koordinatorProvinsi: finalKoordProv,
        koordinatorKabupatenKota: finalKoordKabKota,
        registrationType: regType,
        totalPrice: 0,
        evaluationTag: evaluationTag ? evaluationTag.trim() : null,
      })
      .returning();

    if (!newParticipant) {
      return c.json({ success: false, message: "Gagal membuat data peserta." }, 500);
    }

    // Daftarkan kategori
    const rawCategories: any[] = body.categories || [];
    const catList: string[] = Array.isArray(categoryIds) ? categoryIds : (categoryIds ? [categoryIds] : []);
    const freePassIds: string[] = Array.isArray(body.freePassCategoryIds) ? body.freePassCategoryIds : [];

    const normalizedCats: { categoryId: string; isFreePass: boolean }[] = [];
    if (rawCategories.length > 0) {
      for (const item of rawCategories) {
        if (typeof item === "string") {
          normalizedCats.push({ categoryId: item, isFreePass: freePassIds.includes(item) });
        } else if (item && item.categoryId) {
          normalizedCats.push({
            categoryId: item.categoryId,
            isFreePass: Boolean(item.isFreePass) || freePassIds.includes(item.categoryId),
          });
        }
      }
    } else {
      for (const catId of catList) {
        if (!catId) continue;
        normalizedCats.push({ categoryId: catId, isFreePass: freePassIds.includes(catId) });
      }
    }

    const categoriesToPack = new Set<string>();

    for (const item of normalizedCats) {
      const catObj = await db.query.eventCategories.findFirst({
        where: and(
          eq(eventCategories.eventId, event.id),
          or(eq(eventCategories.id, item.categoryId), eq(eventCategories.slug, item.categoryId))
        ),
      });
      if (catObj) {
        const isLunas = item.isFreePass || (paymentStatus || "LUNAS") === "LUNAS";
        let assignedSeq: number | null = null;
        let verifiedAt: Date | null = null;
        if (isLunas) {
          assignedSeq = await getNextPaymentSeq();
          verifiedAt = new Date();
        }

        await db.insert(participantCategories).values({
          participantId: newParticipant.id,
          categoryId: catObj.id,
          isFreePass: item.isFreePass,
          paymentStatus: item.isFreePass ? "LUNAS" : (paymentStatus || "LUNAS"),
          paymentSeq: assignedSeq,
          paymentVerifiedAt: verifiedAt,
          hadir: false,
        });

        if (isLunas && !catObj.isOfficial) {
          categoriesToPack.add(catObj.id);
        }
      }
    }

    // Auto-pack G-BT untuk semua kategori yang didaftarkan berstatus LUNAS
    for (const catId of Array.from(categoriesToPack)) {
      await autoPackCategoryGBT(catId);
    }

    // Audit Trail
    const user = c.get("user") as any;
    const userName = user?.name || "Admin";
    const userId = user?.userId && isUUID(user.userId) ? user.userId : null;
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;

    await db.insert(activityLogs).values({
      action: "create_manual_participant",
      userId,
      userName,
      ipAddress,
      detail: {
        eventId: event.id,
        eventSlug: event.slug,
        eventName: event.name,
        participantId: newParticipant.id,
        uniqueId: newParticipant.uniqueId,
        name: newParticipant.name,
        orderId: newParticipant.orderId,
        categoryIds: catList,
      },
    });

    return c.json({
      success: true,
      message: `Peserta ${newParticipant.name} (${newParticipant.uniqueId}) berhasil ditambahkan ke ${finalOrderId}`,
      participant: newParticipant,
    });
  } catch (error: any) {
    console.error("❌ [Admin Add Participant Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3. PATCH /admin/participants/:id
// Inline & Full Edit Biodata Peserta & Audit Trail
// ==========================================
participantsRouter.patch("/participants/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const {
      name,
      gender,
      birthDate,
      nisn,
      noKta,
      whatsapp,
      email,
      kontingen,
      asalSekolah,
      provinsi,
      kabupatenKota,
      status,
      hadir,
      orderId,
      koordinatorName,
      koordinatorWhatsapp,
      koordinatorEmail,
      koordinatorKlub,
      koordinatorProvinsi,
      koordinatorKabupatenKota,
      updateAllInOrder = false,
      updateAllCategoriesStatus = false,
      evaluationTag,
    } = body;

    const existing = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });

    if (!existing) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    // Penanganan Penggabungan / Pindah Order ID
    let finalOrderId = existing.orderId;
    let newKoordName = koordinatorName !== undefined ? koordinatorName : existing.koordinatorName;
    let newKoordWa = koordinatorWhatsapp !== undefined ? koordinatorWhatsapp : existing.koordinatorWhatsapp;
    let newKoordMail = koordinatorEmail !== undefined ? koordinatorEmail : existing.koordinatorEmail;
    let newKoordKlub = koordinatorKlub !== undefined ? koordinatorKlub : existing.koordinatorKlub;
    let newKoordProv = koordinatorProvinsi !== undefined ? koordinatorProvinsi : existing.koordinatorProvinsi;
    let newKoordKabKota = koordinatorKabupatenKota !== undefined ? koordinatorKabupatenKota : existing.koordinatorKabupatenKota;
    let newRegType = existing.registrationType;

    if (orderId && orderId.trim() !== existing.orderId) {
      finalOrderId = orderId.trim();
      // Cari data koordinator dari Order tujuan
      const targetOrderPart = await db.query.participants.findFirst({
        where: eq(participants.orderId, finalOrderId),
      });
      if (targetOrderPart) {
        newKoordName = targetOrderPart.koordinatorName;
        newKoordWa = targetOrderPart.koordinatorWhatsapp;
        newKoordMail = targetOrderPart.koordinatorEmail;
        newKoordKlub = targetOrderPart.koordinatorKlub;
        newKoordProv = targetOrderPart.koordinatorProvinsi;
        newKoordKabKota = targetOrderPart.koordinatorKabupatenKota;
        newRegType = "Kolektif";
      }
      // Catatan: kontingen, provinsi, kabupatenKota atlet TIDAK ditimpa otomatis, sesuai instruksi user.
    }

    // Update data peserta saat ini
    await db
      .update(participants)
      .set({
        name: name !== undefined ? name : existing.name,
        gender: gender !== undefined ? gender : existing.gender,
        birthDate: birthDate !== undefined ? (birthDate ? (parseDateToISO(birthDate) || null) : null) : existing.birthDate,
        nisn: nisn !== undefined ? (nisn ? nisn.trim() : null) : existing.nisn,
        noKta: noKta !== undefined ? (noKta ? noKta.trim() : null) : existing.noKta,
        whatsapp: whatsapp !== undefined ? whatsapp : existing.whatsapp,
        email: email !== undefined ? email : existing.email,
        kontingen: kontingen !== undefined ? kontingen : existing.kontingen,
        asalSekolah: asalSekolah !== undefined ? asalSekolah : existing.asalSekolah,
        provinsi: provinsi !== undefined ? provinsi : existing.provinsi,
        kabupatenKota: kabupatenKota !== undefined ? kabupatenKota : existing.kabupatenKota,
        evaluationTag: evaluationTag !== undefined ? (evaluationTag ? evaluationTag.trim() : null) : existing.evaluationTag,
        orderId: finalOrderId,
        koordinatorName: newKoordName,
        koordinatorWhatsapp: newKoordWa,
        koordinatorEmail: newKoordMail,
        koordinatorKlub: newKoordKlub,
        koordinatorProvinsi: newKoordProv,
        koordinatorKabupatenKota: newKoordKabKota,
        registrationType: newRegType,
      })
      .where(eq(participants.id, id));

    // Jika admin mencentang "updateAllInOrder", terapkan update koordinator ke SELURUH peserta dalam Order ID ini
    if (updateAllInOrder && existing.orderId) {
      await db
        .update(participants)
        .set({
          koordinatorName: newKoordName,
          koordinatorWhatsapp: newKoordWa,
          koordinatorEmail: newKoordMail,
          koordinatorKlub: newKoordKlub,
          koordinatorProvinsi: newKoordProv,
          koordinatorKabupatenKota: newKoordKabKota,
        })
        .where(eq(participants.orderId, finalOrderId));
    }

    // Update participantCategories paymentStatus HANYA jika updateAllCategoriesStatus === true
    if (status !== undefined && updateAllCategoriesStatus === true) {
      await db
        .update(participantCategories)
        .set({ paymentStatus: status })
        .where(eq(participantCategories.participantId, id));
    }

    if (hadir !== undefined) {
      const hadirData: any = { hadir };
      if (hadir) hadirData.waktuHadir = new Date();
      await db
        .update(participantCategories)
        .set(hadirData)
        .where(eq(participantCategories.participantId, id));
    }

    // Audit Trail
    const user = c.get("user") as any;
    const userName = user?.name || "Admin";
    const userId = user?.userId && isUUID(user.userId) ? user.userId : null;
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;

    await db.insert(activityLogs).values({
      action: "edit_participant",
      userId,
      userName,
      ipAddress,
      detail: {
        participantId: id,
        uniqueId: existing.uniqueId,
        before: { name: existing.name, kontingen: existing.kontingen, orderId: existing.orderId },
        after: { name, kontingen, orderId: finalOrderId, updateAllInOrder },
      },
    });

    return c.json({ success: true, message: "Data peserta berhasil diperbarui" });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B. POST /admin/participants/:id/categories
// Tambah Kategori untuk Peserta
// ==========================================
participantsRouter.post("/participants/:id/categories", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { categoryId, paymentStatus = "LUNAS", isFreePass = false } = body;

    if (!categoryId) {
      return c.json({ success: false, message: "Category ID wajib diisi" }, 400);
    }

    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });
    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.id, categoryId),
    });
    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const existingPCat = await db.query.participantCategories.findFirst({
      where: and(
        eq(participantCategories.participantId, id),
        eq(participantCategories.categoryId, categoryId)
      ),
    });
    if (existingPCat) {
      return c.json({ success: false, message: `Peserta sudah terdaftar di kategori ${category.name}` }, 400);
    }

    const finalStatus = isFreePass ? "LUNAS" : paymentStatus;
    const isLunas = finalStatus === "LUNAS";
    let assignedSeq: number | null = null;
    let verifiedAt: Date | null = null;
    if (isLunas) {
      assignedSeq = await getNextPaymentSeq();
      verifiedAt = new Date();
    } else if (participant.isFreeBypass) {
      // Jika peserta sebelumnya diset Free Bypass tapi ditambahkan kategori belum lunas
      await db
        .update(participants)
        .set({ isFreeBypass: false })
        .where(eq(participants.id, id));
    }

    const [inserted] = await db
      .insert(participantCategories)
      .values({
        participantId: id,
        categoryId: categoryId,
        isFreePass: Boolean(isFreePass),
        paymentStatus: finalStatus,
        paymentSeq: assignedSeq,
        paymentVerifiedAt: verifiedAt,
        gbtKualLabel: "-",
      })
      .returning();

    // Jika bukan official dan status LUNAS, susun ulang G-BT
    if (!category.isOfficial && isLunas) {
      await autoPackCategoryGBT(categoryId);
    }

    return c.json({
      success: true,
      message: `Berhasil menambahkan peserta ke kategori ${category.name}${isFreePass ? " (Free Pass)" : ""}`,
      pCatId: inserted.id,
      participantCategory: inserted,
    });
  } catch (error: any) {
    console.error("❌ [Add Participant Category Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B1. PATCH /admin/participant-categories/:pCatId/status
// Update Status Pembayaran per Kategori Peserta Secara Mandiri
// ==========================================
participantsRouter.patch("/participant-categories/:pCatId/status", async (c) => {
  try {
    const pCatId = c.req.param("pCatId");
    const body = await c.req.json().catch(() => ({}));
    const { paymentStatus } = body;

    if (!pCatId || !isUUID(pCatId)) {
      return c.json({ success: false, message: "ID kategori peserta tidak valid" }, 400);
    }

    if (!paymentStatus) {
      return c.json({ success: false, message: "Status pembayaran wajib diisi" }, 400);
    }

    const pc = await db.query.participantCategories.findFirst({
      where: eq(participantCategories.id, pCatId),
    });
    if (!pc) {
      return c.json({ success: false, message: "Data kategori peserta tidak ditemukan" }, 404);
    }

    const isLunas = paymentStatus.toUpperCase() === "LUNAS";
    let assignedSeq = pc.paymentSeq;
    let verifiedAt = pc.paymentVerifiedAt;
    if (isLunas && !assignedSeq) {
      assignedSeq = await getNextPaymentSeq();
      verifiedAt = new Date();
    }

    await db
      .update(participantCategories)
      .set({
        paymentStatus: paymentStatus.toUpperCase(),
        paymentSeq: isLunas ? assignedSeq : null,
        paymentVerifiedAt: isLunas ? verifiedAt : null,
        // Jika status diubah keluar dari LUNAS, batalkan free pass jika ada
        isFreePass: isLunas ? pc.isFreePass : false,
      })
      .where(eq(participantCategories.id, pCatId));

    if (isLunas) {
      await autoPackCategoryGBT(pc.categoryId);
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_category_status",
      userName: "Admin",
      detail: {
        pCatId,
        participantId: pc.participantId,
        categoryId: pc.categoryId,
        before: pc.paymentStatus,
        after: paymentStatus.toUpperCase(),
      },
    });

    return c.json({
      success: true,
      message: `Status kategori berhasil diubah menjadi ${paymentStatus.toUpperCase()}`,
      paymentStatus: paymentStatus.toUpperCase(),
    });
  } catch (error: any) {
    console.error("❌ [Update Category Status Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B2. PATCH /admin/participant-categories/:pCatId/free-pass
// Toggle Free Pass per Kategori Peserta
// ==========================================
participantsRouter.patch("/participant-categories/:pCatId/free-pass", async (c) => {
  try {
    const pCatId = c.req.param("pCatId");
    const body = await c.req.json().catch(() => ({}));
    const isFree = body.isFreePass !== undefined ? Boolean(body.isFreePass) : (body.isFree !== undefined ? Boolean(body.isFree) : true);

    if (!pCatId || !isUUID(pCatId)) {
      return c.json({ success: false, message: "ID kategori peserta tidak valid" }, 400);
    }

    const pc = await db.query.participantCategories.findFirst({
      where: eq(participantCategories.id, pCatId),
    });
    if (!pc) {
      return c.json({ success: false, message: "Data kategori peserta tidak ditemukan" }, 404);
    }

    let assignedSeq = pc.paymentSeq;
    let verifiedAt = pc.paymentVerifiedAt;
    if (isFree && !assignedSeq) {
      assignedSeq = await getNextPaymentSeq();
      verifiedAt = new Date();
    }

    await db
      .update(participantCategories)
      .set({
        isFreePass: isFree,
        paymentStatus: isFree ? "LUNAS" : (body.paymentStatus || pc.paymentStatus || "PENDING"),
        paymentSeq: isFree ? assignedSeq : pc.paymentSeq,
        paymentVerifiedAt: isFree ? verifiedAt : pc.paymentVerifiedAt,
      })
      .where(eq(participantCategories.id, pCatId));

    if (isFree) {
      await autoPackCategoryGBT(pc.categoryId);
    }

    // Audit Trail
    const user = c.get("user") as any;
    const userName = user?.name || "Admin";
    const userId = user?.userId && isUUID(user.userId) ? user.userId : null;
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;

    await db.insert(activityLogs).values({
      action: "toggle_category_free_pass",
      userId,
      userName,
      ipAddress,
      detail: {
        pCatId,
        participantId: pc.participantId,
        categoryId: pc.categoryId,
        isFreePass: Boolean(isFree),
      },
    });

    return c.json({
      success: true,
      message: isFree
        ? "Berhasil mengaktifkan Free Pass pada kategori!"
        : "Free Pass kategori telah dibatalkan.",
      isFreePass: Boolean(isFree),
    });
  } catch (error: any) {
    console.error("❌ [Toggle Free Pass Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B3. POST /admin/participants/:id/payment-proof
// Unggah atau Ganti Bukti Pembayaran dari Admin
// ==========================================
participantsRouter.post("/participants/:id/payment-proof", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { fileBase64, mimeType = "image/jpeg", fileName } = body;

    if (!fileBase64) {
      return c.json({ success: false, message: "File bukti pembayaran wajib diisi" }, 400);
    }

    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });
    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    const { saveBase64File } = await import("../lib/storage");
    const saved = await saveBase64File(
      "bukti",
      fileName || `Bukti_Admin_${participant.orderId}_${Date.now()}.jpg`,
      fileBase64,
      mimeType
    );
    const fullUrl = `https://api.sangsakala.com${saved.relativeUrl}`;

    // Update buktiUrl untuk semua participantCategories dalam order ini
    const orderParts = await db.query.participants.findMany({
      where: eq(participants.orderId, participant.orderId),
    });

    for (const part of orderParts) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });
      for (const pc of pCats) {
        await db
          .update(participantCategories)
          .set({
            buktiUrl: fullUrl,
            paymentStatus: pc.paymentStatus === "LUNAS" ? "LUNAS" : "MENUNGGU_VALIDASI",
          })
          .where(eq(participantCategories.id, pc.id));
      }
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "upload_admin_payment_proof",
      userName: "Admin",
      detail: {
        participantId: id,
        orderId: participant.orderId,
        buktiUrl: fullUrl,
      },
    });

    return c.json({
      success: true,
      message: "Bukti pembayaran berhasil diunggah & disimpan!",
      buktiUrl: fullUrl,
    });
  } catch (error: any) {
    console.error("❌ [Admin Upload Bukti Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3C. DELETE /admin/participants/:id/categories/:categoryId
// Hapus Kategori dari Peserta
// ==========================================
participantsRouter.delete("/participants/:id/categories/:categoryId", async (c) => {
  try {
    const id = c.req.param("id");
    const categoryId = c.req.param("categoryId");

    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.id, categoryId),
    });

    const deleted = await db
      .delete(participantCategories)
      .where(
        and(
          eq(participantCategories.participantId, id),
          eq(participantCategories.categoryId, categoryId)
        )
      )
      .returning();

    if (deleted.length === 0) {
      return c.json({ success: false, message: "Relasi kategori peserta tidak ditemukan" }, 404);
    }

    // Susun ulang slot kategori yang ditinggalkan jika bukan official
    if (category && !category.isOfficial) {
      await autoPackCategoryGBT(categoryId);
    }

    return c.json({
      success: true,
      message: `Berhasil menghapus kategori ${category?.name || ""} dari peserta`,
    });
  } catch (error: any) {
    console.error("❌ [Delete Participant Category Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3D. DELETE /admin/participants/:id
// Hapus Peserta Secara Permanen Beserta Relasi & Auto-Repack G-BT
// ==========================================
participantsRouter.delete("/participants/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user") as any;

    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });

    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    // Ambil daftar kategori yang diikuti untuk auto-repack G-BT setelah dihapus
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.participantId, id),
    });

    const categoryIds = pCats.map((pc) => pc.categoryId);

    // Hapus relasi participantCategories secara eksplisit
    await db
      .delete(participantCategories)
      .where(eq(participantCategories.participantId, id));

    // Hapus scoreQueue jika ada
    await db
      .delete(scoreQueue)
      .where(eq(scoreQueue.participantId, id));

    // Hapus scoreRecords jika ada
    await db
      .delete(scoreRecords)
      .where(eq(scoreRecords.participantId, id));

    // Hapus dari participants
    await db
      .delete(participants)
      .where(eq(participants.id, id));

    // Auto-pack G-BT kembali untuk kategori-kategori yang ditinggalkan agar susunan slot rapi
    for (const catId of categoryIds) {
      const category = await db.query.eventCategories.findFirst({
        where: eq(eventCategories.id, catId),
      });
      if (category && !category.isOfficial) {
        await autoPackCategoryGBT(catId).catch((e) =>
          console.warn("⚠️ [Repack GBT Error after delete participant]:", e)
        );
      }
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "delete_participant",
      userName: user?.name || "Admin",
      detail: {
        participantId: id,
        uniqueId: participant.uniqueId,
        name: participant.name,
        kontingen: participant.kontingen,
        orderId: participant.orderId,
      },
    });

    return c.json({
      success: true,
      message: `Peserta ${participant.name} (${participant.uniqueId}) berhasil dihapus.`,
    });
  } catch (error: any) {
    console.error("❌ [Delete Participant Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
