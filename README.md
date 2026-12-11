# billing-api

[![CI](https://github.com/kev-69/billing-api/actions/workflows/ci.yml/badge.svg)](https://github.com/kev-69/billing-api/actions/workflows/ci.yml)
[![CodeQL](https://github.com/kev-69/billing-api/actions/workflows/codeql.yml/badge.svg)](https://github.com/kev-69/billing-api/actions/workflows/codeql.yml)

Monthly billing for hosted client sites. It bills each client on the 28th of every month and sends the bill by WhatsApp, SMS or email. Clients pay through Paystack (Mobile Money or card) and get reminders until they've paid. You get an alert when a client goes more than 2 months without paying.

**Security:** see [SECURITY.md](SECURITY.md) for the threat model, the controls behind each entry point, and known residual risks. CI runs tests against real Postgres, plus `npm audit`, gitleaks, Trivy and CodeQL.

## How it works

| What | When |
|---|---|
| Bill generated and sent | The 28th at 09:00 Africa/Accra. If the server was down, it catches up on the next run. |
| Reminders | 3, 7 and 14 days after the bill (`REMINDER_DAYS`). One per client, covering everything they owe. |
| Skipping | A client "skips" a month simply by not paying. 1–2 unpaid months in a row are allowed; the site stays up. |
| Overdue alert to you | The client has more than 2 consecutive unpaid months (`MAX_UNPAID_MONTHS`). Sent once per new unpaid month. You decide whether to take the site down. |
| Paying | Each client has a private link, `/pay/<token>`, included in every message. They choose how many months to pay: arrears first, then up to 3 months ahead (`MAX_PREPAID_MONTHS`). |
| Prepaid months | Marked paid in advance; no bill is sent for them. |
| Receipt | Sent automatically once Paystack confirms the payment. |

### Reliability guarantees

- **No duplicate bills or invoices.** There is exactly one invoice per client per month (`UNIQUE (client_id, period)`). The daily job can run any number of times.
- **No duplicate messages.** Every message has an idempotency key, for example `bill:<invoice>:whatsapp`, `reminder:<invoice>:7:sms` or `receipt:<reference>:email`. Queuing the same message twice does nothing.
- **Idempotent payments.** A payment is applied only when its intent moves from `pending` to `paid`. That happens in one transaction, with the client row locked. Webhook retries, page reloads on the callback and a webhook racing the callback are all safe.
- **Amounts come from Paystack, not the webhook.** Every webhook signature is checked (HMAC-SHA512), and the amount is then re-verified with Paystack's API. If the amount is wrong, the payment is not applied and you get an alert.
- **Messages are retried.** Temporary failures are retried after 1 min, 5 min, 30 min and 2 h. Permanent failures, such as a bad number or a rejected template, stop retrying straight away. A message that fails completely is sent on the client's next channel, for example WhatsApp → SMS. If every channel fails, you get an alert.
- **Crash-safe sending.** Messages are claimed with a 5-minute lease. If the process dies mid-send, the message is picked up again.
  - Caveat: if a provider accepted the message just before the crash, the client could get it twice. That is rare, and it's the normal "at least once" trade-off.
- **Other Paystack payments are ignored.** References this service didn't create are logged and skipped, so it can share a Paystack account with your other projects.

## Dashboard

Open `https://<your-billing-domain>/dashboard` and log in with `DASHBOARD_PASSWORD`, or with `ADMIN_TOKEN` if that's not set. It works on a phone too.

- **Overview**
  - Totals: monthly recurring, collected this month, outstanding, and the next billing date with how many clients will be billed.
  - A 6-month chart of money collected.
  - Clients who need attention, recent payments, and whether messages are being delivered.
  - A "Run billing check now" button, which is safe to press any time.
- **Clients:** each client's status, outstanding balance and how far they've paid. Here you can:
  - add clients and edit their details, including custom message text
  - pause billing for a client
  - copy their payment link or make a new one
  - mark a month paid (cash or transfer) or waive it
- **Payments:** every Paystack and manual payment.
- **Messages:** every bill, reminder, receipt and alert, with a Retry button for failed ones.

Logins last 7 days, in a secure cookie that can't be used from another site. After 10 wrong passwords, an IP is locked out for 15 minutes.

## Deploy on Coolify

1. **Database.** In your Coolify project, choose **+ New → Database → PostgreSQL**. Name it `billing-db`, start it and copy its internal connection URL. Keep it separate from your clients' databases.
2. **App.** Choose **+ New → Application**, pick this Git repository and select the **Dockerfile** build pack. Set the port to `3000` and attach a domain, for example `https://billing.yourdomain.com`.
3. **Environment variables.** Copy them from [.env.example](.env.example).
   - Set `DATABASE_URL` to the internal URL from step 1.
   - Set `PUBLIC_BASE_URL` to your domain.
   - Set a long random `ADMIN_TOKEN`.
   - Set `PAYSTACK_SECRET_KEY` (start with `sk_test_…`).
   - Set `BUSINESS_NAME` and `DASHBOARD_PASSWORD`.
   - Leave `MESSAGING_DRY_RUN=true` for the first deploy.
   - Keep real values in `.env` or in Coolify only. `.env.example` is committed to git, so it must only ever hold placeholders.
4. **Deploy.** Migrations run automatically on start. Check that `https://billing.yourdomain.com/health` returns `{"ok":true}`.
5. **Paystack.** In Paystack, go to **Settings → API Keys & Webhooks** and set:
   - **Webhook URL:** `https://billing.yourdomain.com/webhooks/paystack`
   - **Callback URL:** this one is optional, because each checkout sets its own.
6. **Test.**
   1. Add yourself as a client.
   2. Call `POST /admin/jobs/daily`. This only creates a bill on or after the 28th, or for a client whose start month has already been billed.
   3. Open the pay link and pay with a Paystack test card or test MoMo number.
   4. Check that the invoice is marked paid.
7. **Go live.** Switch to `sk_live_…`, fill in the messaging providers and set `MESSAGING_DRY_RUN=false`.

Run **one** instance. The scheduler runs inside the app process.

## Messaging setup

Bills go to every channel a client has that is set up (`DELIVERY_MODE=all`), for example SMS and email. A channel that isn't configured is skipped. Clients can already have WhatsApp ticked, and it starts working as soon as you add the WhatsApp variables.

With `DELIVERY_MODE=first`, only the first channel is used and the others become fallbacks.

- **SMS** uses [Arkesel](https://arkesel.com). Set `ARKESEL_API_KEY` and `ARKESEL_SENDER_ID`. The sender ID can be at most 11 characters and must be approved by Arkesel first.
- **Email** works with any SMTP provider. `SMTP_URL` holds the *server connection*, not an email address. The format is `smtps://USERNAME:PASSWORD@SMTP_HOST:465`. For example:
  - Gmail: `smtps://you%40gmail.com:APP_PASSWORD@smtp.gmail.com:465`
  - Zoho: `smtps://you%40yourdomain.com:PASSWORD@smtp.zoho.com:465`

  Write the `@` inside the username as `%40`. `EMAIL_FROM` is the sender, for example `Kevlar Services <billing@yourdomain.com>`.
- **WhatsApp** uses the Meta Cloud API. Set `WHATSAPP_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID`.
  - Meta only lets businesses start a WhatsApp conversation with **pre-approved templates**. In WhatsApp Manager, create these *Utility* templates, with body variables in this order:

| Template name | Variables |
|---|---|
| `hosting_bill` | `{{1}}` name, `{{2}}` month, `{{3}}` amount, `{{4}}` pay link |
| `hosting_reminder` | `{{1}}` name, `{{2}}` amount outstanding, `{{3}}` months, `{{4}}` pay link |
| `hosting_receipt` | `{{1}}` name, `{{2}}` amount, `{{3}}` months covered |
| `hosting_admin_alert` | `{{1}}` text (only needed if `ADMIN_CHANNEL=whatsapp`) |

  Example `hosting_bill` body: *Hi {{1}}, your hosting bill for {{2}} is GHS {{3}}. Pay securely with MoMo or card: {{4}}*

### Custom messages per client

SMS and email text can be changed per client. Set `message_templates` to a JSON object with any of the keys `bill`, `reminder` and `receipt`, plus `<kind>_subject` for email subjects.

These placeholders are available:

- **All kinds:** `{{name}}`, `{{business}}`
- **Bill:** `{{period}}`, `{{amount}}`, `{{arrears}}`, `{{pay_url}}`, `{{max_prepaid}}`
- **Reminder:** `{{outstanding}}`, `{{unpaid_months}}`, `{{unpaid_periods}}`, `{{pay_url}}`
- **Receipt:** `{{amount}}`, `{{periods}}`, `{{reference}}`

WhatsApp always uses the approved template text.

Emails for bills, reminders and receipts are designed HTML (with a **Pay now** button), plus a plain-text copy for mail apps that don't show HTML. A client's custom text replaces the greeting paragraph, and the layout and button stay. SMS text is converted to the basic SMS character set before sending, so curly quotes or dashes don't switch it to Unicode, which fits only 70 characters per SMS part instead of 160.

## Admin API

Every admin request needs the header `Authorization: Bearer $ADMIN_TOKEN`.

```bash
B=https://billing.yourdomain.com; H="Authorization: Bearer $ADMIN_TOKEN"

# Add a client (channels are in priority order; later ones are fallbacks)
curl -X POST $B/admin/clients -H "$H" -H 'content-type: application/json' -d '{
  "code": "kofi-bakery", "name": "Kofi Bakery", "phone": "024 123 4567", "email": "kofi@example.com",
  "channels": ["whatsapp", "sms"], "monthly_amount_ghs": 250, "billing_start_period": "2026-12"
}'

curl $B/admin/clients -H "$H"                        # all clients + unpaid months + pay links
curl $B/admin/clients/<id> -H "$H"                   # invoices, payments, messages for one client
curl $B/admin/unpaid -H "$H"                         # who owes what
curl -X PATCH $B/admin/clients/<id> -H "$H" -H 'content-type: application/json' -d '{"monthly_amount_ghs": 300}'
curl -X PATCH $B/admin/clients/<id> -H "$H" -H 'content-type: application/json' -d '{"active": false}'  # stop billing
curl -X POST $B/admin/clients/<id>/rotate-pay-link -H "$H"
curl -X POST $B/admin/invoices/<id>/mark-paid -H "$H" -H 'content-type: application/json' -d '{"note":"cash"}'
curl -X POST $B/admin/invoices/<id>/void -H "$H"     # waive a month
curl "$B/admin/messages?status=dead" -H "$H"         # undeliverable messages
curl -X POST $B/admin/messages/<id>/retry -H "$H"
curl -X POST $B/admin/jobs/daily -H "$H"             # run the daily job now (safe to repeat)
```

A price change only affects future bills. Existing invoices keep the amount they were issued at.

## Development

```bash
npm install
cp .env.example .env    # fill in values
npm run dev

# Tests: unit tests always run; integration tests need a throwaway Postgres (it gets wiped)
docker run -d --rm --name billing-testdb -e POSTGRES_PASSWORD=test -e POSTGRES_DB=billing_test -p 55432:5432 postgres:17-alpine
TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/billing_test npm test
```

Code map:

- [src/domain/](src/domain/) holds the pure billing rules: periods, allocation, reminders and templates.
- [src/jobs/daily.ts](src/jobs/daily.ts) generates bills, reminders and overdue alerts.
- [src/payments.ts](src/payments.ts) handles Paystack checkout and idempotent confirmation.
- [src/messaging/](src/messaging/) holds the message queue (outbox), the retry worker and the providers.
- [migrations/](migrations/) holds the SQL schema.
