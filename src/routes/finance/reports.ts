import { Hono } from "hono";
import { db } from "../../db";
import {
  finTransactions,
  finAccounts,
  finBudgets,
  finJournals,
} from "../../db/schema";
import { eq, and, sql } from "drizzle-orm";
import { requireFinAuth, FinTokenPayload } from "../../middleware/finAuth";

export const finReportsRouter = new Hono();

finReportsRouter.use("*", requireFinAuth);

// 1. GET /api/finance/reports/summary (Ringkasan Eksekutif Keuangan)
finReportsRouter.get("/summary", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const eventIdFilter = c.req.query("eventId") || payload.activeEventId;

  // A. Total Saldo Seluruh Rekening Kas/Bank
  const accounts = await db
    .select()
    .from(finAccounts)
    .where(eq(finAccounts.organizationId, payload.organizationId));

  const totalBalance = accounts.reduce((acc, a) => acc + parseFloat(a.currentBalance), 0);

  // B. Total Pemasukan & Pengeluaran
  let txList = await db
    .select()
    .from(finTransactions)
    .where(eq(finTransactions.organizationId, payload.organizationId));

  if (eventIdFilter) {
    txList = txList.filter((tx) => tx.eventId === eventIdFilter);
  }

  let totalIncome = 0;
  let totalExpense = 0;
  let countWaitingApproval = 0;
  let countReadyToPay = 0;
  let totalReadyToPayNominal = 0;

  for (const tx of txList) {
    const amt = parseFloat(tx.amount);
    if (tx.transactionType === "INCOME" && tx.status === "POSTED") {
      totalIncome += amt;
    } else if (tx.transactionType === "EXPENSE" && tx.status === "POSTED") {
      totalExpense += amt;
    }

    if (tx.status === "WAITING_APPROVAL") {
      countWaitingApproval += 1;
    }
    if (tx.status === "READY_TO_PAY") {
      countReadyToPay += 1;
      totalReadyToPayNominal += amt;
    }
  }

  // C. Pagu Anggaran vs Realisasi
  let budgets = await db
    .select()
    .from(finBudgets)
    .where(eq(finBudgets.organizationId, payload.organizationId));

  if (eventIdFilter) {
    budgets = budgets.filter((b) => b.eventId === eventIdFilter);
  }

  const totalAllocatedBudget = budgets.reduce((acc, b) => acc + parseFloat(b.allocatedAmount), 0);
  const totalCommittedBudget = budgets.reduce((acc, b) => acc + parseFloat(b.committedAmount), 0);
  const totalPaidBudget = budgets.reduce((acc, b) => acc + parseFloat(b.actualPaidAmount), 0);

  return c.json({
    success: true,
    data: {
      totalBalance,
      totalIncome,
      totalExpense,
      netCashFlow: totalIncome - totalExpense,
      pendingQueue: {
        waitingApprovalCount: countWaitingApproval,
        readyToPayCount: countReadyToPay,
        readyToPayNominal: totalReadyToPayNominal,
      },
      budgetOverview: {
        totalAllocated: totalAllocatedBudget,
        totalCommitted: totalCommittedBudget,
        totalPaid: totalPaidBudget,
        totalRemaining: totalAllocatedBudget - (totalCommittedBudget + totalPaidBudget),
        burnRatePercentage:
          totalAllocatedBudget > 0
            ? Math.round(((totalCommittedBudget + totalPaidBudget) / totalAllocatedBudget) * 100)
            : 0,
      },
      accountsCount: accounts.length,
    },
  });
});
