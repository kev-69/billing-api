import type { Queryable } from "./db.js";
import type { Client } from "./clients.js";
import type { AccountState } from "./domain/billing.js";
import type { Period } from "./domain/period.js";

export async function loadAccountState(
  q: Queryable,
  client: Pick<Client, "id" | "monthly_amount_pesewas" | "billing_start_period">,
  currentPeriod: Period,
): Promise<AccountState> {
  const [unpaid, summary] = await Promise.all([
    q.query<{ id: string; period: string; amount_pesewas: number }>(
      `SELECT id, period, amount_pesewas FROM invoices
        WHERE client_id = $1 AND status = 'unpaid' ORDER BY period`,
      [client.id],
    ),
    q.query<{ last_period: string | null; paid_ahead: string }>(
      `SELECT max(period) AS last_period,
              count(*) FILTER (WHERE period > $2 AND status = 'paid') AS paid_ahead
         FROM invoices WHERE client_id = $1 AND status <> 'void'`,
      [client.id, currentPeriod],
    ),
  ]);
  return {
    unpaid: unpaid.rows.map((r) => ({ id: r.id, period: r.period, amountPesewas: r.amount_pesewas })),
    lastInvoicedPeriod: summary.rows[0]?.last_period ?? null,
    paidAheadCount: Number(summary.rows[0]?.paid_ahead ?? 0),
    monthlyAmountPesewas: client.monthly_amount_pesewas,
    billingStartPeriod: client.billing_start_period,
  };
}
