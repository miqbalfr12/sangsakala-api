import { Hono } from "hono";
import { db } from "../../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  scoreRecords,
  rankings,
  aduanMatches,
  scoreQueue,
} from "../../db/schema";
import { eq, and, asc, or, inArray, sql } from "drizzle-orm";
import { sortCategoriesCanonical } from "../../lib/categoryOrder";
import { buildAduanRoundsPlan } from "../../lib/aduanPlan";
import { viewerCache, VIEWER_CACHE_TTL } from "./cache";
import { SingleFlight } from "../../lib/singleFlight";
import { getActiveEvent } from "../admin/_helpers";

const viewerSingleFlight = new SingleFlight<any>();

export const viewerRouter = new Hono();

viewerRouter.get("/viewer/:categorySlug", async (c) => {
  try {
    const categorySlug = c.req.param("categorySlug");
    const slugKey = categorySlug.toLowerCase().trim();

    // 🚀 Cek In-Memory Cache API (Multi-Event Aware)
    const eventParam = c.req.query("event") || c.req.query("eventSlug");
    let targetEvent: any = null;
    if (eventParam) {
      const isEvUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventParam);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }
    if (!targetEvent) {
      targetEvent = await getActiveEvent();
    }

    const finalEventSlug = targetEvent?.slug || "default";
    const cacheKey = `${finalEventSlug}:${slugKey}`;
    const cached = viewerCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < VIEWER_CACHE_TTL) {
      return c.json(cached.data);
    }

    // 🚀 SingleFlight: Dedup concurrent requests ke PostgreSQL
    const responseData = await viewerSingleFlight.do(cacheKey, async () => {
      const freshCached = viewerCache.get(cacheKey);
      if (freshCached && Date.now() - freshCached.timestamp < VIEWER_CACHE_TTL) {
        return freshCached.data;
      }

      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(categorySlug);
      let category: any = null;

      if (isUuid) {
        if (targetEvent) {
          category = await db.query.eventCategories.findFirst({
            where: and(eq(eventCategories.id, categorySlug), eq(eventCategories.eventId, targetEvent.id)),
          });
          // Jika UUID dari event lain tetapi targetEvent ditentukan, cari kategori dengan slug sama di targetEvent
          if (!category) {
            const foreignCat = await db.query.eventCategories.findFirst({
              where: eq(eventCategories.id, categorySlug),
            });
            if (foreignCat) {
              category = await db.query.eventCategories.findFirst({
                where: and(eq(eventCategories.slug, foreignCat.slug), eq(eventCategories.eventId, targetEvent.id)),
              });
            }
          }
        } else {
          category = await db.query.eventCategories.findFirst({
            where: eq(eventCategories.id, categorySlug),
          });
        }
      } else if (targetEvent) {
        category = await db.query.eventCategories.findFirst({
          where: and(eq(eventCategories.slug, categorySlug), eq(eventCategories.eventId, targetEvent.id)),
        });
      }

      // Fallback jika tidak ditemukan dengan event filter dan tidak ada targetEvent
      if (!category && !targetEvent) {
        category = await db.query.eventCategories.findFirst({
          where: eq(eventCategories.slug, categorySlug),
        });
      }

      // Jika targetEvent ada tapi categorySlug tidak cocok, ambil kategori pertama di targetEvent agar tidak bocor ke event lain
      if (!category && targetEvent) {
        const fallbackCats = await db.query.eventCategories.findMany({
          where: and(eq(eventCategories.eventId, targetEvent.id), eq(eventCategories.isOfficial, false)),
        });
        const sortedFallbacks = sortCategoriesCanonical(fallbackCats);
        if (sortedFallbacks.length > 0) {
          category = sortedFallbacks[0];
        }
      }

      if (!category) {
        return null;
      }

      if (!targetEvent) {
        targetEvent = await db.query.events.findFirst({
          where: eq(events.id, category.eventId),
        });
      }

    // 1. Ambil seluruh kategori lomba untuk CategorySwitcher (HANYA milik event yang sama, urut kanonikal)
    const rawCategories = await db.query.eventCategories.findMany({
      where: and(
        eq(eventCategories.eventId, category.eventId),
        eq(eventCategories.isOfficial, false)
      ),
    });
    const allCategories = sortCategoriesCanonical(rawCategories);

    // 1b. Hitung jumlah peserta LUNAS per kategori untuk CategorySwitcher
    const catCounts = allCategories.length > 0
      ? await db
          .select({
            categoryId: participantCategories.categoryId,
            count: sql<number>`count(*)::int`,
          })
          .from(participantCategories)
          .where(
            and(
              inArray(participantCategories.categoryId, allCategories.map((c) => c.id)),
              eq(participantCategories.paymentStatus, "LUNAS")
            )
          )
          .groupBy(participantCategories.categoryId)
      : [];

    const catCountMap = new Map<string, number>();
    catCounts.forEach((r) => catCountMap.set(r.categoryId, Number(r.count)));

    // 2. Ambil seluruh peserta untuk pemetaan nama & No. Urut Pendaftaran Global
    const allParts = await db.query.participants.findMany({
      where: eq(participants.eventId, category.eventId),
      orderBy: [asc(participants.createdAt)],
    });
    const partMap = new Map<string, typeof allParts[0]>();
    const globalOrderMap = new Map<string, number>();
    allParts.forEach((p, idx) => {
      partMap.set(p.id, p);
      globalOrderMap.set(p.id, idx + 1);
    });

    // 3. Ambil pendaftaran kategori ini (G-BT & status) - HANYA yang LUNAS
    const pCats = await db.query.participantCategories.findMany({
      where: and(
        eq(participantCategories.categoryId, category.id),
        eq(participantCategories.paymentStatus, "LUNAS")
      ),
      orderBy: [
        asc(participantCategories.gelombangKual),
        asc(participantCategories.bantalanKual),
        asc(participantCategories.targetKual),
        asc(participantCategories.createdAt),
      ],
    });
    const pCatMap = new Map<string, typeof pCats[0]>();
    pCats.forEach((pc) => pCatMap.set(pc.participantId, pc));

    // 4. Data Pendaftar untuk tab "daftarpeserta"
    const parsedPendaftarData = pCats.map((pc, idx) => {
      const p = partMap.get(pc.participantId);
      const gel = pc.gelombangKual ? pc.gelombangKual.toString() : "-";
      const ban = pc.bantalanKual
        ? `${pc.bantalanKual}${pc.targetKual || ""}`
        : (pc.gbtKualLabel?.includes("-") ? pc.gbtKualLabel.split("-").slice(1).join("-") : "-");
      const gbt = (pc.gbtKualLabel && pc.gbtKualLabel !== "-")
        ? pc.gbtKualLabel
        : (gel !== "-" && ban !== "-" ? `${gel}-${ban}` : "-");
      return {
        originalIndex: idx,
        uniqueId: p?.uniqueId || "",
        noUrut: (globalOrderMap.get(pc.participantId) || idx + 1).toString(),
        nama: p?.name || "-",
        kontingen: p?.kontingen || "-",
        sekolah: p?.asalSekolah || "-",
        evaluationTag: p?.evaluationTag || null,
        fotoUrl: p?.fotoUrl || null,
        fotoCutoutUrl: p?.fotoCutoutUrl || null,
        gelombang: gel,
        bt: ban,
        gbt,
      };
    });

    // 5. Ambil scoreRecords & scoreQueue per rambahan (skor arrow & total, foto, runner, data-entry)
    const allScoreRecs = await db.query.scoreRecords.findMany({
      where: eq(scoreRecords.categoryId, category.id),
      orderBy: [asc(scoreRecords.createdAt)],
    });
    const scoreRecordMap = new Map<string, typeof allScoreRecs[0]>();
    allScoreRecs.forEach((sr) => {
      scoreRecordMap.set(`${sr.participantId}-${sr.tahap?.toUpperCase()}-${sr.rambahanNumber}`, sr);
    });

    const allQueues = await db.query.scoreQueue.findMany({
      where: eq(scoreQueue.categoryId, category.id),
      orderBy: [asc(scoreQueue.createdAt)],
    });
    const queueMap = new Map<string, typeof allQueues[0]>();
    allQueues.forEach((q) => {
      // Ambil nomor rambahan dari teks tahapan jika ada
      const match = (q.tahapan || "").match(/Rambahan\s*(\d+)/i);
      const rNum = match ? parseInt(match[1], 10) : 1;
      const isElim = (q.tahapan || "").toUpperCase().includes("ELIMINASI");
      const tahapKey = isElim ? "ELIMINASI" : "KUALIFIKASI";
      queueMap.set(`${q.participantId}-${tahapKey}-${rNum}`, q);
    });

    // 6. Ambil rankings Kualifikasi & Eliminasi
    const catRankings = await db.query.rankings.findMany({
      where: eq(rankings.categoryId, category.id),
      orderBy: [asc(rankings.rank)],
    });
    const kualRankList = catRankings.filter((r) => r.tahap?.toUpperCase() === "KUALIFIKASI");
    const elimRankList = catRankings.filter((r) => r.tahap?.toUpperCase() === "ELIMINASI");

    const kualRankMap = new Map<string, typeof catRankings[0]>();
    kualRankList.forEach((r) => kualRankMap.set(r.participantId, r));

    const elimRankMap = new Map<string, typeof catRankings[0]>();
    elimRankList.forEach((r) => elimRankMap.set(r.participantId, r));

    const numRambahanKual = category.rambahanKualifikasi || 6;
    const numRambahanElim = category.rambahanEliminasi || 6;
    const numArrowsKual = category.arrowKualifikasi || 6;
    const numArrowsElim = category.arrowEliminasi || 6;

    // Helper membuat baris PesertaData (Menggabungkan peserta yang sudah ber-skor & yang belum)
    const buildPesertaDataList = (
      rankList: typeof catRankings,
      tahap: "KUALIFIKASI" | "ELIMINASI",
      numRambahan: number,
      numArrows: number,
      sourcePCats: typeof pCats = pCats
    ) => {
      const isKual = tahap === "KUALIFIKASI";
      const rankMap = new Map<string, typeof catRankings[0]>();
      rankList.forEach((r) => {
        if (r.tahap?.toUpperCase() === tahap) {
          rankMap.set(r.participantId, r);
        }
      });

      // 1. Map peserta dari sourcePCats (pendaftar kualifikasi atau atlet lolos eliminasi)
      const list = sourcePCats.map((pc, idx) => {
        const p = partMap.get(pc.participantId);
        const r = rankMap.get(pc.participantId);
        const kualR = isKual ? r : kualRankMap.get(pc.participantId);

        const gelVal = isKual ? pc.gelombangKual : (pc.gelombangElim ?? pc.gelombangKual);
        const banVal = isKual ? pc.bantalanKual : (pc.bantalanElim ?? pc.bantalanKual);
        const tgtVal = isKual ? pc.targetKual : (pc.targetElim ?? pc.targetKual);
        const gbtVal = isKual ? pc.gbtKualLabel : (pc.gbtElimLabel ?? pc.gbtKualLabel);

        const gel = gelVal ? gelVal.toString() : (gbtVal?.includes("-") ? gbtVal.split("-")[0] : "-");
        const ban = banVal
          ? `${banVal}${tgtVal || ""}`
          : (gbtVal?.includes("-") ? gbtVal.split("-").slice(1).join("-") : "-");
        const gbt = (gbtVal && gbtVal !== "-")
          ? gbtVal
          : (gel !== "-" && ban !== "-" ? `${gel}-${ban}` : "-");

        const rambahanData = [];
        for (let num = 1; num <= numRambahan; num++) {
          const recKey = `${pc.participantId}-${tahap}-${num}`;
          const rec = scoreRecordMap.get(recKey);
          const queueItem = queueMap.get(recKey);
          const rawArrows = rec?.scores || [];
          const arrows = Array.from({ length: numArrows }, (_, aIdx) => {
            const val = rawArrows[aIdx];
            return val !== undefined && val !== null && val !== "" ? val : "-";
          });

          const photo = rec?.photoUrl || queueItem?.localPhotoPath || queueItem?.photoUrl || "";
          const runner = queueItem?.runnerName || "-";
          const dataEntry = queueItem?.dataEntryName || "-";

          rambahanData.push({
            nomor: num,
            arrows,
            totalRambahan: rec ? rec.total : "-",
            photoUrl: photo,
            runnerName: runner,
            dataEntryName: dataEntry,
            timestamp: queueItem?.createdAt ? new Date(queueItem.createdAt).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }) : "-",
          });
        }

        const hasRank = Boolean(r && (r.totalSkor !== null && r.totalSkor !== undefined));
        // Jika belum ada skor di tahap ini (terutama eliminasi belum tanding), tampilkan "-" (bukan rank palsu)
        const rankDisplay = hasRank 
          ? (r!.needsShootoff ? "SO" : r!.rank ? r!.rank.toString() : "-") 
          : "-";

        // Mengambil nomor urut pendaftaran global yang konsisten
        const globalNoUrut = globalOrderMap.get(pc.participantId) || idx + 1;
        // SO hanya berlaku untuk tahap yang sedang aktif (Kualifikasi pakai SO kualifikasi, Eliminasi pakai SO eliminasi)
        const soTarget = hasRank ? r! : null;

        return {
          participantId: pc.participantId,
          uniqueId: p?.uniqueId || "",
          noUrut: globalNoUrut,
          originalIndex: globalNoUrut,
          gelombang: gel,
          bantalan: ban,
          gbt,
          nama: p?.name || "-",
          kontingen: p?.kontingen || "-",
          evaluationTag: p?.evaluationTag || null,
          fotoUrl: p?.fotoUrl || null,
          fotoCutoutUrl: p?.fotoCutoutUrl || null,
          totalSkor: hasRank ? r!.totalSkor : "-",
          jmlPlus: hasRank ? (r!.jmlPlus ?? 0) : 0,
          jml6: hasRank ? (r!.jml6 ?? 0) : 0,
          jml5: hasRank ? (r!.jml5 ?? 0) : 0,
          rank: rankDisplay,
          numericRank: hasRank && r!.rank ? r!.rank : 999999,
          numericSkor: hasRank ? (r!.totalSkor || 0) : -1,
          rambahanData,
          shootoffScore: soTarget && soTarget.isShootoffDone ? soTarget.shootoffScore : null,
          shootoffClosest: soTarget && soTarget.isShootoffDone ? Boolean(soTarget.shootoffClosest) : false,
          isShootoffDone: soTarget ? Boolean(soTarget.isShootoffDone) : false,
          isShootoffWinner: soTarget ? Boolean(soTarget.isShootoffWinner) : false,
          needsShootoff: soTarget ? Boolean(soTarget.needsShootoff) : false,
          shootoffNotes: soTarget && soTarget.isShootoffDone ? soTarget.shootoffNotes : null,
        };
      });

      // 2. Sortir:
      // Jika babak ELIMINASI dan belum ada satupun yang punya skor eliminasi:
      // Urutkan berdasarkan Bantalan Eliminasi (Bantalan 1A, 1B, 2A, 2B...)
      const hasAnyScore = list.some((item) => item.numericSkor !== -1);
      if (!isKual && !hasAnyScore) {
        list.sort((a, b) => {
          const parseButt = (str: string) => {
            const m = (str || "").match(/(\d+)([A-Z]?)/i);
            return m ? { num: parseInt(m[1], 10), face: m[2] || "" } : { num: 999, face: "" };
          };
          const bA = parseButt(a.bantalan);
          const bB = parseButt(b.bantalan);
          if (bA.num !== bB.num) return bA.num - bB.num;
          return bA.face.localeCompare(bB.face);
        });
      } else {
        list.sort((a, b) => {
          if (a.numericRank !== b.numericRank) {
            return a.numericRank - b.numericRank;
          }
          if (a.numericSkor !== b.numericSkor) {
            return b.numericSkor - a.numericSkor;
          }
          return a.nama.localeCompare(b.nama);
        });
      }

      return list;
    };

    const effectiveShowEliminasi = Boolean(category.showEliminasi);
    const effectiveShowAduan = Boolean(category.showAduan);

    const parsedPesertaData = buildPesertaDataList(kualRankList, "KUALIFIKASI", numRambahanKual, numArrowsKual);

    // Data Eliminasi untuk score-viewer:
    // Jika eliminasi dibuka, tampilkan HANYA list peserta yang lolos eliminasi beserta Gelombang & Bantalannya
    let parsedEliminasiData: any[] = [];
    if (effectiveShowEliminasi) {
      const kuota = category.kuotaEliminasi || category.quotaEliminasi || 32;
      let targetPCats = pCats.filter((pc) => pc.isPassEliminasi);

      // Jika belum ada yang ditandai isPassEliminasi (misal sebelum publish resmi),
      // ambil peserta kuota teratas kualifikasi
      if (targetPCats.length === 0) {
        if (kualRankList.length > 0) {
          const topIds = new Set(kualRankList.slice(0, kuota).map((r) => r.participantId));
          targetPCats = pCats.filter((pc) => topIds.has(pc.participantId));
        } else {
          targetPCats = pCats.slice(0, kuota);
        }
      }

      parsedEliminasiData = buildPesertaDataList(
        elimRankList,
        "ELIMINASI",
        numRambahanElim,
        numArrowsElim,
        targetPCats
      );
    }

    // 7. Ambil Aduan / Bracket Data
    let parsedAduanData: any = null;
    const matches = await db.query.aduanMatches.findMany({
      where: eq(aduanMatches.categoryId, category.id),
      orderBy: [asc(aduanMatches.matchNumber)],
    });

    const quotaAduan = category.quotaAduan || 16;
    const baganSize = [2, 4, 8, 32].includes(quotaAduan) ? quotaAduan : 16;

    const isElimDirect = Boolean(category.isEliminasiDirect);
    const qualifiedElimPCats = pCats.filter((pc) => pc.isPassEliminasi);
    const minExpectedAduan = Math.min(pCats.length, quotaAduan);
    const sourceList = isElimDirect
      ? (kualRankList.length > 0
          ? kualRankList.map((r) => partMap.get(r.participantId))
          : pCats.map((pc) => partMap.get(pc.participantId)))
      : (elimRankList.length > 0
          ? elimRankList.map((r) => partMap.get(r.participantId))
          : (kualRankList.length > 0
              ? kualRankList.map((r) => partMap.get(r.participantId))
              : (qualifiedElimPCats.length >= minExpectedAduan && minExpectedAduan > 0
                  ? qualifiedElimPCats.map((pc) => partMap.get(pc.participantId))
                  : pCats.map((pc) => partMap.get(pc.participantId)))));

    const sourceParticipants = sourceList.filter(Boolean);

    if (matches.length > 0) {
      const roundMap = new Map<string, any[]>();
      let juara3Match: any = null;
      let championName = "";
      let championKontingen = "";
      let juara2Name = "";
      let juara2Kontingen = "";
      let juara3Name = "";
      let juara3Kontingen = "";

      const SEEDING_MAP: Record<number, Array<{ m: number; sA: number; sB: number }>> = {
        2: [
          { m: 1, sA: 1, sB: 2 },
        ],
        4: [
          { m: 1, sA: 1, sB: 4 },
          { m: 2, sA: 2, sB: 3 },
        ],
        8: [
          { m: 1, sA: 1, sB: 8 },
          { m: 2, sA: 4, sB: 5 },
          { m: 3, sA: 2, sB: 7 },
          { m: 4, sA: 3, sB: 6 },
        ],
        16: [
          { m: 1, sA: 1, sB: 16 },
          { m: 2, sA: 8, sB: 9 },
          { m: 3, sA: 4, sB: 13 },
          { m: 4, sA: 5, sB: 12 },
          { m: 5, sA: 2, sB: 15 },
          { m: 6, sA: 7, sB: 10 },
          { m: 7, sA: 3, sB: 14 },
          { m: 8, sA: 6, sB: 11 },
        ],
        32: [
          { m: 1, sA: 1, sB: 32 }, { m: 2, sA: 16, sB: 17 }, { m: 3, sA: 8, sB: 25 }, { m: 4, sA: 9, sB: 24 },
          { m: 5, sA: 4, sB: 29 }, { m: 6, sA: 13, sB: 20 }, { m: 7, sA: 5, sB: 28 }, { m: 8, sA: 12, sB: 21 },
          { m: 9, sA: 2, sB: 31 }, { m: 10, sA: 15, sB: 18 }, { m: 11, sA: 7, sB: 26 }, { m: 12, sA: 10, sB: 23 },
          { m: 13, sA: 3, sB: 30 }, { m: 14, sA: 14, sB: 19 }, { m: 15, sA: 6, sB: 27 }, { m: 16, sA: 11, sB: 22 },
        ],
      };

      const round1Seeding = SEEDING_MAP[baganSize] || [];
      
      const virtualPlan = buildAduanRoundsPlan(quotaAduan, 1, 1, sourceParticipants, matches, category.aduanRoundsConfig);
      const virtualMatchMap = new Map<number, any>();
      for (const r of virtualPlan.rounds) {
        for (const pm of r.matches) {
          virtualMatchMap.set(pm.matchNumber, pm);
        }
      }

      const numRambahanAduan = category.rambahanAduan || 2;
      const numArrowsAduan = category.arrowAduan || 6;

      const buildAduanDetails = (participantId: string | null, shootoffScore: string | null, roundName: string) => {
        const details: Array<{ header: string; value: string }> = [];
        const tahapKey = `ADUAN - ${roundName.toUpperCase()}`;
        for (let r = 1; r <= numRambahanAduan; r++) {
          const rec = participantId ? scoreRecordMap.get(`${participantId}-${tahapKey}-${r}`) : null;
          const rawArrows = rec?.scores || [];
          for (let a = 0; a < numArrowsAduan; a++) {
            const arrowVal = rawArrows[a];
            const valStr = (arrowVal !== undefined && arrowVal !== null && arrowVal !== "")
              ? String(arrowVal)
              : "—";
            details.push({ header: `A${a + 1}`, value: valStr });
          }
          details.push({
            header: `R${r}`,
            value: rec ? String(rec.total ?? 0) : "0",
          });
        }
        details.push({
          header: "SO",
          value: shootoffScore && shootoffScore.trim() !== "" ? shootoffScore : "—",
        });
        return details;
      };

      for (const m of matches) {
        const vMatch = virtualMatchMap.get(m.matchNumber);
        if (!vMatch) continue; // Skip obsolete matches that do not belong to current quotaAduan
        
        // pA from virtualMatch ALWAYS prefers database IF EXISTS, but dynamically falls back to previous winner!
        const pA_id = vMatch?.participantA?.id || m.participantAId;
        const pB_id = vMatch?.participantB?.id || m.participantBId;

        const pA = pA_id ? partMap.get(pA_id) : null;
        const pB = pB_id ? partMap.get(pB_id) : null;

        const canonicalRound = vMatch.round || m.round;
        const rLower = (canonicalRound || "").toLowerCase();
        const isJuara3 = baganSize > 2 && (vMatch.roundKey === "j3" || rLower.includes("juara 3") || rLower.includes("bronze") || rLower.includes("j3"));

        let roundKey = vMatch.roundKey || (isJuara3 ? "j3" : "final");

        const aduanRoundsConfig = (category.aduanRoundsConfig as Record<string, any>) || {};
        const roundConfigKey = roundKey === "j3" ? "final" : roundKey;
        const isThisRoundPublished = Boolean(
          aduanRoundsConfig[roundConfigKey]?.isPublished ??
          aduanRoundsConfig[roundKey]?.isPublished ??
          (!category.isAduanLocked && (roundKey === "r16" || roundKey === "r32" || roundKey === "r8"))
        );

        const gel = m.gelombang || vMatch?.gelombang;
        const ban = m.bantalan || vMatch?.bantalan;
        const faceA = m.targetFaceA || vMatch?.targetFaceA || "A";
        const faceB = m.targetFaceB || vMatch?.targetFaceB || "B";

        let gbtLabelA = "";
        let gbtLabelB = "";

        if (pA && isThisRoundPublished) {
          gbtLabelA = (gel && ban && faceA)
            ? `${gel}-${ban}${faceA}`
            : (pCatMap.get(pA_id)?.gbtAduanLabel || (isJuara3 ? "J3-A" : ""));
        }

        if (pB && isThisRoundPublished) {
          gbtLabelB = (gel && ban && faceB)
            ? `${gel}-${ban}${faceB}`
            : (pCatMap.get(pB_id)?.gbtAduanLabel || (isJuara3 ? "J3-B" : ""));
        }

        const feeders = { fA: vMatch?.feederA, fB: vMatch?.feederB };

        const matchObj = {
          id: m.id,
          participants: [
            {
              label: gbtLabelA,
              name: pA ? pA.name : (feeders?.fA || ""),
              kontingen: pA ? pA.kontingen || "-" : "-",
              evaluationTag: pA ? pA.evaluationTag || null : null,
              fotoUrl: pA ? pA.fotoUrl || null : null,
              fotoCutoutUrl: pA ? pA.fotoCutoutUrl || null : null,
              totalScore: m.scoreA !== null && m.scoreA !== undefined ? m.scoreA.toString() : (pA ? "0" : "-"),
              details: buildAduanDetails(pA_id, m.shootoffScoreA, canonicalRound),
              isWinner: Boolean(m.winnerId && m.winnerId === pA_id),
            },
            {
              label: gbtLabelB,
              name: pB ? pB.name : (feeders?.fB || ""),
              kontingen: pB ? pB.kontingen || "-" : "-",
              evaluationTag: pB ? pB.evaluationTag || null : null,
              fotoUrl: pB ? pB.fotoUrl || null : null,
              fotoCutoutUrl: pB ? pB.fotoCutoutUrl || null : null,
              totalScore: m.scoreB !== null && m.scoreB !== undefined ? m.scoreB.toString() : (pB ? "0" : "-"),
              details: buildAduanDetails(pB_id, m.shootoffScoreB, canonicalRound),
              isWinner: Boolean(m.winnerId && m.winnerId === pB_id),
            },
          ],
        };

        if (isJuara3) {
          juara3Match = matchObj;
          if (m.status === "DONE" && m.winnerId) {
            const winP = partMap.get(m.winnerId);
            juara3Name = winP?.name || "";
            juara3Kontingen = winP?.kontingen || "";
          }
        } else {
          const list = roundMap.get(canonicalRound) || [];
          list.push(matchObj);
          roundMap.set(canonicalRound, list);

          const isFinalEmas = (vMatch?.roundKey === "final") || (rLower.startsWith("final") && !rLower.includes("semi") && !rLower.includes("quarter") && !rLower.includes("perempat") && !rLower.includes("juara 3") && !rLower.includes("j3") && !rLower.includes("bronze"));
          if (isFinalEmas && m.status === "DONE" && m.winnerId) {
            const winP = partMap.get(m.winnerId);
            const loseId = m.winnerId === pA_id ? pB_id : pA_id;
            const loseP = loseId ? partMap.get(loseId) : null;
            championName = winP?.name || "";
            championKontingen = winP?.kontingen || "";
            juara2Name = loseP?.name || "";
            juara2Kontingen = loseP?.kontingen || "";
          }
        }
      }

      // Pastikan Bagan 2 (Final Langsung) tidak memiliki Juara 3
      if (baganSize === 2) {
        juara3Match = null;
      }

      // Urutkan rounds sesuai kanonikal virtualPlan
      const orderedRounds: Array<{ title: string; matches: any[] }> = [];
      const seenTitles = new Set<string>();

      for (const vr of virtualPlan.rounds) {
        if (vr.id === "j3") continue;
        const matchesForRound = roundMap.get(vr.title);
        if (matchesForRound && matchesForRound.length > 0) {
          orderedRounds.push({
            title: vr.title,
            matches: matchesForRound,
          });
          seenTitles.add(vr.title);
        }
      }

      // Fallback jika ada babak lain yang belum ter-cover di virtualPlan
      for (const [title, matchesList] of roundMap.entries()) {
        if (!seenTitles.has(title) && matchesList.length > 0) {
          orderedRounds.push({ title, matches: matchesList });
        }
      }

      parsedAduanData = {
        baganSize: quotaAduan,
        rounds: orderedRounds,
        juara3Match: baganSize === 2 ? null : juara3Match,
        championName,
        championKontingen,
        juara2Name,
        juara2Kontingen,
        juara3Name: baganSize === 2 ? "" : juara3Name,
        juara3Kontingen: baganSize === 2 ? "" : juara3Kontingen,
      };
    } else if (effectiveShowAduan) {
      // Belum ada record aduan_matches yang diinput/disimpan di DB:
      const fallbackList = sourceParticipants;

      const SEEDING_MAP: Record<number, Array<{ m: number; sA: number; sB: number }>> = {
        2: [
          { m: 1, sA: 1, sB: 2 },
        ],
        4: [
          { m: 1, sA: 1, sB: 4 },
          { m: 2, sA: 2, sB: 3 },
        ],
        8: [
          { m: 1, sA: 1, sB: 8 },
          { m: 2, sA: 4, sB: 5 },
          { m: 3, sA: 2, sB: 7 },
          { m: 4, sA: 3, sB: 6 },
        ],
        16: [
          { m: 1, sA: 1, sB: 16 },
          { m: 2, sA: 8, sB: 9 },
          { m: 3, sA: 4, sB: 13 },
          { m: 4, sA: 5, sB: 12 },
          { m: 5, sA: 2, sB: 15 },
          { m: 6, sA: 7, sB: 10 },
          { m: 7, sA: 3, sB: 14 },
          { m: 8, sA: 6, sB: 11 },
        ],
        32: [
          { m: 1, sA: 1, sB: 32 }, { m: 2, sA: 16, sB: 17 }, { m: 3, sA: 8, sB: 25 }, { m: 4, sA: 9, sB: 24 },
          { m: 5, sA: 4, sB: 29 }, { m: 6, sA: 13, sB: 20 }, { m: 7, sA: 5, sB: 28 }, { m: 8, sA: 12, sB: 21 },
          { m: 9, sA: 2, sB: 31 }, { m: 10, sA: 15, sB: 18 }, { m: 11, sA: 7, sB: 26 }, { m: 12, sA: 10, sB: 23 },
          { m: 13, sA: 3, sB: 30 }, { m: 14, sA: 14, sB: 19 }, { m: 15, sA: 6, sB: 27 }, { m: 16, sA: 11, sB: 22 },
        ],
      };

      const pairings = SEEDING_MAP[baganSize] || SEEDING_MAP[16];
      const startBantalan = category.startBantalanAduan || 1;
      const gelAduan = category.gelombangAduan || 1;
      const numRambahanAduan = category.rambahanAduan || 2;
      const numArrowsAduan = category.arrowAduan || 6;

      const buildEmptyDetails = () => {
        const details: Array<{ header: string; value: string }> = [];
        for (let r = 1; r <= numRambahanAduan; r++) {
          for (let a = 0; a < numArrowsAduan; a++) {
            details.push({ header: `A${a + 1}`, value: "—" });
          }
          details.push({ header: `R${r}`, value: "0" });
        }
        details.push({ header: "SO", value: "—" });
        return details;
      };

      // Round 1 Matches
      const round1Matches = pairings.map((p, idx) => {
        const buttNum = startBantalan + idx;
        const partA = fallbackList[p.sA - 1];
        const partB = fallbackList[p.sB - 1];

        return {
          id: `aduan-r1-${p.m}`,
          participants: [
            {
              label: `${gelAduan}-${buttNum}A`,
              name: partA ? partA.name : (p.sA <= fallbackList.length ? "TBD" : "BYE"),
              kontingen: partA ? partA.kontingen || "-" : "-",
              evaluationTag: partA ? partA.evaluationTag || null : null,
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
            {
              label: `${gelAduan}-${buttNum}B`,
              name: partB ? partB.name : (p.sB <= fallbackList.length ? "TBD" : "BYE"),
              kontingen: partB ? partB.kontingen || "-" : "-",
              evaluationTag: partB ? partB.evaluationTag || null : null,
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
          ],
        };
      });

      // Buat hierarki seluruh babak
      const rounds = [];
      const ROUND_NAMES: Record<number, string> = {
        16: "Babak 1/16",
        8: "Babak 1/8",
        4: "Perempat Final",
        2: "Semifinal",
        1: "Final Emas (Juara 1 & 2)",
      };

      let currentCount = baganSize / 2;
      let rIdx = 1;
      rounds.push({
        title: ROUND_NAMES[currentCount] || `Babak ${currentCount * 2} Besar`,
        matches: round1Matches,
      });

      while (currentCount > 1) {
        currentCount = currentCount / 2;
        rIdx++;
        const nextMatches = Array.from({ length: currentCount }, (_, mIdx) => ({
          id: `aduan-r${rIdx}-${mIdx + 1}`,
          participants: [
            {
              label: "",
              name: "",
              kontingen: "-",
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
            {
              label: "",
              name: "",
              kontingen: "-",
              totalScore: "-",
              details: buildEmptyDetails(),
              isWinner: false,
            },
          ],
        }));

        rounds.push({
          title: ROUND_NAMES[currentCount] || `Babak ${currentCount * 2} Besar`,
          matches: nextMatches,
        });
      }

      parsedAduanData = {
        baganSize,
        rounds,
        juara3Match: baganSize === 2 ? null : {
          id: "aduan-bronze",
          participants: [
            { label: "", name: "", kontingen: "-", totalScore: "-", details: buildEmptyDetails(), isWinner: false },
            { label: "", name: "", kontingen: "-", totalScore: "-", details: buildEmptyDetails(), isWinner: false },
          ],
        },
        championName: "",
        championKontingen: "",
        juara2Name: "",
        juara2Kontingen: "",
        juara3Name: "",
        juara3Kontingen: "",
      };
    }

    const responseData = {
      success: true,
      event: targetEvent
        ? {
            id: targetEvent.id,
            slug: targetEvent.slug,
            name: targetEvent.name,
            venue: targetEvent.venue,
            dateStart: targetEvent.dateStart,
            dateEnd: targetEvent.dateEnd,
            config: targetEvent.config || {},
          }
        : null,
      category: {
        id: category.id,
        slug: category.slug,
        name: category.name,
        showKualifikasi: Boolean(category.showKualifikasi),
        showEliminasi: effectiveShowEliminasi,
        showAduan: effectiveShowAduan,
        arrowKualifikasi: numArrowsKual,
        arrowEliminasi: numArrowsElim,
        arrowAduan: category.arrowAduan || 3,
        rambahanKualifikasi: numRambahanKual,
        rambahanEliminasi: numRambahanElim,
        quotaEliminasi: category.quotaEliminasi || 32,
        quotaAduan,
      },
      categories: allCategories.map((c) => {
        return {
          id: c.id,
          slug: c.slug,
          name: c.name,
          showKualifikasi: Boolean(c.showKualifikasi),
          showEliminasi: Boolean(c.showEliminasi),
          showAduan: Boolean(c.showAduan),
          participantCount: catCountMap.get(c.id) || 0,
        };
      }),
      parsedPendaftarData,
      parsedPesertaData,
      parsedEliminasiData,
      parsedAduanData: effectiveShowAduan ? parsedAduanData : null,
    };

      // Simpan ke Cache In-Memory (multi-event aware)
      viewerCache.set(cacheKey, { data: responseData, timestamp: Date.now() });

      return responseData;
    });

    if (!responseData) {
      return c.json({ success: false, message: `Kategori "${categorySlug}" tidak ditemukan` }, 404);
    }

    return c.json(responseData);
  } catch (error: any) {
    console.error("❌ [Scores Viewer Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});
