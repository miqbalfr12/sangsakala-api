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
} from "../db/schema";
import { autoPackCategoryGBT } from "../lib/gbt";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { verifyPanitiaAccess } from "../lib/auth-helper";
import { eq, and, desc, asc, sql, ilike, or } from "drizzle-orm";
import Papa from "papaparse";
import bcrypt from "bcryptjs";

export const adminRouter = new Hono();

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";
const EVENT_SLUG = "indonesia-horsebow-competition-2026";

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

    const categories = await db.query.eventCategories.findMany({
      orderBy: [asc(eventCategories.name)],
    });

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
      orderBy: [asc(participants.name)],
    });

    const allPCats = await db.query.participantCategories.findMany();
    const pCatMap = new Map<string, typeof allPCats>();
    for (const pc of allPCats) {
      const list = pCatMap.get(pc.participantId) || [];
      list.push(pc);
      pCatMap.set(pc.participantId, list);
    }

    let filtered = allParts.map((p) => {
      const pCats = pCatMap.get(p.id) || [];
      const primary = pCats[0];
      const catsInfo = pCats.map((pc) => ({
        pCatId: pc.id,
        categoryId: pc.categoryId,
        categoryName: catMap.get(pc.categoryId)?.name || "-",
        categorySlug: catMap.get(pc.categoryId)?.slug || "-",
        paymentStatus: pc.paymentStatus,
        paymentSeq: pc.paymentSeq,
        hadir: pc.hadir,
        gbtLabel: pc.gbtKualLabel || "-",
        gelombang: pc.gelombangKual,
        bantalan: pc.bantalanKual,
        target: pc.targetKual,
        isManual: pc.isGbtKualManual,
      }));

      return {
        id: p.id,
        uniqueId: p.uniqueId,
        name: p.name,
        orderId: p.orderId,
        kontingen: p.kontingen || "-",
        sekolah: p.asalSekolah || "-",
        whatsapp: p.whatsapp || "-",
        email: p.email || "-",
        gender: p.gender || "-",
        primaryStatus: primary?.paymentStatus || "PENDING",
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
          p.orderId.toLowerCase().includes(q)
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
// 3. PATCH /admin/participants/:id
// Inline Edit Biodata Peserta & Audit Trail
// ==========================================
adminRouter.patch("/participants/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { name, kontingen, whatsapp, asalSekolah } = body;

    const existing = await db.query.participants.findFirst({
      where: eq(participants.id, id),
    });

    if (!existing) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    await db
      .update(participants)
      .set({
        name: name !== undefined ? name : existing.name,
        kontingen: kontingen !== undefined ? kontingen : existing.kontingen,
        whatsapp: whatsapp !== undefined ? whatsapp : existing.whatsapp,
        asalSekolah: asalSekolah !== undefined ? asalSekolah : existing.asalSekolah,
      })
      .where(eq(participants.id, id));

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "edit_participant",
      userName: "Admin",
      detail: {
        participantId: id,
        uniqueId: existing.uniqueId,
        before: { name: existing.name, kontingen: existing.kontingen },
        after: { name, kontingen },
      },
    });

    return c.json({ success: true, message: "Data peserta berhasil diperbarui" });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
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
      where: or(eq(eventCategories.id, categoryId), eq(eventCategories.slug, categoryId)),
    });

    if (!category) {
      return c.json({ success: false, message: "Kategori tidak ditemukan" }, 404);
    }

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
        gelombang: pc.gelombangKual || 1,
        bantalan: pc.bantalanKual || 1,
        target: pc.targetKual || "A",
        label: pc.gbtKualLabel || "1-1A",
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

    return c.json({
      success: true,
      message: `Sinkronisasi selesai. ${count} panitia terverifikasi dan aktif.`,
      count,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});
