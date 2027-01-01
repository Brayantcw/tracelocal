use opentelemetry_proto::tonic::{common::v1::any_value::Value, trace::v1::Span};
use regex::Regex;
use serde_json::{Value as Json, json};
use std::sync::LazyLock;

static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"(?i)(?:api[-_ ]?key|access[-_ ]?key|password|passwd|secret|token|authorization|cookie|private[-_ ]?key|x-tracelocal-key)["']?\s*[:=]\s*[^\r\n]+|bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]+|[\w.+-]+@[\w.-]+\.\w+|(?:\+?\d[\d .()-]{8,}\d)|[a-z0-9_-]{32,}"#
).unwrap()
});
static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    "(?i)passw|secret|token|authorization|cookie|credential|api[-_ ]?key|private[-_ ]?key|access[-_ ]?key|system_prompt|reasoning|thinking"
).unwrap()
});

fn redact(text: &str) -> String {
    if text.contains("PRIVATE KEY-----") {
        return "[redacted]".into();
    }
    SECRET.replace_all(text, "[redacted]").into_owned()
}

fn clean(value: &Json, depth: usize) -> Json {
    if depth > 8 {
        return json!("[omitted]");
    }
    match value {
        Json::String(v) => json!(redact(v)),
        Json::Object(map) => Json::Object(
            map.iter()
                .map(|(k, v)| {
                    let safe = if PRIVATE.is_match(k) {
                        json!("[redacted]")
                    } else {
                        clean(v, depth + 1)
                    };
                    (redact(k), safe)
                })
                .collect(),
        ),
        Json::Array(items) => Json::Array(items.iter().map(|v| clean(v, depth + 1)).collect()),
        Json::Number(n) if n.to_string().len() >= 10 => json!("[redacted]"),
        _ => value.clone(),
    }
}

/// A step, tool or model name. Plain identifiers pass; anything with digits is filtered like message text.
pub fn label(text: &str) -> String {
    let line: String = text
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(120)
        .collect();
    if line
        .bytes()
        .any(|b| b.is_ascii_digit() || b == b'@' || b == b'=')
    {
        redact(&line)
    } else {
        line
    }
}

/// Why a span failed: its status, its exception event, or its error type.
pub fn failure(span: &Span, type_only: bool) -> Option<String> {
    let text = |attrs: &[opentelemetry_proto::tonic::common::v1::KeyValue], key: &str| {
        attrs.iter().find(|a| a.key == key).and_then(|a| {
            match a.value.as_ref()?.value.as_ref()? {
                Value::StringValue(v) if !v.is_empty() => Some(v.clone()),
                _ => None,
            }
        })
    };
    let exception = || span.events.iter().rev().find(|e| e.name == "exception");
    if type_only {
        let kind = text(&span.attributes, "error.type")
            .or_else(|| text(&exception()?.attributes, "exception.type"))?;
        return (kind.len() <= 300
            && kind
                .chars()
                .all(|c| c.is_alphanumeric() || "._:$-/".contains(c)))
        .then(|| redact(&kind));
    }
    let reason = span
        .status
        .as_ref()
        .map(|s| s.message.clone())
        .filter(|m| !m.is_empty())
        .or_else(|| {
            let event = exception()?;
            let kind = text(&event.attributes, "exception.type");
            let message = text(&event.attributes, "exception.message");
            match (kind, message) {
                (Some(k), Some(m)) => Some(format!("{k}: {m}")),
                (k, m) => k.or(m),
            }
        })
        .or_else(|| text(&span.attributes, "error.type"))?;
    let line: String = reason.lines().next()?.trim().chars().take(300).collect();
    (!line.is_empty()).then(|| redact(&line))
}

/// The text parts of the last message, if it has the wanted role.
fn last_message(raw: &str, role: &str) -> Vec<String> {
    let Ok(Json::Array(messages)) = serde_json::from_str(raw) else {
        return Vec::new();
    };
    let Some(message) = messages.last().filter(|m| m["role"] == role) else {
        return Vec::new();
    };
    let parts = message.get("parts").unwrap_or(&message["content"]);
    if let Some(text) = parts.as_str() {
        return vec![text.into()];
    }
    parts
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["type"] == "text")
        .filter_map(|p| p["content"].as_str().or_else(|| p["text"].as_str()))
        .map(String::from)
        .collect()
}

pub fn extract(span: &Span, source: &str) -> Option<String> {
    let mut entries = Vec::new();
    let mut budget = 16384;
    let mut push = |role: &str, raw: &str| {
        if raw.is_empty() || raw == "<REDACTED>" || entries.len() >= 24 || raw.len() > 16384 {
            return;
        }
        let body = match serde_json::from_str::<Json>(raw) {
            Ok(v) if v.is_object() || v.is_array() => clean(&v, 0),
            _ => json!(redact(raw)),
        };
        let item = json!({"role":role,"body":body});
        let size = item.to_string().len();
        if size <= budget {
            budget -= size;
            entries.push(item);
        }
    };
    // OpenInference flattens messages into numbered attributes. Keep the newest input only if a person sent it.
    let attribute = |key: &str| {
        span.attributes.iter().find(|a| a.key == key).and_then(|a| {
            match a.value.as_ref()?.value.as_ref()? {
                Value::StringValue(v) => Some(v.as_str()),
                _ => None,
            }
        })
    };
    if source == "other" {
        match attribute("openinference.span.kind") {
            Some("LLM") => {
                let newest = span
                    .attributes
                    .iter()
                    .filter_map(|a| {
                        a.key
                            .strip_prefix("llm.input_messages.")?
                            .split('.')
                            .next()?
                            .parse::<u32>()
                            .ok()
                    })
                    .max();
                if let Some(n) = newest
                    && attribute(&format!("llm.input_messages.{n}.message.role")) == Some("user")
                    && let Some(v) = attribute(&format!("llm.input_messages.{n}.message.content"))
                {
                    push("user", v);
                }
                if let Some(v) = attribute("llm.output_messages.0.message.content") {
                    push("assistant", v);
                }
            }
            Some("TOOL") => {
                if let Some(v) = attribute("input.value") {
                    push("arguments", v);
                }
                if let Some(v) = attribute("output.value") {
                    push("result", v);
                }
            }
            _ => {}
        }
    }
    let agent = attribute("gen_ai.operation.name").is_some_and(|v| v.starts_with("invoke_"));
    for attr in &span.attributes {
        let Some(Value::StringValue(v)) = attr.value.as_ref().and_then(|a| a.value.as_ref()) else {
            continue;
        };
        match (source, attr.key.as_str()) {
            ("other", "tracelocal.user") => push("user", v),
            ("other", "tracelocal.assistant") => push("assistant", v),
            ("other", "tracelocal.arguments") => push("arguments", v),
            ("other", "tracelocal.result") => push("result", v),
            ("other", "gen_ai.input.messages") if !agent => {
                for text in last_message(v, "user") {
                    push("user", &text);
                }
            }
            ("other", "gen_ai.output.messages") if !agent => {
                for text in last_message(v, "assistant") {
                    push("assistant", &text);
                }
            }
            ("other", "gen_ai.tool.call.arguments") => push("arguments", v),
            ("other", "gen_ai.tool.call.result") => push("result", v),
            ("claude", "user_prompt") if span.name == "claude_code.interaction" => push("user", v),
            ("claude", "response.model_output") => push("assistant", v),
            ("claude", "tool_input") => push("arguments", v),
            ("claude", "new_context") if span.name == "claude_code.tool" => push("result", v),
            ("copilot", "gen_ai.tool.call.arguments") => push("arguments", v),
            ("copilot", "gen_ai.tool.call.result") => push("result", v),
            ("copilot", field @ ("gen_ai.input.messages" | "gen_ai.output.messages"))
                if span.name.split_ascii_whitespace().next() == Some("chat") =>
            {
                let Ok(Json::Array(messages)) = serde_json::from_str(v) else {
                    continue;
                };
                let wanted = if field == "gen_ai.input.messages" {
                    "user"
                } else {
                    "assistant"
                };
                for msg in messages
                    .iter()
                    .rev()
                    .filter(|m| m["role"] == wanted)
                    .take(1)
                {
                    let parts = msg.get("parts").unwrap_or(&msg["content"]);
                    if let Some(s) = parts.as_str() {
                        push(wanted, s);
                    }
                    if let Some(list) = parts.as_array() {
                        for part in list {
                            if part["type"] == "text"
                                && let Some(s) =
                                    part["content"].as_str().or_else(|| part["text"].as_str())
                            {
                                push(wanted, s);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if source == "claude" && !span.attributes.iter().any(|a| a.key == "new_context") {
        for event in span.events.iter().filter(|e| e.name == "tool.output") {
            for a in &event.attributes {
                if a.key == "output"
                    && let Some(Value::StringValue(v)) =
                        a.value.as_ref().and_then(|a| a.value.as_ref())
                {
                    push("result", v);
                }
            }
        }
    }
    (!entries.is_empty()).then(|| Json::Array(entries).to_string())
}
