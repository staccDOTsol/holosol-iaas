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
    pub cache_hit: bool,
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
            let body = post_json_rpc(state, &state.cfg.indexer_url, req).await;
            RoutedResult {
                body,
                plane_label: "plane2-indexer",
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
                cache_hit: false,
            }
        }
        TargetPlane::Leaf => {
            state
                .metrics
                .total_plane1_leaf
                .fetch_add(1, Ordering::Relaxed);
            let leaf = state.pick_leaf_http(api_key);
            let leaf_body = post_json_rpc(state, &leaf, req).await;

            // Transparent Plane 1 -> Plane 3/2 archival fallback when leaf has pruned old slot/tx
            if supports_archive_fallback(&req.method) && should_fallback_to_archive(&leaf_body) {
                state
                    .metrics
                    .total_plane3_archive
                    .fetch_add(1, Ordering::Relaxed);
                let arch_body = post_json_rpc(state, state.cfg.archive_endpoint(), req).await;
                if !should_fallback_to_archive(&arch_body) {
                    return RoutedResult {
                        body: arch_body,
                        plane_label: "plane3-archive",
                        cache_hit: false,
                    };
                }
            }

            RoutedResult {
                body: leaf_body,
                plane_label: "plane1-leaf",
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
        cache_hit: false,
    }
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
        Ok(resp) => match resp.bytes().await {
            Ok(b) if !b.is_empty() => b,
            Ok(_) => Bytes::from(
                serde_json::to_vec(&jsonrpc_error(req.id.clone(), -32603, "empty upstream body"))
                    .unwrap(),
            ),
            Err(e) => {
                warn!(url = %url, error = %e, "upstream body read failed");
                Bytes::from(
                    serde_json::to_vec(&jsonrpc_error(
                        req.id.clone(),
                        -32603,
                        format!("upstream read error: {e}"),
                    ))
                    .unwrap(),
                )
            }
        },
        Err(e) => {
            warn!(url = %url, error = %e, "upstream RPC connect failed");
            Bytes::from(
                serde_json::to_vec(&jsonrpc_error(
                    req.id.clone(),
                    -32603,
                    format!("upstream unreachable ({url}): {e}"),
                ))
                .unwrap(),
            )
        }
    }
}
