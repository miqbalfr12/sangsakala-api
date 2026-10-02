import { Hono } from "hono";
import { db } from "../../db";
import { participants } from "../../db/schema";
import { eq, or } from "drizzle-orm";

export const profileRouter = new Hono();

// ==========================================
// 1. POST /update-wilayah
// Update data Provinsi & Kabupaten/Kota atlet (Lengkapi Data Wilayah)
// ==========================================
profileRouter.post("/update-wilayah", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { id, provinsi, kabupatenKota } = body;

    if (!id || !provinsi || !kabupatenKota) {
      return c.json(
        { success: false, message: "Data tidak lengkap. ID, provinsi, dan kabupatenKota wajib diisi." },
        400
      );
    }

    const provClean = provinsi.toString().trim();
    const kabClean = kabupatenKota.toString().trim();

    // ID bisa berupa uniqueId (misal "SS26-001"), orderId ("ORD-xxx"), atau UUID participants.id
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const whereClause = isUuid
      ? or(eq(participants.id, id), eq(participants.uniqueId, id), eq(participants.orderId, id))
      : or(eq(participants.uniqueId, id), eq(participants.orderId, id));

    const matched = await db.query.participants.findMany({
      where: whereClause,
    });

    if (matched.length === 0) {
      return c.json({ success: false, message: `Peserta dengan ID/Order ${id} tidak ditemukan.` }, 404);
    }

    // Update langsung di PostgreSQL
    await db
      .update(participants)
      .set({
        provinsi: provClean,
        kabupatenKota: kabClean,
      })
      .where(whereClause);

    return c.json({
      success: true,
      message: `Berhasil memperbarui data wilayah (${matched.length} peserta)`,
      updatedCount: matched.length,
    });
  } catch (error: any) {
    console.error("❌ [Update Wilayah Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 2. POST /update-nisn
// Update data NISN atlet (Lengkapi Data NISN)
// ==========================================
profileRouter.post("/update-nisn", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { id, nisn } = body;

    if (!id || nisn === undefined || nisn === null) {
      return c.json(
        { success: false, message: "Data tidak lengkap. ID dan NISN wajib diisi." },
        400
      );
    }

    const nisnClean = nisn.toString().trim();

    // ID bisa berupa uniqueId (misal "P-BAEELZ"), orderId ("ORD-xxx"), atau UUID participants.id
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const whereClause = isUuid
      ? or(eq(participants.id, id), eq(participants.uniqueId, id), eq(participants.orderId, id))
      : or(eq(participants.uniqueId, id), eq(participants.orderId, id));

    const matched = await db.query.participants.findMany({
      where: whereClause,
    });

    if (matched.length === 0) {
      return c.json({ success: false, message: `Peserta dengan ID/Order ${id} tidak ditemukan.` }, 404);
    }

    // Update langsung di PostgreSQL
    await db
      .update(participants)
      .set({
        nisn: nisnClean,
      })
      .where(whereClause);

    return c.json({
      success: true,
      message: `Berhasil memperbarui data NISN (${matched.length} peserta)`,
      updatedCount: matched.length,
      nisn: nisnClean,
    });
  } catch (error: any) {
    console.error("❌ [Update NISN Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
