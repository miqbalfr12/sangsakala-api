import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import { finJournals, finTransactions, finAccounts } from "../../db/schema";
import { eq, and, sql, desc } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finJournalsRouter = new Hono();

finJournalsRouter.use("*", requireFinAuth);

// 1. GET /api/finance/journals (Daftar seluruh buku jurnal transaksi)
finJournalsRouter.get("/", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const eventIdFilter = c.req.query("eventId") || payload.activeEventId;

  let query = db
    .select()
    .from(finJournals)
    .where(eq(finJournals.organizationId, payload.organizationId))
    .orderBy(desc(finJournals.journalDate));

  let journals = await query;
  if (eventIdFilter) {
    journals = journals.filter((j) => j.eventId === eventIdFilter);
  }

  return c.json({ success: true, data: journals });
});

// 2. POST /api/finance/journals/:id/reverse (Jurnal Balik / Reversal - Anti-Delete Accounting)
const reversalSchema = z.object({
  reason: z.string().min(5, "Alasan pembatalan / jurnal balik wajib dicantumkan"),
});

finJournalsRouter.post("/:id/reverse", requireFinRole(["approver", "org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const journalId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const parse = reversalSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { reason } = parse.data;

  // 1. Ambil jurnal sumber
  const [sourceJrn] = await db
    .select()
    .from(finJournals)
    .where(and(eq(finJournals.id, journalId), eq(finJournals.organizationId, payload.organizationId)))
    .limit(1);

  if (!sourceJrn) {
    return c.json({ success: false, message: "Jurnal tidak ditemukan" }, 404);
  }

  if (sourceJrn.isReversal) {
    return c.json({ success: false, message: "Jurnal ini sudah merupakan jurnal pembalik (reversal)" }, 400);
  }

  const year = new Date().getFullYear();
  const revJournalNumber = `REV-${sourceJrn.journalNumber}-${Date.now().toString().slice(-4)}`;

  // 2. Transaksi Atomik: Buat Jurnal Balik (Tukar Debit & Kredit) & Tandai Transaksi Asal
  const result = await db.transaction(async (tx) => {
    // A. Buat record jurnal balik
    const [revJrn] = await tx
      .insert(finJournals)
      .values({
        organizationId: sourceJrn.organizationId,
        eventId: sourceJrn.eventId,
        journalNumber: revJournalNumber,
        transactionId: sourceJrn.transactionId,
        journalDate: new Date(),
        accountDebit: sourceJrn.accountCredit, // Ditukar
        accountCredit: sourceJrn.accountDebit, // Ditukar
        amount: sourceJrn.amount,
        description: `KOREKSI/REVERSAL [${sourceJrn.journalNumber}]: ${reason}`,
        isReversal: true,
        reversedJournalId: sourceJrn.id,
      })
      .returning();

    // B. Update status transaksi menjadi CANCELLED
    await tx
      .update(finTransactions)
      .set({
        status: "CANCELLED",
        notes: sql`${finTransactions.notes} || ' [DIBATALKAN: ' || ${reason} || ']'`,
      })
      .where(eq(finTransactions.id, sourceJrn.transactionId));

    return revJrn;
  });

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: sourceJrn.eventId,
    userId: payload.userId,
    action: "REVERSE",
    entityName: "fin_journals",
    entityId: journalId,
    newData: result,
    reason,
  });

  return c.json({
    success: true,
    message: `Jurnal balik ${revJournalNumber} berhasil dibukukan. Transaksi ditandai CANCELLED.`,
    data: result,
  });
});
