use crate::storage::{Span, Write};
use axum::{
    Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::Response,
    routing::{get, post},
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, oneshot};

#[derive(Clone)]
struct Gateway {
    client: Client,
    ports: [u16; 2],
    models: Arc<[String]>,
    observe: bool,
    access: crate::access::Shared,
    sender: mpsc::Sender<Write>,
}

pub fn router(
    models: &[String],
    observe: bool,
    ollama: u16,
    studio: u16,
    sender: mpsc::Sender<Write>,
    access: crate::access::Shared,
) -> reqwest::Result<Router> {
    let gateway = Gateway {
        client: Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .read_timeout(Duration::from_secs(180))
            .build()?,
        ports: [ollama, studio],
        models: Arc::from(models),
        observe,
        access,
        sender,
    };
    Ok(Router::new()
        .route("/{provider}/v1/models", get(forward))
        .route("/{provider}/v1/chat/completions", post(forward))
        .route("/{provider}/v1/completions", post(forward))
        .route("/{provider}/v1/embeddings", post(forward))
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
        .with_state(gateway))
}

#[derive(Default, Serialize, Deserialize)]
pub struct Metrics {
    model: String,
    stream: bool,
    status: u16,
    first_ms: Option<f64>,
    usage_reported: bool,
}

struct Observation {
    span: Span,
    metrics: Metrics,
    start: Instant,
    sender: mpsc::Sender<Write>,
    line: Vec<u8>,
    oversized: bool,
    done: bool,
}

impl Observation {
    fn observe(&mut self, data: &[u8]) {
        if data == b"[DONE]" {
            self.done = true;
            return;
        }
        let Ok(value) = serde_json::from_slice::<Value>(data) else {
            return;
        };
        if !value["error"].is_null() {
            self.span.failed = true;
        }
        if self.metrics.stream && self.metrics.first_ms.is_none() {
            let choice = &value["choices"][0];
            if [&choice["delta"]["content"], &choice["text"]]
                .iter()
                .any(|v| v.as_str().is_some_and(|s| !s.is_empty()))
            {
                self.metrics.first_ms = Some(self.start.elapsed().as_secs_f64() * 1000.0);
            }
        }
        if let Some(usage) = value["usage"].as_object() {
            for (key, dst) in [
                ("prompt_tokens", &mut self.span.input),
                ("completion_tokens", &mut self.span.output),
            ] {
                if let Some(n @ 0..=2_147_483_647) = usage.get(key).and_then(Value::as_i64) {
                    *dst = n;
                    *self.span.usage_mask.get_or_insert(0) |=
                        if key == "prompt_tokens" { 1 } else { 2 };
                    self.metrics.usage_reported = true;
                }
            }
        }
    }

    // HTTP chunks may split an SSE line anywhere, including inside a UTF-8 character.
    fn feed(&mut self, chunk: &[u8]) {
        if !self.metrics.stream {
            if self.line.len() + chunk.len() > 2 * 1024 * 1024 {
                self.oversized = true;
            }
            if !self.oversized {
                self.line.extend_from_slice(chunk);
            }
            return;
        }
        for part in chunk.split_inclusive(|b| *b == b'\n') {
            if self.line.len() + part.len() > 128 * 1024 {
                self.oversized = true;
            }
            if !self.oversized {
                self.line.extend_from_slice(part);
            }
            if part.ends_with(b"\n") {
                self.flush();
            }
        }
    }

    fn flush(&mut self) {
        let mut line = std::mem::take(&mut self.line);
        if !self.oversized && !line.is_empty() {
            if !self.metrics.stream {
                self.observe(&line);
            } else if let Some(data) = line.strip_prefix(b"data:") {
                self.observe(data.trim_ascii());
            }
        }
        line.clear();
        self.line = line;
        self.oversized = false;
    }
}

impl Drop for Observation {
    fn drop(&mut self) {
        self.span.end = self.span.start + self.start.elapsed().as_micros() as i64;
        self.span.failed |= !self.done;
        self.span.gateway = Some(sqlx::types::Json(std::mem::take(&mut self.metrics)));
        let (done, _) = oneshot::channel();
        if self
            .sender
            .try_send(Write {
                rows: vec![std::mem::take(&mut self.span)],
                done,
            })
            .is_err()
        {
            eprintln!("Gateway telemetry queue full or unavailable");
        }
    }
}

#[derive(Deserialize)]
struct ModelRequest {
    model: String,
    #[serde(default)]
    stream: bool,
}

async fn forward(
    State(g): State<Gateway>,
    Path(provider): Path<String>,
    method: Method,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, StatusCode> {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .or_else(|| headers.get("x-tracelocal-key")?.to_str().ok());
    if !g
        .access
        .lock()
        .unwrap()
        .allows("gateway", bearer.unwrap_or(""))
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let port = match provider.as_str() {
        "ollama" => g.ports[0],
        "lmstudio" => g.ports[1],
        _ => return Err(StatusCode::NOT_FOUND),
    };
    let (path, label) = match uri.path().split_once("/v1/").map(|(_, p)| p) {
        Some("models") => ("models", "Models"),
        Some("chat/completions") => ("chat/completions", "Chat completion"),
        Some("completions") => ("completions", "Completion"),
        Some("embeddings") => ("embeddings", "Embedding"),
        _ => return Err(StatusCode::NOT_FOUND),
    };
    let mut request = g
        .client
        .request(method.clone(), format!("http://127.0.0.1:{port}/v1/{path}"));
    let mut observation = None;
    if method == Method::POST {
        let input: ModelRequest =
            serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
        let model = if g.observe {
            crate::content::label(&input.model)
        } else {
            let known = g.models.iter().find(|m| **m == input.model);
            known.map_or_else(|| "Unlisted model".into(), String::clone)
        };
        request = request
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
        observation = Some(Observation {
            span: Span {
                usage_mask: Some(0),
                trace_id: hex::encode(rand::random::<[u8; 16]>()),
                id: hex::encode(rand::random::<[u8; 8]>()),
                start: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_micros() as i64,
                name: label.into(),
                source: provider,
                kind: if path == "embeddings" {
                    "embedding"
                } else {
                    "llm"
                }
                .into(),
                ..Default::default()
            },
            metrics: Metrics {
                model,
                stream: input.stream,
                status: 502,
                ..Default::default()
            },
            start: Instant::now(),
            sender: g.sender,
            line: vec![],
            oversized: false,
            done: false,
        });
    }
    let mut upstream = request.send().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
    let status = upstream.status();
    let mime = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let sse = mime.starts_with("text/event-stream");
    if let Some(obs) = &mut observation {
        obs.metrics.status = status.as_u16();
        obs.metrics.stream = sse;
        obs.span.failed = !status.is_success();
    }
    let stream = async_stream::stream! {
        loop {
            match upstream.chunk().await {
                Ok(Some(chunk)) => {
                    if let Some(obs) = &mut observation { obs.feed(&chunk); }
                    yield Ok(chunk);
                }
                Ok(None) => break,
                Err(_) => {
                    yield Err(std::io::Error::other("upstream read failed"));
                    return;
                }
            }
        }
        if let Some(obs) = &mut observation {
            obs.flush();
            if !sse {obs.done = true;}
        }
    };
    Ok(Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            if sse {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(stream))
        .unwrap())
}
