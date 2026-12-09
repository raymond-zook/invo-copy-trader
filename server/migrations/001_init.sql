-- 001_init.sql — core schema for the autonomous copy-trading platform.
-- All timestamps are timestamptz (UTC). Monetary / size values are numeric.

CREATE EXTENSION IF NOT EXISTS pgcrypto; -- gen_random_uuid()

-- ───────────────────────────── auth ─────────────────────────────
CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username        text NOT NULL UNIQUE CHECK (length(username) BETWEEN 3 AND 64),
  password_hash   text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_login_at   timestamptz
);

CREATE TABLE sessions (
  id              text PRIMARY KEY,               -- sha256(token); raw token never stored
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  ip              text,
  user_agent      text
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expires_idx ON sessions(expires_at);

-- Secrets are AES-256-GCM encrypted with MASTER_KEY (env, never in DB).
CREATE TABLE authentication_credentials (
  kind            text PRIMARY KEY CHECK (kind IN (
                    'invo_refresh_token','invo_access_token','hl_agent_key',
                    'hl_wallet_address','telegram_bot_token','telegram_chat_id')),
  ciphertext      bytea NOT NULL,
  iv              bytea NOT NULL,
  auth_tag        bytea NOT NULL,
  fingerprint     text NOT NULL,                  -- short non-reversible hint (e.g. last 4 chars of hash)
  expires_at      timestamptz,
  status          text NOT NULL DEFAULT 'unverified'
                    CHECK (status IN ('unverified','valid','expired','invalid')),
  last_error      text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- ─────────────────────────── settings ───────────────────────────
CREATE TABLE settings (
  key             text PRIMARY KEY CHECK (key IN ('trading','discovery','risk','execution','notifications')),
  value           jsonb NOT NULL,
  version         integer NOT NULL DEFAULT 1,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      text
);

-- Small key/value store owned by the worker: trading state, heartbeats, cursors.
CREATE TABLE worker_state (
  key             text PRIMARY KEY,
  value           jsonb NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Dashboard → worker command queue (the API never trades directly).
CREATE TABLE commands (
  id              bigserial PRIMARY KEY,
  kind            text NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','running','done','failed')),
  result          jsonb,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz
);
CREATE INDEX commands_pending_idx ON commands(id) WHERE status = 'pending';

-- ─────────────────────────── traders ───────────────────────────
CREATE TABLE traders (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invo_user_id           text NOT NULL UNIQUE,
  username               text,
  primary_portfolio_id   text,
  stats                  jsonb NOT NULL DEFAULT '{}',   -- raw-ish portfolio stats from Invo
  score                  numeric,
  qualified              boolean,
  qualification          jsonb,                          -- per-criterion pass/fail + values
  evaluation_status      text NOT NULL DEFAULT 'pending_evaluation'
                           CHECK (evaluation_status IN ('pending_evaluation','evaluated','evaluation_failed')),
  first_seen_at          timestamptz NOT NULL DEFAULT now(),
  last_evaluated_at      timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX traders_score_idx ON traders(score DESC NULLS LAST);

CREATE TABLE followed_traders (
  trader_id          uuid PRIMARY KEY REFERENCES traders(id) ON DELETE RESTRICT,
  source             text NOT NULL CHECK (source IN ('manual','auto')),
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','unfollowed')),
  copy_enabled       boolean NOT NULL DEFAULT true,
  settings_override  jsonb NOT NULL DEFAULT '{}',   -- per-trader copy settings
  unfollow_policy    text CHECK (unfollow_policy IN ('manage_until_close','close_immediately','manual_review')),
  invo_follow_status text NOT NULL DEFAULT 'pending' CHECK (invo_follow_status IN ('pending','ok','failed','not_required')),
  invo_follow_error  text,
  followed_at        timestamptz NOT NULL DEFAULT now(),
  unfollowed_at      timestamptz
);
CREATE INDEX followed_active_idx ON followed_traders(status);

CREATE TABLE blacklisted_traders (
  trader_id   uuid PRIMARY KEY REFERENCES traders(id) ON DELETE CASCADE,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE discovery_runs (
  id           bigserial PRIMARY KEY,
  trigger      text NOT NULL CHECK (trigger IN ('manual','scheduled')),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  scanned      integer,
  qualified    integer,
  auto_followed integer,
  criteria     jsonb,
  error        text
);

-- ───────────────────── source (trader) positions ─────────────────────
-- One row per source trade (identified by the trader's Invo baseId).
CREATE TABLE source_positions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trader_id            uuid NOT NULL REFERENCES traders(id),
  invo_user_id         text NOT NULL,
  portfolio_id         text,
  base_id              text NOT NULL UNIQUE,           -- trader's trade base ID
  base_short_id        text,                           -- trader's baseShortId (for /dex/trade)
  initial_update_id    text,                           -- first feed update id (mimicMeta.initialSourcePaperUpdateId)
  coin                 text NOT NULL,
  direction            text NOT NULL CHECK (direction IN ('long','short')),
  leverage             numeric,
  entry_price          numeric,
  last_size            numeric,                        -- last known source size (coin units) or NULL if unknown
  status               text NOT NULL CHECK (status IN ('open','closed')),
  opened_at            timestamptz,
  closed_at            timestamptz,
  closing_price        numeric,
  last_update_at       timestamptz NOT NULL DEFAULT now(),
  last_raw             jsonb
);
CREATE INDEX source_positions_trader_idx ON source_positions(trader_id, status);

-- ─────────────────────────── signals ───────────────────────────
CREATE TABLE signals (
  id                   bigserial PRIMARY KEY,
  source_event_key     text NOT NULL UNIQUE,            -- idempotency key for the source event
  trader_id            uuid REFERENCES traders(id),
  invo_user_id         text,
  portfolio_id         text,
  source_post_id       text,
  source_update_id     text,
  source_base_id       text,
  source_base_short_id text,
  coin                 text,
  direction            text CHECK (direction IN ('long','short')),
  event_type           text NOT NULL CHECK (event_type IN ('open','increase','reduce','close','unknown')),
  source_leverage      numeric,
  source_entry_price   numeric,
  source_closing_price numeric,
  source_size          numeric,
  source_size_before   numeric,
  verified             boolean NOT NULL DEFAULT false,
  signal_time          timestamptz,
  detected_at          timestamptz NOT NULL DEFAULT now(),
  origin               text NOT NULL DEFAULT 'feed' CHECK (origin IN ('feed','trade_poll','backfill','simulation','reconcile')),
  status               text NOT NULL DEFAULT 'detected'
                         CHECK (status IN ('detected','processing','accepted','rejected','executed','partially_executed','failed','needs_review','ignored')),
  status_reason        text,
  attempts             integer NOT NULL DEFAULT 0,
  processed_at         timestamptz,
  raw                  jsonb
);
CREATE INDEX signals_status_idx ON signals(status, id) WHERE status IN ('detected','processing');
CREATE INDEX signals_trader_idx ON signals(trader_id, id DESC);
CREATE INDEX signals_detected_idx ON signals(detected_at DESC);

CREATE TABLE signal_events (
  id          bigserial PRIMARY KEY,
  signal_id   bigint NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  from_status text,
  to_status   text NOT NULL,
  message     text,
  data        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX signal_events_signal_idx ON signal_events(signal_id, id);

CREATE TABLE copy_decisions (
  id          bigserial PRIMARY KEY,
  signal_id   bigint NOT NULL UNIQUE REFERENCES signals(id) ON DELETE CASCADE,
  decision    text NOT NULL CHECK (decision IN ('accept','reject','review')),
  reasons     jsonb NOT NULL DEFAULT '[]',
  sizing      jsonb,       -- full transparent sizing calculation
  risk_checks jsonb,       -- every risk rule evaluated with values
  deviations  jsonb NOT NULL DEFAULT '[]', -- explicit, user-configured deviations from source (e.g. leverage)
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ─────────────────────────── positions ───────────────────────────
CREATE TABLE positions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode                  text NOT NULL CHECK (mode IN ('paper','live')),
  source_position_id    uuid NOT NULL REFERENCES source_positions(id),
  trader_id             uuid NOT NULL REFERENCES traders(id),
  coin                  text NOT NULL,
  direction             text NOT NULL CHECK (direction IN ('long','short')),
  status                text NOT NULL CHECK (status IN ('opening','open','closing','closed','failed','needs_review')),
  size                  numeric NOT NULL DEFAULT 0 CHECK (size >= 0),   -- current absolute size, coin units
  entry_price           numeric,                                        -- volume-weighted avg entry
  leverage              numeric,
  source_size_at_open   numeric,
  size_ratio            numeric,          -- our size / source size, when source size is known
  sizing_mode           text,
  realized_pnl          numeric NOT NULL DEFAULT 0,
  fees                  numeric NOT NULL DEFAULT 0,
  management            text NOT NULL DEFAULT 'auto' CHECK (management IN ('auto','manual_review')),
  invo_client_tx_id     uuid,
  invo_base_short_id    text,             -- OUR position's baseShortId on Invo, if Invo returned one
  invo_record_status    text NOT NULL DEFAULT 'not_attempted'
                          CHECK (invo_record_status IN ('not_attempted','not_required','recorded','failed','id_unknown')),
  invo_record_error     text,
  opened_at             timestamptz NOT NULL DEFAULT now(),
  closed_at             timestamptz,
  last_synced_at        timestamptz,
  close_reason          text
);
-- At most one live copy per source position per mode.
CREATE UNIQUE INDEX positions_one_per_source ON positions(source_position_id, mode)
  WHERE status IN ('opening','open','closing','needs_review');
CREATE INDEX positions_status_idx ON positions(mode, status);
CREATE INDEX positions_coin_idx ON positions(mode, coin) WHERE status IN ('opening','open','closing','needs_review');

CREATE TABLE position_updates (
  id            bigserial PRIMARY KEY,
  position_id   uuid NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  signal_id     bigint REFERENCES signals(id),
  order_id      uuid,
  kind          text NOT NULL CHECK (kind IN ('open','increase','reduce','close','manual_close','emergency_close','reconcile_adjust','status_change')),
  size_before   numeric,
  size_after    numeric,
  price         numeric,
  realized_pnl  numeric,
  fee           numeric,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX position_updates_position_idx ON position_updates(position_id, id);

-- ─────────────────────────── orders / fills ───────────────────────────
CREATE TABLE orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cloid           text NOT NULL UNIQUE,      -- 0x + 32 hex; persisted BEFORE submission
  mode            text NOT NULL CHECK (mode IN ('paper','live')),
  position_id     uuid REFERENCES positions(id),
  signal_id       bigint REFERENCES signals(id),
  purpose         text NOT NULL CHECK (purpose IN ('open','increase','reduce','close','manual_close','emergency_close','reconcile')),
  coin            text NOT NULL,
  side            text NOT NULL CHECK (side IN ('buy','sell')),
  size            numeric NOT NULL CHECK (size > 0),
  limit_price     numeric NOT NULL,
  reduce_only     boolean NOT NULL,
  leverage        numeric,
  status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','submitting','filled','partially_filled','resting','rejected','failed','unknown','canceled')),
  exchange_oid    text,
  filled_size     numeric NOT NULL DEFAULT 0,
  avg_fill_price  numeric,
  fee             numeric,
  error           text,
  request         jsonb,
  response        jsonb,
  attempt         integer NOT NULL DEFAULT 1,
  parent_order_id uuid REFERENCES orders(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  submitted_at    timestamptz,
  completed_at    timestamptz
);
CREATE INDEX orders_status_idx ON orders(status) WHERE status IN ('pending','submitting','unknown','resting');
CREATE INDEX orders_position_idx ON orders(position_id);
CREATE INDEX orders_created_idx ON orders(created_at DESC);
-- Duplicate close protection: one in-flight reduce-only order per position.
CREATE UNIQUE INDEX orders_one_inflight_close ON orders(position_id)
  WHERE reduce_only AND status IN ('pending','submitting','unknown','resting');

CREATE TABLE fills (
  id            bigserial PRIMARY KEY,
  order_id      uuid NOT NULL REFERENCES orders(id),
  exchange_tid  text,
  coin          text NOT NULL,
  side          text NOT NULL,
  size          numeric NOT NULL,
  price         numeric NOT NULL,
  fee           numeric,
  closed_pnl    numeric,
  filled_at     timestamptz NOT NULL,
  raw           jsonb
);
CREATE UNIQUE INDEX fills_tid_idx ON fills(exchange_tid) WHERE exchange_tid IS NOT NULL;
CREATE INDEX fills_order_idx ON fills(order_id);

-- One row per signal execution attempt summary (signal → actual result).
CREATE TABLE executions (
  id              bigserial PRIMARY KEY,
  signal_id       bigint REFERENCES signals(id),
  position_id     uuid REFERENCES positions(id),
  mode            text NOT NULL,
  action          text NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('filled','partial','failed','rejected','unknown','skipped')),
  intended_size   numeric,
  executed_size   numeric,
  reference_price numeric,     -- source price (entry or closing)
  avg_price       numeric,
  slippage_bps    numeric,     -- signed: positive = worse than reference for us
  fees            numeric,
  realized_pnl    numeric,
  latency_ms      integer,     -- signal_time → fill
  notes           text,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);
CREATE INDEX executions_started_idx ON executions(started_at DESC);

-- ───────────────────────── paper exchange ─────────────────────────
CREATE TABLE paper_account (
  id           integer PRIMARY KEY CHECK (id = 1),
  balance      numeric NOT NULL,          -- realised cash balance (USDC)
  initial      numeric NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE paper_positions (
  coin         text PRIMARY KEY,
  szi          numeric NOT NULL,          -- signed
  entry_px     numeric NOT NULL,
  leverage     numeric NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE paper_leverage (
  coin       text PRIMARY KEY,
  leverage   numeric NOT NULL
);

-- ───────────────────────── monitoring / audit ─────────────────────────
CREATE TABLE equity_snapshots (
  id              bigserial PRIMARY KEY,
  mode            text NOT NULL,
  equity          numeric NOT NULL,
  available       numeric,
  unrealized_pnl  numeric,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX equity_snapshots_idx ON equity_snapshots(mode, created_at DESC);

CREATE TABLE risk_events (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('info','warn','error','critical')),
  message     text NOT NULL,
  signal_id   bigint REFERENCES signals(id),
  data        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_events_idx ON risk_events(created_at DESC);

CREATE TABLE system_events (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('info','warn','error','critical')),
  message     text NOT NULL,
  data        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX system_events_idx ON system_events(created_at DESC);

CREATE TABLE notifications (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  message     text NOT NULL,
  channel     text NOT NULL DEFAULT 'telegram',
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','suppressed')),
  attempts    integer NOT NULL DEFAULT 0,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX notifications_pending_idx ON notifications(id) WHERE status = 'pending';

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  actor       text NOT NULL,                -- 'user:<name>', 'worker', 'system'
  action      text NOT NULL,
  target      text,
  data        jsonb,
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_idx ON audit_log(created_at DESC);

-- Paper exchange's own order book of record (lets restart recovery query paper orders by cloid,
-- exactly like it queries Hyperliquid in live mode).
CREATE TABLE paper_orders (
  cloid        text PRIMARY KEY,
  oid          bigserial UNIQUE,
  coin         text NOT NULL,
  side         text NOT NULL,
  state        text NOT NULL,
  orig_size    numeric NOT NULL,
  filled_size  numeric NOT NULL DEFAULT 0,
  avg_px       numeric,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE paper_fills (
  tid          bigserial PRIMARY KEY,
  oid          bigint NOT NULL,
  coin         text NOT NULL,
  side         text NOT NULL,
  size         numeric NOT NULL,
  price        numeric NOT NULL,
  fee          numeric NOT NULL,
  closed_pnl   numeric NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- deferral support: a signal that cannot be processed yet (e.g. its copy's open order is unresolved)
ALTER TABLE signals ADD COLUMN not_before timestamptz;
