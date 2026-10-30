import { Hono } from "hono";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "../../db";
import { finOrganizations, finUsers, finUserRoles, events } from "../../db/schema";
import { eq, and, inArray } from "drizzle-orm";
import { signFinToken, requireFinAuth, FinTokenPayload } from "../../middleware/finAuth";
import { recordFinAudit } from "./_audit";

export const finAuthRouter = new Hono();

export const PLATFORM_SUPERADMIN_EMAILS = [
  "superadmin@sangsakala.com",
];

export function isUserPlatformAdmin(user: { email?: string; isPlatformAdmin?: boolean | null }): boolean {
  if (user.isPlatformAdmin === true) return true;
  if (user.email && PLATFORM_SUPERADMIN_EMAILS.includes(user.email.toLowerCase().trim())) return true;
  return false;
}

const loginSchema = z.object({
  email: z.string().email("Format email tidak valid"),
  password: z.string().min(6, "Password minimal 6 karakter"),
  targetRole: z.string().optional(),
  targetOrganizationId: z.string().uuid().optional(),
  targetEventId: z.string().uuid().optional(),
});

const registerSchema = z.object({
  organizationCode: z.string().min(2),
  organizationName: z.string().min(3),
  fullName: z.string().min(2),
  email: z.string().email(),
  phone: z.string().min(8),
  password: z.string().min(6),
});

// 1. POST /api/finance/auth/login
finAuthRouter.post("/login", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parse = loginSchema.safeParse(body);
  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { email, password, targetRole, targetOrganizationId, targetEventId } = parse.data;

  // Cari user berdasarkan email
  const [user] = await db
    .select()
    .from(finUsers)
    .where(eq(finUsers.email, email.toLowerCase().trim()))
    .limit(1);

  if (!user || user.status !== "active") {
    return c.json({ success: false, message: "Email atau password salah / akun tidak aktif" }, 401);
  }

  const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
  if (!isPasswordValid) {
    return c.json({ success: false, message: "Email atau password salah" }, 401);
  }

  // Ambil seluruh daftar role yang dimiliki user
  const roles = await db
    .select()
    .from(finUserRoles)
    .where(eq(finUserRoles.userId, user.id));

  if (roles.length === 0) {
    return c.json({ success: false, message: "Akun belum memiliki peran (role) dalam organisasi manapun" }, 403);
  }

  // Tentukan active role & context
  let activeRoleItem = roles[0];
  if (targetRole) {
    const matched = roles.find((r) => r.role === targetRole);
    if (matched) activeRoleItem = matched;
  }
  if (targetOrganizationId) {
    const matched = roles.find((r) => r.organizationId === targetOrganizationId);
    if (matched) activeRoleItem = matched;
  }

  const payload: FinTokenPayload = {
    userId: user.id,
    organizationId: activeRoleItem.organizationId,
    email: user.email,
    fullName: user.fullName,
    activeRole: activeRoleItem.role,
    activeEventId: targetEventId || activeRoleItem.eventId || null,
  };

  const token = signFinToken(payload);

  // Ambil detail organisasi aktif
  const [org] = await db
    .select()
    .from(finOrganizations)
    .where(eq(finOrganizations.id, activeRoleItem.organizationId))
    .limit(1);

  const isPlatformAdmin = isUserPlatformAdmin(user);

  return c.json({
    success: true,
    message: "Login modul keuangan berhasil",
    token,
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone,
      activeRole: activeRoleItem.role,
      isPlatformAdmin,
      organization: org || null,
      activeEventId: payload.activeEventId,
      allRoles: roles,
    },
  });
});

// 2. POST /api/finance/auth/register (Inisialisasi Organisasi & User Super Admin Pertama)
finAuthRouter.post("/register", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parse = registerSchema.safeParse(body);
  if (!parse.success) {
    return c.json({ success: false, message: parse.error.issues[0].message }, 400);
  }

  const { organizationCode, organizationName, fullName, email, phone, password } = parse.data;

  // Cek apakah user atau organisasi sudah ada
  const [existingUser] = await db.select().from(finUsers).where(eq(finUsers.email, email.toLowerCase().trim())).limit(1);
  if (existingUser) {
    return c.json({ success: false, message: "Email sudah terdaftar di sistem keuangan" }, 400);
  }

  const [existingOrg] = await db.select().from(finOrganizations).where(eq(finOrganizations.code, organizationCode.toUpperCase().trim())).limit(1);
  if (existingOrg) {
    return c.json({ success: false, message: "Kode organisasi sudah digunakan" }, 400);
  }

  const passwordHash = await bcrypt.hash(password, 10);

  // Jalankan dalam transaksi atomik
  const result = await db.transaction(async (tx) => {
    const [newOrg] = await tx
      .insert(finOrganizations)
      .values({
        code: organizationCode.toUpperCase().trim(),
        name: organizationName.trim(),
        contactPerson: fullName,
        phone,
        email: email.toLowerCase().trim(),
      })
      .returning();

    const [newUser] = await tx
      .insert(finUsers)
      .values({
        organizationId: newOrg.id,
        fullName,
        email: email.toLowerCase().trim(),
        phone,
        passwordHash,
      })
      .returning();

    // Beri role org_admin dan approver untuk inisiator
    await tx.insert(finUserRoles).values([
      {
        userId: newUser.id,
        organizationId: newOrg.id,
        role: "org_admin",
      },
      {
        userId: newUser.id,
        organizationId: newOrg.id,
        role: "approver",
      },
    ]);

    return { org: newOrg, user: newUser };
  });

  const payload: FinTokenPayload = {
    userId: result.user.id,
    organizationId: result.org.id,
    email: result.user.email,
    fullName: result.user.fullName,
    activeRole: "org_admin",
    activeEventId: null,
  };

  const token = signFinToken(payload);

  return c.json({
    success: true,
    message: "Organisasi dan akun administrator keuangan berhasil didaftarkan",
    token,
    user: {
      id: result.user.id,
      email: result.user.email,
      fullName: result.user.fullName,
      activeRole: "org_admin",
      organization: result.org,
    },
  });
});

// 3. GET /api/finance/auth/me (Profil & Sesi Aktif)
finAuthRouter.get("/me", requireFinAuth, async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const user = c.get("finUser") as typeof finUsers.$inferSelect;

  const roles = await db.select().from(finUserRoles).where(eq(finUserRoles.userId, user.id));
  const [org] = await db.select().from(finOrganizations).where(eq(finOrganizations.id, payload.organizationId)).limit(1);

  const isPlatformAdmin = isUserPlatformAdmin(user);

  const userOrgIds = Array.from(new Set(roles.map((r) => r.organizationId)));
  const myOrganizations = userOrgIds.length > 0
    ? await db.select().from(finOrganizations).where(inArray(finOrganizations.id, userOrgIds))
    : [];

  return c.json({
    success: true,
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone,
      activeRole: payload.activeRole,
      isPlatformAdmin,
      organization: org || null,
      myOrganizations,
      activeEventId: payload.activeEventId,
      allRoles: roles,
    },
  });
});

// 4. POST /api/finance/auth/switch-context (Ganti Role / Event Aktif / Organisasi)
finAuthRouter.post("/switch-context", requireFinAuth, async (c) => {
  const payload = c.get("finPayload") as FinTokenPayload;
  const user = c.get("finUser") as typeof finUsers.$inferSelect;
  const body = await c.req.json().catch(() => ({}));
  const { role, organizationId, eventId } = body;

  const isPlatformAdmin = isUserPlatformAdmin(user);
  const roles = await db.select().from(finUserRoles).where(eq(finUserRoles.userId, payload.userId));

  const targetOrgId = organizationId || payload.organizationId;

  // Pastikan user berhak mengakses organisasi target:
  // - Platform Admin: Bebas berpindah ke organisasi mana pun
  // - Non-Platform Admin: WAJIB memiliki peran di fin_user_roles pada targetOrgId
  const hasOrgAccess = roles.some((r) => r.organizationId === targetOrgId);
  if (!hasOrgAccess && !isPlatformAdmin) {
    return c.json(
      { success: false, message: "Akses ditolak: Anda tidak memiliki wewenang pada organisasi ini" },
      403
    );
  }

  // Tentukan role pada organisasi target
  let targetRole = role || payload.activeRole;
  if (!isPlatformAdmin) {
    const hasRoleAccess = roles.some((r) => r.organizationId === targetOrgId && r.role === targetRole);
    if (!hasRoleAccess) {
      const validRole = roles.find((r) => r.organizationId === targetOrgId);
      if (validRole) {
        targetRole = validRole.role;
      } else {
        return c.json(
          { success: false, message: "Akses ditolak: Peran tidak valid untuk organisasi ini" },
          403
        );
      }
    }
  }

  const newPayload: FinTokenPayload = {
    userId: payload.userId,
    organizationId: targetOrgId,
    email: payload.email,
    fullName: payload.fullName,
    activeRole: targetRole,
    activeEventId: eventId !== undefined ? eventId : payload.activeEventId,
  };

  const newToken = signFinToken(newPayload);

  const [targetOrg] = await db.select().from(finOrganizations).where(eq(finOrganizations.id, targetOrgId)).limit(1);

  return c.json({
    success: true,
    message: "Konteks peran dan organisasi finansial berhasil diperbarui",
    token: newToken,
    activeRole: targetRole,
    organization: targetOrg || null,
    activeEventId: newPayload.activeEventId,
  });
});
