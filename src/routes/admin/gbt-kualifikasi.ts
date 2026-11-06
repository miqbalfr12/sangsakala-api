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
import { syncCategoryAduanMatches } from "./gbt-aduan";
import {
  isUUID,
  notifyViewerRealtime,
  notifySocketLiveScore,
  normalizeProvince,
  cleanString,
  parseDateToISO,
  normalizeCategorySlug,
  EVENT_SLUG,
  triggerWebRevalidation,
} from "./_helpers";

export const gbtKualifikasiRouter = new Hono();

// ==========================================
// 4. GET /admin/gbt/:categoryId
// Grid Visual Bantalan & Slot Target
// ==========================================
gbtKualifikasiRouter.get("/gbt/:categoryId", async (c) => {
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

    const isOfficial = Boolean(category.isOfficial) || category.slug === "official" || category.name.toLowerCase().includes("official");

    const tahap = (c.req.query("tahap") || "KUALIFIKASI").toUpperCase();

    let pCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.paymentStatus, "LUNAS"),
        tahap === "ELIMINASI" ? eq(participantCategories.isPassEliminasi, true) : undefined
      ),
      orderBy: tahap === "ELIMINASI"
        ? [asc(participantCategories.gelombangElim), asc(participantCategories.bantalanElim), asc(participantCategories.targetElim)]
        : [asc(participantCategories.gelombangKual), asc(participantCategories.bantalanKual), asc(participantCategories.targetKual)],
    });

    const allParts = await db.query.participants.findMany();
    const partMap = new Map<string, typeof allParts[0]>();
    for (const p of allParts) {
      partMap.set(p.id, p);
    }

    const slots = pCats.map((pc) => {
      const p = partMap.get(pc.participantId);
      
      let gelombang = pc.gelombangKual || 1;
      let bantalan = pc.bantalanKual || 1;
      let target = pc.targetKual || "A";
      let label = pc.gbtKualLabel || (isOfficial ? "OFFICIAL" : "1-1A");
      let isManual = pc.isGbtKualManual || false;

      if (tahap === "ELIMINASI") {
        gelombang = pc.gelombangElim || 1;
        bantalan = pc.bantalanElim || 1;
        target = pc.targetElim || "A";
        label = pc.gbtElimLabel || `${gelombang}-${bantalan}${target}`;
        isManual = pc.isGbtElimManual || false;
      }

      return {
        pCatId: pc.id,
        participantId: pc.participantId,
        uniqueId: p?.uniqueId || "-",
        name: p?.name || "-",
        kontingen: p?.kontingen || "-",
        fotoUrl: p?.fotoUrl || "",
        asalSekolah: p?.asalSekolah || "-",
        provinsi: p?.provinsi || "-",
        kabupatenKota: p?.kabupatenKota || "-",
        gelombang,
        bantalan,
        target,
        label,
        isManual,
        hadir: pc.hadir,
        certificateNumber: pc.certificateNumber || null,
        juaraLabel: pc.juaraLabel || null,
      };
    });

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        startGelombang: category.startGelombang,
        startBantalan: category.startBantalan,
        maxBantalan: category.maxBantalan,
        targetPerBantalan: category.targetPerBantalan,
      },
      slots,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});


// ==========================================
// 4A. GET /admin/category-sheet/:categoryId
// Data Lengkap Peserta per Kategori Format Spreadsheet (Biodata, G-BT, Kualifikasi, Eliminasi, Aduan)
// ==========================================
gbtKualifikasiRouter.get("/category-sheet/:categoryId", async (c) => {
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

    // 1. Ambil pendaftaran kategori
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
        asc(participantCategories.createdAt),
      ],
    });

    // 2. Map data peserta lengkap dan Urutan Pendaftaran Global (No. Urut Master)
    const allParts = await db.query.participants.findMany({
      orderBy: [asc(participants.createdAt)],
    });
    const partMap = new Map<string, typeof allParts[0]>();
    const globalOrderMap = new Map<string, number>();
    allParts.forEach((p, idx) => {
      partMap.set(p.id, p);
      globalOrderMap.set(p.id, idx + 1);
    });

    // 3. Ambil data rankings Kualifikasi & Eliminasi
    const categoryRankings = await db.query.rankings.findMany({
      where: eq(rankings.categoryId, category.id),
    });
    const rankMap = new Map<string, { kual?: typeof categoryRankings[0]; elim?: typeof categoryRankings[0] }>();
    for (const r of categoryRankings) {
      const entry = rankMap.get(r.participantId) || {};
      if (r.tahap?.toUpperCase() === "KUALIFIKASI") entry.kual = r;
      else if (r.tahap?.toUpperCase() === "ELIMINASI") entry.elim = r;
      rankMap.set(r.participantId, entry);
    }

    // Helper roundKey extractor
    function getRoundKey(roundStr: string): "r16" | "r8" | "r4" | "r2" | "final" | "j3" | "other" {
      const s = (roundStr || "").toLowerCase();
      if (s.includes("1/16") || s.includes("32")) return "r16";
      if (s.includes("1/8") || s.includes("16")) return "r8";
      if (s.includes("1/4") || s.includes("quarter") || s.includes("qf") || s.includes("perempat")) return "r4";
      if (s.includes("1/2") || s.includes("semi") || s.includes("sf")) return "r2";
      if (s.includes("juara 3") || s.includes("bronze") || s.includes("j3") || s.includes("ketiga")) return "j3";
      if (s.includes("final") || s.includes("emas") || s.includes("gold")) return "final";
      return "other";
    }

    // 4. Ambil skor per rambahan dari scoreRecords & foto antrean runner
    const allScoreRecords = await db.query.scoreRecords.findMany({
      where: eq(scoreRecords.categoryId, category.id),
      orderBy: [asc(scoreRecords.rambahanNumber)],
    });
    const scoresMap = new Map<
      string,
      {
        kualScores: number[];
        elimScores: number[];
        kualRecords: any[];
        elimRecords: any[];
      }
    >();
    const aduanRecordsMap = new Map<string, any[]>(); // key: `${participantId}-${roundKey}` -> rec[]

    for (const sr of allScoreRecords) {
      const rec = {
        nomor: sr.rambahanNumber,
        arrows: sr.scores || [],
        totalRambahan: sr.total,
        jml5: sr.jml5 || 0,
        jml6: sr.jml6 || 0,
        jmlPlus: sr.jmlPlus || 0,
        photoUrl: sr.photoUrl || null,
        createdAt: sr.createdAt,
      };
      const upperTahap = (sr.tahap || "").toUpperCase();
      if (upperTahap === "KUALIFIKASI") {
        const entry = scoresMap.get(sr.participantId) || {
          kualScores: [],
          elimScores: [],
          kualRecords: [],
          elimRecords: [],
        };
        entry.kualScores[sr.rambahanNumber - 1] = sr.total;
        entry.kualRecords.push(rec);
        scoresMap.set(sr.participantId, entry);
      } else if (upperTahap === "ELIMINASI") {
        const entry = scoresMap.get(sr.participantId) || {
          kualScores: [],
          elimScores: [],
          kualRecords: [],
          elimRecords: [],
        };
        entry.elimScores[sr.rambahanNumber - 1] = sr.total;
        entry.elimRecords.push(rec);
        scoresMap.set(sr.participantId, entry);
      } else if (upperTahap.includes("ADUAN")) {
        const rKey = getRoundKey(sr.tahap);
        if (rKey !== "other") {
          const mapKey = `${sr.participantId}-${rKey}`;
          const list = aduanRecordsMap.get(mapKey) || [];
          list.push(rec);
          aduanRecordsMap.set(mapKey, list);
        }
      }
    }

    const categoryQueues = await db.query.scoreQueue.findMany({
      where: eq(scoreQueue.categoryId, category.id),
      orderBy: [desc(scoreQueue.createdAt)],
    });
    const queuePhotoMap = new Map<string, string>();
    for (const q of categoryQueues) {
      const pUrl = q.localPhotoPath || q.photoUrl;
      if (pUrl && !queuePhotoMap.has(q.participantId)) {
        queuePhotoMap.set(q.participantId, pUrl);
      }
    }

    // 5. Ambil data Aduan (Bagan) & Breakdown tiap babak (1/16, 1/8, 1/4, 1/2, Final/J3)
    // HANYA ambil matches jika babak aduan sudah resmi dibuka (isAduanLocked === false)
    const matches = category.isAduanLocked === false
      ? await db.query.aduanMatches.findMany({
          where: eq(aduanMatches.categoryId, category.id),
          orderBy: [asc(aduanMatches.matchNumber)],
        })
      : [];

    interface ParticipantAduanInfo {
      seed: number | null;
      rounds: {
        r16: string;
        r8: string;
        r4: string;
        r2: string;
        finalJ3: string;
      };
      roundDetails: Record<
        string,
        {
          matchId: string;
          matchNumber: number;
          roundTitle: string;
          roundKey: string;
          slotLabel?: string;
          gelombang?: number;
          bantalan?: number;
          targetFace?: string;
          status: string;
          myScore: number | null;
          oppScore: number | null;
          shootoffScore?: string | null;
          oppShootoffScore?: string | null;
          isWinner: boolean;
          opponent: {
            id: string;
            name: string;
            uniqueId?: string;
            kontingen?: string;
            gbt?: string;
          } | null;
          rambahans: any[];
          oppRambahans: any[];
        }
      >;
      highestRound: string;
      result: string;
    }

    const aduanMap = new Map<string, ParticipantAduanInfo>();
    const pCatMap = new Map(pCats.map((pc) => [pc.participantId, pc]));

    for (const m of matches) {
      const roundKey = getRoundKey(m.round);

      const processParticipant = (pId: string, isA: boolean) => {
        let info = aduanMap.get(pId);
        if (!info) {
          info = {
            seed: null,
            rounds: { r16: "-", r8: "-", r4: "-", r2: "-", finalJ3: "-" },
            roundDetails: {},
            highestRound: m.round,
            result: "-",
          };
          aduanMap.set(pId, info);
        }

        info.highestRound = m.round;

        const myScore = isA ? m.scoreA : m.scoreB;
        const oppScore = isA ? m.scoreB : m.scoreA;
        const isWinner = m.winnerId === pId;
        const oppId = isA ? m.participantBId : m.participantAId;
        const oppP = oppId ? partMap.get(oppId) : null;
        const oppPC = oppId ? pCatMap.get(oppId) : null;

        const myRambahans = aduanRecordsMap.get(`${pId}-${roundKey}`) || [];
        const oppRambahans = oppId ? (aduanRecordsMap.get(`${oppId}-${roundKey}`) || []) : [];

        let statusText = "-";
        if (m.status === "BYE") {
          statusText = "BYE (Menang)";
        } else if (m.status === "DONE" && myScore !== null && oppScore !== null) {
          statusText = `${myScore}-${oppScore} (${isWinner ? "W" : "L"})`;
        } else if (m.status === "DONE") {
          statusText = isWinner ? "Menang" : "Kalah";
        } else if (m.status === "ONGOING") {
          statusText = myScore !== null ? `${myScore} (Tanding)` : "Tanding";
        } else {
          statusText = oppP ? `vs ${oppP.name.split(" ")[0]}` : "Jadwal";
        }

        if (roundKey === "r16") info.rounds.r16 = statusText;
        else if (roundKey === "r8") info.rounds.r8 = statusText;
        else if (roundKey === "r4") info.rounds.r4 = statusText;
        else if (roundKey === "r2") info.rounds.r2 = statusText;
        else if (roundKey === "final") {
          info.rounds.finalJ3 = `Final: ${statusText}`;
          if (m.status === "DONE") {
            info.result = isWinner ? "Juara 1 🥇 (Emas)" : "Juara 2 🥈 (Perak)";
          }
        } else if (roundKey === "j3") {
          info.rounds.finalJ3 = `J3: ${statusText}`;
          if (m.status === "DONE") {
            info.result = isWinner ? "Juara 3 🥉 (Perunggu)" : "Peringkat 4";
          }
        }

        const detailObj = {
          matchId: m.id,
          matchNumber: m.matchNumber,
          roundTitle: m.round,
          roundKey,
          slotLabel: m.slotLabel || undefined,
          gelombang: m.gelombang || undefined,
          bantalan: m.bantalan || undefined,
          targetFace: isA ? m.targetFaceA || "A" : m.targetFaceB || "B",
          status: m.status || "PENDING",
          myScore,
          oppScore,
          shootoffScore: isA ? m.shootoffScoreA : m.shootoffScoreB,
          oppShootoffScore: isA ? m.shootoffScoreB : m.shootoffScoreA,
          isWinner,
          opponent: oppP ? {
            id: oppP.id,
            name: oppP.name,
            uniqueId: oppP.uniqueId || undefined,
            kontingen: oppP.kontingen || undefined,
            gbt: oppPC?.gbtAduanLabel || oppPC?.gbtKualLabel || "-",
          } : null,
          rambahans: myRambahans,
          oppRambahans: oppRambahans,
        };

        info.roundDetails[roundKey] = detailObj;
        if (roundKey === "final" || roundKey === "j3") {
          info.roundDetails["finalJ3"] = detailObj;
        }
      };

      if (m.participantAId) processParticipant(m.participantAId, true);
      if (m.participantBId) processParticipant(m.participantBId, false);
    }

    // 6. Susun baris spreadsheet
    let lunasCount = 0;
    let hadirCount = 0;

    const rows = pCats.map((pc, idx) => {
      const p = partMap.get(pc.participantId);
      if (pc.paymentStatus === "LUNAS") lunasCount++;
      if (pc.hadir) hadirCount++;

      const pRanks = rankMap.get(pc.participantId);
      const pScores = scoresMap.get(pc.participantId);
      const pAduan = aduanMap.get(pc.participantId);

      return {
        no: idx + 1,
        regOrder: globalOrderMap.get(pc.participantId) || (idx + 1),
        registeredAt: pc.createdAt,
        pCatId: pc.id,
        participantId: pc.participantId,
        uniqueId: p?.uniqueId || "-",
        name: p?.name || "-",
        gender: p?.gender || "-",
        birthDate: p?.birthDate || "-",
        age: p?.ageAtEvent || "-",
        kontingen: p?.kontingen || "-",
        sekolah: p?.asalSekolah || "-",
        nisn: p?.nisn || "-",
        noKta: p?.noKta || "-",
        whatsapp: p?.whatsapp || "-",
        email: p?.email || "-",
        provinsi: p?.provinsi || "-",
        kabupatenKota: p?.kabupatenKota || "-",
        gelombang: pc.gelombangKual ?? "-",
        bantalan: pc.bantalanKual ?? "-",
        target: pc.targetKual ?? "-",
        gbt: pc.gbtKualLabel || "-",
        status: pc.paymentStatus || "PENDING",
        hadir: pc.hadir || false,
        certificateNumber: pc.certificateNumber || "-",
        juaraLabel: pc.juaraLabel || "-",
        photoUrl: queuePhotoMap.get(pc.participantId) || null,
        kualifikasi: {
          total: pRanks?.kual?.totalSkor ?? null,
          jmlPlus: pRanks?.kual?.jmlPlus ?? null,
          jml6: pRanks?.kual?.jml6 ?? null,
          jml5: pRanks?.kual?.jml5 ?? null,
          rank: pRanks?.kual?.rank ?? null,
          rambahanTotals: pScores?.kualScores || [],
          rambahans: pScores?.kualRecords || [],
        },
        eliminasi: {
          total: pRanks?.elim?.totalSkor ?? null,
          jmlPlus: pRanks?.elim?.jmlPlus ?? null,
          jml6: pRanks?.elim?.jml6 ?? null,
          jml5: pRanks?.elim?.jml5 ?? null,
          rank: pRanks?.elim?.rank ?? null,
          isPass: pc.isPassEliminasi || false,
          rambahanTotals: pScores?.elimScores || [],
          rambahans: pScores?.elimRecords || [],
        },
        aduan: {
          isPass: category.isAduanLocked === false ? (pc.isPassAduan || false) : false,
          seed: category.isAduanLocked === false ? (pc.seedAduan || null) : null,
          r16: pAduan?.rounds.r16 || "-",
          r8: pAduan?.rounds.r8 || "-",
          r4: pAduan?.rounds.r4 || "-",
          r2: pAduan?.rounds.r2 || "-",
          finalJ3: pAduan?.rounds.finalJ3 || "-",
          highestRound: pAduan?.highestRound || "-",
          result: pAduan?.result || "-",
          roundDetails: pAduan?.roundDetails || {},
        },
      };
    });

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        isOfficial: Boolean(category.isOfficial) || category.slug === "official",
        startGelombang: category.startGelombang,
        startBantalan: category.startBantalan,
        maxBantalan: category.maxBantalan,
        targetPerBantalan: category.targetPerBantalan,
        rambahanKualifikasi: category.rambahanKualifikasi || 5,
        arrowKualifikasi: category.arrowKualifikasi || 9,
        rambahanEliminasi: category.rambahanEliminasi || 2,
        arrowEliminasi: category.arrowEliminasi || 6,
        rambahanAduan: category.rambahanAduan || 2,
        arrowAduan: category.arrowAduan || 6,
        quotaEliminasi: category.quotaEliminasi || 32,
        quotaAduan: category.quotaAduan || 16,
        penilaianAduan: category.penilaianAduan || "Akumulasi Total Skor",
        targetFaceType: category.targetFaceType || "RING_6",
        isEliminasiLocked: category.isEliminasiLocked,
        isAduanLocked: category.isAduanLocked,
      },
      stats: {
        total: rows.length,
        lunas: lunasCount,
        pending: rows.length - lunasCount,
        hadir: hadirCount,
      },
      rows,
    });
  } catch (error: any) {
    console.error("❌ [Category Sheet Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 4B. PATCH /admin/gbt/config/:categoryId
// Konfigurasi Gelombang Awal, Bantalan Awal, Max Bantalan, Target per Bantalan
// ==========================================
const gbtConfigSchema = z.object({
  startGelombang: z.coerce.number().min(1).default(1),
  startBantalan: z.coerce.number().min(1).default(1),
  maxBantalan: z.coerce.number().min(1).default(10),
  targetPerBantalan: z.coerce.number().min(1).max(6).default(3),
  autoRepack: z.boolean().optional().default(false),
});

gbtKualifikasiRouter.patch("/gbt/config/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const body = await c.req.json().catch(() => ({}));
    const parseResult = gbtConfigSchema.safeParse(body);

    if (!parseResult.success) {
      return c.json({ success: false, message: "Validasi gagal", errors: parseResult.error.format() }, 400);
    }

    const { startGelombang, startBantalan, maxBantalan, targetPerBantalan, autoRepack } = parseResult.data;

    const [updatedCat] = await db
      .update(eventCategories)
      .set({
        startGelombang,
        startBantalan,
        maxBantalan,
        targetPerBantalan,
      })
      .where(eq(eventCategories.id, categoryId))
      .returning();

    if (!updatedCat) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    let repackedCount = 0;
    if (autoRepack && !updatedCat.isOfficial) {
      repackedCount = await autoPackCategoryGBT(categoryId);
    }

    return c.json({
      success: true,
      message: `Konfigurasi G-BT untuk ${updatedCat.name} berhasil disimpan.${autoRepack ? ` (${repackedCount} atlet langsung disusun ulang)` : ""}`,
      category: updatedCat,
      repackedCount,
    });
  } catch (error: any) {
    console.error("❌ [GBT Config Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 4C. GET & PATCH /admin/categories/:id/settings
// Pengaturan Format Pertandingan Lengkap 3-Tahap (Kualifikasi, Eliminasi, Aduan)
// ==========================================
gbtKualifikasiRouter.get("/categories/:id/settings", async (c) => {
  try {
    const id = c.req.param("id");
    const category = await db.query.eventCategories.findFirst({
      where: or(eq(eventCategories.id, id), eq(eventCategories.slug, id)),
    });
    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }
    return c.json({ success: true, category });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

gbtKualifikasiRouter.patch("/categories/:id/settings", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));

    const updateData: any = {};
    // Kualifikasi
    if (body.rambahanKualifikasi !== undefined) updateData.rambahanKualifikasi = Number(body.rambahanKualifikasi);
    if (body.arrowKualifikasi !== undefined) updateData.arrowKualifikasi = Number(body.arrowKualifikasi);
    if (body.maxBantalan !== undefined) updateData.maxBantalan = Number(body.maxBantalan);
    if (body.targetPerBantalan !== undefined) updateData.targetPerBantalan = Number(body.targetPerBantalan);
    if (body.startBantalan !== undefined) updateData.startBantalan = Number(body.startBantalan);
    if (body.startGelombang !== undefined) updateData.startGelombang = Number(body.startGelombang);

    // Eliminasi
    if (body.quotaEliminasi !== undefined || body.kuotaEliminasi !== undefined) {
      const q = Number(body.quotaEliminasi ?? body.kuotaEliminasi);
      updateData.quotaEliminasi = q;
      updateData.kuotaEliminasi = q;
    }
    if (body.rambahanEliminasi !== undefined) updateData.rambahanEliminasi = Number(body.rambahanEliminasi);
    if (body.arrowEliminasi !== undefined) updateData.arrowEliminasi = Number(body.arrowEliminasi);
    if (body.maxBantalanEliminasi !== undefined) updateData.maxBantalanEliminasi = Number(body.maxBantalanEliminasi);
    if (body.targetPerBantalanEliminasi !== undefined) updateData.targetPerBantalanEliminasi = Number(body.targetPerBantalanEliminasi);
    if (body.startBantalanEliminasi !== undefined) updateData.startBantalanEliminasi = Number(body.startBantalanEliminasi);
    if (body.gelombangEliminasi !== undefined) updateData.gelombangEliminasi = Number(body.gelombangEliminasi);

    // Aduan
    if (body.quotaAduan !== undefined) updateData.quotaAduan = Number(body.quotaAduan);
    if (body.penilaianAduan !== undefined) updateData.penilaianAduan = String(body.penilaianAduan);
    if (body.rambahanAduan !== undefined) updateData.rambahanAduan = Number(body.rambahanAduan);
    if (body.arrowAduan !== undefined) updateData.arrowAduan = Number(body.arrowAduan);
    if (body.maxBantalanAduan !== undefined) updateData.maxBantalanAduan = Number(body.maxBantalanAduan);
    if (body.targetPerBantalanAduan !== undefined) updateData.targetPerBantalanAduan = Number(body.targetPerBantalanAduan);
    if (body.startBantalanAduan !== undefined) updateData.startBantalanAduan = Number(body.startBantalanAduan);
    if (body.gelombangAduan !== undefined) updateData.gelombangAduan = Number(body.gelombangAduan);

    // Visibilitas & Direct Stage Control
    if (body.showKualifikasi !== undefined) updateData.showKualifikasi = Boolean(body.showKualifikasi);
    if (body.showEliminasi !== undefined) {
      updateData.showEliminasi = Boolean(body.showEliminasi);
      updateData.isEliminasiLocked = !updateData.showEliminasi;
    }
    if (body.showAduan !== undefined) {
      updateData.showAduan = Boolean(body.showAduan);
      updateData.isAduanLocked = !updateData.showAduan;
    }
    if (body.isEliminasiDirect !== undefined) updateData.isEliminasiDirect = Boolean(body.isEliminasiDirect);
    if (body.isAduanDirect !== undefined) updateData.isAduanDirect = Boolean(body.isAduanDirect);

    // Multi-Target Face & Flexible Aduan Configuration
    if (body.targetFaceType !== undefined) {
      updateData.targetFaceType = String(body.targetFaceType);
      if (body.targetFaceType === "RING_5") updateData.innerBullseyeVal = 5;
      else if (body.targetFaceType === "RING_6") updateData.innerBullseyeVal = 6;
      else updateData.innerBullseyeVal = null;
    }
    if (body.rambahanAduanConfig !== undefined) updateData.rambahanAduanConfig = body.rambahanAduanConfig;

    const [updated] = await db
      .update(eventCategories)
      .set(updateData)
      .where(or(eq(eventCategories.id, id), eq(eventCategories.slug, id)))
      .returning();

    if (!updated) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    if (body.autoRepack && !updated.isOfficial) {
      await autoPackCategoryGBT(updated.id);
    }

    // Sinkronkan bagan aduan matches jika kuota atau konfigurasi aduan diubah
    if (
      body.quotaAduan !== undefined ||
      body.startBantalanAduan !== undefined ||
      body.gelombangAduan !== undefined
    ) {
      await syncCategoryAduanMatches(
        updated,
        updated.gelombangAduan || 1,
        updated.startBantalanAduan || 1,
        updated.quotaAduan || 16,
        updated.aduanRoundsConfig as any
      ).catch((err) => console.error("Auto sync aduan matches error:", err));
    }


    // Invalidate API cache & beritahu socket server
    notifyViewerRealtime(updated.slug);
    notifySocketLiveScore(updated.slug);
    // Trigger loopback revalidation ke sangsakala-web agar perubahan format/target face langsung tampil
    triggerWebRevalidation("events");

    return c.json({
      success: true,
      message: `Format pertandingan untuk ${updated.name} berhasil disimpan`,
      category: updated,
    });
  } catch (error: any) {
    console.error("❌ [Category Settings Update Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 5. POST /admin/gbt/override
// Manual Override Posisi Bantalan di Lapangan
// ==========================================
gbtKualifikasiRouter.post("/gbt/override", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { pCatId, gelombang, bantalan, target } = body;

    if (!pCatId || !gelombang || !bantalan || !target) {
      return c.json({ success: false, message: "Parameter tidak lengkap" }, 400);
    }

    const label = `${gelombang}-${bantalan}${target.toUpperCase()}`;

    await db
      .update(participantCategories)
      .set({
        gelombangKual: Number(gelombang),
        bantalanKual: Number(bantalan),
        targetKual: target.toUpperCase(),
        gbtKualLabel: label,
        isGbtKualManual: true,
      })
      .where(eq(participantCategories.id, pCatId));

    // Audit trail
    await db.insert(activityLogs).values({
      action: "gbt_manual_override",
      userName: "Admin",
      detail: { pCatId, label },
    });

    return c.json({ success: true, message: `Bantalan berhasil diubah menjadi ${label}` });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 5B. POST /admin/gbt/override/cancel
// Kembalikan Posisi Atlet ke Mode Otomatis
// ==========================================
gbtKualifikasiRouter.post("/gbt/override/cancel", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { pCatId } = body;

    if (!pCatId) {
      return c.json({ success: false, message: "Parameter pCatId dibutuhkan" }, 400);
    }

    const pCat = await db.query.participantCategories.findFirst({
      where: eq(participantCategories.id, pCatId),
    });

    if (!pCat) {
      return c.json({ success: false, message: "Data peserta tidak ditemukan" }, 404);
    }

    // Set kembali ke mode otomatis
    await db
      .update(participantCategories)
      .set({
        isGbtKualManual: false,
      })
      .where(eq(participantCategories.id, pCatId));

    // Susun ulang secara otomatis agar posisinya terintegrasi padat
    await autoPackCategoryGBT(pCat.categoryId);

    await db.insert(activityLogs).values({
      action: "gbt_cancel_manual_override",
      userName: "Admin",
      detail: { pCatId, categoryId: pCat.categoryId },
    });

    return c.json({
      success: true,
      message: "Manual override berhasil dibatalkan. Atlet telah disusun kembali secara otomatis.",
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 5C. POST /admin/gbt/override/reset-all/:categoryId
// Reset Seluruh Override Manual pada Kategori ke Otomatis
// ==========================================
gbtKualifikasiRouter.post("/gbt/override/reset-all/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");

    await db
      .update(participantCategories)
      .set({
        isGbtKualManual: false,
      })
      .where(eq(participantCategories.categoryId, categoryId));

    const count = await autoPackCategoryGBT(categoryId);

    return c.json({
      success: true,
      message: `Semua override manual berhasil direset. ${count} atlet telah disusun ulang otomatis.`,
      count,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 6. POST /admin/gbt/autopack/:categoryId
// 1-Klik Susun Ulang Slot Padat Tanpa Celah
// ==========================================
gbtKualifikasiRouter.post("/gbt/autopack/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const count = await autoPackCategoryGBT(categoryId);
    return c.json({
      success: true,
      message: `${count} atlet berhasil disusun ulang secara padat tanpa celah.`,
      count,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 7. POST /admin/gbt/release-juara-kualifikasi/:categoryId
// Khusus untuk U9 (Direct dari Kualifikasi)
gbtKualifikasiRouter.post("/gbt/release-juara-kualifikasi/:categoryId", async (c) => {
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

    const ranks = await db.query.rankings.findMany({
      where: and(
        eq(rankings.categoryId, category.id),
        eq(rankings.tahap, "KUALIFIKASI")
      ),
      orderBy: [asc(rankings.rank)],
    });

    if (ranks.length === 0) {
      return c.json({ success: false, message: "Belum ada ranking kualifikasi" }, 400);
    }

        const catName = category.name.toUpperCase();
    let updatedCount = 0;

    const pCatsForLabel = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id)
    });
    const pCatMap = new Map(pCatsForLabel.map(p => [p.participantId, p]));

    for (const r of ranks) {
      let label = "";
      const pc = pCatMap.get(r.participantId);
      
      // Skip memberikan label 'Juara/Peringkat' jika peserta absen atau total skor 0
      if (!pc || !pc.hadir || r.totalSkor === 0) {
        label = `PESERTA ${catName}`;
      } else {
        if (r.rank === 1) label = "JUARA 1 " + catName;
        else if (r.rank === 2) label = "JUARA 2 " + catName;
        else if (r.rank === 3) label = "JUARA 3 " + catName;
        else label = `PERINGKAT ${r.rank} ${catName}`;
      }

      await db.update(participantCategories)
        .set({ juaraLabel: label })
        .where(
          and(
            eq(participantCategories.categoryId, category.id),
            eq(participantCategories.participantId, r.participantId)
          )
        );
      updatedCount++;
    }

    notifyViewerRealtime(category.slug);

    return c.json({
      success: true,
      message: `Berhasil menetapkan label juara Kualifikasi untuk ${updatedCount} peserta.`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});
