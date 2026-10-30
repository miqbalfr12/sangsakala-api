import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import {
  finTransactions,
  finFeeSubmissions,
  finBudgets,
  finAccounts,
  finJournals,
} from "../../db/schema";
import { eq, and, sql, desc } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finFeesRouter = new Hono();

finFeesRouter.use("*", requireFinAuth);

// Helper: Penomoran Dokumen Fee (FEE-[ORG]-[TAHUN]-[0000X])
async function generateFeeNumber(orgCode: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `FEE-${orgCode.toUpperCase()}-${year}-`;

  const [latest] = await db
    .select({ num: finTransactions.transactionNumber })
    .from(finTransactions)
    .where(sql`${finTransactions.transactionNumber} LIKE ${prefix + "%"}`)
    .orderBy(desc(finTransactions.transactionNumber))
    .limit(1);

  let seq = 1;
  if (latest && latest.num) {
    const parts = latest.num.split("-");
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(lastSeq)) seq = lastSeq + 1;
  }

  return `${prefix}${seq.toString().padStart(5, "0")}`;
}

// 1. GET /api/finance/fees (Daftar seluruh pengajuan honorarium wasit & panitia)
finFeesRouter.get("/", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const eventIdFilter = c.req.query("eventId") || payload.activeEventId;

  let query = db
    .select({
      transaction: finTransactions,
      feeDetail: finFeeSubmissions,
      budget: {
        id: finBudgets.id,
        categoryName: finBudgets.categoryName,
      },
    })
    .from(finTransactions)
    .innerJoin(finFeeSubmissions, eq(finTransactions.id, finFeeSubmissions.transactionId))
    .leftJoin(finBudgets, eq(finTransactions.budgetId, finBudgets.id))
    .where(eq(finTransactions.organizationId, payload.organizationId))
    .orderBy(desc(finTransactions.createdAt));

  const list = await query;
  let filtered = list;
  if (eventIdFilter) {
    filtered = filtered.filter((item) => item.transaction.eventId === eventIdFilter);
  }

  return c.json({ success: true, data: filtered });
});

// 2. POST /api/finance/fees (Submit Pengajuan Fee Wasit / Panitia)
const createFeeSchema = z.object({
  recipientName: z.string().min(2, "Nama penerima honor wajib diisi"),
  roleTitle: z.string().min(2, "Peran / posisi tugas lapangan wajib diisi"), // e.g. "Wasit Line", "Scorer"
  workingDays: z.number().int().positive().default(1),
  ratePerDay: z.number().positive(),
  budgetId: z.string().uuid("Pos anggaran wasit/panitia wajib dipilih"),
  eventId: z.string().uuid().optional().nullable(),
  notes: z.string().optional(),
});

finFeesRouter.post("/", requireFinRole(["applicant", "treasurer", "org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = createFeeSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { recipientName, roleTitle, workingDays, ratePerDay, budgetId, eventId, notes } = parse.data;
  const totalFee = workingDays * ratePerDay;

  const txNumber = await generateFeeNumber("FEE");

  const result = await db.transaction(async (tx) => {
    const [txRecord] = await tx
      .insert(finTransactions)
      .values({
        organizationId: payload.organizationId,
        eventId: eventId || payload.activeEventId || null,
        transactionNumber: txNumber,
        transactionType: "EXPENSE",
        sourceType: "FEE",
        budgetId,
        amount: totalFee.toString(),
        transactionDate: new Date(),
        status: "WAITING_APPROVAL",
        paymentMethod: "TRANSFER_MANUAL",
        notes: notes || `Honorarium ${roleTitle} - ${recipientName} (${workingDays} Hari)`,
        createdById: payload.userId,
      })
      .returning();

    const [feeDetail] = await tx
      .insert(finFeeSubmissions)
      .values({
        transactionId: txRecord.id,
        recipientName,
        roleTitle,
        workingDays,
        ratePerDay: ratePerDay.toString(),
        totalFee: totalFee.toString(),
      })
      .returning();

    return { txRecord, feeDetail };
  });

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: result.txRecord.eventId,
    userId: payload.userId,
    action: "SUBMIT",
    entityName: "fin_fee_submissions",
    entityId: result.feeDetail.id,
    newData: result,
  });

  return c.json(
    {
      success: true,
      message: `Pengajuan honorarium ${recipientName} (${roleTitle}) sebesar Rp ${totalFee.toLocaleString()} berhasil diajukan`,
      data: result,
    },
    201
  );
});
