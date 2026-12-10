import { loadConfig } from "./config.js";
import { createPool } from "./db.js";
import { migrate } from "./migrate.js";
import { buildServer } from "./http/server.js";
import { DailyJob } from "./jobs/daily.js";
import { Scheduler } from "./jobs/scheduler.js";
import { OutboxWorker } from "./messaging/outbox.js";
import { createProviders } from "./messaging/providers.js";
import { Payments } from "./payments.js";
import { AdminService } from "./admin-service.js";
import { PaystackClient } from "./paystack/client.js";

const cfg = loadConfig();
const db = createPool(cfg.DATABASE_URL);
await migrate(db);

const payments = new Payments(db, cfg, new PaystackClient(cfg.PAYSTACK_SECRET_KEY));
const daily = new DailyJob(db, cfg);
const admin = new AdminService(db, cfg);
const app = buildServer({ db, cfg, payments, daily, admin });
const outbox = new OutboxWorker(db, cfg, createProviders(cfg, (m) => app.log.info(m)), app.log);
const scheduler = new Scheduler(db, cfg, daily, outbox, app.log);

await app.listen({ host: "0.0.0.0", port: cfg.PORT });
if (cfg.SCHEDULER_ENABLED) scheduler.start();
if (cfg.MESSAGING_DRY_RUN) app.log.warn("MESSAGING_DRY_RUN is on: messages are logged, not sent");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    app.log.info({ signal }, "shutting down");
    scheduler.stop();
    await app.close();
    await db.end();
    process.exit(0);
  });
}
