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
import { eq, and, desc, asc, sql, ilike, or, count } from "drizzle-orm";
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
  EVENT_SLUG,
} from "./_helpers";

export const gbtEliminasiRouter = new Hono();

// 21C. GET /admin/gbt/eliminasi/preview/:categoryId - Simulasi G-BT Eliminasi & Smart Anti-Collision Engine
gbtEliminasiRouter.get("/gbt/eliminasi/preview/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const kuota = Number(c.req.query("kuota") ?? category.kuotaEliminasi ?? 32);
    const gelombang = Number(c.req.query("gelombang") ?? category.gelombangEliminasi ?? 1);
    const startBantalan = Number(c.req.query("startBantalan") ?? category.startBantalanEliminasi ?? 1);
    const maxBantalan = Number(c.req.query("maxBantalan") ?? category.maxBantalanEliminasi ?? 50);

    // 1. Pengecekan Direct Eliminasi (Tanpa Babak Eliminasi)
    const isDirect = Boolean(category.isEliminasiDirect) || kuota === 0;

    if (isDirect) {
      return c.json({
        success: true,
        isNoEliminasi: true,
        message: `Kategori ${category.name} tidak memainkan babak Eliminasi (Direct). Juara atau kelolosan ditentukan dari Kualifikasi.`,
        category: {
          id: category.id,
          name: category.name,
          slug: category.slug,
          kuotaEliminasi: 0,
          gelombangEliminasi: gelombang,
          startBantalanEliminasi: startBantalan,
          maxBantalanEliminasi: category.maxBantalanEliminasi ?? maxBantalan ?? 8,
          isEliminasiDirect: true,
          isEliminasiLocked: true,
        },
        slots: [],
        collisions: {
          hasAthleteCollision: false,
          hasButtCollision: false,
          athleteCollisions: [],
          buttCollisions: [],
          canPublish: false,
        },
      });
    }

    // 2. Ambil ranking Kualifikasi teratas sesuai kuota lolos
    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: kuota,
    });

    const allParts = await db.query.participants.findMany();
    const partMap = new Map(allParts.map((p) => [p.id, p]));

    const allPCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
    });
    const pCatMap = new Map(allPCats.map((pc) => [pc.participantId, pc]));

    let qualifiedList: any[] = [];

    if (kualRankings.length > 0) {
      qualifiedList = kualRankings.map((rk) => {
        const p = partMap.get(rk.participantId);
        const pc = pCatMap.get(rk.participantId);
        return {
          pCatId: pc?.id || "",
          participantId: rk.participantId,
          uniqueId: p?.uniqueId || "-",
          name: p?.name || "-",
          kontingen: p?.kontingen || "-",
          rank: rk.rank,
          totalSkor: rk.totalSkor,
          needsShootoff: rk.needsShootoff,
          existingGbtLabel: pc?.gbtElimLabel || "",
        };
      });
    } else {
      // Jika belum ada skor kualifikasi (mode simulasi/persiapan), ambil peserta lunas teratas
      const paidParts = allPCats.filter((pc) => pc.paymentStatus === "LUNAS").slice(0, kuota);
      qualifiedList = paidParts.map((pc, idx) => {
        const p = partMap.get(pc.participantId);
        return {
          pCatId: pc.id,
          participantId: pc.participantId,
          uniqueId: p?.uniqueId || "-",
          name: p?.name || "-",
          kontingen: p?.kontingen || "-",
          rank: idx + 1,
          totalSkor: 0,
          needsShootoff: false,
          existingGbtLabel: pc.gbtElimLabel || "",
        };
      });
    }

    // 3. Susun Formasi 2 Face Target per Bantalan (Target A & B)
    const slots = qualifiedList.map((item, idx) => {
      const buttOffset = Math.floor(idx / 2);
      const buttNumber = startBantalan + buttOffset;
      const targetFace = idx % 2 === 0 ? "A" : "B";
      const label = `${gelombang}-${buttNumber}${targetFace}`;

      return {
        ...item,
        gelombang,
        bantalan: buttNumber,
        target: targetFace,
        label,
      };
    });

    const activeButtsCount = Math.ceil(slots.length / 2);
    const minButt = slots.length > 0 ? startBantalan : 0;
    const maxButt = slots.length > 0 ? startBantalan + activeButtsCount - 1 : 0;

    // 4. SMART ANTI-COLLISION ENGINE
    const isExcludedCategory = (cat: any) =>
      Boolean(cat.isOfficial) ||
      cat.slug === "official" ||
      cat.slug === "demo-template" ||
      cat.name?.toLowerCase().includes("official") ||
      cat.name?.toLowerCase().includes("simulasi") ||
      Boolean(cat.isEliminasiDirect) ||
      (cat.kuotaEliminasi !== null && cat.kuotaEliminasi === 0);

    const otherCategories = await db.query.eventCategories.findMany({
      where: and(
        eq(eventCategories.eventId, category.eventId),
        sql`${eventCategories.id} != ${category.id}`
      ),
    });

    // 🚀 Ambil data riil jumlah atlet per kategori untuk akurasi bentrok fisik di denah lapangan
    const partCatCounts = await db
      .select({
        categoryId: participantCategories.categoryId,
        total: sql<number>`count(*)`,
        lunas: sql<number>`count(*) filter (where ${participantCategories.paymentStatus} = 'LUNAS')`,
        passedElim: sql<number>`count(*) filter (where ${participantCategories.isPassEliminasi} = true)`,
      })
      .from(participantCategories)
      .groupBy(participantCategories.categoryId);

    const pCatCountMap = new Map(
      partCatCounts.map((r) => [
        r.categoryId,
        {
          total: Number(r.total || 0),
          lunas: Number(r.lunas || 0),
          passedElim: Number(r.passedElim || 0),
        },
      ])
    );

    const rankCounts = await db
      .select({
        categoryId: rankings.categoryId,
        total: sql<number>`count(*)`,
      })
      .from(rankings)
      .where(and(eq(rankings.tahap, "KUALIFIKASI"), eq(rankings.eventId, category.eventId)))
      .groupBy(rankings.categoryId);

    const rankCountMap = new Map(
      rankCounts.map((r) => [r.categoryId, Number(r.total || 0)])
    );

    const getRealCategoryAthletes = (cat: any, requestedQuota: number): number => {
      const pcInfo = pCatCountMap.get(cat.id) || { total: 0, lunas: 0, passedElim: 0 };
      const kualCount = rankCountMap.get(cat.id) || 0;

      // 1. Prioritaskan jika sudah ada penetapan lolos eliminasi di DB
      if (pcInfo.passedElim > 0) {
        return Math.min(pcInfo.passedElim, requestedQuota);
      }
      // 2. Data ranking kualifikasi riil
      if (kualCount > 0) {
        return Math.min(kualCount, requestedQuota);
      }
      // 3. Peserta lunas
      if (pcInfo.lunas > 0) {
        return Math.min(pcInfo.lunas, requestedQuota);
      }
      // 4. Total pendaftar
      return Math.min(pcInfo.total, requestedQuota);
    };

    const waveCategories: Array<{
      id: string;
      name: string;
      categoryName: string;
      stage: "ELIMINASI" | "ADUAN" | "KUALIFIKASI";
      slug: string;
      startBantalan: number;
      endBantalan: number;
      buttsCount: number;
      color?: string;
    }> = [];

    for (const oc of otherCategories) {
      if (isExcludedCategory(oc)) continue;

      // 1. Kategori lain yang bertanding di gelombang ini pada babak ELIMINASI
      if ((oc.gelombangEliminasi || 1) === gelombang) {
        const start = oc.startBantalanEliminasi || 1;
        const elimQuota = Number(oc.kuotaEliminasi) || 32;
        const realAthletes = getRealCategoryAthletes(oc, elimQuota);
        const count = realAthletes > 0 ? Math.ceil(realAthletes / (Number(oc.targetPerBantalanEliminasi) || 2)) : 0;

        if (count > 0) {
          const end = start + count - 1;
          waveCategories.push({
            id: oc.id,
            name: `${oc.name} (Eliminasi)`,
            categoryName: oc.name,
            stage: "ELIMINASI",
            slug: oc.slug,
            startBantalan: start,
            endBantalan: end,
            buttsCount: count,
            color: oc.slug?.includes("pi") || oc.name.toLowerCase().includes("putri")
              ? "bg-pink-600 text-white border-pink-700"
              : "bg-sky-600 text-white border-sky-700",
          });
        }
      }

      // 2. Kategori lain yang bertanding di gelombang ini pada babak ADUAN
      if (oc.gelombangAduan === gelombang) {
        const start = oc.startBantalanAduan || 1;
        const aduanQuota = Number(oc.quotaAduan) || 16;
        const realAthletes = getRealCategoryAthletes(oc, aduanQuota);
        const count = realAthletes > 0 ? Math.ceil(realAthletes / (Number(oc.targetPerBantalanAduan) || 2)) : 0;

        if (count > 0) {
          const end = start + count - 1;
          waveCategories.push({
            id: oc.id,
            name: `${oc.name} (Aduan)`,
            categoryName: oc.name,
            stage: "ADUAN",
            slug: oc.slug,
            startBantalan: start,
            endBantalan: end,
            buttsCount: count,
            color: oc.slug?.includes("pi") || oc.name?.toLowerCase().includes("putri")
              ? "bg-pink-600 text-white border-pink-700"
              : "bg-sky-600 text-white border-sky-700",
          });
        }
      }
    }

    const buttCollisions: any[] = [];
    const athleteCollisions: any[] = [];

    // 4A. Pengecekan Bentrok Bantalan Fisik terhadap data denah riil
    for (const wc of waveCategories) {
      if (minButt <= wc.endBantalan && maxButt >= wc.startBantalan && activeButtsCount > 0) {
        const overlapStart = Math.max(minButt, wc.startBantalan);
        const overlapEnd = Math.min(maxButt, wc.endBantalan);
        buttCollisions.push({
          categoryA: category.name,
          categoryB: wc.name,
          gelombang,
          overlapRange: `${overlapStart} - ${overlapEnd}`,
          message: `Bantalan ${overlapStart}-${overlapEnd} di Gelombang ${gelombang} terpakai ganda oleh "${category.name}" dan "${wc.name}".`,
        });
      }
    }

    // 4B. Pengecekan Bentrok Atlet Ganda (Cross-Category Double Booking)
    // Ambil peserta yang lolos kualifikasi/kuota eliminasi di kategori lain pada gelombang yang sama
    const otherCatsSameWave = otherCategories.filter(
      (oc) => (oc.gelombangEliminasi || 1) === gelombang && !isExcludedCategory(oc)
    );
    for (const oc of otherCatsSameWave) {
      const ocRankings = await db.query.rankings.findMany({
        where: and(eq(rankings.categoryId, oc.id), eq(rankings.tahap, "KUALIFIKASI")),
        orderBy: [asc(rankings.rank)],
        limit: oc.kuotaEliminasi || 32,
      });

      let ocQualifiedPartIds = new Set<string>();
      if (ocRankings.length > 0) {
        ocQualifiedPartIds = new Set(ocRankings.map((r) => r.participantId));
      } else {
        const ocPCats = await db.query.participantCategories.findMany({
          where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.paymentStatus, "LUNAS")),
          limit: oc.kuotaEliminasi || 32,
        });
        ocQualifiedPartIds = new Set(ocPCats.map((pc) => pc.participantId));
      }

      for (const slot of slots) {
        if (ocQualifiedPartIds.has(slot.participantId)) {
          athleteCollisions.push({
            participantId: slot.participantId,
            name: slot.name,
            athleteName: slot.name,
            uniqueId: slot.uniqueId,
            kontingen: slot.kontingen,
            categoryA: category.name,
            categoryB: oc.name,
            otherCategoryName: oc.name,
            gelombang,
            reason: `Bentrok dengan kategori ${oc.name}`,
            message: `Atlet "${slot.name}" (${slot.kontingen}) bertanding di "${category.name}" dan "${oc.name}" pada Gelombang ${gelombang}. Atlet tidak dapat bertanding di dua bantalan serentak.`,
          });
        }
      }
    }

    const hasAthleteCollision = athleteCollisions.length > 0;
    const hasButtCollision = buttCollisions.length > 0;
    const canPublish = !hasAthleteCollision && !hasButtCollision && slots.length > 0;

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        kuotaEliminasi: kuota,
        gelombangEliminasi: gelombang,
        startBantalanEliminasi: startBantalan,
        maxBantalanEliminasi: category.maxBantalanEliminasi ?? maxBantalan ?? 8,
        isEliminasiDirect: Boolean(category.isEliminasiDirect),
        isEliminasiLocked: category.isEliminasiLocked,
      },
      slots,
      minButt,
      maxButt,
      activeButtsCount,
      waveCategories,
      collisions: {
        hasAthleteCollision,
        hasButtCollision,
        athleteCollisions,
        buttCollisions,
        canPublish,
      },
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21C2. POST /admin/gbt/eliminasi/draft - Simpan Konfigurasi Draft Eliminasi (Tanpa Rilis / Tetap Draft)
gbtEliminasiRouter.post("/gbt/eliminasi/draft", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, kuota = 32, gelombang = 1, startBantalan = 1 } = body;

    if (!categoryId) {
      return c.json({ success: false, message: "Parameter categoryId dibutuhkan" }, 400);
    }

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // 1. Update konfigurasi kategori (Tetap terkunci / Draft)
    await db
      .update(eventCategories)
      .set({
        kuotaEliminasi: Number(kuota),
        quotaEliminasi: Number(kuota),
        gelombangEliminasi: Number(gelombang),
        startBantalanEliminasi: Number(startBantalan),
      })
      .where(eq(eventCategories.id, category.id));

    // 2. Simpan alokasi slot peserta di DB (tetap DRAFT / gembok terkunci)
    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: Number(kuota),
    });

    const allPCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
        asc(participantCategories.createdAt),
      ],
    });
    const pCatMap = new Map(allPCats.map((pc) => [pc.participantId, pc]));

    let targetParticipants: { participantId: string; pCatId: string }[] = [];
    if (kualRankings.length > 0) {
      targetParticipants = kualRankings.map((rk) => ({
        participantId: rk.participantId,
        pCatId: pCatMap.get(rk.participantId)?.id || "",
      }));
    } else {
      const paidParts = allPCats.filter((pc) => pc.paymentStatus === "LUNAS").slice(0, Number(kuota));
      targetParticipants = paidParts.map((pc) => ({
        participantId: pc.participantId,
        pCatId: pc.id,
      }));
    }

    // Reset status eliminasi peserta di kategori ini
    for (const pc of allPCats) {
      await db
        .update(participantCategories)
        .set({ isPassEliminasi: false })
        .where(eq(participantCategories.id, pc.id));
    }

    // Tetapkan G-BT Eliminasi untuk peserta
    for (let i = 0; i < targetParticipants.length; i++) {
      const item = targetParticipants[i];
      if (!item.pCatId) continue;

      const buttNum = Number(startBantalan) + Math.floor(i / 2);
      const face = i % 2 === 0 ? "A" : "B";
      const label = `${gelombang}-${buttNum}${face}`;

      await db
        .update(participantCategories)
        .set({
          isPassEliminasi: true,
          gelombangElim: Number(gelombang),
          bantalanElim: buttNum,
          targetElim: face,
          gbtElimLabel: label,
        })
        .where(eq(participantCategories.id, item.pCatId));
    }

    return c.json({
      success: true,
      message: `Draft alokasi Eliminasi untuk "${category.name}" (${targetParticipants.length} peserta) berhasil disimpan! (Status: DRAFT)`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21D. POST /admin/gbt/eliminasi/publish - Rilis Resmi G-BT Eliminasi (Buka Gembok)
gbtEliminasiRouter.post("/gbt/eliminasi/publish", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, kuota = 32, gelombang = 1, startBantalan = 1, force = false } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    if (Boolean(category.isEliminasiDirect) || kuota === 0) {
      return c.json({ success: false, message: "Kategori berstatus Direct (tidak memiliki babak eliminasi)" }, 400);
    }

    // Ambil ranking Kualifikasi teratas
    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: Number(kuota),
    });

    const allPCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
    });
    const pCatMap = new Map(allPCats.map((pc) => [pc.participantId, pc]));

    let targetParticipants: { participantId: string; pCatId: string }[] = [];

    if (kualRankings.length > 0) {
      targetParticipants = kualRankings.map((rk) => ({
        participantId: rk.participantId,
        pCatId: pCatMap.get(rk.participantId)?.id || "",
      }));
    } else {
      const paidParts = allPCats.filter((pc) => pc.paymentStatus === "LUNAS").slice(0, Number(kuota));
      targetParticipants = paidParts.map((pc) => ({
        participantId: pc.participantId,
        pCatId: pc.id,
      }));
    }

    // Pengecekan Bentrok Atlet jika tidak dipaksa (force: false)
    if (!force) {
      const isExcludedCategory = (cat: any) =>
        Boolean(cat.isOfficial) ||
        cat.slug === "official" ||
        cat.slug === "demo-template" ||
        cat.name?.toLowerCase().includes("official") ||
        Boolean(cat.isEliminasiDirect);

      const allOtherCats = await db.query.eventCategories.findMany({
        where: and(
          eq(eventCategories.eventId, category.eventId),
          sql`${eventCategories.id} != ${category.id}`,
          eq(eventCategories.gelombangEliminasi, Number(gelombang))
        ),
      });

      const otherCategories = allOtherCats.filter((oc) => !isExcludedCategory(oc));

      for (const oc of otherCategories) {
        const ocPCats = await db.query.participantCategories.findMany({
          where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.isPassEliminasi, true)),
        });
        const ocPartIds = new Set(ocPCats.map((pc) => pc.participantId));

        for (const tp of targetParticipants) {
          if (ocPartIds.has(tp.participantId)) {
            const p = await db.query.participants.findFirst({ where: eq(participants.id, tp.participantId) });
            return c.json({
              success: false,
              message: `BENTROK ATLET GANDA! Atlet "${p?.name || tp.participantId}" juga lolos di kategori "${oc.name}" pada Gelombang ${gelombang}. Atlet tidak bisa menembak di dua bantalan serentak! Pisahkan salah satu kategori ke gelombang lain.`,
            }, 400);
          }
        }
      }
    }

    // Update konfigurasi kategori
    await db
      .update(eventCategories)
      .set({
        kuotaEliminasi: Number(kuota),
        quotaEliminasi: Number(kuota),
        gelombangEliminasi: Number(gelombang),
        startBantalanEliminasi: Number(startBantalan),
        isEliminasiLocked: false, // BUKA GEMBOK
        showEliminasi: true,
      })
      .where(eq(eventCategories.id, category.id));

    // Reset status eliminasi seluruh peserta di kategori ini terlebih dahulu
    for (const pc of allPCats) {
      await db
        .update(participantCategories)
        .set({ isPassEliminasi: false })
        .where(eq(participantCategories.id, pc.id));
    }

    // Tetapkan G-BT Eliminasi untuk peserta yang lolos (2 target per bantalan: A & B)
    for (let i = 0; i < targetParticipants.length; i++) {
      const item = targetParticipants[i];
      if (!item.pCatId) continue;

      const buttNum = Number(startBantalan) + Math.floor(i / 2);
      const face = i % 2 === 0 ? "A" : "B";
      const label = `${gelombang}-${buttNum}${face}`;

      await db
        .update(participantCategories)
        .set({
          isPassEliminasi: true,
          gelombangElim: Number(gelombang),
          bantalanElim: buttNum,
          targetElim: face,
          gbtElimLabel: label,
        })
        .where(eq(participantCategories.id, item.pCatId));
    }

    // Audit Log
    await db.insert(activityLogs).values({
      action: "publish_gbt_eliminasi",
      userName: "Admin",
      detail: {
        categoryId: category.id,
        categoryName: category.name,
        kuota,
        gelombang,
        startBantalan,
        totalQualified: targetParticipants.length,
      },
    });

    notifyViewerRealtime(category.slug);

    return c.json({
      success: true,
      message: `Formasi G-BT Eliminasi kategori "${category.name}" berhasil dibuka dan dirilis resmi! (${targetParticipants.length} atlet lolos).`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21E. POST /admin/gbt/eliminasi/lock - Kunci Kembali G-BT Eliminasi (Status: DRAFT)
gbtEliminasiRouter.post("/gbt/eliminasi/lock", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    await db
      .update(eventCategories)
      .set({
        isEliminasiLocked: true,
        showEliminasi: false,
      })
      .where(eq(eventCategories.id, category.id));

    notifyViewerRealtime(category.slug);

    return c.json({
      success: true,
      message: `Tahapan Eliminasi kategori "${category.name}" berhasil dikunci kembali (Status: DRAFT). Data di halaman penampil skor publik disembunyikan.`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});
