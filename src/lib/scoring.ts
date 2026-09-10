export interface ArrowCalculation {
  val: number;
  isPlus: boolean;
  is6: boolean;
  is5: boolean;
}

export function parseArrow(arrow: string | number): ArrowCalculation {
  const str = String(arrow).trim().toUpperCase();
  if (str === "+" || str === "X" || str === "10+") {
    // Di target FESPATI, tanda '+' bernilai 6 dan dihitung sebagai '+'
    return { val: 6, isPlus: true, is6: false, is5: false };
  }

  const num = parseInt(str, 10);
  if (!isNaN(num)) {
    return {
      val: num,
      isPlus: false,
      is6: num === 6,
      is5: num === 5,
    };
  }

  // Miss / Kosong bernilai 0
  return { val: 0, isPlus: false, is6: false, is5: false };
}

export function calculateRambahanScores(scores: (string | number)[]) {
  let total = 0;
  let jmlPlus = 0;
  let jml6 = 0;
  let jml5 = 0;
  const numericScores: number[] = [];

  for (const s of scores) {
    const calc = parseArrow(s);
    total += calc.val;
    if (calc.isPlus) jmlPlus++;
    if (calc.is6) jml6++;
    if (calc.is5) jml5++;
    numericScores.push(calc.val);
  }

  return {
    total,
    jmlPlus,
    jml6,
    jml5,
    numericScores,
  };
}
