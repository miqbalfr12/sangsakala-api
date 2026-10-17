import { db } from "../db";
import { aduanMatches, eventCategories } from "../db/schema";
import { eq, and, sql } from "drizzle-orm";

export interface BracketAdvancement {
  winnerTarget?: { matchNumber: number; slot: 'A' | 'B' };
  loserTarget?: { matchNumber: number; slot: 'A' | 'B' };
}

/**
 * Menghitung rute kenaikan pemenang dan atlet kalah (bracket feeder geometry)
 * berdasarkan ukuran bagan (2, 4, 8, 16, 32) dan nomor pertandingan yang selesai.
 */
export function getBracketAdvancementRoute(
  baganSize: number,
  matchNumber: number
): BracketAdvancement {
  if (baganSize === 16) {
    // 16 Besar (16 Peserta, 16 Matches)
    // M1..M8: Babak 1/8 -> M9..M12 (Perempat Final)
    if (matchNumber >= 1 && matchNumber <= 8) {
      const offset = matchNumber;
      const targetMatch = 8 + Math.ceil(offset / 2); // 9..12
      const slot = offset % 2 === 1 ? 'A' : 'B';
      return { winnerTarget: { matchNumber: targetMatch, slot } };
    }
    // M9..M12: Perempat Final -> M13..M14 (Semifinal)
    if (matchNumber >= 9 && matchNumber <= 12) {
      const offset = matchNumber - 8; // 1..4
      const targetMatch = 12 + Math.ceil(offset / 2); // 13..14
      const slot = offset % 2 === 1 ? 'A' : 'B';
      return { winnerTarget: { matchNumber: targetMatch, slot } };
    }
    // M13: Semifinal 1 -> Winner ke M16 (Final Emas slot A), Loser ke M15 (Juara 3 slot A)
    if (matchNumber === 13) {
      return {
        winnerTarget: { matchNumber: 16, slot: 'A' },
        loserTarget: { matchNumber: 15, slot: 'A' },
      };
    }
    // M14: Semifinal 2 -> Winner ke M16 (Final Emas slot B), Loser ke M15 (Juara 3 slot B)
    if (matchNumber === 14) {
      return {
        winnerTarget: { matchNumber: 16, slot: 'B' },
        loserTarget: { matchNumber: 15, slot: 'B' },
      };
    }
    // M15 (Juara 3) & M16 (Final Emas): Garis akhir
    return {};
  }

  if (baganSize === 8) {
    // 8 Besar (8 Peserta, 8 Matches)
    // M1..M4: Perempat Final -> M5..M6 (Semifinal)
    if (matchNumber >= 1 && matchNumber <= 4) {
      const targetMatch = 4 + Math.ceil(matchNumber / 2); // 5..6
      const slot = matchNumber % 2 === 1 ? 'A' : 'B';
      return { winnerTarget: { matchNumber: targetMatch, slot } };
    }
    // M5: Semifinal 1 -> Winner ke M8 (Final Emas slot A), Loser ke M7 (Juara 3 slot A)
    if (matchNumber === 5) {
      return {
        winnerTarget: { matchNumber: 8, slot: 'A' },
        loserTarget: { matchNumber: 7, slot: 'A' },
      };
    }
    // M6: Semifinal 2 -> Winner ke M8 (Final Emas slot B), Loser ke M7 (Juara 3 slot B)
    if (matchNumber === 6) {
      return {
        winnerTarget: { matchNumber: 8, slot: 'B' },
        loserTarget: { matchNumber: 7, slot: 'B' },
      };
    }
    return {};
  }

  if (baganSize === 4) {
    // 4 Besar (4 Peserta, 4 Matches)
    // M1: Semifinal 1 -> Winner ke M4 (Final Emas slot A), Loser ke M3 (Juara 3 slot A)
    if (matchNumber === 1) {
      return {
        winnerTarget: { matchNumber: 4, slot: 'A' },
        loserTarget: { matchNumber: 3, slot: 'A' },
      };
    }
    // M2: Semifinal 2 -> Winner ke M4 (Final Emas slot B), Loser ke M3 (Juara 3 slot B)
    if (matchNumber === 2) {
      return {
        winnerTarget: { matchNumber: 4, slot: 'B' },
        loserTarget: { matchNumber: 3, slot: 'B' },
      };
    }
    return {};
  }

  if (baganSize === 32) {
    // 32 Besar (32 Peserta, 32 Matches)
    // M1..M16: Babak 1/16 -> M17..M24 (Babak 1/8)
    if (matchNumber >= 1 && matchNumber <= 16) {
      const targetMatch = 16 + Math.ceil(matchNumber / 2); // 17..24
      const slot = matchNumber % 2 === 1 ? 'A' : 'B';
      return { winnerTarget: { matchNumber: targetMatch, slot } };
    }
    // M17..M24: Babak 1/8 -> M25..M28 (Perempat Final)
    if (matchNumber >= 17 && matchNumber <= 24) {
      const offset = matchNumber - 16;
      const targetMatch = 24 + Math.ceil(offset / 2); // 25..28
      const slot = offset % 2 === 1 ? 'A' : 'B';
      return { winnerTarget: { matchNumber: targetMatch, slot } };
    }
    // M25..M28: Perempat Final -> M29..M30 (Semifinal)
    if (matchNumber >= 25 && matchNumber <= 28) {
      const offset = matchNumber - 24;
      const targetMatch = 28 + Math.ceil(offset / 2); // 29..30
      const slot = offset % 2 === 1 ? 'A' : 'B';
      return { winnerTarget: { matchNumber: targetMatch, slot } };
    }
    // M29: Semifinal 1 -> Winner ke M32 (Final Emas slot A), Loser ke M31 (Juara 3 slot A)
    if (matchNumber === 29) {
      return {
        winnerTarget: { matchNumber: 32, slot: 'A' },
        loserTarget: { matchNumber: 31, slot: 'A' },
      };
    }
    // M30: Semifinal 2 -> Winner ke M32 (Final Emas slot B), Loser ke M31 (Juara 3 slot B)
    if (matchNumber === 30) {
      return {
        winnerTarget: { matchNumber: 32, slot: 'B' },
        loserTarget: { matchNumber: 31, slot: 'B' },
      };
    }
    return {};
  }

  return {};
}

/**
 * Mengisi slot atlet di babak selanjutnya secara otomatis pada database PostgreSQL (tabel `aduan_matches`).
 * Mendukung eksekusi di dalam transaksi database `tx` atau pool default `db`.
 */
export async function autoAdvanceAduanBracket(
  categoryId: string,
  matchNumber: number,
  winnerId: string,
  loserId?: string | null,
  txClient: any = db
): Promise<{ advancedWinner: boolean; advancedLoser: boolean }> {
  try {
    // 1. Tentukan ukuran bagan kategori ini dari jumlah record aduan_matches
    const totalMatchesRes = await txClient
      .select({ count: sql<number>`count(*)::int` })
      .from(aduanMatches)
      .where(eq(aduanMatches.categoryId, categoryId));

    const totalMatches = totalMatchesRes[0]?.count || 16;
    const baganSize = [2, 4, 8, 32].includes(totalMatches) ? totalMatches : 16;

    // 2. Dapatkan rute target
    const route = getBracketAdvancementRoute(baganSize, matchNumber);
    let advancedWinner = false;
    let advancedLoser = false;

    // 3. Update Target Pemenang
    if (route.winnerTarget && winnerId) {
      const targetMNum = route.winnerTarget.matchNumber;
      const targetSlot = route.winnerTarget.slot;
      const updatePayload =
        targetSlot === 'A'
          ? { participantAId: winnerId }
          : { participantBId: winnerId };

      await txClient
        .update(aduanMatches)
        .set(updatePayload)
        .where(
          and(
            eq(aduanMatches.categoryId, categoryId),
            eq(aduanMatches.matchNumber, targetMNum)
          )
        );
      advancedWinner = true;
    }

    // 4. Update Target Atlet Kalah (Perebutan Juara 3)
    if (route.loserTarget && loserId) {
      const targetMNum = route.loserTarget.matchNumber;
      const targetSlot = route.loserTarget.slot;
      const updatePayload =
        targetSlot === 'A'
          ? { participantAId: loserId }
          : { participantBId: loserId };

      await txClient
        .update(aduanMatches)
        .set(updatePayload)
        .where(
          and(
            eq(aduanMatches.categoryId, categoryId),
            eq(aduanMatches.matchNumber, targetMNum)
          )
        );
      advancedLoser = true;
    }

    return { advancedWinner, advancedLoser };
  } catch (err) {
    console.error(`Gagal auto-advance aduan bracket (Cat: ${categoryId}, M#${matchNumber}):`, err);
    return { advancedWinner: false, advancedLoser: false };
  }
}
