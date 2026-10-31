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
import {
  calculateRambahanScores,
  compareAduanTieBreaker,
  compareTieBreaker,
  type TargetFaceType,
} from "../../lib/scoring";
import { autoAdvanceAduanBracket } from "../../lib/aduanAdvance";
import { verifyAccessToken } from "../../lib/jwt";
import { verifyPanitiaAccess } from "../../lib/auth-helper";
import bcrypt from "bcryptjs";
import { eq, and, sql, desc, asc, or, inArray, ilike } from "drizzle-orm";
import { buildAduanRoundsPlan } from "../../lib/aduanPlan";
import { getActiveEvent, isUUID } from "../admin/_helpers";
import { invalidateViewerCache } from "./cache";

export const inputRouter = new Hono();

// Schema Input Skor (Mendukung single rambahan atau multi-rambahan batch)
const rambahanItemSchema = z.object({
  rambahan: z.coerce.number().min(1),
  scores: z.array(z.string()).min(1),
});

const inputScoreSchema = z.object({
  pin: z.string().optional(),
  queueId: z.string().optional(),
  dataEntryName: z.string().default("Data-Entry"),
  idPeserta: z.string().min(1, "ID Peserta wajib diisi"),
  kategori: z.string().min(1, "Kategori wajib diisi"),
  tahapan: z.string().min(1, "Tahapan wajib diisi"),
  rambahan: z.preprocess((val) => {
    if (typeof val === "number") return val;
    if (!val) return undefined;
    const match = String(val).match(/\d+/);
    return match ? parseInt(match[0], 10) : undefined;
  }, z.number().min(1).optional()),
  scores: z.array(z.string()).optional(),
  rambahans: z.array(rambahanItemSchema).optional(),
  photoUrl: z.string().optional(),
  queueRowIndex: z.any().optional(),
});

// ========================================================
// 1. GET /scores/participant (Ambil Matriks Seluruh Rambahan)
// ========================================================
inputRouter.get("/participant", async (c) => {
  try {
    const idPeserta = c.req.query("idPeserta") || c.req.query("id") || "";
    const kategoriSlug = c.req.query("kategori") || "";
    const tahapanQuery = c.req.query("tahapan") || c.req.query("tahap") || "KUALIFIKASI";

    if (!idPeserta) {
      return c.json({ success: false, message: "Parameter idPeserta wajib diisi" }, 400);
    }

    const eventParam = c.req.query("event") || c.req.query("eventSlug") || c.req.header("x-event-slug");
    const reqHost = c.req.header("x-forwarded-host") || c.req.header("host") || "";
    const reqReferer = c.req.header("referer") || "";

    let resolvedEventSlug = eventParam;
    if (!resolvedEventSlug && (reqHost || reqReferer)) {
      const targetStr = `${reqHost} ${reqReferer}`.toLowerCase();
      if (targetStr.includes("selekcab") || targetStr.includes("scoring-day") || targetStr.includes("sdsg")) {
        resolvedEventSlug = "scoring-day-selekcab-garut-2026";
      } else if (targetStr.includes("indonesia-horsebow-competition") || targetStr.includes("ihc")) {
        resolvedEventSlug = "indonesia-horsebow-competition-2026";
      }
    }

    let targetEvent: any = null;
    if (resolvedEventSlug && resolvedEventSlug !== "ALL") {
      const isEvUuid = isUUID(resolvedEventSlug);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, resolvedEventSlug) : eq(events.slug, resolvedEventSlug.trim()),
      });
    }
    if (!targetEvent) {
      targetEvent = await getActiveEvent();
    }

    const cleanId = idPeserta.trim();
    const isUuid = isUUID(cleanId);
    const partConditions = [
      isUuid
        ? or(eq(participants.id, cleanId), eq(participants.uniqueId, cleanId))
        : or(eq(participants.uniqueId, cleanId), ilike(participants.name, cleanId)),
    ];
    if (targetEvent) {
      partConditions.push(eq(participants.eventId, targetEvent.id));
    }

    let participant = await db.query.participants.findFirst({
      where: and(...partConditions),
    });

    if (!participant) {
      return c.json({ success: false, message: `Peserta "${idPeserta}" tidak ditemukan` }, 404);
    }

    // Cari Kategori - Utamakan kategori yang terikat pada targetEvent aktif
    let category = null;
    if (kategoriSlug) {
      const katClean = kategoriSlug.toLowerCase().trim();
      const isKatUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(katClean);
      
      if (isKatUuid) {
        category = await db.query.eventCategories.findFirst({
          where: eq(eventCategories.id, katClean),
        });
      } else {
        if (targetEvent) {
          category = await db.query.eventCategories.findFirst({
            where: and(
              eq(eventCategories.eventId, targetEvent.id),
              or(eq(eventCategories.slug, katClean), eq(eventCategories.name, kategoriSlug))
            ),
          });
        }
        if (!category) {
          category = await db.query.eventCategories.findFirst({
            where: or(eq(eventCategories.slug, katClean), eq(eventCategories.name, kategoriSlug)),
          });
        }
      }
    }

    // Jika kategori belum ditemukan, ambil langsung dari relasi kategori peserta
    if (!category && participant) {
      const pCat = await db.query.participantCategories.findFirst({
        where: eq(participantCategories.participantId, participant.id),
      });
      if (pCat) {
        category = await db.query.eventCategories.findFirst({
          where: eq(eventCategories.id, pCat.categoryId),
        });
      }
    }

    if (!category) {
      return c.json({ success: false, message: "Kategori lomba peserta tidak ditemukan" }, 404);
    }

    // Tentukan Tahap
    const upperTahap = tahapanQuery.toUpperCase();
    const isAduan = upperTahap.includes("ADUAN");
    const isElim = upperTahap.includes("ELIM");
    let tahap = isAduan ? "ADUAN" : isElim ? "ELIMINASI" : "KUALIFIKASI";
    let aduanRoundName = "";
    if (isAduan) {
      const matchRound = tahapanQuery.match(/aduan\s*-\s*([^-]+)/i);
      if (matchRound && matchRound[1]) {
        aduanRoundName = matchRound[1].trim();
        tahap = `ADUAN - ${aduanRoundName}`;
      }
    }

    // Konfigurasi dinamis
    const numRambahan = isAduan
      ? (category.rambahanAduan || 2)
      : isElim
      ? (category.rambahanEliminasi || 6)
      : (category.rambahanKualifikasi || 6);

    const numArrows = isAduan
      ? (category.arrowAduan || 6)
      : isElim
      ? (category.arrowEliminasi || 6)
      : (category.arrowKualifikasi || 6);

    // Ambil semua skor tersimpan
    const records = await db.query.scoreRecords.findMany({
      where: and(
        eq(scoreRecords.participantId, participant.id),
        eq(scoreRecords.categoryId, category.id),
        isAduan
          ? (aduanRoundName
              ? or(eq(scoreRecords.tahap, tahap), ilike(scoreRecords.tahap, `%${aduanRoundName}%`))
              : ilike(scoreRecords.tahap, "%ADUAN%"))
          : eq(scoreRecords.tahap, tahap)
      ),
      orderBy: [asc(scoreRecords.rambahanNumber)],
    });

    const recordMap = new Map<number, typeof records[0]>();
    for (const r of records) {
      recordMap.set(r.rambahanNumber, r);
    }

    let cumulativeTotal = 0;
    let totalJmlPlus = 0;
    let totalJml6 = 0;
    let totalJml5 = 0;
    let firstUnfilledRambahan: number | null = null;

    const rambahanList = [];
    for (let r = 1; r <= numRambahan; r++) {
      const rec = recordMap.get(r);
      if (rec) {
        cumulativeTotal += rec.total || 0;
        totalJmlPlus += rec.jmlPlus || 0;
        totalJml6 += rec.jml6 || 0;
        totalJml5 += rec.jml5 || 0;
        rambahanList.push({
          rambahan: r,
          scores: rec.scores || [],
          total: rec.total || 0,
          jmlPlus: rec.jmlPlus || 0,
          jml6: rec.jml6 || 0,
          jml5: rec.jml5 || 0,
          photoUrl: rec.photoUrl || null,
          createdAt: rec.createdAt,
          isFilled: true,
        });
      } else {
        if (firstUnfilledRambahan === null) {
          firstUnfilledRambahan = r;
        }
        rambahanList.push({
          rambahan: r,
          scores: [],
          total: 0,
          jmlPlus: 0,
          jml6: 0,
          jml5: 0,
          photoUrl: null,
          createdAt: null,
          isFilled: false,
        });
      }
    }

    return c.json({
      success: true,
      participant: {
        id: participant.id,
        uniqueId: participant.uniqueId,
        name: participant.name,
        kontingen: participant.kontingen || participant.asalSekolah || "-",
      },
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        rambahanKualifikasi: category.rambahanKualifikasi || 6,
        rambahanEliminasi: category.rambahanEliminasi || 6,
        arrowKualifikasi: category.arrowKualifikasi || 6,
        arrowEliminasi: category.arrowEliminasi || 6,
      },
      tahap,
      numRambahan,
      numArrows,
      rambahans: rambahanList,
      cumulativeTotal,
      totalJmlPlus,
      totalJml6,
      totalJml5,
      firstUnfilledRambahan: firstUnfilledRambahan ?? 1,
      allFilled: firstUnfilledRambahan === null,
    });
  } catch (err: any) {
    console.error("❌ [Get Participant Scores Error]:", err);
    return c.json({ success: false, message: err.message || "Internal server error" }, 500);
  }
});

// ========================================================
// 2. GET /scores/search-participants (Cari Peserta Koreksi)
// ========================================================
inputRouter.get("/search-participants", async (c) => {
  try {
    const q = (c.req.query("q") || "").trim();
    if (!q || q.length < 2) {
      return c.json({ success: true, data: [] });
    }

    const eventParam = c.req.query("event") || c.req.query("eventSlug") || c.req.header("x-event-slug");
    let targetEvent: any = null;
    if (eventParam && eventParam !== "ALL") {
      const isEvUuid = isUUID(eventParam);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }

    const searchCondition = or(ilike(participants.name, `%${q}%`), ilike(participants.uniqueId, `%${q}%`));
    const whereClause = targetEvent
      ? and(searchCondition, eq(participants.eventId, targetEvent.id))
      : searchCondition;

    const matchedParts = await db.query.participants.findMany({
      where: whereClause,
      limit: 15,
    });

    const partIds = matchedParts.map((p) => p.id);
    const pCats = partIds.length > 0
      ? await db.query.participantCategories.findMany({
          where: inArray(participantCategories.participantId, partIds),
        })
      : [];

    const allCats = await db.query.eventCategories.findMany();
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) catMap.set(cat.id, cat);

    const pCatMap = new Map<string, typeof allCats[0]>();
    for (const pc of pCats) {
      const c = catMap.get(pc.categoryId);
      if (c) pCatMap.set(pc.participantId, c);
    }

    const results = matchedParts.map((p) => {
      const cat = pCatMap.get(p.id);
      return {
        id: p.id,
        uniqueId: p.uniqueId,
        name: p.name,
        kontingen: p.kontingen || p.asalSekolah || "-",
        kategoriSlug: cat ? cat.slug : "",
        kategoriNama: cat ? cat.name : "",
      };
    });

    return c.json({ success: true, data: results });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});

// Helper Verifikasi Akses Data-Entry (Task S1.5: Enforce strict RBAC & fail-fast)
async function verifyDataEntryAccess(c: any, pin?: string): Promise<{ authorized: boolean; name: string }> {
  const authHeader = c.req.header("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    const decoded = verifyAccessToken(token);
    const allowedRoles = ["master", "admin", "data-entry", "runner_admin"];
    if (decoded && allowedRoles.includes((decoded.role || "").toLowerCase())) {
      return { authorized: true, name: decoded.name || "Admin" };
    }
    // Jika token ada namun role tidak sah, tolak langsung
    if (decoded) {
      return { authorized: false, name: "" };
    }
  }

  if (!pin) {
    return { authorized: false, name: "" };
  }

  const cleanPin = pin.trim();
  const isProd = process.env.NODE_ENV === "production";
  const MASTER_PIN = process.env.MASTER_PIN || (isProd ? null : "082026");
  if (MASTER_PIN && cleanPin === MASTER_PIN) {
    return { authorized: true, name: "Admin Master (Bypass)" };
  }

  // Gunakan verifyPanitiaAccess dengan compound caching dan rate-limiting IP (Task S1.2)
  const authResult = await verifyPanitiaAccess(c, "data-entry", cleanPin);
  if (authResult.authorized) {
    return { authorized: true, name: authResult.userName };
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

    // Bangun daftar rambahan yang akan diproses (mendukung single atau multi-rambahan batch)
    const rambahansToProcess: { rambahan: number; scores: string[] }[] = [];
    if (data.rambahans && Array.isArray(data.rambahans) && data.rambahans.length > 0) {
      for (const item of data.rambahans) {
        const cleanScores = (item.scores || []).map((s: any) => String(s).trim()).filter((s: string) => s !== "");
        if (cleanScores.length > 0 && item.rambahan > 0) {
          rambahansToProcess.push({
            rambahan: item.rambahan,
            scores: cleanScores,
          });
        }
      }
    } else if (data.rambahan && data.scores && Array.isArray(data.scores)) {
      const cleanScores = data.scores.map((s: any) => String(s).trim()).filter((s: string) => s !== "");
      if (cleanScores.length > 0) {
        rambahansToProcess.push({
          rambahan: data.rambahan,
          scores: cleanScores,
        });
      }
    }

    if (rambahansToProcess.length === 0) {
      return c.json({ success: false, message: "Skor anak panah wajib diisi minimal untuk 1 rambahan" }, 400);
    }

    // Cari Event & Kategori secara dinamis (Multi-Event Aware)
    const eventParam = (body as any)?.eventSlug || (body as any)?.eventId || c.req.query("event") || c.req.query("eventSlug");
    let event: any = null;
    if (eventParam) {
      const isEvUuid = isUUID(eventParam);
      event = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }
    if (!event) {
      event = await getActiveEvent();
    }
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

    // Cari Peserta khusus di event ini (mendukung uniqueId seperti P-AB3RLA ataupun UUID participantId)
    const isIdUuid = isUUID(data.idPeserta);
    let participant = await db.query.participants.findFirst({
      where: and(
        isIdUuid
          ? or(eq(participants.id, data.idPeserta), eq(participants.uniqueId, data.idPeserta))
          : eq(participants.uniqueId, data.idPeserta),
        eq(participants.eventId, event.id)
      ),
    });
    if (!participant) {
      return c.json({ success: false, message: `Peserta "${data.idPeserta}" tidak ditemukan pada event ini` }, 404);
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

    const rawIp = c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "";
    const ipAddress = rawIp ? rawIp.split(",")[0]?.trim() || undefined : undefined;
    const processedResults = [];

    // 1. Eksekusi Seluruh Mutasi Database dalam Transaksi Atomik (Anti Partial-Write)
    await db.transaction(async (tx) => {
      // 🔒 Task S1.8: Pessimistic Row-Level Lock pada participant untuk mengeliminasi race condition konkurensi skor simultan
      await tx.execute(sql`SELECT id FROM ${participants} WHERE ${participants.id} = ${participant.id} FOR UPDATE`);

      // A. Simpan ke Tabel score_records & Catat Audit Log per Rambahan
      for (const item of rambahansToProcess) {
        const calc = calculateRambahanScores(
          item.scores,
          (category.targetFaceType as TargetFaceType) || "RING_6",
          category.innerBullseyeVal
        );

        // Cek apakah skor untuk rambahan ini sudah pernah ada sebelumnya
        const existingRecord = await tx.query.scoreRecords.findFirst({
          where: and(
            eq(scoreRecords.participantId, participant.id),
            eq(scoreRecords.categoryId, category.id),
            eq(scoreRecords.tahap, tahap),
            eq(scoreRecords.rambahanNumber, item.rambahan)
          ),
        });

        const isEdit = !!existingRecord;

        // Hapus skor lama jika ada
        await tx
          .delete(scoreRecords)
          .where(
            and(
              eq(scoreRecords.participantId, participant.id),
              eq(scoreRecords.categoryId, category.id),
              eq(scoreRecords.tahap, tahap),
              eq(scoreRecords.rambahanNumber, item.rambahan)
            )
          );

        // Simpan record baru dengan seluruh kolom panah multi-target (1..10)
        await tx.insert(scoreRecords).values({
          participantId: participant.id,
          eventId: event.id,
          categoryId: category.id,
          tahap,
          rambahanNumber: item.rambahan,
          scores: item.scores,
          total: calc.total,
          jmlPlus: calc.jmlPlus,
          jml10: calc.jml10,
          jml9: calc.jml9,
          jml8: calc.jml8,
          jml7: calc.jml7,
          jml6: calc.jml6,
          jml5: calc.jml5,
          jml4: calc.jml4,
          jml3: calc.jml3,
          jml2: calc.jml2,
          jml1: calc.jml1,
          photoUrl: data.photoUrl,
        });

        // Audit Log Activity (Diferensiasi input_score vs edit_score)
        await tx.insert(activityLogs).values({
          action: isEdit ? "edit_score" : "input_score",
          userName: finalDataEntryName,
          ipAddress,
          detail: {
            idPeserta: data.idPeserta,
            namaPeserta: participant.name,
            kategori: category.slug,
            tahap,
            tahapan: data.tahapan,
            rambahan: item.rambahan,
            isEdit,
            previousScores: existingRecord?.scores || null,
            previousTotal: existingRecord?.total || null,
            newScores: item.scores,
            newTotal: calc.total,
            jmlPlus: calc.jmlPlus,
            jml10: calc.jml10,
            jml9: calc.jml9,
            jml8: calc.jml8,
            jml7: calc.jml7,
            jml6: calc.jml6,
            jml5: calc.jml5,
            jml4: calc.jml4,
            jml3: calc.jml3,
            jml2: calc.jml2,
            jml1: calc.jml1,
            enteredBy: finalDataEntryName,
          },
        });

        processedResults.push({
          rambahan: item.rambahan,
          scores: item.scores,
          total: calc.total,
          jmlPlus: calc.jmlPlus,
          jml10: calc.jml10,
          jml9: calc.jml9,
          jml8: calc.jml8,
          jml7: calc.jml7,
          jml6: calc.jml6,
          jml5: calc.jml5,
          jml4: calc.jml4,
          jml3: calc.jml3,
          jml2: calc.jml2,
          jml1: calc.jml1,
          isEdit,
        });
      }

      // B. Update Status di Tabel score_queue (Menjadi DONE)
      const primaryResult = processedResults[0];
      let updatedQueue = false;
      if (data.queueId) {
        const result = await tx
          .update(scoreQueue)
          .set({
            status: "DONE",
            dataEntryName: finalDataEntryName,
            scores: primaryResult?.scores || [],
            totalRambahan: primaryResult?.total || 0,
            jmlPlus: primaryResult?.jmlPlus || 0,
            jml10: primaryResult?.jml10 || 0,
            jml9: primaryResult?.jml9 || 0,
            jml8: primaryResult?.jml8 || 0,
            jml7: primaryResult?.jml7 || 0,
            jml6: primaryResult?.jml6 || 0,
            jml5: primaryResult?.jml5 || 0,
            jml4: primaryResult?.jml4 || 0,
            jml3: primaryResult?.jml3 || 0,
            jml2: primaryResult?.jml2 || 0,
            jml1: primaryResult?.jml1 || 0,
            completedAt: new Date(),
          })
          .where(eq(scoreQueue.id, data.queueId))
          .returning();
        if (result.length > 0) updatedQueue = true;
      }

      if (!updatedQueue) {
        // Cari antrean PENDING yang cocok untuk peserta ini (FIFO)
        const matchingQueues = await tx.query.scoreQueue.findMany({
          where: and(
            eq(scoreQueue.participantId, participant.id),
            eq(scoreQueue.status, "PENDING")
          ),
          orderBy: [asc(scoreQueue.createdAt)],
        });

        if (matchingQueues.length > 0) {
          await tx
            .update(scoreQueue)
            .set({
              status: "DONE",
              dataEntryName: finalDataEntryName,
              scores: primaryResult?.scores || [],
              totalRambahan: primaryResult?.total || 0,
              jmlPlus: primaryResult?.jmlPlus || 0,
              jml10: primaryResult?.jml10 || 0,
              jml9: primaryResult?.jml9 || 0,
              jml8: primaryResult?.jml8 || 0,
              jml7: primaryResult?.jml7 || 0,
              jml6: primaryResult?.jml6 || 0,
              jml5: primaryResult?.jml5 || 0,
              jml4: primaryResult?.jml4 || 0,
              jml3: primaryResult?.jml3 || 0,
              jml2: primaryResult?.jml2 || 0,
              jml1: primaryResult?.jml1 || 0,
              completedAt: new Date(),
            })
            .where(eq(scoreQueue.id, matchingQueues[0]!.id));
        }
      }

      // C. Update / Recalculate Klasemen (Rankings) atau Aduan Matches
      if (aduanRoundName) {
        const activeMatch = await tx.query.aduanMatches.findFirst({
          where: and(
            eq(aduanMatches.categoryId, category.id),
            or(
              eq(aduanMatches.round, aduanRoundName),
              ilike(aduanMatches.round, `%${aduanRoundName}%`)
            ),
            or(
              eq(aduanMatches.participantAId, participant.id),
              eq(aduanMatches.participantBId, participant.id)
            )
          ),
        });

        if (activeMatch) {
          const pAId = activeMatch.participantAId;
          const pBId = activeMatch.participantBId;

          // Query aggregate akumulasi seluruh panah untuk Atlet A
          const aggA = pAId
            ? await tx
                .select({
                  total: sql<number>`COALESCE(SUM(${scoreRecords.total}), 0)::int`,
                  jmlPlus: sql<number>`COALESCE(SUM(${scoreRecords.jmlPlus}), 0)::int`,
                  jml10: sql<number>`COALESCE(SUM(${scoreRecords.jml10}), 0)::int`,
                  jml9: sql<number>`COALESCE(SUM(${scoreRecords.jml9}), 0)::int`,
                  jml8: sql<number>`COALESCE(SUM(${scoreRecords.jml8}), 0)::int`,
                  jml7: sql<number>`COALESCE(SUM(${scoreRecords.jml7}), 0)::int`,
                  jml6: sql<number>`COALESCE(SUM(${scoreRecords.jml6}), 0)::int`,
                  jml5: sql<number>`COALESCE(SUM(${scoreRecords.jml5}), 0)::int`,
                  jml4: sql<number>`COALESCE(SUM(${scoreRecords.jml4}), 0)::int`,
                  jml3: sql<number>`COALESCE(SUM(${scoreRecords.jml3}), 0)::int`,
                  jml2: sql<number>`COALESCE(SUM(${scoreRecords.jml2}), 0)::int`,
                  jml1: sql<number>`COALESCE(SUM(${scoreRecords.jml1}), 0)::int`,
                })
                .from(scoreRecords)
                .where(
                  and(
                    eq(scoreRecords.participantId, pAId),
                    eq(scoreRecords.categoryId, category.id),
                    eq(scoreRecords.tahap, tahap)
                  )
                )
            : [];

          // Query aggregate akumulasi seluruh panah untuk Atlet B
          const aggB = pBId
            ? await tx
                .select({
                  total: sql<number>`COALESCE(SUM(${scoreRecords.total}), 0)::int`,
                  jmlPlus: sql<number>`COALESCE(SUM(${scoreRecords.jmlPlus}), 0)::int`,
                  jml10: sql<number>`COALESCE(SUM(${scoreRecords.jml10}), 0)::int`,
                  jml9: sql<number>`COALESCE(SUM(${scoreRecords.jml9}), 0)::int`,
                  jml8: sql<number>`COALESCE(SUM(${scoreRecords.jml8}), 0)::int`,
                  jml7: sql<number>`COALESCE(SUM(${scoreRecords.jml7}), 0)::int`,
                  jml6: sql<number>`COALESCE(SUM(${scoreRecords.jml6}), 0)::int`,
                  jml5: sql<number>`COALESCE(SUM(${scoreRecords.jml5}), 0)::int`,
                  jml4: sql<number>`COALESCE(SUM(${scoreRecords.jml4}), 0)::int`,
                  jml3: sql<number>`COALESCE(SUM(${scoreRecords.jml3}), 0)::int`,
                  jml2: sql<number>`COALESCE(SUM(${scoreRecords.jml2}), 0)::int`,
                  jml1: sql<number>`COALESCE(SUM(${scoreRecords.jml1}), 0)::int`,
                })
                .from(scoreRecords)
                .where(
                  and(
                    eq(scoreRecords.participantId, pBId),
                    eq(scoreRecords.categoryId, category.id),
                    eq(scoreRecords.tahap, tahap)
                  )
                )
            : [];

          const recA = aggA[0] || { total: 0 };
          const recB = aggB[0] || { total: 0 };

          const updateData: any = {
            scoreA: recA.total,
            scoreB: recB.total,
          };

          if (pAId && pBId) {
            // Evaluasi pemenang via Tie-Breaker Multi-Target Face
            const evalRes = compareAduanTieBreaker(
              recA,
              recB,
              (category.targetFaceType as TargetFaceType) || "RING_6"
            );

            if (evalRes.winner === "A") {
              updateData.winnerId = pAId;
              updateData.status = "DONE";
              await autoAdvanceAduanBracket(category.id, activeMatch.matchNumber, pAId, pBId, tx);
            } else if (evalRes.winner === "B") {
              updateData.winnerId = pBId;
              updateData.status = "DONE";
              await autoAdvanceAduanBracket(category.id, activeMatch.matchNumber, pBId, pAId, tx);
            } else {
              // Seri mutlak - tandai butuh shootoff
              updateData.winnerId = null;
              updateData.status = "PENDING";
            }
          } else if (pAId && !pBId) {
            // Menang BYE untuk Atlet A
            updateData.winnerId = pAId;
            updateData.status = "DONE";
            await autoAdvanceAduanBracket(category.id, activeMatch.matchNumber, pAId, null, tx);
          } else if (!pAId && pBId) {
            // Menang BYE untuk Atlet B
            updateData.winnerId = pBId;
            updateData.status = "DONE";
            await autoAdvanceAduanBracket(category.id, activeMatch.matchNumber, pBId, null, tx);
          }

          await tx.update(aduanMatches).set(updateData).where(eq(aduanMatches.id, activeMatch.id));
        }
      } else {
        await updateCategoryRankings(event.id, category.id, tahap, category.quotaEliminasi || 32, tx);
      }
    });

    // 🚀 Invalidate Cache In-Memory API secara instan saat data entry/runner memasukkan skor baru
    invalidateViewerCache(category.slug);
    if (event?.slug) {
      invalidateViewerCache(category.slug, event.slug);
    }

    // 4. Beritahu Socket Server untuk pre-warm & refresh cache livescore ke seluruh client penonton
    const socketUrl = process.env.SOCKET_URL || process.env.INTERNAL_SOCKET_URL || "https://socket.sangsakala.com";
    fetch(`${socketUrl}/clear-cache`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-socket-secret": process.env.SOCKET_SECRET || "SANGSAKALA_SECRET",
      },
      body: JSON.stringify({
        kategori: category.slug,
        kategoriSlug: category.slug,
        kategoriName: category.name,
        event: event?.slug || "default",
      }),
    }).catch(() => {});

    return c.json({
      success: true,
      message: "Skor berhasil disimpan dan klasemen diperbarui",
      processedRambahans: processedResults,
      totalRambahan: primaryResult?.total || 0,
    });
  } catch (error: any) {
    console.error("❌ [Score Input Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// Helper Fungsi Kalkulasi Ulang Klasemen (Mendukung Seluruh Target Face FESPATI & Tradisional)
export async function updateCategoryRankings(
  eventId: string,
  categoryId: string,
  tahap: string,
  cutoffQuota: number,
  txClient: any = db
) {
  // Ambil profil targetFace category
  const cat = await txClient.query.eventCategories.findFirst({
    where: eq(eventCategories.id, categoryId),
  });
  const targetFace = (cat?.targetFaceType as TargetFaceType) || "RING_6";

  // Ambil total agregat per peserta untuk seluruh deret panah (1..10)
  const records = await txClient
    .select({
      participantId: scoreRecords.participantId,
      totalSkor: sql<number>`COALESCE(SUM(${scoreRecords.total}), 0)::int`,
      totalPlus: sql<number>`COALESCE(SUM(${scoreRecords.jmlPlus}), 0)::int`,
      total10: sql<number>`COALESCE(SUM(${scoreRecords.jml10}), 0)::int`,
      total9: sql<number>`COALESCE(SUM(${scoreRecords.jml9}), 0)::int`,
      total8: sql<number>`COALESCE(SUM(${scoreRecords.jml8}), 0)::int`,
      total7: sql<number>`COALESCE(SUM(${scoreRecords.jml7}), 0)::int`,
      total6: sql<number>`COALESCE(SUM(${scoreRecords.jml6}), 0)::int`,
      total5: sql<number>`COALESCE(SUM(${scoreRecords.jml5}), 0)::int`,
      total4: sql<number>`COALESCE(SUM(${scoreRecords.jml4}), 0)::int`,
      total3: sql<number>`COALESCE(SUM(${scoreRecords.jml3}), 0)::int`,
      total2: sql<number>`COALESCE(SUM(${scoreRecords.jml2}), 0)::int`,
      total1: sql<number>`COALESCE(SUM(${scoreRecords.jml1}), 0)::int`,
    })
    .from(scoreRecords)
    .where(
      and(
        eq(scoreRecords.eventId, eventId),
        eq(scoreRecords.categoryId, categoryId),
        eq(scoreRecords.tahap, tahap)
      )
    )
    .groupBy(scoreRecords.participantId);

  // Ambil ranking lama tahap ini untuk mempertahankan hasil Shoot-off jika sudah pernah diinput
  const existingRankings = await txClient
    .select()
    .from(rankings)
    .where(
      and(
        eq(rankings.eventId, eventId),
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap)
      )
    );
  const existingMap = new Map(existingRankings.map((rk: any) => [rk.participantId, rk]));

  // Bersihkan ranking lama tahap ini
  await txClient
    .delete(rankings)
    .where(
      and(
        eq(rankings.eventId, eventId),
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap)
      )
    );

  // Urutkan records menggunakan compareTieBreaker sesuai hierarki targetFace
  records.sort((a: any, b: any) => {
    const diff = compareTieBreaker(a, b, targetFace);
    if (diff !== 0) return diff;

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

    // Cek apakah skor seri persis dengan tetangga menggunakan compareTieBreaker
    const isTiedWithPrev = prev && compareTieBreaker(prev, r, targetFace) === 0;
    const isTiedWithNext = next && compareTieBreaker(next, r, targetFace) === 0;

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
      jml10: r.total10,
      jml9: r.total9,
      jml8: r.total8,
      jml7: r.total7,
      jml6: r.total6,
      jml5: r.total5,
      jml4: r.total4,
      jml3: r.total3,
      jml2: r.total2,
      jml1: r.total1,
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
    await txClient.insert(rankings).values(newRankingsBatch);
  }
}

// 2. GET /scores/rankings/:categoryId (Lihat Klasemen Resmi)
