/**
 * @file kta-status.ts
 * @description Konstanta terpusat untuk status enum KTA anggota FESPATI Garut.
 *
 * PENTING: Seluruh kode yang membandingkan `ktaMembers.status` WAJIB menggunakan
 * konstanta dari file ini — DILARANG keras menggunakan string literal langsung
 * (misal: `=== "AKTIF"` atau `=== "ACTIVE"`) karena rentan typo dan mismatch.
 *
 * Latar belakang: Bug v2.84.1 terjadi karena sebagian kode menggunakan "AKTIF"
 * (Indonesia) sementara database menyimpan "ACTIVE" (Inggris), menyebabkan KTA
 * aktif salah dihitung sebagai biaya tertunggak.
 */

/** Status KTA yang berarti anggota sudah terdaftar dan aktif — kode bisnis TIDAK perlu membayar lagi */
export const KTA_PAID_STATUSES = ["AKTIF", "ACTIVE", "DALAM_PENGAJUAN"] as const;

/** Status KTA yang berarti pembayaran DOKU sudah dilunaskan untuk KTA ini */
export const KTA_FULFILLED_STATUSES = ["AKTIF", "ACTIVE", "DALAM_PENGAJUAN"] as const;

/** Status KTA yang berarti masih perlu pembayaran (belum lunas / belum aktif) */
export const KTA_PENDING_STATUSES = ["PENDING_PAYMENT", "TERDAFTAR", "REGISTERED", "EXPIRED", "BERAKHIR"] as const;

/** Semua nilai status valid di tabel kta_members */
export type KtaStatus =
  | "ACTIVE"        // Aktif — tersimpan di DB (Inggris)
  | "AKTIF"         // Aktif — legacy/alias (Indonesia)
  | "DALAM_PENGAJUAN" // Pembayaran diterima, menunggu approval pengurus
  | "PENDING_PAYMENT" // Belum bayar
  | "TERDAFTAR"     // Terdaftar tapi belum bayar
  | "REGISTERED"    // Alias TERDAFTAR
  | "EXPIRED"       // Masa aktif habis (Inggris)
  | "BERAKHIR";     // Masa aktif habis (Indonesia)

/**
 * Cek apakah status KTA termasuk yang sudah terbayar/tidak perlu bayar lagi.
 * Gunakan ini di guard nominal pembayaran alih-alih hardcode string.
 */
export function isKtaAlreadyPaid(status: string): boolean {
  return (KTA_PAID_STATUSES as readonly string[]).includes(status);
}

/**
 * Cek apakah status KTA masih perlu pembayaran.
 */
export function isKtaNeedPayment(status: string): boolean {
  return !isKtaAlreadyPaid(status);
}
