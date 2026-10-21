import { Hono } from "hono";
import { cors } from "hono/cors";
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
    `);
    console.log("✅ [DB Migration]: Kolom Target Face, Tie-Breaker, Early Finalize, & FK activity_logs siap.");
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
import { removebgRouter } from "./routes/admin/removebg";
import { registerRouter } from "./routes/register";
import { ktaRouter } from "./routes/kta";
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

// Serve File Statis Foto Scorecards & Bukti (High Performance via Bun.file)
app.get("/uploads/*", async (c) => {
  const filePath = c.req.path.replace(/^\//, "");
  const file = Bun.file(filePath);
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
app.route("/admin", adminRouter);
app.route("/register", registerRouter);
app.route("/kta", ktaRouter);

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
