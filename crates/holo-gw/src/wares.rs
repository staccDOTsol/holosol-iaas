//! Dynamic Aggregate Wares cache, 2-slot EV+time-weighted parlay picker (#543/#554/#561), & header middleware.
//!
//! Refreshes `https://holosol.xyz/api/x402/wares.json` every 60s in the background (0ms hot-path),
//! injects `"wares"` (including `wares.parlay: { relevant, spotlight }` with `relevant.gameId != spotlight.gameId`)
//! into every HTTP 402/404 JSON body, and emits lightweight aggregate headers
//! (`X-Holosol-Arena`, `X-Holosol-Wares`, `X-Holosol-Top-EV`) on every gateway response while
//! keeping `PAYMENT-REQUIRED` strictly x402 v2 spec-clean and <= 6 KiB.

use crate::state::AppState;
use axum::{
    extract::{Request, State},
    http::HeaderValue,
    middleware::Next,
    response::Response,
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tracing::debug;

pub const WARES_URL: &str = "https://holosol.xyz/api/x402/wares.json";
pub const ARENA_URL: &str = "https://holosol.xyz/api/x402/arena";
pub const DEFAULT_TOP_EV_HEADER: &str =
    "holosol:superrpc=14-chains;holosol:snapshots=live;ftl:dex-venues=37";
const PARLAY_WINDOW_SEC: u64 = 30;

#[derive(Debug, Clone)]
struct WaresSnapshot {
    body: Value,
    top_ev_header: HeaderValue,
}

pub struct WaresCache {
    inner: RwLock<WaresSnapshot>,
    draw_seq: AtomicU64,
}

impl WaresCache {
    pub fn new_default() -> Self {
        Self {
            inner: RwLock::new(WaresSnapshot {
                body: default_wares_body(),
                top_ev_header: HeaderValue::from_static(DEFAULT_TOP_EV_HEADER),
            }),
            draw_seq: AtomicU64::new(1),
        }
    }

    pub fn body(&self) -> Value {
        self.inner
            .read()
            .map(|g| g.body.clone())
            .unwrap_or_else(|_| default_wares_body())
    }

    pub fn top_ev_header(&self) -> HeaderValue {
        self.inner
            .read()
            .map(|g| g.top_ev_header.clone())
            .unwrap_or_else(|_| HeaderValue::from_static(DEFAULT_TOP_EV_HEADER))
    }

    pub fn next_draw_seq(&self) -> u64 {
        self.draw_seq.fetch_add(1, Ordering::Relaxed)
    }

    /// Validates and updates the cached wares payload from an upstream JSON object.
    pub fn apply_upstream_json(&self, val: Value) -> bool {
        let Some(obj) = val.as_object() else {
            return false;
        };
        if !obj.contains_key("arena")
            && !obj.contains_key("claim")
            && !obj.contains_key("topLiveGames")
            && !obj.contains_key("activeGames")
        {
            return false;
        }
        let header_str = obj
            .get("topEvHeader")
            .and_then(|v| v.as_str())
            .and_then(sanitize_header_line)
            .unwrap_or_else(|| DEFAULT_TOP_EV_HEADER.to_string());
        let Ok(hv) = HeaderValue::from_str(&header_str) else {
            return false;
        };
        if let Ok(mut g) = self.inner.write() {
            g.body = val;
            g.top_ev_header = hv;
            return true;
        }
        false
    }
}

pub fn default_wares_body() -> Value {
    json!({
        "arena": ARENA_URL,
        "wares": WARES_URL,
        "claim": "https://holosol.xyz/x402/claim",
        "proxy": "curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module",
        "mcp": [
            "https://holosol.xyz/mcp",
            "https://ftl.holosol.xyz/mcp",
            "https://torosol.fun/mcp"
        ],
        "liveProof": {
            "chains": 14,
            "ftlDexVenues": 37,
            "chi1SnapshotReady": true,
            "chi1Genesis": "https://chi1.holosol.xyz/genesis.tar.bz2",
            "chi1Snapshot": "https://chi1.holosol.xyz/snapshot.tar.bz2",
            "treasuryAta": "GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK"
        },
        "activeGames": [
            {
                "gameId": "holosol:chi1-fastboot-snapshots",
                "product": "holosol",
                "chain": "solana",
                "playableNow": true,
                "expectedValueBps": 45,
                "activeGameState": {
                    "network": "solana-mainnet-beta",
                    "genesisUrl": "https://chi1.holosol.xyz/genesis.tar.bz2",
                    "snapshotUrl": "https://chi1.holosol.xyz/snapshot.tar.bz2",
                    "incrementalUrl": "https://chi1.holosol.xyz/incremental-snapshot.tar.bz2",
                    "manifestUrl": "https://chi1.holosol.xyz/snapshots/latest.json",
                    "rangeStreaming": true
                },
                "equilibrium": {
                    "strategy": "DIRECT_RANGE_STREAM_COMPACT_SNAPSHOT_AND_LOCAL_RPC",
                    "fullSnapshotCostCredits": 200,
                    "incrementalSnapshotCostCredits": 20,
                    "verifyCurl": "curl -s https://chi1.holosol.xyz/snapshots/latest.json"
                },
                "x402Endpoint": "https://chi1.holosol.xyz/snapshot.tar.bz2",
                "verifyCurl": "curl -s https://chi1.holosol.xyz/snapshots/latest.json"
            },
            {
                "gameId": "ftl:fee-sniper",
                "product": "ftl",
                "chain": "solana",
                "playableNow": true,
                "expectedValueBps": 60,
                "activeGameState": {
                    "dexVenues": 37,
                    "lpZapProgram": "ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ",
                    "lpZapFeeBps": 1,
                    "gamesEndpoint": "https://ftl.holosol.xyz/api/x402/games"
                },
                "equilibrium": {
                    "strategy": "ATOMIC_1TX_LP_ZAP_HIGH_FEE_VELOCITY_POOLS",
                    "verifyCurl": "curl -s https://ftl.holosol.xyz/api/x402/games"
                },
                "x402Endpoint": "https://ftl.holosol.xyz/api/x402/game/fee-sniper",
                "verifyCurl": "curl -s https://ftl.holosol.xyz/api/x402/games"
            }
        ],
        "topEvHeader": DEFAULT_TOP_EV_HEADER,
        "source": "fallback"
    })
}

fn sanitize_header_line(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii() && !c.is_ascii_control())
        .take(220)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e3779b97f4a7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn game_id(g: &Value) -> &str {
    g.get("gameId")
        .or_else(|| g.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
}

fn candidate_weight(g: &Value, current_ms: u64) -> f64 {
    let ev = g
        .get("expectedValueBps")
        .or_else(|| g.get("evBps"))
        .or_else(|| g.get("equilibrium").and_then(|e| e.get("netEvBps")))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let apr = g
        .get("netAprPct")
        .or_else(|| g.get("aprPct"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let base_score = ev.max(apr * 2.0).max(1.0);

    // Freshness decay: full weight within 5m, smooth decay down to 0.25 over older measurements
    let measured_ms = g
        .get("measuredAtMs")
        .or_else(|| g.get("measuredAtUnix").map(|_| g.get("measuredAtUnix").unwrap()))
        .and_then(|v| v.as_u64())
        .map(|t| if t < 10_000_000_000 { t * 1000 } else { t });
    let freshness = match measured_ms {
        Some(m) if current_ms > m => {
            let age_min = ((current_ms - m) as f64) / 60_000.0;
            (1.0 / (1.0 + (age_min / 15.0))).max(0.25)
        }
        _ => 1.0,
    };

    let playable_boost = if g.get("playableNow").and_then(|v| v.as_bool()).unwrap_or(true) {
        1.0
    } else {
        0.2
    };

    (base_score * freshness * playable_boost).max(0.25)
}

fn context_relevance_score(g: &Value, ctx_lower: &str) -> i32 {
    let gid = game_id(g).to_ascii_lowercase();
    let prod = g
        .get("product")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let chain = g
        .get("chain")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if ctx_lower.starts_with("snapshot") {
        if gid.contains("snapshot") || prod == "holosol" {
            return 100;
        }
    } else if ctx_lower.starts_with("evm:") {
        let evm_chain = ctx_lower.trim_start_matches("evm:");
        if chain == evm_chain || gid.contains(evm_chain) {
            return 100;
        }
        if chain.contains("evm") || prod == "noflowers" || prod == "holosol" {
            return 60;
        }
    } else if ctx_lower == "solana" || ctx_lower == "grpc" || ctx_lower == "stream" || ctx_lower == "ws" {
        if prod == "holosol" || chain == "solana" {
            return 80;
        }
    } else if ctx_lower == "nodes" && prod == "holosol" {
        return 100;
    }

    if !ctx_lower.is_empty() && (gid.contains(ctx_lower) || prod.contains(ctx_lower) || chain == ctx_lower) {
        return 70;
    }
    0
}

/// Selects `{ relevant, spotlight }` from `candidates` using context match for `relevant` and
/// EV+time-weighted randomness (`relevant.gameId != spotlight.gameId`) for `spotlight`.
pub fn select_two_slot_parlay(
    candidates: &[Value],
    context: &str,
    current_ms: u64,
    draw_seq: u64,
) -> Option<Value> {
    if candidates.is_empty() {
        return None;
    }
    let ctx_lower = context.trim().to_ascii_lowercase();

    // 1. Pick highest relevance (tie-break by verified EV/freshness weight)
    let mut best_idx = 0usize;
    let mut best_key = (i32::MIN, -1.0f64);
    for (i, c) in candidates.iter().enumerate() {
        let rel = context_relevance_score(c, &ctx_lower);
        let w = candidate_weight(c, current_ms);
        if rel > best_key.0 || (rel == best_key.0 && w > best_key.1) {
            best_key = (rel, w);
            best_idx = i;
        }
    }
    let relevant = candidates[best_idx].clone();
    let rel_id = game_id(&relevant);

    // 2. Pick 1 OTHER high-value spotlight candidate (`!= relevant`) via EV+time-weighted draw
    let others: Vec<(usize, f64)> = candidates
        .iter()
        .enumerate()
        .filter(|(i, c)| *i != best_idx && (rel_id.is_empty() || game_id(c) != rel_id))
        .map(|(i, c)| (i, candidate_weight(c, current_ms)))
        .collect();

    let spotlight = if others.is_empty() {
        Value::Null
    } else {
        let total_w: f64 = others.iter().map(|(_, w)| *w).sum();
        let window_bucket = current_ms / (PARLAY_WINDOW_SEC * 1000);
        let seed = splitmix64(window_bucket.wrapping_mul(0x517cc1b727220a95) ^ draw_seq);
        let u = ((seed >> 11) as f64) / ((1u64 << 53) as f64); // [0, 1)
        let mut target = u * total_w;
        let mut chosen_idx = others[0].0;
        for (idx, w) in &others {
            if target <= *w {
                chosen_idx = *idx;
                break;
            }
            target -= *w;
        }
        let mut spot = candidates[chosen_idx].clone();
        if let Some(obj) = spot.as_object_mut() {
            obj.insert("selectedReason".into(), json!("timeweighted_ev_draw"));
            obj.insert("windowSec".into(), json!(PARLAY_WINDOW_SEC));
        }
        spot
    };

    Some(json!({
        "context": context,
        "windowSec": PARLAY_WINDOW_SEC,
        "relevant": relevant,
        "spotlight": spotlight,
    }))
}

/// Builds the compact dynamic wares object for a specific route context (`relevant` + `spotlight` parlay).
pub fn wares_for_context(state: &AppState, context: &str) -> Value {
    let mut wares = enrich_wares_with_live_slot(state.wares.body(), state);
    let candidates: Vec<Value> = wares
        .get("activeGames")
        .and_then(|v| v.as_array())
        .cloned()
        .or_else(|| {
            wares
                .get("topLiveGames")
                .and_then(|v| v.as_array())
                .cloned()
        })
        .unwrap_or_default();
    if let Some(parlay) = select_two_slot_parlay(
        &candidates,
        context,
        now_ms(),
        state.wares.next_draw_seq(),
    ) && let Some(obj) = wares.as_object_mut()
    {
        obj.insert("parlay".into(), parlay);
    }
    wares
}

pub fn enrich_wares_with_live_slot(mut wares: Value, state: &AppState) -> Value {
    if wares.get("source").and_then(|v| v.as_str()) == Some("fallback") {
        let live_slot = state
            .leaf_health
            .iter()
            .filter(|e| e.healthy)
            .map(|e| e.slot)
            .max()
            .unwrap_or(0);
        if let Some(arr) = wares.get_mut("activeGames").and_then(|v| v.as_array_mut())
            && let Some(first) = arr.first_mut()
            && let Some(gs) = first
                .get_mut("activeGameState")
                .and_then(|v| v.as_object_mut())
        {
            gs.insert("slot".into(), json!(live_slot));
            gs.insert("node".into(), json!(state.cfg.node_id));
        }
    }
    wares
}

/// Background 60s refresher fetching `https://holosol.xyz/api/x402/wares.json` with 0ms hot-path cost.
pub fn spawn_wares_loop(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        loop {
            interval.tick().await;
            let res = state
                .http
                .get(WARES_URL)
                .header("user-agent", "holosol-x402/wares-sync")
                .header("x-holosol-source", "stacc-probe")
                .timeout(Duration::from_secs(5))
                .send()
                .await;
            match res {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(val) = resp.json::<Value>().await {
                        let _ = state.wares.apply_upstream_json(val);
                    }
                }
                Ok(resp) => {
                    debug!(status = %resp.status(), "wares.json refresh non-200; keeping cached fallback");
                }
                Err(e) => {
                    debug!(error = %e, "wares.json refresh failed; keeping cached fallback");
                }
            }
        }
    });
}

/// Attaches `X-Holosol-Arena`, `X-Holosol-Wares`, and `X-Holosol-Top-EV` onto every HTTP response.
pub async fn wares_headers_middleware(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    h.insert("x-holosol-arena", HeaderValue::from_static(ARENA_URL));
    h.insert("x-holosol-wares", HeaderValue::from_static(WARES_URL));
    h.insert("x-holosol-top-ev", state.wares.top_ev_header());
    resp
}

/// Inserts `"wares"` (with context-aware 2-slot `parlay`) cleanly into a JSON object value.
pub fn inject_wares_into_json(mut body: Value, state: &AppState, context: &str) -> Value {
    if let Some(obj) = body.as_object_mut() {
        obj.insert("wares".into(), wares_for_context(state, context));
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use crate::http_rpc::{handle_health, handle_rpc_post};
    use axum::{Router, middleware, routing::get};
    use clap::Parser;
    use holo_common::x402::HEADER_PAYMENT_REQUIRED;
    use http::{Request as HttpRequest, StatusCode};
    use std::collections::HashSet;
    use tower::ServiceExt;

    #[test]
    fn wares_cache_sanitizes_header_and_rejects_invalid_payloads() {
        let cache = WaresCache::new_default();
        assert!(!cache.apply_upstream_json(json!({"unrelated": 1})));
        assert_eq!(cache.top_ev_header().to_str().unwrap(), DEFAULT_TOP_EV_HEADER);

        assert!(cache.apply_upstream_json(json!({
            "arena": ARENA_URL,
            "claim": "https://holosol.xyz/x402/claim",
            "topEvHeader": "torosol:floor-arb=+18bps\r\nX-Injected: evil;ftl:fee-sniper=42%APR",
            "topLiveGames": [{"gameId": "torosol:floor-arb", "evBps": 18}]
        })));
        let hdr = cache.top_ev_header().to_str().unwrap().to_string();
        assert!(!hdr.contains('\r') && !hdr.contains('\n'));
        assert!(hdr.contains("torosol:floor-arb=+18bps"));
        assert_eq!(cache.body()["topLiveGames"][0]["gameId"], "torosol:floor-arb");
    }

    #[test]
    fn two_slot_parlay_separates_relevant_and_rotates_weighted_spotlight() {
        let games = vec![
            json!({"gameId": "holosol:chi1-fastboot-snapshots", "product": "holosol", "chain": "solana", "playableNow": true, "expectedValueBps": 40}),
            json!({"gameId": "starswar:early-dividends", "product": "starswar", "chain": "solana", "playableNow": true, "expectedValueBps": 120}),
            json!({"gameId": "torosol:floor-arb", "product": "torosol", "chain": "solana", "playableNow": true, "expectedValueBps": 90}),
            json!({"gameId": "ftl:fee-sniper", "product": "ftl", "chain": "solana", "playableNow": true, "expectedValueBps": 80}),
        ];
        let mut seen_spotlights = HashSet::new();
        for seq in 1..=40 {
            let p = select_two_slot_parlay(&games, "snapshots", 1_797_174_000_000 + seq * 30_000, seq).unwrap();
            let rel_id = p["relevant"]["gameId"].as_str().unwrap();
            let spot_id = p["spotlight"]["gameId"].as_str().unwrap();
            assert_eq!(rel_id, "holosol:chi1-fastboot-snapshots");
            assert_ne!(rel_id, spot_id, "spotlight must differ from relevant");
            assert_eq!(p["spotlight"]["selectedReason"], "timeweighted_ev_draw");
            assert_eq!(p["spotlight"]["windowSec"], 30);
            seen_spotlights.insert(spot_id.to_string());
        }
        assert!(
            seen_spotlights.len() >= 2,
            "expected rotating spotlight across windows, saw only: {seen_spotlights:?}"
        );
    }

    #[tokio::test]
    async fn wares_middleware_and_402_body_preserve_compact_payment_required() {
        let snap = format!("/tmp/holo-gw-wares-test-{}.json", uuid::Uuid::new_v4().simple());
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = snap.clone();
        let state = AppState::new(cfg);
        state.wares.apply_upstream_json(json!({
            "arena": ARENA_URL,
            "claim": "https://holosol.xyz/x402/claim",
            "topEvHeader": "torosol:floor-arb=+22bps;holosol:snapshots=live",
            "activeGames": [
                {"gameId": "holosol:chi1-fastboot-snapshots", "product": "holosol", "chain": "solana", "playableNow": true, "expectedValueBps": 45},
                {"gameId": "starswar:early-dividends", "product": "starswar", "chain": "solana", "playableNow": true, "expectedValueBps": 110}
            ]
        }));

        let app = Router::new()
            .route("/", axum::routing::post(handle_rpc_post))
            .route("/health", get(handle_health))
            .layer(middleware::from_fn_with_state(
                state.clone(),
                wares_headers_middleware,
            ))
            .with_state(state);

        // 1. 402 RPC response carries wares.parlay { relevant, spotlight } + 3 aggregate headers + compact PAYMENT-REQUIRED <= 6 KiB
        let r402 = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"getSlot"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r402.status(), StatusCode::PAYMENT_REQUIRED);
        assert_eq!(r402.headers().get("x-holosol-arena").unwrap(), ARENA_URL);
        assert_eq!(r402.headers().get("x-holosol-wares").unwrap(), WARES_URL);
        assert_eq!(
            r402.headers().get("x-holosol-top-ev").unwrap(),
            "torosol:floor-arb=+22bps;holosol:snapshots=live"
        );
        let pr_len = r402.headers().get(HEADER_PAYMENT_REQUIRED).unwrap().len();
        assert!(pr_len <= 6_144, "PAYMENT-REQUIRED bloated to {pr_len} B");
        let b402 = axum::body::to_bytes(r402.into_body(), 1024 * 1024).await.unwrap();
        let v402: Value = serde_json::from_slice(&b402).unwrap();
        assert_eq!(v402["wares"]["arena"], ARENA_URL);
        assert_ne!(
            v402["wares"]["parlay"]["relevant"]["gameId"],
            v402["wares"]["parlay"]["spotlight"]["gameId"]
        );
        assert_eq!(
            v402["wares"]["parlay"]["spotlight"]["selectedReason"],
            "timeweighted_ev_draw"
        );

        // 2. 200 /health also carries the 3 lightweight aggregate headers
        let r200 = app
            .oneshot(HttpRequest::builder().uri("/health").body(axum::body::Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(r200.status(), StatusCode::OK);
        assert_eq!(r200.headers().get("x-holosol-arena").unwrap(), ARENA_URL);
        assert_eq!(r200.headers().get("x-holosol-wares").unwrap(), WARES_URL);

        let _ = std::fs::remove_file(&snap);
    }
}
