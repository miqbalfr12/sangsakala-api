import { Hono } from "hono";
import CryptoJS from "crypto-js";
import { db } from "../db";
import {
  participants,
  participantCategories,
  eventCategories,
  activityLogs,
} from "../db/schema";
import { saveBase64File } from "../lib/storage";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { verifyPanitiaAccess } from "../lib/auth-helper";
import { eq } from "drizzle-orm";

export const absenRouter = new Hono();

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";
const QR_SECRET = process.env.QR_SECRET || "sangsakala-secure-qr-2026";

// ==========================================
// 1. POST /absen/decode-qr
// Dekripsi payload QR Code E-Tiket (AES) & Fetch Detail Atlet
// ==========================================
absenRouter.post("/decode-qr", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { encryptedData, pin } = body;

    // Verifikasi PIN/Token role absen
    const authCheck = await verifyPanitiaAccess(c, "absen", pin);
    if (!authCheck.authorized) {
      return c.json({ success: false, message: "Akses ditolak. PIN Panitia tidak valid" }, 401);
    }

    if (!encryptedData) {
      return c.json({ success: false, message: "Data QR tidak valid" }, 400);
    }

    // Dekripsi AES (dengan fallback ke Plain Text / ID langsung)
    let payload: any = null;
    try {
      const bytes = CryptoJS.AES.decrypt(encryptedData, QR_SECRET);
      const decryptedString = bytes.toString(CryptoJS.enc.Utf8);
      if (decryptedString) {
        payload = JSON.parse(decryptedString);
      }
    } catch (e) {}

    if (!payload) {
      try {
        const parsed = JSON.parse(encryptedData);
        if (parsed && (parsed.id || parsed.ID)) {
          payload = { id: parsed.id || parsed.ID, ...parsed };
        }
      } catch (e) {}
    }

    if (!payload && typeof encryptedData === "string" && encryptedData.trim().length > 0) {
      const cleanId = encryptedData.trim();
      if (cleanId.startsWith("P-") || cleanId.startsWith("ORD-") || cleanId.length >= 3) {
        payload = { id: cleanId };
      }
    }

    if (!payload || !payload.id) {
      return c.json({ success: false, message: "QR Code tidak valid atau dari event lain." }, 400);
    }

    // Ambil detail data atlet dari database
    const participant = await db.query.participants.findFirst({
      where: eq(participants.uniqueId, payload.id),
    });

    if (!participant) {
      return c.json({
        success: true,
        payload,
        message: "ID Peserta terdekripsi, namun biodata belum ada di database lokal.",
      });
    }

    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.participantId, participant.id),
    });

    const allCats = await db.query.eventCategories.findMany();
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const categoriesInfo = pCats.map((pc) => {
      const cat = catMap.get(pc.categoryId);
      return {
        kategoriName: cat?.name || "Kategori",
        kategoriSlug: cat?.slug || "",
        statusBayar: pc.paymentStatus,
        hadir: pc.hadir,
        fotoAbsenUrl: pc.fotoAbsenUrl,
        gbtLabel: pc.gbtKualLabel,
        gelombang: pc.gelombangKual,
        bantalan: pc.bantalanKual,
        target: pc.targetKual,
      };
    });

    return c.json({
      success: true,
      payload,
      participant: {
        id: participant.uniqueId,
        nama: participant.name,
        kontingen: participant.kontingen,
        sekolah: participant.asalSekolah,
        categories: categoriesInfo,
      },
    });
  } catch (error: any) {
    console.error("❌ [Decode QR Error]:", error);
    return c.json({ success: false, message: "Gagal memproses QR Code" }, 500);
  }
});

// ==========================================
// 2. POST /absen
// Mencatat kehadiran atlet + simpan foto selfie/bukti
// ==========================================
absenRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { idPeserta, fileBase64, mimeType, fileName, pin } = body;

    if (!idPeserta) {
      return c.json({ success: false, message: "ID Peserta tidak valid" }, 400);
    }

    // Cari peserta
    const participant = await db.query.participants.findFirst({
      where: eq(participants.uniqueId, idPeserta),
    });

    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan" }, 404);
    }

    let photoUrl = "";
    let fullPhotoUrl = "";
    if (fileBase64) {
      const saved = await saveBase64File(
        "absen",
        fileName || `${idPeserta}_absen.jpg`,
        fileBase64,
        mimeType || "image/jpeg"
      );
      photoUrl = saved.relativeUrl;
      fullPhotoUrl = `https://api.sangsakala.com${saved.relativeUrl}`;
    }

    // Update kehadiran di database PostgreSQL
    await db
      .update(participantCategories)
      .set({
        hadir: true,
        fotoAbsenUrl: photoUrl || undefined,
      })
      .where(eq(participantCategories.participantId, participant.id));

    // Update profil foto atlet/peserta di tabel participants agar tampil di Dashboard Peserta
    if (fullPhotoUrl) {
      await db
        .update(participants)
        .set({
          fotoUrl: fullPhotoUrl,
        })
        .where(eq(participants.id, participant.id));
    }

    // Cek apakah peserta ini hanya terdaftar dalam kategori simulasi (demo-template)
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.participantId, participant.id),
    });
    const allCats = await db.query.eventCategories.findMany();
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) catMap.set(cat.id, cat);
    const isOnlyDemo = pCats.length > 0 && pCats.every((pc) => catMap.get(pc.categoryId)?.slug === "demo-template");

    // Enqueue dual-write sync ke GAS di latar belakang jika bukan hanya simulasi lokal
    if (!isOnlyDemo) {
      enqueueGasSync("absen", {
        action: "absen",
        spreadsheetId: MASTER_SPREADSHEET_ID,
        isMaster: true,
        idPeserta,
        fileBase64: fileBase64 || "",
        mimeType: mimeType || "image/jpeg",
        fileName: fileName || `${idPeserta}_absen.jpg`,
        photoUrl,
      }).catch((err) => console.warn("⚠️ [Absen] GAS sync warning:", err));
    } else {
      console.log(`🔒 [Absen Sandbox] Absen untuk ${idPeserta} (${participant.name}) disimpan lokal, GAS sync di-bypass.`);
    }

    // Audit Log Absensi
    const authCheck = await verifyPanitiaAccess(c, "absen", pin);
    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
    await db.insert(activityLogs).values({
      action: "absen_checkin",
      userName: authCheck.authorized ? authCheck.userName : (pin ? "Petugas Absen" : "Scan Mandiri / Panitia"),
      ipAddress,
      detail: {
        idPeserta,
        participantName: participant.name,
        kontingen: participant.kontingen,
        hasPhoto: Boolean(photoUrl),
        photoUrl,
      },
    });

    return c.json({
      success: true,
      message: `Kehadiran atlet ${participant.name} (${idPeserta}) berhasil dicatat.`,
      photoUrl,
    });
  } catch (error: any) {
    console.error("❌ [Absen Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
