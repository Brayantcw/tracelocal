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

fn redact(text: &str, key: &str) -> String {
    if text.contains("PRIVATE KEY-----") {
        return "[redacted]".into();
    }
    SECRET
        .replace_all(&text.replace(key, "[redacted]"), "[redacted]")
        .into_owned()
}

fn clean(value: &Json, key: &str, depth: usize) -> Json {
    if depth > 8 {
        return json!("[omitted]");
    }
    match value {
        Json::String(v) => json!(redact(v, key)),
        Json::Object(map) => Json::Object(
            map.iter()
                .map(|(k, v)| {
                    let safe = if PRIVATE.is_match(k) {
                        json!("[redacted]")
                    } else {
                        clean(v, key, depth + 1)
                    };
                    (redact(k, key), safe)
                })
                .collect(),
        ),
        Json::Array(items) => Json::Array(items.iter().map(|v| clean(v, key, depth + 1)).collect()),
        Json::Number(n) if n.to_string().len() >= 10 => json!("[redacted]"),
        _ => value.clone(),
    }
}

pub fn extract(span: &Span, source: &str, key: &str) -> Option<String> {
    let mut entries = Vec::new();
    let mut budget = 16384;
    let mut push = |role: &str, raw: &str| {
        if raw.is_empty() || raw == "<REDACTED>" || entries.len() >= 24 || raw.len() > 16384 {
            return;
        }
        let body = match serde_json::from_str::<Json>(raw) {
            Ok(v) if v.is_object() || v.is_array() => clean(&v, key, 0),
            _ => json!(redact(raw, key)),
        };
        let item = json!({"role":role,"body":body});
        let size = item.to_string().len();
        if size <= budget {
            budget -= size;
            entries.push(item);
        }
    };
    for attr in &span.attributes {
        let Some(Value::StringValue(v)) = attr.value.as_ref().and_then(|a| a.value.as_ref()) else {
            continue;
        };
        match (source, attr.key.as_str()) {
            ("other", "tracelocal.user") => push("user", v),
            ("other", "tracelocal.assistant") => push("assistant", v),
            ("other", "tracelocal.arguments") => push("arguments", v),
            ("other", "tracelocal.result") => push("result", v),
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
