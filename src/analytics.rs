use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Deserialize)]
pub struct Filters {
    hours: Option<i64>,
    source: Option<String>,
}

#[derive(FromRow, Serialize)]
struct Bucket {
    bucket: i64,
    traces: i64,
    failures: i64,
    input: i64,
    output: i64,
    p50: f64,
    p95: f64,
    p99: f64,
}

#[derive(FromRow, Serialize)]
struct Operation {
    source: String,
    kind: String,
    label: Option<String>,
    calls: i64,
    failures: i64,
    input: i64,
    output: i64,
    latency: f64,
}

const WINDOW: &str = "WITH selected AS (
    SELECT trace_id, start, end-start AS duration, failed
    FROM traces t WHERE start>=?1 AND start<?2 AND
    (?3='' OR COALESCE((SELECT source FROM trace_sources WHERE trace_id=t.trace_id
        ORDER BY received DESC, source LIMIT 1), 'other')=?3)
)";

const SERIES: &str = ",
totals AS (
    SELECT t.trace_id, (t.start-?1)/?4 AS bucket, t.duration, t.failed,
           coalesce(sum(s.input),0) AS input, coalesce(sum(s.output),0) AS output
    FROM selected t LEFT JOIN spans s ON s.trace_id=t.trace_id
        AND s.kind IN ('llm','embedding')
    GROUP BY t.trace_id
), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY bucket ORDER BY duration) AS ranking,
        count(*) OVER (PARTITION BY bucket) AS n
    FROM (SELECT bucket,duration,failed,input,output FROM totals
          UNION ALL SELECT -1,duration,failed,input,output FROM totals)
)
SELECT bucket, count(*) AS traces, sum(failed) AS failures, sum(input) AS input, sum(output) AS output,
       max(CASE WHEN ranking=(n*50+99)/100 THEN duration END)/1000.0 AS p50,
       max(CASE WHEN ranking=(n*95+99)/100 THEN duration END)/1000.0 AS p95,
       max(CASE WHEN ranking=(n*99+99)/100 THEN duration END)/1000.0 AS p99
FROM ranked GROUP BY bucket ORDER BY bucket";

const OPERATIONS: &str = "
SELECT s.source,s.kind,
    CASE WHEN s.kind='tool' THEN s.name
         ELSE coalesce(s.model,nullif(json_extract(s.gateway,'$.model'),'Unlisted model')) END AS label,
    count(*) AS calls, sum(s.failed) AS failures, sum(s.input) AS input, sum(s.output) AS output,
    avg(s.end-s.start)/1000.0 AS latency
FROM selected t JOIN spans s ON t.trace_id=s.trace_id
WHERE s.kind IN ('llm','embedding','tool')
GROUP BY s.source,s.kind,label ORDER BY calls DESC,s.source,label";

pub async fn report(
    State(db): State<SqlitePool>,
    Query(filters): Query<Filters>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let hours = filters.hours.unwrap_or(24);
    let buckets = match hours {
        1 => 12,
        24 => 24,
        168 => 28,
        720 => 30,
        _ => return Err(StatusCode::BAD_REQUEST),
    };
    let source = filters.source.unwrap_or_default();
    if !matches!(
        source.as_str(),
        "" | "other" | "ollama" | "lmstudio" | "copilot" | "claude"
    ) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let end = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as i64;
    let start = end - hours * 3_600_000_000;
    let width = (end - start) / buckets;
    let error = |_| StatusCode::INTERNAL_SERVER_ERROR;
    let mut tx = db.begin().await.map_err(error)?;
    let series = sqlx::query_as::<_, Bucket>(&format!("{WINDOW}{SERIES}"))
        .bind(start)
        .bind(end)
        .bind(&source)
        .bind(width)
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    let operations = sqlx::query_as::<_, Operation>(&format!("{WINDOW}{OPERATIONS}"))
        .bind(start)
        .bind(end)
        .bind(source)
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    tx.commit().await.map_err(error)?;
    Ok(Json(
        serde_json::json!({"start":start,"end":end,"buckets":buckets,
        "summary":series.first(),"series":series.iter().skip(1).collect::<Vec<_>>(),"operations":operations}),
    ))
}
