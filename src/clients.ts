import { randomBytes } from "node:crypto";
import type { Queryable } from "./db.js";
import type { Channel } from "./messaging/providers.js";

export interface Client {
  id: string;
  code: string;
  name: string;
  email: string | null;
  phone: string | null;
  channels: Channel[];
  monthly_amount_pesewas: number;
  billing_start_period: string;
  active: boolean;
  pay_token: string;
  message_templates: Record<string, string>;
  notes: string | null;
  created_at: Date;
}

export function newPayToken(): string {
  return randomBytes(24).toString("base64url");
}

export function recipientFor(client: Pick<Client, "email" | "phone">, channel: Channel): string | null {
  if (channel === "email") return client.email;
  if (channel === "sms" || channel === "whatsapp") return client.phone;
  return null;
}

export async function getClient(q: Queryable, id: string): Promise<Client | null> {
  const { rows } = await q.query<Client>("SELECT * FROM clients WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function getClientByToken(q: Queryable, token: string): Promise<Client | null> {
  const { rows } = await q.query<Client>("SELECT * FROM clients WHERE pay_token = $1", [token]);
  return rows[0] ?? null;
}

export function payUrl(baseUrl: string, client: Pick<Client, "pay_token">): string {
  return `${baseUrl}/pay/${client.pay_token}`;
}
