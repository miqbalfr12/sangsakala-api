import { Hono } from "hono";
import { db } from "../../db";
import { eventCategories, participantCategories, events, activityLogs } from "../../db/schema";
import { eq, and, sql, or } from "drizzle-orm";
import { getActiveEvent } from "./_helpers";
import { sortCategoriesCanonical } from "../../lib/categoryOrder";

export const adminCategoriesRouter = new Hono();

// Helper untuk memicu revalidasi Next.js cache web (Internal Loopback localhost:3003)
async function triggerWebRevalidation(tag = "events") {
  try {
    const internalUrl = process.env.WEB_REVALIDATE_URL || "http://localhost:3003/api/revalidate";
    const secret = process.env.REVALIDATION_SECRET || "sangsakala-revalidate-secret-2026";
    await fetch(`${internalUrl}?secret=${encodeURIComponent(secret)}&tag=${encodeURIComponent(tag)}`, {
      method: "POST",
    }).catch(() => {});
  } catch (e) {
    // Silent fail on background revalidation
  }
}

// 1. GET /admin/categories - Daftar seluruh kategori pada event aktif
adminCategoriesRouter.get("/", async (c) => {
  try {
    const event = await getActiveEvent();
    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    const categories = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, event.id),
    });

    // Ambil jumlah peserta per kategori
    const counts = await db
      .select({
        categoryId: participantCategories.categoryId,
        count: sql<number>`cast(count(${participantCategories.id}) as integer)`,
      })
      .from(participantCategories)
      .groupBy(participantCategories.categoryId);

    const countMap = new Map<string, number>();
    counts.forEach((row) => {
      if (row.categoryId) countMap.set(row.categoryId, row.count);
    });

    const enriched = categories.map((cat) => ({
      ...cat,
      participantCount: countMap.get(cat.id) || 0,
    }));

    return c.json({
      success: true,
      event: { id: event.id, name: event.name, slug: event.slug },
      categories: sortCategoriesCanonical(enriched),
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 2. POST /admin/categories - Buat kategori baru pada event aktif
adminCategoriesRouter.post("/", async (c) => {
  try {
    const event = await getActiveEvent();
    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const {
      name,
      slug,
      price = 185000,
      targetFaceType = "RING_6",
      gender = "All",
      maxAge = null,
      isOfficial = false,
      quotaKualifikasi = null,
      quotaEliminasi = 32,
      quotaAduan = 16,
      arrowKualifikasi = 6,
      rambahanKualifikasi = 6,
    } = body;

    if (!name || !slug) {
      return c.json({ success: false, message: "Nama kategori dan slug wajib diisi" }, 400);
    }

    const cleanSlug = String(slug).toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");

    // Cek duplikasi slug di event ini
    const existing = await db.query.eventCategories.findFirst({
      where: and(
        eq(eventCategories.eventId, event.id),
        eq(eventCategories.slug, cleanSlug)
      ),
    });

    if (existing) {
      return c.json({ success: false, message: `Slug '${cleanSlug}' sudah digunakan pada event ini` }, 400);
    }

    const [created] = await db
      .insert(eventCategories)
      .values({
        eventId: event.id,
        name: name.trim(),
        slug: cleanSlug,
        price: Number(price) || 185000,
        targetFaceType,
        gender,
        maxAge: maxAge ? Number(maxAge) : null,
        isOfficial: Boolean(isOfficial),
        quotaKualifikasi: quotaKualifikasi ? Number(quotaKualifikasi) : null,
        quotaEliminasi: Number(quotaEliminasi) || 32,
        quotaAduan: Number(quotaAduan) || 16,
        arrowKualifikasi: Number(arrowKualifikasi) || 6,
        rambahanKualifikasi: Number(rambahanKualifikasi) || 6,
      })
      .returning();

    // Trigger revalidasi cache web
    triggerWebRevalidation("events");

    return c.json({
      success: true,
      message: `Kategori '${created.name}' berhasil ditambahkan!`,
      category: created,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 3. PATCH /admin/categories/:id - Update konfigurasi / harga kategori
adminCategoriesRouter.patch("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));

    const category = await db.query.eventCategories.findFirst({
      where: or(eq(eventCategories.id, id), eq(eventCategories.slug, id)),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const updateData: any = {};
    if (body.name !== undefined) updateData.name = body.name.trim();
    if (body.price !== undefined) updateData.price = Number(body.price);
    if (body.targetFaceType !== undefined) updateData.targetFaceType = body.targetFaceType;
    if (body.gender !== undefined) updateData.gender = body.gender;
    if (body.maxAge !== undefined) updateData.maxAge = body.maxAge ? Number(body.maxAge) : null;
    if (body.quotaKualifikasi !== undefined) updateData.quotaKualifikasi = body.quotaKualifikasi ? Number(body.quotaKualifikasi) : null;
    if (body.quotaEliminasi !== undefined) updateData.quotaEliminasi = Number(body.quotaEliminasi);
    if (body.quotaAduan !== undefined) updateData.quotaAduan = Number(body.quotaAduan);
    if (body.arrowKualifikasi !== undefined) updateData.arrowKualifikasi = Number(body.arrowKualifikasi);
    if (body.rambahanKualifikasi !== undefined) updateData.rambahanKualifikasi = Number(body.rambahanKualifikasi);
    if (body.isOfficial !== undefined) updateData.isOfficial = Boolean(body.isOfficial);

    const [updated] = await db
      .update(eventCategories)
      .set(updateData)
      .where(eq(eventCategories.id, category.id))
      .returning();

    triggerWebRevalidation("events");

    return c.json({
      success: true,
      message: `Kategori '${updated.name}' berhasil diperbarui!`,
      category: updated,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 4. DELETE /admin/categories/:id - Hapus kategori (dengan proteksi atlet)
adminCategoriesRouter.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");

    const category = await db.query.eventCategories.findFirst({
      where: or(eq(eventCategories.id, id), eq(eventCategories.slug, id)),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // Proteksi: Cek apakah sudah ada peserta terdaftar
    const registered = await db.query.participantCategories.findFirst({
      where: eq(participantCategories.categoryId, category.id),
    });

    if (registered) {
      return c.json({
        success: false,
        message: `Tidak dapat menghapus kategori '${category.name}' karena sudah ada atlet yang terdaftar!`,
      }, 400);
    }

    await db.delete(eventCategories).where(eq(eventCategories.id, category.id));

    triggerWebRevalidation("events");

    return c.json({
      success: true,
      message: `Kategori '${category.name}' berhasil dihapus!`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});
