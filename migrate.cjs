const postgres = require('postgres');
const sql = postgres(process.env.DATABASE_URL || 'postgresql://postgres:Baelz12@localhost:5432/sangsakala');
async function run() {
  console.log("Creating fespati_clubs...");
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS fespati_clubs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL UNIQUE,
    status text NOT NULL DEFAULT 'ACTIVE',
    sk_number text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
  )`);
  try {
    await sql.unsafe(`ALTER TABLE kta_members ADD COLUMN club_id uuid`);
    console.log('Added club_id');
  } catch(e) {
    console.log('club_id column might already exist');
  }
  console.log("Done");
  process.exit(0);
}
run();
