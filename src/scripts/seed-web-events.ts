import { db, queryClient } from "../db";
import { events, eventCategories } from "../db/schema";
import { eq } from "drizzle-orm";

async function main() {
  console.log("🛡️ [SAFETY MODE] Menjalankan update aman NON-DESTRUKTIF...");

  // 1. UPDATE SAFE: events.config.web (Hanya menyisipkan key 'web', TIDAK MENYENTUH key 'certificate', 'logos', atau 'sponsors')
  const ihc = await db.query.events.findFirst({
    where: eq(events.slug, "indonesia-horsebow-competition-2026"),
  });
  if (ihc) {
    const curConfig = (ihc.config as any) || {};
    const safeMergedConfig = {
      ...curConfig, // Pertahankan certificate, logos, sponsors 100% UTUH!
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
      config: safeMergedConfig,
    }).where(eq(events.id, ihc.id));
    console.log("✅ IHC config.web berhasil disisipkan tanpa mengubah sertifikat / sponsor!");
  }

  // 2. Selekcab safe update
  const selekcab = await db.query.events.findFirst({
    where: eq(events.slug, "scoring-day-selekcab-garut-2026"),
  });
  if (selekcab) {
    const curConfig = (selekcab.config as any) || {};
    const safeMergedConfig = {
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
      config: safeMergedConfig,
    }).where(eq(events.id, selekcab.id));
    console.log("✅ Selekcab config.web berhasil disisipkan tanpa mengubah sertifikat!");
  }

  // 3. UPDATE SAFE GENDER & MAX_AGE: Hanya update kolom gender dan max_age jika bernilai default 'All' atau NULL
  // DILARANG KERAS menyentuh tabel participants, score_records, ataupun participant_categories!
  await queryClient.unsafe(`
    UPDATE event_categories SET gender = 'L' WHERE (slug LIKE '%-pa' OR slug LIKE '%putra%') AND gender = 'All';
    UPDATE event_categories SET gender = 'P' WHERE (slug LIKE '%-pi' OR slug LIKE '%putri%') AND gender = 'All';
    UPDATE event_categories SET max_age = 9 WHERE slug LIKE '%u9%' AND max_age IS NULL;
    UPDATE event_categories SET max_age = 12 WHERE slug LIKE '%u12%' AND max_age IS NULL;
    UPDATE event_categories SET max_age = 15 WHERE slug LIKE '%u15%' AND max_age IS NULL;
    UPDATE event_categories SET max_age = 18 WHERE slug LIKE '%u18%' AND max_age IS NULL;
  `);
  console.log("✅ Kategori gender & max_age diperbarui secara aman.");

  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Error:", err);
  process.exit(1);
});
