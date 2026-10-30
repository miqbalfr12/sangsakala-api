import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import { finBankReconciliations, finAccounts, finUsers } from "../../db/schema";
import { eq, and, desc } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finReconciliationsRouter = new Hono();

finReconciliationsRouter.use("*", requireFinAuth);

// 1. GET /api/finance/reconciliations
finReconciliationsRouter.get("/", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;

  const data = await db
    .select({
      id: finBankReconciliations.id,
      accountId: finBankReconciliations.accountId,
      bankName: finAccounts.bankName,
      accountNumber: finAccounts.accountNumber,
      accountHolder: finAccounts.accountHolder,
      statementDate: finBankReconciliations.statementDate,
      statementBalance: finBankReconciliations.statementBalance,
      systemBalance: finBankReconciliations.systemBalance,
      differenceAmount: finBankReconciliations.differenceAmount,
      status: finBankReconciliations.status,
      notes: finBankReconciliations.notes,
      closedAt: finBankReconciliations.closedAt,
      closedByName: finUsers.fullName,
      createdAt: finBankReconciliations.createdAt,
    })
    .from(finBankReconciliations)
    .innerJoin(finAccounts, eq(finBankReconciliations.accountId, finAccounts.id))
    .leftJoin(finUsers, eq(finBankReconciliations.closedById, finUsers.id))
    .where(eq(finAccounts.organizationId, payload.organizationId))
    .orderBy(desc(finBankReconciliations.createdAt));

  return c.json({ success: true, data });
});

// 2. POST /api/finance/reconciliations (Buat Rekonsiliasi Baru)
const createReconcileSchema = z.object({
  accountId: z.string().uuid(),
  statementDate: z.string(), // YYYY-MM-DD
  statementBalance: z.number().nonnegative(),
  notes: z.string().optional().nullable(),
});

finReconciliationsRouter.post("/", requireFinRole(["org_admin", "treasurer"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = createReconcileSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { accountId, statementDate, statementBalance, notes } = parse.data;

  const [account] = await db
    .select()
    .from(finAccounts)
    .where(and(eq(finAccounts.id, accountId), eq(finAccounts.organizationId, payload.organizationId)))
    .limit(1);

  if (!account) {
    return c.json({ success: false, message: "Rekening tidak ditemukan" }, 404);
  }

  const systemBal = parseFloat(account.currentBalance || "0");
  const diff = statementBalance - systemBal;
  const status = Math.abs(diff) < 0.01 ? "BALANCED" : "DISCREPANCY";

  const [rec] = await db
    .insert(finBankReconciliations)
    .values({
      accountId,
      statementDate,
      statementBalance: statementBalance.toFixed(2),
      systemBalance: systemBal.toFixed(2),
      differenceAmount: diff.toFixed(2),
      status,
      notes: notes || null,
      closedAt: new Date(),
      closedById: payload.userId,
    })
    .returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: account.eventId || null,
    userId: payload.userId,
    action: "CREATE",
    entityName: "fin_bank_reconciliations",
    entityId: rec.id,
    newData: rec,
  });

  return c.json(
    {
      success: true,
      message: `Rekonsiliasi bank berhasil dicatat: Status ${status}`,
      data: rec,
    },
    201
  );
});
