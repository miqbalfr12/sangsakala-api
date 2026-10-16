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
  EVENT_SLUG,
  getActiveEvent,
} from "./_helpers";

export const stagesRouter = new Hono();

// ==========================================
// 8. GET /admin/stages
// List Status Lock & Unlock Tab Seluruh Kategori
// ==========================================
stagesRouter.get("/stages", async (c) => {
  try {
    const activeEvent = await getActiveEvent();
    const eventId = activeEvent?.id;

    const rawCategories = await db
      .select({
        id: eventCategories.id,
        slug: eventCategories.slug,
        name: eventCategories.name,
        showKualifikasi: eventCategories.showKualifikasi,
        showEliminasi: eventCategories.showEliminasi,
        showAduan: eventCategories.showAduan,
        quotaKualifikasi: eventCategories.quotaKualifikasi,
        quotaEliminasi: eventCategories.quotaEliminasi,
        quotaAduan: eventCategories.quotaAduan,
        rambahanKualifikasi: eventCategories.rambahanKualifikasi,
        arrowKualifikasi: eventCategories.arrowKualifikasi,
        rambahanEliminasi: eventCategories.rambahanEliminasi,
        arrowEliminasi: eventCategories.arrowEliminasi,
        rambahanAduan: eventCategories.rambahanAduan,
        arrowAduan: eventCategories.arrowAduan,
        penilaianAduan: eventCategories.penilaianAduan,
        isOfficial: eventCategories.isOfficial,
      })
      .from(eventCategories)
      .where(eventId ? eq(eventCategories.eventId, eventId) : undefined);

    const categories = sortCategoriesCanonical(
      rawCategories.filter(
        (c) => !c.isOfficial && c.slug !== "official" && !c.name?.toLowerCase().includes("official")
      )
    );

    return c.json({ success: true, categories });
  } catch (error: any) {
    console.error("❌ [Get Stages Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 9. PATCH /admin/stages/:id
// Update Status Lock/Unlock Tab Per Kategori
// ==========================================
const updateStageSchema = z.object({
  showKualifikasi: z.boolean().optional(),
  showEliminasi: z.boolean().optional(),
  showAduan: z.boolean().optional(),
});

stagesRouter.patch("/stages/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const parseResult = updateStageSchema.safeParse(body);

    if (!parseResult.success) {
      return c.json({ success: false, message: "Validasi gagal", errors: parseResult.error.format() }, 400);
    }

    const updateData: any = { ...parseResult.data };
    if (updateData.showEliminasi !== undefined) {
      updateData.isEliminasiLocked = !updateData.showEliminasi;
    }
    if (updateData.showAduan !== undefined) {
      updateData.isAduanLocked = !updateData.showAduan;
    }

    if (Object.keys(updateData).length === 0) {
      return c.json({ success: false, message: "Tidak ada field yang diubah" }, 400);
    }

    const [updatedCat] = await db
      .update(eventCategories)
      .set(updateData)
      .where(eq(eventCategories.id, id))
      .returning();

    if (!updatedCat) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // Beritahu socket server agar live viewer me-refresh stage tab & bersihkan cache
    notifyViewerRealtime(updatedCat.slug);
    notifySocketLiveScore(updatedCat.slug);

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_stage",
      userName: "Admin",
      detail: {
        categoryId: id,
        categoryName: updatedCat.name,
        categorySlug: updatedCat.slug,
        changes: updateData,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: `Status tahapan ${updatedCat.name} berhasil diperbarui`,
      category: updatedCat,
    });
  } catch (error: any) {
    console.error("❌ [Update Stage Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 10. POST /admin/stages/batch
// Tindakan Cepat Massal (Buka/Tutup Semua)
// ==========================================
const batchStageSchema = z.object({
  action: z.enum([
    "open_all_kualifikasi",
    "close_all_kualifikasi",
    "open_all_eliminasi",
    "close_all_eliminasi",
    "open_all_aduan",
    "close_all_aduan",
    "reset_default",
  ]),
});

stagesRouter.post("/stages/batch", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const parseResult = batchStageSchema.safeParse(body);

    if (!parseResult.success) {
      return c.json({ success: false, message: "Aksi tidak valid" }, 400);
    }

    const { action } = parseResult.data;
    let updateSet: any = {};
    let msg = "";

    switch (action) {
      case "open_all_kualifikasi":
        updateSet = { showKualifikasi: true };
        msg = "Seluruh tab Kualifikasi berhasil DIBUKA";
        break;
      case "close_all_kualifikasi":
        updateSet = { showKualifikasi: false };
        msg = "Seluruh tab Kualifikasi berhasil DIKUNCI (Menampilkan Daftar Peserta)";
        break;
      case "open_all_eliminasi":
        updateSet = { showEliminasi: true, isEliminasiLocked: false };
        msg = "Seluruh tab Eliminasi berhasil DIBUKA";
        break;
      case "close_all_eliminasi":
        updateSet = { showEliminasi: false, isEliminasiLocked: true };
        msg = "Seluruh tab Eliminasi berhasil DIKUNCI";
        break;
      case "open_all_aduan":
        updateSet = { showAduan: true, isAduanLocked: false };
        msg = "Seluruh tab Aduan (Bagan) berhasil DIBUKA";
        break;
      case "close_all_aduan":
        updateSet = { showAduan: false, isAduanLocked: true };
        msg = "Seluruh tab Aduan (Bagan) berhasil DIKUNCI";
        break;
      case "reset_default":
        updateSet = { showKualifikasi: false, showEliminasi: false, showAduan: false, isEliminasiLocked: true, isAduanLocked: true };
        msg = "Tahapan turnamen berhasil direset ke Default (Semua Tab Dikunci / Menampilkan Daftar Peserta)";
        break;
    }

    await db.update(eventCategories).set(updateSet);

    // Beritahu socket server & bersihkan cache seluruh kategori
    notifyViewerRealtime("ALL");
    notifySocketLiveScore("ALL");

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "batch_stage",
      userName: "Admin",
      detail: {
        batchAction: action,
        message: msg,
        appliedSettings: updateSet,
      },
    }).catch(() => {});

    return c.json({ success: true, message: msg });
  } catch (error: any) {
    console.error("❌ [Batch Stage Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});
