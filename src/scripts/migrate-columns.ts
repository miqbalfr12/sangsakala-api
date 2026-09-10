import { queryClient } from "../db";

async function main() {
  console.log("🔄 Migrating database columns...");

  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS koordinator_name text;`;
  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS registration_type text DEFAULT 'Individu';`;
  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS total_price integer DEFAULT 0;`;
  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS is_free_bypass boolean NOT NULL DEFAULT false;`;

  await queryClient`ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS price integer NOT NULL DEFAULT 185000;`;
  await queryClient`UPDATE event_categories SET price = 65000 WHERE is_official = true OR slug ILIKE '%official%';`;
  await queryClient`UPDATE event_categories SET price = 10000 WHERE slug ILIKE '%demo%';`;

  console.log("✅ Migration completed successfully!");
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Migration error:", err);
  process.exit(1);
});
