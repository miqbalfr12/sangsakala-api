import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import {
  finTransactions,
  finExpenseRequests,
  finBudgets,
  finAccounts,
  finJournals,
  events,
} from "../../db/schema";
import { eq, and, sql, desc } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finExpensesRouter = new Hono();

finExpensesRouter.use("*", requireFinAuth);

// Helper: Penomoran Dokumen Otomatis (Format: EXP-[ORG]-[TAHUN]-[0000X])
async function generateExpenseNumber(orgCode: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `EXP-${orgCode.toUpperCase()}-${year}-`;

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

// Helper: Penomoran Dokumen Jurnal Otomatis (Format: JRN-[ORG]-[TAHUN]-[0000X])
async function generateJournalNumber(orgCode: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `JRN-${orgCode.toUpperCase()}-${year}-`;

  const [latest] = await db
    .select({ num: finJournals.journalNumber })
    .from(finJournals)
    .where(sql`${finJournals.journalNumber} LIKE ${prefix + "%"}`)
    .orderBy(desc(finJournals.journalNumber))
    .limit(1);

  let seq = 1;
  if (latest && latest.num) {
    const parts = latest.num.split("-");
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(lastSeq)) seq = lastSeq + 1;
  }

  return `${prefix}${seq.toString().padStart(5, "0")}`;
}

// 1. GET /api/finance/expenses (Daftar seluruh pengajuan pengeluaran)
finExpensesRouter.get("/", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const statusFilter = c.req.query("status"); // WAITING_APPROVAL | READY_TO_PAY | PAID | dsb
  const eventIdFilter = c.req.query("eventId") || payload.activeEventId;

  let query = db
    .select({
      transaction: finTransactions,
      expenseDetail: finExpenseRequests,
      budget: {
        id: finBudgets.id,
        categoryName: finBudgets.categoryName,
      },
      account: {
        id: finAccounts.id,
        bankName: finAccounts.bankName,
        accountNumber: finAccounts.accountNumber,
      },
    })
    .from(finTransactions)
    .innerJoin(finExpenseRequests, eq(finTransactions.id, finExpenseRequests.transactionId))
    .leftJoin(finBudgets, eq(finTransactions.budgetId, finBudgets.id))
    .leftJoin(finAccounts, eq(finTransactions.accountId, finAccounts.id))
    .where(eq(finTransactions.organizationId, payload.organizationId))
    .orderBy(desc(finTransactions.createdAt));

  const list = await query;

  // Filter jika ada status atau eventId
  let filtered = list;
  if (statusFilter) {
    filtered = filtered.filter((item) => item.transaction.status === statusFilter);
  }
  if (eventIdFilter) {
    filtered = filtered.filter((item) => item.transaction.eventId === eventIdFilter);
  }

  // Jika user adalah role 'applicant', hanya tampilkan pengajuan miliknya sendiri
  if (payload.activeRole === "applicant") {
    filtered = filtered.filter((item) => item.transaction.createdById === payload.userId);
  }

  return c.json({ success: true, data: filtered });
});

// 2. POST /api/finance/expenses (Submit Pengajuan Pengeluaran Baru)
const createExpenseSchema = z.object({
  budgetId: z.string().uuid("Pos anggaran (budget) wajib dipilih"),
  requestedAmount: z.number().positive("Nominal pengajuan harus lebih besar dari 0"),
  vendorName: z.string().optional(),
  destinationBank: z.string().min(2, "Nama bank tujuan wajib diisi"),
  destinationAccount: z.string().min(3, "Nomor rekening tujuan wajib diisi"),
  destinationHolder: z.string().min(2, "Nama pemilik rekening tujuan wajib diisi"),
  notes: z.string().min(3, "Uraian kebutuhan wajib diisi"),
  invoiceFileUrl: z.string().optional(),
  eventId: z.string().uuid().optional().nullable(),
});

finExpensesRouter.post("/", requireFinRole(["applicant", "treasurer", "org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = createExpenseSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const {
    budgetId,
    requestedAmount,
    vendorName,
    destinationBank,
    destinationAccount,
    destinationHolder,
    notes,
    invoiceFileUrl,
    eventId,
  } = parse.data;

  // 1. Cek Pos Anggaran
  const [budget] = await db
    .select()
    .from(finBudgets)
    .where(and(eq(finBudgets.id, budgetId), eq(finBudgets.organizationId, payload.organizationId)))
    .limit(1);

  if (!budget) {
    return c.json({ success: false, message: "Pos anggaran tidak ditemukan" }, 404);
  }

  const allocated = parseFloat(budget.allocatedAmount);
  const committed = parseFloat(budget.committedAmount);
  const actual = parseFloat(budget.actualPaidAmount);
  const remaining = allocated - (committed + actual);

  let isOverBudgetWarning = false;
  if (requestedAmount > remaining) {
    isOverBudgetWarning = true;
  }

  const txNumber = await generateExpenseNumber(payload.activeRole.substring(0, 3) || "FIN");

  // 2. Transaksi Atomik
  const result = await db.transaction(async (tx) => {
    const [txRecord] = await tx
      .insert(finTransactions)
      .values({
        organizationId: payload.organizationId,
        eventId: eventId || budget.eventId || payload.activeEventId || null,
        transactionNumber: txNumber,
        transactionType: "EXPENSE",
        sourceType: "LOGISTICS",
        budgetId: budget.id,
        amount: requestedAmount.toString(),
        transactionDate: new Date(),
        status: "WAITING_APPROVAL",
        paymentMethod: "TRANSFER_MANUAL",
        notes,
        createdById: payload.userId,
      })
      .returning();

    const [expDetail] = await tx
      .insert(finExpenseRequests)
      .values({
        transactionId: txRecord.id,
        vendorName: vendorName || null,
        destinationBank: destinationBank.toUpperCase(),
        destinationAccount,
        destinationHolder,
        requestedAmount: requestedAmount.toString(),
        invoiceFileUrl: invoiceFileUrl || null,
      })
      .returning();

    return { txRecord, expDetail };
  });

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: result.txRecord.eventId,
    userId: payload.userId,
    action: "SUBMIT",
    entityName: "fin_transactions",
    entityId: result.txRecord.id,
    newData: { transaction: result.txRecord, expenseDetail: result.expDetail },
    reason: isOverBudgetWarning ? "Catatan: Pengajuan melebihi sisa pagu anggaran (Over-budget warning)" : undefined,
  });

  return c.json(
    {
      success: true,
      message: "Pengajuan berhasil diserahkan ke antrean persetujuan Ketua/Approver",
      isOverBudgetWarning,
      data: result,
    },
    201
  );
});

// 3. POST /api/finance/expenses/:id/decision (Keputusan Otorisasi Ketua / Approver)
const decisionSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT", "REQUEST_REVISION"]),
  approvedAmount: z.number().positive().optional(),
  reason: z.string().min(3, "Catatan / alasan keputusan wajib dicantumkan"),
});

finExpensesRouter.post("/:id/decision", requireFinRole(["approver", "org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const txId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const parse = decisionSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { decision, approvedAmount, reason } = parse.data;

  // 1. Ambil transaksi & rincian pengeluaran
  const [txRecord] = await db
    .select()
    .from(finTransactions)
    .where(and(eq(finTransactions.id, txId), eq(finTransactions.organizationId, payload.organizationId)))
    .limit(1);

  if (!txRecord) {
    return c.json({ success: false, message: "Transaksi tidak ditemukan" }, 404);
  }

  if (txRecord.status !== "WAITING_APPROVAL") {
    return c.json(
      { success: false, message: `Transaksi tidak dalam status menunggu persetujuan (Status saat ini: ${txRecord.status})` },
      400
    );
  }

  // 🛡️ ANTI-FRAUD RULE #1: Pengaju ≠ Approver (Dilarang Self-Approval)
  if (txRecord.createdById === payload.userId) {
    return c.json(
      { success: false, message: "Pelanggaran Integritas: Pengaju tidak diperbolehkan meng-approve pengajuannya sendiri!" },
      403
    );
  }

  const [expDetail] = await db
    .select()
    .from(finExpenseRequests)
    .where(eq(finExpenseRequests.transactionId, txId))
    .limit(1);

  if (decision === "REJECT") {
    await db.transaction(async (tx) => {
      await tx
        .update(finTransactions)
        .set({ status: "REJECTED", approvedById: payload.userId })
        .where(eq(finTransactions.id, txId));

      await tx
        .update(finExpenseRequests)
        .set({ rejectionReason: reason })
        .where(eq(finExpenseRequests.transactionId, txId));
    });

    await recordFinAudit({
      organizationId: payload.organizationId,
      eventId: txRecord.eventId,
      userId: payload.userId,
      action: "REJECT",
      entityName: "fin_transactions",
      entityId: txId,
      reason,
    });

    return c.json({ success: true, message: "Pengajuan pengeluaran ditolak", status: "REJECTED" });
  }

  if (decision === "REQUEST_REVISION") {
    await db.transaction(async (tx) => {
      await tx
        .update(finTransactions)
        .set({ status: "DRAFT" }) // Kembali ke draft untuk direvisi
        .where(eq(finTransactions.id, txId));

      await tx
        .update(finExpenseRequests)
        .set({ revisionNotes: reason })
        .where(eq(finExpenseRequests.transactionId, txId));
    });

    await recordFinAudit({
      organizationId: payload.organizationId,
      eventId: txRecord.eventId,
      userId: payload.userId,
      action: "REQUEST_REVISION",
      entityName: "fin_transactions",
      entityId: txId,
      reason,
    });

    return c.json({ success: true, message: "Permintaan revisi telah dikirim ke pengaju", status: "REVISION_REQUIRED" });
  }

  // JIKA APPROVE:
  const finalApprovedAmount = approvedAmount || parseFloat(expDetail.requestedAmount);

  // 🛡️ ANTI-FRAUD RULE #2: Nominal disetujui tidak boleh melebihi nominal pengajuan
  if (finalApprovedAmount > parseFloat(expDetail.requestedAmount)) {
    return c.json(
      { success: false, message: "Nominal persetujuan tidak boleh lebih besar dari nominal yang diajukan" },
      422
    );
  }

  await db.transaction(async (tx) => {
    // 1. Update status transaksi menjadi READY_TO_PAY & kunci nominal
    await tx
      .update(finTransactions)
      .set({
        status: "READY_TO_PAY",
        amount: finalApprovedAmount.toString(),
        approvedById: payload.userId,
      })
      .where(eq(finTransactions.id, txId));

    await tx
      .update(finExpenseRequests)
      .set({ approvedAmount: finalApprovedAmount.toString() })
      .where(eq(finExpenseRequests.transactionId, txId));

    // 2. Kunci komitmen pagu anggaran (committedAmount)
    if (txRecord.budgetId) {
      await tx
        .update(finBudgets)
        .set({
          committedAmount: sql`${finBudgets.committedAmount} + ${finalApprovedAmount}`,
        })
        .where(eq(finBudgets.id, txRecord.budgetId));
    }
  });

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: txRecord.eventId,
    userId: payload.userId,
    action: "APPROVE",
    entityName: "fin_transactions",
    entityId: txId,
    newData: { approvedAmount: finalApprovedAmount, status: "READY_TO_PAY" },
    reason,
  });

  return c.json({
    success: true,
    message: "Pengajuan disetujui! Status kini 'READY TO PAY' dan siap dieksekusi Bendahara.",
    status: "READY_TO_PAY",
    approvedAmount: finalApprovedAmount,
  });
});

// 4. POST /api/finance/expenses/:id/pay (Eksekusi Pembayaran Riil oleh Bendahara)
const paySchema = z.object({
  accountId: z.string().uuid("Rekening sumber pembayaran wajib dipilih"),
  paymentReference: z.string().min(2, "Nomor referensi / bukti transfer bank wajib diisi"),
  proofFileUrl: z.string().min(5, "Tautan file bukti transfer riil wajib diunggah"),
  paidAmount: z.number().positive(),
  notes: z.string().optional(),
});

finExpensesRouter.post("/:id/pay", requireFinRole(["treasurer", "org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const txId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const parse = paySchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { accountId, paymentReference, proofFileUrl, paidAmount, notes } = parse.data;

  // 1. Ambil transaksi & rincian
  const [txRecord] = await db
    .select()
    .from(finTransactions)
    .where(and(eq(finTransactions.id, txId), eq(finTransactions.organizationId, payload.organizationId)))
    .limit(1);

  if (!txRecord) {
    return c.json({ success: false, message: "Transaksi tidak ditemukan" }, 404);
  }

  if (txRecord.status !== "READY_TO_PAY") {
    return c.json(
      { success: false, message: `Transaksi belum disetujui untuk dibayar (Status: ${txRecord.status})` },
      400
    );
  }

  // 🛡️ ANTI-FRAUD RULE #3: Bendahara ≠ Approver
  if (txRecord.approvedById === payload.userId) {
    return c.json(
      {
        success: false,
        message: "Pelanggaran Integritas: Pihak yang menyetujui (Approver) dilarang mengeksekusi pembayaran sendiri!",
      },
      403
    );
  }

  const [expDetail] = await db
    .select()
    .from(finExpenseRequests)
    .where(eq(finExpenseRequests.transactionId, txId))
    .limit(1);

  const approvedMax = parseFloat(expDetail.approvedAmount || txRecord.amount);

  // 🛡️ ANTI-FRAUD RULE #4: Nominal bayar dilarang melebihi nominal yang disetujui
  if (paidAmount > approvedMax) {
    return c.json(
      {
        success: false,
        message: `Pelanggaran: Nominal dibayar (Rp ${paidAmount.toLocaleString()}) melebihi nominal disetujui (Rp ${approvedMax.toLocaleString()})!`,
      },
      422
    );
  }

  // 2. Transaksi Atomik dengan Pessimistic Row Lock: Validasi Saldo, Potong Saldo, Posting Jurnal
  let sourceAccountSnapshot: any;
  try {
    await db.transaction(async (tx) => {
      // 🔒 Task S1.8: Row-Level Lock pada rekening sumber untuk mencegah double-spending race condition
      const [sourceAccount] = await tx
        .select()
        .from(finAccounts)
        .where(and(eq(finAccounts.id, accountId), eq(finAccounts.organizationId, payload.organizationId)))
        .for("update")
        .limit(1);

      if (!sourceAccount) {
        throw new Error("ERR_ACCOUNT_NOT_FOUND: Rekening sumber pembayaran tidak valid");
      }

      sourceAccountSnapshot = sourceAccount;
      const currentBalance = parseFloat(sourceAccount.currentBalance);
      if (currentBalance < paidAmount) {
        throw new Error(
          `ERR_INSUFFICIENT_BALANCE: Saldo rekening '${sourceAccount.bankName} - ${sourceAccount.accountNumber}' tidak mencukupi (Saldo: Rp ${currentBalance.toLocaleString()})`
        );
      }

      const journalNumber = await generateJournalNumber(sourceAccount.bankName.substring(0, 3) || "FIN");

      // A. Update Transaksi
      await tx
        .update(finTransactions)
        .set({
          status: "POSTED",
          accountId: sourceAccount.id,
          amount: paidAmount.toString(),
          paymentReference,
          proofFileUrl,
          paidById: payload.userId,
          notes: notes || txRecord.notes,
        })
        .where(eq(finTransactions.id, txId));

      await tx
        .update(finExpenseRequests)
        .set({ receiptFileUrl: proofFileUrl })
        .where(eq(finExpenseRequests.transactionId, txId));

      // B. Kurangi Saldo Rekening Bank/Kas
      await tx
        .update(finAccounts)
        .set({
          currentBalance: sql`${finAccounts.currentBalance} - ${paidAmount}`,
        })
        .where(eq(finAccounts.id, sourceAccount.id));

      // C. Pindahkan Budget dari Committed ke Actual
      if (txRecord.budgetId) {
        await tx
          .update(finBudgets)
          .set({
            committedAmount: sql`GREATEST(0, ${finBudgets.committedAmount} - ${approvedMax})`,
            actualPaidAmount: sql`${finBudgets.actualPaidAmount} + ${paidAmount}`,
          })
          .where(eq(finBudgets.id, txRecord.budgetId));
      }

      // D. Buat Jurnal Akuntansi Double-Entry Otomatis
      await tx.insert(finJournals).values({
        organizationId: payload.organizationId,
        eventId: txRecord.eventId,
        journalNumber,
        transactionId: txRecord.id,
        journalDate: new Date(),
        accountDebit: "Beban Operasional / Pengadaan",
        accountCredit: `${sourceAccount.bankName} - ${sourceAccount.accountNumber}`,
        amount: paidAmount.toString(),
        description: `Pengeluaran [${txRecord.transactionNumber}] - ${txRecord.notes || expDetail.vendorName}`,
      });
    });
  } catch (err: any) {
    if (err?.message?.startsWith("ERR_ACCOUNT_NOT_FOUND")) {
      return c.json({ success: false, message: err.message.replace("ERR_ACCOUNT_NOT_FOUND: ", "") }, 404);
    }
    if (err?.message?.startsWith("ERR_INSUFFICIENT_BALANCE")) {
      return c.json({ success: false, message: err.message.replace("ERR_INSUFFICIENT_BALANCE: ", "") }, 400);
    }
    throw err;
  }

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: txRecord.eventId,
    userId: payload.userId,
    action: "PAY",
    entityName: "fin_transactions",
    entityId: txId,
    newData: {
      status: "POSTED",
      paidAmount,
      accountId: sourceAccount.id,
      journalNumber,
      paymentReference,
    },
    reason: `Pembayaran lunas via ${sourceAccount.bankName}`,
  });

  return c.json({
    success: true,
    message: "Pembayaran berhasil dieksekusi, saldo kas terpotong, dan jurnal otomatis diposting!",
    status: "POSTED",
    journalNumber,
  });
});

// 5. 🛡️ ANTI-DELETION GUARD: Larangan Keras Menghapus Transaksi Finansial
finExpensesRouter.delete("/:id", async (c) => {
  return c.json(
    {
      success: false,
      message:
        "Larangan Sistem Akuntansi (Zero-Deletion): Transaksi finansial tidak boleh dihapus! Gunakan mekanisme koreksi / jurnal balik (Reversal).",
    },
    405
  );
});
