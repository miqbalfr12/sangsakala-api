import { db } from "./index";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  panitiaUsers,
  scoreQueue,
  scoreRecords,
} from "./schema";
import Papa from "papaparse";
import bcrypt from "bcryptjs";
import { eq, and } from "drizzle-orm";
import { autoPackCategoryGBT } from "../lib/gbt";

const MASTER_SPREADSHEET_ID = "1IXJWpsUVXHJ0BOEfzyFypFzgXbssNgPBEpDVG23Gi_8";
const EVENT_SLUG = "indonesia-horsebow-competition-2026";

function cleanString(val: any): string {
  if (val === null || val === undefined) return "";
  return String(val).replace(/^'/, "").trim();
}

function parseDateToISO(val: any): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? null : val.toISOString().split("T")[0];
  }

  const str = String(val).replace(/^'/, "").trim();
  if (!str || str === "-" || str.toLowerCase() === "null" || str.toLowerCase() === "undefined") {
    return null;
  }

  const ymdMatch = str.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (ymdMatch) {
    const [, y, m, d] = ymdMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    const [, d, m, y] = dmyMatch;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed.toISOString().split("T")[0];
  }

  return null;
}

function normalizeCategorySlug(rawKat: string): string {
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

export async function migrateFromSheet(options: { clearDb?: boolean } = {}) {
  console.log("📥 [Migrasi] Memulai impor data dari Google Spreadsheet Master...");

  // 1. Dapatkan Event ID
  const event = await db.query.events.findFirst({
    where: eq(events.slug, EVENT_SLUG),
  });
  if (!event) {
    throw new Error(`Event dengan slug "${EVENT_SLUG}" tidak ditemukan. Jalankan seed terlebih dahulu.`);
  }
  const eventId = event.id;

  // Bersihkan data lama jika diminta
  if (options.clearDb) {
    console.log("🧹 [Migrasi] Membersihkan data peserta, kategori peserta, dan skor lama...");
    await db.delete(scoreRecords);
    await db.delete(scoreQueue);
    await db.delete(participantCategories);
    await db.delete(participants);
    console.log("✅ [Migrasi] Data peserta dan scoring berhasil dikosongkan.");
  }

  // 2. Cache Semua Kategori
  const allCategories = await db.query.eventCategories.findMany({
    where: eq(eventCategories.eventId, eventId),
  });
  const categoryMap = new Map<string, typeof allCategories[0]>();
  for (const c of allCategories) {
    categoryMap.set(c.slug, c);
  }

  // 3. Impor Data Panitia
  console.log("👥 [Migrasi] Menarik data tab 'Data Panitia'...");
  const urlPanitia = `https://docs.google.com/spreadsheets/d/${MASTER_SPREADSHEET_ID}/gviz/tq?tqx=out:csv&sheet=Data%20Panitia`;
  try {
    const resPanitia = await fetch(urlPanitia);
    if (resPanitia.ok) {
      const textPanitia = await resPanitia.text();
      const parsedPanitia = Papa.parse<any>(textPanitia, { header: true, skipEmptyLines: true });
      let panitiaCount = 0;

      for (const row of parsedPanitia.data) {
        const nama = cleanString(row["Nama"]);
        const role = cleanString(row["Role"]).toLowerCase();
        const pin = cleanString(row["PIN"]);
        const status = cleanString(row["Status"]).toLowerCase() || "active";

        if (!nama || !pin || !role) continue;

        const existingPanitia = await db.query.panitiaUsers.findFirst({
          where: and(eq(panitiaUsers.name, nama), eq(panitiaUsers.role, role)),
        });

        const pinHash = await bcrypt.hash(pin, 10);

        if (!existingPanitia) {
          await db.insert(panitiaUsers).values({
            eventId,
            name: nama,
            pinHash,
            role,
            status: status === "aktif" || status === "active" ? "active" : "inactive",
          });
          panitiaCount++;
        } else {
          // Update status & PIN
          await db
            .update(panitiaUsers)
            .set({
              pinHash,
              status: status === "aktif" || status === "active" ? "active" : "inactive",
            })
            .where(eq(panitiaUsers.id, existingPanitia.id));
        }
      }
      console.log(`✅ [Migrasi] Berhasil menyinkronkan data panitia (${parsedPanitia.data.length} baris di sheet)`);
    }
  } catch (err: any) {
    console.warn("⚠️ [Migrasi] Gagal menarik Data Panitia:", err.message);
  }

  // 4. Impor Data Peserta & Pendaftaran
  console.log("🏹 [Migrasi] Menarik data tab 'Pendaftaran Event'...");
  const urlPeserta = `https://docs.google.com/spreadsheets/d/${MASTER_SPREADSHEET_ID}/gviz/tq?tqx=out:csv&sheet=Pendaftaran%20Event`;
  const resPeserta = await fetch(urlPeserta);
  if (!resPeserta.ok) {
    throw new Error(`Gagal fetch Pendaftaran Event (Status: ${resPeserta.status})`);
  }

  const textPeserta = await resPeserta.text();
  const parsedPeserta = Papa.parse<any>(textPeserta, { header: true, skipEmptyLines: true });

  console.log(`📊 [Migrasi] Memproses ${parsedPeserta.data.length} baris pendaftar...`);

  let pesertaInserted = 0;
  let pCatInserted = 0;
  let lunasSeq = 0;

  for (const row of parsedPeserta.data) {
    const uniqueId = cleanString(row["ID Peserta"]);
    const orderId = cleanString(row["Order ID"]);
    const name = cleanString(row["Name"]) || cleanString(row["Nama Peserta"]) || cleanString(row["Nama"]);
    const rawKategori = cleanString(row["Kategori"]);
    const koordinator = cleanString(row["Koordinator"]) || null;
    const tipe = cleanString(row["Tipe"]) || "Individu";
    const totalTagihanRaw = cleanString(row["Total Tagihan"]).replace(/[^0-9]/g, "");
    const totalPrice = totalTagihanRaw ? parseInt(totalTagihanRaw, 10) : 0;

    if (!uniqueId || !name) continue;

    // Normalisasi Gender
    let gender = cleanString(row["Jenis Kelamin"]).toUpperCase();
    if (gender.startsWith("L")) gender = "L";
    else if (gender.startsWith("P")) gender = "P";
    else gender = "L";

    // 4.1 Upsert Participant
    let participant = await db.query.participants.findFirst({
      where: eq(participants.uniqueId, uniqueId),
    });

    if (!participant) {
      const [newParticipant] = await db
        .insert(participants)
        .values({
          uniqueId,
          eventId,
          orderId: orderId || "DIRECT",
          name,
          email: cleanString(row["Email Address"]) || cleanString(row["Email"]) || null,
          whatsapp: cleanString(row["No kontak"]) || cleanString(row["WhatsApp"]) || null,
          kontingen: cleanString(row["Asal Kontingen"]) || cleanString(row["Klub"]) || null,
          asalSekolah: cleanString(row["Asal Sekolah"]) || null,
          birthDate: parseDateToISO(row["Tanggal lahir"]),
          ageAtEvent: isNaN(parseInt(cleanString(row["Umur Saat Acara"]))) ? null : parseInt(cleanString(row["Umur Saat Acara"])),
          gender,
          provinsi: cleanString(row["Provinsi"]) || null,
          kabupatenKota: cleanString(row["Kabupaten/Kota"]) || null,
          koordinatorName: koordinator,
          registrationType: tipe,
          totalPrice,
        })
        .returning();
      participant = newParticipant;
      pesertaInserted++;
    } else {
      await db
        .update(participants)
        .set({
          koordinatorName: koordinator || participant.koordinatorName,
          registrationType: tipe || participant.registrationType,
          totalPrice: totalPrice || participant.totalPrice,
          provinsi: cleanString(row["Provinsi"]) || participant.provinsi,
          kabupatenKota: cleanString(row["Kabupaten/Kota"]) || participant.kabupatenKota,
        })
        .where(eq(participants.id, participant.id));
    }

    // 4.2 Pasangkan ke Kategori (Bisa multiple kategori jika dipisahkan koma)
    const kategoriList = rawKategori
      .split(/[,;]+/)
      .map((k) => normalizeCategorySlug(k))
      .filter(Boolean);

    for (const katSlug of kategoriList) {
      const targetCategory = categoryMap.get(katSlug);
      if (!targetCategory) {
        console.warn(`⚠️ [Migrasi] Kategori "${katSlug}" tidak dikenali untuk peserta ${uniqueId} (${name})`);
        continue;
      }

      // Status Pembayaran & Kehadiran
      const rawStatus = cleanString(row["Status Tagihan"]).toUpperCase();
      let paymentStatus = "PENDING";
      if (rawStatus.includes("LUNAS")) paymentStatus = "LUNAS";
      else if (rawStatus.includes("VALIDASI")) paymentStatus = "MENUNGGU_VALIDASI";
      else if (rawStatus.includes("TOLAK")) paymentStatus = "DITOLAK";
      else if (rawStatus.includes("REVISI")) paymentStatus = "REVISI_BUKTI";

      const hadir = cleanString(row["Kehadiran"]).toLowerCase() === "hadir";
      const buktiUrl = cleanString(row["Bukti Pembayaran"]) || null;
      const fotoAbsenUrl = cleanString(row["Foto"]) || null;
      const paymentSeq = paymentStatus === "LUNAS" ? ++lunasSeq : null;

      const existingPCat = await db.query.participantCategories.findFirst({
        where: and(
          eq(participantCategories.participantId, participant.id),
          eq(participantCategories.categoryId, targetCategory.id)
        ),
      });

      if (!existingPCat) {
        await db.insert(participantCategories).values({
          participantId: participant.id,
          categoryId: targetCategory.id,
          paymentStatus,
          paymentSeq,
          paymentVerifiedAt: paymentStatus === "LUNAS" ? new Date() : null,
          buktiUrl,
          hadir,
          fotoAbsenUrl,
        });
        pCatInserted++;
      } else {
        await db
          .update(participantCategories)
          .set({
            paymentStatus,
            paymentSeq: paymentSeq || existingPCat.paymentSeq,
            buktiUrl: buktiUrl || existingPCat.buktiUrl,
            hadir: hadir || existingPCat.hadir,
            fotoAbsenUrl: fotoAbsenUrl || existingPCat.fotoAbsenUrl,
          })
          .where(eq(participantCategories.id, existingPCat.id));
      }
    }
  }

  console.log("🎯 [Migrasi] Mengatur susunan G-BT untuk seluruh kategori...");
  for (const cat of allCategories) {
    await autoPackCategoryGBT(cat.id);
  }

  console.log(`🎉 [Migrasi] Selesai! Ditambahkan ${pesertaInserted} peserta & ${pCatInserted} entri kategori dengan G-BT terpack.`);
}

// Jalankan jika dipanggil langsung via CLI
if (import.meta.main) {
  const shouldClear = process.argv.includes("--clear");
  migrateFromSheet({ clearDb: shouldClear })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("❌ [Migrasi] Gagal:", err);
      process.exit(1);
    });
}

