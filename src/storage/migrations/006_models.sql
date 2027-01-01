ALTER TABLE spans ADD COLUMN model TEXT;
CREATE INDEX analytics_calls ON spans(trace_id,kind,input,output)
    WHERE kind IN ('llm','embedding');
