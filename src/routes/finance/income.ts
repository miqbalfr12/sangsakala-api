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
  paymentTransactions,
  participants,
  participantCategories,
  eventCategories,
} from "../../db/schema";
import { eq, and, sql, desc, inArray, isNull, or } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finIncomeRouter = new Hono();

function parseToDate(val: any): Date {
  if (!val) return new Date();
  if (val instanceof Date) return val;
  const d = new Date(val);
  return isNaN(d.getTime()) ? new Date() : d;
}

// Helper: Penomoran Dokumen Pemasukan (INC-[ORG]-[TAHUN]-[0000X])
async function generateIncomeNumber(orgCode: string): Promise<string> {
  const year = new Date().getFullYear();
  const cleanCode = orgCode.replace(/[^a-zA-Z0-9]/g, "").substring(0, 4).toUpperCase() || "FIN";
  const prefix = `INC-${cleanCode}-${year}-`;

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
  const cleanCode = orgCode.replace(/[^a-zA-Z0-9]/g, "").substring(0, 4).toUpperCase() || "FIN";
  const prefix = `JRN-${cleanCode}-${year}-`;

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
      event: {
        id: events.id,
        name: events.name,
      },
    })
    .from(finTransactions)
    .leftJoin(finAccounts, eq(finTransactions.accountId, finAccounts.id))
    .leftJoin(events, eq(finTransactions.eventId, events.id))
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
      message: `Pemasukan dana sebesar Rp ${amount.toLocaleString("id-ID")} berhasil dibukukan!`,
      data: result,
    },
    201
  );
});

// 3. POST /api/finance/income/sync-registrations (Sinkronisasi Seluruh Transaksi Pendaftaran Riil)
finIncomeRouter.post(
  "/sync-registrations",
  requireFinAuth,
  requireFinRole(["treasurer", "org_admin"]),
  async (c) => {
    const payload = c.get("finPayload") as FinTokenPayload;
    const body = await c.req.json().catch(() => ({}));
    const eventIdFilter = body.eventId || payload.activeEventId;

    // 1. Ambil seluruh event yang terhubung dengan organisasi ini
    const eventOrgs = await db
      .select({ eventId: finEventOrganizations.eventId })
      .from(finEventOrganizations)
      .where(eq(finEventOrganizations.organizationId, payload.organizationId));

    let eventIds = eventOrgs.map((e) => e.eventId);

    if (eventIdFilter && eventIds.includes(eventIdFilter)) {
      eventIds = [eventIdFilter];
    }

    if (eventIds.length === 0) {
      // Fallback: Jika belum di-link di finEventOrganizations, cari semua event yang ada di database
      const allEvents = await db.select({ id: events.id }).from(events);
      eventIds = allEvents.map((e) => e.id);
    }

    if (eventIds.length === 0) {
      return c.json({ success: false, message: "Tidak ada event turnamen yang ditemukan." }, 404);
    }

    // 2. Ambil rekening penampung organisasi
    const orgAccounts = await db
      .select()
      .from(finAccounts)
      .where(
        and(
          eq(finAccounts.organizationId, payload.organizationId),
          eq(finAccounts.status, "active")
        )
      );

    if (orgAccounts.length === 0) {
      return c.json(
        {
          success: false,
          message: "Belum ada rekening kas atau bank aktif terdaftar pada organisasi ini. Tambahkan rekening terlebih dahulu.",
        },
        400
      );
    }

    const targetAccount = orgAccounts.find((a) => a.accountType === "BANK") || orgAccounts[0];

    // 3. Ambil seluruh referensi order yang SUDAH tercatat di finTransactions agar idempotent
    const existingTx = await db
      .select({ ref: finTransactions.paymentReference })
      .from(finTransactions)
      .where(
        and(
          eq(finTransactions.organizationId, payload.organizationId),
          eq(finTransactions.transactionType, "INCOME")
        )
      );

    const existingRefSet = new Set(existingTx.map((t) => t.ref).filter(Boolean));

    let syncedCount = 0;
    let totalSyncedAmount = 0;
    let alreadySyncedCount = 0;

    // Ambil nama event map
    const allEventRecords = await db
      .select({ id: events.id, name: events.name })
      .from(events)
      .where(inArray(events.id, eventIds));
    const eventNameMap = new Map(allEventRecords.map((e) => [e.id, e.name]));

    const currentYear = new Date().getFullYear();

    // Dapatkan base counter untuk penomoran
    const [latestTx] = await db
      .select({ num: finTransactions.transactionNumber })
      .from(finTransactions)
      .where(sql`${finTransactions.transactionNumber} LIKE ${`INC-REG-${currentYear}-%`}`)
      .orderBy(desc(finTransactions.transactionNumber))
      .limit(1);

    let incSeq = 1;
    if (latestTx?.num) {
      const parts = latestTx.num.split("-");
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq)) incSeq = lastSeq + 1;
    }

    const [latestJrn] = await db
      .select({ num: finJournals.journalNumber })
      .from(finJournals)
      .where(sql`${finJournals.journalNumber} LIKE ${`JRN-REG-${currentYear}-%`}`)
      .orderBy(desc(finJournals.journalNumber))
      .limit(1);

    let jrnSeq = 1;
    if (latestJrn?.num) {
      const parts = latestJrn.num.split("-");
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq)) jrnSeq = lastSeq + 1;
    }

    // A. Sinkronisasi dari paymentTransactions (Gateway DOKU SUCCESS)
    const gatewayTxs = await db
      .select({
        id: paymentTransactions.id,
        orderId: paymentTransactions.orderId,
        eventId: paymentTransactions.eventId,
        amount: paymentTransactions.amount,
        paymentChannel: paymentTransactions.paymentChannel,
        createdAt: paymentTransactions.createdAt,
      })
      .from(paymentTransactions)
      .where(
        and(
          inArray(paymentTransactions.eventId, eventIds),
          eq(paymentTransactions.status, "SUCCESS")
        )
      )
      .orderBy(paymentTransactions.createdAt);

    // Ambil mapping nama pembayar dari participants
    const partsForGateway = await db
      .select({
        orderId: participants.orderId,
        name: participants.name,
        koordinatorName: participants.koordinatorName,
      })
      .from(participants)
      .where(inArray(participants.eventId, eventIds));

    const payerMap = new Map<string, string>();
    for (const p of partsForGateway) {
      if (p.orderId && !payerMap.has(p.orderId)) {
        payerMap.set(p.orderId, p.koordinatorName || p.name || "Peserta");
      }
    }

    for (const gTx of gatewayTxs) {
      if (existingRefSet.has(gTx.orderId)) {
        alreadySyncedCount++;
        continue;
      }

      const amt = Number(gTx.amount);
      if (amt <= 0) continue;

      const payer = payerMap.get(gTx.orderId) || "Peserta Turnamen";
      const eventName = eventNameMap.get(gTx.eventId) || "Turnamen";
      const txNumber = `INC-REG-${currentYear}-${(incSeq++).toString().padStart(5, "0")}`;
      const jrnNumber = `JRN-REG-${currentYear}-${(jrnSeq++).toString().padStart(5, "0")}`;
      const gDate = parseToDate(gTx.createdAt);

      await db.transaction(async (tx) => {
        const [txRecord] = await tx
          .insert(finTransactions)
          .values({
            organizationId: payload.organizationId,
            eventId: gTx.eventId,
            transactionNumber: txNumber,
            transactionType: "INCOME",
            sourceType: "REGISTRATION",
            accountId: targetAccount.id,
            amount: amt.toString(),
            transactionDate: gDate,
            status: "POSTED",
            paymentMethod: "GATEWAY",
            paymentReference: gTx.orderId,
            notes: `Tiket [${eventName}] - ${payer} (${gTx.paymentChannel || "DOKU Gateway"})`,
            createdById: payload.userId,
            approvedById: payload.userId,
            paidById: payload.userId,
          })
          .returning();

        await tx.insert(finJournals).values({
          organizationId: payload.organizationId,
          eventId: gTx.eventId,
          journalNumber: jrnNumber,
          transactionId: txRecord.id,
          journalDate: gDate,
          accountDebit: `${targetAccount.bankName} - ${targetAccount.accountNumber}`,
          accountCredit: "Pendapatan Pendaftaran Peserta (Gateway)",
          amount: amt.toString(),
          description: `Penerimaan Pendaftaran [${txNumber}] - ${payer}`,
        });
      });

      existingRefSet.add(gTx.orderId);
      syncedCount++;
      totalSyncedAmount += amt;
    }

    // B. Sinkronisasi dari Pendaftaran Manual / Direct (LUNAS di participantCategories)
    const manualOrders = await db
      .select({
        orderId: participants.orderId,
        eventId: participants.eventId,
        payerName: sql<string>`COALESCE(${participants.koordinatorName}, ${participants.name}, 'Peserta')`,
        calculatedAmount: sql<number>`COALESCE(SUM(${eventCategories.price}), 0)::integer`,
        recordedPrice: sql<number>`COALESCE(MAX(${participants.totalPrice}), 0)::integer`,
        verifiedAt: sql<Date | null>`MAX(${participantCategories.paymentVerifiedAt})`,
        createdAt: sql<Date>`MIN(${participants.createdAt})`,
        categoryCount: sql<number>`COUNT(${participantCategories.id})::integer`,
      })
      .from(participants)
      .innerJoin(participantCategories, eq(participantCategories.participantId, participants.id))
      .innerJoin(eventCategories, eq(eventCategories.id, participantCategories.categoryId))
      .where(
        and(
          inArray(participants.eventId, eventIds),
          eq(participantCategories.paymentStatus, "LUNAS"),
          or(
            eq(participantCategories.isFreePass, false),
            isNull(participantCategories.isFreePass)
          )
        )
      )
      .groupBy(participants.orderId, participants.eventId, participants.koordinatorName, participants.name)
      .orderBy(sql`MIN(${participants.createdAt}) ASC`);

    for (const mOrder of manualOrders) {
      if (existingRefSet.has(mOrder.orderId)) {
        alreadySyncedCount++;
        continue;
      }

      const amt =
        mOrder.calculatedAmount > 0
          ? mOrder.calculatedAmount
          : mOrder.recordedPrice > 0
          ? mOrder.recordedPrice
          : 0;

      if (amt <= 0) continue;

      const eventName = eventNameMap.get(mOrder.eventId) || "Turnamen";
      const txNumber = `INC-REG-${currentYear}-${(incSeq++).toString().padStart(5, "0")}`;
      const jrnNumber = `JRN-REG-${currentYear}-${(jrnSeq++).toString().padStart(5, "0")}`;
      const txDate = parseToDate(mOrder.verifiedAt || mOrder.createdAt);

      await db.transaction(async (tx) => {
        const [txRecord] = await tx
          .insert(finTransactions)
          .values({
            organizationId: payload.organizationId,
            eventId: mOrder.eventId,
            transactionNumber: txNumber,
            transactionType: "INCOME",
            sourceType: "REGISTRATION",
            accountId: targetAccount.id,
            amount: amt.toString(),
            transactionDate: txDate,
            status: "POSTED",
            paymentMethod: "TRANSFER_MANUAL",
            paymentReference: mOrder.orderId,
            notes: `Tiket [${eventName}] - ${mOrder.payerName} (${mOrder.categoryCount} Kategori)`,
            createdById: payload.userId,
            approvedById: payload.userId,
            paidById: payload.userId,
          })
          .returning();

        await tx.insert(finJournals).values({
          organizationId: payload.organizationId,
          eventId: mOrder.eventId,
          journalNumber: jrnNumber,
          transactionId: txRecord.id,
          journalDate: txDate,
          accountDebit: `${targetAccount.bankName} - ${targetAccount.accountNumber}`,
          accountCredit: "Pendapatan Pendaftaran Peserta (Manual)",
          amount: amt.toString(),
          description: `Penerimaan Pendaftaran [${txNumber}] - ${mOrder.payerName}`,
        });
      });

      existingRefSet.add(mOrder.orderId);
      syncedCount++;
      totalSyncedAmount += amt;
    }

    // 4. Update Saldo Berjalan Rekening Penampung
    if (totalSyncedAmount > 0) {
      await db
        .update(finAccounts)
        .set({
          currentBalance: sql`${finAccounts.currentBalance} + ${totalSyncedAmount}`,
        })
        .where(eq(finAccounts.id, targetAccount.id));
    }

    await recordFinAudit({
      organizationId: payload.organizationId,
      eventId: eventIdFilter || null,
      userId: payload.userId,
      action: "POST",
      entityName: "fin_transactions",
      entityId: targetAccount.id,
      newData: { syncedCount, totalSyncedAmount, alreadySyncedCount },
      reason: `Sinkronisasi data pembayaran tiket pendaftaran turnamen (${syncedCount} transaksi baru)`,
    });

    return c.json({
      success: true,
      message: `Sinkronisasi pendaftaran sukses! ${syncedCount} transaksi berhasil dibukukan (${alreadySyncedCount} sudah tercatat).`,
      data: {
        syncedCount,
        totalSyncedAmount,
        alreadySyncedCount,
        accountName: `${targetAccount.bankName} - ${targetAccount.accountNumber}`,
      },
    });
  }
);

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
  paymentMethod: "DOKU_JOKUL" | "MANUAL" | "GATEWAY";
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

    // IDEMPOTENCY GUARD: Hindari dobel pencatatan bila webhook di-retry oleh payment gateway
    const [existing] = await db
      .select({ id: finTransactions.id })
      .from(finTransactions)
      .where(
        and(
          eq(finTransactions.organizationId, orgId),
          eq(finTransactions.paymentReference, params.paymentReference)
        )
      )
      .limit(1);

    if (existing) {
      console.log(`ℹ️ [FinAutoJournal]: Transaksi ${params.paymentReference} sudah tercatat di sistem keuangan, lewati.`);
      return;
    }

    // 2. Cari akun penampung dana untuk event ini (atau akun bank default organisasi)
    let [targetAccount] = await db
      .select()
      .from(finAccounts)
      .where(and(eq(finAccounts.organizationId, orgId), eq(finAccounts.eventId, params.eventId)))
      .limit(1);

    if (!targetAccount) {
      const orgAccounts = await db
        .select()
        .from(finAccounts)
        .where(and(eq(finAccounts.organizationId, orgId), eq(finAccounts.status, "active")));
      targetAccount = orgAccounts.find((a) => a.accountType === "BANK") || orgAccounts[0];
    }

    if (!targetAccount) {
      console.warn(`⚠️ [FinAutoJournal]: Tidak ada rekening aktif untuk organisasi ${orgId}.`);
      return;
    }

    const txNumber = await generateIncomeNumber(targetAccount.bankName.substring(0, 3) || "REG");
    const jrnNumber = await generateJournalNumber(targetAccount.bankName.substring(0, 3) || "REG");
    const normMethod =
      params.paymentMethod === "DOKU_JOKUL" || params.paymentMethod === "GATEWAY"
        ? "GATEWAY"
        : "TRANSFER_MANUAL";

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
          paymentMethod: normMethod,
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
      const mdrFee = params.gatewayFee || (normMethod === "GATEWAY" ? 4440 : 0);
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
