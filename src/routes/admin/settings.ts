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
import { saveBase64File } from "../../lib/storage";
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
  getActiveEvent,
  getActiveEventSlug,
  triggerWebRevalidation,
} from "./_helpers";
import { appSettings } from "../../db/schema";

export const settingsRouter = new Hono();

// ==========================================
// 0. GET /admin/events & PATCH /admin/active-event
// Manajemen Multi-Event & Selektor Event Aktif
// ==========================================
settingsRouter.get("/events", async (c) => {
  try {
    const allEvents = await db.query.events.findMany({
      orderBy: [desc(events.createdAt)],
    });
    const activeSlug = await getActiveEventSlug();

    return c.json({
      success: true,
      events: allEvents.map((e) => ({
        id: e.id,
        slug: e.slug,
        name: e.name,
        venue: e.venue,
        dateStart: e.dateStart,
        status: e.status,
        ktaRequirement: e.ktaRequirement,
        paymentMethod: e.paymentMethod,
        evaluationTagLabel: e.evaluationTagLabel,
      })),
      activeEventSlug: activeSlug,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

settingsRouter.patch("/events/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { ktaRequirement, paymentMethod, evaluationTagLabel, status, lock } = body;

    // Ambil event saat ini untuk merge config
    const currentEvent = await db.query.events.findFirst({
      where: eq(events.id, id),
    });

    if (!currentEvent) {
      return c.json({ success: false, message: "Event tidak ditemukan" }, 404);
    }

    const currentConfig = (currentEvent.config as any) || {};
    const updatedConfig = { ...currentConfig };

    if (lock !== undefined) {
      updatedConfig.lock = {
        ...(currentConfig.lock || {}),
        ...lock,
      };
    }

    const [updated] = await db
      .update(events)
      .set({
        status: status !== undefined ? status : undefined,
        ktaRequirement: ktaRequirement !== undefined ? ktaRequirement : undefined,
        paymentMethod: paymentMethod !== undefined ? paymentMethod : undefined,
        evaluationTagLabel: evaluationTagLabel !== undefined ? evaluationTagLabel : undefined,
        config: updatedConfig,
      })
      .where(eq(events.id, id))
      .returning();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_event_config",
      userName: "Admin",
      detail: {
        eventId: id,
        eventName: updated?.name,
        changes: {
          status,
          ktaRequirement,
          paymentMethod,
          evaluationTagLabel,
          lock,
        },
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: `Konfigurasi event "${updated.name}" berhasil diperbarui!`,
      data: updated,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

settingsRouter.patch("/active-event", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { slug } = body;

    if (!slug) {
      return c.json({ success: false, message: "Slug event harus diisi" }, 400);
    }

    const targetEvent = await db.query.events.findFirst({
      where: eq(events.slug, slug),
    });

    if (!targetEvent) {
      return c.json({ success: false, message: `Event "${slug}" tidak ditemukan` }, 404);
    }

    // Simpan ke app_settings
    await db
      .insert(appSettings)
      .values({
        key: "active_event_slug",
        value: slug,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: {
          value: slug,
          updatedAt: new Date(),
        },
      });

    // Invalidate viewer cache & notify
    invalidateViewerCache();
    notifyViewerRealtime();
    notifySocketLiveScore("ALL");

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "change_active_event",
      userName: "Admin",
      detail: {
        eventId: targetEvent.id,
        eventName: targetEvent.name,
        slug: targetEvent.slug,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: `Event aktif berhasil diubah ke "${targetEvent.name}"`,
      activeEvent: {
        id: targetEvent.id,
        slug: targetEvent.slug,
        name: targetEvent.name,
      },
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 10. GET /admin/maintenance (and also accessible as /public/maintenance)
// ==========================================
settingsRouter.get("/maintenance", async (c) => {
  try {
    const event = await getActiveEvent();

    const config = (event?.config as any) || {};
    const maintenance = config.maintenance || {
      enabled: false,
      message: "Kami sedang melakukan optimalisasi sistem dan persiapan data agar performa maksimal.",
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

    const event = await getActiveEvent();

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

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_maintenance",
      userName: "Admin",
      detail: {
        eventId: event.id,
        eventName: event.name,
        enabled: updatedMaintenance.enabled,
        message: updatedMaintenance.message,
        estimatedEndTime: updatedMaintenance.estimatedEndTime,
      },
    }).catch(() => {});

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

      // Audit Trail
      await db.insert(activityLogs).values({
        action: "reset_aduan",
        userName: "Admin",
        detail: {
          resetAll: true,
          message: "Reset seluruh match aduan dan kunci bagan semua kategori",
        },
      }).catch(() => {});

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

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "reset_aduan",
      userName: "Admin",
      detail: {
        resetAll: false,
        categoryId: category.id,
        categoryName: category.name,
        categorySlug: category.slug,
        message: `Reset match aduan dan kunci bagan kategori ${category.name}`,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: `Match aduan untuk kategori "${category.name}" berhasil dibersihkan!`,
    });
  } catch (error: any) {
    console.error("❌ [Reset Aduan Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 8. KONFIGURASI E-SERTIFIKAT & PENANDATANGAN RESMI
// ==========================================
// GET /admin/certificate-config - Ambil konfigurasi sertifikat event
settingsRouter.get("/certificate-config", async (c) => {
  try {
    const slugQuery = c.req.query("eventSlug");
    const activeSlug = slugQuery || (await getActiveEventSlug());
    const event = await db.query.events.findFirst({
      where: eq(events.slug, activeSlug),
    });

    if (!event) {
      return c.json({ success: false, message: "Event tidak ditemukan" }, 404);
    }

    const baseDefault = {
      eventCode: "",
      period: "",
      bgCert: "",
      qrLogoUrl: "/logo-fespati-garut.png",
      eventTitle: event.name || "",
      eventDate: "",
      eventLocation: event.venue || "",
      eventDateLocation: "",
      signerPelaksana: {
        name: "",
        title: "Ketua Pelaksana",
        event: event.name || "",
        date: "",
        logoUrl: "/logo-fespati-garut.png",
      },
      signerPengcab: {
        name: "ALIF FIRMANSYAH",
        title: "Ketua Pengcab FESPATI Garut",
        event: "Pengurus Cabang FESPATI Kabupaten Garut",
        date: "",
        logoUrl: "/logo-fespati-garut.png",
      },
      signerJuri: {
        name: "",
        title: "Komite Wasit / Juri Pertandingan",
        event: "Bidang Perwasitan & Penjurian",
        date: "",
        logoUrl: "/logo-fespati-garut.png",
      },
    };

    const currentConfig = (event.config as any) || {};
    const certConfig = {
      ...baseDefault,
      ...(currentConfig.certificate || {}),
      signerPelaksana: {
        ...baseDefault.signerPelaksana,
        ...(currentConfig.certificate?.signerPelaksana || {}),
      },
      signerPengcab: {
        ...baseDefault.signerPengcab,
        ...(currentConfig.certificate?.signerPengcab || {}),
      },
      signerJuri: {
        ...baseDefault.signerJuri,
        ...(currentConfig.certificate?.signerJuri || {}),
      },
    };

    return c.json({
      success: true,
      eventId: event.id,
      eventSlug: event.slug,
      eventName: event.name,
      certificate: certConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// PATCH /admin/certificate-config - Simpan konfigurasi sertifikat event
settingsRouter.patch("/certificate-config", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { eventSlug, certificate } = body;

    const activeSlug = eventSlug || (await getActiveEventSlug());
    const event = await db.query.events.findFirst({
      where: eq(events.slug, activeSlug),
    });

    if (!event) {
      return c.json({ success: false, message: "Event tidak ditemukan" }, 404);
    }

    const currentConfig = (event.config as any) || {};
    const updatedCertificate = {
      ...(currentConfig.certificate || {}),
      ...certificate,
    };

    const newConfig = {
      ...currentConfig,
      certificate: updatedCertificate,
    };

    await db
      .update(events)
      .set({ config: newConfig })
      .where(eq(events.id, event.id));

    invalidateViewerCache();
    notifyViewerRealtime();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_certificate_config",
      userName: "Admin",
      detail: {
        eventId: event.id,
        eventName: event.name,
        eventSlug: event.slug,
        certificate: updatedCertificate,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: "Konfigurasi E-Sertifikat berhasil disimpan!",
      certificate: updatedCertificate,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// POST /admin/certificate-upload - Upload file HD background sertifikat / logo TTD
settingsRouter.post("/certificate-upload", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { fileBase64, fileName = "cert_asset.png", mimeType = "image/png" } = body;

    if (!fileBase64) {
      return c.json({ success: false, message: "File gambar base64 harus disertakan" }, 400);
    }

    const saved = await saveBase64File("certificates", fileName, fileBase64, mimeType);
    return c.json({
      success: true,
      message: "File berhasil diunggah",
      url: saved.relativeUrl,
      size: saved.size,
    });
  } catch (error: any) {
    console.error("❌ [Cert Upload Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 9. KONFIGURASI HEADER & SPONSOR SCORE VIEWER
// ==========================================
settingsRouter.get("/viewer-config", async (c) => {
  try {
    const event = await getActiveEvent();
    if (!event) {
      return c.json({ success: false, message: "Event tidak ditemukan" }, 404);
    }
    const currentConfig = (event.config as any) || {};
    return c.json({
      success: true,
      event: {
        id: event.id,
        name: event.name,
        slug: event.slug,
      },
      viewerHeader: currentConfig.viewerHeader || {
        showFespatiBadge: true,
        customBadgeText: "STANDAR RESMI FESPATI",
        logos: [],
      },
      sponsors: currentConfig.sponsors || [],
      defaultCategory: currentConfig.defaultCategory || "",
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

settingsRouter.patch("/viewer-config", async (c) => {
  try {
    const event = await getActiveEvent();
    if (!event) {
      return c.json({ success: false, message: "Event tidak ditemukan" }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const { viewerHeader, sponsors, defaultCategory } = body;

    const currentConfig = (event.config as any) || {};
    const newConfig = {
      ...currentConfig,
      ...(viewerHeader !== undefined ? { viewerHeader } : {}),
      ...(sponsors !== undefined ? { sponsors } : {}),
      ...(defaultCategory !== undefined ? { defaultCategory } : {}),
    };

    await db
      .update(events)
      .set({ config: newConfig })
      .where(eq(events.id, event.id));

    invalidateViewerCache();
    notifyViewerRealtime();

    await db.insert(activityLogs).values({
      action: "update_viewer_config",
      userName: "Admin",
      detail: {
        eventId: event.id,
        eventName: event.name,
        eventSlug: event.slug,
        viewerHeader,
        sponsorsCount: Array.isArray(sponsors) ? sponsors.length : 0,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: "Konfigurasi Header dan Sponsor Score Viewer berhasil disimpan!",
      config: newConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

settingsRouter.post("/viewer-upload", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { fileBase64, fileName = "asset.png", mimeType = "image/png", folder = "logos" } = body;
    if (!fileBase64) {
      return c.json({ success: false, message: "File gambar base64 harus disertakan" }, 400);
    }
    const targetFolder = folder === "sponsors" ? "sponsors" : "logos";
    const saved = await saveBase64File(targetFolder, fileName, fileBase64, mimeType);
    return c.json({
      success: true,
      message: "File berhasil diunggah",
      url: saved.relativeUrl,
      size: saved.size,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 10. PATCH /admin/events/:id/web-config
// ==========================================
settingsRouter.patch("/events/:id/web-config", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { description, web } = body;

    const event = await db.query.events.findFirst({
      where: or(eq(events.id, id), eq(events.slug, id)),
    });

    if (!event) {
      return c.json({ success: false, message: "Event tidak ditemukan" }, 404);
    }

    const currentConfig = (event.config as any) || {};
    const updatedWeb = {
      ...(currentConfig.web || {}),
      ...(web || {}),
    };

    const newConfig = {
      ...currentConfig,
      web: updatedWeb,
    };

    const updateData: any = { config: newConfig };
    if (description !== undefined) {
      updateData.description = description;
    }

    await db.update(events).set(updateData).where(eq(events.id, event.id));

    // Trigger on-demand revalidation ke sangsakala-web via loopback
    await triggerWebRevalidation("events");

    await db.insert(activityLogs).values({
      action: "update_event_web_config",
      userName: "Admin",
      detail: {
        eventId: event.id,
        eventName: event.name,
        web: updatedWeb,
      },
    }).catch(() => {});

    return c.json({
      success: true,
      message: "Konfigurasi publikasi website event berhasil disimpan!",
      config: newConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 11. POST /admin/events-upload
// Upload Poster Image (JPG, PNG, WEBP) atau Dokumen THB (PDF)
// ==========================================
settingsRouter.post("/events-upload", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { fileBase64, fileName, type } = body;

    if (!fileBase64 || !fileName) {
      return c.json({ success: false, message: "Berkas fileBase64 dan fileName wajib disertakan" }, 400);
    }

    const isPdf = type === "pdf" || fileName.toLowerCase().endsWith(".pdf");
    const targetFolder = isPdf ? "documents" : "posters";
    const mimeType = isPdf ? "application/pdf" : "image/jpeg";

    const cleanName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const saved = await saveBase64File(targetFolder, cleanName, fileBase64, mimeType);

    return c.json({
      success: true,
      message: `Berkas ${cleanName} berhasil diunggah!`,
      url: saved.relativeUrl,
      size: saved.size,
    });
  } catch (error: any) {
    console.error("❌ [Upload Event File Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 12. POST /admin/revalidate-web
// On-Demand Revalidation Manual dari Admin UI
// ==========================================
settingsRouter.post("/revalidate-web", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const tag = body?.tag || "events";

    await triggerWebRevalidation(tag);

    return c.json({
      success: true,
      message: `Pembaruan cache website untuk tag '${tag}' berhasil dipicu! Data landing page & event di sangsakala.com langsung tersinkronkan.`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});


