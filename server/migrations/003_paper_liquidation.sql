-- Simulated liquidations in paper mode (Hyperliquid isolated-margin rules).
ALTER TABLE paper_fills ADD COLUMN IF NOT EXISTS liquidation boolean NOT NULL DEFAULT false;

ALTER TABLE position_updates DROP CONSTRAINT IF EXISTS position_updates_kind_check;
ALTER TABLE position_updates ADD CONSTRAINT position_updates_kind_check
  CHECK (kind IN ('open','increase','reduce','close','manual_close','emergency_close','reconcile_adjust','status_change','liquidation'));
