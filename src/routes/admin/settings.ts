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

export const settingsRouter = new Hono();

// ==========================================
// 10. GET /admin/maintenance (and also accessible as /public/maintenance)
// ==========================================
settingsRouter.get("/maintenance", async (c) => {
  try {
    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });

    const config = (event?.config as any) || {};
    const maintenance = config.maintenance || {
      enabled: false,
      message: "Kami sedang melakukan optimalisasi sistem dan persiapan data untuk Indonesia Horsebow Competition 2026 agar performa maksimal.",
      estimatedEndTime: "03:00 WIB",
      bypassKey: "ihc2026-vip",
    };

    return c.json({ success: true, maintenance });
  } catch (error: any) {
    console.error("❌ [Get Maintenance Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 11. PATCH /admin/maintenance
// ==========================================
settingsRouter.patch("/maintenance", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { enabled, message, estimatedEndTime, bypassKey } = body;

    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });

    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    const currentConfig = (event.config as any) || {};
    const currentMaint = currentConfig.maintenance || {};

    const updatedMaintenance = {
      enabled: typeof enabled === "boolean" ? enabled : (currentMaint.enabled ?? false),
      message: typeof message === "string" ? message : (currentMaint.message || "Kami sedang melakukan optimalisasi sistem dan persiapan data untuk Indonesia Horsebow Competition 2026 agar performa maksimal."),
      estimatedEndTime: typeof estimatedEndTime === "string" ? estimatedEndTime : (currentMaint.estimatedEndTime || "03:00 WIB"),
      bypassKey: typeof bypassKey === "string" ? bypassKey : (currentMaint.bypassKey || "ihc2026-vip"),
      updatedAt: new Date().toISOString(),
    };

    const newConfig = {
      ...currentConfig,
      maintenance: updatedMaintenance,
    };

    await db.update(events).set({ config: newConfig }).where(eq(events.id, event.id));

    // Beritahu socket server
    notifySocketLiveScore("ALL");

    return c.json({
      success: true,
      message: `Mode Maintenance berhasil ${updatedMaintenance.enabled ? "DIAKTIFKAN 🔒" : "DINONAKTIFKAN 🔓"}`,
      maintenance: updatedMaintenance,
    });
  } catch (error: any) {
    console.error("❌ [Update Maintenance Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 12. POST /admin/settings/reset-aduan
// Reset / Bersihkan Match Aduan Dummy (Per Kategori atau Seluruh Kategori)
// ==========================================
settingsRouter.post("/settings/reset-aduan", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { categoryId, resetAll } = body;

    if (resetAll) {
      // Hapus seluruh record aduan_matches
      await db.delete(aduanMatches);

      // Kunci kembali seluruh tahapan aduan
      await db
        .update(eventCategories)
        .set({
          isAduanLocked: true,
          showAduan: false,
        });

      // Reset data aduan peserta
      await db
        .update(participantCategories)
        .set({
          isPassAduan: false,
          seedAduan: null,
          gelombangAduan: null,
          bantalanAduan: null,
          targetAduan: null,
          gbtAduanLabel: null,
        });

      // Invalidate semua viewer cache & socket notification
      invalidateViewerCache();
      notifyViewerRealtime();

      return c.json({
        success: true,
        message: "Seluruh match aduan dan konfigurasi bagan (semua kategori) berhasil dibersihkan!",
      });
    }

    if (!categoryId) {
      return c.json({ success: false, message: "Pilih kategori atau aktifkan resetAll" }, 400);
    }

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // Hapus aduan_matches kategori ini
    await db.delete(aduanMatches).where(eq(aduanMatches.categoryId, category.id));

    // Kunci kembali tahapan aduan kategori ini
    await db
      .update(eventCategories)
      .set({
        isAduanLocked: true,
        showAduan: false,
      })
      .where(eq(eventCategories.id, category.id));

    // Reset data aduan peserta kategori ini
    await db
      .update(participantCategories)
      .set({
        isPassAduan: false,
        seedAduan: null,
        gelombangAduan: null,
        bantalanAduan: null,
        targetAduan: null,
        gbtAduanLabel: null,
      })
      .where(eq(participantCategories.categoryId, category.id));

    // Invalidate viewer cache kategori ini & socket notification
    invalidateViewerCache(category.slug);
    notifyViewerRealtime(category.slug);

    return c.json({
      success: true,
      message: `Match aduan untuk kategori "${category.name}" berhasil dibersihkan!`,
    });
  } catch (error: any) {
    console.error("❌ [Reset Aduan Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

