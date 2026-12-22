import { db } from "../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  scoreRecords,
  rankings,
  aduanMatches,
} from "../db/schema";
import { eq, and } from "drizzle-orm";
import { calculateRambahanScores } from "../lib/scoring";
import { updateCategoryRankings } from "../routes/scores/input";

const API_KEY = process.env.GOOGLE_API_KEY;
if (!API_KEY) {
  throw new Error(
    "Missing GOOGLE_API_KEY environment variable. Set it before running migrate-garut-horsebow.ts."
    );
}  

const KUMPULAN_SHEET = [
  { slug: "dewasa-putra", name: "Dewasa Putra", id: "1Fatvwj9KKj9BlX5Lw1t1G9bhpk1HG1mDnhF99CnrzmM" },
  { slug: "dewasa-putri", name: "Dewasa Putri", id: "1FU9CLWQHDCPUFXTdwClLuKDzRt0SM2u2nGSbUG2lwjQ" },
  { slug: "u9-putra", name: "U9 Putra", id: "1sv0f6yybcLXff2VxtV4JgZuYwZeFDV7qt7SuMlY2eVM" },
  { slug: "u9-putri", name: "U9 Putri", id: "1P3mqZmqGMA_PgqSG71J7SmkPDwHDLrC9_J2razaVJ2w" },
  { slug: "u12-putra", name: "U12 Putra", id: "11d2zEdxN_R0kCKZiiurufeZg4jGj5DupHCTCmojlQOk" },
  { slug: "u12-putri", name: "U12 Putri", id: "1XsG5fL45uKCWhuvyqE7CRRSDHSVHvIv5lfEXnavch-A" },
  { slug: "u15-putra", name: "U15 Putra", id: "1yWy-vU-RQJ4N7HnWPuoFbgeOl3Djw7oEZCBhqYQrCmI" },
  { slug: "u15-putri", name: "U15 Putri", id: "1DWTtqksp2ApDuiX4AGiBtmmORGYNfJadOSp8X0ZcTyw" },
];

const EVENT_SLUG = "garut-horsebow-scoring";
const EVENT_NAME = "Garut Horsebow Scoring 2026";
const EVENT_DATE = "2026-08-15";
const EVENT_VENUE = "Lapangan Panahan Fespati Garut - SOR RAA Adiwijaya";

interface SheetRambahanCol {
  startIndex: number;
  endIndex: number;
  nomor: number;
}

const isTrue = (v: unknown) =>
  v === true || String(v).toUpperCase() === "TRUE" || v === 1 || v === "1";

function parseTargetLetter(bantalanStr: string): { bantalanNum: number; targetLetter: string } {
  const clean = String(bantalanStr || "").trim();
  const match = clean.match(/^(\d+)\s*([A-Za-z])?$/);
  if (match) {
    return {
      bantalanNum: parseInt(match[1], 10),
      targetLetter: (match[2] || "A").toUpperCase(),
    };
  }
  const num = parseInt(clean, 10);
  return {
    bantalanNum: isNaN(num) ? 1 : num,
    targetLetter: "A",
  };
}

function generateUniqueId(usedSet: Set<string>): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  do {
    code = "P-" + Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  } while (usedSet.has(code));
  usedSet.add(code);
  return code;
}

function extractAduanParticipant(
  allRows: any[][],
  nameRowIdx: number,
  labelCol: number,
  nameCol: number
) {
  const nameRow = allRows[nameRowIdx] || [];
  const kontingenRow = allRows[nameRowIdx + 1] || [];
  const rawLabel = String(nameRow[labelCol] || "").trim();
  const rawName = String(nameRow[nameCol] || "").trim();
  const kontingen = String(kontingenRow[nameCol] || "").trim();

  let detailCol = nameCol + 1;
  const r1Arrows: string[] = [];
  const r2Arrows: string[] = [];
  let r1Total = 0;
  let r2Total = 0;
  let soScore = "";
  let totalScore = 0;

  let currentR = 1;
  while (detailCol < nameRow.length) {
    const header = String(nameRow[detailCol] || "").trim().toUpperCase();
    if (!header) break;
    const val = String(kontingenRow[detailCol] || "").trim();

    if (header.startsWith("A")) {
      if (currentR === 1) r1Arrows.push(val);
      else r2Arrows.push(val);
    } else if (header === "R1") {
      r1Total = parseInt(val, 10) || 0;
      currentR = 2;
    } else if (header === "R2") {
      r2Total = parseInt(val, 10) || 0;
    } else if (header === "SO") {
      soScore = val;
      const scoreRaw = String(nameRow[detailCol + 1] || "").trim();
      const scoreFromNext = String(kontingenRow[detailCol + 1] || "").trim();
      totalScore = parseInt(scoreRaw || scoreFromNext || "0", 10) || (r1Total + r2Total);
      break;
    }
    detailCol++;
  }

  return {
    rawLabel,
    name: rawName,
    kontingen,
    r1Arrows,
    r2Arrows,
    r1Total,
    r2Total,
    soScore,
    totalScore: totalScore || (r1Total + r2Total),
  };
}

async function insertAduanScoreRecords(
  eventId: string,
  categoryId: string,
  participantId: string,
  tahapNames: string[],
  pDetails: ReturnType<typeof extractAduanParticipant>
) {
  for (const tahap of tahapNames) {
    if (pDetails.r1Arrows.length > 0) {
      const calc1 = calculateRambahanScores(pDetails.r1Arrows, "RING_6", 6);
      await db
        .insert(scoreRecords)
        .values({
          eventId,
          categoryId,
          participantId,
          tahap,
          rambahanNumber: 1,
          scores: pDetails.r1Arrows,
          total: pDetails.r1Total || calc1.total,
          jmlPlus: calc1.jmlPlus,
          jml6: calc1.jml6,
          jml5: calc1.jml5,
          jml4: calc1.jml4,
          jml3: calc1.jml3,
          jml2: calc1.jml2,
          jml1: calc1.jml1,
        })
        .onConflictDoUpdate({
          target: [
            scoreRecords.participantId,
            scoreRecords.categoryId,
            scoreRecords.tahap,
            scoreRecords.rambahanNumber,
          ],
          set: {
            scores: pDetails.r1Arrows,
            total: pDetails.r1Total || calc1.total,
            jmlPlus: calc1.jmlPlus,
            jml6: calc1.jml6,
          },
        });
    }

    if (pDetails.r2Arrows.length > 0) {
      const calc2 = calculateRambahanScores(pDetails.r2Arrows, "RING_6", 6);
      await db
        .insert(scoreRecords)
        .values({
          eventId,
          categoryId,
          participantId,
          tahap,
          rambahanNumber: 2,
          scores: pDetails.r2Arrows,
          total: pDetails.r2Total || calc2.total,
          jmlPlus: calc2.jmlPlus,
          jml6: calc2.jml6,
          jml5: calc2.jml5,
          jml4: calc2.jml4,
          jml3: calc2.jml3,
          jml2: calc2.jml2,
          jml1: calc2.jml1,
        })
        .onConflictDoUpdate({
          target: [
            scoreRecords.participantId,
            scoreRecords.categoryId,
            scoreRecords.tahap,
            scoreRecords.rambahanNumber,
          ],
          set: {
            scores: pDetails.r2Arrows,
            total: pDetails.r2Total || calc2.total,
            jmlPlus: calc2.jmlPlus,
            jml6: calc2.jml6,
          },
        });
    }
  }
}

export async function runMigration(dryRun = false) {
  console.log(`====================================================`);
  console.log(`🚀 MEMULAI MIGRASI: ${EVENT_NAME} (${EVENT_SLUG})`);
  console.log(`Mode Dry-Run: ${dryRun ? "YA (Simulasi)" : "TIDAK (Tulis ke Database)"}`);
  console.log(`====================================================\n`);

  let targetEvent: any = null;
  const existingUniqueIdsSet = new Set<string>();

  if (!dryRun) {
    const allExisting = await db.select({ uniqueId: participants.uniqueId }).from(participants);
    for (const p of allExisting) {
      if (p.uniqueId) existingUniqueIdsSet.add(p.uniqueId);
    }
    // 1. Upsert Event
    const existingEvents = await db.select().from(events).where(eq(events.slug, EVENT_SLUG));
    if (existingEvents.length > 0) {
      targetEvent = existingEvents[0];
      console.log(`[EVENT] Event ditemukan di DB (ID: ${targetEvent.id}). Menggunakan event ini.`);
    } else {
      const [newEvent] = await db
        .insert(events)
        .values({
          slug: EVENT_SLUG,
          name: EVENT_NAME,
          dateStart: EVENT_DATE,
          dateEnd: EVENT_DATE,
          venue: EVENT_VENUE,
          status: "finished",
          ktaRequirement: "NOT_REQUIRED",
          paymentMethod: "MANUAL",
          config: {
            theme: "ghs",
            legacy_source: "google_sheets",
            migrated_at: new Date().toISOString(),
          },
        })
        .returning();
      targetEvent = newEvent;
      console.log(`[EVENT] Event baru berhasil dibuat (ID: ${targetEvent.id}).`);
    }
  } else {
    targetEvent = { id: "dry-run-event-id", slug: EVENT_SLUG };
  }

  // 2. Iterasi Kategori Sheet
  let totalPesertaGlobal = 0;
  let totalScoreRecordsGlobal = 0;
  let totalMatchesGlobal = 0;

  for (const catConfig of KUMPULAN_SHEET) {
    console.log(`\n----------------------------------------------------`);
    console.log(`📂 Memproses Kategori: ${catConfig.name} (${catConfig.slug})`);
    console.log(`   Spreadsheet ID: ${catConfig.id}`);

    const SHEET_NAME = encodeURIComponent("Input Skor!A:ZZ");
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${catConfig.id}/values/${SHEET_NAME}?key=${API_KEY}`;

    let data: any = null;
    try {
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
      }
      data = await res.json();
    } catch (err: any) {
      console.error(`❌ Gagal mengambil data sheet untuk ${catConfig.name}:`, err.message);
      continue;
    }

    if (!data.values || data.values.length <= 3) {
      console.warn(`⚠️ Sheet ${catConfig.name} kosong atau tidak memiliki baris data.`);
      continue;
    }

    const rawData: any[][] = data.values;
    const row1 = rawData[0] || [];
    const row2 = rawData[1] || [];

    // --- DETEKSI STRUKTUR KOLOM ---
    const colGelombang = 0;
    const colBantalan = 1;
    const colNama = 2;
    const colKontingen = 3;
    let colTotalSkor = -1;
    let colRank = -1;
    const rambahanCols: SheetRambahanCol[] = [];
    let currentRambahan = -1;
    let currentStartIndex = -1;

    let elimColGelombang = -1;
    let elimColBantalan = -1;
    let elimColNama = -1;
    let elimColKontingen = -1;
    let elimColTotalSkor = -1;
    let elimColRank = -1;
    const elimRambahanCols: SheetRambahanCol[] = [];
    let elimCurrentRambahan = -1;
    let elimCurrentStartIndex = -1;

    let eliminasiStartIndex = -1;
    let aduanStartIndex = -1;
    let baganSize = 0;

    let showEliminasi = false;
    let showAduan = false;

    // Deteksi blok dari baris 1
    for (let i = 0; i < row1.length; i++) {
      const cell = row1[i] ? String(row1[i]).trim() : "";
      if (cell === "ELIMINASI") eliminasiStartIndex = i;
      if (cell.startsWith("ADUAN BAGAN ")) {
        aduanStartIndex = i;
        baganSize = parseInt(cell.replace("ADUAN BAGAN ", ""), 10);
      }
    }

    // Cek feature flag dari baris gap sebelum blok
    if (eliminasiStartIndex > 0) {
      const gapIdx = eliminasiStartIndex - 1;
      for (let r = 0; r < 3; r++) {
        if (isTrue(rawData[r]?.[gapIdx])) {
          showEliminasi = true;
          break;
        }
      }
    }
    if (aduanStartIndex > 0) {
      const gapIdx = aduanStartIndex - 1;
      for (let r = 0; r < 3; r++) {
        if (isTrue(rawData[r]?.[gapIdx])) {
          showAduan = true;
          break;
        }
      }
    }

    // Parsing Header Kualifikasi (Row 2)
    for (let i = 0; i < row2.length; i++) {
      if (eliminasiStartIndex !== -1 && i >= eliminasiStartIndex) break;
      const cell = row2[i] ? String(row2[i]).trim() : "";
      if (cell === "Total Skor" && colTotalSkor === -1) colTotalSkor = i;
      if (cell === "Rank" && colRank === -1) colRank = i;
      if (cell.startsWith("Rambahan ")) {
        const num = parseInt(cell.replace("Rambahan ", ""), 10);
        if (!isNaN(num)) {
          currentRambahan = num;
          currentStartIndex = i;
        }
      } else if (cell.startsWith("Total R") && currentRambahan !== -1) {
        const num = parseInt(cell.replace("Total R", ""), 10);
        if (num === currentRambahan) {
          rambahanCols.push({
            nomor: currentRambahan,
            startIndex: currentStartIndex,
            endIndex: i,
          });
          currentRambahan = -1;
        }
      }
    }

    // Parsing Header Eliminasi (Row 2)
    if (eliminasiStartIndex !== -1) {
      for (let i = eliminasiStartIndex; i < row2.length; i++) {
        if (aduanStartIndex !== -1 && i >= aduanStartIndex) break;
        const cell = row2[i] ? String(row2[i]).trim() : "";
        if (cell === "Gelombang" && elimColGelombang === -1) elimColGelombang = i;
        if (cell === "No. Bantalan" && elimColBantalan === -1) elimColBantalan = i;
        if (cell === "Nama Peserta" && elimColNama === -1) elimColNama = i;
        if (cell === "Asal Kontingen" && elimColKontingen === -1) elimColKontingen = i;
        if (cell === "Total Skor" && elimColTotalSkor === -1) elimColTotalSkor = i;
        if (cell === "Rank Eliminasi" && elimColRank === -1) elimColRank = i;
        if (cell.startsWith("Elim Rambahan ")) {
          const num = parseInt(cell.replace("Elim Rambahan ", ""), 10);
          if (!isNaN(num)) {
            elimCurrentRambahan = num;
            elimCurrentStartIndex = i;
          }
        } else if (cell.startsWith("Total R") && elimCurrentRambahan !== -1) {
          const num = parseInt(cell.replace("Total R", ""), 10);
          if (num === elimCurrentRambahan) {
            elimRambahanCols.push({
              nomor: elimCurrentRambahan,
              startIndex: elimCurrentStartIndex,
              endIndex: i,
            });
            elimCurrentRambahan = -1;
          }
        }
      }
    }

    console.log(`   Rambahan Kualifikasi terdeteksi: ${rambahanCols.length}`);
    console.log(`   Eliminasi Aktif: ${showEliminasi ? "YA" : "TIDAK"} (Rambahan: ${elimRambahanCols.length})`);
    console.log(`   Aduan Bagan: ${showAduan ? `YA (Size: ${baganSize})` : "TIDAK"}`);

    let targetCategory: any = null;
    const aduanConfigObj = {
      r4: { isPublished: true, gelombang: 1, startBantalan: 1 },
      final: { isPublished: true, gelombang: 1, startBantalan: 1 },
      j3: { isPublished: true, gelombang: 1, startBantalan: 1 },
    };

    if (!dryRun) {
      // Upsert Category
      const existingCats = await db
        .select()
        .from(eventCategories)
        .where(and(eq(eventCategories.eventId, targetEvent.id), eq(eventCategories.slug, catConfig.slug)));

      if (existingCats.length > 0) {
        targetCategory = existingCats[0];
        await db
          .update(eventCategories)
          .set({
            name: catConfig.name,
            spreadsheetId: catConfig.id,
            targetFaceType: "RING_6",
            innerBullseyeVal: 6,
            scoreRangeMin: 1,
            scoreRangeMax: 6,
            rambahanKualifikasi: rambahanCols.length || 5,
            rambahanEliminasi: elimRambahanCols.length || 2,
            arrowKualifikasi: 6,
            arrowEliminasi: 6,
            arrowAduan: 6,
            rambahanAduan: 2,
            quotaAduan: baganSize || 4,
            kuotaEliminasi: baganSize || 4,
            showKualifikasi: true,
            showEliminasi: showEliminasi,
            showAduan: showAduan,
            isAduanLocked: false,
            aduanRoundsConfig: aduanConfigObj,
          })
          .where(eq(eventCategories.id, targetCategory.id));
      } else {
        const [newCat] = await db
          .insert(eventCategories)
          .values({
            eventId: targetEvent.id,
            slug: catConfig.slug,
            name: catConfig.name,
            spreadsheetId: catConfig.id,
            targetFaceType: "RING_6",
            innerBullseyeVal: 6,
            scoreRangeMin: 1,
            scoreRangeMax: 6,
            startGelombang: 1,
            startBantalan: 1,
            maxBantalan: 30,
            targetPerBantalan: 3,
            rambahanKualifikasi: rambahanCols.length || 5,
            rambahanEliminasi: elimRambahanCols.length || 2,
            arrowKualifikasi: 6,
            arrowEliminasi: 6,
            arrowAduan: 6,
            rambahanAduan: 2,
            quotaAduan: baganSize || 4,
            kuotaEliminasi: baganSize || 4,
            showKualifikasi: true,
            showEliminasi: showEliminasi,
            showAduan: showAduan,
            isAduanLocked: false,
            aduanRoundsConfig: aduanConfigObj,
          })
          .returning();
        targetCategory = newCat;
      }
    } else {
      targetCategory = { id: `dry-cat-${catConfig.slug}`, slug: catConfig.slug };
    }

    // Map untuk menampung peserta kategori ini (key: nama normalisasi)
    const participantMap = new Map<string, { id: string; name: string }>();

    // --- 3. EKSTRAKSI PESERTA KUALIFIKASI ---
    const dataRows = rawData.slice(3);
    let pesertaCount = 0;
    let scoreCount = 0;

    for (let rowIdx = 0; rowIdx < dataRows.length; rowIdx++) {
      const row = dataRows[rowIdx];
      const rawNama = row[colNama] ? String(row[colNama]).trim() : "";
      if (!rawNama || rawNama === "-" || rawNama.toLowerCase() === "nama peserta") continue;

      pesertaCount++;
      const gelombang = parseInt(String(row[colGelombang] || "1").trim(), 10) || 1;
      const bantalanRaw = String(row[colBantalan] || "1").trim();
      const { bantalanNum, targetLetter } = parseTargetLetter(bantalanRaw);
      const kontingen = row[colKontingen] ? String(row[colKontingen]).trim() : "-";
      const normKey = rawNama.toLowerCase().trim();

      let pId = "";
      if (!dryRun) {
        // Cek apakah peserta sudah ada di event ini
        const cleanSlug = catConfig.slug.replace(/[^a-z0-9]/g, "");
        const uniqueId = generateUniqueId(existingUniqueIdsSet);
        const orderId = `ORD-GHS-${cleanSlug.toUpperCase()}-${String(rowIdx + 1).padStart(3, "0")}`;

        const existingP = await db
          .select()
          .from(participants)
          .where(and(eq(participants.eventId, targetEvent.id), eq(participants.name, rawNama)));

        if (existingP.length > 0) {
          pId = existingP[0].id;
          if (existingP[0].uniqueId && !existingP[0].uniqueId.startsWith("P-")) {
            const newUid = generateUniqueId(existingUniqueIdsSet);
            await db.update(participants).set({ uniqueId: newUid }).where(eq(participants.id, pId));
            console.log(`   [ID-UPDATE] Mengubah ID peserta ${rawNama}: ${existingP[0].uniqueId} -> ${newUid}`);
          }
          participantMap.set(normKey, { id: pId, name: rawNama });
        } else {
          const [insertedP] = await db
            .insert(participants)
            .values({
              eventId: targetEvent.id,
              uniqueId,
              orderId,
              name: rawNama,
              kontingen,
              registrationType: "Individu",
              totalPrice: 0,
            })
            .returning();
          pId = insertedP.id;
          participantMap.set(normKey, { id: pId, name: rawNama });
        }

        // Upsert participantCategories
        const existingRel = await db
          .select()
          .from(participantCategories)
          .where(
            and(
              eq(participantCategories.participantId, pId),
              eq(participantCategories.categoryId, targetCategory.id)
            )
          );

        if (existingRel.length === 0) {
          await db.insert(participantCategories).values({
            participantId: pId,
            categoryId: targetCategory.id,
            paymentStatus: "LUNAS",
            hadir: true,
            gelombangKual: gelombang,
            bantalanKual: bantalanNum,
            targetKual: targetLetter,
            gbtKualLabel: `${gelombang}-${bantalanNum}${targetLetter}`,
          });
        }

        // Masukkan Score Records Kualifikasi
        for (const rCol of rambahanCols) {
          const arrowScores: string[] = [];
          for (let c = rCol.startIndex; c < rCol.endIndex; c++) {
            const rawVal = row[c] !== undefined && row[c] !== null ? String(row[c]).trim() : "";
            if (rawVal) arrowScores.push(rawVal);
          }

          if (arrowScores.length > 0) {
            scoreCount++;
            if (!dryRun) {
              const calculated = calculateRambahanScores(arrowScores, "RING_6", 6);
              await db
                .insert(scoreRecords)
                .values({
                  eventId: targetEvent.id,
                  categoryId: targetCategory.id,
                  participantId: pId,
                  tahap: "KUALIFIKASI",
                  rambahanNumber: rCol.nomor,
                  scores: arrowScores,
                  total: calculated.total,
                  jmlPlus: calculated.jmlPlus,
                  jml10: calculated.jml10,
                  jml9: calculated.jml9,
                  jml8: calculated.jml8,
                  jml7: calculated.jml7,
                  jml6: calculated.jml6,
                  jml5: calculated.jml5,
                  jml4: calculated.jml4,
                  jml3: calculated.jml3,
                  jml2: calculated.jml2,
                  jml1: calculated.jml1,
                })
                .onConflictDoUpdate({
                  target: [
                    scoreRecords.participantId,
                    scoreRecords.categoryId,
                    scoreRecords.tahap,
                    scoreRecords.rambahanNumber,
                  ],
                  set: {
                    scores: arrowScores,
                    total: calculated.total,
                    jmlPlus: calculated.jmlPlus,
                    jml6: calculated.jml6,
                    jml5: calculated.jml5,
                    jml4: calculated.jml4,
                    jml3: calculated.jml3,
                    jml2: calculated.jml2,
                    jml1: calculated.jml1,
                  },
                });
            }
          }
        }
      }
    }

    // --- 4. EKSTRAKSI PESERTA & SKOR ELIMINASI (JIKA ADA) ---
    if (eliminasiStartIndex !== -1 && elimColNama !== -1) {
      for (let rowIdx = 0; rowIdx < dataRows.length; rowIdx++) {
        const row = dataRows[rowIdx];
        const rawNama = row[elimColNama] ? String(row[elimColNama]).trim() : "";
        if (!rawNama || rawNama === "-" || rawNama.toLowerCase() === "nama peserta") continue;

        const normKey = rawNama.toLowerCase().trim();
        const gelombang = parseInt(String(row[elimColGelombang] || "1").trim(), 10) || 1;
        const bantalanRaw = String(row[elimColBantalan] || "1").trim();
        const { bantalanNum, targetLetter } = parseTargetLetter(bantalanRaw);

        let pInfo = participantMap.get(normKey);
        if (!dryRun) {
          if (!pInfo) {
            const existingP = await db
              .select()
              .from(participants)
              .where(and(eq(participants.eventId, targetEvent.id), eq(participants.name, rawNama)));
            if (existingP.length > 0) {
              pInfo = { id: existingP[0].id, name: rawNama };
              participantMap.set(normKey, pInfo);
            }
          }

          if (pInfo) {
            await db
              .update(participantCategories)
              .set({
                isPassEliminasi: true,
                gelombangElim: gelombang,
                bantalanElim: bantalanNum,
                targetElim: targetLetter,
                gbtElimLabel: `${gelombang}-${bantalanNum}${targetLetter}`,
              })
              .where(
                and(
                  eq(participantCategories.participantId, pInfo.id),
                  eq(participantCategories.categoryId, targetCategory.id)
                )
              );
          }
        }

        // Hitung Score Records Eliminasi
        for (const rCol of elimRambahanCols) {
          const arrowScores: string[] = [];
          for (let c = rCol.startIndex; c < rCol.endIndex; c++) {
            const rawVal = row[c] !== undefined && row[c] !== null ? String(row[c]).trim() : "";
            if (rawVal) arrowScores.push(rawVal);
          }

          if (arrowScores.length > 0) {
            scoreCount++;
            if (!dryRun && pInfo) {
              const calculated = calculateRambahanScores(arrowScores, "RING_6", 6);
              await db
                .insert(scoreRecords)
                .values({
                  eventId: targetEvent.id,
                  categoryId: targetCategory.id,
                  participantId: pInfo.id,
                  tahap: "ELIMINASI",
                  rambahanNumber: rCol.nomor,
                  scores: arrowScores,
                  total: calculated.total,
                  jmlPlus: calculated.jmlPlus,
                  jml6: calculated.jml6,
                  jml5: calculated.jml5,
                  jml4: calculated.jml4,
                  jml3: calculated.jml3,
                  jml2: calculated.jml2,
                  jml1: calculated.jml1,
                })
                .onConflictDoUpdate({
                  target: [
                    scoreRecords.participantId,
                    scoreRecords.categoryId,
                    scoreRecords.tahap,
                    scoreRecords.rambahanNumber,
                  ],
                  set: {
                    scores: arrowScores,
                    total: calculated.total,
                    jmlPlus: calculated.jmlPlus,
                    jml6: calculated.jml6,
                    jml5: calculated.jml5,
                    jml4: calculated.jml4,
                    jml3: calculated.jml3,
                    jml2: calculated.jml2,
                    jml1: calculated.jml1,
                  },
                });
            }
          }
        }
      }
    }

    // --- 5. KALKULASI RANKINGS / TIE-BREAKER FESPATI ---
    if (!dryRun) {
      console.log(`   Menghitung ulang Klasemen Resmi FESPATI Kualifikasi...`);
      await updateCategoryRankings(targetEvent.id, targetCategory.id, "KUALIFIKASI", baganSize || 16);

      if (elimRambahanCols.length > 0) {
        console.log(`   Menghitung ulang Klasemen Resmi FESPATI Eliminasi...`);
        await updateCategoryRankings(targetEvent.id, targetCategory.id, "ELIMINASI", baganSize || 16);
      }
    }

    // --- 6. EKSTRAKSI BAGAN ADUAN (BAGAN 4: SEMIFINAL, FINAL, JUARA 3) ---
    let matchCountCat = 0;
    if (aduanStartIndex !== -1 && baganSize === 4) {
      console.log(`   Memproses Bagan Aduan (Semifinal, Final, Perebutan Juara 3)...`);
      if (!dryRun) {
        await db
          .delete(aduanMatches)
          .where(
            and(
              eq(aduanMatches.eventId, targetEvent.id),
              eq(aduanMatches.categoryId, targetCategory.id)
            )
          );
      }

      // 1. Semifinal Match 1 (Row 5 & 9)
      const m1_pA = extractAduanParticipant(rawData, 4, aduanStartIndex, aduanStartIndex + 1);
      const m1_pB = extractAduanParticipant(rawData, 8, aduanStartIndex, aduanStartIndex + 1);
      const p1Obj = participantMap.get(m1_pA.name.toLowerCase().trim());
      const p2Obj = participantMap.get(m1_pB.name.toLowerCase().trim());
      let m1_winnerId: string | null = null;
      if (p1Obj && p2Obj) {
        m1_winnerId = m1_pA.totalScore > m1_pB.totalScore ? p1Obj.id : p2Obj.id;
      }

      if (!dryRun) {
        await db.insert(aduanMatches).values({
          eventId: targetEvent.id,
          categoryId: targetCategory.id,
          round: "Semifinal",
          matchNumber: 1,
          slotLabel: "1-1 (Target A vs B)",
          gelombang: 1,
          bantalan: 1,
          targetFaceA: "A",
          targetFaceB: "B",
          participantAId: p1Obj?.id || null,
          participantBId: p2Obj?.id || null,
          scoreA: m1_pA.totalScore,
          scoreB: m1_pB.totalScore,
          shootoffScoreA: m1_pA.soScore || null,
          shootoffScoreB: m1_pB.soScore || null,
          winnerId: m1_winnerId,
          status: m1_winnerId ? "DONE" : "PENDING",
        });

        if (p1Obj) await insertAduanScoreRecords(targetEvent.id, targetCategory.id, p1Obj.id, ["ADUAN - SEMIFINAL", "ADUAN - SEMIFINAL (4 BESAR)"], m1_pA);
        if (p2Obj) await insertAduanScoreRecords(targetEvent.id, targetCategory.id, p2Obj.id, ["ADUAN - SEMIFINAL", "ADUAN - SEMIFINAL (4 BESAR)"], m1_pB);
      }
      matchCountCat++;

      // 2. Semifinal Match 2 (Row 13 & 17)
      const m2_pA = extractAduanParticipant(rawData, 12, aduanStartIndex, aduanStartIndex + 1);
      const m2_pB = extractAduanParticipant(rawData, 16, aduanStartIndex, aduanStartIndex + 1);
      const p3Obj = participantMap.get(m2_pA.name.toLowerCase().trim());
      const p4Obj = participantMap.get(m2_pB.name.toLowerCase().trim());
      let m2_winnerId: string | null = null;
      if (p3Obj && p4Obj) {
        m2_winnerId = m2_pA.totalScore > m2_pB.totalScore ? p3Obj.id : p4Obj.id;
      }

      if (!dryRun) {
        await db.insert(aduanMatches).values({
          eventId: targetEvent.id,
          categoryId: targetCategory.id,
          round: "Semifinal",
          matchNumber: 2,
          slotLabel: "1-2 (Target A vs B)",
          gelombang: 1,
          bantalan: 2,
          targetFaceA: "A",
          targetFaceB: "B",
          participantAId: p3Obj?.id || null,
          participantBId: p4Obj?.id || null,
          scoreA: m2_pA.totalScore,
          scoreB: m2_pB.totalScore,
          shootoffScoreA: m2_pA.soScore || null,
          shootoffScoreB: m2_pB.soScore || null,
          winnerId: m2_winnerId,
          status: m2_winnerId ? "DONE" : "PENDING",
        });

        if (p3Obj) await insertAduanScoreRecords(targetEvent.id, targetCategory.id, p3Obj.id, ["ADUAN - SEMIFINAL", "ADUAN - SEMIFINAL (4 BESAR)"], m2_pA);
        if (p4Obj) await insertAduanScoreRecords(targetEvent.id, targetCategory.id, p4Obj.id, ["ADUAN - SEMIFINAL", "ADUAN - SEMIFINAL (4 BESAR)"], m2_pB);
      }
      matchCountCat++;

      // 3. Perebutan Juara 3 (Row 25 & 29 di kolom final)
      const finalColIdx = aduanStartIndex + 20;
      const j3_pA = extractAduanParticipant(rawData, 24, finalColIdx, finalColIdx + 1);
      const j3_pB = extractAduanParticipant(rawData, 28, finalColIdx, finalColIdx + 1);
      const pJ3A = participantMap.get(j3_pA.name.toLowerCase().trim());
      const pJ3B = participantMap.get(j3_pB.name.toLowerCase().trim());
      let j3_winnerId: string | null = null;
      if (pJ3A && pJ3B) {
        j3_winnerId = j3_pA.totalScore > j3_pB.totalScore ? pJ3A.id : pJ3B.id;
      }

      if (!dryRun) {
        await db.insert(aduanMatches).values({
          eventId: targetEvent.id,
          categoryId: targetCategory.id,
          round: "Perebutan Juara 3",
          matchNumber: 3,
          slotLabel: "1-1 (Target A vs B)",
          gelombang: 1,
          bantalan: 1,
          targetFaceA: "A",
          targetFaceB: "B",
          participantAId: pJ3A?.id || null,
          participantBId: pJ3B?.id || null,
          scoreA: j3_pA.totalScore,
          scoreB: j3_pB.totalScore,
          shootoffScoreA: j3_pA.soScore || null,
          shootoffScoreB: j3_pB.soScore || null,
          winnerId: j3_winnerId,
          status: j3_winnerId ? "DONE" : "PENDING",
        });

        if (pJ3A) {
          await insertAduanScoreRecords(targetEvent.id, targetCategory.id, pJ3A.id, ["ADUAN - PEREBUTAN JUARA 3", "ADUAN - JUARA 3"], j3_pA);
          const isWinJ3 = j3_winnerId === pJ3A.id;
          await db.update(participantCategories).set({ isPassAduan: true, juaraLabel: isWinJ3 ? "Juara 3" : "Peringkat 4" }).where(and(eq(participantCategories.participantId, pJ3A.id), eq(participantCategories.categoryId, targetCategory.id)));
        }
        if (pJ3B) {
          await insertAduanScoreRecords(targetEvent.id, targetCategory.id, pJ3B.id, ["ADUAN - PEREBUTAN JUARA 3", "ADUAN - JUARA 3"], j3_pB);
          const isWinJ3 = j3_winnerId === pJ3B.id;
          await db.update(participantCategories).set({ isPassAduan: true, juaraLabel: isWinJ3 ? "Juara 3" : "Peringkat 4" }).where(and(eq(participantCategories.participantId, pJ3B.id), eq(participantCategories.categoryId, targetCategory.id)));
        }
      }
      matchCountCat++;

      // 4. Final Emas (Row 7 & 15 di kolom final)
      const fin_pA = extractAduanParticipant(rawData, 6, finalColIdx, finalColIdx + 1);
      const fin_pB = extractAduanParticipant(rawData, 14, finalColIdx, finalColIdx + 1);
      const pFinA = participantMap.get(fin_pA.name.toLowerCase().trim());
      const pFinB = participantMap.get(fin_pB.name.toLowerCase().trim());
      let fin_winnerId: string | null = null;
      if (pFinA && pFinB) {
        fin_winnerId = fin_pA.totalScore > fin_pB.totalScore ? pFinA.id : pFinB.id;
      }

      if (!dryRun) {
        await db.insert(aduanMatches).values({
          eventId: targetEvent.id,
          categoryId: targetCategory.id,
          round: "Final Emas (Juara 1 & 2)",
          matchNumber: 4,
          slotLabel: "1-2 (Target A vs B)",
          gelombang: 1,
          bantalan: 2,
          targetFaceA: "A",
          targetFaceB: "B",
          participantAId: pFinA?.id || null,
          participantBId: pFinB?.id || null,
          scoreA: fin_pA.totalScore,
          scoreB: fin_pB.totalScore,
          shootoffScoreA: fin_pA.soScore || null,
          shootoffScoreB: fin_pB.soScore || null,
          winnerId: fin_winnerId,
          status: fin_winnerId ? "DONE" : "PENDING",
        });

        if (pFinA) {
          await insertAduanScoreRecords(targetEvent.id, targetCategory.id, pFinA.id, ["ADUAN - FINAL EMAS (JUARA 1 & 2)", "ADUAN - FINAL"], fin_pA);
          const isChamp = fin_winnerId === pFinA.id;
          await db.update(participantCategories).set({ isPassAduan: true, juaraLabel: isChamp ? "Juara 1" : "Juara 2" }).where(and(eq(participantCategories.participantId, pFinA.id), eq(participantCategories.categoryId, targetCategory.id)));
        }
        if (pFinB) {
          await insertAduanScoreRecords(targetEvent.id, targetCategory.id, pFinB.id, ["ADUAN - FINAL EMAS (JUARA 1 & 2)", "ADUAN - FINAL"], fin_pB);
          const isChamp = fin_winnerId === pFinB.id;
          await db.update(participantCategories).set({ isPassAduan: true, juaraLabel: isChamp ? "Juara 1" : "Juara 2" }).where(and(eq(participantCategories.participantId, pFinB.id), eq(participantCategories.categoryId, targetCategory.id)));
        }
      }
      matchCountCat++;
    }

    console.log(`   Peserta tercatat: ${pesertaCount}`);
    console.log(`   Score records kualifikasi/eliminasi: ${scoreCount}`);
    if (matchCountCat > 0) console.log(`   Aduan matches tercatat: ${matchCountCat}`);

    totalPesertaGlobal += pesertaCount;
    totalScoreRecordsGlobal += scoreCount;
    totalMatchesGlobal += matchCountCat;
  }

  console.log(`\n====================================================`);
  console.log(`✅ MIGRASI SELESAI`);
  console.log(`   Total Peserta Dimigrasikan: ${totalPesertaGlobal}`);
  console.log(`   Total Score Records: ${totalScoreRecordsGlobal}`);
  console.log(`   Total Aduan Matches: ${totalMatchesGlobal}`);
  console.log(`====================================================\n`);
}

// Eksekusi jika dijalankan langsung via CLI
if (import.meta.main) {
  const isDryRun = process.argv.includes("--dry-run");
  runMigration(isDryRun)
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error("❌ Fatal Error Migrasi:", err);
      process.exit(1);
    });
}
