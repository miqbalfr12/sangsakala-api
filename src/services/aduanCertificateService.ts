import { db } from "../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  activityLogs,
  aduanMatches,
} from "../db/schema";
import { eq, and, inArray, sql, not } from "drizzle-orm";
import { isUUID, getActiveEvent } from "../routes/admin/_helpers";

export async function updateJuaraLabel(pCatId: string, juaraLabel: string | null) {
  if (!pCatId) {
    throw new Error("pCatId wajib diisi");
  }

  await db.update(participantCategories)
    .set({ juaraLabel: juaraLabel || null })
    .where(eq(participantCategories.id, pCatId));

  // Audit Trail
  await db.insert(activityLogs).values({
    action: "gbt_update_juara",
    userName: "Admin",
    detail: {
      pCatId,
      juaraLabel: juaraLabel || null,
    },
  }).catch(() => {});

  return { success: true, message: "Berhasil update juaraLabel" };
}

export async function syncAduanCertificates(targetEventId?: string, targetCategoryId?: string) {
  // Tentukan Event Scope: wajib terisolasi ke event tertentu!
  let activeEv: any = null;
  if (targetEventId) {
    activeEv = await db.query.events.findFirst({ where: eq(events.id, targetEventId) });
  } else {
    activeEv = await getActiveEvent();
  }

  if (!activeEv) {
    throw new Error("Event aktif tidak ditemukan");
  }

  // Ambil SELURUH kategori untuk event ini (diurutkan secara kanonikal)
  const allCategoriesRaw = await db.query.eventCategories.findMany({
    where: eq(eventCategories.eventId, activeEv.id),
  });

  const allCategories = allCategoriesRaw.sort((a, b) => {
    const getAgeVal = (n: string) => {
      const s = n.toLowerCase();
      if (s.includes("u9")) return 1;
      if (s.includes("u12")) return 2;
      if (s.includes("u15")) return 3;
      if (s.includes("u18") || s.includes("remaja")) return 4;
      if (s.includes("dewasa") || s.includes("umum") || s.includes("50m")) return 5;
      return 99;
    };
    const getGenderVal = (n: string) => {
      const s = n.toLowerCase();
      if (s.includes("putra") || s.includes("pa")) return 1;
      if (s.includes("putri") || s.includes("pi")) return 2;
      return 3;
    };
    const ageDiff = getAgeVal(a.name) - getAgeVal(b.name);
    if (ageDiff !== 0) return ageDiff;
    const genderDiff = getGenderVal(a.name) - getGenderVal(b.name);
    if (genderDiff !== 0) return genderDiff;
    return a.name.localeCompare(b.name);
  });

  // Tentukan kategori mana yang akan diproses pada eksekusi kali ini
  const categoriesToProcess = targetCategoryId
    ? allCategories.filter((c) => c.id === targetCategoryId)
    : allCategories;

  let totalSyncedCount = 0;

  const isSelekcab =
    activeEv?.slug?.includes("selekcab") ||
    activeEv?.slug?.includes("scoring-day");
  const isGhs =
    activeEv?.slug?.includes("garut-horsebow-scoring") ||
    activeEv?.slug?.includes("ghs");

  const certConfig = (activeEv?.config as any)?.certificate;
  const eventCode = certConfig?.eventCode || (isGhs ? "GHSD" : isSelekcab ? "SDSG" : "IHC");
  const period = certConfig?.period || (isGhs ? "VIII-2026" : isSelekcab ? "X-2026" : "IX-2026");

  // Hitung starting offset:
  // Jika targetCategoryId ditentukan, cari nomor urut tertinggi dari kategori LAIN di event yang sama
  // agar nomor kategori ini otomatis melanjutkan (continuous numbering) dan tidak ada nomor ganda dalam satu event!
  let currentOffset = 0;
  if (targetCategoryId) {
    const existingOtherCerts = await db
      .select({ certNum: participantCategories.certificateNumber })
      .from(participantCategories)
      .innerJoin(eventCategories, eq(participantCategories.categoryId, eventCategories.id))
      .where(
        and(
          eq(eventCategories.eventId, activeEv.id),
          not(eq(eventCategories.id, targetCategoryId)),
          sql`${participantCategories.certificateNumber} IS NOT NULL`
        )
      );

    for (const row of existingOtherCerts) {
      if (!row.certNum) continue;
      const parts = (row.certNum as string).split("/");
      const firstPart = parts[0] || "";
      const seq = parseInt(firstPart, 10);
      if (!isNaN(seq) && seq > currentOffset) {
        currentOffset = seq;
      }
    }
  }

  // Process each category inside this isolated event
  for (const cat of categoriesToProcess) {
    const pCats = await db.query.participantCategories.findMany({
      where: eq(participantCategories.categoryId, cat.id),
    });

    if (pCats.length === 0) continue;

    const parts = await db.query.participants.findMany({
      where: inArray(participants.id, pCats.map((p) => p.participantId)),
    });
    const partMap = new Map(parts.map((p) => [p.id, p]));

    // Sort pCats based on participant uniqueId
    pCats.sort((a, b) => {
      const pA = partMap.get(a.participantId);
      const pB = partMap.get(b.participantId);
      const idA = pA?.uniqueId || "";
      const idB = pB?.uniqueId || "";
      return idA.localeCompare(idB);
    });

    // Assign certificate numbers sequentially
    for (const pCat of pCats) {
      const p = partMap.get(pCat.participantId);
      if (!p) continue;

      currentOffset++;
      totalSyncedCount++;
      const seqNum = currentOffset.toString().padStart(3, "0");
      const cleanId = (p.uniqueId || "").startsWith("P-") ? p.uniqueId : `P-${p.uniqueId || ""}`;
      const certNum = `${seqNum}/${eventCode}/${cleanId}/${period}`;

      await db
        .update(participantCategories)
        .set({ certificateNumber: certNum })
        .where(eq(participantCategories.id, pCat.id));
    }
  }

  return {
    success: true,
    message: `Berhasil mensinkronisasi nomor sertifikat untuk event ${activeEv.name}`,
    event: activeEv.slug,
    totalSynced: totalSyncedCount,
  };
}

export async function clearJuara(categoryId: string) {
  const category = await db.query.eventCategories.findFirst({
    where: isUUID(categoryId)
      ? eq(eventCategories.id, categoryId)
      : eq(eventCategories.slug, categoryId),
  });

  if (!category) {
    throw new Error("Kategori tidak ditemukan");
  }

  // Reset juaraLabel to null for all participants in this category
  await db.update(participantCategories)
    .set({ juaraLabel: null })
    .where(eq(participantCategories.categoryId, category.id));

  return { success: true, message: "Status Juara berhasil dibersihkan" };
}

export async function releaseJuara(categoryId: string) {
  const category = await db.query.eventCategories.findFirst({
    where: isUUID(categoryId)
      ? eq(eventCategories.id, categoryId)
      : eq(eventCategories.slug, categoryId),
  });

  if (!category) {
    throw new Error("Kategori tidak ditemukan");
  }

  const matches = await db.query.aduanMatches.findMany({
    where: and(
      eq(aduanMatches.categoryId, category.id),
      eq(aduanMatches.status, "DONE")
    ),
  });

  if (matches.length === 0) {
    throw new Error("Belum ada pertandingan Aduan yang selesai (Status DONE)");
  }

  // Cari pertandingan Final Emas & Perebutan Juara 3 secara dinamis berdasarkan nama babak
  const finalMatch = matches.find((m) =>
    m.roundKey === "final" || (m.round && m.round.toLowerCase().includes("final emas")) || (m.round && m.round.toLowerCase().includes("juara 1 & 2"))
  ) || matches.find((m) => m.round && m.round.toLowerCase().includes("final"));

  const j3Match = matches.find((m) =>
    m.roundKey === "j3" || (m.round && m.round.toLowerCase().includes("juara 3"))
  );

  if (!finalMatch && !j3Match) {
    throw new Error("Belum ada pertandingan Final atau Perebutan Juara 3 yang berstatus DONE");
  }

  let juara1Id: string | null = null;
  let juara2Id: string | null = null;
  let juara3Id: string | null = null;

  if (finalMatch && finalMatch.winnerId) {
    juara1Id = finalMatch.winnerId;
    juara2Id = finalMatch.participantAId === finalMatch.winnerId ? finalMatch.participantBId : finalMatch.participantAId;
  }

  if (j3Match && j3Match.winnerId) {
    juara3Id = j3Match.winnerId;
  }

  let updatedCount = 0;
  const catName = category.name.toUpperCase();

  // Reset all juaraLabel for this category
  await db.update(participantCategories)
    .set({ juaraLabel: null })
    .where(eq(participantCategories.categoryId, category.id));

  if (juara1Id) {
    await db.update(participantCategories)
      .set({ juaraLabel: "JUARA 1 " + catName })
      .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara1Id)));
    updatedCount++;
  }
  if (juara2Id) {
    await db.update(participantCategories)
      .set({ juaraLabel: "JUARA 2 " + catName })
      .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara2Id)));
    updatedCount++;
  }
  if (juara3Id) {
    await db.update(participantCategories)
      .set({ juaraLabel: "JUARA 3 " + catName })
      .where(and(eq(participantCategories.categoryId, category.id), eq(participantCategories.participantId, juara3Id)));
    updatedCount++;
  }

  if (updatedCount === 0) {
    throw new Error("Tidak ada pemenang yang bisa ditentukan dari pertandingan tersebut");
  }

  return {
    success: true,
    message: `Berhasil merilis ${updatedCount} sertifikat juara!`,
    updatedCount,
  };
}
