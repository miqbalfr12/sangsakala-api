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
import { eq, and, sql, inArray } from "drizzle-orm";
import { requireFinAuth, requireFinRole, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";
import { PLATFORM_SUPERADMIN_EMAILS, isUserPlatformAdmin } from "./auth";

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

// 1b. PUT /api/finance/organizations/current (Update profil organisasi)
const updateOrgSchema = z.object({
  name: z.string().min(2).optional(),
  legalName: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  contactPerson: z.string().optional().nullable(),
  phone: z.string().optional().nullable(),
  email: z.string().email().optional().nullable(),
});

finOrganizationsRouter.put("/current", requireFinRole(["org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = updateOrgSchema.safeParse(body);
  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const [updated] = await db
    .update(finOrganizations)
    .set({ ...parse.data, updatedAt: new Date() })
    .where(eq(finOrganizations.id, payload.organizationId))
    .returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    userId: payload.userId,
    action: "UPDATE",
    entityName: "fin_organizations",
    entityId: payload.organizationId,
    newData: parse.data,
  });

  return c.json({ success: true, message: "Profil organisasi berhasil diperbarui", data: updated });
});

// 1c. GET /api/finance/organizations/all (Daftar seluruh organisasi - Khusus Admin Sangsakala Finansial)
finOrganizationsRouter.get("/all", async (c) => {
  const user = c.get("finUser") as typeof finUsers.$inferSelect;
  if (!isUserPlatformAdmin(user)) {
    return c.json(
      { success: false, message: "Akses ditolak: Hanya Admin Sangsakala Finansial yang berwenang mengakses katalog seluruh organisasi" },
      403
    );
  }

  const allOrgs = await db
    .select()
    .from(finOrganizations)
    .orderBy(finOrganizations.createdAt);

  const results = await Promise.all(
    allOrgs.map(async (org) => {
      const linkedEvents = await db
        .select({
          id: events.id,
          name: events.name,
          slug: events.slug,
          status: events.status,
          role: finEventOrganizations.role,
        })
        .from(finEventOrganizations)
        .innerJoin(events, eq(finEventOrganizations.eventId, events.id))
        .where(eq(finEventOrganizations.organizationId, org.id));

      const [accCount] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(finAccounts)
        .where(eq(finAccounts.organizationId, org.id));

      return {
        ...org,
        linkedEvents,
        accountCount: accCount?.count || 0,
      };
    })
  );

  return c.json({ success: true, data: results });
});

// 1c2. GET /api/finance/organizations/my (Daftar organisasi milik user aktif)
finOrganizationsRouter.get("/my", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const user = c.get("finUser") as typeof finUsers.$inferSelect;

  if (isUserPlatformAdmin(user)) {
    const allOrgs = await db
      .select()
      .from(finOrganizations)
      .where(eq(finOrganizations.status, "active"))
      .orderBy(finOrganizations.name);
    return c.json({ success: true, data: allOrgs });
  }

  const roles = await db.select().from(finUserRoles).where(eq(finUserRoles.userId, payload.userId));
  const userOrgIds = Array.from(new Set(roles.map((r) => r.organizationId)));
  if (userOrgIds.length === 0) {
    return c.json({ success: true, data: [] });
  }

  const myOrgs = await db
    .select()
    .from(finOrganizations)
    .where(inArray(finOrganizations.id, userOrgIds))
    .orderBy(finOrganizations.name);

  return c.json({ success: true, data: myOrgs });
});

// 1d. POST /api/finance/organizations (Platform Super Admin mendaftarkan organisasi baru)
const createOrgSchema = z.object({
  code: z.string().min(2),
  name: z.string().min(2),
  legalName: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  contactPerson: z.string().optional().nullable(),
  phone: z.string().optional().nullable(),
  email: z.string().email().optional().nullable(),
});

finOrganizationsRouter.post("/", async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const user = c.get("finUser") as typeof finUsers.$inferSelect;
  if (!isUserPlatformAdmin(user)) {
    return c.json(
      { success: false, message: "Akses ditolak: Hanya Admin Sangsakala Finansial yang dapat mendaftarkan organisasi baru" },
      403
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const parse = createOrgSchema.safeParse(body);
  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { code, name, legalName, address, contactPerson, phone, email } = parse.data;

  // Cek apakah code unik
  const [existing] = await db
    .select()
    .from(finOrganizations)
    .where(eq(finOrganizations.code, code.toUpperCase().trim()))
    .limit(1);

  if (existing) {
    return c.json({ success: false, message: `Kode organisasi '${code}' sudah digunakan` }, 400);
  }

  // Insert organisasi baru
  const [newOrg] = await db
    .insert(finOrganizations)
    .values({
      code: code.toUpperCase().trim(),
      name: name.trim(),
      legalName: legalName ? legalName.trim() : null,
      address: address ? address.trim() : null,
      contactPerson: contactPerson ? contactPerson.trim() : null,
      phone: phone ? phone.trim() : null,
      email: email ? email.toLowerCase().trim() : null,
      status: "active",
    })
    .returning();

  // Inisialisasi kas operasional default untuk organisasi baru
  await db.insert(finAccounts).values({
    organizationId: newOrg.id,
    accountType: "CASH",
    bankName: "KAS_TUNAI",
    accountNumber: "CASH-01",
    accountHolder: "Kas Tunai Bendahara",
    currentBalance: "0",
    status: "active",
  });

  await recordFinAudit({
    organizationId: newOrg.id,
    userId: payload.userId,
    action: "CREATE",
    entityName: "fin_organizations",
    entityId: newOrg.id,
    newData: newOrg,
  });

  return c.json({ success: true, message: `Organisasi '${newOrg.name}' berhasil dibuat`, data: newOrg }, 201);
});

// 1e. POST /api/finance/organizations/:orgId/events (Tautkan turnamen ke organisasi)
const assignEventSchema = z.object({
  eventId: z.string().uuid(),
  role: z.enum(["host", "co-host", "sponsor"]).default("host"),
});

finOrganizationsRouter.post("/:orgId/events", async (c) => {
  const user = c.get("finUser") as typeof finUsers.$inferSelect;
  const orgId = c.req.param("orgId");
  if (!isUserPlatformAdmin(user)) {
    return c.json(
      { success: false, message: "Akses ditolak: Hanya Admin Sangsakala Finansial yang dapat menugaskan turnamen ke organisasi" },
      403
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const parse = assignEventSchema.safeParse(body);
  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { eventId, role } = parse.data;

  // Cek apakah sudah tertaut
  const [existingLink] = await db
    .select()
    .from(finEventOrganizations)
    .where(and(eq(finEventOrganizations.organizationId, orgId), eq(finEventOrganizations.eventId, eventId)))
    .limit(1);

  if (existingLink) {
    await db
      .update(finEventOrganizations)
      .set({ role })
      .where(eq(finEventOrganizations.id, existingLink.id));
    return c.json({ success: true, message: "Peran turnamen diperbarui" });
  }

  await db.insert(finEventOrganizations).values({
    organizationId: orgId,
    eventId,
    role,
  });

  return c.json({ success: true, message: "Turnamen berhasil ditautkan ke organisasi" });
});

// 1f. DELETE /api/finance/organizations/:orgId/events/:eventId (Lepas tautan turnamen)
finOrganizationsRouter.delete("/:orgId/events/:eventId", async (c) => {
  const user = c.get("finUser") as typeof finUsers.$inferSelect;
  const orgId = c.req.param("orgId");
  const eventId = c.req.param("eventId");
  if (!isUserPlatformAdmin(user)) {
    return c.json(
      { success: false, message: "Akses ditolak: Hanya Admin Sangsakala Finansial yang dapat mencabut penugasan turnamen" },
      403
    );
  }

  await db
    .delete(finEventOrganizations)
    .where(and(eq(finEventOrganizations.organizationId, orgId), eq(finEventOrganizations.eventId, eventId)));

  return c.json({ success: true, message: "Tautan turnamen berhasil dilepas" });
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

// 3b. POST /api/finance/organizations/accounts/:accountId (Update rekening kas/bank)
const updateAccountSchema = z.object({
  accountType: z.enum(["BANK", "CASH", "PAYMENT_GATEWAY"]).optional(),
  bankName: z.string().min(2).optional(),
  accountNumber: z.string().min(1).optional(),
  accountHolder: z.string().min(2).optional(),
  eventId: z.string().uuid().optional().nullable(),
});

finOrganizationsRouter.post("/accounts/:accountId", requireFinRole(["org_admin", "treasurer"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const accountId = c.req.param("accountId");
  const body = await c.req.json().catch(() => ({}));
  const parse = updateAccountSchema.safeParse(body);
  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { accountType, bankName, accountNumber, accountHolder, eventId } = parse.data;
  const updateData: any = { updatedAt: new Date() };
  if (accountType) updateData.accountType = accountType;
  if (bankName) updateData.bankName = bankName.toUpperCase();
  if (accountNumber) updateData.accountNumber = accountNumber;
  if (accountHolder) updateData.accountHolder = accountHolder;
  if (eventId !== undefined) updateData.eventId = eventId;

  const [updated] = await db
    .update(finAccounts)
    .set(updateData)
    .where(and(eq(finAccounts.id, accountId), eq(finAccounts.organizationId, payload.organizationId)))
    .returning();

  if (!updated) {
    return c.json({ success: false, message: "Rekening tidak ditemukan" }, 404);
  }

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: updated.eventId || null,
    userId: payload.userId,
    action: "UPDATE",
    entityName: "fin_accounts",
    entityId: updated.id,
    newData: updateData,
  });

  return c.json({ success: true, message: "Data rekening kas/bank berhasil diperbarui", data: updated });
});

// 4. GET /api/finance/organizations/events (Daftar seluruh event turnamen)
finOrganizationsRouter.get("/events", async (c) => {
  const allEvents = await db
    .select({
      id: events.id,
      slug: events.slug,
      name: events.name,
      status: events.status,
    })
    .from(events)
    .orderBy(events.dateStart);

  return c.json({ success: true, data: allEvents });
});

// 5. GET /api/finance/organizations/users (Daftar user & role dalam organisasi)
finOrganizationsRouter.get("/users", requireFinRole(["org_admin", "approver"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;

  const users = await db
    .select({
      id: finUsers.id,
      fullName: finUsers.fullName,
      email: finUsers.email,
      phone: finUsers.phone,
      status: finUsers.status,
      isPlatformAdmin: finUsers.isPlatformAdmin,
      createdAt: finUsers.createdAt,
    })
    .from(finUsers)
    .where(eq(finUsers.organizationId, payload.organizationId));

  const allRoles = await db
    .select()
    .from(finUserRoles)
    .where(eq(finUserRoles.organizationId, payload.organizationId));

  const allEvents = await db.select({ id: events.id, name: events.name }).from(events);
  const eventMap = new Map(allEvents.map((e) => [e.id, e.name]));

  const mapped = users.map((u) => {
    const userRoles = allRoles
      .filter((r) => r.userId === u.id)
      .map((r) => ({
        ...r,
        eventName: r.eventId ? eventMap.get(r.eventId) || "Event Tertentu" : "Seluruh Event Organisasi",
      }));
    return {
      ...u,
      roles: userRoles,
    };
  });

  return c.json({ success: true, data: mapped });
});

// 6. POST /api/finance/organizations/users (Tambah personil & tetapkan multi-role)
const addUserSchema = z.object({
  fullName: z.string().min(2),
  email: z.string().email(),
  phone: z.string().min(8),
  password: z.string().min(6),
  roles: z.array(z.enum(["approver", "treasurer", "applicant", "auditor", "org_admin"])).optional(),
  role: z.enum(["approver", "treasurer", "applicant", "auditor", "org_admin"]).optional(),
  eventId: z.string().uuid().optional().nullable(),
});

finOrganizationsRouter.post("/users", requireFinRole(["org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const body = await c.req.json().catch(() => ({}));
  const parse = addUserSchema.safeParse(body);

  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { fullName, email, phone, password, roles: reqRoles, role, eventId } = parse.data;
  const targetRoles = reqRoles && reqRoles.length > 0 ? reqRoles : role ? [role] : ["applicant"];

  // Cek apakah email sudah ada
  let [targetUser] = await db.select().from(finUsers).where(eq(finUsers.email, email.toLowerCase().trim())).limit(1);

  if (targetUser) {
    return c.json({ success: false, message: `Pengguna dengan email '${email}' sudah terdaftar` }, 400);
  }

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

  // Tambahkan role-role terpilih
  const roleValues = targetRoles.map((r) => ({
    userId: targetUser.id,
    organizationId: payload.organizationId,
    eventId: eventId || null,
    role: r,
  }));

  const insertedRoles = await db.insert(finUserRoles).values(roleValues).returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    eventId: eventId || null,
    userId: payload.userId,
    action: "CREATE",
    entityName: "fin_users",
    entityId: targetUser.id,
    newData: { email, roles: targetRoles, eventId },
  });

  return c.json(
    {
      success: true,
      message: `Akun panitia berhasil dibuat dengan peran: ${targetRoles.join(", ")}`,
      data: { ...targetUser, roles: insertedRoles },
    },
    201
  );
});

// 7. POST /api/finance/organizations/users/:userId/reset-password
finOrganizationsRouter.post("/users/:userId/reset-password", requireFinRole(["org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const caller = c.get("finUser") as typeof finUsers.$inferSelect;
  const userId = c.req.param("userId");
  const body = await c.req.json().catch(() => ({}));
  const newPassword = body.newPassword;

  if (!newPassword || typeof newPassword !== "string" || newPassword.length < 6) {
    return c.json({ success: false, message: "Kata sandi baru minimal 6 karakter" }, 400);
  }

  const [targetUser] = await db.select().from(finUsers).where(eq(finUsers.id, userId)).limit(1);
  if (!targetUser) {
    return c.json({ success: false, message: "Pengguna tidak ditemukan" }, 404);
  }

  // HARD GUARD: Cegah reset password akun Platform Admin oleh selain Platform Admin
  if (isUserPlatformAdmin(targetUser) && !isUserPlatformAdmin(caller)) {
    return c.json({
      success: false,
      message: "Akses Ditolak: Admin Organisasi tidak memiliki wewenang untuk mereset kata sandi Admin Sangsakala Finansial."
    }, 403);
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await db
    .update(finUsers)
    .set({ passwordHash, updatedAt: new Date() })
    .where(and(eq(finUsers.id, userId), eq(finUsers.organizationId, payload.organizationId)));

  await recordFinAudit({
    organizationId: payload.organizationId,
    userId: payload.userId,
    action: "UPDATE",
    entityName: "fin_users",
    entityId: userId,
    newData: { action: "RESET_PASSWORD" },
  });

  return c.json({ success: true, message: "Kata sandi pengguna berhasil diperbarui" });
});

// 8. POST /api/finance/organizations/users/:userId/status
finOrganizationsRouter.post("/users/:userId/status", requireFinRole(["org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const caller = c.get("finUser") as typeof finUsers.$inferSelect;
  const userId = c.req.param("userId");
  const body = await c.req.json().catch(() => ({}));
  const status = body.status === "inactive" ? "inactive" : "active";

  // Prevent self-deactivation
  if (userId === payload.userId && status === "inactive") {
    return c.json({ success: false, message: "Dilarang menonaktifkan akun sendiri" }, 400);
  }

  const [targetUser] = await db.select().from(finUsers).where(eq(finUsers.id, userId)).limit(1);
  if (!targetUser) {
    return c.json({ success: false, message: "Pengguna tidak ditemukan" }, 404);
  }

  // HARD GUARD: Cegah pembekuan / perubahan status akun Platform Admin oleh selain Platform Admin
  if (isUserPlatformAdmin(targetUser) && !isUserPlatformAdmin(caller)) {
    return c.json({
      success: false,
      message: "Akses Ditolak: Admin Organisasi tidak memiliki wewenang untuk membekukan akun Admin Sangsakala Finansial."
    }, 403);
  }

  await db
    .update(finUsers)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(finUsers.id, userId), eq(finUsers.organizationId, payload.organizationId)));

  await recordFinAudit({
    organizationId: payload.organizationId,
    userId: payload.userId,
    action: "UPDATE",
    entityName: "fin_users",
    entityId: userId,
    newData: { status },
  });

  return c.json({ success: true, message: `Status pengguna berhasil diubah menjadi '${status}'` });
});

// 9. POST /api/finance/organizations/users/:userId/roles
finOrganizationsRouter.post("/users/:userId/roles", requireFinRole(["org_admin"]), async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const caller = c.get("finUser") as typeof finUsers.$inferSelect;
  const userId = c.req.param("userId");
  const body = await c.req.json().catch(() => ({}));
  const { roles: reqRoles, eventId } = body;

  if (!Array.isArray(reqRoles) || reqRoles.length === 0) {
    return c.json({ success: false, message: "Wajib memilih minimal satu peran" }, 400);
  }

  const [targetUser] = await db.select().from(finUsers).where(eq(finUsers.id, userId)).limit(1);
  if (!targetUser) {
    return c.json({ success: false, message: "Pengguna tidak ditemukan" }, 404);
  }

  // HARD GUARD: Cegah pengubahan peran akun Platform Admin oleh selain Platform Admin
  if (isUserPlatformAdmin(targetUser) && !isUserPlatformAdmin(caller)) {
    return c.json({
      success: false,
      message: "Akses Ditolak: Admin Organisasi tidak memiliki wewenang untuk mengubah peran Admin Sangsakala Finansial."
    }, 403);
  }

  // Hapus role lama pada organisasi ini
  await db
    .delete(finUserRoles)
    .where(and(eq(finUserRoles.userId, userId), eq(finUserRoles.organizationId, payload.organizationId)));

  // Masukkan role-role baru
  const newRoles = reqRoles.map((r: any) => ({
    userId,
    organizationId: payload.organizationId,
    eventId: eventId || null,
    role: r,
  }));

  const inserted = await db.insert(finUserRoles).values(newRoles).returning();

  await recordFinAudit({
    organizationId: payload.organizationId,
    userId: payload.userId,
    action: "UPDATE",
    entityName: "fin_user_roles",
    entityId: userId,
    newData: { roles: reqRoles, eventId },
  });

  return c.json({ success: true, message: "Peran pengguna berhasil diperbarui", data: inserted });
});
