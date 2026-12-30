ALTER TABLE users ADD COLUMN stripe_account text UNIQUE, ADD COLUMN stripe_ready boolean NOT NULL DEFAULT false, ADD COLUMN state text NOT NULL DEFAULT '';

-- How each tenant pays. Stripe keeps the real numbers; Doors keeps Stripe's ids and the last 4 digits.
CREATE TABLE tenant_pay (
  user_id uuid NOT NULL, tenant_id text NOT NULL, acct text NOT NULL,
  customer text NOT NULL, session text, setup_intent text, verifying boolean NOT NULL DEFAULT false,
  method text, kind text CHECK (kind IN ('bank','debit','credit')), label text NOT NULL DEFAULT '',
  autopay boolean NOT NULL DEFAULT false,
  consent_amount integer, consent_text text, consent_at timestamptz, consent_ip text,
  PRIMARY KEY (user_id, tenant_id),
  FOREIGN KEY (user_id, tenant_id) REFERENCES tenants (user_id, id)
);
CREATE TABLE stripe_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL, tenant_id text NOT NULL, month integer NOT NULL,
  acct text NOT NULL, customer text NOT NULL, intent text UNIQUE,
  status text NOT NULL CHECK (status IN ('creating','action','processing','succeeded','failed','canceled','refunded','returned')),
  rent integer NOT NULL, fee integer NOT NULL, kind text NOT NULL, auto boolean NOT NULL,
  error text, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (user_id, tenant_id) REFERENCES tenants (user_id, id)
);
-- The database itself refuses a second live payment for the same tenant and month.
CREATE UNIQUE INDEX one_live_payment ON stripe_payments (user_id, tenant_id, month) WHERE status IN ('creating','action','processing','succeeded');
