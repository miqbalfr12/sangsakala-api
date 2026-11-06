import { db, queryClient } from "../db";
import { events, eventCategories } from "../db/schema";
import { eq } from "drizzle-orm";

async function main() {
  console.log("🚀 Starting database DDL ensure and Data Parity Seeding...");

  // 1. Jalankan DDL langsung di PostgreSQL 16
  await queryClient.unsafe(`
    ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS gender TEXT NOT NULL DEFAULT 'All';
    ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS max_age INTEGER;
  `);
  console.log("✅ DDL executed: gender & max_age added to event_categories");

  // 2. Seeding Data Parity untuk IHC 2026 (100% Sesuai data.ts asli)
  const ihc = await db.query.events.findFirst({
    where: eq(events.slug, "indonesia-horsebow-competition-2026"),
  });
  if (ihc) {
    const curConfig = (ihc.config as any) || {};
    const newConfig = {
      ...curConfig,
      web: {
        description: "Kejuaraan Panahan Tradisional Horsebow Tingkat Nasional yang diselenggarakan oleh FESPATI Garut. Menghadirkan kompetisi berstandar tinggi dengan teknologi live scoring modern.",
        imageUrl: "/events/indonesia-horsebow-competition-2026.png",
        thbUrl: "/thb/THB - INDONESIA HORSEBOW COMPETITION 2026.pdf",
        wagUrl: "https://chat.whatsapp.com/GUPy3yP690n0jCksJ8n8eN",
        apresiasiJuara: "Total Hadiah Pembinaan Puluhan Juta Rupiah + Medali & Sertifikat Resmi",
        skPemenangUrl: "https://drive.google.com/file/d/1500hPq9N1Xk4-Q4s-U9Xy8s8-u-x1234/view",
        allowMultipleCategories: false,
        registration: {
          endDate: "2026-09-17",
          endTime: "23:59",
          isLocked: false,
          lockMessage: "Pendaftaran Indonesia Horsebow Competition 2026 telah ditutup.",
        },
        bankInfo: {
          bank: "BCA",
          accountName: "Ratih",
          accountNumber: "4460447688",
        },
        contacts: [
          { name: "Grup Panitia WAG", phone: "120363413734879078@g.us" },
        ],
        documentationPhotos: [
          { url: "/photos/ihc-1.jpg", title: "Upacara Pembukaan IHC 2026" },
          { url: "/photos/ihc-2.jpg", title: "Babak Eliminasi & Final Aduan" },
        ],
      },
    };

    await db.update(events).set({
      description: newConfig.web.description,
      config: newConfig,
    }).where(eq(events.id, ihc.id));
    console.log("✅ IHC event web config synced (BCA 4460447688 a.n Ratih)");

    // Update gender & maxAge kategori IHC
    const ihcCategories = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, ihc.id),
    });

    for (const cat of ihcCategories) {
      let g = "All";
      let ma: number | null = null;
      const s = cat.slug.toLowerCase();

      if (s.includes("-pa") || s.includes("putra")) g = "L";
      else if (s.includes("-pi") || s.includes("putri")) g = "P";

      if (s.includes("u9")) ma = 9;
      else if (s.includes("u12")) ma = 12;
      else if (s.includes("u15")) ma = 15;
      else if (s.includes("u18")) ma = 18;

      await db.update(eventCategories).set({
        gender: g,
        maxAge: ma,
      }).where(eq(eventCategories.id, cat.id));
    }
    console.log(`✅ Synced ${ihcCategories.length} categories for IHC`);
  }

  // 3. Seeding Data Parity untuk Selekcab Garut 2026 (Sesuai data.ts asli)
  const selekcab = await db.query.events.findFirst({
    where: eq(events.slug, "scoring-day-selekcab-garut-2026"),
  });
  if (selekcab) {
    const curConfig = (selekcab.config as any) || {};
    const newConfig = {
      ...curConfig,
      web: {
        description: "Ajang Scoring Day dan Seleksi Cabang (SELEKCAB) FESPATI Pengcab Garut 2026 sebagai sarana evaluasi, standarisasi skor, dan penjaringan atlet panahan horsebow berprestasi di Kabupaten Garut menuju kejuaraan tingkat regional dan nasional.",
        imageUrl: "/images/poster-selekcab-garut-2026.png",
        thbUrl: "/documents/THB-Scoring-Day-dan-Selekcab-FESPATI-Garut-2026.pdf",
        wagUrl: "https://chat.whatsapp.com/JWxjbkPM4ffLbKysVsRUm7",
        apresiasiJuara: "Piagam Penghargaan & Tiket Seleksi Kontingen Daerah",
        skPemenangUrl: "",
        allowMultipleCategories: false,
        registration: {
          endDate: "2026-10-14",
          endTime: "23:59",
          isLocked: true,
          lockMessage: "Tahap pendaftaran dan verifikasi berkas Selekcab telah selesai.",
        },
        bankInfo: {
          bank: "MANDIRI",
          accountName: "ALIF FIRMANSYAH",
          accountNumber: "1770026066255",
        },
        contacts: [
          { name: "Admin Konfirmasi Pembayaran", phone: "0895-2428-4811" },
          { name: "Grup Panitia WAG Selekcab", phone: "120363429580179622@g.us" },
        ],
        documentationPhotos: [],
      },
    };

    await db.update(events).set({
      description: newConfig.web.description,
      config: newConfig,
    }).where(eq(events.id, selekcab.id));
    console.log("✅ Selekcab event web config synced (MANDIRI 1770026066255 a.n ALIF FIRMANSYAH)");

    const selCategories = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, selekcab.id),
    });

    for (const cat of selCategories) {
      let g = "All";
      let ma: number | null = null;
      const s = cat.slug.toLowerCase();

      if (s.includes("-pa") || s.includes("putra")) g = "L";
      else if (s.includes("-pi") || s.includes("putri")) g = "P";

      if (s.includes("u9")) ma = 9;
      else if (s.includes("u12")) ma = 12;
      else if (s.includes("u15")) ma = 15;
      else if (s.includes("u18")) ma = 18;

      await db.update(eventCategories).set({
        gender: g,
        maxAge: ma,
      }).where(eq(eventCategories.id, cat.id));
    }
    console.log(`✅ Synced ${selCategories.length} categories for Selekcab`);
  }

  // 4. Seeding Data Parity untuk Garut Horsebow Scoring (GHS)
  const ghs = await db.query.events.findFirst({
    where: eq(events.slug, "garut-horsebow-scoring"),
  });
  if (ghs) {
    const curConfig = (ghs.config as any) || {};
    const newConfig = {
      ...curConfig,
      web: {
        description: "Simulasi dan uji tanding skoring panahan horsebow Garut untuk mengasah mental dan ketahanan atlet.",
        imageUrl: "/events/garut-horsebow-scoring.png",
        thbUrl: "",
        wagUrl: "",
        apresiasiJuara: "Medali & Piagam Prestasi",
        skPemenangUrl: "",
        allowMultipleCategories: true,
        registration: {
          endDate: "2026-08-14",
          endTime: "23:59",
          isLocked: true,
          lockMessage: "Pendaftaran Scoring Day telah berakhir.",
        },
        bankInfo: {
          bank: "BCA",
          accountName: "Ratih",
          accountNumber: "4460447688",
        },
        contacts: [
          { name: "Grup Panitia WAG", phone: "120363413734879078@g.us" },
        ],
        documentationPhotos: [],
      },
    };

    await db.update(events).set({
      description: newConfig.web.description,
      config: newConfig,
    }).where(eq(events.id, ghs.id));
    console.log("✅ GHS event web config synced");

    const ghsCategories = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, ghs.id),
    });

    for (const cat of ghsCategories) {
      let g = "All";
      let ma: number | null = null;
      const s = cat.slug.toLowerCase();

      if (s.includes("-pa") || s.includes("putra")) g = "L";
      else if (s.includes("-pi") || s.includes("putri")) g = "P";

      if (s.includes("u9")) ma = 9;
      else if (s.includes("u12")) ma = 12;
      else if (s.includes("u15")) ma = 15;
      else if (s.includes("u18")) ma = 18;

      await db.update(eventCategories).set({
        gender: g,
        maxAge: ma,
      }).where(eq(eventCategories.id, cat.id));
    }
    console.log(`✅ Synced ${ghsCategories.length} categories for GHS`);
  }

  console.log("🎉 All database DDL & data parity successfully seeded with authentic data!");
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Migration / Seeding Error:", err);
  process.exit(1);
});
