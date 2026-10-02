import { db } from "./index";
import { fespatiClubs } from "./schema";

const clubsToSeed = [
  { name: "SCOUT ARCHERY COMMUNITY", skNumber: "001/PENGCAB-GARUT/VIII/2021", status: "ACTIVE" },
  { name: "JANNISARY ARCHERY CLUB", skNumber: null, status: "INACTIVE" },
  { name: "TUAH HORSEBOW ACRHERY", skNumber: null, status: "INACTIVE" },
  { name: "BADAHIYAH ARCHERY CLUB", skNumber: null, status: "INACTIVE" },
  { name: "GARUT HORSEBOW ARCHERY", skNumber: null, status: "INACTIVE" },
  { name: "OJOL ARCHERY CLUB", skNumber: null, status: "INACTIVE" },
  { name: "OTW ARCHERY CLUB", skNumber: "007/PENGCAB-GARUT/IX/2021", status: "ACTIVE" },
  { name: "NGAJAGO ARCHERY CLUB", skNumber: "009/01/FESPATI-PENGCAB-GARUT/XI/2021", status: "ACTIVE" },
  { name: "JEMPARING GARUT CLUB", skNumber: null, status: "INACTIVE" },
  { name: "DADANG JAYA ARCHERY", skNumber: "010/01/FESPATI-PENGCAB-GARUT/XI/2021", status: "ACTIVE" },
  { name: "RUMAH ARCHERY GARUT ( RAGA )", skNumber: null, status: "INACTIVE" },
  { name: "BBB", skNumber: "013/01/FESPATI-PENGCAB-GARUT/XI/2021", status: "ACTIVE" },
  { name: "D'RAAS STABLE", skNumber: "015/KEP-FESPATI-PCGRT/SKEP/I/2023", status: "ACTIVE" },
  { name: "KAHFI ARCHERY", skNumber: "016/KEP-FESPATI-PCGRT/SKEP/I/2023", status: "ACTIVE" },
  { name: "WALID IBRAHIM SUNNAH SPORT (WISS)", skNumber: "017/KEP-FESPATI-PCGRT/SKEP/11/2024", status: "ACTIVE" },
  { name: "AL AQSHA", skNumber: "018/KEP-FESPATI-PCGRT/SKEP/11/2024", status: "ACTIVE" },
  { name: "SUDIRMAN ARCHERY", skNumber: "019/KEP-FESPATI-PCGRT/SKEP/II/2024", status: "ACTIVE" }
];

async function seedClubs() {
  console.log("Memulai seeding data klub FESPATI Garut...");
  let countAdded = 0;
  for (const club of clubsToSeed) {
    const existing = await db.query.fespatiClubs.findFirst({
      where: (table, { eq }) => eq(table.name, club.name)
    });
    if (!existing) {
      await db.insert(fespatiClubs).values(club);
      countAdded++;
      console.log(`[+] Klub ditambahkan: ${club.name}`);
    } else {
      console.log(`[-] Klub sudah ada: ${club.name}`);
    }
  }
  console.log(`Seeding selesai. ${countAdded} klub baru ditambahkan.`);
  process.exit(0);
}

seedClubs().catch(err => {
  console.error("Gagal melakukan seeding:", err);
  process.exit(1);
});
