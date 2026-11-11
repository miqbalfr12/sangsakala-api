import { describe, expect, it } from 'bun:test';
import {
  parseArrow,
  calculateRambahanScores,
  compareTieBreaker,
  compareAduanTieBreaker,
} from './scoring';

describe('Scoring Engine - Multi-Target Face Support', () => {
  describe('parseArrow', () => {
    it('handles RING_6 (FESPATI Standard) + as 6 and numbers 1..6', () => {
      const p = parseArrow('+', 'RING_6');
      expect(p.val).toBe(6);
      expect(p.isPlus).toBe(true);
      expect(p.jmlPlus).toBe(1);

      const p6 = parseArrow('6', 'RING_6');
      expect(p6.val).toBe(6);
      expect(p6.isPlus).toBe(false);
      expect(p6.jml6).toBe(1);

      const pM = parseArrow('M', 'RING_6');
      expect(pM.val).toBe(0);
      expect(pM.jmlPlus).toBe(0);
    });

    it('handles RING_5 (Tradisional) + as 5 and numbers 1..5', () => {
      const p = parseArrow('+', 'RING_5');
      expect(p.val).toBe(5);
      expect(p.isPlus).toBe(true);
      expect(p.jmlPlus).toBe(1);

      const p5 = parseArrow('5', 'RING_5');
      expect(p5.val).toBe(5);
      expect(p5.jml5).toBe(1);

      // Value > 5 is clamped to 5
      const p6 = parseArrow('6', 'RING_5');
      expect(p6.val).toBe(5);
    });

    it('handles MEGA_MENDUNG (10 Points) numbers 1..10 without +', () => {
      const p10 = parseArrow('10', 'MEGA_MENDUNG');
      expect(p10.val).toBe(10);
      expect(p10.jml10).toBe(1);

      const p9 = parseArrow('9', 'MEGA_MENDUNG');
      expect(p9.val).toBe(9);
      expect(p9.jml9).toBe(1);
    });

    it('handles RING_PUTA (2 Points) numbers 1..2', () => {
      const p2 = parseArrow('2', 'RING_PUTA');
      expect(p2.val).toBe(2);
      expect(p2.jml2).toBe(1);

      const p1 = parseArrow('1', 'RING_PUTA');
      expect(p1.val).toBe(1);
      expect(p1.jml1).toBe(1);

      const pM = parseArrow('M', 'RING_PUTA');
      expect(pM.val).toBe(0);
    });

    it('handles PUTA (Binary Hit/Miss 1 Point)', () => {
      const p1 = parseArrow('1', 'PUTA');
      expect(p1.val).toBe(1);
      expect(p1.jml1).toBe(1);

      const pM = parseArrow('M', 'PUTA');
      expect(pM.val).toBe(0);
    });
  });

  describe('calculateRambahanScores', () => {
    it('sums properly for RING_6 with +', () => {
      const res = calculateRambahanScores(['+', '6', '5', '4', '3', 'M'], 'RING_6');
      expect(res.total).toBe(6 + 6 + 5 + 4 + 3 + 0); // 24
      expect(res.jmlPlus).toBe(1);
      expect(res.jml6).toBe(1);
      expect(res.jml5).toBe(1);
      expect(res.numericScores).toEqual([6, 6, 5, 4, 3, 0]);
    });

    it('sums properly for MEGA_MENDUNG', () => {
      const res = calculateRambahanScores(['10', '10', '9', '8', '7', 'M'], 'MEGA_MENDUNG');
      expect(res.total).toBe(44);
      expect(res.jml10).toBe(2);
      expect(res.jml9).toBe(1);
      expect(res.jml8).toBe(1);
      expect(res.jml7).toBe(1);
    });

    it('sums properly for RING_PUTA', () => {
      const res = calculateRambahanScores(['2', '2', '1', 'M', '1', '2'], 'RING_PUTA');
      expect(res.total).toBe(8);
      expect(res.jml2).toBe(3);
      expect(res.jml1).toBe(2);
    });
  });

  describe('compareTieBreaker & compareAduanTieBreaker', () => {
    it('breaks ties for RING_6: Total -> + -> 6 -> 5', () => {
      // Both have total 50, but A has more +
      const a = { total: 50, jmlPlus: 3, jml6: 2, jml5: 1 };
      const b = { total: 50, jmlPlus: 2, jml6: 3, jml5: 2 };
      expect(compareTieBreaker(a, b, 'RING_6')).toBeLessThan(0); // A wins

      const res = compareAduanTieBreaker(a, b, 'RING_6');
      expect(res.winner).toBe('A');
      expect(res.needsShootoff).toBe(false);
      expect(res.reason).toContain('Unggul Jumlah Inner Ten (+)');
    });

    it('breaks ties for RING_6: same +, but B has more 6', () => {
      const a = { total: 50, jmlPlus: 2, jml6: 2, jml5: 2 };
      const b = { total: 50, jmlPlus: 2, jml6: 4, jml5: 0 };
      expect(compareTieBreaker(a, b, 'RING_6')).toBeGreaterThan(0); // B wins

      const res = compareAduanTieBreaker(a, b, 'RING_6');
      expect(res.winner).toBe('B');
      expect(res.needsShootoff).toBe(false);
      expect(res.reason).toContain('Unggul Jumlah Panah 6');
    });

    it('triggers shootoff when RING_6 is completely tied', () => {
      const a = { total: 50, jmlPlus: 2, jml6: 3, jml5: 2 };
      const b = { total: 50, jmlPlus: 2, jml6: 3, jml5: 2 };
      expect(compareTieBreaker(a, b, 'RING_6')).toBe(0);

      const res = compareAduanTieBreaker(a, b, 'RING_6');
      expect(res.winner).toBeNull();
      expect(res.needsShootoff).toBe(true);
    });

    it('breaks ties for MEGA_MENDUNG: Total -> 10 -> 9 -> 8', () => {
      const a = { total: 80, jml10: 4, jml9: 2, jml8: 1 };
      const b = { total: 80, jml10: 3, jml9: 5, jml8: 0 };
      const res = compareAduanTieBreaker(a, b, 'MEGA_MENDUNG');
      expect(res.winner).toBe('A');
      expect(res.needsShootoff).toBe(false);
      expect(res.reason).toContain('Unggul Jumlah Panah 10');
    });

    it('breaks ties for RING_PUTA: Total -> 2 -> 1', () => {
      const a = { total: 10, jml2: 4, jml1: 2 };
      const b = { total: 10, jml2: 3, jml1: 4 };
      const res = compareAduanTieBreaker(a, b, 'RING_PUTA');
      expect(res.winner).toBe('A');
      expect(res.reason).toContain('Unggul Jumlah Panah 2');
    });

    it('triggers shootoff for PUTA when scores are tied', () => {
      const a = { total: 5, jml1: 5 };
      const b = { total: 5, jml1: 5 };
      const res = compareAduanTieBreaker(a, b, 'PUTA');
      expect(res.winner).toBeNull();
      expect(res.needsShootoff).toBe(true);
    });

    it('handles ZHAMBY binary hit/miss scoring and shootoff', () => {
      const a = { total: 4, jml1: 4 };
      const b = { total: 3, jml1: 3 };
      expect(compareTieBreaker(a, b, 'ZHAMBY')).toBeLessThan(0);

      const res = compareAduanTieBreaker(a, b, 'ZHAMBY');
      expect(res.winner).toBe('A');
      expect(res.needsShootoff).toBe(false);
    });
    it('breaks ties for BANDULAN: Total -> 2 (Merah) -> 1 (Putih)', () => {
      const a = { total: 10, jml2: 4, jml1: 2 };
      const b = { total: 10, jml2: 3, jml1: 4 };
      expect(compareTieBreaker(a, b, 'BANDULAN')).toBeLessThan(0); // A wins because more 2s

      const res = compareAduanTieBreaker(a, b, 'BANDULAN');
      expect(res.winner).toBe('A');
      expect(res.needsShootoff).toBe(false);
      expect(res.reason).toContain('Unggul Jumlah Panah 2');

      const c = { total: 10, jml2: 4, jml1: 2 };
      const resSame = compareAduanTieBreaker(a, c, 'BANDULAN');
      expect(resSame.winner).toBeNull();
      expect(resSame.needsShootoff).toBe(true);
    });
  });
});
