const GAS_URL = process.env.SCORE_VIEWER_GAS_URL || "";

export interface GasPayload {
  action: string;
  [key: string]: any;
}

export async function sendToGas(payload: GasPayload): Promise<{ success: boolean; data?: any; error?: string }> {
  if (!GAS_URL || GAS_URL === "disabled" || process.env.DISABLE_GAS === "true") {
    console.log(`🔇 [GAS-MOCK] Action "${payload.action}" disimulasikan lokal (tidak dikirim ke Google Spreadsheet)`);
    return { success: true, data: { status: "success", simulated: true } };
  }

  try {
    const response = await fetch(GAS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const text = await response.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return { success: false, error: `Respon GAS bukan JSON valid: ${text.slice(0, 100)}` };
    }

    if (json.status === "success" || json.success === true) {
      return { success: true, data: json };
    } else {
      return { success: false, error: json.message || "Error dari GAS" };
    }
  } catch (err: any) {
    return { success: false, error: err.message || "Gagal fetch ke GAS" };
  }
}
