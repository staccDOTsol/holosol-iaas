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
        JsonRpcPayload, admission_floor_credits, dynamic_execution_credits, jsonrpc_error,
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

/// Main Solana JSON-RPC 2.0 HTTP entrypoint (`POST /`) with x402 v2 + dynamic per-call cost metering.
pub async fn handle_rpc_post(
    State(state): State<Arc<AppState>>,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state
        .metrics
        .total_http_requests
        .fetch_add(1, Ordering::Relaxed);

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

    let admission_floor = admission_floor_credits(&payload);
    let methods_summary = payload.summary_methods();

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
    // If this is a `sendTransaction` whose wire tx ALREADY includes a SOL/USDC transfer
    // to Holosol's treasury, auto-credit 80% to the signer's wallet + 20% to `app:<name>`!
    let app_bucket = query.app_bucket_key();
    let mut tip_credits_minted: u64 = 0;
    let mut tip_user_session: Option<String> = None;

    if let Some((payer, total_credits, tx_sig)) =
        detect_sendtx_piggyback_tip(&state, &payload)
    {
        if !state.settled_txs.contains_key(&tx_sig) && total_credits >= admission_floor {
            state
                .settled_txs
                .insert(tx_sig.clone(), chrono::Utc::now().timestamp());
            let app_share = if app_bucket.is_some() {
                total_credits / 5 // 20% kickback to dApp's anonymous read pool!
            } else {
                0
            };
            let user_share = total_credits.saturating_sub(app_share);
            state
                .metrics
                .tip_credits_minted
                .fetch_add(total_credits, Ordering::Relaxed);
            let (user_key, _) = state.credit_wallet(&payer, user_share);
            if let Some(ref app_k) = app_bucket
                && app_share > 0
            {
                let _ = state.credit_wallet(app_k, app_share);
            }
            tip_credits_minted = total_credits;
            tip_user_session = Some(user_key.clone());
            if active_key.is_none() {
                active_key = Some(user_key);
            }
        }
    }

    // If visitor has no personal key yet, allow fallback to dApp's `?app=<name>` kickback pool!
    if active_key.is_none()
        && let Some(ref app_k) = app_bucket
        && let Some(app_wallet_key) = state.wallet_to_key.get(app_k).map(|v| v.value().clone())
        && state.tenants.get(&app_wallet_key).map(|t| t.credits >= admission_floor).unwrap_or(false)
    {
        active_key = Some(app_wallet_key);
    }

    // Step 2: Check whether caller attached `PAYMENT-SIGNATURE` (voucher / exact Solana / exact NOFLOWERS)
    let mut settlement_resp: Option<PaymentResponse> = None;
    let mut paid_via_x402 = false;

    if let Some(sig_hdr) = headers
        .get(HEADER_PAYMENT_SIGNATURE)
        .and_then(|v| v.to_str().ok())
    {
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
    let mut pre_reserved = admission_floor;
    if !paid_via_x402 {
        let Some(ref k) = active_key else {
            return build_402_response(
                &state,
                payload.first_id(),
                admission_floor,
                0,
                &methods_summary,
                Some("PAYMENT-SIGNATURE header or funded API key required".into()),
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
    } else {
        pre_reserved = admission_floor;
    }

    // Step 4: Execute across Planes 1–4 and measure ACTUAL execution work (elapsed_us + response_bytes + cache_hit)
    let t0 = Instant::now();
    let routed = dispatch_rpc_payload(&state, &payload, active_key.as_deref()).await;
    let elapsed_us = t0.elapsed().as_micros() as u64;
    let resp_bytes = routed.body.len();

    let actual_cost =
        dynamic_execution_credits(admission_floor, elapsed_us, resp_bytes, routed.cache_hit);

    // Step 5: Reconcile actual execution cost vs pre-reserved admission floor
    let mut credits_remaining = 0u64;
    if let Some(ref k) = active_key {
        if actual_cost > pre_reserved {
            let extra = actual_cost - pre_reserved;
            // Best-effort debit of actual execution overage (never fails a completed call; drains down to 0)
            if let Some(mut rec) = state.tenants.get_mut(k) {
                let take = extra.min(rec.credits);
                rec.credits -= take;
                rec.total_credits_spent += take;
                credits_remaining = rec.credits;
                drop(rec);
                state
                    .metrics
                    .total_credits_spent
                    .fetch_add(take, Ordering::Relaxed);
            }
        } else {
            let refund = pre_reserved - actual_cost;
            if let Some(mut rec) = state.tenants.get_mut(k) {
                rec.credits += refund;
                rec.total_credits_spent = rec.total_credits_spent.saturating_sub(refund);
                credits_remaining = rec.credits;
                drop(rec);
                state.metrics.sub_credits_spent(refund);
            }
        }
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
    let pr = build_rpc_payment_required(
        state,
        "/",
        format!("Solana JSON-RPC ({methods_summary}, min {credits_required} cr; dynamically metered)"),
        credits_required,
        error_msg,
    );
    let body = payment_required_jsonrpc_body(rpc_id, credits_required, credits_remaining, &pr);
    let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(body)).into_response();
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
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
        .evm_upstreams
        .keys()
        .map(|chain| (chain.clone(), json!(format!("{base}/evm/{chain}"))))
        .collect();
    Json(json!({
        "x402Version": 2,
        "menu": pricing_menu_json(state.cfg.micro_usdc_per_credit, state.cfg.lamports_per_credit),
        "evmEndpoints": evm_endpoints,
        "evmMenu": holo_common::evm::evm_pricing_menu_json(state.cfg.micro_usdc_per_credit, state.cfg.lamports_per_credit),
        "dynamicCostFormula": "cache_hit ? 1 : clamp(admission_floor + floor(resp_bytes / 131072) + floor(exec_us / 25000), 1, 500)",
        "dedicatedNodeMicroUsdc": state.cfg.dedicated_node_micro_usdc,
        "feePayer": state.fee_payer_pubkey,
        "escrowProgram": state.cfg.escrow_program,
        "acceptedRails": sample_pr.accepts,
        "agentGuide": crate::facilitator::build_agent_guide(&state),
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
        let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(json!({ "paymentRequired": pr }))).into_response();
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
        Err(e) => (StatusCode::PAYMENT_REQUIRED, Json(json!({ "error": e }))).into_response(),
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
        let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(json!({ "paymentRequired": pr }))).into_response();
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
        let mut resp = (StatusCode::PAYMENT_REQUIRED, Json(json!({ "paymentRequired": pr }))).into_response();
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

pub async fn handle_health(State(state): State<Arc<AppState>>) -> Json<Value> {
    let leaves: Vec<Value> = state
        .leaf_health
        .iter()
        .map(|e| {
            json!({
                "index": *e.key(),
                "httpUrl": e.http_url,
                "healthy": e.healthy,
                "slot": e.slot,
                "rttMs": e.last_rtt_ms,
            })
        })
        .collect();
    let evm_chains: Vec<&String> = state.evm_upstreams.keys().collect();
    Json(json!({
        "status": "ok",
        "feePayer": state.fee_payer_pubkey,
        "leaves": leaves,
        "evmChains": evm_chains,
        "indexerUrl": state.cfg.indexer_url,
        "archiveUrl": state.cfg.archive_endpoint(),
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
    let mut tenant_credits_spent_sum: u64 = 0;
    for t in state.tenants.iter() {
        total_credits_remaining = total_credits_remaining.saturating_add(t.credits);
        tenant_credits_spent_sum = tenant_credits_spent_sum.saturating_add(t.total_credits_spent);
    }
    let total_credits_spent = m
        .total_credits_spent
        .load(Ordering::Relaxed)
        .max(tenant_credits_spent_sum);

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

    Json(json!({
        "httpRequests": http_reqs,
        "wsConnections": m.total_ws_connections.load(Ordering::Relaxed),
        "x402Challenges": m.total_402_challenges.load(Ordering::Relaxed),
        "x402Settlements": m.total_x402_settlements.load(Ordering::Relaxed),
        "cacheHits": cache_hits,
        "cacheHitRatePct": cache_hit_rate_pct,
        "plane1Leaf": m.total_plane1_leaf.load(Ordering::Relaxed),
        "plane2Indexer": m.total_plane2_indexer.load(Ordering::Relaxed),
        "plane3Archive": m.total_plane3_archive.load(Ordering::Relaxed),
        "plane4SendTx": m.total_plane4_sendtx.load(Ordering::Relaxed),
        "evmRequests": m.total_evm_requests.load(Ordering::Relaxed),
        "evmCacheHits": m.total_evm_cache_hits.load(Ordering::Relaxed),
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
    }))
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
    let now = chrono::Utc::now().timestamp();
    let mut entry = state
        .tenants
        .entry(key.clone())
        .or_insert(crate::state::TenantRecord {
            api_key: key.clone(),
            owner_wallet: req.owner_wallet.clone(),
            credits: 0,
            total_requests: 0,
            total_credits_spent: 0,
            dedicated_leaf_http: None,
            dedicated_leaf_ws: None,
            dedicated_evm_http: Default::default(),
            dedicated_node_id: None,
            created_at_unix: now,
        });
    entry.credits = entry.credits.saturating_add(req.credits);
    let rec = entry.clone();
    drop(entry);
    if let Some(w) = req.owner_wallet {
        state.wallet_to_key.insert(w, key);
    }
    state.save_snapshot();
    (StatusCode::OK, Json(rec)).into_response()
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
        let voucher_pay = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: pr.accepts[0].clone(),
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
            accepted: pr.accepts[4].clone(),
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
}
