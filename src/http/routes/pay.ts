import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { getClientByToken, payUrl } from "../../clients.js";
import { loadAccountState } from "../../account.js";
import { formatCedis, maxPayableMonths, quote } from "../../domain/billing.js";
import { addMonths, periodLabel, periodsLabel } from "../../domain/period.js";
import { PaymentError } from "../../payments.js";
import { html, raw, THEME_CSS, type Html } from "../dashboard/html.js";
import type { Deps } from "../server.js";
import { htmlSecurityHeaders, scriptHash } from "../security.js";

/**
 * Client-facing pages: the payment page (/pay/:token) and the page Paystack returns to after checkout.
 * Same dark look as the dashboard and the bill emails, built for phones first.
 */

const ICONS = {
  check: `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.2 4.2L19 7"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`,
  alert: `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 7v6"/><circle cx="12" cy="17" r=".6" fill="currentColor"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`,
};

const CSS = THEME_CSS + `
body{font-size:15px;line-height:1.55}
.wrap{max-width:480px;margin:0 auto;padding:24px 16px 40px}
.brand{display:flex;align-items:center;gap:10px;font:600 15px/1 var(--sans);margin:0 2px 18px}
.brand-mark{width:28px;height:28px;background:var(--accent);color:var(--on-accent);display:grid;place-items:center;font:700 14px/1 var(--mono)}
.brand-sub{font:11px/1 var(--mono);text-transform:uppercase;letter-spacing:.18em;color:var(--text-2);margin-left:2px}
.card{background:var(--panel);border:1px solid var(--hair-2);padding:0 20px 22px}
.card-head{margin:0 -20px 20px;padding:13px 20px;border-bottom:1px solid var(--hair);font:500 11px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.18em;color:var(--text-2)}
.eyebrow{font:11px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.16em;color:var(--text-2);margin:0 0 6px}
h1{font:600 24px/1.25 var(--sans);letter-spacing:-.01em;margin:0 0 6px}
.muted{color:var(--text-2)} .small{font-size:13px}
.box{background:var(--panel-2);border:1px solid var(--hair-2);padding:14px 16px 16px;margin:20px 0}
.box-label{font:10.5px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.14em;color:var(--text-2);display:flex;justify-content:space-between;gap:10px}
.box-amount{font:600 30px/1.2 var(--sans);margin-top:8px;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
.dot{display:inline-flex;align-items:center;gap:7px;color:var(--text)} .dot::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--c,var(--good))}
.rows{list-style:none;margin:12px 0 0;padding:0;font-size:14px}
.rows li{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid var(--hair)}
.rows li span:last-child{text-align:right;font-variant-numeric:tabular-nums}
fieldset{border:0;padding:0;margin:22px 0 0}
legend{font:500 11px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.16em;color:var(--text-2);margin-bottom:10px;padding:0}
.opt{display:block;position:relative;margin-bottom:8px;cursor:pointer;font:15px/1.45 var(--sans);text-transform:none;letter-spacing:normal;color:var(--text)}
.opt input{position:absolute;opacity:0;pointer-events:none}
.opt-body{position:relative;display:flex;align-items:center;gap:12px;border:1px solid var(--hair-2);background:var(--panel);padding:13px 14px;transition:border-color .15s,background .15s}
.opt-body::before{opacity:0}
.opt-radio{flex:0 0 16px;height:16px;border-radius:50%;border:1.5px solid var(--text-3);display:grid;place-items:center}
.opt-main{flex:1;min-width:0} .opt-title{font-weight:600} .opt-sub{font-size:13px;color:var(--text-2)}
.opt-price{font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums}
.opt-tag{display:inline-block;font:600 9.5px/1.6 var(--mono);text-transform:uppercase;letter-spacing:.12em;color:var(--accent-ink);border:1px solid var(--accent);padding:0 6px;margin-left:8px;vertical-align:2px}
.opt:hover .opt-body{border-color:var(--text-3)}
.opt input:checked+.opt-body{background:var(--panel-2);border-color:var(--hair-2)}
.opt input:checked+.opt-body::before{opacity:1;--c:var(--bracket-hi)}
.opt input:checked+.opt-body .opt-radio{border-color:var(--accent)}
.opt input:checked+.opt-body .opt-radio::after{content:"";width:8px;height:8px;border-radius:50%;background:var(--accent)}
.opt input:focus-visible+.opt-body{outline:1px solid var(--accent);outline-offset:2px}
.btn{display:block;width:100%;text-align:center;border:1px solid var(--hair-2);background:var(--panel);color:var(--text);padding:15px 18px;
  font:600 12.5px/1.2 var(--mono);text-transform:uppercase;letter-spacing:.12em;cursor:pointer;text-decoration:none;margin-top:18px}
.btn:hover{border-color:var(--text-3)}
.btn-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:700}
.btn-primary:hover{background:var(--accent-ink);border-color:var(--accent-ink)}
.btn:disabled{opacity:.7;cursor:progress}
.trust{display:flex;align-items:center;justify-content:center;gap:6px;font:10.5px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.12em;color:var(--text-2);margin-top:14px}
.status-icon{position:relative;width:56px;height:56px;display:grid;place-items:center;margin:4px 0 18px;background:var(--panel-2);border:1px solid var(--hair-2)}
.si-good{color:var(--good)} .si-warn{color:var(--warning)} .si-bad{color:var(--critical)}
.center{text-align:center} .center .status-icon{margin-left:auto;margin-right:auto}
.err{border:1px solid var(--hair-2);border-left:3px solid var(--critical);background:var(--panel-2);padding:12px 14px;margin:0 0 18px;font-size:14px}
footer{text-align:center;font:10.5px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.14em;color:var(--text-3);margin-top:20px}
.spin{animation:spin 1.6s linear infinite} @keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none}}
`;

function page(reply: FastifyReply, opts: { title: string; business: string; body: Html; status?: number; refreshSeconds?: number }) {
  const doc = html`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="theme-color" content="#000000">${opts.refreshSeconds ? html`<meta http-equiv="refresh" content="${opts.refreshSeconds}">` : ""}
<title>${opts.title} · ${opts.business}</title><style>${raw(CSS)}</style></head>
<body><div class="wrap">
  <div class="brand"><span class="brand-mark" aria-hidden="true">${opts.business.trim().slice(0, 1).toUpperCase()}</span>${opts.business}<span class="brand-sub">Billing</span></div>
  ${opts.body}
  <footer>${opts.business} // Website hosting</footer>
</div>
<script>${raw(PAY_JS)}</script>
</body></html>`;
  return htmlSecurityHeaders(reply, { scriptHash: PAY_SCRIPT_HASH, formAction: ["https://checkout.paystack.com", "https://*.paystack.com"] })
    .code(opts.status ?? 200)
    .type("text/html; charset=utf-8")
    .header("Cache-Control", "no-store")
    .header("Referrer-Policy", "no-referrer")
    .send(doc.value);
}

/** Keeps the pay button's label in step with the chosen option. */
const PAY_JS = `
(function(){var f=document.getElementById('payform');if(!f)return;var b=f.querySelector('button');
function u(){var c=f.querySelector('input[name=months]:checked');if(c)b.textContent='Pay GHS '+c.dataset.price}
f.addEventListener('change',u);u();
f.addEventListener('submit',function(){b.disabled=true;b.textContent='Opening secure checkout…'});})();
`;
const PAY_SCRIPT_HASH = scriptHash(PAY_JS);

/** Compact month range for small screens: "Sep – Nov 2026", "Dec 2026 – Feb 2027", or "September 2026". */
function shortRange(periods: string[]): string {
  if (periods.length === 0) return "";
  if (periods.length === 1) return periodLabel(periods[0]!);
  const fmt = (p: string, withYear: boolean) =>
    new Date(`${p}-15T12:00:00Z`).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC", ...(withYear ? { year: "numeric" } : {}) });
  const first = periods[0]!, last = periods[periods.length - 1]!;
  const sameYear = first.slice(0, 4) === last.slice(0, 4);
  return `${fmt(first, !sameYear)} – ${fmt(last, true)}`;
}

export const payRoutes =
  ({ db, cfg, payments }: Deps): FastifyPluginAsync =>
  async (app) => {
    const business = cfg.BUSINESS_NAME;
    const MAX_REFRESHES = 8;

    // Paystack redirects here after checkout. The webhook usually got there first; confirm() is idempotent.
    app.get<{ Querystring: { reference?: string; trxref?: string; n?: string } }>("/callback", async (req, reply) => {
      const reference = req.query.reference ?? req.query.trxref;
      if (!reference) {
        return page(reply, { title: "Payment", business, status: 400, body: html`<div class="card bk center">
          <div class="card-head" style="text-align:left">Billing // Error</div>
          <div class="status-icon bk si-bad">${raw(ICONS.alert)}</div>
          <h1>Something went wrong</h1><p class="muted">This page is missing its payment reference. Please use the link in your bill to try again.</p></div>` });
      }
      let result: string;
      try {
        result = await payments.confirm(reference);
      } catch (err) {
        req.log.error({ err, reference }, "callback confirm failed");
        result = "error";
      }
      const { rows } = await db.query<{ paid_periods: string[] | null; amount_pesewas: number; status: string; paid_at: Date | null; name: string; pay_token: string }>(
        `SELECT pi.paid_periods, pi.amount_pesewas, pi.status, pi.paid_at, c.name, c.pay_token
           FROM payment_intents pi JOIN clients c ON c.id = pi.client_id WHERE pi.reference = $1`,
        [reference],
      );
      const intent = rows[0];
      const accountLink = intent ? payUrl(cfg.PUBLIC_BASE_URL, intent) : null;

      if (intent?.status === "paid") {
        const paidAt = intent.paid_at
          ? new Date(intent.paid_at).toLocaleString("en-GB", { timeZone: cfg.TIMEZONE, day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" })
          : "";
        return page(reply, { title: "Payment received", business, body: html`<div class="card bk center">
          <div class="card-head" style="text-align:left">Receipt // Payment received</div>
          <div class="status-icon bk bk-hi si-good">${raw(ICONS.check)}</div>
          <h1>Payment received</h1>
          <p class="muted">Thank you, ${intent.name}. Your hosting is all set.</p>
          <div class="box bk bk-hi" style="text-align:left">
            <div class="box-label"><span>Amount paid</span><span class="dot">Paid</span></div>
            <div class="box-amount">GHS ${formatCedis(intent.amount_pesewas)}</div>
            <ul class="rows"><li><span class="muted">Covers</span><span>${periodsLabel(intent.paid_periods ?? [])}</span></li>
              ${paidAt ? html`<li><span class="muted">Paid on</span><span>${paidAt}</span></li>` : ""}</ul>
          </div>
          <p class="small muted">We've sent a receipt to your phone and email. You can close this page.</p>
          ${accountLink ? html`<a class="btn btn-ghost" href="${accountLink}">View your account</a>` : ""}
        </div>` });
      }

      if (intent?.status === "mismatch" || result === "mismatch") {
        return page(reply, { title: "Checking your payment", business, body: html`<div class="card bk center">
          <div class="card-head" style="text-align:left">Billing // Under review</div>
          <div class="status-icon bk si-warn">${raw(ICONS.alert)}</div>
          <h1>We're checking your payment</h1>
          <p class="muted">Your payment came through, but something didn't match our records. We'll confirm it by hand and get back to you shortly. There's no need to pay again.</p>
        </div>` });
      }

      // Not confirmed yet: refresh a few times while Paystack finishes, then explain.
      const n = Math.min(Number(req.query.n ?? 0) || 0, MAX_REFRESHES);
      if (n < MAX_REFRESHES && result !== "unknown_reference") {
        const next = `/pay/callback?reference=${encodeURIComponent(reference)}&n=${n + 1}`;
        reply.header("Refresh", `4; url=${next}`);
        return page(reply, { title: "Confirming payment", business, body: html`<div class="card bk center">
          <div class="card-head" style="text-align:left">Billing // Confirming</div>
          <div class="status-icon bk si-warn"><span class="spin" style="display:grid">${raw(ICONS.clock)}</span></div>
          <h1>Confirming your payment…</h1>
          <p class="muted">This usually takes a few seconds. Please keep this page open.</p>
          <a class="btn btn-ghost" href="${next}">Check again</a>
        </div>` });
      }
      return page(reply, { title: "Payment not confirmed", business, body: html`<div class="card bk center">
        <div class="card-head" style="text-align:left">Billing // Not confirmed</div>
        <div class="status-icon bk si-warn">${raw(ICONS.clock)}</div>
        <h1>Payment not confirmed yet</h1>
        <p class="muted">We haven't received confirmation from Paystack. If you were charged, it will be applied automatically within a few minutes and you'll get a receipt. If you cancelled, you can try again.</p>
        ${accountLink ? html`<a class="btn btn-primary" href="${accountLink}">Back to payment</a>` : ""}
      </div>` });
    });

    app.get<{ Params: { token: string }; Querystring: { err?: string } }>("/:token", async (req, reply) => {
      const client = await getClientByToken(db, req.params.token);
      if (!client || !client.active) {
        return page(reply, { title: "Link not valid", business, status: 404, body: html`<div class="card bk center">
          <div class="card-head" style="text-align:left">Billing // Link not valid</div>
          <div class="status-icon bk si-bad">${raw(ICONS.alert)}</div>
          <h1>This link isn't valid</h1><p class="muted">Please use the payment link from your latest bill, or contact ${business}.</p></div>` });
      }

      const current = payments.currentPeriod();
      const state = await loadAccountState(db, client, current);
      const max = maxPayableMonths(state, cfg.MAX_PREPAID_MONTHS);
      const outstanding = state.unpaid.reduce((s, u) => s + u.amountPesewas, 0);
      const firstFuture = state.lastInvoicedPeriod ? addMonths(state.lastInvoicedPeriod, 1) : state.billingStartPeriod;
      const defaultMonths = Math.max(1, state.unpaid.length);

      const options = Array.from({ length: max }, (_, i) => {
        const n = i + 1;
        const settles = state.unpaid.slice(0, n).map((u) => u.period);
        const ahead = Array.from({ length: Math.max(0, n - state.unpaid.length) }, (_, k) => addMonths(firstFuture, k));
        const price = formatCedis(quote(state, n));
        const tag = n === state.unpaid.length ? "Amount due" : n > state.unpaid.length && state.unpaid.length === 0 && n === 1 ? "Next month" : "";
        return html`<label class="opt"><input type="radio" name="months" value="${n}" data-price="${price}" ${n === defaultMonths ? raw("checked") : ""}>
          <span class="opt-body bk"><span class="opt-radio"></span>
            <span class="opt-main"><span class="opt-title">${n} month${n > 1 ? "s" : ""}${tag ? html`<span class="opt-tag">${tag}</span>` : ""}</span>
              <span class="opt-sub" style="display:block">${shortRange([...settles, ...ahead])}</span></span>
            <span class="opt-price">GHS ${price}</span></span></label>`;
      });

      const summary = state.unpaid.length
        ? html`<div class="box bk bk-hi">
            <div class="box-label"><span>Amount due</span><span class="dot" style="--c:var(--warning)">Unpaid</span></div>
            <div class="box-amount">GHS ${formatCedis(outstanding)}</div>
            <ul class="rows">${state.unpaid.map((u) => html`<li><span>${periodLabel(u.period)}</span><span>GHS ${formatCedis(u.amountPesewas)}</span></li>`)}</ul>
          </div>`
        : html`<div class="box bk bk-hi">
            <div class="box-label"><span>Status</span><span class="dot">Paid up</span></div>
            <div class="box-amount" style="font-size:22px">You're all paid up</div>
            ${state.lastInvoicedPeriod ? html`<div class="muted small">Your hosting is paid through ${periodLabel(state.lastInvoicedPeriod)}.</div>` : ""}
          </div>`;

      const form = max > 0
        ? html`<form method="post" id="payform">
            <fieldset><legend>${state.unpaid.length ? "How many months would you like to pay?" : "Pay ahead"}</legend>${options}</fieldset>
            <button class="btn btn-primary" type="submit">Continue to payment</button>
            <div class="trust">${raw(ICONS.lock)} Secured by Paystack · Mobile Money or card</div>
          </form>`
        : html`<p class="muted small">You've already paid ${cfg.MAX_PREPAID_MONTHS} months ahead, the most you can prepay. Thank you!</p>`;

      return page(reply, { title: "Pay your hosting bill", business, body: html`<div class="card bk">
        <div class="card-head">Billing // Pay</div>
        ${req.query.err ? html`<div class="err">${req.query.err.slice(0, 200)}</div>` : ""}
        <p class="eyebrow">Website hosting for</p>
        <h1>${client.name}</h1>
        <div class="muted small">GHS ${formatCedis(client.monthly_amount_pesewas)} per month</div>
        ${summary}${form}
      </div>` });
    });

    app.post<{ Params: { token: string }; Body: { months?: string } }>("/:token", async (req, reply) => {
      const client = await getClientByToken(db, req.params.token);
      if (!client || !client.active) return reply.redirect(`/pay/${encodeURIComponent(req.params.token)}`, 303);
      const back = (msg: string, code: number) =>
        reply.code(code).header("Location", `/pay/${encodeURIComponent(req.params.token)}?err=${encodeURIComponent(msg)}`).send();
      try {
        const url = await payments.startCheckout(client, Number(req.body?.months));
        return reply.redirect(url, 303);
      } catch (err) {
        if (err instanceof PaymentError) return back(err.message, 303);
        req.log.error({ err }, "checkout failed");
        return back("We couldn't start the payment. Please try again in a minute.", 303);
      }
    });
  };
