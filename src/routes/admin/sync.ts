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

export const syncRouter = new Hono();

// ==========================================
// 7. GET /admin/sync-log
// Monitor Status Sinkronisasi BullMQ ke Google Sheets
// ==========================================
syncRouter.get("/sync-log", async (c) => {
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
syncRouter.post("/sync-log/retry/:id", async (c) => {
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
syncRouter.post("/sync-panitia", async (c) => {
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



// ==========================================
// 9.1 POST /admin/sync-participants
// 1-Klik Sinkronkan Pendaftar dari Spreadsheet Master
// ==========================================
syncRouter.post("/sync-participants", async (c) => {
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
syncRouter.post("/sync-sheet", async (c) => {
  return c.redirect("/admin/sync-participants", 307);
});

// Helper Notifikasi Socket

