import { Hono } from "hono";
import { db } from "../../db";
import { participants, participantCategories } from "../../db/schema";
import { eq, or, and, isNull, isNotNull, ne, inArray } from "drizzle-orm";
import { saveBase64File } from "../../lib/storage";
import { processRemoveBg } from "../../lib/removebg";
import { verifyPanitiaAccess } from "../../lib/auth-helper";

export const removebgRouter = new Hono();

/**
 * Helper verifikasi hak akses khusus Master Admin
 */
async function checkMasterAuth(c: any, bodyPin?: string): Promise<boolean> {
  const auth = await verifyPanitiaAccess(c, "master", bodyPin);
  return Boolean(auth.authorized && auth.role === "master");
}

// ==========================================
// 1. POST /admin/removebg/regenerate/:participantId
// Regenerate cutout foto atlet dari foto absen menggunakan AI
// ==========================================
removebgRouter.post("/regenerate/:participantId", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const pin = body?.pin;

    const isMaster = await checkMasterAuth(c, pin);
    if (!isMaster) {
      return c.json({ success: false, message: "Akses ditolak. Fitur ini khusus Master Admin." }, 403);
    }

    const participantId = c.req.param("participantId");
    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, participantId),
    });

    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    // Ambil fotoAbsenUrl dari participantCategories (ambil yang pertama kali tersedia)
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.participantId, participant.id),
    });
    const pCatWithPhoto = pCats.find((pc) => pc.fotoAbsenUrl && pc.fotoAbsenUrl.trim() !== "");
    const sourcePhoto = pCatWithPhoto?.fotoAbsenUrl || participant.fotoUrl;

    if (!sourcePhoto) {
      return c.json(
        { success: false, message: "Peserta belum memiliki foto absen untuk diproses" },
        400
      );
    }

    const fotoCutoutUrl = await processRemoveBg(sourcePhoto, "uploads/nobg", participant.id);

    await db
      .update(participants)
      .set({
        fotoCutoutUrl,
        fotoCutoutSource: "auto",
      })
      .where(eq(participants.id, participant.id));

    return c.json({
      success: true,
      fotoCutoutUrl,
    });
  } catch (error: any) {
    console.error("❌ [RemoveBG Regenerate Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 2. POST /admin/removebg/upload/:participantId
// Upload manual PNG transparan untuk atlet
// ==========================================
removebgRouter.post("/upload/:participantId", async (c) => {
  try {
    const contentType = c.req.header("content-type") || "";
    let base64Data = "";
    let fileName = "";
    let mimeType = "image/png";
    let bodyPin: string | undefined;

    const participantId = c.req.param("participantId");

    if (contentType.includes("multipart/form-data")) {
      const parsedBody = await c.req.parseBody();
      bodyPin = typeof parsedBody["pin"] === "string" ? parsedBody["pin"] : undefined;
      const file = parsedBody["file"] || parsedBody["image"] || parsedBody["photo"];

      if (file && typeof file === "object" && "arrayBuffer" in file) {
        const arrayBuffer = await (file as Blob).arrayBuffer();
        base64Data = Buffer.from(arrayBuffer).toString("base64");
        if ((file as any).name) fileName = (file as any).name;
        if ((file as any).type) mimeType = (file as any).type;
      } else if (typeof file === "string") {
        base64Data = file;
      }
    } else {
      const jsonBody = await c.req.json().catch(() => ({}));
      bodyPin = jsonBody?.pin;
      base64Data = jsonBody.base64 || jsonBody.fileBase64 || jsonBody.image || jsonBody.foto || "";
      if (jsonBody.fileName) fileName = jsonBody.fileName;
      if (jsonBody.mimeType) mimeType = jsonBody.mimeType;
    }

    const isMaster = await checkMasterAuth(c, bodyPin);
    if (!isMaster) {
      return c.json({ success: false, message: "Akses ditolak. Fitur ini khusus Master Admin." }, 403);
    }

    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, participantId),
    });

    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    if (!base64Data) {
      return c.json(
        { success: false, message: "File gambar PNG atau data base64 tidak ditemukan" },
        400
      );
    }

    const targetFileName = fileName || `${participantId}_manual_nobg.png`;
    const saved = await saveBase64File("nobg", targetFileName, base64Data, mimeType);

    await db
      .update(participants)
      .set({
        fotoCutoutUrl: saved.relativeUrl,
        fotoCutoutSource: "manual",
      })
      .where(eq(participants.id, participant.id));

    return c.json({
      success: true,
      fotoCutoutUrl: saved.relativeUrl,
    });
  } catch (error: any) {
    console.error("❌ [RemoveBG Upload Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 3. GET /admin/removebg/status
// Status statistik foto cutout seluruh peserta
// ==========================================
removebgRouter.get("/status", async (c) => {
  try {
    const isMaster = await checkMasterAuth(c);
    if (!isMaster) {
      return c.json({ success: false, message: "Akses ditolak. Fitur ini khusus Master Admin." }, 403);
    }

    const allParts = await db.query.participants.findMany({
      columns: {
        id: true,
        fotoCutoutUrl: true,
        fotoCutoutSource: true,
      },
    });

    const total = allParts.length;
    let withCutout = 0;
    let withoutCutout = 0;
    let manualCount = 0;
    let autoCount = 0;

    for (const p of allParts) {
      if (p.fotoCutoutUrl && p.fotoCutoutUrl.trim() !== "") {
        withCutout++;
        if (p.fotoCutoutSource === "manual") {
          manualCount++;
        } else {
          autoCount++;
        }
      } else {
        withoutCutout++;
      }
    }

    return c.json({
      total,
      withCutout,
      withoutCutout,
      manualCount,
      autoCount,
      bulkJob: {
        running: bulkJobState.running,
        total: bulkJobState.total,
        processed: bulkJobState.processed,
        failed: bulkJobState.failed,
        startedAt: bulkJobState.startedAt,
        finishedAt: bulkJobState.finishedAt,
        percentDone: bulkJobState.total > 0
          ? Math.round((bulkJobState.processed + bulkJobState.failed) / bulkJobState.total * 100)
          : 0,
      },
    });
  } catch (error: any) {
    console.error("❌ [RemoveBG Status Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// In-memory state untuk bulk job progress (reset saat API restart)
// ==========================================
export const bulkJobState = {
  running: false,
  total: 0,
  processed: 0,
  failed: 0,
  startedAt: null as string | null,
  finishedAt: null as string | null,
};

// ==========================================
// 4. POST /admin/removebg/bulk
// Fire-and-forget: return 202 langsung, proses di background
// ==========================================
removebgRouter.post("/bulk", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const pin = body?.pin;

    const isMaster = await checkMasterAuth(c, pin);
    if (!isMaster) {
      return c.json({ success: false, message: "Akses ditolak. Fitur ini khusus Master Admin." }, 403);
    }

    if (bulkJobState.running) {
      return c.json({
        success: false,
        message: "Bulk job sedang berjalan.",
        progress: {
          total: bulkJobState.total,
          processed: bulkJobState.processed,
          failed: bulkJobState.failed,
        },
      }, 409);
    }

    // Cari peserta yang belum memiliki fotoCutoutUrl
    const participantsWithoutCutout = await db.query.participants.findMany({
      where: or(isNull(participants.fotoCutoutUrl), eq(participants.fotoCutoutUrl, "")),
    });

    const pIds = participantsWithoutCutout.map((p) => p.id);
    const allPCats = pIds.length > 0
      ? await db.query.participantCategories.findMany({
          where: and(
            inArray(participantCategories.participantId, pIds),
            isNotNull(participantCategories.fotoAbsenUrl),
            ne(participantCategories.fotoAbsenUrl, "")
          ),
        })
      : [];

    const pCatMap = new Map<string, string>();
    for (const pc of allPCats) {
      if (pc.fotoAbsenUrl && !pCatMap.has(pc.participantId)) {
        pCatMap.set(pc.participantId, pc.fotoAbsenUrl);
      }
    }

    const toProcess = participantsWithoutCutout.filter((p) => {
      const source = pCatMap.get(p.id) ||
        (p.fotoUrl && (p.fotoUrl.includes("/uploads/absen/") || p.fotoUrl.includes("uploads/absen")) ? p.fotoUrl : null);
      return Boolean(source);
    });

    if (toProcess.length === 0) {
      return c.json({ success: true, message: "Tidak ada peserta yang perlu diproses.", queued: 0 });
    }

    // Reset progress state & return 202 langsung tanpa blocking
    bulkJobState.running = true;
    bulkJobState.total = toProcess.length;
    bulkJobState.processed = 0;
    bulkJobState.failed = 0;
    bulkJobState.startedAt = new Date().toISOString();
    bulkJobState.finishedAt = null;

    // Fire-and-forget — proses di background tanpa await
    (async () => {
      for (const p of toProcess) {
        const sourcePhoto =
          pCatMap.get(p.id) ||
          (p.fotoUrl && (p.fotoUrl.includes("/uploads/absen/") || p.fotoUrl.includes("uploads/absen")) ? p.fotoUrl : null);
        if (!sourcePhoto) continue;
        try {
          const cutoutUrl = await processRemoveBg(sourcePhoto, "uploads/nobg", p.id);
          await db.update(participants).set({ fotoCutoutUrl: cutoutUrl, fotoCutoutSource: "auto" }).where(eq(participants.id, p.id));
          bulkJobState.processed++;
        } catch (err: any) {
          console.error(`❌ [RemoveBG Bulk] Gagal peserta ${p.id}:`, err?.message || err);
          bulkJobState.failed++;
        }
      }
      bulkJobState.running = false;
      bulkJobState.finishedAt = new Date().toISOString();
      console.log(`✅ [RemoveBG Bulk] Selesai: ${bulkJobState.processed} berhasil, ${bulkJobState.failed} gagal.`);
    })().catch((err) => {
      console.error("❌ [RemoveBG Bulk Fatal]:", err);
      bulkJobState.running = false;
    });

    return c.json({
      success: true,
      message: `Bulk job dimulai untuk ${toProcess.length} peserta. Cek progress via GET /admin/removebg/status.`,
      queued: toProcess.length,
    }, 202);

  } catch (error: any) {
    console.error("❌ [RemoveBG Bulk Error]:", error);
    bulkJobState.running = false;
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
