import type { FastifyPluginAsync } from "fastify";
import { isValidSignature } from "../../paystack/client.js";
import type { Deps } from "../server.js";

export const webhookRoutes =
  ({ db, cfg, payments }: Deps): FastifyPluginAsync =>
  async (app) => {
    app.post("/paystack", async (req, reply) => {
      const signature = req.headers["x-paystack-signature"];
      if (!req.rawBody || !isValidSignature(cfg.PAYSTACK_SECRET_KEY, req.rawBody, typeof signature === "string" ? signature : undefined)) {
        req.log.warn("rejected Paystack webhook with invalid signature");
        return reply.code(401).send({ error: "invalid signature" });
      }

      const body = req.body as { event?: string; data?: { reference?: string } };
      const reference = body.data?.reference ?? null;
      const logged = await db.query<{ id: string }>(
        `INSERT INTO webhook_events (provider, event, reference, payload) VALUES ('paystack', $1, $2, $3) RETURNING id`,
        [body.event ?? null, reference, body],
      );
      const eventId = logged.rows[0]!.id;

      if (body.event !== "charge.success" || !reference) {
        await db.query(`UPDATE webhook_events SET processed_at = now(), result = 'ignored' WHERE id = $1`, [eventId]);
        return { ok: true };
      }

      // We never trust the webhook body for amounts: confirm() re-verifies with Paystack's API.
      // On error we return 500 so Paystack retries; confirm() is idempotent so retries are safe.
      const result = await payments.confirm(reference);
      await db.query(`UPDATE webhook_events SET processed_at = now(), result = $2 WHERE id = $1`, [eventId, result]);
      req.log.info({ reference, result }, "paystack webhook processed");
      return { ok: true, result };
    });
  };
