import { db, queryClient } from "../src/db";
import { sql } from "drizzle-orm";

async function main() {
  const res = await db.execute(sql`
    SELECT 
      count(*) as total, 
      count(nisn) as has_nisn, 
      count(*) FILTER (WHERE nisn IS NOT NULL AND trim(nisn) != '' AND nisn != '-') as filled_nisn 
    FROM participants
  `);
  console.log("NISN Stats:", res);

  const samples = await db.execute(sql`
    SELECT name, nisn, asal_sekolah 
    FROM participants 
    WHERE nisn IS NOT NULL AND trim(nisn) != '' AND nisn != '-'
    LIMIT 10
  `);
  console.log("Filled NISN Samples:", samples);

  const allCategories = await db.execute(sql`
    SELECT ec.name as category_name, count(p.nisn) FILTER (WHERE p.nisn IS NOT NULL AND trim(p.nisn) != '' AND p.nisn != '-') as filled_count
    FROM participant_categories pc
    JOIN participants p ON pc.participant_id = p.id
    JOIN event_categories ec ON pc.category_id = ec.id
    GROUP BY ec.name
  `);
  console.log("Per Category NISN:", allCategories);

  await queryClient.end();
}

main().catch(console.error);
