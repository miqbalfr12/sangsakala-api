import { Hono } from "hono";
import { db } from "../../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  rankings,
} from "../../db/schema";
import { eq, and, asc, inArray } from "drizzle-orm";
import { sortCategoriesCanonical } from "../../lib/categoryOrder";
import { getActiveEvent, isUUID } from "../admin/_helpers";
import { SingleFlight } from "../../lib/singleFlight";

export const stagesRouter = new Hono();

// 🚀 SingleFlight: Mencegah dogpiling/thundering herd pada endpoint berat
const rankingsSingleFlight = new SingleFlight<any>();
const stagesSingleFlight = new SingleFlight<any>();

stagesRouter.get("/rankings/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const tahap = c.req.query("tahap") || "KUALIFIKASI";
    const eventParam = c.req.query("event") || c.req.query("eventSlug");

    let targetEvent: any = null;
    if (eventParam) {
      const isEvUuid = isUUID(eventParam);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }
    if (!targetEvent) {
      targetEvent = await getActiveEvent();
    }

    // Cari kategori berdasarkan UUID atau slug (Multi-Event Aware)
    const isUuid = isUUID(categoryId);
    let category: any = null;

    if (isUuid) {
      if (targetEvent) {
        category = await db.query.eventCategories.findFirst({
          where: and(eq(eventCategories.id, categoryId), eq(eventCategories.eventId, targetEvent.id)),
        });
        if (!category) {
          const foreignCat = await db.query.eventCategories.findFirst({
            where: eq(eventCategories.id, categoryId),
          });
          if (foreignCat) {
            category = await db.query.eventCategories.findFirst({
              where: and(eq(eventCategories.slug, foreignCat.slug), eq(eventCategories.eventId, targetEvent.id)),
            });
          }
        }
      } else {
        category = await db.query.eventCategories.findFirst({
          where: eq(eventCategories.id, categoryId),
        });
      }
    } else if (targetEvent) {
      category = await db.query.eventCategories.findFirst({
        where: and(eq(eventCategories.slug, categoryId), eq(eventCategories.eventId, targetEvent.id)),
      });
    }

    if (!category && !targetEvent) {
      category = await db.query.eventCategories.findFirst({
        where: eq(eventCategories.slug, categoryId),
      });
    }

    if (!category) {
      return c.json({ success: false, message: `Kategori "${categoryId}" tidak ditemukan` }, 404);
    }

    // 🚀 SingleFlight: Dedup concurrent requests (proyektor + penonton + admin)
    const flightKey = `${targetEvent?.slug || "default"}:${category.id}:${tahap}`;
    const responseData = await rankingsSingleFlight.do(flightKey, async () => {
      const rankList = await db.query.rankings.findMany({
        where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, tahap)),
        orderBy: [rankings.rank],
      });

      // Ambil detail nama & kontingen HANYA untuk peserta yang ada di kategori ini (hemat RAM & query terfilter)
      const pIds = rankList.map((r) => r.participantId);
      const pList = pIds.length > 0
        ? await db.query.participants.findMany({
            where: inArray(participants.id, pIds),
          })
        : [];
      const pMap = new Map<string, typeof pList[0]>();
      for (const p of pList) {
        pMap.set(p.id, p);
      }

      const result = rankList.map((r) => {
        const p = pMap.get(r.participantId);
        return {
          rank: r.rank,
          participantId: r.participantId,
          uniqueId: p ? p.uniqueId : "-",
          nama: p ? p.name : "Peserta",
          kontingen: p ? p.kontingen || p.asalSekolah || "-" : "-",
          totalSkor: r.totalSkor,
          jmlPlus: r.jmlPlus,
          jml6: r.jml6,
          jml5: r.jml5,
          needsShootoff: r.needsShootoff,
        };
      });

      return {
        success: true,
        category: {
          id: category.id,
          name: category.name,
          slug: category.slug,
          quotaEliminasi: category.quotaEliminasi,
        },
        tahap,
        count: result.length,
        rankings: result,
      };
    });

    return c.json(responseData);
  } catch (error: any) {
    console.error("❌ [Rankings Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 6. GET /scores/stages
// Mengembalikan status tab visibility untuk seluruh kategori
// ==========================================
stagesRouter.get("/stages", async (c) => {
  try {
    const activeEvent = await getActiveEvent();
    const eventId = activeEvent?.id;

    // 🚀 SingleFlight: Dedup concurrent ISR revalidation + multi-viewer requests
    const flightKey = `stages:${eventId || "default"}`;
    const responseData = await stagesSingleFlight.do(flightKey, async () => {
      const list = await db
        .select({
          id: eventCategories.id,
          slug: eventCategories.slug,
          name: eventCategories.name,
          showKualifikasi: eventCategories.showKualifikasi,
          showEliminasi: eventCategories.showEliminasi,
          showAduan: eventCategories.showAduan,
          isEliminasiLocked: eventCategories.isEliminasiLocked,
          isAduanLocked: eventCategories.isAduanLocked,
        })
        .from(eventCategories)
        .where(eventId ? eq(eventCategories.eventId, eventId) : undefined);

      const stagesMap: Record<string, any> = {};
      const sanitizedList = sortCategoriesCanonical(
        list.map((item) => {
          const isU9 = (item.slug || "").toLowerCase().includes("u9") || (item.name || "").toLowerCase().includes("u9");
          const effectiveShowEliminasi = !isU9 && item.isEliminasiLocked === false && Boolean(item.showEliminasi);
          const effectiveShowAduan = !isU9 && item.isAduanLocked === false && Boolean(item.showAduan);

          const resItem = {
            id: item.id,
            slug: item.slug,
            name: item.name,
            showKualifikasi: Boolean(item.showKualifikasi),
            showEliminasi: effectiveShowEliminasi,
            showAduan: effectiveShowAduan,
          };
          stagesMap[item.slug] = resItem;
          return resItem;
        })
      );

      return { success: true, stages: stagesMap, list: sanitizedList };
    });

    return c.json(responseData);
  } catch (error: any) {
    console.error("❌ [Get Stages Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 7. GET /scores/stages/:slug
// Mengembalikan status tab visibility untuk satu kategori aktif
// ==========================================
stagesRouter.get("/stages/:slug", async (c) => {
  try {
    const slug = c.req.param("slug");
    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.slug, slug),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const isU9 = (category.slug || "").toLowerCase().includes("u9") || (category.name || "").toLowerCase().includes("u9");
    const effectiveShowEliminasi = !isU9 && category.isEliminasiLocked === false && Boolean(category.showEliminasi);
    const effectiveShowAduan = !isU9 && category.isAduanLocked === false && Boolean(category.showAduan);

    return c.json({
      success: true,
      category: {
        id: category.id,
        slug: category.slug,
        name: category.name,
        showKualifikasi: Boolean(category.showKualifikasi),
        showEliminasi: effectiveShowEliminasi,
        showAduan: effectiveShowAduan,
      },
    });
  } catch (error: any) {
    console.error("❌ [Get Category Stage Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// Map Cache In-Memory per Kategori di API
