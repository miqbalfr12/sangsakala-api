import { Context, Next } from "hono";
import jwt from "jsonwebtoken";
import { db } from "../db";
import { finUsers, finUserRoles } from "../db/schema";
import { eq } from "drizzle-orm";

const isProd = process.env.NODE_ENV === "production";
const JWT_SECRET = process.env.JWT_SECRET || (isProd ? "" : "sangsakala-super-secret-jwt-key-2026-fespati");

export interface FinTokenPayload {
  userId: string;
  organizationId: string;
  email: string;
  fullName: string;
  activeRole: string; // approver | treasurer | applicant | auditor | org_admin
  activeEventId?: string | null;
}

export function signFinToken(payload: FinTokenPayload): string {
  const { exp, iat, ...cleanPayload } = payload as any;
  return jwt.sign(cleanPayload, JWT_SECRET, { expiresIn: "8h" });
}

export function verifyFinToken(token: string): FinTokenPayload | null {
  try {
    return jwt.verify(token, JWT_SECRET) as FinTokenPayload;
  } catch (err) {
    return null;
  }
}

/**
 * Middleware untuk mengamankan route /api/finance/*
 */
export async function requireFinAuth(c: Context, next: Next) {
  const authHeader = c.req.header("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return c.json({ success: false, message: "Akses ditolak: Token autentikasi finansial tidak ditemukan" }, 401);
  }

  const token = authHeader.replace("Bearer ", "").trim();
  const payload = verifyFinToken(token);

  if (!payload) {
    return c.json({ success: false, message: "Akses ditolak: Sesi finansial tidak valid atau telah kedaluwarsa" }, 401);
  }

  // Verifikasi ke database apakah user masih aktif
  const [user] = await db
    .select()
    .from(finUsers)
    .where(eq(finUsers.id, payload.userId))
    .limit(1);

  if (!user || user.status !== "active") {
    return c.json({ success: false, message: "Akses ditolak: Akun pengguna tidak aktif atau dibekukan" }, 403);
  }

  // Simpan data user ke konteks Hono
  c.set("finUser", user);
  c.set("finPayload", payload);

  await next();
}

/**
 * Guard untuk memeriksa apakah user memiliki salah satu role yang diizinkan
 */
export function requireFinRole(allowedRoles: string[]) {
  return async (c: Context, next: Next) => {
    const payload = c.get("finPayload") as FinTokenPayload | undefined;
    if (!payload) {
      return c.json({ success: false, message: "Akses ditolak: Autentikasi diperlukan" }, 401);
    }

    if (!allowedRoles.includes(payload.activeRole) && payload.activeRole !== "org_admin") {
      return c.json(
        {
          success: false,
          message: `Akses ditolak: Role '${payload.activeRole}' tidak memiliki wewenang untuk tindakan ini. Diperlukan: ${allowedRoles.join(", ")}`,
        },
        403
      );
    }

    await next();
  };
}
