-- Following a trader's individual Invo portfolios. A followed portfolio is read directly from Invo
-- (investments/get_investments, as Invo's app lists a portfolio's trades), so trades the trader never
-- posts to the feed are copied too.
CREATE TABLE followed_portfolios (
  portfolio_id       text PRIMARY KEY,
  trader_id          uuid NOT NULL REFERENCES traders(id),
  title              text,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','unfollowed')),
  followed_at        timestamptz NOT NULL DEFAULT now(),
  unfollowed_at      timestamptz,
  -- set once the trades open at follow time are recorded (those are never copied)
  watch_baseline_at  timestamptz,
  last_watched_at    timestamptz,
  invo_follow_status text CHECK (invo_follow_status IN ('ok','failed','not_required')),
  invo_follow_error  text
);
CREATE INDEX followed_portfolios_trader_idx ON followed_portfolios(trader_id) WHERE status = 'active';

-- Trades a trader POSTS from portfolios you do not follow are still copied unless this is turned off.
ALTER TABLE followed_traders ADD COLUMN copy_other_portfolios boolean NOT NULL DEFAULT true;
-- The earlier "only these portfolios" choice becomes: follow those portfolios, skip the others.
-- (Not followed on Invo by this migration: deployments make no outward changes.)
INSERT INTO followed_portfolios(portfolio_id, trader_id, status, followed_at, invo_follow_status)
  SELECT unnest(copy_portfolio_ids), trader_id, 'active', now(), 'not_required'
    FROM followed_traders WHERE copy_portfolio_ids IS NOT NULL
  ON CONFLICT (portfolio_id) DO NOTHING;
UPDATE followed_traders SET copy_other_portfolios = false WHERE copy_portfolio_ids IS NOT NULL;
ALTER TABLE followed_traders DROP COLUMN copy_portfolio_ids;

ALTER TABLE signals DROP CONSTRAINT signals_origin_check;
ALTER TABLE signals ADD CONSTRAINT signals_origin_check CHECK (origin IN ('feed','trade_poll','backfill','simulation','reconcile','portfolio'));

-- the unposted-trade check keeps its state in a new format
DELETE FROM worker_state WHERE key = 'unposted_trade_watch';
