use crate::storage::{Span, Write};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
};
use opentelemetry_proto::tonic::{
    collector::trace::v1::{
        ExportTraceServiceRequest as Export, ExportTraceServiceResponse as Ack,
        trace_service_server::TraceService,
    },
    common::v1::{KeyValue, any_value::Value},
};
use prost::Message;
use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::{mpsc, oneshot};
use tonic::{Request, Response, Status};

#[derive(Clone)]
pub struct Collector {
    pub catalog: crate::projects::Catalog,
    pub models: Arc<HashSet<String>>,
    pub fields: Arc<HashSet<String>>,
    pub capture: Arc<AtomicBool>,
    pub error_type_only: Arc<AtomicBool>,
    /// Keep names and failure reasons as reported, after filtering, instead of only approved names.
    pub observe: bool,
    pub names: Arc<HashSet<String>>,
    pub sender: mpsc::Sender<Write>,
}

fn session(attrs: &[KeyValue]) -> Option<String> {
    for field in [
        "tracelocal.session",
        "gen_ai.conversation.id",
        "session.id",
        "session_id",
    ] {
        if let Some(a) = attrs.iter().find(|a| a.key == field)
            && let Some(Value::StringValue(v)) = a.value.as_ref().and_then(|v| v.value.as_ref())
            && matches!(v.len(), 32 | 36)
        {
            let id = v.replace('-', "");
            if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) && id != "0".repeat(32) {
                return Some(id.to_ascii_lowercase());
            }
        }
    }
    None
}

/// "execute_tool get_weather" is clearer as "get_weather": the kind is stored separately.
fn observed(name: &str) -> String {
    let (operation, rest) = name.split_once(' ').unwrap_or((name, ""));
    let shown = match operation {
        "generate_content" | "chat" | "call_llm" | "text_completion" => "Model call",
        "invoke_agent" | "invoke_workflow" | "invoke_node" | "execute_tool" if !rest.is_empty() => {
            rest
        }
        _ => name,
    };
    let label = crate::content::label(shown);
    if label.is_empty() {
        "operation".into()
    } else {
        label
    }
}

fn claude_operation(name: &str) -> Option<(&'static str, &'static str)> {
    Some(match name {
        "claude_code.interaction" => ("Interaction", "agent"),
        "claude_code.llm_request" => ("Model request", "llm"),
        "claude_code.tool" => ("Tool call", "tool"),
        "claude_code.tool.execution" => ("Tool execution", "tool"),
        "claude_code.tool.blocked_on_user" => ("Permission wait", "tool"),
        "claude_code.hook" => ("Hook", "hook"),
        _ => return None,
    })
}

impl Collector {
    fn sanitize(&self, request: Export, capture: bool) -> Result<Vec<Span>, Status> {
        let mut rows = Vec::new();
        for resource in request.resource_spans {
            let release = resource
                .resource
                .as_ref()
                .and_then(|r| self.catalog.resolve(&r.attributes));
            let group = resource
                .resource
                .as_ref()
                .and_then(|r| session(&r.attributes));
            let service = resource.resource.as_ref().and_then(|r| {
                r.attributes.iter().find_map(|a| {
                    if a.key == "service.name"
                        && let Some(Value::StringValue(v)) = a.value.as_ref()?.value.as_ref()
                    {
                        return Some(v.as_str());
                    }
                    None
                })
            });
            for scope in resource.scope_spans {
                let copilot = service == Some("github-copilot")
                    || scope
                        .scope
                        .as_ref()
                        .is_some_and(|s| s.name == "github.copilot");
                for s in scope.spans {
                    if rows.len() == 512 {
                        return Err(Status::resource_exhausted("maximum 512 spans per export"));
                    }
                    let valid = |id: &[u8], len| id.len() == len && id.iter().any(|b| *b != 0);
                    if !valid(&s.trace_id, 16)
                        || !valid(&s.span_id, 8)
                        || !(s.parent_span_id.is_empty() || valid(&s.parent_span_id, 8))
                        || s.end_time_unix_nano < s.start_time_unix_nano
                        || s.end_time_unix_nano > i64::MAX as u64
                    {
                        return Err(Status::invalid_argument(
                            "invalid span identifiers or times",
                        ));
                    }
                    let operation = claude_operation(&s.name);
                    let source = if operation.is_some()
                        || matches!(service, Some("claude-code" | "claude_code"))
                    {
                        "claude"
                    } else if copilot {
                        "copilot"
                    } else {
                        "other"
                    };
                    let mut row = Span {
                        release: release.clone(),
                        session_id: group
                            .clone()
                            .or_else(|| session(&s.attributes))
                            .map(|id| format!("{source}-{id}")),
                        source: source.into(),
                        trace_id: hex::encode(&s.trace_id),
                        id: hex::encode(&s.span_id),
                        parent: hex::encode(&s.parent_span_id),
                        start: (s.start_time_unix_nano / 1000) as i64,
                        end: (s.end_time_unix_nano / 1000) as i64,
                        failed: s.status.as_ref().is_some_and(|status| status.code == 2),
                        name: if self.observe {
                            observed(&s.name)
                        } else {
                            self.names
                                .get(&s.name)
                                .cloned()
                                .unwrap_or_else(|| "operation".into())
                        },
                        ..Default::default()
                    };
                    if let Some(attr) = s.attributes.iter().find(|a| a.key == "tracelocal.graph") {
                        if let Some(Value::StringValue(raw)) =
                            attr.value.as_ref().and_then(|a| a.value.as_ref())
                            && let Some(event) = crate::graph::GraphEvent::parse(
                                raw,
                                (!self.observe).then_some(&*self.fields),
                            )
                            && !row.parent.is_empty()
                        {
                            row.kind = "langgraph".into();
                            row.graph = Some(sqlx::types::Json(event));
                            rows.push(row);
                        }
                        continue;
                    }
                    let mut claude_tokens = [None; 4];
                    let mut usage = 0;
                    if self.capture.load(Ordering::Relaxed) && capture {
                        row.content = crate::content::extract(&s, source);
                        if row.content.is_some() {
                            row.expires = Some(
                                std::time::SystemTime::now()
                                    .duration_since(std::time::UNIX_EPOCH)
                                    .unwrap_or_default()
                                    .as_secs() as i64
                                    + 86400,
                            );
                        }
                    }
                    if self.observe && row.failed {
                        row.error = crate::content::failure(
                            &s,
                            self.error_type_only.load(Ordering::Relaxed),
                        );
                    }
                    let tool = s.attributes.iter().find_map(|a| {
                        match a.value.as_ref()?.value.as_ref()? {
                            Value::StringValue(v)
                                if self.observe
                                    && matches!(
                                        a.key.as_str(),
                                        "tool_name" | "gen_ai.tool.name"
                                    ) =>
                            {
                                Some(crate::content::label(v))
                            }
                            _ => None,
                        }
                    });
                    let claude_model = s.name == "claude_code.llm_request";
                    for attr in s.attributes {
                        match (attr.key.as_str(), attr.value.and_then(|v| v.value)) {
                            (
                                "gen_ai.request.model"
                                | "gen_ai.response.model"
                                | "llm.model_name"
                                | "model",
                                Some(Value::StringValue(model)),
                            ) if self.observe || self.models.contains(&model) => {
                                if row.model.is_none() || attr.key == "gen_ai.response.model" {
                                    row.model = Some(if self.observe {
                                        crate::content::label(&model)
                                    } else {
                                        model
                                    });
                                }
                            }
                            (key, Some(Value::IntValue(n @ 0..=2_147_483_647)))
                                if claude_model
                                    && matches!(
                                        key,
                                        "input_tokens"
                                            | "cache_read_tokens"
                                            | "cache_creation_tokens"
                                            | "output_tokens"
                                    ) =>
                            {
                                match key {
                                    "input_tokens" => claude_tokens[0] = Some(n),
                                    "cache_read_tokens" => claude_tokens[1] = Some(n),
                                    "cache_creation_tokens" => claude_tokens[2] = Some(n),
                                    "output_tokens" => claude_tokens[3] = Some(n),
                                    _ => {}
                                }
                            }
                            ("request_status", Some(Value::StringValue(v)))
                                if claude_model && v == "failed" =>
                            {
                                row.failed = true
                            }
                            (
                                "gen_ai.usage.input_tokens" | "llm.token_count.prompt",
                                Some(Value::IntValue(n @ 0..=2_147_483_647)),
                            ) => {
                                row.input = n;
                                usage |= 1;
                            }
                            (
                                "gen_ai.usage.output_tokens" | "llm.token_count.completion",
                                Some(Value::IntValue(n @ 0..=2_147_483_647)),
                            ) => {
                                row.output = n;
                                usage |= 2;
                            }
                            (
                                "openinference.span.kind" | "gen_ai.operation.name",
                                Some(Value::StringValue(kind)),
                            ) => {
                                row.kind = match kind.as_str() {
                                    "AGENT" | "invoke_agent" => "agent",
                                    "CHAIN" | "invoke_workflow" | "invoke_node" => "chain",
                                    "LLM" | "chat" | "generate_content" | "text_completion" => {
                                        "llm"
                                    }
                                    "TOOL" | "execute_tool" => "tool",
                                    "RETRIEVER" | "retrieval" => "retriever",
                                    "EMBEDDING" | "embeddings" => "embedding",
                                    _ => "other",
                                }
                                .into();
                            }
                            _ => {}
                        }
                    }
                    if claude_model {
                        // Generic GenAI input already includes cached tokens.
                        if claude_tokens[0].is_some() || usage & 1 == 0 {
                            row.input = claude_tokens[..3].iter().flatten().sum();
                            if claude_tokens[0].is_some() {
                                usage |= 1;
                            }
                        }
                        if let Some(output) = claude_tokens[3] {
                            row.output = output;
                            usage |= 2;
                        }
                    }
                    if let Some((name, kind)) = operation {
                        row.name = name.into();
                        row.kind = kind.into();
                    } else if source == "copilot" {
                        let (name, kind) = match s.name.split_ascii_whitespace().next() {
                            Some("invoke_agent") => ("Agent interaction", "agent"),
                            Some("chat") => ("Model request", "llm"),
                            Some("execute_tool") => ("Tool execution", "tool"),
                            Some("plan") => ("Plan", "chain"),
                            _ => ("Operation", row.kind.as_str()),
                        };
                        row.name = name.into();
                        row.kind = kind.into();
                    }
                    if let Some(name) = tool.filter(|n| !n.is_empty())
                        && source != "other"
                        && matches!(row.name.as_str(), "Tool call" | "Tool execution")
                    {
                        row.name = name;
                    } else if self.observe && row.name == "Operation" {
                        row.name = observed(&s.name);
                    }
                    // ADK adds this span to combine parallel tool results. It is not a call.
                    if s.name == "execute_tool (merged)" {
                        row.kind = "other".into();
                    }
                    row.usage_mask = Some(usage);
                    rows.push(row);
                }
            }
        }
        Ok(rows)
    }

    async fn submit(&self, request: Export, capture: bool) -> Result<Ack, Status> {
        let rows = self.sanitize(request, capture)?;
        self.save(rows).await?;
        Ok(Ack::default())
    }

    async fn save(&self, rows: Vec<Span>) -> Result<(), Status> {
        if !rows.is_empty() {
            let (done, result) = oneshot::channel();
            self.sender
                .try_send(Write { rows, done })
                .map_err(|_| Status::unavailable("writer busy"))?;
            if result.await != Ok(true) {
                return Err(Status::unavailable("write failed"));
            }
        }
        Ok(())
    }
}

pub async fn demo(State(c): State<Collector>) -> Result<axum::Json<String>, StatusCode> {
    let id = || hex::encode(rand::random::<[u8; 8]>());
    let session = format!("other-{}{}", id(), id());
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as i64;
    let mut rows = Vec::new();
    for (offset, question, left, right) in [
        (2_000_000, "What is 17 times 23?", 17, 23),
        (500_000, "Double that result.", 391, 2),
    ] {
        let root = id();
        let child = id();
        let trace = format!("{}{}", id(), id());
        let base = now - offset;
        let result = left * right;
        let entries = [
            (
                "Demo calculator",
                "agent",
                root.clone(),
                String::new(),
                0,
                400,
                serde_json::json!([{"role":"user","body":question}]),
            ),
            (
                "Multiply",
                "tool",
                id(),
                root.clone(),
                20,
                130,
                serde_json::json!([{"role":"arguments","body":{"left":left,"right":right}},{"role":"result","body":result}]),
            ),
            (
                "Review answer",
                "agent",
                child.clone(),
                root,
                150,
                380,
                serde_json::json!([]),
            ),
            (
                "Format answer",
                "llm",
                id(),
                child,
                170,
                360,
                serde_json::json!([{"role":"assistant","body":format!("The answer is {result}.")}]),
            ),
        ];
        for (name, kind, span_id, parent, start, end, body) in entries {
            let content = (c.capture.load(Ordering::Relaxed) && body[0].is_object())
                .then(|| body.to_string());
            rows.push(Span {
                session_id: Some(session.clone()),
                source: "other".into(),
                trace_id: trace.clone(),
                id: span_id,
                parent,
                name: name.into(),
                kind: kind.into(),
                start: base + start * 1000,
                end: base + end * 1000,
                input: if kind == "llm" { 25 } else { 0 },
                output: if kind == "llm" { 6 } else { 0 },
                usage_mask: Some(if kind == "llm" { 3 } else { 0 }),
                expires: content.as_ref().map(|_| now / 1_000_000 + 86400),
                content,
                ..Default::default()
            });
        }
    }
    c.save(rows)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(axum::Json(session))
}

#[tonic::async_trait]
impl TraceService for Collector {
    async fn export(&self, request: Request<Export>) -> Result<Response<Ack>, Status> {
        let capture = request
            .metadata()
            .get("x-tracelocal-capture")
            .is_some_and(|v| v == "redacted");
        self.submit(request.into_inner(), capture)
            .await
            .map(Response::new)
    }
}

pub async fn http(
    State(c): State<Collector>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<([(&'static str, &'static str); 1], Vec<u8>), StatusCode> {
    let request = Export::decode(body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let capture = headers
        .get("x-tracelocal-capture")
        .is_some_and(|v| v == "redacted");
    let ack = c
        .submit(request, capture)
        .await
        .map_err(|e| match e.code() {
            tonic::Code::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            tonic::Code::ResourceExhausted => StatusCode::PAYLOAD_TOO_LARGE,
            _ => StatusCode::BAD_REQUEST,
        })?;
    Ok((
        [("content-type", "application/x-protobuf")],
        ack.encode_to_vec(),
    ))
}
