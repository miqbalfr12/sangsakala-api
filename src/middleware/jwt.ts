import type { Context, Next } from "hono";
import { verifyAccessToken, type UserTokenPayload } from "../lib/jwt";

export interface AuthContextVariables {
  user: UserTokenPayload;
}

export async function requireAuth(c: Context, next: Next) {
  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return c.json({ success: false, message: "Akses ditolak: Token tidak ditemukan" }, 401);
  }

  const token = authHeader.substring(7);
  const payload = verifyAccessToken(token);

  if (!payload) {
    return c.json({ success: false, message: "Akses ditolak: Token kedaluwarsa atau tidak valid" }, 401);
  }

  c.set("user", payload);
  await next();
}

export function requireRole(...allowedRoles: string[]) {
  return async (c: Context, next: Next) => {
    const user = c.get("user") as UserTokenPayload;
    if (!user) {
      return c.json({ success: false, message: "Unauthorized" }, 401);
    }

    // Master / Admin selalu punya akses bypass ke semua role
    if (user.role === "master" || user.role === "admin" || allowedRoles.includes(user.role)) {
      return await next();
    }

    return c.json(
      {
        success: false,
        message: `Akses ditolak: Peran "${user.role.toUpperCase()}" tidak diizinkan mengakses fitur ini.`,
      },
      403
    );
  };
}
