-- Dashboard display preferences (time zone and clock for showing times). Display only: the bot's own
-- logic keeps working in UTC.
ALTER TABLE settings DROP CONSTRAINT IF EXISTS settings_key_check;
ALTER TABLE settings ADD CONSTRAINT settings_key_check
  CHECK (key IN ('trading','discovery','risk','execution','notifications','display'));
