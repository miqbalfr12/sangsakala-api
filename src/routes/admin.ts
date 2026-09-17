import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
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
} from "../db/schema";
import { autoPackCategoryGBT, getNextPaymentSeq } from "../lib/gbt";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { verifyPanitiaAccess } from "../lib/auth-helper";
import { eq, and, desc, asc, sql, ilike, or } from "drizzle-orm";
import Papa from "papaparse";
import bcrypt from "bcryptjs";
import { requireAuth } from "../middleware/jwt";
import { clearPinCache } from "./auth";
import { sortCategoriesCanonical } from "../lib/categoryOrder";
import { sendWhatsAppMessage } from "../lib/wabot";
import { generateBroadcastMessage } from "../lib/broadcastTemplates";
import type { UserTokenPayload } from "../lib/jwt";

export const adminRouter = new Hono();

// Wajib Autentikasi untuk seluruh endpoint admin
adminRouter.use("*", requireAuth);

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";
const EVENT_SLUG = "indonesia-horsebow-competition-2026";

function isUUID(str: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

// ==========================================
// 1. GET /admin/stats
// Statistik Ringkas Dashboard IT
// ==========================================
adminRouter.get("/stats", async (c) => {
  try {
    const totalParticipants = await db
      .select({ count: sql<number>`count(*)` })
      .from(participants);

    const totalLunas = await db
      .select({ count: sql<number>`count(*)` })
      .from(participantCategories)
      .where(eq(participantCategories.paymentStatus, "LUNAS"));

    const totalHadir = await db
      .select({ count: sql<number>`count(*)` })
      .from(participantCategories)
      .where(eq(participantCategories.hadir, true));

    const pendingQueue = await db
      .select({ count: sql<number>`count(*)` })
      .from(scoreQueue)
      .where(eq(scoreQueue.status, "PENDING"));

    const failedSync = await db
      .select({ count: sql<number>`count(*)` })
      .from(gasSyncLog)
      .where(eq(gasSyncLog.status, "FAILED"));

    const rawCategories = await db.query.eventCategories.findMany();

    const categories = sortCategoriesCanonical(
      rawCategories.map((cat) => ({
        ...cat,
        isOfficial: Boolean(cat.isOfficial) || cat.slug === "official" || cat.name.toLowerCase().includes("official"),
      }))
    );

    return c.json({
      success: true,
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

// Helper normalisasi nama provinsi
function normalizeProvince(raw: string | null | undefined): { normalized: string; raw: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed === "-" || trimmed === "--") {
    return { normalized: "(Belum Diisi)", raw: "-" };
  }
  const upper = trimmed.toUpperCase().replace(/\s+/g, " ");
  const clean = upper.replace(/[^A-Z0-9]/g, "");

  if (clean.includes("JAWABARAT") || clean.includes("WESTJAVA") || clean === "JABAR") {
    return { normalized: "JAWA BARAT", raw: trimmed };
  }
  if (clean.includes("JAWATIMUR") || clean.includes("EASTJAVA") || clean === "JATIM") {
    return { normalized: "JAWA TIMUR", raw: trimmed };
  }
  if (clean.includes("JAWATENGAH") || clean.includes("CENTRALJAVA") || clean === "JATENG") {
    return { normalized: "JAWA TENGAH", raw: trimmed };
  }
  if (clean.includes("DKIJAKARTA") || clean === "JAKARTA" || clean === "DKI") {
    return { normalized: "DKI JAKARTA", raw: trimmed };
  }
  if (clean.includes("DIYOGYAKARTA") || clean.includes("YOGYAKARTA") || clean === "DIY" || clean === "JOGJA") {
    return { normalized: "D.I. YOGYAKARTA", raw: trimmed };
  }
  if (clean.includes("BANTEN")) {
    return { normalized: "BANTEN", raw: trimmed };
  }
  if (clean.includes("BALI")) {
    return { normalized: "BALI", raw: trimmed };
  }
  if (clean.includes("NUSATENGGARABARAT") || clean === "NTB") {
    return { normalized: "NUSA TENGGARA BARAT", raw: trimmed };
  }
  if (clean.includes("NUSATENGGARATIMUR") || clean === "NTT") {
    return { normalized: "NUSA TENGGARA TIMUR", raw: trimmed };
  }
  if (clean.includes("LAMPUNG")) {
    return { normalized: "LAMPUNG", raw: trimmed };
  }
  if (clean.includes("SUMATERAUTARA") || clean === "SUMUT") {
    return { normalized: "SUMATERA UTARA", raw: trimmed };
  }
  if (clean.includes("SUMATERABARAT") || clean === "SUMBAR") {
    return { normalized: "SUMATERA BARAT", raw: trimmed };
  }
  if (clean.includes("SUMATERASELATAN") || clean === "SUMSEL") {
    return { normalized: "SUMATERA SELATAN", raw: trimmed };
  }
  if (clean.includes("RIAU") && !clean.includes("KEPULAUANRIAU")) {
    return { normalized: "RIAU", raw: trimmed };
  }
  if (clean.includes("KEPULAUANRIAU") || clean === "KEPRI") {
    return { normalized: "KEPULAUAN RIAU", raw: trimmed };
  }
  if (clean.includes("JAMBI")) {
    return { normalized: "JAMBI", raw: trimmed };
  }
  if (clean.includes("BENGKULU")) {
    return { normalized: "BENGKULU", raw: trimmed };
  }
  if (clean.includes("ACEH")) {
    return { normalized: "ACEH", raw: trimmed };
  }
  if (clean.includes("BANGKABELITUNG") || clean.includes("BABEL")) {
    return { normalized: "KEP. BANGKA BELITUNG", raw: trimmed };
  }
  if (clean.includes("KALIMANTANBARAT") || clean === "KALBAR") {
    return { normalized: "KALIMANTAN BARAT", raw: trimmed };
  }
  if (clean.includes("KALIMANTANTENGAH") || clean === "KALTENG") {
    return { normalized: "KALIMANTAN TENGAH", raw: trimmed };
  }
  if (clean.includes("KALIMANTANSELATAN") || clean === "KALSEL") {
    return { normalized: "KALIMANTAN SELATAN", raw: trimmed };
  }
  if (clean.includes("KALIMANTANTIMUR") || clean === "KALTIM") {
    return { normalized: "KALIMANTAN TIMUR", raw: trimmed };
  }
  if (clean.includes("KALIMANTANUTARA") || clean === "KALTARA") {
    return { normalized: "KALIMANTAN UTARA", raw: trimmed };
  }
  if (clean.includes("SULAWESISELATAN") || clean === "SULSEL") {
    return { normalized: "SULAWESI SELATAN", raw: trimmed };
  }
  if (clean.includes("SULAWESIUTARA") || clean === "SULUT") {
    return { normalized: "SULAWESI UTARA", raw: trimmed };
  }
  if (clean.includes("SULAWESITENGAH") || clean === "SULTENG") {
    return { normalized: "SULAWESI TENGAH", raw: trimmed };
  }
  if (clean.includes("SULAWESITENGGARA") || clean === "SULTRA") {
    return { normalized: "SULAWESI TENGGARA", raw: trimmed };
  }
  if (clean.includes("GORONTALO")) {
    return { normalized: "GORONTALO", raw: trimmed };
  }
  if (clean.includes("SULAWESIBARAT") || clean === "SULBAR") {
    return { normalized: "SULAWESI BARAT", raw: trimmed };
  }
  if (clean.includes("MALUKUUTARA")) {
    return { normalized: "MALUKU UTARA", raw: trimmed };
  }
  if (clean.includes("MALUKU")) {
    return { normalized: "MALUKU", raw: trimmed };
  }
  if (clean.includes("PAPUA")) {
    return { normalized: "PAPUA", raw: trimmed };
  }

  return { normalized: upper, raw: trimmed };
}

// ==========================================
// 1b. GET /admin/recap
// Rekapitulasi Sebaran Provinsi & Kelengkapan Data
// ==========================================
adminRouter.get("/recap", async (c) => {
  try {
    const allCats = await db.query.eventCategories.findMany();
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const allParts = await db.query.participants.findMany({
      orderBy: [asc(participants.name)],
    });

    const allPCats = await db.query.participantCategories.findMany();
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
adminRouter.get("/activity-logs", async (c) => {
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
      } else if (actionFilter === "gbt") {
        conditions.push(or(
          eq(activityLogs.action, "gbt_manual_override"),
          eq(activityLogs.action, "gbt_bulk_repack"),
          eq(activityLogs.action, "sync_gbt_to_participants")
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

// ==========================================
// 2. GET /admin/participants
// List Peserta dengan Filter & Search
// ==========================================
adminRouter.get("/participants", async (c) => {
  try {
    const search = c.req.query("q") || "";
    const categoryId = c.req.query("categoryId") || "";
    const status = c.req.query("status") || "";

    const allCats = await db.query.eventCategories.findMany();
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const allParts = await db.query.participants.findMany({
      orderBy: [asc(participants.createdAt), asc(participants.uniqueId)],
    });

    const allPCats = await db.query.participantCategories.findMany();
    const pCatMap = new Map<string, typeof allPCats>();
    for (const pc of allPCats) {
      const list = pCatMap.get(pc.participantId) || [];
      list.push(pc);
      pCatMap.set(pc.participantId, list);
    }

    const orderCountMap = new Map<string, number>();
    for (const p of allParts) {
      if (p.orderId) {
        orderCountMap.set(p.orderId, (orderCountMap.get(p.orderId) || 0) + 1);
      }
    }

    let filtered = allParts.map((p, idx) => {
      const pCats = pCatMap.get(p.id) || [];
      const primary = pCats[0];
      const catsInfo = pCats.map((pc) => {
        const cat = catMap.get(pc.categoryId);
        const slug = cat?.slug || "-";
        const isOfficial = Boolean(cat?.isOfficial) || slug.includes("official") || slug.includes("pendamping");
        return {
          pCatId: pc.id,
          categoryId: pc.categoryId,
          categoryName: cat?.name || "-",
          categorySlug: slug,
          isOfficial,
          isFreePass: Boolean(pc.isFreePass),
          paymentStatus: pc.paymentStatus,
          paymentSeq: pc.paymentSeq,
          buktiUrl: pc.buktiUrl || null,
          hadir: pc.hadir,
          fotoAbsenUrl: pc.fotoAbsenUrl || null,
          gbtLabel: pc.gbtKualLabel || "-",
          gelombang: pc.gelombangKual,
          bantalan: pc.bantalanKual,
          target: pc.targetKual,
          isManual: pc.isGbtKualManual,
        };
      });

      const isOfficial =
        catsInfo.some((c) => c.isOfficial) ||
        (p.registrationType || "").toLowerCase().includes("official");
      const primaryBukti = pCats.find((pc) => pc.buktiUrl)?.buktiUrl || primary?.buktiUrl || null;
      const primaryFotoAbsen = pCats.find((pc) => pc.fotoAbsenUrl)?.fotoAbsenUrl || primary?.fotoAbsenUrl || null;

      // Evaluasi status pembayaran atlet: jika seluruh kategori lunas atau free pass => LUNAS
      const allLunasOrFree = pCats.length > 0 && pCats.every((pc) => pc.isFreePass || pc.paymentStatus === "LUNAS");
      const hasMenunggu = pCats.some((pc) => !pc.isFreePass && pc.paymentStatus === "MENUNGGU_VALIDASI");
      let computedStatus = primary?.paymentStatus || "PENDING";
      if (allLunasOrFree || p.isFreeBypass) {
        computedStatus = "LUNAS";
      } else if (hasMenunggu) {
        computedStatus = "MENUNGGU_VALIDASI";
      } else {
        computedStatus = "PENDING";
      }

      return {
        id: p.id,
        regNum: idx + 1,
        uniqueId: p.uniqueId,
        name: p.name,
        orderId: p.orderId,
        orderMembersCount: orderCountMap.get(p.orderId) || 1,
        kontingen: p.kontingen || "-",
        sekolah: p.asalSekolah || "-",
        asalSekolah: p.asalSekolah || "-",
        nisn: p.nisn || "-",
        birthDate: p.birthDate || null,
        whatsapp: p.whatsapp || "-",
        email: p.email || "-",
        gender: p.gender || "-",
        provinsi: p.provinsi || "-",
        kabupatenKota: p.kabupatenKota || "-",
        koordinatorName: p.koordinatorName || "-",
        koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
        koordinatorEmail: p.koordinatorEmail || "-",
        koordinatorKlub: p.koordinatorKlub || "-",
        koordinatorProvinsi: p.koordinatorProvinsi || "-",
        koordinatorKabupatenKota: p.koordinatorKabupatenKota || "-",
        registrationType: p.registrationType || "Individu",
        totalPrice: p.totalPrice || 0,
        fotoUrl: p.fotoUrl || null,
        buktiUrl: primaryBukti,
        fotoAbsenUrl: primaryFotoAbsen,
        isOfficial,
        isFreeBypass: p.isFreeBypass || false,
        primaryStatus: computedStatus,
        primaryHadir: primary?.hadir || false,
        primaryGbt: primary?.gbtKualLabel || "-",
        categories: catsInfo,
      };
    });

    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.uniqueId.toLowerCase().includes(q) ||
          p.kontingen.toLowerCase().includes(q) ||
          p.orderId.toLowerCase().includes(q) ||
          (p.nisn && p.nisn.toLowerCase().includes(q)) ||
          (p.koordinatorName && p.koordinatorName.toLowerCase().includes(q)) ||
          (p.koordinatorWhatsapp && p.koordinatorWhatsapp.toLowerCase().includes(q)) ||
          (p.koordinatorKlub && p.koordinatorKlub.toLowerCase().includes(q)) ||
          (p.whatsapp && p.whatsapp.toLowerCase().includes(q)) ||
          (p.provinsi && p.provinsi.toLowerCase().includes(q)) ||
          (p.kabupatenKota && p.kabupatenKota.toLowerCase().includes(q))
      );
    }

    if (categoryId) {
      filtered = filtered.filter((p) =>
        p.categories.some((c) => c.categoryId === categoryId || c.categorySlug === categoryId)
      );
    }

    if (status) {
      filtered = filtered.filter((p) =>
        p.categories.some((c) => c.paymentStatus.toUpperCase() === status.toUpperCase())
      );
    }

    return c.json({
      success: true,
      count: filtered.length,
      participants: filtered,
    });
  } catch (error: any) {
    console.error("❌ [Admin Participants Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 2B. GET /admin/orders-summary
// Daftar Ringkasan Order ID untuk Pilihan Gabung / Tambah Peserta
// ==========================================
adminRouter.get("/orders-summary", async (c) => {
  try {
    const allParts = await db.query.participants.findMany({
      columns: {
        orderId: true,
        koordinatorName: true,
        koordinatorWhatsapp: true,
        koordinatorEmail: true,
        koordinatorKlub: true,
        koordinatorProvinsi: true,
        koordinatorKabupatenKota: true,
        registrationType: true,
      },
    });

    const orderMap = new Map<string, any>();
    for (const p of allParts) {
      if (!p.orderId) continue;
      if (!orderMap.has(p.orderId)) {
        orderMap.set(p.orderId, {
          orderId: p.orderId,
          koordinatorName: p.koordinatorName || "-",
          koordinatorWhatsapp: p.koordinatorWhatsapp || "-",
          koordinatorEmail: p.koordinatorEmail || "-",
          koordinatorKlub: p.koordinatorKlub || "-",
          koordinatorProvinsi: p.koordinatorProvinsi || "-",
          koordinatorKabupatenKota: p.koordinatorKabupatenKota || "-",
          registrationType: p.registrationType || "Individu",
          count: 0,
        });
      }
      orderMap.get(p.orderId).count += 1;
    }

    const orders = Array.from(orderMap.values()).sort((a, b) => b.count - a.count);
    return c.json({ success: true, orders });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});

// ==========================================
// 2C. POST /admin/participants
// Tambah Peserta / Official Manual (Bisa gabung ke Order existing atau buat Order baru)
// ==========================================
adminRouter.post("/participants", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const {
      name,
      gender = "L",
      birthDate,
      nisn,
      whatsapp,
      email,
      kontingen,
      asalSekolah,
      provinsi,
      kabupatenKota,
      categoryIds, // string[] atau string
      paymentStatus = "LUNAS",
      targetMode = "NEW_ORDER", // "EXISTING_ORDER" | "NEW_ORDER"
      orderId,
      koordinatorName,
      koordinatorWhatsapp,
      koordinatorEmail,
      koordinatorKlub,
      koordinatorProvinsi,
      koordinatorKabupatenKota,
    } = body;

    if (!name || !name.trim()) {
      return c.json({ success: false, message: "Nama peserta wajib diisi" }, 400);
    }

    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });
    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 404);
    }

    let finalOrderId = orderId ? orderId.trim() : "";
    let finalKoordName = koordinatorName;
    let finalKoordWa = koordinatorWhatsapp;
    let finalKoordMail = koordinatorEmail;
    let finalKoordKlub = koordinatorKlub;
    let finalKoordProv = koordinatorProvinsi;
    let finalKoordKabKota = koordinatorKabupatenKota;
    let regType = "Individu";

    if (targetMode === "EXISTING_ORDER" && finalOrderId) {
      // Ambil data order tujuan dari salah satu anggota yang sudah ada
      const existingOrderPart = await db.query.participants.findFirst({
        where: eq(participants.orderId, finalOrderId),
      });
      if (existingOrderPart) {
        finalKoordName = finalKoordName || existingOrderPart.koordinatorName;
        finalKoordWa = finalKoordWa || existingOrderPart.koordinatorWhatsapp;
        finalKoordMail = finalKoordMail || existingOrderPart.koordinatorEmail;
        finalKoordKlub = finalKoordKlub || existingOrderPart.koordinatorKlub;
        finalKoordProv = finalKoordProv || existingOrderPart.koordinatorProvinsi;
        finalKoordKabKota = finalKoordKabKota || existingOrderPart.koordinatorKabupatenKota;
        regType = "Kolektif";
      }
    } else {
      if (!finalOrderId) {
        finalOrderId = `ORD-ADM-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
      }
      finalKoordName = finalKoordName || name;
      finalKoordWa = finalKoordWa || whatsapp || null;
      finalKoordMail = finalKoordMail || email || null;
      finalKoordKlub = finalKoordKlub || kontingen || null;
      finalKoordProv = finalKoordProv || provinsi || null;
      finalKoordKabKota = finalKoordKabKota || kabupatenKota || null;
    }

    // Generate Unique ID Atlet: P-XXXXXX
    const uniqueId = `P-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

    // Simpan peserta baru
    const [newParticipant] = await db
      .insert(participants)
      .values({
        uniqueId,
        eventId: event.id,
        orderId: finalOrderId,
        name: name.trim(),
        gender: gender || "L",
        birthDate: birthDate ? (parseDateToISO(birthDate) || null) : null,
        nisn: nisn ? nisn.trim() : null,
        whatsapp: whatsapp || null,
        email: email || null,
        kontingen: kontingen || finalKoordKlub || null,
        asalSekolah: asalSekolah || null,
        provinsi: provinsi || finalKoordProv || null,
        kabupatenKota: kabupatenKota || finalKoordKabKota || null,
        koordinatorName: finalKoordName,
        koordinatorWhatsapp: finalKoordWa,
        koordinatorEmail: finalKoordMail,
        koordinatorKlub: finalKoordKlub,
        koordinatorProvinsi: finalKoordProv,
        koordinatorKabupatenKota: finalKoordKabKota,
        registrationType: regType,
        totalPrice: 0,
      })
      .returning();

    if (!newParticipant) {
      return c.json({ success: false, message: "Gagal membuat data peserta." }, 500);
    }

    // Daftarkan kategori
    const rawCategories: any[] = body.categories || [];
    const catList: string[] = Array.isArray(categoryIds) ? categoryIds : (categoryIds ? [categoryIds] : []);
    const freePassIds: string[] = Array.isArray(body.freePassCategoryIds) ? body.freePassCategoryIds : [];

    const normalizedCats: { categoryId: string; isFreePass: boolean }[] = [];
    if (rawCategories.length > 0) {
      for (const item of rawCategories) {
        if (typeof item === "string") {
          normalizedCats.push({ categoryId: item, isFreePass: freePassIds.includes(item) });
        } else if (item && item.categoryId) {
          normalizedCats.push({
            categoryId: item.categoryId,
            isFreePass: Boolean(item.isFreePass) || freePassIds.includes(item.categoryId),
          });
        }
      }
    } else {
      for (const catId of catList) {
        if (!catId) continue;
        normalizedCats.push({ categoryId: catId, isFreePass: freePassIds.includes(catId) });
      }
    }

    const categoriesToPack = new Set<string>();

    for (const item of normalizedCats) {
      const catObj = await db.query.eventCategories.findFirst({
        where: or(eq(eventCategories.id, item.categoryId), eq(eventCategories.slug, item.categoryId)),
      });
      if (catObj) {
        const isLunas = item.isFreePass || (paymentStatus || "LUNAS") === "LUNAS";
        let assignedSeq: number | null = null;
        let verifiedAt: Date | null = null;
        if (isLunas) {
          assignedSeq = await getNextPaymentSeq();
          verifiedAt = new Date();
        }

        await db.insert(participantCategories).values({
          participantId: newParticipant.id,
          categoryId: catObj.id,
          isFreePass: item.isFreePass,
          paymentStatus: item.isFreePass ? "LUNAS" : (paymentStatus || "LUNAS"),
          paymentSeq: assignedSeq,
          paymentVerifiedAt: verifiedAt,
          hadir: false,
        });

        if (isLunas && !catObj.isOfficial) {
          categoriesToPack.add(catObj.id);
        }
      }
    }

    // Auto-pack G-BT untuk semua kategori yang didaftarkan berstatus LUNAS
    for (const catId of Array.from(categoriesToPack)) {
      await autoPackCategoryGBT(catId);
    }

    // Audit Trail
    const user = c.get("user") as any;
    const userName = user?.name || "Admin";
    const userId = user?.userId && isUUID(user.userId) ? user.userId : null;
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;

    await db.insert(activityLogs).values({
      action: "create_manual_participant",
      userId,
      userName,
      ipAddress,
      detail: {
        participantId: newParticipant.id,
        uniqueId: newParticipant.uniqueId,
        name: newParticipant.name,
        orderId: newParticipant.orderId,
        categoryIds: catList,
      },
    });

    return c.json({
      success: true,
      message: `Peserta ${newParticipant.name} (${newParticipant.uniqueId}) berhasil ditambahkan ke ${finalOrderId}`,
      participant: newParticipant,
    });
  } catch (error: any) {
    console.error("❌ [Admin Add Participant Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3. PATCH /admin/participants/:id
// Inline & Full Edit Biodata Peserta & Audit Trail
// ==========================================
adminRouter.patch("/participants/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const {
      name,
      gender,
      birthDate,
      nisn,
      whatsapp,
      email,
      kontingen,
      asalSekolah,
      provinsi,
      kabupatenKota,
      status,
      hadir,
      orderId,
      koordinatorName,
      koordinatorWhatsapp,
      koordinatorEmail,
      koordinatorKlub,
      koordinatorProvinsi,
      koordinatorKabupatenKota,
      updateAllInOrder = false,
      updateAllCategoriesStatus = false,
    } = body;

    const existing = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });

    if (!existing) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    // Penanganan Penggabungan / Pindah Order ID
    let finalOrderId = existing.orderId;
    let newKoordName = koordinatorName !== undefined ? koordinatorName : existing.koordinatorName;
    let newKoordWa = koordinatorWhatsapp !== undefined ? koordinatorWhatsapp : existing.koordinatorWhatsapp;
    let newKoordMail = koordinatorEmail !== undefined ? koordinatorEmail : existing.koordinatorEmail;
    let newKoordKlub = koordinatorKlub !== undefined ? koordinatorKlub : existing.koordinatorKlub;
    let newKoordProv = koordinatorProvinsi !== undefined ? koordinatorProvinsi : existing.koordinatorProvinsi;
    let newKoordKabKota = koordinatorKabupatenKota !== undefined ? koordinatorKabupatenKota : existing.koordinatorKabupatenKota;
    let newRegType = existing.registrationType;

    if (orderId && orderId.trim() !== existing.orderId) {
      finalOrderId = orderId.trim();
      // Cari data koordinator dari Order tujuan
      const targetOrderPart = await db.query.participants.findFirst({
        where: eq(participants.orderId, finalOrderId),
      });
      if (targetOrderPart) {
        newKoordName = targetOrderPart.koordinatorName;
        newKoordWa = targetOrderPart.koordinatorWhatsapp;
        newKoordMail = targetOrderPart.koordinatorEmail;
        newKoordKlub = targetOrderPart.koordinatorKlub;
        newKoordProv = targetOrderPart.koordinatorProvinsi;
        newKoordKabKota = targetOrderPart.koordinatorKabupatenKota;
        newRegType = "Kolektif";
      }
      // Catatan: kontingen, provinsi, kabupatenKota atlet TIDAK ditimpa otomatis, sesuai instruksi user.
    }

    // Update data peserta saat ini
    await db
      .update(participants)
      .set({
        name: name !== undefined ? name : existing.name,
        gender: gender !== undefined ? gender : existing.gender,
        birthDate: birthDate !== undefined ? (birthDate ? (parseDateToISO(birthDate) || null) : null) : existing.birthDate,
        nisn: nisn !== undefined ? (nisn ? nisn.trim() : null) : existing.nisn,
        whatsapp: whatsapp !== undefined ? whatsapp : existing.whatsapp,
        email: email !== undefined ? email : existing.email,
        kontingen: kontingen !== undefined ? kontingen : existing.kontingen,
        asalSekolah: asalSekolah !== undefined ? asalSekolah : existing.asalSekolah,
        provinsi: provinsi !== undefined ? provinsi : existing.provinsi,
        kabupatenKota: kabupatenKota !== undefined ? kabupatenKota : existing.kabupatenKota,
        orderId: finalOrderId,
        koordinatorName: newKoordName,
        koordinatorWhatsapp: newKoordWa,
        koordinatorEmail: newKoordMail,
        koordinatorKlub: newKoordKlub,
        koordinatorProvinsi: newKoordProv,
        koordinatorKabupatenKota: newKoordKabKota,
        registrationType: newRegType,
      })
      .where(eq(participants.id, id));

    // Jika admin mencentang "updateAllInOrder", terapkan update koordinator ke SELURUH peserta dalam Order ID ini
    if (updateAllInOrder && existing.orderId) {
      await db
        .update(participants)
        .set({
          koordinatorName: newKoordName,
          koordinatorWhatsapp: newKoordWa,
          koordinatorEmail: newKoordMail,
          koordinatorKlub: newKoordKlub,
          koordinatorProvinsi: newKoordProv,
          koordinatorKabupatenKota: newKoordKabKota,
        })
        .where(eq(participants.orderId, finalOrderId));
    }

    // Update participantCategories paymentStatus HANYA jika updateAllCategoriesStatus === true
    if (status !== undefined && updateAllCategoriesStatus === true) {
      await db
        .update(participantCategories)
        .set({ paymentStatus: status })
        .where(eq(participantCategories.participantId, id));
    }

    if (hadir !== undefined) {
      const hadirData: any = { hadir };
      if (hadir) hadirData.waktuHadir = new Date();
      await db
        .update(participantCategories)
        .set(hadirData)
        .where(eq(participantCategories.participantId, id));
    }

    // Audit Trail
    const user = c.get("user") as any;
    const userName = user?.name || "Admin";
    const userId = user?.userId && isUUID(user.userId) ? user.userId : null;
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;

    await db.insert(activityLogs).values({
      action: "edit_participant",
      userId,
      userName,
      ipAddress,
      detail: {
        participantId: id,
        uniqueId: existing.uniqueId,
        before: { name: existing.name, kontingen: existing.kontingen, orderId: existing.orderId },
        after: { name, kontingen, orderId: finalOrderId, updateAllInOrder },
      },
    });

    return c.json({ success: true, message: "Data peserta berhasil diperbarui" });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B. POST /admin/participants/:id/categories
// Tambah Kategori untuk Peserta
// ==========================================
adminRouter.post("/participants/:id/categories", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { categoryId, paymentStatus = "LUNAS", isFreePass = false } = body;

    if (!categoryId) {
      return c.json({ success: false, message: "Category ID wajib diisi" }, 400);
    }

    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });
    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.id, categoryId),
    });
    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const existingPCat = await db.query.participantCategories.findFirst({
      where: and(
        eq(participantCategories.participantId, id),
        eq(participantCategories.categoryId, categoryId)
      ),
    });
    if (existingPCat) {
      return c.json({ success: false, message: `Peserta sudah terdaftar di kategori ${category.name}` }, 400);
    }

    const finalStatus = isFreePass ? "LUNAS" : paymentStatus;
    const isLunas = finalStatus === "LUNAS";
    let assignedSeq: number | null = null;
    let verifiedAt: Date | null = null;
    if (isLunas) {
      assignedSeq = await getNextPaymentSeq();
      verifiedAt = new Date();
    } else if (participant.isFreeBypass) {
      // Jika peserta sebelumnya diset Free Bypass tapi ditambahkan kategori belum lunas
      await db
        .update(participants)
        .set({ isFreeBypass: false })
        .where(eq(participants.id, id));
    }

    const [inserted] = await db
      .insert(participantCategories)
      .values({
        participantId: id,
        categoryId: categoryId,
        isFreePass: Boolean(isFreePass),
        paymentStatus: finalStatus,
        paymentSeq: assignedSeq,
        paymentVerifiedAt: verifiedAt,
        gbtKualLabel: "-",
      })
      .returning();

    // Jika bukan official dan status LUNAS, susun ulang G-BT
    if (!category.isOfficial && isLunas) {
      await autoPackCategoryGBT(categoryId);
    }

    return c.json({
      success: true,
      message: `Berhasil menambahkan peserta ke kategori ${category.name}${isFreePass ? " (Free Pass)" : ""}`,
      pCatId: inserted.id,
      participantCategory: inserted,
    });
  } catch (error: any) {
    console.error("❌ [Add Participant Category Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B1. PATCH /admin/participant-categories/:pCatId/status
// Update Status Pembayaran per Kategori Peserta Secara Mandiri
// ==========================================
adminRouter.patch("/participant-categories/:pCatId/status", async (c) => {
  try {
    const pCatId = c.req.param("pCatId");
    const body = await c.req.json().catch(() => ({}));
    const { paymentStatus } = body;

    if (!pCatId || !isUUID(pCatId)) {
      return c.json({ success: false, message: "ID kategori peserta tidak valid" }, 400);
    }

    if (!paymentStatus) {
      return c.json({ success: false, message: "Status pembayaran wajib diisi" }, 400);
    }

    const pc = await db.query.participantCategories.findFirst({
      where: eq(participantCategories.id, pCatId),
    });
    if (!pc) {
      return c.json({ success: false, message: "Data kategori peserta tidak ditemukan" }, 404);
    }

    const isLunas = paymentStatus.toUpperCase() === "LUNAS";
    let assignedSeq = pc.paymentSeq;
    let verifiedAt = pc.paymentVerifiedAt;
    if (isLunas && !assignedSeq) {
      assignedSeq = await getNextPaymentSeq();
      verifiedAt = new Date();
    }

    await db
      .update(participantCategories)
      .set({
        paymentStatus: paymentStatus.toUpperCase(),
        paymentSeq: isLunas ? assignedSeq : null,
        paymentVerifiedAt: isLunas ? verifiedAt : null,
        // Jika status diubah keluar dari LUNAS, batalkan free pass jika ada
        isFreePass: isLunas ? pc.isFreePass : false,
      })
      .where(eq(participantCategories.id, pCatId));

    if (isLunas) {
      await autoPackCategoryGBT(pc.categoryId);
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_category_status",
      userName: "Admin",
      detail: {
        pCatId,
        participantId: pc.participantId,
        categoryId: pc.categoryId,
        before: pc.paymentStatus,
        after: paymentStatus.toUpperCase(),
      },
    });

    return c.json({
      success: true,
      message: `Status kategori berhasil diubah menjadi ${paymentStatus.toUpperCase()}`,
      paymentStatus: paymentStatus.toUpperCase(),
    });
  } catch (error: any) {
    console.error("❌ [Update Category Status Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B2. PATCH /admin/participant-categories/:pCatId/free-pass
// Toggle Free Pass per Kategori Peserta
// ==========================================
adminRouter.patch("/participant-categories/:pCatId/free-pass", async (c) => {
  try {
    const pCatId = c.req.param("pCatId");
    const body = await c.req.json().catch(() => ({}));
    const isFree = body.isFreePass !== undefined ? Boolean(body.isFreePass) : (body.isFree !== undefined ? Boolean(body.isFree) : true);

    if (!pCatId || !isUUID(pCatId)) {
      return c.json({ success: false, message: "ID kategori peserta tidak valid" }, 400);
    }

    const pc = await db.query.participantCategories.findFirst({
      where: eq(participantCategories.id, pCatId),
    });
    if (!pc) {
      return c.json({ success: false, message: "Data kategori peserta tidak ditemukan" }, 404);
    }

    let assignedSeq = pc.paymentSeq;
    let verifiedAt = pc.paymentVerifiedAt;
    if (isFree && !assignedSeq) {
      assignedSeq = await getNextPaymentSeq();
      verifiedAt = new Date();
    }

    await db
      .update(participantCategories)
      .set({
        isFreePass: isFree,
        paymentStatus: isFree ? "LUNAS" : (body.paymentStatus || pc.paymentStatus || "PENDING"),
        paymentSeq: isFree ? assignedSeq : pc.paymentSeq,
        paymentVerifiedAt: isFree ? verifiedAt : pc.paymentVerifiedAt,
      })
      .where(eq(participantCategories.id, pCatId));

    if (isFree) {
      await autoPackCategoryGBT(pc.categoryId);
    }

    // Audit Trail
    const user = c.get("user") as any;
    const userName = user?.name || "Admin";
    const userId = user?.userId && isUUID(user.userId) ? user.userId : null;
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;

    await db.insert(activityLogs).values({
      action: "toggle_category_free_pass",
      userId,
      userName,
      ipAddress,
      detail: {
        pCatId,
        participantId: pc.participantId,
        categoryId: pc.categoryId,
        isFreePass: Boolean(isFree),
      },
    });

    return c.json({
      success: true,
      message: isFree
        ? "Berhasil mengaktifkan Free Pass pada kategori!"
        : "Free Pass kategori telah dibatalkan.",
      isFreePass: Boolean(isFree),
    });
  } catch (error: any) {
    console.error("❌ [Toggle Free Pass Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3B3. POST /admin/participants/:id/payment-proof
// Unggah atau Ganti Bukti Pembayaran dari Admin
// ==========================================
adminRouter.post("/participants/:id/payment-proof", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { fileBase64, mimeType = "image/jpeg", fileName } = body;

    if (!fileBase64) {
      return c.json({ success: false, message: "File bukti pembayaran wajib diisi" }, 400);
    }

    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });
    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    const { saveBase64File } = await import("../lib/storage");
    const saved = await saveBase64File(
      "bukti",
      fileName || `Bukti_Admin_${participant.orderId}_${Date.now()}.jpg`,
      fileBase64,
      mimeType
    );
    const fullUrl = `https://api.sangsakala.com${saved.relativeUrl}`;

    // Update buktiUrl untuk semua participantCategories dalam order ini
    const orderParts = await db.query.participants.findMany({
      where: eq(participants.orderId, participant.orderId),
    });

    for (const part of orderParts) {
      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });
      for (const pc of pCats) {
        await db
          .update(participantCategories)
          .set({
            buktiUrl: fullUrl,
            paymentStatus: pc.paymentStatus === "LUNAS" ? "LUNAS" : "MENUNGGU_VALIDASI",
          })
          .where(eq(participantCategories.id, pc.id));
      }
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "upload_admin_payment_proof",
      userName: "Admin",
      detail: {
        participantId: id,
        orderId: participant.orderId,
        buktiUrl: fullUrl,
      },
    });

    return c.json({
      success: true,
      message: "Bukti pembayaran berhasil diunggah & disimpan!",
      buktiUrl: fullUrl,
    });
  } catch (error: any) {
    console.error("❌ [Admin Upload Bukti Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3C. DELETE /admin/participants/:id/categories/:categoryId
// Hapus Kategori dari Peserta
// ==========================================
adminRouter.delete("/participants/:id/categories/:categoryId", async (c) => {
  try {
    const id = c.req.param("id");
    const categoryId = c.req.param("categoryId");

    const category = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.id, categoryId),
    });

    const deleted = await db
      .delete(participantCategories)
      .where(
        and(
          eq(participantCategories.participantId, id),
          eq(participantCategories.categoryId, categoryId)
        )
      )
      .returning();

    if (deleted.length === 0) {
      return c.json({ success: false, message: "Relasi kategori peserta tidak ditemukan" }, 404);
    }

    // Susun ulang slot kategori yang ditinggalkan jika bukan official
    if (category && !category.isOfficial) {
      await autoPackCategoryGBT(categoryId);
    }

    return c.json({
      success: true,
      message: `Berhasil menghapus kategori ${category?.name || ""} dari peserta`,
    });
  } catch (error: any) {
    console.error("❌ [Delete Participant Category Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3D. DELETE /admin/participants/:id
// Hapus Peserta Secara Permanen Beserta Relasi & Auto-Repack G-BT
// ==========================================
adminRouter.delete("/participants/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user") as any;

    const participant = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });

    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    // Ambil daftar kategori yang diikuti untuk auto-repack G-BT setelah dihapus
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.participantId, id),
    });

    const categoryIds = pCats.map((pc) => pc.categoryId);

    // Hapus relasi participantCategories secara eksplisit
    await db
      .delete(participantCategories)
      .where(eq(participantCategories.participantId, id));

    // Hapus scoreQueue jika ada
    await db
      .delete(scoreQueue)
      .where(eq(scoreQueue.participantId, id));

    // Hapus scoreRecords jika ada
    await db
      .delete(scoreRecords)
      .where(eq(scoreRecords.participantId, id));

    // Hapus dari participants
    await db
      .delete(participants)
      .where(eq(participants.id, id));

    // Auto-pack G-BT kembali untuk kategori-kategori yang ditinggalkan agar susunan slot rapi
    for (const catId of categoryIds) {
      const category = await db.query.eventCategories.findFirst({
        where: eq(eventCategories.id, catId),
      });
      if (category && !category.isOfficial) {
        await autoPackCategoryGBT(catId).catch((e) =>
          console.warn("⚠️ [Repack GBT Error after delete participant]:", e)
        );
      }
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "delete_participant",
      userName: user?.name || "Admin",
      detail: {
        participantId: id,
        uniqueId: participant.uniqueId,
        name: participant.name,
        kontingen: participant.kontingen,
        orderId: participant.orderId,
      },
    });

    return c.json({
      success: true,
      message: `Peserta ${participant.name} (${participant.uniqueId}) berhasil dihapus.`,
    });
  } catch (error: any) {
    console.error("❌ [Delete Participant Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 4. GET /admin/gbt/:categoryId
// Grid Visual Bantalan & Slot Target
// ==========================================
adminRouter.get("/gbt/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const isOfficial = Boolean(category.isOfficial) || category.slug === "official" || category.name.toLowerCase().includes("official");

    // Ambil peserta lunas di kategori ini
    const pCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.paymentStatus, "LUNAS")
      ),
      orderBy: [asc(participantCategories.gelombangKual), asc(participantCategories.bantalanKual), asc(participantCategories.targetKual)],
    });

    const allParts = await db.query.participants.findMany();
    const partMap = new Map<string, typeof allParts[0]>();
    for (const p of allParts) {
      partMap.set(p.id, p);
    }

    const slots = pCats.map((pc) => {
      const p = partMap.get(pc.participantId);
      return {
        pCatId: pc.id,
        participantId: pc.participantId,
        uniqueId: p?.uniqueId || "-",
        name: p?.name || "-",
        kontingen: p?.kontingen || "-",
        fotoUrl: p?.fotoUrl || "",
        asalSekolah: p?.asalSekolah || "-",
        provinsi: p?.provinsi || "-",
        kabupatenKota: p?.kabupatenKota || "-",
        gelombang: pc.gelombangKual || 1,
        bantalan: pc.bantalanKual || 1,
        target: pc.targetKual || "A",
        label: pc.gbtKualLabel || (isOfficial ? "OFFICIAL" : "1-1A"),
        isManual: pc.isGbtKualManual || false,
        hadir: pc.hadir,
      };
    });

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        startGelombang: category.startGelombang,
        startBantalan: category.startBantalan,
        maxBantalan: category.maxBantalan,
        targetPerBantalan: category.targetPerBantalan,
      },
      slots,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});


// ==========================================
// 4A. GET /admin/category-sheet/:categoryId
// Data Lengkap Peserta per Kategori Format Spreadsheet (Biodata, G-BT, Kualifikasi, Eliminasi, Aduan)
// ==========================================
adminRouter.get("/category-sheet/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // 1. Ambil pendaftaran kategori
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
        asc(participantCategories.createdAt),
      ],
    });

    // 2. Map data peserta lengkap dan Urutan Pendaftaran Global (No. Urut Master)
    const allParts = await db.query.participants.findMany({
      orderBy: [asc(participants.createdAt)],
    });
    const partMap = new Map<string, typeof allParts[0]>();
    const globalOrderMap = new Map<string, number>();
    allParts.forEach((p, idx) => {
      partMap.set(p.id, p);
      globalOrderMap.set(p.id, idx + 1);
    });

    // 3. Ambil data rankings Kualifikasi & Eliminasi
    const categoryRankings = await db.query.rankings.findMany({
      where: eq(rankings.categoryId, category.id),
    });
    const rankMap = new Map<string, { kual?: typeof categoryRankings[0]; elim?: typeof categoryRankings[0] }>();
    for (const r of categoryRankings) {
      const entry = rankMap.get(r.participantId) || {};
      if (r.tahap?.toUpperCase() === "KUALIFIKASI") entry.kual = r;
      else if (r.tahap?.toUpperCase() === "ELIMINASI") entry.elim = r;
      rankMap.set(r.participantId, entry);
    }

    // 4. Ambil skor per rambahan dari scoreRecords
    const allScoreRecords = await db.query.scoreRecords.findMany({
      where: eq(scoreRecords.categoryId, category.id),
      orderBy: [asc(scoreRecords.rambahanNumber)],
    });
    const scoresMap = new Map<string, { kualScores: number[]; elimScores: number[] }>();
    for (const sr of allScoreRecords) {
      const entry = scoresMap.get(sr.participantId) || { kualScores: [], elimScores: [] };
      if (sr.tahap?.toUpperCase() === "KUALIFIKASI") {
        entry.kualScores[sr.rambahanNumber - 1] = sr.total;
      } else if (sr.tahap?.toUpperCase() === "ELIMINASI") {
        entry.elimScores[sr.rambahanNumber - 1] = sr.total;
      }
      scoresMap.set(sr.participantId, entry);
    }

    // 5. Ambil data Aduan (Bagan) & Breakdown tiap babak (1/16, 1/8, 1/4, 1/2, Final/J3)
    const matches = await db.query.aduanMatches.findMany({
      where: eq(aduanMatches.categoryId, category.id),
      orderBy: [asc(aduanMatches.matchNumber)],
    });

    function getRoundKey(roundStr: string): "r16" | "r8" | "r4" | "r2" | "final" | "j3" | "other" {
      const s = (roundStr || "").toLowerCase();
      if (s.includes("1/16") || s.includes("32")) return "r16";
      if (s.includes("1/8") || s.includes("16")) return "r8";
      if (s.includes("1/4") || s.includes("quarter") || s.includes("qf") || s.includes("perempat")) return "r4";
      if (s.includes("1/2") || s.includes("semi") || s.includes("sf")) return "r2";
      if (s.includes("juara 3") || s.includes("bronze") || s.includes("j3") || s.includes("ketiga")) return "j3";
      if (s.includes("final") || s.includes("emas") || s.includes("gold")) return "final";
      return "other";
    }

    interface ParticipantAduanInfo {
      seed: number | null;
      rounds: {
        r16: string;
        r8: string;
        r4: string;
        r2: string;
        finalJ3: string;
      };
      highestRound: string;
      result: string;
    }

    const aduanMap = new Map<string, ParticipantAduanInfo>();

    for (const m of matches) {
      const roundKey = getRoundKey(m.round);

      const processParticipant = (pId: string, isA: boolean) => {
        let info = aduanMap.get(pId);
        if (!info) {
          info = {
            seed: null,
            rounds: { r16: "-", r8: "-", r4: "-", r2: "-", finalJ3: "-" },
            highestRound: m.round,
            result: "-",
          };
          aduanMap.set(pId, info);
        }

        info.highestRound = m.round;

        const myScore = isA ? m.scoreA : m.scoreB;
        const oppScore = isA ? m.scoreB : m.scoreA;
        const isWinner = m.winnerId === pId;

        let statusText = "-";
        if (m.status === "BYE") {
          statusText = "BYE (Menang)";
        } else if (m.status === "DONE" && myScore !== null && oppScore !== null) {
          statusText = `${myScore}-${oppScore} (${isWinner ? "W" : "L"})`;
        } else if (m.status === "DONE") {
          statusText = isWinner ? "Menang" : "Kalah";
        } else if (m.status === "ONGOING") {
          statusText = myScore !== null ? `${myScore} (Tanding)` : "Tanding";
        } else {
          statusText = "Jadwal";
        }

        if (roundKey === "r16") info.rounds.r16 = statusText;
        else if (roundKey === "r8") info.rounds.r8 = statusText;
        else if (roundKey === "r4") info.rounds.r4 = statusText;
        else if (roundKey === "r2") info.rounds.r2 = statusText;
        else if (roundKey === "final") {
          info.rounds.finalJ3 = `Final: ${statusText}`;
          if (m.status === "DONE") {
            info.result = isWinner ? "Juara 1 🥇 (Emas)" : "Juara 2 🥈 (Perak)";
          }
        } else if (roundKey === "j3") {
          info.rounds.finalJ3 = `J3: ${statusText}`;
          if (m.status === "DONE") {
            info.result = isWinner ? "Juara 3 🥉 (Perunggu)" : "Peringkat 4";
          }
        }
      };

      if (m.participantAId) processParticipant(m.participantAId, true);
      if (m.participantBId) processParticipant(m.participantBId, false);
    }

    // 6. Susun baris spreadsheet
    let lunasCount = 0;
    let hadirCount = 0;

    const rows = pCats.map((pc, idx) => {
      const p = partMap.get(pc.participantId);
      if (pc.paymentStatus === "LUNAS") lunasCount++;
      if (pc.hadir) hadirCount++;

      const pRanks = rankMap.get(pc.participantId);
      const pScores = scoresMap.get(pc.participantId);
      const pAduan = aduanMap.get(pc.participantId);

      return {
        no: idx + 1,
        regOrder: globalOrderMap.get(pc.participantId) || (idx + 1),
        registeredAt: pc.createdAt,
        pCatId: pc.id,
        participantId: pc.participantId,
        uniqueId: p?.uniqueId || "-",
        name: p?.name || "-",
        gender: p?.gender || "-",
        birthDate: p?.birthDate || "-",
        age: p?.ageAtEvent || "-",
        kontingen: p?.kontingen || "-",
        sekolah: p?.asalSekolah || "-",
        whatsapp: p?.whatsapp || "-",
        email: p?.email || "-",
        provinsi: p?.provinsi || "-",
        kabupatenKota: p?.kabupatenKota || "-",
        gelombang: pc.gelombangKual ?? "-",
        bantalan: pc.bantalanKual ?? "-",
        target: pc.targetKual ?? "-",
        gbt: pc.gbtKualLabel || "-",
        status: pc.paymentStatus || "PENDING",
        hadir: pc.hadir || false,
        kualifikasi: {
          total: pRanks?.kual?.totalSkor ?? null,
          jmlPlus: pRanks?.kual?.jmlPlus ?? null,
          jml6: pRanks?.kual?.jml6 ?? null,
          jml5: pRanks?.kual?.jml5 ?? null,
          rank: pRanks?.kual?.rank ?? null,
          rambahanTotals: pScores?.kualScores || [],
        },
        eliminasi: {
          total: pRanks?.elim?.totalSkor ?? null,
          jmlPlus: pRanks?.elim?.jmlPlus ?? null,
          jml6: pRanks?.elim?.jml6 ?? null,
          jml5: pRanks?.elim?.jml5 ?? null,
          rank: pRanks?.elim?.rank ?? null,
          isPass: pc.isPassEliminasi || false,
          rambahanTotals: pScores?.elimScores || [],
        },
        aduan: {
          isPass: pc.isPassAduan || false,
          seed: pc.seedAduan || null,
          r16: pAduan?.rounds.r16 || "-",
          r8: pAduan?.rounds.r8 || "-",
          r4: pAduan?.rounds.r4 || "-",
          r2: pAduan?.rounds.r2 || "-",
          finalJ3: pAduan?.rounds.finalJ3 || "-",
          highestRound: pAduan?.highestRound || "-",
          result: pAduan?.result || "-",
        },
      };
    });

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        isOfficial: Boolean(category.isOfficial) || category.slug === "official",
        startGelombang: category.startGelombang,
        startBantalan: category.startBantalan,
        maxBantalan: category.maxBantalan,
        targetPerBantalan: category.targetPerBantalan,
        rambahanKualifikasi: category.rambahanKualifikasi || 5,
        arrowKualifikasi: category.arrowKualifikasi || 9,
        rambahanEliminasi: category.rambahanEliminasi || 2,
        arrowEliminasi: category.arrowEliminasi || 6,
        quotaEliminasi: category.quotaEliminasi || 32,
        quotaAduan: category.quotaAduan || 16,
        penilaianAduan: category.penilaianAduan || "Total Poin",
      },
      stats: {
        total: rows.length,
        lunas: lunasCount,
        pending: rows.length - lunasCount,
        hadir: hadirCount,
      },
      rows,
    });
  } catch (error: any) {
    console.error("❌ [Category Sheet Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 4B. PATCH /admin/gbt/config/:categoryId
// Konfigurasi Gelombang Awal, Bantalan Awal, Max Bantalan, Target per Bantalan
// ==========================================
const gbtConfigSchema = z.object({
  startGelombang: z.coerce.number().min(1).default(1),
  startBantalan: z.coerce.number().min(1).default(1),
  maxBantalan: z.coerce.number().min(1).default(10),
  targetPerBantalan: z.coerce.number().min(1).max(6).default(3),
  autoRepack: z.boolean().optional().default(false),
});

adminRouter.patch("/gbt/config/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const body = await c.req.json().catch(() => ({}));
    const parseResult = gbtConfigSchema.safeParse(body);

    if (!parseResult.success) {
      return c.json({ success: false, message: "Validasi gagal", errors: parseResult.error.format() }, 400);
    }

    const { startGelombang, startBantalan, maxBantalan, targetPerBantalan, autoRepack } = parseResult.data;

    const [updatedCat] = await db
      .update(eventCategories)
      .set({
        startGelombang,
        startBantalan,
        maxBantalan,
        targetPerBantalan,
      })
      .where(eq(eventCategories.id, categoryId))
      .returning();

    if (!updatedCat) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    let repackedCount = 0;
    if (autoRepack && !updatedCat.isOfficial) {
      repackedCount = await autoPackCategoryGBT(categoryId);
    }

    return c.json({
      success: true,
      message: `Konfigurasi G-BT untuk ${updatedCat.name} berhasil disimpan.${autoRepack ? ` (${repackedCount} atlet langsung disusun ulang)` : ""}`,
      category: updatedCat,
      repackedCount,
    });
  } catch (error: any) {
    console.error("❌ [GBT Config Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 4C. GET & PATCH /admin/categories/:id/settings
// Pengaturan Format Pertandingan Lengkap 3-Tahap (Kualifikasi, Eliminasi, Aduan)
// ==========================================
adminRouter.get("/categories/:id/settings", async (c) => {
  try {
    const id = c.req.param("id");
    const category = await db.query.eventCategories.findFirst({
      where: or(eq(eventCategories.id, id), eq(eventCategories.slug, id)),
    });
    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }
    return c.json({ success: true, category });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

adminRouter.patch("/categories/:id/settings", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));

    const updateData: any = {};
    // Kualifikasi
    if (body.rambahanKualifikasi !== undefined) updateData.rambahanKualifikasi = Number(body.rambahanKualifikasi);
    if (body.arrowKualifikasi !== undefined) updateData.arrowKualifikasi = Number(body.arrowKualifikasi);
    if (body.maxBantalan !== undefined) updateData.maxBantalan = Number(body.maxBantalan);
    if (body.targetPerBantalan !== undefined) updateData.targetPerBantalan = Number(body.targetPerBantalan);
    if (body.startBantalan !== undefined) updateData.startBantalan = Number(body.startBantalan);
    if (body.startGelombang !== undefined) updateData.startGelombang = Number(body.startGelombang);

    // Eliminasi
    if (body.quotaEliminasi !== undefined || body.kuotaEliminasi !== undefined) {
      const q = Number(body.quotaEliminasi ?? body.kuotaEliminasi);
      updateData.quotaEliminasi = q;
      updateData.kuotaEliminasi = q;
    }
    if (body.rambahanEliminasi !== undefined) updateData.rambahanEliminasi = Number(body.rambahanEliminasi);
    if (body.arrowEliminasi !== undefined) updateData.arrowEliminasi = Number(body.arrowEliminasi);
    if (body.maxBantalanEliminasi !== undefined) updateData.maxBantalanEliminasi = Number(body.maxBantalanEliminasi);
    if (body.targetPerBantalanEliminasi !== undefined) updateData.targetPerBantalanEliminasi = Number(body.targetPerBantalanEliminasi);
    if (body.startBantalanEliminasi !== undefined) updateData.startBantalanEliminasi = Number(body.startBantalanEliminasi);
    if (body.gelombangEliminasi !== undefined) updateData.gelombangEliminasi = Number(body.gelombangEliminasi);

    // Aduan
    if (body.quotaAduan !== undefined) updateData.quotaAduan = Number(body.quotaAduan);
    if (body.penilaianAduan !== undefined) updateData.penilaianAduan = String(body.penilaianAduan);
    if (body.rambahanAduan !== undefined) updateData.rambahanAduan = Number(body.rambahanAduan);
    if (body.arrowAduan !== undefined) updateData.arrowAduan = Number(body.arrowAduan);
    if (body.maxBantalanAduan !== undefined) updateData.maxBantalanAduan = Number(body.maxBantalanAduan);
    if (body.targetPerBantalanAduan !== undefined) updateData.targetPerBantalanAduan = Number(body.targetPerBantalanAduan);
    if (body.startBantalanAduan !== undefined) updateData.startBantalanAduan = Number(body.startBantalanAduan);
    if (body.gelombangAduan !== undefined) updateData.gelombangAduan = Number(body.gelombangAduan);

    // Visibilitas
    if (body.showKualifikasi !== undefined) updateData.showKualifikasi = Boolean(body.showKualifikasi);
    if (body.showEliminasi !== undefined) updateData.showEliminasi = Boolean(body.showEliminasi);
    if (body.showAduan !== undefined) updateData.showAduan = Boolean(body.showAduan);

    const [updated] = await db
      .update(eventCategories)
      .set(updateData)
      .where(or(eq(eventCategories.id, id), eq(eventCategories.slug, id)))
      .returning();

    if (!updated) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    if (body.autoRepack && !updated.isOfficial) {
      await autoPackCategoryGBT(updated.id);
    }

    return c.json({
      success: true,
      message: `Format pertandingan untuk ${updated.name} berhasil disimpan`,
      category: updated,
    });
  } catch (error: any) {
    console.error("❌ [Category Settings Update Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 5. POST /admin/gbt/override
// Manual Override Posisi Bantalan di Lapangan
// ==========================================
adminRouter.post("/gbt/override", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { pCatId, gelombang, bantalan, target } = body;

    if (!pCatId || !gelombang || !bantalan || !target) {
      return c.json({ success: false, message: "Parameter tidak lengkap" }, 400);
    }

    const label = `${gelombang}-${bantalan}${target.toUpperCase()}`;

    await db
      .update(participantCategories)
      .set({
        gelombangKual: Number(gelombang),
        bantalanKual: Number(bantalan),
        targetKual: target.toUpperCase(),
        gbtKualLabel: label,
        isGbtKualManual: true,
      })
      .where(eq(participantCategories.id, pCatId));

    // Audit trail
    await db.insert(activityLogs).values({
      action: "gbt_manual_override",
      userName: "Admin",
      detail: { pCatId, label },
    });

    return c.json({ success: true, message: `Bantalan berhasil diubah menjadi ${label}` });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 5B. POST /admin/gbt/override/cancel
// Kembalikan Posisi Atlet ke Mode Otomatis
// ==========================================
adminRouter.post("/gbt/override/cancel", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { pCatId } = body;

    if (!pCatId) {
      return c.json({ success: false, message: "Parameter pCatId dibutuhkan" }, 400);
    }

    const pCat = await db.query.participantCategories.findFirst({
      where: eq(participantCategories.id, pCatId),
    });

    if (!pCat) {
      return c.json({ success: false, message: "Data peserta tidak ditemukan" }, 404);
    }

    // Set kembali ke mode otomatis
    await db
      .update(participantCategories)
      .set({
        isGbtKualManual: false,
      })
      .where(eq(participantCategories.id, pCatId));

    // Susun ulang secara otomatis agar posisinya terintegrasi padat
    await autoPackCategoryGBT(pCat.categoryId);

    await db.insert(activityLogs).values({
      action: "gbt_cancel_manual_override",
      userName: "Admin",
      detail: { pCatId, categoryId: pCat.categoryId },
    });

    return c.json({
      success: true,
      message: "Manual override berhasil dibatalkan. Atlet telah disusun kembali secara otomatis.",
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 5C. POST /admin/gbt/override/reset-all/:categoryId
// Reset Seluruh Override Manual pada Kategori ke Otomatis
// ==========================================
adminRouter.post("/gbt/override/reset-all/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");

    await db
      .update(participantCategories)
      .set({
        isGbtKualManual: false,
      })
      .where(eq(participantCategories.categoryId, categoryId));

    const count = await autoPackCategoryGBT(categoryId);

    return c.json({
      success: true,
      message: `Semua override manual berhasil direset. ${count} atlet telah disusun ulang otomatis.`,
      count,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 6. POST /admin/gbt/autopack/:categoryId
// 1-Klik Susun Ulang Slot Padat Tanpa Celah
// ==========================================
adminRouter.post("/gbt/autopack/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const count = await autoPackCategoryGBT(categoryId);
    return c.json({
      success: true,
      message: `${count} atlet berhasil disusun ulang secara padat tanpa celah.`,
      count,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 7. GET /admin/sync-log
// Monitor Status Sinkronisasi BullMQ ke Google Sheets
// ==========================================
adminRouter.get("/sync-log", async (c) => {
  try {
    const logs = await db.query.gasSyncLog.findMany({
      orderBy: [desc(gasSyncLog.createdAt)],
      limit: 100,
    });

    return c.json({ success: true, logs });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 8. POST /admin/sync-log/retry/:id
// Coba Ulang Antrean Gagal
// ==========================================
adminRouter.post("/sync-log/retry/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const item = await db.query.gasSyncLog.findFirst({
      where: eq(gasSyncLog.id, id),
    });

    if (!item) {
      return c.json({ success: false, message: "Log antrean tidak ditemukan" }, 404);
    }

    await enqueueGasSync(item.action, item.payload as any);

    return c.json({ success: true, message: "Antrean berhasil dikirim ulang ke worker" });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 9. POST /admin/sync-panitia
// 1-Klik Sinkronkan Panitia dari Spreadsheet
// ==========================================
adminRouter.post("/sync-panitia", async (c) => {
  try {
    const CSV_URL = `https://docs.google.com/spreadsheets/d/${MASTER_SPREADSHEET_ID}/gviz/tq?tqx=out:csv&sheet=Data%20Panitia`;
    const res = await fetch(CSV_URL);
    if (!res.ok) throw new Error("Gagal mengambil tab Data Panitia dari Google");

    const text = await res.text();
    const { data } = Papa.parse(text, { header: true, skipEmptyLines: true });

    let count = 0;
    for (const row of data as any[]) {
      const pin = (row["PIN"] || "").toString().trim();
      const nama = (row["Nama Panitia"] || row["Nama"] || "").toString().trim();
      const roleRaw = (row["Role / Divisi"] || row["Role"] || "").toString().trim().toLowerCase();

      if (!pin || !nama) continue;

      let role = "runner";
      if (roleRaw.includes("entry") || roleRaw.includes("data")) role = "data-entry";
      else if (roleRaw.includes("absen")) role = "absen";
      else if (roleRaw.includes("valid")) role = "validasi";
      else if (roleRaw.includes("master") || roleRaw.includes("admin")) role = "master";

      const pinHash = await bcrypt.hash(pin, 10);

      // Cek apakah sudah ada
      const existing = await db.query.panitiaUsers.findFirst({
        where: eq(panitiaUsers.name, nama),
      });

      if (existing) {
        await db
          .update(panitiaUsers)
          .set({ pinHash, role, status: "active" })
          .where(eq(panitiaUsers.id, existing.id));
      } else {
        await db.insert(panitiaUsers).values({
          name: nama,
          pinHash,
          role,
          status: "active",
        });
      }
      count++;
    }

    // Invalidate PIN cache
    clearPinCache();

    return c.json({
      success: true,
      message: `Sinkronisasi selesai. ${count} panitia terverifikasi dan aktif.`,
      count,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

function cleanString(val: any): string {
  if (val === null || val === undefined) return "";
  return String(val).replace(/^'/, "").trim();
}

function parseDateToISO(val: any): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? null : val.toISOString().split("T")[0];
  }

  const str = String(val).replace(/^'/, "").trim();
  if (!str || str === "-" || str.toLowerCase() === "null" || str.toLowerCase() === "undefined") {
    return null;
  }

  // Format: YYYY-MM-DD or YYYY/MM/DD
  const ymdMatch = str.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (ymdMatch) {
    const [, y, m, d] = ymdMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Format: DD/MM/YYYY or DD-MM-YYYY (format umum Indonesia dari Google Sheets)
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    const [, d, m, y] = dmyMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Fallback Date object parser
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString().split("T")[0];
  }

  return null;
}

function normalizeCategorySlug(rawKat: string): string {
  const k = rawKat.toLowerCase().trim();
  if (k.includes("u9") && (k.includes("pa") || k.includes("putra"))) return "u9-pa";
  if (k.includes("u9") && (k.includes("pi") || k.includes("putri"))) return "u9-pi";
  if (k.includes("u12") && (k.includes("pa") || k.includes("putra"))) return "u12-pa";
  if (k.includes("u12") && (k.includes("pi") || k.includes("putri"))) return "u12-pi";
  if (k.includes("u15") && (k.includes("pa") || k.includes("putra"))) return "u15-pa";
  if (k.includes("u15") && (k.includes("pi") || k.includes("putri"))) return "u15-pi";
  if (k.includes("dewasa") && (k.includes("pa") || k.includes("putra"))) return "dewasa-pa";
  if (k.includes("dewasa") && (k.includes("pi") || k.includes("putri"))) return "dewasa-pi";
  if (k.includes("demo") || k.includes("simulasi")) return "demo-template";
  if (k.includes("official")) return "official";
  return k;
}

// ==========================================
// 9.1 POST /admin/sync-participants
// 1-Klik Sinkronkan Pendaftar dari Spreadsheet Master
// ==========================================
adminRouter.post("/sync-participants", async (c) => {
  try {
    const event = await db.query.events.findFirst({
      where: eq(events.slug, EVENT_SLUG),
    });
    if (!event) throw new Error(`Event "${EVENT_SLUG}" tidak ditemukan`);

    const allCats = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, event.id),
    });
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.slug, cat);
      catMap.set(cat.name.toLowerCase().trim(), cat);
    }

    const CSV_URL = `https://docs.google.com/spreadsheets/d/${MASTER_SPREADSHEET_ID}/gviz/tq?tqx=out:csv&sheet=Pendaftaran%20Event`;
    const res = await fetch(CSV_URL);
    if (!res.ok) throw new Error("Gagal mengunduh tab Pendaftaran Event dari Google Spreadsheet");

    const text = await res.text();
    const { data } = Papa.parse(text, { header: true, skipEmptyLines: true });

    let newParticipants = 0;
    let updatedParticipants = 0;
    let newCategoryEntries = 0;
    let updatedCategoryEntries = 0;
    const repacks = new Set<string>();

    for (const row of data as any[]) {
      const uniqueId = cleanString(row["ID Peserta"]);
      const orderId = cleanString(row["Order ID"]) || "DIRECT";
      const name = cleanString(row["Name"]) || cleanString(row["Nama Peserta"]) || cleanString(row["Nama"]);
      const rawKategori = cleanString(row["Kategori"]);

      if (!uniqueId || !name) continue;

      let gender = cleanString(row["Jenis Kelamin"]).toUpperCase();
      if (gender.startsWith("P") || gender.startsWith("W")) gender = "P";
      else gender = "L";

      let participant = await db.query.participants.findFirst({
        where: eq(participants.uniqueId, uniqueId),
      });

      const rawBirthDate = cleanString(row["Tanggal lahir"]);
      const parsedBirth = parseDateToISO(rawBirthDate);
      const rawAge = parseInt(cleanString(row["Umur Saat Acara"]));
      const parsedAge = !isNaN(rawAge) ? rawAge : null;

      if (!participant) {
        const [inserted] = await db
          .insert(participants)
          .values({
            uniqueId,
            eventId: event.id,
            orderId,
            name,
            email: cleanString(row["Email Address"]) || cleanString(row["Email"]) || null,
            whatsapp: cleanString(row["No kontak"]) || cleanString(row["WhatsApp"]) || null,
            kontingen: cleanString(row["Asal Kontingen"]) || cleanString(row["Klub"]) || null,
            asalSekolah: cleanString(row["Asal Sekolah"]) || null,
            birthDate: parsedBirth,
            ageAtEvent: parsedAge,
            gender,
            provinsi: cleanString(row["Provinsi"]) || null,
            kabupatenKota: cleanString(row["Kabupaten/Kota"]) || null,
          })
          .returning();
        participant = inserted;
        newParticipants++;
      } else {
        await db
          .update(participants)
          .set({
            name,
            email: cleanString(row["Email Address"]) || cleanString(row["Email"]) || participant.email,
            whatsapp: cleanString(row["No kontak"]) || cleanString(row["WhatsApp"]) || participant.whatsapp,
            kontingen: cleanString(row["Asal Kontingen"]) || cleanString(row["Klub"]) || participant.kontingen,
            asalSekolah: cleanString(row["Asal Sekolah"]) || participant.asalSekolah,
            birthDate: parsedBirth || participant.birthDate,
            ageAtEvent: parsedAge !== null ? parsedAge : participant.ageAtEvent,
            gender,
            provinsi: cleanString(row["Provinsi"]) || participant.provinsi,
            kabupatenKota: cleanString(row["Kabupaten/Kota"]) || participant.kabupatenKota,
          })
          .where(eq(participants.id, participant.id));
        updatedParticipants++;
      }

      const rawStatus = cleanString(row["Status Tagihan"]).toUpperCase();
      let paymentStatus = "PENDING";
      if (rawStatus.includes("LUNAS")) paymentStatus = "LUNAS";
      else if (rawStatus.includes("VALIDASI")) paymentStatus = "MENUNGGU_VALIDASI";
      else if (rawStatus.includes("TOLAK")) paymentStatus = "DITOLAK";
      else if (rawStatus.includes("REVISI")) paymentStatus = "REVISI_BUKTI";

      const hadir = cleanString(row["Kehadiran"]).toLowerCase() === "hadir";
      const buktiUrl = cleanString(row["Bukti Pembayaran"]);
      const fotoAbsenUrl = cleanString(row["Foto"]);

      const katList = rawKategori.split(/[,;]+/).map((k) => normalizeCategorySlug(k)).filter(Boolean);

      for (const katSlug of katList) {
        const targetCat = catMap.get(katSlug);
        if (!targetCat) continue;

        const existingPCat = await db.query.participantCategories.findFirst({
          where: and(
            eq(participantCategories.participantId, participant.id),
            eq(participantCategories.categoryId, targetCat.id)
          ),
        });

        if (!existingPCat) {
          await db.insert(participantCategories).values({
            participantId: participant.id,
            categoryId: targetCat.id,
            paymentStatus,
            paymentVerifiedAt: paymentStatus === "LUNAS" ? new Date() : null,
            buktiUrl,
            hadir,
            fotoAbsenUrl,
            gbtKualLabel: targetCat.isOfficial ? "-" : null,
          });
          newCategoryEntries++;
          if (paymentStatus === "LUNAS" && !targetCat.isOfficial) {
            repacks.add(targetCat.id);
          }
        } else {
          const wasLunas = existingPCat.paymentStatus === "LUNAS";
          const nowLunas = paymentStatus === "LUNAS";
          const verifiedAt = nowLunas
            ? existingPCat.paymentVerifiedAt || new Date()
            : existingPCat.paymentVerifiedAt;

          await db
            .update(participantCategories)
            .set({
              paymentStatus,
              paymentVerifiedAt: verifiedAt,
              buktiUrl: buktiUrl || existingPCat.buktiUrl,
              hadir: hadir || existingPCat.hadir,
              fotoAbsenUrl: fotoAbsenUrl || existingPCat.fotoAbsenUrl,
              ...(targetCat.isOfficial ? { gbtKualLabel: "-" } : {}),
            })
            .where(eq(participantCategories.id, existingPCat.id));

          updatedCategoryEntries++;
          if ((!wasLunas && nowLunas) || (nowLunas && !existingPCat.gbtKualLabel && !targetCat.isOfficial)) {
            repacks.add(targetCat.id);
          }
        }
      }
    }

    // Susun G-BT untuk kategori yang ada penambahan peserta Lunas
    for (const catId of Array.from(repacks)) {
      await autoPackCategoryGBT(catId);
    }

    // Catat ke Activity Log
    await db.insert(activityLogs).values({
      action: "SYNC_SPREADSHEET",
      details: {
        totalRows: data.length,
        newParticipants,
        updatedParticipants,
        newCategoryEntries,
        updatedCategoryEntries,
        repackedCategoryCount: repacks.size,
      },
    });

    // Beritahu WebSocket
    notifySocketLiveScore("ALL");

    return c.json({
      success: true,
      message: `Sinkronisasi berhasil! ${newParticipants} peserta baru ditambahkan, ${newCategoryEntries} pendaftaran kategori diproses.${repacks.size > 0 ? ` (${repacks.size} kategori G-BT diperbarui)` : ""}`,
      summary: {
        totalRows: data.length,
        newParticipants,
        updatedParticipants,
        newCategoryEntries,
        updatedCategoryEntries,
        repackedCategories: repacks.size,
      },
    });
  } catch (error: any) {
    console.error("❌ [Sync Participants Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// Alias for convenience: POST /admin/sync-sheet
adminRouter.post("/sync-sheet", async (c) => {
  return c.redirect("/admin/sync-participants", 307);
});

// Helper Notifikasi Socket
async function notifySocketLiveScore(kategoriSlug?: string) {
  try {
    const socketUrl = process.env.SOCKET_URL || process.env.INTERNAL_SOCKET_URL || "http://localhost:3002";
    await fetch(`${socketUrl}/clear-cache`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kategori: kategoriSlug || "ALL" }),
    });
  } catch (err) {
    // Ignore socket error in background
  }
}

// ==========================================
// 8. GET /admin/stages
// List Status Lock & Unlock Tab Seluruh Kategori
// ==========================================
adminRouter.get("/stages", async (c) => {
  try {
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
      .from(eventCategories);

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

adminRouter.patch("/stages/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const parseResult = updateStageSchema.safeParse(body);

    if (!parseResult.success) {
      return c.json({ success: false, message: "Validasi gagal", errors: parseResult.error.format() }, 400);
    }

    const updateData = parseResult.data;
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

    // Beritahu socket server agar live viewer me-refresh stage tab
    notifySocketLiveScore(updatedCat.slug);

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

adminRouter.post("/stages/batch", async (c) => {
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
        updateSet = { showEliminasi: true };
        msg = "Seluruh tab Eliminasi berhasil DIBUKA";
        break;
      case "close_all_eliminasi":
        updateSet = { showEliminasi: false };
        msg = "Seluruh tab Eliminasi berhasil DIKUNCI";
        break;
      case "open_all_aduan":
        updateSet = { showAduan: true };
        msg = "Seluruh tab Aduan (Bagan) berhasil DIBUKA";
        break;
      case "close_all_aduan":
        updateSet = { showAduan: false };
        msg = "Seluruh tab Aduan (Bagan) berhasil DIKUNCI";
        break;
      case "reset_default":
        updateSet = { showKualifikasi: false, showEliminasi: false, showAduan: false };
        msg = "Tahapan turnamen berhasil direset ke Default (Semua Tab Dikunci / Menampilkan Daftar Peserta)";
        break;
    }

    await db.update(eventCategories).set(updateSet);

    // Beritahu socket server agar live viewer me-refresh stage tab
    notifySocketLiveScore("ALL");

    return c.json({ success: true, message: msg });
  } catch (error: any) {
    console.error("❌ [Batch Stage Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 10. GET /admin/maintenance (and also accessible as /public/maintenance)
// ==========================================
adminRouter.get("/maintenance", async (c) => {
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
adminRouter.patch("/maintenance", async (c) => {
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
// 19. USER PANITIA MANAGEMENT (CRUD)
// ==========================================

// GET /admin/users - Ambil daftar panitia
adminRouter.get("/users", async (c) => {
  try {
    const q = c.req.query("q")?.toLowerCase().trim();
    const roleFilter = c.req.query("role")?.toLowerCase().trim();
    const statusFilter = c.req.query("status")?.toLowerCase().trim();

    const allUsers = await db.query.panitiaUsers.findMany({
      orderBy: [desc(panitiaUsers.createdAt)],
    });

    let filtered = allUsers.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      status: u.status,
      createdAt: u.createdAt,
    }));

    if (q) {
      filtered = filtered.filter(
        (u) => u.name.toLowerCase().includes(q) || u.role.toLowerCase().includes(q)
      );
    }

    if (roleFilter && roleFilter !== "all") {
      filtered = filtered.filter((u) => u.role.toLowerCase() === roleFilter);
    }

    if (statusFilter && statusFilter !== "all") {
      filtered = filtered.filter((u) => u.status.toLowerCase() === statusFilter);
    }

    return c.json({
      success: true,
      count: filtered.length,
      users: filtered,
    });
  } catch (error: any) {
    console.error("❌ [Get Admin Users Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// POST /admin/users - Tambah user panitia baru
adminRouter.post("/users", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { name, role, pin, status = "active" } = body;

    if (!name || !role || !pin) {
      return c.json(
        { success: false, message: "Nama, Role, dan PIN wajib diisi" },
        400
      );
    }

    const pinStr = pin.toString().trim();
    if (pinStr.length < 4) {
      return c.json(
        { success: false, message: "PIN minimal harus 4 karakter / angka" },
        400
      );
    }

    const pinHash = await bcrypt.hash(pinStr, 10);
    const validRoles = ["master", "admin", "runner_admin", "runner", "data-entry", "absen", "validasi"];
    const normalizedRole = role.toLowerCase().trim();
    if (!validRoles.includes(normalizedRole)) {
      return c.json(
        { success: false, message: `Role tidak valid. Pilihan: ${validRoles.join(", ")}` },
        400
      );
    }

    const [newUser] = await db
      .insert(panitiaUsers)
      .values({
        name: name.trim(),
        role: normalizedRole,
        pinHash,
        status: status === "inactive" ? "inactive" : "active",
      })
      .returning();

    if (!newUser) {
      return c.json({ success: false, message: "Gagal menambahkan user panitia" }, 500);
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "create_panitia_user",
      userName: "Admin",
      detail: {
        userId: newUser.id,
        name: newUser.name,
        role: newUser.role,
        status: newUser.status,
      },
    });

    // Invalidate PIN cache
    clearPinCache();

    return c.json({
      success: true,
      message: `User panitia "${newUser.name}" berhasil ditambahkan`,
      user: {
        id: newUser.id,
        name: newUser.name,
        role: newUser.role,
        status: newUser.status,
        createdAt: newUser.createdAt,
      },
    });
  } catch (error: any) {
    console.error("❌ [Create Admin User Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// PATCH /admin/users/:id - Edit user panitia & reset PIN
adminRouter.patch("/users/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { name, role, status, pin } = body;

    const existing = await db.query.panitiaUsers.findFirst({
      where: eq(panitiaUsers.id, id),
    });

    if (!existing) {
      return c.json({ success: false, message: "User panitia tidak ditemukan" }, 404);
    }

    const updateData: any = {};
    if (name !== undefined) updateData.name = name.trim();
    if (role !== undefined) {
      const validRoles = ["master", "admin", "runner_admin", "runner", "data-entry", "absen", "validasi"];
      const normalizedRole = role.toLowerCase().trim();
      if (!validRoles.includes(normalizedRole)) {
        return c.json(
          { success: false, message: `Role tidak valid. Pilihan: ${validRoles.join(", ")}` },
          400
        );
      }
      updateData.role = normalizedRole;
    }
    if (status !== undefined) {
      updateData.status = status === "inactive" ? "inactive" : "active";
    }
    if (pin !== undefined && pin !== null && pin.toString().trim() !== "") {
      const pinStr = pin.toString().trim();
      if (pinStr.length < 4) {
        return c.json(
          { success: false, message: "PIN minimal harus 4 karakter / angka" },
          400
        );
      }
      updateData.pinHash = await bcrypt.hash(pinStr, 10);
    }

    const [updatedUser] = await db
      .update(panitiaUsers)
      .set(updateData)
      .where(eq(panitiaUsers.id, id))
      .returning();

    if (!updatedUser) {
      return c.json({ success: false, message: "Gagal memperbarui user panitia" }, 500);
    }

    // Invalidate PIN cache
    clearPinCache();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_panitia_user",
      userName: "Admin",
      detail: {
        userId: id,
        before: { name: existing.name, role: existing.role, status: existing.status },
        after: { name: updatedUser.name, role: updatedUser.role, status: updatedUser.status, pinUpdated: !!updateData.pinHash },
      },
    });

    return c.json({
      success: true,
      message: `User panitia "${updatedUser.name}" berhasil diperbarui`,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        role: updatedUser.role,
        status: updatedUser.status,
      },
    });
  } catch (error: any) {
    console.error("❌ [Update Admin User Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// DELETE /admin/users/:id - Hapus user panitia
adminRouter.delete("/users/:id", async (c) => {
  try {
    const id = c.req.param("id");

    const existing = await db.query.panitiaUsers.findFirst({
      where: eq(panitiaUsers.id, id),
    });

    if (!existing) {
      return c.json({ success: false, message: "User panitia tidak ditemukan" }, 404);
    }

    await db.delete(panitiaUsers).where(eq(panitiaUsers.id, id));

    // Invalidate PIN cache
    clearPinCache();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "delete_panitia_user",
      userName: "Admin",
      detail: {
        userId: id,
        name: existing.name,
        role: existing.role,
      },
    });

    return c.json({
      success: true,
      message: `User panitia "${existing.name}" berhasil dihapus`,
    });
  } catch (error: any) {
    console.error("❌ [Delete Admin User Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 21. MANAJEMEN TAHAPAN: SHOOT-OFF, ELIMINASI, ADUAN & ANTI-COLLISION
// ==========================================

// 21A. GET /admin/rankings/shootoffs/:categoryId - Daftar atlet seri yang membutuhkan Shoot-Off
adminRouter.get("/rankings/shootoffs/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const tahap = c.req.query("tahap") || "KUALIFIKASI";

    const catRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, categoryId), eq(rankings.tahap, tahap)),
      orderBy: [asc(rankings.rank)],
    });

    const allParts = await db.query.participants.findMany();
    const partMap = new Map(allParts.map((p) => [p.id, p]));

    // Kelompokkan atlet yang memiliki totalSkor, jmlPlus, jml6, jml5 identik
    const tiedGroups: any[] = [];
    let currentGroup: any[] = [];

    for (let i = 0; i < catRankings.length; i++) {
      const r = catRankings[i];
      const next = i < catRankings.length - 1 ? catRankings[i + 1] : null;

      const p = partMap.get(r.participantId);
      const item = {
        ...r,
        participantName: p?.name || "-",
        uniqueId: p?.uniqueId || "-",
        kontingen: p?.kontingen || "-",
      };

      currentGroup.push(item);

      const isSameAsNext =
        next &&
        next.totalSkor === r.totalSkor &&
        next.jmlPlus === r.jmlPlus &&
        next.jml6 === r.jml6 &&
        next.jml5 === r.jml5;

      if (!isSameAsNext) {
        if (currentGroup.length > 1) {
          tiedGroups.push([...currentGroup]);
        }
        currentGroup = [];
      }
    }

    return c.json({
      success: true,
      tiedGroups,
      totalTiedGroups: tiedGroups.length,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21B. POST /admin/rankings/shootoff - Simpan Hasil Shoot-Off & Kunci Posisi Rank Definitif
adminRouter.post("/rankings/shootoff", async (c) => {
  try {
    const body = await c.req.json();
    const {
      categoryId,
      tahap = "KUALIFIKASI",
      participantAId,
      participantBId,
      scoreA,
      scoreB,
      closestToCenter, // "A" | "B" | null
      winnerId,
      notes = "",
    } = body;

    if (!categoryId || !participantAId || !participantBId || !winnerId) {
      return c.json({ success: false, message: "Parameter tidak lengkap" }, 400);
    }

    // Ambil ranking kedua peserta
    const rA = await db.query.rankings.findFirst({
      where: and(
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap),
        eq(rankings.participantId, participantAId)
      ),
    });

    const rB = await db.query.rankings.findFirst({
      where: and(
        eq(rankings.categoryId, categoryId),
        eq(rankings.tahap, tahap),
        eq(rankings.participantId, participantBId)
      ),
    });

    if (!rA || !rB) {
      return c.json({ success: false, message: "Data ranking peserta tidak ditemukan" }, 404);
    }

    const minRank = Math.min(rA.rank, rB.rank);
    const maxRank = Math.max(rA.rank, rB.rank);

    const isAWinner = winnerId === participantAId;

    // Update Peserta A
    await db
      .update(rankings)
      .set({
        rank: isAWinner ? minRank : maxRank,
        shootoffScore: String(scoreA || ""),
        shootoffClosest: closestToCenter === "A",
        shootoffNotes: notes,
        isShootoffDone: true,
        isShootoffWinner: isAWinner,
        needsShootoff: false,
      })
      .where(eq(rankings.id, rA.id));

    // Update Peserta B
    await db
      .update(rankings)
      .set({
        rank: !isAWinner ? minRank : maxRank,
        shootoffScore: String(scoreB || ""),
        shootoffClosest: closestToCenter === "B",
        shootoffNotes: notes,
        isShootoffDone: true,
        isShootoffWinner: !isAWinner,
        needsShootoff: false,
      })
      .where(eq(rankings.id, rB.id));

    // Audit Log
    await db.insert(activityLogs).values({
      action: "record_shootoff",
      userName: "Admin",
      detail: {
        categoryId,
        tahap,
        participantAId,
        participantBId,
        scoreA,
        scoreB,
        winnerId,
      },
    });

    return c.json({
      success: true,
      message: "Hasil Shoot-Off berhasil disimpan. Posisi ranking definitif telah diperbarui.",
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21C. GET /admin/gbt/eliminasi/preview/:categoryId - Simulasi G-BT Eliminasi & Smart Anti-Collision Engine
adminRouter.get("/gbt/eliminasi/preview/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const kuota = Number(c.req.query("kuota") ?? category.kuotaEliminasi ?? 32);
    const gelombang = Number(c.req.query("gelombang") ?? category.gelombangEliminasi ?? 1);
    const startBantalan = Number(c.req.query("startBantalan") ?? category.startBantalanEliminasi ?? 1);
    const maxBantalan = Number(c.req.query("maxBantalan") ?? category.maxBantalanEliminasi ?? 50);

    // 1. Pengecekan Khusus Kategori U9 (Hanya Kualifikasi)
    const isU9 =
      category.slug.toLowerCase().includes("u9") ||
      category.name.toLowerCase().includes("u9") ||
      kuota === 0;

    if (isU9) {
      return c.json({
        success: true,
        isNoEliminasi: true,
        message: "Kategori U9 hanya memainkan babak Kualifikasi. Juara 1, 2, dan 3 langsung ditentukan dari Kualifikasi tanpa Eliminasi & Aduan.",
        category: {
          id: category.id,
          name: category.name,
          slug: category.slug,
          kuotaEliminasi: 0,
          gelombangEliminasi: gelombang,
          startBantalanEliminasi: startBantalan,
          isEliminasiLocked: true,
        },
        slots: [],
        collisions: {
          hasAthleteCollision: false,
          hasButtCollision: false,
          athleteCollisions: [],
          buttCollisions: [],
          canPublish: false,
        },
      });
    }

    // 2. Ambil ranking Kualifikasi teratas sesuai kuota lolos
    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: kuota,
    });

    const allParts = await db.query.participants.findMany();
    const partMap = new Map(allParts.map((p) => [p.id, p]));

    const allPCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
    });
    const pCatMap = new Map(allPCats.map((pc) => [pc.participantId, pc]));

    let qualifiedList: any[] = [];

    if (kualRankings.length > 0) {
      qualifiedList = kualRankings.map((rk) => {
        const p = partMap.get(rk.participantId);
        const pc = pCatMap.get(rk.participantId);
        return {
          pCatId: pc?.id || "",
          participantId: rk.participantId,
          uniqueId: p?.uniqueId || "-",
          name: p?.name || "-",
          kontingen: p?.kontingen || "-",
          rank: rk.rank,
          totalSkor: rk.totalSkor,
          needsShootoff: rk.needsShootoff,
          existingGbtLabel: pc?.gbtElimLabel || "",
        };
      });
    } else {
      // Jika belum ada skor kualifikasi (mode simulasi/persiapan), ambil peserta lunas teratas
      const paidParts = allPCats.filter((pc) => pc.paymentStatus === "LUNAS").slice(0, kuota);
      qualifiedList = paidParts.map((pc, idx) => {
        const p = partMap.get(pc.participantId);
        return {
          pCatId: pc.id,
          participantId: pc.participantId,
          uniqueId: p?.uniqueId || "-",
          name: p?.name || "-",
          kontingen: p?.kontingen || "-",
          rank: idx + 1,
          totalSkor: 0,
          needsShootoff: false,
          existingGbtLabel: pc.gbtElimLabel || "",
        };
      });
    }

    // 3. Susun Formasi 2 Face Target per Bantalan (Target A & B)
    const slots = qualifiedList.map((item, idx) => {
      const buttOffset = Math.floor(idx / 2);
      const buttNumber = startBantalan + buttOffset;
      const targetFace = idx % 2 === 0 ? "A" : "B";
      const label = `${gelombang}-${buttNumber}${targetFace}`;

      return {
        ...item,
        gelombang,
        bantalan: buttNumber,
        target: targetFace,
        label,
      };
    });

    const activeButtsCount = Math.ceil(slots.length / 2);
    const minButt = slots.length > 0 ? startBantalan : 0;
    const maxButt = slots.length > 0 ? startBantalan + activeButtsCount - 1 : 0;

    // 4. SMART ANTI-COLLISION ENGINE
    const isExcludedCategory = (cat: any) =>
      Boolean(cat.isOfficial) ||
      cat.slug === "official" ||
      cat.slug === "demo-template" ||
      cat.name?.toLowerCase().includes("official") ||
      cat.name?.toLowerCase().includes("simulasi") ||
      cat.slug?.toLowerCase().includes("u9") ||
      cat.name?.toLowerCase().includes("u9") ||
      (cat.kuotaEliminasi !== null && cat.kuotaEliminasi === 0);

    const otherCategories = await db.query.eventCategories.findMany({
      where: and(
        eq(eventCategories.eventId, category.eventId),
        sql`${eventCategories.id} != ${category.id}`
      ),
    });

    const waveCategories: Array<{
      id: string;
      name: string;
      categoryName: string;
      stage: "ELIMINASI" | "ADUAN" | "KUALIFIKASI";
      slug: string;
      startBantalan: number;
      endBantalan: number;
      buttsCount: number;
      color?: string;
    }> = [];

    for (const oc of otherCategories) {
      if (isExcludedCategory(oc)) continue;

      // 1. Kategori lain yang bertanding di gelombang ini pada babak ELIMINASI
      if ((oc.gelombangEliminasi || 1) === gelombang) {
        const start = oc.startBantalanEliminasi || 1;
        const count = Math.ceil((oc.kuotaEliminasi || 32) / 2);
        const end = start + count - 1;
        waveCategories.push({
          id: oc.id,
          name: `${oc.name} (Eliminasi)`,
          categoryName: oc.name,
          stage: "ELIMINASI",
          slug: oc.slug,
          startBantalan: start,
          endBantalan: end,
          buttsCount: count,
          color: oc.slug?.includes("pi") || oc.name.toLowerCase().includes("putri")
            ? "bg-pink-600 text-white border-pink-700"
            : "bg-sky-600 text-white border-sky-700",
        });
      }

      // 2. Kategori lain yang bertanding di gelombang ini pada babak ADUAN
      if (oc.gelombangAduan === gelombang) {
        const start = oc.startBantalanAduan || 1;
        const count = Math.ceil((oc.quotaAduan || 16) / 2);
        const end = start + count - 1;
        waveCategories.push({
          id: oc.id,
          name: `${oc.name} (Aduan)`,
          categoryName: oc.name,
          stage: "ADUAN",
          slug: oc.slug,
          startBantalan: start,
          endBantalan: end,
          buttsCount: count,
          color: "bg-purple-600 text-white border-purple-700",
        });
      }
    }

    const buttCollisions: any[] = [];
    const athleteCollisions: any[] = [];

    // 4A. Pengecekan Bentrok Bantalan Fisik terhadap data denah riil
    for (const wc of waveCategories) {
      if (minButt <= wc.endBantalan && maxButt >= wc.startBantalan && activeButtsCount > 0) {
        const overlapStart = Math.max(minButt, wc.startBantalan);
        const overlapEnd = Math.min(maxButt, wc.endBantalan);
        buttCollisions.push({
          categoryA: category.name,
          categoryB: wc.name,
          gelombang,
          overlapRange: `${overlapStart} - ${overlapEnd}`,
          message: `Bantalan ${overlapStart}-${overlapEnd} di Gelombang ${gelombang} terpakai ganda oleh "${category.name}" dan "${wc.name}".`,
        });
      }
    }

    // 4B. Pengecekan Bentrok Atlet Ganda (Cross-Category Double Booking)
    // Ambil peserta yang lolos kualifikasi/kuota eliminasi di kategori lain pada gelombang yang sama
    const otherCatsSameWave = otherCategories.filter(
      (oc) => (oc.gelombangEliminasi || 1) === gelombang && !isExcludedCategory(oc)
    );
    for (const oc of otherCatsSameWave) {
      const ocRankings = await db.query.rankings.findMany({
        where: and(eq(rankings.categoryId, oc.id), eq(rankings.tahap, "KUALIFIKASI")),
        orderBy: [asc(rankings.rank)],
        limit: oc.kuotaEliminasi || 32,
      });

      let ocQualifiedPartIds = new Set<string>();
      if (ocRankings.length > 0) {
        ocQualifiedPartIds = new Set(ocRankings.map((r) => r.participantId));
      } else {
        const ocPCats = await db.query.participantCategories.findMany({
          where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.paymentStatus, "LUNAS")),
          limit: oc.kuotaEliminasi || 32,
        });
        ocQualifiedPartIds = new Set(ocPCats.map((pc) => pc.participantId));
      }

      for (const slot of slots) {
        if (ocQualifiedPartIds.has(slot.participantId)) {
          athleteCollisions.push({
            participantId: slot.participantId,
            name: slot.name,
            athleteName: slot.name,
            uniqueId: slot.uniqueId,
            kontingen: slot.kontingen,
            categoryA: category.name,
            categoryB: oc.name,
            otherCategoryName: oc.name,
            gelombang,
            reason: `Bentrok dengan kategori ${oc.name}`,
            message: `Atlet "${slot.name}" (${slot.kontingen}) bertanding di "${category.name}" dan "${oc.name}" pada Gelombang ${gelombang}. Atlet tidak dapat bertanding di dua bantalan serentak.`,
          });
        }
      }
    }

    const hasAthleteCollision = athleteCollisions.length > 0;
    const hasButtCollision = buttCollisions.length > 0;
    const canPublish = !hasAthleteCollision && !hasButtCollision && slots.length > 0;

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        kuotaEliminasi: kuota,
        gelombangEliminasi: gelombang,
        startBantalanEliminasi: startBantalan,
        maxBantalanEliminasi: maxBantalan,
        isEliminasiLocked: category.isEliminasiLocked,
      },
      slots,
      minButt,
      maxButt,
      activeButtsCount,
      waveCategories,
      collisions: {
        hasAthleteCollision,
        hasButtCollision,
        athleteCollisions,
        buttCollisions,
        canPublish,
      },
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21C2. POST /admin/gbt/eliminasi/draft - Simpan Konfigurasi Draft Eliminasi (Tanpa Rilis / Tetap Draft)
adminRouter.post("/gbt/eliminasi/draft", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, kuota = 32, gelombang = 1, startBantalan = 1 } = body;

    if (!categoryId) {
      return c.json({ success: false, message: "Parameter categoryId dibutuhkan" }, 400);
    }

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    // 1. Update konfigurasi kategori (Tetap terkunci / Draft)
    await db
      .update(eventCategories)
      .set({
        kuotaEliminasi: Number(kuota),
        quotaEliminasi: Number(kuota),
        gelombangEliminasi: Number(gelombang),
        startBantalanEliminasi: Number(startBantalan),
      })
      .where(eq(eventCategories.id, category.id));

    // 2. Simpan alokasi slot peserta di DB (tetap DRAFT / gembok terkunci)
    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: Number(kuota),
    });

    const allPCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
        asc(participantCategories.createdAt),
      ],
    });
    const pCatMap = new Map(allPCats.map((pc) => [pc.participantId, pc]));

    let targetParticipants: { participantId: string; pCatId: string }[] = [];
    if (kualRankings.length > 0) {
      targetParticipants = kualRankings.map((rk) => ({
        participantId: rk.participantId,
        pCatId: pCatMap.get(rk.participantId)?.id || "",
      }));
    } else {
      const paidParts = allPCats.filter((pc) => pc.paymentStatus === "LUNAS").slice(0, Number(kuota));
      targetParticipants = paidParts.map((pc) => ({
        participantId: pc.participantId,
        pCatId: pc.id,
      }));
    }

    // Reset status eliminasi peserta di kategori ini
    for (const pc of allPCats) {
      await db
        .update(participantCategories)
        .set({ isPassEliminasi: false })
        .where(eq(participantCategories.id, pc.id));
    }

    // Tetapkan G-BT Eliminasi untuk peserta
    for (let i = 0; i < targetParticipants.length; i++) {
      const item = targetParticipants[i];
      if (!item.pCatId) continue;

      const buttNum = Number(startBantalan) + Math.floor(i / 2);
      const face = i % 2 === 0 ? "A" : "B";
      const label = `${gelombang}-${buttNum}${face}`;

      await db
        .update(participantCategories)
        .set({
          isPassEliminasi: true,
          gelombangElim: Number(gelombang),
          bantalanElim: buttNum,
          targetElim: face,
          gbtElimLabel: label,
        })
        .where(eq(participantCategories.id, item.pCatId));
    }

    return c.json({
      success: true,
      message: `Draft alokasi Eliminasi untuk "${category.name}" (${targetParticipants.length} peserta) berhasil disimpan! (Status: DRAFT)`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21D. POST /admin/gbt/eliminasi/publish - Rilis Resmi G-BT Eliminasi (Buka Gembok)
adminRouter.post("/gbt/eliminasi/publish", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, kuota = 32, gelombang = 1, startBantalan = 1, force = false } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    if (category.slug.toLowerCase().includes("u9") || kuota === 0) {
      return c.json({ success: false, message: "Kategori U9 tidak memiliki babak eliminasi" }, 400);
    }

    // Ambil ranking Kualifikasi teratas
    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: Number(kuota),
    });

    const allPCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, category.id),
    });
    const pCatMap = new Map(allPCats.map((pc) => [pc.participantId, pc]));

    let targetParticipants: { participantId: string; pCatId: string }[] = [];

    if (kualRankings.length > 0) {
      targetParticipants = kualRankings.map((rk) => ({
        participantId: rk.participantId,
        pCatId: pCatMap.get(rk.participantId)?.id || "",
      }));
    } else {
      const paidParts = allPCats.filter((pc) => pc.paymentStatus === "LUNAS").slice(0, Number(kuota));
      targetParticipants = paidParts.map((pc) => ({
        participantId: pc.participantId,
        pCatId: pc.id,
      }));
    }

    // Pengecekan Bentrok Atlet jika tidak dipaksa (force: false)
    if (!force) {
      const isExcludedCategory = (cat: any) =>
        Boolean(cat.isOfficial) ||
        cat.slug === "official" ||
        cat.slug === "demo-template" ||
        cat.name?.toLowerCase().includes("official") ||
        cat.slug?.toLowerCase().includes("u9") ||
        cat.name?.toLowerCase().includes("u9");

      const allOtherCats = await db.query.eventCategories.findMany({
        where: and(
          eq(eventCategories.eventId, category.eventId),
          sql`${eventCategories.id} != ${category.id}`,
          eq(eventCategories.gelombangEliminasi, Number(gelombang))
        ),
      });

      const otherCategories = allOtherCats.filter((oc) => !isExcludedCategory(oc));

      for (const oc of otherCategories) {
        const ocPCats = await db.query.participantCategories.findMany({
          where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.isPassEliminasi, true)),
        });
        const ocPartIds = new Set(ocPCats.map((pc) => pc.participantId));

        for (const tp of targetParticipants) {
          if (ocPartIds.has(tp.participantId)) {
            const p = await db.query.participants.findFirst({ where: eq(participants.id, tp.participantId) });
            return c.json({
              success: false,
              message: `BENTROK ATLET GANDA! Atlet "${p?.name || tp.participantId}" juga lolos di kategori "${oc.name}" pada Gelombang ${gelombang}. Atlet tidak bisa menembak di dua bantalan serentak! Pisahkan salah satu kategori ke gelombang lain.`,
            }, 400);
          }
        }
      }
    }

    // Update konfigurasi kategori
    await db
      .update(eventCategories)
      .set({
        kuotaEliminasi: Number(kuota),
        quotaEliminasi: Number(kuota),
        gelombangEliminasi: Number(gelombang),
        startBantalanEliminasi: Number(startBantalan),
        isEliminasiLocked: false, // BUKA GEMBOK
        showEliminasi: true,
      })
      .where(eq(eventCategories.id, category.id));

    // Reset status eliminasi seluruh peserta di kategori ini terlebih dahulu
    for (const pc of allPCats) {
      await db
        .update(participantCategories)
        .set({ isPassEliminasi: false })
        .where(eq(participantCategories.id, pc.id));
    }

    // Tetapkan G-BT Eliminasi untuk peserta yang lolos (2 target per bantalan: A & B)
    for (let i = 0; i < targetParticipants.length; i++) {
      const item = targetParticipants[i];
      if (!item.pCatId) continue;

      const buttNum = Number(startBantalan) + Math.floor(i / 2);
      const face = i % 2 === 0 ? "A" : "B";
      const label = `${gelombang}-${buttNum}${face}`;

      await db
        .update(participantCategories)
        .set({
          isPassEliminasi: true,
          gelombangElim: Number(gelombang),
          bantalanElim: buttNum,
          targetElim: face,
          gbtElimLabel: label,
        })
        .where(eq(participantCategories.id, item.pCatId));
    }

    // Audit Log
    await db.insert(activityLogs).values({
      action: "publish_gbt_eliminasi",
      userName: "Admin",
      detail: {
        categoryId: category.id,
        categoryName: category.name,
        kuota,
        gelombang,
        startBantalan,
        totalQualified: targetParticipants.length,
      },
    });

    return c.json({
      success: true,
      message: `Formasi G-BT Eliminasi kategori "${category.name}" berhasil dibuka dan dirilis resmi! (${targetParticipants.length} atlet lolos).`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21E. POST /admin/gbt/eliminasi/lock - Kunci Kembali G-BT Eliminasi (Status: DRAFT)
adminRouter.post("/gbt/eliminasi/lock", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    await db
      .update(eventCategories)
      .set({
        isEliminasiLocked: true,
        showEliminasi: false,
      })
      .where(eq(eventCategories.id, category.id));

    return c.json({
      success: true,
      message: `Tahapan Eliminasi kategori "${category.name}" berhasil dikunci kembali (Status: DRAFT). Data di halaman penampil skor publik disembunyikan.`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

interface AduanMatchPlan {
  matchNumber: number;
  round: string;
  roundKey: "r16" | "r8" | "r4" | "final" | "j3";
  gelombang: number;
  bantalan: number;
  targetFaceA: string;
  targetFaceB: string;
  slotLabel: string;
  seedA: number | null;
  seedB: number | null;
  feederA: string;
  feederB: string;
  participantA: { id: string; name: string; kontingen: string; uniqueId?: string } | null;
  participantB: { id: string; name: string; kontingen: string; uniqueId?: string } | null;
  scoreA?: number | null;
  scoreB?: number | null;
  winnerId?: string | null;
  status?: string;
}

interface AduanRoundPlan {
  id: string; // "r16", "r8", "r4", "final"
  title: string;
  shortTitle: string;
  matchesCount: number;
  buttsCount: number;
  gelombang: number;
  startBantalan: number;
  endBantalan: number;
  matches: AduanMatchPlan[];
}

function buildAduanRoundsPlan(
  quotaAduan: number,
  defaultGelombang: number,
  defaultStartBantalan: number,
  sourceParticipants: any[],
  existingMatches: any[] = [],
  roundsConfig?: Record<string, { gelombang: number; startBantalan: number }>
): {
  rounds: AduanRoundPlan[];
  matches: AduanMatchPlan[];
  activeButts: number;
  roundsConfig: Record<string, { gelombang: number; startBantalan: number }>;
} {
  // Standar turnamen FESPATI adalah 16 Besar (fallback ke 16 jika kuota 32 atau lainnya)
  const baganSize = [4, 8].includes(quotaAduan) ? quotaAduan : 16;
  const existingMap = new Map(existingMatches.map((m) => [m.matchNumber, m]));
  const partMap = new Map(sourceParticipants.filter(Boolean).map((p) => [p.id, p]));

  const getRoundConfig = (roundKey: string, matchNumbers: number[]) => {
    if (roundsConfig && roundsConfig[roundKey]) {
      const g = Number(roundsConfig[roundKey].gelombang);
      const sb = Number(roundsConfig[roundKey].startBantalan);
      return {
        gelombang: !isNaN(g) && g > 0 ? g : defaultGelombang,
        startBantalan: !isNaN(sb) && sb > 0 ? sb : defaultStartBantalan,
      };
    }
    const roundExisting = existingMatches.filter(
      (em) => matchNumbers.includes(em.matchNumber) && em.bantalan !== null && em.bantalan !== undefined
    );
    if (roundExisting.length > 0) {
      const rG = roundExisting[0].gelombang || defaultGelombang;
      const minBt = Math.min(...roundExisting.map((em) => em.bantalan!));
      return {
        gelombang: rG,
        startBantalan: minBt,
      };
    }
    return {
      gelombang: defaultGelombang,
      startBantalan: defaultStartBantalan,
    };
  };

  const rounds: AduanRoundPlan[] = [];
  const allMatches: AduanMatchPlan[] = [];

  if (baganSize === 16) {
    // 1. Babak 1/8 (16 Besar) - 8 Matches
    const r16Pairings = [
      { m: 1, sA: 1, sB: 16 },
      { m: 2, sA: 8, sB: 9 },
      { m: 3, sA: 4, sB: 13 },
      { m: 4, sA: 5, sB: 12 },
      { m: 5, sA: 2, sB: 15 },
      { m: 6, sA: 7, sB: 10 },
      { m: 7, sA: 3, sB: 14 },
      { m: 8, sA: 6, sB: 11 },
    ];

    const r16Cfg = getRoundConfig("r16", [1, 2, 3, 4, 5, 6, 7, 8]);
    const r16Matches: AduanMatchPlan[] = r16Pairings.map((pair, idx) => {
      const buttNum = r16Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const pA = ex?.participantAId ? partMap.get(ex.participantAId) || sourceParticipants[pair.sA - 1] : sourceParticipants[pair.sA - 1] || null;
      const pB = ex?.participantBId ? partMap.get(ex.participantBId) || sourceParticipants[pair.sB - 1] : sourceParticipants[pair.sB - 1] || null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Babak 1/8",
        roundKey: "r16",
        gelombang: r16Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r16Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: pair.sA,
        seedB: pair.sB,
        feederA: `Seed #${pair.sA}`,
        feederB: `Seed #${pair.sB}`,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r16",
      title: "Babak 1/8 (16 Besar)",
      shortTitle: "16 Besar",
      matchesCount: 8,
      buttsCount: 8,
      gelombang: r16Cfg.gelombang,
      startBantalan: r16Cfg.startBantalan,
      endBantalan: r16Cfg.startBantalan + 7,
      matches: r16Matches,
    });

    // 2. Perempat Final (8 Besar) - 4 Matches (M9 - M12)
    const r8Pairings = [
      { m: 9, fA: "Pemenang M1", fB: "Pemenang M2", feederM1: 1, feederM2: 2 },
      { m: 10, fA: "Pemenang M3", fB: "Pemenang M4", feederM1: 3, feederM2: 4 },
      { m: 11, fA: "Pemenang M5", fB: "Pemenang M6", feederM1: 5, feederM2: 6 },
      { m: 12, fA: "Pemenang M7", fB: "Pemenang M8", feederM1: 7, feederM2: 8 },
    ];

    const r8Cfg = getRoundConfig("r8", [9, 10, 11, 12]);
    const r8Matches: AduanMatchPlan[] = r8Pairings.map((pair, idx) => {
      const buttNum = r8Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);

      const pA = ex?.participantAId
        ? partMap.get(ex.participantAId)
        : m1Ex?.winnerId
        ? partMap.get(m1Ex.winnerId)
        : null;

      const pB = ex?.participantBId
        ? partMap.get(ex.participantBId)
        : m2Ex?.winnerId
        ? partMap.get(m2Ex.winnerId)
        : null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Perempat Final",
        roundKey: "r8",
        gelombang: r8Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r8Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: null,
        seedB: null,
        feederA: pair.fA,
        feederB: pair.fB,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r8",
      title: "Perempat Final (8 Besar)",
      shortTitle: "8 Besar",
      matchesCount: 4,
      buttsCount: 4,
      gelombang: r8Cfg.gelombang,
      startBantalan: r8Cfg.startBantalan,
      endBantalan: r8Cfg.startBantalan + 3,
      matches: r8Matches,
    });

    // 3. Semifinal (4 Besar) - 2 Matches (M13 - M14)
    const r4Pairings = [
      { m: 13, fA: "Pemenang M9", fB: "Pemenang M10", feederM1: 9, feederM2: 10 },
      { m: 14, fA: "Pemenang M11", fB: "Pemenang M12", feederM1: 11, feederM2: 12 },
    ];

    const r4Cfg = getRoundConfig("r4", [13, 14]);
    const r4Matches: AduanMatchPlan[] = r4Pairings.map((pair, idx) => {
      const buttNum = r4Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);

      const pA = ex?.participantAId
        ? partMap.get(ex.participantAId)
        : m1Ex?.winnerId
        ? partMap.get(m1Ex.winnerId)
        : null;

      const pB = ex?.participantBId
        ? partMap.get(ex.participantBId)
        : m2Ex?.winnerId
        ? partMap.get(m2Ex.winnerId)
        : null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Semifinal",
        roundKey: "r4",
        gelombang: r4Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r4Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: null,
        seedB: null,
        feederA: pair.fA,
        feederB: pair.fB,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r4",
      title: "Semifinal (4 Besar)",
      shortTitle: "Semifinal",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: r4Cfg.gelombang,
      startBantalan: r4Cfg.startBantalan,
      endBantalan: r4Cfg.startBantalan + 1,
      matches: r4Matches,
    });

    // 4. Final & Perebutan Juara 3 (2 Besar) - 2 Matches (M15 - M16)
    const finalCfg = getRoundConfig("final", [15, 16]);
    const ex13 = existingMap.get(13);
    const ex14 = existingMap.get(14);
    const loser13 = ex13?.status === "DONE" && ex13?.winnerId
      ? (ex13.winnerId === ex13.participantAId ? ex13.participantBId : ex13.participantAId)
      : null;
    const loser14 = ex14?.status === "DONE" && ex14?.winnerId
      ? (ex14.winnerId === ex14.participantAId ? ex14.participantBId : ex14.participantAId)
      : null;

    const ex15 = existingMap.get(15);
    const p15A = ex15?.participantAId ? partMap.get(ex15.participantAId) : loser13 ? partMap.get(loser13) : null;
    const p15B = ex15?.participantBId ? partMap.get(ex15.participantBId) : loser14 ? partMap.get(loser14) : null;

    const m15: AduanMatchPlan = {
      matchNumber: 15,
      round: "Perebutan Juara 3",
      roundKey: "j3",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Kalah Semifinal 1 (M13)",
      feederB: "Kalah Semifinal 2 (M14)",
      participantA: p15A ? { id: p15A.id, name: p15A.name, kontingen: p15A.kontingen, uniqueId: p15A.uniqueId } : null,
      participantB: p15B ? { id: p15B.id, name: p15B.name, kontingen: p15B.kontingen, uniqueId: p15B.uniqueId } : null,
      scoreA: ex15?.scoreA ?? null,
      scoreB: ex15?.scoreB ?? null,
      winnerId: ex15?.winnerId ?? null,
      status: ex15?.status ?? "PENDING",
    };

    const ex16 = existingMap.get(16);
    const p16A = ex16?.participantAId ? partMap.get(ex16.participantAId) : ex13?.winnerId ? partMap.get(ex13.winnerId) : null;
    const p16B = ex16?.participantBId ? partMap.get(ex16.participantBId) : ex14?.winnerId ? partMap.get(ex14.winnerId) : null;

    const m16: AduanMatchPlan = {
      matchNumber: 16,
      round: "Final Emas (Juara 1 & 2)",
      roundKey: "final",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan + 1,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan + 1} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Pemenang Semifinal 1 (M13)",
      feederB: "Pemenang Semifinal 2 (M14)",
      participantA: p16A ? { id: p16A.id, name: p16A.name, kontingen: p16A.kontingen, uniqueId: p16A.uniqueId } : null,
      participantB: p16B ? { id: p16B.id, name: p16B.name, kontingen: p16B.kontingen, uniqueId: p16B.uniqueId } : null,
      scoreA: ex16?.scoreA ?? null,
      scoreB: ex16?.scoreB ?? null,
      winnerId: ex16?.winnerId ?? null,
      status: ex16?.status ?? "PENDING",
    };

    allMatches.push(m15, m16);

    rounds.push({
      id: "final",
      title: "Final & Perebutan Juara 3",
      shortTitle: "Final & Juara 3",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: finalCfg.gelombang,
      startBantalan: finalCfg.startBantalan,
      endBantalan: finalCfg.startBantalan + 1,
      matches: [m15, m16],
    });
  } else if (baganSize === 8) {
    // 8 Besar implementation
    const r8Pairings = [
      { m: 1, sA: 1, sB: 8 },
      { m: 2, sA: 4, sB: 5 },
      { m: 3, sA: 2, sB: 7 },
      { m: 4, sA: 3, sB: 6 },
    ];
    const r8Cfg = getRoundConfig("r8", [1, 2, 3, 4]);
    const r8Matches: AduanMatchPlan[] = r8Pairings.map((pair, idx) => {
      const buttNum = r8Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const pA = ex?.participantAId ? partMap.get(ex.participantAId) || sourceParticipants[pair.sA - 1] : sourceParticipants[pair.sA - 1] || null;
      const pB = ex?.participantBId ? partMap.get(ex.participantBId) || sourceParticipants[pair.sB - 1] : sourceParticipants[pair.sB - 1] || null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Perempat Final",
        roundKey: "r8",
        gelombang: r8Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r8Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: pair.sA,
        seedB: pair.sB,
        feederA: `Seed #${pair.sA}`,
        feederB: `Seed #${pair.sB}`,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r8",
      title: "Perempat Final (8 Besar)",
      shortTitle: "8 Besar",
      matchesCount: 4,
      buttsCount: 4,
      gelombang: r8Cfg.gelombang,
      startBantalan: r8Cfg.startBantalan,
      endBantalan: r8Cfg.startBantalan + 3,
      matches: r8Matches,
    });

    const r4Pairings = [
      { m: 5, fA: "Pemenang M1", fB: "Pemenang M2", feederM1: 1, feederM2: 2 },
      { m: 6, fA: "Pemenang M3", fB: "Pemenang M4", feederM1: 3, feederM2: 4 },
    ];
    const r4Cfg = getRoundConfig("r4", [5, 6]);
    const r4Matches: AduanMatchPlan[] = r4Pairings.map((pair, idx) => {
      const buttNum = r4Cfg.startBantalan + idx;
      const ex = existingMap.get(pair.m);
      const m1Ex = existingMap.get(pair.feederM1);
      const m2Ex = existingMap.get(pair.feederM2);
      const pA = ex?.participantAId ? partMap.get(ex.participantAId) : m1Ex?.winnerId ? partMap.get(m1Ex.winnerId) : null;
      const pB = ex?.participantBId ? partMap.get(ex.participantBId) : m2Ex?.winnerId ? partMap.get(m2Ex.winnerId) : null;

      const match: AduanMatchPlan = {
        matchNumber: pair.m,
        round: "Semifinal",
        roundKey: "r4",
        gelombang: r4Cfg.gelombang,
        bantalan: buttNum,
        targetFaceA: "A",
        targetFaceB: "B",
        slotLabel: `${r4Cfg.gelombang}-${buttNum} (Target A vs B)`,
        seedA: null,
        seedB: null,
        feederA: pair.fA,
        feederB: pair.fB,
        participantA: pA ? { id: pA.id, name: pA.name, kontingen: pA.kontingen, uniqueId: pA.uniqueId } : null,
        participantB: pB ? { id: pB.id, name: pB.name, kontingen: pB.kontingen, uniqueId: pB.uniqueId } : null,
        scoreA: ex?.scoreA ?? null,
        scoreB: ex?.scoreB ?? null,
        winnerId: ex?.winnerId ?? null,
        status: ex?.status ?? "PENDING",
      };
      allMatches.push(match);
      return match;
    });

    rounds.push({
      id: "r4",
      title: "Semifinal (4 Besar)",
      shortTitle: "Semifinal",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: r4Cfg.gelombang,
      startBantalan: r4Cfg.startBantalan,
      endBantalan: r4Cfg.startBantalan + 1,
      matches: r4Matches,
    });

    const finalCfg = getRoundConfig("final", [7, 8]);
    const ex5 = existingMap.get(5);
    const ex6 = existingMap.get(6);
    const loser5 = ex5?.status === "DONE" && ex5?.winnerId ? (ex5.winnerId === ex5.participantAId ? ex5.participantBId : ex5.participantAId) : null;
    const loser6 = ex6?.status === "DONE" && ex6?.winnerId ? (ex6.winnerId === ex6.participantAId ? ex6.participantBId : ex6.participantAId) : null;

    const ex7 = existingMap.get(7);
    const p7A = ex7?.participantAId ? partMap.get(ex7.participantAId) : loser5 ? partMap.get(loser5) : null;
    const p7B = ex7?.participantBId ? partMap.get(ex7.participantBId) : loser6 ? partMap.get(loser6) : null;

    const m7: AduanMatchPlan = {
      matchNumber: 7,
      round: "Perebutan Juara 3",
      roundKey: "j3",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Kalah Semifinal 1 (M5)",
      feederB: "Kalah Semifinal 2 (M6)",
      participantA: p7A ? { id: p7A.id, name: p7A.name, kontingen: p7A.kontingen, uniqueId: p7A.uniqueId } : null,
      participantB: p7B ? { id: p7B.id, name: p7B.name, kontingen: p7B.kontingen, uniqueId: p7B.uniqueId } : null,
      scoreA: ex7?.scoreA ?? null,
      scoreB: ex7?.scoreB ?? null,
      winnerId: ex7?.winnerId ?? null,
      status: ex7?.status ?? "PENDING",
    };

    const ex8 = existingMap.get(8);
    const p8A = ex8?.participantAId ? partMap.get(ex8.participantAId) : ex5?.winnerId ? partMap.get(ex5.winnerId) : null;
    const p8B = ex8?.participantBId ? partMap.get(ex8.participantBId) : ex6?.winnerId ? partMap.get(ex6.winnerId) : null;

    const m8: AduanMatchPlan = {
      matchNumber: 8,
      round: "Final Emas (Juara 1 & 2)",
      roundKey: "final",
      gelombang: finalCfg.gelombang,
      bantalan: finalCfg.startBantalan + 1,
      targetFaceA: "A",
      targetFaceB: "B",
      slotLabel: `${finalCfg.gelombang}-${finalCfg.startBantalan + 1} (Target A vs B)`,
      seedA: null,
      seedB: null,
      feederA: "Pemenang Semifinal 1 (M5)",
      feederB: "Pemenang Semifinal 2 (M6)",
      participantA: p8A ? { id: p8A.id, name: p8A.name, kontingen: p8A.kontingen, uniqueId: p8A.uniqueId } : null,
      participantB: p8B ? { id: p8B.id, name: p8B.name, kontingen: p8B.kontingen, uniqueId: p8B.uniqueId } : null,
      scoreA: ex8?.scoreA ?? null,
      scoreB: ex8?.scoreB ?? null,
      winnerId: ex8?.winnerId ?? null,
      status: ex8?.status ?? "PENDING",
    };

    allMatches.push(m7, m8);
    rounds.push({
      id: "final",
      title: "Final & Perebutan Juara 3",
      shortTitle: "Final & Juara 3",
      matchesCount: 2,
      buttsCount: 2,
      gelombang: finalCfg.gelombang,
      startBantalan: finalCfg.startBantalan,
      endBantalan: finalCfg.startBantalan + 1,
      matches: [m7, m8],
    });
  }

  const effectiveRoundsConfig: Record<string, { gelombang: number; startBantalan: number }> = {};
  for (const r of rounds) {
    effectiveRoundsConfig[r.id] = {
      gelombang: r.gelombang,
      startBantalan: r.startBantalan,
    };
  }

  const activeButts = Math.max(...rounds.map((r) => r.buttsCount), 0);
  return { rounds, matches: allMatches, activeButts, roundsConfig: effectiveRoundsConfig };
}

async function syncCategoryAduanMatches(
  category: any,
  gelombang: number,
  startBantalan: number,
  quotaAduan: number = 16,
  roundsConfig?: Record<string, { gelombang: number; startBantalan: number }>
) {
  const elimRankings = await db.query.rankings.findMany({
    where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "ELIMINASI")),
    orderBy: [asc(rankings.rank)],
    limit: quotaAduan,
  });

  const kualRankings = await db.query.rankings.findMany({
    where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
    orderBy: [asc(rankings.rank)],
    limit: quotaAduan,
  });

  const elimPCats = await db.query.participantCategories.findMany({
    where: and(
      eq(participantCategories.categoryId, category.id),
      eq(participantCategories.isPassEliminasi, true)
    ),
    orderBy: [
      asc(participantCategories.bantalanElim),
      asc(participantCategories.targetElim),
    ],
    limit: quotaAduan,
  });

  const paidPCats = await db.query.participantCategories.findMany({
    where: and(
      eq(participantCategories.categoryId, category.id),
      eq(participantCategories.paymentStatus, "LUNAS")
    ),
    orderBy: [
      asc(participantCategories.gelombangKual),
      asc(participantCategories.bantalanKual),
      asc(participantCategories.targetKual),
    ],
    limit: quotaAduan,
  });

  const allParts = await db.query.participants.findMany();
  const partMap = new Map(allParts.map((p) => [p.id, p]));

  let sourceParticipants: (typeof allParts[0] | null)[] = [];
  if (elimRankings.length > 0) {
    sourceParticipants = elimRankings.map((r) => partMap.get(r.participantId) || null);
  } else if (kualRankings.length > 0) {
    sourceParticipants = kualRankings.map((r) => partMap.get(r.participantId) || null);
  } else if (elimPCats.length > 0) {
    sourceParticipants = elimPCats.map((pc) => partMap.get(pc.participantId) || null);
  } else {
    sourceParticipants = paidPCats.map((pc) => partMap.get(pc.participantId) || null);
  }

  const existingMatches = await db.query.aduanMatches.findMany({
    where: eq(aduanMatches.categoryId, category.id),
    orderBy: [asc(aduanMatches.matchNumber)],
  });

  const plan = buildAduanRoundsPlan(quotaAduan, gelombang, startBantalan, sourceParticipants, existingMatches, roundsConfig);

  for (const m of plan.matches) {
    const existing = existingMatches.find((em) => em.matchNumber === m.matchNumber);
    const pAId = m.participantA?.id || null;
    const pBId = m.participantB?.id || null;

    if (existing) {
      await db
        .update(aduanMatches)
        .set({
          round: m.round,
          slotLabel: m.slotLabel,
          gelombang: m.gelombang,
          bantalan: m.bantalan,
          targetFaceA: m.targetFaceA,
          targetFaceB: m.targetFaceB,
          ...(pAId && !existing.participantAId ? { participantAId: pAId } : {}),
          ...(pBId && !existing.participantBId ? { participantBId: pBId } : {}),
        })
        .where(eq(aduanMatches.id, existing.id));
    } else {
      await db.insert(aduanMatches).values({
        eventId: category.eventId,
        categoryId: category.id,
        round: m.round,
        matchNumber: m.matchNumber,
        slotLabel: m.slotLabel,
        gelombang: m.gelombang,
        bantalan: m.bantalan,
        targetFaceA: m.targetFaceA,
        targetFaceB: m.targetFaceB,
        participantAId: pAId,
        participantBId: pBId,
        status: "PENDING",
      });
    }
  }

  // Update participantCategories for Round 1 athletes
  const round1 = plan.rounds[0];
  if (round1) {
    for (const m of round1.matches) {
      if (m.participantA?.id) {
        await db
          .update(participantCategories)
          .set({
            isPassAduan: true,
            seedAduan: m.seedA,
            gelombangAduan: m.gelombang,
            bantalanAduan: m.bantalan,
            targetAduan: m.targetFaceA,
            gbtAduanLabel: `${m.gelombang}-${m.bantalan}${m.targetFaceA}`,
          })
          .where(
            and(
              eq(participantCategories.categoryId, category.id),
              eq(participantCategories.participantId, m.participantA.id)
            )
          );
      }

      if (m.participantB?.id) {
        await db
          .update(participantCategories)
          .set({
            isPassAduan: true,
            seedAduan: m.seedB,
            gelombangAduan: m.gelombang,
            bantalanAduan: m.bantalan,
            targetAduan: m.targetFaceB,
            gbtAduanLabel: `${m.gelombang}-${m.bantalan}${m.targetFaceB}`,
          })
          .where(
            and(
              eq(participantCategories.categoryId, category.id),
              eq(participantCategories.participantId, m.participantB.id)
            )
          );
      }
    }
  }

  return plan;
}

// 21F. GET /admin/gbt/aduan/preview/:categoryId - Simulasi Bagan & Bantalan Aduan 1v1
adminRouter.get("/gbt/aduan/preview/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const isU9 =
      category.slug.toLowerCase().includes("u9") ||
      category.name.toLowerCase().includes("u9");

    if (isU9) {
      return c.json({
        success: true,
        isNoAduan: true,
        message: "Kategori U9 langsung selesai di Kualifikasi (tanpa babak Aduan).",
        matches: [],
        rounds: [],
        collisions: { hasAthleteCollision: false, hasButtCollision: false, athleteCollisions: [], buttCollisions: [], canPublish: false },
      });
    }

    const targetRound = c.req.query("targetRound") || "all";
    const qGelombang = c.req.query("gelombang");
    const qStartBantalan = c.req.query("startBantalan");
    const qRoundsConfig = c.req.query("roundsConfig");

    const dbConfig: Record<string, { gelombang: number; startBantalan: number }> =
      (category.aduanRoundsConfig as any) || {};
    let effectiveRoundsConfig: Record<string, { gelombang: number; startBantalan: number }> = { ...dbConfig };

    if (qRoundsConfig) {
      try {
        const parsed = JSON.parse(qRoundsConfig);
        effectiveRoundsConfig = { ...effectiveRoundsConfig, ...parsed };
      } catch {}
    }

    const defaultGelombang = Number(qGelombang ?? category.gelombangAduan ?? 1);
    const defaultStartBantalan = Number(qStartBantalan ?? category.startBantalanAduan ?? 1);

    if (targetRound && targetRound !== "all" && (qGelombang !== undefined || qStartBantalan !== undefined)) {
      effectiveRoundsConfig[targetRound] = {
        gelombang: qGelombang !== undefined ? Number(qGelombang) : (effectiveRoundsConfig[targetRound]?.gelombang ?? defaultGelombang),
        startBantalan: qStartBantalan !== undefined ? Number(qStartBantalan) : (effectiveRoundsConfig[targetRound]?.startBantalan ?? defaultStartBantalan),
      };
    }

    const quotaAduan = [4, 8].includes(Number(category.quotaAduan))
      ? Number(category.quotaAduan)
      : 16;

    // Ambil peserta lolos ke aduan
    const elimRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "ELIMINASI")),
      orderBy: [asc(rankings.rank)],
      limit: quotaAduan,
    });

    const kualRankings = await db.query.rankings.findMany({
      where: and(eq(rankings.categoryId, category.id), eq(rankings.tahap, "KUALIFIKASI")),
      orderBy: [asc(rankings.rank)],
      limit: quotaAduan,
    });

    const elimPCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.isPassEliminasi, true)
      ),
      orderBy: [
        asc(participantCategories.bantalanElim),
        asc(participantCategories.targetElim),
      ],
      limit: quotaAduan,
    });

    const paidPCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.paymentStatus, "LUNAS")
      ),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
      ],
      limit: quotaAduan,
    });

    const allParts = await db.query.participants.findMany();
    const partMap = new Map(allParts.map((p) => [p.id, p]));

    let sourceParticipants: (typeof allParts[0] | null)[] = [];
    if (elimRankings.length > 0) {
      sourceParticipants = elimRankings.map((r) => partMap.get(r.participantId) || null);
    } else if (kualRankings.length > 0) {
      sourceParticipants = kualRankings.map((r) => partMap.get(r.participantId) || null);
    } else if (elimPCats.length > 0) {
      sourceParticipants = elimPCats.map((pc) => partMap.get(pc.participantId) || null);
    } else {
      sourceParticipants = paidPCats.map((pc) => partMap.get(pc.participantId) || null);
    }

    const existingMatches = await db.query.aduanMatches.findMany({
      where: eq(aduanMatches.categoryId, category.id),
      orderBy: [asc(aduanMatches.matchNumber)],
    });

    const plan = buildAduanRoundsPlan(
      quotaAduan,
      defaultGelombang,
      defaultStartBantalan,
      sourceParticipants,
      existingMatches,
      effectiveRoundsConfig
    );

    const selectedRound = targetRound !== "all"
      ? plan.rounds.find((r) => r.id === targetRound) || plan.rounds[0]
      : plan.rounds[0];

    const currentGelombang = selectedRound?.gelombang ?? defaultGelombang;
    const currentMinButt = selectedRound?.startBantalan ?? defaultStartBantalan;
    const currentMaxButt = selectedRound?.endBantalan ?? (defaultStartBantalan + (selectedRound?.buttsCount ?? 8) - 1);
    const currentButtsCount = selectedRound?.buttsCount ?? plan.activeButts;

    // Ambil seluruh kategori lain di event ini untuk denah & collision check
    const otherCategories = await db.query.eventCategories.findMany({
      where: and(
        eq(eventCategories.eventId, category.eventId),
        sql`${eventCategories.id} != ${category.id}`
      ),
    });

    const isExcludedCategory = (cat: any) =>
      Boolean(cat.isOfficial) ||
      cat.slug === "official" ||
      cat.slug === "demo-template" ||
      cat.name?.toLowerCase().includes("official") ||
      cat.name?.toLowerCase().includes("simulasi") ||
      cat.slug?.toLowerCase().includes("u9") ||
      cat.name?.toLowerCase().includes("u9");

    const waveCategories: Array<{
      id: string;
      name: string;
      categoryName: string;
      stage: "ELIMINASI" | "ADUAN" | "KUALIFIKASI";
      slug: string;
      startBantalan: number;
      endBantalan: number;
      buttsCount: number;
      color?: string;
    }> = [];

    for (const oc of otherCategories) {
      if (isExcludedCategory(oc)) continue;

      // 1. Cek babak Eliminasi
      if ((oc.gelombangEliminasi || 1) === currentGelombang) {
        const start = oc.startBantalanEliminasi || 1;
        const count = Math.ceil((oc.kuotaEliminasi || 32) / 2);
        const end = start + count - 1;
        waveCategories.push({
          id: `${oc.id}-elim`,
          name: `${oc.name} (Eliminasi)`,
          categoryName: oc.name,
          stage: "ELIMINASI",
          slug: oc.slug,
          startBantalan: start,
          endBantalan: end,
          buttsCount: count,
          color: oc.slug?.includes("pi") || oc.name.toLowerCase().includes("putri")
            ? "bg-pink-600 text-white border-pink-700"
            : "bg-sky-600 text-white border-sky-700",
        });
      }

      // 2. Cek setiap babak Aduan (r16, r8, r4, final)
      const ocRoundsConfig = (oc.aduanRoundsConfig as Record<string, { gelombang: number; startBantalan: number }>) || {};
      const ocQuota = [4, 8].includes(Number(oc.quotaAduan)) ? Number(oc.quotaAduan) : 16;
      const ocAvailableRounds = ocQuota === 4
        ? [{ id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final & Juara 3", count: 2 }]
        : ocQuota === 8
        ? [{ id: "r8", title: "8 Besar", count: 4 }, { id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final & Juara 3", count: 2 }]
        : [
            { id: "r16", title: "16 Besar", count: 8 },
            { id: "r8", title: "8 Besar", count: 4 },
            { id: "r4", title: "Semifinal", count: 2 },
            { id: "final", title: "Final & Juara 3", count: 2 },
          ];

      for (const r of ocAvailableRounds) {
        const rGelombang = ocRoundsConfig[r.id]?.gelombang ?? (oc.gelombangAduan || 1);
        const rStartBantalan = ocRoundsConfig[r.id]?.startBantalan ?? (oc.startBantalanAduan || 1);

        if (rGelombang === currentGelombang) {
          waveCategories.push({
            id: `${oc.id}-${r.id}`,
            name: `${oc.name} (${r.title})`,
            categoryName: oc.name,
            stage: "ADUAN",
            slug: oc.slug,
            startBantalan: rStartBantalan,
            endBantalan: rStartBantalan + r.count - 1,
            buttsCount: r.count,
            color: "bg-purple-600 text-white border-purple-700",
          });
        }
      }
    }

    // 1. Pengecekan Bentrok Bantalan Fisik
    const buttCollisions: any[] = [];
    for (const wc of waveCategories) {
      if (currentMinButt <= wc.endBantalan && currentMaxButt >= wc.startBantalan && currentButtsCount > 0) {
        const overlapStart = Math.max(currentMinButt, wc.startBantalan);
        const overlapEnd = Math.min(currentMaxButt, wc.endBantalan);
        buttCollisions.push({
          categoryA: `${category.name} (${selectedRound?.title || "Aduan"})`,
          categoryB: wc.name,
          gelombang: currentGelombang,
          overlapRange: `${overlapStart} - ${overlapEnd}`,
          message: `Bantalan ${overlapStart}-${overlapEnd} di Gelombang ${currentGelombang} terpakai ganda oleh "${category.name}" dan "${wc.name}".`,
        });
      }
    }

    // 2. Pengecekan Bentrok Atlet Ganda (Cross-Category Athlete Double Booking) pada Gelombang yang Sama
    const athleteCollisions: any[] = [];
    const currentQualifiedParts: any[] = [];
    const seenPartIds = new Set<string>();

    const matchesToCheck = targetRound !== "all" && selectedRound
      ? selectedRound.matches
      : plan.matches;

    for (const m of matchesToCheck) {
      if (m.participantA && !seenPartIds.has(m.participantA.id)) {
        seenPartIds.add(m.participantA.id);
        currentQualifiedParts.push(m.participantA);
      }
      if (m.participantB && !seenPartIds.has(m.participantB.id)) {
        seenPartIds.add(m.participantB.id);
        currentQualifiedParts.push(m.participantB);
      }
    }

    for (const oc of otherCategories) {
      if (isExcludedCategory(oc)) continue;

      let ocQualifiedPartIds = new Set<string>();
      const ocRoundsConfig = (oc.aduanRoundsConfig as Record<string, { gelombang: number; startBantalan: number }>) || {};
      const ocQuota = [4, 8].includes(Number(oc.quotaAduan)) ? Number(oc.quotaAduan) : 16;
      const ocAvailableRounds = ocQuota === 4
        ? [{ id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final", count: 2 }]
        : ocQuota === 8
        ? [{ id: "r8", title: "8 Besar", count: 4 }, { id: "r4", title: "Semifinal", count: 2 }, { id: "final", title: "Final", count: 2 }]
        : [
            { id: "r16", title: "16 Besar", count: 8 },
            { id: "r8", title: "8 Besar", count: 4 },
            { id: "r4", title: "Semifinal", count: 2 },
            { id: "final", title: "Final", count: 2 },
          ];

      const ocHasAduanInWave = ocAvailableRounds.some((r) => {
        const rG = ocRoundsConfig[r.id]?.gelombang ?? (oc.gelombangAduan || 1);
        return rG === currentGelombang;
      });

      if (ocHasAduanInWave) {
        const ocAduanRankings = await db.query.rankings.findMany({
          where: and(eq(rankings.categoryId, oc.id), eq(rankings.tahap, "ELIMINASI")),
          orderBy: [asc(rankings.rank)],
          limit: oc.quotaAduan || 16,
        });

        if (ocAduanRankings.length > 0) {
          ocQualifiedPartIds = new Set(ocAduanRankings.map((r) => r.participantId));
        } else {
          const ocPCats = await db.query.participantCategories.findMany({
            where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.paymentStatus, "LUNAS")),
            limit: oc.quotaAduan || 16,
          });
          ocQualifiedPartIds = new Set(ocPCats.map((pc) => pc.participantId));
        }
      } else if ((oc.gelombangEliminasi || 1) === currentGelombang) {
        const ocElimRankings = await db.query.rankings.findMany({
          where: and(eq(rankings.categoryId, oc.id), eq(rankings.tahap, "KUALIFIKASI")),
          orderBy: [asc(rankings.rank)],
          limit: oc.kuotaEliminasi || 32,
        });

        if (ocElimRankings.length > 0) {
          ocQualifiedPartIds = new Set(ocElimRankings.map((r) => r.participantId));
        } else {
          const ocPCats = await db.query.participantCategories.findMany({
            where: and(eq(participantCategories.categoryId, oc.id), eq(participantCategories.paymentStatus, "LUNAS")),
            limit: oc.kuotaEliminasi || 32,
          });
          ocQualifiedPartIds = new Set(ocPCats.map((pc) => pc.participantId));
        }
      }

      for (const p of currentQualifiedParts) {
        if (ocQualifiedPartIds.has(p.id)) {
          athleteCollisions.push({
            participantId: p.id,
            name: p.name,
            athleteName: p.name,
            uniqueId: p.uniqueId,
            kontingen: p.kontingen,
            categoryA: category.name,
            categoryB: oc.name,
            otherCategoryName: oc.name,
            gelombang: currentGelombang,
            reason: `Bentrok dengan kategori ${oc.name}`,
            message: `Atlet "${p.name}" (${p.kontingen}) bertanding di "${category.name}" dan "${oc.name}" pada Gelombang ${currentGelombang}. Atlet tidak dapat bertanding di dua bantalan serentak!`,
          });
        }
      }
    }

    const hasAthleteCollision = athleteCollisions.length > 0;
    const hasButtCollision = buttCollisions.length > 0;
    const canPublish = !hasAthleteCollision && !hasButtCollision && plan.matches.length > 0;

    return c.json({
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        quotaAduan,
        gelombangAduan: defaultGelombang,
        startBantalanAduan: defaultStartBantalan,
        aduanRoundsConfig: plan.roundsConfig,
        isAduanLocked: category.isAduanLocked,
      },
      roundsConfig: plan.roundsConfig,
      quotaAduan,
      targetRound,
      rounds: plan.rounds,
      matches: plan.matches,
      minButt: currentMinButt,
      maxButt: currentMaxButt,
      activeButts: currentButtsCount,
      waveCategories,
      collisions: {
        hasAthleteCollision,
        hasButtCollision,
        athleteCollisions,
        buttCollisions,
        canPublish,
      },
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21F2. POST /admin/gbt/aduan/draft - Simpan Konfigurasi Draft Aduan (Tanpa Rilis / Tetap Draft)
adminRouter.post("/gbt/aduan/draft", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, targetRound, gelombang, startBantalan, roundsConfig } = body;

    if (!categoryId) {
      return c.json({ success: false, message: "Parameter categoryId dibutuhkan" }, 400);
    }

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const quotaAduan = [4, 8].includes(Number(category.quotaAduan))
      ? Number(category.quotaAduan)
      : 16;

    let currentConfig: Record<string, { gelombang: number; startBantalan: number }> =
      (category.aduanRoundsConfig as any) || {};

    if (roundsConfig && typeof roundsConfig === "object") {
      currentConfig = { ...currentConfig, ...roundsConfig };
    }

    if (targetRound && targetRound !== "all" && gelombang !== undefined && startBantalan !== undefined) {
      currentConfig[targetRound] = {
        gelombang: Number(gelombang),
        startBantalan: Number(startBantalan),
      };
    } else if (gelombang !== undefined && startBantalan !== undefined && (!roundsConfig || Object.keys(roundsConfig).length === 0)) {
      const roundIds = quotaAduan === 8 ? ["r8", "r4", "final"] : ["r16", "r8", "r4", "final"];
      for (const rid of roundIds) {
        if (!currentConfig[rid]) {
          currentConfig[rid] = { gelombang: Number(gelombang), startBantalan: Number(startBantalan) };
        }
      }
    }

    const defaultG = currentConfig["r16"]?.gelombang ?? currentConfig["r8"]?.gelombang ?? Number(gelombang ?? category.gelombangAduan ?? 1);
    const defaultSB = currentConfig["r16"]?.startBantalan ?? currentConfig["r8"]?.startBantalan ?? Number(startBantalan ?? category.startBantalanAduan ?? 1);

    await db
      .update(eventCategories)
      .set({
        gelombangAduan: defaultG,
        startBantalanAduan: defaultSB,
        aduanRoundsConfig: currentConfig,
        quotaAduan,
      })
      .where(eq(eventCategories.id, category.id));

    // Sinkronkan seluruh bagan matches ke database
    await syncCategoryAduanMatches(category, defaultG, defaultSB, quotaAduan, currentConfig);

    return c.json({
      success: true,
      message: targetRound && targetRound !== "all"
        ? `Draft alokasi Babak ${targetRound.toUpperCase()} untuk "${category.name}" berhasil disimpan! (Status: DRAFT)`
        : `Draft alokasi Aduan untuk "${category.name}" berhasil disimpan! (Status: DRAFT)`,
      roundsConfig: currentConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21G. POST /admin/gbt/aduan/publish - Rilis Resmi Bagan Aduan (Buka Gembok)
adminRouter.post("/gbt/aduan/publish", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId, targetRound, gelombang, startBantalan, roundsConfig } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    const quotaAduan = [4, 8].includes(Number(category.quotaAduan))
      ? Number(category.quotaAduan)
      : 16;

    let currentConfig: Record<string, { gelombang: number; startBantalan: number }> =
      (category.aduanRoundsConfig as any) || {};

    if (roundsConfig && typeof roundsConfig === "object") {
      currentConfig = { ...currentConfig, ...roundsConfig };
    }

    if (targetRound && targetRound !== "all" && gelombang !== undefined && startBantalan !== undefined) {
      currentConfig[targetRound] = {
        gelombang: Number(gelombang),
        startBantalan: Number(startBantalan),
      };
    }

    const defaultG = currentConfig["r16"]?.gelombang ?? currentConfig["r8"]?.gelombang ?? Number(gelombang ?? category.gelombangAduan ?? 1);
    const defaultSB = currentConfig["r16"]?.startBantalan ?? currentConfig["r8"]?.startBantalan ?? Number(startBantalan ?? category.startBantalanAduan ?? 1);

    await db
      .update(eventCategories)
      .set({
        gelombangAduan: defaultG,
        startBantalanAduan: defaultSB,
        aduanRoundsConfig: currentConfig,
        quotaAduan,
        isAduanLocked: false, // BUKA GEMBOK
        showAduan: true,
      })
      .where(eq(eventCategories.id, category.id));

    // Sinkronkan seluruh bagan matches ke database
    await syncCategoryAduanMatches(category, defaultG, defaultSB, quotaAduan, currentConfig);

    return c.json({
      success: true,
      message: `Bagan Aduan kategori "${category.name}" berhasil dibuka dan dirilis resmi!`,
      roundsConfig: currentConfig,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21H. POST /admin/gbt/aduan/lock - Kunci Kembali Bagan Aduan (Status: DRAFT)
adminRouter.post("/gbt/aduan/lock", async (c) => {
  try {
    const body = await c.req.json();
    const { categoryId } = body;

    const category = await db.query.eventCategories.findFirst({
      where: isUUID(categoryId)
        ? eq(eventCategories.id, categoryId)
        : eq(eventCategories.slug, categoryId),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

    await db
      .update(eventCategories)
      .set({
        isAduanLocked: true,
        showAduan: false,
      })
      .where(eq(eventCategories.id, category.id));

    return c.json({
      success: true,
      message: `Bagan Aduan kategori "${category.name}" berhasil dikunci kembali (Status: DRAFT).`,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// 21I. GET /admin/gbt/preset/target-pdf - Template Denah Standar Lapangan Target.pdf (42 Bantalan)
adminRouter.get("/gbt/preset/target-pdf", async (c) => {
  const presets = [
    {
      stage: "ELIMINASI",
      gelombang: 1,
      name: "Gelombang 1 (U12 10m Ring 5)",
      distance: "10 Meter",
      targetFaceRing: "Ring 5",
      rambahan: 2,
      categories: [
        { slug: "u12-pa", name: "U12 Putra", startBantalan: 1, endBantalan: 16, quota: 32, buttsCount: 16 },
        { slug: "u12-pi", name: "U12 Putri", startBantalan: 27, endBantalan: 42, quota: 32, buttsCount: 16 },
      ],
      gaps: [
        { start: 17, end: 26, count: 10, label: "GAP Buffer Pengaman Tengah (10 Bantalan)" },
      ],
    },
    {
      stage: "ELIMINASI",
      gelombang: 2,
      name: "Gelombang 2 (U15 15m Ring 6)",
      distance: "15 Meter",
      targetFaceRing: "Ring 6",
      rambahan: 2,
      categories: [
        { slug: "u15-pa", name: "U15 Putra", startBantalan: 1, endBantalan: 16, quota: 32, buttsCount: 16 },
        { slug: "u15-pi", name: "U15 Putri", startBantalan: 27, endBantalan: 42, quota: 32, buttsCount: 16 },
      ],
      gaps: [
        { start: 17, end: 26, count: 10, label: "GAP Buffer Pengaman Tengah (10 Bantalan)" },
      ],
    },
    {
      stage: "ELIMINASI",
      gelombang: 3,
      name: "Gelombang 3 (Dewasa 30m Ring 6)",
      distance: "30 Meter",
      targetFaceRing: "Ring 6",
      rambahan: 2,
      categories: [
        { slug: "dewasa-pa", name: "Dewasa Putra", startBantalan: 1, endBantalan: 16, quota: 32, buttsCount: 16 },
        { slug: "dewasa-pi", name: "Dewasa Putri", startBantalan: 27, endBantalan: 42, quota: 32, buttsCount: 16 },
      ],
      gaps: [
        { start: 17, end: 26, count: 10, label: "GAP Buffer Pengaman Tengah (10 Bantalan)" },
      ],
    },
  ];

  return c.json({ success: true, presets });
});

// ==========================================
// 23. WHATSAPP BROADCAST CONTROLLER (Stage Lock & G-BT)
// ==========================================

// GET /admin/broadcast/config - Ambil konfigurasi WhatsApp Target & URL Basis
adminRouter.get("/broadcast/config", async (c) => {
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
adminRouter.patch("/broadcast/config", async (c) => {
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
adminRouter.post("/broadcast/stage-event", async (c) => {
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



