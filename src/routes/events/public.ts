import { Hono } from "hono";
import { db } from "../../db";
import { events, eventCategories } from "../../db/schema";
import { eq, desc, asc } from "drizzle-orm";
import { sortCategoriesCanonical } from "../../lib/categoryOrder";

export const publicEventsRouter = new Hono();

// Helper Smart Status Mapping
function determineEventStatus(e: any): "upcoming" | "ongoing" | "completed" {
  if (e.status === "finished" || e.status === "completed") return "completed";
  
  const today = new Date().toISOString().split("T")[0];
  const web = (e.config as any)?.web || {};
  const start = e.dateStart ? String(e.dateStart).split("T")[0] : (web.date ? String(web.date).split("T")[0] : null);
  const end = e.dateEnd ? String(e.dateEnd).split("T")[0] : start;

  if (start && today < start) return "upcoming";
  if (start && end && today >= start && today <= end) return "ongoing";
  if (end && today > end) return "completed";

  return "upcoming";
}

// 1. GET /events/public - Mengembalikan daftar seluruh event publik
publicEventsRouter.get("/", async (c) => {
  try {
    const allEvents = await db.query.events.findMany({
      orderBy: [desc(events.dateStart)],
    });

    const publicList = allEvents
      .filter((e) => e.status !== "draft" && e.status !== "archived")
      .map((e) => {
        const cfg = (e.config as any) || {};
        const web = cfg.web || {};
        const calculatedStatus = determineEventStatus(e);

        return {
          id: e.id,
          title: e.name,
          slug: e.slug,
          date: e.dateStart || web.date || "",
          dateStart: e.dateStart || web.date || "",
          dateEnd: e.dateEnd || web.date || "",
          location: e.venue || web.location || "",
          venue: e.venue || web.location || "",
          description: e.description || web.description || "",
          status: calculatedStatus,
          dbStatus: e.status,
          imageUrl: web.imageUrl || `/images/events/${e.slug}.png`,
          thbUrl: web.thbUrl || "",
          wagUrl: web.wagUrl || "",
          externalRegistrationUrl: web.externalRegistrationUrl || "",
          scoreUrl: `https://${e.slug}.sangsakala.com`,
          registrationEndDate: web.registration?.endDate || "",
          registrationEndTime: web.registration?.endTime || "",
          isRegistrationLocked: Boolean(web.registration?.isLocked),
          registrationLockMessage: web.registration?.lockMessage || "",
          allowMultipleCategories: Boolean(web.allowMultipleCategories),
          requireKta: e.ktaRequirement === "REQUIRED" || e.ktaRequirement === "HYBRID",
          ktaRequirement: e.ktaRequirement || "NOT_REQUIRED",
          paymentMethod: e.paymentMethod || "MANUAL",
          evaluationTagLabel: e.evaluationTagLabel || "",
          bankInfo: web.bankInfo || null,
          contacts: web.contacts || [],
          viewerHeader: cfg.viewerHeader || null,
          faviconUrl: cfg.viewerHeader?.logos?.[2]?.url || cfg.viewerHeader?.logos?.[1]?.url || cfg.viewerHeader?.logos?.[0]?.url || "/favicon.ico",
        };
      });

    return c.json({
      success: true,
      events: publicList,
      total: publicList.length,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 2. GET /events/public/:slug - Mengembalikan detail 1 event + kategori bertanding
publicEventsRouter.get("/:slug", async (c) => {
  try {
    const slugOrId = c.req.param("slug");
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slugOrId);

    const event = await db.query.events.findFirst({
      where: isUuid ? eq(events.id, slugOrId) : eq(events.slug, slugOrId),
    });

    if (!event) {
      return c.json({ success: false, message: `Event '${slugOrId}' tidak ditemukan` }, 404);
    }

    const cfg = (event.config as any) || {};
    const web = cfg.web || {};
    const calculatedStatus = determineEventStatus(event);

    // Ambil seluruh kategori bertanding dari tabel event_categories
    const categoriesDb = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, event.id),
      orderBy: [asc(eventCategories.name)],
    });

    const sortedCategories = sortCategoriesCanonical(categoriesDb);

    const eventData = {
      id: event.id,
      title: event.name,
      name: event.name,
      slug: event.slug,
      date: event.dateStart || web.date || "",
      dateStart: event.dateStart || web.date || "",
      dateEnd: event.dateEnd || web.date || "",
      location: event.venue || web.location || "",
      venue: event.venue || web.location || "",
      description: event.description || web.description || "",
      status: calculatedStatus,
      dbStatus: event.status,
      imageUrl: web.imageUrl || `/images/events/${event.slug}.png`,
      thbUrl: web.thbUrl || "",
      wagUrl: web.wagUrl || "",
      externalRegistrationUrl: web.externalRegistrationUrl || "",
      scoreUrl: `https://${event.slug}.sangsakala.com`,
      apresiasiJuara: web.apresiasiJuara || "",
      skPemenangUrl: web.skPemenangUrl || "",
      allowMultipleCategories: Boolean(web.allowMultipleCategories),
      requireKta: event.ktaRequirement === "REQUIRED" || event.ktaRequirement === "HYBRID",
      ktaRequirement: event.ktaRequirement || "NOT_REQUIRED",
      paymentMethod: event.paymentMethod || "MANUAL",
      evaluationTagLabel: event.evaluationTagLabel || "",
      registrationEndDate: web.registration?.endDate || "",
      registrationEndTime: web.registration?.endTime || "",
      isRegistrationLocked: Boolean(web.registration?.isLocked),
      registrationLockMessage: web.registration?.lockMessage || "",
      bankInfo: web.bankInfo || null,
      contacts: web.contacts || [],
      documentationPhotos: web.documentationPhotos || [],
      documentationDriveUrl: web.documentationDriveUrl || "",
      viewerHeader: cfg.viewerHeader || null,
      og: cfg.og || null,
      lock: {
        isLocked: event.status === "draft" || Boolean(cfg.lock?.isLocked),
        message: cfg.lock?.message || (event.status === "draft" ? "Event ini masih dalam tahap persiapan (Draft) oleh panitia pelaksana." : ""),
        bypassKey: cfg.lock?.bypassKey || (event.status === "draft" ? `${event.slug}-preview` : ""),
      },
      faviconUrl: cfg.viewerHeader?.logos?.[2]?.url || cfg.viewerHeader?.logos?.[1]?.url || cfg.viewerHeader?.logos?.[0]?.url || "/favicon.ico",
      categories: sortedCategories.map((c) => {
        const maxArrow = Math.max(
          Number(c.arrowKualifikasi) || 0,
          Number(c.arrowEliminasi) || 0,
          Number(c.arrowAduan) || 0,
        );

        const isOfficial = Boolean(c.isOfficial) || c.slug === "official" || c.name.toLowerCase().includes("official");

        return {
          id: c.id,          // UUID DB SSOT
          slug: c.slug,      // slug ringkas (e.g. u9-pa)
          name: c.name,
          price: c.price || 185000,
          gender: c.gender || "All",
          maxAge: c.maxAge || undefined,
          targetFaceType: isOfficial ? null : (c.targetFaceType || "RING_6"),
          panahPerRambahan: isOfficial ? null : (maxArrow > 0 ? maxArrow : 6),
          arrowKualifikasi: c.arrowKualifikasi,
          arrowEliminasi: c.arrowEliminasi,
          arrowAduan: c.arrowAduan,
          isOfficial,
          quotaKualifikasi: c.quotaKualifikasi,
          quotaEliminasi: c.quotaEliminasi,
          quotaAduan: c.quotaAduan,
        };
      }),
    };

    return c.json({
      success: true,
      event: eventData,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});
