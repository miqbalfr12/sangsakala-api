import { Hono } from "hono";
import { cors } from "hono/cors";
import path from "path";
import { db, queryClient } from "./db";
import { events } from "./db/schema";
import { eq } from "drizzle-orm";

// Task S1.3: Fail-Fast Startup Guard - Verifikasi secrets krusial sebelum service online
const isProd = process.env.NODE_ENV === "production";
const requiredEnvVars = ["DATABASE_URL", "JWT_SECRET", "MASTER_PIN"];
for (const envKey of requiredEnvVars) {
  if (!process.env[envKey]) {
    if (isProd) {
      console.error(`[FATAL] Fail-Fast: Environment variable '${envKey}' wajib dikonfigurasi di production!`);
      process.exit(1);
    } else {
      console.warn(`[WARN] Missing '${envKey}', running with development fallback.`);
    }
  }
}

// Auto-ensure dynamic columns for event categories (isEliminasiDirect & isAduanDirect)
(async () => {
  try {
    await queryClient.unsafe(`
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS is_eliminasi_direct BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS is_aduan_direct BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE event_categories ALTER COLUMN penilaian_aduan SET DEFAULT 'Akumulasi Total Skor';
      ALTER TABLE participants ADD COLUMN IF NOT EXISTS foto_cutout_url TEXT;
      ALTER TABLE participants ADD COLUMN IF NOT EXISTS foto_cutout_source TEXT;

      CREATE TABLE IF NOT EXISTS mail_domains (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL UNIQUE,
        is_active BOOLEAN NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS mail_users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        domain_id UUID REFERENCES mail_domains(id) ON DELETE CASCADE,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        quota_bytes BIGINT,
        wa_number TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true
      );
      CREATE TABLE IF NOT EXISTS mail_aliases (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        domain_id UUID REFERENCES mail_domains(id) ON DELETE CASCADE,
        source_email TEXT NOT NULL,
        destination_email TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT true
      );

      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS gender TEXT NOT NULL DEFAULT 'All';
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS max_age INTEGER;
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS target_face_type TEXT NOT NULL DEFAULT 'RING_6';
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS inner_bullseye_val INTEGER DEFAULT 6;
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS score_range_min INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS score_range_max INTEGER NOT NULL DEFAULT 6;
      ALTER TABLE event_categories ADD COLUMN IF NOT EXISTS rambahan_aduan_config JSONB;

      ALTER TABLE aduan_matches ADD COLUMN IF NOT EXISTS finalized_rambahan INTEGER DEFAULT 2;
      ALTER TABLE aduan_matches ADD COLUMN IF NOT EXISTS is_early_finalized BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE aduan_matches ADD COLUMN IF NOT EXISTS finalized_by TEXT;

      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml10 INTEGER DEFAULT 0;
      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml9 INTEGER DEFAULT 0;
      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml8 INTEGER DEFAULT 0;
      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml7 INTEGER DEFAULT 0;
      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml4 INTEGER DEFAULT 0;
      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml3 INTEGER DEFAULT 0;
      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml2 INTEGER DEFAULT 0;
      ALTER TABLE score_records ADD COLUMN IF NOT EXISTS jml1 INTEGER DEFAULT 0;

      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml10 INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml9 INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml8 INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml7 INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml4 INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml3 INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml2 INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE rankings ADD COLUMN IF NOT EXISTS jml1 INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE activity_logs DROP CONSTRAINT IF EXISTS activity_logs_user_id_panitia_users_id_fk;
      ALTER TABLE activity_logs ADD CONSTRAINT activity_logs_user_id_panitia_users_id_fk 
        FOREIGN KEY (user_id) REFERENCES panitia_users(id) ON DELETE SET NULL;

      -- =========================================================
      -- MODUL KEUANGAN SANGSAKALA (fin_*) - PostgreSQL 16 DDL
      -- =========================================================
      CREATE TABLE IF NOT EXISTS fin_organizations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        legal_name TEXT,
        address TEXT,
        contact_person TEXT,
        phone TEXT,
        email TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_event_organizations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES fin_organizations(id) ON DELETE RESTRICT,
        event_id UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
        role TEXT NOT NULL DEFAULT 'host',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES fin_organizations(id) ON DELETE RESTRICT,
        full_name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        phone TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_user_roles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES fin_users(id) ON DELETE CASCADE,
        organization_id UUID NOT NULL REFERENCES fin_organizations(id) ON DELETE RESTRICT,
        event_id UUID REFERENCES events(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_accounts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES fin_organizations(id) ON DELETE RESTRICT,
        event_id UUID REFERENCES events(id) ON DELETE SET NULL,
        account_type TEXT NOT NULL,
        bank_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        account_holder TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'IDR',
        current_balance NUMERIC(15,2) NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_budgets (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES fin_organizations(id) ON DELETE RESTRICT,
        event_id UUID REFERENCES events(id) ON DELETE SET NULL,
        category_name TEXT NOT NULL,
        allocated_amount NUMERIC(15,2) NOT NULL,
        committed_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        actual_paid_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_transactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES fin_organizations(id) ON DELETE RESTRICT,
        event_id UUID REFERENCES events(id) ON DELETE RESTRICT,
        transaction_number TEXT NOT NULL UNIQUE,
        transaction_type TEXT NOT NULL,
        source_type TEXT NOT NULL,
        budget_id UUID REFERENCES fin_budgets(id) ON DELETE RESTRICT,
        account_id UUID REFERENCES fin_accounts(id) ON DELETE RESTRICT,
        amount NUMERIC(15,2) NOT NULL,
        transaction_date TIMESTAMPTZ NOT NULL,
        status TEXT NOT NULL,
        payment_method TEXT NOT NULL,
        payment_reference TEXT,
        proof_file_url TEXT,
        notes TEXT,
        created_by_id UUID REFERENCES fin_users(id) ON DELETE RESTRICT,
        approved_by_id UUID REFERENCES fin_users(id) ON DELETE RESTRICT,
        paid_by_id UUID REFERENCES fin_users(id) ON DELETE RESTRICT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_expense_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        transaction_id UUID NOT NULL UNIQUE REFERENCES fin_transactions(id) ON DELETE RESTRICT,
        vendor_name TEXT,
        destination_bank TEXT NOT NULL,
        destination_account TEXT NOT NULL,
        destination_holder TEXT NOT NULL,
        requested_amount NUMERIC(15,2) NOT NULL,
        approved_amount NUMERIC(15,2),
        rejection_reason TEXT,
        revision_notes TEXT,
        invoice_file_url TEXT,
        receipt_file_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_fee_submissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        transaction_id UUID NOT NULL UNIQUE REFERENCES fin_transactions(id) ON DELETE RESTRICT,
        recipient_name TEXT NOT NULL,
        role_title TEXT NOT NULL,
        working_days INTEGER NOT NULL DEFAULT 1,
        rate_per_day NUMERIC(15,2) NOT NULL,
        total_fee NUMERIC(15,2) NOT NULL,
        signature_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_journals (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES fin_organizations(id) ON DELETE RESTRICT,
        event_id UUID REFERENCES events(id) ON DELETE RESTRICT,
        journal_number TEXT NOT NULL UNIQUE,
        transaction_id UUID NOT NULL REFERENCES fin_transactions(id) ON DELETE RESTRICT,
        journal_date TIMESTAMPTZ NOT NULL,
        account_debit TEXT NOT NULL,
        account_credit TEXT NOT NULL,
        amount NUMERIC(15,2) NOT NULL,
        description TEXT NOT NULL,
        is_reversal BOOLEAN NOT NULL DEFAULT false,
        reversed_journal_id UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_bank_reconciliations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        account_id UUID NOT NULL REFERENCES fin_accounts(id) ON DELETE RESTRICT,
        statement_date DATE NOT NULL,
        statement_balance NUMERIC(15,2) NOT NULL,
        system_balance NUMERIC(15,2) NOT NULL,
        difference_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        notes TEXT,
        closed_at TIMESTAMPTZ,
        closed_by_id UUID REFERENCES fin_users(id) ON DELETE RESTRICT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fin_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL,
        event_id UUID,
        user_id UUID NOT NULL,
        action TEXT NOT NULL,
        entity_name TEXT NOT NULL,
        entity_id UUID NOT NULL,
        previous_data JSONB,
        new_data JSONB,
        reason TEXT,
        ip_address TEXT,
        user_agent TEXT,
        timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE fin_users ADD COLUMN IF NOT EXISTS is_platform_admin BOOLEAN NOT NULL DEFAULT false;
      UPDATE fin_users SET is_platform_admin = true WHERE email IN ('superadmin@sangsakala.com');
      UPDATE fin_users SET is_platform_admin = false WHERE email = 'admin@sangsakala.com';

      -- Seed Default Organization, Superadmin, & Accounts jika belum ada
      DO $$
      DECLARE
        v_org_id UUID;
        v_user_id UUID;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM fin_users WHERE email = 'admin@sangsakala.com') THEN
          INSERT INTO fin_organizations (code, name, contact_person, email, phone)
          VALUES ('SANGSAKALA', 'Sangsakala Central Ecosystem', 'Kang Iqbal', 'admin@sangsakala.com', '0895396161325')
          ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name
          RETURNING id INTO v_org_id;

          INSERT INTO fin_users (organization_id, full_name, email, phone, password_hash)
          VALUES (v_org_id, 'Super Admin Keuangan', 'admin@sangsakala.com', '0895396161325', '$2b$10$QtV/wjQDSmVNaGmwArymRO4wseyuYKthkdQsCaz0KbMwg1v8kwQwW')
          RETURNING id INTO v_user_id;

          INSERT INTO fin_user_roles (user_id, organization_id, role)
          VALUES 
            (v_user_id, v_org_id, 'org_admin'),
            (v_user_id, v_org_id, 'approver'),
            (v_user_id, v_org_id, 'treasurer');

          INSERT INTO fin_accounts (organization_id, account_type, bank_name, account_number, account_holder, current_balance)
          VALUES 
            (v_org_id, 'BANK', 'BSI', '7123456789', 'SANGSAKALA FESPATI', 0),
            (v_org_id, 'CASH', 'KAS_TUNAI', 'CASH-01', 'Bendahara Pelaksana', 0);
        END IF;
      END $$;
    `);
    console.log("✅ [DB Migration]: Kolom Target Face, Tie-Breaker, Early Finalize, FK activity_logs, & Modul Keuangan (fin_*) siap.");
  } catch (err: any) {
    console.error("⚠️ [DB Migration Warning]:", err?.message);
  }
})();
import { authRouter } from "./routes/auth";
import { queueRouter } from "./routes/queue";
import { scoresRouter } from "./routes/scores";
import { paymentsRouter } from "./routes/payments";
import { absenRouter } from "./routes/absen";
import { adminRouter } from "./routes/admin";
import { publicEventsRouter } from "./routes/events/public";
import { adminCategoriesRouter } from "./routes/admin/categories";
import { removebgRouter } from "./routes/admin/removebg";
import { registerRouter } from "./routes/register";
import { ktaRouter } from "./routes/kta";
import { financeRouter } from "./routes/finance";
import { getActiveEvent, isUUID } from "./routes/admin/_helpers";
import { logger, paymentLogger } from "./utils/logger";
import pkg from "../package.json";

const app = new Hono();

// Middleware Global
// Winston Logger Middleware
app.use("*", async (c, next) => {
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  logger.info(`${c.req.method} ${c.req.url} - ${c.res.status} - ${ms}ms`);
});
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "x-pin", "X-Pin"],
  })
);

// Serve File Statis Foto Scorecards & Bukti (High Performance via Bun.file dengan Proteksi Path Traversal)
app.get("/uploads/*", async (c) => {
  const relativePath = c.req.path.replace(/^\/uploads\/?/, "");
  const baseUploadDir = path.resolve(process.cwd(), "uploads");
  const targetPath = path.resolve(baseUploadDir, relativePath);

  // Task S1.11: Boundary Guard - Cegah path traversal escape dari uploads/
  if (!targetPath.startsWith(baseUploadDir)) {
    return c.json({ success: false, message: "Akses ditolak" }, 403);
  }

  const file = Bun.file(targetPath);
  const exists = await file.exists();
  if (!exists) {
    return c.json({ success: false, message: "File tidak ditemukan" }, 404);
  }
  return new Response(file);
});

// Health Check & Diagnostic
const getHealthInfo = async (c: any) => {
  let dbStatus = "connected";
  try {
    await db.query.events.findFirst({
      columns: { id: true },
    });
  } catch (err: any) {
    dbStatus = `disconnected: ${err?.message || "error"}`;
  }

  return c.json({
    status: dbStatus === "connected" ? "ok" : "degraded",
    service: "sangsakala-api",
    version: pkg.version,
    database: dbStatus,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
};

app.get("/", getHealthInfo);
app.get("/health", getHealthInfo);

// Ekosistem Versions Endpoint (Cross-Project Inspection)
app.get("/versions", async (c) => {
  const projectDirs: Record<string, string[]> = {
    web: [
      "/home/sangsakala/sangsakala-web",
      "../sangsakala-web",
    ],
    score: [
      "/home/sangsakala/score-viewer-ihc",
      "../score-viewer-ihc",
      "../score-viewer",
    ],
    admin: [
      "/home/sangsakala/sangsakala-admin",
      "../sangsakala-admin",
    ],
    api: [
      "/home/sangsakala/sangsakala-api",
      ".",
    ],
    socket: [
      "/home/sangsakala/sangsakala-socket",
      "../sangsakala-socket",
    ],
    wabot: [
      "/home/sangsakala/sangsakala-wabot",
      "../sangsakala-wabot",
    ],
  };

  const results: Record<string, any> = {};

  for (const [key, candidates] of Object.entries(projectDirs)) {
    let ver = "N/A";
    let foundName = key;
    for (const dir of candidates) {
      try {
        const pkgFile = `${dir}/package.json`;
        const file = Bun.file(pkgFile);
        if (await file.exists()) {
          const json = await file.json();
          if (json.version) {
            ver = `v${json.version}`;
            foundName = json.name || key;
            break;
          }
        }
      } catch {}
    }
    results[key] = {
      name: foundName,
      version: ver,
    };
  }

  return c.json({
    success: true,
    environment: process.env.NODE_ENV || "production",
    timestamp: new Date().toISOString(),
    versions: results,
  });
});

// Helper to resolve event for public endpoints
async function resolvePublicEvent(c: any) {
  const eventParam = c.req.query("event") || c.req.query("eventSlug") || c.req.header("x-event-slug");
  const reqHost = c.req.header("x-forwarded-host") || c.req.header("host") || "";
  const reqReferer = c.req.header("referer") || "";

  let resolvedSlug = eventParam;
  if (!resolvedSlug && (reqHost || reqReferer)) {
    const targetStr = `${reqHost} ${reqReferer}`.toLowerCase();
    if (targetStr.includes("selekcab") || targetStr.includes("scoring-day") || targetStr.includes("sdsg")) {
      resolvedSlug = "scoring-day-selekcab-garut-2026";
    } else if (targetStr.includes("indonesia-horsebow-competition") || targetStr.includes("ihc")) {
      resolvedSlug = "indonesia-horsebow-competition-2026";
    }
  }

  let event = null;
  if (resolvedSlug && resolvedSlug !== "ALL") {
    const isEvUuid = isUUID(resolvedSlug);
    event = await db.query.events.findFirst({
      where: isEvUuid ? eq(events.id, resolvedSlug) : eq(events.slug, resolvedSlug.trim()),
    });
  }

  if (!event) {
    event = await getActiveEvent();
  }
  return event;
}

// Public Maintenance Status Check
app.get("/public/maintenance", async (c) => {
  try {
    const event = await resolvePublicEvent(c);

    const config = (event?.config as any) || {};
    const maintenance = config.maintenance || {
      enabled: false,
      message: "Kami sedang melakukan optimalisasi sistem dan persiapan data agar performa maksimal.",
      estimatedEndTime: "03:00 WIB",
      bypassKey: "ihc2026-vip",
    };

    return c.json({ success: true, maintenance, eventSlug: event?.slug });
  } catch (err: any) {
    return c.json({
      success: true,
      maintenance: {
        enabled: false,
        message: "Kami sedang melakukan optimalisasi sistem dan persiapan data agar performa maksimal.",
        estimatedEndTime: "03:00 WIB",
        bypassKey: "ihc2026-vip",
      },
    });
  }
});

// Public Timeline Endpoint
app.get("/public/timeline", async (c) => {
  try {
    const event = await resolvePublicEvent(c);

    const config = (event?.config as any) || {};
    let timeline = config.timeline;

    if (!Array.isArray(timeline) || timeline.length === 0) {
      timeline = [
        { no: "1", judul: "Pengumuman Pendaftaran", tanggalMulai: "01/08/2026", tanggalSelesai: "", link: "", ikon: "📢", status: "selesai", tampilDi: "semua" },
        { no: "2", judul: "Pendaftaran", tanggalMulai: "01/08/2026", tanggalSelesai: "17/09/2026", link: "", ikon: "📝", status: "berlangsung", tampilDi: "semua" },
        { no: "3", judul: "Pengumuman Hasil Pendaftaran", tanggalMulai: "10/09/2026", tanggalSelesai: "", link: "https://indonesia-horsebow-competition-2026.sangsakala.com/", ikon: "📋", status: "akan-datang", tampilDi: "semua" },
        { no: "4", judul: "Masa Sanggah Pendaftaran", tanggalMulai: "10/09/2026", tanggalSelesai: "17/09/2026", link: "", ikon: "⚖️", status: "berlangsung", tampilDi: "semua" },
        { no: "5", judul: "Technical Meeting Online", tanggalMulai: "17/09/2026", tanggalSelesai: "", link: "", ikon: "💻", status: "akan-datang", tampilDi: "semua" },
        { no: "6", judul: "Pengumuman Pasca Sanggah", tanggalMulai: "18/09/2026", tanggalSelesai: "", link: "", ikon: "📜", status: "akan-datang", tampilDi: "semua" },
        { no: "7", judul: "Pelaksanaan", tanggalMulai: "19/09/2026", tanggalSelesai: "", link: "", ikon: "🏹", status: "akan-datang", tampilDi: "semua" },
        { no: "8", judul: "Kualifikasi", tanggalMulai: "19/09/2026", tanggalSelesai: "", link: "", ikon: "🎯", status: "akan-datang", tampilDi: "semua" },
        { no: "9", judul: "Eliminasi", tanggalMulai: "19/09/2026", tanggalSelesai: "", link: "", ikon: "🏹", status: "akan-datang", tampilDi: "semua" },
        { no: "10", judul: "Aduan", tanggalMulai: "19/09/2026", tanggalSelesai: "", link: "", ikon: "⚔️", status: "akan-datang", tampilDi: "semua" },
        { no: "11", judul: "Upacara Penerimaan Piagam (UPP)", tanggalMulai: "19/09/2026", tanggalSelesai: "", link: "", ikon: "🏆", status: "akan-datang", tampilDi: "semua" },
        { no: "12", judul: "Sertifikat", tanggalMulai: "20/09/2026", tanggalSelesai: "", link: "", ikon: "🏅", status: "akan-datang", tampilDi: "semua" },
      ];
    }

    return c.json({ success: true, data: timeline });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});

// Mount Routes
app.route("/auth", authRouter);
app.route("/queue", queueRouter);
app.route("/scores", scoresRouter);
app.route("/payments", paymentsRouter);
app.route("/absen", absenRouter);
app.route("/admin/removebg", removebgRouter);
app.route("/admin/categories", adminCategoriesRouter);
app.route("/admin", adminRouter);
app.route("/events/public", publicEventsRouter);
app.route("/register", registerRouter);
app.route("/kta", ktaRouter);
app.route("/api/finance", financeRouter);
app.route("/finance", financeRouter);

// Global Error Handler
app.onError((err, c) => {
  console.error("🔥 [API Error]:", err);
  return c.json(
    {
      success: false,
      message: err.message || "Internal Server Error",
    },
    500
  );
});

// 404 Handler
app.notFound((c) => {
  return c.json(
    {
      success: false,
      message: `Route ${c.req.method} ${c.req.path} tidak ditemukan`,
    },
    404
  );
});

const PORT = parseInt(process.env.PORT || "4000");

const server = Bun.serve({
  port: PORT,
  fetch: app.fetch,
});

console.log(`🚀 [sangsakala-api] Server berjalan di http://localhost:${server.port}`);

export { app };
export default server;
