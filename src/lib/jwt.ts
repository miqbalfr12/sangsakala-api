import jwt from "jsonwebtoken";
import { redis } from "./redis";

const isProd = process.env.NODE_ENV === "production";
if (isProd && !process.env.JWT_SECRET) {
  throw new Error("[FATAL] JWT_SECRET wajib dikonfigurasi di environment production!");
}
const JWT_SECRET = process.env.JWT_SECRET || (isProd ? "" : "sangsakala-super-secret-jwt-key-2026-fespati");
const ACCESS_TOKEN_EXPIRY = "4h"; // 4 Jam
const REFRESH_TOKEN_EXPIRY_SEC = 24 * 60 * 60; // 24 Jam (detik)

export interface UserTokenPayload {
  userId: string;
  name: string;
  role: string;
  eventId?: string | null;
}

// 1. Buat Access Token
export function signAccessToken(payload: UserTokenPayload): string {
  const { exp, iat, ...cleanPayload } = payload as any;
  return jwt.sign(cleanPayload, JWT_SECRET, { expiresIn: ACCESS_TOKEN_EXPIRY });
}

// 2. Buat Refresh Token & Simpan ke Redis
export async function createRefreshToken(userId: string): Promise<string> {
  const token = crypto.randomUUID();
  const redisKey = `refresh_token:${userId}:${token}`;
  await redis.set(redisKey, "valid", "EX", REFRESH_TOKEN_EXPIRY_SEC);
  return token;
}

// 3. Verifikasi Access Token
export function verifyAccessToken(token: string): UserTokenPayload | null {
  try {
    return jwt.verify(token, JWT_SECRET) as UserTokenPayload;
  } catch (e) {
    return null;
  }
}

// 4. Verifikasi Refresh Token di Redis
export async function verifyRefreshToken(userId: string, token: string): Promise<boolean> {
  const redisKey = `refresh_token:${userId}:${token}`;
  const exists = await redis.get(redisKey);
  return exists === "valid";
}

// 5. Hapus Refresh Token (Logout)
export async function revokeRefreshToken(userId: string, token: string): Promise<void> {
  const redisKey = `refresh_token:${userId}:${token}`;
  await redis.del(redisKey);
}

// 6. Force Logout All (Kick Semua Panitia)
export async function revokeAllSessions(): Promise<number> {
  const stream = redis.scanStream({ match: "refresh_token:*" });
  let count = 0;
  for await (const keys of stream) {
    if (keys.length > 0) {
      await redis.del(...keys);
      count += keys.length;
    }
  }
  return count;
}
