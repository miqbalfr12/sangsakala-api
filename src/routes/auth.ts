import { Hono } from "hono";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "../db";
import { panitiaUsers, activityLogs } from "../db/schema";
import {
  signAccessToken,
  createRefreshToken,
  verifyRefreshToken,
  revokeRefreshToken,
  revokeAllSessions,
} from "../lib/jwt";
import { requireAuth, requireRole } from "../middleware/jwt";
import { rateLimiter } from "../middleware/rateLimit";
import { eq } from "drizzle-orm";

export const authRouter = new Hono();

// Schema Validasi
const loginSchema = z.object({
  pin: z.string().min(1, "PIN wajib diisi"),
  role: z.string().optional(),
});

// In-memory cache untuk verifikasi PIN agar tidak melakukan bcrypt hash berulang-ulang
export const pinVerificationCache = new Map<
  string,
  { user: typeof panitiaUsers.$inferSelect; expiresAt: number }
>();

export function clearPinCache() {
  pinVerificationCache.clear();
}

// 1. POST /auth/login & POST /auth/verify-pin
const handleLogin = async (c: any) => {
  const body = await c.req.json().catch(() => ({}));
  const parseResult = loginSchema.safeParse(body);

  if (!parseResult.success) {
    return c.json({ success: false, message: "PIN wajib diisi" }, 400);
  }

  const { pin, role } = parseResult.data;
  const isProd = process.env.NODE_ENV === "production";
  const MASTER_PIN = process.env.MASTER_PIN || (isProd ? null : "082026");

  // A. Bypass Master PIN Darurat
  if (pin === MASTER_PIN) {
    const userPayload = {
      userId: "master-admin-bypass",
      name: "Admin Master (Bypass)",
      role: role ? role.toLowerCase() : "master",
    };
    const accessToken = signAccessToken(userPayload);
    const refreshToken = await createRefreshToken(userPayload.userId);

    const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
    await db.insert(activityLogs).values({
      action: "login",
      userName: userPayload.name,
      ipAddress,
      detail: {
        role: userPayload.role,
        method: "master_pin",
      },
    }).catch((err) => console.warn("⚠️ [Auth] Failed to log master login:", err));

    return c.json({
      success: true,
      message: "Login berhasil (Master PIN)",
      accessToken,
      refreshToken,
      user: userPayload,
      nama: userPayload.name,
      role: userPayload.role,
    });
  }

  // B. Cari di Cache Memory atau Database Panitia
  const reqRole = role ? role.toLowerCase().trim() : undefined;
  const cacheKey = `${pin}:${reqRole || "any"}`;
  let matchedUser: typeof panitiaUsers.$inferSelect | null = null;
  const cached = pinVerificationCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    matchedUser = cached.user;
  } else {
    const activePanitia = await db.query.panitiaUsers.findMany({
      where: eq(panitiaUsers.status, "active"),
    });

    // Urutkan kandidat: prioritaskan user yang rolenya cocok persis dengan requested role
    const sortedPanitia = [...activePanitia].sort((a, b) => {
      if (reqRole) {
        const aRole = (a.role || "").toLowerCase().trim();
        const bRole = (b.role || "").toLowerCase().trim();
        const aMatch = aRole === reqRole;
        const bMatch = bRole === reqRole;
        if (aMatch && !bMatch) return -1;
        if (!aMatch && bMatch) return 1;
      }
      return 0;
    });

    for (const p of sortedPanitia) {
      const isMatch = await bcrypt.compare(pin, p.pinHash);
      if (isMatch) {
        // Jika reqRole diminta, pastikan user ini kompatibel jika ada multiple match
        const pRole = (p.role || "").toLowerCase().trim();
        const isMasterOrAdmin = pRole === "master" || pRole === "admin" || pRole === "runner_admin";
        const isRunnerReq = reqRole === "runner" && (pRole === "runner" || isMasterOrAdmin);

        if (reqRole && !isMasterOrAdmin && !isRunnerReq && pRole !== reqRole) {
          // PIN cocok tapi role beda, cari lagi siapa tahu ada user lain dengan PIN sama yang role-nya pas
          continue;
        }

        matchedUser = p;
        // Simpan di cache 5 menit dengan compound key
        pinVerificationCache.set(cacheKey, { user: p, expiresAt: Date.now() + 5 * 60 * 1000 });
        break;
      }
    }
  }

  if (!matchedUser) {
    return c.json({ success: false, message: "PIN salah atau akun dinonaktifkan" }, 401);
  }

  // C. Validasi Role (jika diminta spesifik dari frontend)
  if (role) {
    const reqRole = role.toLowerCase().trim();
    const userRole = matchedUser.role.toLowerCase().trim();
    const isMasterOrAdmin = userRole === "master" || userRole === "admin" || userRole === "runner_admin";
    const isRunnerReq = reqRole === "runner" && (userRole === "runner" || isMasterOrAdmin);

    if (!isMasterOrAdmin && !isRunnerReq && userRole !== reqRole) {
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

  const ipAddress = (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "").split(",")[0].trim() || undefined;
  await db.insert(activityLogs).values({
    action: "login",
    userId: matchedUser.id,
    userName: userPayload.name,
    ipAddress,
    detail: {
      role: userPayload.role,
      method: "user_pin",
    },
  }).catch((err) => console.warn("⚠️ [Auth] Failed to log user login:", err));

  return c.json({
    success: true,
    message: "Login berhasil",
    accessToken,
    refreshToken,
    user: userPayload,
    nama: userPayload.name,
    role: userPayload.role,
  });
};

const authLimiter = rateLimiter({
  windowMs: 60 * 1000,
  max: 10,
  message: "Terlalu banyak percobaan PIN. Silakan coba lagi setelah 1 menit.",
});

authRouter.post("/login", authLimiter, handleLogin);
authRouter.post("/verify-pin", authLimiter, handleLogin);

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

// 6. GET /auth/verify (Dipanggil oleh Next.js Edge Middleware)
authRouter.get("/verify", requireAuth, async (c) => {
  const user = c.get("user");
  return c.json({ success: true, valid: true, user });
});
