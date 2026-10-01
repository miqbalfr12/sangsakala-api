import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

const connectionString =
  process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/sangsakala";

// Client untuk query aplikasi
// Tuning pool untuk event high-concurrency (lihat MASTER_ARCHITECTURE.md §6.D):
// - max: batas koneksi bersamaan ke PostgreSQL (default postgres.js = 10, dinaikkan ke 25
//   agar tidak menjadi bottleneck saat lonjakan input skor/pembayaran serentak).
// - idle_timeout: detik sebelum koneksi idle di pool ditutup, mencegah koneksi menganggur
//   menumpuk tanpa batas.
export const queryClient = postgres(connectionString, {
  max: 25,
  idle_timeout: 15,
});
export const db = drizzle(queryClient, { schema });
