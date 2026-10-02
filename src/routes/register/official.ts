import { Hono } from "hono";
import { db } from "../../db";
import { participants } from "../../db/schema";
import { eq, or } from "drizzle-orm";

export const officialRouter = new Hono();

// ==========================================
// POST /upload-foto-official
// Unggah Foto ID Card Formal/Non-Formal untuk Official/Pendamping
// ==========================================
officialRouter.post("/upload-foto-official", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { uniqueId, id, fileBase64, mimeType = "image/jpeg" } = body;
    const targetId = uniqueId || id;

    if (!targetId || !fileBase64) {
      return c.json({ success: false, message: "ID dan file foto wajib disertakan." }, 400);
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId);
    const participant = await db.query.participants.findFirst({
      where: isUuid
        ? or(eq(participants.uniqueId, targetId), eq(participants.id, targetId))
        : eq(participants.uniqueId, targetId),
    });

    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan." }, 404);
    }

    const { saveBase64File } = await import("../../lib/storage");
    const saved = await saveBase64File(
      "official",
      `Official_${participant.uniqueId}_${Date.now()}.jpg`,
      fileBase64,
      mimeType
    );

    const fullUrl = `https://api.sangsakala.com${saved.relativeUrl}`;

    await db
      .update(participants)
      .set({ fotoUrl: fullUrl })
      .where(eq(participants.id, participant.id));

    return c.json({
      success: true,
      message: "Foto Official berhasil disimpan!",
      fotoUrl: fullUrl,
    });
  } catch (err: any) {
    console.error("❌ [Upload Foto Official Error]:", err);
    return c.json({ success: false, message: err.message || "Gagal mengunggah foto" }, 500);
  }
});
