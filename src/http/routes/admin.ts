import { timingSafeEqual, createHash } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { getClient, payUrl, type Client } from "../../clients.js";
import { NotFound } from "../../admin-service.js";
import type { Deps } from "../server.js";

export function sameSecret(a: string, b: string) {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** JSON API for scripts and curl. The web dashboard at /dashboard does the same things in a browser. */
export const adminRoutes =
  ({ db, cfg, daily, admin, payments }: Deps): FastifyPluginAsync =>
  async (app) => {
    app.addHook("onRequest", async (req, reply) => {
      const header = req.headers.authorization ?? "";
      const token = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (!token || !sameSecret(token, cfg.ADMIN_TOKEN)) return reply.code(401).send({ error: "unauthorized" });
    });

    app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
      if (err instanceof z.ZodError) return reply.code(400).send({ error: "validation", issues: err.issues });
      if (err instanceof NotFound) return reply.code(404).send({ error: err.message });
      const pgCode = (err as { code?: string }).code;
      if (pgCode === "23505") return reply.code(409).send({ error: "already exists" });
      if (pgCode === "23514") return reply.code(400).send({ error: "constraint violated", detail: err.message });
      req.log.error({ err }, "admin route error");
      return reply.code(err.statusCode ?? 500).send({ error: err.message });
    });

    const withUrl = (c: Client) => ({ ...c, pay_url: payUrl(cfg.PUBLIC_BASE_URL, c) });

    app.get("/clients", async () => {
      const { rows } = await db.query<Client & { unpaid_months: string; outstanding_pesewas: string | null }>(
        `SELECT c.*, count(i.id) AS unpaid_months, sum(i.amount_pesewas) AS outstanding_pesewas
           FROM clients c LEFT JOIN invoices i ON i.client_id = c.id AND i.status = 'unpaid'
          GROUP BY c.id ORDER BY c.created_at`,
      );
      return rows.map(withUrl);
    });

    app.post("/clients", async (req, reply) => reply.code(201).send(withUrl(await admin.createClient(req.body))));

    app.get<{ Params: { id: string } }>("/clients/:id", async (req, reply) => {
      const client = await getClient(db, req.params.id);
      if (!client) return reply.code(404).send({ error: "not found" });
      const [invoices, payments, messages] = await Promise.all([
        db.query(`SELECT * FROM invoices WHERE client_id = $1 ORDER BY period DESC`, [client.id]),
        db.query(`SELECT * FROM payment_intents WHERE client_id = $1 AND status <> 'pending' ORDER BY created_at DESC`, [client.id]),
        db.query(`SELECT id, kind, channel, status, attempts, last_error, sent_at, created_at FROM messages
                   WHERE client_id = $1 ORDER BY id DESC LIMIT 50`, [client.id]),
      ]);
      return { ...withUrl(client), invoices: invoices.rows, payments: payments.rows, messages: messages.rows };
    });

    app.patch<{ Params: { id: string } }>("/clients/:id", async (req) => withUrl(await admin.updateClient(req.params.id, req.body)));
    app.post<{ Params: { id: string } }>("/clients/:id/rotate-pay-link", async (req) => withUrl(await admin.rotatePayLink(req.params.id)));

    app.get("/unpaid", async () => {
      const { rows } = await db.query(
        `SELECT c.id, c.code, c.name, count(*)::int AS unpaid_months, sum(i.amount_pesewas)::int AS outstanding_pesewas,
                array_agg(i.period ORDER BY i.period) AS periods,
                count(*) > $1 AS over_limit
           FROM invoices i JOIN clients c ON c.id = i.client_id
          WHERE i.status = 'unpaid'
          GROUP BY c.id ORDER BY count(*) DESC, c.name`,
        [cfg.MAX_UNPAID_MONTHS],
      );
      return rows;
    });

    app.post<{ Params: { id: string }; Body: { note?: string } }>("/invoices/:id/mark-paid", async (req) =>
      admin.markInvoicePaid(req.params.id, z.object({ note: z.string().max(200).optional() }).parse(req.body ?? {}).note),
    );
    app.post<{ Params: { id: string } }>("/invoices/:id/void", async (req) => admin.voidInvoice(req.params.id));

    app.get<{ Querystring: { status?: string } }>("/messages", async (req) => {
      const { rows } = await db.query(
        `SELECT * FROM messages WHERE ($1::text IS NULL OR status = $1) ORDER BY id DESC LIMIT 200`,
        [req.query.status ?? null],
      );
      return rows;
    });
    app.post<{ Params: { id: string } }>("/messages/:id/retry", async (req) => admin.retryMessage(req.params.id));

    /** Re-verify a payment with Paystack, including one flagged as an amount mismatch, and apply it if it checks out. */
    app.post<{ Params: { reference: string } }>("/payments/:reference/recheck", async (req) => ({
      result: await payments.confirm(req.params.reference, { recheck: true }),
    }));

    /** Run the daily job now. Idempotent: safe to call repeatedly. */
    app.post("/jobs/daily", async () => daily.run());
  };
