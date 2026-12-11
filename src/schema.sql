-- One row per thing a customer buys.
CREATE TABLE IF NOT EXISTS orders (
  id                 BIGSERIAL PRIMARY KEY,
  amount_cents       INTEGER     NOT NULL CHECK (amount_cents > 0),
  currency           TEXT        NOT NULL,
  status             TEXT        NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'paid', 'failed')),
  checkout_session_id TEXT       UNIQUE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per Stripe event we have handled. Stripe resends the same event id
-- when it is unsure we got it; the primary key makes a second copy impossible.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id      TEXT PRIMARY KEY,
  event_type    TEXT NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);