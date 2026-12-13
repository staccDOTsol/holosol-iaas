use crate::state::{AppState, CachedRpcBody};
use bytes::Bytes;
use futures_util::future::join_all;
use holo_common::rpc::{
    JsonRpcPayload, JsonRpcRequest, TargetPlane, cache_ttl_ms, classify_method, jsonrpc_error,
    supports_archive_fallback,
};
use serde_json::Value;
use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tracing::warn;

#[derive(Debug, Clone)]
pub struct RoutedResult {
    pub body: Bytes,
    pub plane_label: &'static str,
    pub leaf_origin: &'static str,
    pub cache_hit: bool,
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

/// Routes either a single JSON-RPC request or a batch array across Planes 1–4.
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
            for r in results {
                all_cached &= r.cache_hit;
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
            }
        }
    }
}

async fn dispatch_single(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    api_key: Option<&str>,
) -> RoutedResult {
    // 1. Short-TTL response cache check (keyed by method + params, ignoring request `id`)
    if let Some(ttl_ms) = cache_ttl_ms(req) {
        let cache_key = format!("{}:{}", req.method, req.params);
        if let Some(hit) = state.response_cache.get(&cache_key).await
            && Instant::now() < hit.expires_at
        {
            state.metrics.total_cache_hits.fetch_add(1, Ordering::Relaxed);
            // Patch `id` to match caller's JSON-RPC id
            if let Ok(mut v) = serde_json::from_slice::<Value>(&hit.body) {
                v["id"] = req.id.clone();
                if let Ok(patched) = serde_json::to_vec(&v) {
                    return RoutedResult {
                        body: Bytes::from(patched),
                        plane_label: "cache",
                        leaf_origin: "cache",
                        cache_hit: true,
                    };
                }
            }
        }

        let res = execute_on_plane(state, req, api_key).await;
        // Cache only non-error, non-null responses
        if let Ok(v) = serde_json::from_slice::<Value>(&res.body)
            && v.get("error").is_none()
            && v.get("result").map(|r| !r.is_null()).unwrap_or(false)
        {
            state
                .response_cache
                .insert(
                    cache_key,
                    CachedRpcBody {
                        body: res.body.clone(),
                        expires_at: Instant::now() + Duration::from_millis(ttl_ms),
                    },
                )
                .await;
        }
        return res;
    }

    execute_on_plane(state, req, api_key).await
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
            state
                .metrics
                .total_plane2_indexer
                .fetch_add(1, Ordering::Relaxed);
            let mut body = post_json_rpc(state, &state.cfg.indexer_url, req).await;
            if is_upstream_error_response(&body) {
                tokio::time::sleep(Duration::from_millis(120)).await;
                body = post_json_rpc(state, &state.cfg.indexer_url, req).await;
            }
            RoutedResult {
                body,
                plane_label: "plane2-indexer",
                leaf_origin: "upstream-indexer",
                cache_hit: false,
            }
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

            for (attempt, leaf) in chain.iter().enumerate() {
                let origin = classify_leaf_origin(leaf);
                let body = post_json_rpc(state, leaf, req).await;
                if !is_upstream_error_response(&body) {
                    last_body = body;
                    last_origin = origin;
                    last_url = leaf.clone();
                    succeeded = true;
                    if attempt > 0 {
                        return RoutedResult {
                            body: last_body,
                            plane_label: "plane1-failover",
                            leaf_origin: last_origin,
                            cache_hit: false,
                        };
                    }
                    break;
                }
                last_body = body;
                last_origin = origin;
                last_url = leaf.clone();
            }

            // Transparent fallback to Plane 3/2 indexer/upstream on HTTP 429/5xx, RPC/transport error,
            // or pruned/null slot on archive-fallback methods (never double-call same URL).
            let fallback_url = state.cfg.archive_endpoint();
            let needs_archive =
                supports_archive_fallback(&req.method) && should_fallback_to_archive(&last_body);
            if fallback_url != last_url && (!succeeded || needs_archive) {
                state
                    .metrics
                    .total_plane3_archive
                    .fetch_add(1, Ordering::Relaxed);
                let arch_body = post_json_rpc(state, fallback_url, req).await;
                if !is_upstream_error_response(&arch_body) {
                    return RoutedResult {
                        body: arch_body,
                        plane_label: if !succeeded {
                            "plane1-fallback"
                        } else {
                            "plane3-archive"
                        },
                        leaf_origin: "upstream-fallback",
                        cache_hit: false,
                    };
                }
            }

            RoutedResult {
                body: last_body,
                plane_label: "plane1-leaf",
                leaf_origin: last_origin,
                cache_hit: false,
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
    }
}

fn is_upstream_error_response(body: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<Value>(body) else {
        return true;
    };
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        return matches!(code, -32004 | -32005 | -32007 | -32009 | -32601 | -32603);
    }
    false
}

fn should_fallback_to_archive(body: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<Value>(body) else {
        return true;
    };
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        // -32007 Slot skipped / missing, -32009 Block cleaned up / not available, -32601 Method not found, -32603 upstream down
        return matches!(code, -32004 | -32007 | -32009 | -32601 | -32603);
    }
    v.get("result").map(|r| r.is_null()).unwrap_or(false)
}

async fn post_json_rpc(state: &Arc<AppState>, url: &str, req: &JsonRpcRequest) -> Bytes {
    match state.http.post(url).json(req).send().await {
        Ok(resp) => {
            let status = resp.status();
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
                warn!(url = %url, status = %status, method = %req.method, "upstream RPC returned 429/5xx; triggering failover");
                return Bytes::from(
                    serde_json::to_vec(&jsonrpc_error(
                        req.id.clone(),
                        -32603,
                        "upstream RPC rate-limited or unavailable",
                    ))
                    .unwrap(),
                );
            }
            match resp.bytes().await {
                Ok(b) if !b.is_empty() => b,
                Ok(_) => Bytes::from(
                    serde_json::to_vec(&jsonrpc_error(
                        req.id.clone(),
                        -32603,
                        "empty upstream body",
                    ))
                    .unwrap(),
                ),
                Err(e) => {
                    warn!(url = %url, error = %e, "upstream body read failed");
                    Bytes::from(
                        serde_json::to_vec(&jsonrpc_error(
                            req.id.clone(),
                            -32603,
                            "upstream RPC read error",
                        ))
                        .unwrap(),
                    )
                }
            }
        }
        Err(e) => {
            warn!(url = %url, error = %e, "upstream RPC connect failed");
            Bytes::from(
                serde_json::to_vec(&jsonrpc_error(
                    req.id.clone(),
                    -32603,
                    "upstream RPC unreachable",
                ))
                .unwrap(),
            )
        }
    }
}
