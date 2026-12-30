-- Money is whole cents. "month" is year*12 + (0..11), so months sort and subtract simply.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  pass text NOT NULL,
  name text NOT NULL DEFAULT '',
  tz text NOT NULL DEFAULT 'America/New_York',
  verified_at timestamptz,
  rent_emails boolean NOT NULL DEFAULT false,
  fy integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE TABLE tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('verify','reset')),
  expires_at timestamptz NOT NULL
);
CREATE TABLE meta (key text PRIMARY KEY, value text NOT NULL);

CREATE TABLE properties (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, name)
);
CREATE TABLE tenants (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  id text NOT NULL,
  name text NOT NULL, phone text NOT NULL, email text NOT NULL, prop text NOT NULL,
  rent integer NOT NULL, start date, term integer NOT NULL,
  bg boolean NOT NULL, call boolean NOT NULL, signed boolean NOT NULL, arch boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE TABLE payments (
  user_id uuid NOT NULL, tenant_id text NOT NULL, month integer NOT NULL,
  amount integer NOT NULL, method text NOT NULL,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','stripe')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tenant_id, month),
  FOREIGN KEY (user_id, tenant_id) REFERENCES tenants (user_id, id) ON DELETE CASCADE
);
CREATE TABLE loans (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  id text NOT NULL,
  prop text NOT NULL, amount integer NOT NULL, term integer NOT NULL, apr numeric(6,3) NOT NULL,
  type text NOT NULL, bank text NOT NULL,
  acct text NOT NULL CHECK (acct ~ '^[0-9]{0,4}$'),  -- last 4 digits only, on purpose
  monthly integer NOT NULL, from_year integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE TABLE loan_years (
  user_id uuid NOT NULL, loan_id text NOT NULL, year integer NOT NULL, amount integer NOT NULL,
  PRIMARY KEY (user_id, loan_id, year),
  FOREIGN KEY (user_id, loan_id) REFERENCES loans (user_id, id) ON DELETE CASCADE
);
CREATE TABLE repairs (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  id text NOT NULL,
  prop text NOT NULL, what text NOT NULL, vendor text NOT NULL, amount integer NOT NULL, date date, y integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE TABLE expenses (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  id text NOT NULL,
  prop text NOT NULL, cat text NOT NULL, "to" text NOT NULL, amount integer NOT NULL, every text NOT NULL,
  date date, paid integer, y integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
-- One row per tenant per month. The primary key is what stops a second automatic email.
CREATE TABLE rent_notices (
  user_id uuid NOT NULL, tenant_id text NOT NULL, month integer NOT NULL,
  status text NOT NULL CHECK (status IN ('sending','sent','failed')),
  attempts integer NOT NULL DEFAULT 1,
  token_hash text NOT NULL UNIQUE,
  claimed_at timestamptz NOT NULL, sent_at timestamptz,
  PRIMARY KEY (user_id, tenant_id, month),
  FOREIGN KEY (user_id, tenant_id) REFERENCES tenants (user_id, id) ON DELETE CASCADE
);
