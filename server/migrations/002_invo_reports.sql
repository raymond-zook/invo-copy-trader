-- Every report the app sends to Invo about a copied LIVE position (open, increase, reduce, close),
-- with Invo's answer, so the first live trades can be checked against what Invo accepted.
ALTER TABLE positions ADD COLUMN IF NOT EXISTS invo_position_record_id text; -- Invo's id for OUR position record

-- The exact order action signed and sent to Hyperliquid and its nonce (live orders): Invo records
-- these as hlOrder / nonceMs, so they are kept verbatim instead of being rebuilt later.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS hl_action jsonb;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS hl_nonce bigint;

CREATE TABLE IF NOT EXISTS invo_reports (
  id            bigserial PRIMARY KEY,
  position_id   uuid NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  signal_id     bigint REFERENCES signals(id) ON DELETE SET NULL,
  kind          text NOT NULL CHECK (kind IN ('open','increase','reduce','close')),
  endpoint      text NOT NULL,
  client_tx_id  uuid NOT NULL,
  ok            boolean NOT NULL,
  http_status   integer,
  error         text,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invo_reports_position_idx ON invo_reports(position_id, id);
