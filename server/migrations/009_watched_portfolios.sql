-- Importing the portfolios the Invo account watches, and reading live portfolios.
-- portfolio_type: Invo's type of the portfolio ('paper' or 'live'). Live portfolios mirror the trader's
-- real exchange account and are read from Invo's live position list instead of investments/get_investments.
-- NULL = not known yet (followed before this column existed): looked up on the next read.
ALTER TABLE followed_portfolios ADD COLUMN IF NOT EXISTS portfolio_type text;
-- source: 'manual' (followed on the trader page) or 'invo' (imported because the Invo account watches it).
ALTER TABLE followed_portfolios ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';
ALTER TABLE followed_portfolios DROP CONSTRAINT IF EXISTS followed_portfolios_source_check;
ALTER TABLE followed_portfolios ADD CONSTRAINT followed_portfolios_source_check CHECK (source IN ('manual','invo'));
