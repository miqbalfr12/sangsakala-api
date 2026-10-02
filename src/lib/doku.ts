import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";

export interface DokuLineItem {
  name: string;
  price: number;
  quantity: number;
}

export interface CreateCheckoutSessionParams {
  invoiceNumber: string;
  amount: number;
  dueDateMinutes?: number;
  customer: {
    name: string;
    email?: string | null;
    phone?: string | null;
  };
  callbackUrlResult?: string;
  paymentMethodTypes?: string[];
  lineItems?: DokuLineItem[];
}

export interface DokuCheckoutResult {
  paymentUrl: string;
  tokenId: string;
  expiredDate: string;
  requestId: string;
}

export class DokuCheckoutService {
  private clientId: string;
  private secretKey: string;
  private baseUrl: string;
  private notificationPath = "/payments/doku-notify";

  constructor() {
    const isProd = process.env.DOKU_IS_PRODUCTION === "true";
    this.clientId =
      process.env.DOKU_CLIENT_ID ||
      (isProd ? "BRN-0265-1790220955487" : "BRN-0203-1790727462771");
    this.secretKey =
      process.env.DOKU_SECRET_KEY ||
      (isProd ? "SK-T7FwklE4L4MFx33Ox8lu" : "SK-vTCr9ImPrgNnfjbn8Ji8");
    this.baseUrl = isProd
      ? "https://api.doku.com"
      : "https://api-sandbox.doku.com";
  }

  /**
   * Menghasilkan signature HMAC-SHA256 sesuai standar DOKU Checkout
   */
  private generateSignature(
    requestId: string,
    timestamp: string,
    targetPath: string,
    rawBody?: string
  ): string {
    const components = [
      `Client-Id:${this.clientId}`,
      `Request-Id:${requestId}`,
      `Request-Timestamp:${timestamp}`,
      `Request-Target:${targetPath}`,
    ];

    if (rawBody !== undefined) {
      const digest = createHash("sha256").update(rawBody).digest("base64");
      components.push(`Digest:${digest}`);
    }

    const stringToSign = components.join("\n");
    const hmac = createHmac("sha256", this.secretKey)
      .update(stringToSign)
      .digest("base64");

    return `HMACSHA256=${hmac}`;
  }

  /**
   * Membuat Checkout Session ke DOKU (Hosted/Popup)
   */
  async createCheckoutSession(params: CreateCheckoutSessionParams): Promise<DokuCheckoutResult> {
    const targetPath = "/checkout/v1/payment";
    const requestId = randomUUID();
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

    const publicApiUrl = process.env.PUBLIC_API_URL || "https://api.sangsakala.com";
    const notificationUrl = `${publicApiUrl}${this.notificationPath}`;

    const cleanPhone = (params.customer.phone || "08123456789").replace(/[^0-9]/g, "");

    const payload: any = {
      order: {
        amount: Math.round(params.amount),
        invoice_number: params.invoiceNumber,
        currency: "IDR",
        callback_url_result: params.callbackUrlResult,
        auto_redirect: true,
        ...(Array.isArray(params.lineItems) && params.lineItems.length > 0 &&
        params.lineItems.reduce((acc, it) => acc + (Math.round(it.price) * (it.quantity || 1)), 0) === Math.round(params.amount)
          ? {
              line_items: params.lineItems.map((it) => ({
                name: String(it.name).slice(0, 50),
                price: Math.round(it.price),
                quantity: it.quantity || 1,
              })),
            }
          : {}),
      },
      payment: {
        payment_due_date: params.dueDateMinutes ?? 120, // 2 jam default
        ...(params.paymentMethodTypes && params.paymentMethodTypes.length > 0
          ? { payment_method_types: params.paymentMethodTypes }
          : {}),
      },
      customer: {
        name: params.customer.name.trim(),
        email: (params.customer.email || "").trim(),
        phone: cleanPhone,
      },
      additional_info: {
        override_notification_url: notificationUrl,
      },
    };

    const rawBody = JSON.stringify(payload);
    const signature = this.generateSignature(requestId, timestamp, targetPath, rawBody);

    const response = await fetch(`${this.baseUrl}${targetPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Client-Id": this.clientId,
        "Request-Id": requestId,
        "Request-Timestamp": timestamp,
        Signature: signature,
      },
      body: rawBody,
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`🚨 DOKU API Checkout Error (${response.status}):`, errorText);
      throw new Error(`DOKU Checkout Error (${response.status}): ${errorText}`);
    }

    const data = await response.json();
    const payment = data.response?.payment || data.payment || {};
    const paymentUrl = payment.url || data.response?.order?.url || data.payment_url || "";
    const tokenId = payment.token_id || data.token_id || "";
    let expiredDate = payment.expired_datetime || data.expired_datetime || "";
    if (!expiredDate && (payment.expired_date || data.expired_date)) {
      const s = String(payment.expired_date || data.expired_date);
      if (/^\d{14}$/.test(s)) {
        expiredDate = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+07:00`;
      } else {
        expiredDate = s;
      }
    }
    if (!expiredDate) {
      expiredDate = new Date(Date.now() + (params.dueDateMinutes ?? 120) * 60 * 1000).toISOString();
    }

    if (!paymentUrl) {
      console.error("🚨 DOKU Response did not contain payment URL:", data);
      throw new Error("Gagal memperoleh URL pembayaran dari DOKU.");
    }

    return {
      paymentUrl,
      tokenId,
      expiredDate,
      requestId,
    };
  }

  /**
   * Verifikasi signature webhook DOKU secara detail dengan return diagnostik
   */
  verifyWebhookSignatureDetail(
    signature: string,
    clientId: string,
    requestId: string,
    timestamp: string,
    rawBody: string,
    customTargetPath?: string
  ): {
    isValid: boolean;
    reason?: string;
    debug?: {
      targetPath: string;
      receivedSignature: string;
      expectedSignature: string;
      digest: string;
      stringToSign: string;
      clientId: string;
      requestId: string;
      timestamp: string;
      bodyLength: number;
    };
  } {
    const targetPath = customTargetPath || this.notificationPath;

    if (!signature || !clientId || !requestId || !timestamp) {
      return {
        isValid: false,
        reason: "Header wajib tidak lengkap (Signature, Client-Id, Request-Id, atau Request-Timestamp)",
      };
    }

    if (clientId !== this.clientId) {
      return {
        isValid: false,
        reason: `Client-Id mismatch (Diterima: ${clientId}, Diharapkan: ${this.clientId})`,
      };
    }

    const digest = createHash("sha256").update(rawBody).digest("base64");
    const components = [
      `Client-Id:${clientId}`,
      `Request-Id:${requestId}`,
      `Request-Timestamp:${timestamp}`,
      `Request-Target:${targetPath}`,
      `Digest:${digest}`,
    ];

    const stringToSign = components.join("\n");
    const expectedHmac = createHmac("sha256", this.secretKey)
      .update(stringToSign)
      .digest("base64");
    const expectedSignature = `HMACSHA256=${expectedHmac}`;

    const debug = {
      targetPath,
      receivedSignature: signature,
      expectedSignature,
      digest,
      stringToSign,
      clientId,
      requestId,
      timestamp,
      bodyLength: rawBody.length,
    };

    if (signature === expectedSignature) {
      return { isValid: true, debug };
    }

    // Coba alternatif jika path berakhiran slash atau tidak
    const altPath = targetPath.endsWith("/") ? targetPath.slice(0, -1) : `${targetPath}/`;
    const altComponents = [
      `Client-Id:${clientId}`,
      `Request-Id:${requestId}`,
      `Request-Timestamp:${timestamp}`,
      `Request-Target:${altPath}`,
      `Digest:${digest}`,
    ];
    const altExpectedHmac = createHmac("sha256", this.secretKey)
      .update(altComponents.join("\n"))
      .digest("base64");
    const altExpectedSignature = `HMACSHA256=${altExpectedHmac}`;

    if (signature === altExpectedSignature) {
      return { isValid: true, debug: { ...debug, targetPath: altPath, expectedSignature: altExpectedSignature } };
    }

    try {
      const sigBuf = Buffer.from(signature);
      const expBuf = Buffer.from(expectedSignature);
      if (sigBuf.length === expBuf.length && timingSafeEqual(sigBuf, expBuf)) {
        return { isValid: true, debug };
      }
    } catch (_) {}

    return {
      isValid: false,
      reason: "HMAC-SHA256 Signature Mismatch",
      debug,
    };
  }

  /**
   * Verifikasi signature webhook DOKU secara timing-safe dengan boolean return
   */
  verifyWebhookSignature(
    signature: string,
    clientId: string,
    requestId: string,
    timestamp: string,
    rawBody: string,
    customTargetPath?: string
  ): boolean {
    return this.verifyWebhookSignatureDetail(signature, clientId, requestId, timestamp, rawBody, customTargetPath).isValid;
  }

  /**
   * Cek status order via Check Status API DOKU (reconciliation fallback)
   */
  async checkOrderStatus(invoiceNumber: string) {
    const targetPath = `/orders/v1/status/${invoiceNumber}`;
    const requestId = randomUUID();
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const signature = this.generateSignature(requestId, timestamp, targetPath);

    const response = await fetch(`${this.baseUrl}${targetPath}`, {
      method: "GET",
      headers: {
        "Client-Id": this.clientId,
        "Request-Id": requestId,
        "Request-Timestamp": timestamp,
        Signature: signature,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`DOKU Status Check Error (${response.status}): ${errorText}`);
    }

    return await response.json();
  }
}

export const dokuService = new DokuCheckoutService();
