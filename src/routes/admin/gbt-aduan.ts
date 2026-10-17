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
import { invalidateViewerCache } from "../scores/cache";
import { compareAduanTieBreaker, type TargetFaceType } from "../../lib/scoring";
import { autoAdvanceAduanBracket } from "../../lib/aduanAdvance";
import {
  isUUID,
  getActiveEvent,
  notifyViewerRealtime,
  notifySocketLiveScore,
  normalizeProvince,
  cleanString,
  parseDateToISO,
  normalizeCategorySlug,
  EVENT_SLUG,
} from "./_helpers";

export const gbtAduanRouter = new Hono();

// ==========================================
// 7. UPDATE JUARA LABEL (MANUAL EDIT)
// ==========================================
gbtAduanRouter.post("/gbt/aduan/update-juara", async (c) => {
  try {
    const body = await c.req.json();
    const { pCatId, juaraLabel } = body;
    
    if (!pCatId) {
      return c.json({ success: false, message: "pCatId wajib diisi" }, 400);
    }
    
    await db.update(participantCategories)
      .set({ juaraLabel: juaraLabel || null })
      .where(eq(participantCategories.id, pCatId));
      
    // Audit Trail
    await db.insert(activityLogs).values({
      action: "gbt_update_juara",
      userName: "Admin",
      detail: {
        pCatId,
        juaraLabel: juaraLabel || null,
      },
    }).catch(() => {});

    return c.json({ success: true, message: "Berhasil update juaraLabel" });
  } catch (err: any) {
    console.error("Gagal update juaraLabel:", err);
    return c.json({ success: false, message: "Terjadi kesalahan sistem" }, 500);
  }
});


// ==========================================
// 6. SYNC CERTIFICATE NUMBERS (STRICT EVENT ISOLATION)
// ==========================================
gbtAduanRouter.post("/gbt/aduan/sync-certificates", async (c) => {
  try {
    let body: any = {};
    try {
      body = await c.req.json();
    } catch {
      // no body
    }
    const targetEventId = body.eventId || c.req.query("eventId");
    const targetCategoryId = body.categoryId || c.req.query("categoryId");

    // Tentukan Event Scope: wajib terisolasi ke event tertentu!
    let activeEv: any = null;
    if (targetEventId) {
      activeEv = await db.query.events.findFirst({ where: eq(events.id, targetEventId) });
    } else {
      activeEv = await getActiveEvent();
    }

    if (!activeEv) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    // Ambil kategori hanya untuk event ini saja (mencegah overwrite nomor sertifikat event lain seperti IHC)
    let categoriesRaw = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, activeEv.id),
    });

    if (targetCategoryId) {
      categoriesRaw = categoriesRaw.filter((c) => c.id === targetCategoryId);
    }

    const categories = categoriesRaw.sort((a, b) => {
      const getAgeVal = (n: string) => {
        const s = n.toLowerCase();
        if (s.includes("u9")) return 1;
        if (s.includes("u12")) return 2;
        if (s.includes("u15")) return 3;
        if (s.includes("u18") || s.includes("remaja")) return 4;
        if (s.includes("dewasa") || s.includes("umum") || s.includes("50m")) return 5;
        return 99;
      };
      const getGenderVal = (n: string) => {
        const s = n.toLowerCase();
        if (s.includes("putra") || s.includes("pa")) return 1;
        if (s.includes("putri") || s.includes("pi")) return 2;
        return 3;
      };
      const ageDiff = getAgeVal(a.name) - getAgeVal(b.name);
      if (ageDiff !== 0) return ageDiff;
      const genderDiff = getGenderVal(a.name) - getGenderVal(b.name);
      if (genderDiff !== 0) return genderDiff;
      return a.name.localeCompare(b.name);
    });

    // Offset per event code (SDSG vs IHC)
    const eventOffsetMap = new Map<string, number>();
    let totalSyncedCount = 0;

    const isSelekcab =
      activeEv?.slug?.includes("selekcab") ||
      activeEv?.slug?.includes("scoring-day");
    const certConfig = (activeEv?.config as any)?.certificate;
    const eventCode = certConfig?.eventCode || (isSelekcab ? "SDSG" : "IHC");
    const period = certConfig?.period || (isSelekcab ? "X-2026" : "IX-2026");

    // Process each category inside this isolated event
    for (const cat of categories) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.categoryId, cat.id),
      });

      if (pCats.length === 0) continue;

      const parts = await db.query.participants.findMany({
        where: inArray(participants.id, pCats.map((p) => p.participantId)),
      });
      const partMap = new Map(parts.map((p) => [p.id, p]));

      // Sort pCats based on participant uniqueId
      pCats.sort((a, b) => {
        const pA = partMap.get(a.participantId);
        const pB = partMap.get(b.participantId);
        const idA = pA?.uniqueId || "";
        const idB = pB?.uniqueId || "";
        return idA.localeCompare(idB);
      });

      let currentOffset = eventOffsetMap.get(eventCode) || 0;

      // Assign certificate numbers sequentially
      for (const pCat of pCats) {
        const p = partMap.get(pCat.participantId);
        if (!p) continue;

        currentOffset++;
        totalSyncedCount++;
        const seqNum = currentOffset.toString().padStart(3, "0");
        const cleanId = (p.uniqueId || "").startsWith("P-") ? p.uniqueId : `P-${p.uniqueId || ""}`;
        const certNum = `${seqNum}/${eventCode}/${cleanId}/${period}`;

        await db
          .update(participantCategories)
          .set({ certificateNumber: certNum })
          .where(eq(participantCategories.id, pCat.id));
      }

      eventOffsetMap.set(eventCode, currentOffset);
    }

    return c.json({
      success: true,
      message: `Berhasil mensinkronisasi nomor sertifikat untuk event ${activeEv.name}`,
      event: activeEv.slug,
      totalSynced: totalSyncedCount,
    });
  } catch (err: any) {
    console.error("Gagal sinkronisasi sertifikat:", err);
    return c.json({ success: false, message: "Terjadi kesalahan sistem" }, 500);
  }
});

// ==========================================
// 6A. EARLY FINALIZE INDIVIDUAL ADUAN MATCH
// ==========================================
gbtAduanRouter.post("/gbt/aduan/matches/:matchId/finalize-early", async (c) => {
  try {
    const matchId = c.req.param("matchId");
    let body: any = {};
    try { body = await c.req.json(); } catch {}
    const finalizerName = body.finalizedBy || "Admin";

    const match = await db.query.aduanMatches.findFirst({
      where: eq(aduanMatches.id, matchId),
    });
    if (!match) {
      return c.json({ success: false, message: "Pertandingan aduan tidak ditemukan" }, 404);
    }

    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.id, match.categoryId),
    });
    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const pAId = match.participantAId;
    const pBId = match.participantBId;

    if (!pAId && !pBId) {
      return c.json({ success: false, message: "Match belum memiliki atlet (BYE/Kosong)" }, 400);
    }

    // Query aggregate seluruh panah untuk atlet A & B di babak aduan ini
    const aggA = pAId
      ? await db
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
            maxRambahan: sql<number>`COALESCE(MAX(${scoreRecords.rambahanNumber}), 1)::int`,
          })
          .from(scoreRecords)
          .where(
            and(
              eq(scoreRecords.participantId, pAId),
              eq(scoreRecords.categoryId, category.id),
              ilike(scoreRecords.tahap, `%ADUAN%`)
            )
          )
      : [];

    const aggB = pBId
      ? await db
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
            maxRambahan: sql<number>`COALESCE(MAX(${scoreRecords.rambahanNumber}), 1)::int`,
          })
          .from(scoreRecords)
          .where(
            and(
              eq(scoreRecords.participantId, pBId),
              eq(scoreRecords.categoryId, category.id),
              ilike(scoreRecords.tahap, `%ADUAN%`)
            )
          )
      : [];

    const recA = aggA[0] || { total: 0, maxRambahan: 1 };
    const recB = aggB[0] || { total: 0, maxRambahan: 1 };
    const finalizedRambahan = Math.max(recA.maxRambahan || 1, recB.maxRambahan || 1, 1);

    let winnerId: string | null = null;
    let loserId: string | null = null;
    let evalReason = "";

    if (pAId && pBId) {
      const evalRes = compareAduanTieBreaker(
        recA,
        recB,
        (category.targetFaceType as TargetFaceType) || "RING_6"
      );
      evalReason = evalRes.reason;
      if (evalRes.winner === "A") {
        winnerId = pAId;
        loserId = pBId;
      } else if (evalRes.winner === "B") {
        winnerId = pBId;
        loserId = pAId;
      } else {
        return c.json({
          success: false,
          message: "Skor seri mutlak pada seluruh kriteria panah. Harap lakukan Shoot-Off terlebih dahulu.",
        }, 400);
      }
    } else if (pAId && !pBId) {
      winnerId = pAId;
      evalReason = "Menang BYE (Tanpa Lawan)";
    } else if (!pAId && pBId) {
      winnerId = pBId;
      evalReason = "Menang BYE (Tanpa Lawan)";
    }

    // Update match di database
    await db.update(aduanMatches).set({
      scoreA: recA.total,
      scoreB: recB.total,
      winnerId,
      status: "DONE",
      isEarlyFinalized: true,
      finalizedRambahan,
      finalizedBy: finalizerName,
    }).where(eq(aduanMatches.id, match.id));

    // Auto-advance ke babak berikutnya
    if (winnerId) {
      await autoAdvanceAduanBracket(category.id, match.matchNumber, winnerId, loserId);
    }

    // Invalidate cache
    invalidateViewerCache(category.slug);
    notifySocketLiveScore(category.slug);

    return c.json({
      success: true,
      message: `Pertandingan #${match.matchNumber} berhasil disahkan selesai (${evalReason})`,
      winnerId,
      finalizedRambahan,
    });
  } catch (err: any) {
    console.error("Gagal finalize-early match:", err);
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, 500);
  }
});

// ==========================================
// 6B. FINALIZE BOTH FINAL MATCHES & LOCK PODIUM
// ==========================================
gbtAduanRouter.post("/gbt/aduan/categories/:catId/finalize-final", async (c) => {
  try {
    const catId = c.req.param("catId");
    let body: any = {};
    try { body = await c.req.json(); } catch {}
    const finalizerName = body.finalizedBy || "Admin";

    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.id, catId),
    });
    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // Cari match Final Emas & Perebutan Juara 3 untuk kategori ini
    const matches = await db.query.aduanMatches.findMany({
      where: and(
        eq(aduanMatches.categoryId, category.id),
        or(
          ilike(aduanMatches.round, "%FINAL%"),
          ilike(aduanMatches.round, "%JUARA 3%"),
          ilike(aduanMatches.round, "%PEREBUTAN%")
        )
      ),
    });

    if (matches.length === 0) {
      return c.json({ success: false, message: "Match babak Final tidak ditemukan untuk kategori ini" }, 404);
    }

    // Final Emas match
    const finalGoldMatch = matches.find((m) =>
      m.round.toLowerCase().includes("emas") ||
      (m.round.toLowerCase().includes("final") && !m.round.toLowerCase().includes("juara 3") && !m.round.toLowerCase().includes("perempat") && !m.round.toLowerCase().includes("semi"))
    );

    // Perebutan Juara 3 match
    const bronzeMatch = matches.find((m) =>
      m.round.toLowerCase().includes("juara 3") || m.round.toLowerCase().includes("perebutan")
    );

    let juara1Id: string | null = null;
    let juara2Id: string | null = null;
    let juara3Id: string | null = null;
    let juara4Id: string | null = null;

    // Evaluasi Final Emas
    if (finalGoldMatch) {
      const pAId = finalGoldMatch.participantAId;
      const pBId = finalGoldMatch.participantBId;

      if (pAId || pBId) {
        const aggA = pAId ? await db.select({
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
          maxRambahan: sql<number>`COALESCE(MAX(${scoreRecords.rambahanNumber}), 1)::int`,
        }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pAId), eq(scoreRecords.categoryId, category.id), ilike(scoreRecords.tahap, `%ADUAN%`))) : [];

        const aggB = pBId ? await db.select({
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
          maxRambahan: sql<number>`COALESCE(MAX(${scoreRecords.rambahanNumber}), 1)::int`,
        }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pBId), eq(scoreRecords.categoryId, category.id), ilike(scoreRecords.tahap, `%ADUAN%`))) : [];

        const recA = aggA[0] || { total: 0, maxRambahan: 1 };
        const recB = aggB[0] || { total: 0, maxRambahan: 1 };
        const finR = Math.max(recA.maxRambahan || 1, recB.maxRambahan || 1, 1);

        if (pAId && pBId) {
          const evalRes = compareAduanTieBreaker(recA, recB, (category.targetFaceType as TargetFaceType) || "RING_6");
          if (evalRes.winner === "A") {
            juara1Id = pAId;
            juara2Id = pBId;
          } else if (evalRes.winner === "B") {
            juara1Id = pBId;
            juara2Id = pAId;
          }
        } else if (pAId && !pBId) {
          juara1Id = pAId;
        }

        await db.update(aduanMatches).set({
          scoreA: recA.total,
          scoreB: recB.total,
          winnerId: juara1Id,
          status: "DONE",
          isEarlyFinalized: true,
          finalizedRambahan: finR,
          finalizedBy: finalizerName,
        }).where(eq(aduanMatches.id, finalGoldMatch.id));
      }
    }

    // Evaluasi Perebutan Juara 3
    if (bronzeMatch) {
      const pAId = bronzeMatch.participantAId;
      const pBId = bronzeMatch.participantBId;

      if (pAId || pBId) {
        const aggA = pAId ? await db.select({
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
          maxRambahan: sql<number>`COALESCE(MAX(${scoreRecords.rambahanNumber}), 1)::int`,
        }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pAId), eq(scoreRecords.categoryId, category.id), ilike(scoreRecords.tahap, `%ADUAN%`))) : [];

        const aggB = pBId ? await db.select({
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
          maxRambahan: sql<number>`COALESCE(MAX(${scoreRecords.rambahanNumber}), 1)::int`,
        }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pBId), eq(scoreRecords.categoryId, category.id), ilike(scoreRecords.tahap, `%ADUAN%`))) : [];

        const recA = aggA[0] || { total: 0, maxRambahan: 1 };
        const recB = aggB[0] || { total: 0, maxRambahan: 1 };
        const finR = Math.max(recA.maxRambahan || 1, recB.maxRambahan || 1, 1);

        if (pAId && pBId) {
          const evalRes = compareAduanTieBreaker(recA, recB, (category.targetFaceType as TargetFaceType) || "RING_6");
          if (evalRes.winner === "A") {
            juara3Id = pAId;
            juara4Id = pBId;
          } else if (evalRes.winner === "B") {
            juara3Id = pBId;
            juara4Id = pAId;
          }
        } else if (pAId && !pBId) {
          juara3Id = pAId;
        }

        await db.update(aduanMatches).set({
          scoreA: recA.total,
          scoreB: recB.total,
          winnerId: juara3Id,
          status: "DONE",
          isEarlyFinalized: true,
          finalizedRambahan: finR,
          finalizedBy: finalizerName,
        }).where(eq(aduanMatches.id, bronzeMatch.id));
      }
    }

    // Kunci Podium ke participantCategories.juaraLabel
    if (juara1Id) {
      await db.update(participantCategories)
        .set({ juaraLabel: "Juara 1" })
        .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara1Id)));
    }
    if (juara2Id) {
      await db.update(participantCategories)
        .set({ juaraLabel: "Juara 2" })
        .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara2Id)));
    }
    if (juara3Id) {
      await db.update(participantCategories)
        .set({ juaraLabel: "Juara 3" })
        .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara3Id)));
    }

    // Invalidate Cache
    invalidateViewerCache(category.slug);
    notifySocketLiveScore(category.slug);

    return c.json({
      success: true,
      message: `Hasil Final & Podium kategori ${category.name} berhasil disahkan & dikunci!`,
      podium: {
        juara1: juara1Id,
        juara2: juara2Id,
        juara3: juara3Id,
        juara4: juara4Id,
      },
    });
  } catch (err: any) {
    console.error("Gagal finalize-final aduan:", err);
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, 500);
  }
});

// ==========================================
// 6C. RE-SEED BAGAN ADUAN DARI ELIMINASI / KUALIFIKASI
// ==========================================
gbtAduanRouter.post("/gbt/aduan/categories/:catId/reseed", async (c) => {
  try {
    const catId = c.req.param("catId");
    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.id, catId),
    });
    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // Ambil rankings Eliminasi sebagai prioritas utama, jika kosong fallback ke Kualifikasi
    let stageRanks = await db.query.rankings.findMany({
      where: and(
        eq(rankings.categoryId, category.id),
        eq(rankings.tahap, "ELIMINASI")
      ),
      orderBy: [asc(rankings.rank)],
    });

    let usedStage = "ELIMINASI";
    if (stageRanks.length === 0) {
      stageRanks = await db.query.rankings.findMany({
        where: and(
          eq(rankings.categoryId, category.id),
          eq(rankings.tahap, "KUALIFIKASI")
        ),
        orderBy: [asc(rankings.rank)],
      });
      usedStage = "KUALIFIKASI";
    }

    if (stageRanks.length === 0) {
      return c.json({ success: false, message: "Belum ada data ranking Eliminasi atau Kualifikasi untuk di-reseed" }, 400);
    }

    // Ambil detail data peserta
    const partIds = stageRanks.map((r) => r.participantId);
    const participantsList = await db.query.participants.findMany({
      where: inArray(participants.id, partIds),
    });
    const partMap = new Map(participantsList.map((p) => [p.id, p]));

    const sourceParticipants = stageRanks.map((r) => {
      const p = partMap.get(r.participantId);
      return {
        id: r.participantId,
        name: p?.name || "Peserta",
        kontingen: p?.kontingen || "",
        uniqueId: p?.uniqueId || "",
        score: r.totalSkor,
      };
    });

    // Ambil konfigurasi babak aduan yang ada
    const existingMatches = await db.query.aduanMatches.findMany({
      where: eq(aduanMatches.categoryId, category.id),
    });

    const quotaAduan = category.quotaAduan || 16;
    const plan = buildAduanRoundsPlan(
      quotaAduan,
      category.gelombangAduan || 1,
      category.startBantalanAduan || 1,
      sourceParticipants,
      existingMatches,
      (category.aduanRoundsConfig as any) || {}
    );

    // Update match babak pertama (Round 1) dengan pairing baru
    const round1 = plan.rounds[0];
    if (round1 && round1.matches) {
      for (const m of round1.matches) {
        await db.update(aduanMatches).set({
          participantAId: m.participantA?.id || null,
          participantBId: m.participantB?.id || null,
        }).where(and(eq(aduanMatches.categoryId, category.id), eq(aduanMatches.matchNumber, m.matchNumber)));
      }
    }

    // Invalidate Cache
    invalidateViewerCache(category.slug);
    notifySocketLiveScore(category.slug);

    return c.json({
      success: true,
      message: `Bagan aduan berhasil di-reseed berdasarkan ranking ${usedStage}!`,
      seededCount: sourceParticipants.length,
      usedStage,
    });
  } catch (err: any) {
    console.error("Gagal reseed aduan:", err);
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, 500);
  }
});


import { buildAduanRoundsPlan, type AduanMatchPlan, type AduanRoundPlan } from "../../lib/aduanPlan";
export { buildAduanRoundsPlan, type AduanMatchPlan, type AduanRoundPlan };

function getAduanAvailableRounds(quota: number) {
  if (quota === 2) {
    return [{ id: "final", title: "Final Emas", count: 1 }];
  }
  if (quota === 4) {
    return [
      { id: "r4", title: "Semifinal", count: 2 },
      { id: "final", title: "Final", count: 2 },
    ];
  }
  if (quota === 8) {
    return [
      { id: "r8", title: "8 Besar", count: 4 },
      { id: "r4", title: "Semifinal", count: 2 },
      { id: "final", title: "Final", count: 2 },
    ];
  }
  if (quota === 32) {
    return [
      { id: "r32", title: "32 Besar", count: 16 },
      { id: "r16", title: "16 Besar", count: 8 },
      { id: "r8", title: "8 Besar", count: 4 },
      { id: "r4", title: "Semifinal", count: 2 },
      { id: "final", title: "Final", count: 2 },
    ];
  }
  return [
    { id: "r16", title: "16 Besar", count: 8 },
    { id: "r8", title: "8 Besar", count: 4 },
    { id: "r4", title: "Semifinal", count: 2 },
    { id: "final", title: "Final", count: 2 },
  ];
}

function getAduanRoundIds(quota: number): string[] {
  if (quota === 2) return ["final"];
  if (quota === 4) return ["r4", "final"];
  if (quota === 8) return ["r8", "r4", "final"];
  if (quota === 32) return ["r32", "r16", "r8", "r4", "final"];
  return ["r16", "r8", "r4", "final"];
}

export async function syncCategoryAduanMatches(
  category: any,
  gelombang: number,
  startBantalan: number,
  quotaAduan: number = 16,
  roundsConfig?: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }>
) {
  const elimRankings = await db.query.rankings.findMany({
    where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "ELIMINASI")),
    orderBy: [asc(rankings.rank)],
    limit: quotaAduan,
  });

  const kualRankings = await db.query.rankings.findMany({
    where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
    orderBy: [asc(rankings.rank)],
    limit: quotaAduan,
  });

  const elimPCats = await db.query.participantCategories.findMany({
    where: and(
      eq(participantCategories.categoryId, category.id),
      eq(participantCategories.isPassEliminasi, true)
    ),
    orderBy: [
      asc(participantCategories.bantalanElim),
      asc(participantCategories.targetElim),
    ],
    limit: quotaAduan,
  });

  const paidPCats = await db.query.participantCategories.findMany({
    where: and(
      eq(participantCategories.categoryId, category.id),
      eq(participantCategories.paymentStatus, "LUNAS")
    ),
    orderBy: [
      asc(participantCategories.gelombangKual),
      asc(participantCategories.bantalanKual),
      asc(participantCategories.targetKual),
    ],
    limit: quotaAduan,
  });

  const isElimDirect = Boolean(category.isEliminasiDirect);

  const sourcePCats = isElimDirect
    ? (kualRankings.length > 0 ? kualRankings : paidPCats)
    : (elimRankings.length > 0
        ? elimRankings
        : kualRankings.length > 0
        ? kualRankings
        : elimPCats.length > 0
        ? elimPCats
        : paidPCats);

  const sourcePartIds = sourcePCats.map((r: any) => r.participantId);
  const parts = await db.query.participants.findMany({
    where: sourcePartIds.length > 0 ? or(...sourcePartIds.map((id) => eq(participants.id, id))) : undefined,
  });
  const partMap = new Map(parts.map((p) => [p.id, p]));

  const sourceParticipants = sourcePCats.map((r: any) => {
    const p = partMap.get(r.participantId);
    if (!p) return null;
    return {
      ...p,
      score: r.totalSkor ?? "-",
      soScore: r.shootoffScore ?? "-",
    };
  }).filter(Boolean);

  const existingMatches = await db.query.aduanMatches.findMany({
    where: eq(aduanMatches.categoryId, category.id),
    orderBy: [asc(aduanMatches.matchNumber)],
  });

  const plan = buildAduanRoundsPlan(
    quotaAduan,
    gelombang,
    startBantalan,
    sourceParticipants,
    existingMatches,
    roundsConfig
  );

  const existingMap = new Map(existingMatches.map((m) => [m.matchNumber, m]));

  for (const m of plan.matches) {
    const existing = existingMap.get(m.matchNumber);
    if (existing) {
      const updateData: any = {
        round: m.round,
        slotLabel: m.slotLabel,
        gelombang: m.gelombang,
        bantalan: m.bantalan,
        targetFaceA: m.targetFaceA,
        targetFaceB: m.targetFaceB,
        participantAId: m.participantA?.id ?? existing.participantAId,
        participantBId: m.participantB?.id ?? existing.participantBId,
      };
      // Jika tipe ronde berubah (misal dari Semifinal ke Final Emas), reset skor pertandingan
      if (existing.round !== m.round) {
        updateData.scoreA = m.scoreA;
        updateData.scoreB = m.scoreB;
        updateData.winnerId = m.winnerId;
        updateData.status = m.status;
      }
      await db
        .update(aduanMatches)
        .set(updateData)
        .where(eq(aduanMatches.id, existing.id));
    } else {
      await db.insert(aduanMatches).values({
        eventId: category.eventId,
        categoryId: category.id,
        round: m.round,
        matchNumber: m.matchNumber,
        slotLabel: m.slotLabel,
        gelombang: m.gelombang,
        bantalan: m.bantalan,
        targetFaceA: m.targetFaceA,
        targetFaceB: m.targetFaceB,
        participantAId: m.participantA?.id ?? null,
        participantBId: m.participantB?.id ?? null,
        status: "PENDING",
      });
    }
  }

  // Bersihkan matches lama yang matchNumber-nya tidak ada dalam plan (misal quotaAduan diperkecil)
  const validMatchNumbers = new Set(plan.matches.map((m) => m.matchNumber));
  const obsoleteMatches = existingMatches.filter((em) => !validMatchNumbers.has(em.matchNumber));
  if (obsoleteMatches.length > 0) {
    await db.delete(aduanMatches).where(
      and(
        eq(aduanMatches.categoryId, category.id),
        inArray(aduanMatches.id, obsoleteMatches.map((em) => em.id))
      )
    );
  }

  return plan;
}

// Update participantCategories dengan data seed aduan
// HANYA dipanggil saat PUBLISH resmi (Buka Gembok), BUKAN saat Save Draft
async function updateParticipantAduanSeeds(category: any, plan: any) {
  for (const r of plan.rounds) {
    for (const m of r.matches) {
      if (m.participantA) {
        await db
          .update(participantCategories)
          .set({
            isPassAduan: true,
            seedAduan: m.seedA ?? null,
            gelombangAduan: m.gelombang,
            bantalanAduan: m.bantalan,
            targetAduan: m.targetFaceA,
            gbtAduanLabel: `${m.gelombang}-${m.bantalan}${m.targetFaceA}`,
          })
          .where(
            and(
              eq(participantCategories.participantId, m.participantA.id),
              eq(participantCategories.categoryId, category.id)
            )
          );
      }
      if (m.participantB) {
        await db
          .update(participantCategories)
          .set({
            isPassAduan: true,
            seedAduan: m.seedB ?? null,
            gelombangAduan: m.gelombang,
            bantalanAduan: m.bantalan,
            targetAduan: m.targetFaceB,
            gbtAduanLabel: `${m.gelombang}-${m.bantalan}${m.targetFaceB}`,
          })
          .where(
            and(
              eq(participantCategories.participantId, m.participantB.id),
              eq(participantCategories.categoryId, category.id)
            )
          );
      }
    }
  }
}

// 21F. GET /admin/gbt/aduan/preview/:categoryId - Visualisasi Realtime Bagan Aduan
gbtAduanRouter.get("/gbt/aduan/preview/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const targetRound = c.req.query("targetRound") || "all";
    const customGelombang = c.req.query("gelombang") ? Number(c.req.query("gelombang")) : undefined;
    const customStartBantalan = c.req.query("startBantalan") ? Number(c.req.query("startBantalan")) : undefined;
    const customRoundsConfigParam = c.req.query("roundsConfig");

    let customRoundsConfig: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }> | undefined;
    if (customRoundsConfigParam) {
      try {
        customRoundsConfig = JSON.parse(customRoundsConfigParam);
      } catch {
        // Ignore invalid json
      }
    }

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const isAduanDirect = Boolean(category.isAduanDirect);
    if (isAduanDirect) {
      return c.json({
        success: true,
        isU9: false,
        isAduanDirect: true,
        category: {
          id: category.id,
          name: category.name,
          slug: category.slug,
          maxBantalanAduan: category.maxBantalanAduan ?? 8,
          isAduanLocked: true,
        },
        message: `Kategori ${category.name} tidak menggunakan Babak Aduan (Direct). Juara ditentukan pada babak sebelumnya.`,
      });
    }

    const quotaAduan = [2, 4, 8, 32].includes(Number(category.quotaAduan))
      ? Number(category.quotaAduan)
      : 16;

    const defaultGelombang = customGelombang ?? category.gelombangAduan ?? 1;
    const defaultStartBantalan = customStartBantalan ?? category.startBantalanAduan ?? 1;

    let savedRoundsConfig: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }> =
      (category.aduanRoundsConfig as any) || {};

    if (customRoundsConfig) {
      savedRoundsConfig = { ...savedRoundsConfig, ...customRoundsConfig };
    }

    // Ambil Atlet yang Lolos ke Aduan
    const elimRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "ELIMINASI")),
      orderBy: [asc(rankings.rank)],
      limit: quotaAduan,
    });

    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: quotaAduan,
    });

    const elimPCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.isPassEliminasi, true)
      ),
      orderBy: [
        asc(participantCategories.bantalanElim),
        asc(participantCategories.targetElim),
      ],
      limit: quotaAduan,
    });

    const paidPCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.paymentStatus, "LUNAS")
      ),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
      ],
      limit: quotaAduan,
    });

    const isElimDirect = Boolean(category.isEliminasiDirect);
    const sourcePCats = isElimDirect
      ? (kualRankings.length > 0 ? kualRankings : paidPCats)
      : (elimRankings.length > 0
          ? elimRankings
          : kualRankings.length > 0
          ? kualRankings
          : elimPCats.length > 0
          ? elimPCats
          : paidPCats);

    const sourcePartIds = sourcePCats.map((r: any) => r.participantId);
    const parts = await db.query.participants.findMany({
      where: sourcePartIds.length > 0 ? or(...sourcePartIds.map((id) => eq(participants.id, id))) : undefined,
    });
    const partMap = new Map(parts.map((p) => [p.id, p]));

    const sourceParticipants = sourcePCats.map((r: any) => {
      const p = partMap.get(r.participantId);
      if (!p) return null;
      return {
        ...p,
        score: r.totalSkor ?? "-",
        soScore: r.shootoffScore ?? "-",
      };
    }).filter(Boolean);

    const existingMatches = await db.query.aduanMatches.findMany({
      where: eq(aduanMatches.categoryId, category.id),
      orderBy: [asc(aduanMatches.matchNumber)],
    });

    const plan = buildAduanRoundsPlan(
      quotaAduan,
      defaultGelombang,
      defaultStartBantalan,
      sourceParticipants,
      existingMatches,
      savedRoundsConfig
    );

    const selectedRound = plan.rounds.find((r) => r.id === targetRound);
    const currentGelombang = targetRound !== "all" && selectedRound ? selectedRound.gelombang : defaultGelombang;
    const currentStartBantalan = targetRound !== "all" && selectedRound ? selectedRound.startBantalan : defaultStartBantalan;
    const currentButtsCount = targetRound !== "all" && selectedRound ? selectedRound.buttsCount : plan.activeButts;
    const currentMinButt = currentStartBantalan;
    const currentMaxButt = currentStartBantalan + Math.max(0, currentButtsCount - 1);

    // Deteksi Bentrok Lapangan & Atlet (Wajib Terisolasi per Event)
    const otherCategories = await db.query.eventCategories.findMany({
      where: and(
        eq(eventCategories.eventId, category.eventId),
        eq(eventCategories.isOfficial, false),
        sql`${eventCategories.id} != ${category.id}`
      ),
    });

    const isExcludedCategory = (cat: any) => {
      return Boolean(cat.isAduanDirect) || Boolean(cat.isOfficial);
    };

    const isGenderPutri = (name: string = "", slug: string = "") => {
      const n = (name || "").toLowerCase();
      const s = (slug || "").toLowerCase();
      return (
        n.includes("putri") ||
        /\bpi\b/.test(n) ||
        n.includes("-pi") ||
        n.includes(" pi") ||
        s.includes("putri") ||
        /\bpi\b/.test(s) ||
        s.includes("-pi") ||
        s.endsWith("pi")
      );
    };

    const waveCategories: Array<{
      id: string;
      name: string;
      slug: string;
      stage: "ELIMINASI" | "ADUAN" | "KUALIFIKASI";
      startBantalan: number;
      endBantalan: number;
      buttsCount: number;
      color?: string;
    }> = [];

    const buttCollisions: any[] = [];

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

      if (pcInfo.passedElim > 0) {
        return Math.min(pcInfo.passedElim, requestedQuota);
      }
      if (kualCount > 0) {
        return Math.min(kualCount, requestedQuota);
      }
      if (pcInfo.lunas > 0) {
        return Math.min(pcInfo.lunas, requestedQuota);
      }
      return Math.min(pcInfo.total, requestedQuota);
    };

    for (const oc of otherCategories) {
      if (isExcludedCategory(oc)) continue;

      const ocRoundsConfig = (oc.aduanRoundsConfig as Record<string, { gelombang: number; startBantalan: number }>) || {};
      const ocQuota = [2, 4, 8, 32].includes(Number(oc.quotaAduan)) ? Number(oc.quotaAduan) : 16;
      const ocAvailableRounds = getAduanAvailableRounds(ocQuota);
      const realAduanAthletes = getRealCategoryAthletes(oc, ocQuota);

      for (const r of ocAvailableRounds) {
        const rG = ocRoundsConfig[r.id]?.gelombang ?? (oc.gelombangAduan || 1);
        const rStart = ocRoundsConfig[r.id]?.startBantalan ?? (oc.startBantalanAduan || 1);
        const actualButts = realAduanAthletes > 0 ? Math.min(r.count, Math.ceil(realAduanAthletes / 2)) : 0;
        const rEnd = rStart + actualButts - 1;

        if (actualButts > 0 && rG === currentGelombang) {
          waveCategories.push({
            id: oc.id,
            name: `${oc.name} (${r.title})`,
            slug: oc.slug,
            stage: "ADUAN",
            startBantalan: rStart,
            endBantalan: rEnd,
            buttsCount: actualButts,
            color: isGenderPutri(oc.name, oc.slug)
              ? "bg-pink-600 text-white border-pink-700"
              : "bg-sky-600 text-white border-sky-700",
          });
        }
      }

      if ((oc.gelombangEliminasi || 1) === currentGelombang) {
        const elimQuota = Number(oc.kuotaEliminasi) || 32;
        const realAthletes = getRealCategoryAthletes(oc, elimQuota);
        const elimButts = realAthletes > 0 ? Math.ceil(realAthletes / (Number(oc.targetPerBantalanEliminasi) || 2)) : 0;

        if (elimButts > 0) {
          const elimStart = oc.startBantalanEliminasi || 1;
          const elimEnd = elimStart + elimButts - 1;

          waveCategories.push({
            id: oc.id,
            name: `${oc.name} (Eliminasi)`,
            slug: oc.slug,
            stage: "ELIMINASI",
            startBantalan: elimStart,
            endBantalan: elimEnd,
            buttsCount: elimButts,
            color: isGenderPutri(oc.name, oc.slug)
              ? "bg-pink-600 text-white border-pink-700"
              : "bg-sky-600 text-white border-sky-700",
          });
        }
      }
    }

    for (const wc of waveCategories) {
      if (currentMinButt <= wc.endBantalan && currentMaxButt >= wc.startBantalan && currentButtsCount > 0) {
        const overlapStart = Math.max(currentMinButt, wc.startBantalan);
        const overlapEnd = Math.min(currentMaxButt, wc.endBantalan);
        buttCollisions.push({
          categoryA: `${category.name} (${selectedRound?.title || "Aduan"})`,
          categoryB: wc.name,
          gelombang: currentGelombang,
          overlapRange: `${overlapStart} - ${overlapEnd}`,
          message: `Bantalan ${overlapStart}-${overlapEnd} di Gelombang ${currentGelombang} terpakai ganda oleh "${category.name}" dan "${wc.name}".`,
        });
      }
    }

    // 2. Pengecekan Bentrok Atlet Ganda
    const athleteCollisions: any[] = [];
    const currentQualifiedParts: any[] = [];
    const seenPartIds = new Set<string>();

    const matchesToCheck = targetRound !== "all" && selectedRound
      ? selectedRound.matches
      : plan.matches;

    for (const m of matchesToCheck) {
      if (m.participantA && !seenPartIds.has(m.participantA.id)) {
        seenPartIds.add(m.participantA.id);
        currentQualifiedParts.push(m.participantA);
      }
      if (m.participantB && !seenPartIds.has(m.participantB.id)) {
        seenPartIds.add(m.participantB.id);
        currentQualifiedParts.push(m.participantB);
      }
    }

    for (const oc of otherCategories) {
      if (isExcludedCategory(oc)) continue;

      let ocQualifiedPartIds = new Set<string>();
      const ocRoundsConfig = (oc.aduanRoundsConfig as Record<string, { gelombang: number; startBantalan: number }>) || {};
      const ocQuota = [2, 4, 8, 32].includes(Number(oc.quotaAduan)) ? Number(oc.quotaAduan) : 16;
      const ocAvailableRounds = getAduanAvailableRounds(ocQuota);

      const ocHasAduanInWave = ocAvailableRounds.some((r) => {
        const rG = ocRoundsConfig[r.id]?.gelombang ?? (oc.gelombangAduan || 1);
        return rG === currentGelombang;
      });

      if (ocHasAduanInWave) {
        const isOcElimDirect = Boolean(oc.isEliminasiDirect);
        const ocAduanRankings = await db.query.rankings.findMany({
          where: and(eq(rankings.categoryId, oc.id), eq(rankings.tahap, isOcElimDirect ? "KUALIFIKASI" : "ELIMINASI")),
          orderBy: [asc(rankings.rank)],
          limit: oc.quotaAduan || 16,
        });

        if (ocAduanRankings.length > 0) {
          ocQualifiedPartIds = new Set(ocAduanRankings.map((r) => r.participantId));
        } else {
          const ocPCats = await db.query.participantCategories.findMany({
            where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.paymentStatus, "LUNAS")),
            limit: oc.quotaAduan || 16,
          });
          ocQualifiedPartIds = new Set(ocPCats.map((pc) => pc.participantId));
        }
      } else if ((oc.gelombangEliminasi || 1) === currentGelombang) {
        const ocElimRankings = await db.query.rankings.findMany({
          where: and(eq(rankings.categoryId, oc.id), eq(rankings.tahap, "KUALIFIKASI")),
          orderBy: [asc(rankings.rank)],
          limit: oc.kuotaEliminasi || 32,
        });

        if (ocElimRankings.length > 0) {
          ocQualifiedPartIds = new Set(ocElimRankings.map((r) => r.participantId));
        } else {
          const ocPCats = await db.query.participantCategories.findMany({
            where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.paymentStatus, "LUNAS")),
            limit: oc.kuotaEliminasi || 32,
          });
          ocQualifiedPartIds = new Set(ocPCats.map((pc) => pc.participantId));
        }
      }

      for (const p of currentQualifiedParts) {
        if (ocQualifiedPartIds.has(p.id)) {
          athleteCollisions.push({
            participantId: p.id,
            name: p.name,
            athleteName: p.name,
            uniqueId: p.uniqueId,
            kontingen: p.kontingen,
            categoryA: category.name,
            categoryB: oc.name,
            otherCategoryName: oc.name,
            gelombang: currentGelombang,
            reason: `Bentrok dengan kategori ${oc.name}`,
            message: `Atlet "${p.name}" (${p.kontingen}) bertanding di "${category.name}" dan "${oc.name}" pada Gelombang ${currentGelombang}. Atlet tidak dapat bertanding di dua bantalan serentak!`,
          });
        }
      }
    }

    const hasAthleteCollision = athleteCollisions.length > 0;
    const hasButtCollision = buttCollisions.length > 0;
    const canPublish = !hasAthleteCollision && !hasButtCollision && plan.matches.length > 0;

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        quotaAduan,
        gelombangAduan: defaultGelombang,
        startBantalanAduan: defaultStartBantalan,
        maxBantalanAduan: category.maxBantalanAduan ?? 8,
        aduanRoundsConfig: plan.roundsConfig,
        isAduanDirect: Boolean(category.isAduanDirect),
        isAduanLocked: category.isAduanLocked,
      },
      roundsConfig: plan.roundsConfig,
      quotaAduan,
      targetRound,
      rounds: plan.rounds,
      matches: plan.matches,
      sourceParticipants: sourceParticipants.map((p, idx) => {
        if (!p) return null;
        const r1Match = plan.rounds[0]?.matches.find(
          (m: any) => m.participantA?.id === p.id || m.participantB?.id === p.id
        );
        const isTargetA = r1Match?.participantA?.id === p.id;
        return {
          id: p.id,
          name: p.name,
          kontingen: p.kontingen,
          asalSekolah: p.asalSekolah,
          seed: idx + 1,
          score: (p as any).score || "-",
          soScore: (p as any).soScore || "-",
          gelombang: r1Match?.gelombang ?? defaultGelombang,
          bantalan: r1Match?.bantalan ?? "-",
          target: r1Match ? (isTargetA ? r1Match.targetFaceA : r1Match.targetFaceB) : "-",
        };
      }).filter(Boolean),
      minButt: currentMinButt,
      maxButt: currentMaxButt,
      activeButts: currentButtsCount,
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

// 21F2. POST /admin/gbt/aduan/draft - Simpan Konfigurasi Draft Aduan (Tanpa Rilis / Tetap Draft)
gbtAduanRouter.post("/gbt/aduan/draft", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, targetRound, gelombang, startBantalan, roundsConfig } = body;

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

    const quotaAduan = [2, 4, 8, 32].includes(Number(category.quotaAduan))
      ? Number(category.quotaAduan)
      : 16;

    let currentConfig: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }> =
      (category.aduanRoundsConfig as any) || {};

    if (roundsConfig && typeof roundsConfig === "object") {
      currentConfig = { ...currentConfig, ...roundsConfig };
    }

    if (targetRound && targetRound !== "all" && gelombang !== undefined && startBantalan !== undefined) {
      currentConfig[targetRound] = {
        gelombang: Number(gelombang),
        startBantalan: Number(startBantalan),
        isPublished: currentConfig[targetRound]?.isPublished ?? false,
      };
    } else if (gelombang !== undefined && startBantalan !== undefined && (!roundsConfig || Object.keys(roundsConfig).length === 0)) {
      const roundIds = getAduanRoundIds(quotaAduan);
      for (const rid of roundIds) {
        if (!currentConfig[rid]) {
          currentConfig[rid] = { gelombang: Number(gelombang), startBantalan: Number(startBantalan), isPublished: false };
        }
      }
    }

    const defaultG = currentConfig["r32"]?.gelombang ?? currentConfig["r16"]?.gelombang ?? currentConfig["r8"]?.gelombang ?? currentConfig["r4"]?.gelombang ?? currentConfig["final"]?.gelombang ?? Number(gelombang ?? category.gelombangAduan ?? 1);
    const defaultSB = currentConfig["r32"]?.startBantalan ?? currentConfig["r16"]?.startBantalan ?? currentConfig["r8"]?.startBantalan ?? currentConfig["r4"]?.startBantalan ?? currentConfig["final"]?.startBantalan ?? Number(startBantalan ?? category.startBantalanAduan ?? 1);

    await db
      .update(eventCategories)
      .set({
        gelombangAduan: defaultG,
        startBantalanAduan: defaultSB,
        aduanRoundsConfig: currentConfig,
        quotaAduan,
      })
      .where(eq(eventCategories.id, category.id));

    // Sinkronkan seluruh bagan matches ke database (HANYA matches, TIDAK ubah participantCategories)
    await syncCategoryAduanMatches(category, defaultG, defaultSB, quotaAduan, currentConfig);

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "gbt_draft_aduan",
      userName: "Admin",
      detail: {
        categoryId: category.id,
        categoryName: category.name,
        targetRound: targetRound || "all",
        quotaAduan,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: targetRound && targetRound !== "all"
        ? `Draft alokasi Babak ${targetRound.toUpperCase()} untuk "${category.name}" berhasil disimpan! (Status: DRAFT)`
        : `Draft alokasi Aduan untuk "${category.name}" berhasil disimpan! (Status: DRAFT)`,
      roundsConfig: currentConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21G. POST /admin/gbt/aduan/publish - Rilis Resmi Bagan Aduan (Buka Gembok per Babak atau Seluruh Babak)
gbtAduanRouter.post("/gbt/aduan/publish", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, targetRound, gelombang, startBantalan, roundsConfig } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const quotaAduan = [2, 4, 8, 32].includes(Number(category.quotaAduan))
      ? Number(category.quotaAduan)
      : 16;

    let currentConfig: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }> =
      (category.aduanRoundsConfig as any) || {};

    if (roundsConfig && typeof roundsConfig === "object") {
      currentConfig = { ...currentConfig, ...roundsConfig };
    }

    const roundIds = getAduanRoundIds(quotaAduan);

    if (targetRound && targetRound !== "all") {
      currentConfig[targetRound] = {
        gelombang: Number(gelombang ?? currentConfig[targetRound]?.gelombang ?? category.gelombangAduan ?? 1),
        startBantalan: Number(startBantalan ?? currentConfig[targetRound]?.startBantalan ?? category.startBantalanAduan ?? 1),
        isPublished: true,
      };
    } else {
      // Publish seluruh babak
      for (const rid of roundIds) {
        currentConfig[rid] = {
          gelombang: currentConfig[rid]?.gelombang ?? Number(gelombang ?? category.gelombangAduan ?? 1),
          startBantalan: currentConfig[rid]?.startBantalan ?? Number(startBantalan ?? category.startBantalanAduan ?? 1),
          isPublished: true,
        };
      }
    }

    const defaultG = currentConfig["r32"]?.gelombang ?? currentConfig["r16"]?.gelombang ?? currentConfig["r8"]?.gelombang ?? currentConfig["r4"]?.gelombang ?? currentConfig["final"]?.gelombang ?? Number(gelombang ?? category.gelombangAduan ?? 1);
    const defaultSB = currentConfig["r32"]?.startBantalan ?? currentConfig["r16"]?.startBantalan ?? currentConfig["r8"]?.startBantalan ?? currentConfig["r4"]?.startBantalan ?? currentConfig["final"]?.startBantalan ?? Number(startBantalan ?? category.startBantalanAduan ?? 1);

    await db
      .update(eventCategories)
      .set({
        gelombangAduan: defaultG,
        startBantalanAduan: defaultSB,
        aduanRoundsConfig: currentConfig,
        quotaAduan,
        isAduanLocked: false, // BUKA GEMBOK
        showAduan: true,
      })
      .where(eq(eventCategories.id, category.id));

    // 1. Sinkronkan seluruh bagan matches ke database
    const plan = await syncCategoryAduanMatches(category, defaultG, defaultSB, quotaAduan, currentConfig);

    // 2. Update status kelolosan dan nomor seed atlet di participantCategories
    await updateParticipantAduanSeeds(category, plan);

    // 3. ⚡ Broadcast realtime ke score-viewer dan bersihkan cache
    notifyViewerRealtime(category.slug);

    const roundTitleMap: Record<string, string> = {
      r32: "Babak 1/16 (32 Besar)",
      r16: "Babak 1/8 (16 Besar)",
      r8: "Perempat Final (8 Besar)",
      r4: "Semifinal",
      final: "Final & Juara 3",
    };

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "gbt_publish_aduan",
      userName: "Admin",
      detail: {
        categoryId: category.id,
        categoryName: category.name,
        targetRound: targetRound || "all",
        roundTitle: targetRound ? roundTitleMap[targetRound] || targetRound : "Seluruh Babak",
        quotaAduan,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: targetRound && targetRound !== "all"
        ? `G-BT ${roundTitleMap[targetRound] || targetRound.toUpperCase()} untuk "${category.name}" berhasil dirilis resmi!`
        : `G-BT Seluruh Babak Aduan untuk "${category.name}" berhasil dirilis resmi!`,
      roundsConfig: currentConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21H. POST /admin/gbt/aduan/lock - Kunci Kembali Bagan Aduan (Status: DRAFT per Babak atau Seluruh Babak)
gbtAduanRouter.post("/gbt/aduan/lock", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, targetRound } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    let currentConfig: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }> =
      (category.aduanRoundsConfig as any) || {};

    if (targetRound && targetRound !== "all") {
      if (currentConfig[targetRound]) {
        currentConfig[targetRound].isPublished = false;
      }
    } else {
      for (const rid of Object.keys(currentConfig)) {
        currentConfig[rid].isPublished = false;
      }
    }

    const anyPublished = Object.values(currentConfig).some((c) => c.isPublished);

    await db
      .update(eventCategories)
      .set({
        isAduanLocked: !anyPublished,
        showAduan: anyPublished,
        aduanRoundsConfig: currentConfig,
      })
      .where(eq(eventCategories.id, category.id));

    if (!anyPublished) {
      // Bersihkan status kelolosan aduan & seed di participantCategories jika semua babak dikunci
      await db
        .update(participantCategories)
        .set({
          isPassAduan: false,
          seedAduan: null,
          gelombangAduan: null,
          bantalanAduan: null,
          targetAduan: null,
          gbtAduanLabel: null,
        })
        .where(eq(participantCategories.categoryId, category.id));
    }

    // ⚡ Broadcast realtime ke score-viewer dan bersihkan cache
    notifyViewerRealtime(category.slug);

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "gbt_lock_aduan",
      userName: "Admin",
      detail: {
        categoryId: category.id,
        categoryName: category.name,
        targetRound: targetRound || "all",
        status: "DRAFT",
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: targetRound && targetRound !== "all"
        ? `G-BT ${targetRound.toUpperCase()} berhasil dikunci kembali (Status: DRAFT).`
        : `Bagan Aduan kategori "${category.name}" berhasil dikunci kembali (Status: DRAFT).`,
      roundsConfig: currentConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21I. GET /admin/gbt/preset/target-pdf - Template Denah Standar Lapangan Target.pdf (42 Bantalan)
gbtAduanRouter.get("/gbt/preset/target-pdf", async (c) => {
  const presets = [
    {
      stage: "ELIMINASI",
      gelombang: 1,
      name: "Gelombang 1 (U12 10m Ring 5)",
      distance: "10 Meter",
      targetFaceRing: "Ring 5",
      rambahan: 2,
      categories: [
        { slug: "u12-pa", name: "U12 Putra", startBantalan: 1, endBantalan: 16, quota: 32, buttsCount: 16 },
        { slug: "u12-pi", name: "U12 Putri", startBantalan: 27, endBantalan: 42, quota: 32, buttsCount: 16 },
      ],
      gaps: [
        { start: 17, end: 26, count: 10, label: "GAP Buffer Pengaman Tengah (10 Bantalan)" },
      ],
    },
    {
      stage: "ELIMINASI",
      gelombang: 2,
      name: "Gelombang 2 (U15 15m Ring 6)",
      distance: "15 Meter",
      targetFaceRing: "Ring 6",
      rambahan: 2,
      categories: [
        { slug: "u15-pa", name: "U15 Putra", startBantalan: 1, endBantalan: 16, quota: 32, buttsCount: 16 },
        { slug: "u15-pi", name: "U15 Putri", startBantalan: 27, endBantalan: 42, quota: 32, buttsCount: 16 },
      ],
      gaps: [
        { start: 17, end: 26, count: 10, label: "GAP Buffer Pengaman Tengah (10 Bantalan)" },
      ],
    },
    {
      stage: "ELIMINASI",
      gelombang: 3,
      name: "Gelombang 3 (Dewasa 30m Ring 6)",
      distance: "30 Meter",
      targetFaceRing: "Ring 6",
      rambahan: 2,
      categories: [
        { slug: "dewasa-pa", name: "Dewasa Putra", startBantalan: 1, endBantalan: 16, quota: 32, buttsCount: 16 },
        { slug: "dewasa-pi", name: "Dewasa Putri", startBantalan: 27, endBantalan: 42, quota: 32, buttsCount: 16 },
      ],
      gaps: [
        { start: 17, end: 26, count: 10, label: "GAP Buffer Pengaman Tengah (10 Bantalan)" },
      ],
    },
  ];

  return c.json({ success: true, presets });
});

gbtAduanRouter.post('/gbt/aduan/clear-juara/:categoryId', async (c) => {
  try {
    const categoryId = c.req.param('categoryId');
    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: 'Kategori tidak ditemukan' }, 404);
    }

    // Reset juaraLabel to null for all participants in this category
    await db.update(participantCategories)
      .set({ juaraLabel: null })
      .where(eq(participantCategories.categoryId, category.id));

    return c.json({ success: true, message: 'Status Juara berhasil dibersihkan' });
  } catch (error) {
    console.error('Error in clear-juara:', error);
    return c.json({ success: false, message: 'Internal Server Error' }, 500);
  }
});

gbtAduanRouter.post('/gbt/aduan/release-juara/:categoryId', async (c) => {
  try {
    const categoryId = c.req.param('categoryId');
    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: 'Kategori tidak ditemukan' }, 404);
    }

    const matches = await db.query.aduanMatches.findMany({
      where: and(
        eq(aduanMatches.categoryId, category.id),
        eq(aduanMatches.status, 'DONE')
      )
    });

    if (matches.length === 0) {
      return c.json({ success: false, message: 'Belum ada pertandingan Aduan yang selesai (Status DONE)' }, 400);
    }

    // Cari pertandingan Final Emas & Perebutan Juara 3 secara dinamis berdasarkan nama babak
    const finalMatch = matches.find(m => 
      m.roundKey === "final" || (m.round && m.round.toLowerCase().includes("final emas")) || (m.round && m.round.toLowerCase().includes("juara 1 & 2"))
    ) || matches.find(m => m.round && m.round.toLowerCase().includes("final"));

    const j3Match = matches.find(m => 
      m.roundKey === "j3" || (m.round && m.round.toLowerCase().includes("juara 3"))
    );

    if (!finalMatch && !j3Match) {
      return c.json({ success: false, message: 'Belum ada pertandingan Final atau Perebutan Juara 3 yang berstatus DONE' }, 400);
    }

    let juara1Id = null;
    let juara2Id = null;
    let juara3Id = null;

    if (finalMatch && finalMatch.winnerId) {
      juara1Id = finalMatch.winnerId;
      juara2Id = finalMatch.participantAId === finalMatch.winnerId ? finalMatch.participantBId : finalMatch.participantAId;
    }

    if (j3Match && j3Match.winnerId) {
      juara3Id = j3Match.winnerId;
    }

    let updatedCount = 0;
    const catName = category.name.toUpperCase();
    
    // Reset all juaraLabel for this category
    await db.update(participantCategories)
      .set({ juaraLabel: null })
      .where(eq(participantCategories.categoryId, category.id));

    if (juara1Id) {
      await db.update(participantCategories)
        .set({ juaraLabel: 'JUARA 1 ' + catName })
        .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara1Id)));
      updatedCount++;
    }
    if (juara2Id) {
      await db.update(participantCategories)
        .set({ juaraLabel: 'JUARA 2 ' + catName })
        .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara2Id)));
      updatedCount++;
    }
    if (juara3Id) {
      await db.update(participantCategories)
        .set({ juaraLabel: 'JUARA 3 ' + catName })
        .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara3Id)));
      updatedCount++;
    }

    if (updatedCount === 0) {
      return c.json({ success: false, message: 'Tidak ada pemenang yang bisa ditentukan dari pertandingan tersebut' }, 400);
    }

    return c.json({ success: true, message: 'Berhasil merilis ' + updatedCount + ' sertifikat juara!' });
  } catch (error: any) {
    console.error('Release juara error:', error);
    return c.json({ success: false, message: error.message }, 500);
  }
});
