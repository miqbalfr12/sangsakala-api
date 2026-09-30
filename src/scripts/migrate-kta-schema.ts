import { queryClient, db } from "../db";
import { events, ktaMembers, paymentTransactions } from "../db/schema";
import { eq } from "drizzle-orm";
import membersData from "../../../sangsakala-web/src/lib/data/fespati-garut-members.json";

function parseDateDDMMYYYY(dateStr: string): string | null {
  if (!dateStr || !dateStr.includes("/")) return null;
  const parts = dateStr.trim().split("/");
  if (parts.length !== 3) return null;
  const day = parts[0].padStart(2, "0");
  const month = parts[1].padStart(2, "0");
  const year = parts[2];
  return `${year}-${month}-${day}`;
}

async function runMigration() {
  console.log("🚀 Starting KTA & Payment Gateway schema migration...");

  // 1. ALTER events table
  console.log("1️⃣ Updating events table...");
  await queryClient`
    ALTER TABLE events 
    ADD COLUMN IF NOT EXISTS kta_requirement text NOT NULL DEFAULT 'NOT_REQUIRED',
    ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'MANUAL',
    ADD COLUMN IF NOT EXISTS evaluation_tag_label text;
  `;
  console.log("   ✅ events table columns verified/added.");

  // 2. CREATE kta_members table
  console.log("2️⃣ Creating kta_members table if not exists...");
  await queryClient`
    CREATE TABLE IF NOT EXISTS kta_members (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kta_number text UNIQUE,
      name text NOT NULL,
      email text,
      whatsapp text,
      birth_date date,
      gender text,
      foto_url text,
      kontingen text,
      provinsi text,
      kabupaten_kota text,
      alamat text,
      nisn text,
      asal_sekolah text,
      valid_from date,
      valid_until date,
      membership_duration text NOT NULL DEFAULT '1_TAHUN',
      member_role text NOT NULL DEFAULT 'ANGGOTA',
      status text NOT NULL DEFAULT 'PENDING_PAYMENT',
      approved_by text,
      approved_at timestamp with time zone,
      rejection_reason text,
      notes text,
      created_at timestamp with time zone NOT NULL DEFAULT now(),
      updated_at timestamp with time zone NOT NULL DEFAULT now()
    );
  `;
  await queryClient`CREATE INDEX IF NOT EXISTS idx_kta_members_status ON kta_members(status);`;
  await queryClient`CREATE INDEX IF NOT EXISTS idx_kta_members_name ON kta_members(name);`;
  console.log("   ✅ kta_members table created.");

  // 3. CREATE payment_transactions table
  console.log("3️⃣ Creating payment_transactions table if not exists...");
  await queryClient`
    CREATE TABLE IF NOT EXISTS payment_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_number text NOT NULL UNIQUE,
      transaction_type text NOT NULL,
      participant_id uuid REFERENCES participants(id) ON DELETE SET NULL,
      kta_member_id uuid REFERENCES kta_members(id) ON DELETE SET NULL,
      event_id uuid REFERENCES events(id) ON DELETE SET NULL,
      order_id text,
      amount integer NOT NULL,
      currency text NOT NULL DEFAULT 'IDR',
      payment_method text NOT NULL DEFAULT 'DOKU_CHECKOUT',
      payment_channel text,
      doku_token_id text,
      doku_payment_url text,
      doku_expired_date timestamp with time zone,
      doku_request_id text,
      status text NOT NULL DEFAULT 'PENDING',
      webhook_payload jsonb,
      webhook_received_at timestamp with time zone,
      paid_at timestamp with time zone,
      created_at timestamp with time zone NOT NULL DEFAULT now(),
      updated_at timestamp with time zone NOT NULL DEFAULT now()
    );
  `;
  await queryClient`CREATE INDEX IF NOT EXISTS idx_payment_tx_invoice ON payment_transactions(invoice_number);`;
  await queryClient`CREATE INDEX IF NOT EXISTS idx_payment_tx_status ON payment_transactions(status);`;
  await queryClient`CREATE INDEX IF NOT EXISTS idx_payment_tx_order_id ON payment_transactions(order_id);`;
  console.log("   ✅ payment_transactions table created.");

  // 4. Update active event scoring-day-selekcab-garut-2026
  console.log("4️⃣ Configuring scoring-day-selekcab-garut-2026 event...");
  const updateEventResult = await queryClient`
    UPDATE events
    SET 
      payment_method = 'PAYMENT_GATEWAY',
      kta_requirement = 'HYBRID',
      evaluation_tag_label = 'SELEKCAB'
    WHERE slug = 'scoring-day-selekcab-garut-2026'
    RETURNING id, slug, payment_method, kta_requirement, evaluation_tag_label;
  `;
  if (updateEventResult.length > 0) {
    console.log("   ✅ Event scoring-day-selekcab-garut-2026 updated:", updateEventResult[0]);
  } else {
    console.log("   ℹ️ Event scoring-day-selekcab-garut-2026 not found in this database, skipping event config update.");
  }

  // 5. Seed / Migrate 163 members from JSON
  console.log(`5️⃣ Seeding ${membersData.length} members from JSON into kta_members...`);
  let inserted = 0;
  let updated = 0;

  for (const m of membersData) {
    const ktaNumber = m.nia ? String(m.nia).trim() : null;
    if (!ktaNumber) continue;

    const validUntil = parseDateDDMMYYYY(m.masaBerlaku);
    const isAktif = m.status === "AKTIF";
    const status = isAktif ? "ACTIVE" : "EXPIRED";

    let role = "ANGGOTA";
    const jab = (m.jabatan || "").toLowerCase();
    if (jab.includes("ketua")) {
      role = "KETUA";
    } else if (jab.includes("sekretaris")) {
      role = "SEKRETARIS_UMUM";
    } else if (jab && jab !== "anggota") {
      role = "PENGURUS";
    }

    const cleanPhone = m.noTelp ? m.noTelp.replace(/[^0-9]/g, "") : null;

    const res = await queryClient`
      INSERT INTO kta_members (
        kta_number,
        name,
        kontingen,
        provinsi,
        kabupaten_kota,
        valid_until,
        member_role,
        status,
        whatsapp,
        notes
      ) VALUES (
        ${ktaNumber},
        ${m.nama.trim()},
        ${m.klub || null},
        'Jawa Barat',
        ${m.pengcab ? m.pengcab.replace("KABUPATEN ", "").trim() : "Garut"},
        ${validUntil},
        ${role},
        ${status},
        ${cleanPhone},
        'Migrasi dari fespati-garut-members.json'
      )
      ON CONFLICT (kta_number) DO UPDATE SET
        name = EXCLUDED.name,
        kontingen = EXCLUDED.kontingen,
        valid_until = EXCLUDED.valid_until,
        member_role = EXCLUDED.member_role,
        status = EXCLUDED.status,
        whatsapp = COALESCE(kta_members.whatsapp, EXCLUDED.whatsapp),
        updated_at = now()
      RETURNING (xmax = 0) AS is_insert;
    `;

    if (res[0]?.is_insert) {
      inserted++;
    } else {
      updated++;
    }
  }

  console.log(`   ✅ Migration completed! Inserted: ${inserted}, Updated: ${updated}, Total: ${membersData.length}`);
  process.exit(0);
}

runMigration().catch((err) => {
  console.error("❌ Migration failed:", err);
  process.exit(1);
});
