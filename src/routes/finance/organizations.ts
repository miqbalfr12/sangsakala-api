import { Hono } from "hono";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "../../db";
import {
  finOrganizations,
  finAccounts,
  finUsers,
  finUserRoles,
  finEventOrganizations,
  events,
} from "../../db/schema";
import { eq, and, sql } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finOrganizationsRouter = new Hono();

// Seluruh endpoint wajib terautentikasi
finOrganizationsRouter.use("*", requireFinAuth);

// 1. GET /api/finance/organizations/current (Detail organisasi aktif)
finOrganizationsRouter.get("/current", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const [org] = await db
    .select()
    .from(finOrganizations)
    .where(eq(finOrganizations.id, payload.organizationId))
    .limit(1);

  if (!org) {
    return c.json({ success: false, message: "Organisasi tidak ditemukan" }, 404);
  }

  // Ambil daftar event yang terhubung dengan organisasi ini
  const linkedEvents = await db
    .select({
      id: events.id,
      slug: events.slug,
      name: events.name,
      status: events.status,
      dateStart: events.dateStart,
      dateEnd: events.dateEnd,
      role: finEventOrganizations.role,
    })
    .from(finEventOrganizations)
    .innerJoin(events, eq(finEventOrganizations.eventId, events.id))
    .where(eq(finEventOrganizations.organizationId, org.id));

  return c.json({ success: true, data: { ...org, linkedEvents } });
});

// 2. GET /api/finance/organizations/accounts (Daftar rekening bank & kas)
finOrganizationsRouter.get("/accounts", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;

  const accounts = await db
    .select()
    .from(finAccounts)
    .where(eq(finAccounts.organizationId, payload.organizationId));

  return c.json({ success: true, data: accounts });
});

// 3. POST /api/finance/organizations/accounts (Tambah rekening bank/kas baru)
const accountSchema = z.object({
  accountType: z.enum(["BANK", "CASH", "PAYMENT_GATEWAY"]),
  bankName: z.string().min(2),
  accountNumber: z.string().min(1),
  accountHolder: z.string().min(2),
  initialBalance: z.number().nonnegative().default(0),
  eventId: z.string().uuid().optional().nullable(),
});

finOrganizationsRouter.post("/accounts", requireFinRole(["org_admin", "treasurer"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = accountSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { accountType, bankName, accountNumber, accountHolder, initialBalance, eventId } = parse.data;

  const [newAcc] = await db
    .insert(finAccounts)
    .values({
      organizationId: payload.organizationId,
      eventId: eventId || null,
      accountType,
      bankName: bankName.toUpperCase(),
      accountNumber,
      accountHolder,
      currentBalance: initialBalance.toString(),
    })
    .returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: eventId || null,
    userId: payload.userId,
    action: "CREATE",
    entityName: "fin_accounts",
    entityId: newAcc.id,
    newData: newAcc,
  });

  return c.json({ success: true, message: "Rekening / akun kas berhasil didaftarkan", data: newAcc }, 201);
});

// 4. GET /api/finance/organizations/users (Daftar user & role dalam organisasi)
finOrganizationsRouter.get("/users", requireFinRole(["org_admin", "approver"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;

  const users = await db
    .select({
      id: finUsers.id,
      fullName: finUsers.fullName,
      email: finUsers.email,
      phone: finUsers.phone,
      status: finUsers.status,
      role: finUserRoles.role,
      eventId: finUserRoles.eventId,
    })
    .from(finUsers)
    .innerJoin(finUserRoles, eq(finUsers.id, finUserRoles.userId))
    .where(eq(finUserRoles.organizationId, payload.organizationId));

  return c.json({ success: true, data: users });
});

// 5. POST /api/finance/organizations/users (Tambah personil & tetapkan role)
const addUserSchema = z.object({
  fullName: z.string().min(2),
  email: z.string().email(),
  phone: z.string().min(8),
  password: z.string().min(6),
  role: z.enum(["approver", "treasurer", "applicant", "auditor", "org_admin"]),
  eventId: z.string().uuid().optional().nullable(),
});

finOrganizationsRouter.post("/users", requireFinRole(["org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = addUserSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { fullName, email, phone, password, role, eventId } = parse.data;

  // Cek apakah email sudah ada
  let [targetUser] = await db.select().from(finUsers).where(eq(finUsers.email, email.toLowerCase().trim())).limit(1);

  if (!targetUser) {
    const passwordHash = await bcrypt.hash(password, 10);
    [targetUser] = await db
      .insert(finUsers)
      .values({
        organizationId: payload.organizationId,
        fullName,
        email: email.toLowerCase().trim(),
        phone,
        passwordHash,
      })
      .returning();
  }

  // Tambahkan role
  const [newRole] = await db
    .insert(finUserRoles)
    .values({
      userId: targetUser.id,
      organizationId: payload.organizationId,
      eventId: eventId || null,
      role,
    })
    .returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: eventId || null,
    userId: payload.userId,
    action: "CREATE",
    entityName: "fin_user_roles",
    entityId: newRole.id,
    newData: { email, role, eventId },
  });

  return c.json({ success: true, message: `User berhasil ditambahkan dengan peran '${role}'`, data: targetUser }, 201);
});
