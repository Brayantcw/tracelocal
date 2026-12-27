use axum::{Extension, Json, extract::State, http::StatusCode};
use opentelemetry_proto::tonic::common::v1::{KeyValue, any_value::Value};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use std::sync::{Arc, RwLock};

#[derive(Clone, Default, Deserialize, Eq, PartialEq, Hash)]
#[serde(default)]
pub struct Selection {
    pub project: String,
    pub environment: String,
    pub version: String,
}

#[derive(Deserialize)]
pub struct Pair {
    baseline: String,
    candidate: String,
}

#[derive(FromRow, Serialize)]
struct Step {
    name: String,
    kind: String,
    calls: i64,
    failed: i64,
    duration: i64,
    input: i64,
    output: i64,
    unknown: i64,
}

pub async fn compare(
    State(db): State<SqlitePool>,
    axum::extract::Query(pair): axum::extract::Query<Pair>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if pair.baseline == pair.candidate {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut runs = Vec::new();
    let error = |_| StatusCode::INTERNAL_SERVER_ERROR;
    let mut tx = db.begin().await.map_err(error)?;
    for id in [pair.baseline, pair.candidate] {
        let trace = sqlx::query_as::<_,crate::storage::Trace>(
            "SELECT t.*, st.session_id, coalesce((SELECT source FROM trace_sources WHERE trace_id=t.trace_id
             ORDER BY received DESC, source LIMIT 1),'other') AS source FROM traces t
             LEFT JOIN session_traces st USING(trace_id) WHERE t.trace_id=?")
            .bind(&id).fetch_optional(&mut *tx).await.map_err(error)?.ok_or(StatusCode::NOT_FOUND)?;
        let steps = sqlx::query_as::<_,Step>(
            "SELECT name,kind,count(*) AS calls,sum(failed) AS failed,sum(end-start) AS duration,
             sum(input) AS input,sum(output) AS output,
             sum(CASE WHEN usage_mask=3 OR (kind='embedding' AND usage_mask=1) THEN 0 ELSE 1 END) AS unknown
             FROM spans WHERE trace_id=? AND kind IN ('llm','tool','embedding','retriever')
             GROUP BY kind,name ORDER BY kind,name")
            .bind(id).fetch_all(&mut *tx).await.map_err(error)?;
        runs.push(serde_json::json!({"trace":trace,"steps":steps}));
    }
    tx.commit().await.map_err(error)?;
    Ok(Json(serde_json::Value::Array(runs)))
}

#[derive(Clone, Serialize, Deserialize, FromRow)]
pub struct Release {
    pub project: String,
    pub environment: String,
    pub version: String,
}

#[derive(Clone, Default)]
pub struct Catalog(Arc<RwLock<Vec<Release>>>);

impl Catalog {
    pub async fn load(&self, db: &SqlitePool) -> sqlx::Result<()> {
        let rows = sqlx::query_as("SELECT * FROM releases ORDER BY project,environment,version")
            .fetch_all(db)
            .await?;
        *self.0.write().unwrap() = rows;
        Ok(())
    }

    pub fn resolve(&self, attrs: &[KeyValue]) -> Option<Release> {
        let field = |key: &str| {
            attrs.iter().find_map(|a| {
                if a.key == key
                    && let Value::StringValue(v) = a.value.as_ref()?.value.as_ref()?
                {
                    return Some(v.as_str());
                }
                None
            })
        };
        let project = field("tracelocal.project")?;
        let environment = field("deployment.environment.name")?;
        let version = field("service.version")?;
        self.0
            .read()
            .unwrap()
            .iter()
            .find(|r| r.project == project && r.environment == environment && r.version == version)
            .cloned()
    }
}

pub async fn list(Extension(catalog): Extension<Catalog>) -> Json<Vec<Release>> {
    Json(catalog.0.read().unwrap().clone())
}

pub async fn register(
    State(db): State<SqlitePool>,
    Extension(catalog): Extension<Catalog>,
    Json(release): Json<Release>,
) -> Result<StatusCode, StatusCode> {
    for field in [&release.project, &release.environment, &release.version] {
        if field.is_empty()
            || field.len() > 48
            || !field
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    let result = sqlx::query("INSERT INTO releases VALUES(?,?,?) ON CONFLICT DO NOTHING")
        .bind(&release.project)
        .bind(&release.environment)
        .bind(&release.version)
        .execute(&db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if result.rows_affected() == 0 {
        return Err(StatusCode::CONFLICT);
    }
    catalog.0.write().unwrap().push(release);
    Ok(StatusCode::CREATED)
}
