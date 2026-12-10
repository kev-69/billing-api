import { randomBytes } from "node:crypto";
import type { Config } from "./config.js";
import { withTx, type Db } from "./db.js";
import type { Client } from "./clients.js";
import { loadAccountState } from "./account.js";
import { formatCedis, maxPayableMonths, planAllocation, quote } from "./domain/billing.js";
import { currentBillingPeriod, localDate, periodsLabel } from "./domain/period.js";
import { enqueueAdmin, enqueueForClient } from "./messaging/outbox.js";
import type { PaystackApi, PaystackTransaction } from "./paystack/client.js";

export class PaymentError extends Error {}

/**
 * True when Paystack collected the amount we asked for, in GHS. With "pass charges to customer" switched on,
 * `amount` is the bill plus Paystack's fee and `requested_amount` is the bill, so compare against the latter.
 */
export function amountMatches(tx: PaystackTransaction, expectedPesewas: number): boolean {
  if (tx.currency !== "GHS") return false;
  const requested = tx.requested_amount ?? tx.amount;
  return requested === expectedPesewas && tx.amount >= expectedPesewas;
}

export type ConfirmResult = "paid" | "already_processed" | "unknown_reference" | "not_successful" | "mismatch";

export class Payments {
  constructor(
    private db: Db,
    private cfg: Config,
    private paystack: PaystackApi,
    private clock: () => Date = () => new Date(),
  ) {}

  currentPeriod() {
    return currentBillingPeriod(localDate(this.cfg.TIMEZONE, this.clock()), this.cfg.BILLING_DAY);
  }

  /** Creates a payment intent and a Paystack checkout for `months` months. Returns the checkout URL. */
  async startCheckout(client: Client, months: number): Promise<string> {
    const state = await loadAccountState(this.db, client, this.currentPeriod());
    const max = maxPayableMonths(state, this.cfg.MAX_PREPAID_MONTHS);
    if (!Number.isInteger(months) || months < 1 || months > max) {
      throw new PaymentError(`You can pay for between 1 and ${max} month(s) right now.`);
    }
    const amount = quote(state, months);
    const reference = `${client.code}-${randomBytes(6).toString("hex")}`;
    await this.db.query(
      `INSERT INTO payment_intents (reference, client_id, months, amount_pesewas) VALUES ($1, $2, $3, $4)`,
      [reference, client.id, months, amount],
    );
    const { authorizationUrl } = await this.paystack.initialize({
      email: client.email ?? `${client.code}@${this.cfg.PAYSTACK_FALLBACK_EMAIL_DOMAIN}`,
      amountPesewas: amount,
      reference,
      callbackUrl: `${this.cfg.PUBLIC_BASE_URL}/pay/callback`,
      metadata: { client_id: client.id, client_code: client.code, months, source: "billing-api" },
    });
    await this.db.query(`UPDATE payment_intents SET authorization_url = $2 WHERE reference = $1`, [reference, authorizationUrl]);
    return authorizationUrl;
  }

  /**
   * Verifies a transaction with Paystack and, the first time it succeeds, applies it to the client's invoices.
   * Safe to call any number of times for the same reference (webhook retries, callback page reloads):
   * only the call that flips the intent from pending to paid does anything.
   */
  async confirm(reference: string, opts: { recheck?: boolean } = {}): Promise<ConfirmResult> {
    const { rows } = await this.db.query<{ client_id: string; months: number; amount_pesewas: number; status: string }>(
      `SELECT client_id, months, amount_pesewas, status FROM payment_intents WHERE reference = $1`,
      [reference],
    );
    const intent = rows[0];
    if (!intent) return "unknown_reference"; // e.g. another product on the same Paystack account
    // `recheck` lets the admin retry a payment that an earlier version wrongly flagged as a mismatch.
    const open = opts.recheck ? ["pending", "mismatch"] : ["pending"];
    if (!open.includes(intent.status)) return "already_processed";

    const tx = await this.paystack.verify(reference);
    if (!tx || tx.status !== "success") return "not_successful";

    if (!amountMatches(tx, intent.amount_pesewas)) {
      const flipped = await this.db.query(
        `UPDATE payment_intents SET status = 'mismatch', paystack_transaction_id = $2 WHERE reference = $1 AND status = 'pending'`,
        [reference, tx.id],
      );
      if (flipped.rowCount) {
        await enqueueAdmin(this.db, this.cfg, `mismatch:${reference}`, "admin_alert", {
          title: "Payment amount mismatch",
          text: `Reference ${reference}: expected GHS ${formatCedis(intent.amount_pesewas)}, Paystack reports ${tx.currency} ${formatCedis(tx.amount)}. Not applied; please check manually.`,
        });
      }
      return "mismatch";
    }

    return withTx(this.db, async (q) => {
      const clientRes = await q.query<Client>(`SELECT * FROM clients WHERE id = $1 FOR UPDATE`, [intent.client_id]);
      const client = clientRes.rows[0]!;
      const flipped = await q.query(
        `UPDATE payment_intents SET status = 'paid', paid_at = now(), paystack_transaction_id = $2
          WHERE reference = $1 AND status = ANY($3::text[])`,
        [reference, tx.id, open],
      );
      if (!flipped.rowCount) return "already_processed" as const;

      const state = await loadAccountState(q, client, this.currentPeriod());
      const plan = planAllocation(state, intent.months);
      if (plan.payInvoiceIds.length) {
        await q.query(
          `UPDATE invoices SET status = 'paid', paid_at = now(), payment_reference = $2
            WHERE id = ANY($1::uuid[]) AND status = 'unpaid'`,
          [plan.payInvoiceIds, reference],
        );
      }
      for (const period of plan.prepaidPeriods) {
        await q.query(
          `INSERT INTO invoices (client_id, period, amount_pesewas, status, paid_at, payment_reference)
           VALUES ($1, $2, $3, 'paid', now(), $4)`,
          [client.id, period, client.monthly_amount_pesewas, reference],
        );
      }
      await q.query(`UPDATE payment_intents SET paid_periods = $2 WHERE reference = $1`, [reference, plan.coveredPeriods]);
      await enqueueForClient(q, this.cfg, client, `receipt:${reference}`, "receipt", {
        business: this.cfg.BUSINESS_NAME,
        name: client.name,
        amount: formatCedis(intent.amount_pesewas),
        periods: periodsLabel(plan.coveredPeriods),
        reference,
      });
      return "paid" as const;
    });
  }
}
