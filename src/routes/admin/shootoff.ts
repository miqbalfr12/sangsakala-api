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
      items, // untuk KUALIFIKASI / ELIMINASI
      matchId, // untuk ADUAN
      shootoffScoreA, // untuk ADUAN
      shootoffScoreB, // untuk ADUAN
      shootoffClosest, // untuk ADUAN
      winnerId, // untuk ADUAN
      notes = "",
    } = body;

    if (!categoryId) {
      return c.json({ success: false, message: "Parameter tidak lengkap (categoryId wajib)" }, 400);
    }

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId) ? eq(eventCategories.id, categoryId) : eq(eventCategories.slug, categoryId),
    });
    const slug = category?.slug || categoryId;

    if (tahap === "ADUAN") {
      if (!matchId || !winnerId) {
        return c.json({ success: false, message: "Parameter tidak lengkap untuk Aduan" }, 400);
      }

      await db
        .update(aduanMatches)
        .set({
          shootoffScoreA: String(shootoffScoreA || ""),
          shootoffScoreB: String(shootoffScoreB || ""),
          shootoffClosest: shootoffClosest || null,
          winnerId,
          status: "DONE",
        })
        .where(eq(aduanMatches.id, matchId));

      await db.insert(activityLogs).values({
        action: "record_shootoff",
        userName: "Admin",
        detail: { categoryId, tahap, matchId, winnerId },
      });

      // Trigger socket & cache clear
      notifyViewerRealtime(slug);

      return c.json({
        success: true,
        message: "Hasil Shoot-Off Aduan berhasil disimpan.",
      });
    } else {
      // KUALIFIKASI / ELIMINASI
      if (!items || !Array.isArray(items) || items.length === 0) {
        return c.json({ success: false, message: "Parameter tidak lengkap (items array kosong)" }, 400);
      }

      for (const item of items) {
        const pId = item.participantId;
        const newRank = item.rank;
        const score = item.score || "";
        const isClosest = item.isClosest || false;

        const rankRec = await db.query.rankings.findFirst({
          where: and(
            eq(rankings.categoryId, categoryId),
            eq(rankings.tahap, tahap),
            eq(rankings.participantId, pId)
          ),
        });

        if (rankRec) {
          await db
            .update(rankings)
            .set({
              rank: newRank,
              shootoffScore: String(score),
              shootoffClosest: isClosest,
              shootoffNotes: notes,
              isShootoffDone: true,
              isShootoffWinner: false,
              needsShootoff: false,
            })
            .where(eq(rankings.id, rankRec.id));
        }
      }

      await db.insert(activityLogs).values({
        action: "record_shootoff",
        userName: "Admin",
        detail: { categoryId, tahap, itemsCount: items.length },
      });

      // Trigger socket & cache clear
      notifyViewerRealtime(slug);

      return c.json({
        success: true,
        message: "Hasil Shoot-Off berhasil disimpan. Posisi ranking definitif telah diperbarui.",
      });
    }
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});
