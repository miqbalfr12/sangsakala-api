import { Hono } from "hono";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "../db";
import { panitiaUsers } from "../db/schema";
import {
  signAccessToken,
  createRefreshToken,
  verifyRefreshToken,
  revokeRefreshToken,
  revokeAllSessions,
} from "../lib/jwt";
import { requireAuth, requireRole } from "../middleware/jwt";
import { eq } from "drizzle-orm";

export const authRouter = new Hono();

// Schema Validasi
const loginSchema = z.object({
  pin: z.string().min(1, "PIN wajib diisi"),
  role: z.string().optional(),
});

// 1. POST /auth/login
authRouter.post("/login", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parseResult = loginSchema.safeParse(body);

  if (!parseResult.success) {
    return c.json({ success: false, message: "PIN wajib diisi" }, 400);
  }

  const { pin, role } = parseResult.data;
  const MASTER_PIN = process.env.MASTER_PIN || "082026";

  // A. Bypass Master PIN Darurat
  if (pin === MASTER_PIN) {
    const userPayload = {
      userId: "master-admin-bypass",
      name: "Admin Master (Bypass)",
      role: role ? role.toLowerCase() : "master",
    };
    const accessToken = signAccessToken(userPayload);
    const refreshToken = await createRefreshToken(userPayload.userId);

    return c.json({
      success: true,
      message: "Login berhasil (Master PIN)",
      accessToken,
      refreshToken,
      user: userPayload,
    });
  }

  // B. Cari di Database Panitia
  const activePanitia = await db.query.panitiaUsers.findMany({
    where: eq(panitiaUsers.status, "active"),
  });

  let matchedUser: typeof activePanitia[0] | null = null;
  for (const p of activePanitia) {
    const isMatch = await bcrypt.compare(pin, p.pinHash);
    if (isMatch) {
      matchedUser = p;
      break;
    }
  }

  if (!matchedUser) {
    return c.json({ success: false, message: "PIN salah atau akun dinonaktifkan" }, 401);
  }

  // C. Validasi Role (jika diminta spesifik dari frontend)
  if (role) {
    const reqRole = role.toLowerCase().trim();
    const userRole = matchedUser.role.toLowerCase().trim();
    if (userRole !== "master" && userRole !== "admin" && userRole !== reqRole) {
      return c.json(
        {
          success: false,
          message: `Akses ditolak: Anda terdaftar sebagai ${userRole.toUpperCase()}, bukan ${reqRole.toUpperCase()}`,
        },
        403
      );
    }
  }

  const userPayload = {
    userId: matchedUser.id,
    name: matchedUser.name,
    role: matchedUser.role,
    eventId: matchedUser.eventId,
  };

  const accessToken = signAccessToken(userPayload);
  const refreshToken = await createRefreshToken(matchedUser.id);

  return c.json({
    success: true,
    message: "Login berhasil",
    accessToken,
    refreshToken,
    user: userPayload,
  });
});

// 2. POST /auth/refresh
authRouter.post("/refresh", async (c) => {
  const { userId, refreshToken } = await c.req.json().catch(() => ({}));
  if (!userId || !refreshToken) {
    return c.json({ success: false, message: "Parameter tidak lengkap" }, 400);
  }

  const isValid = await verifyRefreshToken(userId, refreshToken);
  if (!isValid) {
    return c.json({ success: false, message: "Sesi kedaluwarsa. Silakan login kembali" }, 401);
  }

  const user = await db.query.panitiaUsers.findFirst({
    where: eq(panitiaUsers.id, userId),
  });

  const userPayload = user
    ? {
        userId: user.id,
        name: user.name,
        role: user.role,
        eventId: user.eventId,
      }
    : {
        userId,
        name: "Admin Master",
        role: "master",
      };

  const newAccessToken = signAccessToken(userPayload);

  return c.json({
    success: true,
    accessToken: newAccessToken,
  });
});

// 3. POST /auth/logout
authRouter.post("/logout", async (c) => {
  const { userId, refreshToken } = await c.req.json().catch(() => ({}));
  if (userId && refreshToken) {
    await revokeRefreshToken(userId, refreshToken);
  }
  return c.json({ success: true, message: "Logout berhasil" });
});

// 4. POST /auth/force-logout-all (Master Only)
authRouter.post("/force-logout-all", requireAuth, requireRole("master"), async (c) => {
  const revokedCount = await revokeAllSessions();
  return c.json({
    success: true,
    message: `Berhasil mengeluarkan seluruh sesi panitia (${revokedCount} sesi direset)`,
  });
});

// 5. GET /auth/me
authRouter.get("/me", requireAuth, async (c) => {
  const user = c.get("user");
  return c.json({ success: true, user });
});
