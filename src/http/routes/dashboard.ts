import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { enabledChannels } from "../../config.js";
import { getClient, payUrl, type Client } from "../../clients.js";
import { NotFound } from "../../admin-service.js";
import { formatCedis } from "../../domain/billing.js";
import { periodLabel, periodsLabel } from "../../domain/period.js";
import {
  checkPassword, clearSession, isLoggedIn, LoginThrottle, sameOrigin, setSession,
} from "../dashboard/auth.js";
import {
  badge, barChart, clientStatus, DASHBOARD_SCRIPT_HASH, html, invoiceStatus, layout, messageStatus, tile, type Html, type LayoutOpts,
} from "../dashboard/html.js";
import { clientDetail, clientList, messageList, overview, paymentList } from "../dashboard/queries.js";
import type { Deps } from "../server.js";
import { clientIp, htmlSecurityHeaders } from "../security.js";

const GHS = (p: number | string) => `GHS ${formatCedis(Number(p))}`;
const KIND: Record<string, string> = {
  bill: "Bill", reminder: "Reminder", receipt: "Receipt", admin_overdue: "Overdue alert (you)", admin_alert: "Alert (you)",
};
const CHANNEL: Record<string, string> = { sms: "SMS", email: "Email", whatsapp: "WhatsApp", console: "Log" };

function when(d: Date | string | null | undefined, tz: string): string {
  if (!d) return "—";
  return new Date(d).toLocaleString("en-GB", { timeZone: tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
function day(d: string, tz: string, opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" }): string {
  return new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { timeZone: tz, ...opts });
}
function shortMonth(p: string): string {
  return new Date(`${p}-15T12:00:00Z`).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" });
}

/** Turn an HTML form body into the admin service's input shape. */
function clientForm(body: Record<string, unknown>, isCreate: boolean) {
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : undefined);
  const channels = body.channels === undefined ? [] : Array.isArray(body.channels) ? body.channels : [body.channels];
  const templates: Record<string, string> = {};
  for (const k of ["bill", "reminder", "receipt"]) {
    const v = str(`tpl_${k}`);
    if (v) templates[k] = v;
  }
  const out: Record<string, unknown> = {
    name: str("name"),
    email: str("email") || null,
    phone: str("phone") || null,
    channels,
    monthly_amount_ghs: str("monthly_amount_ghs"),
    billing_start_period: str("billing_start_period"),
    notes: str("notes") || null,
    message_templates: templates,
  };
  if (isCreate) out.code = str("code")?.toLowerCase();
  else out.active = body.active === "on";
  return out;
}

function errorText(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.path.join(".").replace(/_/g, " ") || "form"}: ${i.message}`).join(" · ");
  }
  const code = (err as { code?: string }).code;
  if (code === "23505") return "A client with that code already exists.";
  return err instanceof Error ? err.message : String(err);
}

export const dashboardRoutes =
  ({ db, cfg, daily, admin, payments }: Deps): FastifyPluginAsync =>
  async (app) => {
    const throttle = new LoginThrottle();
    const tz = cfg.TIMEZONE;
    const enabled = enabledChannels(cfg);

    const flashFrom = (req: FastifyRequest): LayoutOpts["flash"] => {
      const q = req.query as { ok?: string; err?: string };
      if (q.err) return { type: "err", text: q.err.slice(0, 500) };
      if (q.ok) return { type: "ok", text: q.ok.slice(0, 300) };
      return null;
    };
    const back = (reply: FastifyReply, path: string, kind: "ok" | "err", text: string) =>
      reply.redirect(`${path}?${kind}=${encodeURIComponent(text)}`, 303);

    const banner = (): Html | null => {
      const parts: Html[] = [];
      if (cfg.MESSAGING_DRY_RUN) parts.push(html`<span><strong>Dry run:</strong> messages are logged, not sent.</span>`);
      const status = (["sms", "email", "whatsapp"] as const).map((c) =>
        enabled.has(c) ? badge("good", `${CHANNEL[c]} ready`) : badge("neutral", `${CHANNEL[c]} not set up`),
      );
      if (cfg.MESSAGING_DRY_RUN || enabled.size < 3) parts.push(html`<span class="actions">${status}</span>`);
      if (cfg.PAYSTACK_SECRET_KEY.startsWith("sk_test_")) parts.push(html`<span><strong>Paystack test mode</strong></span>`);
      return parts.length ? html`<div class="banner">${parts}</div>` : null;
    };

    const page = (reply: FastifyReply, opts: Omit<LayoutOpts, "business">, body: Html) =>
      htmlSecurityHeaders(reply, { scriptHash: DASHBOARD_SCRIPT_HASH })
        .type("text/html; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "same-origin")
        .send(layout({ business: cfg.BUSINESS_NAME, banner: banner(), ...opts }, body));

    // ---------------------------------------------------------------- auth
    app.addHook("onRequest", async (req, reply) => {
      const route = req.routeOptions.url ?? "";
      if (route === "/dashboard/login") return;
      if (req.method === "POST" && !sameOrigin(cfg, req)) return reply.code(403).send("Cross-site request blocked");
      if (!isLoggedIn(cfg, req)) {
        if (req.method === "GET") return reply.redirect("/dashboard/login", 303);
        return reply.code(401).send("Please log in again");
      }
    });

    app.get("/login", async (req, reply) => {
      if (isLoggedIn(cfg, req)) return reply.redirect("/dashboard", 303);
      return page(reply, { title: "Log in", authed: false, flash: flashFrom(req) }, html`
        <div class="login card bk">
          <div class="brand"><span class="brand-mark" aria-hidden="true">${cfg.BUSINESS_NAME.slice(0, 1)}</span>${cfg.BUSINESS_NAME}<span class="brand-sub">Billing</span></div>
          <form method="post" action="/dashboard/login">
            <label for="password">Password</label>
            <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
            <p><button class="btn btn-primary" type="submit" style="width:100%;justify-content:center">Log in</button></p>
          </form>
        </div>`);
    });

    app.post<{ Body: { password?: string } }>("/login", async (req, reply) => {
      if (!sameOrigin(cfg, req)) return reply.code(403).send("Cross-site request blocked");
      if (throttle.blocked(clientIp(req))) return back(reply, "/dashboard/login", "err", "Too many attempts. Try again in 15 minutes.");
      if (!checkPassword(cfg, String(req.body?.password ?? ""))) {
        throttle.fail(clientIp(req));
        req.log.warn({ ip: clientIp(req) }, "dashboard login failed");
        return back(reply, "/dashboard/login", "err", "Wrong password.");
      }
      throttle.succeed(clientIp(req));
      setSession(cfg, reply);
      return reply.redirect("/dashboard", 303);
    });

    app.post("/logout", async (_req, reply) => {
      clearSession(cfg, reply);
      return reply.redirect("/dashboard/login", 303);
    });

    // ---------------------------------------------------------------- overview
    app.get("/", async (req, reply) => {
      const o = await overview(db, cfg);
      const failedCount = o.messages.dead ?? 0;
      const chart = barChart({
        title: "Collected per month (GHS), last 6 months",
        unit: "GHS",
        points: o.collectedByMonth.map((m) => ({ label: shortMonth(m.month), value: m.amount / 100, display: GHS(m.amount) })),
        caption: "Paystack payments plus payments you recorded by hand, by the date they were received.",
      });

      return page(reply, { title: "Overview", active: "overview", flash: flashFrom(req) }, html`
        <div class="page-head">
          <div><div class="eyebrow">Billing // Overview</div><h1>Overview</h1><div class="muted">${new Date().toLocaleDateString("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" })}</div></div>
          <form method="post" action="/dashboard/jobs/daily" data-confirm="Run billing now? Safe to repeat: nobody is billed or messaged twice.">
            <button class="btn" type="submit">Run billing check now</button>
          </form>
        </div>

        <div class="tiles">
          ${tile("Monthly recurring", GHS(o.mrrPesewas), `${o.activeClients} active client${o.activeClients === 1 ? "" : "s"}${o.pausedClients ? ` · ${o.pausedClients} paused` : ""}`)}
          ${tile(`Collected in ${periodLabel(o.thisMonth).split(" ")[0]}`, GHS(o.collectedThisMonth), o.mrrPesewas ? `${Math.round((o.collectedThisMonth / o.mrrPesewas) * 100)}% of monthly recurring` : undefined)}
          ${tile("Outstanding", GHS(o.outstandingPesewas), o.owingClients ? (o.owingClients === 1 ? "1 client owes" : `${o.owingClients} clients owe`) : "Everyone is paid up")}
          ${tile("Next billing", day(o.nextRun.date, tz), `${day(o.nextRun.date, tz, { weekday: "long" })} · ${o.nextRun.toBill} to bill · ${GHS(o.nextRun.amountPesewas)}${o.nextRun.prepaid ? ` · ${o.nextRun.prepaid} prepaid` : ""}`)}
        </div>

        <div class="grid-2">
          <div class="card bk"><h2>Collected per month · GHS · last 6 months</h2>${chart}</div>
          <div class="card bk">
            <h2>Needs attention</h2>
            ${o.attention.length === 0
              ? html`<div class="empty">${badge("good", "All clients are paid up")}</div>`
              : html`<ul class="list">${o.attention.map((a) => html`<li>
                  <div class="list-row"><a href="/dashboard/clients/${a.id}"><strong>${a.name}</strong></a><span class="num">${GHS(a.outstanding)}</span></div>
                  <div class="list-row">${clientStatus(true, a.months, cfg.MAX_UNPAID_MONTHS)}<span class="small muted">${periodsLabel(a.periods)}</span></div>
                </li>`)}</ul>`}
            ${o.overLimitClients ? html`<p class="small muted">Clients past ${cfg.MAX_UNPAID_MONTHS} unpaid months are flagged so you can talk to them or take the site down.</p>` : ""}
          </div>
        </div>

        <div class="grid-2" style="margin-top:16px">
          <div class="card bk">
            <h2>Recent payments</h2>
            ${o.recentPayments.length === 0 ? html`<div class="empty">No payments yet.</div>` : html`<div class="table-scroll"><table>
              <thead><tr><th>Client</th><th>Covers</th><th class="hide-sm">Method</th><th class="num">Amount</th><th class="hide-sm">Received</th></tr></thead>
              <tbody>${o.recentPayments.map((p) => html`<tr>
                <td><a href="/dashboard/clients/${p.client_id}">${p.name}</a></td>
                <td>${p.status === "mismatch" ? badge("critical", "Amount mismatch") : periodsLabel(p.periods ?? [])}</td>
                <td class="hide-sm">${p.method}</td><td class="num">${GHS(p.amount_pesewas)}</td><td class="hide-sm">${when(p.paid_at, tz)}</td></tr>`)}</tbody></table></div>`}
            <p><a href="/dashboard/payments">All payments →</a></p>
          </div>
          <div class="card bk">
            <h2>Messages (last 30 days)</h2>
            <dl class="kv">
              <dt>Sent</dt><dd>${o.messages.sent ?? 0}</dd>
              <dt>Queued</dt><dd>${(o.messages.pending ?? 0) + (o.messages.sending ?? 0)}</dd>
              <dt>Failed</dt><dd>${failedCount ? badge("critical", `${failedCount} failed`) : "0"}</dd>
              <dt>Last billing run</dt><dd>${o.lastRun ? when(o.lastRun.finished_at ?? o.lastRun.run_date, tz) : "Not run yet"}</dd>
            </dl>
            ${o.failedMessages.length ? html`<h2 style="margin-top:16px">Recent failures</h2><table><tbody>${o.failedMessages.map((m) => html`<tr>
              <td>${m.name ?? "You"}<div class="small muted">${KIND[m.kind] ?? m.kind} · ${CHANNEL[m.channel] ?? m.channel}</div></td>
              <td class="small muted">${(m.last_error ?? "").slice(0, 80)}</td></tr>`)}</tbody></table>
              <p><a href="/dashboard/messages?status=dead">Review failed messages →</a></p>` : ""}
          </div>
        </div>`);
    });

    app.post("/jobs/daily", async (_req, reply) => {
      const s = await daily.run();
      return back(reply, "/dashboard", "ok",
        `Billing check done for ${periodLabel(s.period)}: ${s.invoicesCreated} new bill(s), ${s.remindersQueued} reminder(s), ${s.overdueAlerts} overdue alert(s).`);
    });

    // ---------------------------------------------------------------- clients
    const channelChecks = (selected: string[]) => html`<div class="checks">${(["sms", "email", "whatsapp"] as const).map((c) => html`
      <label><input type="checkbox" name="channels" value="${c}" ${selected.includes(c) ? html`checked` : ""}> ${CHANNEL[c]}${enabled.has(c) ? "" : html` <span class="muted small">(not set up)</span>`}</label>`)}</div>`;

    const clientFields = (c: Partial<Client> | null, isCreate: boolean) => {
      const next = new Date().toLocaleDateString("en-CA", { timeZone: tz }).slice(0, 7);
      const tpl = (c?.message_templates ?? {}) as Record<string, string>;
      return html`<div class="form-grid">
        ${isCreate ? html`<div><label for="code">Code</label><input id="code" name="code" required pattern="[a-z0-9][a-z0-9-]{1,30}" placeholder="kofi-bakery">
          <div class="hint">Short ID used in payment references. Lowercase, digits, dashes.</div></div>` : ""}
        <div><label for="name">Client name</label><input id="name" name="name" required value="${c?.name ?? ""}"></div>
        <div><label for="phone">Phone</label><input id="phone" name="phone" value="${c?.phone ?? ""}" placeholder="024 123 4567"></div>
        <div><label for="email">Email</label><input id="email" name="email" type="email" value="${c?.email ?? ""}"></div>
        <div><label for="amount">Monthly amount (GHS)</label><input id="amount" name="monthly_amount_ghs" type="number" min="1" step="0.01" required value="${c?.monthly_amount_pesewas ? c.monthly_amount_pesewas / 100 : ""}"></div>
        <div><label for="start">First billed month</label><input id="start" name="billing_start_period" type="month" required value="${c?.billing_start_period ?? next}">
          <div class="hint">Their first bill goes out on the ${cfg.BILLING_DAY}th of this month.</div></div>
        <div class="full"><label>Send bills by</label>${channelChecks(c?.channels ?? ["sms", "email"])}
          <div class="hint">${cfg.DELIVERY_MODE === "all" ? "Messages go to every ticked channel that is set up." : "First ticked channel is used; the others are fallbacks."}</div></div>
        <div class="full"><label for="notes">Notes</label><textarea id="notes" name="notes">${c?.notes ?? ""}</textarea></div>
        <details class="full"><summary>Custom message text (optional)</summary>
          <p class="hint">Leave empty to use the default. Placeholders: {{name}}, {{amount}}, {{period}}, {{arrears}}, {{pay_url}}, {{outstanding}}, {{unpaid_periods}}, {{periods}}, {{reference}}, {{business}}. Applies to SMS and email.</p>
          ${(["bill", "reminder", "receipt"] as const).map((k) => html`<label for="tpl_${k}" style="margin-top:8px">${KIND[k]}</label><textarea id="tpl_${k}" name="tpl_${k}">${tpl[k] ?? ""}</textarea>`)}
        </details>
      </div>`;
    };

    app.get("/clients", async (req, reply) => {
      const clients = await clientList(db);
      return page(reply, { title: "Clients", active: "clients", flash: flashFrom(req) }, html`
        <div class="page-head"><div><div class="eyebrow">Billing // Clients</div><h1>Clients</h1><div class="muted">${clients.filter((c) => c.active).length} active · billed on the ${cfg.BILLING_DAY}th</div></div>
          <a class="btn btn-primary" href="/dashboard/clients/new">+ Add client</a></div>
        <div class="card bk flush table-scroll">${clients.length === 0 ? html`<div class="empty">No clients yet. <a href="/dashboard/clients/new">Add your first client</a>.</div>` : html`<table>
          <thead><tr><th>Client</th><th>Status</th><th class="num">Monthly</th><th class="num">Outstanding</th><th>Paid through</th><th>Channels</th></tr></thead>
          <tbody>${clients.map((c) => html`<tr>
            <td><a href="/dashboard/clients/${c.id}"><strong>${c.name}</strong></a><div class="small muted">${c.code}</div></td>
            <td>${clientStatus(c.active, c.unpaid_months, cfg.MAX_UNPAID_MONTHS)}</td>
            <td class="num">${GHS(c.monthly_amount_pesewas)}</td>
            <td class="num">${c.outstanding ? GHS(c.outstanding) : "—"}</td>
            <td>${c.unpaid_months === 0 && c.last_paid ? periodLabel(c.last_paid) : "—"}</td>
            <td class="small">${c.channels.map((ch) => CHANNEL[ch]).join(", ")}</td></tr>`)}</tbody></table>`}
        </div>`);
    });

    app.get("/clients/new", async (req, reply) =>
      page(reply, { title: "Add client", active: "clients", flash: flashFrom(req) }, html`
        <div class="page-head"><div><div class="eyebrow"><a href="/dashboard/clients">Clients</a> // New</div><h1>Add client</h1></div></div>
        <form class="card bk" method="post" action="/dashboard/clients"><h2>Client details</h2>${clientFields(null, true)}
          <p><button class="btn btn-primary" type="submit">Add client</button></p></form>`),
    );

    app.post<{ Body: Record<string, unknown> }>("/clients", async (req, reply) => {
      try {
        const c = await admin.createClient(clientForm(req.body ?? {}, true));
        return back(reply, `/dashboard/clients/${c.id}`, "ok", `${c.name} added. Their first bill goes out on the ${cfg.BILLING_DAY}th of ${periodLabel(c.billing_start_period)}.`);
      } catch (err) {
        return back(reply, "/dashboard/clients/new", "err", errorText(err));
      }
    });

    app.get<{ Params: { id: string } }>("/clients/:id", async (req, reply) => {
      if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send("Not found");
      const client = await getClient(db, req.params.id);
      if (!client) return reply.code(404).send("Not found");
      const d = await clientDetail(db, client.id);
      const unpaid = d.invoices.filter((i) => i.status === "unpaid");
      const outstanding = unpaid.reduce((s, i) => s + i.amount_pesewas, 0);
      const paidThrough = unpaid.length ? null : d.invoices.find((i) => i.status === "paid")?.period;
      const link = payUrl(cfg.PUBLIC_BASE_URL, client);

      return page(reply, { title: client.name, active: "clients", flash: flashFrom(req) }, html`
        <div class="page-head">
          <div><div class="eyebrow"><a href="/dashboard/clients">Clients</a> // ${client.code}</div><h1>${client.name}</h1>
            <div class="actions">${clientStatus(client.active, unpaid.length, cfg.MAX_UNPAID_MONTHS)}<span class="muted small">${client.code}</span></div></div>
        </div>
        <div class="tiles">
          ${tile("Monthly", GHS(client.monthly_amount_pesewas))}
          ${tile("Outstanding", outstanding ? GHS(outstanding) : "GHS 0", unpaid.length ? periodsLabel(unpaid.map((i) => i.period).reverse()) : undefined)}
          ${tile("Paid through", paidThrough ? periodLabel(paidThrough) : "—")}
          ${tile("Total paid", GHS(d.payments.filter((p) => p.status === "paid").reduce((s, p) => s + p.amount_pesewas, 0)), `${d.payments.length} payment(s)`)}
        </div>

        <div class="card bk">
          <h2>Payment link</h2>
          <div class="copy"><input id="paylink" readonly value="${link}"><button class="btn" type="button" data-copy="paylink">Copy</button>
            <a class="btn" href="${link}" target="_blank" rel="noopener">Open</a>
            <form class="inline" method="post" action="/dashboard/clients/${client.id}/rotate-pay-link" data-confirm="Make a new link? The old one will stop working.">
              <button class="btn" type="submit">New link</button></form></div>
          <p class="hint">Included in every bill and reminder. The client picks how many months to pay (up to ${cfg.MAX_PREPAID_MONTHS} ahead).</p>
        </div>

        <div class="card bk">
          <h2>Invoices</h2>
          ${d.invoices.length === 0 ? html`<div class="empty">No invoices yet. First bill: ${cfg.BILLING_DAY}th of ${periodLabel(client.billing_start_period)}.</div>` : html`<div class="table-scroll"><table>
            <thead><tr><th>Month</th><th>Status</th><th class="num">Amount</th><th class="hide-sm">Billed</th><th class="hide-sm">Paid</th><th></th></tr></thead>
            <tbody>${d.invoices.map((i) => html`<tr>
              <td>${periodLabel(i.period)}</td>
              <td>${invoiceStatus(i.status, i.status === "paid" && !i.issued_at)}</td>
              <td class="num">${GHS(i.amount_pesewas)}</td>
              <td class="hide-sm">${when(i.issued_at, tz)}</td>
              <td class="hide-sm">${i.paid_at ? html`${when(i.paid_at, tz)}<div class="small muted">${i.payment_reference ?? ""}</div>` : "—"}</td>
              <td>${i.status === "unpaid" ? html`<div class="actions">
                <form class="inline" method="post" action="/dashboard/invoices/${i.id}/mark-paid" data-confirm="Mark ${periodLabel(i.period)} as paid (cash/transfer)?">
                  <input type="hidden" name="client" value="${client.id}"><input type="hidden" name="note" value="recorded in dashboard">
                  <button class="btn btn-sm" type="submit">Mark paid</button></form>
                <form class="inline" method="post" action="/dashboard/invoices/${i.id}/void" data-confirm="Waive ${periodLabel(i.period)}? The client won't owe it.">
                  <input type="hidden" name="client" value="${client.id}"><button class="btn btn-sm btn-danger" type="submit">Waive</button></form>
              </div>` : ""}</td></tr>`)}</tbody></table></div>`}
        </div>

        <div class="grid-2">
          <div class="card bk"><h2>Messages</h2>${d.messages.length === 0 ? html`<div class="empty">No messages yet.</div>` : html`<div class="table-scroll"><table>
            <thead><tr><th>Message</th><th>Status</th><th>When</th></tr></thead>
            <tbody>${d.messages.map((m) => html`<tr>
              <td>${KIND[m.kind] ?? m.kind}<div class="small muted">${CHANNEL[m.channel] ?? m.channel} · ${m.recipient}</div></td>
              <td>${messageStatus(m.status)}${m.last_error && m.status !== "sent" ? html`<div class="small muted">${m.last_error.slice(0, 90)}</div>` : ""}</td>
              <td>${when(m.sent_at ?? m.created_at, tz)}</td></tr>`)}</tbody></table></div>`}</div>
          <div class="card bk"><h2>Payments</h2>${d.payments.length === 0 ? html`<div class="empty">No payments yet.</div>` : html`<table>
            <tbody>${d.payments.map((p) => html`<tr>
              <td>${p.status === "mismatch" ? badge("critical", "Amount mismatch") : periodsLabel(p.periods ?? [])}<div class="small muted">${p.method} · ${p.reference}</div></td>
              <td class="num">${GHS(p.amount_pesewas)}<div class="small muted">${when(p.paid_at, tz)}</div></td></tr>`)}</tbody></table>`}</div>
        </div>

        <form class="card bk" method="post" action="/dashboard/clients/${client.id}" style="margin-top:16px">
          <h2>Details</h2>
          ${clientFields(client, false)}
          <div class="checks" style="margin-top:12px"><label><input type="checkbox" name="active" ${client.active ? html`checked` : ""}> Active (untick to pause billing)</label></div>
          <p><button class="btn btn-primary" type="submit">Save changes</button></p>
          <p class="hint">A price change applies to future bills only.</p>
        </form>`);
    });

    app.post<{ Params: { id: string }; Body: Record<string, unknown> }>("/clients/:id", async (req, reply) => {
      if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send("Not found");
      const path = `/dashboard/clients/${req.params.id}`;
      try {
        await admin.updateClient(req.params.id, clientForm(req.body ?? {}, false));
        return back(reply, path, "ok", "Saved.");
      } catch (err) {
        return back(reply, path, "err", errorText(err));
      }
    });

    app.post<{ Params: { id: string } }>("/clients/:id/rotate-pay-link", async (req, reply) => {
      if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send("Not found");
      await admin.rotatePayLink(req.params.id);
      return back(reply, `/dashboard/clients/${req.params.id}`, "ok", "New payment link created. The old link no longer works.");
    });

    // ---------------------------------------------------------------- invoices
    const invoiceAction = (fn: (id: string, b: Record<string, string>) => Promise<unknown>, done: string) =>
      async (req: FastifyRequest<{ Params: { id: string }; Body: Record<string, string> }>, reply: FastifyReply) => {
        if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send("Not found");
        const client = req.body?.client;
        const path = client && z.string().uuid().safeParse(client).success ? `/dashboard/clients/${client}` : "/dashboard/clients";
        try {
          await fn(req.params.id, req.body ?? {});
          return back(reply, path, "ok", done);
        } catch (err) {
          return back(reply, path, "err", err instanceof NotFound ? "That invoice is no longer unpaid." : errorText(err));
        }
      };
    app.post("/invoices/:id/mark-paid", invoiceAction((id, b) => admin.markInvoicePaid(id, b.note), "Invoice marked as paid."));
    app.post("/invoices/:id/void", invoiceAction((id) => admin.voidInvoice(id), "Invoice waived."));

    // ---------------------------------------------------------------- payments
    app.get("/payments", async (req, reply) => {
      const rows = await paymentList(db);
      const total = rows.filter((p) => p.status === "paid").reduce((s, p) => s + p.amount_pesewas, 0);
      return page(reply, { title: "Payments", active: "payments", flash: flashFrom(req) }, html`
        <div class="page-head"><div><div class="eyebrow">Billing // Payments</div><h1>Payments</h1><div class="muted">${rows.length} payment(s) · ${GHS(total)} received</div></div></div>
        <div class="card bk flush table-scroll">${rows.length === 0 ? html`<div class="empty">No payments yet.</div>` : html`<table>
          <thead><tr><th>Received</th><th>Client</th><th>Covers</th><th>Method</th><th>Reference</th><th class="num">Amount</th></tr></thead>
          <tbody>${rows.map((p) => html`<tr>
            <td>${when(p.paid_at, tz)}</td><td><a href="/dashboard/clients/${p.client_id}">${p.name}</a></td>
            <td>${p.status === "mismatch" ? html`${badge("critical", "Amount mismatch, not applied")}
              <form class="inline" method="post" action="/dashboard/payments/${p.reference}/recheck"><button class="btn btn-sm" type="submit">Re-check with Paystack</button></form>` : periodsLabel(p.periods ?? [])}</td>
            <td>${p.method}</td><td class="small muted">${p.reference}</td><td class="num">${GHS(p.amount_pesewas)}</td></tr>`)}</tbody></table>`}
        </div>`);
    });

    app.post<{ Params: { reference: string } }>("/payments/:reference/recheck", async (req, reply) => {
      try {
        const result = await payments.confirm(req.params.reference, { recheck: true });
        const text: Record<string, [string, string]> = {
          paid: ["ok", "Payment confirmed and applied. The client's receipt is on its way."],
          already_processed: ["ok", "That payment was already applied."],
          mismatch: ["err", "Paystack still reports a different amount. Check the transaction in Paystack."],
          not_successful: ["err", "Paystack does not show this payment as successful."],
          unknown_reference: ["err", "Unknown payment reference."],
        };
        const [kind, msg] = text[result] ?? ["err", result];
        return back(reply, "/dashboard/payments", kind as "ok" | "err", msg);
      } catch (err) {
        return back(reply, "/dashboard/payments", "err", errorText(err));
      }
    });

    // ---------------------------------------------------------------- messages
    app.get<{ Querystring: { status?: string } }>("/messages", async (req, reply) => {
      const status = ["pending", "sent", "dead"].includes(req.query.status ?? "") ? req.query.status! : null;
      const rows = await messageList(db, status);
      const tab = (s: string | null, label: string) =>
        html`<a class="${status === s ? "active" : ""}" href="/dashboard/messages${s ? `?status=${s}` : ""}">${label}</a>`;
      return page(reply, { title: "Messages", active: "messages", flash: flashFrom(req) }, html`
        <div class="page-head"><div><div class="eyebrow">Billing // Messages</div><h1>Messages</h1><div class="muted">Bills, reminders, receipts and alerts to you. Failed messages are retried automatically ${cfg.MESSAGE_MAX_ATTEMPTS} times.</div></div></div>
        <div class="tabs">${tab(null, "All")}${tab("pending", "Queued")}${tab("sent", "Sent")}${tab("dead", "Failed")}</div>
        <div class="card bk flush table-scroll">${rows.length === 0 ? html`<div class="empty">Nothing here.</div>` : html`<table>
          <thead><tr><th>Created</th><th>To</th><th>Message</th><th>Status</th><th class="num">Attempts</th><th></th></tr></thead>
          <tbody>${rows.map((m) => html`<tr>
            <td>${when(m.created_at, tz)}</td>
            <td>${m.client_id ? html`<a href="/dashboard/clients/${m.client_id}">${m.name}</a>` : "You"}<div class="small muted">${m.recipient}</div></td>
            <td>${KIND[m.kind] ?? m.kind}<div class="small muted">${CHANNEL[m.channel] ?? m.channel}</div></td>
            <td>${messageStatus(m.status)}${m.last_error && m.status !== "sent" ? html`<div class="small muted">${m.last_error.slice(0, 120)}</div>` : ""}</td>
            <td class="num">${m.attempts}</td>
            <td>${m.status === "dead" ? html`<form class="inline" method="post" action="/dashboard/messages/${m.id}/retry"><button class="btn btn-sm" type="submit">Retry</button></form>` : ""}</td>
          </tr>`)}</tbody></table>`}
        </div>`);
    });

    app.post<{ Params: { id: string } }>("/messages/:id/retry", async (req, reply) => {
      if (!/^\d{1,18}$/.test(req.params.id)) return reply.code(404).send("Not found");
      try {
        await admin.retryMessage(req.params.id);
        return back(reply, "/dashboard/messages", "ok", "Message queued to send again.");
      } catch (err) {
        return back(reply, "/dashboard/messages", "err", errorText(err));
      }
    });
  };
