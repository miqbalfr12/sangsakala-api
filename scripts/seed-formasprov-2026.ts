import { db } from "../src/db";
import { events, eventCategories } from "../src/db/schema";
import { eq } from "drizzle-orm";

async function main() {
  console.log("🌱 Menyiapkan Seed Event FORMASPROV V Jawa Barat 2026...");

  const eventSlug = "formasprov-jabar-2026";

  const eventData = {
    slug: eventSlug,
    name: "FORMASPROV V JAWA BARAT 2026 - INORGA FESPATI",
    venue: "Softball Field Si Jalak Harupat, Kabupaten Bandung",
    dateStart: "2026-12-12",
    dateEnd: "2026-12-13",
    status: "draft",
    ktaRequirement: "NOT_REQUIRED",
    paymentMethod: "MANUAL",
    description:
      "Festival Olahraga Masyarakat Provinsi (FORMASPROV) V Jawa Barat Tahun 2026 INORGA FESPATI. Kejuaraan panahan tradisional tingkat provinsi Jawa Barat yang mempertemukan pegiat horsebow dan jemparingan terbaik dari seluruh Pengcab Kota dan Kabupaten se-Jawa Barat.",
    config: {
      lock: {
        isLocked: true,
        message: "Papan skor dan agenda kejuaraan FORMASPROV V Jawa Barat 2026 sedang dalam tahap persiapan teknis oleh panitia pelaksana. Akses publik akan segera dibuka.",
        bypassKey: "formasprov2026-preview",
      },
      web: {
        description:
          "Festival Olahraga Masyarakat Provinsi (FORMASPROV) V Jawa Barat Tahun 2026 INORGA FESPATI. Kejuaraan panahan tradisional tingkat provinsi Jawa Barat yang mempertemukan pegiat horsebow dan jemparingan terbaik dari seluruh Pengcab Kota dan Kabupaten se-Jawa Barat.",
        date: "2026-12-12",
        location: "Softball Field Si Jalak Harupat, Kabupaten Bandung",
        imageUrl: "/images/events/formasprov-jabar-2026.jpeg",
        thbUrl: "/documents/THB-FESPATI-FORMASPROV-JABAR-2026-V1.7.pdf",
        wagUrl: "https://chat.whatsapp.com/",
        externalRegistrationUrl: "https://pendaftaran-fomasprov-2026.netlify.app/",
        apresiasiJuara: "Medali Kejuaraan (Emas, Perak, Perunggu) & Piagam Penghargaan Resmi KORMI Jawa Barat",
        bankInfo: {
          bank: "BNI",
          accountNumber: "0198634713",
          accountName: "Sakhroni",
        },
        contacts: [
          { name: "Koordinator Database (Sri Triyanthi)", phone: "0817-161-182" },
          { name: "Konfirmasi Bukti Transfer Hibah (Sakhroni)", phone: "0813-9515-8613" },
        ],
        registration: {
          endDate: "2026-12-08",
          endTime: "23:59",
          isLocked: false,
          lockMessage: "Pendaftaran kolektif melalui KORMI Kota/Kabupaten masing-masing.",
        },
        allowMultipleCategories: true,
      },
      viewerHeader: {
        title: "FORMASPROV V JABAR 2026",
        subtitle: "INORGA FESPATI - FESTIVAL OLAHRAGA MASYARAKAT JAWA BARAT",
        logos: [
          {
            url: "/images/events/formasprov-jabar-2026-dark.png",
            lightUrl: "/images/events/formasprov-jabar-2026-light.png",
            darkUrl: "/images/events/formasprov-jabar-2026-dark.png",
            alt: "FORMASPROV V Jawa Barat 2026",
          },
        ],
      },
      og: {
        badgeName: "FORMASPROV V JAWA BARAT 2026",
        location: "LOC // SI_JALAK_HARUPAT_KAB_BANDUNG",
        accentColor: "#00A651",
        glowColor: "rgba(0, 166, 81, 0.22)",
        logoUrl: "/images/events/formasprov-jabar-2026-dark.png",
      },
    },
  };

  // 1. Cek atau Buat Event
  let existingEvent = await db.query.events.findFirst({
    where: eq(events.slug, eventSlug),
  });

  if (!existingEvent) {
    const inserted = await db.insert(events).values(eventData as any).returning();
    existingEvent = inserted[0];
    console.log(`✅ Event dibuat dengan ID: ${existingEvent.id}`);
  } else {
    await db.update(events).set(eventData as any).where(eq(events.id, existingEvent.id));
    console.log(`🔄 Event diperbarui dengan ID: ${existingEvent.id}`);
  }

  // 2. Kategori Pertandingan
  const categories = [
    {
      name: "Horsebow Pelajar U-12 Putra",
      slug: "hb-pelajar-u12-pa",
      distance: 10,
      quota: 128,
      quotaAduan: 32,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 150000,
      gender: "L",
      maxAge: 12,
    },
    {
      name: "Horsebow Pelajar U-12 Putri",
      slug: "hb-pelajar-u12-pi",
      distance: 10,
      quota: 128,
      quotaAduan: 32,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 150000,
      gender: "P",
      maxAge: 12,
    },
    {
      name: "Horsebow Pelajar U-15 Putra",
      slug: "hb-pelajar-u15-pa",
      distance: 15,
      quota: 128,
      quotaAduan: 32,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 150000,
      gender: "L",
      maxAge: 15,
    },
    {
      name: "Horsebow Pelajar U-15 Putri",
      slug: "hb-pelajar-u15-pi",
      distance: 15,
      quota: 128,
      quotaAduan: 32,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 150000,
      gender: "P",
      maxAge: 15,
    },
    {
      name: "Horsebow Dewasa Putra",
      slug: "hb-dewasa-pa",
      distance: 30,
      quota: 128,
      quotaAduan: 32,
      numRambahans: 7,
      arrowPerRambahan: 9,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 150000,
      gender: "L",
      maxAge: null,
    },
    {
      name: "Horsebow Dewasa Putri",
      slug: "hb-dewasa-pi",
      distance: 30,
      quota: 128,
      quotaAduan: 32,
      numRambahans: 7,
      arrowPerRambahan: 9,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 150000,
      gender: "P",
      maxAge: null,
    },
    {
      name: "Jemparingan Umum",
      slug: "jemparingan-umum",
      distance: 30,
      quota: 128,
      quotaAduan: 16,
      numRambahans: 7,
      arrowPerRambahan: 9,
      targetFaceType: "BANDULAN",
      innerBullseyeVal: null,
      scoreRangeMin: 0,
      scoreRangeMax: 2,
      price: 150000,
      gender: "All",
      maxAge: null,
    },
    // --- Kategori Eksebisi (Archery Field) ---
    {
      name: "Horsebow Pelajar U-9 Putra (Eksebisi)",
      slug: "hb-pelajar-u9-pa-eksebisi",
      distance: 5,
      quota: 128,
      quotaAduan: 16,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 100000,
      gender: "L",
      maxAge: 9,
    },
    {
      name: "Horsebow Pelajar U-9 Putri (Eksebisi)",
      slug: "hb-pelajar-u9-pi-eksebisi",
      distance: 5,
      quota: 128,
      quotaAduan: 16,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "RING_6",
      innerBullseyeVal: 6,
      scoreRangeMin: 1,
      scoreRangeMax: 6,
      price: 100000,
      gender: "P",
      maxAge: 9,
    },
    {
      name: "Zhamby Individu Pelajar Max U-18 (Eksebisi)",
      slug: "zhamby-pelajar-u18-eksebisi",
      distance: 15,
      quota: 128,
      quotaAduan: 16,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "ZHAMBY",
      innerBullseyeVal: null,
      scoreRangeMin: 0,
      scoreRangeMax: 1,
      price: 100000,
      gender: "All",
      maxAge: 18,
    },
    {
      name: "Zhamby Individu Dewasa (Eksebisi)",
      slug: "zhamby-dewasa-eksebisi",
      distance: 30,
      quota: 128,
      quotaAduan: 16,
      numRambahans: 5,
      arrowPerRambahan: 6,
      targetFaceType: "ZHAMBY",
      innerBullseyeVal: null,
      scoreRangeMin: 0,
      scoreRangeMax: 1,
      price: 125000,
      gender: "All",
      maxAge: null,
    },
    {
      name: "Official / Pelatih / Kontingen",
      slug: "official-kontingen",
      distance: 0,
      quota: 200,
      quotaAduan: 0,
      numRambahans: 0,
      arrowPerRambahan: 0,
      targetFaceType: "RING_6",
      innerBullseyeVal: null,
      scoreRangeMin: 0,
      scoreRangeMax: 0,
      price: 75000,
      gender: "All",
      maxAge: null,
      isOfficial: true,
    },
  ];

  for (const cat of categories) {
    const existingCat = await db.query.eventCategories.findFirst({
      where: eq(eventCategories.slug, cat.slug),
    });

    if (!existingCat) {
      await db.insert(eventCategories).values({
        eventId: existingEvent.id,
        ...cat,
      });
      console.log(`  ➕ Kategori '${cat.name}' (${cat.targetFaceType}) berhasil ditambahkan`);
    } else {
      await db
        .update(eventCategories)
        .set({
          eventId: existingEvent.id,
          ...cat,
        })
        .where(eq(eventCategories.id, existingCat.id));
      console.log(`  🔄 Kategori '${cat.name}' (${cat.targetFaceType}) diperbarui`);
    }
  }

  console.log("✨ Seed FORMASPROV V Jawa Barat 2026 selesai!");
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Seeding failed:", err);
  process.exit(1);
});
