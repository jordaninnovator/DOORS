-- What each landlord pays Doors. Stripe is the source of truth; this is the last answer it gave.
CREATE TABLE billing (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  customer text NOT NULL, sub text, status text NOT NULL DEFAULT 'none', plan text CHECK (plan IN ('month','year')),
  until timestamptz, ends boolean NOT NULL DEFAULT false, late_since timestamptz,
  checked_at timestamptz, reminded timestamptz
);
