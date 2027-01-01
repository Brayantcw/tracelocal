use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub type Shared = Arc<Mutex<Access>>;

pub struct Access {
    admin: String,
    sessions: HashMap<String, Instant>,
    keys: HashMap<String, String>,
    pub capture: bool,
    pub days: u32,
    lifetime: Duration,
    keychain: bool,
}

fn random() -> String {
    hex::encode(rand::random::<[u8; 32]>())
}

#[cfg(target_os = "macos")]
fn persistent(scope: &str, rotate: bool) -> Result<String, String> {
    use security_framework::passwords::{get_generic_password, set_generic_password};
    let service = "com.tracelocal.integration.v1";
    if !rotate {
        match get_generic_password(service, scope) {
            Ok(bytes) => {
                return String::from_utf8(bytes)
                    .map_err(|_| "Invalid TraceLocal Keychain item".into());
            }
            Err(e) if e.code() == -25300 => (),
            Err(_) => return Err("Cannot access TraceLocal Keychain item".into()),
        }
    }
    let key = random();
    set_generic_password(service, scope, key.as_bytes())
        .map_err(|_| "Cannot save TraceLocal Keychain item")?;
    Ok(key)
}

#[cfg(not(target_os = "macos"))]
fn persistent(_: &str, _: bool) -> Result<String, String> {
    Err("--keychain requires macOS".into())
}

impl Access {
    pub fn load(capture: bool, days: u32, minutes: u32, keychain: bool) -> Result<Self, String> {
        let admin = std::env::var("TRACELOCAL_ADMIN_KEY").unwrap_or_else(|_| random());
        let mut keys = HashMap::new();
        for (scope, variable) in [
            ("ingest", "TRACELOCAL_KEY"),
            ("capture", "TRACELOCAL_CAPTURE_KEY"),
            ("gateway", "TRACELOCAL_GATEWAY_KEY"),
            ("read", "TRACELOCAL_READ_KEY"),
        ] {
            if scope == "capture" && !capture {
                continue;
            }
            let key = if keychain && matches!(scope, "ingest" | "gateway") {
                if std::env::var_os(variable).is_some() {
                    return Err(format!("Unset {variable} when using --keychain"));
                }
                persistent(scope, false)?
            } else {
                std::env::var(variable).unwrap_or_else(|_| random())
            };
            if key == admin || keys.values().any(|v| v == &key) {
                return Err("TraceLocal credentials must be distinct".into());
            }
            keys.insert(scope.to_string(), key);
        }
        if keys
            .values()
            .chain([&admin])
            .any(|v| v.len() < 32 || !v.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return Err(
                "Use at least 32 random alphanumeric characters for each TraceLocal key".into(),
            );
        }
        Ok(Self {
            admin,
            keys,
            sessions: HashMap::new(),
            capture,
            days,
            keychain,
            lifetime: Duration::from_secs(u64::from(minutes) * 60),
        })
    }

    /// Turning messages on needs a capture key. Turning them off keeps it, so exporters still send metadata.
    pub fn set_capture(&mut self, enabled: bool) {
        self.capture = enabled;
        if enabled {
            self.keys.entry("capture".into()).or_insert_with(|| {
                std::env::var("TRACELOCAL_CAPTURE_KEY")
                    .ok()
                    .filter(|k| k.len() >= 32 && k.bytes().all(|b| b.is_ascii_alphanumeric()))
                    .unwrap_or_else(random)
            });
        }
    }

    pub fn allows(&self, scope: &str, key: &str) -> bool {
        self.keys.get(scope).is_some_and(|k| k == key)
    }

    pub fn dashboard(&mut self, key: &str) -> bool {
        self.sessions.retain(|_, until| *until > Instant::now());
        self.sessions.contains_key(key)
    }

    pub fn issue(&mut self) -> Result<String, StatusCode> {
        self.sessions.retain(|_, until| *until > Instant::now());
        if self.sessions.len() >= 64 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let token = random();
        self.sessions
            .insert(token.clone(), Instant::now() + self.lifetime);
        Ok(token)
    }
}

pub fn supplied(headers: &HeaderMap) -> &str {
    headers
        .get("x-tracelocal-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

pub async fn login(
    State(access): State<Shared>,
    headers: HeaderMap,
) -> Result<impl axum::response::IntoResponse, StatusCode> {
    let mut auth = access.lock().unwrap();
    if supplied(&headers) != auth.admin {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(([("cache-control", "no-store")], auth.issue()?))
}

pub async fn logout(State(access): State<Shared>, headers: HeaderMap) -> StatusCode {
    access.lock().unwrap().sessions.remove(supplied(&headers));
    StatusCode::NO_CONTENT
}

pub async fn policy(
    State(access): State<Shared>,
    axum::Extension(settings): axum::Extension<crate::runs::Settings>,
) -> Json<serde_json::Value> {
    let auth = access.lock().unwrap();
    Json(serde_json::json!({
        "capture": auth.capture, "days": auth.days, "keychain": auth.keychain,
        "error_type_only": settings.error_type_only.load(std::sync::atomic::Ordering::Relaxed)
    }))
}

pub async fn credential(
    State(access): State<Shared>,
    Path(scope): Path<String>,
) -> Result<String, StatusCode> {
    access
        .lock()
        .unwrap()
        .keys
        .get(&scope)
        .cloned()
        .ok_or(StatusCode::FORBIDDEN)
}

pub async fn rotate(
    State(access): State<Shared>,
    Path(scope): Path<String>,
) -> Result<StatusCode, StatusCode> {
    let mut auth = access.lock().unwrap();
    if !auth.keys.contains_key(&scope) {
        return Err(StatusCode::FORBIDDEN);
    }
    let replacement = if auth.keychain && matches!(scope.as_str(), "ingest" | "gateway") {
        persistent(&scope, true).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    } else {
        random()
    };
    auth.keys.insert(scope, replacement);
    Ok(StatusCode::NO_CONTENT)
}

#[test]
fn temporary_sessions_expire_and_do_not_survive_restart() {
    let new = || Access {
        admin: random(),
        sessions: HashMap::new(),
        keys: HashMap::new(),
        capture: false,
        days: 30,
        lifetime: Duration::from_secs(60),
        keychain: false,
    };
    let mut access = new();
    let token = access.issue().unwrap();
    assert!(access.dashboard(&token));
    assert!(!new().dashboard(&token));
    access.sessions.insert(token.clone(), Instant::now());
    assert!(!access.dashboard(&token));
}
