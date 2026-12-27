CREATE TABLE releases (
    project TEXT NOT NULL, environment TEXT NOT NULL, version TEXT NOT NULL,
    PRIMARY KEY (project,environment,version)
) WITHOUT ROWID;
INSERT INTO releases VALUES ('booking','local','v1'), ('booking','local','v2');

ALTER TABLE traces ADD COLUMN project TEXT;
ALTER TABLE traces ADD COLUMN environment TEXT;
ALTER TABLE traces ADD COLUMN version TEXT;
CREATE INDEX release_traces ON traces(project,environment,version,start DESC);
PRAGMA user_version=9;
