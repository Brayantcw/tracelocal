use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio_stream::StreamExt as _;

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

/// What to include, shared by the report and the lists behind it.
#[derive(Clone, Deserialize, Eq, PartialEq, Hash)]
pub struct Scope {
    #[serde(default)]
    source: String,
    #[serde(default, deserialize_with = "flag")]
    failed: bool,
    #[serde(default)]
    agent: String,
    #[serde(flatten)]
    labels: crate::projects::Selection,
}

/// Query values inside a flattened struct always arrive as text.
fn flag<'de, D: serde::Deserializer<'de>>(value: D) -> Result<bool, D::Error> {
    String::deserialize(value)?
        .parse()
        .map_err(serde::de::Error::custom)
}

impl Scope {
    fn validate(&self) -> Result<(), StatusCode> {
        match self.source.as_str() {
            "" | "other" | "ollama" | "lmstudio" | "copilot" | "claude" => Ok(()),
            _ => Err(StatusCode::BAD_REQUEST),
        }
    }
}

#[derive(Clone, Deserialize, Eq, PartialEq, Hash)]
pub struct Filters {
    hours: Option<i64>,
    #[serde(flatten)]
    scope: Scope,
}

// The agent is the first one that started in the trace, or the root if none was reported.
const WINDOW: &str = "WITH selected AS (
    SELECT trace_id, start, end-start AS duration, failed, name
    FROM traces t WHERE start>=?1 AND start<?2 AND (?4=0 OR failed=1) AND
    (?5='' OR project=?5) AND (?6='' OR environment=?6) AND (?7='' OR version=?7) AND
    (?3='' OR COALESCE((SELECT source FROM trace_sources WHERE trace_id=t.trace_id
        ORDER BY received DESC, source LIMIT 1), 'other')=?3) AND
    (?8='' OR COALESCE((SELECT name FROM spans WHERE trace_id=t.trace_id AND kind='agent' AND name!='operation'
        ORDER BY start, parent!='' LIMIT 1), name)=?8)
)";

// Keep the time index for window selection, then visit spans in primary-key order.
// LIMIT -1 prevents SQLite from flattening away the ordered subquery.
const TRACES: &str = "
SELECT t.trace_id, t.start, t.duration, t.failed, (SELECT json_array(
        coalesce(substr(min(CASE WHEN kind='agent' AND name!='operation'
            THEN printf('%020d%d%s', start, parent!='', name) END), 22), t.name),
        coalesce(max(failed) FILTER (WHERE parent=''), 0),
        coalesce(sum(input) FILTER (WHERE kind IN ('llm','embedding')), 0),
        coalesce(sum(output) FILTER (WHERE kind IN ('llm','embedding')), 0),
        count(*) FILTER (WHERE kind='llm'), count(*) FILTER (WHERE kind='tool'),
        coalesce(sum(end-start) FILTER (WHERE kind='llm'), 0),
        coalesce(sum(end-start) FILTER (WHERE kind='tool'), 0))
    FROM spans WHERE trace_id=t.trace_id) AS totals
FROM (SELECT * FROM selected ORDER BY trace_id LIMIT -1) t";

// Steps are reported only when named. The root is the run itself, so it is left out.
const OPERATIONS: &str = "
SELECT s.source, s.kind,
    CASE WHEN s.kind IN ('llm','embedding')
         THEN coalesce(s.model,nullif(json_extract(s.gateway,'$.model'),'Unlisted model')) ELSE s.name END AS label,
    count(*) AS calls, sum(s.failed) AS failures, sum(s.input) AS input, sum(s.output) AS output,
    sum(CASE WHEN s.usage_mask=3 OR (s.kind='embedding' AND s.usage_mask=1) THEN 1 ELSE 0 END) AS complete,
    sum(CASE WHEN s.usage_mask IS NULL AND coalesce(json_extract(s.gateway,'$.usage_reported'),1)=1 THEN 1 ELSE 0 END) AS unknown,
    json_group_array(s.end-s.start) AS durations
FROM (SELECT trace_id FROM selected ORDER BY trace_id LIMIT -1) t
CROSS JOIN spans s ON t.trace_id=s.trace_id
WHERE s.kind IN ('llm','embedding','tool')
    OR (s.kind IN ('chain','agent','retriever') AND s.parent!='' AND s.name!='operation')
GROUP BY s.source,s.kind,label ORDER BY calls DESC,s.source,label";

// Failed spans end from the inside out, so the first to end is where a failure began.
const FAILURES: &str = "
SELECT s.name AS step, s.kind, s.error, t.start,
    EXISTS (SELECT 1 FROM spans WHERE trace_id=t.trace_id AND parent='' AND failed) AS stopped
FROM selected t CROSS JOIN spans s ON s.trace_id=t.trace_id AND s.id=(
    SELECT id FROM spans WHERE trace_id=t.trace_id AND failed AND graph IS NULL ORDER BY end, start DESC LIMIT 1)
WHERE t.failed=1 ORDER BY t.start DESC";

fn query<'q, T>(
    sql: &'q str,
    (start, end): (i64, i64),
    scope: &'q Scope,
) -> sqlx::query::QueryAs<'q, sqlx::Sqlite, T, sqlx::sqlite::SqliteArguments<'q>>
where
    T: for<'r> FromRow<'r, sqlx::sqlite::SqliteRow>,
{
    sqlx::query_as(sql)
        .bind(start)
        .bind(end)
        .bind(&scope.source)
        .bind(scope.failed)
        .bind(&scope.labels.project)
        .bind(&scope.labels.environment)
        .bind(&scope.labels.version)
        .bind(&scope.agent)
}

#[derive(FromRow)]
struct Trace {
    trace_id: String,
    start: i64,
    duration: i64,
    failed: bool,
    #[sqlx(json)]
    totals: Totals,
}

/// The spans of one trace, in the order that TRACES lists them.
#[derive(Deserialize)]
struct Totals {
    agent: Arc<str>,
    stopped: u8,
    input: i64,
    output: i64,
    models: i64,
    tools: i64,
    model_time: i64,
    tool_time: i64,
}

/// Nearest-rank percentile of sorted microseconds, in milliseconds.
fn percentile(sorted: &[i64], p: usize) -> f64 {
    sorted[(sorted.len() * p).div_ceil(100) - 1] as f64 / 1000.0
}

/// Totals for a group of traces: the whole window, one interval or one agent.
#[derive(Serialize)]
struct Summary {
    traces: usize,
    failures: usize,
    /// Failures the agent did not recover from.
    stopped: usize,
    input: i64,
    output: i64,
    models: i64,
    most_models: i64,
    tools: i64,
    /// Time in model and tool calls. Overlapping calls are all counted.
    model_ms: f64,
    tool_ms: f64,
    p50: f64,
    p95: f64,
    p99: f64,
}

fn summarize(traces: &[&Trace]) -> Option<Summary> {
    if traces.is_empty() {
        return None;
    }
    let mut durations: Vec<_> = traces.iter().map(|t| t.duration).collect();
    durations.sort_unstable();
    let sum = |field: fn(&Trace) -> i64| traces.iter().map(|t| field(t)).sum::<i64>();
    Some(Summary {
        traces: traces.len(),
        failures: traces.iter().filter(|t| t.failed).count(),
        stopped: traces.iter().filter(|t| t.totals.stopped != 0).count(),
        input: sum(|t| t.totals.input),
        output: sum(|t| t.totals.output),
        models: sum(|t| t.totals.models),
        most_models: traces.iter().map(|t| t.totals.models).max().unwrap_or(0),
        tools: sum(|t| t.totals.tools),
        model_ms: sum(|t| t.totals.model_time) as f64 / 1000.0,
        tool_ms: sum(|t| t.totals.tool_time) as f64 / 1000.0,
        p50: percentile(&durations, 50),
        p95: percentile(&durations, 95),
        p99: percentile(&durations, 99),
    })
}

#[derive(Serialize)]
struct Group<K> {
    #[serde(flatten)]
    summary: Summary,
    key: K,
}

fn group<'a, K: Eq + std::hash::Hash>(
    traces: &[&'a Trace],
    key: impl Fn(&'a Trace) -> K,
) -> Vec<Group<K>> {
    let mut groups: HashMap<K, Vec<&Trace>> = HashMap::new();
    for trace in traces {
        groups.entry(key(trace)).or_default().push(trace);
    }
    groups
        .into_iter()
        .filter_map(|(key, traces)| {
            Some(Group {
                summary: summarize(&traces)?,
                key,
            })
        })
        .collect()
}

#[derive(Serialize)]
struct Outlier {
    trace_id: String,
    agent: String,
    start: i64,
    duration: i64,
    tokens: i64,
    models: i64,
}

fn highest(traces: &[&Trace], rank: fn(&Trace) -> i64) -> Vec<Outlier> {
    let mut ranked = Vec::with_capacity(6);
    for &trace in traces {
        let score = rank(trace);
        if score <= 0 {
            continue;
        }
        let key = (score, trace.start);
        let index = ranked.partition_point(|(other, _)| *other >= key);
        if index < 5 {
            ranked.insert(index, (key, trace));
            ranked.truncate(5);
        }
    }
    ranked
        .into_iter()
        .map(|(_, t)| Outlier {
            trace_id: t.trace_id.clone(),
            agent: t.totals.agent.to_string(),
            start: t.start,
            duration: t.duration,
            tokens: t.totals.input + t.totals.output,
            models: t.totals.models,
        })
        .collect()
}

#[derive(FromRow)]
struct Calls {
    source: String,
    kind: String,
    label: Option<String>,
    calls: i64,
    complete: i64,
    unknown: i64,
    failures: i64,
    input: i64,
    output: i64,
    #[sqlx(json)]
    durations: Vec<i64>,
}

#[derive(Serialize)]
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
    p50: f64,
    p95: f64,
    total_ms: f64,
}

impl From<Calls> for Operation {
    fn from(c: Calls) -> Self {
        let mut durations = c.durations;
        durations.sort_unstable();
        Self {
            source: c.source,
            kind: c.kind,
            label: c.label,
            calls: c.calls,
            complete: c.complete,
            unknown: c.unknown,
            failures: c.failures,
            input: c.input,
            output: c.output,
            p50: percentile(&durations, 50),
            p95: percentile(&durations, 95),
            total_ms: durations.iter().sum::<i64>() as f64 / 1000.0,
        }
    }
}

#[derive(FromRow)]
struct Failure {
    step: String,
    kind: String,
    error: Option<String>,
    start: i64,
    stopped: bool,
}

/// Long numbers such as IDs differ between failures with the same cause. Status codes tell causes apart.
fn without_ids(error: &str, replacement: &str) -> String {
    static ID: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"\d{4,}").unwrap());
    ID.replace_all(error, replacement).into_owned()
}

/// Failures with one origin and reason, with the latest example.
#[derive(Serialize)]
struct Cause {
    step: String,
    kind: String,
    error: Option<String>,
    runs: usize,
    stopped: usize,
    last: i64,
}

fn causes(failures: Vec<Failure>) -> Vec<Cause> {
    let mut causes: HashMap<(String, Option<String>), Cause> = HashMap::new();
    for f in failures {
        let error = f.error.as_deref().map(|e| without_ids(e, "#"));
        let cause = causes.entry((f.step.clone(), error)).or_insert(Cause {
            step: f.step,
            kind: f.kind,
            error: f.error,
            runs: 0,
            stopped: 0,
            last: f.start,
        });
        cause.runs += 1;
        cause.stopped += usize::from(f.stopped);
    }
    let mut causes: Vec<_> = causes.into_values().collect();
    causes.sort_unstable_by_key(|c| std::cmp::Reverse((c.runs, c.last)));
    causes.truncate(10);
    causes
}

#[derive(Deserialize)]
pub struct Interval {
    #[serde(flatten)]
    scope: Scope,
    start: i64,
    end: i64,
    /// Only traces with this step, tool or model. With `failed`, only where it failed.
    #[serde(default)]
    step: String,
    /// Only where that step failed for this reason. Empty means that none was reported.
    reason: Option<String>,
    #[serde(default)]
    page: u32,
}

pub async fn traces(
    State(db): State<SqlitePool>,
    Query(q): Query<Interval>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    q.scope.validate()?;
    if q.start < 0 || q.end <= q.start || q.end - q.start > 30 * 86_400_000_000 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let reason = q.reason.map(|r| without_ids(&crate::runs::escape(&r), "%"));
    let sql = format!(
        "{WINDOW}
        SELECT t.*, st.session_id, COALESCE((SELECT source FROM trace_sources
          WHERE trace_id=t.trace_id ORDER BY received DESC, source LIMIT 1),'other') AS source
        FROM selected JOIN traces t USING(trace_id) LEFT JOIN session_traces st USING(trace_id)
        WHERE ?9='' OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id=t.trace_id
          AND (s.name=?9 OR s.model=?9) AND (?4=0 OR s.failed)
          AND (?10 IS NULL OR (?10='' AND s.error IS NULL) OR s.error LIKE ?10 ESCAPE '!'))
        ORDER BY t.start DESC,t.trace_id LIMIT 101 OFFSET ?11"
    );
    let mut rows = query::<crate::storage::Trace>(&sql, (q.start, q.end), &q.scope)
        .bind(&q.step)
        .bind(reason)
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
    filters.scope.validate()?;
    let generation = {
        let reports = cache.0.lock().unwrap();
        if let Some((at, report)) = reports.entries.get(&filters)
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
    let scope = &filters.scope;
    let mut tx = db.begin().await.map_err(error)?;
    // One query covers this window and the one before it, for comparison.
    let both = (start - (end - start), end);
    // Sizing the list first keeps memory flat: growing it leaves large freed buffers behind.
    let sql = format!("{WINDOW} SELECT count(*) FROM selected");
    let (count,): (i64,) = query(&sql, both, scope)
        .fetch_one(&mut *tx)
        .await
        .map_err(error)?;
    let sql = format!("{WINDOW}{TRACES}");
    let mut rows = query::<Trace>(&sql, both, scope).fetch(&mut *tx);
    let (mut traces, mut names) = (Vec::with_capacity(count as usize), HashSet::new());
    while let Some(mut trace) = rows.try_next().await.map_err(error)? {
        // Runs of one agent share its name.
        match names.get(&trace.totals.agent) {
            Some(name) => trace.totals.agent = Arc::clone(name),
            None => _ = names.insert(trace.totals.agent.clone()),
        }
        traces.push(trace);
    }
    drop(rows);
    let calls: Vec<Calls> = query(&format!("{WINDOW}{OPERATIONS}"), (start, end), scope)
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    let failures: Vec<Failure> = query(&format!("{WINDOW}{FAILURES}"), (start, end), scope)
        .fetch_all(&mut *tx)
        .await
        .map_err(error)?;
    tx.commit().await.map_err(error)?;
    let report = tokio::task::spawn_blocking(move || {
        let (current, before): (Vec<_>, Vec<_>) = traces.iter().partition(|t| t.start >= start);
        let mut series = group(&current, |t| (t.start - start) / width);
        series.sort_unstable_by_key(|b| b.key);
        let mut agents = group(&current, |t| &*t.totals.agent);
        agents.sort_unstable_by_key(|a| (std::cmp::Reverse(a.summary.traces), a.key));
        agents.truncate(20);
        serde_json::json!({
            "start": start, "end": end, "buckets": buckets,
            "summary": summarize(&current), "previous": summarize(&before),
            "series": series, "agents": agents, "causes": causes(failures),
            "operations": calls.into_iter().map(Operation::from).collect::<Vec<_>>(),
            "outliers": {
                "duration": highest(&current, |t| t.duration),
                "tokens": highest(&current, |t| t.totals.input + t.totals.output),
                "models": highest(&current, |t| t.totals.models),
            },
        })
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    // A commit while this snapshot was being calculated must not repopulate stale data.
    let mut reports = cache.0.lock().unwrap();
    if reports.generation == generation {
        if reports.entries.len() >= 64 {
            reports.entries.clear();
        }
        reports.entries.insert(filters, (at, report.clone()));
    }
    Ok(Json(report))
}
