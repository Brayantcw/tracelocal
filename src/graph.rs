use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Event {
    Checkpoint,
    State,
    Started,
    Finished,
    Failed,
    Paused,
    Interrupt,
    Resume,
    Update,
    FirstChunk,
    Messages,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum FieldType {
    String,
    Integer,
    Number,
    Boolean,
    Object,
    List,
    Null,
    Other,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct GraphEvent {
    event: Event,
    sequence: u32,
    depth: u16,
    scope: u32,
    step: Option<i32>,
    chunks: Option<u32>,
    #[serde(default)]
    fields: BTreeMap<String, FieldType>,
}

impl GraphEvent {
    pub fn parse(raw: &str, allowed: Option<&HashSet<String>>) -> Option<Self> {
        if raw.len() > 8192 {
            return None;
        }
        let mut event: Self = serde_json::from_str(raw).ok()?;
        event
            .fields
            .retain(|name, _| allowed.is_none_or(|a| a.contains(name)));
        Some(event)
    }
}
