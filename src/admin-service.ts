/** Admin operations shared by the JSON API (/admin) and the web dashboard (/dashboard). */
import { z } from "zod";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { newPayToken, type Client } from "./clients.js";
import { normalizePhone } from "./domain/billing.js";
import { isPeriod } from "./domain/period.js";

const channel = z.enum(["whatsapp", "sms", "email"]);
const ghs = z.coerce.number().positive().transform((v) => Math.round(v * 100));
const period = z.string().refine(isPeriod, "must be YYYY-MM");
const phone = z.string().transform((v, ctx) => {
  try {
    return normalizePhone(v);
  } catch (e) {
    ctx.addIssue({ code: "custom", message: (e as Error).message });
    return z.NEVER;
  }
});

export const createClientSchema = z.object({
  code: z.string().regex(/^[a-z0-9][a-z0-9-]{1,30}$/, "code: lowercase letters, digits and dashes (2-31 chars)"),
  name: z.string().trim().min(1),
  email: z.string().trim().email().nullish(),
  phone: phone.nullish(),
  channels: z.array(channel).nonempty().default(["sms", "email"]),
  monthly_amount_ghs: ghs,
  billing_start_period: period,
  message_templates: z.record(z.string(), z.string()).default({}),
  notes: z.string().nullish(),
});
export const updateClientSchema = createClientSchema
  .omit({ code: true })
  .partial()
  .extend({ active: z.boolean().optional() });

export type CreateClientInput = z.input<typeof createClientSchema>;
export type UpdateClientInput = z.input<typeof updateClientSchema>;

export class NotFound extends Error {}

export class AdminService {
  constructor(private db: Db, private cfg: Config) {}

  async createClient(input: unknown): Promise<Client> {
    const b = createClientSchema.parse(input);
    const { rows } = await this.db.query<Client>(
      `INSERT INTO clients (code, name, email, phone, channels, monthly_amount_pesewas, billing_start_period,
                            pay_token, message_templates, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [b.code, b.name, b.email ?? null, b.phone ?? null, b.channels, b.monthly_amount_ghs,
       b.billing_start_period, newPayToken(), b.message_templates, b.notes ?? null],
    );
    return rows[0]!;
  }

  async updateClient(id: string, input: unknown): Promise<Client> {
    const b = updateClientSchema.parse(input);
    const columns: Record<string, unknown> = {
      name: b.name, email: b.email, phone: b.phone, channels: b.channels,
      monthly_amount_pesewas: b.monthly_amount_ghs, billing_start_period: b.billing_start_period,
      message_templates: b.message_templates, notes: b.notes, active: b.active,
    };
    const set = Object.entries(columns).filter(([, v]) => v !== undefined);
    if (!set.length) throw Object.assign(new Error("nothing to update"), { statusCode: 400 });
    const { rows } = await this.db.query<Client>(
      `UPDATE clients SET ${set.map(([k], i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING *`,
      [id, ...set.map(([, v]) => v)],
    );
    if (!rows[0]) throw new NotFound("client not found");
    return rows[0];
  }

  async rotatePayLink(id: string): Promise<Client> {
    const { rows } = await this.db.query<Client>(`UPDATE clients SET pay_token = $2 WHERE id = $1 RETURNING *`, [id, newPayToken()]);
    if (!rows[0]) throw new NotFound("client not found");
    return rows[0];
  }

  /** Record a payment received outside Paystack (cash, bank transfer). */
  async markInvoicePaid(id: string, note?: string) {
    const { rows } = await this.db.query(
      `UPDATE invoices SET status = 'paid', paid_at = now(), payment_reference = $2
        WHERE id = $1 AND status = 'unpaid' RETURNING *`,
      [id, `manual${note ? `: ${note.slice(0, 200)}` : ""}`],
    );
    if (!rows[0]) throw new NotFound("no unpaid invoice with that id");
    return rows[0];
  }

  /** Cancel an invoice (e.g. you agreed to waive a month). */
  async voidInvoice(id: string) {
    const { rows } = await this.db.query(
      `UPDATE invoices SET status = 'void' WHERE id = $1 AND status = 'unpaid' RETURNING *`,
      [id],
    );
    if (!rows[0]) throw new NotFound("no unpaid invoice with that id");
    return rows[0];
  }

  /** Send a dead message again (after fixing a number or a provider setting). */
  async retryMessage(id: string) {
    const { rows } = await this.db.query(
      `UPDATE messages SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
        WHERE id = $1 AND status = 'dead' RETURNING *`,
      [id],
    );
    if (!rows[0]) throw new NotFound("no failed message with that id");
    return rows[0];
  }
}
