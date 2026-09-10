import { db } from "./index";
import { events, eventCategories, panitiaUsers } from "./schema";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";

async function seed() {
  console.log("🌱 [Seed] Memulai proses seeding data awal...");

  // 1. Event Utama
  const eventSlug = "indonesia-horsebow-competition-2026";
  let existingEvent = await db.query.events.findFirst({
    where: eq(events.slug, eventSlug),
  });

  if (!existingEvent) {
    const [insertedEvent] = await db
      .insert(events)
      .values({
        slug: eventSlug,
        name: "Indonesia Horsebow Competition 2026",
        venue: "Garut, Jawa Barat",
        status: "active",
        config: {
          rekeningBank: "BCA 4460447688 a.n Ratih",
        },
      })
      .returning();
    existingEvent = insertedEvent;
    console.log("✅ [Seed] Event dibuat:", existingEvent.name);
  } else {
    console.log("ℹ️ [Seed] Event sudah ada:", existingEvent.name);
  }

  const eventId = existingEvent.id;

  // 2. Kategori Resmi & Kategori Simulasi
  const categoriesData = [
    {
      slug: "u9-pa",
      name: "U9 Putra",
      spreadsheetId: "1KTwsvCBCCTvLkc4uMrqUQ-num83e-UF2CM77hi_CN0M",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "u9-pi",
      name: "U9 Putri",
      spreadsheetId: "10tweHIJH-nUpuJmQ5uNZ0r2XlQGOEMMhyCQh4e3lg3M",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "u12-pa",
      name: "U12 Putra",
      spreadsheetId: "1zDuNLaFuKgLoRDiZFO48iUp04hHi0zkvkpRwVOApcek",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "u12-pi",
      name: "U12 Putri",
      spreadsheetId: "1g1w9rUuUyvInVM0ZHRmTQLoC3d0mE53fD1glYM_EZt4",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "u15-pa",
      name: "U15 Putra",
      spreadsheetId: "1VdhLbrohzZvSAMPHs_5Gh-AHJXWnOMgwrjlHjPei2HQ",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "u15-pi",
      name: "U15 Putri",
      spreadsheetId: "1-vY96I_WsE1XF97HQsWAtJnP0iE954lytpDnsUYCGMw",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "dewasa-pa",
      name: "Dewasa Putra",
      spreadsheetId: "1ykKOxSX9QTfNXex0r233CfQaa6O0rzEbcuDk4C3PyCo",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "dewasa-pi",
      name: "Dewasa Putri",
      spreadsheetId: "11G9zzIruR4PKPX-4f6N2GEJOQ6tn2DQvJTADEJexFuw",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 10,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 32,
      quotaAduan: 16,
    },
    {
      slug: "demo-template",
      name: "Simulasi Scoring",
      spreadsheetId: "1V2XN00xubViTBSM6Pca71N9m0Leitsxt4G_yRqbNQXg",
      startGelombang: 1,
      startBantalan: 1,
      maxBantalan: 5,
      targetPerBantalan: 3,
      arrowKualifikasi: 6,
      arrowEliminasi: 6,
      arrowAduan: 3,
      rambahanKualifikasi: 6,
      rambahanEliminasi: 6,
      rambahanAduan: 5,
      quotaEliminasi: 16,
      quotaAduan: 8,
    },
    {
      slug: "official",
      name: "Official / Pendamping",
      spreadsheetId: "",
      startGelombang: 0,
      startBantalan: 0,
      maxBantalan: 0,
      targetPerBantalan: 0,
      arrowKualifikasi: 0,
      arrowEliminasi: 0,
      arrowAduan: 0,
      rambahanKualifikasi: 0,
      rambahanEliminasi: 0,
      rambahanAduan: 0,
      quotaEliminasi: 0,
      quotaAduan: 0,
    },
  ];

  for (const cat of categoriesData) {
    const existing = await db.query.eventCategories.findFirst({
      where: (ec, { and, eq }) => and(eq(ec.eventId, eventId), eq(ec.slug, cat.slug)),
    });
    if (!existing) {
      await db.insert(eventCategories).values({
        eventId,
        ...cat,
      });
      console.log(`✅ [Seed] Kategori ditambahkan: ${cat.name} (${cat.slug})`);
    } else {
      console.log(`ℹ️ [Seed] Kategori sudah ada: ${cat.name}`);
    }
  }

  // 3. Panitia Awal (Default Roles & PIN)
  const initialPanitia = [
    { name: "Admin Master", pin: "082026", role: "master" },
    { name: "Petugas Absen", pin: "112233", role: "absen" },
    { name: "Petugas Runner", pin: "123123", role: "runner" },
    { name: "Petugas Data-Entry", pin: "456456", role: "data-entry" },
    { name: "Petugas Validasi", pin: "123654", role: "validasi" },
  ];

  for (const p of initialPanitia) {
    const existing = await db.query.panitiaUsers.findFirst({
      where: (u, { and, eq }) => and(eq(u.role, p.role), eq(u.name, p.name)),
    });
    if (!existing) {
      const pinHash = await bcrypt.hash(p.pin, 10);
      await db.insert(panitiaUsers).values({
        eventId,
        name: p.name,
        pinHash,
        role: p.role,
        status: "active",
      });
      console.log(`✅ [Seed] Panitia ditambahkan: ${p.name} [Role: ${p.role}]`);
    }
  }

  console.log("🎉 [Seed] Seeding selesai dengan sempurna!");
  process.exit(0);
}

seed().catch((err) => {
  console.error("❌ [Seed] Gagal:", err);
  process.exit(1);
});
