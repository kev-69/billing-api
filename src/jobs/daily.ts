import type { Config } from "../config.js";
import { withTx, type Db, type Queryable } from "../db.js";
import { payUrl, type Client } from "../clients.js";
import { loadAccountState } from "../account.js";
import { dueReminderStep, formatCedis } from "../domain/billing.js";
import { currentBillingPeriod, daysSince, localDate, periodLabel, periodsLabel, type Period } from "../domain/period.js";
import { enqueueAdmin, enqueueForClient } from "../messaging/outbox.js";

export interface DailySummary {
  period: Period;
  invoicesCreated: number;
  remindersQueued: number;
  overdueAlerts: number;
}

/**
 * Everything that happens once a day. Every step is idempotent, so running it twice
 * (restart, manual trigger) never double-bills or double-messages.
 */
export class DailyJob {
  constructor(private db: Db, private cfg: Config) {}

  async run(now = new Date()): Promise<DailySummary> {
    const period = currentBillingPeriod(localDate(this.cfg.TIMEZONE, now), this.cfg.BILLING_DAY);
    return {
      period,
      invoicesCreated: await this.generateInvoices(period, now),
      remindersQueued: await this.queueReminders(now),
      overdueAlerts: await this.alertOverdue(),
    };
  }

  /**
   * Creates this period's invoice for every active client and queues the bill.
   * Clients who prepaid already have a paid row for the period, so the insert is a no-op and no bill goes out.
   * Missed runs catch up: until the next billing day, the "current" period is still last month's.
   */
  async generateInvoices(period: Period, now: Date): Promise<number> {
    const { rows: clients } = await this.db.query<Pick<Client, "id">>(
      `SELECT id FROM clients WHERE active AND billing_start_period <= $1 ORDER BY created_at`,
      [period],
    );
    let created = 0;
    for (const { id } of clients) {
      const inserted = await withTx(this.db, async (q) => {
        // Lock the client so this cannot interleave with a payment being applied.
        const client = (await q.query<Client>(`SELECT * FROM clients WHERE id = $1 FOR UPDATE`, [id])).rows[0]!;
        const res = await q.query<{ id: string }>(
          `INSERT INTO invoices (client_id, period, amount_pesewas, status, issued_at)
           VALUES ($1, $2, $3, 'unpaid', $4)
           ON CONFLICT (client_id, period) DO NOTHING RETURNING id`,
          [client.id, period, client.monthly_amount_pesewas, now],
        );
        const invoiceId = res.rows[0]?.id;
        if (!invoiceId) return false;
        await enqueueForClient(q, this.cfg, client, `bill:${invoiceId}`, "bill", await this.billVars(q, client, period));
        return true;
      });
      if (inserted) created++;
    }
    return created;
  }

  private async billVars(q: Queryable, client: Client, period: Period) {
    const state = await loadAccountState(q, client, period);
    const current = state.unpaid.find((u) => u.period === period)!;
    const older = state.unpaid.filter((u) => u.period < period);
    const olderTotal = older.reduce((s, u) => s + u.amountPesewas, 0);
    const arrears = older.length
      ? ` You also have GHS ${formatCedis(olderTotal)} outstanding from ${periodsLabel(older.map((u) => u.period))}, ` +
        `so the total due is GHS ${formatCedis(olderTotal + current.amountPesewas)}.`
      : "";
    return {
      business: this.cfg.BUSINESS_NAME,
      name: client.name,
      period: periodLabel(period),
      amount: formatCedis(current.amountPesewas),
      arrears,
      pay_url: payUrl(this.cfg.PUBLIC_BASE_URL, client),
      max_prepaid: String(this.cfg.MAX_PREPAID_MONTHS),
    };
  }

  /** One reminder per client, based on their most recent unpaid bill and the REMINDER_DAYS schedule. */
  async queueReminders(now: Date): Promise<number> {
    const { rows } = await this.db.query<{
      invoice_id: string;
      issued_at: Date;
      client_id: string;
      unpaid_count: string;
      outstanding: string;
      unpaid_periods: string[];
    }>(
      `SELECT DISTINCT ON (i.client_id)
              i.id AS invoice_id, i.issued_at, i.client_id,
              count(*) OVER w AS unpaid_count,
              sum(i.amount_pesewas) OVER w AS outstanding,
              array_agg(i.period) OVER w AS unpaid_periods
         FROM invoices i JOIN clients c ON c.id = i.client_id
        WHERE i.status = 'unpaid' AND i.issued_at IS NOT NULL AND c.active
       WINDOW w AS (PARTITION BY i.client_id ORDER BY i.period ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
        ORDER BY i.client_id, i.period DESC`,
    );
    let queued = 0;
    for (const r of rows) {
      const step = dueReminderStep(daysSince(r.issued_at, now), this.cfg.REMINDER_DAYS);
      if (step === null) continue;
      const client = (await this.db.query<Client>(`SELECT * FROM clients WHERE id = $1`, [r.client_id])).rows[0]!;
      const periods = [...r.unpaid_periods].sort();
      const ok = await enqueueForClient(this.db, this.cfg, client, `reminder:${r.invoice_id}:${step}`, "reminder", {
        business: this.cfg.BUSINESS_NAME,
        name: client.name,
        outstanding: formatCedis(Number(r.outstanding)),
        unpaid_months: r.unpaid_count,
        unpaid_periods: periods.map(periodLabel).join(", "),
        pay_url: payUrl(this.cfg.PUBLIC_BASE_URL, client),
      });
      if (ok) queued++;
    }
    return queued;
  }

  /** Clients past MAX_UNPAID_MONTHS consecutive unpaid months: alert the admin once per new unpaid month. */
  async alertOverdue(): Promise<number> {
    const { rows } = await this.db.query<{
      id: string; code: string; name: string; unpaid: string; outstanding: string; periods: string[]; latest: string;
    }>(
      `SELECT c.id, c.code, c.name, count(*) AS unpaid, sum(i.amount_pesewas) AS outstanding,
              array_agg(i.period ORDER BY i.period) AS periods, max(i.period) AS latest
         FROM clients c JOIN invoices i ON i.client_id = c.id AND i.status = 'unpaid'
        WHERE c.active
        GROUP BY c.id
       HAVING count(*) > $1`,
      [this.cfg.MAX_UNPAID_MONTHS],
    );
    let alerts = 0;
    for (const r of rows) {
      const ok = await enqueueAdmin(this.db, this.cfg, `overdue:${r.id}:${r.latest}`, "admin_overdue", {
        name: r.name,
        code: r.code,
        unpaid_months: r.unpaid,
        unpaid_periods: r.periods.map(periodLabel).join(", "),
        outstanding: formatCedis(Number(r.outstanding)),
      });
      if (ok) alerts++;
    }
    return alerts;
  }
}
