export type TargetFaceType = 'RING_6' | 'RING_5' | 'MEGA_MENDUNG' | 'RING_PUTA' | 'PUTA' | 'BANDULAN' | 'ZHAMBY';

export interface TargetProfile {
  targetFaceType: TargetFaceType;
  innerBullseyeVal?: number | null; // 6 untuk RING_6, 5 untuk RING_5, null untuk lainnya
  scoreRangeMin: number;
  scoreRangeMax: number;
}

export interface ArrowCalculation {
  val: number;
  isPlus: boolean;
  jmlPlus: number;
  jml10: number;
  jml9: number;
  jml8: number;
  jml7: number;
  jml6: number;
  jml5: number;
  jml4: number;
  jml3: number;
  jml2: number;
  jml1: number;
}

export interface RambahanScores {
  total: number;
  jmlPlus: number;
  jml10: number;
  jml9: number;
  jml8: number;
  jml7: number;
  jml6: number;
  jml5: number;
  jml4: number;
  jml3: number;
  jml2: number;
  jml1: number;
  numericScores: number[];
}

export interface TieBreakerRecord {
  totalSkor?: number | null;
  total?: number | null;
  totalPlus?: number | null;
  jmlPlus?: number | null;
  total10?: number | null;
  jml10?: number | null;
  total9?: number | null;
  jml9?: number | null;
  total8?: number | null;
  jml8?: number | null;
  total7?: number | null;
  jml7?: number | null;
  total6?: number | null;
  jml6?: number | null;
  total5?: number | null;
  jml5?: number | null;
  total4?: number | null;
  jml4?: number | null;
  total3?: number | null;
  jml3?: number | null;
  total2?: number | null;
  jml2?: number | null;
  total1?: number | null;
  jml1?: number | null;
}

export interface AduanTieBreakerResult {
  winner: 'A' | 'B' | null;
  needsShootoff: boolean;
  reason: string;
}

/**
 * Parsing satu panah berdasarkan profil target face.
 * Mendukung Inner Ten (+ / X), angka rentang legal, serta simbol Miss (M / 0 / -).
 */
export function parseArrow(
  arrow: string | number,
  targetFace: TargetFaceType = 'RING_6',
  innerBullseyeVal?: number | null
): ArrowCalculation {
  const str = String(arrow ?? '').trim().toUpperCase();

  const emptyRes: ArrowCalculation = {
    val: 0,
    isPlus: false,
    jmlPlus: 0,
    jml10: 0,
    jml9: 0,
    jml8: 0,
    jml7: 0,
    jml6: 0,
    jml5: 0,
    jml4: 0,
    jml3: 0,
    jml2: 0,
    jml1: 0,
  };

  if (!str || str === 'M' || str === '0' || str === '-') {
    return emptyRes;
  }

  // Handle Inner Ten (+) / X / Center
  if (str === '+' || str === 'X' || str === '10+' || str === 'C' || str === 'CENTER') {
    if (targetFace === 'RING_5') {
      const val = innerBullseyeVal || 5;
      return { ...emptyRes, val, isPlus: true, jmlPlus: 1 };
    }
    if (targetFace === 'MEGA_MENDUNG') {
      return { ...emptyRes, val: 10, jml10: 1 };
    }
    if (targetFace === 'RING_PUTA') {
      return { ...emptyRes, val: 2, jml2: 1 };
    }
    if (targetFace === 'BANDULAN') {
      return { ...emptyRes, val: 2, jml2: 1 };
    }
    if (targetFace === 'PUTA' || targetFace === 'ZHAMBY') {
      return { ...emptyRes, val: 1, jml1: 1 };
    }
    // Default FESPATI Standard RING_6: Inner Ten bernilai 6 poin
    const val = innerBullseyeVal || 6;
    return { ...emptyRes, val, isPlus: true, jmlPlus: 1 };
  }

  const num = parseInt(str, 10);
  if (isNaN(num) || num <= 0) {
    return emptyRes;
  }

  // Batasi nilai maksimum sesuai profil sasaran
  let val = num;
  if (targetFace === 'RING_6') {
    if (val > 6) val = 6;
  } else if (targetFace === 'RING_5') {
    if (val > 5) val = 5;
  } else if (targetFace === 'MEGA_MENDUNG') {
    if (val > 10) val = 10;
  } else if (targetFace === 'RING_PUTA') {
    if (val > 2) val = 2;
  } else if (targetFace === 'BANDULAN') {
    if (val > 2) val = 2;
  } else if (targetFace === 'PUTA' || targetFace === 'ZHAMBY') {
    if (val > 1) val = 1;
  }

  const res: ArrowCalculation = { ...emptyRes, val };
  if (val === 10) res.jml10 = 1;
  else if (val === 9) res.jml9 = 1;
  else if (val === 8) res.jml8 = 1;
  else if (val === 7) res.jml7 = 1;
  else if (val === 6) res.jml6 = 1;
  else if (val === 5) res.jml5 = 1;
  else if (val === 4) res.jml4 = 1;
  else if (val === 3) res.jml3 = 1;
  else if (val === 2) res.jml2 = 1;
  else if (val === 1) res.jml1 = 1;

  return res;
}

/**
 * Menghitung akumulasi skor dan rincian panah dalam 1 rambahan
 */
export function calculateRambahanScores(
  scores: (string | number)[],
  targetFace: TargetFaceType = 'RING_6',
  innerBullseyeVal?: number | null
): RambahanScores {
  let total = 0;
  let jmlPlus = 0;
  let jml10 = 0;
  let jml9 = 0;
  let jml8 = 0;
  let jml7 = 0;
  let jml6 = 0;
  let jml5 = 0;
  let jml4 = 0;
  let jml3 = 0;
  let jml2 = 0;
  let jml1 = 0;
  const numericScores: number[] = [];

  for (const s of scores) {
    const calc = parseArrow(s, targetFace, innerBullseyeVal);
    total += calc.val;
    if (calc.isPlus) jmlPlus += calc.jmlPlus;
    jml10 += calc.jml10;
    jml9 += calc.jml9;
    jml8 += calc.jml8;
    jml7 += calc.jml7;
    jml6 += calc.jml6;
    jml5 += calc.jml5;
    jml4 += calc.jml4;
    jml3 += calc.jml3;
    jml2 += calc.jml2;
    jml1 += calc.jml1;
    numericScores.push(calc.val);
  }

  return {
    total,
    jmlPlus,
    jml10,
    jml9,
    jml8,
    jml7,
    jml6,
    jml5,
    jml4,
    jml3,
    jml2,
    jml1,
    numericScores,
  };
}

function getMetric(rec: TieBreakerRecord, keys: (keyof TieBreakerRecord)[]): number {
  for (const k of keys) {
    const v = rec[k];
    if (v !== undefined && v !== null) return Number(v) || 0;
  }
  return 0;
}

/**
 * Membandingkan dua record skor berdasarkan hierarki tie-breaker target face.
 * Return:
 *   < 0 jika A lebih unggul (A menang / peringkat lebih tinggi)
 *   > 0 jika B lebih unggul (B menang / peringkat lebih tinggi)
 *   0 jika seri identik pada semua kriteria panah (memerlukan shoot-off)
 */
export function compareTieBreaker(
  a: TieBreakerRecord,
  b: TieBreakerRecord,
  targetFace: TargetFaceType = 'RING_6'
): number {
  const totalA = getMetric(a, ['totalSkor', 'total']);
  const totalB = getMetric(b, ['totalSkor', 'total']);
  if (totalB !== totalA) return totalB - totalA;

  if (targetFace === 'RING_6') {
    // Hierarki: Total -> Jml (+) -> Jml (6) -> Jml (5)
    const plusA = getMetric(a, ['totalPlus', 'jmlPlus']);
    const plusB = getMetric(b, ['totalPlus', 'jmlPlus']);
    if (plusB !== plusA) return plusB - plusA;

    const j6A = getMetric(a, ['total6', 'jml6']);
    const j6B = getMetric(b, ['total6', 'jml6']);
    if (j6B !== j6A) return j6B - j6A;

    const j5A = getMetric(a, ['total5', 'jml5']);
    const j5B = getMetric(b, ['total5', 'jml5']);
    if (j5B !== j5A) return j5B - j5A;

    return 0;
  }

  if (targetFace === 'RING_5') {
    // Hierarki: Total -> Jml (+) -> Jml (5) -> Jml (4)
    const plusA = getMetric(a, ['totalPlus', 'jmlPlus']);
    const plusB = getMetric(b, ['totalPlus', 'jmlPlus']);
    if (plusB !== plusA) return plusB - plusA;

    const j5A = getMetric(a, ['total5', 'jml5']);
    const j5B = getMetric(b, ['total5', 'jml5']);
    if (j5B !== j5A) return j5B - j5A;

    const j4A = getMetric(a, ['total4', 'jml4']);
    const j4B = getMetric(b, ['total4', 'jml4']);
    if (j4B !== j4A) return j4B - j4A;

    return 0;
  }

  if (targetFace === 'MEGA_MENDUNG') {
    // Hierarki: Total -> Jml (10) -> Jml (9) -> Jml (8) -> Jml (7) -> Jml (6)
    const j10A = getMetric(a, ['total10', 'jml10']);
    const j10B = getMetric(b, ['total10', 'jml10']);
    if (j10B !== j10A) return j10B - j10A;

    const j9A = getMetric(a, ['total9', 'jml9']);
    const j9B = getMetric(b, ['total9', 'jml9']);
    if (j9B !== j9A) return j9B - j9A;

    const j8A = getMetric(a, ['total8', 'jml8']);
    const j8B = getMetric(b, ['total8', 'jml8']);
    if (j8B !== j8A) return j8B - j8A;

    const j7A = getMetric(a, ['total7', 'jml7']);
    const j7B = getMetric(b, ['total7', 'jml7']);
    if (j7B !== j7A) return j7B - j7A;

    const j6A = getMetric(a, ['total6', 'jml6']);
    const j6B = getMetric(b, ['total6', 'jml6']);
    if (j6B !== j6A) return j6B - j6A;

    return 0;
  }

  if (targetFace === 'RING_PUTA') {
    // Hierarki: Total -> Jml (2) -> Jml (1)
    const j2A = getMetric(a, ['total2', 'jml2']);
    const j2B = getMetric(b, ['total2', 'jml2']);
    if (j2B !== j2A) return j2B - j2A;

    const j1A = getMetric(a, ['total1', 'jml1']);
    const j1B = getMetric(b, ['total1', 'jml1']);
    if (j1B !== j1A) return j1B - j1A;

    return 0;
  }

  if (targetFace === 'BANDULAN') {
    // Hierarki BANDULAN (2 poin): Total -> Jml (2 / Merah) -> Jml (1 / Putih)
    const j2A = getMetric(a, ['total2', 'jml2']);
    const j2B = getMetric(b, ['total2', 'jml2']);
    if (j2B !== j2A) return j2B - j2A;

    const j1A = getMetric(a, ['total1', 'jml1']);
    const j1B = getMetric(b, ['total1', 'jml1']);
    if (j1B !== j1A) return j1B - j1A;

    return 0;
  }

  if (targetFace === 'PUTA' || targetFace === 'ZHAMBY') {
    // Hierarki: Total (Jml 1) -> Seri jika sama
    const j1A = getMetric(a, ['total1', 'jml1', 'totalSkor', 'total']);
    const j1B = getMetric(b, ['total1', 'jml1', 'totalSkor', 'total']);
    if (j1B !== j1A) return j1B - j1A;

    return 0;
  }

  return 0;
}

function getWinningCriteriaDescription(
  winner: TieBreakerRecord,
  loser: TieBreakerRecord,
  targetFace: TargetFaceType
): string {
  if (targetFace === 'RING_6' || targetFace === 'RING_5') {
    const wPlus = getMetric(winner, ['totalPlus', 'jmlPlus']);
    const lPlus = getMetric(loser, ['totalPlus', 'jmlPlus']);
    if (wPlus > lPlus) return `Unggul Jumlah Inner Ten (+) (${wPlus} vs ${lPlus})`;

    if (targetFace === 'RING_6') {
      const w6 = getMetric(winner, ['total6', 'jml6']);
      const l6 = getMetric(loser, ['total6', 'jml6']);
      if (w6 > l6) return `Unggul Jumlah Panah 6 (${w6} vs ${l6})`;

      const w5 = getMetric(winner, ['total5', 'jml5']);
      const l5 = getMetric(loser, ['total5', 'jml5']);
      if (w5 > l5) return `Unggul Jumlah Panah 5 (${w5} vs ${l5})`;
    } else {
      const w5 = getMetric(winner, ['total5', 'jml5']);
      const l5 = getMetric(loser, ['total5', 'jml5']);
      if (w5 > l5) return `Unggul Jumlah Panah 5 (${w5} vs ${l5})`;

      const w4 = getMetric(winner, ['total4', 'jml4']);
      const l4 = getMetric(loser, ['total4', 'jml4']);
      if (w4 > l4) return `Unggul Jumlah Panah 4 (${w4} vs ${l4})`;
    }
  } else if (targetFace === 'MEGA_MENDUNG') {
    const checks = [10, 9, 8, 7, 6];
    for (const num of checks) {
      const w = getMetric(winner, [`total${num}` as any, `jml${num}` as any]);
      const l = getMetric(loser, [`total${num}` as any, `jml${num}` as any]);
      if (w > l) return `Unggul Jumlah Panah ${num} (${w} vs ${l})`;
    }
  } else if (targetFace === 'RING_PUTA' || targetFace === 'BANDULAN') {
    const w2 = getMetric(winner, ['total2', 'jml2']);
    const l2 = getMetric(loser, ['total2', 'jml2']);
    if (w2 > l2) return `Unggul Jumlah Panah 2 (${w2} vs ${l2})`;

    const w1 = getMetric(winner, ['total1', 'jml1']);
    const l1 = getMetric(loser, ['total1', 'jml1']);
    if (w1 > l1) return `Unggul Jumlah Panah 1 (${w1} vs ${l1})`;
  }

  return 'Unggul Kriteria Panah';
}

/**
 * Membandingkan hasil pertandingan aduan (1 vs 1) antara Atlet A dan Atlet B.
 * Otomatis memutuskan pemenang jika salah satu atlet unggul kriteria tie-breaker.
 */
export function compareAduanTieBreaker(
  recordA: TieBreakerRecord,
  recordB: TieBreakerRecord,
  targetFace: TargetFaceType = 'RING_6'
): AduanTieBreakerResult {
  const totalA = getMetric(recordA, ['totalSkor', 'total']);
  const totalB = getMetric(recordB, ['totalSkor', 'total']);

  if (totalA > totalB) {
    return { winner: 'A', needsShootoff: false, reason: `Unggul Total Poin (${totalA} vs ${totalB})` };
  }
  if (totalB > totalA) {
    return { winner: 'B', needsShootoff: false, reason: `Unggul Total Poin (${totalB} vs ${totalA})` };
  }

  // Total Poin Sama Seri, evaluasi kriteria pemecah seri panah sesuai profil target
  const cmp = compareTieBreaker(recordA, recordB, targetFace);
  if (cmp < 0) {
    const criteriaName = getWinningCriteriaDescription(recordA, recordB, targetFace);
    return { winner: 'A', needsShootoff: false, reason: `Menang Tie-Breaker: ${criteriaName}` };
  }
  if (cmp > 0) {
    const criteriaName = getWinningCriteriaDescription(recordB, recordA, targetFace);
    return { winner: 'B', needsShootoff: false, reason: `Menang Tie-Breaker: ${criteriaName}` };
  }

  // Benar-benar seri identik
  return {
    winner: null,
    needsShootoff: true,
    reason: `Skor dan seluruh panah tie-breaker identik sama (Memerlukan Shoot-Off)`
  };
}
