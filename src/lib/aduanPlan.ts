// Aduan Rounds Planning & Bracket Geometry Helper

export interface AduanMatchPlan {
  matchNumber: number;
  round: string;
  roundKey: "r32" | "r16" | "r8" | "r4" | "final" | "j3";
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
  id: string; // "r32", "r16", "r8", "r4", "final"
  title: string;
  shortTitle: string;
  matchesCount: number;
  buttsCount: number;
  gelombang: number;
  startBantalan: number;
  endBantalan: number;
  isPublished?: boolean;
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
  // Mendukung bagan 2 (Final Langsung), 4 (SF), 8 (QF), 16 (1/8), dan 32 (1/16)
  const baganSize = [2, 4, 8, 32].includes(quotaAduan) ? quotaAduan : 16;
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
  } else if (baganSize === 4) {
    // 4 Besar implementation
    // 1. Semifinal (4 Besar) - 2 Matches (M1 & M2)
    const r4Pairings = [
      { m: 1, sA: 1, sB: 4 },
      { m: 2, sA: 2, sB: 3 },
    ];
    const r4Cfg = getRoundConfig("r4", [1, 2]);
    const r4Matches: AduanMatchPlan[] = r4Pairings.map((pair, idx) => {
      const buttNum = r4Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const pA = sourceParticipants[pair.sA - 1] || null;
      const pB = sourceParticipants[pair.sB - 1] || null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Semifinal",
        roundKey: "r4",
        gelombang: r4Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r4Cfg.gelombang}-${buttNum} (Target A vs B)`,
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

    // 2. Final & Perebutan Juara 3 - 2 Matches (M3: Juara 3, M4: Final Emas)
    const finalCfg = getRoundConfig("final", [3, 4]);
    const ex1 = existingMap.get(1);
    const ex2 = existingMap.get(2);
    const loser1 = ex1?.status === "DONE" && ex1?.winnerId ? (ex1.winnerId === ex1.participantAId ? ex1.participantBId : ex1.participantAId) : null;
    const loser2 = ex2?.status === "DONE" && ex2?.winnerId ? (ex2.winnerId === ex2.participantAId ? ex2.participantBId : ex2.participantAId) : null;

    const ex3 = existingMap.get(3);
    const p3A = ex3?.participantAId ? partMap.get(ex3.participantAId) : loser1 ? partMap.get(loser1) : null;
    const p3B = ex3?.participantBId ? partMap.get(ex3.participantBId) : loser2 ? partMap.get(loser2) : null;

    const m3: AduanMatchPlan = {
      matchNumber: 3,
      round: "Perebutan Juara 3",
      roundKey: "j3",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Kalah Semifinal 1 (M1)",
      feederB: "Kalah Semifinal 2 (M2)",
      participantA: p3A ? { id: p3A.id, name: p3A.name, kontingen: p3A.kontingen, uniqueId: p3A.uniqueId } : null,
      participantB: p3B ? { id: p3B.id, name: p3B.name, kontingen: p3B.kontingen, uniqueId: p3B.uniqueId } : null,
      scoreA: ex3?.scoreA ?? null,
      scoreB: ex3?.scoreB ?? null,
      winnerId: ex3?.winnerId ?? null,
      status: ex3?.status ?? "PENDING",
    };

    const ex4 = existingMap.get(4);
    const p4A = ex4?.participantAId ? partMap.get(ex4.participantAId) : ex1?.winnerId ? partMap.get(ex1.winnerId) : null;
    const p4B = ex4?.participantBId ? partMap.get(ex4.participantBId) : ex2?.winnerId ? partMap.get(ex2.winnerId) : null;

    const m4: AduanMatchPlan = {
      matchNumber: 4,
      round: "Final Emas (Juara 1 & 2)",
      roundKey: "final",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan + 1,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan + 1} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Pemenang Semifinal 1 (M1)",
      feederB: "Pemenang Semifinal 2 (M2)",
      participantA: p4A ? { id: p4A.id, name: p4A.name, kontingen: p4A.kontingen, uniqueId: p4A.uniqueId } : null,
      participantB: p4B ? { id: p4B.id, name: p4B.name, kontingen: p4B.kontingen, uniqueId: p4B.uniqueId } : null,
      scoreA: ex4?.scoreA ?? null,
      scoreB: ex4?.scoreB ?? null,
      winnerId: ex4?.winnerId ?? null,
      status: ex4?.status ?? "PENDING",
    };

    allMatches.push(m3, m4);
    rounds.push({
      id: "final",
      title: "Final & Perebutan Juara 3",
      shortTitle: "Final & Juara 3",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: finalCfg.gelombang,
      startBantalan: finalCfg.startBantalan,
      endBantalan: finalCfg.startBantalan + 1,
      matches: [m3, m4],
    });
  } else if (baganSize === 2) {
    // 2 Besar implementation (Final Langsung Emas / Juara 1 & 2)
    const finalCfg = getRoundConfig("final", [1]);
    const ex1 = existingMap.get(1);
    const pA = sourceParticipants[0] || null;
    const pB = sourceParticipants[1] || null;

    // Pastikan ex1 benar-benar pertandingan Final Emas (bukan bekas Semifinal dari bagan 4/8/16/32)
    const isExFinal = ex1 && (ex1.roundKey === "final" || (ex1.round && ex1.round.toLowerCase().includes("final emas")));

    const m1: AduanMatchPlan = {
      matchNumber: 1,
      round: "Final Emas (Juara 1 & 2)",
      roundKey: "final",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan} (Target A vs B)`,
      seedA: 1,
      seedB: 2,
      feederA: "Seed #1",
      feederB: "Seed #2",
      participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId, score: (pA as any).score, soScore: (pA as any).soScore } : null,
      participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId, score: (pB as any).score, soScore: (pB as any).soScore } : null,
      scoreA: isExFinal ? (ex1?.scoreA ?? null) : null,
      scoreB: isExFinal ? (ex1?.scoreB ?? null) : null,
      winnerId: isExFinal ? (ex1?.winnerId ?? null) : null,
      status: isExFinal ? (ex1?.status ?? "PENDING") : "PENDING",
    };

    allMatches.push(m1);
    rounds.push({
      id: "final",
      title: "Final Emas (Juara 1 & 2)",
      shortTitle: "Final Emas",
      matchesCount: 1,
      buttsCount: 1,
      gelombang: finalCfg.gelombang,
      startBantalan: finalCfg.startBantalan,
      endBantalan: finalCfg.startBantalan,
      matches: [m1],
    });
  } else if (baganSize === 32) {
    // 32 Besar implementation (Babak 1/16 sampai Final Emas)
    // 1. Babak 1/16 (32 Besar) - 16 Matches (M1 - M16)
    const r32Pairings = [
      { m: 1, sA: 1, sB: 32 },
      { m: 2, sA: 16, sB: 17 },
      { m: 3, sA: 8, sB: 25 },
      { m: 4, sA: 9, sB: 24 },
      { m: 5, sA: 4, sB: 29 },
      { m: 6, sA: 13, sB: 20 },
      { m: 7, sA: 5, sB: 28 },
      { m: 8, sA: 12, sB: 21 },
      { m: 9, sA: 2, sB: 31 },
      { m: 10, sA: 15, sB: 18 },
      { m: 11, sA: 7, sB: 26 },
      { m: 12, sA: 10, sB: 23 },
      { m: 13, sA: 3, sB: 30 },
      { m: 14, sA: 14, sB: 19 },
      { m: 15, sA: 6, sB: 27 },
      { m: 16, sA: 11, sB: 22 },
    ];
    const r32Cfg = getRoundConfig("r32", Array.from({ length: 16 }, (_, i) => i + 1));
    const r32Matches: AduanMatchPlan[] = r32Pairings.map((pair, idx) => {
      const buttNum = r32Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const pA = sourceParticipants[pair.sA - 1] || null;
      const pB = sourceParticipants[pair.sB - 1] || null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Babak 1/16",
        roundKey: "r32",
        gelombang: r32Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r32Cfg.gelombang}-${buttNum} (Target A vs B)`,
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
      id: "r32",
      title: "Babak 1/16 (32 Besar)",
      shortTitle: "32 Besar",
      matchesCount: 16,
      buttsCount: 16,
      gelombang: r32Cfg.gelombang,
      startBantalan: r32Cfg.startBantalan,
      endBantalan: r32Cfg.startBantalan + 15,
      matches: r32Matches,
    });

    // 2. Babak 1/8 (16 Besar) - 8 Matches (M17 - M24)
    const r16Pairings = [
      { m: 17, fA: "Pemenang M1", fB: "Pemenang M2", feederM1: 1, feederM2: 2 },
      { m: 18, fA: "Pemenang M3", fB: "Pemenang M4", feederM1: 3, feederM2: 4 },
      { m: 19, fA: "Pemenang M5", fB: "Pemenang M6", feederM1: 5, feederM2: 6 },
      { m: 20, fA: "Pemenang M7", fB: "Pemenang M8", feederM1: 7, feederM2: 8 },
      { m: 21, fA: "Pemenang M9", fB: "Pemenang M10", feederM1: 9, feederM2: 10 },
      { m: 22, fA: "Pemenang M11", fB: "Pemenang M12", feederM1: 11, feederM2: 12 },
      { m: 23, fA: "Pemenang M13", fB: "Pemenang M14", feederM1: 13, feederM2: 14 },
      { m: 24, fA: "Pemenang M15", fB: "Pemenang M16", feederM1: 15, feederM2: 16 },
    ];
    const r16Cfg = getRoundConfig("r16", Array.from({ length: 8 }, (_, i) => 17 + i));
    const r16Matches: AduanMatchPlan[] = r16Pairings.map((pair, idx) => {
      const buttNum = r16Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);

      const pA = ex?.participantAId ? partMap.get(ex.participantAId) : m1Ex?.winnerId ? partMap.get(m1Ex.winnerId) : null;
      const pB = ex?.participantBId ? partMap.get(ex.participantBId) : m2Ex?.winnerId ? partMap.get(m2Ex.winnerId) : null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Babak 1/8",
        roundKey: "r16",
        gelombang: r16Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r16Cfg.gelombang}-${buttNum} (Target A vs B)`,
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

    // 3. Babak Perempat Final (8 Besar) - 4 Matches (M25 - M28)
    const r8Pairings = [
      { m: 25, fA: "Pemenang M17", fB: "Pemenang M18", feederM1: 17, feederM2: 18 },
      { m: 26, fA: "Pemenang M19", fB: "Pemenang M20", feederM1: 19, feederM2: 20 },
      { m: 27, fA: "Pemenang M21", fB: "Pemenang M22", feederM1: 21, feederM2: 22 },
      { m: 28, fA: "Pemenang M23", fB: "Pemenang M24", feederM1: 23, feederM2: 24 },
    ];
    const r8Cfg = getRoundConfig("r8", [25, 26, 27, 28]);
    const r8Matches: AduanMatchPlan[] = r8Pairings.map((pair, idx) => {
      const buttNum = r8Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);

      const pA = ex?.participantAId ? partMap.get(ex.participantAId) : m1Ex?.winnerId ? partMap.get(m1Ex.winnerId) : null;
      const pB = ex?.participantBId ? partMap.get(ex.participantBId) : m2Ex?.winnerId ? partMap.get(m2Ex.winnerId) : null;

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

    // 4. Babak Semifinal (4 Besar) - 2 Matches (M29 - M30)
    const r4Pairings = [
      { m: 29, fA: "Pemenang M25", fB: "Pemenang M26", feederM1: 25, feederM2: 26 },
      { m: 30, fA: "Pemenang M27", fB: "Pemenang M28", feederM1: 27, feederM2: 28 },
    ];
    const r4Cfg = getRoundConfig("r4", [29, 30]);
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

    // 5. Final & Juara 3 (M31 & M32)
    const finalCfg = getRoundConfig("final", [31, 32]);
    const ex29 = existingMap.get(29);
    const ex30 = existingMap.get(30);
    const loser29 = ex29?.status === "DONE" && ex29?.winnerId ? (ex29.winnerId === ex29.participantAId ? ex29.participantBId : ex29.participantAId) : null;
    const loser30 = ex30?.status === "DONE" && ex30?.winnerId ? (ex30.winnerId === ex30.participantAId ? ex30.participantBId : ex30.participantAId) : null;

    const ex31 = existingMap.get(31);
    const p31A = ex31?.participantAId ? partMap.get(ex31.participantAId) : loser29 ? partMap.get(loser29) : null;
    const p31B = ex31?.participantBId ? partMap.get(ex31.participantBId) : loser30 ? partMap.get(loser30) : null;

    const m31: AduanMatchPlan = {
      matchNumber: 31,
      round: "Perebutan Juara 3",
      roundKey: "j3",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Kalah Semifinal 1 (M29)",
      feederB: "Kalah Semifinal 2 (M30)",
      participantA: p31A ? { id: p31A.id, name: p31A.name, kontingen: p31A.kontingen, uniqueId: p31A.uniqueId } : null,
      participantB: p31B ? { id: p31B.id, name: p31B.name, kontingen: p31B.kontingen, uniqueId: p31B.uniqueId } : null,
      scoreA: ex31?.scoreA ?? null,
      scoreB: ex31?.scoreB ?? null,
      winnerId: ex31?.winnerId ?? null,
      status: ex31?.status ?? "PENDING",
    };

    const ex32 = existingMap.get(32);
    const p32A = ex32?.participantAId ? partMap.get(ex32.participantAId) : ex29?.winnerId ? partMap.get(ex29.winnerId) : null;
    const p32B = ex32?.participantBId ? partMap.get(ex32.participantBId) : ex30?.winnerId ? partMap.get(ex30.winnerId) : null;

    const m32: AduanMatchPlan = {
      matchNumber: 32,
      round: "Final Emas (Juara 1 & 2)",
      roundKey: "final",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan + 1,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan + 1} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Pemenang Semifinal 1 (M29)",
      feederB: "Pemenang Semifinal 2 (M30)",
      participantA: p32A ? { id: p32A.id, name: p32A.name, kontingen: p32A.kontingen, uniqueId: p32A.uniqueId } : null,
      participantB: p32B ? { id: p32B.id, name: p32B.name, kontingen: p32B.kontingen, uniqueId: p32B.uniqueId } : null,
      scoreA: ex32?.scoreA ?? null,
      scoreB: ex32?.scoreB ?? null,
      winnerId: ex32?.winnerId ?? null,
      status: ex32?.status ?? "PENDING",
    };

    allMatches.push(m31, m32);
    rounds.push({
      id: "final",
      title: "Final & Perebutan Juara 3",
      shortTitle: "Final & Juara 3",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: finalCfg.gelombang,
      startBantalan: finalCfg.startBantalan,
      endBantalan: finalCfg.startBantalan + 1,
      matches: [m31, m32],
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

