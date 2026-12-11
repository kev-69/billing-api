# Security

This service bills real clients and takes real payments, so it was built with a threat model from the start. This document lists what needs protecting, where untrusted input comes in, what can go wrong at each entry point, and how the code prevents it. Each control links to the code that implements it.

**Reporting a vulnerability:** please use GitHub's private vulnerability reporting (**Security → Report a vulnerability** on this repository) rather than a public issue.

---

## 1. System overview

```mermaid
flowchart LR
  subgraph Internet["Internet (untrusted)"]
    C[Client's browser]
    A[Admin's browser]
    P[Paystack]
    X[Attacker]
  end
  subgraph Edge["Cloudflare → Traefik (TLS)"]
  end
  subgraph App["billing-api container"]
    PAY["/pay/* public pages"]
    WH["/webhooks/paystack"]
    DASH["/dashboard (session cookie)"]
    ADM["/admin API (bearer token)"]
    JOB[Scheduler + outbox worker]
  end
  DB[(Postgres)]
  SMS[Arkesel SMS]
  MAIL[SMTP / Resend]
  PSAPI[Paystack API]

  C & A & P & X --> Edge --> PAY & WH & DASH & ADM
  PAY & WH & DASH & ADM & JOB --> DB
  JOB --> SMS & MAIL
  PAY & WH --> PSAPI
```

| Component | What it does | Who can reach it |
|---|---|---|
| `/pay/:token`, `/pay/callback` | Client-facing payment page and post-checkout page | Anyone with a pay link; the callback is public |
| `/webhooks/paystack` | Receives payment events | Anyone on the internet; only Paystack-signed requests are acted on |
| `/dashboard` | Admin web UI | Anyone can reach the login page; everything else needs a session |
| `/admin` | JSON admin API for scripts | Anyone can reach it; requires the admin bearer token |
| Scheduler / outbox | Issues invoices on the 28th, sends reminders, delivers SMS/email with retries | Internal only |

Production runs as a single container on a VPS managed by Coolify, behind Cloudflare and Traefik, with Postgres on the same private Docker network. The database isn't exposed publicly.

## 2. Assets

| Asset | Why it matters |
|---|---|
| **Payment integrity** | Every invoice is marked paid exactly once, for the right amount, by a real payment. This is the core asset. |
| **Paystack secret key** | Can read transactions and issue refunds on the merchant account. It also verifies webhook signatures. |
| **Admin credentials** (dashboard password, admin token, session signing key) | Full control: mark invoices paid, waive bills, edit clients, message clients. |
| **Client personal data** | Names, phone numbers, emails, payment history, webhook payloads (customer email, card BIN/last 4). |
| **Messaging channels** (SMS sender ID, email domain) | Could be abused to send convincing phishing to clients ("pay here"). |
| **Pay links** | Bearer tokens: anyone holding one can see that client's balance. |

## 3. Trust boundaries and threats

The analysis uses STRIDE per entry point. **✓** marks a control that is in place, **△** a residual risk (also listed in §5).

### 3.1 Paystack webhook — `POST /webhooks/paystack`

| Threat | Control |
|---|---|
| **Spoofing:** an attacker posts a fake `charge.success` to mark an invoice paid | ✓ HMAC-SHA512 signature over the **raw request body**, compared in constant time ([`paystack/client.ts`](src/paystack/client.ts), `isValidSignature`). The raw bytes are kept before JSON parsing so re-serialisation can't change them ([`server.ts`](src/http/server.ts)). |
| **Tampering:** a validly signed event carries a manipulated amount, or the signing key leaks | ✓ The webhook body is **never trusted for amounts**. `confirm()` re-fetches the transaction from Paystack's API and checks status, currency and amount against the amount stored when checkout started ([`payments.ts`](src/payments.ts)). |
| **Tampering:** the customer pays less than the bill | ✓ `amountMatches()` requires Paystack's `requested_amount` to equal the stored amount *and* the amount charged to be at least that. A mismatch is never applied: the admin is alerted and can re-check after investigating. |
| **Repudiation / replay:** the same event is delivered twice, or replayed later | ✓ Idempotent: the payment intent moves `pending → paid` with a conditional `UPDATE ... WHERE status = 'pending'` inside a transaction that holds `SELECT ... FOR UPDATE` on the client row. Only one delivery can win; replays return `already_processed`. Every webhook is logged in `webhook_events`. |
| **Unknown references:** events for other products on the same Paystack account | ✓ Ignored: a reference with no stored intent is never applied. |
| **Denial of service:** large or malformed bodies | ✓ 1 MB body limit; invalid JSON is rejected with 400; invalid signatures are rejected before any database write. |

### 3.2 Public payment pages — `/pay/:token`, `/pay/callback`

| Threat | Control |
|---|---|
| **Spoofing / enumeration:** guessing a pay link | ✓ Tokens are 192 bits from `crypto.randomBytes(24)` ([`clients.ts`](src/clients.ts)). An admin can rotate a link, which invalidates the old one. |
| **Tampering:** changing the number of months or the price in the form | ✓ The browser only sends `months`. The server recomputes the price from the database (`quote()`), checks the month count against the prepay cap (`maxPayableMonths()`), and stores the amount it expects before redirecting to Paystack. |
| **Information disclosure:** the pay link leaks through the `Referer` header or caching | ✓ `Referrer-Policy: no-referrer` and `Cache-Control: no-store` on all pay pages. The payment reference is never shown on the page. |
| **XSS:** client names or `?err=` messages injected into HTML | ✓ Every interpolated value is HTML-escaped by the `html` tagged template ([`dashboard/html.ts`](src/http/dashboard/html.ts)); raw HTML has to be opted into explicitly. ✓ **Defence in depth:** a strict Content-Security-Policy (`default-src 'none'`, the page's single inline script allowed by SHA-256 hash, no other origins) means an escaping bug still couldn't run script ([`security.ts`](src/http/security.ts)). |
| **Clickjacking** | ✓ `frame-ancestors 'none'` and `X-Frame-Options: DENY`. |
| **Open redirect / form hijack** | ✓ The only redirect target is the `authorization_url` Paystack returns. CSP `form-action` allows only this site and `*.paystack.com`. |
| **Information disclosure:** the callback page shows a client's name and amount to anyone with a reference | △ References contain 48 random bits and are only shown to the payer by Paystack. Acceptable for this data. |
| **Abuse:** scripted checkout starts create many pending intents and Paystack API calls | △ No rate limit on `POST /pay/:token` yet (see §5). |

### 3.3 Admin dashboard — `/dashboard`

| Threat | Control |
|---|---|
| **Spoofing:** password guessing | ✓ Constant-time comparison (SHA-256 of both sides, then `timingSafeEqual`) ([`dashboard/auth.ts`](src/http/dashboard/auth.ts)). ✓ Throttle: 10 failures per **real client IP** per 15 minutes. See §4 for how the real IP is found behind Cloudflare. ✓ The password must be at least 12 characters (enforced in [`config.ts`](src/config.ts)); if unset, the dashboard falls back to the admin token. |
| **Spoofing:** forged session cookie | ✓ Sessions are `v1.<expiry>.<HMAC-SHA256>`, keyed from the password and the admin token. Changing either invalidates every session. Expiry is checked server-side. |
| **Session theft** | ✓ Cookie is `HttpOnly; Secure; SameSite=Strict; Path=/dashboard`, 7-day lifetime. |
| **CSRF:** another site makes the admin's browser post a form | ✓ `SameSite=Strict` stops the cookie being sent cross-site. ✓ Every POST also has its `Origin` header checked against the site's own origin. |
| **XSS:** stored XSS through client names, notes, message templates or provider error messages shown in the UI | ✓ Context-aware escaping in the `html` template; ✓ strict CSP (as for the pay pages). Tested: a client named `Kofi <Bakery>` renders escaped. |
| **Injection:** SQL | ✓ Every query is parameterised (`$1, $2`, ...); no string-built SQL anywhere. ✓ IDs from the URL are validated as UUIDs before use. |
| **Elevation of privilege** | △ There is a single admin role and no per-user accounts or MFA (see §5). |

### 3.4 Admin API — `/admin/*`

| Threat | Control |
|---|---|
| **Spoofing:** token guessing | ✓ Bearer token of at least 24 characters (enforced at startup; production uses 43 random characters), compared in constant time ([`routes/admin.ts`](src/http/routes/admin.ts), `sameSecret`). |
| **Tampering:** malformed input | ✓ Every body is validated with zod schemas ([`admin-service.ts`](src/admin-service.ts)). Validation errors return 400; database constraint violations return 400/409 without stack traces. |
| **Exposure** | △ The API is reachable from the internet. Restricting `/admin` to known IPs at the proxy is recommended (see §5). |

### 3.5 Outbound messaging (SMS / email)

| Threat | Control |
|---|---|
| **Duplicate messages** (a bill sent twice after a crash or retry) | ✓ Outbox pattern: each message has a unique `idempotency_key` (`event:channel`). Workers claim messages with `FOR UPDATE SKIP LOCKED` and a 5-minute lease. Sends are retried with exponential backoff; permanent errors stop retries immediately ([`messaging/outbox.ts`](src/messaging/outbox.ts)). |
| **HTML injection into emails** | ✓ Every variable in the HTML email is escaped ([`domain/email-html.ts`](src/domain/email-html.ts)). The subject line contains only the configured business name. |
| **Phishing look-alikes** | △ Clients are told that links always point to the billing domain. Email authentication (SPF/DKIM/DMARC) is configured at the email provider, outside this repository. |

### 3.6 Secrets and deployment

| Threat | Control |
|---|---|
| **Secrets in source control** | ✓ `.env` is git-ignored; `.env.example` holds placeholders only. ✓ CI runs **gitleaks** over the full history on every push. |
| **Weak configuration** | ✓ Config is validated with zod at startup: the app refuses to start with a short admin token, a short dashboard password, or a missing required setting. |
| **Vulnerable dependencies** | ✓ CI runs `npm audit` (high/critical fails the build) and `npm audit signatures`. ✓ Dependabot covers npm, GitHub Actions and the Docker base image. |
| **Vulnerable container** | ✓ Multi-stage build; dev dependencies pruned; runs as the non-root `node` user; **npm, npx, corepack and yarn removed from the runtime image**. ✓ CI scans the image with **Trivy** (fails on fixable high/critical findings). |
| **CI supply chain** | ✓ Third-party actions pinned to full commit SHAs; workflow token is read-only by default; `persist-credentials: false` on checkout. |
| **Static analysis** | ✓ CodeQL (`security-extended` queries) on every push and weekly. |

## 4. Finding: login throttle keyed on the CDN, not the attacker

Found and fixed during this threat-modelling pass, and kept here as a worked example.

**Before.** The server used `trustProxy: true` and throttled logins by `req.ip`. A probe against production showed what the app actually saw:

| Request | IP the app logged |
|---|---|
| Plain request | `172.69.x.x` (a Cloudflare edge) |
| Request with a forged `X-Forwarded-For: 203.0.113.77` | `172.70.x.x` (a Cloudflare edge) |

The forged header was dropped (Traefik rewrites it), so the throttle couldn't be bypassed by spoofing. But **every visitor appeared as a Cloudflare edge IP**, which had two consequences:

1. **Lockout (DoS):** an attacker routed through the same edge as the admin could burn the 10 attempts and lock the admin out.
2. **Weak brute-force protection:** the limit applied per edge, not per attacker, so distributed guessing got many more attempts.

**Fix** ([`security.ts`](src/http/security.ts) `clientIp()`, [`server.ts`](src/http/server.ts)):

- `trustProxy` now trusts exactly **one hop** (Traefik), so `req.ip` is the address Traefik wrote, never a client-supplied `X-Forwarded-For` entry.
- `CF-Connecting-IP` (the real visitor IP set by Cloudflare) is used **only when the connection came from a published Cloudflare range**. Someone who bypasses Cloudflare and connects to the server directly can't set it to get fresh attempts.
- Integration tests cover both cases: a second visitor on the same edge isn't locked out, and rotating `CF-Connecting-IP` or `X-Forwarded-For` without a Cloudflare hop buys nothing.

## 5. Residual risks and roadmap

These are known and accepted for a single-operator system, in rough priority order:

| # | Risk | Mitigation today | Planned |
|---|---|---|---|
| 1 | Admin API and dashboard are reachable from the internet | Strong secrets, throttling, constant-time checks | IP allowlist for `/admin` at Traefik; Cloudflare Access in front of `/dashboard` |
| 2 | One shared admin credential; no MFA; sessions can't be revoked individually | Changing the password revokes all sessions | TOTP second factor; server-side session table |
| 3 | No audit log of admin actions (mark paid, waive, edit) | Invoice notes record manual payments | Append-only `admin_events` table |
| 4 | No rate limit on starting checkouts or on the callback page | Each checkout requires a valid 192-bit pay token | Per-token rate limit on `POST /pay/:token` |
| 5 | Login throttle is in memory, so it resets on restart and isn't shared between instances | Single instance in production | Move to Postgres if scaled out |
| 6 | `style-src 'unsafe-inline'` in the CSP | Styles can't execute script; `script-src` is hash-locked | Move inline `style=""` attributes into hashed stylesheets |
| 7 | No reconciliation against Paystack | Webhooks plus re-verification on the callback page | Nightly job comparing Paystack transactions with stored intents |
| 8 | Personal data is kept indefinitely (including webhook payloads) | Database is private to the Docker network | Retention policy: prune payloads after 12 months |
| 9 | The Cloudflare IP list is hard-coded | A missing range only weakens throttling; it never trusts a forged header | Refresh from `cloudflare.com/ips` in CI |
| 10 | Anyone with access to Coolify sees every secret | Coolify access limited to the operator | Scoped API tokens; rotate after any exposure |

## 6. Verifying the controls

```bash
TEST_DATABASE_URL=postgres://... npm test   # 40 tests, including the security ones below
```

Security behaviour is covered by integration tests against a real Postgres ([`test/integration.test.ts`](test/integration.test.ts)):

- forged and unsigned webhooks are rejected; a valid webhook is applied exactly once
- amount mismatches are not applied and alert the admin; fee-inclusive payments are accepted
- concurrent and repeated confirmations apply a payment once
- dashboard: login required, wrong password rejected, forged cookie rejected, cross-origin POST rejected (403)
- login throttle keyed on the real client IP; spoofed headers ignored
- CSP present on every HTML page, with a script hash matching the page's own script
- client data is HTML-escaped in emails and pages
