use crate::projects::Selection;
use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use serde::Serialize;
use sqlx::{
    FromRow, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode},
};
use tokio::sync::{mpsc, oneshot};

#[derive(Default, FromRow, Serialize)]
pub struct Span {
    #[sqlx(skip)]
    #[serde(skip)]
    pub release: Option<crate::projects::Release>,
    #[serde(skip)]
    pub usage_mask: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gateway: Option<sqlx::types::Json<crate::gateway::Metrics>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph: Option<sqlx::types::Json<crate::graph::GraphEvent>>,
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    pub expires: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub source: String,
    pub trace_id: String,
    pub id: String,
    pub parent: String,
    pub name: String,
    pub kind: String,
    pub start: i64,
    pub end: i64,
    pub failed: bool,
    pub input: i64,
    pub output: i64,
}

#[derive(FromRow, Serialize)]
pub struct Trace {
    project: Option<String>,
    environment: Option<String>,
    version: Option<String>,
    session_id: Option<String>,
    source: String,
    trace_id: String,
    name: String,
    start: i64,
    end: i64,
    failed: bool,
    tokens: i64,
    count: i64,
}

pub async fn open(path: &std::path::Path, days: u32) -> sqlx::Result<SqlitePool> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .pragma("secure_delete", "ON")
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal);
    let db = SqlitePool::connect_with(options).await?;
    let mut tx = db.begin().await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *tx)
        .await?;
    if version > 11 {
        return Err(sqlx::Error::Protocol(
            "Database requires a newer TraceLocal release".into(),
        ));
    }
    if version < 7 {
        sqlx::query("DROP TRIGGER IF EXISTS summarize")
            .execute(&mut *tx)
            .await?;
    }
    sqlx::raw_sql(include_str!("schema.sql"))
        .execute(&mut *tx)
        .await?;
    if version == 0 {
        sqlx::raw_sql(include_str!("sources.sql"))
            .execute(&mut *tx)
            .await?;
    }
    if version < 2 {
        sqlx::raw_sql(
            "ALTER TABLE spans ADD COLUMN content TEXT;
            ALTER TABLE spans ADD COLUMN expires INTEGER;
            CREATE INDEX content_expiration ON spans(expires) WHERE expires IS NOT NULL;
            PRAGMA user_version=2;",
        )
        .execute(&mut *tx)
        .await?;
    }
    if version < 3 {
        sqlx::raw_sql(include_str!("sessions.sql"))
            .execute(&mut *tx)
            .await?;
    }
    if version < 4 {
        sqlx::raw_sql("ALTER TABLE spans ADD COLUMN graph TEXT; PRAGMA user_version=4;")
            .execute(&mut *tx)
            .await?;
    }
    if version < 5 {
        sqlx::raw_sql(
            "ALTER TABLE spans ADD COLUMN gateway TEXT;
            CREATE INDEX gateway_recent ON spans(start DESC) WHERE gateway IS NOT NULL;
            PRAGMA user_version=5;",
        )
        .execute(&mut *tx)
        .await?;
    }
    if version < 6 {
        sqlx::raw_sql(
            "ALTER TABLE spans ADD COLUMN model TEXT;
            CREATE INDEX analytics_calls ON spans(trace_id,kind,input,output)
              WHERE kind IN ('llm','embedding');
            PRAGMA user_version=6;",
        )
        .execute(&mut *tx)
        .await?;
    }
    if version < 7 {
        sqlx::raw_sql(
            "ALTER TABLE traces ADD COLUMN received_at INTEGER;
            UPDATE traces SET received_at=min(unixepoch(),end/1000000);
            CREATE INDEX trace_expiry ON traces(received_at);
            CREATE TRIGGER trace_receipt AFTER INSERT ON traces BEGIN
              UPDATE traces SET received_at=unixepoch() WHERE trace_id=NEW.trace_id;
            END;
            PRAGMA user_version=7;",
        )
        .execute(&mut *tx)
        .await?;
    }
    if version < 8 {
        sqlx::raw_sql(
            "ALTER TABLE spans ADD COLUMN usage_mask INTEGER;
            PRAGMA user_version=8;",
        )
        .execute(&mut *tx)
        .await?;
    }
    if version < 9 {
        sqlx::raw_sql(include_str!("projects.sql"))
            .execute(&mut *tx)
            .await?;
    }
    if version < 10 {
        sqlx::raw_sql(
            "ALTER TABLE spans ADD COLUMN error TEXT;
            CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
            PRAGMA user_version=10;",
        )
        .execute(&mut *tx)
        .await?;
    }
    if version < 11 {
        sqlx::raw_sql(
            "CREATE TRIGGER trace_activity AFTER UPDATE OF count ON traces
             WHEN NEW.count > OLD.count BEGIN
               UPDATE traces SET received_at=unixepoch() WHERE trace_id=NEW.trace_id;
             END;
             PRAGMA user_version=11;",
        )
        .execute(&mut *tx)
        .await?;
    }
    purge(&mut tx, days).await?;
    tx.commit().await?;
    Ok(db)
}

async fn purge(tx: &mut sqlx::SqliteConnection, days: u32) -> sqlx::Result<bool> {
    sqlx::query("UPDATE spans SET content=NULL WHERE expires<=unixepoch() AND content IS NOT NULL")
        .execute(&mut *tx)
        .await?;
    let cutoff: i64 = sqlx::query_scalar("SELECT unixepoch()-?*86400")
        .bind(days)
        .fetch_one(&mut *tx)
        .await?;
    for table in ["spans", "trace_sources", "session_traces"] {
        sqlx::query(&format!("DELETE FROM {table} WHERE trace_id IN (SELECT trace_id FROM traces WHERE received_at<=?)"))
            .bind(cutoff).execute(&mut *tx).await?;
    }
    let removed = sqlx::query("DELETE FROM traces WHERE received_at<=?")
        .bind(cutoff)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        > 0;
    if removed {
        sqlx::query("DELETE FROM integration_stats")
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO integration_stats SELECT source,count(*),max(received) FROM trace_sources GROUP BY source")
            .execute(&mut *tx).await?;
    }
    Ok(removed)
}

async fn cleanup(db: &SqlitePool, days: u32) -> sqlx::Result<bool> {
    let mut tx = db.begin().await?;
    let removed = purge(&mut tx, days).await?;
    tx.commit().await?;
    Ok(removed)
}

pub async fn expire(db: SqlitePool, days: u32, cache: crate::analytics::Cache) {
    scheduled_cleanup(db, days, std::time::Duration::from_secs(60), cache).await;
}

async fn scheduled_cleanup(
    db: SqlitePool,
    days: u32,
    interval: std::time::Duration,
    cache: crate::analytics::Cache,
) {
    loop {
        tokio::time::sleep(interval).await;
        match cleanup(&db, days).await {
            Ok(true) => cache.invalidate(),
            Ok(false) => (),
            Err(_) => eprintln!("Retention cleanup failed; retrying in one minute"),
        }
    }
}

#[tokio::test]
async fn only_new_spans_refresh_retention() {
    let directory = tempfile::tempdir().unwrap();
    let db = open(&directory.path().join("traces.sqlite"), 30)
        .await
        .unwrap();
    sqlx::raw_sql(
        "INSERT INTO spans(trace_id,id,parent,name,kind,start,end,failed,input,output)
         VALUES ('active','one','','a','agent',1,2,0,0,0), ('retry','one','','a','agent',1,2,0,0,0);
         UPDATE traces SET received_at=unixepoch()-31*86400;
         INSERT INTO spans(trace_id,id,parent,name,kind,start,end,failed,input,output)
         VALUES ('active','two','one','b','tool',1,2,0,0,0), ('retry','one','','a','agent',1,2,0,0,0)
         ON CONFLICT(trace_id,id) DO NOTHING;",
    )
    .execute(&db).await.unwrap();
    assert!(cleanup(&db, 30).await.unwrap());
    assert!(!cleanup(&db, 30).await.unwrap());
    let ids: Vec<String> = sqlx::query_scalar("SELECT trace_id FROM spans")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(ids, ["active", "active"]);
}

#[tokio::test]
async fn scheduled_retention_keeps_recent_metadata_and_updates_counts() {
    let directory = tempfile::tempdir().unwrap();
    let db = open(&directory.path().join("traces.sqlite"), 30)
        .await
        .unwrap();
    sqlx::raw_sql("INSERT INTO spans(trace_id,id,parent,name,kind,start,end,failed,input,output,source,session_id,content,expires)
                VALUES ('old','one','','a','llm',1,2,0,1,1,'claude','test','[]',0),
                       ('new','two','','a','llm',3,4,0,1,1,'claude','test','[]',0);
                UPDATE traces SET received_at=unixepoch()-31*86400 WHERE trace_id='old';")
                .execute(&db).await.unwrap();
    let worker = tokio::spawn(scheduled_cleanup(
        db.clone(),
        30,
        std::time::Duration::from_millis(10),
        crate::analytics::Cache::default(),
    ));
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while sqlx::query_scalar::<_, i64>("SELECT count(*) FROM traces")
            .fetch_one(&db)
            .await
            .unwrap()
            != 1
        {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    worker.abort();
    let remaining: (String, Option<String>) = sqlx::query_as("SELECT trace_id,content FROM spans")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(remaining, ("new".into(), None));
    for table in ["session_traces", "trace_sources", "spans"] {
        assert_eq!(
            sqlx::query_scalar::<_, i64>(&format!("SELECT count(*) FROM {table}"))
                .fetch_one(&db)
                .await
                .unwrap(),
            1
        );
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count FROM integration_stats")
            .fetch_one(&db)
            .await
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn startup_removes_old_traces_and_rejects_future_schemas() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("traces.sqlite");
    let db = open(&path, 30).await.unwrap();
    sqlx::raw_sql("INSERT INTO spans(trace_id,id,parent,name,kind,start,end,failed,input,output,source,content,expires)
        VALUES ('old','one','','a','llm',1,2,0,1,1,'other','[]',0),
               ('recent','two','','a','llm',3,4,0,1,1,'other','[]',0);
        UPDATE traces SET received_at=unixepoch()-31*86400 WHERE trace_id='old';")
        .execute(&db).await.unwrap();
    db.close().await;
    let db = open(&path, 30).await.unwrap();
    let rows: Vec<(String, Option<String>)> = sqlx::query_as("SELECT trace_id, content FROM spans")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(rows, vec![("recent".into(), None)]);
    sqlx::query("PRAGMA user_version=100")
        .execute(&db)
        .await
        .unwrap();
    db.close().await;
    assert!(open(&path, 30).await.is_err());
}

pub struct Write {
    pub rows: Vec<Span>,
    pub done: oneshot::Sender<bool>,
}

async fn commit(db: &SqlitePool, batch: &[Write]) -> sqlx::Result<bool> {
    let mut tx = db.begin().await?;
    let mut changed = false;
    for job in batch {
        let mut query = sqlx::QueryBuilder::new(
            "INSERT INTO spans (trace_id,id,parent,name,kind,start,end,failed,input,output,source,content,expires,session_id,graph,gateway,model,usage_mask,error) ",
        );
        query.push_values(&job.rows, |mut b, s| {
            b.push_bind(&s.trace_id)
                .push_bind(&s.id)
                .push_bind(&s.parent)
                .push_bind(&s.name)
                .push_bind(&s.kind)
                .push_bind(s.start)
                .push_bind(s.end)
                .push_bind(s.failed)
                .push_bind(s.input)
                .push_bind(s.output)
                .push_bind(&s.source)
                .push_bind(&s.content)
                .push_bind(s.expires)
                .push_bind(&s.session_id)
                .push_bind(&s.graph)
                .push_bind(&s.gateway)
                .push_bind(&s.model)
                .push_bind(s.usage_mask)
                .push_bind(&s.error);
        });
        query.push(" ON CONFLICT(trace_id,id) DO NOTHING");
        if job.rows.iter().any(|s| s.release.is_some()) {
            query.push(" RETURNING trace_id,id");
            let added: std::collections::HashSet<(String, String)> = query
                .build_query_as()
                .persistent(false)
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .collect();
            changed |= !added.is_empty();
            let mut labels = std::collections::HashMap::new();
            for span in &job.rows {
                if let Some(release) = &span.release
                    && added.contains(&(span.trace_id.clone(), span.id.clone()))
                {
                    labels.entry(&span.trace_id).or_insert(release);
                }
            }
            if !labels.is_empty() {
                let mut update =
                    sqlx::QueryBuilder::new("WITH approved(id,project,environment,version) AS (");
                update.push_values(labels, |mut values, (id, r)| {
                    values
                        .push_bind(id)
                        .push_bind(&r.project)
                        .push_bind(&r.environment)
                        .push_bind(&r.version);
                });
                update.push(") UPDATE traces SET project=a.project,environment=a.environment,version=a.version
                    FROM approved a WHERE traces.trace_id=a.id AND traces.project IS NULL");
                update.build().persistent(false).execute(&mut *tx).await?;
            }
        } else {
            changed |= query
                .build()
                .persistent(false)
                .execute(&mut *tx)
                .await?
                .rows_affected()
                > 0;
        }
    }
    tx.commit().await?;
    Ok(changed)
}

pub async fn writer(
    db: SqlitePool,
    mut jobs: mpsc::Receiver<Write>,
    drain: tokio_util::sync::CancellationToken,
    cache: crate::analytics::Cache,
) {
    let mut batch = Vec::new();
    loop {
        tokio::select! {
            _ = drain.cancelled(), if !jobs.is_closed() => { jobs.close(); continue; }
            n = jobs.recv_many(&mut batch,8) => if n == 0 { break; },
        }
        let result = commit(&db, &batch).await;
        match result {
            Ok(true) => cache.invalidate(),
            Ok(false) => (),
            Err(_) => eprintln!("Failed to commit trace batch"),
        }
        for job in batch.drain(..) {
            let _ = job.done.send(result.is_ok());
        }
    }
}

pub async fn recent(
    State(db): State<SqlitePool>,
    axum::extract::Query(labels): axum::extract::Query<crate::projects::Selection>,
) -> Result<Json<Vec<Trace>>, StatusCode> {
    sqlx::query_as(
        "SELECT traces.*, (SELECT session_id FROM session_traces WHERE trace_id=traces.trace_id) AS session_id,
        COALESCE((SELECT source FROM trace_sources
        WHERE trace_id=traces.trace_id ORDER BY received DESC, source LIMIT 1), 'other') AS source
        FROM traces WHERE (?1='' OR project=?1) AND (?2='' OR environment=?2) AND (?3='' OR version=?3)
        ORDER BY start DESC LIMIT 100",
    )
    .bind(labels.project).bind(labels.environment).bind(labels.version)
    .fetch_all(&db)
    .await
    .map(Json)
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[derive(FromRow, Serialize)]
pub struct Integration {
    source: String,
    count: i64,
    received: i64,
}

pub async fn integrations(
    State(db): State<SqlitePool>,
) -> Result<Json<Vec<Integration>>, StatusCode> {
    sqlx::query_as("SELECT * FROM integration_stats")
        .fetch_all(&db)
        .await
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

pub async fn detail(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Span>>, StatusCode> {
    sqlx::query_as(
        "SELECT trace_id,id,parent,name,kind,start,end,failed,input,output,source,session_id,graph,gateway,model,usage_mask,error,
        CASE WHEN expires>unixepoch() THEN content END AS content,
        CASE WHEN expires<=unixepoch() THEN 0 ELSE expires END AS expires
        FROM spans WHERE trace_id=? ORDER BY start, id LIMIT 2000",
    )
    .bind(id)
    .fetch_all(&db)
    .await
    .map(Json)
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[derive(FromRow, Serialize)]
pub struct Model {
    source: String,
    model: String,
    requests: i64,
    failures: i64,
    streams: i64,
    usage_reports: i64,
    input: i64,
    output: i64,
    latency_ms: f64,
    first_ms: Option<f64>,
    tokens_per_second: Option<f64>,
}

pub async fn gateway(
    State(db): State<SqlitePool>,
    axum::Extension(port): axum::Extension<Option<u16>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let models = sqlx::query_as::<_, Model>("SELECT source, json_extract(gateway,'$.model') AS model,
        count(*) AS requests, sum(failed) AS failures, sum(json_extract(gateway,'$.stream')) AS streams,
        sum(json_extract(gateway,'$.usage_reported')) AS usage_reports,
        sum(input) AS input, sum(output) AS output, avg(end-start)/1000.0 AS latency_ms,
        avg(json_extract(gateway,'$.first_ms')) AS first_ms,
        avg(CASE WHEN output>0 AND end>start AND failed=0 THEN output*1000000.0/(end-start) END) AS tokens_per_second
        FROM (SELECT * FROM spans WHERE gateway IS NOT NULL ORDER BY start DESC LIMIT 1000)
        GROUP BY source, json_extract(gateway,'$.model') ORDER BY requests DESC, source, model")
        .fetch_all(&db).await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::json!({"port":port,"models":models})))
}

const SESSION_TURNS: &str = "SELECT traces.*, session_id, source
    FROM session_traces JOIN traces USING(trace_id)
    WHERE session_id=?1 AND (?2='' OR project=?2) AND (?3='' OR environment=?3)
        AND (?4='' OR version=?4)
    ORDER BY start DESC, trace_id LIMIT 100";

pub async fn history(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
    Query(labels): Query<Selection>,
) -> Result<Json<Vec<Span>>, StatusCode> {
    sqlx::query_as(&format!(
        "SELECT spans.* FROM spans JOIN ({SESSION_TURNS}) USING(trace_id)
        WHERE expires>unixepoch() ORDER BY spans.start DESC, spans.id LIMIT 200",
    ))
    .bind(id)
    .bind(labels.project)
    .bind(labels.environment)
    .bind(labels.version)
    .fetch_all(&db)
    .await
    .map(Json)
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Timing and metadata of a session's steps, without content or LangGraph events.
pub async fn steps(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
    Query(labels): Query<Selection>,
) -> Result<Json<Vec<Span>>, StatusCode> {
    sqlx::query_as(&format!(
        "SELECT trace_id,id,parent,name,kind,start,end,failed,input,output,source,session_id,graph,gateway,model,usage_mask,error,
        NULL AS content, CASE WHEN expires<=unixepoch() THEN 0 ELSE expires END AS expires
        FROM spans WHERE graph IS NULL AND trace_id IN
        (SELECT trace_id FROM ({SESSION_TURNS}))
        ORDER BY start DESC, id LIMIT 2000",
    ))
    .bind(id)
    .bind(labels.project)
    .bind(labels.environment)
    .bind(labels.version)
    .fetch_all(&db)
    .await
    .map(Json)
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

pub async fn turns(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
    Query(labels): Query<Selection>,
) -> Result<Json<Vec<Trace>>, StatusCode> {
    sqlx::query_as(SESSION_TURNS)
        .bind(id)
        .bind(labels.project)
        .bind(labels.environment)
        .bind(labels.version)
        .fetch_all(&db)
        .await
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}
