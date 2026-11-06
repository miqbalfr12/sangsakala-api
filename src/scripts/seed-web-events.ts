import { db, queryClient } from "../db";
import { events, eventCategories } from "../db/schema";
import { eq } from "drizzle-orm";

async function main() {
  console.log("🛡️ [SEED-SAFE] Memperbarui metadata resmi event IHC 2026...");

  const ihc = await db.query.events.findFirst({
    where: eq(events.slug, "indonesia-horsebow-competition-2026"),
  });

  if (ihc) {
    const curConfig = (ihc.config as any) || {};
    const safeMergedConfig = {
      ...curConfig,
      web: {
        date: "2026-09-19",
        location: "Stadion Sepakbola Jayaraga, Kabupaten Garut",
        description:
          "Kejuaraan panahan tradisional bergengsi ini merupakan inisiatif dari Yayasan WALUYA RAHMAT INSANI NUSANTARA yang dalam pelaksanaannya dipercayakan penuh kepada FESPATI Pengcab Garut. Ajang ini bertujuan menjadi wadah silaturahmi yang erat sekaligus arena pembinaan atlet panahan horsebow berprestasi dari usia dini hingga dewasa di seluruh Nusantara.",
        imageUrl: "/images/indonesian-horsebow.webp",
        thbUrl: "/documents/THB-INDONESIA-HORSEBOW-COMPETITION-2026.pdf",
        wagUrl: "https://chat.whatsapp.com/B6syLNyYb7W5ojCQSq09Jt",
        skPemenangUrl: "/documents/SK-PEMENANG-INDONESIA-HORSEBOW-COMPETITION-2026.pdf",
        documentationDriveUrl:
          "https://drive.google.com/drive/folders/1rxgm28Ev1HHxs3VA_lC66xsjjQtkmGq6?usp=sharing",
        documentationPhotos: [
          {
            url: "/images/events/ihc-2026/ihc-doc-01.jpeg",
            title: "Podium Juara Kategori Pelajar Putri",
            category: "Upacara Penganugerahan",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-02.jpeg",
            title: "Pemberian Penghargaan Juara Pelajar Putri bersama Official",
            category: "Upacara Penganugerahan",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-03.jpeg",
            title: "Podium Juara Kategori Pelajar Putra",
            category: "Upacara Penganugerahan",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-04.jpeg",
            title: "Penganugerahan Hadiah & Simbolis Juara Pelajar Putra",
            category: "Upacara Penganugerahan",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-05.jpeg",
            title: "Podium Kehormatan Juara Kategori Dewasa",
            category: "Upacara Penganugerahan",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-06.jpeg",
            title: "Penyerahan Uang Pembinaan & Medali Kategori Dewasa",
            category: "Upacara Penganugerahan",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-07.jpeg",
            title: "Penganugerahan Medali Top Score Bantalan",
            category: "Penghargaan Khusus",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-08.jpeg",
            title: "Atlet Muda Berprestasi IHC 2026",
            category: "Dokumentasi Atlet",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-09.jpeg",
            title: "Sesi Foto Bersama Atlet, Pelatih & Kontingen Juara",
            category: "Dokumentasi Kontingen",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-10.jpeg",
            title: "Kebanggaan Atlet Peraih Medali Kejuaraan",
            category: "Upacara Penganugerahan",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-11.jpeg",
            title: "Momen Apresiasi Prestasi & Semangat Sportivitas",
            category: "Dokumentasi Kontingen",
          },
          {
            url: "/images/events/ihc-2026/ihc-doc-12.jpeg",
            title: "Foto Bersama Kontingen & Panitia Pelaksana",
            category: "Dokumentasi Kontingen",
          },
        ],
        apresiasiJuara: "Medali Eksklusif, Sertifikat Nasional, dan Uang Pembinaan Total Jutaan Rupiah!",
        allowMultipleCategories: true,
        registration: {
          endDate: "2026-09-17",
          endTime: "23:59",
          isLocked: true,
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
      },
    };

    // Update status ke finished karena IHC 2026 telah selesai
    await db
      .update(events)
      .set({
        status: "finished",
        dateStart: "2026-09-19",
        dateEnd: "2026-09-19",
        venue: "Stadion Sepakbola Jayaraga, Kabupaten Garut",
        config: safeMergedConfig,
      })
      .where(eq(events.id, ihc.id));

    console.log("✅ IHC 2026 berhasil diset: status finished, tanggal 2026-09-19, rekening BCA Ratih, dan foto 1-12!");
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Error:", err);
  process.exit(1);
});
