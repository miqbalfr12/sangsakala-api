import { Hono } from "hono";
import { db } from "../../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  ktaMembers,
} from "../../db/schema";
import { rateLimiter } from "../../middleware/rateLimit";
import { eq, and } from "drizzle-orm";

export const submitRouter = new Hono();

const DEFAULT_EVENT_SLUG = "indonesia-horsebow-competition-2026";

const registerLimiter = rateLimiter({
  windowMs: 60 * 1000,
  max: 15,
  message: "Terlalu banyak permintaan pendaftaran. Silakan coba lagi setelah 1 menit.",
});

submitRouter.post("/", registerLimiter, async (c) => {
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

      const regType = data.registrationType || (data.participants.length > 1 ? "Kolektif" : "Individu");
      const isIndividu = regType === "Individu";

      // Identitas Koordinator (Pemesan)
      const koordName = data.koordinatorName || (isIndividu ? p.name : data.klub || p.name);
      const koordWa = data.whatsapp || (isIndividu ? p.whatsapp : null);
      const koordMail = data.email || (isIndividu ? p.email : null);
      const koordKlub = data.klub || null;
      const koordProv = data.provinsi || null;
      const koordKabKota = data.kabupatenKota || null;

      // Identitas Atlet (dengan fallback ke koordinator jika tidak diisi khusus)
      const partKlub = p.kontingen || p.klub || koordKlub || null;
      const partProv = p.provinsi || koordProv || null;
      const partKabKota = p.kabupatenKota || koordKabKota || null;
      const partWa = p.whatsapp || (isIndividu ? koordWa : null);
      const partMail = p.email || (isIndividu ? koordMail : null);

      // Evaluasi evaluationTag otomatis jika event HYBRID/REQUIRED dan KTA aktif
      let evaluationTag: string | null = p.evaluationTag || null;
      const ktaCandidate = (p.noKta || p.kta || "").trim();
      if (event.ktaRequirement !== "NOT_REQUIRED" && event.evaluationTagLabel && ktaCandidate) {
        const ktaMember = await db.query.ktaMembers.findFirst({
          where: eq(ktaMembers.ktaNumber, ktaCandidate),
        });
        const isAktif =
          ktaMember &&
          ktaMember.status === "ACTIVE" &&
          (!ktaMember.validUntil || new Date(ktaMember.validUntil) >= new Date());
        if (isAktif) {
          evaluationTag = event.evaluationTagLabel;
        }
      }

      // Simpan atau update peserta di tabel participants
      let [participant] = await db
        .insert(participants)
        .values({
          uniqueId,
          eventId: event.id,
          orderId: data.orderId,
          name: p.name,
          email: partMail,
          whatsapp: partWa,
          kontingen: partKlub,
          asalSekolah: p.asalSekolah || null,
          nisn: p.nisn || null,
          noKta: p.noKta || p.kta || null,
          birthDate: p.birthDate || null,
          ageAtEvent: p.ageAtEvent ? Number(p.ageAtEvent) : null,
          gender: p.gender || null,
          provinsi: partProv,
          kabupatenKota: partKabKota,
          evaluationTag,

          // Data Pendaftaran Kolektif & Transaksi
          koordinatorName: koordName,
          koordinatorWhatsapp: koordWa,
          koordinatorEmail: koordMail,
          koordinatorKlub: koordKlub,
          koordinatorProvinsi: koordProv,
          koordinatorKabupatenKota: koordKabKota,
          registrationType: regType,
          totalPrice: data.totalPrice ? Number(data.totalPrice) : 0,
        })
        .onConflictDoUpdate({
          target: participants.uniqueId,
          set: {
            name: p.name,
            email: partMail,
            whatsapp: partWa,
            kontingen: partKlub,
            asalSekolah: p.asalSekolah || null,
            nisn: p.nisn || null,
            noKta: p.noKta || p.kta || null,
            provinsi: partProv,
            kabupatenKota: partKabKota,
            evaluationTag,
            koordinatorName: koordName,
            koordinatorWhatsapp: koordWa,
            koordinatorEmail: koordMail,
            koordinatorKlub: koordKlub,
            koordinatorProvinsi: koordProv,
            koordinatorKabupatenKota: koordKabKota,
            registrationType: regType,
            totalPrice: data.totalPrice ? Number(data.totalPrice) : 0,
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
