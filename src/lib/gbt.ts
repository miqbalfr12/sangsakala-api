import { db } from "../db";
import { eventCategories, participantCategories } from "../db/schema";
import { eq, and, asc, sql } from "drizzle-orm";

const TARGET_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"];

export interface GbtSlot {
  gelombang: number;
  bantalan: number;
  target: string;
  label: string; // e.g. "1-1A"
}

export async function getNextPaymentSeq(): Promise<number> {
  const maxSeqRes = await db
    .select({ maxSeq: sql<number>`COALESCE(MAX(${participantCategories.paymentSeq}), 0)` })
    .from(participantCategories)
    .where(eq(participantCategories.paymentStatus, "LUNAS"));
  return (maxSeqRes[0]?.maxSeq || 0) + 1;
}

export function calculateSlot(
  index: number,
  startGelombang: number = 1,
  startBantalan: number = 1,
  maxBantalan: number = 10,
  targetPerBantalan: number = 3
): GbtSlot {
  const capacityPerGelombang = maxBantalan * targetPerBantalan;

  const gelombangOffset = Math.floor(index / capacityPerGelombang);
  const gelombang = startGelombang + gelombangOffset;

  const remainder = index % capacityPerGelombang;
  const bantalanOffset = Math.floor(remainder / targetPerBantalan);
  const bantalan = startBantalan + bantalanOffset;

  const targetIndex = remainder % targetPerBantalan;
  const target = TARGET_LETTERS[targetIndex] || "A";

  return {
    gelombang,
    bantalan,
    target,
    label: `${gelombang}-${bantalan}${target}`,
  };
}

export async function autoPackCategoryGBT(categoryId: string): Promise<number> {
  const category = await db.query.eventCategories.findFirst({
    where: eq(eventCategories.id, categoryId),
  });
  if (!category) return 0;

  // Proteksi: Official / Pendamping tidak bertanding dan tidak memiliki nomor G-BT
  if (category.isOfficial || category.slug === "official" || category.name.toLowerCase().includes("official")) {
    await db
      .update(participantCategories)
      .set({
        gbtKualLabel: "-",
        gelombangKual: null,
        bantalanKual: null,
        targetKual: null,
      })
      .where(eq(participantCategories.categoryId, categoryId));
    return 0;
  }

  // Ambil semua peserta LUNAS di kategori ini yang bukan manual override
  const pCats = await db.query.participantCategories.findMany({
    where: and(
      eq(participantCategories.categoryId, categoryId),
      eq(participantCategories.paymentStatus, "LUNAS")
    ),
    orderBy: [
      asc(participantCategories.paymentSeq),
      asc(participantCategories.paymentVerifiedAt),
      asc(participantCategories.createdAt),
      asc(participantCategories.id),
    ],
  });

  // Himpun semua slot yang sudah ditempati oleh peserta manual
  const occupiedSlots = new Set<string>();
  for (const pCat of pCats) {
    if (pCat.isGbtKualManual && pCat.gbtKualLabel && pCat.gbtKualLabel !== "-") {
      occupiedSlots.add(pCat.gbtKualLabel);
    }
  }

  let assignedCount = 0;
  let slotIndex = 0;

  for (const pCat of pCats) {
    // Jika admin sudah set manual, pertahankan posisinya
    if (pCat.isGbtKualManual) continue;

    // Cari slot berikutnya yang belum terpakai oleh manual override ataupun peserta lain
    let slot = calculateSlot(
      slotIndex,
      category.startGelombang || 1,
      category.startBantalan || 1,
      category.maxBantalan || 50,
      category.targetPerBantalan || 3
    );

    while (occupiedSlots.has(slot.label)) {
      slotIndex++;
      slot = calculateSlot(
        slotIndex,
        category.startGelombang || 1,
        category.startBantalan || 1,
        category.maxBantalan || 50,
        category.targetPerBantalan || 3
      );
    }

    // Daftarkan slot ini agar tidak dipakai oleh peserta otomatis berikutnya
    occupiedSlots.add(slot.label);

    await db
      .update(participantCategories)
      .set({
        gelombangKual: slot.gelombang,
        bantalanKual: slot.bantalan,
        targetKual: slot.target,
        gbtKualLabel: slot.label,
      })
      .where(eq(participantCategories.id, pCat.id));

    slotIndex++;
    assignedCount++;
  }

  return assignedCount;
}
