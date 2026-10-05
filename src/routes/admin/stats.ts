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
import { eq, and, desc, asc, sql, ilike, or, count, inArray } from "drizzle-orm";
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

export const statsRouter = new Hono();

// ==========================================
// 1. GET /admin/stats
// Statistik Ringkas Dashboard IT
// ==========================================
statsRouter.get("/stats", async (c) => {
  try {
    const activeEvent = await getActiveEvent();
    const eventId = activeEvent?.id;

    const totalParticipants = await db
      .select({ count: sql<number>`count(*)` })
      .from(participants)
      .where(eventId ? eq(participants.eventId, eventId) : undefined);

    const totalLunas = await db
      .select({ count: sql<number>`count(*)` })
      .from(participantCategories)
      .innerJoin(participants, eq(participantCategories.participantId, participants.id))
      .where(
        and(
          eq(participantCategories.paymentStatus, "LUNAS"),
          eventId ? eq(participants.eventId, eventId) : undefined
        )
      );

    const totalHadir = await db
      .select({ count: sql<number>`count(*)` })
      .from(participantCategories)
      .innerJoin(participants, eq(participantCategories.participantId, participants.id))
      .where(
        and(
          eq(participantCategories.hadir, true),
          eventId ? eq(participants.eventId, eventId) : undefined
        )
      );

    const pendingQueue = await db
      .select({ count: sql<number>`count(*)` })
      .from(scoreQueue)
      .innerJoin(eventCategories, eq(scoreQueue.categoryId, eventCategories.id))
      .where(
        and(
          eq(scoreQueue.status, "PENDING"),
          eventId ? eq(eventCategories.eventId, eventId) : undefined
        )
      );

    const failedSync = await db
      .select({ count: sql<number>`count(*)` })
      .from(gasSyncLog)
      .where(eq(gasSyncLog.status, "FAILED"));

    const rawCategories = await db.query.eventCategories.findMany({
      where: eventId ? eq(eventCategories.eventId, eventId) : undefined,
    });

    const categories = sortCategoriesCanonical(
      rawCategories.map((cat) => ({
        ...cat,
        isOfficial: Boolean(cat.isOfficial) || cat.slug === "official" || cat.name.toLowerCase().includes("official"),
      }))
    );

    return c.json({
      success: true,
      activeEvent: activeEvent
        ? {
            id: activeEvent.id,
            slug: activeEvent.slug,
            name: activeEvent.name,
          }
        : null,
      stats: {
        totalParticipants: Number(totalParticipants[0]?.count || 0),
        totalLunas: Number(totalLunas[0]?.count || 0),
        totalHadir: Number(totalHadir[0]?.count || 0),
        pendingQueue: Number(pendingQueue[0]?.count || 0),
        failedSync: Number(failedSync[0]?.count || 0),
        totalCategories: categories.length,
      },
      categories,
    });
  } catch (error: any) {
    console.error("❌ [Admin Stats Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});



// ==========================================
// 1b. GET /admin/recap
// Rekapitulasi Sebaran Provinsi & Kelengkapan Data
// ==========================================
statsRouter.get("/recap", async (c) => {
  try {
    const activeEvent = await getActiveEvent();
    const eventId = activeEvent?.id;

    const allCats = await db.query.eventCategories.findMany({
      where: eventId ? eq(eventCategories.eventId, eventId) : undefined,
    });
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const allParts = await db.query.participants.findMany({
      where: eventId ? eq(participants.eventId, eventId) : undefined,
      orderBy: [asc(participants.name)],
    });

    const activePartIds = allParts.map((p) => p.id);
    const allPCats = activePartIds.length > 0
      ? await db.query.participantCategories.findMany({
          where: inArray(participantCategories.participantId, activePartIds),
        })
      : [];
    const pCatMap = new Map<string, typeof allPCats>();
    for (const pc of allPCats) {
      const list = pCatMap.get(pc.participantId) || [];
      list.push(pc);
      pCatMap.set(pc.participantId, list);
    }

    const isFilled = (val: string | null | undefined): boolean => {
      if (!val) return false;
      const t = val.trim();
      return t !== "" && t !== "-" && t !== "--";
    };

    const provStatsMap = new Map<string, { count: number; rawVariants: Set<string> }>();

    const pelajarIncomplete: any[] = [];
    const dewasaIncomplete: any[] = [];
    const officialNoPhoto: any[] = [];
    const lunasNoProof: any[] = [];

    let totalPelajar = 0;
    let totalDewasa = 0;
    let totalOfficial = 0;

    let pelajarNoNisnNoWilayahCount = 0;
    let pelajarNoNisnHasWilayahCount = 0;
    let pelajarHasNisnNoWilayahCount = 0;

    for (const p of allParts) {
      const pCats = pCatMap.get(p.id) || [];
      const userCats = pCats.map((pc) => catMap.get(pc.categoryId)).filter(Boolean);

      const isPelajar = userCats.some(
        (cat) =>
          cat?.slug &&
          (cat.slug.startsWith("u9") ||
            cat.slug.startsWith("u12") ||
            cat.slug.startsWith("u15") ||
            cat.slug.startsWith("u-") ||
            cat.name.toLowerCase().startsWith("u9") ||
            cat.name.toLowerCase().startsWith("u12") ||
            cat.name.toLowerCase().startsWith("u15"))
      );

      const isOfficial = userCats.some(
        (cat) =>
          Boolean(cat?.isOfficial) ||
          (cat?.slug && (cat.slug.includes("official") || cat.slug.includes("pendamping"))) ||
          (cat?.name && cat.name.toLowerCase().includes("official"))
      );

      const isDewasa =
        !isOfficial &&
        userCats.some(
          (cat) =>
            cat?.slug &&
            (cat.slug.startsWith("dewasa") ||
              cat.slug.startsWith("umum") ||
              cat.name.toLowerCase().includes("dewasa") ||
              cat.name.toLowerCase().includes("umum"))
        );

      if (isPelajar) totalPelajar++;
      if (isDewasa) totalDewasa++;
      if (isOfficial) totalOfficial++;

      // 1. Hitung Sebaran Provinsi
      const rawProv = isFilled(p.provinsi)
        ? p.provinsi
        : isFilled(p.koordinatorProvinsi)
        ? p.koordinatorProvinsi
        : "";
      const { normalized, raw } = normalizeProvince(rawProv);
      const existingProv = provStatsMap.get(normalized) || { count: 0, rawVariants: new Set<string>() };
      existingProv.count++;
      if (raw && raw !== "-") existingProv.rawVariants.add(raw);
      provStatsMap.set(normalized, existingProv);

      // Data Checks
      const hasNisn = isFilled(p.nisn);
      const hasProv = isFilled(p.provinsi) || isFilled(p.koordinatorProvinsi);
      const hasKab = isFilled(p.kabupatenKota) || isFilled(p.koordinatorKabupatenKota);
      const hasWilayah = hasProv && hasKab;

      const paymentStatuses = Array.from(new Set(pCats.map((pc) => pc.paymentStatus))).join(", ") || "PENDING";
      const contactWa = isFilled(p.whatsapp) ? p.whatsapp : isFilled(p.koordinatorWhatsapp) ? p.koordinatorWhatsapp : "-";
      const resolvedProv = isFilled(p.provinsi) ? p.provinsi! : isFilled(p.koordinatorProvinsi) ? p.koordinatorProvinsi! : "-";
      const resolvedKab = isFilled(p.kabupatenKota) ? p.kabupatenKota! : isFilled(p.koordinatorKabupatenKota) ? p.koordinatorKabupatenKota! : "-";

      // 2. Cek LUNAS tapi tidak ada bukti pembayaran (dan bukan Free Pass / Free Bypass)
      const hasProof = pCats.some((pc) => isFilled(pc.buktiUrl));
      const isLunas = pCats.some((pc) => pc.paymentStatus === "LUNAS");
      const isFree = p.isFreeBypass || pCats.some((pc) => pc.isFreePass);

      if (isLunas && !hasProof && !isFree) {
        lunasNoProof.push({
          id: p.id,
          uniqueId: p.uniqueId,
          name: p.name,
          gender: p.gender || "-",
          kategori: userCats.map((c) => c?.name).filter(Boolean).join(", ") || "-",
          orderId: p.orderId,
          kontingen: p.kontingen || "-",
          whatsapp: p.whatsapp || "-",
          koordinatorName: p.koordinatorName || "-",
          koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
          contactWa,
          provinsi: resolvedProv,
          kabupatenKota: resolvedKab,
          paymentStatus: paymentStatuses,
          fotoUrl: p.fotoUrl || null,
        });
      }

      // 3. Cek Pelajar Belum Lengkap Data
      if (isPelajar) {
        if (!hasNisn || !hasWilayah) {
          let subtype: "NO_NISN_NO_WILAYAH" | "NO_NISN_HAS_WILAYAH" | "HAS_NISN_NO_WILAYAH";
          const missingItems: string[] = [];

          if (!hasNisn && !hasWilayah) {
            subtype = "NO_NISN_NO_WILAYAH";
            missingItems.push("NISN");
            if (!hasProv && !hasKab) missingItems.push("Wilayah (Provinsi & Kab/Kota)");
            else if (!hasProv) missingItems.push("Provinsi");
            else missingItems.push("Kab/Kota");
            pelajarNoNisnNoWilayahCount++;
          } else if (!hasNisn && hasWilayah) {
            subtype = "NO_NISN_HAS_WILAYAH";
            missingItems.push("NISN");
            pelajarNoNisnHasWilayahCount++;
          } else {
            subtype = "HAS_NISN_NO_WILAYAH";
            if (!hasProv && !hasKab) missingItems.push("Wilayah (Provinsi & Kab/Kota)");
            else if (!hasProv) missingItems.push("Provinsi");
            else missingItems.push("Kab/Kota");
            pelajarHasNisnNoWilayahCount++;
          }

          pelajarIncomplete.push({
            id: p.id,
            uniqueId: p.uniqueId,
            name: p.name,
            gender: p.gender || "-",
            kategori: userCats
              .filter(
                (c) =>
                  c?.slug &&
                  (c.slug.startsWith("u9") ||
                    c.slug.startsWith("u12") ||
                    c.slug.startsWith("u15") ||
                    c.slug.startsWith("u-") ||
                    c.name.toLowerCase().startsWith("u9") ||
                    c.name.toLowerCase().startsWith("u12") ||
                    c.name.toLowerCase().startsWith("u15"))
              )
              .map((c) => c?.name)
              .join(", "),
            orderId: p.orderId,
            asalSekolah: p.asalSekolah || "-",
            kontingen: p.kontingen || "-",
            whatsapp: p.whatsapp || "-",
            koordinatorName: p.koordinatorName || "-",
            koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
            contactWa,
            nisn: p.nisn || "-",
            hasNisn,
            hasProv,
            hasKab,
            hasWilayah,
            provinsi: resolvedProv,
            kabupatenKota: resolvedKab,
            missing: missingItems.join(", "),
            subtype,
            paymentStatus: paymentStatuses,
            fotoUrl: p.fotoUrl || null,
          });
        }
      }

      // 3. Cek Dewasa Belum Lengkap Wilayah
      if (isDewasa) {
        if (!hasWilayah) {
          const missingItems: string[] = [];
          if (!hasProv && !hasKab) missingItems.push("Wilayah (Provinsi & Kab/Kota)");
          else if (!hasProv) missingItems.push("Provinsi");
          else missingItems.push("Kab/Kota");

          dewasaIncomplete.push({
            id: p.id,
            uniqueId: p.uniqueId,
            name: p.name,
            gender: p.gender || "-",
            kategori: userCats
              .filter(
                (c) =>
                  c?.slug &&
                  (c.slug.startsWith("dewasa") ||
                    c.slug.startsWith("umum") ||
                    c.name.toLowerCase().includes("dewasa") ||
                    c.name.toLowerCase().includes("umum"))
              )
              .map((c) => c?.name)
              .join(", "),
            orderId: p.orderId,
            kontingen: p.kontingen || "-",
            whatsapp: p.whatsapp || "-",
            koordinatorName: p.koordinatorName || "-",
            koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
            contactWa,
            hasProv,
            hasKab,
            provinsi: resolvedProv,
            kabupatenKota: resolvedKab,
            missing: missingItems.join(", "),
            paymentStatus: paymentStatuses,
            fotoUrl: p.fotoUrl || null,
          });
        }
      }

      // 4. Cek Official Belum Upload Foto
      if (isOfficial) {
        const hasPhoto = isFilled(p.fotoUrl) && !p.fotoUrl!.includes("placeholder") && !p.fotoUrl!.includes("default");
        if (!hasPhoto) {
          officialNoPhoto.push({
            id: p.id,
            uniqueId: p.uniqueId,
            name: p.name,
            kategori: userCats
              .filter(
                (c) =>
                  Boolean(c?.isOfficial) ||
                  (c?.slug && (c.slug.includes("official") || c.slug.includes("pendamping"))) ||
                  (c?.name && c.name.toLowerCase().includes("official"))
              )
              .map((c) => c?.name)
              .join(", "),
            orderId: p.orderId,
            kontingen: p.kontingen || "-",
            whatsapp: p.whatsapp || "-",
            koordinatorName: p.koordinatorName || "-",
            koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
            contactWa,
            fotoUrl: p.fotoUrl || null,
            paymentStatus: paymentStatuses,
          });
        }
      }
    }

    const totalParticipantsCount = allParts.length;
    const provincesList = Array.from(provStatsMap.entries())
      .map(([name, data]) => ({
        province: name,
        count: data.count,
        percentage:
          totalParticipantsCount > 0
            ? Number(((data.count / totalParticipantsCount) * 100).toFixed(1))
            : 0,
        rawVariants: Array.from(data.rawVariants),
        isUnfilled: name === "(Belum Diisi)",
      }))
      .sort((a, b) => b.count - a.count);

    const knownProvincesCount = provincesList.filter((p) => !p.isUnfilled).length;

    // Kumpulkan Peserta Free Pass & Log Free Pass
    const freePassList: any[] = [];
    const partMap = new Map<string, typeof allParts[0]>();
    for (const p of allParts) {
      partMap.set(p.id, p);
      const pCats = pCatMap.get(p.id) || [];
      for (const pc of pCats) {
        if (pc.isFreePass || p.isFreeBypass) {
          const cat = catMap.get(pc.categoryId);
          freePassList.push({
            id: p.id,
            pCatId: pc.id,
            uniqueId: p.uniqueId,
            name: p.name,
            gender: p.gender || "-",
            orderId: p.orderId,
            categoryId: pc.categoryId,
            categoryName: cat?.name || "-",
            categorySlug: cat?.slug || "-",
            isFreePass: Boolean(pc.isFreePass),
            isFreeBypass: Boolean(p.isFreeBypass),
            paymentStatus: pc.paymentStatus,
            paymentSeq: pc.paymentSeq,
            verifiedAt: pc.paymentVerifiedAt,
            createdAt: pc.createdAt,
            kontingen: p.kontingen || "-",
            koordinatorName: p.koordinatorName || "-",
            contactWa: isFilled(p.whatsapp) ? p.whatsapp : isFilled(p.koordinatorWhatsapp) ? p.koordinatorWhatsapp : "-",
          });
        }
      }
    }

    const rawFreePassLogs = await db.query.activityLogs.findMany({
      where: or(
        eq(activityLogs.action, "toggle_category_free_pass"),
        eq(activityLogs.action, "payments_free_bypass")
      ),
      orderBy: [desc(activityLogs.createdAt)],
      limit: 100,
    });

    const freePassLogs = rawFreePassLogs.map((l) => {
      const detail: any = l.detail || {};
      const part = detail.participantId ? partMap.get(detail.participantId) : null;
      const cat = detail.categoryId ? catMap.get(detail.categoryId) : null;
      return {
        id: l.id,
        userName: l.userName || "Admin",
        action: l.action,
        isFreePass: detail.isFreePass ?? detail.isFree ?? true,
        participantName: part?.name || detail.name || "-",
        uniqueId: part?.uniqueId || detail.uniqueId || "-",
        orderId: part?.orderId || detail.orderId || "-",
        categoryName: cat?.name || detail.categoryName || "-",
        createdAt: l.createdAt,
        ipAddress: l.ipAddress || "-",
      };
    });

    return c.json({
      success: true,
      summary: {
        totalPeserta: totalParticipantsCount,
        totalProvinsi: knownProvincesCount,
        totalPelajar,
        totalPelajarIncomplete: pelajarIncomplete.length,
        pelajarNoNisnNoWilayahCount,
        pelajarNoNisnHasWilayahCount,
        pelajarHasNisnNoWilayahCount,
        totalDewasa,
        dewasaIncompleteCount: dewasaIncomplete.length,
        totalOfficial,
        officialNoPhotoCount: officialNoPhoto.length,
        totalFreePass: freePassList.length,
        totalLunasNoProof: lunasNoProof.length,
      },
      provinces: provincesList,
      pelajarIncomplete,
      dewasaIncomplete,
      officialNoPhoto,
      lunasNoProof,
      freePassList,
      freePassLogs,
    });
  } catch (error: any) {
    console.error("❌ [Admin Recap Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 1B. GET /admin/activity-logs
// Audit Trail Seluruh Aktivitas Panitia & Sistem
// ==========================================
statsRouter.get("/activity-logs", async (c) => {
  try {
    const actionFilter = c.req.query("action") || "all";
    const search = (c.req.query("search") || "").toLowerCase().trim();
    const limit = Math.min(parseInt(c.req.query("limit") || "200", 10), 500);
    const offset = parseInt(c.req.query("offset") || "0", 10);

    let conditions: any[] = [];

    if (actionFilter !== "all") {
      if (actionFilter === "validasi_pembayaran") {
        conditions.push(or(eq(activityLogs.action, "validate_payment"), eq(activityLogs.action, "resend_payment_ticket")));
      } else if (actionFilter === "tolak_pembayaran") {
        conditions.push(eq(activityLogs.action, "reject_payment"));
      } else if (actionFilter === "free_pass") {
        conditions.push(or(eq(activityLogs.action, "toggle_category_free_pass"), eq(activityLogs.action, "payments_free_bypass")));
      } else if (actionFilter === "peserta") {
        conditions.push(or(
          eq(activityLogs.action, "edit_participant"),
          eq(activityLogs.action, "create_manual_participant"),
          eq(activityLogs.action, "delete_participant"),
          eq(activityLogs.action, "import_participants")
        ));
      } else if (actionFilter === "klub") {
        conditions.push(or(
          eq(activityLogs.action, "create_club"),
          eq(activityLogs.action, "update_club"),
          eq(activityLogs.action, "delete_club")
        ));
      } else if (actionFilter === "gbt") {
        conditions.push(or(
          eq(activityLogs.action, "gbt_manual_override"),
          eq(activityLogs.action, "gbt_cancel_manual_override"),
          eq(activityLogs.action, "gbt_bulk_repack"),
          eq(activityLogs.action, "sync_gbt_to_participants"),
          eq(activityLogs.action, "publish_gbt_eliminasi"),
          eq(activityLogs.action, "gbt_draft_aduan"),
          eq(activityLogs.action, "gbt_publish_aduan"),
          eq(activityLogs.action, "gbt_lock_aduan"),
          eq(activityLogs.action, "gbt_update_juara")
        ));
      } else if (actionFilter === "tahapan") {
        conditions.push(or(
          eq(activityLogs.action, "update_stage"),
          eq(activityLogs.action, "batch_stage")
        ));
      } else if (actionFilter === "pengaturan") {
        conditions.push(or(
          eq(activityLogs.action, "update_event_config"),
          eq(activityLogs.action, "change_active_event"),
          eq(activityLogs.action, "update_maintenance"),
          eq(activityLogs.action, "reset_aduan"),
          eq(activityLogs.action, "update_certificate_config")
        ));
      } else if (actionFilter === "panitia") {
        conditions.push(or(
          eq(activityLogs.action, "create_panitia_user"),
          eq(activityLogs.action, "update_panitia_user"),
          eq(activityLogs.action, "delete_panitia_user")
        ));
      } else if (actionFilter === "skor_absen") {
        conditions.push(or(
          eq(activityLogs.action, "input_score"),
          eq(activityLogs.action, "absen_checkin"),
          eq(activityLogs.action, "runner_upload")
        ));
      } else if (actionFilter === "login") {
        conditions.push(eq(activityLogs.action, "panitia_login"));
      } else {
        conditions.push(eq(activityLogs.action, actionFilter));
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const logs = await db.query.activityLogs.findMany({
      where: whereClause,
      orderBy: [desc(activityLogs.createdAt)],
      limit,
      offset,
    });

    let filteredLogs = logs;
    if (search) {
      filteredLogs = logs.filter((l) => {
        const u = (l.userName || "").toLowerCase();
        const a = (l.action || "").toLowerCase();
        const ip = (l.ipAddress || "").toLowerCase();
        const detailStr = JSON.stringify(l.detail || {}).toLowerCase();
        return u.includes(search) || a.includes(search) || ip.includes(search) || detailStr.includes(search);
      });
    }

    const totalLogsRes = await db
      .select({ count: sql<number>`count(*)` })
      .from(activityLogs);
    const totalLogs = Number(totalLogsRes[0]?.count || 0);

    return c.json({
      success: true,
      data: filteredLogs,
      total: totalLogs,
      limit,
      offset,
    });
  } catch (error: any) {
    console.error("❌ [Activity Logs Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});
