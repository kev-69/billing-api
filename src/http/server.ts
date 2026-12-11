import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import type { DailyJob } from "../jobs/daily.js";
import type { Payments } from "../payments.js";
import type { AdminService } from "../admin-service.js";
import { adminRoutes } from "./routes/admin.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { payRoutes } from "./routes/pay.js";
import { webhookRoutes } from "./routes/webhooks.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface Deps {
  db: Db;
  cfg: Config;
  payments: Payments;
  daily: DailyJob;
  admin: AdminService;
}

export function buildServer(deps: Deps, opts: { logger?: boolean | object } = {}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? true,
    // Trust exactly one proxy hop (Traefik), so req.ip is the last X-Forwarded-For entry, which Traefik wrote.
    // Earlier entries are whatever the client sent. See clientIp() for the Cloudflare hop in front of Traefik.
    trustProxy: (_addr, hop) => hop === 0,
    bodyLimit: 1_000_000,
  });

  // Keep the raw bytes of JSON bodies: Paystack's webhook signature is computed over them.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    req.rawBody = body as Buffer;
    if ((body as Buffer).length === 0) return done(null, {});
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch {
      const err = new Error("Invalid JSON body") as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });
  // HTML form posts (pay page, dashboard). Repeated keys (checkboxes) become arrays.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of new URLSearchParams(body as string)) {
      const prev = out[k];
      out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
    }
    done(null, out);
  });

  app.get("/health", async () => {
    await deps.db.query("SELECT 1");
    return { ok: true };
  });

  app.get("/", async (_req, reply) => reply.redirect("/dashboard", 302));

  app.register(adminRoutes(deps), { prefix: "/admin" });
  app.register(dashboardRoutes(deps), { prefix: "/dashboard" });
  app.register(payRoutes(deps), { prefix: "/pay" });
  app.register(webhookRoutes(deps), { prefix: "/webhooks" });

  return app;
}
