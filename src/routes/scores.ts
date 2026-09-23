import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  scoreQueue,
  scoreRecords,
  rankings,
  panitiaUsers,
  aduanMatches,
  activityLogs,
} from "../db/schema";
import { calculateRambahanScores } from "../lib/scoring";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { verifyAccessToken } from "../lib/jwt";
import bcrypt from "bcryptjs";
import { eq, and, sql, desc, asc, or, inArray } from "drizzle-orm";
import { sortCategoriesCanonical } from "../lib/categoryOrder";
import { buildAduanRoundsPlan } from "./admin/gbt-aduan";
import { getActiveEvent } from "./admin/_helpers";

export const scoresRouter = new Hono();

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";
const EVENT_SLUG = "indonesia-horsebow-competition-2026";

// Schema Input Skor
const inputScoreSchema = z.object({
  pin: z.string().optional(),
  queueId: z.string().optional(),
  dataEntryName: z.string().default("Data-Entry"),
  idPeserta: z.string().min(1, "ID Peserta wajib diisi"),
  kategori: z.string().min(1, "Kategori wajib diisi"),
  tahapan: z.string().min(1, "Tahapan wajib diisi"),
  rambahan: z.preprocess((val) => {
    if (typeof val === "number") return val;
    if (!val) return 1;
    const match = String(val).match(/\d+/);
    return match ? parseInt(match[0], 10) : 1;
  }, z.number().min(1, "Nomor rambahan wajib diisi")),
  scores: z.array(z.string()).min(1, "Skor anak panah wajib diisi"),
  photoUrl: z.string().optional(),
  queueRowIndex: z.any().optional(),
});

// Helper Verifikasi Akses Data-Entry
async function verifyDataEntryAccess(c: any, pin?: string): Promise<{ authorized: boolean; name: string }> {
  const authHeader = c.req.header("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    const user = verifyAccessToken(token);
    if (user && (user.role === "data-entry" || user.role === "master" || user.role === "admin")) {
      return { authorized: true, name: user.name };
    }
  }

  if (!pin) return { authorized: false, name: "" };

  const MASTER_PIN = process.env.MASTER_PIN || "082026";
  if (pin === MASTER_PIN || pin === process.env.PIN_DATA_ENTRY || pin === "456456") {
    return { authorized: true, name: "Petugas Data-Entry" };
  }

  const panitiaList = await db.query.panitiaUsers.findMany({
    where: eq(panitiaUsers.status, "active"),
  });

  for (const p of panitiaList) {
    if (p.role === "data-entry" || p.role === "master" || p.role === "admin") {
      const isMatch = await bcrypt.compare(pin, p.pinHash);
      if (isMatch) return { authorized: true, name: p.name };
    }
  }

  return { authorized: false, name: "" };
}

// 1. POST /scores/input (Data-Entry Submit Skor Rambahan)
scoresRouter.post("/input", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const parseResult = inputScoreSchema.safeParse(body);

    if (!parseResult.success) {
      return c.json(
        { success: false, message: "Validasi gagal", errors: parseResult.error.format() },
        400
      );
    }

    const data = parseResult.data;

    // Verifikasi Akses
    const authCheck = await verifyDataEntryAccess(c, data.pin);
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak: PIN Data-Entry tidak valid" }, 401);
    }
    const finalDataEntryName = data.dataEntryName || authCheck.name || "Data-Entry";

    // Hitung Nilai Skor Rambahan & FESPATI Tie-Breakers
    const calc = calculateRambahanScores(data.scores);

    // Cari Event & Kategori
    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });
    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 500);
    }

    const katSlug = data.kategori.toLowerCase().trim();
    let category = await db.query.eventCategories.findFirst({
      where: and(eq(eventCategories.eventId, event.id), eq(eventCategories.slug, katSlug)),
    });
    if (!category) {
      category = await db.query.eventCategories.findFirst({
        where: and(eq(eventCategories.eventId, event.id), eq(eventCategories.name, data.kategori)),
      });
    }
    if (!category) {
      return c.json({ success: false, message: `Kategori "${data.kategori}" tidak ditemukan` }, 404);
    }

    // Cari Peserta
    let participant = await db.query.participants.findFirst({
      where: eq(participants.uniqueId, data.idPeserta),
    });
    if (!participant) {
      return c.json({ success: false, message: `Peserta "${data.idPeserta}" tidak ditemukan` }, 404);
    }

    // Tentukan Tahap (KUALIFIKASI / ELIMINASI / ADUAN)
    const upperTahap = data.tahapan.toUpperCase();
    let tahap = upperTahap.includes("ADUAN") ? "ADUAN" : upperTahap.includes("ELIM") ? "ELIMINASI" : "KUALIFIKASI";
    let aduanRoundName = "";

    if (tahap === "ADUAN") {
      const matchRound = data.tahapan.match(/aduan\s*-\s*([^-]+)/i);
      if (matchRound && matchRound[1]) {
        aduanRoundName = matchRound[1].trim();
        tahap = `ADUAN - ${aduanRoundName}`;
      }
    }

    // 1. Simpan ke Tabel score_records (Gantikan skor lama jika ini adalah koreksi/input ulang rambahan)
    await db
      .delete(scoreRecords)
      .where(
        and(
          eq(scoreRecords.participantId, participant.id),
          eq(scoreRecords.categoryId, category.id),
          eq(scoreRecords.tahap, tahap),
          eq(scoreRecords.rambahanNumber, data.rambahan)
        )
      );

    await db.insert(scoreRecords).values({
      participantId: participant.id,
      eventId: event.id,
      categoryId: category.id,
      tahap,
      rambahanNumber: data.rambahan,
      scores: data.scores,
      total: calc.total,
      jml5: calc.jml5,
      jml6: calc.jml6,
      jmlPlus: calc.jmlPlus,
      photoUrl: data.photoUrl,
    });

    // 2. Update Status di Tabel score_queue (Menjadi DONE)
    let updatedQueue = false;
    if (data.queueId) {
      const result = await db
        .update(scoreQueue)
        .set({
          status: "DONE",
          dataEntryName: finalDataEntryName,
          scores: data.scores,
          totalRambahan: calc.total,
          jmlPlus: calc.jmlPlus,
          jml6: calc.jml6,
          jml5: calc.jml5,
          completedAt: new Date(),
        })
        .where(eq(scoreQueue.id, data.queueId))
        .returning();
      if (result.length > 0) updatedQueue = true;
    }

    if (!updatedQueue) {
      // Cari antrean PENDING yang cocok untuk peserta ini (FIFO)
      const matchingQueues = await db.query.scoreQueue.findMany({
        where: and(
          eq(scoreQueue.participantId, participant.id),
          eq(scoreQueue.status, "PENDING")
        ),
        orderBy: [asc(scoreQueue.createdAt)],
      });

      // Cari yang paling relevan dengan tahapan dan nomor rambahan jika ada
      let targetQueue = matchingQueues.find((q) =>
        q.tahapan.toUpperCase().includes(data.tahapan.toUpperCase()) &&
        q.tahapan.replace(/\D/g, "").includes(String(data.rambahan))
      );
      if (!targetQueue) {
        targetQueue = matchingQueues.find((q) =>
          q.tahapan.toUpperCase().includes(data.tahapan.toUpperCase())
        );
      }
      if (!targetQueue && matchingQueues.length > 0) {
        targetQueue = matchingQueues[0];
      }

      if (targetQueue) {
        await db
          .update(scoreQueue)
          .set({
            status: "DONE",
            dataEntryName: finalDataEntryName,
            scores: data.scores,
            totalRambahan: calc.total,
            jmlPlus: calc.jmlPlus,
            jml6: calc.jml6,
            jml5: calc.jml5,
            completedAt: new Date(),
          })
          .where(eq(scoreQueue.id, targetQueue.id));
      }
    }

    // 3. Update / Recalculate Klasemen (Rankings) atau Aduan Matches
    if (aduanRoundName) {
      // Find the aduan match for this participant in this round
      const activeMatch = await db.query.aduanMatches.findFirst({
        where: and(
          eq(aduanMatches.categoryId, category.id),
          eq(aduanMatches.round, aduanRoundName),
          or(
            eq(aduanMatches.participantAId, participant.id),
            eq(aduanMatches.participantBId, participant.id)
          )
        ),
      });

      if (activeMatch) {
        // Calculate total score for this participant in this round from scoreRecords
        const agg = await db.select({ total: sql<number>`SUM(${scoreRecords.total})::int` })
          .from(scoreRecords)
          .where(and(
             eq(scoreRecords.participantId, participant.id),
             eq(scoreRecords.categoryId, category.id),
             eq(scoreRecords.tahap, tahap)
          ));
        const newTotal = agg[0]?.total || 0;

        let updateData: any = {};
        let finalScoreA = activeMatch.scoreA ?? 0;
        let finalScoreB = activeMatch.scoreB ?? 0;

        if (activeMatch.participantAId === participant.id) {
          updateData.scoreA = newTotal;
          finalScoreA = newTotal;
        } else {
          updateData.scoreB = newTotal;
          finalScoreB = newTotal;
        }

        // --- Auto-advance Aduan winner fully reactively ---
        if (activeMatch.participantAId && activeMatch.participantBId) {
          if (finalScoreA > finalScoreB) {
            updateData.winnerId = activeMatch.participantAId;
            updateData.status = "DONE";
          } else if (finalScoreB > finalScoreA) {
            updateData.winnerId = activeMatch.participantBId;
            updateData.status = "DONE";
          } else {
            // Tied (Seri), wait for more rambahan or shoot-off
            updateData.winnerId = null;
            updateData.status = "PENDING";
          }
        }

        await db.update(aduanMatches).set(updateData).where(eq(aduanMatches.id, activeMatch.id));
      }
    } else {
      await updateCategoryRankings(event.id, category.id, tahap, category.quotaEliminasi || 32);
    }

    // 🚀 Invalidate Cache In-Memory API secara instan saat data entry/runner memasukkan skor baru
    invalidateViewerCache(category.slug);

    // 4. Antrekan Dual-Write ke Google Sheets (Background)
    // BYPASS: Jangan sinkronkan ke Master Spreadsheet live jika kategori simulasi/demo lokal
    if (category.slug !== "demo-template") {
      enqueueGasSync("input-score", {
        action: "input-score",
        isMaster: true,
        spreadsheetId: MASTER_SPREADSHEET_ID,
        dataEntryName: finalDataEntryName,
        queueRowIndex: data.queueRowIndex,
        idPeserta: data.idPeserta,
        kategori: data.kategori,
        tahapan: data.tahapan,
        rambahan: data.rambahan,
        scores: data.scores,
        photoUrl: data.photoUrl,
      }).catch((err) => console.warn("⚠️ [Score] Enqueue GAS error:", err));
    } else {
      console.log(`🔒 [Score Sandbox] Input skor untuk ${data.idPeserta} (${category.name}) disimpan lokal, GAS sync di-bypass.`);
    }

    // Beritahu Socket Server untuk pre-warm & refresh cache livescore
    const socketUrl = process.env.SOCKET_URL || "https://socket.sangsakala.com";
    fetch(`${socketUrl}/clear-cache`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kategori: data.kategori }),
    }).catch(() => {});

    // Audit Log Input Skor
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
    await db.insert(activityLogs).values({
      action: "input_score",
      userName: finalDataEntryName,
      ipAddress,
      detail: {
        idPeserta: data.idPeserta,
        kategori: data.kategori,
        tahapan: data.tahapan,
        rambahan: data.rambahan,
        scores: data.scores,
        totalRambahan: calc.total,
        jmlPlus: calc.jmlPlus,
        jml6: calc.jml6,
        jml5: calc.jml5,
        enteredBy: finalDataEntryName,
      },
    });

    return c.json({
      success: true,
      message: "Skor berhasil disimpan dan klasemen diperbarui",
      totalRambahan: calc.total,
      rincian: {
        total: calc.total,
        jmlPlus: calc.jmlPlus,
        jml6: calc.jml6,
        jml5: calc.jml5,
      },
    });
  } catch (error: any) {
    console.error("❌ [Score Input Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// Helper Fungsi Kalkulasi Ulang Klasemen (Hirarki FESPATI)
async function updateCategoryRankings(eventId: string, categoryId: string, tahap: string, cutoffQuota: number) {
  // Ambil total agregat per peserta
  const records = await db
    .select({
      participantId: scoreRecords.participantId,
      totalSkor: sql<number>`SUM(${scoreRecords.total})::int`,
      totalPlus: sql<number>`SUM(${scoreRecords.jmlPlus})::int`,
      total6: sql<number>`SUM(${scoreRecords.jml6})::int`,
      total5: sql<number>`SUM(${scoreRecords.jml5})::int`,
    })
    .from(scoreRecords)
    .where(
      and(
        eq(scoreRecords.eventId, eventId),
        eq(scoreRecords.categoryId, categoryId),
        eq(scoreRecords.tahap, tahap)
      )
    )
    .groupBy(scoreRecords.participantId)
    .orderBy(
      desc(sql`SUM(${scoreRecords.total})`),
      desc(sql`SUM(${scoreRecords.jmlPlus})`),
      desc(sql`SUM(${scoreRecords.jml6})`),
      desc(sql`SUM(${scoreRecords.jml5})`)
    );

  // Ambil ranking lama tahap ini untuk mempertahankan hasil Shoot-off jika sudah pernah diinput
  const existingRankings = await db
    .select()
    .from(rankings)
    .where(
      and(
        eq(rankings.eventId, eventId),
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap)
      )
    );
  const existingMap = new Map(existingRankings.map((rk) => [rk.participantId, rk]));

  // Bersihkan ranking lama tahap ini
  await db
    .delete(rankings)
    .where(
      and(
        eq(rankings.eventId, eventId),
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap)
      )
    );

  // Urutkan records dengan memperhitungkan hasil shoot-off yang sudah dilakukan
  records.sort((a, b) => {
    if (b.totalSkor !== a.totalSkor) return b.totalSkor - a.totalSkor;
    if (b.totalPlus !== a.totalPlus) return b.totalPlus - a.totalPlus;
    if (b.total6 !== a.total6) return b.total6 - a.total6;
    if (b.total5 !== a.total5) return b.total5 - a.total5;

    // Jika skor identik, cek apakah sudah dilakukan Shoot-Off
    const exA = existingMap.get(a.participantId);
    const exB = existingMap.get(b.participantId);

    // Jika keduanya sudah Shoot-Off, pertahankan urutan rank definitif yang sudah dikunci
    if (exA?.isShootoffDone && exB?.isShootoffDone) {
      return (exA.rank || 0) - (exB.rank || 0);
    }
    if (exA?.isShootoffDone && !exB?.isShootoffDone) return -1;
    if (!exA?.isShootoffDone && exB?.isShootoffDone) return 1;

    if (exA?.isShootoffWinner && !exB?.isShootoffWinner) return -1;
    if (!exA?.isShootoffWinner && exB?.isShootoffWinner) return 1;

    return 0;
  });

  // Siapkan data ranking baru untuk Batch / Bulk Insert sekaligus
  const newRankingsBatch: any[] = [];
  let currentRank = 1;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const prev = i > 0 ? records[i - 1] : null;
    const next = i < records.length - 1 ? records[i + 1] : null;

    // Cek apakah skor seri persis dengan tetangga
    const isTiedWithPrev =
      prev &&
      prev.totalSkor === r.totalSkor &&
      prev.totalPlus === r.totalPlus &&
      prev.total6 === r.total6 &&
      prev.total5 === r.total5;

    const isTiedWithNext =
      next &&
      next.totalSkor === r.totalSkor &&
      next.totalPlus === r.totalPlus &&
      next.total6 === r.total6 &&
      next.total5 === r.total5;

    const isTied = Boolean(isTiedWithPrev || isTiedWithNext);
    const ex = existingMap.get(r.participantId);
    const isShootoffDone = Boolean(ex?.isShootoffDone);
    const isShootoffWinner = Boolean(ex?.isShootoffWinner);

    // Perlu Shoot-off jika seri di peringkat manapun dan belum diselesaikan SO-nya
    const needsShootoff = isTied && !isShootoffDone;

    newRankingsBatch.push({
      eventId,
      categoryId,
      participantId: r.participantId,
      tahap,
      totalSkor: r.totalSkor,
      jmlPlus: r.totalPlus,
      jml6: r.total6,
      jml5: r.total5,
      rank: currentRank,
      needsShootoff,
      shootoffScore: ex?.shootoffScore || null,
      shootoffClosest: ex?.shootoffClosest || false,
      shootoffNotes: ex?.shootoffNotes || null,
      isShootoffDone,
      isShootoffWinner,
    });

    currentRank++;
  }

  // Eksekusi dalam 1 single multi-row INSERT query (jauh lebih cepat daripada loop individual)
  if (newRankingsBatch.length > 0) {
    await db.insert(rankings).values(newRankingsBatch);
  }
}

// 2. GET /scores/rankings/:categoryId (Lihat Klasemen Resmi)
scoresRouter.get("/rankings/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const tahap = c.req.query("tahap") || "KUALIFIKASI";

    // Cari kategori berdasarkan UUID atau slug
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(categoryId);
    let category;
    if (isUuid) {
      category = await db.query.eventCategories.findFirst({
        where: eq(eventCategories.id, categoryId),
      });
    } else {
      category = await db.query.eventCategories.findFirst({
        where: eq(eventCategories.slug, categoryId),
      });
    }

    if (!category) {
      return c.json({ success: false, message: `Kategori "${categoryId}" tidak ditemukan` }, 404);
    }

    const rankList = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, tahap)),
      orderBy: [rankings.rank],
    });

    // Ambil detail nama & kontingen HANYA untuk peserta yang ada di kategori ini (hemat RAM & query terfilter)
    const pIds = rankList.map((r) => r.participantId);
    const pList = pIds.length > 0
      ? await db.query.participants.findMany({
          where: inArray(participants.id, pIds),
        })
      : [];
    const pMap = new Map<string, typeof pList[0]>();
    for (const p of pList) {
      pMap.set(p.id, p);
    }

    const result = rankList.map((r) => {
      const p = pMap.get(r.participantId);
      return {
        rank: r.rank,
        participantId: r.participantId,
        uniqueId: p ? p.uniqueId : "-",
        nama: p ? p.name : "Peserta",
        kontingen: p ? p.kontingen || p.asalSekolah || "-" : "-",
        totalSkor: r.totalSkor,
        jmlPlus: r.jmlPlus,
        jml6: r.jml6,
        jml5: r.jml5,
        needsShootoff: r.needsShootoff,
      };
    });

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        quotaEliminasi: category.quotaEliminasi,
      },
      tahap,
      count: result.length,
      rankings: result,
    });
  } catch (error: any) {
    console.error("❌ [Rankings Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 6. GET /scores/stages
// Mengembalikan status tab visibility untuk seluruh kategori
// ==========================================
scoresRouter.get("/stages", async (c) => {
  try {
    const activeEvent = await getActiveEvent();
    const eventId = activeEvent?.id;

    const list = await db
      .select({
        id: eventCategories.id,
        slug: eventCategories.slug,
        name: eventCategories.name,
        showKualifikasi: eventCategories.showKualifikasi,
        showEliminasi: eventCategories.showEliminasi,
        showAduan: eventCategories.showAduan,
        isEliminasiLocked: eventCategories.isEliminasiLocked,
        isAduanLocked: eventCategories.isAduanLocked,
      })
      .from(eventCategories)
      .where(eventId ? eq(eventCategories.eventId, eventId) : undefined);

    const stagesMap: Record<string, any> = {};
    const sanitizedList = sortCategoriesCanonical(
      list.map((item) => {
        const isU9 = (item.slug || "").toLowerCase().includes("u9") || (item.name || "").toLowerCase().includes("u9");
        const effectiveShowEliminasi = !isU9 && item.isEliminasiLocked === false && Boolean(item.showEliminasi);
        const effectiveShowAduan = !isU9 && item.isAduanLocked === false && Boolean(item.showAduan);

        const resItem = {
          id: item.id,
          slug: item.slug,
          name: item.name,
          showKualifikasi: Boolean(item.showKualifikasi),
          showEliminasi: effectiveShowEliminasi,
          showAduan: effectiveShowAduan,
        };
        stagesMap[item.slug] = resItem;
        return resItem;
      })
    );

    return c.json({ success: true, stages: stagesMap, list: sanitizedList });
  } catch (error: any) {
    console.error("❌ [Get Stages Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 7. GET /scores/stages/:slug
// Mengembalikan status tab visibility untuk satu kategori aktif
// ==========================================
scoresRouter.get("/stages/:slug", async (c) => {
  try {
    const slug = c.req.param("slug");
    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.slug, slug),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const isU9 = (category.slug || "").toLowerCase().includes("u9") || (category.name || "").toLowerCase().includes("u9");
    const effectiveShowEliminasi = !isU9 && category.isEliminasiLocked === false && Boolean(category.showEliminasi);
    const effectiveShowAduan = !isU9 && category.isAduanLocked === false && Boolean(category.showAduan);

    return c.json({
      success: true,
      category: {
        id: category.id,
        slug: category.slug,
        name: category.name,
        showKualifikasi: Boolean(category.showKualifikasi),
        showEliminasi: effectiveShowEliminasi,
        showAduan: effectiveShowAduan,
      },
    });
  } catch (error: any) {
    console.error("❌ [Get Category Stage Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// Map Cache In-Memory per Kategori di API
const viewerCache = new Map<string, { data: any; timestamp: number }>();
const VIEWER_CACHE_TTL = 3 * 1000; // 3 detik TTL cache API

export function invalidateViewerCache(categorySlug?: string) {
  if (categorySlug) {
    viewerCache.delete(categorySlug.toLowerCase().trim());
  } else {
    viewerCache.clear();
  }
}

// ==========================================
// 8. GET /scores/viewer/:categorySlug
// Endpoint komprehensif untuk score-viewer publik (100% PostgreSQL Lokal & Realtime)
// ==========================================
scoresRouter.get("/viewer/:categorySlug", async (c) => {
  try {
    const categorySlug = c.req.param("categorySlug");
    const slugKey = categorySlug.toLowerCase().trim();

    // 🚀 Cek In-Memory Cache API (Sangat cepat < 2ms)
    const cached = viewerCache.get(slugKey);
    if (cached && Date.now() - cached.timestamp < VIEWER_CACHE_TTL) {
      return c.json(cached.data);
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(categorySlug);
    const category = await db.query.eventCategories.findFirst({
      where: isUuid
        ? eq(eventCategories.id, categorySlug)
        : eq(eventCategories.slug, categorySlug),
    });

    if (!category) {
      return c.json({ success: false, message: `Kategori "${categorySlug}" tidak ditemukan` }, 404);
    }

    // 1. Ambil seluruh kategori lomba untuk CategorySwitcher (HANYA milik event yang sama)
    const allCategories = await db.query.eventCategories.findMany({
      where: and(
        eq(eventCategories.eventId, category.eventId),
        eq(eventCategories.isOfficial, false)
      ),
      orderBy: [asc(eventCategories.id)],
    });

    // 2. Ambil seluruh peserta untuk pemetaan nama & No. Urut Pendaftaran Global
    const allParts = await db.query.participants.findMany({
      orderBy: [asc(participants.createdAt)],
    });
    const partMap = new Map<string, typeof allParts[0]>();
    const globalOrderMap = new Map<string, number>();
    allParts.forEach((p, idx) => {
      partMap.set(p.id, p);
      globalOrderMap.set(p.id, idx + 1);
    });

    // 3. Ambil pendaftaran kategori ini (G-BT & status) - HANYA yang LUNAS
    const pCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.paymentStatus, "LUNAS")
      ),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
        asc(participantCategories.createdAt),
      ],
    });
    const pCatMap = new Map<string, typeof pCats[0]>();
    pCats.forEach((pc) => pCatMap.set(pc.participantId, pc));

    // 4. Data Pendaftar untuk tab "daftarpeserta"
    const parsedPendaftarData = pCats.map((pc, idx) => {
      const p = partMap.get(pc.participantId);
      const gel = pc.gelombangKual ? pc.gelombangKual.toString() : "-";
      const ban = pc.bantalanKual
        ? `${pc.bantalanKual}${pc.targetKual || ""}`
        : (pc.gbtKualLabel?.includes("-") ? pc.gbtKualLabel.split("-").slice(1).join("-") : "-");
      const gbt = (pc.gbtKualLabel && pc.gbtKualLabel !== "-")
        ? pc.gbtKualLabel
        : (gel !== "-" && ban !== "-" ? `${gel}-${ban}` : "-");
      return {
        originalIndex: idx,
        noUrut: (globalOrderMap.get(pc.participantId) || idx + 1).toString(),
        nama: p?.name || "-",
        kontingen: p?.kontingen || "-",
        sekolah: p?.asalSekolah || "-",
        gelombang: gel,
        bt: ban,
        gbt,
      };
    });

    // 5. Ambil scoreRecords & scoreQueue per rambahan (skor arrow & total, foto, runner, data-entry)
    const allScoreRecs = await db.query.scoreRecords.findMany({
      where: eq(scoreRecords.categoryId, category.id),
      orderBy: [asc(scoreRecords.createdAt)],
    });
    const scoreRecordMap = new Map<string, typeof allScoreRecs[0]>();
    allScoreRecs.forEach((sr) => {
      scoreRecordMap.set(`${sr.participantId}-${sr.tahap?.toUpperCase()}-${sr.rambahanNumber}`, sr);
    });

    const allQueues = await db.query.scoreQueue.findMany({
      where: eq(scoreQueue.categoryId, category.id),
      orderBy: [asc(scoreQueue.createdAt)],
    });
    const queueMap = new Map<string, typeof allQueues[0]>();
    allQueues.forEach((q) => {
      // Ambil nomor rambahan dari teks tahapan jika ada
      const match = (q.tahapan || "").match(/Rambahan\s*(\d+)/i);
      const rNum = match ? parseInt(match[1], 10) : 1;
      const isElim = (q.tahapan || "").toUpperCase().includes("ELIMINASI");
      const tahapKey = isElim ? "ELIMINASI" : "KUALIFIKASI";
      queueMap.set(`${q.participantId}-${tahapKey}-${rNum}`, q);
    });

    // 6. Ambil rankings Kualifikasi & Eliminasi
    const catRankings = await db.query.rankings.findMany({
      where: eq(rankings.categoryId, category.id),
      orderBy: [asc(rankings.rank)],
    });
    const kualRankList = catRankings.filter((r) => r.tahap?.toUpperCase() === "KUALIFIKASI");
    const elimRankList = catRankings.filter((r) => r.tahap?.toUpperCase() === "ELIMINASI");

    const kualRankMap = new Map<string, typeof catRankings[0]>();
    kualRankList.forEach((r) => kualRankMap.set(r.participantId, r));

    const elimRankMap = new Map<string, typeof catRankings[0]>();
    elimRankList.forEach((r) => elimRankMap.set(r.participantId, r));

    const numRambahanKual = category.rambahanKualifikasi || 6;
    const numRambahanElim = category.rambahanEliminasi || 6;
    const numArrowsKual = category.arrowKualifikasi || 6;
    const numArrowsElim = category.arrowEliminasi || 6;

    // Helper membuat baris PesertaData (Menggabungkan peserta yang sudah ber-skor & yang belum)
    const buildPesertaDataList = (
      rankList: typeof catRankings,
      tahap: "KUALIFIKASI" | "ELIMINASI",
      numRambahan: number,
      numArrows: number,
      sourcePCats: typeof pCats = pCats
    ) => {
      const isKual = tahap === "KUALIFIKASI";
      const rankMap = new Map<string, typeof catRankings[0]>();
      rankList.forEach((r) => {
        if (r.tahap?.toUpperCase() === tahap) {
          rankMap.set(r.participantId, r);
        }
      });

      // 1. Map peserta dari sourcePCats (pendaftar kualifikasi atau atlet lolos eliminasi)
      const list = sourcePCats.map((pc, idx) => {
        const p = partMap.get(pc.participantId);
        const r = rankMap.get(pc.participantId);
        const kualR = isKual ? r : kualRankMap.get(pc.participantId);

        const gelVal = isKual ? pc.gelombangKual : (pc.gelombangElim ?? pc.gelombangKual);
        const banVal = isKual ? pc.bantalanKual : (pc.bantalanElim ?? pc.bantalanKual);
        const tgtVal = isKual ? pc.targetKual : (pc.targetElim ?? pc.targetKual);
        const gbtVal = isKual ? pc.gbtKualLabel : (pc.gbtElimLabel ?? pc.gbtKualLabel);

        const gel = gelVal ? gelVal.toString() : (gbtVal?.includes("-") ? gbtVal.split("-")[0] : "-");
        const ban = banVal
          ? `${banVal}${tgtVal || ""}`
          : (gbtVal?.includes("-") ? gbtVal.split("-").slice(1).join("-") : "-");
        const gbt = (gbtVal && gbtVal !== "-")
          ? gbtVal
          : (gel !== "-" && ban !== "-" ? `${gel}-${ban}` : "-");

        const rambahanData = [];
        for (let num = 1; num <= numRambahan; num++) {
          const recKey = `${pc.participantId}-${tahap}-${num}`;
          const rec = scoreRecordMap.get(recKey);
          const queueItem = queueMap.get(recKey);
          const rawArrows = rec?.scores || [];
          const arrows = Array.from({ length: numArrows }, (_, aIdx) => {
            const val = rawArrows[aIdx];
            return val !== undefined && val !== null && val !== "" ? val : "-";
          });

          const photo = rec?.photoUrl || queueItem?.localPhotoPath || queueItem?.photoUrl || "";
          const runner = queueItem?.runnerName || "-";
          const dataEntry = queueItem?.dataEntryName || "-";

          rambahanData.push({
            nomor: num,
            arrows,
            totalRambahan: rec ? rec.total : "-",
            photoUrl: photo,
            runnerName: runner,
            dataEntryName: dataEntry,
            timestamp: queueItem?.createdAt ? new Date(queueItem.createdAt).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }) : "-",
          });
        }

        const hasRank = Boolean(r && (r.totalSkor !== null && r.totalSkor !== undefined));
        // Jika belum ada skor di tahap ini (terutama eliminasi belum tanding), tampilkan "-" (bukan rank palsu)
        const rankDisplay = hasRank 
          ? (r!.needsShootoff ? "SO" : r!.rank ? r!.rank.toString() : "-") 
          : "-";

        // Mengambil nomor urut pendaftaran global yang konsisten
        const globalNoUrut = globalOrderMap.get(pc.participantId) || idx + 1;
        // SO hanya berlaku untuk tahap yang sedang aktif (Kualifikasi pakai SO kualifikasi, Eliminasi pakai SO eliminasi)
        const soTarget = hasRank ? r! : null;

        return {
          participantId: pc.participantId,
          noUrut: globalNoUrut,
          originalIndex: globalNoUrut,
          gelombang: gel,
          bantalan: ban,
          gbt,
          nama: p?.name || "-",
          kontingen: p?.kontingen || "-",
          totalSkor: hasRank ? r!.totalSkor : "-",
          jmlPlus: hasRank ? (r!.jmlPlus ?? 0) : 0,
          jml6: hasRank ? (r!.jml6 ?? 0) : 0,
          jml5: hasRank ? (r!.jml5 ?? 0) : 0,
          rank: rankDisplay,
          numericRank: hasRank && r!.rank ? r!.rank : 999999,
          numericSkor: hasRank ? (r!.totalSkor || 0) : -1,
          rambahanData,
          shootoffScore: soTarget && soTarget.isShootoffDone ? soTarget.shootoffScore : null,
          shootoffClosest: soTarget && soTarget.isShootoffDone ? Boolean(soTarget.shootoffClosest) : false,
          isShootoffDone: soTarget ? Boolean(soTarget.isShootoffDone) : false,
          isShootoffWinner: soTarget ? Boolean(soTarget.isShootoffWinner) : false,
          needsShootoff: soTarget ? Boolean(soTarget.needsShootoff) : false,
          shootoffNotes: soTarget && soTarget.isShootoffDone ? soTarget.shootoffNotes : null,
        };
      });

      // 2. Sortir:
      // Jika babak ELIMINASI dan belum ada satupun yang punya skor eliminasi:
      // Urutkan berdasarkan Bantalan Eliminasi (Bantalan 1A, 1B, 2A, 2B...)
      const hasAnyScore = list.some((item) => item.numericSkor !== -1);
      if (!isKual && !hasAnyScore) {
        list.sort((a, b) => {
          const parseButt = (str: string) => {
            const m = (str || "").match(/(\d+)([A-Z]?)/i);
            return m ? { num: parseInt(m[1], 10), face: m[2] || "" } : { num: 999, face: "" };
          };
          const bA = parseButt(a.bantalan);
          const bB = parseButt(b.bantalan);
          if (bA.num !== bB.num) return bA.num - bB.num;
          return bA.face.localeCompare(bB.face);
        });
      } else {
        list.sort((a, b) => {
          if (a.numericRank !== b.numericRank) {
            return a.numericRank - b.numericRank;
          }
          if (a.numericSkor !== b.numericSkor) {
            return b.numericSkor - a.numericSkor;
          }
          return a.nama.localeCompare(b.nama);
        });
      }

      return list;
    };

    const isU9 = (category.slug || "").toLowerCase().includes("u9") || (category.name || "").toLowerCase().includes("u9");
    const effectiveShowEliminasi = !isU9 && (category.isEliminasiLocked === false || Boolean(category.showEliminasi));
    const effectiveShowAduan = !isU9 && (category.isAduanLocked === false || Boolean(category.showAduan));

    const parsedPesertaData = buildPesertaDataList(kualRankList, "KUALIFIKASI", numRambahanKual, numArrowsKual);

    // Data Eliminasi untuk score-viewer:
    // Jika eliminasi dibuka, tampilkan HANYA list peserta yang lolos eliminasi beserta Gelombang & Bantalannya
    let parsedEliminasiData: any[] = [];
    if (effectiveShowEliminasi) {
      const kuota = category.kuotaEliminasi || category.quotaEliminasi || 32;
      let targetPCats = pCats.filter((pc) => pc.isPassEliminasi);

      // Jika belum ada yang ditandai isPassEliminasi (misal sebelum publish resmi),
      // ambil peserta kuota teratas kualifikasi
      if (targetPCats.length === 0) {
        if (kualRankList.length > 0) {
          const topIds = new Set(kualRankList.slice(0, kuota).map((r) => r.participantId));
          targetPCats = pCats.filter((pc) => topIds.has(pc.participantId));
        } else {
          targetPCats = pCats.slice(0, kuota);
        }
      }

      parsedEliminasiData = buildPesertaDataList(
        elimRankList,
        "ELIMINASI",
        numRambahanElim,
        numArrowsElim,
        targetPCats
      );
    }

    // 7. Ambil Aduan / Bracket Data
    let parsedAduanData: any = null;
    const matches = await db.query.aduanMatches.findMany({
      where: eq(aduanMatches.categoryId, category.id),
      orderBy: [asc(aduanMatches.matchNumber)],
    });

    const quotaAduan = category.quotaAduan || 16;

    if (matches.length > 0) {
      const roundMap = new Map<string, any[]>();
      let juara3Match: any = null;
      let championName = "";
      let championKontingen = "";
      let juara2Name = "";
      let juara2Kontingen = "";
      let juara3Name = "";
      let juara3Kontingen = "";

      const SEEDING_MAP: Record<number, Array<{ m: number; sA: number; sB: number }>> = {
        4: [
          { m: 1, sA: 1, sB: 4 },
          { m: 2, sA: 2, sB: 3 },
        ],
        8: [
          { m: 1, sA: 1, sB: 8 },
          { m: 2, sA: 4, sB: 5 },
          { m: 3, sA: 2, sB: 7 },
          { m: 4, sA: 3, sB: 6 },
        ],
        16: [
          { m: 1, sA: 1, sB: 16 },
          { m: 2, sA: 8, sB: 9 },
          { m: 3, sA: 4, sB: 13 },
          { m: 4, sA: 5, sB: 12 },
          { m: 5, sA: 2, sB: 15 },
          { m: 6, sA: 7, sB: 10 },
          { m: 7, sA: 3, sB: 14 },
          { m: 8, sA: 6, sB: 11 },
        ],
      };

      const baganSize = [4, 8, 16, 32].includes(quotaAduan) ? quotaAduan : 16;
      const round1Seeding = SEEDING_MAP[baganSize] || [];
      
      const virtualPlan = buildAduanRoundsPlan(quotaAduan, 1, 1, [], matches, category.aduanRoundsConfig);
      const virtualMatchMap = new Map<number, any>();
      for (const r of virtualPlan.rounds) {
        for (const pm of r.matches) {
          virtualMatchMap.set(pm.matchNumber, pm);
        }
      }

      const numRambahanAduan = category.rambahanAduan || 2;
      const numArrowsAduan = category.arrowAduan || 6;

      const buildAduanDetails = (participantId: string | null, shootoffScore: string | null, roundName: string) => {
        const details: Array<{ header: string; value: string }> = [];
        const tahapKey = `ADUAN - ${roundName.toUpperCase()}`;
        for (let r = 1; r <= numRambahanAduan; r++) {
          const rec = participantId ? scoreRecordMap.get(`${participantId}-${tahapKey}-${r}`) : null;
          const rawArrows = rec?.scores || [];
          for (let a = 0; a < numArrowsAduan; a++) {
            const arrowVal = rawArrows[a];
            const valStr = (arrowVal !== undefined && arrowVal !== null && arrowVal !== "")
              ? String(arrowVal)
              : "—";
            details.push({ header: `A${a + 1}`, value: valStr });
          }
          details.push({
            header: `R${r}`,
            value: rec ? String(rec.total ?? 0) : "0",
          });
        }
        details.push({
          header: "SO",
          value: shootoffScore && shootoffScore.trim() !== "" ? shootoffScore : "—",
        });
        return details;
      };

      for (const m of matches) {
        const vMatch = virtualMatchMap.get(m.matchNumber);
        
        // pA from virtualMatch ALWAYS prefers database IF EXISTS, but dynamically falls back to previous winner!
        const pA_id = vMatch?.participantA?.id || m.participantAId;
        const pB_id = vMatch?.participantB?.id || m.participantBId;

        const pA = pA_id ? partMap.get(pA_id) : null;
        const pB = pB_id ? partMap.get(pB_id) : null;

        const rLower = (m.round || "").toLowerCase();
        const isJuara3 = rLower.includes("juara 3") || rLower.includes("bronze") || rLower.includes("j3");

        let roundKey = "r16";
        if (rLower.includes("1/16") || rLower.includes("32")) roundKey = "r32";
        else if (rLower.includes("1/8") || rLower.includes("16 besar")) roundKey = "r16";
        else if (rLower.includes("perempat") || rLower.includes("quarter") || rLower.includes("8 besar") || rLower.includes("1/4")) roundKey = "r8";
        else if (rLower.includes("semi") || rLower.includes("4 besar") || rLower.includes("1/2")) roundKey = "r4";
        else if (rLower.includes("final") || isJuara3) roundKey = "final";

        const aduanRoundsConfig = (category.aduanRoundsConfig as Record<string, any>) || {};
        const isThisRoundPublished = Boolean(
          aduanRoundsConfig[roundKey]?.isPublished ??
          (!category.isAduanLocked && (roundKey === "r16" || roundKey === "r32" || roundKey === "r8"))
        );

        let gbtLabelA = "";
        let gbtLabelB = "";

        if (pA && isThisRoundPublished) {
          gbtLabelA = isJuara3
            ? "J3-A"
            : ((m.gelombang && m.bantalan && m.targetFaceA)
                ? `${m.gelombang}-${m.bantalan}${m.targetFaceA}`
                : (pCatMap.get(m.participantAId)?.gbtAduanLabel || ""));
        }

        if (pB && isThisRoundPublished) {
          gbtLabelB = isJuara3
            ? "J3-B"
            : ((m.gelombang && m.bantalan && m.targetFaceB)
                ? `${m.gelombang}-${m.bantalan}${m.targetFaceB}`
                : (pCatMap.get(m.participantBId)?.gbtAduanLabel || ""));
        }

        const feeders = { fA: vMatch?.feederA, fB: vMatch?.feederB };

        const matchObj = {
          id: m.id,
          participants: [
            {
              label: gbtLabelA,
              name: pA ? pA.name : (feeders?.fA || ""),
              kontingen: pA ? pA.kontingen || "-" : "-",
              totalScore: m.scoreA !== null && m.scoreA !== undefined ? m.scoreA.toString() : (pA ? "0" : "-"),
              details: buildAduanDetails(m.participantAId, m.shootoffScoreA, m.round),
              isWinner: Boolean(m.winnerId && m.winnerId === m.participantAId),
            },
            {
              label: gbtLabelB,
              name: pB ? pB.name : (feeders?.fB || ""),
              kontingen: pB ? pB.kontingen || "-" : "-",
              totalScore: m.scoreB !== null && m.scoreB !== undefined ? m.scoreB.toString() : (pB ? "0" : "-"),
              details: buildAduanDetails(m.participantBId, m.shootoffScoreB, m.round),
              isWinner: Boolean(m.winnerId && m.winnerId === m.participantBId),
            },
          ],
        };

        if (isJuara3) {
          juara3Match = matchObj;
          if (m.status === "DONE" && m.winnerId) {
            const winP = partMap.get(m.winnerId);
            juara3Name = winP?.name || "";
            juara3Kontingen = winP?.kontingen || "";
          }
        } else {
          const list = roundMap.get(m.round) || [];
          list.push(matchObj);
          roundMap.set(m.round, list);

          if (rLower.includes("final") && m.status === "DONE" && m.winnerId) {
            const winP = partMap.get(m.winnerId);
            const loseId = m.winnerId === m.participantAId ? m.participantBId : m.participantAId;
            const loseP = loseId ? partMap.get(loseId) : null;
            championName = winP?.name || "";
            championKontingen = winP?.kontingen || "";
            juara2Name = loseP?.name || "";
            juara2Kontingen = loseP?.kontingen || "";
          }
        }
      }

      const rounds = Array.from(roundMap.entries()).map(([title, matches]) => ({
        title,
        matches,
      }));

      parsedAduanData = {
        baganSize: quotaAduan,
        rounds,
        juara3Match,
        championName,
        championKontingen,
        juara2Name,
        juara2Kontingen,
        juara3Name,
        juara3Kontingen,
      };
    } else if (effectiveShowAduan) {
      // Belum ada record aduan_matches yang diinput/disimpan di DB:
      const qualifiedElimPCats = pCats.filter((pc) => pc.isPassEliminasi);
      const minExpectedAduan = Math.min(pCats.length, quotaAduan);
      const sourceList = elimRankList.length > 0
        ? elimRankList.map((r) => partMap.get(r.participantId))
        : (kualRankList.length > 0
            ? kualRankList.map((r) => partMap.get(r.participantId))
            : (qualifiedElimPCats.length >= minExpectedAduan && minExpectedAduan > 0
                ? qualifiedElimPCats.map((pc) => partMap.get(pc.participantId))
                : pCats.map((pc) => partMap.get(pc.participantId))));

      const fallbackList = sourceList.filter(Boolean);
      const baganSize = [4, 8, 16, 32].includes(quotaAduan) ? quotaAduan : 16;

      const SEEDING_MAP: Record<number, Array<{ m: number; sA: number; sB: number }>> = {
        4: [
          { m: 1, sA: 1, sB: 4 },
          { m: 2, sA: 2, sB: 3 },
        ],
        8: [
          { m: 1, sA: 1, sB: 8 },
          { m: 2, sA: 4, sB: 5 },
          { m: 3, sA: 2, sB: 7 },
          { m: 4, sA: 3, sB: 6 },
        ],
        16: [
          { m: 1, sA: 1, sB: 16 },
          { m: 2, sA: 8, sB: 9 },
          { m: 3, sA: 4, sB: 13 },
          { m: 4, sA: 5, sB: 12 },
          { m: 5, sA: 2, sB: 15 },
          { m: 6, sA: 7, sB: 10 },
          { m: 7, sA: 3, sB: 14 },
          { m: 8, sA: 6, sB: 11 },
        ],
        32: [
          { m: 1, sA: 1, sB: 32 }, { m: 2, sA: 16, sB: 17 }, { m: 3, sA: 9, sB: 24 }, { m: 4, sA: 8, sB: 25 },
          { m: 5, sA: 5, sB: 28 }, { m: 6, sA: 12, sB: 21 }, { m: 7, sA: 13, sB: 20 }, { m: 8, sA: 4, sB: 29 },
          { m: 9, sA: 3, sB: 30 }, { m: 10, sA: 14, sB: 19 }, { m: 11, sA: 11, sB: 22 }, { m: 12, sA: 6, sB: 27 },
          { m: 13, sA: 7, sB: 26 }, { m: 14, sA: 10, sB: 23 }, { m: 15, sA: 15, sB: 18 }, { m: 16, sA: 2, sB: 31 },
        ],
      };

      const pairings = SEEDING_MAP[baganSize] || SEEDING_MAP[16];
      const startBantalan = category.startBantalanAduan || 1;
      const gelAduan = category.gelombangAduan || 1;
      const numRambahanAduan = category.rambahanAduan || 2;
      const numArrowsAduan = category.arrowAduan || 6;

      const buildEmptyDetails = () => {
        const details: Array<{ header: string; value: string }> = [];
        for (let r = 1; r <= numRambahanAduan; r++) {
          for (let a = 0; a < numArrowsAduan; a++) {
            details.push({ header: `A${a + 1}`, value: "—" });
          }
          details.push({ header: `R${r}`, value: "0" });
        }
        details.push({ header: "SO", value: "—" });
        return details;
      };

      // Round 1 Matches
      const round1Matches = pairings.map((p, idx) => {
        const buttNum = startBantalan + idx;
        const partA = fallbackList[p.sA - 1];
        const partB = fallbackList[p.sB - 1];

        return {
          id: `aduan-r1-${p.m}`,
          participants: [
            {
              label: `${gelAduan}-${buttNum}A`,
              name: partA ? partA.name : (p.sA <= fallbackList.length ? "TBD" : "BYE"),
              kontingen: partA ? partA.kontingen || "-" : "-",
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
            {
              label: `${gelAduan}-${buttNum}B`,
              name: partB ? partB.name : (p.sB <= fallbackList.length ? "TBD" : "BYE"),
              kontingen: partB ? partB.kontingen || "-" : "-",
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
          ],
        };
      });

      // Buat hierarki seluruh babak
      const rounds = [];
      const ROUND_NAMES: Record<number, string> = {
        16: "Babak 1/16",
        8: "Babak 1/8",
        4: "Perempat Final",
        2: "Semifinal",
        1: "Final",
      };

      let currentCount = baganSize / 2;
      let rIdx = 1;
      rounds.push({
        title: ROUND_NAMES[currentCount] || `Babak ${currentCount * 2} Besar`,
        matches: round1Matches,
      });

      while (currentCount > 1) {
        currentCount = currentCount / 2;
        rIdx++;
        const nextMatches = Array.from({ length: currentCount }, (_, mIdx) => ({
          id: `aduan-r${rIdx}-${mIdx + 1}`,
          participants: [
            {
              label: "",
              name: "",
              kontingen: "-",
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
            {
              label: "",
              name: "",
              kontingen: "-",
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
          ],
        }));

        rounds.push({
          title: ROUND_NAMES[currentCount] || `Babak ${currentCount * 2} Besar`,
          matches: nextMatches,
        });
      }

      parsedAduanData = {
        baganSize,
        rounds,
        juara3Match: {
          id: "aduan-bronze",
          participants: [
            { label: "", name: "", kontingen: "-", totalScore: "-", details: buildEmptyDetails(), isWinner: false },
            { label: "", name: "", kontingen: "-", totalScore: "-", details: buildEmptyDetails(), isWinner: false },
          ],
        },
        championName: "",
        championKontingen: "",
        juara2Name: "",
        juara2Kontingen: "",
        juara3Name: "",
        juara3Kontingen: "",
      };
    }

    const responseData = {
      success: true,
      category: {
        id: category.id,
        slug: category.slug,
        name: category.name,
        showKualifikasi: Boolean(category.showKualifikasi),
        showEliminasi: effectiveShowEliminasi,
        showAduan: effectiveShowAduan,
        arrowKualifikasi: numArrowsKual,
        arrowEliminasi: numArrowsElim,
        arrowAduan: category.arrowAduan || 3,
        rambahanKualifikasi: numRambahanKual,
        rambahanEliminasi: numRambahanElim,
        quotaEliminasi: category.quotaEliminasi || 32,
        quotaAduan,
      },
      categories: allCategories.map((c) => {
        const isCU9 = (c.slug || "").toLowerCase().includes("u9") || (c.name || "").toLowerCase().includes("u9");
        return {
          id: c.id,
          slug: c.slug,
          name: c.name,
          showKualifikasi: Boolean(c.showKualifikasi),
          showEliminasi: !isCU9 && c.isEliminasiLocked === false && Boolean(c.showEliminasi),
          showAduan: !isCU9 && c.isAduanLocked === false && Boolean(c.showAduan),
        };
      }),
      parsedPendaftarData,
      parsedPesertaData,
      parsedEliminasiData,
      parsedAduanData: effectiveShowAduan ? parsedAduanData : null,
    };

    // Simpan ke Cache In-Memory
    viewerCache.set(slugKey, { data: responseData, timestamp: Date.now() });

    return c.json(responseData);
  } catch (error: any) {
    console.error("❌ [Scores Viewer Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
