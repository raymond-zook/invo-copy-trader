-- Auto-import of the traders you follow on Invo, and keeping Invo follows when you unfollow here.
-- source 'invo': followed here because the Invo account follows them (auto-import).
ALTER TABLE followed_traders DROP CONSTRAINT IF EXISTS followed_traders_source_check;
ALTER TABLE followed_traders ADD CONSTRAINT followed_traders_source_check CHECK (source IN ('manual','auto','invo'));
-- invo_follow_status 'kept': unfollowed here, but the Invo follow was deliberately left in place
-- ("never unfollow on Invo"), so the bot will not unfollow on Invo later.
ALTER TABLE followed_traders DROP CONSTRAINT IF EXISTS followed_traders_invo_follow_status_check;
ALTER TABLE followed_traders ADD CONSTRAINT followed_traders_invo_follow_status_check
  CHECK (invo_follow_status IN ('pending','ok','failed','not_required','kept'));
ALTER TABLE followed_portfolios DROP CONSTRAINT IF EXISTS followed_portfolios_invo_follow_status_check;
ALTER TABLE followed_portfolios ADD CONSTRAINT followed_portfolios_invo_follow_status_check
  CHECK (invo_follow_status IN ('ok','failed','not_required','kept'));
