import { queryClient } from "../db";

async function main() {
  console.log("?? Migrating coordinator columns in participants...");

  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS koordinator_whatsapp text;`;
  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS koordinator_email text;`;
  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS koordinator_klub text;`;
  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS koordinator_provinsi text;`;
  await queryClient`ALTER TABLE participants ADD COLUMN IF NOT EXISTS koordinator_kabupaten_kota text;`;

  console.log("?? Backfilling existing participants coordinator columns...");
  await queryClient`UPDATE participants SET koordinator_whatsapp = whatsapp WHERE koordinator_whatsapp IS NULL AND whatsapp IS NOT NULL;`;
  await queryClient`UPDATE participants SET koordinator_email = email WHERE koordinator_email IS NULL AND email IS NOT NULL;`;
  await queryClient`UPDATE participants SET koordinator_klub = kontingen WHERE koordinator_klub IS NULL AND kontingen IS NOT NULL;`;
  await queryClient`UPDATE participants SET koordinator_provinsi = provinsi WHERE koordinator_provinsi IS NULL AND provinsi IS NOT NULL;`;
  await queryClient`UPDATE participants SET koordinator_kabupaten_kota = kabupaten_kota WHERE koordinator_kabupaten_kota IS NULL AND kabupaten_kota IS NOT NULL;`;

  console.log("? Coordinator columns migration completed successfully!");
  process.exit(0);
}

main().catch((err) => {
  console.error("? Migration error:", err);
  process.exit(1);
});
