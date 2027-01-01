ALTER TABLE spans ADD COLUMN content TEXT;
ALTER TABLE spans ADD COLUMN expires INTEGER;
CREATE INDEX content_expiration ON spans(expires) WHERE expires IS NOT NULL;
