import { db } from "../db";
import { events } from "../db/schema";
import { eq } from "drizzle-orm";

async function main() {
  console.log("🚀 Normalizing event configs in DB...");

  // 1. GHS
  const ghs = await db.query.events.findFirst({
    where: eq(events.slug, "garut-horsebow-scoring"),
  });
  if (ghs) {
    const curConfig = (ghs.config as any) || {};
    const newConfig = {
      ...curConfig,
      viewerHeader: {
        showFespatiBadge: true,
        customBadgeText: "STANDAR RESMI FESPATI",
        logos: [
          {
            url: "/kormi.png",
            lightUrl: "/kormi-light.svg",
            alt: "Logo KORMI",
          },
          {
            url: "/fespatigarut.png",
            alt: "Logo FESPATI Garut",
          },
          {
            url: "/logo-ghsd.png",
            alt: "Logo Garut Horsebow Scoring Day 2026",
          },
        ],
      },
      sponsors: [],
      defaultCategory: "u9-putra",
    };
    await db.update(events).set({ config: newConfig }).where(eq(events.id, ghs.id));
    console.log("✅ GHS updated");
  }

  // 2. Selekcab
  const selekcab = await db.query.events.findFirst({
    where: eq(events.slug, "scoring-day-selekcab-garut-2026"),
  });
  if (selekcab) {
    const curConfig = (selekcab.config as any) || {};
    const newConfig = {
      ...curConfig,
      viewerHeader: {
        showFespatiBadge: true,
        customBadgeText: "STANDAR RESMI FESPATI",
        logos: [
          {
            url: "/kormi.png",
            lightUrl: "/kormi-light.svg",
            alt: "Logo KORMI",
          },
          {
            url: "/fespatigarut.png",
            alt: "Logo FESPATI Garut",
          },
        ],
      },
      sponsors: [],
      defaultCategory: "u9-pa",
    };
    await db.update(events).set({ config: newConfig }).where(eq(events.id, selekcab.id));
    console.log("✅ Selekcab updated");
  }

  // 3. IHC
  const ihc = await db.query.events.findFirst({
    where: eq(events.slug, "indonesia-horsebow-competition-2026"),
  });
  if (ihc) {
    const curConfig = (ihc.config as any) || {};
    const ihcSponsors = [
      { name: "WRIN", logoUrl: "/sponsor/WRIN.png" },
      { name: "GUMILAR", logoUrl: "/sponsor/GUMILAR.png" },
      { name: "NURAISYAH", logoUrl: "/sponsor/NURAISYAH.png" },
      { name: "SADIRA", logoUrl: "/sponsor/SADIRA.png" },
      { name: "AL-AMIN", logoUrl: "/sponsor/AL-AMIN.png" },
      { name: "SANGSAKALA", logoUrl: "/sponsor/SANGSAKALA.png" },
      { name: "AL-FIKRI", logoUrl: "/sponsor/AL-FIKRI.png" },
      { name: "LAKSAMANA", logoUrl: "/sponsor/LAKSAMANA.png" },
      { name: "AM", logoUrl: "/sponsor/AM.png" },
      { name: "EL-KHOIR", logoUrl: "/sponsor/EL-KHOIR.png" },
      { name: "LENTERA", logoUrl: "/sponsor/LENTERA.png" },
      { name: "AL-KAUTSAR", logoUrl: "/sponsor/AL-KAUTSAR.png" },
      { name: "SYAFIQ", logoUrl: "/sponsor/SYAFIQ.png" },
      { name: "SHAHIBAH", logoUrl: "/sponsor/SHAHIBAH.png" },
      { name: "NGAJAGO", logoUrl: "/sponsor/NGAJAGO.png" },
      { name: "AL-FATIH", logoUrl: "/sponsor/AL-FATIH.png" },
      { name: "AN-NAHL", logoUrl: "/sponsor/AN-NAHL.png" },
      { name: "DARUL-HADITS", logoUrl: "/sponsor/DARUL-HADITS.png" },
      { name: "HIKMAH-PANAH", logoUrl: "/sponsor/HIKMAH-PANAH.png" },
      { name: "MUHAJIR", logoUrl: "/sponsor/MUHAJIR.png" },
      { name: "GHAZI", logoUrl: "/sponsor/GHAZI.png" },
      { name: "WARDAH", logoUrl: "/sponsor/WARDAH.png" },
    ];
    const newConfig = {
      ...curConfig,
      viewerHeader: {
        showFespatiBadge: true,
        customBadgeText: "STANDAR RESMI FESPATI",
        logos: [
          {
            url: "/kormi.png",
            lightUrl: "/kormi-light.svg",
            alt: "Logo KORMI",
          },
          {
            url: "/fespatigarut.png",
            alt: "Logo FESPATI Garut",
          },
          {
            url: "/indonesia-horsebow-competition-2026.png",
            alt: "Logo Indonesia Horsebow Competition 2026",
          },
        ],
      },
      sponsors: ihcSponsors,
      defaultCategory: "u9-pa",
    };
    await db.update(events).set({ config: newConfig }).where(eq(events.id, ihc.id));
    console.log("✅ IHC updated");
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Error:", err);
  process.exit(1);
});
