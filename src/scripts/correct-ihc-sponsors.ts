import { db } from "../db";
import { events } from "../db/schema";
import { eq } from "drizzle-orm";

async function main() {
  console.log("🚀 Correcting event sponsors in DB...");

  // 1. IHC Sponsors dari file riil di public/sponsor
  const ihcSponsors = [
    { name: "WRIN", logoUrl: "/sponsor/WRIN.png" },
    { name: "Kabupaten Garut", logoUrl: "/sponsor/Kabupaten Garut.svg" },
    { name: "Diskominfo Garut", logoUrl: "/sponsor/Diskominfo Logo.png" },
    { name: "PUPR Garut", logoUrl: "/sponsor/logo pupr garut.png" },
    { name: "Dispora Garut", logoUrl: "/sponsor/Dispora Garut.png" },
    { name: "Disperkim Garut", logoUrl: "/sponsor/Disperkim.png" },
    { name: "Iron Guard", logoUrl: "/sponsor/Iron Guard.png" },
    { name: "Fespati Garut", logoUrl: "/sponsor/Fespati Garut.png" },
    { name: "Sangsakala", logoUrl: "/sponsor/Sangsakala.png" },
    { name: "Archer Culture", logoUrl: "/sponsor/Archer Culture.png" },
    { name: "Allawn", logoUrl: "/sponsor/Allawn.png" },
    { name: "AlHarits", logoUrl: "/sponsor/AlHarits.png" },
    { name: "KORMI Garut", logoUrl: "/sponsor/Kormi Garut.png" },
    { name: "Ciomy", logoUrl: "/sponsor/Ciomy.png" },
    { name: "DNA Ciamis", logoUrl: "/sponsor/dna-ciamis.png" },
    { name: "IOD", logoUrl: "/sponsor/IOD.png" },
    { name: "R2Project", logoUrl: "/sponsor/R2Project.png" },
    { name: "Zee", logoUrl: "/sponsor/zee.png" },
    { name: "Enagic", logoUrl: "/sponsor/Enagic.png" },
    { name: "Khoirrumah", logoUrl: "/sponsor/Khoirrumah.png" },
  ];

  const ihc = await db.query.events.findFirst({
    where: eq(events.slug, "indonesia-horsebow-competition-2026"),
  });
  if (ihc) {
    const curConfig = (ihc.config as any) || {};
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
    console.log("✅ IHC sponsors corrected with authentic 20 sponsors");
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Error:", err);
  process.exit(1);
});
