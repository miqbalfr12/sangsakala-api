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
import { eq, and, desc, asc, sql, ilike, or, count } from "drizzle-orm";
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

export const shootoffRouter = new Hono();

// ==========================================
// 21. MANAJEMEN TAHAPAN: SHOOT-OFF, ELIMINASI, ADUAN & ANTI-COLLISION
// ==========================================

// 21A. GET /admin/rankings/shootoffs/:categoryId - Daftar atlet seri yang membutuhkan Shoot-Off
shootoffRouter.get("/rankings/shootoffs/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const tahap = c.req.query("tahap") || "KUALIFIKASI";

    const catRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, categoryId), eq(rankings.tahap, tahap)),
      orderBy: [asc(rankings.rank)],
    });

    const allParts = await db.query.participants.findMany();
    const partMap = new Map(allParts.map((p) => [p.id, p]));

    // Kelompokkan atlet yang memiliki totalSkor, jmlPlus, jml6, jml5 identik
    const tiedGroups: any[] = [];
    let currentGroup: any[] = [];

    for (let i = 0; i < catRankings.length; i++) {
      const r = catRankings[i];
      const next = i < catRankings.length - 1 ? catRankings[i + 1] : null;

      const p = partMap.get(r.participantId);
      const item = {
        ...r,
        participantName: p?.name || "-",
        uniqueId: p?.uniqueId || "-",
        kontingen: p?.kontingen || "-",
      };

      currentGroup.push(item);

      const isSameAsNext =
        next &&
        next.totalSkor === r.totalSkor &&
        next.jmlPlus === r.jmlPlus &&
        next.jml6 === r.jml6 &&
        next.jml5 === r.jml5;

      if (!isSameAsNext) {
        if (currentGroup.length > 1) {
          tiedGroups.push([...currentGroup]);
        }
        currentGroup = [];
      }
    }

    return c.json({
      success: true,
      tiedGroups,
      totalTiedGroups: tiedGroups.length,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21B. POST /admin/rankings/shootoff - Simpan Hasil Shoot-Off & Kunci Posisi Rank Definitif
shootoffRouter.post("/rankings/shootoff", async (c) => {
  try {
    const body = await c.req.json();
    const {
      categoryId,
      tahap = "KUALIFIKASI",
      participantAId,
      participantBId,
      scoreA,
      scoreB,
      closestToCenter, // "A" | "B" | null
      winnerId,
      notes = "",
    } = body;

    if (!categoryId || !participantAId || !participantBId || !winnerId) {
      return c.json({ success: false, message: "Parameter tidak lengkap" }, 400);
    }

    // Ambil ranking kedua peserta
    const rA = await db.query.rankings.findFirst({
      where: and(
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap),
        eq(rankings.participantId, participantAId)
      ),
    });

    const rB = await db.query.rankings.findFirst({
      where: and(
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap),
        eq(rankings.participantId, participantBId)
      ),
    });

    if (!rA || !rB) {
      return c.json({ success: false, message: "Data ranking peserta tidak ditemukan" }, 404);
    }

    const minRank = Math.min(rA.rank, rB.rank);
    const maxRank = Math.max(rA.rank, rB.rank);

    const isAWinner = winnerId === participantAId;

    // Update Peserta A
    await db
      .update(rankings)
      .set({
        rank: isAWinner ? minRank : maxRank,
        shootoffScore: String(scoreA || ""),
        shootoffClosest: closestToCenter === "A",
        shootoffNotes: notes,
        isShootoffDone: true,
        isShootoffWinner: isAWinner,
        needsShootoff: false,
      })
      .where(eq(rankings.id, rA.id));

    // Update Peserta B
    await db
      .update(rankings)
      .set({
        rank: !isAWinner ? minRank : maxRank,
        shootoffScore: String(scoreB || ""),
        shootoffClosest: closestToCenter === "B",
        shootoffNotes: notes,
        isShootoffDone: true,
        isShootoffWinner: !isAWinner,
        needsShootoff: false,
      })
      .where(eq(rankings.id, rB.id));

    // Audit Log
    await db.insert(activityLogs).values({
      action: "record_shootoff",
      userName: "Admin",
      detail: {
        categoryId,
        tahap,
        participantAId,
        participantBId,
        scoreA,
        scoreB,
        winnerId,
      },
    });

    return c.json({
      success: true,
      message: "Hasil Shoot-Off berhasil disimpan. Posisi ranking definitif telah diperbarui.",
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});
