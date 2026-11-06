import { invalidateViewerCache } from "../scores/cache";
import { db } from "../../db";
import { events, appSettings } from "../../db/schema";
import { eq } from "drizzle-orm";

export const DEFAULT_EVENT_SLUG = "indonesia-horsebow-competition-2026";
export const EVENT_SLUG = DEFAULT_EVENT_SLUG;

export async function getActiveEventSlug(): Promise<string> {
  try {
    const setting = await db.query.appSettings.findFirst({
      where: eq(appSettings.key, "active_event_slug"),
    });
    if (setting && setting.value) {
      const val = typeof setting.value === "string" ? setting.value : (setting.value as any).slug || String(setting.value);
      return val.replace(/"/g, "").trim();
    }
  } catch {
    // fallback
  }
  return DEFAULT_EVENT_SLUG;
}

export async function getActiveEvent() {
  const slug = await getActiveEventSlug();
  const event = await db.query.events.findFirst({
    where: eq(events.slug, slug),
  });
  if (event) return event;
  // Fallback ke event default
  return await db.query.events.findFirst({
    where: eq(events.slug, DEFAULT_EVENT_SLUG),
  });
}

export function isUUID(str: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

export function notifyViewerRealtime(categorySlug?: string | null) {
  invalidateViewerCache(categorySlug || undefined);
  const socketUrl = process.env.SOCKET_URL || "http://localhost:3002";
  fetch(`${socketUrl}/clear-cache`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-socket-secret": process.env.SOCKET_SECRET || "SANGSAKALA_SECRET",
    },
    body: JSON.stringify({ kategori: categorySlug || "ALL" }),
  }).catch(() => {});
}

export async function notifySocketLiveScore(kategoriSlug?: string) {
  try {
    invalidateViewerCache(kategoriSlug);
    const socketUrl = process.env.SOCKET_URL || process.env.INTERNAL_SOCKET_URL || "http://localhost:3002";
    await fetch(`${socketUrl}/clear-cache`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-socket-secret": process.env.SOCKET_SECRET || "SANGSAKALA_SECRET",
      },
      body: JSON.stringify({ kategori: kategoriSlug || "ALL" }),
    });
  } catch (err) {
    // Ignore socket error in background
  }
}

export function normalizeProvince(raw: string | null | undefined): { normalized: string; raw: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed === "-" || trimmed === "--") {
    return { normalized: "(Belum Diisi)", raw: "-" };
  }
  const upper = trimmed.toUpperCase().replace(/\s+/g, " ");
  const clean = upper.replace(/[^A-Z0-9]/g, "");

  if (clean.includes("JAWABARAT") || clean.includes("WESTJAVA") || clean === "JABAR") {
    return { normalized: "JAWA BARAT", raw: trimmed };
  }
  if (clean.includes("JAWATIMUR") || clean.includes("EASTJAVA") || clean === "JATIM") {
    return { normalized: "JAWA TIMUR", raw: trimmed };
  }
  if (clean.includes("JAWATENGAH") || clean.includes("CENTRALJAVA") || clean === "JATENG") {
    return { normalized: "JAWA TENGAH", raw: trimmed };
  }
  if (clean.includes("DKIJAKARTA") || clean === "JAKARTA" || clean === "DKI") {
    return { normalized: "DKI JAKARTA", raw: trimmed };
  }
  if (clean.includes("DIYOGYAKARTA") || clean.includes("YOGYAKARTA") || clean === "DIY" || clean === "JOGJA") {
    return { normalized: "D.I. YOGYAKARTA", raw: trimmed };
  }
  if (clean.includes("BANTEN")) {
    return { normalized: "BANTEN", raw: trimmed };
  }
  if (clean.includes("BALI")) {
    return { normalized: "BALI", raw: trimmed };
  }
  if (clean.includes("NUSATENGGARABARAT") || clean === "NTB") {
    return { normalized: "NUSA TENGGARA BARAT", raw: trimmed };
  }
  if (clean.includes("NUSATENGGARATIMUR") || clean === "NTT") {
    return { normalized: "NUSA TENGGARA TIMUR", raw: trimmed };
  }
  if (clean.includes("LAMPUNG")) {
    return { normalized: "LAMPUNG", raw: trimmed };
  }
  if (clean.includes("SUMATERAUTARA") || clean === "SUMUT") {
    return { normalized: "SUMATERA UTARA", raw: trimmed };
  }
  if (clean.includes("SUMATERABARAT") || clean === "SUMBAR") {
    return { normalized: "SUMATERA BARAT", raw: trimmed };
  }
  if (clean.includes("SUMATERASELATAN") || clean === "SUMSEL") {
    return { normalized: "SUMATERA SELATAN", raw: trimmed };
  }
  if (clean.includes("RIAU") && !clean.includes("KEPULAUANRIAU")) {
    return { normalized: "RIAU", raw: trimmed };
  }
  if (clean.includes("KEPULAUANRIAU") || clean === "KEPRI") {
    return { normalized: "KEPULAUAN RIAU", raw: trimmed };
  }
  if (clean.includes("JAMBI")) {
    return { normalized: "JAMBI", raw: trimmed };
  }
  if (clean.includes("BENGKULU")) {
    return { normalized: "BENGKULU", raw: trimmed };
  }
  if (clean.includes("ACEH")) {
    return { normalized: "ACEH", raw: trimmed };
  }
  if (clean.includes("BANGKABELITUNG") || clean.includes("BABEL")) {
    return { normalized: "KEP. BANGKA BELITUNG", raw: trimmed };
  }
  if (clean.includes("KALIMANTANBARAT") || clean === "KALBAR") {
    return { normalized: "KALIMANTAN BARAT", raw: trimmed };
  }
  if (clean.includes("KALIMANTANTENGAH") || clean === "KALTENG") {
    return { normalized: "KALIMANTAN TENGAH", raw: trimmed };
  }
  if (clean.includes("KALIMANTANSELATAN") || clean === "KALSEL") {
    return { normalized: "KALIMANTAN SELATAN", raw: trimmed };
  }
  if (clean.includes("KALIMANTANTIMUR") || clean === "KALTIM") {
    return { normalized: "KALIMANTAN TIMUR", raw: trimmed };
  }
  if (clean.includes("KALIMANTANUTARA") || clean === "KALTARA") {
    return { normalized: "KALIMANTAN UTARA", raw: trimmed };
  }
  if (clean.includes("SULAWESISELATAN") || clean === "SULSEL") {
    return { normalized: "SULAWESI SELATAN", raw: trimmed };
  }
  if (clean.includes("SULAWESIUTARA") || clean === "SULUT") {
    return { normalized: "SULAWESI UTARA", raw: trimmed };
  }
  if (clean.includes("SULAWESITENGAH") || clean === "SULTENG") {
    return { normalized: "SULAWESI TENGAH", raw: trimmed };
  }
  if (clean.includes("SULAWESITENGGARA") || clean === "SULTRA") {
    return { normalized: "SULAWESI TENGGARA", raw: trimmed };
  }
  if (clean.includes("GORONTALO")) {
    return { normalized: "GORONTALO", raw: trimmed };
  }
  if (clean.includes("SULAWESIBARAT") || clean === "SULBAR") {
    return { normalized: "SULAWESI BARAT", raw: trimmed };
  }
  if (clean.includes("MALUKUUTARA")) {
    return { normalized: "MALUKU UTARA", raw: trimmed };
  }
  if (clean.includes("MALUKU")) {
    return { normalized: "MALUKU", raw: trimmed };
  }
  if (clean.includes("PAPUA")) {
    return { normalized: "PAPUA", raw: trimmed };
  }

  return { normalized: upper, raw: trimmed };
}

export function cleanString(val: any): string {
  if (val === null || val === undefined) return "";
  return String(val).replace(/^'/, "").trim();
}

export function parseDateToISO(val: any): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? null : val.toISOString().split("T")[0];
  }

  const str = String(val).replace(/^'/, "").trim();
  if (!str || str === "-" || str.toLowerCase() === "null" || str.toLowerCase() === "undefined") {
    return null;
  }

  // Format: YYYY-MM-DD or YYYY/MM/DD
  const ymdMatch = str.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (ymdMatch) {
    const [, y, m, d] = ymdMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Format: DD/MM/YYYY or DD-MM-YYYY (format umum Indonesia dari Google Sheets)
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    const [, d, m, y] = dmyMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Fallback Date object parser
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString().split("T")[0];
  }

  return null;
}

export function normalizeCategorySlug(rawKat: string): string {
  const k = rawKat.toLowerCase().trim();
  if (k.includes("u9") && (k.includes("pa") || k.includes("putra"))) return "u9-pa";
  if (k.includes("u9") && (k.includes("pi") || k.includes("putri"))) return "u9-pi";
  if (k.includes("u12") && (k.includes("pa") || k.includes("putra"))) return "u12-pa";
  if (k.includes("u12") && (k.includes("pi") || k.includes("putri"))) return "u12-pi";
  if (k.includes("u15") && (k.includes("pa") || k.includes("putra"))) return "u15-pa";
  if (k.includes("u15") && (k.includes("pi") || k.includes("putri"))) return "u15-pi";
  if (k.includes("dewasa") && (k.includes("pa") || k.includes("putra"))) return "dewasa-pa";
  if (k.includes("dewasa") && (k.includes("pi") || k.includes("putri"))) return "dewasa-pi";
  if (k.includes("demo") || k.includes("simulasi")) return "demo-template";
  if (k.includes("official")) return "official";
  return k;
}

/**
 * Pemicu on-demand revalidasi Next.js cache web (sangsakala-web)
 * Menyerukan POST ke /api/revalidate dengan Bearer secret
 */
export async function triggerWebRevalidation(tag = "events") {
  try {
    const internalUrl = process.env.WEB_REVALIDATE_URL || "http://localhost:3003/api/revalidate";
    const secret = process.env.REVALIDATION_SECRET || "sangsakala_revalidate_secret_2026";
    await fetch(internalUrl, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tag }),
    }).catch(() => {});
  } catch (e) {
    // Silent fail on background revalidation
  }
}

