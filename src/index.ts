import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { db } from "./db";
import { events } from "./db/schema";
import { eq } from "drizzle-orm";
import { authRouter } from "./routes/auth";
import { queueRouter } from "./routes/queue";
import { scoresRouter } from "./routes/scores";
import { paymentsRouter } from "./routes/payments";
import { absenRouter } from "./routes/absen";
import { adminRouter } from "./routes/admin";
import { registerRouter } from "./routes/register";
import "./workers/gas-sync.worker"; // Aktifkan BullMQ background worker

const app = new Hono();

// Middleware Global
app.use("*", logger());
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

// Health Check
app.get("/", (c) => {
  return c.json({
    status: "ok",
    service: "sangsakala-api",
    version: "1.0.0",
    time: new Date().toISOString(),
  });
});

// Public Maintenance Status Check
app.get("/public/maintenance", async (c) => {
  try {
    const event = await db.query.events.findFirst({
      where: eq(events.slug, "indonesia-horsebow-competition-2026"),
    });

    const config = (event?.config as any) || {};
    const maintenance = config.maintenance || {
      enabled: false,
      message: "Kami sedang melakukan optimalisasi sistem dan persiapan data untuk Indonesia Horsebow Competition 2026 agar performa maksimal.",
      estimatedEndTime: "03:00 WIB",
      bypassKey: "ihc2026-vip",
    };

    return c.json({ success: true, maintenance });
  } catch (err: any) {
    return c.json({
      success: true,
      maintenance: {
        enabled: false,
        message: "Kami sedang melakukan optimalisasi sistem dan persiapan data untuk Indonesia Horsebow Competition 2026 agar performa maksimal.",
        estimatedEndTime: "03:00 WIB",
        bypassKey: "ihc2026-vip",
      },
    });
  }
});

// Mount Routes
app.route("/auth", authRouter);
app.route("/queue", queueRouter);
app.route("/scores", scoresRouter);
app.route("/payments", paymentsRouter);
app.route("/absen", absenRouter);
app.route("/admin", adminRouter);
app.route("/register", registerRouter);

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

console.log(`🚀 [sangsakala-api] Server berjalan di http://localhost:${PORT}`);

export default {
  port: PORT,
  fetch: app.fetch,
};
