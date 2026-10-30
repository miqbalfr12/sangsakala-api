/**
 * @file payments/fulfillment.ts
 * @description Helper functions untuk pemenuhan bisnis pasca-pembayaran:
 *   - fulfillEventRegistrationPayment(): Lunas-kan kategori event + kirim e-ticket WA
 *   - fulfillKtaPayment(): Update status KTA ke DALAM_PENGAJUAN + kirim notifikasi WA
 *   - parseSafeDate(): Parsing tanggal aman dari DOKU response
 *   - sendWebhookDebugToWa(): Debug alert WA untuk error webhook
 */

import { paymentLogger } from "../../utils/logger";
import { db } from "../../db";
import {
  events,
  participants,
  participantCategories,
  eventCategories,
  ktaMembers,
  paymentTransactions,
} from "../../db/schema";
import { autoPackCategoryGBT } from "../../lib/gbt";
import { sendWhatsAppMessage } from "../../lib/wabot";
import { isKtaAlreadyPaid } from "../../lib/kta-status";
import { recordRegistrationIncome } from "../finance/income";
import { eq, desc, sql, inArray } from "drizzle-orm";

// ==========================================
// UTILITY: parseSafeDate
// ==========================================
export function parseSafeDate(dateVal?: string | Date | null): Date {
  if (!dateVal) return new Date(Date.now() + 2 * 60 * 60 * 1000);
  if (dateVal instanceof Date && !isNaN(dateVal.getTime())) return dateVal;
  const s = String(dateVal);
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) return parsed;
  if (/^\d{14}$/.test(s)) {
    return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+07:00`);
  }
  return new Date(Date.now() + 2 * 60 * 60 * 1000);
}

// ==========================================
// UTILITY: sendWebhookDebugToWa
// ==========================================
const DEBUG_ADMIN_PHONE = "0895396161325";

export async function sendWebhookDebugToWa(data: {
  title: string;
  errorType: string;
  details: Record<string, any>;
  rawBody?: string;
}) {
  let msg = `🚨 *[DEBUG ERROR — DOKU WEBHOOK]* 🚨\n\n`;
  msg += `Terdeteksi kendala saat sistem memproses webhook notifikasi DOKU:\n\n`;
  msg += `> *Kategori*: ${data.errorType}\n`;
  msg += `> *Keterangan*: ${data.title}\n`;
  msg += `> *Waktu*: ${new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB\n\n`;
  msg += `*DETAIL DIAGNOSTIK:*\n`;

  for (const [key, value] of Object.entries(data.details)) {
    if (value !== undefined && value !== null && value !== "") {
      msg += `> *${key}*: ${value}\n`;
    }
  }

  if (data.rawBody) {
    const preview = data.rawBody.length > 350 ? data.rawBody.slice(0, 350) + "..." : data.rawBody;
    msg += `\n*Raw Payload (Snippet):*\n\`\`\`${preview}\`\`\`\n`;
  }

  msg += `\n_Sistem Notifikasi Debug Sangsakala API_`;

  sendWhatsAppMessage(DEBUG_ADMIN_PHONE, msg).catch((err) =>
    paymentLogger.error("⚠️ [Debug Alert WA] Gagal kirim ke WhatsApp:", err)
  );
}

// ==========================================
// 6. FULFILLMENT HELPER: EVENT REGISTRATION
// ==========================================
export async function fulfillEventRegistrationPayment(
  targetId: string,
  options: { paymentChannel?: string; verifiedBy?: string; amount?: number } = {}
) {
  let affectedParticipants = await db.query.participants.findMany({
    where: eq(participants.orderId, targetId),
  });

  if (affectedParticipants.length === 0) {
    const singleParticipant = await db.query.participants.findFirst({
      where: eq(participants.uniqueId, targetId),
    });
    if (singleParticipant) {
      affectedParticipants = [singleParticipant];
    }
  }

  if (affectedParticipants.length === 0) {
    console.warn(`⚠️ [Fulfill Event] Data tidak ditemukan untuk ID/Order: ${targetId}`);
    return { success: false, message: "Peserta tidak ditemukan" };
  }

  // ==========================================
  // [GUARD NOMINAL] Validasi jumlah bayar vs sisa tagihan aktual
  // ------------------------------------------
  // Invoice DOKU lama tetap hidup sampai kedaluwarsa alami (2 jam). Bila sisa
  // tagihan order berubah (mis. panitia melunaskan sebagian peserta secara
  // manual), peserta masih bisa membayar lewat tautan WhatsApp lama yang
  // nominalnya sudah usang. Tanpa guard ini, webhook akan melunaskan SELURUH
  // kategori yang belum LUNAS berapa pun nominal yang benar-benar masuk.
  //
  // Catatan kompatibilitas: bila `options.amount` tidak dikirim (pelunasan
  // manual panitia / FREE_BYPASS), perilaku lama dipertahankan persis.
  // ==========================================
  const paidAmount = options.amount != null ? Number(options.amount) : null;
  let outstandingBeforeFulfill = 0;
  let underpaidBlocked = false;

  const firstPart = affectedParticipants[0];

  // Ambil data transaksi & KTA bundling lebih awal agar harganya bisa dihitung di Guard
  const latestTx = firstPart ? await db.query.paymentTransactions.findFirst({
    where: eq(paymentTransactions.orderId, firstPart.orderId),
    orderBy: [desc(paymentTransactions.createdAt)],
  }) : null;

  const bundleKtaMemberIds: string[] = Array.isArray((latestTx?.webhookPayload as any)?.bundleKtaMemberIds)
    ? (latestTx?.webhookPayload as any).bundleKtaMemberIds
    : (latestTx?.ktaMemberId ? [latestTx.ktaMemberId] : []);

  let relatedKtaMembers: any[] = [];
  if (bundleKtaMemberIds.length > 0) {
    relatedKtaMembers = await db.query.ktaMembers.findMany({
      where: inArray(ktaMembers.id, bundleKtaMemberIds),
    });
  }
  // [FIX A] Fallback pencarian KTA by nama global dihilangkan dari guard nominal pembayaran.
  // Kalkulasi KTA hanya didasarkan pada bundleKtaMemberIds yang terdaftar secara eksplisit
  // di paymentTransactions (webhookPayload.bundleKtaMemberIds atau ktaMemberId).
  // Pencarian nama global berisiko false-positive: homonim, anggota dengan nama sama di
  // tabel kta_members yang berasal dari order/event berbeda akan salah masuk ke kalkulasi
  // outstanding dan memblokir pelunasan otomatis peserta yang bayar nominal yang benar.

  if (paidAmount != null && Number.isFinite(paidAmount)) {
    const allCatsForGuard = await db.query.eventCategories.findMany();
    const catMapForGuard = new Map(allCatsForGuard.map((c) => [c.id, c]));

    for (const part of affectedParticipants) {
      const eventInfo = await db.query.events.findFirst({ where: eq(events.id, part.eventId) });
      const isScoringEvent = (eventInfo?.slug || "").toLowerCase().includes("scoring");

      const pCats = await db.query.participantCategories.findMany({
        where: eq(participantCategories.participantId, part.id),
      });
      for (const pc of pCats) {
        if (pc.isFreePass || pc.paymentStatus === "LUNAS") continue;
        const cat = catMapForGuard.get(pc.categoryId);
        const slug = cat?.slug?.toLowerCase() || "";
        const isOfficial = cat?.isOfficial || slug.includes("official") || slug.includes("pendamping");

        let finalPrice = cat?.price;
        if (isOfficial) {
          finalPrice = 65000;
        } else if (slug.includes("demo")) {
          finalPrice = 10000;
        } else if (isScoringEvent) {
          finalPrice = 30000;
        } else {
          finalPrice = finalPrice ?? 185000;
        }

        outstandingBeforeFulfill += finalPrice;
      }
    }

    // Tambahkan harga KTA bundling ke outstanding (Sisa Tagihan Seharusnya)
    for (const km of relatedKtaMembers) {
      // [FIX B] Gunakan isKtaAlreadyPaid() dari kta-status.ts — mencakup "AKTIF", "ACTIVE", "DALAM_PENGAJUAN"
      if (!isKtaAlreadyPaid(km.status)) {
        const isRenewal = Boolean(km.ktaNumber && km.ktaNumber !== "-" && km.ktaNumber !== "--");
        const ktaPrice = isRenewal
          ? parseInt(process.env.KTA_PRICE_RENEWAL || "80000")
          : parseInt(process.env.KTA_PRICE_ACTIVATION || "125000");
        outstandingBeforeFulfill += ktaPrice;
      }
    }

    if (outstandingBeforeFulfill > 0 && paidAmount < outstandingBeforeFulfill) {
      underpaidBlocked = true;
      console.warn(
        `🚨 [Fulfill Event] KURANG BAYAR pada order ${targetId}: dibayar Rp ${paidAmount.toLocaleString(
          "id-ID"
        )} < sisa tagihan Rp ${outstandingBeforeFulfill.toLocaleString(
          "id-ID"
        )}. Pelunasan otomatis DIBATALKAN, menunggu verifikasi panitia.`
      );
    }
  }

  if (underpaidBlocked) {
    try {
      const firstPartWarn = affectedParticipants[0];
      const eventWarn = firstPartWarn?.eventId
        ? await db.query.events.findFirst({ where: eq(events.id, firstPartWarn.eventId) })
        : null;
      const slugWarn = (eventWarn?.slug || "").toLowerCase();
      const wagWarn =
        slugWarn.includes("selekcab") || slugWarn.includes("scoring-day")
          ? "120363429580179622@g.us"
          : slugWarn.includes("ihc") || slugWarn.includes("horsebow")
          ? "120363413734879078@g.us"
          : process.env.WAG_EVENT_NOTIFICATION || "120363429580179622@g.us";

      const warnMsg = `⚠️ *PEMBAYARAN KURANG — PERLU TINDAKAN PANITIA* ⚠️

Terdeteksi pembayaran masuk yang nominalnya *TIDAK SESUAI* sisa tagihan.

Order ID: ${firstPartWarn?.orderId || targetId}
Penanggung Jawab: ${firstPartWarn?.koordinatorName || firstPartWarn?.name || "-"}
> WhatsApp: ${firstPartWarn?.koordinatorWhatsapp || firstPartWarn?.whatsapp || "-"}

💸 Nominal Dibayar: *Rp ${paidAmount!.toLocaleString("id-ID")}*
🧾 Sisa Tagihan Seharusnya: *Rp ${outstandingBeforeFulfill.toLocaleString("id-ID")}*
📉 Kekurangan: *Rp ${(outstandingBeforeFulfill - paidAmount!).toLocaleString("id-ID")}*

Kemungkinan penyebab: peserta membayar melalui tautan invoice DOKU lama yang nominalnya sudah usang.

🛑 Status kategori *TIDAK* dilunaskan otomatis dan bantalan (G-BT) *TIDAK* diterbitkan.
Mohon verifikasi manual di Dashboard Panitia:
🔗 https://admin.sangsakala.com

_Sistem Notifikasi Otomatis Sangsakala_`;

      sendWhatsAppMessage(wagWarn, warnMsg).catch((err) =>
        console.warn(`⚠️ [Fulfill Event] Gagal kirim WA peringatan kurang bayar:`, err)
      );
    } catch (warnErr) {
      console.warn("⚠️ [Fulfill Event] Error menyiapkan notifikasi kurang bayar:", warnErr);
    }

    return {
      success: false,
      underpaid: true,
      paidAmount,
      outstanding: outstandingBeforeFulfill,
      message: "Nominal pembayaran kurang dari sisa tagihan. Pelunasan otomatis dibatalkan.",
    };
  }

  // Cari max sequence
  const maxSeqRes = await db
    .select({ maxSeq: sql<number>`COALESCE(MAX(${participantCategories.paymentSeq}), 0)` })
    .from(participantCategories)
    .where(eq(participantCategories.paymentStatus, "LUNAS"));
  let currentSeq = maxSeqRes[0]?.maxSeq || 0;

  const affectedCategoryIds = new Set<string>();

  for (const part of affectedParticipants) {
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.participantId, part.id),
    });

    for (const pc of pCats) {
      if (pc.paymentStatus === "LUNAS") continue;

      affectedCategoryIds.add(pc.categoryId);
      const assignedSeq = pc.paymentSeq || ++currentSeq;

      await db
        .update(participantCategories)
        .set({
          paymentStatus: "LUNAS",
          paymentSeq: assignedSeq,
          paymentVerifiedAt: new Date(),
        })
        .where(eq(participantCategories.id, pc.id));
    }
  }

  // Auto-pack G-BT untuk kategori terdampak
  for (const catId of affectedCategoryIds) {
    try {
      await autoPackCategoryGBT(catId);
    } catch (err) {
      paymentLogger.error(`❌ [Fulfill Event] Error auto-pack GBT cat ${catId}:`, err);
    }
  }

  // Kirim WhatsApp e-ticket otomatis
  const targetPhone = firstPart?.koordinatorWhatsapp || firstPart?.whatsapp;

  // Siapkan data detail peserta, kategori, dan bundling KTA untuk format WA lengkap
  const partIds = affectedParticipants.map((p) => p.id);
  const allPCats = await db.query.participantCategories.findMany();
  const pCatsByPart = new Map<string, typeof allPCats>();
  for (const pc of allPCats) {
    if (partIds.includes(pc.participantId)) {
      const list = pCatsByPart.get(pc.participantId) || [];
      list.push(pc);
      pCatsByPart.set(pc.participantId, list);
    }
  }

  const allCats = await db.query.eventCategories.findMany();
  const catMap = new Map(allCats.map((c) => [c.id, c]));

  let participantsDetailStr = "";
  const bundledParticipants: { name: string; action: string }[] = [];

  affectedParticipants.forEach((p, index) => {
    participantsDetailStr += `[${p.uniqueId}] ${p.name}\n`;
    const cleanSekolah = p.asalSekolah?.trim();
    if (cleanSekolah && cleanSekolah !== "-" && cleanSekolah.toLowerCase() !== "none") {
      participantsDetailStr += `> Asal sekolah : ${cleanSekolah}\n`;
    }
    const cleanNisn = p.nisn?.trim();
    if (cleanNisn && cleanNisn !== "-" && cleanNisn.toLowerCase() !== "none") {
      participantsDetailStr += `> NISN : ${cleanNisn}\n`;
    }
    const cleanKta = p.noKta?.trim();
    if (cleanKta && cleanKta !== "-" && cleanKta.toLowerCase() !== "none") {
      participantsDetailStr += `> KTA: ${cleanKta}\n`;
    }

    const pCats = pCatsByPart.get(p.id) || [];
    const catNames = pCats
      .map((pc: any) => catMap.get(pc.categoryId)?.slug || catMap.get(pc.categoryId)?.name || "Kategori")
      .join(", ");
    participantsDetailStr += `> Kategori : ${catNames || "-"}\n`;

    const km = relatedKtaMembers.find(
      (m: any) => (m.name || "").trim().toLowerCase() === (p.name || "").trim().toLowerCase()
    );
    if (km) {
      const isRenewal = Boolean(km.ktaNumber && km.ktaNumber !== "-" && km.ktaNumber !== "--");
      const ktaAction = isRenewal ? "Perpanjangan KTA (+ Rp 80.000)" : "Buat KTA Baru (+ Rp 125.000)";
      participantsDetailStr += `> Layanan KTA: ${ktaAction}\n`;
      bundledParticipants.push({
        name: p.name,
        action: isRenewal ? "Perpanjang (+ Rp 80.000)" : "Buat Baru (+ Rp 125.000)",
      });
    }

    if (index < affectedParticipants.length - 1) {
      participantsDetailStr += `\n`;
    }
  });

  let bundleSectionStr = "";
  if (bundledParticipants.length > 0) {
    bundleSectionStr = `\n*LAYANAN TAMBAHAN (KTA FESPATI GARUT):*\n` +
      bundledParticipants.map((bp) => `> ${bp.name}: ${bp.action}`).join("\n") + "\n";
  }

  const totalAmount = options.amount
    ? options.amount
    : latestTx?.amount
    ? Number(latestTx.amount)
    : affectedParticipants.reduce((sum, p) => sum + (p.totalPrice || 0), 0);
  const totalPaidStr = `Rp ${Number(totalAmount).toLocaleString("id-ID")}`;

  const eventInfo = firstPart?.eventId
    ? await db.query.events.findFirst({ where: eq(events.id, firstPart.eventId) })
    : null;
  const eventName = eventInfo?.name || "Event Panahan FESPATI";
  const eventSlug = eventInfo?.slug || "scoring-day-selekcab-garut-2026";

  if (targetPhone) {
    const isSingle = affectedParticipants.length === 1;
    const dashboardParam = isSingle && firstPart.uniqueId
      ? `peserta=${firstPart.uniqueId}`
      : `kolektif=${firstPart.orderId}`;
    const dashboardUrl = `https://${eventSlug}.sangsakala.com/dashboard?${dashboardParam}`;

    const waMsg = `🏹 *PEMBAYARAN BERHASIL — SANGSAKALA*

Yth. *${firstPart.koordinatorName || firstPart.name}*,

Alhamdulillah, pembayaran untuk *${eventName}* telah kami terima secara lunas melalui ${options.paymentChannel || "DOKU Payment Gateway"}.

📋 *Nomor Order*: ${firstPart.orderId}
> Tipe: ${firstPart.registrationType || (affectedParticipants.length > 1 ? "Kolektif" : "Individu")}
> Klub: ${firstPart.kontingen || firstPart.koordinatorKlub || "-"}
> Wilayah: ${[firstPart.kabupatenKota, firstPart.provinsi].filter(Boolean).join(", ") || "-"}

*DATA PESERTA:*
${participantsDetailStr}
${bundleSectionStr}
*Total Pembayaran: ${totalPaidStr}*
> Metode/Channel: ${options.paymentChannel || "DOKU Payment Gateway"}
🎯 *Status*: LUNAS & Bantalan (G-BT) telah dialokasikan otomatis.

Buka E-Ticket & jadwal bantalan Anda di:
🔗 ${dashboardUrl}

Terima kasih atas partisipasinya!
_Panitia Pelaksana & Tim IT Sangsakala_`;

    sendWhatsAppMessage(targetPhone, waMsg).catch((err) =>
      console.warn("⚠️ [Fulfill Event] Gagal kirim WA notifikasi:", err)
    );
  }

  // 1b. Jika pendaftaran kolektif (> 1 peserta), kirimkan tanda terima & link dashboard individu per atlet
  if (affectedParticipants.length > 1) {
    const coordinatorPhone = (firstPart.koordinatorWhatsapp || firstPart.whatsapp || "").trim();
    const coordinatorName = firstPart.koordinatorName || firstPart.name || "Koordinator";
    const coordinatorClub = firstPart.kontingen || firstPart.koordinatorKlub || "-";
    const collectiveDashboardUrl = `https://${eventSlug}.sangsakala.com/dashboard?kolektif=${firstPart.orderId}`;

    const coordPhoneDigits = coordinatorPhone.replace(/[^0-9]/g, "");
    const normCoordPhone = coordPhoneDigits.startsWith("0") ? "62" + coordPhoneDigits.slice(1) : coordPhoneDigits;

    for (let i = 0; i < affectedParticipants.length; i++) {
      const p = affectedParticipants[i];
      if (!p) continue;
      const pCats = pCatsByPart.get(p.id) || [];
      const catNames = pCats
        .map((pc: any) => catMap.get(pc.categoryId)?.slug || catMap.get(pc.categoryId)?.name || "Kategori")
        .join(", ");

      const cleanSekolah = p.asalSekolah?.trim();
      const cleanNisn = p.nisn?.trim();
      const cleanKta = p.noKta?.trim();

      const km = relatedKtaMembers.find(
        (m: any) => (m.name || "").trim().toLowerCase() === (p.name || "").trim().toLowerCase()
      );
      let ktaActionStr = "";
      if (km) {
        const isRenewal = Boolean(km.ktaNumber && km.ktaNumber !== "-" && km.ktaNumber !== "--");
        ktaActionStr = isRenewal ? "Perpanjangan KTA (+ Rp 80.000)" : "Buat KTA Baru (+ Rp 125.000)";
      }

      const personalDashboardUrl = `https://${eventSlug}.sangsakala.com/dashboard?peserta=${p.uniqueId}`;
      const rawAthletePhone = (p.whatsapp || "").trim();
      const cleanDigits = rawAthletePhone.replace(/[^0-9]/g, "");
      const hasAthletePhone = cleanDigits.length >= 8 && rawAthletePhone !== "-" && rawAthletePhone !== "0";
      const normAthletePhone = cleanDigits.startsWith("0") ? "62" + cleanDigits.slice(1) : cleanDigits;

      await new Promise((resolve) => setTimeout(resolve, 600));

      if (hasAthletePhone && normAthletePhone !== normCoordPhone) {
        const athleteMsg = `🏹 *TANDA TERIMA PENDAFTARAN ATLET — SANGSAKALA*

Yth. *${p.name}*,

Alhamdulillah, pendaftaran Anda untuk event *${eventName}* telah resmi *LUNAS* dan terkonfirmasi dalam rombongan kolektif *${coordinatorClub}*.

📋 *RINCIAN ATLET:*
👤 *Nama Peserta*: ${p.name}
🪪 *ID Peserta*: ${p.uniqueId}
🎯 *Kategori*: ${catNames || "-"}
${cleanSekolah && cleanSekolah !== "-" && cleanSekolah.toLowerCase() !== "none" ? `🏫 *Asal Sekolah*: ${cleanSekolah}\n` : ""}${cleanNisn && cleanNisn !== "-" && cleanNisn.toLowerCase() !== "none" ? `🔢 *NISN*: ${cleanNisn}\n` : ""}${cleanKta && cleanKta !== "-" && cleanKta.toLowerCase() !== "none" ? `🪪 *No. KTA*: ${cleanKta}\n` : ""}${ktaActionStr ? `✨ *Layanan KTA*: ${ktaActionStr}\n` : ""}📋 *Nomor Order*: ${p.orderId}
👥 *Penanggung Jawab Kontingen*: ${coordinatorName}
🎯 *Status*: LUNAS & Bantalan (G-BT) telah dialokasikan otomatis.

Buka E-Ticket, QR Code absen, dan jadwal bantalan Anda di:
🔗 ${personalDashboardUrl}

*(Anda juga dapat melihat status seluruh kontingen di Dashboard Kolektif)*:
🔗 ${collectiveDashboardUrl}

Selamat bertanding dan junjung tinggi sportivitas!
_Panitia Pelaksana & Tim IT Sangsakala_`;

        sendWhatsAppMessage(rawAthletePhone, athleteMsg).catch((err) =>
          console.warn(`⚠️ [Fulfill Event] Gagal kirim WA ke atlet ${p.name} (${rawAthletePhone}):`, err)
        );
      } else if (coordinatorPhone) {
        const isSelf = p.name.trim().toLowerCase() === coordinatorName.trim().toLowerCase();

        const coordForwardMsg = `🏹 *TANDA TERIMA PESERTA #${i + 1} (UNTUK DITERUSKAN) — SANGSAKALA*

Yth. *${coordinatorName}* (Penanggung Jawab Kontingen),

Berikut adalah data tanda terima dan link dashboard individu untuk atlet rombongan Anda:

👤 *Nama Peserta*: ${p.name}
🪪 *ID Peserta*: ${p.uniqueId}
🎯 *Kategori*: ${catNames || "-"}
${cleanSekolah && cleanSekolah !== "-" && cleanSekolah.toLowerCase() !== "none" ? `🏫 *Asal Sekolah*: ${cleanSekolah}\n` : ""}${cleanNisn && cleanNisn !== "-" && cleanNisn.toLowerCase() !== "none" ? `🔢 *NISN*: ${cleanNisn}\n` : ""}${cleanKta && cleanKta !== "-" && cleanKta.toLowerCase() !== "none" ? `🪪 *No. KTA*: ${cleanKta}\n` : ""}${ktaActionStr ? `✨ *Layanan KTA*: ${ktaActionStr}\n` : ""}📋 *Nomor Order*: ${p.orderId}
🎯 *Status*: LUNAS & Bantalan (G-BT) telah dialokasikan otomatis.

Link Dashboard Pribadi Atlet (E-Ticket, QR Absen, Jadwal Bantalan):
🔗 ${personalDashboardUrl}

${!isSelf ? `⚠️ *CATATAN PENTING UNTUK KOORDINATOR:*\nPeserta ini *tidak mencantumkan nomor WhatsApp pribadi* pada saat pendaftaran kolektif.\nTolong *teruskan pesan ini ke peserta/wali yang bersangkutan*, atau *simpan pesan ini untuk keperluan absen/daftar ulang peserta* saat tiba di lokasi lomba.\n\n` : `💡 *CATATAN:* Ini adalah link dashboard individu Anda sebagai atlet peserta sekaligus koordinator.\n\n`}Sebagai pemegang tanggung jawab (koordinator), Anda disarankan untuk memonitoring seluruh data atlet, absensi, dan jadwal bantalan kontingen melalui:
🔗 *Dashboard Kolektif*: ${collectiveDashboardUrl}

_Panitia Pelaksana & Tim IT Sangsakala_`;

        sendWhatsAppMessage(coordinatorPhone, coordForwardMsg).catch((err) =>
          console.warn(`⚠️ [Fulfill Event] Gagal kirim WA forwarding ke koordinator untuk atlet ${p.name}:`, err)
        );
      }
    }
  }

  // 2. Notifikasi Uang Masuk ke WAG Panitia Event
  try {
    const eventConfig = (eventInfo?.config as any) || {};

    let wagPanitia = eventConfig?.wagNotification || eventConfig?.wagGroup;
    if (!wagPanitia && Array.isArray(eventConfig?.contacts)) {
      const found = eventConfig.contacts.find((c: any) =>
        c.phone && (c.phone.endsWith("@g.us") || c.phone.startsWith("120363"))
      );
      if (found?.phone) wagPanitia = found.phone;
    }
    if (!wagPanitia) {
      const slug = (eventInfo?.slug || "").toLowerCase();
      if (slug.includes("selekcab") || slug.includes("scoring-day")) {
        wagPanitia = "120363429580179622@g.us";
      } else if (slug.includes("ihc") || slug.includes("horsebow")) {
        wagPanitia = "120363413734879078@g.us";
      } else {
        wagPanitia = process.env.WAG_EVENT_NOTIFICATION || "120363429580179622@g.us";
      }
    }

    if (wagPanitia && firstPart) {
      const adminPanitiaMsg = `💰 *PEMBAYARAN DITERIMA (LUNAS)!* 💰

Alhamdulillah, ada pembayaran masuk untuk event *${eventName}*.

Order ID: ${firstPart.orderId}
> Tipe: ${firstPart.registrationType || (affectedParticipants.length > 1 ? "Kolektif" : "Individu")}
Penanggung Jawab: ${firstPart.koordinatorName || firstPart.name}
> Klub: ${firstPart.kontingen || firstPart.koordinatorKlub || "-"}
> Wilayah: ${[firstPart.kabupatenKota, firstPart.provinsi].filter(Boolean).join(", ") || "-"}
> WhatsApp: ${firstPart.koordinatorWhatsapp || firstPart.whatsapp || "-"}

*DATA PESERTA:*
${participantsDetailStr}
${bundleSectionStr}
*Total Tagihan: ${totalPaidStr}*
> Metode/Channel: ${options.paymentChannel || "DOKU Payment Gateway"}
> Status: *LUNAS (Terverifikasi Otomatis)*

Bantalan (G-BT) dan E-Ticket telah otomatis diterbitkan oleh sistem.
Pantau data selengkapnya di Dashboard Panitia:
🔗 https://admin.sangsakala.com

_Sistem Notifikasi Otomatis Sangsakala_`;

      sendWhatsAppMessage(wagPanitia, adminPanitiaMsg).catch((err) =>
        console.warn(`⚠️ [Fulfill Event] Gagal kirim WA ke WAG Panitia (${wagPanitia}):`, err)
      );
    }
  } catch (wagErr) {
    console.warn("⚠️ [Fulfill Event] Error preparing panitia notification:", wagErr);
  }

  // 4. Auto-Journal ke Modul Keuangan Sangsakala (Realtime Income Entry)
  try {
    const finalAmount = paidAmount || outstandingBeforeFulfill || 0;
    if (finalAmount > 0 && firstPart?.eventId) {
      recordRegistrationIncome({
        eventId: firstPart.eventId,
        participantId: firstPart.id,
        participantName: firstPart.koordinatorName || firstPart.name,
        amount: finalAmount,
        paymentReference: firstPart.orderId || targetId,
        paymentMethod: options.paymentChannel?.toLowerCase().includes("manual") ? "MANUAL" : "DOKU_JOKUL",
      }).catch((finErr) =>
        console.warn("⚠️ [Fulfill Event] Gagal auto-jurnal ke modul keuangan:", finErr?.message)
      );
    }
  } catch (finCatchErr: any) {
    console.warn("⚠️ [Fulfill Event] Error trigger auto-jurnal keuangan:", finCatchErr?.message);
  }

  // 3. Peringatan Kelebihan Bayar (overpaid) ke WAG Panitia
  if (
    paidAmount != null &&
    Number.isFinite(paidAmount) &&
    outstandingBeforeFulfill > 0 &&
    paidAmount > outstandingBeforeFulfill
  ) {
    try {
      const selisih = paidAmount - outstandingBeforeFulfill;
      const slugOver = (eventInfo?.slug || "").toLowerCase();
      const wagOver =
        slugOver.includes("selekcab") || slugOver.includes("scoring-day")
          ? "120363429580179622@g.us"
          : slugOver.includes("ihc") || slugOver.includes("horsebow")
          ? "120363413734879078@g.us"
          : process.env.WAG_EVENT_NOTIFICATION || "120363429580179622@g.us";

      const overMsg = `⚠️ *KELEBIHAN BAYAR TERDETEKSI* ⚠️

Pembayaran untuk event *${eventName}* telah *DILUNASKAN*, namun nominalnya melebihi sisa tagihan.

Order ID: ${firstPart?.orderId || targetId}
Penanggung Jawab: ${firstPart?.koordinatorName || firstPart?.name || "-"}
> WhatsApp: ${firstPart?.koordinatorWhatsapp || firstPart?.whatsapp || "-"}

💸 Nominal Dibayar: *Rp ${paidAmount.toLocaleString("id-ID")}*
🧾 Sisa Tagihan Seharusnya: *Rp ${outstandingBeforeFulfill.toLocaleString("id-ID")}*
📈 Kelebihan: *Rp ${selisih.toLocaleString("id-ID")}*

Kemungkinan penyebab: peserta membayar melalui tautan invoice DOKU lama bernominal lebih besar.

✅ Status peserta sudah LUNAS dan bantalan (G-BT) tetap diterbitkan.
🔁 Mohon tindak lanjuti proses pengembalian dana / rekonsiliasi:
🔗 https://admin.sangsakala.com

_Sistem Notifikasi Otomatis Sangsakala_`;

      sendWhatsAppMessage(wagOver, overMsg).catch((err) =>
        console.warn(`⚠️ [Fulfill Event] Gagal kirim WA kelebihan bayar:`, err)
      );
    } catch (overErr) {
      console.warn("⚠️ [Fulfill Event] Error menyiapkan notifikasi kelebihan bayar:", overErr);
    }
  }

  return { success: true, count: affectedParticipants.length };
}

// ==========================================
// 7. FULFILLMENT HELPER: KTA MEMBERSHIP
// ==========================================
export async function fulfillKtaPayment(
  ktaMemberId: string,
  options: { paymentChannel?: string; transactionType?: string; amount?: number; orderId?: string } = {}
) {
  const member = await db.query.ktaMembers.findFirst({
    where: eq(ktaMembers.id, ktaMemberId),
  });

  if (!member) {
    console.warn(`⚠️ [Fulfill KTA] Member tidak ditemukan: ${ktaMemberId}`);
    return { success: false, message: "Member KTA tidak ditemukan" };
  }

  // Update status ke DALAM_PENGAJUAN
  await db
    .update(ktaMembers)
    .set({
      status: "DALAM_PENGAJUAN",
      updatedAt: new Date(),
    })
    .where(eq(ktaMembers.id, ktaMemberId));

  const tipeKta = options.transactionType === "KTA_ACTIVATION"
    ? "Pembuatan KTA Baru"
    : options.transactionType === "KTA_RENEWAL"
    ? "Perpanjangan Masa Aktif KTA"
    : member.ktaNumber ? "Perpanjangan Masa Aktif KTA" : "Pembuatan KTA Baru";

  const nominalStr = options.amount
    ? `Rp ${options.amount.toLocaleString("id-ID")}`
    : tipeKta.includes("Baru") ? "Rp 125.000" : "Rp 80.000";

  let clubDisplay = member.kontingen || (member as any).clubName || "";
  if (!clubDisplay || clubDisplay === "-") {
    // [FIX A3] Lookup kontingen diprioritaskan via orderId jika ada, bukan hanya by nama.
    // Sebelumnya: findFirst({ where: eq(participants.name, member.name) }) — rawan false-positive
    // jika ada dua peserta dengan nama sama (pola bug yang sama dengan v2.84.1).
    if (options.orderId) {
      const relatedPart = await db.query.participants.findFirst({
        where: eq(participants.orderId, options.orderId),
      });
      clubDisplay = relatedPart?.kontingen || relatedPart?.koordinatorKlub || "";
    }
    if (!clubDisplay || clubDisplay === "-") {
      // Fallback: cari by nama hanya jika orderId tidak tersedia
      const relatedPart = await db.query.participants.findFirst({
        where: eq(participants.name, member.name),
      });
      clubDisplay = relatedPart?.kontingen || relatedPart?.koordinatorKlub || "-";
    }
    if (clubDisplay && clubDisplay !== "-" && !member.kontingen) {
      await db
        .update(ktaMembers)
        .set({ kontingen: clubDisplay })
        .where(eq(ktaMembers.id, ktaMemberId))
        .catch(() => {});
    }
  }

  // Cari Order ID jika belum tersedia di options
  let displayOrderId = options.orderId;
  if (!displayOrderId) {
    const latestTx = await db.query.paymentTransactions.findFirst({
      where: eq(paymentTransactions.ktaMemberId, ktaMemberId),
      orderBy: (tx, { desc }) => [desc(tx.createdAt)],
    });
    if (latestTx?.orderId) {
      displayOrderId = latestTx.orderId;
    }
  }

  // 1. Notifikasi WhatsApp ke pendaftar KTA
  if (member.whatsapp) {
    const waMsg = `🪪 *PEMBAYARAN KTA DITERIMA — FESPATI GARUT*

Yth. *${member.name}*,

Alhamdulillah, pembayaran untuk *${tipeKta}* sebesar *${nominalStr}* sukses diverifikasi via ${options.paymentChannel || "DOKU Payment Gateway"}.

📋 *RINCIAN PENGAJUAN KTA:*
${displayOrderId ? `📋 *Nomor Order*: ${displayOrderId}\n` : ""}👤 *Nama Anggota*: ${member.name}
🪪 *Nomor KTA*: ${member.ktaNumber || "(Pengajuan Baru)"}
🏹 *Klub/Pangkalan*: ${clubDisplay || "-"}
📱 *WhatsApp*: ${member.whatsapp || "-"}
🏷️ *Jenis Layanan*: ${tipeKta}
💰 *Biaya KTA*: ${nominalStr}

📌 *Status*: DALAM PROSES PENGAJUAN KE FESPATI PUSAT
Pengurus FESPATI Garut sedang memproses pengajuan nomor KTA Anda ke Pengurus Pusat. Anda akan menerima notifikasi begitu KTA resmi aktif.

Pantau status KTA Anda di:
🔗 https://sangsakala.com/kta

Terima kasih.
_Pengurus FESPATI Kabupaten Garut_`;

    sendWhatsAppMessage(member.whatsapp, waMsg).catch((err) =>
      console.warn("⚠️ [Fulfill KTA] Gagal kirim WA notifikasi:", err)
    );
  }

  // 2. Tembusan Laporan ke WhatsApp Group Pengurus FESPATI Garut (Fire-and-Forget)
  const WAG_PENGURUS_KTA = process.env.WAG_KTA_NOTIFICATION || "120363428855563202@g.us";

  const groupMsg = `🔔 *NOTIFIKASI PEMBAYARAN KTA — PENGURUS FESPATI GARUT*

Alhamdulillah, telah diterima pembayaran biaya KTA:
${displayOrderId ? `📋 *Order ID*: ${displayOrderId}\n` : ""}👤 *Nama Anggota*: ${member.name}
🪪 *Nomor KTA*: ${member.ktaNumber || "(Pengajuan Baru)"}
🏹 *Klub/Pangkalan*: ${clubDisplay || "-"}
📱 *No. WhatsApp*: ${member.whatsapp || "-"}
🏷️ *Jenis Pengajuan*: ${tipeKta}
💰 *Nominal*: ${nominalStr}
💳 *Metode/Channel*: ${options.paymentChannel || "DOKU Gateway"}
⏱️ *Waktu*: ${new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB

📌 *Status*: DALAM PENGAJUAN (Menunggu Approval Pengurus & Pusat)
Silakan buka dashboard admin untuk memverifikasi dan mengaktifkan KTA:
🔗 https://admin.sangsakala.com/kta

_Sistem Notifikasi Otomatis Sangsakala_`;

  sendWhatsAppMessage(WAG_PENGURUS_KTA, groupMsg).catch((err) =>
    console.warn("⚠️ [Fulfill KTA] Gagal kirim WA ke WAG Pengurus:", err)
  );

  return { success: true, memberId: ktaMemberId };
}
