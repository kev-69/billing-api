import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { isoDate, localDate } from "../domain/period.js";
import { enqueueAdmin, type OutboxWorker } from "../messaging/outbox.js";
import type { DailyJob } from "./daily.js";

/**
 * In-process scheduler. Every 30 s it drains the outbox; once a day after DAILY_RUN_HOUR it runs
 * the daily job. A row in job_runs (unique per day) makes sure the daily job runs once, even
 * across restarts; if the run fails, the row is removed so the next tick retries.
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private db: Db,
    private cfg: Config,
    private daily: DailyJob,
    private outbox: OutboxWorker,
    private log: FastifyBaseLogger,
  ) {}

  start(intervalMs = 30_000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    void this.tick();
  }

  stop() {
    clearInterval(this.timer);
  }

  async tick(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      await this.maybeRunDaily(now);
      while ((await this.outbox.processBatch()) > 0) {
        /* keep draining */
      }
    } catch (err) {
      this.log.error({ err }, "scheduler tick failed");
    } finally {
      this.running = false;
    }
  }

  private async maybeRunDaily(now: Date) {
    const today = localDate(this.cfg.TIMEZONE, now);
    if (today.hour < this.cfg.DAILY_RUN_HOUR) return;
    const date = isoDate(today);
    const claim = await this.db.query(
      `INSERT INTO job_runs (job, run_date) VALUES ('daily', $1) ON CONFLICT DO NOTHING`,
      [date],
    );
    if (!claim.rowCount) return;
    try {
      const summary = await this.daily.run(now);
      await this.db.query(`UPDATE job_runs SET finished_at = now() WHERE job = 'daily' AND run_date = $1`, [date]);
      this.log.info(summary, "daily job finished");
    } catch (err) {
      await this.db.query(`DELETE FROM job_runs WHERE job = 'daily' AND run_date = $1`, [date]);
      this.log.error({ err }, "daily job failed; will retry next tick");
      await enqueueAdmin(this.db, this.cfg, `jobfail:${date}`, "admin_alert", {
        title: "Daily billing job failed",
        text: `The daily billing job failed on ${date}: ${err instanceof Error ? err.message : String(err)}. It will keep retrying.`,
      }).catch(() => {});
    }
  }
}
