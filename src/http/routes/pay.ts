import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { getClientByToken, payUrl } from "../../clients.js";
import { loadAccountState } from "../../account.js";
import { formatCedis, maxPayableMonths, quote } from "../../domain/billing.js";
import { addMonths, periodLabel, periodsLabel } from "../../domain/period.js";
import { PaymentError } from "../../payments.js";
import { html, raw, type Html } from "../dashboard/html.js";
import type { Deps } from "../server.js";

/**
 * Client-facing pages: the payment page (/pay/:token) and the page Paystack returns to after checkout.
 * Light and simple, matching the bill emails, built for phones first.
 */

const ICONS = {
  check: `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.2 4.2L19 7"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`,
  alert: `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 7v6"/><circle cx="12" cy="17" r=".6" fill="currentColor"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`,
};

const CSS = `
:root{color-scheme:light;--page:#f4f4f2;--card:#fff;--text:#191919;--muted:#666;--hair:#e7e7e7;--accent:#1b64be;--accent-soft:#f0f6fe;
  --good:#0a7d1c;--good-soft:#eaf7ec;--warn:#9a6700;--warn-soft:#fff6db;--bad:#b42318;--bad-soft:#fdecec}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:480px;margin:0 auto;padding:28px 16px 40px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;margin:0 4px 16px}
.brand-mark{width:32px;height:32px;border-radius:8px;background:var(--accent);color:#fff;display:grid;place-items:center;font-size:16px}
.card{background:var(--card);border:1px solid var(--hair);border-radius:14px;padding:26px 24px}
.eyebrow{font-size:13px;color:var(--muted);margin:0 0 2px}
h1{font-size:24px;line-height:1.25;margin:0 0 4px}
.muted{color:var(--muted)} .small{font-size:14px}
.box{border-radius:12px;padding:16px 18px;margin:20px 0}
.box-accent{background:var(--accent-soft)} .box-good{background:var(--good-soft)} .box-warn{background:var(--warn-soft)}
.box-label{font-size:13px;color:var(--muted)} .box-amount{font-size:30px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums}
.box-good .box-amount{color:var(--good)}
.rows{list-style:none;margin:10px 0 0;padding:0;font-size:15px}
.rows li{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px solid rgba(0,0,0,.06)}
.rows li:first-child{border-top:0}
fieldset{border:0;padding:0;margin:22px 0 0} legend{font-weight:700;font-size:15px;margin-bottom:10px;padding:0}
.opt{display:block;position:relative;margin-bottom:8px;cursor:pointer}
.opt input{position:absolute;opacity:0;pointer-events:none}
.opt-body{display:flex;align-items:center;gap:12px;border:1.5px solid var(--hair);border-radius:12px;padding:13px 14px;transition:border-color .15s,background .15s}
.opt-radio{flex:0 0 20px;height:20px;border-radius:50%;border:2px solid #bdbdbd;display:grid;place-items:center}
.opt-main{flex:1;min-width:0} .opt-title{font-weight:600} .opt-sub{font-size:13px;color:var(--muted)}
.opt-price{font-weight:700;white-space:nowrap;font-variant-numeric:tabular-nums}
.opt-tag{display:inline-block;font-size:11px;font-weight:700;color:var(--accent);background:var(--accent-soft);border-radius:99px;padding:1px 8px;margin-left:6px;vertical-align:1px}
.opt:hover .opt-body{border-color:#c9c9c9}
.opt input:checked+.opt-body{border-color:var(--accent);background:var(--accent-soft)}
.opt input:checked+.opt-body .opt-radio{border-color:var(--accent)}
.opt input:checked+.opt-body .opt-radio::after{content:"";width:10px;height:10px;border-radius:50%;background:var(--accent)}
.opt input:focus-visible+.opt-body{outline:2px solid var(--accent);outline-offset:2px}
.btn{display:block;width:100%;text-align:center;border:0;border-radius:10px;padding:15px 18px;font-family:inherit;font-size:16px;font-weight:700;line-height:1.2;cursor:pointer;text-decoration:none;margin-top:18px}
.btn-primary{background:var(--accent);color:#fff} .btn-primary:hover{filter:brightness(1.08)}
.btn-ghost{background:transparent;color:var(--accent);border:1.5px solid var(--hair)} .btn-ghost:hover{border-color:var(--accent)}
.trust{display:flex;align-items:center;justify-content:center;gap:6px;font-size:13px;color:var(--muted);margin-top:12px}
.status-icon{width:60px;height:60px;border-radius:50%;display:grid;place-items:center;margin:4px 0 16px}
.si-good{background:var(--good-soft);color:var(--good)} .si-warn{background:var(--warn-soft);color:var(--warn)} .si-bad{background:var(--bad-soft);color:var(--bad)}
.center{text-align:center} .center .status-icon{margin-left:auto;margin-right:auto}
.err{color:var(--bad);background:var(--bad-soft);border-radius:10px;padding:12px 14px;margin:0 0 16px;font-size:15px}
.meta{font-size:13px;color:var(--muted);margin-top:16px}
footer{text-align:center;font-size:13px;color:var(--muted);margin-top:18px}
.spin{animation:spin 1.6s linear infinite} @keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none}}
`;

function page(reply: FastifyReply, opts: { title: string; business: string; body: Html; status?: number; refreshSeconds?: number }) {
  const doc = html`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">${opts.refreshSeconds ? html`<meta http-equiv="refresh" content="${opts.refreshSeconds}">` : ""}
<title>${opts.title} · ${opts.business}</title><style>${raw(CSS)}</style></head>
<body><div class="wrap">
  <div class="brand"><span class="brand-mark" aria-hidden="true">${opts.business.trim().slice(0, 1).toUpperCase()}</span>${opts.business}</div>
  ${opts.body}
  <footer>${opts.business} · Website hosting</footer>
</div>
<script>${raw(PAY_JS)}</script>
</body></html>`;
  return reply
    .code(opts.status ?? 200)
    .type("text/html; charset=utf-8")
    .header("Cache-Control", "no-store")
    .header("Referrer-Policy", "no-referrer")
    .header("X-Frame-Options", "DENY")
    .send(doc.value);
}

/** Keeps the pay button's label in step with the chosen option. */
const PAY_JS = `
(function(){var f=document.getElementById('payform');if(!f)return;var b=f.querySelector('button');
function u(){var c=f.querySelector('input[name=months]:checked');if(c)b.textContent='Pay GHS '+c.dataset.price}
f.addEventListener('change',u);u();
f.addEventListener('submit',function(){b.disabled=true;b.textContent='Opening secure checkout…'});})();
`;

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
        return page(reply, { title: "Payment", business, status: 400, body: html`<div class="card center">
          <div class="status-icon si-bad">${raw(ICONS.alert)}</div>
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
        return page(reply, { title: "Payment received", business, body: html`<div class="card center">
          <div class="status-icon si-good">${raw(ICONS.check)}</div>
          <h1>Payment received</h1>
          <p class="muted">Thank you, ${intent.name}. Your hosting is all set.</p>
          <div class="box box-good" style="text-align:left">
            <div class="box-label">Amount paid</div>
            <div class="box-amount">GHS ${formatCedis(intent.amount_pesewas)}</div>
            <ul class="rows"><li><span class="muted">Covers</span><span>${periodsLabel(intent.paid_periods ?? [])}</span></li>
              ${paidAt ? html`<li><span class="muted">Paid on</span><span>${paidAt}</span></li>` : ""}</ul>
          </div>
          <p class="small muted">We've sent a receipt to your phone and email. You can close this page.</p>
          ${accountLink ? html`<a class="btn btn-ghost" href="${accountLink}">View your account</a>` : ""}
        </div>` });
      }

      if (intent?.status === "mismatch" || result === "mismatch") {
        return page(reply, { title: "Checking your payment", business, body: html`<div class="card center">
          <div class="status-icon si-warn">${raw(ICONS.alert)}</div>
          <h1>We're checking your payment</h1>
          <p class="muted">Your payment came through, but something didn't match our records. We'll confirm it by hand and get back to you shortly. There's no need to pay again.</p>
        </div>` });
      }

      // Not confirmed yet: refresh a few times while Paystack finishes, then explain.
      const n = Math.min(Number(req.query.n ?? 0) || 0, MAX_REFRESHES);
      if (n < MAX_REFRESHES && result !== "unknown_reference") {
        const next = `/pay/callback?reference=${encodeURIComponent(reference)}&n=${n + 1}`;
        reply.header("Refresh", `4; url=${next}`);
        return page(reply, { title: "Confirming payment", business, body: html`<div class="card center">
          <div class="status-icon si-warn"><span class="spin" style="display:grid">${raw(ICONS.clock)}</span></div>
          <h1>Confirming your payment…</h1>
          <p class="muted">This usually takes a few seconds. Please keep this page open.</p>
          <a class="btn btn-ghost" href="${next}">Check again</a>
        </div>` });
      }
      return page(reply, { title: "Payment not confirmed", business, body: html`<div class="card center">
        <div class="status-icon si-warn">${raw(ICONS.clock)}</div>
        <h1>Payment not confirmed yet</h1>
        <p class="muted">We haven't received confirmation from Paystack. If you were charged, it will be applied automatically within a few minutes and you'll get a receipt. If you cancelled, you can try again.</p>
        ${accountLink ? html`<a class="btn btn-primary" href="${accountLink}">Back to payment</a>` : ""}
      </div>` });
    });

    app.get<{ Params: { token: string }; Querystring: { err?: string } }>("/:token", async (req, reply) => {
      const client = await getClientByToken(db, req.params.token);
      if (!client || !client.active) {
        return page(reply, { title: "Link not valid", business, status: 404, body: html`<div class="card center">
          <div class="status-icon si-bad">${raw(ICONS.alert)}</div>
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
          <span class="opt-body"><span class="opt-radio"></span>
            <span class="opt-main"><span class="opt-title">${n} month${n > 1 ? "s" : ""}${tag ? html`<span class="opt-tag">${tag}</span>` : ""}</span>
              <span class="opt-sub" style="display:block">${shortRange([...settles, ...ahead])}</span></span>
            <span class="opt-price">GHS ${price}</span></span></label>`;
      });

      const summary = state.unpaid.length
        ? html`<div class="box box-accent">
            <div class="box-label">Amount due</div>
            <div class="box-amount">GHS ${formatCedis(outstanding)}</div>
            <ul class="rows">${state.unpaid.map((u) => html`<li><span>${periodLabel(u.period)}</span><span>GHS ${formatCedis(u.amountPesewas)}</span></li>`)}</ul>
          </div>`
        : html`<div class="box box-good">
            <div class="box-label">Status</div>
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

      return page(reply, { title: "Pay your hosting bill", business, body: html`<div class="card">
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
