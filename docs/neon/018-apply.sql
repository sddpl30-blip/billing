-- Applies migration 018 (online payment orders, ICICI gateway) to a database
-- that already has 001–017. Run it once in Neon's SQL Editor, on the
-- societybooks database. It records itself in schema_migrations with the
-- checksum the migration runner computes.
--
-- GENERATED from server/migrations/018_payment_orders.sql. Do not edit.

-- Migration 018: online payment orders (ICICI payment gateway).
--
-- One row per attempt to pay online: our order number (merchantTxnNo), the
-- flat, the amount taken from the bill (never from the browser), and where it
-- has got to. Every message to and from the bank is kept in
-- payment_gateway_events, raw, with whether its signature checked out.
-- Nothing is ever deleted.
--
-- In UAT (the bank's test environment) an order never becomes a receipt: test
-- money must not reach the books. The mode is stored on each order.

BEGIN;

CREATE TABLE payment_orders (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  society_id       UUID NOT NULL REFERENCES societies(id) ON DELETE RESTRICT,
  flat_id          UUID NOT NULL REFERENCES flats(id) ON DELETE RESTRICT,
  merchant_txn_no  TEXT NOT NULL UNIQUE,
  amount_paise     BIGINT NOT NULL CHECK (amount_paise > 0),
  mode             TEXT NOT NULL CHECK (mode IN ('uat', 'live')),
  state            TEXT NOT NULL DEFAULT 'created'
                   CHECK (state IN ('created', 'pending', 'success', 'failed')),
  gateway_txn_id   TEXT,
  response_code    TEXT,
  response_text    TEXT,
  consent_at       TIMESTAMPTZ NOT NULL,
  created_by       UUID REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  payment_id       UUID REFERENCES payments(id),
  CHECK (mode = 'live' OR payment_id IS NULL)
);

CREATE INDEX payment_orders_by_flat ON payment_orders (society_id, flat_id, created_at DESC);
CREATE INDEX payment_orders_open ON payment_orders (state, created_at) WHERE state IN ('created', 'pending');

CREATE TABLE payment_gateway_events (
  id         BIGSERIAL PRIMARY KEY,
  order_id   UUID REFERENCES payment_orders(id) ON DELETE RESTRICT,
  kind       TEXT NOT NULL CHECK (kind IN ('initiate', 'return', 'status', 'unmatched')),
  verified   BOOLEAN NOT NULL,
  payload    JSONB NOT NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX payment_gateway_events_by_order ON payment_gateway_events (order_id, at);

CREATE RULE payment_orders_no_delete AS ON DELETE TO payment_orders DO INSTEAD NOTHING;
CREATE RULE payment_gateway_events_no_delete AS ON DELETE TO payment_gateway_events DO INSTEAD NOTHING;

COMMENT ON TABLE payment_orders IS
  'An attempt to pay online. In UAT it never becomes a receipt. Kept for ever.';

INSERT INTO schema_migrations (version, checksum) VALUES ('018_payment_orders.sql', '28d79ba4041b1181');

COMMIT;
