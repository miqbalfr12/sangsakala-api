import { Hono } from "hono";
import { db } from "../../db";
import { fespatiClubs, activityLogs } from "../../db/schema";
import { eq } from "drizzle-orm";
import { requireRole } from "../../middleware/jwt";

export const clubsAdminRouter = new Hono();

// GET /admin/clubs -> Fetch all clubs
clubsAdminRouter.get("/clubs", async (c) => {
  try {
    const clubs = await db.query.fespatiClubs.findMany({
      orderBy: (clubs, { asc }) => [asc(clubs.name)],
    });
    return c.json({ success: true, data: clubs });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});

// POST /admin/clubs -> Add new club
clubsAdminRouter.post("/clubs", requireRole(["master"]), async (c) => {
  try {
    const { name, skNumber, status } = await c.req.json();
    if (!name) return c.json({ success: false, message: "Nama klub wajib diisi" }, 400);

    const [inserted] = await db.insert(fespatiClubs).values({
      name: name.trim(),
      skNumber: skNumber?.trim() || null,
      status: status || "ACTIVE",
    }).returning();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "create_club",
      userName: "Admin",
      detail: {
        clubId: inserted.id,
        name: inserted.name,
        skNumber: inserted.skNumber || null,
        status: inserted.status,
      },
    }).catch(() => {});

    return c.json({ success: true, data: inserted });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});

// PATCH /admin/clubs/:id -> Update club
clubsAdminRouter.patch("/clubs/:id", requireRole(["master"]), async (c) => {
  try {
    const id = c.req.param("id");
    const { name, skNumber, status } = await c.req.json();
    
    const updates: any = { updatedAt: new Date() };
    if (name !== undefined) updates.name = name.trim();
    if (skNumber !== undefined) updates.skNumber = skNumber.trim() || null;
    if (status !== undefined) updates.status = status;

    const [updated] = await db.update(fespatiClubs)
      .set(updates)
      .where(eq(fespatiClubs.id, id))
      .returning();

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "update_club",
      userName: "Admin",
      detail: {
        clubId: id,
        name: updated?.name,
        changedFields: Object.keys(updates).filter((k) => k !== "updatedAt"),
        newValues: {
          name: updated?.name,
          skNumber: updated?.skNumber,
          status: updated?.status,
        },
      },
    }).catch(() => {});

    return c.json({ success: true, data: updated });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});

// DELETE /admin/clubs/:id -> Delete club
clubsAdminRouter.delete("/clubs/:id", requireRole(["master"]), async (c) => {
  try {
    const id = c.req.param("id");

    // Fetch nama klub sebelum dihapus untuk dicatat di log
    const existing = await db.query.fespatiClubs.findFirst({
      where: eq(fespatiClubs.id, id),
    });

    await db.delete(fespatiClubs).where(eq(fespatiClubs.id, id));

    // Audit Trail
    await db.insert(activityLogs).values({
      action: "delete_club",
      userName: "Admin",
      detail: {
        clubId: id,
        name: existing?.name || "-",
        skNumber: existing?.skNumber || null,
        status: existing?.status || "-",
      },
    }).catch(() => {});

    return c.json({ success: true, message: "Klub berhasil dihapus" });
  } catch (err: any) {
    return c.json({ success: false, message: err.message }, 500);
  }
});
