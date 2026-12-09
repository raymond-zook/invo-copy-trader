-- Per-trader portfolio choice: NULL copies every portfolio (previous behaviour); otherwise only
-- trades in these Invo portfolio ids are opened as copies. Positions already copied are always managed.
ALTER TABLE followed_traders ADD COLUMN copy_portfolio_ids text[];
