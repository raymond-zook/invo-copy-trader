-- Trader profile photos: the photo URL and fallback colour Invo gives (ownerAvatarUrl / ownerAvatarColor).
-- The photo itself is fetched and cached by the API (only from Invo's image hosts).
ALTER TABLE traders ADD COLUMN IF NOT EXISTS avatar_url text;
ALTER TABLE traders ADD COLUMN IF NOT EXISTS avatar_color text;
