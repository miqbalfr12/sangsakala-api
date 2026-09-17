export function getWibTimePlusMinutes(minutes: number): string {
  const now = new Date();
  const target = new Date(now.getTime() + minutes * 60 * 1000);
  const options: Intl.DateTimeFormatOptions = {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  };
  return new Intl.DateTimeFormat("id-ID", options).format(target);
}

export interface BroadcastTemplateParams {
  actionType: string;
  categoryName: string;
  categorySlug: string;
  stageName?: string;
  scoreViewerBaseUrl?: string;
  durationMinutes?: number;
}

export function generateBroadcastMessage(params: {
  actionType: string;
  categoryName: string;
  categorySlug: string;
  stageName?: string;
  scoreViewerBaseUrl?: string;
  durationMinutes?: number;
}): string {
  const baseUrl = (params.scoreViewerBaseUrl || "").replace(/\/+$/, "") || "https://indonesia-horsebow-competition-2026.sangsakala.com";
  const urlScore = params.actionType.startsWith("gbt_aduan")
    ? `${baseUrl}/?kategori=${params.categorySlug}&tab=aduan`
    : `${baseUrl}/?kategori=${params.categorySlug}`;

  const catName = params.categoryName || "Semua Kategori";
  const stage = params.stageName || "Kualifikasi";

  switch (params.actionType) {
    case "start_kategori":
      return `🏹 *PEMBERITAHUAN PERTANDINGAN — IHC 2026* 🏹\n\nKepada seluruh peserta kategori *${catName}*:\nPertandingan babak *${stage}* akan segera dimulai sesaat lagi!\n\n📍 Seluruh atlet diharapkan segera mempersiapkan peralatan dan berkumpul di *Area Waiting Zone Atlet / Lapangan Tembak*.\n\nPantau live score & urutan bantalan secara real-time:\n🔗 ${urlScore}\n\nTerima kasih & selamat bertanding!\n_— Panitia Pelaksana IHC 2026_`;

    case "final_rank":
      return `🏆 *PENGUMUMAN PERINGKAT RESMI — IHC 2026* 🏆\n\nHasil klasemen akhir babak *${stage}* untuk kategori *${catName}* telah resmi dirilis oleh Dewan Wasit!\n\nSilakan periksa perolehan skor dan peringkat Anda melalui link resmi:\n🔗 ${urlScore}\n\n_— Panitia Pelaksana IHC 2026_`;

    case "open_sanggah": {
      const endTime = getWibTimePlusMinutes(params.durationMinutes || 20);
      return `⚠️ *PEMBUKAAN MASA SANGGAH SKOR (20 MENIT) — IHC 2026* ⚠️\n\nMasa sanggah hasil klasemen *${stage}* kategori *${catName}* telah *DIBUKA* selama *20 MENIT* terhitung sejak pesan ini dikirim.\n\n⏱️ *Waktu Berakhir:* ${endTime} WIB\n📝 Official / atlet yang ingin mengajukan klarifikasi perolehan skor silakan langsung menghubungi *Meja Panitia / Wasit Lapangan*.\n\nCek detail skor:\n🔗 ${urlScore}\n\n_— Dewan Wasit IHC 2026_`;
    }

    case "close_sanggah":
      return `✅ *PENUTUPAN MASA SANGGAH SKOR — IHC 2026* ✅\n\nMasa sanggah untuk kategori *${catName}* (Babak *${stage}*) telah *RESMI DITUTUP*.\n\nSeluruh perolehan skor dan pemeringkatan kini bersifat *FINAL & MENGIKAT*. Peserta yang lolos ke babak berikutnya dimohon bersiap untuk tahapan selanjutnya.\n\n🔗 ${urlScore}\n\n_— Panitia Pelaksana IHC 2026_`;

    case "gbt_kualifikasi":
      return `🎯 *PENGUMUMAN GELOMBANG & BANTALAN KUALIFIKASI — IHC 2026* 🎯\n\nAlokasi Gelombang dan Target Bantalan untuk kategori *${catName}* telah ditetapkan.\n\nSilakan periksa jadwal gelombang dan nomor bantalan Anda di tautan berikut:\n🔗 ${urlScore}\n\nHarap hadir tepat waktu sesuai jadwal gelombang masing-masing.\n_— Panitia Pelaksana IHC 2026_`;

    case "gbt_eliminasi":
      return `⚔️ *PENGUMUMAN 32 BESAR & BANTALAN ELIMINASI — IHC 2026* ⚔️\n\nDaftar 32 atlet yang lolos ke Babak Eliminasi beserta alokasi bantalan untuk kategori *${catName}* telah resmi dirilis!\n\nPeriksa daftar bagan & bantalan eliminasi:\n🔗 ${urlScore}\n\nSeluruh peserta 32 besar dimohon bersiap menuju area lapangan.\n_— Panitia Pelaksana IHC 2026_`;

    case "gbt_aduan_r16":
      return `🏹 *PANGGILAN ATLET: BABAK 1/8 (16 BESAR) — IHC 2026* 🏹\n\nKategori: *${catName}*\nBabak 1/8 (16 Besar) akan segera dimulai!\n\nSeluruh atlet 16 besar dipersilakan menuju bantalan pertandingan 1v1 masing-masing.\n\nPantau bagan live match & live score:\n🔗 ${urlScore}\n\n_— Panitia Pelaksana IHC 2026_`;

    case "gbt_aduan_r8":
      return `⚔️ *PANGGILAN ATLET: PEREMPAT FINAL (8 BESAR) — IHC 2026* ⚔️\n\nKategori: *${catName}*\nBabak Perempat Final (8 Besar) akan segera dimulai!\n\nSeluruh atlet 8 besar dipersilakan menempati bantalan pertandingan masing-masing.\n\nPantau bagan & perolehan skor langsung:\n🔗 ${urlScore}\n\n_— Panitia Pelaksana IHC 2026_`;

    case "gbt_aduan_r4":
      return `🥉 *PANGGILAN ATLET: BABAK SEMIFINAL (4 BESAR) — IHC 2026* 🥉\n\nKategori: *${catName}*\nBabak Semifinal penentuan partai puncak akan segera dimulai!\n\nSeluruh semifinalis dimohon segera menempati bantalan pertandingan.\n\nPantau live match:\n🔗 ${urlScore}\n\n_— Panitia Pelaksana IHC 2026_`;

    case "gbt_aduan_final":
      return `🏆 *PANGGILAN ATLET: BABAK FINAL & PEREBUTAN JUARA 3 — IHC 2026* 🏆\n\nKategori: *${catName}*\nPertandingan Perebutan Medali Emas & Juara 3 akan segera dimulai!\n\nMari saksikan dan dukung para finalis di lapangan utama!\n\nPantau hasil pertandingan medali:\n🔗 ${urlScore}\n\n_— Panitia Pelaksana IHC 2026_`;

    default:
      return `🏹 *PEMBERITAHUAN IHC 2026* 🏹\n\nKategori: *${catName}*\n\n🔗 ${urlScore}\n\n_— Panitia Pelaksana IHC 2026_`;
  }
}
