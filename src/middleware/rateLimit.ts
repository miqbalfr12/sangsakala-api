import type { MiddlewareHandler } from "hono";

interface RateLimitOptions {
  windowMs: number; // Durasi jendela waktu (milidetik)
  max: number;      // Maksimum jumlah request per jendela
  message?: string; // Pesan error jika terblokir
}

export function rateLimiter(options: RateLimitOptions): MiddlewareHandler {
  const {
    windowMs,
    max,
    message = "Terlalu banyak permintaan. Silakan coba lagi dalam beberapa saat.",
  } = options;

  const hits = new Map<string, { count: number; resetTime: number }>();

  // Bersihkan memori expired setiap windowMs agar tidak memory leak
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits.entries()) {
      if (entry.resetTime <= now) {
        hits.delete(ip);
      }
    }
  }, windowMs);
  if (timer.unref) timer.unref();

  return async (c, next) => {
    const clientIp =
      (c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || c.req.header("x-real-ip") || "")
        .split(",")[0]
        .trim() || "127.0.0.1";

    const now = Date.now();
    let record = hits.get(clientIp);

    if (!record || record.resetTime <= now) {
      record = { count: 1, resetTime: now + windowMs };
      hits.set(clientIp, record);
    } else {
      record.count++;
    }

    c.header("X-RateLimit-Limit", max.toString());
    c.header("X-RateLimit-Remaining", Math.max(0, max - record.count).toString());
    c.header("X-RateLimit-Reset", Math.ceil(record.resetTime / 1000).toString());

    if (record.count > max) {
      return c.json(
        {
          success: false,
          message,
          retryAfterSeconds: Math.ceil((record.resetTime - now) / 1000),
        },
        429
      );
    }

    await next();
  };
}
