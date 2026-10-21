import type { Context } from "hono";
import { db } from "../db";
import { panitiaUsers } from "../db/schema";
import { verifyAccessToken } from "./jwt";
import bcrypt from "bcryptjs";
import { eq, and } from "drizzle-orm";

const isProd = process.env.NODE_ENV === "production";

// Task S1.2: Cache hasil verifikasi PIN compound key `${pin}:${role}` untuk mengeliminasi CPU DoS bcrypt
interface PinCacheEntry {
  authorized: boolean;
  userName: string;
  role: string;
  expiresAt: number;
}
const pinVerificationCache = new Map<string, PinCacheEntry>();

// In-Memory Rate Limiter untuk percobaan PIN per client IP (10 req/menit)
const pinAttemptMap = new Map<string, { count: number; resetTime: number }>();
const MAX_PIN_ATTEMPTS = 10;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

export function clearAuthHelperCache() {
  pinVerificationCache.clear();
  pinAttemptMap.clear();
}

// Pruning berkala setiap 5 menit agar tidak memory leak
const pruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of pinVerificationCache.entries()) {
    if (entry.expiresAt <= now) pinVerificationCache.delete(key);
  }
  for (const [ip, record] of pinAttemptMap.entries()) {
    if (record.resetTime <= now) pinAttemptMap.delete(ip);
  }
}, 5 * 60 * 1000);
if (pruneTimer.unref) pruneTimer.unref();

export async function verifyPanitiaAccess(
  c: Context,
  requiredRole: string,
  bodyPin?: string
): Promise<{ authorized: boolean; userName: string; role: string }> {
  // 1. Cek Bearer Token (JWT)
  const authHeader = c.req.header("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    const user = verifyAccessToken(token);
    if (
      user &&
      (user.role === requiredRole ||
        user.role === "master" ||
        user.role === "admin" ||
        user.role === "validasi")
    ) {
      return { authorized: true, userName: user.name, role: user.role };
    }
  }

  // 2. Ambil PIN dari Header (x-pin atau X-Pin) atau Body
  const pin =
    bodyPin ||
    c.req.header("x-pin") ||
    c.req.header("X-Pin") ||
    (authHeader && !authHeader.includes(".") ? authHeader.replace("Bearer ", "") : "");

  if (!pin) {
    return { authorized: false, userName: "", role: "" };
  }

  const clientIp =
    (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || c.req.header("x-real-ip") || "")
      .split(",")[0]
      .trim() || "127.0.0.1";

  // Rate Limiting per IP untuk mencegah CPU exhaustion via Brute-Force PIN
  const now = Date.now();
  let attempt = pinAttemptMap.get(clientIp);
  if (!attempt || attempt.resetTime <= now) {
    attempt = { count: 1, resetTime: now + RATE_LIMIT_WINDOW_MS };
    pinAttemptMap.set(clientIp, attempt);
  } else {
    attempt.count++;
  }

  if (attempt.count > MAX_PIN_ATTEMPTS) {
    console.warn(`[SECURITY] IP ${clientIp} terblokir sementara karena melebihi batas 10 percobaan PIN/menit.`);
    return { authorized: false, userName: "", role: "" };
  }

  const MASTER_PIN = process.env.MASTER_PIN || (isProd ? null : "082026");
  if (MASTER_PIN && pin === MASTER_PIN) {
    return { authorized: true, userName: "Master Admin", role: "master" };
  }

  // Cek In-Memory Cache (Compound Key: `${pin}:${requiredRole}`)
  const compoundKey = `${pin}:${requiredRole}`;
  const cached = pinVerificationCache.get(compoundKey);
  if (cached && cached.expiresAt > now) {
    return { authorized: cached.authorized, userName: cached.userName, role: cached.role };
  }

  // Role-specific env fallback (hanya jika disetel resmi di environment)
  if (requiredRole === "validasi" && process.env.PIN_VALIDASI && pin === process.env.PIN_VALIDASI) {
    const res = { authorized: true, userName: "Petugas Validasi", role: "validasi" };
    pinVerificationCache.set(compoundKey, { ...res, expiresAt: now + 5 * 60 * 1000 });
    return res;
  }
  if (requiredRole === "absen" && process.env.PIN_ABSEN && pin === process.env.PIN_ABSEN) {
    const res = { authorized: true, userName: "Petugas Absen", role: "absen" };
    pinVerificationCache.set(compoundKey, { ...res, expiresAt: now + 5 * 60 * 1000 });
    return res;
  }
  if (requiredRole === "runner" && process.env.PIN_RUNNER && pin === process.env.PIN_RUNNER) {
    const res = { authorized: true, userName: "Petugas Runner", role: "runner" };
    pinVerificationCache.set(compoundKey, { ...res, expiresAt: now + 5 * 60 * 1000 });
    return res;
  }

  // 3. Cek ke Database Panitia (Query + bcrypt)
  const panitiaList = await db.query.panitiaUsers.findMany({
    where: and(eq(panitiaUsers.status, "active")),
  });

  for (const p of panitiaList) {
    if (
      p.role === requiredRole ||
      p.role === "master" ||
      p.role === "admin"
    ) {
      const isMatch = await bcrypt.compare(pin, p.pinHash);
      if (isMatch) {
        const res = { authorized: true, userName: p.name, role: p.role };
        pinVerificationCache.set(compoundKey, { ...res, expiresAt: now + 5 * 60 * 1000 });
        return res;
      }
    }
  }

  // Simpan kegagalan ke cache selama 10 detik agar tidak memicu bcrypt beruntun
  pinVerificationCache.set(compoundKey, { authorized: false, userName: "", role: "", expiresAt: now + 10 * 1000 });
  return { authorized: false, userName: "", role: "" };
}
