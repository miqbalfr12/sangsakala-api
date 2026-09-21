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
import { enqueueGasSync } from "../../workers/gas-sync.worker";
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
  MASTER_SPREADSHEET_ID,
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
      
    return c.json({ success: true, message: "Berhasil update juaraLabel" });
  } catch (err: any) {
    console.error("Gagal update juaraLabel:", err);
    return c.json({ success: false, message: "Terjadi kesalahan sistem" }, 500);
  }
});


// ==========================================
// 6. SYNC CERTIFICATE NUMBERS (ALL CATEGORIES)
// ==========================================
gbtAduanRouter.post("/gbt/aduan/sync-certificates", async (c) => {
  try {
    // Get all categories sorted by orderIndex
    const categoriesRaw = await db.query.eventCategories.findMany();
    const categories = categoriesRaw.sort((a, b) => {
      const getAgeVal = (n) => {
        const s = n.toLowerCase();
        if (s.includes("u9")) return 1;
        if (s.includes("u12")) return 2;
        if (s.includes("u15")) return 3;
        if (s.includes("u18") || s.includes("remaja")) return 4;
        if (s.includes("dewasa") || s.includes("umum") || s.includes("50m")) return 5;
        return 99;
      };
      const getGenderVal = (n) => {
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

    let currentOffset = 0;
    
    // Process each category
    for (const cat of categories) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.categoryId, cat.id)
      });
      
      if (pCats.length === 0) continue;

      const parts = await db.query.participants.findMany({
        where: inArray(participants.id, pCats.map(p => p.participantId))
      });
      const partMap = new Map(parts.map(p => [p.id, p]));
      
      // Sort pCats based on participant uniqueId
      pCats.sort((a, b) => {
        const pA = partMap.get(a.participantId);
        const pB = partMap.get(b.participantId);
        const idA = pA?.uniqueId || "";
        const idB = pB?.uniqueId || "";
        return idA.localeCompare(idB);
      });

      // Assign certificate numbers sequentially
      for (const pCat of pCats) {
        const p = partMap.get(pCat.participantId);
        if (!p) continue;
        
        currentOffset++;
        const seqNum = currentOffset.toString().padStart(3, "0");
        const cleanId = (p.uniqueId || "").startsWith("P-") ? p.uniqueId : `P-${p.uniqueId || ""}`;
        const certNum = `${seqNum}/IHC/${cleanId}/IX-2026`;
        
        await db.update(participantCategories)
          .set({ certificateNumber: certNum })
          .where(eq(participantCategories.id, pCat.id));
      }
    }

    return c.json({ success: true, message: "Berhasil mensinkronisasi nomor sertifikat", totalSynced: currentOffset });
  } catch (err: any) {
    console.error("Gagal sinkronisasi sertifikat:", err);
    return c.json({ success: false, message: "Terjadi kesalahan sistem" }, 500);
  }
});


interface AduanMatchPlan {
  matchNumber: number;
  round: string;
  roundKey: "r16" | "r8" | "r4" | "final" | "j3";
  gelombang: number;
  bantalan: number;
  targetFaceA: string;
  targetFaceB: string;
  slotLabel: string;
  seedA: number | null;
  seedB: number | null;
  feederA: string;
  feederB: string;
  participantA: { id: string; name: string; kontingen: string; uniqueId?: string } | null;
  participantB: { id: string; name: string; kontingen: string; uniqueId?: string } | null;
  scoreA?: number | null;
  scoreB?: number | null;
  winnerId?: string | null;
  status?: string;
}

interface AduanRoundPlan {
  id: string; // "r16", "r8", "r4", "final"
  title: string;
  shortTitle: string;
  matchesCount: number;
  buttsCount: number;
  gelombang: number;
  startBantalan: number;
  endBantalan: number;
  matches: AduanMatchPlan[];
}

export function buildAduanRoundsPlan(
  quotaAduan: number,
  defaultGelombang: number,
  defaultStartBantalan: number,
  sourceParticipants: any[],
  existingMatches: any[] = [],
  roundsConfig?: Record<string, { gelombang: number; startBantalan: number }>
): {
  rounds: AduanRoundPlan[];
  matches: AduanMatchPlan[];
  activeButts: number;
  roundsConfig: Record<string, { gelombang: number; startBantalan: number }>;
} {
  // Standar turnamen FESPATI adalah 16 Besar (fallback ke 16 jika kuota 32 atau lainnya)
  const baganSize = [4, 8].includes(quotaAduan) ? quotaAduan : 16;
  const existingMap = new Map(existingMatches.map((m) => [m.matchNumber, m]));
  const partMap = new Map(sourceParticipants.filter(Boolean).map((p) => [p.id, p]));

  const getRoundConfig = (roundKey: string, matchNumbers: number[]) => {
    if (roundsConfig && roundsConfig[roundKey]) {
      const g = Number(roundsConfig[roundKey].gelombang);
      const sb = Number(roundsConfig[roundKey].startBantalan);
      return {
        gelombang: !isNaN(g) && g > 0 ? g : defaultGelombang,
        startBantalan: !isNaN(sb) && sb > 0 ? sb : defaultStartBantalan,
      };
    }
    const roundExisting = existingMatches.filter(
      (em) => matchNumbers.includes(em.matchNumber) && em.bantalan !== null && em.bantalan !== undefined
    );
    if (roundExisting.length > 0) {
      const rG = roundExisting[0].gelombang || defaultGelombang;
      const minBt = Math.min(...roundExisting.map((em) => em.bantalan!));
      return {
        gelombang: rG,
        startBantalan: minBt,
      };
    }
    return {
      gelombang: defaultGelombang,
      startBantalan: defaultStartBantalan,
    };
  };

  const rounds: AduanRoundPlan[] = [];
  const allMatches: AduanMatchPlan[] = [];

  if (baganSize === 16) {
    // 1. Babak 1/8 (16 Besar) - 8 Matches
    const r16Pairings = [
      { m: 1, sA: 1, sB: 16 },
      { m: 2, sA: 8, sB: 9 },
      { m: 3, sA: 4, sB: 13 },
      { m: 4, sA: 5, sB: 12 },
      { m: 5, sA: 2, sB: 15 },
      { m: 6, sA: 7, sB: 10 },
      { m: 7, sA: 3, sB: 14 },
      { m: 8, sA: 6, sB: 11 },
    ];

    const r16Cfg = getRoundConfig("r16", [1, 2, 3, 4, 5, 6, 7, 8]);
    const r16Matches: AduanMatchPlan[] = r16Pairings.map((pair, idx) => {
      const buttNum = r16Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      // Di Babak 1, peserta SELALU ditentukan dari peringkat seeding eliminasi/kualifikasi
      const pA = sourceParticipants[pair.sA - 1] || null;
      const pB = sourceParticipants[pair.sB - 1] || null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Babak 1/8",
        roundKey: "r16",
        gelombang: r16Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r16Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: pair.sA,
        seedB: pair.sB,
        feederA: `Seed #${pair.sA}`,
        feederB: `Seed #${pair.sB}`,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId, score: (pA as any).score, soScore: (pA as any).soScore } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId, score: (pB as any).score, soScore: (pB as any).soScore } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r16",
      title: "Babak 1/8 (16 Besar)",
      shortTitle: "16 Besar",
      matchesCount: 8,
      buttsCount: 8,
      gelombang: r16Cfg.gelombang,
      startBantalan: r16Cfg.startBantalan,
      endBantalan: r16Cfg.startBantalan + 7,
      matches: r16Matches,
    });

    // 2. Perempat Final (8 Besar) - 4 Matches (M9 - M12)
    const r8Pairings = [
      { m: 9, fA: "Pemenang M1", fB: "Pemenang M2", feederM1: 1, feederM2: 2 },
      { m: 10, fA: "Pemenang M3", fB: "Pemenang M4", feederM1: 3, feederM2: 4 },
      { m: 11, fA: "Pemenang M5", fB: "Pemenang M6", feederM1: 5, feederM2: 6 },
      { m: 12, fA: "Pemenang M7", fB: "Pemenang M8", feederM1: 7, feederM2: 8 },
    ];

    const r8Cfg = getRoundConfig("r8", [9, 10, 11, 12]);
    const r8Matches: AduanMatchPlan[] = r8Pairings.map((pair, idx) => {
      const buttNum = r8Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);

      const pA = ex?.participantAId
        ? partMap.get(ex.participantAId)
        : m1Ex?.winnerId
        ? partMap.get(m1Ex.winnerId)
        : null;

      const pB = ex?.participantBId
        ? partMap.get(ex.participantBId)
        : m2Ex?.winnerId
        ? partMap.get(m2Ex.winnerId)
        : null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Perempat Final",
        roundKey: "r8",
        gelombang: r8Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r8Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: null,
        seedB: null,
        feederA: pair.fA,
        feederB: pair.fB,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r8",
      title: "Perempat Final (8 Besar)",
      shortTitle: "8 Besar",
      matchesCount: 4,
      buttsCount: 4,
      gelombang: r8Cfg.gelombang,
      startBantalan: r8Cfg.startBantalan,
      endBantalan: r8Cfg.startBantalan + 3,
      matches: r8Matches,
    });

    // 3. Semifinal (4 Besar) - 2 Matches (M13 - M14)
    const r4Pairings = [
      { m: 13, fA: "Pemenang M9", fB: "Pemenang M10", feederM1: 9, feederM2: 10 },
      { m: 14, fA: "Pemenang M11", fB: "Pemenang M12", feederM1: 11, feederM2: 12 },
    ];

    const r4Cfg = getRoundConfig("r4", [13, 14]);
    const r4Matches: AduanMatchPlan[] = r4Pairings.map((pair, idx) => {
      const buttNum = r4Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);

      const pA = ex?.participantAId
        ? partMap.get(ex.participantAId)
        : m1Ex?.winnerId
        ? partMap.get(m1Ex.winnerId)
        : null;

      const pB = ex?.participantBId
        ? partMap.get(ex.participantBId)
        : m2Ex?.winnerId
        ? partMap.get(m2Ex.winnerId)
        : null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Semifinal",
        roundKey: "r4",
        gelombang: r4Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r4Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: null,
        seedB: null,
        feederA: pair.fA,
        feederB: pair.fB,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r4",
      title: "Semifinal (4 Besar)",
      shortTitle: "Semifinal",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: r4Cfg.gelombang,
      startBantalan: r4Cfg.startBantalan,
      endBantalan: r4Cfg.startBantalan + 1,
      matches: r4Matches,
    });

    // 4. Final & Perebutan Juara 3 (2 Besar) - 2 Matches (M15 - M16)
    const finalCfg = getRoundConfig("final", [15, 16]);
    const ex13 = existingMap.get(13);
    const ex14 = existingMap.get(14);
    const loser13 = ex13?.status === "DONE" && ex13?.winnerId
      ? (ex13.winnerId === ex13.participantAId ? ex13.participantBId : ex13.participantAId)
      : null;
    const loser14 = ex14?.status === "DONE" && ex14?.winnerId
      ? (ex14.winnerId === ex14.participantAId ? ex14.participantBId : ex14.participantAId)
      : null;

    const ex15 = existingMap.get(15);
    const p15A = ex15?.participantAId ? partMap.get(ex15.participantAId) : loser13 ? partMap.get(loser13) : null;
    const p15B = ex15?.participantBId ? partMap.get(ex15.participantBId) : loser14 ? partMap.get(loser14) : null;

    const m15: AduanMatchPlan = {
      matchNumber: 15,
      round: "Perebutan Juara 3",
      roundKey: "j3",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Kalah Semifinal 1 (M13)",
      feederB: "Kalah Semifinal 2 (M14)",
      participantA: p15A ? { id: p15A.id, name: p15A.name, kontingen: p15A.kontingen, uniqueId: p15A.uniqueId } : null,
      participantB: p15B ? { id: p15B.id, name: p15B.name, kontingen: p15B.kontingen, uniqueId: p15B.uniqueId } : null,
      scoreA: ex15?.scoreA ?? null,
      scoreB: ex15?.scoreB ?? null,
      winnerId: ex15?.winnerId ?? null,
      status: ex15?.status ?? "PENDING",
    };

    const ex16 = existingMap.get(16);
    const p16A = ex16?.participantAId ? partMap.get(ex16.participantAId) : ex13?.winnerId ? partMap.get(ex13.winnerId) : null;
    const p16B = ex16?.participantBId ? partMap.get(ex16.participantBId) : ex14?.winnerId ? partMap.get(ex14.winnerId) : null;

    const m16: AduanMatchPlan = {
      matchNumber: 16,
      round: "Final Emas (Juara 1 & 2)",
      roundKey: "final",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan + 1,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan + 1} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Pemenang Semifinal 1 (M13)",
      feederB: "Pemenang Semifinal 2 (M14)",
      participantA: p16A ? { id: p16A.id, name: p16A.name, kontingen: p16A.kontingen, uniqueId: p16A.uniqueId } : null,
      participantB: p16B ? { id: p16B.id, name: p16B.name, kontingen: p16B.kontingen, uniqueId: p16B.uniqueId } : null,
      scoreA: ex16?.scoreA ?? null,
      scoreB: ex16?.scoreB ?? null,
      winnerId: ex16?.winnerId ?? null,
      status: ex16?.status ?? "PENDING",
    };

    allMatches.push(m15, m16);

    rounds.push({
      id: "final",
      title: "Final & Perebutan Juara 3",
      shortTitle: "Final & Juara 3",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: finalCfg.gelombang,
      startBantalan: finalCfg.startBantalan,
      endBantalan: finalCfg.startBantalan + 1,
      matches: [m15, m16],
    });
  } else if (baganSize === 8) {
    // 8 Besar implementation
    const r8Pairings = [
      { m: 1, sA: 1, sB: 8 },
      { m: 2, sA: 4, sB: 5 },
      { m: 3, sA: 2, sB: 7 },
      { m: 4, sA: 3, sB: 6 },
    ];
    const r8Cfg = getRoundConfig("r8", [1, 2, 3, 4]);
    const r8Matches: AduanMatchPlan[] = r8Pairings.map((pair, idx) => {
      const buttNum = r8Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const pA = sourceParticipants[pair.sA - 1] || null;
      const pB = sourceParticipants[pair.sB - 1] || null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Perempat Final",
        roundKey: "r8",
        gelombang: r8Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r8Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: pair.sA,
        seedB: pair.sB,
        feederA: `Seed #${pair.sA}`,
        feederB: `Seed #${pair.sB}`,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId, score: (pA as any).score, soScore: (pA as any).soScore } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId, score: (pB as any).score, soScore: (pB as any).soScore } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r8",
      title: "Perempat Final (8 Besar)",
      shortTitle: "8 Besar",
      matchesCount: 4,
      buttsCount: 4,
      gelombang: r8Cfg.gelombang,
      startBantalan: r8Cfg.startBantalan,
      endBantalan: r8Cfg.startBantalan + 3,
      matches: r8Matches,
    });

    const r4Pairings = [
      { m: 5, fA: "Pemenang M1", fB: "Pemenang M2", feederM1: 1, feederM2: 2 },
      { m: 6, fA: "Pemenang M3", fB: "Pemenang M4", feederM1: 3, feederM2: 4 },
    ];
    const r4Cfg = getRoundConfig("r4", [5, 6]);
    const r4Matches: AduanMatchPlan[] = r4Pairings.map((pair, idx) => {
      const buttNum = r4Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);
      const pA = ex?.participantAId ? partMap.get(ex.participantAId) : m1Ex?.winnerId ? partMap.get(m1Ex.winnerId) : null;
      const pB = ex?.participantBId ? partMap.get(ex.participantBId) : m2Ex?.winnerId ? partMap.get(m2Ex.winnerId) : null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Semifinal",
        roundKey: "r4",
        gelombang: r4Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r4Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: null,
        seedB: null,
        feederA: pair.fA,
        feederB: pair.fB,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r4",
      title: "Semifinal (4 Besar)",
      shortTitle: "Semifinal",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: r4Cfg.gelombang,
      startBantalan: r4Cfg.startBantalan,
      endBantalan: r4Cfg.startBantalan + 1,
      matches: r4Matches,
    });

    const finalCfg = getRoundConfig("final", [7, 8]);
    const ex5 = existingMap.get(5);
    const ex6 = existingMap.get(6);
    const loser5 = ex5?.status === "DONE" && ex5?.winnerId ? (ex5.winnerId === ex5.participantAId ? ex5.participantBId : ex5.participantAId) : null;
    const loser6 = ex6?.status === "DONE" && ex6?.winnerId ? (ex6.winnerId === ex6.participantAId ? ex6.participantBId : ex6.participantAId) : null;

    const ex7 = existingMap.get(7);
    const p7A = ex7?.participantAId ? partMap.get(ex7.participantAId) : loser5 ? partMap.get(loser5) : null;
    const p7B = ex7?.participantBId ? partMap.get(ex7.participantBId) : loser6 ? partMap.get(loser6) : null;

    const m7: AduanMatchPlan = {
      matchNumber: 7,
      round: "Perebutan Juara 3",
      roundKey: "j3",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Kalah Semifinal 1 (M5)",
      feederB: "Kalah Semifinal 2 (M6)",
      participantA: p7A ? { id: p7A.id, name: p7A.name, kontingen: p7A.kontingen, uniqueId: p7A.uniqueId } : null,
      participantB: p7B ? { id: p7B.id, name: p7B.name, kontingen: p7B.kontingen, uniqueId: p7B.uniqueId } : null,
      scoreA: ex7?.scoreA ?? null,
      scoreB: ex7?.scoreB ?? null,
      winnerId: ex7?.winnerId ?? null,
      status: ex7?.status ?? "PENDING",
    };

    const ex8 = existingMap.get(8);
    const p8A = ex8?.participantAId ? partMap.get(ex8.participantAId) : ex5?.winnerId ? partMap.get(ex5.winnerId) : null;
    const p8B = ex8?.participantBId ? partMap.get(ex8.participantBId) : ex6?.winnerId ? partMap.get(ex6.winnerId) : null;

    const m8: AduanMatchPlan = {
      matchNumber: 8,
      round: "Final Emas (Juara 1 & 2)",
      roundKey: "final",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan + 1,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan + 1} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Pemenang Semifinal 1 (M5)",
      feederB: "Pemenang Semifinal 2 (M6)",
      participantA: p8A ? { id: p8A.id, name: p8A.name, kontingen: p8A.kontingen, uniqueId: p8A.uniqueId } : null,
      participantB: p8B ? { id: p8B.id, name: p8B.name, kontingen: p8B.kontingen, uniqueId: p8B.uniqueId } : null,
      scoreA: ex8?.scoreA ?? null,
      scoreB: ex8?.scoreB ?? null,
      winnerId: ex8?.winnerId ?? null,
      status: ex8?.status ?? "PENDING",
    };

    allMatches.push(m7, m8);
    rounds.push({
      id: "final",
      title: "Final & Perebutan Juara 3",
      shortTitle: "Final & Juara 3",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: finalCfg.gelombang,
      startBantalan: finalCfg.startBantalan,
      endBantalan: finalCfg.startBantalan + 1,
      matches: [m7, m8],
    });
  }

  const effectiveRoundsConfig: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }> = {};
  for (const r of rounds) {
    const isPub = roundsConfig && roundsConfig[r.id]?.isPublished !== undefined
      ? Boolean(roundsConfig[r.id]?.isPublished)
      : false;
    r.isPublished = isPub;
    effectiveRoundsConfig[r.id] = {
      gelombang: r.gelombang,
      startBantalan: r.startBantalan,
      isPublished: isPub,
    };
  }

  const activeButts = Math.max(...rounds.map((r) => r.buttsCount), 0);
  return { rounds, matches: allMatches, activeButts, roundsConfig: effectiveRoundsConfig };
}

async function syncCategoryAduanMatches(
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

  const sourcePCats = elimRankings.length > 0
    ? elimRankings
    : kualRankings.length > 0
    ? kualRankings
    : elimPCats.length > 0
    ? elimPCats
    : paidPCats;

  const sourcePartIds = sourcePCats.map((r: any) => r.participantId);
  const parts = await db.query.participants.findMany({
    where: sourcePartIds.length > 0 ? or(...sourcePartIds.map((id) => eq(participants.id, id))) : undefined,
  });
  const partMap = new Map(parts.map((p) => [p.id, p]));

  const sourceParticipants = sourcePartIds.map((pid) => partMap.get(pid)).filter(Boolean);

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
      await db
        .update(aduanMatches)
        .set({
          round: m.round,
          slotLabel: m.slotLabel,
          gelombang: m.gelombang,
          bantalan: m.bantalan,
          targetFaceA: m.targetFaceA,
          targetFaceB: m.targetFaceB,
          participantAId: m.participantA?.id ?? existing.participantAId,
          participantBId: m.participantB?.id ?? existing.participantBId,
        })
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

    const isU9 = category.slug?.toLowerCase().includes("u9") || category.name?.toLowerCase().includes("u9");
    if (isU9) {
      return c.json({
        success: true,
        isU9: true,
        category: {
          id: category.id,
          name: category.name,
          slug: category.slug,
          isAduanLocked: true,
        },
        message: "Kategori U9 tidak menggunakan Babak Aduan. Juara ditentukan pada Kualifikasi.",
      });
    }

    const quotaAduan = [4, 8].includes(Number(category.quotaAduan))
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

    const sourcePCats = elimRankings.length > 0
      ? elimRankings
      : kualRankings.length > 0
      ? kualRankings
      : elimPCats.length > 0
      ? elimPCats
      : paidPCats;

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

    // Deteksi Bentrok Lapangan & Atlet
    const otherCategories = await db.query.eventCategories.findMany({
      where: and(
        eq(eventCategories.isOfficial, false),
        sql`${eventCategories.id} != ${category.id}`
      ),
    });

    const isExcludedCategory = (cat: any) => {
      const slug = (cat.slug || "").toLowerCase();
      const name = (cat.name || "").toLowerCase();
      return slug.includes("u9") || name.includes("u9") || Boolean(cat.isOfficial);
    };

    const waveCategories: Array<{
      id: string;
      name: string;
      slug: string;
      stage: "ELIMINASI" | "ADUAN" | "KUALIFIKASI";
      startBantalan: number;
      endBantalan: number;
      buttsCount: number;
    }> = [];

    const buttCollisions: any[] = [];

    for (const oc of otherCategories) {
      if (isExcludedCategory(oc)) continue;

      const ocRoundsConfig = (oc.aduanRoundsConfig as Record<string, { gelombang: number; startBantalan: number }>) || {};
      const ocQuota = [4, 8].includes(Number(oc.quotaAduan)) ? Number(oc.quotaAduan) : 16;
      const ocAvailableRounds = ocQuota === 4
        ? [{ id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final", count: 2 }]
        : ocQuota === 8
        ? [{ id: "r8", title: "8 Besar", count: 4 }, { id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final", count: 2 }]
        : [
            { id: "r16", title: "16 Besar", count: 8 },
            { id: "r8", title: "8 Besar", count: 4 },
            { id: "r4", title: "Semifinal", count: 2 },
            { id: "final", title: "Final", count: 2 },
          ];

      for (const r of ocAvailableRounds) {
        const rG = ocRoundsConfig[r.id]?.gelombang ?? (oc.gelombangAduan || 1);
        const rStart = ocRoundsConfig[r.id]?.startBantalan ?? (oc.startBantalanAduan || 1);
        const rEnd = rStart + r.count - 1;

        if (rG === currentGelombang) {
          waveCategories.push({
            id: oc.id,
            name: `${oc.name} (${r.title})`,
            slug: oc.slug,
            stage: "ADUAN",
            startBantalan: rStart,
            endBantalan: rEnd,
            buttsCount: r.count,
          });
        }
      }

      if ((oc.gelombangEliminasi || 1) === currentGelombang) {
        const elimQuota = Number(oc.kuotaEliminasi) || 32;
        const elimButts = Math.ceil(elimQuota / (Number(oc.targetPerBantalanEliminasi) || 2));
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
        });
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
      const ocQuota = [4, 8].includes(Number(oc.quotaAduan)) ? Number(oc.quotaAduan) : 16;
      const ocAvailableRounds = ocQuota === 4
        ? [{ id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final", count: 2 }]
        : ocQuota === 8
        ? [{ id: "r8", title: "8 Besar", count: 4 }, { id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final", count: 2 }]
        : [
            { id: "r16", title: "16 Besar", count: 8 },
            { id: "r8", title: "8 Besar", count: 4 },
            { id: "r4", title: "Semifinal", count: 2 },
            { id: "final", title: "Final", count: 2 },
          ];

      const ocHasAduanInWave = ocAvailableRounds.some((r) => {
        const rG = ocRoundsConfig[r.id]?.gelombang ?? (oc.gelombangAduan || 1);
        return rG === currentGelombang;
      });

      if (ocHasAduanInWave) {
        const ocAduanRankings = await db.query.rankings.findMany({
          where: and(eq(rankings.categoryId, oc.id), eq(rankings.tahap, "ELIMINASI")),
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
        aduanRoundsConfig: plan.roundsConfig,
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

    const quotaAduan = [4, 8].includes(Number(category.quotaAduan))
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
      const roundIds = quotaAduan === 8 ? ["r8", "r4", "final"] : ["r16", "r8", "r4", "final"];
      for (const rid of roundIds) {
        if (!currentConfig[rid]) {
          currentConfig[rid] = { gelombang: Number(gelombang), startBantalan: Number(startBantalan), isPublished: false };
        }
      }
    }

    const defaultG = currentConfig["r16"]?.gelombang ?? currentConfig["r8"]?.gelombang ?? Number(gelombang ?? category.gelombangAduan ?? 1);
    const defaultSB = currentConfig["r16"]?.startBantalan ?? currentConfig["r8"]?.startBantalan ?? Number(startBantalan ?? category.startBantalanAduan ?? 1);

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

    const quotaAduan = [4, 8].includes(Number(category.quotaAduan))
      ? Number(category.quotaAduan)
      : 16;

    let currentConfig: Record<string, { gelombang: number; startBantalan: number; isPublished?: boolean }> =
      (category.aduanRoundsConfig as any) || {};

    if (roundsConfig && typeof roundsConfig === "object") {
      currentConfig = { ...currentConfig, ...roundsConfig };
    }

    const roundIds = quotaAduan === 8 ? ["r8", "r4", "final"] : ["r16", "r8", "r4", "final"];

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

    const defaultG = currentConfig["r16"]?.gelombang ?? currentConfig["r8"]?.gelombang ?? Number(gelombang ?? category.gelombangAduan ?? 1);
    const defaultSB = currentConfig["r16"]?.startBantalan ?? currentConfig["r8"]?.startBantalan ?? Number(startBantalan ?? category.startBantalanAduan ?? 1);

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
      r16: "Babak 1/8 (16 Besar)",
      r8: "Perempat Final (8 Besar)",
      r4: "Semifinal",
      final: "Final & Juara 3",
    };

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
        inArray(aduanMatches.matchNumber, [15, 16]),
        eq(aduanMatches.status, 'DONE')
      )
    });

    if (matches.length === 0) {
      return c.json({ success: false, message: 'Belum ada pertandingan Final atau Perebutan Juara 3 yang selesai' }, 400);
    }

    const finalMatch = matches.find(m => m.matchNumber === 16);
    const j3Match = matches.find(m => m.matchNumber === 15);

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
