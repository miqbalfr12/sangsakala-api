import { db } from "./src/db";
import { sql } from "drizzle-orm";

try {
  await db.execute(sql`
    ALTER TABLE participants 
    ADD COLUMN IF NOT EXISTS foto_cutout_url TEXT,
    ADD COLUMN IF NOT EXISTS foto_cutout_source TEXT;
  `);
  console.log("Migration complete");
  process.exit(0);
} catch (err) {
  console.error("Migration error:", err);
  process.exit(1);
}
