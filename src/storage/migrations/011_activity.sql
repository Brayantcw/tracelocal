CREATE TRIGGER trace_activity AFTER UPDATE OF count ON traces
WHEN NEW.count > OLD.count BEGIN
    UPDATE traces SET received_at=unixepoch() WHERE trace_id=NEW.trace_id;
END;
