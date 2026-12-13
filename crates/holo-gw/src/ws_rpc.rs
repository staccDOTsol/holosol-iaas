//! Solana WebSocket (`wss://`) Proxy over x402 v2.
//!
//! Supports:
//! 1. Handshake auth via `?api-key=`, `Authorization: Bearer`, `?ticket=` (from `POST /x402/ws-ticket`),
//!    `PAYMENT-SIGNATURE` header (Node/Rust/Agents), OR `Sec-WebSocket-Protocol: solana-x402-v2, x402.<b64url>` (browsers!).
//! 2. Returns `HTTP 402 Payment Required` + `PAYMENT-REQUIRED` header BEFORE `101 Switching Protocols` if unpaid.
//! 3. Continuously meters subscription opens (5 cr) + egress bytes (1 cr per 64 KiB) + notification frames (1 cr per 100).
//! 4. Seamless mid-stream re-up with ZERO dropped subscriptions:
//!    - Emits `{"jsonrpc":"2.0","method":"x402PaymentRequired","params":{...}}` when credits dip below threshold.
//!    - Handles client `{"jsonrpc":"2.0","id":...,"method":"x402PaymentSubmit","params":{"paymentPayload":{...}}}` in-band!
//!    - Closes with RFC 6455 private close code `4402` if grace period expires unpaid.

use crate::{
    facilitator::{build_rpc_payment_required, outcome_to_payment_response, verify_and_settle},
    state::AppState,
};
use axum::{
    Json,
    extract::{
        Query, State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use holo_common::x402::{
    HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE,
    JSONRPC_ERR_PAYMENT_REQUIRED, PaymentPayload, WS_CLOSE_PAYMENT_REQUIRED, WS_SUBPROTOCOL_V2,
    decode_header_json, encode_header_json, extract_ws_subprotocol_payload,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tokio_tungstenite::tungstenite::Message as TungMsg;
use tracing::{info, warn};

#[derive(Debug, Default, Deserialize)]
pub struct WsQuery {
    #[serde(rename = "api-key")]
    pub api_key: Option<String>,
    pub key: Option<String>,
    pub ticket: Option<String>,
}

pub async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Response {
    // 1. Resolve API key via ticket / query / Authorization / PAYMENT-SIGNATURE / Sec-WebSocket-Protocol
    let mut active_key: Option<String> = query
        .api_key
        .clone()
        .or(query.key.clone())
        .or_else(|| {
            headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|a| a.strip_prefix("Bearer ").or_else(|| a.strip_prefix("bearer ")))
                .map(|s| s.trim().to_string())
        });

    // Browser one-shot ticket from `POST /x402/ws-ticket`
    if active_key.is_none()
        && let Some(ticket) = &query.ticket
        && let Some((_, t)) = state.ws_tickets.remove(ticket)
        && t.expires_at_unix >= chrono::Utc::now().timestamp()
    {
        active_key = Some(t.api_key);
    }

    // Extract inline x402 PAYMENT-SIGNATURE either from HTTP header or `Sec-WebSocket-Protocol`
    let mut payment_resp_hdr: Option<String> = None;
    let inline_x402_b64 = headers
        .get(HEADER_PAYMENT_SIGNATURE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .or_else(|| {
            headers
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok())
                .and_then(extract_ws_subprotocol_payload)
        });

    if let Some(b64) = inline_x402_b64 {
        match decode_header_json::<PaymentPayload>(&b64) {
            Ok(pay) => match verify_and_settle(&state, &pay, 0, None).await {
                Ok(outcome) => {
                    active_key = Some(outcome.api_key.clone());
                    let pr = outcome_to_payment_response(&outcome);
                    payment_resp_hdr = encode_header_json(&pr).ok();
                }
                Err(e) => return ws_402(&state, Some(e)),
            },
            Err(e) => return ws_402(&state, Some(format!("invalid x402 WS payload: {e}"))),
        }
    }

    let Some(api_key) = active_key else {
        return ws_402(
            &state,
            Some("Provide ?api-key=, ?ticket=, PAYMENT-SIGNATURE, or Sec-WebSocket-Protocol x402.<b64url>".into()),
        );
    };

    let bal = state.tenants.get(&api_key).map(|t| t.credits).unwrap_or(0);
    if bal < 1 {
        return ws_402(&state, Some("insufficient credits to open Solana WebSocket".into()));
    }

    state
        .metrics
        .total_ws_connections
        .fetch_add(1, Ordering::Relaxed);

    let has_v2_subproto = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').any(|p| p.trim() == WS_SUBPROTOCOL_V2))
        .unwrap_or(false);

    let ws_builder = if has_v2_subproto {
        ws.protocols([WS_SUBPROTOCOL_V2])
    } else {
        ws
    };

    let mut resp = ws_builder.on_upgrade(move |socket| run_ws_session(socket, state, api_key));
    if let Some(hdr) = payment_resp_hdr
        && let Ok(hv) = HeaderValue::from_str(&hdr)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_RESPONSE, hv);
    }
    resp
}

fn ws_402(state: &AppState, err: Option<String>) -> Response {
    state
        .metrics
        .total_402_challenges
        .fetch_add(1, Ordering::Relaxed);
    let pr = build_rpc_payment_required(
        state,
        "/ws",
        "Solana WebSocket subscription stream (x402 v2)".into(),
        5,
        err,
    );
    let mut resp = (
        StatusCode::PAYMENT_REQUIRED,
        Json(json!({
            "error": pr.error,
            "paymentRequired": pr,
            "wares": crate::wares::wares_for_context(state, "ws"),
        })),
    )
        .into_response();
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
    resp
}

async fn run_ws_session(mut client_ws: WebSocket, state: Arc<AppState>, api_key: String) {
    let _ws_guard = state.stream_hub.track_ws_connection();
    let upstream_url = state.pick_leaf_ws(Some(&api_key));
    let upstream = match tokio_tungstenite::connect_async(&upstream_url).await {
        Ok((stream, _)) => stream,
        Err(e) => {
            warn!(url = %upstream_url, error = %e, "upstream Solana WS connect failed");
            let _ = client_ws
                .send(Message::Text(
                    json!({"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"upstream WS unavailable"}})
                        .to_string()
                        .into(),
                ))
                .await;
            let _ = client_ws.close().await;
            return;
        }
    };

    let (mut up_sink, mut up_stream) = upstream.split();
    let mut frame_counter: u64 = 0;
    let mut byte_accumulator: usize = 0;
    let mut grace_started: Option<Instant> = None;
    let grace_limit = Duration::from_secs(30);
    let low_balance_warn_threshold: u64 = 25;
    let mut warned_low = false;

    info!(api_key = %api_key, upstream = %upstream_url, "x402 Solana WS session established");

    loop {
        tokio::select! {
            // Client -> Upstream (intercepts `x402PaymentSubmit` in-band!)
            maybe_client = client_ws.recv() => {
                let Some(Ok(msg)) = maybe_client else {
                    break;
                };
                match msg {
                    Message::Text(txt) => {
                        if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                            let method = val.get("method").and_then(|m| m.as_str()).unwrap_or("");

                            // In-band x402 mid-stream top-up (zero dropped subscriptions!)
                            if method == "x402PaymentSubmit" {
                                let id = val.get("id").cloned().unwrap_or(Value::Null);
                                let pay_val = val
                                    .get("params")
                                    .and_then(|p| p.get("paymentPayload").or(Some(p)))
                                    .cloned()
                                    .unwrap_or(Value::Null);
                                match serde_json::from_value::<PaymentPayload>(pay_val) {
                                    Ok(pay) => match verify_and_settle(&state, &pay, 0, None).await {
                                        Ok(outcome) => {
                                            // If payer topped up a different key, mirror balance into active session
                                            if outcome.api_key != api_key
                                                && let Some(mut dest) = state.tenants.get_mut(&api_key)
                                            {
                                                dest.credits = dest.credits.saturating_add(outcome.credits_remaining);
                                            }
                                            grace_started = None;
                                            warned_low = false;
                                            let bal = state.tenants.get(&api_key).map(|t| t.credits).unwrap_or(outcome.credits_remaining);
                                            let ack = json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": {
                                                    "creditsRemaining": bal,
                                                    "paymentResponse": outcome_to_payment_response(&outcome),
                                                }
                                            });
                                            if client_ws.send(Message::Text(ack.to_string().into())).await.is_err() {
                                                break;
                                            }
                                        }
                                        Err(e) => {
                                            let err_msg = json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "error": { "code": JSONRPC_ERR_PAYMENT_REQUIRED, "message": e }
                                            });
                                            let _ = client_ws.send(Message::Text(err_msg.to_string().into())).await;
                                        }
                                    },
                                    Err(e) => {
                                        let err_msg = json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "error": { "code": -32602, "message": format!("invalid paymentPayload: {e}") }
                                        });
                                        let _ = client_ws.send(Message::Text(err_msg.to_string().into())).await;
                                    }
                                }
                                continue;
                            }

                            // Charge 5 credits to open a subscription (`*Subscribe`)
                            if method.ends_with("Subscribe") {
                                match state.try_debit(&api_key, 5) {
                                    Ok(rem) => {
                                        if rem <= low_balance_warn_threshold && !warned_low {
                                            warned_low = true;
                                            let _ = send_ws_payment_warning(&mut client_ws, &state, rem, 30).await;
                                        }
                                    }
                                    Err(rem) => {
                                        let id = val.get("id").cloned().unwrap_or(Value::Null);
                                        let pr = build_rpc_payment_required(
                                            &state,
                                            "/ws",
                                            format!("Open {method} subscription (5 credits)"),
                                            5,
                                            Some("insufficient credits for subscription".into()),
                                        );
                                        let err = json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "error": {
                                                "code": JSONRPC_ERR_PAYMENT_REQUIRED,
                                                "message": "Payment Required",
                                                "data": { "creditsRemaining": rem, "paymentRequired": pr }
                                            }
                                        });
                                        let _ = client_ws.send(Message::Text(err.to_string().into())).await;
                                        continue;
                                    }
                                }
                            }
                        }

                        if up_sink.send(TungMsg::Text(txt.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Message::Binary(b) => {
                        if up_sink.send(TungMsg::Binary(b)).await.is_err() {
                            break;
                        }
                    }
                    Message::Ping(p) => {
                        let _ = up_sink.send(TungMsg::Ping(p)).await;
                    }
                    Message::Pong(p) => {
                        let _ = up_sink.send(TungMsg::Pong(p)).await;
                    }
                    Message::Close(_) => break,
                }
            }

            // Upstream -> Client (meter egress bytes & notification count)
            maybe_up = up_stream.next() => {
                let Some(Ok(up_msg)) = maybe_up else {
                    break;
                };
                match up_msg {
                    TungMsg::Text(txt) => {
                        frame_counter += 1;
                        byte_accumulator += txt.len();
                        let mut due_credits = 0u64;
                        if frame_counter % 100 == 0 {
                            due_credits += 1;
                        }
                        if byte_accumulator >= 65_536 {
                            due_credits += (byte_accumulator / 65_536) as u64;
                            byte_accumulator %= 65_536;
                        }
                        if due_credits > 0 {
                            match state.try_debit(&api_key, due_credits) {
                                Ok(rem) => {
                                    grace_started = None;
                                    if rem <= low_balance_warn_threshold && !warned_low {
                                        warned_low = true;
                                        let _ = send_ws_payment_warning(&mut client_ws, &state, rem, 30).await;
                                    }
                                }
                                Err(rem) => {
                                    let started = *grace_started.get_or_insert_with(Instant::now);
                                    if !warned_low {
                                        warned_low = true;
                                        let _ = send_ws_payment_warning(&mut client_ws, &state, rem, 30).await;
                                    }
                                    if started.elapsed() >= grace_limit {
                                        let _ = client_ws
                                            .send(Message::Text(
                                                json!({"jsonrpc":"2.0","id":null,"error":{"code":JSONRPC_ERR_PAYMENT_REQUIRED,"message":"Credits exhausted; reconnect or top up via x402"}})
                                                    .to_string()
                                                    .into(),
                                            ))
                                            .await;
                                        let _ = client_ws
                                            .send(Message::Close(Some(CloseFrame {
                                                code: WS_CLOSE_PAYMENT_REQUIRED,
                                                reason: "Payment Required (x402)".into(),
                                            })))
                                            .await;
                                        break;
                                    }
                                }
                            }
                        }
                        if client_ws.send(Message::Text(txt.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    TungMsg::Binary(b) => {
                        if client_ws.send(Message::Binary(b)).await.is_err() {
                            break;
                        }
                    }
                    TungMsg::Ping(p) => {
                        let _ = client_ws.send(Message::Ping(p)).await;
                    }
                    TungMsg::Pong(p) => {
                        let _ = client_ws.send(Message::Pong(p)).await;
                    }
                    TungMsg::Close(_) => break,
                    _ => {}
                }
            }
        }
    }
}

async fn send_ws_payment_warning(
    ws: &mut WebSocket,
    state: &AppState,
    credits_remaining: u64,
    grace_seconds: u64,
) -> Result<(), axum::Error> {
    let pr = build_rpc_payment_required(
        state,
        "/ws",
        "In-band Holosol WS session top-up".into(),
        state.cfg.session_topup_credits,
        Some("Low credits — submit x402PaymentSubmit to avoid close 4402".into()),
    );
    let notif = json!({
        "jsonrpc": "2.0",
        "method": "x402PaymentRequired",
        "params": {
            "graceSeconds": grace_seconds,
            "creditsRemaining": credits_remaining,
            "paymentRequired": pr,
        }
    });
    ws.send(Message::Text(notif.to_string().into())).await
}
