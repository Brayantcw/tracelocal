ALTER TABLE spans ADD COLUMN source TEXT NOT NULL DEFAULT 'other';

CREATE TABLE trace_sources (
    trace_id TEXT NOT NULL, source TEXT NOT NULL, received INTEGER NOT NULL,
    PRIMARY KEY(trace_id, source)
) WITHOUT ROWID;

CREATE TABLE integration_stats (
    source TEXT PRIMARY KEY, count INTEGER NOT NULL, received INTEGER NOT NULL
);

CREATE TRIGGER record_source AFTER INSERT ON spans WHEN NEW.source != 'other' BEGIN
    INSERT INTO trace_sources VALUES (NEW.trace_id, NEW.source, unixepoch())
    ON CONFLICT(trace_id, source) DO UPDATE SET received = excluded.received;
END;

CREATE TRIGGER new_source_trace AFTER INSERT ON trace_sources BEGIN
    INSERT INTO integration_stats VALUES (NEW.source, 1, NEW.received)
    ON CONFLICT(source) DO UPDATE SET count = count + 1, received = excluded.received;
END;

CREATE TRIGGER additional_source_span AFTER UPDATE ON trace_sources BEGIN
    UPDATE integration_stats SET received = NEW.received WHERE source = NEW.source;
END;

PRAGMA user_version = 1;
