import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
} from "../db/schema";
import { enqueueGasSync } from "../workers/gas-sync.worker";
import { eq, and, or } from "drizzle-orm";

export const registerRouter = new Hono();

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";
const DEFAULT_EVENT_SLUG = "indonesia-horsebow-competition-2026";

registerRouter.post("/", async (c) => {
  try {
    const data = await c.req.json().catch(() => ({}));

    if (!data.orderId || !data.participants || !Array.isArray(data.participants)) {
      return c.json({ success: false, message: "Payload pendaftaran tidak valid" }, 400);
    }

    const eventSlug = data.eventSlug || DEFAULT_EVENT_SLUG;
    const event = await db.query.events.findFirst({
      where: eq(events.slug, eventSlug),
    });

    if (!event) {
      return c.json({ success: false, message: `Event ${eventSlug} tidak ditemukan` }, 404);
    }

    const allCategories = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, event.id),
    });

    const catSlugMap = new Map<string, typeof allCategories[0]>();
    for (const cat of allCategories) {
      catSlugMap.set(cat.slug.toLowerCase(), cat);
      catSlugMap.set(cat.name.toLowerCase(), cat);
      catSlugMap.set(cat.id, cat);
    }

    const savedParticipants: any[] = [];

    for (const p of data.participants) {
      const uniqueId =
        p.uniqueId || `P-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

      // Simpan atau update peserta di tabel participants
      let [participant] = await db
        .insert(participants)
        .values({
          uniqueId,
          eventId: event.id,
          orderId: data.orderId,
          name: p.name,
          email: data.email || null,
          whatsapp: data.whatsapp || null,
          kontingen: data.klub || null,
          asalSekolah: p.asalSekolah || null,
          birthDate: p.birthDate || null,
          ageAtEvent: p.ageAtEvent ? Number(p.ageAtEvent) : null,
          gender: p.gender || null,
          provinsi: data.provinsi || null,
          kabupatenKota: data.kabupatenKota || null,
        })
        .onConflictDoUpdate({
          target: participants.uniqueId,
          set: {
            name: p.name,
            kontingen: data.klub || null,
            asalSekolah: p.asalSekolah || null,
          },
        })
        .returning();

      // Daftarkan relasi kategori
      const categoryIds = p.categoryIds || [];
      for (const catIdentifier of categoryIds) {
        const catObj = catSlugMap.get(catIdentifier.toLowerCase().trim());
        if (catObj) {
          // Cek apakah sudah terdaftar
          const existingPCat = await db.query.participantCategories.findFirst({
            where: and(
              eq(participantCategories.participantId, participant.id),
              eq(participantCategories.categoryId, catObj.id)
            ),
          });

          if (!existingPCat) {
            await db.insert(participantCategories).values({
              participantId: participant.id,
              categoryId: catObj.id,
              paymentStatus: "PENDING",
              hadir: false,
            });
          }
        }
      }

      savedParticipants.push({
        uniqueId: participant.uniqueId,
        name: participant.name,
      });
    }

    // Cek apakah pendaftaran merupakan kategori simulasi (demo-template)
    const isSimulation = data.participants.some((p: any) =>
      p.categoryIds?.some((c: string) => c.toLowerCase().includes("demo"))
    );

    if (!isSimulation) {
      // Antrekan Dual-Write ke Google Sheets di Background via BullMQ
      enqueueGasSync("registration", {
        action: "registration",
        spreadsheetId: MASTER_SPREADSHEET_ID,
        isMaster: true,
        ...data,
      }).catch((err) => console.warn("⚠️ [Register] Enqueue GAS warning:", err));
    } else {
      console.log("🛡️ [Register Sandbox] Pendaftaran kategori simulasi disimpan di database lokal, TIDAK dikirim ke Google Sheets live (Aman).");
    }

    return c.json({
      success: true,
      message: "Pendaftaran berhasil disimpan di database!",
      orderId: data.orderId,
      participants: savedParticipants,
    });
  } catch (error: any) {
    console.error("❌ [Registration Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 2. POST /register/update-wilayah
// Update data Provinsi & Kabupaten/Kota atlet (Lengkapi Data Wilayah)
// ==========================================
registerRouter.post("/update-wilayah", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { id, provinsi, kabupatenKota } = body;

    if (!id || !provinsi || !kabupatenKota) {
      return c.json(
        { success: false, message: "Data tidak lengkap. ID, provinsi, dan kabupatenKota wajib diisi." },
        400
      );
    }

    const provClean = provinsi.toString().trim();
    const kabClean = kabupatenKota.toString().trim();

    // ID bisa berupa uniqueId (misal "SS26-001"), orderId ("ORD-xxx"), atau UUID participants.id
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const whereClause = isUuid
      ? or(eq(participants.id, id), eq(participants.uniqueId, id), eq(participants.orderId, id))
      : or(eq(participants.uniqueId, id), eq(participants.orderId, id));

    const matched = await db.query.participants.findMany({
      where: whereClause,
    });

    if (matched.length === 0) {
      return c.json({ success: false, message: `Peserta dengan ID/Order ${id} tidak ditemukan.` }, 404);
    }

    // Update langsung di PostgreSQL
    await db
      .update(participants)
      .set({
        provinsi: provClean,
        kabupatenKota: kabClean,
      })
      .where(whereClause);

    // Enqueue dual-write ke Google Spreadsheet Master agar tetap sinkron
    enqueueGasSync("update-wilayah", {
      action: "update-wilayah",
      spreadsheetId: MASTER_SPREADSHEET_ID,
      isMaster: true,
      id,
      provinsi: provClean,
      kabupatenKota: kabClean,
    }).catch((err) => console.warn("⚠️ [Update Wilayah] Enqueue GAS warning:", err));

    return c.json({
      success: true,
      message: `Berhasil memperbarui data wilayah (${matched.length} peserta)`,
      updatedCount: matched.length,
    });
  } catch (error: any) {
    console.error("❌ [Update Wilayah Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

