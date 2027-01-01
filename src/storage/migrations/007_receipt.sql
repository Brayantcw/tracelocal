ALTER TABLE traces ADD COLUMN received_at INTEGER;
UPDATE traces SET received_at=min(unixepoch(),end/1000000);
CREATE INDEX trace_expiry ON traces(received_at);
CREATE TRIGGER trace_receipt AFTER INSERT ON traces BEGIN
    UPDATE traces SET received_at=unixepoch() WHERE trace_id=NEW.trace_id;
END;
