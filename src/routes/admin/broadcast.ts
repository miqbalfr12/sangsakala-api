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

export const broadcastRouter = new Hono();

// ==========================================
// 23. WHATSAPP BROADCAST CONTROLLER (Stage Lock & G-BT)
// ==========================================

// GET /admin/broadcast/config - Ambil konfigurasi WhatsApp Target & URL Basis
broadcastRouter.get("/broadcast/config", async (c) => {
  try {
    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });

    const config = (event?.config as any) || {};
    const broadcastTarget = config.whatsappBroadcastTarget || "120363427406135898@g.us";
    const scoreViewerBaseUrl = config.whatsappScoreViewerBaseUrl || process.env.SCORE_VIEWER_URL || "https://indonesia-horsebow-competition-2026.sangsakala.com";

    return c.json({
      success: true,
      config: {
        whatsappBroadcastTarget: broadcastTarget,
        whatsappScoreViewerBaseUrl: scoreViewerBaseUrl,
      },
    });
  } catch (error: any) {
    console.error("❌ [Get Broadcast Config Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// PATCH /admin/broadcast/config - Simpan konfigurasi WhatsApp Target & URL Basis
broadcastRouter.patch("/broadcast/config", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { whatsappBroadcastTarget, whatsappScoreViewerBaseUrl } = body;

    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });

    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    const currentConfig = (event.config as any) || {};
    const newConfig = {
      ...currentConfig,
      whatsappBroadcastTarget: typeof whatsappBroadcastTarget === "string" && whatsappBroadcastTarget.trim()
        ? whatsappBroadcastTarget.trim()
        : currentConfig.whatsappBroadcastTarget || "120363427406135898@g.us",
      whatsappScoreViewerBaseUrl: typeof whatsappScoreViewerBaseUrl === "string" && whatsappScoreViewerBaseUrl.trim()
        ? whatsappScoreViewerBaseUrl.trim()
        : currentConfig.whatsappScoreViewerBaseUrl || "https://indonesia-horsebow-competition-2026.sangsakala.com",
    };

    await db.update(events).set({ config: newConfig }).where(eq(events.id, event.id));

    return c.json({
      success: true,
      message: "Konfigurasi WhatsApp Broadcast berhasil disimpan!",
      config: {
        whatsappBroadcastTarget: newConfig.whatsappBroadcastTarget,
        whatsappScoreViewerBaseUrl: newConfig.whatsappScoreViewerBaseUrl,
      },
    });
  } catch (error: any) {
    console.error("❌ [Update Broadcast Config Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// POST /admin/broadcast/stage-event - Trigger kirim pesan broadcast tahapan / G-BT
broadcastRouter.post("/broadcast/stage-event", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const {
      categoryId,
      actionType,
      stage,
      targetNumber,
      customMessage,
      durationMinutes,
      scoreViewerBaseUrl,
    } = body;

    if (!actionType) {
      return c.json({ success: false, message: "Parameter actionType wajib diisi" }, 400);
    }

    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });

    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    let category: any = null;
    if (categoryId) {
      category = await db.query.eventCategories.findFirst({
        where: isUUID(categoryId)
          ? eq(eventCategories.id, categoryId)
          : eq(eventCategories.slug, categoryId),
      });
    }

    const config = (event.config as any) || {};
    const defaultTarget = config.whatsappBroadcastTarget || "120363427406135898@g.us";
    const finalTarget = (targetNumber || defaultTarget).trim();

    const defaultScoreUrl = config.whatsappScoreViewerBaseUrl || "https://indonesia-horsebow-competition-2026.sangsakala.com";
    const finalScoreUrl = (scoreViewerBaseUrl || defaultScoreUrl).trim();

    let messageToSend = customMessage?.trim();
    if (!messageToSend) {
      messageToSend = generateBroadcastMessage({
        actionType,
        categoryName: category?.name || "Semua Kategori",
        categorySlug: category?.slug || "",
        stageName: stage === "ELIMINASI" ? "Eliminasi" : stage === "ADUAN" ? "Aduan 1v1" : "Kualifikasi",
        scoreViewerBaseUrl: finalScoreUrl,
        durationMinutes: Number(durationMinutes) || 20,
      });
    }

    // Kirim pesan via WhatsApp Webhook
    const sendResult = await sendWhatsAppMessage(finalTarget, messageToSend);

    // Simpan audit log panitia
    const user = c.get("user") as UserTokenPayload;
    await db.insert(activityLogs).values({
      eventId: event.id,
      userId: user?.userId || null,
      userName: user?.name || "Admin",
      action: `broadcast_${actionType}`,
      detail: {
        target: finalTarget,
        categoryId: category?.id || null,
        categorySlug: category?.slug || null,
        categoryName: category?.name || null,
        actionType,
        stage: stage || null,
        message: messageToSend,
        sendResult,
      },
      createdAt: new Date(),
    });

    if (!sendResult) {
      return c.json({
        success: false,
        message: `Gagal mengirim notifikasi WhatsApp ke ${finalTarget}. Periksa koneksi bot.`,
      }, 500);
    }

    return c.json({
      success: true,
      message: `Pesan WhatsApp berhasil dikirim ke ${finalTarget}!`,
      target: finalTarget,
      messagePreview: messageToSend,
    });
  } catch (error: any) {
    console.error("❌ [Broadcast Stage Event Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});



