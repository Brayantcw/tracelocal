mod access;
mod analytics;
mod content;
mod gateway;
mod graph;
mod ingest;
mod projects;
mod runs;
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
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_stream::wrappers::TcpListenerStream;
use tokio_util::sync::CancellationToken;

type LaunchCodes = Arc<Mutex<Vec<(String, Instant)>>>;

fn consume_code(codes: &LaunchCodes, supplied: &axum::http::HeaderValue) -> Result<(), StatusCode> {
    let mut pending = codes.lock().unwrap();
    let position = pending
        .iter()
        .position(|(expected, expires)| Instant::now() < *expires && supplied == expected.as_str())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    pending.swap_remove(position);
    Ok(())
}

#[test]
fn launch_codes_expire_and_are_single_use() {
    let now = Instant::now();
    let codes = Arc::new(Mutex::new(vec![
        ("old".into(), now),
        ("fresh".into(), now + Duration::from_secs(60)),
    ]));
    assert!(consume_code(&codes, &"old".parse().unwrap()).is_err());
    assert!(consume_code(&codes, &"fresh".parse().unwrap()).is_ok());
    assert!(consume_code(&codes, &"fresh".parse().unwrap()).is_err());
}

#[cfg(unix)]
fn listen_for_reopen(
    directory: &std::path::Path,
    codes: LaunchCodes,
    stop: CancellationToken,
) -> std::io::Result<()> {
    use std::os::unix::fs::FileTypeExt;
    let path = directory.join("open.sock");
    // The main TCP listener is already bound, so a leftover socket is stale.
    if path
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_socket())
    {
        std::fs::remove_file(&path)?;
    }
    let listener = tokio::net::UnixListener::bind(path)?;
    let app = Router::new().route(
        "/open",
        post(move || async move {
            let code = hex::encode(rand::random::<[u8; 32]>());
            let mut pending = codes.lock().unwrap();
            pending.retain(|(_, expires)| *expires > Instant::now());
            if pending.len() >= 16 {
                return Err(StatusCode::TOO_MANY_REQUESTS);
            }
            pending.push((code.clone(), Instant::now() + Duration::from_secs(60)));
            Ok(([("cache-control", "no-store")], code))
        }),
    );
    tokio::spawn(async move {
        if axum::serve(listener, app)
            .with_graceful_shutdown(stop.cancelled_owned())
            .await
            .is_err()
        {
            eprintln!("Dashboard reopen listener stopped");
        }
    });
    Ok(())
}

#[derive(Parser)]
struct Options {
    #[arg(long)]
    allow_redacted: bool,
    /// Show step, tool and model names and failure reasons without approving each one.
    #[arg(long)]
    observe_names: bool,
    #[arg(long)]
    keychain: bool,
    #[arg(long, default_value_t = 30, value_parser = clap::value_parser!(u32).range(1..=3650))]
    retention_days: u32,
    #[arg(long, default_value_t = 480, value_parser = clap::value_parser!(u32).range(1..=1440))]
    session_minutes: u32,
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
        Some("svg") => "image/svg+xml",
        _ => "text/html",
    };
    Ok(Response::builder().header("content-type", mime)
        .header("content-security-policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        .body(Body::from(asset.data.into_owned())).unwrap())
}

async fn shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate())?;
        let mut hangup = signal(SignalKind::hangup())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
            _ = hangup.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let opts = Options::parse();
    #[cfg(unix)]
    let desktop = opts.db.is_none() && opts.http_port == 4318;
    let access = Arc::new(Mutex::new(access::Access::load(
        opts.allow_redacted,
        opts.retention_days,
        opts.session_minutes,
        opts.keychain,
    )?));
    if std::env::var_os("TRACELOCAL_ADMIN_KEY").is_none()
        && std::env::var_os("TRACELOCAL_LAUNCH_CODE").is_none()
        && std::env::var_os("TRACELOCAL_KEY").is_none()
        && !opts.keychain
    {
        return Err(
            "Set TRACELOCAL_ADMIN_KEY for dashboard sign-in or TRACELOCAL_KEY for ingestion".into(),
        );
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
    let http = TcpListener::bind(("127.0.0.1", opts.http_port)).await?;
    let grpc_listener = TcpListener::bind(("127.0.0.1", opts.grpc_port)).await?;
    let stop = CancellationToken::new();
    let drain = CancellationToken::new();
    let (sender, receiver) = mpsc::channel(32);
    let capture = Arc::new(std::sync::atomic::AtomicBool::new(opts.allow_redacted));
    let db = storage::open(&path, opts.retention_days).await?;
    let error_type_only = Arc::new(std::sync::atomic::AtomicBool::new(
        runs::saved(&db, "error_type_only").await?,
    ));
    let collector = ingest::Collector {
        error_type_only: error_type_only.clone(),
        observe: opts.observe_names,
        catalog: projects::Catalog::default(),
        models: Arc::new(opts.allow_models.iter().cloned().collect()),
        capture: capture.clone(),
        names: Arc::new(opts.allow_names.into_iter().collect()),
        fields: Arc::new(opts.allow_fields.into_iter().collect()),
        sender,
    };
    let launch = std::env::var("TRACELOCAL_LAUNCH_CODE")
        .ok()
        .filter(|code| code.len() == 64 && code.bytes().all(|b| b.is_ascii_hexdigit()));
    let codes: LaunchCodes = Arc::new(Mutex::new(
        launch
            .into_iter()
            .map(|code| (code, Instant::now() + Duration::from_secs(60)))
            .collect(),
    ));
    let http_access = access.clone();
    let gateway = if let Some(port) = opts.gateway_port {
        let listener = TcpListener::bind(("127.0.0.1", port)).await?;
        let router = gateway::router(
            &opts.allow_models,
            opts.observe_names,
            opts.ollama_port,
            opts.lmstudio_port,
            collector.sender.clone(),
            access.clone(),
        )?;
        Some((listener, router))
    } else {
        None
    };
    let gateway_port = gateway
        .as_ref()
        .map(|(listener, _)| listener.local_addr().unwrap().port());
    collector.catalog.load(&db).await?;
    if runs::saved(&db, "capture").await? {
        access.lock().unwrap().set_capture(true);
        capture.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    #[cfg(unix)]
    if desktop && !codes.lock().unwrap().is_empty() {
        listen_for_reopen(path.parent().unwrap(), codes.clone(), stop.clone())?;
    }
    let cache = analytics::Cache::default();
    let mut cleanup = tokio::spawn(storage::expire(
        db.clone(),
        opts.retention_days,
        cache.clone(),
    ));
    let mut writer = tokio::spawn(storage::writer(
        db.clone(),
        receiver,
        drain.clone(),
        cache.clone(),
    ));
    let app = Router::new()
        .route("/api/v1/access", get(access::policy))
        .route(
            "/api/v1/access/{scope}",
            post(access::credential).delete(access::rotate),
        )
        .route("/api/v1/logout", post(access::logout))
        .with_state(access.clone())
        .route("/v1/traces", post(ingest::http))
        .route("/api/v1/demo", post(ingest::demo))
        .with_state(collector.clone())
        .route("/api/v1/traces", get(storage::recent))
        .route("/api/v1/compare", get(projects::compare))
        .route(
            "/api/v1/projects",
            get(projects::list).post(projects::register),
        )
        .layer(axum::Extension(collector.catalog.clone()))
        .route("/api/v1/analytics", get(analytics::report))
        .route("/api/v1/analytics/traces", get(analytics::traces))
        .layer(axum::Extension(cache))
        .route("/api/v1/runs", get(runs::list))
        .route(
            "/api/v1/messages",
            post(runs::set_capture).delete(runs::delete_messages),
        )
        .route("/api/v1/error-type-only", post(runs::set_error_type_only))
        .layer(axum::Extension(runs::Settings {
            access: access.clone(),
            enabled: capture,
            error_type_only,
        }))
        .route("/api/v1/sessions/{id}", get(storage::turns))
        .route("/api/v1/sessions/{id}/steps", get(storage::steps))
        .route("/api/v1/sessions/{id}/history", get(storage::history))
        .route("/api/v1/integrations", get(storage::integrations))
        .route("/api/v1/gateway", get(storage::gateway))
        .layer(axum::Extension(gateway_port))
        .route("/api/v1/traces/{id}", get(storage::detail))
        .with_state(db.clone())
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .route_layer(middleware::from_fn(move |r: Request, next: Next| {
            let authorized = {
                let mut auth = http_access.lock().unwrap();
                let key = access::supplied(r.headers());
                let path = r.uri().path();
                if path == "/v1/traces" {
                    let capture = r
                        .headers()
                        .get("x-tracelocal-capture")
                        .is_some_and(|v| v == "redacted");
                    auth.allows(if capture { "capture" } else { "ingest" }, key)
                } else {
                    auth.dashboard(key)
                        || (r.method() == axum::http::Method::GET && auth.allows("read", key))
                }
            };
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
            "/api/v1/login",
            post(access::login).with_state(access.clone()),
        )
        .route(
            "/api/v1/launch",
            post({
                let access = access.clone();
                move |headers: HeaderMap| async move {
                    let supplied = headers
                        .get("x-tracelocal-launch")
                        .ok_or(StatusCode::UNAUTHORIZED)?;
                    consume_code(&codes, supplied)?;
                    let token = access.lock().unwrap().issue()?;
                    Ok::<_, StatusCode>(([("cache-control", "no-store")], token))
                }
            }),
        )
        .fallback(get(ui));
    let grpc = TraceServiceServer::with_interceptor(collector, move |r: tonic::Request<()>| {
        let capture = r
            .metadata()
            .get("x-tracelocal-capture")
            .is_some_and(|v| v == "redacted");
        let key = r
            .metadata()
            .get("x-tracelocal-key")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if access
            .lock()
            .unwrap()
            .allows(if capture { "capture" } else { "ingest" }, key)
        {
            Ok(r)
        } else {
            Err(tonic::Status::unauthenticated("missing or invalid key"))
        }
    });
    let address = http.local_addr()?;
    let mut servers = tokio::task::JoinSet::new();
    if let Some((listener, router)) = gateway {
        let signal = stop.clone().cancelled_owned();
        servers.spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(signal)
                .await
        });
    }
    let signal = stop.clone().cancelled_owned();
    servers.spawn(async move { axum::serve(http, app).with_graceful_shutdown(signal).await });
    let signal = stop.clone().cancelled_owned();
    servers.spawn(async move {
        tonic::transport::Server::builder()
            .add_service(grpc)
            .serve_with_incoming_shutdown(TcpListenerStream::new(grpc_listener), signal)
            .await
            .map_err(std::io::Error::other)
    });
    println!("TraceLocal http://{} | {}", address, path.display());
    let mut writer_stopped = false;
    let result = tokio::select! {
        result = shutdown_signal() => result,
        result = servers.join_next() => Err(std::io::Error::other(format!("Listener stopped: {result:?}"))),
        result = &mut writer => {
            writer_stopped = true;
            Err(std::io::Error::other(format!("Writer stopped: {result:?}")))
        },
        result = &mut cleanup => Err(std::io::Error::other(format!("Cleanup stopped: {result:?}"))),
    };
    stop.cancel();
    cleanup.abort();
    let finish = async {
        while let Some(server) = servers.join_next().await {
            server.map_err(std::io::Error::other)??;
        }
        Ok::<_, std::io::Error>(())
    };
    let listeners = tokio::time::timeout(Duration::from_secs(10), finish).await;
    if listeners.is_err() {
        eprintln!("Closing long-running requests after 10 seconds");
        servers.shutdown().await;
    }
    drain.cancel();
    if !writer_stopped {
        writer.await?;
    }
    db.close().await;
    result?;
    if let Ok(finished) = listeners {
        finished?;
    }
    Ok(())
}
