export async function sendWhatsAppMessage(nomor: string, pesan: string): Promise<boolean> {
  const wabotUrl = process.env.WABOT_URL || "https://wabot.sangsakala.com/webhook-kirim";
  const wabotApiKey = process.env.WABOT_API_KEY || "SANGSAKALA_RAHASIA_123";

  // Normalisasi nomor: jika ID grup (@g.us), pertahankan. Jika nomor HP, pastikan hanya angka, jika awal 0 ubah ke 62
  let cleanNumber = (nomor || "").trim();
  if (cleanNumber.endsWith("@g.us")) {
    // ID Group WhatsApp, jangan hilangkan @g.us
  } else {
    cleanNumber = cleanNumber.replace(/[^0-9]/g, "");
    if (cleanNumber.startsWith("0")) {
      cleanNumber = "62" + cleanNumber.slice(1);
    }
  }

  if (wabotUrl === "disabled" || process.env.DISABLE_WABOT === "true") {
    console.log(`🔇 [WABOT-MOCK] Pesan ke ${cleanNumber} disimulasikan (Lokal terisolasi): "${pesan.slice(0, 60)}..."`);
    return true;
  }

  if (!cleanNumber || (cleanNumber.length < 9 && !cleanNumber.endsWith("@g.us"))) {
    console.warn(`⚠️ [WABOT] Nomor WhatsApp tidak valid: "${nomor}"`);
    return false;
  }

  try {
    const res = await fetch(wabotUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": wabotApiKey,
      },
      body: JSON.stringify({
        nomor: cleanNumber,
        pesan,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      console.warn(`⚠️ [WABOT] Gagal kirim pesan ke ${cleanNumber}: HTTP ${res.status} - ${errText}`);
      return false;
    }

    console.log(`✅ [WABOT] Notifikasi WhatsApp berhasil terkirim ke ${cleanNumber}`);
    return true;
  } catch (err: any) {
    console.error(`❌ [WABOT] Error koneksi ke wabot:`, err.message);
    return false;
  }
}