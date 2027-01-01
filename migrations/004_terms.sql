-- Which version of the terms each landlord agreed to, and when.
ALTER TABLE users ADD COLUMN terms_version text, ADD COLUMN terms_at timestamptz;
