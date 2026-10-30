import { Hono } from "hono";
import { z } from "zod";
import { db } from "../../db";
import {
  finTransactions,
  finAccounts,
  finJournals,
  finOrganizations,
  finEventOrganizations,
  events,
} from "../../db/schema";
import { eq, and, sql, desc } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finIncomeRouter = new Hono();

// Helper: Penomoran Dokumen Pemasukan (INC-[ORG]-[TAHUN]-[0000X])
async function generateIncomeNumber(orgCode: string): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `INC-${orgCode.toUpperCase()}-${year}-`;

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

// Helper: Penomoran Jurnal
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

// 1. GET /api/finance/income (Daftar riwayat pemasukan dana)
finIncomeRouter.get("/", requireFinAuth, async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const eventIdFilter = c.req.query("eventId") || payload.activeEventId;
  const sourceTypeFilter = c.req.query("sourceType");

  let query = db
    .select({
      transaction: finTransactions,
      account: {
        id: finAccounts.id,
        bankName: finAccounts.bankName,
        accountNumber: finAccounts.accountNumber,
        accountHolder: finAccounts.accountHolder,
      },
    })
    .from(finTransactions)
    .leftJoin(finAccounts, eq(finTransactions.accountId, finAccounts.id))
    .where(
      and(
        eq(finTransactions.organizationId, payload.organizationId),
        eq(finTransactions.transactionType, "INCOME")
      )
    )
    .orderBy(desc(finTransactions.transactionDate));

  let list = await query;
  if (eventIdFilter) {
    list = list.filter((item) => item.transaction.eventId === eventIdFilter);
  }
  if (sourceTypeFilter) {
    list = list.filter((item) => item.transaction.sourceType === sourceTypeFilter);
  }

  return c.json({ success: true, data: list });
});

// 2. POST /api/finance/income/manual (Input Pemasukan Manual: Sponsor, Donasi, Penjualan)
const manualIncomeSchema = z.object({
  accountId: z.string().uuid("Rekening bank / akun kas penerima wajib dipilih"),
  amount: z.number().positive("Nominal pemasukan harus lebih besar dari 0"),
  sourceType: z.enum(["SPONSOR", "DONATION", "MERCHANDISE", "REGISTRATION", "OPERATIONAL"]),
  paymentMethod: z.enum(["GATEWAY", "TRANSFER_MANUAL", "CASH"]).default("TRANSFER_MANUAL"),
  paymentReference: z.string().optional(),
  proofFileUrl: z.string().optional(),
  notes: z.string().min(3, "Keterangan sumber penerimaan dana wajib diisi"),
  eventId: z.string().uuid().optional().nullable(),
});

finIncomeRouter.post("/manual", requireFinAuth, requireFinRole(["treasurer", "org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = manualIncomeSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const {
    accountId,
    amount,
    sourceType,
    paymentMethod,
    paymentReference,
    proofFileUrl,
    notes,
    eventId,
  } = parse.data;

  // Validasi rekening tujuan penerimaan
  const [account] = await db
    .select()
    .from(finAccounts)
    .where(and(eq(finAccounts.id, accountId), eq(finAccounts.organizationId, payload.organizationId)))
    .limit(1);

  if (!account) {
    return c.json({ success: false, message: "Rekening tujuan tidak ditemukan" }, 404);
  }

  const txNumber = await generateIncomeNumber(account.bankName.substring(0, 3) || "FIN");
  const jrnNumber = await generateJournalNumber(account.bankName.substring(0, 3) || "FIN");

  // Transaksi Atomik: Catat Transaksi, Tambah Saldo Kas, Posting Jurnal
  const result = await db.transaction(async (tx) => {
    // 1. Simpan Transaksi Pemasukan
    const [txRecord] = await tx
      .insert(finTransactions)
      .values({
        organizationId: payload.organizationId,
        eventId: eventId || payload.activeEventId || null,
        transactionNumber: txNumber,
        transactionType: "INCOME",
        sourceType,
        accountId: account.id,
        amount: amount.toString(),
        transactionDate: new Date(),
        status: "POSTED",
        paymentMethod,
        paymentReference: paymentReference || null,
        proofFileUrl: proofFileUrl || null,
        notes,
        createdById: payload.userId,
        approvedById: payload.userId,
        paidById: payload.userId,
      })
      .returning();

    // 2. Tambah Saldo Rekening
    await tx
      .update(finAccounts)
      .set({
        currentBalance: sql`${finAccounts.currentBalance} + ${amount}`,
      })
      .where(eq(finAccounts.id, account.id));

    // 3. Catat Jurnal Akuntansi Double-Entry
    await tx.insert(finJournals).values({
      organizationId: payload.organizationId,
      eventId: txRecord.eventId,
      journalNumber: jrnNumber,
      transactionId: txRecord.id,
      journalDate: new Date(),
      accountDebit: `${account.bankName} - ${account.accountNumber}`,
      accountCredit: `Pendapatan [${sourceType}]`,
      amount: amount.toString(),
      description: `Penerimaan Kas [${txNumber}] - ${notes}`,
    });

    return { txRecord, journalNumber: jrnNumber };
  });

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: result.txRecord.eventId,
    userId: payload.userId,
    action: "POST",
    entityName: "fin_transactions",
    entityId: result.txRecord.id,
    newData: result,
    reason: `Penerimaan dana [${sourceType}] via ${account.bankName}`,
  });

  return c.json(
    {
      success: true,
      message: `Pemasukan dana sebesar Rp ${amount.toLocaleString()} berhasil dibukukan!`,
      data: result,
    },
    201
  );
});

/**
 * ⚡ SUB-RUTIN OTOMATIS: Pencatatan Pemasukan Tiket Pendaftaran Peserta Turnamen
 * Dipanggil dari routes/payments.ts saat pendaftaran atlet berstatus PAID
 */
export async function recordRegistrationIncome(params: {
  eventId: string;
  participantId: string;
  participantName: string;
  amount: number;
  paymentReference: string;
  paymentMethod: "DOKU_JOKUL" | "MANUAL";
  gatewayFee?: number; // e.g. Rp 4.440 MDR DOKU
}) {
  try {
    // 1. Cari organisasi pengelola event ini
    let orgId: string | null = null;
    const [eventOrg] = await db
      .select()
      .from(finEventOrganizations)
      .where(eq(finEventOrganizations.eventId, params.eventId))
      .limit(1);

    if (eventOrg?.organizationId) {
      orgId = eventOrg.organizationId;
    } else {
      // Jika event belum di-link ke organisasi, cari organisasi pertama yang aktif sebagai fallback
      const [defaultOrg] = await db.select().from(finOrganizations).limit(1);
      if (!defaultOrg) return; // Belum ada modul finance aktif
      orgId = defaultOrg.id;
    }

    // 2. Cari akun penampung dana untuk event ini (atau akun default organisasi)
    let [targetAccount] = await db
      .select()
      .from(finAccounts)
      .where(and(eq(finAccounts.organizationId, orgId), eq(finAccounts.eventId, params.eventId)))
      .limit(1);

    if (!targetAccount) {
      [targetAccount] = await db
        .select()
        .from(finAccounts)
        .where(eq(finAccounts.organizationId, orgId))
        .limit(1);
    }

    if (!targetAccount) return; // Tidak ada rekening terdaftar

    const txNumber = await generateIncomeNumber("REG");
    const jrnNumber = await generateJournalNumber("REG");

    // 3. Transaksi Atomik
    await db.transaction(async (tx) => {
      // A. Simpan Transaksi Pemasukan
      const [txRecord] = await tx
        .insert(finTransactions)
        .values({
          organizationId: orgId,
          eventId: params.eventId,
          transactionNumber: txNumber,
          transactionType: "INCOME",
          sourceType: "REGISTRATION",
          accountId: targetAccount.id,
          amount: params.amount.toString(),
          transactionDate: new Date(),
          status: "POSTED",
          paymentMethod: params.paymentMethod,
          paymentReference: params.paymentReference,
          notes: `Pendaftaran Atlet: ${params.participantName} (Ref: ${params.paymentReference})`,
        })
        .returning();

      // B. Tambah Saldo Rekening Bank/Gateway
      await tx
        .update(finAccounts)
        .set({
          currentBalance: sql`${finAccounts.currentBalance} + ${params.amount}`,
        })
        .where(eq(finAccounts.id, targetAccount.id));

      // C. Jurnal Pemasukan
      await tx.insert(finJournals).values({
        organizationId: orgId,
        eventId: params.eventId,
        journalNumber: jrnNumber,
        transactionId: txRecord.id,
        journalDate: new Date(),
        accountDebit: `${targetAccount.bankName} - ${targetAccount.accountNumber}`,
        accountCredit: "Pendapatan Pendaftaran Peserta",
        amount: params.amount.toString(),
        description: `Penerimaan Pendaftaran [${txNumber}] - ${params.participantName}`,
      });

      // D. Jika ada MDR Fee Payment Gateway, catat beban transaksi
      const mdrFee = params.gatewayFee || (params.paymentMethod === "DOKU_JOKUL" ? 4440 : 0);
      if (mdrFee > 0) {
        const feeJrnNumber = await generateJournalNumber("MDR");
        await tx.insert(finJournals).values({
          organizationId: orgId,
          eventId: params.eventId,
          journalNumber: feeJrnNumber,
          transactionId: txRecord.id,
          journalDate: new Date(),
          accountDebit: "Beban Operasional Payment Gateway (MDR)",
          accountCredit: `${targetAccount.bankName} - ${targetAccount.accountNumber}`,
          amount: mdrFee.toString(),
          description: `Biaya Transaksi Gateway [${params.paymentReference}]`,
        });

        // Kurangi saldo rekening sebesar MDR
        await tx
          .update(finAccounts)
          .set({
            currentBalance: sql`${finAccounts.currentBalance} - ${mdrFee}`,
          })
          .where(eq(finAccounts.id, targetAccount.id));
      }
    });

    console.log(`✅ [FinAutoJournal]: Pemasukan pendaftaran ${params.participantName} (Rp ${params.amount}) berhasil dijurnal.`);
  } catch (err: any) {
    console.error("⚠️ [FinAutoJournal Error]: Gagal auto-jurnal pendaftaran:", err?.message);
  }
}
