import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import { finBudgets, events } from "../../db/schema";
import { eq, and } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finBudgetsRouter = new Hono();

finBudgetsRouter.use("*", requireFinAuth);

// 1. GET /api/finance/budgets (Daftar pos anggaran & penyerapan dana)
finBudgetsRouter.get("/", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const eventIdQuery = c.req.query("eventId") || payload.activeEventId;

  let query = db.select().from(finBudgets).where(eq(finBudgets.organizationId, payload.organizationId));
  if (eventIdQuery) {
    query = db
      .select()
      .from(finBudgets)
      .where(and(eq(finBudgets.organizationId, payload.organizationId), eq(finBudgets.eventId, eventIdQuery))) as any;
  }

  const budgets = await query;

  const enriched = budgets.map((b) => {
    const allocated = parseFloat(b.allocatedAmount);
    const committed = parseFloat(b.committedAmount);
    const actual = parseFloat(b.actualPaidAmount);
    const remaining = allocated - (committed + actual);
    const percentUsed = allocated > 0 ? ((committed + actual) / allocated) * 100 : 0;

    return {
      ...b,
      allocatedNumber: allocated,
      committedNumber: committed,
      actualNumber: actual,
      remainingNumber: remaining,
      percentageUsed: Math.min(100, Math.round(percentUsed * 10) / 10),
      isOverBudget: remaining < 0,
    };
  });

  return c.json({ success: true, data: enriched });
});

// 2. POST /api/finance/budgets (Buat pos anggaran baru)
const createBudgetSchema = z.object({
  categoryName: z.string().min(2, "Nama pos budget wajib diisi"),
  allocatedAmount: z.number().positive("Pagu anggaran harus lebih besar dari 0"),
  eventId: z.string().uuid().optional().nullable(),
  notes: z.string().optional(),
});

finBudgetsRouter.post("/", requireFinRole(["org_admin", "approver", "treasurer"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = createBudgetSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { categoryName, allocatedAmount, eventId, notes } = parse.data;

  const [newBudget] = await db
    .insert(finBudgets)
    .values({
      organizationId: payload.organizationId,
      eventId: eventId || payload.activeEventId || null,
      categoryName: categoryName.trim(),
      allocatedAmount: allocatedAmount.toString(),
      notes: notes || null,
    })
    .returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: eventId || payload.activeEventId || null,
    userId: payload.userId,
    action: "CREATE",
    entityName: "fin_budgets",
    entityId: newBudget.id,
    newData: newBudget,
  });

  return c.json({ success: true, message: "Pos anggaran berhasil dibuat", data: newBudget }, 201);
});

// 3. PATCH /api/finance/budgets/:id (Penyesuaian pagu anggaran dengan audit trail)
const updateBudgetSchema = z.object({
  allocatedAmount: z.number().positive(),
  reason: z.string().min(5, "Alasan penyesuaian pagu anggaran wajib dicantumkan"),
});

finBudgetsRouter.patch("/:id", requireFinRole(["org_admin", "approver"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const budgetId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const parse = updateBudgetSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const [existing] = await db
    .select()
    .from(finBudgets)
    .where(and(eq(finBudgets.id, budgetId), eq(finBudgets.organizationId, payload.organizationId)))
    .limit(1);

  if (!existing) {
    return c.json({ success: false, message: "Pos anggaran tidak ditemukan" }, 404);
  }

  const [updated] = await db
    .update(finBudgets)
    .set({
      allocatedAmount: parse.data.allocatedAmount.toString(),
    })
    .where(eq(finBudgets.id, budgetId))
    .returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: existing.eventId,
    userId: payload.userId,
    action: "APPROVE",
    entityName: "fin_budgets",
    entityId: budgetId,
    previousData: existing,
    newData: updated,
    reason: parse.data.reason,
  });

  return c.json({ success: true, message: "Pagu anggaran berhasil diperbarui", data: updated });
});
