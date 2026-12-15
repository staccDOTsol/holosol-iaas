use crate::state::{AppState, CachedRpcBody};
use bytes::Bytes;
use futures_util::future::join_all;
use holo_common::rpc::{
    JsonRpcPayload, JsonRpcRequest, TargetPlane, cache_ttl_ms, classify_method, jsonrpc_error,
    supports_archival_overflow,
};
use serde_json::Value;
use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tracing::warn;

#[derive(Debug, Clone, Default)]
pub struct RoutedResult {
    pub body: Bytes,
    pub plane_label: &'static str,
    pub leaf_origin: &'static str,
    pub cache_hit: bool,
    /// Time lost on archival providers that did not answer (not billed).
    pub non_billable_us: u64,
    /// `complete` or `partial` for history methods (`x-holosol-history`).
    pub history: Option<&'static str>,
}

fn classify_leaf_origin(url: &str) -> &'static str {
    if url.contains("127.0.0.1:18899")
        || url.contains("127.0.0.1:8899")
        || url.contains("localhost:18899")
        || url.contains("localhost:8899")
    {
        "local-agave"
    } else if url.contains("127.0.0.1:28898") || url.contains("chi1.holosol.xyz") {
        "chi1-agave"
    } else {
        "upstream-leaf"
    }
}

pub(crate) fn patch_jsonrpc_id(body: &Bytes, id: &Value) -> Bytes {
    if let Ok(mut v) = serde_json::from_slice::<Value>(body) {
        v["id"] = id.clone();
        if let Ok(patched) = serde_json::to_vec(&v) {
            return Bytes::from(patched);
        }
    }
    body.clone()
}

fn effective_cache_ttls(
    req: &JsonRpcRequest,
    plane: TargetPlane,
    is_paid_caller: bool,
) -> Option<(u64, u64)> {
    if plane == TargetPlane::Indexer {
        let fresh_ms = if is_paid_caller { 5_000 } else { 10_000 };
        return Some((fresh_ms, 60_000));
    }
    cache_ttl_ms(req).map(|ms| (ms, ms))
}

struct InflightGuard {
    state: Arc<AppState>,
    key: String,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.state.inflight_scans.remove(&self.key);
    }
}

/// Routes either a single JSON-RPC request or a batch array across Planes 1-4.
pub async fn dispatch_rpc_payload(
    state: &Arc<AppState>,
    payload: &JsonRpcPayload,
    api_key: Option<&str>,
) -> RoutedResult {
    match payload {
        JsonRpcPayload::Single(req) => dispatch_single(state, req, api_key).await,
        JsonRpcPayload::Batch(reqs) => {
            let futs = reqs.iter().map(|r| dispatch_single(state, r, api_key));
            let results = join_all(futs).await;
            let mut out = Vec::with_capacity(results.len());
            let mut all_cached = !results.is_empty();
            let mut non_billable_us = 0;
            for r in results {
                all_cached &= r.cache_hit;
                non_billable_us = r.non_billable_us.max(non_billable_us);
                let parsed: Value = serde_json::from_slice(&r.body)
                    .unwrap_or_else(|_| jsonrpc_error(Value::Null, -32603, "upstream non-JSON"));
                out.push(parsed);
            }
            let body = Bytes::from(serde_json::to_vec(&out).unwrap_or_else(|_| b"[]".to_vec()));
            RoutedResult {
                body,
                plane_label: "batch",
                leaf_origin: if all_cached { "cache" } else { "mixed" },
                cache_hit: all_cached,
                non_billable_us,
                ..Default::default()
            }
        }
    }
}

async fn dispatch_single(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    api_key: Option<&str>,
) -> RoutedResult {
    let plane = classify_method(&req.method);
    let is_paid_caller = api_key.is_some();
    let cache_key = format!("{}:{}", req.method, req.params);
    let mut stale_fallback: Option<Bytes> = None;

    // 1. Short-TTL + stale-while-revalidate response cache check
    if let Some((fresh_ms, stale_ms)) = effective_cache_ttls(req, plane, is_paid_caller) {
        let now = Instant::now();
        if let Some(hit) = state.response_cache.get(&cache_key).await {
            if now < hit.expires_at {
                state.metrics.total_cache_hits.fetch_add(1, Ordering::Relaxed);
                return RoutedResult {
                    body: patch_jsonrpc_id(&hit.body, &req.id),
                    plane_label: "cache",
                    leaf_origin: "cache",
                    cache_hit: true,
                    ..Default::default()
                };
            }
            if now < hit.stale_until {
                stale_fallback = Some(hit.body.clone());
            }
        }

        // For Plane 2 scans (getProgramAccounts, getTokenAccountsByOwner, DAS),
        // coalesce identical concurrent calls via singleflight so bursts hit upstream ONCE.
        if plane == TargetPlane::Indexer {
            return dispatch_indexer_singleflight(
                state,
                req,
                cache_key,
                fresh_ms,
                stale_ms,
                is_paid_caller,
                stale_fallback,
            )
            .await;
        }

        let res = execute_on_plane(state, req, api_key).await;
        if is_cacheable_success(&res.body) {
            let now_ins = Instant::now();
            state
                .response_cache
                .insert(
                    cache_key,
                    CachedRpcBody {
                        body: res.body.clone(),
                        expires_at: now_ins + Duration::from_millis(fresh_ms),
                        stale_until: now_ins + Duration::from_millis(stale_ms),
                    },
                )
                .await;
        } else if let Some(stale) = stale_fallback {
            state.metrics.total_cache_hits.fetch_add(1, Ordering::Relaxed);
            return RoutedResult {
                body: patch_jsonrpc_id(&stale, &req.id),
                plane_label: "cache-stale",
                leaf_origin: "cache-stale",
                cache_hit: true,
                ..Default::default()
            };
        }
        return res;
    }

    execute_on_plane(state, req, api_key).await
}

fn is_cacheable_success(body: &[u8]) -> bool {
    serde_json::from_slice::<Value>(body)
        .map(|v| v.get("error").is_none() && v.get("result").map(|r| !r.is_null()).unwrap_or(false))
        .unwrap_or(false)
}

async fn dispatch_indexer_singleflight(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    cache_key: String,
    fresh_ms: u64,
    stale_ms: u64,
    is_paid_caller: bool,
    stale_fallback: Option<Bytes>,
) -> RoutedResult {
    // Check if an identical scan is already in-flight; subscribe atomically under entry lock
    let existing_rx = {
        use dashmap::mapref::entry::Entry;
        match state.inflight_scans.entry(cache_key.clone()) {
            Entry::Occupied(occ) => Some(occ.get().subscribe()),
            Entry::Vacant(vac) => {
                let (tx, _rx) = tokio::sync::broadcast::channel::<Bytes>(64);
                vac.insert(tx);
                None
            }
        }
    };

    if let Some(mut rx) = existing_rx {
        if let Ok(shared_body) = rx.recv().await {
            if !is_upstream_error_response(&shared_body) {
                state.metrics.total_cache_hits.fetch_add(1, Ordering::Relaxed);
                return RoutedResult {
                    body: patch_jsonrpc_id(&shared_body, &req.id),
                    plane_label: "plane2-coalesced",
                    leaf_origin: "singleflight",
                    cache_hit: true,
                    ..Default::default()
                };
            }
            if let Some(stale) = stale_fallback {
                state.metrics.total_cache_hits.fetch_add(1, Ordering::Relaxed);
                return RoutedResult {
                    body: patch_jsonrpc_id(&stale, &req.id),
                    plane_label: "cache-stale",
                    leaf_origin: "cache-stale",
                    cache_hit: true,
                    ..Default::default()
                };
            }
            return RoutedResult {
                body: patch_jsonrpc_id(&shared_body, &req.id),
                plane_label: "plane2-coalesced",
                leaf_origin: "singleflight",
                cache_hit: false,
                ..Default::default()
            };
        }
        // Leader dropped without broadcasting; re-check cache or fall through to stale
        if let Some(hit) = state.response_cache.get(&cache_key).await {
            return RoutedResult {
                body: patch_jsonrpc_id(&hit.body, &req.id),
                plane_label: "cache",
                leaf_origin: "cache",
                cache_hit: true,
                ..Default::default()
            };
        }
        if let Some(stale) = stale_fallback {
            return RoutedResult {
                body: patch_jsonrpc_id(&stale, &req.id),
                plane_label: "cache-stale",
                leaf_origin: "cache-stale",
                cache_hit: true,
                ..Default::default()
            };
        }
    }

    // We are the singleflight leader for `cache_key`
    let _guard = InflightGuard {
        state: Arc::clone(state),
        key: cache_key.clone(),
    };

    let res = execute_indexer_with_failover(state, req, is_paid_caller).await;
    let final_res = if is_cacheable_success(&res.body) {
        let now_ins = Instant::now();
        state
            .response_cache
            .insert(
                cache_key.clone(),
                CachedRpcBody {
                    body: res.body.clone(),
                    expires_at: now_ins + Duration::from_millis(fresh_ms),
                    stale_until: now_ins + Duration::from_millis(stale_ms),
                },
            )
            .await;
        res
    } else if let Some(stale) = stale_fallback {
        state.metrics.total_cache_hits.fetch_add(1, Ordering::Relaxed);
        RoutedResult {
            body: patch_jsonrpc_id(&stale, &req.id),
            plane_label: "cache-stale",
            leaf_origin: "cache-stale",
            cache_hit: true,
            ..Default::default()
        }
    } else {
        res
    };

    if let Some(tx) = state.inflight_scans.get(&cache_key) {
        let _ = tx.send(final_res.body.clone());
    }
    final_res
}

async fn execute_indexer_with_failover(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    is_paid_caller: bool,
) -> RoutedResult {
    state
        .metrics
        .total_plane2_indexer
        .fetch_add(1, Ordering::Relaxed);

    let chain = state.cfg.indexer_failover_chain();
    let now = Instant::now();
    let mut ready: Vec<(usize, String)> = Vec::new();
    let mut cooled: Vec<(usize, String, Instant)> = Vec::new();

    for (idx, u) in chain.into_iter().enumerate() {
        if let Some(until) = state.indexer_cooldowns.get(&u)
            && now < *until
        {
            cooled.push((idx, u, *until));
            continue;
        }
        ready.push((idx, u));
    }

    let mut last_body = Bytes::from(
        serde_json::to_vec(&jsonrpc_error(
            req.id.clone(),
            -32603,
            "all Plane 2 indexer upstreams unavailable",
        ))
        .unwrap(),
    );

    // 1. Try all non-cooled-down GPA upstreams in priority order
    for (idx, url) in ready {
        let (body, cooldown) = post_json_rpc_detailed(state, &url, req).await;
        if let Some(cd) = cooldown {
            state
                .indexer_cooldowns
                .insert(url.clone(), Instant::now() + cd);
        }
        if !is_upstream_error_response(&body) {
            return RoutedResult {
                body,
                plane_label: if idx == 0 {
                    "plane2-indexer"
                } else {
                    "plane2-fallback"
                },
                leaf_origin: if idx == 0 {
                    "upstream-indexer"
                } else {
                    "indexer-fallback"
                },
                cache_hit: false,
                ..Default::default()
            };
        }
        last_body = body;
    }

    // 2. Paying x402 callers get priority probe on shortest-cooldown upstream if all were cooled
    if is_paid_caller && !cooled.is_empty() {
        cooled.sort_by_key(|(_, _, until)| *until);
        if let Some((idx, url, _)) = cooled.into_iter().next() {
            let (body, cooldown) = post_json_rpc_detailed(state, &url, req).await;
            if let Some(cd) = cooldown {
                state
                    .indexer_cooldowns
                    .insert(url.clone(), Instant::now() + cd);
            } else if !is_upstream_error_response(&body) {
                state.indexer_cooldowns.remove(&url);
                return RoutedResult {
                    body,
                    plane_label: if idx == 0 {
                        "plane2-indexer"
                    } else {
                        "plane2-fallback"
                    },
                    leaf_origin: "paid-priority-indexer",
                    cache_hit: false,
                    ..Default::default()
                };
            }
            last_body = body;
        }
    }

    RoutedResult {
        body: last_body,
        plane_label: "plane2-indexer",
        leaf_origin: "upstream-indexer",
        cache_hit: false,
        ..Default::default()
    }
}

async fn execute_on_plane(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    api_key: Option<&str>,
) -> RoutedResult {
    match classify_method(&req.method) {
        TargetPlane::SendTx => {
            state
                .metrics
                .total_plane4_sendtx
                .fetch_add(1, Ordering::Relaxed);
            dispatch_sendtx_fanout(state, req, api_key).await
        }
        TargetPlane::Indexer => {
            execute_indexer_with_failover(state, req, api_key.is_some()).await
        }
        TargetPlane::Archive => {
            state
                .metrics
                .total_plane3_archive
                .fetch_add(1, Ordering::Relaxed);
            let body = post_json_rpc(state, state.cfg.archive_endpoint(), req).await;
            RoutedResult {
                body,
                plane_label: "plane3-archive",
                leaf_origin: "upstream-archive",
                cache_hit: false,
                ..Default::default()
            }
        }
        TargetPlane::Leaf => {
            state
                .metrics
                .total_plane1_leaf
                .fetch_add(1, Ordering::Relaxed);
            let chain = state.leaf_http_failover_chain(api_key);
            let mut last_body = Bytes::new();
            let mut last_origin = "upstream-leaf";
            let mut last_url = String::new();
            let mut succeeded = false;
            let mut failed_over = false;
            let mut peer_completed = false;

            for (attempt, leaf) in chain.iter().enumerate() {
                let origin = classify_leaf_origin(leaf);
                let (body, _, history) = post_json_rpc_full(state, leaf, req).await;
                if !is_upstream_error_response(&body) {
                    last_body = body;
                    last_origin = origin;
                    last_url = leaf.clone();
                    succeeded = true;
                    failed_over = attempt > 0;
                    // The leaf can be another Holosol gateway that has already been to the archive.
                    peer_completed = history.as_deref() == Some(crate::history::HISTORY_COMPLETE);
                    break;
                }
                last_body = body;
                last_origin = origin;
                last_url = leaf.clone();
            }

            let leaf_label = if failed_over { "plane1-failover" } else { "plane1-leaf" };
            if supports_archival_overflow(&req.method) {
                let mut res = if peer_completed {
                    RoutedResult {
                        body: last_body,
                        plane_label: "plane1-leaf",
                        history: Some(crate::history::HISTORY_COMPLETE),
                        ..Default::default()
                    }
                } else {
                    crate::history::complete_leaf_answer(state, req, &last_url, last_body).await
                };
                if res.plane_label == "plane1-leaf" {
                    res.plane_label = leaf_label;
                    res.leaf_origin = last_origin;
                }
                return res;
            }

            // Transparent fallback to Plane 3/2 indexer/upstream on HTTP 429/5xx or RPC/transport error
            // (never double-call same URL).
            let fallback_url = state.cfg.archive_endpoint();
            if fallback_url != last_url && !succeeded {
                state
                    .metrics
                    .total_plane3_archive
                    .fetch_add(1, Ordering::Relaxed);
                // Respect indexer cooldown on archive fallback if same URL
                let cooled = state
                    .indexer_cooldowns
                    .get(fallback_url)
                    .map(|u| Instant::now() < *u)
                    .unwrap_or(false);
                let target_fb = if cooled {
                    state
                        .cfg
                        .indexer_fallback_urls
                        .first()
                        .map(|s| s.as_str())
                        .unwrap_or(fallback_url)
                } else {
                    fallback_url
                };
                let (arch_body, cd) = post_json_rpc_detailed(state, target_fb, req).await;
                if let Some(d) = cd {
                    state
                        .indexer_cooldowns
                        .insert(target_fb.to_string(), Instant::now() + d);
                }
                if !is_upstream_error_response(&arch_body) {
                    return RoutedResult {
                        body: arch_body,
                        plane_label: "plane1-fallback",
                        leaf_origin: "upstream-fallback",
                        cache_hit: false,
                        ..Default::default()
                    };
                }
            }

            RoutedResult {
                body: last_body,
                plane_label: leaf_label,
                leaf_origin: last_origin,
                cache_hit: false,
                ..Default::default()
            }
        }
    }
}

/// Plane 4: Fires `sendTransaction` simultaneously to local Holosol leaf (TPU-QUIC)
/// plus all configured SWQoS / Jito Block Engine / Sender endpoints and returns the first success.
async fn dispatch_sendtx_fanout(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    api_key: Option<&str>,
) -> RoutedResult {
    let mut targets = vec![state.pick_leaf_http(api_key)];
    for extra in &state.cfg.sendtx_fanout_urls {
        let u = extra.trim();
        if !u.is_empty() {
            targets.push(u.to_string());
        }
    }

    let futs = targets.iter().map(|url| post_json_rpc(state, url, req));
    let responses = join_all(futs).await;

    for body in &responses {
        if let Ok(v) = serde_json::from_slice::<Value>(body)
            && v.get("result").is_some()
            && v.get("error").is_none()
        {
            return RoutedResult {
                body: body.clone(),
                plane_label: "plane4-sendtx",
                leaf_origin: "sendtx-fanout",
                cache_hit: false,
                ..Default::default()
            };
        }
    }

    let fallback = responses.into_iter().next().unwrap_or_else(|| {
        Bytes::from(
            serde_json::to_vec(&jsonrpc_error(
                req.id.clone(),
                -32603,
                "all sendTransaction fanout targets failed",
            ))
            .unwrap(),
        )
    });
    RoutedResult {
        body: fallback,
        plane_label: "plane4-sendtx",
        leaf_origin: "sendtx-fanout",
        cache_hit: false,
        ..Default::default()
    }
}

fn is_upstream_error_response(body: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<Value>(body) else {
        return true;
    };
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        return matches!(code, -32004 | -32005 | -32007 | -32009 | -32029 | -32601 | -32603);
    }
    false
}

async fn post_json_rpc(state: &Arc<AppState>, url: &str, req: &JsonRpcRequest) -> Bytes {
    post_json_rpc_detailed(state, url, req).await.0
}

async fn post_json_rpc_detailed(
    state: &Arc<AppState>,
    url: &str,
    req: &JsonRpcRequest,
) -> (Bytes, Option<Duration>) {
    let (body, cooldown, _) = post_json_rpc_full(state, url, req).await;
    (body, cooldown)
}

/// Returns the body, a cooldown if the upstream asked for one, and its `x-holosol-history` header.
async fn post_json_rpc_full(
    state: &Arc<AppState>,
    url: &str,
    req: &JsonRpcRequest,
) -> (Bytes, Option<Duration>, Option<String>) {
    let mut history = None;
    let (body, cooldown) = match state.http.post(url).json(req).send().await {
        Ok(resp) => {
            let status = resp.status();
            history = resp
                .headers()
                .get("x-holosol-history")
                .and_then(|v| v.to_str().ok())
                .map(String::from);
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
                let err_txt = resp.text().await.unwrap_or_default();
                let is_quota = err_txt.to_ascii_lowercase().contains("max usage");
                let cooldown = if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                    Some(Duration::from_secs(if is_quota { 60 } else { 10 }))
                } else {
                    Some(Duration::from_secs(5))
                };
                warn!(
                    url = %url,
                    status = %status,
                    method = %req.method,
                    cooldown_s = cooldown.map(|d| d.as_secs()).unwrap_or(0),
                    "upstream RPC returned 429/5xx; triggering failover"
                );
                return (
                    Bytes::from(
                        serde_json::to_vec(&jsonrpc_error(
                            req.id.clone(),
                            -32603,
                            "upstream RPC rate-limited or unavailable",
                        ))
                        .unwrap(),
                    ),
                    cooldown,
                    None,
                );
            }
            match resp.bytes().await {
                Ok(b) if !b.is_empty() => {
                    // Also detect JSON-RPC -32029 rate-limit returned inside HTTP 200
                    let cd = if let Ok(v) = serde_json::from_slice::<Value>(&b)
                        && v.get("error")
                            .and_then(|e| e.get("code"))
                            .and_then(|c| c.as_i64())
                            == Some(-32029)
                    {
                        Some(Duration::from_secs(10))
                    } else {
                        None
                    };
                    (b, cd)
                }
                Ok(_) => (
                    Bytes::from(
                        serde_json::to_vec(&jsonrpc_error(
                            req.id.clone(),
                            -32603,
                            "empty upstream body",
                        ))
                        .unwrap(),
                    ),
                    None,
                ),
                Err(e) => {
                    warn!(url = %url, error = %e, "upstream body read failed");
                    (
                        Bytes::from(
                            serde_json::to_vec(&jsonrpc_error(
                                req.id.clone(),
                                -32603,
                                "upstream RPC read error",
                            ))
                            .unwrap(),
                        ),
                        None,
                    )
                }
            }
        }
        Err(e) => {
            warn!(url = %url, error = %e, "upstream RPC connect failed");
            (
                Bytes::from(
                    serde_json::to_vec(&jsonrpc_error(
                        req.id.clone(),
                        -32603,
                        "upstream RPC unreachable",
                    ))
                    .unwrap(),
                ),
                Some(Duration::from_secs(5)),
            )
        }
    };
    (body, cooldown, history)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Json, Router, http::StatusCode, routing::post};
    use clap::Parser;
    use serde_json::json;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test]
    async fn gpa_singleflight_coalesces_20_concurrent_requests_into_one_upstream_call() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&hits);
        let app = Router::new().route(
            "/",
            post(move |Json(req): Json<JsonRpcRequest>| {
                let h = Arc::clone(&hits_c);
                async move {
                    h.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": req.id,
                        "result": [{ "pubkey": "54axDkoMx78fGZF7LMTAAjr4xE8GJ7BaZD8UEqvPbGgm" }]
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!("/tmp/holo-gw-sf-{}.json", uuid::Uuid::new_v4().simple());
        cfg.indexer_url = format!("http://{addr}");
        cfg.indexer_fallback_urls = vec![];
        let state = AppState::new(cfg);

        let futs = (1..=20).map(|i| {
            let st = Arc::clone(&state);
            async move {
                let p = JsonRpcPayload::Single(JsonRpcRequest {
                    jsonrpc: "2.0".into(),
                    id: json!(i),
                    method: "getProgramAccounts".into(),
                    params: json!(["62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP"]),
                });
                dispatch_rpc_payload(&st, &p, Some("paid-key")).await
            }
        });
        let results = join_all(futs).await;
        assert_eq!(results.len(), 20);
        for (idx, r) in results.iter().enumerate() {
            let v: Value = serde_json::from_slice(&r.body).unwrap();
            assert_eq!(v["id"], json!(idx + 1));
            assert!(v["result"].is_array());
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1, "expected 20 concurrent GPAs to coalesce into 1 upstream call");
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn gpa_failover_skips_429_max_usage_primary_and_serves_fallback_200() {
        let primary_hits = Arc::new(AtomicUsize::new(0));
        let fallback_hits = Arc::new(AtomicUsize::new(0));
        let p_c = Arc::clone(&primary_hits);
        let f_c = Arc::clone(&fallback_hits);

        let p_app = Router::new().route(
            "/",
            post(move || {
                let c = Arc::clone(&p_c);
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    (StatusCode::TOO_MANY_REQUESTS, "max usage reached")
                }
            }),
        );
        let f_app = Router::new().route(
            "/",
            post(move |Json(req): Json<JsonRpcRequest>| {
                let c = Arc::clone(&f_c);
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": req.id,
                        "result": [{ "pubkey": "FallbackVault11111111111111111111111111111" }]
                    }))
                }
            }),
        );

        let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a1 = l1.local_addr().unwrap();
        let _s1 = tokio::spawn(async move { let _ = axum::serve(l1, p_app).await; });
        let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a2 = l2.local_addr().unwrap();
        let _s2 = tokio::spawn(async move { let _ = axum::serve(l2, f_app).await; });

        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!("/tmp/holo-gw-fb-{}.json", uuid::Uuid::new_v4().simple());
        cfg.indexer_url = format!("http://{a1}");
        cfg.indexer_fallback_urls = vec![format!("http://{a2}")];
        let state = AppState::new(cfg);

        // Call 1 triggers 429 on primary -> puts primary on 60s cooldown -> succeeds on fallback
        let p1 = JsonRpcPayload::Single(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "getProgramAccounts".into(),
            params: json!(["ProgramA"]),
        });
        let r1 = dispatch_rpc_payload(&state, &p1, None).await;
        let v1: Value = serde_json::from_slice(&r1.body).unwrap();
        assert_eq!(r1.plane_label, "plane2-fallback");
        assert!(v1["result"].is_array());
        assert_eq!(primary_hits.load(Ordering::SeqCst), 1);
        assert_eq!(fallback_hits.load(Ordering::SeqCst), 1);

        // Call 2 (different params) skips cooled-down primary completely!
        let p2 = JsonRpcPayload::Single(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(2),
            method: "getProgramAccounts".into(),
            params: json!(["ProgramB"]),
        });
        let r2 = dispatch_rpc_payload(&state, &p2, None).await;
        let v2: Value = serde_json::from_slice(&r2.body).unwrap();
        assert!(v2["result"].is_array());
        assert_eq!(primary_hits.load(Ordering::SeqCst), 1, "cooled-down primary should be skipped");
        assert_eq!(fallback_hits.load(Ordering::SeqCst), 2);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn gpa_stale_while_revalidate_serves_cached_result_when_all_upstreams_429() {
        let p_app = Router::new().route(
            "/",
            post(|| async { (StatusCode::TOO_MANY_REQUESTS, "rate limited") }),
        );
        let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a1 = l1.local_addr().unwrap();
        let _s1 = tokio::spawn(async move { let _ = axum::serve(l1, p_app).await; });

        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!("/tmp/holo-gw-swr-{}.json", uuid::Uuid::new_v4().simple());
        cfg.indexer_url = format!("http://{a1}");
        cfg.indexer_fallback_urls = vec![];
        let state = AppState::new(cfg);

        // Seed an expired-fresh but still-valid-stale GPA entry
        let params = json!(["62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP"]);
        let key = format!("getProgramAccounts:{params}");
        let past = Instant::now() - Duration::from_secs(2);
        state
            .response_cache
            .insert(
                key,
                CachedRpcBody {
                    body: Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"result":[{"pubkey":"StaleOk"}]}"#),
                    expires_at: past,
                    stale_until: Instant::now() + Duration::from_secs(30),
                },
            )
            .await;

        let p = JsonRpcPayload::Single(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(99),
            method: "getProgramAccounts".into(),
            params,
        });
        let res = dispatch_rpc_payload(&state, &p, Some("paid-key")).await;
        assert_eq!(res.plane_label, "cache-stale");
        let v: Value = serde_json::from_slice(&res.body).unwrap();
        assert_eq!(v["id"], json!(99));
        assert_eq!(v["result"][0]["pubkey"], "StaleOk");
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }
}
