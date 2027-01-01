ALTER TABLE spans ADD COLUMN gateway TEXT;
CREATE INDEX gateway_recent ON spans(start DESC) WHERE gateway IS NOT NULL;
