import { describe, expect, it } from 'bun:test';
import { getBracketAdvancementRoute } from './aduanAdvance';

describe('Aduan Bracket Auto-Advancement Routes', () => {
  describe('Bagan 16 (16 Besar)', () => {
    it('advances M1..M8 winners to M9..M12 (Quarterfinal)', () => {
      expect(getBracketAdvancementRoute(16, 1)).toEqual({ winnerTarget: { matchNumber: 9, slot: 'A' } });
      expect(getBracketAdvancementRoute(16, 2)).toEqual({ winnerTarget: { matchNumber: 9, slot: 'B' } });
      expect(getBracketAdvancementRoute(16, 3)).toEqual({ winnerTarget: { matchNumber: 10, slot: 'A' } });
      expect(getBracketAdvancementRoute(16, 4)).toEqual({ winnerTarget: { matchNumber: 10, slot: 'B' } });
      expect(getBracketAdvancementRoute(16, 5)).toEqual({ winnerTarget: { matchNumber: 11, slot: 'A' } });
      expect(getBracketAdvancementRoute(16, 6)).toEqual({ winnerTarget: { matchNumber: 11, slot: 'B' } });
      expect(getBracketAdvancementRoute(16, 7)).toEqual({ winnerTarget: { matchNumber: 12, slot: 'A' } });
      expect(getBracketAdvancementRoute(16, 8)).toEqual({ winnerTarget: { matchNumber: 12, slot: 'B' } });
    });

    it('advances M9..M12 winners to M13..M14 (Semifinal)', () => {
      expect(getBracketAdvancementRoute(16, 9)).toEqual({ winnerTarget: { matchNumber: 13, slot: 'A' } });
      expect(getBracketAdvancementRoute(16, 10)).toEqual({ winnerTarget: { matchNumber: 13, slot: 'B' } });
      expect(getBracketAdvancementRoute(16, 11)).toEqual({ winnerTarget: { matchNumber: 14, slot: 'A' } });
      expect(getBracketAdvancementRoute(16, 12)).toEqual({ winnerTarget: { matchNumber: 14, slot: 'B' } });
    });

    it('advances Semifinal 1 (M13): Winner -> Final Emas (M16 A), Loser -> Juara 3 (M15 A)', () => {
      expect(getBracketAdvancementRoute(16, 13)).toEqual({
        winnerTarget: { matchNumber: 16, slot: 'A' },
        loserTarget: { matchNumber: 15, slot: 'A' },
      });
    });

    it('advances Semifinal 2 (M14): Winner -> Final Emas (M16 B), Loser -> Juara 3 (M15 B)', () => {
      expect(getBracketAdvancementRoute(16, 14)).toEqual({
        winnerTarget: { matchNumber: 16, slot: 'B' },
        loserTarget: { matchNumber: 15, slot: 'B' },
      });
    });

    it('terminates at Final matches (M15 and M16)', () => {
      expect(getBracketAdvancementRoute(16, 15)).toEqual({});
      expect(getBracketAdvancementRoute(16, 16)).toEqual({});
    });
  });

  describe('Bagan 8 (8 Besar)', () => {
    it('advances M1..M4 to Semifinal (M5 & M6)', () => {
      expect(getBracketAdvancementRoute(8, 1)).toEqual({ winnerTarget: { matchNumber: 5, slot: 'A' } });
      expect(getBracketAdvancementRoute(8, 2)).toEqual({ winnerTarget: { matchNumber: 5, slot: 'B' } });
      expect(getBracketAdvancementRoute(8, 3)).toEqual({ winnerTarget: { matchNumber: 6, slot: 'A' } });
      expect(getBracketAdvancementRoute(8, 4)).toEqual({ winnerTarget: { matchNumber: 6, slot: 'B' } });
    });

    it('advances Semifinals (M5 & M6) to Final Emas (M8) & Juara 3 (M7)', () => {
      expect(getBracketAdvancementRoute(8, 5)).toEqual({
        winnerTarget: { matchNumber: 8, slot: 'A' },
        loserTarget: { matchNumber: 7, slot: 'A' },
      });
      expect(getBracketAdvancementRoute(8, 6)).toEqual({
        winnerTarget: { matchNumber: 8, slot: 'B' },
        loserTarget: { matchNumber: 7, slot: 'B' },
      });
    });
  });

  describe('Bagan 4 (4 Besar)', () => {
    it('advances Semifinals (M1 & M2) to Final Emas (M4) & Juara 3 (M3)', () => {
      expect(getBracketAdvancementRoute(4, 1)).toEqual({
        winnerTarget: { matchNumber: 4, slot: 'A' },
        loserTarget: { matchNumber: 3, slot: 'A' },
      });
      expect(getBracketAdvancementRoute(4, 2)).toEqual({
        winnerTarget: { matchNumber: 4, slot: 'B' },
        loserTarget: { matchNumber: 3, slot: 'B' },
      });
    });
  });
});
