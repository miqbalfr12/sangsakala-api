import { Hono } from "hono";
import {
  getAduanPreview,
  draftAduanBracket,
  publishAduanBracket,
  lockAduanBracket,
  reseedAduanBracket,
  buildAduanRoundsPlan,
  syncCategoryAduanMatches,
  TARGET_PDF_PRESETS,
  type AduanMatchPlan,
  type AduanRoundPlan,
} from "../../services/aduanBracketService";
import {
  finalizeMatchEarly,
  finalizeFinalRoundPodium,
} from "../../services/aduanFinalizeService";
import {
  updateJuaraLabel,
  syncAduanCertificates,
  clearJuara,
  releaseJuara,
} from "../../services/aduanCertificateService";

export { buildAduanRoundsPlan, syncCategoryAduanMatches, type AduanMatchPlan, type AduanRoundPlan };

export const gbtAduanRouter = new Hono();

// ==========================================
// 1. UPDATE JUARA LABEL (MANUAL EDIT)
// ==========================================
gbtAduanRouter.post("/gbt/aduan/update-juara", async (c) => {
  try {
    const body = await c.req.json();
    const { pCatId, juaraLabel } = body;
    if (!pCatId) {
      return c.json({ success: false, message: "pCatId wajib diisi" }, 400);
    }
    const result = await updateJuaraLabel(pCatId, juaraLabel);
    return c.json(result);
  } catch (err: any) {
    console.error("Gagal update juaraLabel:", err);
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, 500);
  }
});

// ==========================================
// 2. SYNC CERTIFICATE NUMBERS (STRICT EVENT ISOLATION)
// ==========================================
gbtAduanRouter.post("/gbt/aduan/sync-certificates", async (c) => {
  try {
    let body: any = {};
    try { body = await c.req.json(); } catch {}
    const targetEventId = body.eventId || c.req.query("eventId");
    const targetCategoryId = body.categoryId || c.req.query("categoryId");

    const result = await syncAduanCertificates(targetEventId, targetCategoryId);
    return c.json(result);
  } catch (err: any) {
    console.error("Gagal sinkronisasi sertifikat:", err);
    const status = err.message === "Event aktif tidak ditemukan" ? 404 : 500;
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, status);
  }
});

// ==========================================
// 3. EARLY FINALIZE INDIVIDUAL ADUAN MATCH
// ==========================================
gbtAduanRouter.post("/gbt/aduan/matches/:matchId/finalize-early", async (c) => {
  try {
    const matchId = c.req.param("matchId");
    let body: any = {};
    try { body = await c.req.json(); } catch {}
    const finalizerName = body.finalizedBy || "Admin";

    const result = await finalizeMatchEarly(matchId, finalizerName);
    if (!result.success && result.shootOffRequired) {
      return c.json(result, 400);
    }
    return c.json(result);
  } catch (err: any) {
    console.error("Gagal finalize-early match:", err);
    const isNotFound = err.message.includes("tidak ditemukan");
    const isBadRequest = err.message.includes("BYE/Kosong");
    const status = isNotFound ? 404 : isBadRequest ? 400 : 500;
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, status);
  }
});

// ==========================================
// 4. FINALIZE BOTH FINAL MATCHES & LOCK PODIUM
// ==========================================
gbtAduanRouter.post("/gbt/aduan/categories/:catId/finalize-final", async (c) => {
  try {
    const catId = c.req.param("catId");
    let body: any = {};
    try { body = await c.req.json(); } catch {}
    const finalizerName = body.finalizedBy || "Admin";

    const result = await finalizeFinalRoundPodium(catId, finalizerName);
    return c.json({
      success: true,
      message: `Hasil Final & Podium kategori ${result.categoryName} berhasil disahkan & dikunci!`,
      podium: result.podium,
    });
  } catch (err: any) {
    console.error("Gagal finalize-final aduan:", err);
    const isNotFound = err.message.includes("tidak ditemukan");
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, isNotFound ? 404 : 500);
  }
});

// ==========================================
// 5. RE-SEED BAGAN ADUAN DARI ELIMINASI / KUALIFIKASI
// ==========================================
gbtAduanRouter.post("/gbt/aduan/categories/:catId/reseed", async (c) => {
  try {
    const catId = c.req.param("catId");
    const result = await reseedAduanBracket(catId);
    return c.json({
      success: true,
      message: `Bagan aduan berhasil di-reseed berdasarkan ranking ${result.usedStage}!`,
      seededCount: result.seededCount,
      usedStage: result.usedStage,
    });
  } catch (err: any) {
    console.error("Gagal reseed aduan:", err);
    const isNotFound = err.message.includes("tidak ditemukan");
    const isBadRequest = err.message.includes("Belum ada data ranking");
    const status = isNotFound ? 404 : isBadRequest ? 400 : 500;
    return c.json({ success: false, message: err.message || "Terjadi kesalahan sistem" }, status);
  }
});

// ==========================================
// 6. PREVIEW BAGAN ADUAN REALTIME
// ==========================================
gbtAduanRouter.get("/gbt/aduan/preview/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const targetRound = c.req.query("targetRound") || "all";
    const customGelombang = c.req.query("gelombang") ? Number(c.req.query("gelombang")) : undefined;
    const customStartBantalan = c.req.query("startBantalan") ? Number(c.req.query("startBantalan")) : undefined;
    const customRoundsConfigParam = c.req.query("roundsConfig");

    const result = await getAduanPreview(categoryId, {
      targetRound,
      gelombang: customGelombang,
      startBantalan: customStartBantalan,
      roundsConfigParam: customRoundsConfigParam,
    });

    return c.json(result.data);
  } catch (error: any) {
    const isNotFound = error.message.includes("tidak ditemukan");
    return c.json({ success: false, message: error.message }, isNotFound ? 404 : 500);
  }
});

// ==========================================
// 7. SAVE DRAFT KONFIGURASI ADUAN
// ==========================================
gbtAduanRouter.post("/gbt/aduan/draft", async (c) => {
  try {
    const body = await c.req.json();
    const result = await draftAduanBracket(body);
    return c.json({
      success: true,
      message: result.targetRound && result.targetRound !== "all"
        ? `Draft alokasi Babak ${result.targetRound.toUpperCase()} untuk "${result.categoryName}" berhasil disimpan! (Status: DRAFT)`
        : `Draft alokasi Aduan untuk "${result.categoryName}" berhasil disimpan! (Status: DRAFT)`,
      roundsConfig: result.roundsConfig,
    });
  } catch (error: any) {
    const isBadRequest = error.message.includes("dibutuhkan");
    const isNotFound = error.message.includes("tidak ditemukan");
    const status = isBadRequest ? 400 : isNotFound ? 404 : 500;
    return c.json({ success: false, message: error.message }, status);
  }
});

// ==========================================
// 8. RILIS RESMI (PUBLISH) BAGAN ADUAN
// ==========================================
gbtAduanRouter.post("/gbt/aduan/publish", async (c) => {
  try {
    const body = await c.req.json();
    const result = await publishAduanBracket(body);
    return c.json({
      success: true,
      message: result.targetRound && result.targetRound !== "all"
        ? `G-BT ${result.roundTitleMap[result.targetRound] || result.targetRound.toUpperCase()} untuk "${result.categoryName}" berhasil dirilis resmi!`
        : `G-BT Seluruh Babak Aduan untuk "${result.categoryName}" berhasil dirilis resmi!`,
      roundsConfig: result.roundsConfig,
    });
  } catch (error: any) {
    const isNotFound = error.message.includes("tidak ditemukan");
    return c.json({ success: false, message: error.message }, isNotFound ? 404 : 500);
  }
});

// ==========================================
// 9. KUNCI KEMBALI (LOCK) BAGAN ADUAN
// ==========================================
gbtAduanRouter.post("/gbt/aduan/lock", async (c) => {
  try {
    const body = await c.req.json();
    const result = await lockAduanBracket(body);
    return c.json({
      success: true,
      message: result.targetRound && result.targetRound !== "all"
        ? `G-BT ${result.targetRound.toUpperCase()} berhasil dikunci kembali (Status: DRAFT).`
        : `Bagan Aduan kategori "${result.categoryName}" berhasil dikunci kembali (Status: DRAFT).`,
      roundsConfig: result.roundsConfig,
    });
  } catch (error: any) {
    const isNotFound = error.message.includes("tidak ditemukan");
    return c.json({ success: false, message: error.message }, isNotFound ? 404 : 500);
  }
});

// ==========================================
// 10. PRESET TARGET PDF (42 BANTALAN)
// ==========================================
gbtAduanRouter.get("/gbt/preset/target-pdf", async (c) => {
  return c.json({ success: true, presets: TARGET_PDF_PRESETS });
});

// ==========================================
// 11. BERSIHKAN STATUS JUARA
// ==========================================
gbtAduanRouter.post("/gbt/aduan/clear-juara/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const result = await clearJuara(categoryId);
    return c.json(result);
  } catch (error: any) {
    console.error("Error in clear-juara:", error);
    const isNotFound = error.message?.includes("tidak ditemukan");
    return c.json({ success: false, message: error.message || "Internal Server Error" }, isNotFound ? 404 : 500);
  }
});

// ==========================================
// 12. RILIS SERTIFIKAT JUARA
// ==========================================
gbtAduanRouter.post("/gbt/aduan/release-juara/:categoryId", async (c) => {
  try {
    const categoryId = c.req.param("categoryId");
    const result = await releaseJuara(categoryId);
    return c.json(result);
  } catch (error: any) {
    console.error("Release juara error:", error);
    const isNotFound = error.message?.includes("tidak ditemukan");
    const isBadRequest = error.message?.includes("Belum ada") || error.message?.includes("Tidak ada");
    const status = isNotFound ? 404 : isBadRequest ? 400 : 500;
    return c.json({ success: false, message: error.message || "Internal Server Error" }, status);
  }
});
