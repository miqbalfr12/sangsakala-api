import { Hono } from "hono";
import { db } from "../../db";
import { gasSyncLog } from "../../db/schema";
import { eq, desc } from "drizzle-orm";

export const syncRouter = new Hono();

// ==========================================
// 1. GET /admin/sync-log
// Riwayat Status Sinkronisasi GAS Historis (Read-Only)
// ==========================================
syncRouter.get("/sync-log", async (c) => {
  try {
    const logs = await db.query.gasSyncLog.findMany({
      orderBy: [desc(gasSyncLog.createdAt)],
      limit: 100,
    });

    return c.json({ success: true, logs });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 2. POST /admin/sync-log/retry/:id [DINONAKTIFKAN]
// ==========================================
syncRouter.post("/sync-log/retry/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const item = await db.query.gasSyncLog.findFirst({
      where: eq(gasSyncLog.id, id),
    });

    if (!item) {
      return c.json({ success: false, message: "Log antrean tidak ditemukan" }, 404);
    }

    // Mode Standalone PostgreSQL: dual-write ke spreadsheet dinonaktifkan permanen
    return c.json({
      success: true,
      message: "Sinkronisasi GAS telah dinonaktifkan permanen (Sistem 100% PostgreSQL).",
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3. POST /admin/sync-panitia [DINONAKTIFKAN PERMANEN - HTTP 410]
// ==========================================
syncRouter.post("/sync-panitia", async (c) => {
  return c.json({
    success: false,
    message: "Sinkronisasi Google Spreadsheet telah dinonaktifkan permanen. Manajemen panitia dikelola langsung di PostgreSQL.",
  }, 410);
});

// ==========================================
// 4. POST /admin/sync-participants [DINONAKTIFKAN PERMANEN - HTTP 410]
// ==========================================
syncRouter.post("/sync-participants", async (c) => {
  return c.json({
    success: false,
    message: "Sinkronisasi Google Spreadsheet telah dinonaktifkan permanen. Pendaftaran atlet dikelola langsung di PostgreSQL.",
  }, 410);
});

// ==========================================
// 5. POST /admin/sync-sheet [DINONAKTIFKAN PERMANEN - HTTP 410]
// ==========================================
syncRouter.post("/sync-sheet", async (c) => {
  return c.json({
    success: false,
    message: "Sinkronisasi Google Spreadsheet telah dinonaktifkan permanen.",
  }, 410);
});
