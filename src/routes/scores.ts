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
} from "../db/schema";
import { calculateRambahanScores } from "../lib/scoring";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { verifyAccessToken } from "../lib/jwt";
import bcrypt from "bcryptjs";
import { eq, and, sql, desc, asc } from "drizzle-orm";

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

    // Tentukan Tahap (KUALIFIKASI / ELIMINASI)
    const upperTahap = data.tahapan.toUpperCase();
    const tahap = upperTahap.includes("ELIM") ? "ELIMINASI" : "KUALIFIKASI";

    // 1. Simpan ke Tabel score_records (Arsip Nilai per Rambahan)
    await db.insert(scoreRecords).values({
      participantId: participant.id,
      eventId: event.id,
      categoryId: category.id,
      tahap,
      rambahanNumber: data.rambahan,
      scores: calc.numericScores,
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

    // 3. Update / Recalculate Klasemen (Rankings) untuk Kategori Ini
    await updateCategoryRankings(event.id, category.id, tahap, category.quotaEliminasi || 32);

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

  // Simpan ranking baru berurutan
  let currentRank = 1;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const prev = i > 0 ? records[i - 1] : null;
    const next = i < records.length - 1 ? records[i + 1] : null;

    // Cek apakah seri persis dengan tetangga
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

    // Perlu Shoot-Off jika seri di batas cutoff kuota lolos (misal ranking 32 & 33)
    const needsShootoff =
      (isTiedWithPrev || isTiedWithNext) &&
      (currentRank === cutoffQuota || currentRank === cutoffQuota + 1 || currentRank <= 3);

    await db.insert(rankings).values({
      eventId,
      categoryId,
      participantId: r.participantId,
      tahap,
      totalSkor: r.totalSkor,
      jmlPlus: r.totalPlus,
      jml6: r.total6,
      jml5: r.total5,
      rank: currentRank,
      needsShootoff: Boolean(needsShootoff),
    });

    currentRank++;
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

    // Ambil detail nama & kontingen peserta
    const pIds = rankList.map((r) => r.participantId);
    const pList = await db.query.participants.findMany();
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
    const list = await db
      .select({
        id: eventCategories.id,
        slug: eventCategories.slug,
        name: eventCategories.name,
        showKualifikasi: eventCategories.showKualifikasi,
        showEliminasi: eventCategories.showEliminasi,
        showAduan: eventCategories.showAduan,
      })
      .from(eventCategories);

    const stagesMap: Record<string, any> = {};
    for (const item of list) {
      stagesMap[item.slug] = item;
    }

    return c.json({ success: true, stages: stagesMap, list });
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

    return c.json({
      success: true,
      category: {
        id: category.id,
        slug: category.slug,
        name: category.name,
        showKualifikasi: category.showKualifikasi,
        showEliminasi: category.showEliminasi,
        showAduan: category.showAduan,
      },
    });
  } catch (error: any) {
    console.error("❌ [Get Category Stage Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 8. GET /scores/viewer/:categorySlug
// Endpoint komprehensif untuk score-viewer publik (100% PostgreSQL Lokal & Realtime)
// ==========================================
scoresRouter.get("/viewer/:categorySlug", async (c) => {
  try {
    const categorySlug = c.req.param("categorySlug");

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(categorySlug);
    const category = await db.query.eventCategories.findFirst({
      where: isUuid
        ? eq(eventCategories.id, categorySlug)
        : eq(eventCategories.slug, categorySlug),
    });

    if (!category) {
      return c.json({ success: false, message: `Kategori "${categorySlug}" tidak ditemukan` }, 404);
    }

    // 1. Ambil seluruh kategori lomba untuk CategorySwitcher
    const allCategories = await db.query.eventCategories.findMany({
      where: eq(eventCategories.isOfficial, false),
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

    // 5. Ambil scoreRecords per rambahan (skor arrow & total)
    const allScoreRecs = await db.query.scoreRecords.findMany({
      where: eq(scoreRecords.categoryId, category.id),
      orderBy: [asc(scoreRecords.rambahanNumber)],
    });
    const scoreRecordMap = new Map<string, typeof allScoreRecs[0]>();
    allScoreRecs.forEach((sr) => {
      scoreRecordMap.set(`${sr.participantId}-${sr.tahap?.toUpperCase()}-${sr.rambahanNumber}`, sr);
    });

    // 6. Ambil rankings Kualifikasi & Eliminasi
    const catRankings = await db.query.rankings.findMany({
      where: eq(rankings.categoryId, category.id),
      orderBy: [asc(rankings.rank)],
    });
    const kualRankList = catRankings.filter((r) => r.tahap?.toUpperCase() === "KUALIFIKASI");
    const elimRankList = catRankings.filter((r) => r.tahap?.toUpperCase() === "ELIMINASI");

    const numRambahanKual = category.rambahanKualifikasi || 6;
    const numRambahanElim = category.rambahanEliminasi || 6;
    const numArrowsKual = category.arrowKualifikasi || 6;
    const numArrowsElim = category.arrowEliminasi || 6;

    // Helper membuat baris PesertaData
    const buildPesertaDataList = (
      rankList: typeof catRankings,
      tahap: "KUALIFIKASI" | "ELIMINASI",
      numRambahan: number,
      numArrows: number
    ) => {
      // Pastikan hanya peserta berstatus LUNAS yang muncul di tabel
      const activeRankList = rankList.filter((r) => pCatMap.has(r.participantId));

      if (activeRankList.length > 0) {
        return activeRankList.map((r) => {
          const p = partMap.get(r.participantId);
          const pc = pCatMap.get(r.participantId);
          const isKual = tahap === "KUALIFIKASI";
          const gelVal = isKual ? pc?.gelombangKual : (pc?.gelombangElim ?? pc?.gelombangKual);
          const banVal = isKual ? pc?.bantalanKual : (pc?.bantalanElim ?? pc?.bantalanKual);
          const tgtVal = isKual ? pc?.targetKual : (pc?.targetElim ?? pc?.targetKual);
          const gbtVal = isKual ? pc?.gbtKualLabel : (pc?.gbtElimLabel ?? pc?.gbtKualLabel);

          const gel = gelVal ? gelVal.toString() : (gbtVal?.includes("-") ? gbtVal.split("-")[0] : "-");
          const ban = banVal
            ? `${banVal}${tgtVal || ""}`
            : (gbtVal?.includes("-") ? gbtVal.split("-").slice(1).join("-") : "-");
          const gbt = (gbtVal && gbtVal !== "-")
            ? gbtVal
            : (gel !== "-" && ban !== "-" ? `${gel}-${ban}` : "-");

          const rambahanData = [];
          for (let num = 1; num <= numRambahan; num++) {
            const rec = scoreRecordMap.get(`${r.participantId}-${tahap}-${num}`);
            const rawArrows = rec?.scores || [];
            const arrows = Array.from({ length: numArrows }, (_, idx) => {
              const val = rawArrows[idx];
              return val !== undefined && val !== null && val !== "" ? val : "-";
            });
            rambahanData.push({
              nomor: num,
              arrows,
              totalRambahan: rec ? rec.total : "-",
            });
          }

          return {
            gelombang: gel,
            bantalan: ban,
            gbt,
            nama: p?.name || "-",
            kontingen: p?.kontingen || "-",
            totalSkor: r.totalSkor !== null && r.totalSkor !== undefined ? r.totalSkor : "-",
            rank: r.rank ? r.rank.toString() : "-",
            rambahanData,
          };
        });
      }

      // Jika belum ada ranking, tampilkan seluruh peserta terdaftar
      return pCats.map((pc) => {
        const p = partMap.get(pc.participantId);
        const isKual = tahap === "KUALIFIKASI";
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
          rambahanData.push({
            nomor: num,
            arrows: Array(numArrows).fill("-"),
            totalRambahan: "-",
          });
        }

        return {
          gelombang: gel,
          bantalan: ban,
          gbt,
          nama: p?.name || "-",
          kontingen: p?.kontingen || "-",
          totalSkor: "-",
          rank: "-",
          rambahanData,
        };
      });
    };

    const parsedPesertaData = buildPesertaDataList(kualRankList, "KUALIFIKASI", numRambahanKual, numArrowsKual);
    const parsedEliminasiData = elimRankList.length > 0
      ? buildPesertaDataList(elimRankList, "ELIMINASI", numRambahanElim, numArrowsElim)
      : [];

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

      for (const m of matches) {
        const pA = m.participantAId ? partMap.get(m.participantAId) : null;
        const pB = m.participantBId ? partMap.get(m.participantBId) : null;

        const matchObj = {
          id: m.id,
          participants: [
            {
              label: m.participantAId ? `#${m.matchNumber}A` : "BYE",
              name: pA ? pA.name : (m.participantAId ? "TBD" : "BYE"),
              kontingen: pA ? pA.kontingen || "-" : "-",
              totalScore: m.scoreA !== null ? m.scoreA.toString() : "-",
              details: [],
              isWinner: m.winnerId && m.winnerId === m.participantAId,
            },
            {
              label: m.participantBId ? `#${m.matchNumber}B` : "BYE",
              name: pB ? pB.name : (m.participantBId ? "TBD" : "BYE"),
              kontingen: pB ? pB.kontingen || "-" : "-",
              totalScore: m.scoreB !== null ? m.scoreB.toString() : "-",
              details: [],
              isWinner: m.winnerId && m.winnerId === m.participantBId,
            },
          ],
        };

        const rLower = (m.round || "").toLowerCase();
        if (rLower.includes("juara 3") || rLower.includes("bronze") || rLower.includes("j3")) {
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
    } else {
      const sourceList = elimRankList.length > 0 ? elimRankList : kualRankList;
      if (sourceList.length > 0) {
        const qualified = sourceList.slice(0, quotaAduan);
        const pairings16 = [
          { m: 1, sA: 1, sB: 16 },
          { m: 2, sA: 8, sB: 9 },
          { m: 3, sA: 4, sB: 13 },
          { m: 4, sA: 5, sB: 12 },
          { m: 5, sA: 2, sB: 15 },
          { m: 6, sA: 7, sB: 10 },
          { m: 7, sA: 3, sB: 14 },
          { m: 8, sA: 6, sB: 11 },
        ];

        const initialMatches = pairings16.map((p) => {
          const rankA = qualified[p.sA - 1];
          const rankB = qualified[p.sB - 1];
          const partA = rankA ? partMap.get(rankA.participantId) : null;
          const partB = rankB ? partMap.get(rankB.participantId) : null;

          return {
            id: `match-${p.m}`,
            participants: [
              {
                label: `Seed #${p.sA}`,
                name: partA ? partA.name : (p.sA <= qualified.length ? "TBD" : "BYE"),
                kontingen: partA ? partA.kontingen || "-" : "-",
                totalScore: "-",
                details: [],
                isWinner: false,
              },
              {
                label: `Seed #${p.sB}`,
                name: partB ? partB.name : (p.sB <= qualified.length ? "TBD" : "BYE"),
                kontingen: partB ? partB.kontingen || "-" : "-",
                totalScore: "-",
                details: [],
                isWinner: false,
              },
            ],
          };
        });

        parsedAduanData = {
          baganSize: quotaAduan,
          rounds: [
            {
              title: quotaAduan === 16 ? "Babak 1/8" : "Babak 1/4",
              matches: initialMatches,
            },
          ],
        };
      }
    }

    return c.json({
      success: true,
      category: {
        id: category.id,
        slug: category.slug,
        name: category.name,
        showKualifikasi: Boolean(category.showKualifikasi),
        showEliminasi: Boolean(category.showEliminasi),
        showAduan: Boolean(category.showAduan),
        arrowKualifikasi: numArrowsKual,
        arrowEliminasi: numArrowsElim,
        arrowAduan: category.arrowAduan || 3,
        rambahanKualifikasi: numRambahanKual,
        rambahanEliminasi: numRambahanElim,
        quotaEliminasi: category.quotaEliminasi || 32,
        quotaAduan,
      },
      categories: allCategories.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        showKualifikasi: Boolean(c.showKualifikasi),
        showEliminasi: Boolean(c.showEliminasi),
        showAduan: Boolean(c.showAduan),
      })),
      parsedPendaftarData,
      parsedPesertaData,
      parsedEliminasiData,
      parsedAduanData,
    });
  } catch (error: any) {
    console.error("❌ [Scores Viewer Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
