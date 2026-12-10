import type { Config } from "../../config.js";
import type { Queryable } from "../../db.js";
import type { Client } from "../../clients.js";
import { addMonths, currentBillingPeriod, localDate, toPeriod, type Period } from "../../domain/period.js";

/** Every payment, from Paystack or recorded by hand, as one list. */
const PAYMENTS_SQL = `
  SELECT pi.reference, pi.client_id, pi.amount_pesewas, pi.paid_at, 'Paystack' AS method,
         pi.paid_periods AS periods, pi.status
    FROM payment_intents pi WHERE pi.status IN ('paid', 'mismatch')
  UNION ALL
  SELECT i.payment_reference, i.client_id, i.amount_pesewas, i.paid_at, 'Manual', ARRAY[i.period::text], 'paid'
    FROM invoices i WHERE i.status = 'paid' AND i.payment_reference LIKE 'manual%'`;

export interface NextRun {
  date: string; // YYYY-MM-DD
  period: Period;
  toBill: number;
  prepaid: number;
  amountPesewas: number;
}

export function nextBillingDate(cfg: Config, now = new Date()): { date: string; period: Period } {
  const t = localDate(cfg.TIMEZONE, now);
  const thisMonth = toPeriod(t.year, t.month);
  const beforeRun = t.day < cfg.BILLING_DAY || (t.day === cfg.BILLING_DAY && t.hour < cfg.DAILY_RUN_HOUR);
  const period = beforeRun ? thisMonth : addMonths(thisMonth, 1);
  return { period, date: `${period}-${String(cfg.BILLING_DAY).padStart(2, "0")}` };
}

export async function overview(q: Queryable, cfg: Config, now = new Date()) {
  const current = currentBillingPeriod(localDate(cfg.TIMEZONE, now), cfg.BILLING_DAY);
  const next = nextBillingDate(cfg, now);
  const t = localDate(cfg.TIMEZONE, now);
  const thisMonth = toPeriod(t.year, t.month);
  const months = Array.from({ length: 6 }, (_, i) => addMonths(thisMonth, i - 5));

  const [totals, collected, nextRun, attention, recent, msgHealth, failed, lastRun] = await Promise.all([
    q.query<{ active: string; paused: string; mrr: string; outstanding: string; owing: string; over_limit: string }>(
      `SELECT count(*) FILTER (WHERE c.active) AS active,
              count(*) FILTER (WHERE NOT c.active) AS paused,
              coalesce(sum(c.monthly_amount_pesewas) FILTER (WHERE c.active), 0) AS mrr,
              coalesce(sum(u.amount), 0) AS outstanding,
              count(u.client_id) AS owing,
              count(u.client_id) FILTER (WHERE u.months > $1) AS over_limit
         FROM clients c
         LEFT JOIN (SELECT client_id, sum(amount_pesewas) AS amount, count(*) AS months
                      FROM invoices WHERE status = 'unpaid' GROUP BY client_id) u ON u.client_id = c.id`,
      [cfg.MAX_UNPAID_MONTHS],
    ),
    q.query<{ month: string; amount: string }>(
      `SELECT to_char(paid_at AT TIME ZONE $1, 'YYYY-MM') AS month, sum(amount_pesewas) AS amount
         FROM (${PAYMENTS_SQL}) p WHERE status = 'paid' AND paid_at >= $2::date
        GROUP BY 1`,
      [cfg.TIMEZONE, `${months[0]}-01`],
    ),
    q.query<{ to_bill: string; prepaid: string; amount: string }>(
      `SELECT count(*) FILTER (WHERE i.id IS NULL) AS to_bill,
              count(*) FILTER (WHERE i.status = 'paid') AS prepaid,
              coalesce(sum(c.monthly_amount_pesewas) FILTER (WHERE i.id IS NULL), 0) AS amount
         FROM clients c LEFT JOIN invoices i ON i.client_id = c.id AND i.period = $1
        WHERE c.active AND c.billing_start_period <= $1`,
      [next.period],
    ),
    q.query<{ id: string; name: string; code: string; months: number; outstanding: number; periods: string[]; last_reminder: Date | null }>(
      `SELECT c.id, c.name, c.code, count(*)::int AS months, sum(i.amount_pesewas)::int AS outstanding,
              array_agg(i.period ORDER BY i.period) AS periods,
              (SELECT max(m.created_at) FROM messages m WHERE m.client_id = c.id AND m.kind = 'reminder') AS last_reminder
         FROM invoices i JOIN clients c ON c.id = i.client_id
        WHERE i.status = 'unpaid' AND c.active
        GROUP BY c.id ORDER BY count(*) DESC, sum(i.amount_pesewas) DESC`,
    ),
    q.query<{ reference: string; client_id: string; name: string; amount_pesewas: number; paid_at: Date; method: string; periods: string[]; status: string }>(
      `SELECT p.*, c.name FROM (${PAYMENTS_SQL}) p JOIN clients c ON c.id = p.client_id
        ORDER BY p.paid_at DESC NULLS LAST LIMIT 6`,
    ),
    q.query<{ status: string; n: string }>(
      `SELECT status, count(*) AS n FROM messages WHERE created_at > now() - interval '30 days' GROUP BY status`,
    ),
    q.query<{ id: string; kind: string; channel: string; recipient: string; last_error: string | null; created_at: Date; name: string | null }>(
      `SELECT m.id, m.kind, m.channel, m.recipient, m.last_error, m.created_at, c.name
         FROM messages m LEFT JOIN clients c ON c.id = m.client_id
        WHERE m.status = 'dead' ORDER BY m.id DESC LIMIT 5`,
    ),
    q.query<{ run_date: Date; finished_at: Date | null }>(
      `SELECT run_date, finished_at FROM job_runs WHERE job = 'daily' ORDER BY run_date DESC LIMIT 1`,
    ),
  ]);

  const byMonth = new Map(collected.rows.map((r) => [r.month, Number(r.amount)]));
  const tot = totals.rows[0]!;
  const nr = nextRun.rows[0]!;
  return {
    current,
    thisMonth,
    activeClients: Number(tot.active),
    pausedClients: Number(tot.paused),
    mrrPesewas: Number(tot.mrr),
    outstandingPesewas: Number(tot.outstanding),
    owingClients: Number(tot.owing),
    overLimitClients: Number(tot.over_limit),
    collectedThisMonth: byMonth.get(thisMonth) ?? 0,
    collectedByMonth: months.map((m) => ({ month: m, amount: byMonth.get(m) ?? 0 })),
    nextRun: { ...next, toBill: Number(nr.to_bill), prepaid: Number(nr.prepaid), amountPesewas: Number(nr.amount) } as NextRun,
    attention: attention.rows,
    recentPayments: recent.rows,
    messages: Object.fromEntries(msgHealth.rows.map((r) => [r.status, Number(r.n)])) as Record<string, number>,
    failedMessages: failed.rows,
    lastRun: lastRun.rows[0] ?? null,
  };
}

export type ClientRow = Client & { unpaid_months: number; outstanding: number; last_paid: string | null };

export async function clientList(q: Queryable): Promise<ClientRow[]> {
  const { rows } = await q.query<ClientRow>(
    `SELECT c.*,
            (count(i.id) FILTER (WHERE i.status = 'unpaid'))::int AS unpaid_months,
            coalesce(sum(i.amount_pesewas) FILTER (WHERE i.status = 'unpaid'), 0)::int AS outstanding,
            max(i.period) FILTER (WHERE i.status = 'paid') AS last_paid
       FROM clients c LEFT JOIN invoices i ON i.client_id = c.id
      GROUP BY c.id
      ORDER BY c.active DESC, count(i.id) FILTER (WHERE i.status = 'unpaid') DESC, c.name`,
  );
  return rows;
}

export async function clientDetail(q: Queryable, id: string) {
  const [invoices, payments, messages] = await Promise.all([
    q.query<{ id: string; period: string; amount_pesewas: number; status: string; issued_at: Date | null; paid_at: Date | null; payment_reference: string | null }>(
      `SELECT * FROM invoices WHERE client_id = $1 ORDER BY period DESC`, [id]),
    q.query<{ reference: string; amount_pesewas: number; paid_at: Date; method: string; periods: string[]; status: string }>(
      `SELECT * FROM (${PAYMENTS_SQL}) p WHERE client_id = $1 ORDER BY paid_at DESC NULLS LAST`, [id]),
    q.query<{ id: string; kind: string; channel: string; recipient: string; status: string; attempts: number; last_error: string | null; sent_at: Date | null; created_at: Date }>(
      `SELECT id, kind, channel, recipient, status, attempts, last_error, sent_at, created_at
         FROM messages WHERE client_id = $1 ORDER BY id DESC LIMIT 30`, [id]),
  ]);
  return { invoices: invoices.rows, payments: payments.rows, messages: messages.rows };
}

export async function paymentList(q: Queryable) {
  const { rows } = await q.query<{ reference: string; client_id: string; name: string; amount_pesewas: number; paid_at: Date | null; method: string; periods: string[] | null; status: string }>(
    `SELECT p.*, c.name FROM (${PAYMENTS_SQL}) p JOIN clients c ON c.id = p.client_id
      ORDER BY p.paid_at DESC NULLS LAST LIMIT 200`,
  );
  return rows;
}

export async function messageList(q: Queryable, status: string | null) {
  const { rows } = await q.query<{ id: string; kind: string; channel: string; recipient: string; status: string; attempts: number; last_error: string | null; sent_at: Date | null; created_at: Date; client_id: string | null; name: string | null }>(
    `SELECT m.id, m.kind, m.channel, m.recipient, m.status, m.attempts, m.last_error, m.sent_at, m.created_at, m.client_id, c.name
       FROM messages m LEFT JOIN clients c ON c.id = m.client_id
      WHERE ($1::text IS NULL OR m.status = $1 OR ($1 = 'pending' AND m.status = 'sending'))
      ORDER BY m.id DESC LIMIT 200`,
    [status],
  );
  return rows;
}
