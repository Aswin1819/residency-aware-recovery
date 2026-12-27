-- One layout for every site. A site abroad also gets the constraint in abroad.sql.
CREATE TABLE journal (
  stream text NOT NULL, seq bigint NOT NULL, epoch int NOT NULL,
  key text, body text, blind bytea,          -- readable form
  kid text, ct bytea,                        -- encrypted form
  c bytea NOT NULL, e bytea, tag bytea,      -- what the receipt says
  PRIMARY KEY (stream, seq)
);
CREATE INDEX journal_key ON journal (stream, key, seq DESC);
CREATE TABLE set_aside (LIKE journal);  -- rows that failed their check during a recovery; never served
CREATE TABLE marks (stream text PRIMARY KEY, seq bigint NOT NULL);  -- how far the home has shipped to this place
CREATE TABLE keys (kid text PRIMARY KEY, dek bytea NOT NULL, made_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE meta (k text PRIMARY KEY, v text NOT NULL);
INSERT INTO meta VALUES ('epoch', '0');
