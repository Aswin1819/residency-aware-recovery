-- The database abroad refuses what the border guard should never have sent.
ALTER TABLE journal ADD CONSTRAINT abroad CHECK (
  stream = 'open' OR (stream = 'sealed' AND key IS NULL AND body IS NULL AND blind IS NULL AND ct IS NOT NULL));
CREATE FUNCTION no_keys() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'keys may not be stored here'; END $$;
CREATE TRIGGER no_keys BEFORE INSERT ON keys FOR EACH ROW EXECUTE FUNCTION no_keys();
