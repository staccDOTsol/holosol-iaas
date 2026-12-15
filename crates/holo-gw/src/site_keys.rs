//! Lets a key sold on holosol.xyz (`hs_…`) pay on this server.
//!
//! The key's balance lives in the site's ledger. When such a key runs low here, the server draws a small
//! amount from that ledger and grants it locally. A draw has a fixed name, and both sides record it under
//! that name, so a lost reply or a restart can repeat it without taking or granting credits twice.

use crate::http_rpc::RpcQuery;
use crate::state::AppState;
use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, Uri};
use axum::middleware::Next;
use axum::response::Response;
use dashmap::DashMap;
use serde::Deserialize;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex as AsyncMutex, mpsc};

/// Credits moved at a time ($0.05).
const DRAW_CREDITS: u64 = 1_000;
/// A key below this balance gets another draw.
const LOW_CREDITS: u64 = 500;
/// How long to leave the ledger alone after it had nothing to give or did not answer.
const RETRY_AFTER: Duration = Duration::from_secs(15);
/// Keys remembered at once. Strangers can send any number of made-up ones.
const MAX_KEYS: usize = 10_000;

type Slot = Arc<AsyncMutex<Option<Instant>>>;

pub struct SiteKeys {
    low_tx: mpsc::Sender<String>,
    low_rx: Mutex<Option<mpsc::Receiver<String>>>,
    slots: DashMap<String, Slot>,
}

impl Default for SiteKeys {
    fn default() -> Self {
        let (low_tx, rx) = mpsc::channel(1_024);
        Self { low_tx, low_rx: Mutex::new(Some(rx)), slots: DashMap::new() }
    }
}

impl SiteKeys {
    /// Called after every debit, so an open stream is topped up before it runs out.
    pub fn after_debit(&self, key: &str, left: u64) {
        if left < LOW_CREDITS && is_site_key(key) {
            let _ = self.low_tx.try_send(key.to_string());
        }
    }
}

#[derive(Deserialize)]
struct Drawn {
    credits: u64,
}

pub fn is_site_key(key: &str) -> bool {
    key.strip_prefix("hs_").is_some_and(|rest| {
        (4..=120).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

fn balance(state: &AppState, key: &str) -> u64 {
    state.tenants.get(key).map(|t| t.credits).unwrap_or(0)
}

/// Draws credits for `key` if it is low. Does nothing for other keys, or when draws are not configured.
pub async fn ensure(state: &Arc<AppState>, key: &str) {
    let Some(url) = state.cfg.session_draw_url.as_deref().map(str::trim).filter(|u| !u.is_empty()) else { return };
    let Some(token) = state.cfg.fleet_token.as_deref().map(str::trim).filter(|t| !t.is_empty()) else { return };
    if !is_site_key(key) || balance(state, key) >= LOW_CREDITS {
        return;
    }
    let slots = &state.site_keys.slots;
    if slots.len() >= MAX_KEYS {
        slots.retain(|_, s| Arc::strong_count(s) > 1);
    }
    let slot = slots.entry(key.to_string()).or_default().clone();
    let mut wait_until = slot.lock().await;
    if balance(state, key) >= LOW_CREDITS || wait_until.is_some_and(|t| t > Instant::now()) {
        return;
    }
    // The next unused number. A draw whose reply was lost keeps its number and gets the same answer.
    let prefix = format!("draw:{}:{key}:", state.cfg.node_id);
    let n = state.credit_grants.iter().filter(|g| g.key().starts_with(&prefix)).count();
    let sent = state
        .http
        .post(url)
        .timeout(Duration::from_secs(5))
        .header("x-holosol-fleet-token", token)
        .json(&json!({ "sessionToken": key, "credits": DRAW_CREDITS, "drawId": format!("{}:{n}", state.cfg.node_id) }))
        .send()
        .await;
    let credits = match sent {
        Ok(r) if r.status().is_success() => r.json::<Drawn>().await.map(|d| d.credits).unwrap_or(0),
        Ok(r) => {
            tracing::warn!(status = %r.status(), "site ledger refused a draw");
            0
        }
        Err(e) => {
            tracing::warn!(error = %e.without_url(), "site ledger unreachable");
            0
        }
    };
    if credits == 0 || credits > DRAW_CREDITS {
        *wait_until = Some(Instant::now() + RETRY_AFTER);
        return;
    }
    state.grant_api_key_credits(format!("{prefix}{n}"), key, None, credits);
    *wait_until = None;
}

fn key_from(headers: &HeaderMap, uri: &Uri) -> Option<String> {
    let query = Query::<RpcQuery>::try_from_uri(uri).map(|q| q.0).unwrap_or_default();
    headers
        .get("x-token")
        .and_then(|v| v.to_str().ok())
        .map(|k| k.trim().to_string())
        .filter(|k| is_site_key(k))
        .or_else(|| crate::http_rpc::extract_api_key(headers, &query))
}

/// Runs before every HTTP and WebSocket handler.
pub async fn middleware(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    if req.uri().path() != "/x402/grpc-auth"
        && let Some(key) = key_from(req.headers(), req.uri())
    {
        ensure(&state, &key).await;
    }
    next.run(req).await
}

/// Tops up keys that ran low while a stream was open.
pub fn spawn(state: Arc<AppState>) {
    let Some(mut rx) = state.site_keys.low_rx.lock().unwrap().take() else { return };
    tokio::spawn(async move {
        while let Some(key) = rx.recv().await {
            let state = state.clone();
            tokio::spawn(async move { ensure(&state, &key).await });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Json, Router, http::StatusCode, routing::post};
    use clap::Parser;
    use serde_json::Value;
    use std::collections::HashMap;
    use tower::ServiceExt;

    const KEY: &str = "hs_site_fixture_01";

    /// The site's ledger: one balance, and what each named draw took.
    #[derive(Default)]
    struct Ledger {
        left: u64,
        drawn: HashMap<String, u64>,
        calls: u32,
        lose_replies: u32,
    }

    async fn setup(left: u64) -> (Arc<AppState>, Arc<Mutex<Ledger>>) {
        let ledger = Arc::new(Mutex::new(Ledger { left, ..Default::default() }));
        let app = Router::new().route(
            "/draw",
            post(|State(l): State<Arc<Mutex<Ledger>>>, h: HeaderMap, Json(b): Json<Value>| async move {
                assert_eq!(h["x-holosol-fleet-token"], "fleet");
                let mut l = l.lock().unwrap();
                l.calls += 1;
                let id = format!("{}{}", b["sessionToken"], b["drawId"]);
                let take = l.drawn.get(&id).copied().unwrap_or(b["credits"].as_u64().unwrap().min(l.left));
                if take > 0 && l.drawn.insert(id, take).is_none() {
                    l.left -= take;
                }
                if l.lose_replies > 0 {
                    l.lose_replies -= 1;
                    return (StatusCode::BAD_GATEWAY, Json(json!({})));
                }
                (StatusCode::OK, Json(json!({ "credits": take })))
            }),
        );
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/draw", tcp.local_addr().unwrap());
        tokio::spawn(axum::serve(tcp, app.with_state(ledger.clone())).into_future());
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = std::env::temp_dir()
            .join(format!("holo-site-keys-{}.json", uuid::Uuid::new_v4().simple()))
            .display()
            .to_string();
        cfg.fleet_token = Some("fleet".into());
        cfg.session_draw_url = Some(url);
        (AppState::new(cfg), ledger)
    }

    #[tokio::test]
    async fn a_site_key_pays_here_from_its_site_balance() {
        let (state, ledger) = setup(1_500).await;
        ensure(&state, KEY).await;
        assert_eq!((balance(&state, KEY), ledger.lock().unwrap().left), (1_000, 500));
        state.try_debit(KEY, 700).unwrap();
        ensure(&state, KEY).await;
        assert_eq!((balance(&state, KEY), ledger.lock().unwrap().left), (800, 0));
        // Nothing is created: what was sold equals what was spent plus what is left.
        state.try_debit(KEY, 800).unwrap();
        ensure(&state, KEY).await;
        assert_eq!(balance(&state, KEY), 0);
    }

    #[tokio::test]
    async fn a_lost_reply_is_not_charged_or_granted_twice() {
        let (state, ledger) = setup(5_000).await;
        ledger.lock().unwrap().lose_replies = 1;
        ensure(&state, KEY).await;
        assert_eq!((balance(&state, KEY), ledger.lock().unwrap().left), (0, 4_000));
        // Not asked again at once.
        ensure(&state, KEY).await;
        assert_eq!(ledger.lock().unwrap().calls, 1);
        state.site_keys.slots.clear();
        ensure(&state, KEY).await;
        assert_eq!((balance(&state, KEY), ledger.lock().unwrap().left), (1_000, 4_000));
    }

    #[tokio::test]
    async fn many_calls_at_once_draw_once() {
        let (state, ledger) = setup(50_000).await;
        futures_util::future::join_all((0..40).map(|_| ensure(&state, KEY))).await;
        assert_eq!((balance(&state, KEY), ledger.lock().unwrap().calls), (1_000, 1));
    }

    #[tokio::test]
    async fn an_open_stream_is_topped_up_before_it_runs_out() {
        let (state, _ledger) = setup(50_000).await;
        spawn(state.clone());
        ensure(&state, KEY).await;
        for _ in 0..30 {
            state.try_debit(KEY, 200).unwrap();
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    #[tokio::test]
    async fn only_site_keys_reach_the_ledger_and_every_header_works() {
        let (state, ledger) = setup(50_000).await;
        for key in ["hk_x402_abcdef", "fleet", "hs_", "hs_a/../b", ""] {
            ensure(&state, key).await;
        }
        assert_eq!(ledger.lock().unwrap().calls, 0);
        let app = Router::new()
            .route("/", post(|| async {}))
            .layer(axum::middleware::from_fn_with_state(state.clone(), middleware));
        for (i, (name, value, uri)) in [
            ("x-token", "hs_header_key_1".to_string(), "/"),
            ("x-api-key", "hs_header_key_2".to_string(), "/"),
            ("authorization", "Bearer hs_header_key_3".to_string(), "/"),
            ("accept", "*/*".to_string(), "/?api-key=hs_header_key_4"),
        ]
        .into_iter()
        .enumerate()
        {
            let req = Request::post(uri).header(name, value).body(axum::body::Body::empty()).unwrap();
            app.clone().oneshot(req).await.unwrap();
            assert_eq!(balance(&state, &format!("hs_header_key_{}", i + 1)), 1_000, "{name}");
        }
    }

    #[tokio::test]
    async fn a_site_key_cannot_open_the_unmetered_outside_stream() {
        let (state, ledger) = setup(50_000).await;
        let app = Router::new()
            .route("/x402/grpc-auth", post(crate::grpc_auth::handle_grpc_ext_authz))
            .layer(axum::middleware::from_fn_with_state(state.clone(), middleware))
            .with_state(state.clone());
        let open = |key: &'static str| {
            let req = Request::post("/x402/grpc-auth").header("x-token", key).body(axum::body::Body::empty());
            app.clone().oneshot(req.unwrap())
        };
        assert_eq!(open(KEY).await.unwrap().status(), StatusCode::PAYMENT_REQUIRED);
        assert_eq!(ledger.lock().unwrap().calls, 0);
        // Not even with credits already drawn by another call.
        ensure(&state, KEY).await;
        assert_eq!(open(KEY).await.unwrap().status(), StatusCode::PAYMENT_REQUIRED);
        assert_eq!(balance(&state, KEY), 1_000);
        state.grant_api_key_credits("g", "hk_x402_server_key", None, 100);
        assert_eq!(open("hk_x402_server_key").await.unwrap().status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn off_unless_configured() {
        let (state, ledger) = setup(50_000).await;
        let mut cfg = state.cfg.clone();
        cfg.session_draw_url = None;
        cfg.state_path.push_str(".off");
        let off = AppState::new(cfg);
        ensure(&off, KEY).await;
        assert_eq!((balance(&off, KEY), ledger.lock().unwrap().calls), (0, 0));
    }
}
