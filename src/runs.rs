//! The home page: one row per conversation, or per trace outside a conversation.
use axum::{
    Extension, Json,
    extract::{Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

#[derive(Clone)]
pub struct Settings {
    pub access: crate::access::Shared,
    pub enabled: Arc<AtomicBool>,
    pub error_type_only: Arc<AtomicBool>,
}

#[derive(Deserialize)]
pub struct Toggle {
    enabled: bool,
}

pub async fn saved(db: &SqlitePool, name: &str) -> sqlx::Result<bool> {
    let saved: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE name=?")
        .bind(name)
        .fetch_optional(db)
        .await?;
    Ok(saved.as_deref() == Some("on"))
}

async fn save(db: &SqlitePool, name: &str, enabled: bool) -> Result<(), StatusCode> {
    sqlx::query(
        "INSERT INTO settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
    )
    .bind(name)
    .bind(if enabled { "on" } else { "off" })
    .execute(db)
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(())
}

pub async fn set_error_type_only(
    State(db): State<SqlitePool>,
    Extension(settings): Extension<Settings>,
    Json(toggle): Json<Toggle>,
) -> Result<StatusCode, StatusCode> {
    save(&db, "error_type_only", toggle.enabled).await?;
    settings
        .error_type_only
        .store(toggle.enabled, Ordering::Relaxed);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn set_capture(
    State(db): State<SqlitePool>,
    Extension(capture): Extension<Settings>,
    Json(toggle): Json<Toggle>,
) -> Result<StatusCode, StatusCode> {
    save(&db, "capture", toggle.enabled).await?;
    capture.access.lock().unwrap().set_capture(toggle.enabled);
    capture.enabled.store(toggle.enabled, Ordering::Relaxed);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete_messages(State(db): State<SqlitePool>) -> Result<StatusCode, StatusCode> {
    sqlx::query("UPDATE spans SET content=NULL, expires=0 WHERE content IS NOT NULL")
        .execute(&db)
        .await
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Text to match literally with LIKE ... ESCAPE '!'.
pub fn escape(text: &str) -> String {
    text.replace('!', "!!")
        .replace('%', "!%")
        .replace('_', "!_")
}

#[derive(Deserialize)]
pub struct Search {
    #[serde(default)]
    q: String,
    #[serde(flatten)]
    labels: crate::projects::Selection,
}

#[derive(FromRow, Serialize)]
pub struct Run {
    id: String,
    session_id: Option<String>,
    /// The newest trace, which is the one to open when there is only one.
    trace_id: String,
    name: String,
    question: Option<String>,
    source: String,
    project: Option<String>,
    environment: Option<String>,
    version: Option<String>,
    start: i64,
    end: i64,
    duration: i64,
    traces: i64,
    count: i64,
    tokens: i64,
    models: i64,
    tools: i64,
    failures: i64,
    failed: bool,
    failed_step: Option<String>,
    error: Option<String>,
    waiting: bool,
    messages: bool,
}

// Only the newest traces are grouped and searched, so this stays quick with a long history.
const RUNS: &str = "
WITH scoped AS NOT MATERIALIZED (
    SELECT * FROM traces
    WHERE (?1='' OR project=?1) AND (?2='' OR environment=?2) AND (?3='' OR version=?3)
), recent AS MATERIALIZED (
    SELECT trace_id, start FROM scoped
    ORDER BY start DESC LIMIT 2000
), groups AS MATERIALIZED (
    SELECT coalesce(m.session_id, r.trace_id) AS gid, m.session_id, max(r.start) AS latest
    FROM recent r LEFT JOIN session_traces m USING(trace_id)
    WHERE ?4='' OR r.trace_id LIKE ?4 ESCAPE '!' OR m.session_id LIKE ?4 ESCAPE '!' OR EXISTS (
        SELECT 1 FROM spans s WHERE s.trace_id=r.trace_id AND (s.name LIKE ?4 ESCAPE '!'
            OR s.model LIKE ?4 ESCAPE '!' OR s.error LIKE ?4 ESCAPE '!'
            OR (s.expires>unixepoch() AND s.content LIKE ?4 ESCAPE '!')))
    GROUP BY gid ORDER BY latest DESC LIMIT 100
), members AS MATERIALIZED (
    SELECT g.gid, t.* FROM groups g CROSS JOIN session_traces m ON m.session_id=g.session_id
        CROSS JOIN scoped t ON t.trace_id=m.trace_id
    UNION ALL
    SELECT g.gid, t.* FROM groups g CROSS JOIN traces t ON t.trace_id=g.gid WHERE g.session_id IS NULL
), totals AS MATERIALIZED (
    SELECT gid, min(start) AS start, max(end) AS end, sum(end-start) AS duration, count(*) AS traces,
        sum(count) AS count, sum(tokens) AS reported, sum(failed) AS failures
    FROM members GROUP BY gid
), steps AS MATERIALIZED (
    SELECT m.gid, sum(s.kind='llm') AS models, sum(s.kind='tool') AS tools,
        sum(CASE WHEN s.kind IN ('llm','embedding') THEN s.input+s.output ELSE 0 END) AS tokens,
        max(s.failed AND s.parent='') AS failed, max(s.expires>unixepoch() AND s.content IS NOT NULL) AS messages
    FROM members m CROSS JOIN spans s ON s.trace_id=m.trace_id GROUP BY m.gid
)
SELECT g.gid AS id, g.session_id, last.trace_id, last.project, last.environment, last.version,
    coalesce((SELECT s.name FROM spans s WHERE s.trace_id=first.trace_id AND s.kind='agent' AND s.name!='operation'
        ORDER BY s.start, s.parent!='' LIMIT 1), first.name) AS name,
    (SELECT substr(json_extract(e.value,'$.body'),1,200) FROM spans s, json_each(s.content) e
        WHERE s.trace_id=first.trace_id AND s.expires>unixepoch() AND json_extract(e.value,'$.role')='user'
        ORDER BY s.start LIMIT 1) AS question,
    coalesce((SELECT source FROM trace_sources WHERE trace_id=last.trace_id ORDER BY received DESC, source LIMIT 1),'other') AS source,
    t.start, t.end, t.duration, t.traces, t.count, t.failures, k.models, k.tools,
    CASE WHEN k.models>0 THEN k.tokens ELSE t.reported END AS tokens,
    k.failed, coalesce(k.messages,0) AS messages, bad.name AS failed_step, bad.error,
    EXISTS (SELECT 1 FROM spans s WHERE s.trace_id=last.trace_id AND s.graph IS NOT NULL
        AND json_extract(s.graph,'$.event')='paused') AS waiting
FROM groups g JOIN totals t USING(gid) JOIN steps k USING(gid)
JOIN traces first ON first.trace_id=(SELECT trace_id FROM members WHERE gid=g.gid ORDER BY start, trace_id LIMIT 1)
JOIN traces last ON last.trace_id=(SELECT trace_id FROM members WHERE gid=g.gid ORDER BY start DESC, trace_id LIMIT 1)
LEFT JOIN spans bad ON t.failures>0 AND (bad.trace_id,bad.id)=(
    SELECT s.trace_id, s.id FROM members m CROSS JOIN spans s ON s.trace_id=m.trace_id
    WHERE m.gid=g.gid AND m.failed AND s.failed ORDER BY m.start DESC, s.end, s.start DESC LIMIT 1)
ORDER BY g.latest DESC";

pub async fn list(
    State(db): State<SqlitePool>,
    Query(search): Query<Search>,
) -> Result<Json<Vec<Run>>, StatusCode> {
    let q = search.q.trim();
    if q.len() > 200 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let pattern = if q.is_empty() {
        String::new()
    } else {
        format!("%{}%", escape(q))
    };
    sqlx::query_as(RUNS)
        .bind(search.labels.project)
        .bind(search.labels.environment)
        .bind(search.labels.version)
        .bind(pattern)
        .fetch_all(&db)
        .await
        .map(Json)
        .map_err(|e| {
            eprintln!("Runs query failed: {e}");
            StatusCode::INTERNAL_SERVER_ERROR
        })
}
