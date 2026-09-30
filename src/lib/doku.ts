import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";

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
    this.clientId = process.env.DOKU_CLIENT_ID || "BRN-0203-1790727462771";
    this.secretKey = process.env.DOKU_SECRET_KEY || "SK-vTCr9ImPrgNnfjbn8Ji8";
    this.baseUrl =
      process.env.DOKU_IS_PRODUCTION === "true"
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

    const payload = {
      order: {
        amount: Math.round(params.amount),
        invoice_number: params.invoiceNumber,
        currency: "IDR",
        callback_url_result: params.callbackUrlResult,
        auto_redirect: true,
      },
      payment: {
        payment_due_date: params.dueDateMinutes ?? 120, // 2 jam default
        payment_method_types: params.paymentMethodTypes || [
          "QRIS",
          "VIRTUAL_ACCOUNT_BCA",
          "VIRTUAL_ACCOUNT_BANK_MANDIRI",
          "VIRTUAL_ACCOUNT_BRI",
          "VIRTUAL_ACCOUNT_BNI",
        ],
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
    return {
      paymentUrl: data.payment.url,
      tokenId: data.payment.token_id,
      expiredDate: data.payment.expired_date,
      requestId,
    };
  }

  /**
   * Verifikasi signature webhook DOKU secara timing-safe
   */
  verifyWebhookSignature(
    signature: string,
    clientId: string,
    requestId: string,
    timestamp: string,
    rawBody: string
  ): boolean {
    if (!signature || !clientId || !requestId || !timestamp) {
      return false;
    }

    if (clientId !== this.clientId) {
      console.warn("⚠️ Webhook client-id mismatch:", { received: clientId, expected: this.clientId });
      return false;
    }

    const digest = createHash("sha256").update(rawBody).digest("base64");
    const components = [
      `Client-Id:${clientId}`,
      `Request-Id:${requestId}`,
      `Request-Timestamp:${timestamp}`,
      `Request-Target:${this.notificationPath}`,
      `Digest:${digest}`,
    ];

    const stringToSign = components.join("\n");
    const expectedHmac = createHmac("sha256", this.secretKey)
      .update(stringToSign)
      .digest("base64");
    const expectedSignature = `HMACSHA256=${expectedHmac}`;

    try {
      return timingSafeEqual(
        Buffer.from(signature),
        Buffer.from(expectedSignature)
      );
    } catch {
      return false;
    }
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
