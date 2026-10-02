import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
import {
  events,
  eventCategories,
  participants,
  participantCategories,
  scoreRecords,
  rankings,
  aduanMatches,
  ktaMembers,
  paymentTransactions,
} from "../db/schema";
import { rateLimiter } from "../middleware/rateLimit";
import { eq, and, or, asc, desc, inArray, ilike } from "drizzle-orm";

export const registerRouter = new Hono();

const DEFAULT_EVENT_SLUG = "indonesia-horsebow-competition-2026";

const registerLimiter = rateLimiter({
  windowMs: 60 * 1000,
  max: 15,
  message: "Terlalu banyak permintaan pendaftaran. Silakan coba lagi setelah 1 menit.",
});

registerRouter.post("/", registerLimiter, async (c) => {
  try {
    const data = await c.req.json().catch(() => ({}));

    if (!data.orderId || !data.participants || !Array.isArray(data.participants)) {
      return c.json({ success: false, message: "Payload pendaftaran tidak valid" }, 400);
    }

    const eventSlug = data.eventSlug || DEFAULT_EVENT_SLUG;
    const event = await db.query.events.findFirst({
      where: eq(events.slug, eventSlug),
    });

    if (!event) {
      return c.json({ success: false, message: `Event ${eventSlug} tidak ditemukan` }, 404);
    }

    const allCategories = await db.query.eventCategories.findMany({
      where: eq(eventCategories.eventId, event.id),
    });

    const catSlugMap = new Map<string, typeof allCategories[0]>();
    for (const cat of allCategories) {
      catSlugMap.set(cat.slug.toLowerCase(), cat);
      catSlugMap.set(cat.name.toLowerCase(), cat);
      catSlugMap.set(cat.id, cat);
    }

    const savedParticipants: any[] = [];

    for (const p of data.participants) {
      const uniqueId =
        p.uniqueId || `P-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

      const regType = data.registrationType || (data.participants.length > 1 ? "Kolektif" : "Individu");
      const isIndividu = regType === "Individu";

      // Identitas Koordinator (Pemesan)
      const koordName = data.koordinatorName || (isIndividu ? p.name : data.klub || p.name);
      const koordWa = data.whatsapp || (isIndividu ? p.whatsapp : null);
      const koordMail = data.email || (isIndividu ? p.email : null);
      const koordKlub = data.klub || null;
      const koordProv = data.provinsi || null;
      const koordKabKota = data.kabupatenKota || null;

      // Identitas Atlet (dengan fallback ke koordinator jika tidak diisi khusus)
      const partKlub = p.kontingen || p.klub || koordKlub || null;
      const partProv = p.provinsi || koordProv || null;
      const partKabKota = p.kabupatenKota || koordKabKota || null;
      const partWa = p.whatsapp || (isIndividu ? koordWa : null);
      const partMail = p.email || (isIndividu ? koordMail : null);

      // Evaluasi evaluationTag otomatis jika event HYBRID/REQUIRED dan KTA aktif
      let evaluationTag: string | null = p.evaluationTag || null;
      const ktaCandidate = (p.noKta || p.kta || "").trim();
      if (event.ktaRequirement !== "NOT_REQUIRED" && event.evaluationTagLabel && ktaCandidate) {
        const ktaMember = await db.query.ktaMembers.findFirst({
          where: eq(ktaMembers.ktaNumber, ktaCandidate),
        });
        const isAktif =
          ktaMember &&
          ktaMember.status === "ACTIVE" &&
          (!ktaMember.validUntil || new Date(ktaMember.validUntil) >= new Date());
        if (isAktif) {
          evaluationTag = event.evaluationTagLabel;
        }
      }

      // Simpan atau update peserta di tabel participants
      let [participant] = await db
        .insert(participants)
        .values({
          uniqueId,
          eventId: event.id,
          orderId: data.orderId,
          name: p.name,
          email: partMail,
          whatsapp: partWa,
          kontingen: partKlub,
          asalSekolah: p.asalSekolah || null,
          nisn: p.nisn || null,
          noKta: p.noKta || p.kta || null,
          birthDate: p.birthDate || null,
          ageAtEvent: p.ageAtEvent ? Number(p.ageAtEvent) : null,
          gender: p.gender || null,
          provinsi: partProv,
          kabupatenKota: partKabKota,
          evaluationTag,

          // Data Pendaftaran Kolektif & Transaksi
          koordinatorName: koordName,
          koordinatorWhatsapp: koordWa,
          koordinatorEmail: koordMail,
          koordinatorKlub: koordKlub,
          koordinatorProvinsi: koordProv,
          koordinatorKabupatenKota: koordKabKota,
          registrationType: regType,
          totalPrice: data.totalPrice ? Number(data.totalPrice) : 0,
        })
        .onConflictDoUpdate({
          target: participants.uniqueId,
          set: {
            name: p.name,
            email: partMail,
            whatsapp: partWa,
            kontingen: partKlub,
            asalSekolah: p.asalSekolah || null,
            nisn: p.nisn || null,
            noKta: p.noKta || p.kta || null,
            provinsi: partProv,
            kabupatenKota: partKabKota,
            evaluationTag,
            koordinatorName: koordName,
            koordinatorWhatsapp: koordWa,
            koordinatorEmail: koordMail,
            koordinatorKlub: koordKlub,
            koordinatorProvinsi: koordProv,
            koordinatorKabupatenKota: koordKabKota,
            registrationType: regType,
            totalPrice: data.totalPrice ? Number(data.totalPrice) : 0,
          },
        })
        .returning();

      // Daftarkan relasi kategori
      const categoryIds = p.categoryIds || [];
      for (const catIdentifier of categoryIds) {
        const catObj = catSlugMap.get(catIdentifier.toLowerCase().trim());
        if (catObj) {
          // Cek apakah sudah terdaftar
          const existingPCat = await db.query.participantCategories.findFirst({
            where: and(
              eq(participantCategories.participantId, participant.id),
              eq(participantCategories.categoryId, catObj.id)
            ),
          });

          if (!existingPCat) {
            await db.insert(participantCategories).values({
              participantId: participant.id,
              categoryId: catObj.id,
              paymentStatus: "PENDING",
              hadir: false,
            });
          }
        }
      }

      savedParticipants.push({
        uniqueId: participant.uniqueId,
        name: participant.name,
      });
    }

    return c.json({
      success: true,
      message: "Pendaftaran berhasil disimpan di database!",
      orderId: data.orderId,
      participants: savedParticipants,
    });
  } catch (error: any) {
    console.error("❌ [Registration Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 2. POST /register/update-wilayah
// Update data Provinsi & Kabupaten/Kota atlet (Lengkapi Data Wilayah)
// ==========================================
registerRouter.post("/update-wilayah", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { id, provinsi, kabupatenKota } = body;

    if (!id || !provinsi || !kabupatenKota) {
      return c.json(
        { success: false, message: "Data tidak lengkap. ID, provinsi, dan kabupatenKota wajib diisi." },
        400
      );
    }

    const provClean = provinsi.toString().trim();
    const kabClean = kabupatenKota.toString().trim();

    // ID bisa berupa uniqueId (misal "SS26-001"), orderId ("ORD-xxx"), atau UUID participants.id
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const whereClause = isUuid
      ? or(eq(participants.id, id), eq(participants.uniqueId, id), eq(participants.orderId, id))
      : or(eq(participants.uniqueId, id), eq(participants.orderId, id));

    const matched = await db.query.participants.findMany({
      where: whereClause,
    });

    if (matched.length === 0) {
      return c.json({ success: false, message: `Peserta dengan ID/Order ${id} tidak ditemukan.` }, 404);
    }

    // Update langsung di PostgreSQL
    await db
      .update(participants)
      .set({
        provinsi: provClean,
        kabupatenKota: kabClean,
      })
      .where(whereClause);

    return c.json({
      success: true,
      message: `Berhasil memperbarui data wilayah (${matched.length} peserta)`,
      updatedCount: matched.length,
    });
  } catch (error: any) {
    console.error("❌ [Update Wilayah Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 2B. POST /register/update-nisn
// Update data NISN atlet (Lengkapi Data NISN)
// ==========================================
registerRouter.post("/update-nisn", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { id, nisn } = body;

    if (!id || nisn === undefined || nisn === null) {
      return c.json(
        { success: false, message: "Data tidak lengkap. ID dan NISN wajib diisi." },
        400
      );
    }

    const nisnClean = nisn.toString().trim();

    // ID bisa berupa uniqueId (misal "P-BAEELZ"), orderId ("ORD-xxx"), atau UUID participants.id
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const whereClause = isUuid
      ? or(eq(participants.id, id), eq(participants.uniqueId, id), eq(participants.orderId, id))
      : or(eq(participants.uniqueId, id), eq(participants.orderId, id));

    const matched = await db.query.participants.findMany({
      where: whereClause,
    });

    if (matched.length === 0) {
      return c.json({ success: false, message: `Peserta dengan ID/Order ${id} tidak ditemukan.` }, 404);
    }

    // Update langsung di PostgreSQL
    await db
      .update(participants)
      .set({
        nisn: nisnClean,
      })
      .where(whereClause);

    return c.json({
      success: true,
      message: `Berhasil memperbarui data NISN (${matched.length} peserta)`,
      updatedCount: matched.length,
      nisn: nisnClean,
    });
  } catch (error: any) {
    console.error("❌ [Update NISN Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// 3. POST /register/dashboard-data
// Mengambil data dashboard untuk E-Ticket / Dashboard Peserta & Kolektif
// ==========================================
registerRouter.post("/dashboard-data", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { id, eventSlug: bodySlug, eventId: bodyEventId } = body;
    if (!id) {
      return c.json({ success: false, message: "ID diperlukan" }, 400);
    }

    // Resolusi Event (Multi-Event Isolation)
    const reqSlug = bodySlug || c.req.query("event") || c.req.query("eventSlug") || c.req.header("x-event-slug");
    const reqEventId = bodyEventId || c.req.query("eventId") || c.req.header("x-event-id");
    const reqHost = c.req.header("x-forwarded-host") || c.req.header("host") || "";

    let eventParam = reqSlug || reqEventId;
    if (!eventParam && reqHost) {
      if (reqHost.includes("selekcab") || reqHost.includes("scoring-day")) {
        eventParam = "scoring-day-selekcab-garut-2026";
      } else if (reqHost.includes("indonesia-horsebow-competition") || reqHost.includes("ihc")) {
        eventParam = "indonesia-horsebow-competition-2026";
      }
    }

    let targetEvent: any = null;
    if (eventParam && eventParam !== "ALL") {
      const isEvUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventParam);
      targetEvent = await db.query.events.findFirst({
        where: isEvUuid ? eq(events.id, eventParam) : eq(events.slug, eventParam),
      });
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const idCondition = isUuid
      ? or(eq(participants.id, id), eq(participants.uniqueId, id), eq(participants.orderId, id))
      : or(eq(participants.uniqueId, id), eq(participants.orderId, id));

    const whereClause = targetEvent
      ? and(idCondition, eq(participants.eventId, targetEvent.id))
      : idCondition;

    let targetParts = await db.query.participants.findMany({
      where: whereClause,
    });

    if (targetParts.length === 0) {
      const cleanCertId = id.toString().trim();
      const pcMatch = await db.query.participantCategories.findFirst({
        where: or(
          eq(participantCategories.certificateNumber, cleanCertId),
          ilike(participantCategories.certificateNumber, `${cleanCertId}/%`),
          ilike(participantCategories.certificateNumber, `%/${cleanCertId}/%`),
          ilike(participantCategories.certificateNumber, `%${cleanCertId}%`)
        ),
      });
      if (pcMatch) {
        const certWhere = targetEvent
          ? and(eq(participants.id, pcMatch.participantId), eq(participants.eventId, targetEvent.id))
          : eq(participants.id, pcMatch.participantId);
        targetParts = await db.query.participants.findMany({
          where: certWhere,
        });
      }
    }

    if (targetParts.length === 0) {
      // Cek apakah ID terdaftar di event lain agar pesan penolakan jelas dan mendidik
      if (targetEvent) {
        const otherEventPart = await db.query.participants.findFirst({
          where: idCondition,
        });
        if (otherEventPart && otherEventPart.eventId !== targetEvent.id) {
          const otherEvent = await db.query.events.findFirst({
            where: eq(events.id, otherEventPart.eventId),
          });
          const otherName = otherEvent?.name || otherEvent?.slug || "event lain";
          return c.json({
            success: false,
            message: `ID "${id}" terdaftar pada event "${otherName}", bukan pada event "${targetEvent.name}". Pastikan Anda mengakses dashboard pada domain/portal event yang sesuai.`,
          }, 403);
        }
      }
      return c.json({ success: false, message: "Data tidak ditemukan." }, 404);
    }

    // Jika id adalah uniqueId, cari semua peserta dalam orderId yang sama (agar kolektif utuh jika ada)
    const orderId = targetParts[0].orderId;
    let allOrderParts = targetParts;
    if (orderId) {
      const orderWhere = targetEvent
        ? and(eq(participants.orderId, orderId), eq(participants.eventId, targetEvent.id))
        : eq(participants.orderId, orderId);
      allOrderParts = await db.query.participants.findMany({
        where: orderWhere,
      });
    }

    // Ambil info Event dari participant atau targetEvent
    const partEventId = allOrderParts[0]?.eventId;
    let eventInfo: any = targetEvent;
    if (!eventInfo && partEventId) {
      eventInfo = await db.query.events.findFirst({
        where: eq(events.id, partEventId),
      });
    }

    // Ambil seluruh kategori & relasi participantCategories (terisolasi per event)
    const allCats = await db.query.eventCategories.findMany({
      where: eventInfo ? eq(eventCategories.eventId, eventInfo.id) : undefined,
    });
    const catMap = new Map<string, typeof allCats[0]>();
    for (const cat of allCats) {
      catMap.set(cat.id, cat);
    }

    const partIds = allOrderParts.map((p) => p.id);
    const allPCats = await db.query.participantCategories.findMany();
    const pCatByPart = new Map<string, typeof allPCats>();
    for (const pc of allPCats) {
      if (partIds.includes(pc.participantId)) {
        const list = pCatByPart.get(pc.participantId) || [];
        list.push(pc);
        pCatByPart.set(pc.participantId, list);
      }
    }

    // Ambil score records & rankings dari PostgreSQL untuk peserta-peserta ini
    let allScoreRecords: any[] = [];
    let allRankings: any[] = [];
    let allAduanMatches: any[] = [];
    let aduanPartMap = new Map();
    if (partIds.length > 0) {
      allScoreRecords = await db.query.scoreRecords.findMany({
        where: inArray(scoreRecords.participantId, partIds),
        orderBy: [asc(scoreRecords.rambahanNumber)],
      });
      allRankings = await db.query.rankings.findMany({
        where: inArray(rankings.participantId, partIds),
      });
      allAduanMatches = await db.query.aduanMatches.findMany({
        where: or(inArray(aduanMatches.participantAId, partIds), inArray(aduanMatches.participantBId, partIds)),
        orderBy: [asc(aduanMatches.matchNumber)]
      });
      
      const matchPartIds = Array.from(new Set(allAduanMatches.flatMap(m => [m.participantAId, m.participantBId]).filter(Boolean)));
      if (matchPartIds.length > 0) {
        const matchParts = await db.query.participants.findMany({
          where: inArray(participants.id, matchPartIds)
        });
        for (const mp of matchParts) {
          aduanPartMap.set(mp.id, mp);
        }
        
        const aduanScoreRecords = await db.query.scoreRecords.findMany({
          where: and(inArray(scoreRecords.participantId, matchPartIds), ilike(scoreRecords.tahap, 'ADUAN%')),
          orderBy: [asc(scoreRecords.rambahanNumber)]
        });
        for (const sr of aduanScoreRecords) {
           aduanPartMap.set('SR-' + sr.participantId + '-' + sr.categoryId + '-' + sr.tahap?.toUpperCase() + '-' + sr.rambahanNumber, sr);
        }
      }
    }

    const scoreRecordMap = new Map<string, any>();
    for (const sr of allScoreRecords) {
      scoreRecordMap.set(`${sr.participantId}-${sr.categoryId}-${sr.tahap?.toUpperCase()}-${sr.rambahanNumber}`, sr);
    }

    const rankingMap = new Map<string, any>();
    for (const r of allRankings) {
      rankingMap.set(`${r.participantId}-${r.categoryId}-${r.tahap?.toUpperCase()}`, r);
    }

    // Cek apakah ada bypass gratis untuk order ini
    const rawFreeBypass = allOrderParts.some((p) => p.isFreeBypass);
    const hasUnpaidNonFree = allOrderParts.some((p) => {
      const pCats = pCatByPart.get(p.id) || [];
      return pCats.some((pc) => !pc.isFreePass && pc.paymentStatus !== "LUNAS");
    });
    const isFreeBypass = rawFreeBypass && !hasUnpaidNonFree;

    const targetOrderId = allOrderParts[0]?.orderId || id;
    const allOrderTxs = await db.query.paymentTransactions.findMany({
      where: eq(paymentTransactions.orderId, targetOrderId),
      orderBy: [desc(paymentTransactions.createdAt)],
    });
    const latestTx = allOrderTxs[0] || null;

    const bundleKtaIds = Array.from(new Set(
      allOrderTxs.flatMap((tx) => {
        const ids: string[] = [];
        if (tx.ktaMemberId) ids.push(tx.ktaMemberId);
        const payloadIds = (tx.webhookPayload as any)?.bundleKtaMemberIds;
        if (Array.isArray(payloadIds)) ids.push(...payloadIds);
        return ids;
      })
    ));

    let relatedKtaMembers: any[] = [];
    if (bundleKtaIds.length > 0) {
      relatedKtaMembers = await db.query.ktaMembers.findMany({
        where: inArray(ktaMembers.id, bundleKtaIds),
      });
    }

    // Juga ambil KTA member berdasarkan nama peserta di order
    const partNames = allOrderParts.map((p) => p.name.trim()).filter(Boolean);
    if (partNames.length > 0) {
      const extraKm = await db.query.ktaMembers.findMany({
        where: inArray(ktaMembers.name, partNames),
      });
      for (const ek of extraKm) {
        if (!relatedKtaMembers.some((r) => r.id === ek.id)) {
          relatedKtaMembers.push(ek);
        }
      }
    }

    const ktaMemberByName = new Map<string, typeof relatedKtaMembers[0]>();
    for (const km of relatedKtaMembers) {
      ktaMemberByName.set((km.name || "").trim().toLowerCase(), km);
    }

    let totalTagihan = 0;
    let totalLunas = 0;
    let totalBelumBayar = 0;
    const partPriceMap = new Map<string, number>();
    const partPaidMap = new Map<string, number>();
    const partUnpaidMap = new Map<string, number>();

    for (const p of allOrderParts) {
      const pCats = pCatByPart.get(p.id) || [];
      let partPrice = 0;
      let partPaid = 0;
      let partUnpaid = 0;
      const pAllCatsLunas = pCats.length > 0 && pCats.every((pc) => pc.isFreePass || pc.paymentStatus === "LUNAS");

      if (!isFreeBypass) {
        for (const pc of pCats) {
          const cat = catMap.get(pc.categoryId);
          const slug = cat?.slug?.toLowerCase() || "";
          const isOfficial = cat?.isOfficial || slug.includes("official") || slug.includes("pendamping");
          const nominalPrice = isOfficial ? 65000 : slug.includes("demo") ? 10000 : 185000;
          const price = pc.isFreePass ? 0 : (cat?.price ?? nominalPrice);
          partPrice += price;
          if (pc.isFreePass || pc.paymentStatus === "LUNAS") {
            totalLunas += price;
            partPaid += price;
          } else {
            totalBelumBayar += price;
            partUnpaid += price;
          }
        }
        if (partPrice === 0 && p.totalPrice && !allOrderParts.some((part) => (pCatByPart.get(part.id) || []).some((pc) => pc.isFreePass))) {
          partPrice = p.totalPrice;
          partUnpaid = p.totalPrice;
        }

        // Tambahkan biaya KTA bundling per peserta jika ada
        const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
        const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" ? p.noKta : null;
        const priceDiff = p.totalPrice ? Math.max(0, p.totalPrice - partPrice) : 0;
        const hasKtaFromPrice = priceDiff === 125000 || priceDiff === 80000;

        const hasKtaInput = Boolean(km || rawNoKta || hasKtaFromPrice);
        const isRenewal = Boolean(km?.ktaNumber || (rawNoKta && rawNoKta !== "member-auto") || priceDiff === 80000);
        const ktaFee = hasKtaInput ? (isRenewal ? 80000 : 125000) : 0;

        if (ktaFee > 0) {
          partPrice += ktaFee;
          const isOrderTxSuccess = allOrderTxs.some((t) => t.status === "SUCCESS" || t.status === "SETTLED" || t.status === "PAID");
          const isKtaPaid = pAllCatsLunas || isOrderTxSuccess;
          if (isKtaPaid) {
            partPaid += ktaFee;
            totalLunas += ktaFee;
          } else {
            partUnpaid += ktaFee;
            totalBelumBayar += ktaFee;
          }
        }
      }
      partPriceMap.set(p.id, partPrice);
      partPaidMap.set(p.id, partPaid);
      partUnpaidMap.set(p.id, partUnpaid);
      totalTagihan += partPrice;
    }

    // Jika peserta tunggal dan ada transaksi resmi DOKU, sinkronkan total tagihan ke invoice DOKU jika belum terhitung
    if (allOrderParts.length === 1 && latestTx?.amount && !isFreeBypass && totalTagihan === 0) {
      const invAmt = Number(latestTx.amount);
      if (invAmt > 0) {
        const singleP = allOrderParts[0];
        if (singleP) {
          partPriceMap.set(singleP.id, invAmt);
          totalTagihan = invAmt;
          if (totalBelumBayar > 0 || totalLunas === 0) {
            partUnpaidMap.set(singleP.id, invAmt);
            totalBelumBayar = invAmt;
          } else {
            partPaidMap.set(singleP.id, invAmt);
            totalLunas = invAmt;
          }
        }
      }
    } else if (totalTagihan === 0 && allOrderParts[0]?.totalPrice && !isFreeBypass) {
      totalTagihan = allOrderParts[0].totalPrice;
      if (totalBelumBayar === 0 && totalLunas === 0) {
        totalBelumBayar = totalTagihan;
      }
    }

    // Evaluasi status keseluruhan order berdasarkan status masing-masing kategori
    let hasDitolak = false;
    let hasPending = false;
    let hasMenunggu = false;
    let allLunas = true;

    for (const p of allOrderParts) {
      const pCats = pCatByPart.get(p.id) || [];
      for (const pc of pCats) {
        if (pc.isFreePass) continue; // Free Pass sudah lunas
        const st = (pc.paymentStatus || "PENDING").toUpperCase();
        if (st === "LUNAS") continue;
        allLunas = false;
        if (st === "DITOLAK") hasDitolak = true;
        else if (st === "MENUNGGU_VALIDASI" || pc.buktiUrl) hasMenunggu = true;
        else hasPending = true;
      }
    }

    let orderStatus = "PENDING";
    if (isFreeBypass || allLunas) {
      orderStatus = "LUNAS";
    } else if (hasMenunggu) {
      orderStatus = "MENUNGGU_VALIDASI";
    } else if (hasDitolak) {
      orderStatus = "DITOLAK";
    } else if (hasPending) {
      orderStatus = "PENDING";
    }

    let orderBukti = "";
    if (allLunas) {
      for (const p of allOrderParts) {
        const b = pCatByPart.get(p.id)?.[0]?.buktiUrl;
        if (b) {
          orderBukti = b;
          break;
        }
      }
    } else {
      const unpaidBuktis: string[] = [];
      for (const p of allOrderParts) {
        const st = (pCatByPart.get(p.id)?.[0]?.paymentStatus || "PENDING").toUpperCase();
        if (st !== "LUNAS") {
          const b = pCatByPart.get(p.id)?.[0]?.buktiUrl;
          if (b) unpaidBuktis.push(b);
        }
      }
      orderBukti = unpaidBuktis.join(",");
    }

    // Cek apakah id query adalah peserta perorangan spesifik
    const queriedPart = allOrderParts.find((p) => p.uniqueId === id || p.id === id);

    let primaryStatus = orderStatus;
    let primaryBukti = orderBukti;
    let primaryTotal = isFreeBypass ? 0 : (totalBelumBayar > 0 ? totalBelumBayar : totalTagihan);

    if (queriedPart) {
      const qPCats = pCatByPart.get(queriedPart.id) || [];
      let qHasUnpaid = false;
      let qHasPending = false;
      let qHasMenunggu = false;
      let qHasDitolak = false;
      let qAllLunas = true;

      for (const pc of qPCats) {
        if (pc.isFreePass) continue;
        const st = (pc.paymentStatus || "PENDING").toUpperCase();
        if (st === "LUNAS") continue;
        qAllLunas = false;
        qHasUnpaid = true;
        if (st === "DITOLAK") qHasDitolak = true;
        else if (st === "MENUNGGU_VALIDASI" || pc.buktiUrl) qHasMenunggu = true;
        else qHasPending = true;
      }

      let evaluatedQStatus = "PENDING";
      if (isFreeBypass || qAllLunas) {
        evaluatedQStatus = "LUNAS";
      } else if (qHasMenunggu) {
        evaluatedQStatus = "MENUNGGU_VALIDASI";
      } else if (qHasDitolak) {
        evaluatedQStatus = "DITOLAK";
      } else if (qHasPending) {
        evaluatedQStatus = "PENDING";
      }

      const qUnpaidPrice = partUnpaidMap.get(queriedPart.id) || 0;
      const qTotalPrice = partPriceMap.get(queriedPart.id) || 0;
      const unpaidPCat = qPCats.find((pc) => pc.paymentStatus !== "LUNAS" && pc.buktiUrl);
      const qBukti = unpaidPCat?.buktiUrl || qPCats[0]?.buktiUrl || "";

      primaryStatus = isFreeBypass ? "LUNAS" : evaluatedQStatus;
      primaryBukti = qBukti;
      primaryTotal = isFreeBypass ? 0 : (qHasUnpaid ? qUnpaidPrice : qTotalPrice);
    }

    const orderKoordinator =
      allOrderParts[0]?.koordinatorName ||
      allOrderParts[0]?.kontingen ||
      allOrderParts[0]?.name ||
      "Anonim";

    const participantsList = allOrderParts.map((p) => {
      const pCats = pCatByPart.get(p.id) || [];
      const primaryPCat = pCats[0];
      const status = (primaryPCat?.paymentStatus || "PENDING").toUpperCase();
      const bukti = primaryPCat?.buktiUrl || "";
      const partPrice = partPriceMap.get(p.id) || 0;

      const catNames = pCats
        .map((pc) => catMap.get(pc.categoryId)?.name || "Kategori")
        .join(", ");
      const catSlugs = pCats
        .map((pc) => catMap.get(pc.categoryId)?.slug)
        .filter(Boolean) as string[];

      const categoriesDetail = pCats.map((pc) => {
        const cat = catMap.get(pc.categoryId);
        const gbtLabel = pc.gbtKualLabel && pc.gbtKualLabel !== "-" 
          ? pc.gbtKualLabel 
          : (pc.gelombangKual && pc.bantalanKual ? `${pc.gelombangKual}-${pc.bantalanKual}${pc.targetKual || ""}` : "-");
        const gbtElimLabel = pc.gbtElimLabel && pc.gbtElimLabel !== "-" 
          ? pc.gbtElimLabel 
          : (pc.gelombangElim && pc.bantalanElim ? `${pc.gelombangElim}-${pc.bantalanElim}${pc.targetElim || ""}` : "-");

        const numArrowsKual = cat?.arrowKualifikasi ?? 9;
        const numRambahanKual = cat?.rambahanKualifikasi ?? 6;
        const numArrowsElim = cat?.arrowEliminasi ?? 6;
        const numRambahanElim = cat?.rambahanEliminasi ?? 6;

        // Build kualifikasi rambahan data from DB
        let hasKualDbScores = false;
        let kualTotalFromRecords = 0;
        const kualRambahanData = [];
        for (let rNum = 1; rNum <= numRambahanKual; rNum++) {
          const sr = scoreRecordMap.get(`${p.id}-${pc.categoryId}-KUALIFIKASI-${rNum}`);
          if (sr) {
            hasKualDbScores = true;
            kualTotalFromRecords += sr.total;
            const arrows = Array.from({ length: numArrowsKual }, (_, idx) => {
              const val = sr.scores?.[idx];
              return val !== undefined && val !== null ? val.toString() : "";
            });
            kualRambahanData.push({
              nomor: rNum,
              arrows,
              totalRambahan: sr.total.toString(),
            });
          } else {
            kualRambahanData.push({
              nomor: rNum,
              arrows: Array(numArrowsKual).fill(""),
              totalRambahan: "0",
            });
          }
        }

        const kualRank = rankingMap.get(`${p.id}-${pc.categoryId}-KUALIFIKASI`);
        const kualTotal = kualRank?.totalSkor !== undefined && kualRank?.totalSkor !== null 
          ? kualRank.totalSkor.toString() 
          : (hasKualDbScores ? kualTotalFromRecords.toString() : "0");

        // Build eliminasi rambahan data from DB
        let hasElimDbScores = false;
        let elimTotalFromRecords = 0;
        const elimRambahanData = [];
        for (let rNum = 1; rNum <= numRambahanElim; rNum++) {
          const sr = scoreRecordMap.get(`${p.id}-${pc.categoryId}-ELIMINASI-${rNum}`);
          if (sr) {
            hasElimDbScores = true;
            elimTotalFromRecords += sr.total;
            const arrows = Array.from({ length: numArrowsElim }, (_, idx) => {
              const val = sr.scores?.[idx];
              return val !== undefined && val !== null ? val.toString() : "";
            });
            elimRambahanData.push({
              nomor: rNum,
              arrows,
              totalRambahan: sr.total.toString(),
            });
          } else {
            elimRambahanData.push({
              nomor: rNum,
              arrows: Array(numArrowsElim).fill(""),
              totalRambahan: "0",
            });
          }
        }


        const catMatches = allAduanMatches.filter(m => m.categoryId === pc.categoryId && (m.participantAId === p.id || m.participantBId === p.id));
        const aduanMatchesFormatted = catMatches.map(m => {
           const isA = m.participantAId === p.id;
           const oppId = isA ? m.participantBId : m.participantAId;
           const opp = oppId ? aduanPartMap.get(oppId) : null;
           const myScore = isA ? m.scoreA : m.scoreB;
           const oppScore = isA ? m.scoreB : m.scoreA;
           const myShoot = isA ? m.shootoffScoreA : m.shootoffScoreB;
           const tahapFormat = m.round ? 'ADUAN - ' + m.round.toUpperCase() : 'ADUAN';
           const myRambahan = [];
           const oppRambahan = [];
           for (let rNum = 1; rNum <= 5; rNum++) {
               const srMe = aduanPartMap.get('SR-' + p.id + '-' + pc.categoryId + '-' + tahapFormat + '-' + rNum);
               if (srMe) {
                   myRambahan.push({
                       nomor: rNum,
                       arrows: srMe.scores || [],
                       totalRambahan: srMe.total.toString()
                   });
               }
               if (oppId) {
                   const srOpp = aduanPartMap.get('SR-' + oppId + '-' + pc.categoryId + '-' + tahapFormat + '-' + rNum);
                   if (srOpp) {
                       oppRambahan.push({
                           nomor: rNum,
                           arrows: srOpp.scores || [],
                           totalRambahan: srOpp.total.toString()
                       });
                   }
               }
           }

           let status = 'WAITING';
           if (m.status === 'DONE') {
               status = m.winnerId === p.id ? 'WIN' : 'LOSE';
           }
           let resScore = myScore !== null ? myScore : '-';
           if (myShoot === 'WIN') resScore += ' (SO)';
           let oppScoreStr = oppScore !== null ? oppScore : '-';
           return {
               round: m.round,
               status: status,
               me: {
                   name: p.name,
                   kontingen: p.kontingen,
                   totalScore: resScore,
                   rambahanData: myRambahan
               },
               opponent: {
                   name: opp ? opp.name : 'Bye',
                   kontingen: opp ? opp.kontingen : '',
                   totalScore: oppScoreStr,
                   rambahanData: oppRambahan
               }
           };
        });
        
        const elimRank = rankingMap.get(`${p.id}-${pc.categoryId}-ELIMINASI`);
        const elimTotal = elimRank?.totalSkor !== undefined && elimRank?.totalSkor !== null 
          ? elimRank.totalSkor.toString() 
          : (hasElimDbScores ? elimTotalFromRecords.toString() : "0");

        // Pengecekan Kelolosan Eliminasi Individual:
        // Atlet hanya berhak masuk eliminasi jika lolos kuota (isPassEliminasi = true) atau sudah punya skor eliminasi di DB
        const isEligibleEliminasi = Boolean(
          pc.isPassEliminasi || 
          hasElimDbScores || 
          (elimRank && Number(elimRank.totalSkor) > 0)
        );

        // Pengecekan Kelolosan Aduan Individual:
        // Atlet hanya berhak masuk aduan jika ada jadwal pertandingan aduan resmi untuk dirinya
        const isEligibleAduan = Boolean(
          cat?.showAduan && (pc.isPassAduan || aduanMatchesFormatted.length > 0)
        );

        const slug = cat?.slug?.toLowerCase() || "";
        const isOfficial = cat?.isOfficial || slug.includes("official") || slug.includes("pendamping");
        const nominalPrice = isOfficial ? 65000 : slug.includes("demo") ? 10000 : 185000;
        const catPrice = pc.isFreePass ? 0 : (cat?.price ?? nominalPrice);

        return {
          categoryId: pc.categoryId,
          slug: cat?.slug || "",
          name: cat?.name || "Kategori",
          uniqueId: p.uniqueId || "",
          price: catPrice,
          juaraLabel: pc.juaraLabel || null,
          certificateNumber: pc.certificateNumber || null,
          isOfficial: cat?.isOfficial || false,
          gbt: gbtLabel,
          gelombang: pc.gelombangKual,
          bantalan: pc.bantalanKual,
          target: pc.targetKual,
          gbtElim: isEligibleEliminasi ? gbtElimLabel : "-",
          gelombangElim: isEligibleEliminasi ? pc.gelombangElim : null,
          bantalanElim: isEligibleEliminasi ? pc.bantalanElim : null,
          targetElim: isEligibleEliminasi ? pc.targetElim : null,
          paymentStatus: pc.paymentStatus,
          isFreePass: Boolean(pc.isFreePass),
          hadir: pc.hadir,

          // Format Pertandingan Resmi Kategori dari Database VPS
          arrowKualifikasi: numArrowsKual,
          rambahanKualifikasi: numRambahanKual,
          arrowEliminasi: numArrowsElim,
          rambahanEliminasi: numRambahanElim,
          arrowAduan: cat?.arrowAduan ?? 6,
          rambahanAduan: cat?.rambahanAduan ?? 2,
          showKualifikasi: cat?.showKualifikasi ?? true,
          showEliminasi: isEligibleEliminasi && Boolean(cat?.showEliminasi),
          showAduan: isEligibleAduan,

          // Skor Langsung dari PostgreSQL DB
          hasDbScores: hasKualDbScores || (isEligibleEliminasi && hasElimDbScores),
          kualifikasi: {
            gelombang: pc.gelombangKual ? pc.gelombangKual.toString() : (gbtLabel.split("-")[0] || ""),
            bantalan: pc.bantalanKual ? `${pc.bantalanKual}${pc.targetKual || ""}` : (gbtLabel.split("-")[1] || ""),
            nama: p.name || "",
            kontingen: p.kontingen || "",
            totalSkor: kualTotal,
            rank: kualRank?.rank ? kualRank.rank.toString() : "-",
            rambahanData: kualRambahanData,
          },
          aduanMatches: isEligibleAduan ? aduanMatchesFormatted : [],
          eliminasi: (isEligibleEliminasi && (cat?.showEliminasi || hasElimDbScores)) ? {
            gelombang: pc.gelombangElim ? pc.gelombangElim.toString() : (gbtElimLabel.split("-")[0] || ""),
            bantalan: pc.bantalanElim ? `${pc.bantalanElim}${pc.targetElim || ""}` : (gbtElimLabel.split("-")[1] || ""),
            totalSkor: elimTotal,
            rank: elimRank?.rank ? elimRank.rank.toString() : "-",
            rambahanData: elimRambahanData,
          } : null,
        };
      });

      return {
        "Order ID": p.orderId || "-",
        "ID Peserta": p.uniqueId || "-",
        "Nama Atlet": p.name || "-",
        "Name": p.name || "-",
        "Nama Peserta": p.name || "-",
        "Kategori": catNames || "-",
        "kategoriSlugs": catSlugs,
        "kategoriKeys": catSlugs.join(", "),
        "categoriesDetail": categoriesDetail,
        "Klub": p.kontingen || "-",
        "Kontingen": p.kontingen || "-",
        "Asal Kontingen": p.kontingen || "-",
        "Asal Sekolah": p.asalSekolah || "-",
        "asalSekolah": p.asalSekolah || "",
        "NISN": p.nisn || "",
        "nisn": p.nisn || "",
        "No KTA": p.noKta || "",
        "noKta": p.noKta || "",
        "WhatsApp": p.whatsapp || "-",
        "No kontak": p.whatsapp || "-",
        "Email": p.email || "-",
        "Email Address": p.email || "-",
        "Jenis Kelamin": p.gender || "-",
        "Tanggal lahir": p.birthDate || "-",
        "Provinsi": p.provinsi || "-",
        "Kabupaten/Kota": p.kabupatenKota || "-",
        "Foto": p.fotoUrl || (primaryPCat?.fotoAbsenUrl ? `https://api.sangsakala.com${primaryPCat.fotoAbsenUrl}` : ""),
        "fotoUrl": p.fotoUrl || (primaryPCat?.fotoAbsenUrl ? `https://api.sangsakala.com${primaryPCat.fotoAbsenUrl}` : ""),
        "fotoAbsenUrl": primaryPCat?.fotoAbsenUrl ? `https://api.sangsakala.com${primaryPCat.fotoAbsenUrl}` : "",
        "Status Tagihan": isFreeBypass ? "LUNAS" : status,
        "Bukti Pembayaran": bukti,
        "Total Tagihan": isFreeBypass ? "0" : partPrice.toString(),
        "Total Belum Bayar": isFreeBypass ? "0" : (partUnpaidMap.get(p.id) || 0).toString(),
        "Total Lunas": isFreeBypass ? partPrice.toString() : (partPaidMap.get(p.id) || 0).toString(),
        "totalPrice": partPrice,
        "totalLunas": isFreeBypass ? partPrice : (partPaidMap.get(p.id) || 0),
        "totalBelumBayar": isFreeBypass ? 0 : (partUnpaidMap.get(p.id) || 0),
        "Kehadiran": primaryPCat?.hadir ? "Hadir" : "Belum",
        "Koordinator": p.koordinatorName || orderKoordinator,
        "isFreeBypass": isFreeBypass,
        "bundleKta": (() => {
          const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
          const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null;
          const diff = p.totalPrice ? Math.max(0, p.totalPrice - partPrice) : 0;
          const isExplicitBundle = diff === 125000 || diff === 80000;
          const isThisPartInTxBundle = Boolean(km && bundleKtaIds.includes(km.id));
          return Boolean(isExplicitBundle || isThisPartInTxBundle || (rawNoKta && rawNoKta !== "member-auto"));
        })(),
        "bundleType": (() => {
          const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
          const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null;
          const diff = p.totalPrice ? Math.max(0, p.totalPrice - partPrice) : 0;
          const isExplicitBundle = diff === 125000 || diff === 80000;
          const isThisPartInTxBundle = Boolean(km && bundleKtaIds.includes(km.id));
          const isThisPartBundle = Boolean(isExplicitBundle || isThisPartInTxBundle || (rawNoKta && rawNoKta !== "member-auto"));
          if (!isThisPartBundle) return null;
          return (km?.ktaNumber || (rawNoKta && rawNoKta !== "member-auto") || diff === 80000) ? "RENEWAL" : "NEW";
        })(),
        "ktaStatus": (() => {
          const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
          const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null;
          const diff = p.totalPrice ? Math.max(0, p.totalPrice - partPrice) : 0;
          const isExplicitBundle = diff === 125000 || diff === 80000;
          const isThisPartInTxBundle = Boolean(km && bundleKtaIds.includes(km.id));
          const isThisPartBundle = Boolean(isExplicitBundle || isThisPartInTxBundle || (rawNoKta && rawNoKta !== "member-auto"));
          if (!isThisPartBundle) return km?.status || null;
          const isOrderTxSuccess = allOrderTxs.some((t) => t.status === "SUCCESS" || t.status === "SETTLED" || t.status === "PAID");
          const pAllCatsLunas = pCats.length > 0 && pCats.every((pc) => pc.isFreePass || pc.paymentStatus === "LUNAS");
          return (pAllCatsLunas || isOrderTxSuccess) ? "ACTIVE" : "PENDING_PAYMENT";
        })(),
        "isKtaPaid": (() => {
          const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
          const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null;
          const diff = p.totalPrice ? Math.max(0, p.totalPrice - partPrice) : 0;
          const isExplicitBundle = diff === 125000 || diff === 80000;
          const isThisPartInTxBundle = Boolean(km && bundleKtaIds.includes(km.id));
          const isThisPartBundle = Boolean(isExplicitBundle || isThisPartInTxBundle || (rawNoKta && rawNoKta !== "member-auto"));
          if (!isThisPartBundle) return false;
          const isOrderTxSuccess = allOrderTxs.some((t) => t.status === "SUCCESS" || t.status === "SETTLED" || t.status === "PAID");
          const pAllCatsLunas = pCats.length > 0 && pCats.every((pc) => pc.isFreePass || pc.paymentStatus === "LUNAS");
          return Boolean(pAllCatsLunas || isOrderTxSuccess);
        })(),
        "ktaNumber": ktaMemberByName.get((p.name || "").trim().toLowerCase())?.ktaNumber || (p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null),
        "ktaActionLabel": (() => {
          const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
          const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null;
          const diff = p.totalPrice ? Math.max(0, p.totalPrice - partPrice) : 0;
          const isExplicitBundle = diff === 125000 || diff === 80000;
          const isThisPartInTxBundle = Boolean(km && bundleKtaIds.includes(km.id));
          const isThisPartBundle = Boolean(isExplicitBundle || isThisPartInTxBundle || (rawNoKta && rawNoKta !== "member-auto"));
          if (!isThisPartBundle) return null;
          const isRen = Boolean(km?.ktaNumber || (rawNoKta && rawNoKta !== "member-auto") || diff === 80000);
          return isRen ? "Perpanjangan KTA (+ Rp 80.000)" : "Pembuatan KTA Baru (+ Rp 125.000)";
        })(),
        "ktaFee": (() => {
          const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
          const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null;
          const diff = p.totalPrice ? Math.max(0, p.totalPrice - partPrice) : 0;
          const isExplicitBundle = diff === 125000 || diff === 80000;
          const isThisPartInTxBundle = Boolean(km && bundleKtaIds.includes(km.id));
          const isThisPartBundle = Boolean(isExplicitBundle || isThisPartInTxBundle || (rawNoKta && rawNoKta !== "member-auto"));
          if (!isThisPartBundle) return 0;
          const isRen = Boolean(km?.ktaNumber || (rawNoKta && rawNoKta !== "member-auto") || diff === 80000);
          return isRen ? 80000 : 125000;
        })(),
      };
    });

    const ktaBundlesList = allOrderParts
      .map((p) => {
        const km = ktaMemberByName.get((p.name || "").trim().toLowerCase());
        const rawNoKta = p.noKta && p.noKta !== "-" && p.noKta !== "--" && p.noKta !== "0" && p.noKta !== "member-auto" ? p.noKta : null;
        const pCats = pCatByPart.get(p.id) || [];
        const catSum = pCats.reduce((acc, pc) => {
          if (pc.isFreePass) return acc;
          const cat = catMap.get(pc.categoryId);
          const slug = cat?.slug?.toLowerCase() || "";
          const isOfficial = cat?.isOfficial || slug.includes("official") || slug.includes("pendamping");
          const nominalPrice = isOfficial ? 65000 : slug.includes("demo") ? 10000 : 185000;
          return acc + (cat?.price ?? nominalPrice);
        }, 0);
        const diff = p.totalPrice ? Math.max(0, p.totalPrice - catSum) : 0;
        const isExplicitBundle = diff === 125000 || diff === 80000;
        const isThisPartInTxBundle = Boolean(km && bundleKtaIds.includes(km.id));
        const isThisPartBundle = Boolean(isExplicitBundle || isThisPartInTxBundle || (rawNoKta && rawNoKta !== "member-auto"));
        if (!isThisPartBundle) return null;

        const isRenewal = Boolean(km?.ktaNumber || (rawNoKta && rawNoKta !== "member-auto") || diff === 80000);
        const pAllCatsLunas = pCats.length > 0 && pCats.every((pc) => pc.isFreePass || pc.paymentStatus === "LUNAS");
        const isOrderTxSuccess = allOrderTxs.some((t) => t.status === "SUCCESS" || t.status === "SETTLED" || t.status === "PAID");
        const isPaid = pAllCatsLunas || isOrderTxSuccess;
        return {
          participantId: p.uniqueId,
          name: p.name,
          bundleType: isRenewal ? "RENEWAL" : "NEW",
          ktaStatus: isPaid ? "ACTIVE" : "PENDING_PAYMENT",
          isPaid,
          ktaNumber: km?.ktaNumber || (rawNoKta !== "member-auto" ? rawNoKta : null),
          actionLabel: isRenewal ? "Perpanjangan KTA (+ Rp 80.000)" : "Pembuatan KTA Baru (+ Rp 125.000)",
          fee: isRenewal ? 80000 : 125000,
        };
      })
      .filter(Boolean);

    const finalRegistrationType = allOrderParts[0]?.registrationType || (allOrderParts.length > 1 ? "Kolektif" : "Individu");

    const finalTotalTagihan = totalTagihan;
    const finalTotalBelumBayar = isFreeBypass ? 0 : (allLunas ? 0 : totalBelumBayar);
    const finalTotalLunas = isFreeBypass ? totalTagihan : totalLunas;

    let evaluatedStatus = primaryStatus;
    if (isFreeBypass || allLunas) {
      evaluatedStatus = "LUNAS";
    } else if (finalTotalLunas > 0 && finalTotalBelumBayar > 0) {
      evaluatedStatus = "SEBAGIAN_LUNAS";
    }

    let validDokuUrl: string | null = null;
    let validDokuExpired: string | null = null;
    let isDokuExpired = false;

    if (
      latestTx?.status === "WAITING_PAYMENT" &&
      latestTx.dokuPaymentUrl &&
      latestTx.dokuExpiredDate &&
      new Date(latestTx.dokuExpiredDate) > new Date() &&
      Number(latestTx.amount) === finalTotalBelumBayar
    ) {
      validDokuUrl = latestTx.dokuPaymentUrl;
      validDokuExpired = latestTx.dokuExpiredDate;
    } else if (latestTx?.dokuExpiredDate && new Date(latestTx.dokuExpiredDate) <= new Date()) {
      isDokuExpired = true;
    }

    const payload = {
      orderId: targetOrderId,
      registrationType: finalRegistrationType,
      statusTagihan: evaluatedStatus,
      rawStatusTagihan: primaryStatus,
      buktiUrl: primaryBukti,
      total: finalTotalTagihan,
      totalPrice: finalTotalTagihan,
      totalTagihan: finalTotalTagihan,
      totalBelumBayar: finalTotalBelumBayar,
      sisaTagihan: finalTotalBelumBayar,
      totalLunas: finalTotalLunas,
      hasPendingParticipants: !allLunas,
      orderStatus,
      koordinator: orderKoordinator,
      isFreeBypass,
      eventSlug: eventInfo?.slug || null,
      eventName: eventInfo?.name || null,
      paymentMethod: eventInfo?.paymentMethod || "MANUAL",
      ktaRequirement: eventInfo?.ktaRequirement || "NOT_REQUIRED",
      evaluationTagLabel: eventInfo?.evaluationTagLabel || null,
      dokuPaymentUrl: validDokuUrl,
      dokuExpiredDate: validDokuExpired,
      isDokuExpired,
      invoiceNumber: latestTx?.invoiceNumber || null,
      certificateConfig: (eventInfo?.config as any)?.certificate || null,
      ktaBundles: ktaBundlesList,
      hasKtaBundle: ktaBundlesList.length > 0,
      participants: participantsList,
    };

    return c.json({ success: true, data: payload });
  } catch (error: any) {
    console.error("❌ [Dashboard Data Error]:", error);
    return c.json({ success: false, message: error.message || "Internal Server Error" }, 500);
  }
});

// ==========================================
// POST /register/upload-foto-official
// Unggah Foto ID Card Formal/Non-Formal untuk Official/Pendamping
// ==========================================
registerRouter.post("/upload-foto-official", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { uniqueId, id, fileBase64, mimeType = "image/jpeg" } = body;
    const targetId = uniqueId || id;

    if (!targetId || !fileBase64) {
      return c.json({ success: false, message: "ID dan file foto wajib disertakan." }, 400);
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId);
    const participant = await db.query.participants.findFirst({
      where: isUuid
        ? or(eq(participants.uniqueId, targetId), eq(participants.id, targetId))
        : eq(participants.uniqueId, targetId),
    });

    if (!participant) {
      return c.json({ success: false, message: "Peserta tidak ditemukan." }, 404);
    }

    const { saveBase64File } = await import("../lib/storage");
    const saved = await saveBase64File(
      "official",
      `Official_${participant.uniqueId}_${Date.now()}.jpg`,
      fileBase64,
      mimeType
    );

    const fullUrl = `https://api.sangsakala.com${saved.relativeUrl}`;

    await db
      .update(participants)
      .set({ fotoUrl: fullUrl })
      .where(eq(participants.id, participant.id));

    return c.json({
      success: true,
      message: "Foto Official berhasil disimpan!",
      fotoUrl: fullUrl,
    });
  } catch (err: any) {
    console.error("❌ [Upload Foto Official Error]:", err);
    return c.json({ success: false, message: err.message || "Gagal mengunggah foto" }, 500);
  }
});


