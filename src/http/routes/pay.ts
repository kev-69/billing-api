import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { getClientByToken } from "../../clients.js";
import { loadAccountState } from "../../account.js";
import { formatCedis, maxPayableMonths, quote } from "../../domain/billing.js";
import { addMonths, periodLabel, periodsLabel } from "../../domain/period.js";
import { PaymentError } from "../../payments.js";
import type { Deps } from "../server.js";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function page(reply: FastifyReply, title: string, body: string, status = 200) {
  return reply
    .code(status)
    .type("text/html; charset=utf-8")
    .header("Cache-Control", "no-store")
    .header("Referrer-Policy", "no-referrer")
    .send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;color:#1d2433;margin:0;padding:24px}
  main{max-width:440px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  h1{font-size:1.25rem;margin:0 0 4px} .muted{color:#5b6475;font-size:.9rem}
  ul{padding-left:18px} label{display:block;margin:16px 0 6px;font-weight:600}
  select,button{width:100%;font-size:1rem;padding:12px;border-radius:8px;border:1px solid #cfd5df}
  button{background:#0b7a4b;color:#fff;border:0;margin-top:16px;font-weight:600;cursor:pointer}
  .ok{color:#0b7a4b} .err{color:#b42318}
</style></head><body><main>${body}</main></body></html>`);
}

export const payRoutes =
  ({ db, cfg, payments }: Deps): FastifyPluginAsync =>
  async (app) => {
    // Paystack redirects here after checkout. The webhook usually got there first; confirm() is idempotent.
    app.get<{ Querystring: { reference?: string; trxref?: string } }>("/callback", async (req, reply) => {
      const reference = req.query.reference ?? req.query.trxref;
      if (!reference) return page(reply, "Payment", `<p class="err">Missing payment reference.</p>`, 400);
      let result: string;
      try {
        result = await payments.confirm(reference);
      } catch (err) {
        req.log.error({ err, reference }, "callback confirm failed");
        result = "error";
      }
      if (result === "paid" || result === "already_processed") {
        const { rows } = await db.query<{ paid_periods: string[] | null; amount_pesewas: number; status: string }>(
          `SELECT paid_periods, amount_pesewas, status FROM payment_intents WHERE reference = $1`,
          [reference],
        );
        const intent = rows[0];
        if (intent?.status === "paid") {
          return page(reply, "Payment received", `<h1 class="ok">Payment received, thank you!</h1>
            <p>GHS ${formatCedis(intent.amount_pesewas)} covering ${esc(periodsLabel(intent.paid_periods ?? []))}.</p>
            <p class="muted">Reference: ${esc(reference)}. A receipt is on its way.</p>`);
        }
      }
      if (result === "mismatch") {
        return page(reply, "Payment", `<h1>We're checking your payment</h1><p>Something didn't match up, so we'll confirm it by hand and get back to you. Reference: ${esc(reference)}</p>`);
      }
      return page(reply, "Payment", `<h1>Payment not completed yet</h1>
        <p>We haven't received confirmation for this payment. If you were charged, it will be applied automatically within a few minutes.</p>
        <p class="muted">Reference: ${esc(reference)}</p>`);
    });

    app.get<{ Params: { token: string } }>("/:token", async (req, reply) => {
      const client = await getClientByToken(db, req.params.token);
      if (!client || !client.active) return page(reply, "Not found", `<p>This payment link is not valid.</p>`, 404);

      const current = payments.currentPeriod();
      const state = await loadAccountState(db, client, current);
      const max = maxPayableMonths(state, cfg.MAX_PREPAID_MONTHS);
      const outstanding = state.unpaid.reduce((s, u) => s + u.amountPesewas, 0);
      const firstFuture = state.lastInvoicedPeriod ? addMonths(state.lastInvoicedPeriod, 1) : state.billingStartPeriod;

      const options = Array.from({ length: max }, (_, i) => {
        const n = i + 1;
        const settles = state.unpaid.slice(0, n).map((u) => u.period);
        const ahead = Array.from({ length: Math.max(0, n - state.unpaid.length) }, (_, k) => addMonths(firstFuture, k));
        const label = `${n} month${n > 1 ? "s" : ""} (${periodsLabel([...settles, ...ahead])}) — GHS ${formatCedis(quote(state, n))}`;
        return `<option value="${n}"${n === Math.max(1, state.unpaid.length) ? " selected" : ""}>${esc(label)}</option>`;
      }).join("");

      const status = state.unpaid.length
        ? `<p>Outstanding: <strong>GHS ${formatCedis(outstanding)}</strong></p><ul>${state.unpaid
            .map((u) => `<li>${esc(periodLabel(u.period))} — GHS ${formatCedis(u.amountPesewas)}</li>`)
            .join("")}</ul>`
        : `<p class="ok">You're all paid up${state.lastInvoicedPeriod ? ` through ${esc(periodLabel(state.lastInvoicedPeriod))}` : ""}. 🎉</p>`;

      const form = max > 0
        ? `<form method="post"><label for="months">Pay for</label><select id="months" name="months">${options}</select>
           <button type="submit">Continue to payment</button></form>
           <p class="muted">Mobile Money or card, processed securely by Paystack.</p>`
        : `<p class="muted">You've prepaid the maximum of ${cfg.MAX_PREPAID_MONTHS} months ahead.</p>`;

      return page(reply, `${cfg.BUSINESS_NAME} billing`, `<h1>${esc(client.name)}</h1>
        <p class="muted">${esc(cfg.BUSINESS_NAME)} hosting · GHS ${formatCedis(client.monthly_amount_pesewas)}/month</p>${status}${form}`);
    });

    app.post<{ Params: { token: string }; Body: { months?: string } }>("/:token", async (req, reply) => {
      const client = await getClientByToken(db, req.params.token);
      if (!client || !client.active) return page(reply, "Not found", `<p>This payment link is not valid.</p>`, 404);
      try {
        const url = await payments.startCheckout(client, Number(req.body?.months));
        return reply.redirect(url, 303);
      } catch (err) {
        if (err instanceof PaymentError) {
          return page(reply, "Payment", `<p class="err">${esc(err.message)}</p><p><a href="">Go back</a></p>`, 400);
        }
        req.log.error({ err }, "checkout failed");
        return page(reply, "Payment", `<p class="err">We couldn't start the payment. Please try again in a minute.</p>`, 502);
      }
    });
  };
