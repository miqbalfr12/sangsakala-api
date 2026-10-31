import { db } from "./src/db";
import { events } from "./src/db/schema";
import { eq } from "drizzle-orm";

async function main() {
  const configs: Record<string, { date: string; loc: string }> = {
    "garut-horsebow-scoring": {
      date: "15 Agustus 2026",
      loc: "Lapangan Panahan Fespati Garut SOR Raa Adiwijaya, Kabupaten Garut",
    },
    "scoring-day-selekcab-garut-2026": {
      date: "17 Oktober 2026",
      loc: "Lapangan Panahan Fespati Garut SOR Raa Adiwijaya, Kabupaten Garut",
    },
    "indonesia-horsebow-competition-2026": {
      date: "19 September 2026",
      loc: "Stadion Sepakbola Jayaraga, Kabupaten Garut",
    },
  };

  for (const [slug, data] of Object.entries(configs)) {
    const ev = await db.query.events.findFirst({ where: eq(events.slug, slug) });
    if (!ev) continue;
    const curCfg = (ev.config as any) || {};
    const cert = curCfg.certificate || {};
    const updated = {
      ...curCfg,
      certificate: {
        ...cert,
        eventDate: data.date,
        eventLocation: data.loc,
      },
    };
    await db.update(events).set({ config: updated }).where(eq(events.id, ev.id));
    console.log(`[OK] Updated ${slug}: date="${data.date}", loc="${data.loc}"`);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
