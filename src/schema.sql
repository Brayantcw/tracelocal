CREATE TABLE IF NOT EXISTS spans (
    trace_id TEXT NOT NULL, id TEXT NOT NULL, parent TEXT NOT NULL,
    name TEXT NOT NULL, kind TEXT NOT NULL, start INTEGER NOT NULL,
    end INTEGER NOT NULL, failed INTEGER NOT NULL,
    input INTEGER NOT NULL, output INTEGER NOT NULL,
    PRIMARY KEY(trace_id, id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS traces (
    trace_id TEXT PRIMARY KEY, name TEXT NOT NULL, start INTEGER NOT NULL,
    end INTEGER NOT NULL, failed INTEGER NOT NULL, tokens INTEGER NOT NULL,
    count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recent ON traces(start DESC);

CREATE TRIGGER IF NOT EXISTS summarize AFTER INSERT ON spans BEGIN
    INSERT INTO traces (trace_id,name,start,end,failed,tokens,count) VALUES (
        NEW.trace_id, CASE WHEN NEW.parent = '' THEN NEW.name ELSE 'operation' END,
        NEW.start, NEW.end, NEW.failed, NEW.input + NEW.output, 1
    )
    ON CONFLICT(trace_id) DO UPDATE SET
        name = CASE WHEN NEW.parent = '' THEN NEW.name ELSE traces.name END,
        start = min(start, NEW.start), end = max(end, NEW.end),
        failed = max(failed, NEW.failed), tokens = tokens + NEW.input + NEW.output,
        count = count + 1;
END;
