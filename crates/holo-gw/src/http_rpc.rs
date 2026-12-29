use crate::{
    facilitator::{
        build_rpc_payment_required, outcome_to_payment_response, resolve_siwx_header,
        verify_and_settle,
    },
    router::dispatch_rpc_payload,
    state::AppState,
};
use axum::{
    Json,
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use holo_common::{
    rpc::{
        JsonRpcPayload, MAX_JSONRPC_BATCH, ZERO_SDK_CLAIM_URL, admission_floor_credits,
        dynamic_execution_credits, format_zero_sdk_unlock_message, jsonrpc_error,
        payment_required_jsonrpc_body, pricing_menu_json,
    },
    x402::{
        HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE,
        HEADER_SIGN_IN_WITH_X, PaymentPayload, PaymentResponse, decode_header_json,
        encode_header_json,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{Arc, atomic::Ordering},
    time::Instant,
};

#[derive(Debug, Default, Deserialize)]
pub struct RpcQuery {
    #[serde(rename = "api-key")]
    pub api_key: Option<String>,
    pub key: Option<String>,
    /// Optional dApp identifier (e.g. `?app=torosol.fun`). Enables 80/20 sendTransaction tip
    /// kickbacks into `app:<name>` so anonymous dApp reads self-fund from users' swap tips!
    pub app: Option<String>,
}

impl RpcQuery {
    pub fn key(&self) -> Option<&str> {
        self.api_key.as_deref().or(self.key.as_deref())
    }

    pub fn app_bucket_key(&self) -> Option<String> {
        self.app
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("app:{s}"))
    }
}

pub fn extract_api_key(headers: &HeaderMap, query: &RpcQuery) -> Option<String> {
    if let Some(k) = query.key()
        && !k.trim().is_empty()
    {
        return Some(k.trim().to_string());
    }
    if let Some(k) = headers.get("x-api-key").and_then(|v| v.to_str().ok())
        && !k.trim().is_empty()
    {
        return Some(k.trim().to_string());
    }
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok())
        && let Some(token) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer "))
        && !token.trim().is_empty()
    {
        return Some(token.trim().to_string());
    }
    None
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Constant-time check for internal fleet token bypass (routes straight through local-Agave-first router).
pub fn is_fleet_authorized(state: &AppState, headers: &HeaderMap, query: &RpcQuery) -> bool {
    let Some(ref expected) = state.cfg.fleet_token else {
        return false;
    };
    let expected = expected.trim();
    if expected.is_empty() {
        return false;
    }
    let exp_bytes = expected.as_bytes();
    if let Some(hdr) = headers
        .get("x-holosol-fleet-token")
        .and_then(|v| v.to_str().ok())
        && ct_eq(hdr.trim().as_bytes(), exp_bytes)
    {
        return true;
    }
    if let Some(k) = extract_api_key(headers, query)
        && ct_eq(k.as_bytes(), exp_bytes)
    {
        return true;
    }
    if let Some(tok) = headers.get("x-token").and_then(|v| v.to_str().ok())
        && ct_eq(tok.trim().as_bytes(), exp_bytes)
    {
        return true;
    }
    false
}

/// Main Solana JSON-RPC 2.0 HTTP entrypoint (`POST /`) with x402 v2 + dynamic per-call cost metering.
pub async fn handle_rpc_post(
    State(state): State<Arc<AppState>>,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let request_bytes = body.len();
    state
        .metrics
        .total_http_requests
        .fetch_add(1, Ordering::Relaxed);

    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return build_402_response(
            &state,
            Value::Null,
            1,
            0,
            "rpc",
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
        let doc = crate::facilitator::build_openrpc_discover_doc(&state.cfg.public_url, None);
        return (
            StatusCode::OK,
            Json(json!({ "jsonrpc": "2.0", "id": req_id, "result": doc })),
        )
            .into_response();
    }

    let admission_floor = admission_floor_credits(&payload);
    let methods_summary = payload.summary_methods();

    // Fast path: internal fleet token bypasses x402 billing while using local-Agave-first Plane 1..4 routing
    if is_fleet_authorized(&state, &headers, &query) {
        let t0 = Instant::now();
        let routed = dispatch_rpc_payload(&state, &payload, None).await;
        let elapsed_us = t0.elapsed().as_micros() as u64;
        let bytes_out = routed.body.len();
        let credits = dynamic_execution_credits(
            admission_floor,
            elapsed_us.saturating_sub(routed.non_billable_us),
            request_bytes + bytes_out,
            routed.cache_hit,
        );
        state.app_usage.add(&headers, query.app.as_deref(), request_bytes, bytes_out, credits);
        let mut resp = Response::new(axum::body::Body::from(routed.body));
        *resp.status_mut() = StatusCode::OK;
        let hdrs = resp.headers_mut();
        hdrs.insert("content-type", HeaderValue::from_static("application/json"));
        hdrs.insert("x-holosol-caller", HeaderValue::from_static("stacc-fleet"));
        hdrs.insert(
            "x-holosol-plane",
            HeaderValue::from_static(routed.plane_label),
        );
        hdrs.insert(
            "x-holosol-leaf",
            HeaderValue::from_static(routed.leaf_origin),
        );
        if let Some(history) = routed.history {
            hdrs.insert("x-holosol-history", HeaderValue::from_static(history));
        }
        if let Ok(v) = HeaderValue::from_str(&elapsed_us.to_string()) {
            hdrs.insert("x-holosol-exec-us", v);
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

    // Step 1b: Zero-extra-popup `sendTransaction` Tip Piggyback!
    // Never credit before on-chain acceptance: hold as `pending_tip` to admit ONLY a pure
    // `sendTransaction` call, and mint credits ONLY after upstream accepts without RPC error.
    let app_bucket = query.app_bucket_key();
    let mut tip_credits_minted: u64 = 0;
    let mut tip_user_session: Option<String> = None;
    let pending_tip = if payload.requests().len() == 1
        && payload.requests()[0].method == "sendTransaction"
    {
        detect_sendtx_piggyback_tip(&state, &payload).filter(|(_, total_credits, tx_sig)| {
            !state.settled_txs.contains_key(tx_sig) && *total_credits >= admission_floor
        })
    } else {
        None
    };

    // If visitor has no personal key yet, allow fallback to dApp's `?app=<name>` kickback pool!
    if active_key.is_none()
        && let Some(ref app_k) = app_bucket
        && let Some(app_wallet_key) = state.wallet_to_key.get(app_k).map(|v| v.value().clone())
        && state.tenants.get(&app_wallet_key).map(|t| t.credits >= admission_floor).unwrap_or(false)
    {
        active_key = Some(app_wallet_key);
    }

    // Step 2: Check whether caller attached `PAYMENT-SIGNATURE` or `X-PAYMENT`
    let mut settlement_resp: Option<PaymentResponse> = None;
    let mut paid_via_x402 = false;

    if let Some(sig_res) = extract_payment_header(&headers) {
        let sig_hdr = match sig_res {
            Ok(s) => s,
            Err(e) => {
                return build_402_response(
                    &state,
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
                return build_402_response(
                    &state,
                    payload.first_id(),
                    admission_floor,
                    0,
                    &methods_summary,
                    Some(format!("invalid PAYMENT-SIGNATURE: {e}")),
                );
            }
        };

        // Settle the admission floor upfront (excess voucher/exact funds go straight into the tenant's balance)
        match verify_and_settle(&state, &pay_payload, admission_floor, None).await {
            Ok(outcome) => {
                active_key = Some(outcome.api_key.clone());
                settlement_resp = Some(outcome_to_payment_response(&outcome));
                paid_via_x402 = true;
            }
            Err(err_msg) => {
                return build_402_response(
                    &state,
                    payload.first_id(),
                    admission_floor,
                    0,
                    &methods_summary,
                    Some(err_msg),
                );
            }
        }
    }

    // Step 3: If not paid directly via `PAYMENT-SIGNATURE`, reserve admission floor from prepaid session balance
    // (or defer to `pending_tip` settlement post-broadcast when a valid piggyback tip is attached).
    let mut pre_reserved = admission_floor;
    let admitted_via_pending_tip = !paid_via_x402 && active_key.is_none() && pending_tip.is_some();
    if !paid_via_x402 && !admitted_via_pending_tip {
        let Some(ref k) = active_key else {
            return build_402_response(
                &state,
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
                return build_402_response(
                    &state,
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
    } else if admitted_via_pending_tip {
        pre_reserved = 0;
    } else {
        pre_reserved = admission_floor;
    }

    // Step 4: Execute across Planes 1–4 and measure ACTUAL execution work (elapsed_us + response_bytes + cache_hit)
    let t0 = Instant::now();
    let routed = dispatch_rpc_payload(&state, &payload, active_key.as_deref()).await;
    let elapsed_us = t0.elapsed().as_micros() as u64;
    let resp_bytes = routed.body.len();

    // Credit piggyback tip ONLY if upstream accepted the sendTransaction without JSON-RPC error!
    if let Some((payer, total_credits, tx_sig)) = pending_tip {
        let tx_accepted = serde_json::from_slice::<Value>(&routed.body)
            .map(|v| v.get("error").is_none() && v.get("result").and_then(|r| r.as_str()).is_some())
            .unwrap_or(false);
        if tx_accepted && state.settled_txs.insert(tx_sig.clone(), chrono::Utc::now().timestamp()).is_none() {
            let app_share = if app_bucket.is_some() {
                total_credits / 5
            } else {
                0
            };
            let user_share = total_credits.saturating_sub(app_share);
            state
                .metrics
                .tip_credits_minted
                .fetch_add(total_credits, Ordering::Relaxed);
            let (user_key, _) = state.credit_wallet_with_grant(
                format!("tip:user:{tx_sig}"),
                &payer,
                user_share,
                0,
            );
            if let Some(ref app_k) = app_bucket
                && app_share > 0
            {
                let _ = state.credit_wallet_with_grant(
                    format!("tip:app:{tx_sig}"),
                    app_k,
                    app_share,
                    0,
                );
            }
            tip_credits_minted = total_credits;
            tip_user_session = Some(user_key.clone());
            if active_key.is_none() {
                active_key = Some(user_key);
            }
        }
    }

    let actual_cost =
        dynamic_execution_credits(
            admission_floor,
            elapsed_us.saturating_sub(routed.non_billable_us),
            request_bytes + resp_bytes,
            routed.cache_hit,
        );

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
        PaymentResponse {
            success: true,
            transaction: "session-debit".into(),
            network: state.cfg.solana_network.clone(),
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
    hdrs.insert(
        "x-holosol-plane",
        HeaderValue::from_static(routed.plane_label),
    );
    hdrs.insert(
        "x-holosol-leaf",
        HeaderValue::from_static(routed.leaf_origin),
    );
    if let Some(history) = routed.history {
        hdrs.insert("x-holosol-history", HeaderValue::from_static(history));
    }
    if let Ok(v) = HeaderValue::from_str(&elapsed_us.to_string()) {
        hdrs.insert("x-holosol-exec-us", v);
    }
    if let Ok(v) = HeaderValue::from_str(&resp_bytes.to_string()) {
        hdrs.insert("x-holosol-resp-bytes", v);
    }
    if let Ok(v) = HeaderValue::from_str(&actual_cost.to_string()) {
        hdrs.insert("x-holosol-actual-credits", v);
    }
    if tip_credits_minted > 0
        && let Ok(v) = HeaderValue::from_str(&tip_credits_minted.to_string())
    {
        hdrs.insert("x-holosol-tip-credits-minted", v);
    }
    if let Some(ref ukey) = tip_user_session
        && let Ok(v) = HeaderValue::from_str(ukey)
    {
        hdrs.insert("x-holosol-session-token", v);
    }
    if let Ok(enc) = encode_header_json(&pay_resp)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        hdrs.insert(HEADER_PAYMENT_RESPONSE, hv);
    }
    resp
}

pub fn build_402_response(
    state: &AppState,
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
        "solana",
        &state.cfg.pay_to_sol,
        &state.cfg.pay_to_evm,
    );
    let pr = build_rpc_payment_required(
        state,
        "/",
        format!("Solana JSON-RPC ({methods_summary}, min {credits_required} cr; dynamically metered)"),
        credits_required,
        Some(unlock_msg),
    );
    let body = crate::wares::inject_wares_into_json(
        payment_required_jsonrpc_body(rpc_id, credits_required, credits_remaining, &pr),
        state,
        "solana",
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

/// `GET /x402/pricing` and `GET /.well-known/x402.json` — full self-describing agent discovery manifest.
pub async fn handle_pricing(State(state): State<Arc<AppState>>) -> Json<Value> {
    let base = state.cfg.public_url.trim_end_matches('/');
    let sample_pr = build_rpc_payment_required(
        &state,
        "/",
        "Holosol Solana + Multi-Chain EVM RPC dynamic x402 v2 menu".into(),
        1,
        None,
    );
    let evm_endpoints: serde_json::Map<String, Value> = state
        .supported_evm_chains()
        .into_iter()
        .map(|chain| (chain.clone(), json!(format!("{base}/evm/{chain}"))))
        .collect();
    Json(json!({
        "x402Version": 2,
        "menu": pricing_menu_json(state.cfg.micro_usdc_per_credit, state.cfg.lamports_per_credit),
        "evmEndpoints": evm_endpoints,
        "evmMenu": holo_common::evm::evm_pricing_menu_json(state.cfg.micro_usdc_per_credit, state.cfg.lamports_per_credit),
        "dynamicCostFormula": "cache_hit ? 1 : clamp(admission_floor + floor((req_bytes + resp_bytes) / 131072) + floor(exec_us / 25000), 1, 500)",
        "dedicatedNodeMicroUsdc": state.cfg.dedicated_node_micro_usdc,
        "feePayer": state.fee_payer_pubkey,
        "escrowProgram": state.cfg.escrow_program,
        "acceptedRails": sample_pr.accepts,
        "streaming": {
            "grpcEndpoint": state.cfg.grpc_public_url.trim_end_matches('/'),
            "wsEndpoint": format!("{}/ws", base.replace("https://", "wss://").replace("http://", "ws://")),
            "httpStreamEndpoint": format!("{base}/x402/stream"),
            "streamInfoEndpoint": format!("{base}/stream/info"),
            "webhooks": "Helius-compatible HMAC-SHA256 webhooks",
            "sendTransaction": "Plane 4 SWQoS + Jito Block Engine parallel fanout"
        },
        "agentGuide": crate::facilitator::build_agent_guide(&state),
        "wares": crate::wares::wares_for_context(&state, "solana"),
    }))
}

/// `POST /x402/session` — explicit session top-up endpoint (returns `sessionToken` + `creditsRemaining`).
pub async fn handle_session_topup(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let Some(sig_hdr) = headers
        .get(HEADER_PAYMENT_SIGNATURE)
        .and_then(|v| v.to_str().ok())
    else {
        let pr = build_rpc_payment_required(
            &state,
            "/x402/session",
            format!("Top up {} Holosol RPC credits", state.cfg.session_topup_credits),
            state.cfg.session_topup_credits,
            Some("PAYMENT-SIGNATURE header required".into()),
        );
        let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(json!({ "paymentRequired": pr, "wares": crate::wares::wares_for_context(&state, "solana") }))).into_response();
        if let Ok(enc) = encode_header_json(&pr)
            && let Ok(hv) = HeaderValue::from_str(&enc)
        {
            resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
        }
        return resp;
    };

    let pay_payload: PaymentPayload = match decode_header_json(sig_hdr) {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("invalid PAYMENT-SIGNATURE: {e}") })),
            )
                .into_response();
        }
    };

    match verify_and_settle(&state, &pay_payload, 0, None).await {
        Ok(outcome) => {
            let pr = outcome_to_payment_response(&outcome);
            let mut resp = (
                StatusCode::OK,
                Json(json!({
                    "sessionToken": outcome.api_key,
                    "rpcUrl": format!("{}/?api-key={}", state.cfg.public_url.trim_end_matches('/'), outcome.api_key),
                    "wsUrl": format!("{}/?api-key={}", state.cfg.public_url.trim_end_matches('/').replace("https://", "wss://").replace("http://", "ws://"), outcome.api_key),
                    "creditsRemaining": outcome.credits_remaining,
                    "transaction": outcome.transaction_id,
                    "network": outcome.network,
                    "wares": crate::wares::wares_for_context(&state, "solana"),
                })),
            )
                .into_response();
            if let Ok(enc) = encode_header_json(&pr)
                && let Ok(hv) = HeaderValue::from_str(&enc)
            {
                resp.headers_mut().insert(HEADER_PAYMENT_RESPONSE, hv);
            }
            resp
        }
        Err(e) => (StatusCode::PAYMENT_REQUIRED, Json(json!({ "error": e, "wares": crate::wares::wares_for_context(&state, "solana") }))).into_response(),
    }
}

/// `POST /x402/ws-ticket` — issues a short-lived signed ticket for browsers using `new WebSocket("wss://.../?ticket=...")`.
pub async fn handle_ws_ticket(
    State(state): State<Arc<AppState>>,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
) -> Response {
    let mut api_key = extract_api_key(&headers, &query);
    if api_key.is_none()
        && let Some(sig_hdr) = headers
            .get(HEADER_PAYMENT_SIGNATURE)
            .and_then(|v| v.to_str().ok())
        && let Ok(pay) = decode_header_json::<PaymentPayload>(sig_hdr)
        && let Ok(outcome) = verify_and_settle(&state, &pay, 0, None).await
    {
        api_key = Some(outcome.api_key);
    }

    let Some(k) = api_key else {
        let pr = build_rpc_payment_required(
            &state,
            "/x402/ws-ticket",
            "Mint Holosol WebSocket session ticket".into(),
            5,
            Some("Provide funded API key or PAYMENT-SIGNATURE".into()),
        );
        let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(json!({ "paymentRequired": pr, "wares": crate::wares::wares_for_context(&state, "solana") }))).into_response();
        if let Ok(enc) = encode_header_json(&pr)
            && let Ok(hv) = HeaderValue::from_str(&enc)
        {
            resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
        }
        return resp;
    };

    let credits = state.tenants.get(&k).map(|t| t.credits).unwrap_or(0);
    if credits < 5 {
        let pr = build_rpc_payment_required(
            &state,
            "/x402/ws-ticket",
            "Top up Holosol credits for WebSocket session".into(),
            5,
            Some("insufficient credits for WS session".into()),
        );
        let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(json!({ "paymentRequired": pr, "wares": crate::wares::wares_for_context(&state, "solana") }))).into_response();
        if let Ok(enc) = encode_header_json(&pr)
            && let Ok(hv) = HeaderValue::from_str(&enc)
        {
            resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
        }
        return resp;
    }

    let ticket = format!("wst_{}", uuid::Uuid::new_v4().simple());
    let expires = chrono::Utc::now().timestamp() + 120;
    state.ws_tickets.insert(
        ticket.clone(),
        crate::state::WsTicket {
            api_key: k,
            expires_at_unix: expires,
        },
    );

    let ws_base = state
        .cfg
        .public_url
        .trim_end_matches('/')
        .replace("https://", "wss://")
        .replace("http://", "ws://");

    (
        StatusCode::OK,
        Json(json!({
            "ticket": ticket,
            "wsPath": format!("/ws?ticket={ticket}"),
            "wsUrl": format!("{ws_base}/ws?ticket={ticket}"),
            "expiresAtUnix": expires,
            "creditsRemaining": credits,
        })),
    )
        .into_response()
}

pub fn extract_payment_header(headers: &HeaderMap) -> Option<Result<&str, &'static str>> {
    let raw = headers
        .get(HEADER_PAYMENT_SIGNATURE)
        .or_else(|| headers.get("x-payment"))?;
    Some(raw.to_str().map_err(|_| "non-UTF-8 payment header"))
}

pub async fn handle_health(State(state): State<Arc<AppState>>) -> Json<Value> {
    let stream_processed_slot = state.stream_hub.local_processed_slot.load(Ordering::Relaxed);
    let stream_head_slot = state.stream_hub.head_slot.load(Ordering::Relaxed);
    let leaves: Vec<Value> = state
        .leaf_health
        .iter()
        .map(|e| {
            // Merge sub-ms WS local_processed_slot (frozen/slotNotification only, never pre-replay shreds)
            // into local leaf (index 0) when healthy so /health tracks exact processed tip with 0 lag.
            let live_slot = if *e.key() == 0 && e.healthy {
                e.slot.max(stream_processed_slot)
            } else {
                e.slot
            };
            json!({
                "index": *e.key(),
                "healthy": e.healthy,
                "slot": live_slot,
                "rttMs": e.last_rtt_ms,
                "firstAvailableBlock": e.first_available_block,
            })
        })
        .collect();
    let evm_chains = state.supported_evm_chains();
    let mut evm_local_chains: Vec<String> = state.evm_local_chains.iter().cloned().collect();
    evm_local_chains.sort();
    Json(json!({
        "status": "ok",
        "feePayer": state.fee_payer_pubkey,
        "leaves": leaves,
        "streamHeadSlot": stream_head_slot,
        "evmChains": evm_chains,
        "evmLocalChains": evm_local_chains,
        "indexerConfigured": !state.cfg.indexer_url.trim().is_empty(),
        "archiveConfigured": !state.cfg.archive_endpoint().trim().is_empty(),
        "evmArchiveConfigured": state.cfg.evm_archive_url.is_some(),
        "archivalOverflowConfigured": !state.archival_providers.is_empty(),
        "archivalProviderTiers": state.archival_providers.iter().map(|p| p.label).collect::<Vec<_>>(),
        "tenants": state.tenants.len(),
        "dedicatedNodes": state.dedicated_nodes.len(),
        "openVoucherChannels": state.voucher_channels.len(),
    }))
}

pub async fn handle_metrics(State(state): State<Arc<AppState>>) -> Json<Value> {
    let m = &state.metrics;
    let http_reqs = m.total_http_requests.load(Ordering::Relaxed);
    let cache_hits = m.total_cache_hits.load(Ordering::Relaxed);
    let cache_hit_rate_pct = if http_reqs > 0 {
        let pct = ((cache_hits as f64 / http_reqs as f64) * 100.0).min(100.0);
        (pct * 100.0).round() / 100.0
    } else {
        0.0
    };

    let mut total_credits_remaining: u64 = 0;
    for t in state.tenants.iter() {
        total_credits_remaining = total_credits_remaining.saturating_add(t.credits);
    }
    // Strictly local credits spent on this node so fleet-wide aggregation never double-counts
    let total_credits_spent = m.total_credits_spent.load(Ordering::Relaxed);

    let dedicated_rev_micro = m.dedicated_nodes_revenue_micro_usdc.load(Ordering::Relaxed);
    let credits_rev_micro = total_credits_spent.saturating_mul(state.cfg.micro_usdc_per_credit);
    let implied_revenue_usd =
        (credits_rev_micro.saturating_add(dedicated_rev_micro) as f64) / 1_000_000.0;

    let mut pending_voucher_micro_usdc: u64 = 0;
    for ch in state.voucher_channels.iter() {
        let delta = ch.latest_cumulative.saturating_sub(ch.settled_cumulative);
        if delta == 0 {
            continue;
        }
        let micro_equiv = if ch.asset == state.cfg.usdc_mint {
            delta
        } else if ch.asset == holo_common::x402::NATIVE_SOL_ASSET {
            let num = (delta as u128).saturating_mul(state.cfg.micro_usdc_per_credit as u128);
            let den = state.cfg.lamports_per_credit.max(1) as u128;
            (num / den).min(u64::MAX as u128) as u64
        } else {
            0
        };
        pending_voucher_micro_usdc = pending_voucher_micro_usdc.saturating_add(micro_equiv);
    }

    let evm_requests = m.total_evm_requests.load(Ordering::Relaxed);
    let evm_cache_hits = m.total_evm_cache_hits.load(Ordering::Relaxed);
    let gw_evm_local_hits = m.total_evm_local_hits.load(Ordering::Relaxed);
    let arch_stats = state.evm_archive_stats_snapshot();

    let evm_chains_synced = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmChainsSynced"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    let evm_chains_owned = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmChainsOwned"))
        .and_then(|n| n.as_u64())
        .unwrap_or(state.evm_local_chains.len() as u64);
    let evm_owned_chains = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmOwnedChains"))
        .cloned()
        .unwrap_or_else(|| {
            let mut v: Vec<String> = state.evm_local_chains.iter().cloned().collect();
            v.sort();
            json!(v)
        });
    let evm_e8_ratio = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmE8CompressionRatio"))
        .and_then(|n| n.as_f64())
        .unwrap_or(0.0);
    let evm_archive_bytes = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmArchiveBytes"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    let evm_archive_raw_bytes = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmArchiveRawBytes"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    let evm_healed_bytes = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmHealedBytes"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    let evm_bytecodes_cached = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmBytecodesCached"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    let evm_devp2p_peers = arch_stats
        .as_ref()
        .and_then(|v| v.get("devp2pBondedPeers"))
        .cloned()
        .unwrap_or(Value::Null);
    let evm_shard_id = arch_stats
        .as_ref()
        .and_then(|v| v.get("shardId"))
        .cloned()
        .unwrap_or_else(|| json!(state.cfg.node_id));
    let evm_chains_detail = arch_stats
        .as_ref()
        .and_then(|v| v.get("chains"))
        .cloned()
        .unwrap_or_else(|| json!({}));

    let arch_local_hits = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmLocalHits"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    let arch_cold_reads = arch_stats
        .as_ref()
        .and_then(|v| v.get("evmColdReads"))
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    let combined_local_hits = gw_evm_local_hits.max(arch_local_hits);
    let combined_total = combined_local_hits.saturating_add(arch_cold_reads);
    let evm_local_hit_rate_pct = if combined_total > 0 {
        let pct = ((combined_local_hits as f64 / combined_total as f64) * 100.0).min(100.0);
        (pct * 10.0).round() / 10.0
    } else if evm_requests > 0 {
        let pct = ((gw_evm_local_hits as f64 / evm_requests as f64) * 100.0).min(100.0);
        (pct * 10.0).round() / 10.0
    } else {
        100.0
    };

    let mut out = json!({
        "httpRequests": http_reqs,
        "wsConnections": m.total_ws_connections.load(Ordering::Relaxed),
        "x402Challenges": m.total_402_challenges.load(Ordering::Relaxed),
        "x402Settlements": m.total_x402_settlements.load(Ordering::Relaxed),
        "cacheHits": cache_hits,
        "cacheHitRatePct": cache_hit_rate_pct,
        "plane1Leaf": m.total_plane1_leaf.load(Ordering::Relaxed),
        "plane2Indexer": m.total_plane2_indexer.load(Ordering::Relaxed),
        "plane3Archive": m.total_plane3_archive.load(Ordering::Relaxed),
        "archivalOverflowRequestsTotal": m.archival_overflow_requests_total.load(Ordering::Relaxed),
        "archivalOverflowHitsTotal": m.archival_overflow_hits_total.load(Ordering::Relaxed),
        "plane4SendTx": m.total_plane4_sendtx.load(Ordering::Relaxed),
        "evmRequests": evm_requests,
        "evmCacheHits": evm_cache_hits,
        "evmLocalHits": gw_evm_local_hits,
        "evmLocalHitRatePct": evm_local_hit_rate_pct,
        "evmShardId": evm_shard_id,
        "evmChainsOwned": evm_chains_owned,
        "evmOwnedChains": evm_owned_chains,
        "evmChainsSynced": evm_chains_synced,
        "evmE8CompressionRatio": evm_e8_ratio,
        "evmArchiveBytes": evm_archive_bytes,
        "evmArchiveRawBytes": evm_archive_raw_bytes,
        "evmHealedBytes": evm_healed_bytes,
        "evmBytecodesCached": evm_bytecodes_cached,
        "evmDevp2pBondedPeers": evm_devp2p_peers,
        "evmChains": evm_chains_detail,
        "totalCreditsSpent": total_credits_spent,
        "totalCreditsRemaining": total_credits_remaining,
        "x402UsdcMicroSettled": m.x402_usdc_micro_settled.load(Ordering::Relaxed),
        "x402SolLamportsSettled": m.x402_sol_lamports_settled.load(Ordering::Relaxed),
        "x402NoflowersWeiSettled": m.noflowers_wei_settled().to_string(),
        "tipCreditsMinted": m.tip_credits_minted.load(Ordering::Relaxed),
        "dedicatedNodesRevenueMicroUsdc": dedicated_rev_micro,
        "impliedRevenueUsd": implied_revenue_usd,
        "activeTenants": state.tenants.len(),
        "dedicatedNodes": state.dedicated_nodes.len(),
        "openVoucherChannels": state.voucher_channels.len(),
        "pendingVoucherMicroUsdc": pending_voucher_micro_usdc,
        "nodeHourlyBurnEur": state.cfg.node_hourly_burn_eur,
        "startedAtUnix": m.started_at_unix.load(Ordering::Relaxed),
    });
    // Added here because the list above is as long as the macro allows.
    out["internalUsage"] = state.app_usage.report();
    Json(out)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminMintKeyReq {
    pub api_key: Option<String>,
    pub owner_wallet: Option<String>,
    pub credits: u64,
}

pub async fn handle_admin_mint_key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<AdminMintKeyReq>,
) -> Response {
    let ok = headers
        .get("x-admin-secret")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == state.cfg.admin_secret)
        .unwrap_or(false);
    if !ok {
        return (StatusCode::UNAUTHORIZED, Json(json!({"error":"unauthorized"}))).into_response();
    }
    let key = req
        .api_key
        .unwrap_or_else(|| format!("hk_admin_{}", uuid::Uuid::new_v4().simple()));
    let grant_id = format!(
        "admin:{}:{}",
        state.cfg.node_id,
        uuid::Uuid::new_v4().simple()
    );
    let rec = state.grant_api_key_credits(grant_id, &key, req.owner_wallet, req.credits);
    state.push_sync_to_peers().await;
    (StatusCode::OK, Json(rec)).into_response()
}

fn check_internal_sync_auth(state: &AppState, headers: &HeaderMap) -> bool {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|a| a.strip_prefix("Bearer ").or_else(|| a.strip_prefix("bearer ")))
        .map(|tok| tok.trim() == state.cfg.admin_secret)
        .unwrap_or(false)
}

/// `GET /internal/sync` — exports active-active CRDT sessions, grants, per-node spends, settled_txs, and vouchers.
/// Strictly gated by `Authorization: Bearer <HOLO_ADMIN_SECRET>`.
pub async fn handle_internal_sync_get(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if !check_internal_sync_auth(&state, &headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }
    (StatusCode::OK, Json(state.export_peer_sync())).into_response()
}

/// `POST /internal/sync` — merges an incoming peer CRDT payload and returns local CRDT state in 1 RTT.
/// Strictly gated by `Authorization: Bearer <HOLO_ADMIN_SECRET>`.
pub async fn handle_internal_sync_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(incoming): Json<crate::state::PeerSyncPayload>,
) -> Response {
    if !check_internal_sync_auth(&state, &headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }
    state.merge_peer_sync(incoming);
    (StatusCode::OK, Json(state.export_peer_sync())).into_response()
}

/// Returns pending off-chain `batch-settlement` vouchers ready to be swept on-chain via `holo-escrow`.
pub async fn handle_list_vouchers(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let ok = headers
        .get("x-admin-secret")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == state.cfg.admin_secret)
        .unwrap_or(false);
    if !ok {
        return (StatusCode::UNAUTHORIZED, Json(json!({"error":"unauthorized"}))).into_response();
    }
    let pending: Vec<Value> = state
        .voucher_channels
        .iter()
        .filter(|e| e.latest_cumulative > e.settled_cumulative)
        .map(|e| serde_json::to_value(e.value()).unwrap_or(Value::Null))
        .collect();
    (StatusCode::OK, Json(json!({ "pendingVouchers": pending }))).into_response()
}

/// Inspects an incoming `sendTransaction` JSON-RPC call for an embedded SOL/USDC tip
/// transfer to Holosol's treasury (zero-extra-popup user RPC delegation!).
/// Returns `Some((payer_pubkey, total_credits_minted, tx_signature))`.
fn detect_sendtx_piggyback_tip(
    state: &AppState,
    payload: &JsonRpcPayload,
) -> Option<(String, u64, String)> {
    let req = payload.requests().iter().find(|r| r.method == "sendTransaction")?;
    let raw_str = req.params.as_array()?.first()?.as_str()?;
    let raw_bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, raw_str)
        .or_else(|_| bs58::decode(raw_str).into_vec())
        .ok()?;
    let decoded = holo_common::solana_tx::DecodedSolanaTx::decode(&raw_bytes).ok()?;
    decoded.verify_signatures(None).ok()?;

    // Check native SOL tip (>= 1,000 lamports) first, then SPL USDC tip
    if let Ok(tr) = decoded.verify_payment_instruction(&state.cfg.pay_to_sol, 1_000, false) {
        let credits = tr.amount / state.cfg.lamports_per_credit.max(1);
        return Some((tr.payer, credits, tr.first_signature));
    }
    if let Ok(tr) = decoded.verify_payment_instruction(&state.cfg.pay_to_usdc, 50, true) {
        let credits = tr.amount / state.cfg.micro_usdc_per_credit.max(1);
        return Some((tr.payer, credits, tr.first_signature));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Router, routing::get};
    use clap::Parser;
    use ed25519_dalek::SigningKey;
    use holo_common::x402::{BatchVoucher, X402_VERSION};
    use http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn metrics_tracks_financials_and_persists_across_snapshot_reload() {
        let snap_path = format!(
            "/tmp/holo-gw-metrics-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = snap_path.clone();
        cfg.dev_offline_settle = true;
        cfg.node_hourly_burn_eur = 2.567;
        let state = AppState::new(cfg.clone());

        // Seed prepaid wallet & debit 100 credits
        let (k1, _) = state.credit_wallet("wallet_m1", 500);
        assert_eq!(state.try_debit(&k1, 100), Ok(400));

        // Settle a USDC batch-settlement voucher (50 micro-USDC = 10 credits, 2 inline spend)
        let sk = SigningKey::from_bytes(&[21u8; 32]);
        let payer = bs58::encode(sk.verifying_key().as_bytes()).into_string();
        let channel = bs58::encode([9u8; 32]).into_string();
        let mut voucher = BatchVoucher {
            channel_pda: channel,
            payer,
            payee: state.cfg.pay_to_usdc.clone(),
            asset: state.cfg.usdc_mint.clone(),
            seq: 1,
            cumulative_amount: 50,
            expiry_unix: chrono::Utc::now().timestamp() + 3600,
            signature: String::new(),
        };
        voucher.sign(&sk).unwrap();
        let pr = build_rpc_payment_required(&state, "/", "test".into(), 2, None);
        let voucher_req = holo_common::x402::PaymentRequirements {
            scheme: "batch-settlement".into(),
            network: state.cfg.solana_network.clone(),
            amount: "10".into(),
            asset: state.cfg.usdc_mint.clone(),
            pay_to: state.cfg.pay_to_usdc.clone(),
            max_timeout_seconds: 30,
            extra: None,
        };
        let voucher_pay = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: voucher_req,
            payload: serde_json::to_value(&voucher).unwrap(),
            extensions: None,
        };
        verify_and_settle(&state, &voucher_pay, 2, None)
            .await
            .unwrap();

        // Settle a NOFLOWERS ERC-20 payment (100e18 wei > u64::MAX!)
        let nf_pay = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: pr.accepts[2].clone(),
            payload: json!({
                "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "payer": "0x000000000000000000000000000000000000cafe"
            }),
            extensions: None,
        };
        verify_and_settle(&state, &nf_pay, 0, None).await.unwrap();

        // Simulate request/cache/tip/dedicated node revenue counters
        state.metrics.total_http_requests.fetch_add(10, Ordering::Relaxed);
        state.metrics.total_cache_hits.fetch_add(4, Ordering::Relaxed);
        state.metrics.total_evm_requests.fetch_add(3, Ordering::Relaxed);
        state.metrics.tip_credits_minted.fetch_add(750, Ordering::Relaxed);
        state
            .metrics
            .dedicated_nodes_revenue_micro_usdc
            .fetch_add(299_000_000, Ordering::Relaxed);
        let original_started = state.metrics.started_at_unix.load(Ordering::Relaxed);
        state.save_snapshot();

        // Reload fresh AppState from persisted snapshot and query GET /metrics
        let reloaded = AppState::new(cfg);
        let app = Router::new()
            .route("/metrics", get(handle_metrics))
            .with_state(reloaded.clone());

        let resp = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/metrics")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let m: Value = serde_json::from_slice(&bytes).unwrap();

        assert_eq!(m["httpRequests"], 10);
        assert_eq!(m["cacheHits"], 4);
        assert_eq!(m["cacheHitRatePct"], 40.0);
        assert_eq!(m["evmRequests"], 3);
        assert_eq!(m["totalCreditsSpent"], 102); // 100 debit + 2 inline voucher spend
        assert_eq!(m["totalCreditsRemaining"], 400 + 8 + 200_000);
        assert_eq!(m["x402UsdcMicroSettled"], 50);
        assert_eq!(m["x402SolLamportsSettled"], 0);
        assert_eq!(m["x402NoflowersWeiSettled"], "100000000000000000000");
        assert_eq!(m["tipCreditsMinted"], 750);
        assert_eq!(m["dedicatedNodesRevenueMicroUsdc"], 299_000_000);
        assert_eq!(m["activeTenants"], 3);
        assert_eq!(m["dedicatedNodes"], 0);
        assert_eq!(m["openVoucherChannels"], 1);
        assert_eq!(m["pendingVoucherMicroUsdc"], 50);
        assert_eq!(m["nodeHourlyBurnEur"], 2.567);
        assert_eq!(m["startedAtUnix"], original_started);
        // impliedRevenueUsd = (102 * 5 + 299_000_000) / 1e6 = 299.00051
        let rev = m["impliedRevenueUsd"].as_f64().unwrap();
        assert!((rev - 299.00051).abs() < 1e-9, "got impliedRevenueUsd={rev}");

        let _ = std::fs::remove_file(&snap_path);
    }

    fn build_signed_sol_transfer_wire_tx(
        payer_sk: &SigningKey,
        dest_b58: &str,
        lamports: u64,
    ) -> String {
        use ed25519_dalek::Signer;
        let payer_pk = payer_sk.verifying_key().to_bytes();
        let dest_pk = holo_common::x402::decode_pubkey32(dest_b58).unwrap();
        let sys_pk = [0u8; 32]; // SystemProgram = 11111111111111111111111111111111
        let blockhash = [7u8; 32];

        let mut ix_data = Vec::with_capacity(12);
        ix_data.extend_from_slice(&2u32.to_le_bytes()); // SystemProgram::Transfer
        ix_data.extend_from_slice(&lamports.to_le_bytes());

        let mut msg = Vec::new();
        msg.extend_from_slice(&[1, 0, 1, 3]); // 1 req sig, 0 ro signed, 1 ro unsigned, 3 keys
        msg.extend_from_slice(&payer_pk);
        msg.extend_from_slice(&dest_pk);
        msg.extend_from_slice(&sys_pk);
        msg.extend_from_slice(&blockhash);
        msg.push(1); // 1 ix
        msg.extend_from_slice(&[2, 2, 0, 1, ix_data.len() as u8]);
        msg.extend_from_slice(&ix_data);

        let sig = payer_sk.sign(&msg).to_bytes();
        let mut wire = Vec::with_capacity(1 + 64 + msg.len());
        wire.push(1);
        wire.extend_from_slice(&sig);
        wire.extend_from_slice(&msg);
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, wire)
    }

    #[tokio::test]
    async fn active_active_two_node_peer_sync_prevents_double_charge_and_replay() {
        use axum::routing::post;
        use ed25519_dalek::Signer;
        use holo_common::rpc::JsonRpcRequest;
        use holo_common::x402::SignInWithXPayload;

        // 1. Spawn a mock Solana leaf responding to getSlot
        let leaf_app = Router::new().route(
            "/",
            post(|Json(req): Json<JsonRpcRequest>| async move {
                Json(json!({ "jsonrpc": "2.0", "id": req.id, "result": 478_900_000u64 }))
            }),
        );
        let leaf_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let leaf_url = format!("http://{}", leaf_listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(leaf_listener, leaf_app).await;
        });

        // 2. Bind two TCP listeners first so node_a and node_b know each other's URLs
        let listener_a = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url_a = format!("http://{}", listener_a.local_addr().unwrap());
        let listener_b = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url_b = format!("http://{}", listener_b.local_addr().unwrap());

        let shared_seed = "1111111111111111111111111111111111111111111111111111111111111111";
        let shared_admin = "fleet-sync-secret";
        let snap_a = format!("/tmp/holo-gw-sync-a-{}.json", uuid::Uuid::new_v4().simple());
        let snap_b = format!("/tmp/holo-gw-sync-b-{}.json", uuid::Uuid::new_v4().simple());

        let mk_cfg = |node_id: &str, peer: &str, snap: &str| {
            let mut cfg = GwConfig::parse_from(["holo-gw"]);
            cfg.node_id = node_id.into();
            cfg.peer_urls = vec![peer.into()];
            cfg.leaf_urls = vec![leaf_url.clone()];
            cfg.fee_payer_seed_hex = Some(shared_seed.into());
            cfg.admin_secret = shared_admin.into();
            cfg.bootstrap_api_keys = vec!["hk_shared_boot:1000000".into()];
            cfg.dev_offline_settle = true;
            cfg.state_path = snap.into();
            cfg
        };

        let state_a = AppState::new(mk_cfg("holosol-fra-1", &url_b, &snap_a));
        let state_b = AppState::new(mk_cfg("holosol-eu-1", &url_a, &snap_b));
        assert_eq!(state_a.fee_payer_pubkey, state_b.fee_payer_pubkey);

        let mk_router = |st: Arc<AppState>| {
            Router::new()
                .route("/", post(handle_rpc_post))
                .route("/metrics", get(handle_metrics))
                .route(
                    "/internal/sync",
                    get(handle_internal_sync_get).post(handle_internal_sync_post),
                )
                .with_state(st)
        };

        let app_a = mk_router(state_a.clone());
        let app_b = mk_router(state_b.clone());
        tokio::spawn(async move {
            let _ = axum::serve(listener_a, app_a).await;
        });
        tokio::spawn(async move {
            let _ = axum::serve(listener_b, app_b).await;
        });

        let client = reqwest::Client::new();

        // Guard check: /internal/sync rejects missing/wrong Bearer auth
        let unauth = client.get(format!("{url_b}/internal/sync")).send().await.unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // 3. Client settles 7,000,000 lamports (0.007 SOL = 200,000 credits @ 35 lamports/cr) on node_a
        let payer_sk = SigningKey::from_bytes(&[42u8; 32]);
        let payer_pub = bs58::encode(payer_sk.verifying_key().as_bytes()).into_string();
        let tx_b64 = build_signed_sol_transfer_wire_tx(&payer_sk, &state_a.cfg.pay_to_sol, 7_000_000);
        let sol_exact_accepted = holo_common::x402::PaymentRequirements {
            scheme: "exact".into(),
            network: state_a.cfg.solana_network.clone(),
            amount: "7000000".into(),
            asset: holo_common::x402::NATIVE_SOL_ASSET.into(),
            pay_to: state_a.cfg.pay_to_sol.clone(),
            max_timeout_seconds: 60,
            extra: None,
        };
        let pay_payload = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: sol_exact_accepted,
            payload: json!({ "transaction": tx_b64 }),
            extensions: None,
        };
        let pay_sig_hdr = encode_header_json(&pay_payload).unwrap();

        let rpc_req = r#"{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[]}"#;
        let resp_a = client
            .post(&url_a)
            .header(HEADER_PAYMENT_SIGNATURE, &pay_sig_hdr)
            .body(rpc_req)
            .send()
            .await
            .unwrap();
        assert_eq!(resp_a.status(), StatusCode::OK);
        let pr_hdr = resp_a
            .headers()
            .get(HEADER_PAYMENT_RESPONSE)
            .unwrap()
            .to_str()
            .unwrap();
        let pay_resp: PaymentResponse = decode_header_json(pr_hdr).unwrap();
        assert!(pay_resp.success);
        let session_token = pay_resp.session_token.expect("minted sessionToken");
        assert_eq!(pay_resp.credits_remaining, Some(199_999));

        // 4. Immediately hit node_b with sessionToken -> 200 OK, ZERO double charge!
        let resp_b_tok = client
            .post(&url_b)
            .header("authorization", format!("Bearer {session_token}"))
            .body(rpc_req)
            .send()
            .await
            .unwrap();
        assert_eq!(resp_b_tok.status(), StatusCode::OK);

        // 5. Immediately hit node_b via SIGN-IN-WITH-X with same wallet -> 200 OK, ZERO double charge!
        let mut siwx = SignInWithXPayload {
            domain: "rpc.holosol.xyz".into(),
            address: payer_pub.clone(),
            uri: "https://rpc.holosol.xyz/".into(),
            version: "1".into(),
            chain_id: state_b.cfg.solana_network.clone(),
            sig_type: "ed25519".into(),
            nonce: "syncnonce1".into(),
            issued_at: "2026-12-08T00:00:00Z".into(),
            expiration_time: None,
            statement: Some("Sign in".into()),
            signature: String::new(),
        };
        let sig = payer_sk.sign(siwx.canonical_message().as_bytes());
        siwx.signature = bs58::encode(sig.to_bytes()).into_string();
        let siwx_hdr = encode_header_json(&siwx).unwrap();

        let resp_b_siwx = client
            .post(&url_b)
            .header(HEADER_SIGN_IN_WITH_X, siwx_hdr)
            .body(rpc_req)
            .send()
            .await
            .unwrap();
        assert_eq!(resp_b_siwx.status(), StatusCode::OK);

        // 6. Replaying the EXACT same PAYMENT-SIGNATURE tx on node_b -> rejected 402 ("already redeemed")!
        let replay_b = client
            .post(&url_b)
            .header(HEADER_PAYMENT_SIGNATURE, &pay_sig_hdr)
            .body(rpc_req)
            .send()
            .await
            .unwrap();
        assert_eq!(replay_b.status(), StatusCode::PAYMENT_REQUIRED);
        let replay_body: Value = replay_b.json().await.unwrap();
        let err_str = replay_body["error"]["data"]["paymentRequired"]["error"]
            .as_str()
            .unwrap_or("");
        assert!(
            err_str.contains("already redeemed"),
            "expected 'already redeemed' on peer replay, got: {err_str}"
        );

        // 7. Sync spends from node_b back to node_a: balances converge AND bootstrap key NOT doubled!
        state_b.push_sync_to_peers().await;
        let bal_a = state_a.tenants.get(&session_token).unwrap().credits;
        let bal_b = state_b.tenants.get(&session_token).unwrap().credits;
        assert_eq!(bal_a, 199_997); // 200,000 - 1 (node_a) - 2 (node_b)
        assert_eq!(bal_b, 199_997);
        assert_eq!(state_a.tenants.get("hk_shared_boot").unwrap().credits, 1_000_000);
        assert_eq!(state_b.tenants.get("hk_shared_boot").unwrap().credits, 1_000_000);

        // 8. Check /metrics on node_a vs node_b: NO double-counting of settled revenue!
        let m_a: Value = client
            .get(format!("{url_a}/metrics"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let m_b: Value = client
            .get(format!("{url_b}/metrics"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(m_a["x402SolLamportsSettled"], 7_000_000);
        assert_eq!(m_a["totalCreditsSpent"], 1);
        assert_eq!(m_b["x402SolLamportsSettled"], 0);
        assert_eq!(m_b["x402UsdcMicroSettled"], 0);
        assert_eq!(m_b["x402NoflowersWeiSettled"], "0");
        assert_eq!(m_b["totalCreditsSpent"], 2); // Only local spends on node_b

        let _ = std::fs::remove_file(&snap_a);
        let _ = std::fs::remove_file(&snap_b);
    }

    #[test]
    fn legacy_snapshot_without_crdt_fields_upgrades_and_merges_cleanly() {
        let snap_fra = format!("/tmp/holo-gw-leg-fra-{}.json", uuid::Uuid::new_v4().simple());
        let snap_eu = format!("/tmp/holo-gw-leg-eu-{}.json", uuid::Uuid::new_v4().simple());

        // Pre-CRDT snapshot JSON (no `credit_grants` or `spend_by_node` fields at all!)
        let legacy_fra_json = json!({
            "tenants": [
                {
                    "apiKey": "hk_boot_prod",
                    "ownerWallet": null,
                    "credits": 950_000,
                    "totalRequests": 500,
                    "totalCreditsSpent": 50_000,
                    "dedicatedLeafHttp": null,
                    "dedicatedLeafWs": null,
                    "dedicatedNodeId": null,
                    "createdAtUnix": 1700000000
                },
                {
                    "apiKey": "hk_x402_legacy_fra_key",
                    "ownerWallet": "ArbInducerWallet111111111111111111111111111",
                    "credits": 180_000,
                    "totalRequests": 100,
                    "totalCreditsSpent": 20_000,
                    "dedicatedLeafHttp": null,
                    "dedicatedLeafWs": null,
                    "dedicatedNodeId": null,
                    "createdAtUnix": 1700000100
                }
            ],
            "wallet_to_key": [
                ["ArbInducerWallet111111111111111111111111111", "hk_x402_legacy_fra_key"]
            ],
            "voucher_channels": [],
            "dedicated_nodes": [],
            "settled_txs": [["tx_fra_1", 1700000100]]
        });
        let legacy_eu_json = json!({
            "tenants": [
                {
                    "apiKey": "hk_boot_prod",
                    "ownerWallet": null,
                    "credits": 999_000,
                    "totalRequests": 10,
                    "totalCreditsSpent": 1_000,
                    "dedicatedLeafHttp": null,
                    "dedicatedLeafWs": null,
                    "dedicatedNodeId": null,
                    "createdAtUnix": 1700000000
                },
                {
                    "apiKey": "hk_x402_legacy_eu_key",
                    "ownerWallet": "ArbInducerWallet111111111111111111111111111",
                    "credits": 199_500,
                    "totalRequests": 5,
                    "totalCreditsSpent": 500,
                    "dedicatedLeafHttp": null,
                    "dedicatedLeafWs": null,
                    "dedicatedNodeId": null,
                    "createdAtUnix": 1700000200
                }
            ],
            "wallet_to_key": [
                ["ArbInducerWallet111111111111111111111111111", "hk_x402_legacy_eu_key"]
            ],
            "voucher_channels": [],
            "dedicated_nodes": [],
            "settled_txs": [["tx_eu_1", 1700000200]]
        });

        std::fs::write(&snap_fra, serde_json::to_vec_pretty(&legacy_fra_json).unwrap()).unwrap();
        std::fs::write(&snap_eu, serde_json::to_vec_pretty(&legacy_eu_json).unwrap()).unwrap();

        let mut cfg_fra = GwConfig::parse_from(["holo-gw"]);
        cfg_fra.node_id = "holosol-fra-1".into();
        cfg_fra.bootstrap_api_keys = vec!["hk_boot_prod:1000000".into()];
        cfg_fra.state_path = snap_fra.clone();

        let mut cfg_eu = GwConfig::parse_from(["holo-gw"]);
        cfg_eu.node_id = "holosol-eu-1".into();
        cfg_eu.bootstrap_api_keys = vec!["hk_boot_prod:1000000".into()];
        cfg_eu.state_path = snap_eu.clone();

        let fra = AppState::new(cfg_fra);
        let eu = AppState::new(cfg_eu);

        // Before merge, each node preserves its exact legacy balances
        assert_eq!(fra.tenants.get("hk_boot_prod").unwrap().credits, 950_000);
        assert_eq!(fra.tenants.get("hk_x402_legacy_fra_key").unwrap().credits, 180_000);
        assert_eq!(eu.tenants.get("hk_boot_prod").unwrap().credits, 999_000);
        assert_eq!(eu.tenants.get("hk_x402_legacy_eu_key").unwrap().credits, 199_500);

        // Bidirectional CRDT merge across upgraded nodes
        fra.merge_peer_sync(eu.export_peer_sync());
        eu.merge_peer_sync(fra.export_peer_sync());

        // 1. Shared bootstrap key NOT doubled: 1_000_000 - 50_000 - 1_000 = 949_000 on BOTH nodes!
        assert_eq!(fra.tenants.get("hk_boot_prod").unwrap().credits, 949_000);
        assert_eq!(eu.tenants.get("hk_boot_prod").unwrap().credits, 949_000);

        // 2. BOTH legacy paid keys for the same wallet stay valid on BOTH nodes!
        assert_eq!(fra.tenants.get("hk_x402_legacy_fra_key").unwrap().credits, 180_000);
        assert_eq!(fra.tenants.get("hk_x402_legacy_eu_key").unwrap().credits, 199_500);
        assert_eq!(eu.tenants.get("hk_x402_legacy_fra_key").unwrap().credits, 180_000);
        assert_eq!(eu.tenants.get("hk_x402_legacy_eu_key").unwrap().credits, 199_500);

        // 3. wallet_to_key converges deterministically to the key with the larger balance (199_500)
        assert_eq!(
            fra.wallet_to_key
                .get("ArbInducerWallet111111111111111111111111111")
                .unwrap()
                .value(),
            "hk_x402_legacy_eu_key"
        );
        assert_eq!(
            eu.wallet_to_key
                .get("ArbInducerWallet111111111111111111111111111")
                .unwrap()
                .value(),
            "hk_x402_legacy_eu_key"
        );

        // 4. Both settled_txs replicated across both nodes
        assert!(fra.settled_txs.contains_key("tx_eu_1"));
        assert!(eu.settled_txs.contains_key("tx_fra_1"));

        let _ = std::fs::remove_file(&snap_fra);
        let _ = std::fs::remove_file(&snap_eu);
    }

    #[tokio::test]
    async fn security_411_batch_cap_health_redaction_and_x_payment_utf8() {
        use axum::routing::post;
        let snap_path = format!("/tmp/holo-gw-sec411-{}.json", uuid::Uuid::new_v4().simple());
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = snap_path.clone();
        cfg.leaf_urls = vec!["http://127.0.0.1:28899?api-key=secret_should_never_show".into()];
        let state = AppState::new(cfg);
        let app = Router::new()
            .route("/", post(handle_rpc_post))
            .route("/health", get(handle_health))
            .with_state(state);

        // 0. Empty POST / returns 402 with PAYMENT-REQUIRED <= 12,288 B
        let empty_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(empty_resp.status(), StatusCode::PAYMENT_REQUIRED);
        let pr_hdr = empty_resp.headers().get(HEADER_PAYMENT_REQUIRED).unwrap();
        assert!(
            pr_hdr.len() <= 12_288,
            "PAYMENT-REQUIRED header {} B exceeds 12,288 B cap",
            pr_hdr.len()
        );

        // 1. /health must never expose internal URLs
        let h_resp = app
            .clone()
            .oneshot(Request::builder().uri("/health").body(axum::body::Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(h_resp.status(), StatusCode::OK);
        let h_bytes = axum::body::to_bytes(h_resp.into_body(), 1024 * 1024).await.unwrap();
        let h_str = String::from_utf8_lossy(&h_bytes);
        assert!(!h_str.contains("httpUrl"));
        assert!(!h_str.contains("indexerUrl"));
        assert!(!h_str.contains("archiveUrl"));
        assert!(!h_str.contains("secret_should_never_show"));

        // 2. Oversized batch (>500) returns 400
        let items: Vec<Value> = (0..501)
            .map(|i| json!({"jsonrpc":"2.0","id":i,"method":"getSlot"}))
            .collect();
        let b_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(serde_json::to_vec(&items).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(b_resp.status(), StatusCode::BAD_REQUEST);

        // 3. X-PAYMENT fallback & non-UTF-8 payment header rejected explicitly with 402
        let x_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .header("x-payment", "not-valid-base64!!!")
                    .body(axum::body::Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"getSlot"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(x_resp.status(), StatusCode::PAYMENT_REQUIRED);

        let non_utf8 = HeaderValue::from_bytes(&[0xff, 0xfe, 0xfd]).unwrap();
        let u_resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .header(HEADER_PAYMENT_SIGNATURE, non_utf8)
                    .body(axum::body::Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"getSlot"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(u_resp.status(), StatusCode::PAYMENT_REQUIRED);
        let u_bytes = axum::body::to_bytes(u_resp.into_body(), 1024 * 1024).await.unwrap();
        assert!(String::from_utf8_lossy(&u_bytes).contains("non-UTF-8"));

        // 4. Non-ASCII 64-byte EVM topic in verify_erc20_transfer_receipt does not panic
        let receipt = json!({
            "status": "0x1",
            "logs": [{
                "address": "0xf761f24d99df4717de6ba8d5543b39440a6b726b",
                "topics": [
                    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                    format!("0x{}", "é".repeat(32)),
                    "0x0000000000000000000000008a193833b5a78db53e70e3a4a4f9bbb5975f3fc1"
                ],
                "data": "0x100"
            }]
        });
        assert!(
            crate::facilitator::verify_erc20_transfer_receipt(
                &receipt,
                "0xF761f24d99Df4717DE6ba8d5543b39440a6B726b",
                "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1",
                1
            )
            .is_err()
        );

        let _ = std::fs::remove_file(&snap_path);
    }

    #[tokio::test]
    async fn fleet_auth_routes_reads_to_local_leaf_first_and_das_or_errors_to_indexer() {
        use axum::routing::post;
        use std::sync::atomic::AtomicU64;

        let leaf_hits = Arc::new(AtomicU64::new(0));
        let idx_hits = Arc::new(AtomicU64::new(0));

        let lh = leaf_hits.clone();
        let leaf_app = Router::new().route(
            "/",
            post(move |Json(req): Json<holo_common::rpc::JsonRpcRequest>| {
                let lh = lh.clone();
                async move {
                    lh.fetch_add(1, Ordering::SeqCst);
                    if req.method == "getUnsupportedLocal" {
                        Json(json!({"jsonrpc":"2.0","id":req.id,"error":{"code":-32601,"message":"method not found"}}))
                    } else {
                        Json(json!({"jsonrpc":"2.0","id":req.id,"result":481_050_000u64}))
                    }
                }
            }),
        );
        let leaf_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let leaf_url = format!("http://{}", leaf_l.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(leaf_l, leaf_app).await;
        });

        let ih = idx_hits.clone();
        let idx_app = Router::new().route(
            "/",
            post(move |Json(req): Json<holo_common::rpc::JsonRpcRequest>| {
                let ih = ih.clone();
                async move {
                    ih.fetch_add(1, Ordering::SeqCst);
                    Json(json!({"jsonrpc":"2.0","id":req.id,"result":{"source":"indexer","method":req.method}}))
                }
            }),
        );
        let idx_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let idx_url = format!("http://{}", idx_l.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(idx_l, idx_app).await;
        });

        let snap_path = format!("/tmp/holo-gw-leaf-first-{}.json", uuid::Uuid::new_v4().simple());
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = snap_path.clone();
        cfg.leaf_urls = vec![leaf_url];
        cfg.indexer_url = idx_url;
        cfg.fleet_token = Some("fleet-tok-123".into());
        let state = AppState::new(cfg);
        let app = Router::new()
            .route("/", post(handle_rpc_post))
            .with_state(state.clone());

        // 1. Standard getSlot hits local leaf first (0 indexer hits)
        let r1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .header("authorization", "Bearer fleet-tok-123")
                    .body(axum::body::Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"getSlot"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(r1.headers().get("x-holosol-caller").unwrap(), "stacc-fleet");
        let Json(metrics) = handle_metrics(State(state.clone())).await;
        let used = &metrics["internalUsage"]["unnamed"];
        assert_eq!(used["calls"], 1);
        assert!(used["bytesIn"].as_u64().unwrap() > 0 && used["bytesOut"].as_u64().unwrap() > 0);
        assert_eq!(r1.headers().get("x-holosol-plane").unwrap(), "plane1-leaf");
        assert_eq!(leaf_hits.load(Ordering::SeqCst), 1);
        assert_eq!(idx_hits.load(Ordering::SeqCst), 0);

        // 2. DAS getAsset routes directly to indexer without hitting local leaf
        let r2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .header("authorization", "Bearer fleet-tok-123")
                    .body(axum::body::Body::from(r#"{"jsonrpc":"2.0","id":2,"method":"getAsset","params":{"id":"abc"}}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r2.status(), StatusCode::OK);
        assert_eq!(r2.headers().get("x-holosol-plane").unwrap(), "plane2-indexer");
        assert_eq!(leaf_hits.load(Ordering::SeqCst), 1);
        assert_eq!(idx_hits.load(Ordering::SeqCst), 1);

        // 3. Leaf -32601 error transparently falls back to indexer
        let r3 = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .header("authorization", "Bearer fleet-tok-123")
                    .body(axum::body::Body::from(r#"{"jsonrpc":"2.0","id":3,"method":"getUnsupportedLocal"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r3.status(), StatusCode::OK);
        assert_eq!(r3.headers().get("x-holosol-plane").unwrap(), "plane1-fallback");
        assert_eq!(leaf_hits.load(Ordering::SeqCst), 2);
        assert_eq!(idx_hits.load(Ordering::SeqCst), 2);

        let _ = std::fs::remove_file(&snap_path);
    }

    #[tokio::test]
    async fn upstream_429_and_503_automatically_fail_over_without_returning_429() {
        use axum::routing::post;

        let bad_leaf = Router::new().route(
            "/",
            post(|| async { (StatusCode::TOO_MANY_REQUESTS, "rate limited") }),
        );
        let bad_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bad_url = format!("http://{}", bad_l.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(bad_l, bad_leaf).await;
        });

        let good_leaf = Router::new().route(
            "/",
            post(|Json(req): Json<holo_common::rpc::JsonRpcRequest>| async move {
                Json(json!({"jsonrpc":"2.0","id":req.id,"result":481_060_000u64}))
            }),
        );
        let good_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let good_url = format!("http://{}", good_l.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(good_l, good_leaf).await;
        });

        let snap_path = format!("/tmp/holo-gw-429-failover-{}.json", uuid::Uuid::new_v4().simple());
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = snap_path.clone();
        cfg.leaf_urls = vec![bad_url, good_url];
        cfg.fleet_token = Some("fleet-tok-429".into());
        let state = AppState::new(cfg);
        // Pin index 0 (bad_429_url) as primary healthy leaf so attempt 0 ALWAYS hits HTTP 429 first
        if let Some(mut lh0) = state.leaf_health.get_mut(&0) {
            lh0.healthy = true;
            lh0.slot = 481_060_000;
        }
        if let Some(mut lh1) = state.leaf_health.get_mut(&1) {
            lh1.healthy = false;
        }
        let app = Router::new()
            .route("/", post(handle_rpc_post))
            .with_state(state);

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .header("authorization", "Bearer fleet-tok-429")
                    .body(axum::body::Body::from(r#"{"jsonrpc":"2.0","id":9,"method":"getSlot"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get("x-holosol-plane").unwrap(), "plane1-failover");
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["result"], 481_060_000u64);

        let _ = std::fs::remove_file(&snap_path);
    }
}
