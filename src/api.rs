//! Dashboard and ingestion routes that require authorization.
use crate::{access, analytics, ingest, projects, runs, storage};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post},
};
use sqlx::SqlitePool;

pub fn routes(
    db: SqlitePool,
    access: access::Shared,
    collector: ingest::Collector,
    cache: analytics::Cache,
    gateway_port: Option<u16>,
) -> Router {
    let settings = runs::Settings {
        access: access.clone(),
        enabled: collector.capture.clone(),
        error_type_only: collector.error_type_only.clone(),
    };
    let catalog = collector.catalog.clone();
    Router::new()
        .route("/api/v1/access", get(access::policy))
        .route(
            "/api/v1/access/{scope}",
            post(access::credential).delete(access::rotate),
        )
        .route("/api/v1/logout", post(access::logout))
        .with_state(access)
        .route("/v1/traces", post(ingest::http))
        .route("/api/v1/demo", post(ingest::demo))
        .with_state(collector)
        .route("/api/v1/compare", get(projects::compare))
        .route(
            "/api/v1/projects",
            get(projects::list).post(projects::register),
        )
        .layer(Extension(catalog))
        .route("/api/v1/analytics", get(analytics::report))
        .route("/api/v1/analytics/traces", get(analytics::traces))
        .layer(Extension(cache))
        .route("/api/v1/runs", get(runs::list))
        .route(
            "/api/v1/messages",
            post(runs::set_capture).delete(runs::delete_messages),
        )
        .route("/api/v1/error-type-only", post(runs::set_error_type_only))
        .layer(Extension(settings))
        .route("/api/v1/traces", get(recent))
        .route("/api/v1/traces/{id}", get(detail))
        .route("/api/v1/sessions/{id}", get(turns))
        .route("/api/v1/sessions/{id}/steps", get(steps))
        .route("/api/v1/sessions/{id}/history", get(history))
        .route("/api/v1/integrations", get(integrations))
        .route(
            "/api/v1/gateway",
            get(gateway).layer(Extension(gateway_port)),
        )
        .with_state(db)
}

type Response<T> = Result<Json<T>, StatusCode>;

fn json<T>(result: sqlx::Result<T>) -> Response<T> {
    result
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

async fn recent(
    State(db): State<SqlitePool>,
    Query(labels): Query<projects::Selection>,
) -> Response<Vec<storage::Trace>> {
    json(storage::recent(&db, labels).await)
}

async fn detail(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
) -> Response<Vec<storage::Span>> {
    json(storage::detail(&db, &id).await)
}

async fn turns(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
    Query(labels): Query<projects::Selection>,
) -> Response<Vec<storage::Trace>> {
    json(storage::turns(&db, &id, labels).await)
}

async fn steps(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
    Query(labels): Query<projects::Selection>,
) -> Response<Vec<storage::Span>> {
    json(storage::steps(&db, &id, labels).await)
}

async fn history(
    State(db): State<SqlitePool>,
    Path(id): Path<String>,
    Query(labels): Query<projects::Selection>,
) -> Response<Vec<storage::Span>> {
    json(storage::history(&db, &id, labels).await)
}

async fn integrations(State(db): State<SqlitePool>) -> Response<Vec<storage::Integration>> {
    json(storage::integrations(&db).await)
}

async fn gateway(
    State(db): State<SqlitePool>,
    Extension(port): Extension<Option<u16>>,
) -> Response<serde_json::Value> {
    json(
        storage::gateway(&db)
            .await
            .map(|models| serde_json::json!({"port":port,"models":models})),
    )
}
