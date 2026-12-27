mod content;
mod gateway;
mod graph;
mod ingest;
mod storage;

use axum::{
    Router,
    body::Body,
    extract::{DefaultBodyLimit, Request},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
};
use clap::Parser;
use opentelemetry_proto::tonic::collector::trace::v1::trace_service_server::TraceServiceServer;
use rust_embed::RustEmbed;
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::mpsc};

#[derive(Parser)]
struct Options {
    #[arg(long)]
    db: Option<PathBuf>,
    #[arg(long, value_delimiter = ',')]
    allow_names: Vec<String>,
    #[arg(long, value_delimiter = ',')]
    allow_fields: Vec<String>,
    #[arg(long, default_value_t = 4318)]
    http_port: u16,
    #[arg(long, default_value_t = 4317)]
    grpc_port: u16,
    #[arg(long)]
    gateway_port: Option<u16>,
    #[arg(long, default_value_t = 11434)]
    ollama_port: u16,
    #[arg(long, default_value_t = 1234)]
    lmstudio_port: u16,
    #[arg(long, value_delimiter = ',')]
    allow_models: Vec<String>,
}

#[derive(RustEmbed)]
#[folder = "frontend/dist/"]
struct Ui;

async fn ui(uri: axum::http::Uri) -> Result<Response, StatusCode> {
    let file = match uri.path() {
        "/" => "index.html",
        path => &path[1..],
    };
    let asset = Ui::get(file).ok_or(StatusCode::NOT_FOUND)?;
    let mime = match file.rsplit('.').next() {
        Some("js") => "text/javascript",
        Some("css") => "text/css",
        _ => "text/html",
    };
    Ok(Response::builder().header("content-type", mime)
        .header("content-security-policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        .body(Body::from(asset.data.into_owned())).unwrap())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let opts = Options::parse();
    let key = std::env::var("TRACELOCAL_KEY").unwrap_or_default();
    if key.len() < 16 || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Set TRACELOCAL_KEY to at least 16 random alphanumeric characters".into());
    }
    let path = match opts.db {
        Some(p) => p,
        None => {
            let dir = dirs::data_local_dir()
                .ok_or("provide --db")?
                .join("tracelocal");
            std::fs::create_dir_all(&dir)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
            }
            dir.join("traces.sqlite")
        }
    };
    let db = storage::open(&path).await?;
    tokio::spawn(storage::expire(db.clone()));
    let (sender, receiver) = mpsc::channel(32);
    tokio::spawn(storage::writer(db.clone(), receiver));
    let collector = ingest::Collector {
        key: Arc::from(key.as_str()),
        names: Arc::new(opts.allow_names.into_iter().collect()),
        fields: Arc::new(opts.allow_fields.into_iter().collect()),
        sender,
    };
    let launch = std::env::var("TRACELOCAL_LAUNCH_CODE")
        .ok()
        .filter(|code| code.len() == 64 && code.bytes().all(|b| b.is_ascii_hexdigit()));
    let deadline = Instant::now() + Duration::from_secs(60);
    let claimed = Arc::new(AtomicBool::new(false));
    let session = hex::encode(rand::random::<[u8; 32]>());
    let http_session = session.clone();
    let http_key = key.clone();
    let gateway = if let Some(port) = opts.gateway_port {
        let listener = TcpListener::bind(("127.0.0.1", port)).await?;
        let router = gateway::router(
            &opts.allow_models,
            opts.ollama_port,
            opts.lmstudio_port,
            collector.sender.clone(),
            key.clone(),
            session.clone(),
        )?;
        Some((listener, router))
    } else {
        None
    };
    let gateway_port = gateway
        .as_ref()
        .map(|(listener, _)| listener.local_addr().unwrap().port());
    let app = Router::new()
        .route("/v1/traces", post(ingest::http))
        .route("/api/v1/demo", post(ingest::demo))
        .with_state(collector.clone())
        .route("/api/v1/traces", get(storage::recent))
        .route("/api/v1/sessions", get(storage::sessions))
        .route("/api/v1/sessions/{id}", get(storage::turns))
        .route("/api/v1/sessions/{id}/history", get(storage::history))
        .route("/api/v1/integrations", get(storage::integrations))
        .route("/api/v1/gateway", get(storage::gateway))
        .layer(axum::Extension(gateway_port))
        .route("/api/v1/traces/{id}", get(storage::detail))
        .with_state(db)
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .route_layer(middleware::from_fn(move |r: Request, next: Next| {
            let authorized = r
                .headers()
                .get("x-tracelocal-key")
                .is_some_and(|v| v == http_key.as_str() || v == http_session.as_str());
            async move {
                if !authorized {
                    return Err(StatusCode::UNAUTHORIZED);
                }
                let mut response = next.run(r).await;
                response.headers_mut().insert(
                    "cache-control",
                    axum::http::HeaderValue::from_static("no-store"),
                );
                Ok(response)
            }
        }))
        .route(
            "/api/v1/launch",
            post({
                let session = session.clone();
                move |headers: HeaderMap| async move {
                    let valid = launch.as_ref().is_some_and(|expected| {
                        headers
                            .get("x-tracelocal-launch")
                            .is_some_and(|v| v == expected.as_str())
                    });
                    if !valid || Instant::now() >= deadline || claimed.swap(true, Ordering::Relaxed)
                    {
                        return Err(StatusCode::UNAUTHORIZED);
                    }
                    Ok(([("cache-control", "no-store")], session))
                }
            }),
        )
        .fallback(get(ui));
    let grpc = TraceServiceServer::with_interceptor(collector, move |r: tonic::Request<()>| {
        if r.metadata()
            .get("x-tracelocal-key")
            .is_some_and(|v| v == key.as_str() || v == session.as_str())
        {
            Ok(r)
        } else {
            Err(tonic::Status::unauthenticated("missing or invalid key"))
        }
    });
    let http = TcpListener::bind(("127.0.0.1", opts.http_port)).await?;
    println!(
        "TraceLocal http://{} | {}",
        http.local_addr()?,
        path.display()
    );
    tokio::select! {
        result = async move {
            if let Some((listener, router)) = gateway {
                axum::serve(listener, router).await
            } else {
                std::future::pending().await
            }
        } => result?,
        result = axum::serve(http, app) => result?,
        result = tonic::transport::Server::builder().add_service(grpc).serve(([127,0,0,1], opts.grpc_port).into()) => result?,
        _ = tokio::signal::ctrl_c() => {}
    }
    Ok(())
}
