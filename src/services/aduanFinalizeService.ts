import { db } from "../db";
import {
  eventCategories,
  participantCategories,
  scoreRecords,
  aduanMatches,
} from "../db/schema";
import { eq, and, sql, or, ilike } from "drizzle-orm";
import { compareAduanTieBreaker, type TargetFaceType } from "../lib/scoring";
import { autoAdvanceAduanBracket } from "../lib/aduanAdvance";
import { invalidateViewerCache } from "../routes/scores/cache";
import { notifySocketLiveScore } from "../routes/admin/_helpers";

export async function finalizeMatchEarly(matchId: string, finalizedBy: string = "Admin") {
  const match = await db.query.aduanMatches.findFirst({
    where: eq(aduanMatches.id, matchId),
  });
  if (!match) {
    throw new Error("Pertandingan aduan tidak ditemukan");
  }

  const category = await db.query.eventCategories.findFirst({
    where: eq(eventCategories.id, match.categoryId),
  });
  if (!category) {
    throw new Error("Kategori tidak ditemukan");
  }

  const pAId = match.participantAId;
  const pBId = match.participantBId;

  if (!pAId && !pBId) {
    throw new Error("Match belum memiliki atlet (BYE/Kosong)");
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
            ilike(scoreRecords.tahap, `%${match.round}%`)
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
            ilike(scoreRecords.tahap, `%${match.round}%`)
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
      return {
        success: false,
        shootOffRequired: true,
        message: "Skor seri mutlak pada seluruh kriteria panah. Harap lakukan Shoot-Off terlebih dahulu.",
      };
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
    finalizedBy,
  }).where(eq(aduanMatches.id, match.id));

  // Auto-advance ke babak berikutnya
  if (winnerId) {
    await autoAdvanceAduanBracket(category.id, match.matchNumber, winnerId, loserId);
  }

  // Invalidate cache
  invalidateViewerCache(category.slug);
  notifySocketLiveScore(category.slug);

  return {
    success: true,
    message: `Pertandingan #${match.matchNumber} berhasil disahkan selesai (${evalReason})`,
    matchNumber: match.matchNumber,
    winnerId,
    finalizedRambahan,
  };
}

export async function finalizeFinalRoundPodium(catId: string, finalizedBy: string = "Admin") {
  const category = await db.query.eventCategories.findFirst({
    where: eq(eventCategories.id, catId),
  });
  if (!category) {
    throw new Error("Kategori tidak ditemukan");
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
    throw new Error("Match babak Final tidak ditemukan untuk kategori ini");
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
      }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pAId), eq(scoreRecords.categoryId, category.id), ilike(scoreRecords.tahap, `%FINAL EMAS%`))) : [];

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
      }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pBId), eq(scoreRecords.categoryId, category.id), ilike(scoreRecords.tahap, `%FINAL EMAS%`))) : [];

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
        finalizedBy,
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
      }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pAId), eq(scoreRecords.categoryId, category.id), or(ilike(scoreRecords.tahap, `%JUARA 3%`), ilike(scoreRecords.tahap, `%PEREBUTAN%`)))) : [];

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
      }).from(scoreRecords).where(and(eq(scoreRecords.participantId, pBId), eq(scoreRecords.categoryId, category.id), or(ilike(scoreRecords.tahap, `%JUARA 3%`), ilike(scoreRecords.tahap, `%PEREBUTAN%`)))) : [];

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
        finalizedBy,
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

  return {
    categoryName: category.name,
    podium: {
      juara1: juara1Id,
      juara2: juara2Id,
      juara3: juara3Id,
      juara4: juara4Id,
    },
  };
}
