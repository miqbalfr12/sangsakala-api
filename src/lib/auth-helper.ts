import type { Context } from "hono";
import { db } from "../db";
import { panitiaUsers } from "../db/schema";
import { verifyAccessToken } from "./jwt";
import bcrypt from "bcryptjs";
import { eq, and } from "drizzle-orm";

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

  const MASTER_PIN = process.env.MASTER_PIN || "082026";
  if (pin === MASTER_PIN) {
    return { authorized: true, userName: "Master Admin", role: "master" };
  }

  // Role-specific env fallback
  if (requiredRole === "validasi" && pin === process.env.PIN_VALIDASI) {
    return { authorized: true, userName: "Petugas Validasi", role: "validasi" };
  }
  if (requiredRole === "absen" && pin === process.env.PIN_ABSEN) {
    return { authorized: true, userName: "Petugas Absen", role: "absen" };
  }
  if (requiredRole === "runner" && pin === process.env.PIN_RUNNER) {
    return { authorized: true, userName: "Petugas Runner", role: "runner" };
  }

  // 3. Cek ke Database Panitia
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
        return { authorized: true, userName: p.name, role: p.role };
      }
    }
  }

  return { authorized: false, userName: "", role: "" };
}
