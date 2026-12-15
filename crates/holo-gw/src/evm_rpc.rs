use crate::{
    facilitator::{
        build_rpc_payment_required, outcome_to_payment_response, resolve_siwx_header,
        verify_and_settle,
    },
    http_rpc::{RpcQuery, extract_api_key, extract_payment_header, is_fleet_authorized},
    state::{AppState, CachedRpcBody},
};
use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::future::join_all;
use holo_common::{
    evm::{
        classify_evm_method, evm_admission_floor_credits, evm_cache_ttl_ms,
        is_cacheable_evm_response, known_evm_chain_id, normalize_evm_chain_slug,
        supports_evm_archive_fallback,
    },
    rpc::{
        JsonRpcPayload, JsonRpcRequest, MAX_JSONRPC_BATCH, ZERO_SDK_CLAIM_URL,
        dynamic_execution_credits, format_zero_sdk_unlock_message, jsonrpc_error,
        payment_required_jsonrpc_body,
    },
    x402::{
        HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE,
        HEADER_SIGN_IN_WITH_X, PaymentPayload, PaymentResponse, decode_header_json,
        encode_header_json,
    },
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tracing::warn;

#[derive(Debug, Clone)]
struct EvmRoutedResult {
    body: Bytes,
    plane_label: &'static str,
    cache_hit: bool,
}

/// Multi-chain EVM JSON-RPC 2.0 entrypoint (`POST /evm/{chain}`) with identical x402 v2 auth,
/// `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` headers, short-TTL `moka` cache,
/// and dynamic `exec_us + resp_bytes` per-call credit metering.
pub async fn handle_evm_rpc_post(
    State(state): State<Arc<AppState>>,
    Path(chain_raw): Path<String>,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let chain = normalize_evm_chain_slug(&chain_raw);
    if !state.supports_evm_chain(&chain) {
        let supported = state.supported_evm_chains();
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": {
                    "code": -32601,
                    "message": format!("Unknown EVM chain '{chain}'"),
                    "data": { "supportedChains": supported }
                }
            })),
        )
            .into_response();
    }

    state
        .metrics
        .total_http_requests
        .fetch_add(1, Ordering::Relaxed);
    state
        .metrics
        .total_evm_requests
        .fetch_add(1, Ordering::Relaxed);

    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return build_evm_402_response(
            &state,
            &chain,
            Value::Null,
            1,
            0,
            "evm_rpc",
            Some("PAYMENT-SIGNATURE header or Zero-SDK /x402/claim session required".into()),
        );
    }

    let payload = match JsonRpcPayload::parse(&body) {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(jsonrpc_error(Value::Null, -32700, format!("Parse error: {e}"))),
            )
                .into_response();
        }
    };

    if payload.requests().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(jsonrpc_error(Value::Null, -32600, "Empty JSON-RPC batch")),
        )
            .into_response();
    }
    if payload.requests().len() > MAX_JSONRPC_BATCH {
        return (
            StatusCode::BAD_REQUEST,
            Json(jsonrpc_error(
                Value::Null,
                -32600,
                format!("JSON-RPC batch exceeds limit of {MAX_JSONRPC_BATCH}"),
            )),
        )
            .into_response();
    }

    // OpenRPC 1.4.1 discovery (`method: "rpc.discover"`) is always FREE (HTTP 200)
    if payload.requests().len() == 1 && payload.requests()[0].method == "rpc.discover" {
        let req_id = payload.requests()[0].id.clone();
        let doc = crate::facilitator::build_openrpc_discover_doc(&state.cfg.public_url, Some(&chain));
        return (
            StatusCode::OK,
            Json(json!({ "jsonrpc": "2.0", "id": req_id, "result": doc })),
        )
            .into_response();
    }

    let admission_floor = evm_admission_floor_credits(&payload);
    let methods_summary = payload.summary_methods();

    // Fast path: internal fleet token bypasses x402 billing while serving local-E8-first sharded EVM RPC
    if is_fleet_authorized(&state, &headers, &query) {
        let fallback_upstream = state.pick_evm_upstream(&chain, None);
        let t0 = Instant::now();
        let routed =
            dispatch_evm_payload(&state, &chain, fallback_upstream.as_deref(), &payload).await;
        let elapsed_us = t0.elapsed().as_micros() as u64;
        let resp_bytes = routed.body.len();
        let mut resp = Response::new(axum::body::Body::from(routed.body));
        *resp.status_mut() = StatusCode::OK;
        let hdrs = resp.headers_mut();
        hdrs.insert("content-type", HeaderValue::from_static("application/json"));
        hdrs.insert("x-holosol-caller", HeaderValue::from_static("stacc-fleet"));
        if let Ok(v) = HeaderValue::from_str(&chain) {
            hdrs.insert("x-holosol-chain", v);
        }
        hdrs.insert(
            "x-holosol-plane",
            HeaderValue::from_static(routed.plane_label),
        );
        if let Ok(v) = HeaderValue::from_str(&elapsed_us.to_string()) {
            hdrs.insert("x-holosol-exec-us", v);
        }
        if let Ok(v) = HeaderValue::from_str(&resp_bytes.to_string()) {
            hdrs.insert("x-holosol-resp-bytes", v);
        }
        return resp;
    }

    // Step 1: Identify caller via API key, Bearer token, or `SIGN-IN-WITH-X`
    let mut active_key = extract_api_key(&headers, &query);
    if active_key.is_none()
        && let Some(siwx_hdr) = headers
            .get(HEADER_SIGN_IN_WITH_X)
            .and_then(|v| v.to_str().ok())
        && let Ok(resolved) = resolve_siwx_header(&state, siwx_hdr)
    {
        active_key = Some(resolved);
    }

    // Fallback to dApp's `?app=<name>` kickback pool if funded
    let app_bucket = query.app_bucket_key();
    if active_key.is_none()
        && let Some(ref app_k) = app_bucket
        && let Some(app_wallet_key) = state.wallet_to_key.get(app_k).map(|v| v.value().clone())
        && state
            .tenants
            .get(&app_wallet_key)
            .map(|t| t.credits >= admission_floor)
            .unwrap_or(false)
    {
        active_key = Some(app_wallet_key);
    }

    // Step 2: Check whether caller attached `PAYMENT-SIGNATURE` (voucher / exact Solana / exact NOFLOWERS)
    let mut settlement_resp: Option<PaymentResponse> = None;
    let mut paid_via_x402 = false;

    if let Some(sig_res) = extract_payment_header(&headers) {
        let sig_hdr = match sig_res {
            Ok(s) => s,
            Err(e) => {
                return build_evm_402_response(
                    &state,
                    &chain,
                    payload.first_id(),
                    admission_floor,
                    0,
                    &methods_summary,
                    Some(format!("invalid PAYMENT-SIGNATURE: {e}")),
                );
            }
        };
        let pay_payload: PaymentPayload = match decode_header_json(sig_hdr) {
            Ok(p) => p,
            Err(e) => {
                return build_evm_402_response(
                    &state,
                    &chain,
                    payload.first_id(),
                    admission_floor,
                    0,
                    &methods_summary,
                    Some(format!("invalid PAYMENT-SIGNATURE: {e}")),
                );
            }
        };

        match verify_and_settle(&state, &pay_payload, admission_floor, None).await {
            Ok(outcome) => {
                active_key = Some(outcome.api_key.clone());
                settlement_resp = Some(outcome_to_payment_response(&outcome));
                paid_via_x402 = true;
            }
            Err(err_msg) => {
                return build_evm_402_response(
                    &state,
                    &chain,
                    payload.first_id(),
                    admission_floor,
                    0,
                    &methods_summary,
                    Some(err_msg),
                );
            }
        }
    }

    // Step 3: Reserve admission floor from prepaid session balance when not settled inline via x402
    let pre_reserved = admission_floor;
    if !paid_via_x402 {
        let Some(ref k) = active_key else {
            return build_evm_402_response(
                &state,
                &chain,
                payload.first_id(),
                admission_floor,
                0,
                &methods_summary,
                Some("Payment Required (x402 v2): PAYMENT-SIGNATURE header or Zero-SDK /x402/claim session required".into()),
            );
        };
        match state.try_debit(k, admission_floor) {
            Ok(_) => {}
            Err(remaining) => {
                return build_evm_402_response(
                    &state,
                    &chain,
                    payload.first_id(),
                    admission_floor,
                    remaining,
                    &methods_summary,
                    Some(format!(
                        "insufficient credits ({remaining} < {admission_floor} admission floor)"
                    )),
                );
            }
        }
    }

    let upstream_url = state.pick_evm_upstream(&chain, active_key.as_deref());
    if upstream_url.is_none()
        && !(state.cfg.evm_archive_url.is_some() && state.evm_local_chains.contains(&chain))
    {
        return (
            StatusCode::NOT_FOUND,
            Json(jsonrpc_error(
                payload.first_id(),
                -32601,
                format!("No local archive or upstream configured for EVM chain '{chain}'"),
            )),
        )
            .into_response();
    }

    // Step 4: Execute EVM RPC call(s) with local `holo-evm-archive` FIRST + short-TTL/finalized `moka` cache
    let t0 = Instant::now();
    let routed = dispatch_evm_payload(&state, &chain, upstream_url.as_deref(), &payload).await;
    let elapsed_us = t0.elapsed().as_micros() as u64;
    let resp_bytes = routed.body.len();

    let actual_cost =
        dynamic_execution_credits(admission_floor, elapsed_us, resp_bytes, routed.cache_hit);

    // Step 5: Reconcile actual execution cost vs pre-reserved admission floor
    let mut credits_remaining = 0u64;
    if let Some(ref k) = active_key {
        credits_remaining = state.reconcile_execution_cost(k, pre_reserved, actual_cost);
    }

    let pay_resp = if let Some(mut sr) = settlement_resp {
        sr.credits_charged = Some(actual_cost);
        sr.credits_remaining = Some(credits_remaining);
        sr
    } else {
        let network = known_evm_chain_id(&chain)
            .map(|id| format!("eip155:{id}"))
            .unwrap_or_else(|| state.cfg.solana_network.clone());
        PaymentResponse {
            success: true,
            transaction: "session-debit".into(),
            network,
            payer: active_key
                .as_deref()
                .and_then(|k| state.tenants.get(k).and_then(|t| t.owner_wallet.clone())),
            credits_charged: Some(actual_cost),
            credits_remaining: Some(credits_remaining),
            session_token: active_key.clone(),
            error_reason: None,
        }
    };

    let mut resp = Response::new(axum::body::Body::from(routed.body));
    *resp.status_mut() = StatusCode::OK;
    let hdrs = resp.headers_mut();
    hdrs.insert("content-type", HeaderValue::from_static("application/json"));
    if let Ok(v) = HeaderValue::from_str(&chain) {
        hdrs.insert("x-holosol-chain", v);
    }
    hdrs.insert(
        "x-holosol-plane",
        HeaderValue::from_static(routed.plane_label),
    );
    if let Ok(v) = HeaderValue::from_str(&elapsed_us.to_string()) {
        hdrs.insert("x-holosol-exec-us", v);
    }
    if let Ok(v) = HeaderValue::from_str(&resp_bytes.to_string()) {
        hdrs.insert("x-holosol-resp-bytes", v);
    }
    if let Ok(v) = HeaderValue::from_str(&actual_cost.to_string()) {
        hdrs.insert("x-holosol-actual-credits", v);
    }
    if let Ok(enc) = encode_header_json(&pay_resp)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        hdrs.insert(HEADER_PAYMENT_RESPONSE, hv);
    }
    resp
}

/// `GET /evm/{chain}/health` — probes local `holo-evm-archive` FIRST for owned shard chains,
/// falling back to the configured EVM upstream via `eth_blockNumber`.
pub async fn handle_evm_health(
    State(state): State<Arc<AppState>>,
    Path(chain_raw): Path<String>,
) -> Response {
    let chain = normalize_evm_chain_slug(&chain_raw);
    if !state.supports_evm_chain(&chain) {
        let supported = state.supported_evm_chains();
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "status": "unknown_chain",
                "chain": chain,
                "supportedChains": supported,
            })),
        )
            .into_response();
    }

    // Prefer local sovereign `holo-evm-archive` health for chains owned by this shard!
    if state.evm_local_chains.contains(&chain)
        && let Some(ref archive_base) = state.cfg.evm_archive_url
    {
        let health_url = format!("{}/evm/{chain}/health", archive_base.trim_end_matches('/'));
        let t0 = Instant::now();
        if let Ok(r) = state
            .http
            .get(&health_url)
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            let is_ok = r.status().is_success();
            if let Ok(mut v) = r.json::<Value>().await {
                let rtt_ms = t0.elapsed().as_millis() as u64;
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("rttMs".into(), json!(rtt_ms));
                }
                let status = if is_ok {
                    StatusCode::OK
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                };
                return (status, Json(v)).into_response();
            }
        }
    }

    let Some(upstream_url) = state.evm_upstreams.get(&chain) else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "status": "degraded",
                "chain": chain,
                "chainId": known_evm_chain_id(&chain),
                "error": "local holo-evm-archive unavailable and no fallback upstream",
            })),
        )
            .into_response();
    };

    let probe_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_blockNumber",
        "params": []
    });
    let t0 = Instant::now();
    let mut req_builder = state
        .http
        .post(upstream_url)
        .timeout(Duration::from_secs(5))
        .json(&probe_body);
    if upstream_url.contains(".holosol.xyz")
        && let Some(ref tok) = state.cfg.fleet_token
    {
        req_builder = req_builder.header("x-holosol-fleet-token", tok.trim());
    }
    let res = req_builder.send().await;
    let rtt_ms = t0.elapsed().as_millis() as u64;
    let chain_id = known_evm_chain_id(&chain);

    match res {
        Ok(r) if r.status().is_success() => match r.json::<Value>().await {
            Ok(v) => {
                if let Some(hex_str) = v.get("result").and_then(|x| x.as_str()) {
                    let block_number =
                        u64::from_str_radix(hex_str.trim_start_matches("0x"), 16).ok();
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "status": "ok",
                            "chain": chain,
                            "chainId": chain_id,
                            "blockNumberHex": hex_str,
                            "blockNumber": block_number,
                            "rttMs": rtt_ms,
                        })),
                    )
                        .into_response();
                }
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({
                        "status": "degraded",
                        "chain": chain,
                        "chainId": chain_id,
                        "rttMs": rtt_ms,
                        "error": "upstream missing eth_blockNumber result",
                    })),
                )
                    .into_response()
            }
            Err(e) => {
                warn!(chain = %chain, error = %e, "invalid JSON from EVM health upstream");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({
                        "status": "degraded",
                        "chain": chain,
                        "chainId": chain_id,
                        "rttMs": rtt_ms,
                        "error": "invalid JSON from upstream",
                    })),
                )
                    .into_response()
            }
        },
        Ok(r) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "status": "degraded",
                "chain": chain,
                "chainId": chain_id,
                "rttMs": rtt_ms,
                "error": format!("upstream HTTP {}", r.status().as_u16()),
            })),
        )
            .into_response(),
        Err(e) => {
            warn!(chain = %chain, error = %e, "EVM health upstream unreachable");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({
                    "status": "degraded",
                    "chain": chain,
                    "chainId": chain_id,
                    "rttMs": rtt_ms,
                    "error": "upstream unreachable",
                })),
            )
                .into_response()
        }
    }
}

fn build_evm_402_response(
    state: &AppState,
    chain: &str,
    rpc_id: Value,
    credits_required: u64,
    credits_remaining: u64,
    methods_summary: &str,
    error_msg: Option<String>,
) -> Response {
    state
        .metrics
        .total_402_challenges
        .fetch_add(1, Ordering::Relaxed);
    let unlock_msg = format_zero_sdk_unlock_message(
        error_msg.as_deref(),
        chain,
        &state.cfg.pay_to_sol,
        &state.cfg.pay_to_evm,
    );
    let pr = build_rpc_payment_required(
        state,
        &format!("/evm/{chain}"),
        format!("EVM ({chain}) JSON-RPC ({methods_summary}, min {credits_required} cr; dynamically metered)"),
        credits_required,
        Some(unlock_msg),
    );
    let body = crate::wares::inject_wares_into_json(
        payment_required_jsonrpc_body(rpc_id, credits_required, credits_remaining, &pr),
        state,
        &format!("evm:{chain}"),
    );
    let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(body)).into_response();
    resp.headers_mut().insert(
        "x-holosol-claim",
        HeaderValue::from_static(ZERO_SDK_CLAIM_URL),
    );
    resp.headers_mut().insert(
        "x-holosol-trial-url",
        HeaderValue::from_static("https://holosol.xyz/api/trial-key"),
    );
    resp.headers_mut().insert(
        "x-holosol-trial-header",
        HeaderValue::from_static("X-Holosol-Trial: 1"),
    );
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
    resp.headers_mut().insert(
        axum::http::header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(crate::facilitator::X402_EXPOSE_HEADERS),
    );
    resp
}

async fn dispatch_evm_payload(
    state: &Arc<AppState>,
    chain: &str,
    upstream_url: Option<&str>,
    payload: &JsonRpcPayload,
) -> EvmRoutedResult {
    match payload {
        JsonRpcPayload::Single(req) => dispatch_evm_single(state, chain, upstream_url, req).await,
        JsonRpcPayload::Batch(reqs) => {
            let futs = reqs
                .iter()
                .map(|r| dispatch_evm_single(state, chain, upstream_url, r));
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
            EvmRoutedResult {
                body,
                plane_label: if all_cached { "evm-cache" } else { "evm-batch" },
                cache_hit: all_cached,
            }
        }
    }
}

async fn dispatch_evm_single(
    state: &Arc<AppState>,
    chain: &str,
    upstream_url: Option<&str>,
    req: &JsonRpcRequest,
) -> EvmRoutedResult {
    // 1. Short-TTL & finalized response cache keyed by `evm:{chain}:{method}:{params}`
    if let Some(ttl_ms) = evm_cache_ttl_ms(req) {
        let cache_key = format!("evm:{chain}:{}:{}", req.method, req.params);
        if let Some(hit) = state.evm_response_cache.get(&cache_key).await
            && Instant::now() < hit.expires_at
        {
            state.metrics.total_cache_hits.fetch_add(1, Ordering::Relaxed);
            state
                .metrics
                .total_evm_cache_hits
                .fetch_add(1, Ordering::Relaxed);
            state
                .metrics
                .total_evm_local_hits
                .fetch_add(1, Ordering::Relaxed);
            if let Ok(mut v) = serde_json::from_slice::<Value>(&hit.body) {
                v["id"] = req.id.clone();
                if let Ok(patched) = serde_json::to_vec(&v) {
                    return EvmRoutedResult {
                        body: Bytes::from(patched),
                        plane_label: "evm-cache",
                        cache_hit: true,
                    };
                }
            }
        }

        let res = execute_evm_routed(state, chain, upstream_url, req).await;
        if is_cacheable_evm_response(&req.method, &res.body) {
            state
                .evm_response_cache
                .insert(
                    cache_key,
                    CachedRpcBody {
                        body: res.body.clone(),
                        expires_at: Instant::now() + Duration::from_millis(ttl_ms),
                        stale_until: Instant::now() + Duration::from_millis(ttl_ms),
                    },
                )
                .await;
        }
        return res;
    }

    // 2. Uncacheable methods (`eth_sendRawTransaction`, `eth_getLogs`, `debug_trace*`, mutable reads): local-archive-first or forward
    execute_evm_routed(state, chain, upstream_url, req).await
}

async fn execute_evm_routed(
    state: &Arc<AppState>,
    chain: &str,
    upstream_url: Option<&str>,
    req: &JsonRpcRequest,
) -> EvmRoutedResult {
    // Primary sovereign path: local `holo-evm-archive` on this shard (zero upstream RPC calls on hot path!)
    if state.evm_local_chains.contains(chain)
        && let Some(ref archive_base) = state.cfg.evm_archive_url
    {
        let local_url = format!("{}/evm/{chain}", archive_base.trim_end_matches('/'));
        if let Some((body, is_local_e8)) = post_local_archive_rpc(state, &local_url, req).await
            && !is_transport_error_body(&body)
        {
            if is_local_e8 {
                state
                    .metrics
                    .total_evm_local_hits
                    .fetch_add(1, Ordering::Relaxed);
            }
            return EvmRoutedResult {
                body,
                plane_label: if is_local_e8 {
                    "evm-e8-local"
                } else {
                    "evm-e8-hedged"
                },
                cache_hit: false,
            };
        }
    }

    let Some(url) = upstream_url else {
        return EvmRoutedResult {
            body: Bytes::from(
                serde_json::to_vec(&jsonrpc_error(
                    req.id.clone(),
                    -32603,
                    format!("local holo-evm-archive unavailable for '{chain}'"),
                ))
                .unwrap(),
            ),
            plane_label: classify_evm_method(&req.method).label(),
            cache_hit: false,
        };
    };

    let plane = classify_evm_method(&req.method);
    let primary_body = post_evm_json_rpc(state, url, req).await;

    // Optional archival fallback to Holosol E8 EVM archive (`holo-evm-archive`) when configured
    if let Some(ref archive_url) = state.cfg.evm_archive_url
        && !state.evm_local_chains.contains(chain)
        && supports_evm_archive_fallback(&req.method)
        && should_fallback_evm_archive(&primary_body)
    {
        let arch_body = post_evm_json_rpc(state, archive_url, req).await;
        if !should_fallback_evm_archive(&arch_body) {
            return EvmRoutedResult {
                body: arch_body,
                plane_label: "evm-e8-archive",
                cache_hit: false,
            };
        }
    }

    EvmRoutedResult {
        body: primary_body,
        plane_label: plane.label(),
        cache_hit: false,
    }
}

fn is_transport_error_body(body: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<Value>(body) else {
        return true;
    };
    v.get("error")
        .and_then(|e| e.get("code"))
        .and_then(|c| c.as_i64())
        == Some(-32603)
}

async fn post_local_archive_rpc(
    state: &Arc<AppState>,
    url: &str,
    req: &JsonRpcRequest,
) -> Option<(Bytes, bool)> {
    let resp = state
        .http
        .post(url)
        .timeout(Duration::from_secs(6))
        .json(req)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let is_local_e8 = resp
        .headers()
        .get("x-holo-archive-source")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == "local-e8")
        .unwrap_or(false);
    let body = resp.bytes().await.ok()?;
    if body.is_empty() {
        return None;
    }
    Some((body, is_local_e8))
}

fn should_fallback_evm_archive(body: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<Value>(body) else {
        return true;
    };
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        return matches!(code, -32000 | -32001 | -32601 | -32603)
            || msg.contains("missing trie node")
            || msg.contains("pruned")
            || msg.contains("historical state");
    }
    v.get("result").map(|r| r.is_null()).unwrap_or(false)
}

async fn post_evm_json_rpc(state: &Arc<AppState>, url: &str, req: &JsonRpcRequest) -> Bytes {
    let mut rb = state.http.post(url).json(req);
    if url.contains(".holosol.xyz")
        && let Some(ref tok) = state.cfg.fleet_token
    {
        rb = rb.header("x-holosol-fleet-token", tok.trim());
    }
    match rb.send().await {
        Ok(resp) => match resp.bytes().await {
            Ok(b) if !b.is_empty() => b,
            Ok(_) => Bytes::from(
                serde_json::to_vec(&jsonrpc_error(
                    req.id.clone(),
                    -32603,
                    "empty EVM upstream body",
                ))
                .unwrap(),
            ),
            Err(e) => {
                warn!(url = %url, error = %e, "EVM upstream body read failed");
                Bytes::from(
                    serde_json::to_vec(&jsonrpc_error(
                        req.id.clone(),
                        -32603,
                        "EVM upstream read error",
                    ))
                    .unwrap(),
                )
            }
        },
        Err(e) => {
            warn!(url = %url, error = %e, "EVM upstream connect failed");
            Bytes::from(
                serde_json::to_vec(&jsonrpc_error(
                    req.id.clone(),
                    -32603,
                    "EVM upstream unreachable",
                ))
                .unwrap(),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{
        Router,
        routing::{get, post},
    };
    use clap::Parser;
    use ed25519_dalek::SigningKey;
    use holo_common::x402::{BatchVoucher, PaymentRequired, X402_VERSION};
    use http::Request;
    use std::sync::atomic::AtomicU64;
    use tower::ServiceExt;

    struct MockEvmUpstream {
        url: String,
        hits: Arc<AtomicU64>,
        _handle: tokio::task::JoinHandle<()>,
    }

    async fn spawn_mock_evm_upstream(chain_id_hex: &'static str) -> MockEvmUpstream {
        let hits = Arc::new(AtomicU64::new(0));
        let hits_clone = hits.clone();

        let app = Router::new().route(
            "/",
            post(move |Json(req): Json<JsonRpcRequest>| {
                let hits = hits_clone.clone();
                async move {
                    let n = hits.fetch_add(1, Ordering::SeqCst) + 1;
                    let result = match req.method.as_str() {
                        "eth_chainId" => json!(chain_id_hex),
                        "eth_blockNumber" => json!(format!("0x{:x}", 1000 + n)),
                        "eth_gasPrice" => json!("0x3b9aca00"),
                        "eth_getBlockByNumber" => {
                            let tag = req
                                .params
                                .as_array()
                                .and_then(|a| a.first())
                                .and_then(|v| v.as_str())
                                .unwrap_or("latest");
                            json!({
                                "number": format!("0x{:x}", 500 + n),
                                "hash": format!("0x{:064x}", n),
                                "tagEcho": tag
                            })
                        }
                        "eth_getTransactionReceipt" => {
                            let tx = req
                                .params
                                .as_array()
                                .and_then(|a| a.first())
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if tx == "0xpending" {
                                Value::Null
                            } else {
                                json!({
                                    "transactionHash": tx,
                                    "blockHash": "0x1111111111111111111111111111111111111111111111111111111111111111",
                                    "blockNumber": "0x2a",
                                    "status": "0x1"
                                })
                            }
                        }
                        "eth_sendRawTransaction" => {
                            json!(format!("0x{:064x}", 9000 + n))
                        }
                        "eth_getLogs" => {
                            // ~140 KiB response to verify dynamic egress-byte metering (+1 credit per 128 KiB)
                            let big_data = format!("0x{}", "ab".repeat(72_000));
                            json!([{ "data": big_data }])
                        }
                        "debug_traceTransaction" => json!({ "gas": 21000, "failed": false }),
                        _ => json!(null),
                    };
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": req.id,
                        "result": result
                    }))
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        MockEvmUpstream {
            url: format!("http://{addr}"),
            hits,
            _handle: handle,
        }
    }

    fn build_test_app(upstreams: &str) -> (Router, Arc<AppState>) {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.evm_upstreams = upstreams.to_string();
        cfg.dev_offline_settle = true;
        cfg.state_path = format!(
            "/tmp/holo-gw-evm-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);
        let app = Router::new()
            .route("/evm/{chain}", post(handle_evm_rpc_post))
            .route("/evm/{chain}/health", get(handle_evm_health))
            .with_state(state.clone());
        (app, state)
    }

    #[tokio::test]
    async fn unpaid_evm_request_returns_402_with_payment_required_and_agent_guide() {
        let mock = spawn_mock_evm_upstream("0x1863d").await;
        let (app, state) = build_test_app(&format!("elysium={}", mock.url));

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/elysium")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":7,"method":"eth_blockNumber","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(resp.status(), StatusCode::PAYMENT_REQUIRED);
        let pr_hdr = resp
            .headers()
            .get(HEADER_PAYMENT_REQUIRED)
            .expect("PAYMENT-REQUIRED header present")
            .to_str()
            .unwrap();
        let decoded_pr: PaymentRequired = decode_header_json(pr_hdr).unwrap();
        assert_eq!(decoded_pr.x402_version, X402_VERSION);
        assert!(decoded_pr.resource.url.ends_with("/evm/elysium"));
        assert_eq!(decoded_pr.accepts.len(), 3);
        assert_eq!(decoded_pr.accepts[0].scheme, "exact");
        assert_eq!(decoded_pr.accepts[1].scheme, "exact");
        assert_eq!(decoded_pr.accepts[2].scheme, "exact");
        assert!(
            decoded_pr
                .extensions
                .as_ref()
                .and_then(|e| e.get("agentGuide"))
                .and_then(|g| g.get("evmRpc"))
                .is_some()
        );

        let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body_json: Value = serde_json::from_slice(&body_bytes).unwrap();
        assert_eq!(body_json["id"], 7);
        assert_eq!(body_json["error"]["code"], -32042);
        let err_msg = body_json["error"]["message"].as_str().unwrap_or("");
        assert!(err_msg.contains("https://holosol.xyz/x402/claim"), "missing claim URL: {err_msg}");
        assert!(err_msg.contains("curl -sX POST https://holosol.xyz/x402/claim"), "missing 1-liner: {err_msg}");
        assert!(err_msg.contains("\"chain\":\"elysium\""), "missing chain in 1-liner: {err_msg}");
        assert_eq!(body_json["error"]["data"]["zeroSdkClaimEndpoint"], "https://holosol.xyz/x402/claim");
        assert_eq!(body_json["x402Version"], X402_VERSION);
        assert_eq!(body_json["accepts"], serde_json::to_value(&decoded_pr.accepts).unwrap());
        assert!(body_json["error"]["data"]["paymentRequired"]["extensions"]["agentGuide"].is_object());
        assert_eq!(mock.hits.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn evm_short_ttl_cache_and_cross_chain_isolation_work() {
        let base_mock = spawn_mock_evm_upstream("0x2105").await;
        let elysium_mock = spawn_mock_evm_upstream("0x1863d").await;
        let (app, state) = build_test_app(&format!(
            "base={},elysium={}",
            base_mock.url, elysium_mock.url
        ));
        let (api_key, _) = state.credit_wallet("wallet_evm_cache", 100);

        // 1st eth_blockNumber on base hits upstream
        let r1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/base")
                    .header("authorization", format!("Bearer {api_key}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(r1.headers().get("x-holosol-chain").unwrap(), "base");
        assert_eq!(r1.headers().get("x-holosol-plane").unwrap(), "evm-read");
        assert!(r1.headers().contains_key(HEADER_PAYMENT_RESPONSE));
        assert_eq!(base_mock.hits.load(Ordering::SeqCst), 1);

        // 2nd eth_blockNumber with different id=42 hits moka cache & patches id!
        let r2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/base")
                    .header("authorization", format!("Bearer {api_key}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":42,"method":"eth_blockNumber","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r2.status(), StatusCode::OK);
        assert_eq!(r2.headers().get("x-holosol-plane").unwrap(), "evm-cache");
        assert_eq!(r2.headers().get("x-holosol-actual-credits").unwrap(), "1");
        assert_eq!(base_mock.hits.load(Ordering::SeqCst), 1);
        let r2_body: Value =
            serde_json::from_slice(&axum::body::to_bytes(r2.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(r2_body["id"], 42);

        // Cross-chain isolation: eth_chainId on base vs elysium never collide
        let c1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/base")
                    .header("authorization", format!("Bearer {api_key}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":10,"method":"eth_chainId","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let c1_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(c1.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(c1_json["result"], "0x2105");

        let c2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/elysium")
                    .header("authorization", format!("Bearer {api_key}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":11,"method":"eth_chainId","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let c2_json: Value =
            serde_json::from_slice(&axum::body::to_bytes(c2.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(c2_json["result"], "0x1863d");

        // Finalized eth_getBlockByNumber caches; "latest" does NOT cache
        let _ = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/base")
                    .header("authorization", format!("Bearer {api_key}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["finalized",false]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let hits_after_first_fin = base_mock.hits.load(Ordering::SeqCst);
        let fin2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/base")
                    .header("authorization", format!("Bearer {api_key}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":2,"method":"eth_getBlockByNumber","params":["finalized",false]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fin2.headers().get("x-holosol-plane").unwrap(), "evm-cache");
        assert_eq!(base_mock.hits.load(Ordering::SeqCst), hits_after_first_fin);

        // "latest" bypasses cache every time
        for _ in 0..2 {
            let latest = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/evm/base")
                        .header("authorization", format!("Bearer {api_key}"))
                        .body(axum::body::Body::from(
                            r#"{"jsonrpc":"2.0","id":3,"method":"eth_getBlockByNumber","params":["latest",false]}"#,
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(latest.headers().get("x-holosol-plane").unwrap(), "evm-archive");
        }
        assert_eq!(
            base_mock.hits.load(Ordering::SeqCst),
            hits_after_first_fin + 2
        );

        // Pending receipt (result: null) is NOT cached; confirmed receipt IS cached
        let hits_before_rcpt = base_mock.hits.load(Ordering::SeqCst);
        for _ in 0..2 {
            let _ = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/evm/base")
                        .header("authorization", format!("Bearer {api_key}"))
                        .body(axum::body::Body::from(
                            r#"{"jsonrpc":"2.0","id":4,"method":"eth_getTransactionReceipt","params":["0xpending"]}"#,
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
        }
        assert_eq!(base_mock.hits.load(Ordering::SeqCst), hits_before_rcpt + 2);

        let hits_before_conf = base_mock.hits.load(Ordering::SeqCst);
        for i in 0..2 {
            let r = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/evm/base")
                        .header("authorization", format!("Bearer {api_key}"))
                        .body(axum::body::Body::from(
                            r#"{"jsonrpc":"2.0","id":5,"method":"eth_getTransactionReceipt","params":["0xconfirmed"]}"#,
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            if i == 1 {
                assert_eq!(r.headers().get("x-holosol-plane").unwrap(), "evm-cache");
            }
        }
        assert_eq!(base_mock.hits.load(Ordering::SeqCst), hits_before_conf + 1);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn evm_sendrawtx_direct_forward_admission_floors_and_dynamic_metering() {
        let mock = spawn_mock_evm_upstream("0x1").await;
        let (app, state) = build_test_app(&format!("ethereum={}", mock.url));

        // Low-balance key (2 credits): cannot pass eth_getLogs (floor 3), eth_sendRawTransaction (floor 5), or debug_traceTransaction (floor 10)
        let (low_key, _) = state.credit_wallet("wallet_low", 2);
        for method_body in [
            r#"{"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{}]}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"eth_sendRawTransaction","params":["0xdeadbeef"]}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"debug_traceTransaction","params":["0xabc"]}"#,
        ] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/evm/ethereum")
                        .header("authorization", format!("Bearer {low_key}"))
                        .body(axum::body::Body::from(method_body))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::PAYMENT_REQUIRED);
        }
        assert_eq!(mock.hits.load(Ordering::SeqCst), 0);

        // Funded key: eth_sendRawTransaction always forwards directly (never cached) and charges >= 5
        let (rich_key, _) = state.credit_wallet("wallet_rich", 100);
        for _ in 0..2 {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/evm/ethereum")
                        .header("authorization", format!("Bearer {rich_key}"))
                        .body(axum::body::Body::from(
                            r#"{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["0xdeadbeef"]}"#,
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers().get("x-holosol-plane").unwrap(), "evm-sendtx");
            let charged: u64 = resp
                .headers()
                .get("x-holosol-actual-credits")
                .unwrap()
                .to_str()
                .unwrap()
                .parse()
                .unwrap();
            assert!(charged >= 5);
        }
        assert_eq!(mock.hits.load(Ordering::SeqCst), 2);

        // Large eth_getLogs (> 128 KiB response): floor 3 + >= 1 egress credit = >= 4 credits!
        let logs_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/ethereum")
                    .header("authorization", format!("Bearer {rich_key}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":4,"method":"eth_getLogs","params":[{}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(logs_resp.status(), StatusCode::OK);
        assert_eq!(logs_resp.headers().get("x-holosol-plane").unwrap(), "evm-logs");
        let logs_charged: u64 = logs_resp
            .headers()
            .get("x-holosol-actual-credits")
            .unwrap()
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(
            logs_charged >= 4,
            "expected floor(3) + >=1 egress credit for >128KiB eth_getLogs, got {logs_charged}"
        );

        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn evm_x402_v2_voucher_settlement_and_health_endpoint_work() {
        let mock = spawn_mock_evm_upstream("0x1863d").await;
        let (app, state) = build_test_app(&format!("elysium={}", mock.url));

        // 1. Health endpoint for configured chain & unknown chain
        let h_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/evm/elysium/health")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(h_ok.status(), StatusCode::OK);
        let h_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(h_ok.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(h_json["status"], "ok");
        assert_eq!(h_json["chain"], "elysium");
        assert_eq!(h_json["chainId"], 99901);
        assert!(h_json["blockNumber"].as_u64().unwrap() >= 1001);

        let h_404 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/evm/unknownchain/health")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(h_404.status(), StatusCode::NOT_FOUND);

        // 2. Pay inline via x402 v2 PAYMENT-SIGNATURE batch-settlement voucher on POST /evm/elysium
        let sk = SigningKey::from_bytes(&[11u8; 32]);
        let payer = bs58::encode(sk.verifying_key().as_bytes()).into_string();
        let channel = bs58::encode([3u8; 32]).into_string();
        let mut voucher = BatchVoucher {
            channel_pda: channel,
            payer,
            payee: state.cfg.pay_to_usdc.clone(),
            asset: state.cfg.usdc_mint.clone(),
            seq: 1,
            cumulative_amount: 50, // 10 credits @ 5 micro-USDC/credit
            expiry_unix: chrono::Utc::now().timestamp() + 3600,
            signature: String::new(),
        };
        voucher.sign(&sk).unwrap();

        let voucher_req = holo_common::x402::PaymentRequirements {
            scheme: "batch-settlement".into(),
            network: state.cfg.solana_network.clone(),
            amount: "5".into(),
            asset: state.cfg.usdc_mint.clone(),
            pay_to: state.cfg.pay_to_usdc.clone(),
            max_timeout_seconds: 30,
            extra: None,
        };
        let pay_payload = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: voucher_req,
            payload: serde_json::to_value(&voucher).unwrap(),
            extensions: None,
        };
        let sig_hdr = encode_header_json(&pay_payload).unwrap();

        let paid_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/elysium")
                    .header(HEADER_PAYMENT_SIGNATURE, sig_hdr)
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":9,"method":"eth_chainId","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(paid_resp.status(), StatusCode::OK);
        let pr_out_hdr = paid_resp
            .headers()
            .get(HEADER_PAYMENT_RESPONSE)
            .expect("PAYMENT-RESPONSE header")
            .to_str()
            .unwrap();
        let pr_out: PaymentResponse = decode_header_json(pr_out_hdr).unwrap();
        assert!(pr_out.success);
        assert_eq!(pr_out.credits_charged, Some(1));
        assert_eq!(pr_out.credits_remaining, Some(9));
        let token = pr_out.session_token.expect("minted sessionToken");

        // Follow-up call using the minted Bearer sessionToken succeeds without repaying!
        let follow_resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/elysium")
                    .header("authorization", format!("Bearer {token}"))
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":10,"method":"eth_chainId","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(follow_resp.status(), StatusCode::OK);
        assert_eq!(follow_resp.headers().get("x-holosol-plane").unwrap(), "evm-cache");

        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn evm_local_archive_first_and_fleet_bypass_work() {
        let local_hits = Arc::new(AtomicU64::new(0));
        let local_hits_c = local_hits.clone();
        let archive_app = Router::new()
            .route(
                "/evm/{chain}",
                post(move |Path(_chain): Path<String>, Json(req): Json<JsonRpcRequest>| {
                    let hits = local_hits_c.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        let res = match req.method.as_str() {
                            "eth_blockNumber" => json!("0x1963a80"),
                            "eth_chainId" => json!("0x1"),
                            _ => Value::Null,
                        };
                        let mut resp = Json(json!({
                            "jsonrpc": "2.0",
                            "id": req.id,
                            "result": res
                        }))
                        .into_response();
                        resp.headers_mut().insert(
                            "x-holo-archive-source",
                            HeaderValue::from_static("local-e8"),
                        );
                        resp
                    }
                }),
            )
            .route(
                "/evm/{chain}/health",
                get(|Path(chain): Path<String>| async move {
                    Json(json!({
                        "status": "ok",
                        "source": "holo-evm-archive",
                        "chain": chain,
                        "chainId": 1,
                        "blockNumber": 26622592,
                        "blockNumberHex": "0x1963a80"
                    }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, archive_app).await;
        });

        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.evm_upstreams = "".into();
        cfg.evm_archive_url = Some(format!("http://{addr}"));
        cfg.evm_local_chains = vec!["ethereum".into()];
        cfg.fleet_token = Some("test-fleet-tok".into());
        cfg.dev_offline_settle = true;
        cfg.state_path = format!(
            "/tmp/holo-gw-evm-local-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);
        let app = Router::new()
            .route("/evm/{chain}", post(handle_evm_rpc_post))
            .route("/evm/{chain}/health", get(handle_evm_health))
            .with_state(state.clone());

        // Fleet token bypass hits local holo-evm-archive directly with ZERO external upstream!
        let r = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/ethereum")
                    .header("x-holosol-fleet-token", "test-fleet-tok")
                    .body(axum::body::Body::from(
                        r#"{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers().get("x-holosol-caller").unwrap(), "stacc-fleet");
        assert_eq!(r.headers().get("x-holosol-plane").unwrap(), "evm-e8-local");
        assert_eq!(local_hits.load(Ordering::SeqCst), 1);

        // Local health endpoint reports holo-evm-archive source!
        let h = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/evm/ethereum/health")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(h.status(), StatusCode::OK);
        let h_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(h.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(h_json["source"], "holo-evm-archive");
        assert_eq!(h_json["blockNumber"], 26622592);

        let _ = std::fs::remove_file(&state.cfg.state_path);
    }
}
