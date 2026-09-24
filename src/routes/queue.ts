import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
import {
  events,
  eventCategories,
  participants,
  scoreQueue,
  panitiaUsers,
  activityLogs,
} from "../db/schema";
import { saveBase64File, saveBinaryFile } from "../lib/storage";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { verifyAccessToken } from "../lib/jwt";
import bcrypt from "bcryptjs";
import { eq, and, desc, asc } from "drizzle-orm";
import { getActiveEvent, getActiveEventSlug, isUUID } from "./admin/_helpers";

export const queueRouter = new Hono();

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";

// Schema Upload Runner
const uploadSchema = z.object({
  pin: z.string().optional(),
  eventSlug: z.string().optional(),
  eventId: z.string().optional(),
  runnerName: z.string().default("Runner"),
  runnerRole: z.string().optional(), // 'runner_admin' | 'runner'
  targetRambahan: z.union([z.coerce.number(), z.string()]).optional(), // Rambahan khusus yang dikoreksi admin atau 'ALL'
  idPeserta: z.string().min(1, "ID Peserta wajib diisi"),
  namaPeserta: z.string().default("Peserta"),
  kategori: z.string().min(1, "Kategori wajib diisi"),
  tahapan: z.string().min(1, "Tahapan wajib diisi"),
  arrowCount: z.coerce.number().default(6),
  ssId: z.string().optional(),
  fileBase64: z.string().optional(),
  mimeType: z.string().default("image/jpeg"),
  fileName: z.string().default("scorecard.jpg"),
});

// Helper Verifikasi Akses Runner (Bisa via Bearer JWT atau via PIN langsung)
async function verifyRunnerAccess(c: any, pin?: string): Promise<{ authorized: boolean; runnerName: string; isRunnerAdmin: boolean }> {
  // 1. Cek Bearer Token
  const authHeader = c.req.header("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    const user = verifyAccessToken(token);
    if (user && (user.role === "runner" || user.role === "master" || user.role === "admin" || user.role === "runner_admin")) {
      const isRunnerAdmin = user.role === "runner_admin" || user.role === "admin" || user.role === "master";
      return { authorized: true, runnerName: user.name, isRunnerAdmin };
    }
  }

  // 2. Cek PIN
  if (!pin) return { authorized: false, runnerName: "", isRunnerAdmin: false };

  const MASTER_PIN = process.env.MASTER_PIN || "082026";
  if (pin === MASTER_PIN) {
    return { authorized: true, runnerName: "Runner Admin (Koreksi)", isRunnerAdmin: true };
  }
  if (pin === process.env.PIN_RUNNER) {
    return { authorized: true, runnerName: "Petugas Runner", isRunnerAdmin: false };
  }

  // Cari di database panitia
  const panitiaList = await db.query.panitiaUsers.findMany({
    where: and(eq(panitiaUsers.status, "active")),
  });

  for (const p of panitiaList) {
    if (p.role === "runner" || p.role === "runner_admin" || p.role === "master" || p.role === "admin") {
      const isMatch = await bcrypt.compare(pin, p.pinHash);
      if (isMatch) {
        const isRunnerAdmin = p.role === "runner_admin" || p.role === "admin" || p.role === "master";
        return { authorized: true, runnerName: p.name, isRunnerAdmin };
      }
    }
  }

  return { authorized: false, runnerName: "", isRunnerAdmin: false };
}

// 1. POST /queue/upload (Runner Upload Scorecard - Mendukung Multipart Binary & JSON Base64)
queueRouter.post("/upload", async (c) => {
  try {
    const contentType = c.req.header("content-type") || "";
    let data: any = {};
    let binaryBuffer: ArrayBuffer | null = null;

    if (contentType.includes("multipart/form-data")) {
      const formData = await c.req.formData();
      data.pin = formData.get("pin")?.toString();
      data.runnerName = formData.get("runnerName")?.toString() || "Runner";
      data.runnerRole = formData.get("runnerRole")?.toString();
      data.targetRambahan = formData.get("targetRambahan") ? Number(formData.get("targetRambahan")) : undefined;
      data.idPeserta = formData.get("idPeserta")?.toString() || "";
      data.namaPeserta = formData.get("namaPeserta")?.toString() || "Peserta";
      data.kategori = formData.get("kategori")?.toString() || "";
      data.tahapan = formData.get("tahapan")?.toString() || "";
      data.arrowCount = formData.get("arrowCount") ? Number(formData.get("arrowCount")) : 6;
      data.fileName = formData.get("fileName")?.toString() || "scorecard.jpg";
      data.mimeType = formData.get("mimeType")?.toString() || "image/jpeg";

      const fileField = formData.get("file");
      if (fileField && typeof fileField === "object" && "arrayBuffer" in fileField) {
        binaryBuffer = await (fileField as File).arrayBuffer();
        if ((fileField as File).type) data.mimeType = (fileField as File).type;
        if ((fileField as File).name) data.fileName = (fileField as File).name;
      }
    } else {
      const body = await c.req.json().catch(() => ({}));
      const parseResult = uploadSchema.safeParse(body);

      if (!parseResult.success) {
        return c.json(
          { success: false, message: "Validasi gagal", errors: parseResult.error.format() },
          400
        );
      }
      data = parseResult.data;
    }

    if (!data.idPeserta || !data.kategori || !data.tahapan || (!data.fileBase64 && !binaryBuffer)) {
      return c.json({ success: false, message: "Parameter tidak lengkap (ID Peserta, Kategori, Tahapan, dan Foto wajib diisi)" }, 400);
    }

    // Verifikasi Hak Akses
    const authCheck = await verifyRunnerAccess(c, data.pin);
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak: PIN Runner tidak valid" }, 401);
    }
    let finalRunnerName = data.runnerName || authCheck.runnerName || "Runner";
    if (authCheck.isRunnerAdmin && !finalRunnerName.toLowerCase().includes("admin") && !finalRunnerName.toLowerCase().includes("koreksi")) {
      finalRunnerName = `${finalRunnerName} (Admin Runner)`;
    }

    // Cari Event secara dinamis (Multi-Event Aware)
    const eventParam = data.eventSlug || data.eventId || c.req.query("event") || c.req.query("eventSlug");
    let event: any = null;
    if (eventParam) {
      const isEvUuid = isUUID(eventParam);
      event = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }
    if (!event) {
      event = await getActiveEvent();
    }
    if (!event) {
      return c.json({ success: false, message: "Event aktif tidak ditemukan" }, 500);
    }

    // Normalisasi kategori
    const katSlug = data.kategori.toLowerCase().trim();
    let category = await db.query.eventCategories.findFirst({
      where: and(eq(eventCategories.eventId, event.id), eq(eventCategories.slug, katSlug)),
    });
    if (!category) {
      category = await db.query.eventCategories.findFirst({
        where: and(eq(eventCategories.eventId, event.id), eq(eventCategories.name, data.kategori)),
      });
    }

    // Cari Peserta berdasarkan uniqueId (ID Peserta) khusus di event ini
    let participant = await db.query.participants.findFirst({
      where: and(eq(participants.uniqueId, data.idPeserta), eq(participants.eventId, event.id)),
    });

    // Jika peserta belum ada (peserta baru/dadakan), buat placeholder agar tidak gagal
    if (!participant) {
      const [newParticipant] = await db
        .insert(participants)
        .values({
          uniqueId: data.idPeserta,
          eventId: event.id,
          orderId: "MANUAL",
          name: data.namaPeserta,
        })
        .returning();
      participant = newParticipant;
    }

    // Simpan Foto ke Disk Lokal VPS (Mendukung Binary Stream maupun Base64)
    const safeFileName = `${data.idPeserta}_${data.tahapan.replace(/[^a-zA-Z0-9]/g, "_")}`;
    const savedFile = binaryBuffer
      ? await saveBinaryFile("scorecards", safeFileName, binaryBuffer, data.mimeType)
      : await saveBase64File("scorecards", safeFileName, data.fileBase64!, data.mimeType);

    // Simpan ke Tabel score_queue di PostgreSQL
    const [queueItem] = await db
      .insert(scoreQueue)
      .values({
        eventId: event.id,
        participantId: participant.id,
        participantName: data.namaPeserta,
        categoryId: category ? category.id : event.id, // Fallback jika kategori belum terdaftar
        tahapan: data.tahapan,
        arrowCount: data.arrowCount,
        localPhotoPath: savedFile.relativeUrl,
        fileName: savedFile.filePath,
        runnerName: finalRunnerName,
        status: "PENDING",
      })
      .returning();

    // Antrekan Sinkronisasi Dual-Write ke Google Sheets di Background
    // BYPASS: Jangan sinkronkan ke Master Spreadsheet live jika kategori simulasi/demo lokal
    if (category?.slug !== "demo-template") {
      enqueueGasSync("runner-upload", {
        action: "runner-upload",
        isMaster: true,
        spreadsheetId: MASTER_SPREADSHEET_ID,
        runnerName: finalRunnerName,
        idPeserta: data.idPeserta,
        namaPeserta: data.namaPeserta,
        kategori: data.kategori,
        tahapan: data.tahapan,
        arrowCount: data.arrowCount,
        ssId: data.ssId || (category ? category.spreadsheetId : ""),
        fileBase64: data.fileBase64,
        mimeType: data.mimeType,
        fileName: data.fileName,
      }).catch((err) => console.warn("⚠️ [Queue] Enqueue GAS error:", err));
    } else {
      console.log(`🔒 [Queue Sandbox] Upload scorecard untuk ${data.idPeserta} (${category.name}) disimpan lokal, GAS sync di-bypass.`);
    }

    // Beritahu Socket Server untuk pre-warm & refresh cache realtime
    const socketUrl = process.env.SOCKET_URL || "https://socket.sangsakala.com";
    fetch(`${socketUrl}/clear-cache`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-socket-secret": process.env.SOCKET_SECRET || "SANGSAKALA_SECRET",
      },
      body: JSON.stringify({ kategori: data.kategori }),
    }).catch(() => {});

    // Audit Log Upload Runner
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
    await db.insert(activityLogs).values({
      action: "runner_upload",
      userName: finalRunnerName,
      ipAddress,
      detail: {
        idPeserta: data.idPeserta,
        namaPeserta: data.namaPeserta,
        kategori: data.kategori,
        tahapan: data.tahapan,
        targetRambahan: data.targetRambahan,
        runnerRole: authCheck.isRunnerAdmin ? "runner_admin" : (data.runnerRole || "runner"),
        arrowCount: data.arrowCount,
        photoUrl: savedFile.relativeUrl,
      },
    });

    // Berikan Respon Sukses Instan ke Runner (< 50ms)
    return c.json({
      success: true,
      message: "Scorecard berhasil diunggah ke antrean",
      id: queueItem.id,
      photoUrl: savedFile.relativeUrl,
    });
  } catch (error: any) {
    console.error("❌ [Queue Upload Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// 2. GET /queue (Data-Entry Mengambil Antrean)
queueRouter.get("/", async (c) => {
  try {
    const statusParam = c.req.query("status") || "PENDING";
    const kategoriParam = c.req.query("kategori");
    const eventParam = c.req.query("event") || c.req.query("eventSlug");

    let targetEvent: any = null;
    if (eventParam && eventParam !== "ALL") {
      const isEvUuid = isUUID(eventParam);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }
    if (!targetEvent && eventParam !== "ALL") {
      targetEvent = await getActiveEvent();
    }

    const conditions: any[] = [];
    if (statusParam !== "ALL") {
      conditions.push(eq(scoreQueue.status, statusParam));
    }
    if (targetEvent) {
      conditions.push(eq(scoreQueue.eventId, targetEvent.id));
    }
    if (kategoriParam) {
      const isKatUuid = isUUID(kategoriParam);
      let cat = null;
      if (isKatUuid) {
        cat = await db.query.eventCategories.findFirst({ where: eq(eventCategories.id, kategoriParam) });
      } else if (targetEvent) {
        cat = await db.query.eventCategories.findFirst({
          where: and(eq(eventCategories.slug, kategoriParam.toLowerCase().trim()), eq(eventCategories.eventId, targetEvent.id)),
        });
      }
      if (cat) {
        conditions.push(eq(scoreQueue.categoryId, cat.id));
      }
    }

    const items = await db.query.scoreQueue.findMany({
      where: conditions.length > 0 ? and(...conditions) : undefined,
      orderBy: [asc(scoreQueue.createdAt)], // FIFO: yang masuk duluan diproses duluan
    });

    // Ambil info kategori & peserta HANYA untuk event ini agar akurat & hemat memori
    const catConditions = targetEvent ? eq(eventCategories.eventId, targetEvent.id) : undefined;
    const allCategories = await db.query.eventCategories.findMany({
      where: catConditions,
    });
    const catMap = new Map<string, typeof allCategories[0]>();
    for (const cat of allCategories) {
      catMap.set(cat.id, cat);
    }

    const partConditions = targetEvent ? eq(participants.eventId, targetEvent.id) : undefined;
    const allParticipants = await db.query.participants.findMany({
      where: partConditions,
    });
    const pMap = new Map<string, typeof allParticipants[0]>();
    for (const p of allParticipants) {
      pMap.set(p.id, p);
    }

    const apiBaseUrl = process.env.API_BASE_URL || "http://localhost:4000";

    const formattedItems = items.map((item, index) => {
      const cat = catMap.get(item.categoryId);
      const part = pMap.get(item.participantId);
      const uniqueId = part ? part.uniqueId : item.participantName;

      const photoFullUrl = item.localPhotoPath
        ? (item.localPhotoPath.startsWith("http")
            ? item.localPhotoPath
            : (item.localPhotoPath.startsWith("/") ? item.localPhotoPath : `/${item.localPhotoPath}`))
        : (item.photoUrl || "");

      const isRunnerAdmin = (item.runnerName || "").toLowerCase().includes("admin") || (item.runnerName || "").toLowerCase().includes("koreksi");

      let itemTargetRambahan: number | "ALL" | null = null;
      const lowerTahapan = (item.tahapan || "").toLowerCase();
      if (lowerTahapan.includes("cek semua") || lowerTahapan.includes("periksa semua") || lowerTahapan.includes("all")) {
        itemTargetRambahan = "ALL";
      } else if (isRunnerAdmin) {
        const match = lowerTahapan.match(/rambahan\s*(\d+)/i) || lowerTahapan.match(/r(\d+)/i);
        if (match) itemTargetRambahan = parseInt(match[1], 10);
      }

      return {
        id: item.id,
        queueId: item.id,
        rowIndex: index + 2,

        // 1. Format Kompatibilitas Penuh untuk UI Data-Entry Score-Viewer
        "ID Peserta": uniqueId,
        "Nama Peserta": item.participantName,
        "Kategori": cat ? cat.slug : "unknown",
        "Tahapan": item.tahapan,
        "Arrow": String(item.arrowCount || 6),
        "URL Foto": photoFullUrl,
        "Runner": item.runnerName,
        "Data-Entry": item.dataEntryName || "-",
        "Status": item.status,
        "Timestamp": new Date(item.createdAt).toLocaleTimeString("id-ID", {
          hour: "2-digit",
          minute: "2-digit",
        }),
        "Total Rambahan": item.totalRambahan || 0,
        "IsRunnerAdmin": isRunnerAdmin,
        "RunnerRole": isRunnerAdmin ? "runner_admin" : "runner",
        "TargetRambahan": itemTargetRambahan,
        targetRambahan: itemTargetRambahan,

        // 2. Format Modern camelCase
        participantId: item.participantId,
        uniqueId,
        participantName: item.participantName,
        kategoriSlug: cat ? cat.slug : "unknown",
        kategoriNama: cat ? cat.name : "Kategori",
        tahapan: item.tahapan,
        arrowCount: item.arrowCount,
        photoUrl: photoFullUrl,
        runnerName: item.runnerName,
        isRunnerAdmin,
        runnerRole: isRunnerAdmin ? "runner_admin" : "runner",
        dataEntryName: item.dataEntryName,
        status: item.status,
        scores: item.scores,
        gasSynced: item.gasSynced,
        createdAt: item.createdAt,
      };
    });

    return c.json({
      success: true,
      count: formattedItems.length,
      data: formattedItems, // Kompatibel dengan data-entry res.data
      queue: formattedItems,
    });
  } catch (error: any) {
    console.error("❌ [Queue Fetch Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// 3. GET /queue/:id (Detail Item Antrean)
queueRouter.get("/:id", async (c) => {
  const id = c.req.param("id");
  const item = await db.query.scoreQueue.findFirst({
    where: eq(scoreQueue.id, id),
  });

  if (!item) {
    return c.json({ success: false, message: "Item antrean tidak ditemukan" }, 404);
  }

  return c.json({ success: true, item });
});
