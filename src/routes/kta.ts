import { Hono } from "hono";
import { db } from "../db";
import { ktaMembers, paymentTransactions, activityLogs, fespatiClubs } from "../db/schema";
import { eq, desc, ilike, or, and, sql } from "drizzle-orm";
import { requireAuth, requireRole } from "../middleware/jwt";
import type { UserTokenPayload } from "../lib/jwt";
import { sendWhatsAppMessage } from "../utils/whatsapp";

export const ktaRouter = new Hono();

function normalizeString(str: string): string {
  return (str || "")
    .toLowerCase()
    .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function nameMatches(ktaName: string, inputName: string): boolean {
  const normKta = normalizeString(ktaName);
  const normInput = normalizeString(inputName);

  if (normKta === normInput) return true;
  if (normKta.includes(normInput) || normInput.includes(normKta)) return true;

  const ktaWords = normKta.split(" ").filter((w) => w.length > 2);
  const inputWords = normInput.split(" ").filter((w) => w.length > 2);

  if (ktaWords.length > 0 && inputWords.length > 0) {
    const matchCount = inputWords.filter((w) => ktaWords.includes(w)).length;
    if (matchCount >= 2 || (inputWords.length === 1 && matchCount === 1)) {
      return true;
    }
  }

  return false;
}

// ==========================================
// 1. PUBLIC: Verifikasi KTA Real-Time
// ==========================================
ktaRouter.get("/verify/:ktaNumber", async (c) => {
  const rawKta = c.req.param("ktaNumber") || "";
  const inputName = c.req.query("name") || "";
  const cleanKta = rawKta.trim();

  // 1. Jika kosong atau dash
  if (!cleanKta || cleanKta === "-" || cleanKta === "--" || cleanKta === "0") {
    return c.json({
      code: "EMPTY_OR_DASH",
      isValid: true,
      eligibleSelekcab: false,
      member: null,
      message: "Terdaftar sebagai Peserta Scoring Day (Umum / Non-Selekcab).",
      badgeLabel: "PESERTA SCORING DAY (NON-SELEKCAB)",
      badgeColor: "gray",
    });
  }

  const member = await db.query.ktaMembers.findFirst({
    where: sql`TRIM(${ktaMembers.ktaNumber}) = ${cleanKta}`,
  });

  // 2. KTA tidak ditemukan
  if (!member) {
    return c.json({
      code: "NOT_FOUND",
      isValid: false,
      eligibleSelekcab: false,
      member: null,
      message: `Nomor KTA "${cleanKta}" tidak terdaftar dalam database resmi FESPATI Garut. Pastikan nomor benar atau daftar KTA baru.`,
      badgeLabel: "KTA TIDAK DITEMUKAN",
      badgeColor: "red",
    });
  }

  const isExpired =
    member.status === "EXPIRED" ||
    (member.validUntil && new Date(member.validUntil) < new Date());

  // 3. Nama tidak cocok
  if (inputName && !nameMatches(member.name, inputName)) {
    return c.json({
      code: "NAME_MISMATCH",
      isValid: false,
      eligibleSelekcab: false,
      member: {
        id: member.id,
        ktaNumber: member.ktaNumber,
        name: member.name,
        kontingen: member.kontingen,
        validUntil: member.validUntil,
        status: member.status,
      },
      message: `Nomor KTA ini terdaftar atas nama "${member.name}". Nama pendaftar "${inputName}" berbeda. Harap gunakan nama sesuai KTA.`,
      badgeLabel: "NAMA TIDAK COCOK",
      badgeColor: "amber",
    });
  }

  // 4. KTA Expired / Berakhir
  if (isExpired || member.status !== "ACTIVE") {
    return c.json({
      code: "EXPIRED",
      isValid: true,
      eligibleSelekcab: false,
      member: {
        id: member.id,
        ktaNumber: member.ktaNumber,
        name: member.name,
        kontingen: member.kontingen,
        validUntil: member.validUntil,
        status: member.status,
      },
      message: `KTA atas nama ${member.name} masa berlakunya telah berakhir (${member.validUntil || "Kedaluwarsa"}). Silakan perpanjang untuk masuk selekcab.`,
      badgeLabel: "KTA BERAKHIR (NON-SELEKCAB)",
      badgeColor: "amber",
    });
  }

  // 5. KTA Aktif & Nama Cocok
  return c.json({
    code: "ACTIVE_MATCH",
    isValid: true,
    eligibleSelekcab: true,
    member: {
      id: member.id,
      ktaNumber: member.ktaNumber,
      name: member.name,
      kontingen: member.kontingen,
      validUntil: member.validUntil,
      status: member.status,
    },
    message: `KTA Aktif atas nama ${member.name} (${member.kontingen || "Pengcab Garut"}). Berhak mengikuti SELEKCAB & Scoring Day.`,
    badgeLabel: "KTA AKTIF - JALUR SELEKCAB",
    badgeColor: "emerald",
  });
});

// ==========================================
// 2. PUBLIC: Cari Anggota (Fuzzy Search)
// ==========================================
ktaRouter.get("/search", async (c) => {
  const q = (c.req.query("q") || "").trim();
  if (!q || q.length < 2) {
    return c.json({ success: true, data: [] });
  }

  const results = await db.query.ktaMembers.findMany({
    where: or(
      ilike(ktaMembers.name, `%${q}%`),
      ilike(ktaMembers.ktaNumber, `%${q}%`),
      ilike(ktaMembers.kontingen, `%${q}%`)
    ),
    limit: 10,
    orderBy: [desc(ktaMembers.updatedAt)],
  });

  return c.json({
    success: true,
    data: results.map((m) => ({
      id: m.id,
      ktaNumber: m.ktaNumber,
      name: m.name,
      kontingen: m.kontingen,
      validUntil: m.validUntil,
      status: m.status,
    })),
  });
});

// ==========================================
// X. GET /kta/clubs (Public) - Daftar Master Klub
// ==========================================
ktaRouter.get("/clubs", async (c) => {
  try {
    const clubs = await db.query.fespatiClubs.findMany({
      orderBy: (clubs, { asc }) => [asc(clubs.name)],
    });
    return c.json({
      success: true,
      data: clubs,
    });
  } catch (error: any) {
    return c.json({ success: false, message: error.message }, 500);
  }
});

// ==========================================
// 3. PUBLIC: Pendaftaran KTA Baru (Self-Service)
// ==========================================
ktaRouter.post("/register", async (c) => {
  try {
    const body = await c.req.json();
    const {
      name,
      email,
      whatsapp,
      birthDate,
      gender,
      fotoUrl,
      clubId,
      kontingen,
      provinsi,
      kabupatenKota,
      alamat,
      nisn,
      asalSekolah,
    } = body;

    if (!name || name.trim().length < 2) {
      return c.json({ success: false, message: "Nama lengkap wajib diisi minimal 2 karakter." }, 400);
    }

    // --- Validasi Klub ---
    const cleanKontingen = (kontingen || "").trim();
    let validatedClubId = clubId || null;

    if (validatedClubId) {
      const club = await db.query.fespatiClubs.findFirst({
        where: eq(fespatiClubs.id, validatedClubId)
      });
      if (!club) {
        return c.json({ success: false, message: "Klub yang dipilih tidak valid." }, 400);
      }
      if (club.status !== "ACTIVE") {
        return c.json({ success: false, message: `Klub ${club.name} berstatus TIDAK AKTIF. Silakan perpanjang SK Klub Anda terlebih dahulu.` }, 400);
      }
    } else if (cleanKontingen) {
      // Cegah bypass dengan mengetik manual nama klub yang ada di sistem
      const existingClub = await db.query.fespatiClubs.findFirst({
        where: ilike(fespatiClubs.name, cleanKontingen)
      });
      if (existingClub) {
        if (existingClub.status !== "ACTIVE") {
          return c.json({ success: false, message: `Klub ${existingClub.name} berstatus TIDAK AKTIF. Silakan perpanjang SK Klub Anda terlebih dahulu.` }, 400);
        }
        validatedClubId = existingClub.id; // Kaitkan otomatis jika cocok
      }
    }

    const cleanWhatsapp = (whatsapp || "").replace(/[^0-9]/g, "");

    const [newMember] = await db
      .insert(ktaMembers)
      .values({
        name: name.trim(),
        email: (email || "").trim() || null,
        whatsapp: cleanWhatsapp || null,
        birthDate: birthDate || null,
        gender: gender || null,
        fotoUrl: fotoUrl || null,
        clubId: validatedClubId,
        kontingen: cleanKontingen || null,
        provinsi: provinsi || "Jawa Barat",
        kabupatenKota: kabupatenKota || "Garut",
        alamat: (alamat || "").trim() || null,
        nisn: (nisn || "").trim() || null,
        asalSekolah: (asalSekolah || "").trim() || null,
        membershipDuration: "1_TAHUN",
        memberRole: "ANGGOTA",
        status: "PENDING_PAYMENT",
        notes: "Pendaftaran mandiri via portal sangsakala-web",
      })
      .returning();

    return c.json({
      success: true,
      message: "Data calon anggota berhasil disimpan. Silakan lanjutkan ke pembayaran.",
      data: newMember,
    });
  } catch (err: any) {
    console.error("❌ Error registering KTA member:", err);
    return c.json({ success: false, message: err.message || "Gagal mendaftarkan KTA." }, 500);
  }
});

// ==========================================
// 4. PUBLIC: Perpanjangan KTA (Self-Service)
// ==========================================
ktaRouter.post("/renew", async (c) => {
  try {
    const body = await c.req.json();
    const { ktaNumber, whatsapp, email } = body;

    if (!ktaNumber) {
      return c.json({ success: false, message: "Nomor KTA wajib diisi." }, 400);
    }

    const member = await db.query.ktaMembers.findFirst({
      where: sql`TRIM(${ktaMembers.ktaNumber}) = ${String(ktaNumber).trim()}`,
    });

    if (!member) {
      return c.json({ success: false, message: "Nomor KTA tidak ditemukan." }, 404);
    }

    // Cek status klub saat perpanjangan (jika tergabung dalam klub garut)
    if (member.clubId) {
      const club = await db.query.fespatiClubs.findFirst({
        where: eq(fespatiClubs.id, member.clubId)
      });
      if (club && club.status !== "ACTIVE") {
        return c.json({ success: false, message: `Klub ${club.name} berstatus TIDAK AKTIF. Silakan hubungi pengurus klub Anda untuk memperpanjang SK terlebih dahulu.` }, 400);
      }
    } else if (member.kontingen) {
      const existingClub = await db.query.fespatiClubs.findFirst({
        where: ilike(fespatiClubs.name, member.kontingen)
      });
      if (existingClub && existingClub.status !== "ACTIVE") {
        return c.json({ success: false, message: `Klub ${existingClub.name} berstatus TIDAK AKTIF. Silakan hubungi pengurus klub Anda untuk memperpanjang SK terlebih dahulu.` }, 400);
      }
    }

    // Update kontak jika ada
    const [updated] = await db
      .update(ktaMembers)
      .set({
        whatsapp: whatsapp ? whatsapp.replace(/[^0-9]/g, "") : member.whatsapp,
        email: email ? email.trim() : member.email,
        updatedAt: new Date(),
      })
      .where(eq(ktaMembers.id, member.id))
      .returning();

    return c.json({
      success: true,
      message: "Data anggota ditemukan. Silakan lanjutkan ke pembayaran perpanjangan.",
      data: updated,
    });
  } catch (err: any) {
    console.error("❌ Error renewing KTA:", err);
    return c.json({ success: false, message: err.message || "Gagal memproses perpanjangan." }, 500);
  }
});

// ==========================================
// 5. PUBLIC: Cek Status KTA by WA / Email
// ==========================================
ktaRouter.get("/my-status", async (c) => {
  const wa = (c.req.query("whatsapp") || "").replace(/[^0-9]/g, "");
  const email = (c.req.query("email") || "").trim().toLowerCase();

  if (!wa && !email) {
    return c.json({ success: false, message: "Nomor WhatsApp atau email wajib diisi." }, 400);
  }

  const members = await db.query.ktaMembers.findMany({
    where: or(
      wa ? eq(ktaMembers.whatsapp, wa) : undefined,
      email ? eq(ktaMembers.email, email) : undefined
    ),
    orderBy: [desc(ktaMembers.updatedAt)],
  });

  return c.json({
    success: true,
    data: members,
  });
});

// ==========================================
// 6. ADMIN: List Semua Anggota KTA
// ==========================================
ktaRouter.get("/admin/list", requireAuth, async (c) => {
  const status = c.req.query("status"); // PENDING_PAYMENT | DALAM_PENGAJUAN | ACTIVE | EXPIRED | SUSPENDED | REJECTED
  const search = c.req.query("search");
  const page = parseInt(c.req.query("page") || "1");
  const limit = parseInt(c.req.query("limit") || "20");
  const offset = (page - 1) * limit;

  const conditions = [];
  if (status && status !== "ALL") {
    conditions.push(eq(ktaMembers.status, status));
  }
  if (search) {
    conditions.push(
      or(
        ilike(ktaMembers.name, `%${search}%`),
        ilike(ktaMembers.ktaNumber, `%${search}%`),
        ilike(ktaMembers.kontingen, `%${search}%`)
      )
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [data, totalCountResult] = await Promise.all([
    db.query.ktaMembers.findMany({
      where: whereClause,
      limit,
      offset,
      orderBy: [desc(ktaMembers.updatedAt)],
    }),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(ktaMembers)
      .where(whereClause),
  ]);

  const total = totalCountResult[0]?.count || 0;

  // Rekap per status
  const summaryCounts = await db
    .select({
      status: ktaMembers.status,
      count: sql<number>`count(*)::int`,
    })
    .from(ktaMembers)
    .groupBy(ktaMembers.status);

  return c.json({
    success: true,
    data,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      summary: summaryCounts,
    },
  });
});

// ==========================================
// 7. ADMIN: Detail Anggota + Riwayat Transaksi
// ==========================================
ktaRouter.get("/admin/:id", requireAuth, async (c) => {
  const id = c.req.param("id");
  const member = await db.query.ktaMembers.findFirst({
    where: eq(ktaMembers.id, id),
  });

  if (!member) {
    return c.json({ success: false, message: "Anggota tidak ditemukan." }, 404);
  }

  const transactions = await db.query.paymentTransactions.findMany({
    where: eq(paymentTransactions.ktaMemberId, id),
    orderBy: [desc(paymentTransactions.createdAt)],
  });

  return c.json({
    success: true,
    data: {
      ...member,
      transactions,
    },
  });
});

// ==========================================
// 8. ADMIN: Aktivasi KTA (Konfirmasi dari FESPATI Pusat)
// ==========================================
ktaRouter.patch("/admin/:id/activate", requireAuth, requireRole("master", "admin"), async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  const { ktaNumber, validFrom, validUntil, memberRole } = body;
  const user = c.get("user") as UserTokenPayload;

  const member = await db.query.ktaMembers.findFirst({
    where: eq(ktaMembers.id, id),
  });

  if (!member) {
    return c.json({ success: false, message: "Anggota tidak ditemukan." }, 404);
  }

  // Jika input nomor KTA diubah/ditambahkan, pastikan unik
  const finalKtaNumber = ktaNumber ? String(ktaNumber).trim() : member.ktaNumber;
  if (!finalKtaNumber) {
    return c.json({ success: false, message: "Nomor KTA resmi dari pusat wajib diisi untuk aktivasi." }, 400);
  }

  if (finalKtaNumber !== member.ktaNumber) {
    const duplicate = await db.query.ktaMembers.findFirst({
      where: eq(ktaMembers.ktaNumber, finalKtaNumber),
    });
    if (duplicate && duplicate.id !== id) {
      return c.json({ success: false, message: `Nomor KTA "${finalKtaNumber}" sudah digunakan oleh ${duplicate.name}.` }, 400);
    }
  }

  // Default validFrom = hari ini, validUntil = 1 tahun ke depan jika tidak diisi
  const now = new Date();
  const defaultValidFrom = now.toISOString().split("T")[0];
  const nextYear = new Date(now);
  nextYear.setFullYear(nextYear.getFullYear() + 1);
  const defaultValidUntil = nextYear.toISOString().split("T")[0];

  const [updated] = await db
    .update(ktaMembers)
    .set({
      ktaNumber: finalKtaNumber,
      validFrom: validFrom || member.validFrom || defaultValidFrom,
      validUntil: validUntil || defaultValidUntil,
      memberRole: memberRole || member.memberRole || "ANGGOTA",
      status: "ACTIVE",
      approvedBy: user.name || "Admin Panitia",
      approvedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(ktaMembers.id, id))
    .returning();

  // Audit trail
  await db.insert(activityLogs).values({
    userId: user.id,
    userName: user.name,
    action: "activate_kta_member",
    detail: { memberId: id, ktaNumber: finalKtaNumber, name: updated.name },
  });

  return c.json({
    success: true,
    message: `KTA atas nama ${updated.name} berhasil diaktifkan dengan nomor "${finalKtaNumber}".`,
    data: updated,
  });
});

// ==========================================
// 9. ADMIN: Tolak Permohonan KTA
// ==========================================
ktaRouter.patch("/admin/:id/reject", requireAuth, requireRole("master", "admin"), async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  const { reason } = body;
  const user = c.get("user") as UserTokenPayload;

  const [updated] = await db
    .update(ktaMembers)
    .set({
      status: "REJECTED",
      rejectionReason: reason || "Ditolak oleh pengurus / pusat",
      approvedBy: user.name,
      approvedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(ktaMembers.id, id))
    .returning();

  return c.json({
    success: true,
    message: `Permohonan KTA ${updated.name} ditolak.`,
    data: updated,
  });
});

// ==========================================
// 10. ADMIN: Suspend / Bekukan KTA
// ==========================================
ktaRouter.patch("/admin/:id/suspend", requireAuth, requireRole("master", "admin"), async (c) => {
  const id = c.req.param("id");
  const user = c.get("user") as UserTokenPayload;

  const [updated] = await db
    .update(ktaMembers)
    .set({
      status: "SUSPENDED",
      updatedAt: new Date(),
    })
    .where(eq(ktaMembers.id, id))
    .returning();

  return c.json({
    success: true,
    message: `KTA ${updated.name} telah dibekukan (SUSPENDED).`,
    data: updated,
  });
});

// ==========================================
// 11. ADMIN: Edit Data Anggota
// ==========================================
ktaRouter.patch("/admin/:id", requireAuth, async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();

  const [updated] = await db
    .update(ktaMembers)
    .set({
      ...body,
      updatedAt: new Date(),
    })
    .where(eq(ktaMembers.id, id))
    .returning();

  return c.json({
    success: true,
    message: "Data anggota berhasil diperbarui.",
    data: updated,
  });
});

// ==========================================
// 12. ADMIN: Tambah Anggota Manual
// ==========================================
ktaRouter.post("/admin/create", requireAuth, async (c) => {
  try {
    const body = await c.req.json();
    const user = c.get("user") as UserTokenPayload;

    const [created] = await db
      .insert(ktaMembers)
      .values({
        ...body,
        name: typeof body.name === 'string' ? body.name.trim() : body.name,
        ktaNumber: typeof body.ktaNumber === 'string' && body.ktaNumber.trim() ? body.ktaNumber.trim() : null,
        whatsapp: typeof body.whatsapp === 'string' ? body.whatsapp.trim() : body.whatsapp,
        email: typeof body.email === 'string' ? body.email.trim() : body.email,
        kontingen: typeof body.kontingen === 'string' ? body.kontingen.trim() : body.kontingen,
        approvedBy: user.name,
        approvedAt: body.status === "ACTIVE" ? new Date() : null,
        notes: body.notes || `Input manual oleh ${user.name}`,
      })
      .returning();

    return c.json({
      success: true,
      message: `Anggota ${created.name} berhasil ditambahkan.`,
      data: created,
    });
  } catch (err: any) {
    return c.json({ success: false, message: err.message || "Gagal menambahkan anggota." }, 500);
  }
});
