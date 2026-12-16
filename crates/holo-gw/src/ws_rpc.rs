//! Solana WebSocket (`wss://`) Proxy over x402 v2.
//!
//! Supports:
//! 1. Handshake auth via `?api-key=`, `Authorization: Bearer`, `?ticket=` (from `POST /x402/ws-ticket`),
//!    `PAYMENT-SIGNATURE` header (Node/Rust/Agents), OR `Sec-WebSocket-Protocol: solana-x402-v2, x402.<b64url>` (browsers!).
//! 2. Returns `HTTP 402 Payment Required` + `PAYMENT-REQUIRED` header BEFORE `101 Switching Protocols` if unpaid.
//! 3. Continuously meters subscription opens (5 cr) + bytes in both directions (1 cr per started 64 KiB) + notification frames (1 cr per 100).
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
    body::Body,
    extract::{
        Query, State,
        ws::{
            CloseFrame, Message, WebSocket, WebSocketUpgrade,
            rejection::WebSocketUpgradeRejection,
        },
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use holo_common::{
    pricing::StreamUsage,
    rpc::{ZERO_SDK_CLAIM_URL, format_zero_sdk_unlock_message},
    x402::{
        HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE,
        JSONRPC_ERR_PAYMENT_REQUIRED, PaymentPayload, WS_CLOSE_PAYMENT_REQUIRED, WS_SUBPROTOCOL_V2,
        decode_header_json, encode_header_json, extract_ws_subprotocol_payload,
    },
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
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    method: Method,
    State(state): State<Arc<AppState>>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Response {
    // Plain non-WebSocket GET/HEAD / (browsers, WhatsApp/Twitter link previews, agents, curl):
    // return rich 200 OG HTML or JSON discovery + live 2-slot wares parlay instead of 400!
    let Ok(ws) = ws else {
        return handle_plain_root_discovery(&state, &method, &headers);
    };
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
    let unlock_msg = format_zero_sdk_unlock_message(
        err.as_deref(),
        "solana",
        &state.cfg.pay_to_sol,
        &state.cfg.pay_to_evm,
    );
    let pr = build_rpc_payment_required(
        state,
        "/ws",
        "Solana WebSocket subscription stream (x402 v2)".into(),
        5,
        Some(unlock_msg.clone()),
    );
    let mut resp = (
        StatusCode::PAYMENT_REQUIRED,
        Json(json!({
            "error": pr.error,
            "message": unlock_msg,
            "zeroSdkClaim": ZERO_SDK_CLAIM_URL,
            "paymentRequired": pr,
            "wares": crate::wares::wares_for_context(state, "ws"),
        })),
    )
        .into_response();
    resp.headers_mut().insert(
        "x-holosol-claim",
        HeaderValue::from_static(ZERO_SDK_CLAIM_URL),
    );
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
    resp
}

/// Pays for WebSocket usage. `None` when nothing is due, `Some(Err(balance))` when the balance is short:
/// the debt is kept and the session's grace period decides when to close.
fn pay_ws_usage(
    state: &AppState,
    api_key: &str,
    usage: &mut StreamUsage,
    bytes: usize,
    messages: u64,
) -> Option<Result<u64, u64>> {
    let due = usage.add(bytes as u64, messages);
    if due == 0 {
        return None;
    }
    let paid = state.try_debit(api_key, due);
    if paid.is_ok() {
        usage.mark_paid(due);
    }
    Some(paid)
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
    let mut usage = StreamUsage::default();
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
                        pay_ws_usage(&state, &api_key, &mut usage, txt.len(), 0);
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
                                        let unlock_msg = format_zero_sdk_unlock_message(
                                            Some("insufficient credits for subscription"),
                                            "solana",
                                            &state.cfg.pay_to_sol,
                                            &state.cfg.pay_to_evm,
                                        );
                                        let pr = build_rpc_payment_required(
                                            &state,
                                            "/ws",
                                            format!("Open {method} subscription (5 credits)"),
                                            5,
                                            Some(unlock_msg.clone()),
                                        );
                                        let err = json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "error": {
                                                "code": JSONRPC_ERR_PAYMENT_REQUIRED,
                                                "message": unlock_msg,
                                                "data": { "creditsRemaining": rem, "zeroSdkClaimEndpoint": ZERO_SDK_CLAIM_URL, "paymentRequired": pr }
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
                        pay_ws_usage(&state, &api_key, &mut usage, b.len(), 0);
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
                        if let Some(paid) = pay_ws_usage(&state, &api_key, &mut usage, txt.len(), 1) {
                            match paid {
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
                        pay_ws_usage(&state, &api_key, &mut usage, b.len(), 1);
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

fn prefers_html_preview(headers: &HeaderMap) -> bool {
    let accept = headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if accept.contains("application/json") && !accept.contains("text/html") {
        return false;
    }
    if accept.contains("text/html") {
        return true;
    }
    let ua = headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    ua.contains("whatsapp")
        || ua.contains("twitterbot")
        || ua.contains("discordbot")
        || ua.contains("telegrambot")
        || ua.contains("slackbot")
        || ua.contains("facebookexternalhit")
}

fn handle_plain_root_discovery(state: &AppState, method: &Method, headers: &HeaderMap) -> Response {
    let live_slot = state
        .leaf_health
        .iter()
        .filter(|e| e.healthy)
        .map(|e| e.slot)
        .max()
        .unwrap_or(0);
    let node_id = &state.cfg.node_id;
    let region = state.cfg.node_region_label();
    let base = state.cfg.public_url.trim_end_matches('/');

    if prefers_html_preview(headers) {
        let html = format!(
            r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Holosol SuperRPC ({node_id} · {region})</title>
<meta name="description" content="Bare-metal Solana + 13 EVM chain x402 v2 SuperRPC, compact mainnet snapshots, and verifiable AI agent arena. Zero signup, pay per call or Zero-SDK /x402/claim.">
<meta property="og:title" content="Holosol SuperRPC ({node_id})">
<meta property="og:description" content="Live slot {live_slot} · 14 chains · 100x+ limits · Compact snapshots · x402 v2 & Zero-SDK /x402/claim">
<meta property="og:image" content="https://holosol.xyz/og.png?v=2">
<meta property="og:url" content="https://holosol.xyz">
<meta name="twitter:card" content="summary_large_image">
<link rel="payment" href="https://holosol.xyz/.well-known/x402.json">
<link rel="mcp" href="https://holosol.xyz/mcp">
<link rel="llms" href="https://holosol.xyz/llms.txt">
<style>body{{margin:0;background:#070a0f;color:#eef3fb;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;display:grid;place-items:center;min-height:100vh}}main{{max-width:560px;padding:28px;border:1px solid #1e2a3a;border-radius:14px;background:#0c121b}}h1{{margin:0 0 8px;font-size:20px}}p{{margin:6px 0;color:#9fb0c7;font-size:13px}}code{{background:#131d2b;padding:3px 6px;border-radius:6px;color:#7cf5b5}}a.cta{{display:inline-block;margin-top:14px;padding:10px 16px;border-radius:8px;background:#19d27c;color:#05110b;font-weight:700;text-decoration:none}}</style>
</head><body><main>
<h1>{node_id} · {region}</h1>
<p>LIVE SLOT <code>{live_slot}</code> · STATUS <code>OK</code> · x402 v2 + ZERO-SDK</p>
<p>RPC: <code>POST {base}/</code> · Snapshots: <code>{base}/snapshots/latest.json</code></p>
<p>Local bridge: <code>curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module</code></p>
<a class="cta" href="https://holosol.xyz">Open Holosol SuperRPC &amp; Arena →</a>
</main></body></html>"#
        );
        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(html)
        };
        let mut resp = Response::new(body);
        *resp.status_mut() = StatusCode::OK;
        resp.headers_mut().insert(
            "content-type",
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        resp.headers_mut()
            .insert("vary", HeaderValue::from_static("Accept"));
        return resp;
    }

    let payload = json!({
        "status": "ok",
        "node": node_id,
        "region": region,
        "slot": live_slot,
        "protocol": "x402-v2",
        "rpcEndpoint": format!("{base}/"),
        "wsEndpoint": format!("{}/ws", base.replace("https://", "wss://").replace("http://", "ws://")),
        "genesisEndpoint": format!("{base}/genesis.tar.bz2"),
        // Only advertise a snapshot download when one is actually published on this node.
        "snapshotEndpoint": if crate::snapshots::any_snapshot_published(&state.cfg.snapshots_dir) {
            Value::String(format!("{base}/snapshot.tar.bz2"))
        } else {
            Value::Null
        },
        "snapshotsManifest": format!("{base}/snapshots/latest.json"),
        "zeroSdkClaim": "https://holosol.xyz/x402/claim",
        "proxyCommand": "curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module",
        "discovery": "https://holosol.xyz/.well-known/x402.json",
        "mcp": "https://holosol.xyz/mcp",
        "arena": "https://holosol.xyz/api/x402/arena",
        "wares": crate::wares::wares_for_context(state, "solana"),
    });
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(serde_json::to_vec(&payload).unwrap_or_default())
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert(
        "content-type",
        HeaderValue::from_static("application/json"),
    );
    resp.headers_mut()
        .insert("vary", HeaderValue::from_static("Accept"));
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Router, routing::get};
    use clap::Parser;
    use http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn plain_get_root_returns_200_html_or_json_wares_instead_of_400() {
        let snap = format!("/tmp/holo-gw-ws-root-{}.json", uuid::Uuid::new_v4().simple());
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = snap.clone();
        cfg.node_id = "holosol-chi-1".into();
        let state = AppState::new(cfg);
        let app = Router::new()
            .route("/", get(handle_ws_upgrade).head(handle_ws_upgrade))
            .with_state(state);

        // 1. WhatsApp / Twitterbot / Browser GET / -> 200 HTML with OG image
        let r_wa = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header("user-agent", "WhatsApp/2.23")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r_wa.status(), StatusCode::OK);
        assert!(r_wa.headers().get("content-type").unwrap().to_str().unwrap().contains("text/html"));
        let wa_bytes = axum::body::to_bytes(r_wa.into_body(), 1024 * 1024).await.unwrap();
        let wa_html = String::from_utf8_lossy(&wa_bytes);
        assert!(wa_html.contains("og:image"));
        assert!(wa_html.contains("https://holosol.xyz/og.png?v=2"));

        // 2. Agent / curl GET / -> 200 JSON with 2-slot wares.parlay
        let r_json = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header("accept", "application/json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r_json.status(), StatusCode::OK);
        let jb = axum::body::to_bytes(r_json.into_body(), 1024 * 1024).await.unwrap();
        let jv: Value = serde_json::from_slice(&jb).unwrap();
        assert_eq!(jv["status"], "ok");
        assert_eq!(jv["node"], "holosol-chi-1");
        assert_ne!(
            jv["wares"]["parlay"]["relevant"]["gameId"],
            jv["wares"]["parlay"]["spotlight"]["gameId"]
        );

        // 3. HEAD / -> 200 empty body
        let r_head = app
            .oneshot(Request::builder().method("HEAD").uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(r_head.status(), StatusCode::OK);
        let hb = axum::body::to_bytes(r_head.into_body(), 1024 * 1024).await.unwrap();
        assert!(hb.is_empty());

        let _ = std::fs::remove_file(&snap);
    }
}
