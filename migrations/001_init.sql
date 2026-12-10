-- Clients you host. Amounts are stored in pesewas (GHS * 100), matching Paystack.
CREATE TABLE clients (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                   text NOT NULL UNIQUE,              -- short slug, e.g. "kofi-bakery"
  name                   text NOT NULL,
  email                  text,
  phone                  text,                              -- normalised 233XXXXXXXXX
  channels               text[] NOT NULL DEFAULT '{sms,email}', -- ordered by preference
  monthly_amount_pesewas integer NOT NULL CHECK (monthly_amount_pesewas > 0),
  billing_start_period   char(7) NOT NULL,                  -- first billable month, YYYY-MM
  active                 boolean NOT NULL DEFAULT true,
  pay_token              text NOT NULL UNIQUE,              -- unguessable token for the public pay page
  message_templates      jsonb NOT NULL DEFAULT '{}',       -- per-client overrides: {"bill": "...", "reminder": "..."}
  notes                  text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (channels <@ ARRAY['whatsapp','sms','email']::text[] AND cardinality(channels) > 0),
  CHECK (billing_start_period ~ '^\d{4}-(0[1-9]|1[0-2])$')
);

-- One row per client per month. The unique key makes invoice generation idempotent.
-- Rows for future months are created (already paid) when a client prepays.
CREATE TABLE invoices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id         uuid NOT NULL REFERENCES clients(id),
  period            char(7) NOT NULL,
  amount_pesewas    integer NOT NULL CHECK (amount_pesewas > 0),
  status            text NOT NULL CHECK (status IN ('unpaid','paid','void')),
  issued_at         timestamptz,          -- when the bill went out; NULL for prepaid future months
  paid_at           timestamptz,
  payment_reference text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, period)
);
CREATE INDEX invoices_unpaid_idx ON invoices (client_id, period) WHERE status = 'unpaid';

-- A checkout started from the pay page. The reference is what Paystack echoes back,
-- and the pending -> paid transition is what makes payment processing idempotent.
CREATE TABLE payment_intents (
  reference               text PRIMARY KEY,
  client_id               uuid NOT NULL REFERENCES clients(id),
  months                  integer NOT NULL CHECK (months > 0),
  amount_pesewas          integer NOT NULL CHECK (amount_pesewas > 0),
  status                  text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','mismatch')),
  authorization_url       text,
  paystack_transaction_id bigint,
  paid_periods            text[],
  created_at              timestamptz NOT NULL DEFAULT now(),
  paid_at                 timestamptz
);

-- Raw log of every webhook received (audit + debugging).
CREATE TABLE webhook_events (
  id           bigserial PRIMARY KEY,
  provider     text NOT NULL,
  event        text,
  reference    text,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  result       text
);

-- Outbox. Every message has an idempotency key such as
--   bill:<invoice-id>:whatsapp   reminder:<invoice-id>:7:sms   receipt:<reference>:email
-- so re-running any job never sends the same message twice.
CREATE TABLE messages (
  id                  bigserial PRIMARY KEY,
  idempotency_key     text NOT NULL UNIQUE,
  event_key           text NOT NULL,            -- idempotency_key without the channel; used for fallback
  client_id           uuid REFERENCES clients(id),
  channel             text NOT NULL CHECK (channel IN ('whatsapp','sms','email','console')),
  recipient           text NOT NULL,
  kind                text NOT NULL,
  vars                jsonb NOT NULL DEFAULT '{}',
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','dead')),
  attempts            integer NOT NULL DEFAULT 0,
  max_attempts        integer NOT NULL DEFAULT 5,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  locked_until        timestamptz,
  last_error          text,
  provider_message_id text,
  sent_at             timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_due_idx ON messages (next_attempt_at) WHERE status IN ('pending','sending');

-- One row per job per day, so the daily run happens once even across restarts.
CREATE TABLE job_runs (
  job         text NOT NULL,
  run_date    date NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (job, run_date)
);
