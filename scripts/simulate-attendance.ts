import { db, queryClient } from "../src/db";
import { eventCategories, participantCategories, participants } from "../src/db/schema";
import { eq, inArray } from "drizzle-orm";

async function main() {
  console.log("🏹 Memulai simulasi kehadiran (90% Hadir, 10% Tidak Hadir per Kategori)...");

  const categories = await db.query.eventCategories.findMany();

  let totalUpdatedHadir = 0;
  let totalUpdatedTidakHadir = 0;

  console.log("\n------------------------------------------------------------------");
  console.log(
    "| Kategori".padEnd(25) +
      "| Total".padEnd(9) +
      "| Hadir".padEnd(9) +
      "| Tidak Hadir".padEnd(14) +
      "|"
  );
  console.log("------------------------------------------------------------------");

  for (const cat of categories) {
    // Ambil semua peserta di kategori ini
    const pcRecords = await db
      .select({
        pcId: participantCategories.id,
        participantId: participantCategories.participantId,
        name: participants.name,
      })
      .from(participantCategories)
      .innerJoin(participants, eq(participantCategories.participantId, participants.id))
      .where(eq(participantCategories.categoryId, cat.id));

    const total = pcRecords.length;
    if (total === 0) continue;

    // Hitung 10% tidak hadir (minimal 1 orang jika ada peserta)
    const absentCount = Math.max(1, Math.round(total * 0.1));
    const presentCount = total - absentCount;

    // Shuffle acak
    const shuffled = [...pcRecords].sort(() => Math.random() - 0.5);

    const absentList = shuffled.slice(0, absentCount);
    const presentList = shuffled.slice(absentCount);

    const absentIds = absentList.map((p) => p.pcId);
    const presentIds = presentList.map((p) => p.pcId);

    // Update hadir = true
    if (presentIds.length > 0) {
      await db
        .update(participantCategories)
        .set({ hadir: true })
        .where(inArray(participantCategories.id, presentIds));
    }

    // Update hadir = false
    if (absentIds.length > 0) {
      await db
        .update(participantCategories)
        .set({ hadir: false })
        .where(inArray(participantCategories.id, absentIds));
    }

    totalUpdatedHadir += presentIds.length;
    totalUpdatedTidakHadir += absentIds.length;

    console.log(
      `| ${cat.name.padEnd(23)}| ${total.toString().padEnd(7)}| ${presentIds.length
        .toString()
        .padEnd(7)}| ${absentIds.length.toString().padEnd(12)}|`
    );
  }

  console.log("------------------------------------------------------------------");
  console.log(`TOTAL KESELURUHAN: ${totalUpdatedHadir} Hadir, ${totalUpdatedTidakHadir} Tidak Hadir (Total: ${totalUpdatedHadir + totalUpdatedTidakHadir})\n`);

  await queryClient.end();
  process.exit(0);
}

main().catch((err) => {
  console.error("Error setting attendance:", err);
  process.exit(1);
});
