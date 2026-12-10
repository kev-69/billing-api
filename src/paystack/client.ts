import { createHmac, timingSafeEqual } from "node:crypto";

export interface PaystackTransaction {
  id: number;
  status: "success" | "failed" | "abandoned" | "ongoing" | "pending" | "reversed" | string;
  reference: string;
  /** What the customer was charged, in pesewas. Includes Paystack's fee when fees are passed to the customer. */
  amount: number;
  /** The amount we asked for, before any fee passed to the customer. Paystack omits it on some older transactions. */
  requested_amount?: number;
  currency: string;
}

export interface PaystackApi {
  initialize(input: {
    email: string;
    amountPesewas: number;
    reference: string;
    callbackUrl: string;
    metadata: Record<string, unknown>;
  }): Promise<{ authorizationUrl: string }>;
  verify(reference: string): Promise<PaystackTransaction | null>;
}

export class PaystackClient implements PaystackApi {
  constructor(private secretKey: string, private baseUrl = "https://api.paystack.co") {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.secretKey}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, json: (await res.json()) as T };
  }

  async initialize(input: Parameters<PaystackApi["initialize"]>[0]) {
    const { status, json } = await this.call<{ status: boolean; message: string; data?: { authorization_url: string } }>(
      "POST",
      "/transaction/initialize",
      {
        email: input.email,
        amount: input.amountPesewas,
        currency: "GHS",
        reference: input.reference,
        callback_url: input.callbackUrl,
        metadata: input.metadata,
      },
    );
    if (!json.status || !json.data) throw new Error(`Paystack initialize failed (${status}): ${json.message}`);
    return { authorizationUrl: json.data.authorization_url };
  }

  async verify(reference: string) {
    const { status, json } = await this.call<{ status: boolean; message: string; data?: PaystackTransaction }>(
      "GET",
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );
    if (status === 404 || status === 400) return null;
    if (!json.status || !json.data) throw new Error(`Paystack verify failed (${status}): ${json.message}`);
    return json.data;
  }
}

/** Paystack signs webhooks with HMAC-SHA512 of the raw body using your secret key. */
export function isValidSignature(secretKey: string, rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac("sha512", secretKey).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
