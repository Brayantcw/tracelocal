ALTER TABLE spans ADD COLUMN session_id TEXT;
CREATE TABLE session_traces (
    trace_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    source TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX session_members ON session_traces(session_id, source);

CREATE TRIGGER group_trace AFTER INSERT ON spans WHEN NEW.session_id IS NOT NULL BEGIN
    INSERT INTO session_traces VALUES (NEW.trace_id, NEW.session_id, NEW.source)
    ON CONFLICT(trace_id) DO NOTHING;
END;
PRAGMA user_version = 3;
