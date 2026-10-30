import { Hono } from "hono";
import { finAuthRouter } from "./auth";
import { finOrganizationsRouter } from "./organizations";
import { finBudgetsRouter } from "./budgets";
import { finExpensesRouter } from "./expenses";
import { finFeesRouter } from "./fees";
import { finIncomeRouter } from "./income";
import { finJournalsRouter } from "./journals";
import { finReportsRouter } from "./reports";
import { finReconciliationsRouter } from "./reconciliations";

export const financeRouter = new Hono();

// Mount Seluruh Sub-Router Modul Keuangan Sangsakala
financeRouter.route("/auth", finAuthRouter);
financeRouter.route("/organizations", finOrganizationsRouter);
financeRouter.route("/budgets", finBudgetsRouter);
financeRouter.route("/expenses", finExpensesRouter);
financeRouter.route("/fees", finFeesRouter);
financeRouter.route("/income", finIncomeRouter);
financeRouter.route("/journals", finJournalsRouter);
financeRouter.route("/reports", finReportsRouter);
financeRouter.route("/reconciliations", finReconciliationsRouter);

// Root Ping
financeRouter.get("/", (c) => {
  return c.json({
    service: "sangsakala-finance-api",
    status: "active",
    version: "1.0.0",
    description: "Sangsakala Event Financial Management & Control System Engine (SSOT PostgreSQL 16)",
  });
});
