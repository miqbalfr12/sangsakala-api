import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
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
} from "../../db/schema";
import { calculateRambahanScores } from "../../lib/scoring";
import { enqueueGasSync } from "../../workers/gas-sync.worker";
import { verifyAccessToken } from "../../lib/jwt";
import bcrypt from "bcryptjs";
import { eq, and, sql, desc, asc, or, inArray } from "drizzle-orm";
import { buildAduanRoundsPlan } from "../../lib/aduanPlan";
import { getActiveEvent } from "../admin/_helpers";
import { invalidateViewerCache } from "./cache";

export const inputRouter = new Hono();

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
    const decoded = verifyAccessToken(token);
    if (decoded) {
      return { authorized: true, name: decoded.name || "Admin" };
    }
  }

  if (!pin) {
    return { authorized: false, name: "" };
  }

  const cleanPin = pin.trim();
  const MASTER_PIN = process.env.MASTER_PIN || "082026";
  if (cleanPin === MASTER_PIN) {
    return { authorized: true, name: "Admin Master (Bypass)" };
  }

  const panitiaList = await db.query.panitiaUsers.findMany({
    where: eq(panitiaUsers.status, "active"),
  });

  for (const user of panitiaList) {
    if (user.role === "data-entry" || user.role === "master" || user.role === "admin") {
      if (user.pinHash && (await bcrypt.compare(cleanPin, user.pinHash))) {
        return { authorized: true, name: user.name };
      }
    }
  }

  return { authorized: false, name: "" };
}

inputRouter.post("/input", async (c) => {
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
      headers: {
        "Content-Type": "application/json",
        "x-socket-secret": process.env.SOCKET_SECRET || "SANGSAKALA_SECRET",
      },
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
