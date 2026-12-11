/**
 * End-to-end tests against a real Postgres. Run with:
 *   TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/billing_test npm test
 * The database is wiped before the run. Skipped when TEST_DATABASE_URL is not set.
 */
import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { createPool, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { DailyJob } from "../src/jobs/daily.js";
import { OutboxWorker } from "../src/messaging/outbox.js";
import { PermanentError, type Channel, type Provider } from "../src/messaging/providers.js";
import { Payments } from "../src/payments.js";
import type { PaystackApi, PaystackTransaction } from "../src/paystack/client.js";
import { buildServer } from "../src/http/server.js";
import type { Rendered } from "../src/domain/templates.js";
import { newPayToken } from "../src/clients.js";
import { AdminService } from "../src/admin-service.js";

const url = process.env.TEST_DATABASE_URL;
const SECRET = "sk_test_secret";

class FakePaystack implements PaystackApi {
  txs = new Map<string, PaystackTransaction>();
  initialized: { reference: string; amountPesewas: number }[] = [];
  async initialize(i: { reference: string; amountPesewas: number }) {
    this.initialized.push(i);
    return { authorizationUrl: `https://checkout.paystack.test/${i.reference}` };
  }
  async verify(reference: string) {
    return this.txs.get(reference) ?? null;
  }
  succeed(reference: string, amount: number, requested_amount?: number) {
    this.txs.set(reference, { id: Math.floor(Math.random() * 1e9), status: "success", reference, amount, requested_amount, currency: "GHS" });
  }
}

class RecordingProvider implements Provider {
  sent: { to: string; msg: Rendered }[] = [];
  failWith: Error | null = null;
  async send(to: string, msg: Rendered) {
    if (this.failWith) throw this.failWith;
    this.sent.push({ to, msg });
    return { id: `id-${this.sent.length}` };
  }
}

const quietLog = { info: () => {}, warn: () => {} };

describe.skipIf(!url)("billing flow (Postgres)", () => {
  let db: Db;
  let cfg: Config;
  let paystack: FakePaystack;
  let providers: Record<Channel, RecordingProvider>;
  let now: Date;
  let payments: Payments;
  let daily: DailyJob;
  let outbox: OutboxWorker;

  beforeAll(async () => {
    cfg = loadConfig({
      DATABASE_URL: url!,
      PUBLIC_BASE_URL: "https://billing.test/",
      ADMIN_TOKEN: "x".repeat(32),
      PAYSTACK_SECRET_KEY: SECRET,
      BUSINESS_NAME: "Acme Hosting",
      ADMIN_CHANNEL: "console",
      ADMIN_RECIPIENT: "me",
      MESSAGING_DRY_RUN: "true", // providers are fakes; this just marks every channel as available
      DELIVERY_MODE: "first",
      DASHBOARD_PASSWORD: "correct horse battery",
    });
    db = createPool(url!);
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(db, () => {});
  });

  afterAll(async () => {
    await db?.end();
  });

  beforeEach(async () => {
    await db.query("TRUNCATE clients, invoices, payment_intents, webhook_events, messages, job_runs CASCADE");
    now = new Date("2026-12-28T09:00:00Z");
    paystack = new FakePaystack();
    providers = { whatsapp: new RecordingProvider(), sms: new RecordingProvider(), email: new RecordingProvider(), console: new RecordingProvider() };
    payments = new Payments(db, cfg, paystack, () => now);
    daily = new DailyJob(db, cfg);
    outbox = new OutboxWorker(db, cfg, providers, quietLog);
  });

  async function addClient(code: string, amountGhs: number, channels: Channel[] = ["whatsapp", "sms"], start = "2026-12") {
    const { rows } = await db.query(
      `INSERT INTO clients (code, name, email, phone, channels, monthly_amount_pesewas, billing_start_period, pay_token)
       VALUES ($1, $2, $3, '233241234567', $4, $5, $6, $7) RETURNING *`,
      [code, code.toUpperCase(), `${code}@example.com`, channels, amountGhs * 100, start, newPayToken()],
    );
    return rows[0];
  }

  const drain = async () => { while ((await outbox.processBatch()) > 0) { /* */ } };
  const count = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, params)).rows[0].n);

  it("bills every active client once on the 28th, even when run repeatedly", async () => {
    await addClient("alpha", 250);
    await addClient("beta", 150);
    await addClient("gamma", 150);
    await addClient("future", 150, ["whatsapp"], "2027-02");

    expect((await daily.run(now)).invoicesCreated).toBe(3);
    expect((await daily.run(now)).invoicesCreated).toBe(0);
    await drain();
    await daily.run(now);
    await drain();

    expect(providers.whatsapp.sent).toHaveLength(3);
    const alpha = providers.whatsapp.sent.find((s) => s.msg.text.includes("ALPHA"))!;
    expect(alpha.msg.text).toContain("GHS 250");
    expect(alpha.msg.text).toContain("December 2026");
    expect(alpha.msg.text).toMatch(/https:\/\/billing\.test\/pay\/[\w-]+/);
  });

  it("does nothing before the billing day, and catches up after a missed 28th", async () => {
    await addClient("alpha", 250, ["whatsapp"], "2026-11");
    expect((await daily.run(new Date("2026-12-27T09:00:00Z"))).period).toBe("2026-11");
    expect(await count(`SELECT count(*) n FROM invoices`)).toBe(1); // November (start period) catch-up
    expect((await daily.run(new Date("2027-01-03T09:00:00Z"))).invoicesCreated).toBe(1); // December, server was down on the 28th
  });

  it("pays arrears first, then prepays up to 3 months ahead; processing is idempotent", async () => {
    const c = await addClient("alpha", 250, ["email"], "2026-11");
    await daily.run(new Date("2026-11-28T09:00:00Z"));
    await daily.run(now); // Nov + Dec unpaid

    const page = buildServer({ db, cfg, payments, daily, admin: new AdminService(db, cfg) }, { logger: false });
    const view = await page.inject({ url: `/pay/${c.pay_token}` });
    expect(view.statusCode).toBe(200);
    expect(view.body).toContain("GHS 500");
    // 2 unpaid + 3 ahead
    expect(view.body.match(/name="months"/g)).toHaveLength(5);
    const tooMany = await page.inject({ method: "POST", url: `/pay/${c.pay_token}`, payload: "months=6", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(tooMany.statusCode).toBe(303);
    expect(tooMany.headers.location).toContain(`/pay/${c.pay_token}?err=`);

    const res = await page.inject({ method: "POST", url: `/pay/${c.pay_token}`, payload: "months=4", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(res.statusCode).toBe(303);
    const { reference, amountPesewas } = paystack.initialized[0]!;
    expect(amountPesewas).toBe(4 * 25000);
    expect(res.headers.location).toBe(`https://checkout.paystack.test/${reference}`);

    // Not paid yet
    expect(await payments.confirm(reference)).toBe("not_successful");
    paystack.succeed(reference, amountPesewas);

    // Webhook and callback race each other, plus a webhook retry
    const results = await Promise.all([payments.confirm(reference), payments.confirm(reference), payments.confirm(reference)]);
    expect(results.filter((r) => r === "paid")).toHaveLength(1);
    expect(await payments.confirm(reference)).toBe("already_processed");

    const inv = await db.query(`SELECT period, status, payment_reference FROM invoices ORDER BY period`);
    expect(inv.rows).toEqual([
      { period: "2026-11", status: "paid", payment_reference: reference },
      { period: "2026-12", status: "paid", payment_reference: reference },
      { period: "2027-01", status: "paid", payment_reference: reference },
      { period: "2027-02", status: "paid", payment_reference: reference },
    ]);
    expect(await count(`SELECT count(*) n FROM messages WHERE kind = 'receipt'`)).toBe(1);

    // Prepaid months are not billed when their 28th comes round, and the cap now allows 1 more month
    expect((await daily.run(new Date("2027-01-28T09:00:00Z"))).invoicesCreated).toBe(0);
    const later = await page.inject({ url: `/pay/${c.pay_token}` });
    expect(later.body).toContain("You're all paid up");
    expect(later.body).toContain("paid through February 2027");

    const callback = await page.inject({ url: `/pay/callback?reference=${reference}` });
    expect(callback.body).toContain("Payment received");
    expect(callback.body).toContain("Thank you, ALPHA.");
    expect(callback.body).toContain("GHS 1,000");
    expect(callback.body).not.toContain(reference);
    await page.close();
  });

  it("rejects payments whose amount does not match and alerts the admin", async () => {
    const c = await addClient("alpha", 250);
    await daily.run(now);
    await payments.startCheckout(c, 1);
    const { reference } = paystack.initialized[0]!;
    paystack.succeed(reference, 100);
    expect(await payments.confirm(reference)).toBe("mismatch");
    expect(await payments.confirm(reference)).toBe("already_processed");
    expect(await count(`SELECT count(*) n FROM invoices WHERE status = 'unpaid'`)).toBe(1);
    expect(await count(`SELECT count(*) n FROM messages WHERE event_key = $1`, [`admin:mismatch:${reference}`])).toBe(1);
  });

  it("accepts a payment where the customer also paid Paystack's fee", async () => {
    const c = await addClient("alpha", 5);
    await daily.run(now);
    await payments.startCheckout(c, 1);
    const { reference } = paystack.initialized[0]!;
    paystack.succeed(reference, 510, 500); // GHS 5 bill + GHS 0.10 fee passed to the customer
    expect(await payments.confirm(reference)).toBe("paid");
    expect(await count(`SELECT count(*) n FROM invoices WHERE status = 'unpaid'`)).toBe(0);
    const receipt = await db.query<{ vars: { amount: string } }>(`SELECT vars FROM messages WHERE kind = 'receipt' LIMIT 1`);
    expect(receipt.rows[0]!.vars.amount).toBe("5");
  });

  it("re-checks a payment that was flagged as a mismatch and applies it once", async () => {
    const c = await addClient("alpha", 5);
    await daily.run(now);
    await payments.startCheckout(c, 1);
    const { reference } = paystack.initialized[0]!;
    await db.query(`UPDATE payment_intents SET status = 'mismatch' WHERE reference = $1`, [reference]);
    paystack.succeed(reference, 510, 500);
    expect(await payments.confirm(reference)).toBe("already_processed"); // webhooks never reopen it
    expect(await payments.confirm(reference, { recheck: true })).toBe("paid");
    expect(await payments.confirm(reference, { recheck: true })).toBe("already_processed");
    expect(await count(`SELECT count(*) n FROM invoices WHERE status = 'unpaid'`)).toBe(0);
    expect(await count(`SELECT count(*) n FROM messages WHERE kind = 'receipt'`)).toBe(1);
  });

  it("sends one reminder per schedule step and alerts admin after more than 2 unpaid months", async () => {
    await addClient("alpha", 250, ["whatsapp"], "2026-10");
    await daily.run(new Date("2026-10-28T09:00:00Z"));
    await daily.run(new Date("2026-11-28T09:00:00Z"));
    await db.query(`UPDATE invoices SET issued_at = '2026-11-28T09:00:00Z' WHERE period = '2026-11'`);

    const day3 = new Date("2026-12-01T09:00:00Z");
    expect((await daily.run(day3)).remindersQueued).toBe(1);
    expect((await daily.run(day3)).remindersQueued).toBe(0);
    expect((await daily.run(new Date("2026-12-02T09:00:00Z"))).remindersQueued).toBe(0);
    expect((await daily.run(new Date("2026-12-05T09:00:00Z"))).remindersQueued).toBe(1); // day 7
    const reminder = await db.query(`SELECT vars FROM messages WHERE kind = 'reminder' ORDER BY id LIMIT 1`);
    expect(reminder.rows[0].vars.outstanding).toBe("500");
    expect(reminder.rows[0].vars.unpaid_periods).toBe("October 2026, November 2026");

    // Two unpaid months: allowed, no alert. Third: alert once.
    expect((await daily.run(now)).overdueAlerts).toBe(1);
    expect((await daily.run(now)).overdueAlerts).toBe(0);
  });

  it("retries transient failures with backoff, then falls back to the next channel", async () => {
    await addClient("alpha", 250, ["whatsapp", "sms"]);
    await daily.run(now);
    providers.whatsapp.failWith = new Error("timeout");

    await outbox.processBatch();
    let m = (await db.query(`SELECT * FROM messages WHERE channel = 'whatsapp'`)).rows[0];
    expect(m).toMatchObject({ status: "pending", attempts: 1, last_error: "timeout" });
    expect(m.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 50_000);

    // Pretend the backoff elapsed, repeatedly, until attempts run out
    for (let i = 0; i < 4; i++) {
      await db.query(`UPDATE messages SET next_attempt_at = now() WHERE channel = 'whatsapp'`);
      await outbox.processBatch();
    }
    m = (await db.query(`SELECT * FROM messages WHERE channel = 'whatsapp'`)).rows[0];
    expect(m).toMatchObject({ status: "dead", attempts: 5 });

    await drain();
    expect(providers.sms.sent).toHaveLength(1);
    expect(providers.sms.sent[0]!.msg.text).toContain("GHS 250");
  });

  it("gives up immediately on permanent errors and alerts admin when every channel fails", async () => {
    await addClient("alpha", 250, ["whatsapp"]);
    await daily.run(now);
    providers.whatsapp.failWith = new PermanentError("invalid number");
    await drain();
    expect((await db.query(`SELECT status, attempts FROM messages WHERE channel = 'whatsapp'`)).rows[0]).toEqual({ status: "dead", attempts: 1 });
    expect(providers.console.sent.map((s) => s.msg.subject)).toEqual(["[Billing] Message could not be delivered"]);
  });

  it("reclaims a message whose sender crashed mid-send after the lease expires", async () => {
    await addClient("alpha", 250, ["sms"]);
    await daily.run(now);
    await db.query(`UPDATE messages SET status = 'sending', attempts = 1, locked_until = now() + interval '1 minute'`);
    expect(await outbox.processBatch()).toBe(0);
    await db.query(`UPDATE messages SET locked_until = now() - interval '1 second'`);
    expect(await outbox.processBatch()).toBe(1);
    expect(providers.sms.sent).toHaveLength(1);
  });

  it("verifies Paystack webhook signatures and processes charge.success", async () => {
    const c = await addClient("alpha", 250);
    await daily.run(now);
    await payments.startCheckout(c, 1);
    const { reference } = paystack.initialized[0]!;
    paystack.succeed(reference, 25000);

    const app = buildServer({ db, cfg, payments, daily, admin: new AdminService(db, cfg) }, { logger: false });
    const body = JSON.stringify({ event: "charge.success", data: { reference, amount: 999999 } });
    const sig = createHmac("sha512", SECRET).update(body).digest("hex");

    const bad = await app.inject({ method: "POST", url: "/webhooks/paystack", payload: body, headers: { "content-type": "application/json", "x-paystack-signature": "nope" } });
    expect(bad.statusCode).toBe(401);

    const send = () => app.inject({ method: "POST", url: "/webhooks/paystack", payload: body, headers: { "content-type": "application/json", "x-paystack-signature": sig } });
    expect((await send()).json()).toEqual({ ok: true, result: "paid" });
    expect((await send()).json()).toEqual({ ok: true, result: "already_processed" });
    expect(await count(`SELECT count(*) n FROM invoices WHERE status = 'paid'`)).toBe(1);

    const other = JSON.stringify({ event: "charge.success", data: { reference: "some-other-product-123" } });
    const res = await app.inject({ method: "POST", url: "/webhooks/paystack", payload: other, headers: { "content-type": "application/json", "x-paystack-signature": createHmac("sha512", SECRET).update(other).digest("hex") } });
    expect(res.json()).toEqual({ ok: true, result: "unknown_reference" });
    await app.close();
  });

  it("scheduler runs the daily job once per day after the run hour, and drains the outbox", async () => {
    const { Scheduler } = await import("../src/jobs/scheduler.js");
    await addClient("alpha", 250, ["sms"]);
    const log = { info: () => {}, error: () => {} } as never;
    const scheduler = new Scheduler(db, cfg, daily, outbox, log);
    await scheduler.tick(new Date("2026-12-28T08:59:00Z"));
    expect(await count(`SELECT count(*) n FROM invoices`)).toBe(0);
    await scheduler.tick(new Date("2026-12-28T09:00:00Z"));
    await scheduler.tick(new Date("2026-12-28T15:00:00Z"));
    expect(await count(`SELECT count(*) n FROM job_runs`)).toBe(1);
    expect(providers.sms.sent).toHaveLength(1);
  });

  it("protects admin routes and creates clients with normalised phones", async () => {
    const app = buildServer({ db, cfg, payments, daily, admin: new AdminService(db, cfg) }, { logger: false });
    expect((await app.inject({ url: "/admin/clients" })).statusCode).toBe(401);
    const auth = { authorization: `Bearer ${"x".repeat(32)}` };
    const created = await app.inject({
      method: "POST", url: "/admin/clients", headers: auth,
      payload: { code: "kofi-bakery", name: "Kofi Bakery", phone: "024 123 4567", channels: ["whatsapp", "email"], email: "kofi@example.com", monthly_amount_ghs: 150, billing_start_period: "2026-12" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ phone: "233241234567", monthly_amount_pesewas: 15000 });
    expect(created.json().pay_url).toMatch(/^https:\/\/billing\.test\/pay\//);
    const dup = await app.inject({ method: "POST", url: "/admin/clients", headers: auth, payload: { code: "kofi-bakery", name: "x", monthly_amount_ghs: 1, billing_start_period: "2026-12" } });
    expect(dup.statusCode).toBe(409);
    const bad = await app.inject({ method: "POST", url: "/admin/clients", headers: auth, payload: { code: "x!", name: "x", monthly_amount_ghs: -1, billing_start_period: "2026-13" } });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it("DELIVERY_MODE=all sends on every channel; unconfigured channels are skipped", async () => {
    await addClient("alpha", 250, ["whatsapp", "sms", "email"]);
    const smsAndEmailOnly = loadConfig({
      DATABASE_URL: url!, PUBLIC_BASE_URL: "https://billing.test", ADMIN_TOKEN: "x".repeat(32), PAYSTACK_SECRET_KEY: SECRET,
      BUSINESS_NAME: "Acme Hosting", DELIVERY_MODE: "all", MESSAGING_DRY_RUN: "false",
      ARKESEL_API_KEY: "k", ARKESEL_SENDER_ID: "Acme", SMTP_URL: "smtp://localhost", EMAIL_FROM: "a@b.c",
    });
    const job = new DailyJob(db, smsAndEmailOnly);
    await job.run(now);
    const w = new OutboxWorker(db, smsAndEmailOnly, providers, quietLog);
    while ((await w.processBatch()) > 0) { /* */ }
    expect(providers.whatsapp.sent).toHaveLength(0);
    expect(providers.sms.sent).toHaveLength(1);
    expect(providers.email.sent).toHaveLength(1);
    expect(providers.email.sent[0]!.msg.subject).toBe("Acme Hosting: your hosting bill for December 2026");

    // One channel failing permanently while the other delivered: no admin alert
    await db.query("TRUNCATE messages");
    providers.sms.failWith = new PermanentError("bad number");
    await db.query("UPDATE invoices SET issued_at = $1", [new Date("2026-12-28T09:00:00Z")]);
    await job.run(new Date("2027-01-01T09:00:00Z")); // day-3 reminder
    while ((await w.processBatch()) > 0) { /* */ }
    expect(providers.email.sent.map((s) => s.msg.subject)).toContain("Acme Hosting: payment reminder");
    expect(await count(`SELECT count(*) n FROM messages WHERE kind = 'admin_alert'`)).toBe(0);
  });

  describe("dashboard", () => {
    const form = (data: Record<string, string | string[]>) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(data)) for (const x of [v].flat()) p.append(k, x);
      return p.toString();
    };
    const formHeaders = (cookie?: string) => ({ "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) });

    async function login(app: ReturnType<typeof buildServer>) {
      const res = await app.inject({ method: "POST", url: "/dashboard/login", payload: form({ password: "correct horse battery" }), headers: formHeaders() });
      expect(res.statusCode).toBe(303);
      const set = String(res.headers["set-cookie"]);
      expect(set).toContain("HttpOnly");
      expect(set).toContain("SameSite=Strict");
      expect(set).toContain("Secure");
      return set.split(";")[0]!;
    }

    it("requires login, rejects wrong passwords and cross-site posts", async () => {
      const app = buildServer({ db, cfg, payments, daily, admin: new AdminService(db, cfg) }, { logger: false });
      const anon = await app.inject({ url: "/dashboard" });
      expect(anon.statusCode).toBe(303);
      expect(anon.headers.location).toBe("/dashboard/login");
      expect((await app.inject({ method: "POST", url: "/dashboard/jobs/daily" })).statusCode).toBe(401);

      const wrong = await app.inject({ method: "POST", url: "/dashboard/login", payload: form({ password: "nope" }), headers: formHeaders() });
      expect(wrong.headers.location).toContain("err=");
      expect(wrong.headers["set-cookie"]).toBeUndefined();

      const cookie = await login(app);
      expect((await app.inject({ url: "/dashboard", headers: { cookie } })).statusCode).toBe(200);
      expect((await app.inject({ url: "/dashboard", headers: { cookie: "billing_session=v1.9999999999999.forged" } })).statusCode).toBe(303);

      const csrf = await app.inject({ method: "POST", url: "/dashboard/jobs/daily", headers: { cookie, origin: "https://evil.example" } });
      expect(csrf.statusCode).toBe(403);
      await app.close();
    });

    it("throttles logins by the visitor's real IP behind Cloudflare, without trusting spoofed headers", async () => {
      const app = buildServer({ db, cfg, payments, daily, admin: new AdminService(db, cfg) }, { logger: false });
      const EDGE = "172.70.1.1"; // a Cloudflare edge, as Traefik reports it
      const attempt = (headers: Record<string, string>, password = "wrong") =>
        app.inject({ method: "POST", url: "/dashboard/login", payload: form({ password }), headers: { ...formHeaders(), ...headers } });
      const viaEdge = (visitor: string) => ({ "x-forwarded-for": `9.9.9.9, ${EDGE}`, "cf-connecting-ip": visitor });

      for (let i = 0; i < 10; i++) await attempt(viaEdge("41.66.0.1"));
      expect((await attempt(viaEdge("41.66.0.1"), "correct horse battery")).headers.location).toContain("Too%20many");
      // Another visitor on the same Cloudflare edge is not locked out by the attacker.
      expect((await attempt(viaEdge("41.66.0.2"), "correct horse battery")).headers["set-cookie"]).toBeDefined();

      // Without a Cloudflare hop, CF-Connecting-IP and earlier X-Forwarded-For entries are ignored,
      // so rotating them doesn't buy fresh attempts.
      for (let i = 0; i < 10; i++) {
        await attempt({ "x-forwarded-for": `10.0.0.${i}, 203.0.113.9`, "cf-connecting-ip": `10.1.0.${i}` });
      }
      expect((await attempt({ "x-forwarded-for": "203.0.113.9", "cf-connecting-ip": "10.9.9.9" }, "correct horse battery")).headers.location)
        .toContain("Too%20many");
      await app.close();
    });

    it("sends a strict Content-Security-Policy whose script hash matches the page's own script", async () => {
      const app = buildServer({ db, cfg, payments, daily, admin: new AdminService(db, cfg) }, { logger: false });
      const c = await addClient("alpha", 250);
      for (const url of ["/dashboard/login", `/pay/${c.pay_token}`]) {
        const res = await app.inject({ url });
        const csp = String(res.headers["content-security-policy"]);
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        const script = res.body.match(/<script>([\s\S]*?)<\/script>/)![1]!;
        const hash = createHash("sha256").update(script, "utf8").digest("base64");
        expect(csp).toContain(`script-src 'sha256-${hash}'`);
      }
      await app.close();
    });

    it("shows the overview, adds a client from the form, and records a cash payment", async () => {
      const app = buildServer({ db, cfg, payments, daily, admin: new AdminService(db, cfg) }, { logger: false });
      const cookie = await login(app);

      const created = await app.inject({
        method: "POST", url: "/dashboard/clients", headers: { ...formHeaders(cookie), origin: "https://billing.test" },
        payload: form({ code: "Kofi-Bakery", name: "Kofi <Bakery>", phone: "024 123 4567", email: "", monthly_amount_ghs: "150",
          billing_start_period: "2026-12", channels: ["sms", "email"], notes: "", tpl_bill: "Hi {{name}}, pay {{amount}}: {{pay_url}}" }),
      });
      expect(created.statusCode).toBe(303);
      expect(created.headers.location).toMatch(/^\/dashboard\/clients\/[0-9a-f-]{36}\?ok=/);
      const client = (await db.query(`SELECT * FROM clients WHERE code = 'kofi-bakery'`)).rows[0];
      expect(client).toMatchObject({ phone: "233241234567", email: null, channels: ["sms", "email"], monthly_amount_pesewas: 15000,
        message_templates: { bill: "Hi {{name}}, pay {{amount}}: {{pay_url}}" } });

      const invalid = await app.inject({ method: "POST", url: "/dashboard/clients", headers: formHeaders(cookie),
        payload: form({ code: "x", name: "", monthly_amount_ghs: "-5", billing_start_period: "nope", channels: "sms" }) });
      expect(invalid.headers.location).toContain("/dashboard/clients/new?err=");

      await daily.run(now);
      const overviewPage = await app.inject({ url: "/dashboard", headers: { cookie } });
      expect(overviewPage.body).toContain("Kofi &lt;Bakery&gt;"); // escaped
      expect(overviewPage.body).not.toContain("Kofi <Bakery>");
      expect(overviewPage.body).toContain("1 month unpaid");
      expect(overviewPage.body).toContain("Collected per month");

      const detail = await app.inject({ url: `/dashboard/clients/${client.id}`, headers: { cookie } });
      expect(detail.statusCode).toBe(200);
      expect(detail.body).toContain(`https://billing.test/pay/${client.pay_token}`);
      const invoice = (await db.query(`SELECT id FROM invoices WHERE client_id = $1`, [client.id])).rows[0];
      const paid = await app.inject({ method: "POST", url: `/dashboard/invoices/${invoice.id}/mark-paid`, headers: formHeaders(cookie),
        payload: form({ client: client.id, note: "cash" }) });
      expect(paid.headers.location).toContain(`/dashboard/clients/${client.id}?ok=`);
      expect((await db.query(`SELECT status FROM invoices WHERE id = $1`, [invoice.id])).rows[0].status).toBe("paid");

      for (const path of ["/dashboard/clients", "/dashboard/payments", "/dashboard/messages", "/dashboard/messages?status=dead", "/dashboard/clients/new"]) {
        const r = await app.inject({ url: path, headers: { cookie } });
        expect(r.statusCode, path).toBe(200);
      }
      const payPage = await app.inject({ url: "/dashboard/payments", headers: { cookie } });
      expect(payPage.body).toContain("Manual");
      expect(payPage.body).toContain("GHS 150");

      const edit = await app.inject({ method: "POST", url: `/dashboard/clients/${client.id}`, headers: formHeaders(cookie),
        payload: form({ name: "Kofi Bakery", phone: "0241234567", email: "kofi@example.com", monthly_amount_ghs: "200",
          billing_start_period: "2026-12", channels: "email" }) });
      expect(edit.headers.location).toContain("?ok=");
      expect((await db.query(`SELECT active, monthly_amount_pesewas, channels FROM clients WHERE id = $1`, [client.id])).rows[0])
        .toEqual({ active: false, monthly_amount_pesewas: 20000, channels: ["email"] });
      await app.close();
    });
  });
});
