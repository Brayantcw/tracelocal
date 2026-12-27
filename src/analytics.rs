use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Default)]
pub struct Cache(Arc<Mutex<Reports>>);

#[derive(Default)]
struct Reports {
    generation: u64,
    entries: HashMap<Filters, (Instant, serde_json::Value)>,
}

impl Cache {
    pub fn invalidate(&self) {
        let mut reports = self.0.lock().unwrap();
        reports.generation = reports.generation.wrapping_add(1);
        reports.entries.clear();
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Hash)]
pub struct Filters {
    hours: Option<i64>,
    source: Option<String>,
    #[serde(default)]
    failed: bool,
    #[serde(flatten)]
    labels: crate::projects::Selection,
}

#[derive(FromRow)]
struct Samples {
    bucket: i64,
    failures: i64,
    input: i64,
    output: i64,
    durations: sqlx::types::Json<Vec<i64>>,
}

#[derive(Serialize)]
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

impl Samples {
    fn summarize(&mut self) -> Bucket {
        let durations = &mut self.durations.0;
        durations.sort_unstable();
        let percentile =
            |p: usize| durations[(durations.len() * p).div_ceil(100) - 1] as f64 / 1000.0;
        Bucket {
            bucket: self.bucket,
            traces: durations.len() as i64,
            failures: self.failures,
            input: self.input,
            output: self.output,
            p50: percentile(50),
            p95: percentile(95),
            p99: percentile(99),
        }
    }
}

fn summarize(samples: Vec<Samples>) -> (Option<Bucket>, Vec<Bucket>) {
    if samples.is_empty() {
        return (None, Vec::new());
    }
    let mut total = Samples {
        bucket: -1,
        failures: 0,
        input: 0,
        output: 0,
        durations: sqlx::types::Json(Vec::with_capacity(
            samples.iter().map(|s| s.durations.len()).sum(),
        )),
    };
    let mut series = Vec::with_capacity(samples.len());
    for mut sample in samples {
        series.push(sample.summarize());
        total.failures += sample.failures;
        total.input += sample.input;
        total.output += sample.output;
        total.durations.append(&mut sample.durations);
    }
    (Some(total.summarize()), series)
}

#[derive(FromRow, Serialize)]
struct Operation {
    source: String,
    kind: String,
    label: Option<String>,
    calls: i64,
    complete: i64,
    unknown: i64,
    failures: i64,
    input: i64,
    output: i64,
    latency: f64,
}

const WINDOW: &str = "WITH selected AS (
    SELECT trace_id, start, end-start AS duration, failed
    FROM traces t WHERE start>=?1 AND start<?2 AND (?4=0 OR failed=1) AND
    (?5='' OR project=?5) AND (?6='' OR environment=?6) AND (?7='' OR version=?7) AND
    (?3='' OR COALESCE((SELECT source FROM trace_sources WHERE trace_id=t.trace_id
        ORDER BY received DESC, source LIMIT 1), 'other')=?3)
)";

// Keep a single duration per trace, including traces with no model spans.
const SERIES: &str = "
SELECT (t.start-?1)/?8 AS bucket, sum(t.failed) AS failures,
       coalesce(sum((SELECT sum(input) FROM spans WHERE trace_id=t.trace_id AND kind IN ('llm','embedding'))),0) AS input,
       coalesce(sum((SELECT sum(output) FROM spans WHERE trace_id=t.trace_id AND kind IN ('llm','embedding'))),0) AS output,
       json_group_array(t.duration) AS durations
FROM selected t GROUP BY bucket ORDER BY bucket";

const OPERATIONS: &str = "
SELECT s.source,s.kind,
    CASE WHEN s.kind='tool' THEN s.name
         ELSE coalesce(s.model,nullif(json_extract(s.gateway,'$.model'),'Unlisted model')) END AS label,
    count(*) AS calls, sum(s.failed) AS failures, sum(s.input) AS input, sum(s.output) AS output,
    sum(CASE WHEN s.usage_mask=3 OR (s.kind='embedding' AND s.usage_mask=1) THEN 1 ELSE 0 END) AS complete,
    sum(CASE WHEN s.usage_mask IS NULL AND coalesce(json_extract(s.gateway,'$.usage_reported'),1)=1 THEN 1 ELSE 0 END) AS unknown,
    avg(s.end-s.start)/1000.0 AS latency
FROM selected t JOIN spans s ON t.trace_id=s.trace_id
WHERE s.kind IN ('llm','embedding','tool')
GROUP BY s.source,s.kind,label ORDER BY calls DESC,s.source,label";

fn validate_source(source: &str) -> Result<(), StatusCode> {
    match source {
        "" | "other" | "ollama" | "lmstudio" | "copilot" | "claude" => Ok(()),
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

#[derive(Deserialize)]
pub struct Interval {
    #[serde(flatten)]
    labels: crate::projects::Selection,
    start: i64,
    end: i64,
    #[serde(default)]
    source: String,
    #[serde(default)]
    failed: bool,
    #[serde(default)]
    page: u32,
}

pub async fn traces(
    State(db): State<SqlitePool>,
    Query(q): Query<Interval>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    validate_source(&q.source)?;
    if q.start < 0 || q.end <= q.start || q.end - q.start > 30 * 86_400_000_000 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let sql = format!(
        "{WINDOW}
        SELECT t.*, st.session_id, COALESCE((SELECT source FROM trace_sources
          WHERE trace_id=t.trace_id ORDER BY received DESC, source LIMIT 1),'other') AS source
        FROM selected JOIN traces t USING(trace_id) LEFT JOIN session_traces st USING(trace_id)
        ORDER BY t.start DESC,t.trace_id LIMIT 101 OFFSET ?8"
    );
    let mut rows = sqlx::query_as::<_, crate::storage::Trace>(&sql)
        .bind(q.start)
        .bind(q.end)
        .bind(q.source)
        .bind(q.failed)
        .bind(q.labels.project)
        .bind(q.labels.environment)
        .bind(q.labels.version)
        .bind(i64::from(q.page) * 100)
        .fetch_all(&db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let more = rows.len() > 100;
    rows.truncate(100);
    Ok(Json(serde_json::json!({"traces":rows,"more":more})))
}

pub async fn report(
    State(db): State<SqlitePool>,
    axum::Extension(cache): axum::Extension<Cache>,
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
    let source = filters.source.as_deref().unwrap_or_default();
    validate_source(source)?;
    let key = filters.clone();
    let generation = {
        let reports = cache.0.lock().unwrap();
        if let Some((at, report)) = reports.entries.get(&key)
            && at.elapsed() < Duration::from_secs(30)
        {
            return Ok(Json(report.clone()));
        }
        reports.generation
    };
    let at = Instant::now();
    let end = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as i64;
    let start = end - hours * 3_600_000_000;
    let width = (end - start) / buckets;
    let error = |_| StatusCode::INTERNAL_SERVER_ERROR;
    let mut tx = db.begin().await.map_err(error)?;
    let samples = sqlx::query_as::<_, Samples>(&format!("{WINDOW}{SERIES}"))
        .bind(start)
        .bind(end)
        .bind(source)
        .bind(filters.failed)
        .bind(&filters.labels.project)
        .bind(&filters.labels.environment)
        .bind(&filters.labels.version)
        .bind(width)
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    let operations = sqlx::query_as::<_, Operation>(&format!("{WINDOW}{OPERATIONS}"))
        .bind(start)
        .bind(end)
        .bind(source)
        .bind(filters.failed)
        .bind(&filters.labels.project)
        .bind(&filters.labels.environment)
        .bind(&filters.labels.version)
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    tx.commit().await.map_err(error)?;
    let (summary, series) = tokio::task::spawn_blocking(move || summarize(samples))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let report = serde_json::json!({"start":start,"end":end,"buckets":buckets,
        "summary":summary,"series":series,"operations":operations});
    // A commit while this snapshot was being calculated must not repopulate stale data.
    let mut reports = cache.0.lock().unwrap();
    if reports.generation == generation {
        if reports.entries.len() >= 64 {
            reports.entries.clear();
        }
        reports.entries.insert(key, (at, report.clone()));
    }
    Ok(Json(report))
}
