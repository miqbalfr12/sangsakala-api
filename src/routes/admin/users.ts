import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  scoreQueue,
  rankings,
  gasSyncLog,
  activityLogs,
  panitiaUsers,
  scoreRecords,
  aduanMatches,
} from "../../db/schema";
import { autoPackCategoryGBT, getNextPaymentSeq } from "../../lib/gbt";
import { enqueueGasSync } from "../../workers/gas-sync.worker";
import { verifyPanitiaAccess } from "../../lib/auth-helper";
import { eq, and, desc, asc, sql, ilike, or, count } from "drizzle-orm";
import Papa from "papaparse";
import bcrypt from "bcryptjs";
import { clearPinCache } from "../auth";
import { sortCategoriesCanonical } from "../../lib/categoryOrder";
import { sendWhatsAppMessage } from "../../lib/wabot";
import { generateBroadcastMessage } from "../../lib/broadcastTemplates";
import type { UserTokenPayload } from "../../lib/jwt";
import { invalidateViewerCache } from "../scores";
import {
  isUUID,
  notifyViewerRealtime,
  notifySocketLiveScore,
  normalizeProvince,
  cleanString,
  parseDateToISO,
  normalizeCategorySlug,
  MASTER_SPREADSHEET_ID,
  EVENT_SLUG,
} from "./_helpers";

export const usersRouter = new Hono();

// ==========================================
// 19. USER PANITIA MANAGEMENT (CRUD)
// ==========================================

// GET /admin/users - Ambil daftar panitia
usersRouter.get("/users", async (c) => {
  try {
    const q = c.req.query("q")?.toLowerCase().trim();
    const roleFilter = c.req.query("role")?.toLowerCase().trim();
    const statusFilter = c.req.query("status")?.toLowerCase().trim();

    const allUsers = await db.query.panitiaUsers.findMany({
      orderBy: [desc(panitiaUsers.createdAt)],
    });

    let filtered = allUsers.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      status: u.status,
      createdAt: u.createdAt,
    }));

    if (q) {
      filtered = filtered.filter(
        (u) => u.name.toLowerCase().includes(q) || u.role.toLowerCase().includes(q)
      );
    }

    if (roleFilter && roleFilter !== "all") {
      filtered = filtered.filter((u) => u.role.toLowerCase() === roleFilter);
    }

    if (statusFilter && statusFilter !== "all") {
      filtered = filtered.filter((u) => u.status.toLowerCase() === statusFilter);
    }

    return c.json({
      success: true,
      count: filtered.length,
      users: filtered,
    });
  } catch (error: any) {
    console.error("❌ [Get Admin Users Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// POST /admin/users - Tambah user panitia baru
usersRouter.post("/users", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { name, role, pin, status = "active" } = body;

    if (!name || !role || !pin) {
      return c.json(
        { success: false, message: "Nama, Role, dan PIN wajib diisi" },
        400
      );
    }

    const pinStr = pin.toString().trim();
    if (pinStr.length < 4) {
      return c.json(
        { success: false, message: "PIN minimal harus 4 karakter / angka" },
        400
      );
    }

    const pinHash = await bcrypt.hash(pinStr, 10);
    const validRoles = ["master", "admin", "runner_admin", "runner", "data-entry", "absen", "validasi"];
    const normalizedRole = role.toLowerCase().trim();
    if (!validRoles.includes(normalizedRole)) {
      return c.json(
        { success: false, message: `Role tidak valid. Pilihan: ${validRoles.join(", ")}` },
        400
      );
    }

    const [newUser] = await db
      .insert(panitiaUsers)
      .values({
        name: name.trim(),
        role: normalizedRole,
        pinHash,
        status: status === "inactive" ? "inactive" : "active",
      })
      .returning();

    if (!newUser) {
      return c.json({ success: false, message: "Gagal menambahkan user panitia" }, 500);
    }

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "create_panitia_user",
      userName: "Admin",
      detail: {
        userId: newUser.id,
        name: newUser.name,
        role: newUser.role,
        status: newUser.status,
      },
    });

    // Invalidate PIN cache
    clearPinCache();

    return c.json({
      success: true,
      message: `User panitia "${newUser.name}" berhasil ditambahkan`,
      user: {
        id: newUser.id,
        name: newUser.name,
        role: newUser.role,
        status: newUser.status,
        createdAt: newUser.createdAt,
      },
    });
  } catch (error: any) {
    console.error("❌ [Create Admin User Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// PATCH /admin/users/:id - Edit user panitia & reset PIN
usersRouter.patch("/users/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { name, role, status, pin } = body;

    const existing = await db.query.panitiaUsers.findFirst({
      where: eq(panitiaUsers.id, id),
    });

    if (!existing) {
      return c.json({ success: false, message: "User panitia tidak ditemukan" }, 404);
    }

    const updateData: any = {};
    if (name !== undefined) updateData.name = name.trim();
    if (role !== undefined) {
      const validRoles = ["master", "admin", "runner_admin", "runner", "data-entry", "absen", "validasi"];
      const normalizedRole = role.toLowerCase().trim();
      if (!validRoles.includes(normalizedRole)) {
        return c.json(
          { success: false, message: `Role tidak valid. Pilihan: ${validRoles.join(", ")}` },
          400
        );
      }
      updateData.role = normalizedRole;
    }
    if (status !== undefined) {
      updateData.status = status === "inactive" ? "inactive" : "active";
    }
    if (pin !== undefined && pin !== null && pin.toString().trim() !== "") {
      const pinStr = pin.toString().trim();
      if (pinStr.length < 4) {
        return c.json(
          { success: false, message: "PIN minimal harus 4 karakter / angka" },
          400
        );
      }
      updateData.pinHash = await bcrypt.hash(pinStr, 10);
    }

    const [updatedUser] = await db
      .update(panitiaUsers)
      .set(updateData)
      .where(eq(panitiaUsers.id, id))
      .returning();

    if (!updatedUser) {
      return c.json({ success: false, message: "Gagal memperbarui user panitia" }, 500);
    }

    // Invalidate PIN cache
    clearPinCache();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_panitia_user",
      userName: "Admin",
      detail: {
        userId: id,
        before: { name: existing.name, role: existing.role, status: existing.status },
        after: { name: updatedUser.name, role: updatedUser.role, status: updatedUser.status, pinUpdated: !!updateData.pinHash },
      },
    });

    return c.json({
      success: true,
      message: `User panitia "${updatedUser.name}" berhasil diperbarui`,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        role: updatedUser.role,
        status: updatedUser.status,
      },
    });
  } catch (error: any) {
    console.error("❌ [Update Admin User Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});

// DELETE /admin/users/:id - Hapus user panitia
usersRouter.delete("/users/:id", async (c) => {
  try {
    const id = c.req.param("id");

    const existing = await db.query.panitiaUsers.findFirst({
      where: eq(panitiaUsers.id, id),
    });

    if (!existing) {
      return c.json({ success: false, message: "User panitia tidak ditemukan" }, 404);
    }

    await db.delete(panitiaUsers).where(eq(panitiaUsers.id, id));

    // Invalidate PIN cache
    clearPinCache();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "delete_panitia_user",
      userName: "Admin",
      detail: {
        userId: id,
        name: existing.name,
        role: existing.role,
      },
    });

    return c.json({
      success: true,
      message: `User panitia "${existing.name}" berhasil dihapus`,
    });
  } catch (error: any) {
    console.error("❌ [Delete Admin User Error]:", error);
    return c.json({ success: false, message: error.message }, 500);
  }
});
