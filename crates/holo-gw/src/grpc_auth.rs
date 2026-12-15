//! x402 v2 Auth Endpoint for Yellowstone gRPC / Envoy `ext_authz` / Direct Multi-Chain Ports
//! (`POST /x402/grpc-auth`, `GET /x402/grpc-auth`).
//!
//! Enables `grpc.holosol.xyz` (Yellowstone Dragon's Mouth gRPC behind Caddy HTTP/2) and direct
//! multi-chain ports (`:8546`, `:1317`, `:9090`, `:8332`, `:8232`, `:9000`, `:10000`) to enforce
//! the exact same API-key + x402 v2 (`PAYMENT-SIGNATURE` / `Bearer`) credit ledger and return
//! polyglot JSON-RPC + REST + gRPC 402 responses containing `https://holosol.xyz/x402/claim` +
//! a copy-pasteable Zero-SDK `curl` 1-liner.

use crate::{
    facilitator::{build_rpc_payment_required, verify_and_settle},
    state::AppState,
};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use holo_common::{
    rpc::{ZERO_SDK_CLAIM_URL, format_zero_sdk_unlock_message},
    x402::{
        HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_SIGNATURE, JSONRPC_ERR_PAYMENT_REQUIRED,
        PaymentPayload, decode_header_json, encode_header_json,
    },
};
use serde_json::{Value, json};
use std::sync::Arc;

fn resolve_port_context(headers: &HeaderMap) -> (&'static str, &'static str, &'static str, &'static str) {
    let raw = headers
        .get("x-holosol-port-context")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    match raw {
        "evm-ws" => (
            "/evm/ethereum",
            "EVM WebSocket / JSON-RPC port 8546 (x402 v2)",
            "ethereum",
            "evm:ethereum",
        ),
        "cosmos-rest" => (
            "/cosmos/rest",
            "Cosmos REST port 1317 (Holosol multi-chain x402 v2 gateway)",
            "multi",
            "grpc",
        ),
        "cosmos-grpc" => (
            "/cosmos/grpc",
            "Cosmos gRPC port 9090 (Holosol multi-chain x402 v2 gateway)",
            "multi",
            "grpc",
        ),
        "bitcoin-rpc" => (
            "/bitcoin/rpc",
            "Bitcoin JSON-RPC port 8332 (Holosol multi-chain x402 v2 gateway)",
            "multi",
            "grpc",
        ),
        "zcash-rpc" => (
            "/zcash/rpc",
            "Zcash JSON-RPC port 8232 (Holosol multi-chain x402 v2 gateway)",
            "multi",
            "grpc",
        ),
        "sui-rpc" => (
            "/sui/rpc",
            "Sui JSON-RPC port 9000 (Holosol multi-chain x402 v2 gateway)",
            "multi",
            "grpc",
        ),
        _ => (
            "/grpc",
            "Yellowstone gRPC subscription stream (x402 v2)",
            "solana",
            "grpc",
        ),
    }
}

pub async fn handle_grpc_ext_authz(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mut api_key = headers
        .get("x-token") // Yellowstone standard header!
        .or_else(|| headers.get("x-api-key"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|a| a.strip_prefix("Bearer ").or_else(|| a.strip_prefix("bearer ")))
                .map(|s| s.trim().to_string())
        });

    if api_key.is_none()
        && let Some(sig) = headers
            .get(HEADER_PAYMENT_SIGNATURE)
            .and_then(|v| v.to_str().ok())
        && let Ok(pay) = decode_header_json::<PaymentPayload>(sig)
        && let Ok(outcome) = verify_and_settle(&state, &pay, 10, None).await
    {
        api_key = Some(outcome.api_key);
    }

    // This check only guards the proxy to an outside stream, which does not charge per byte.
    // Site keys stream through our own meter instead.
    if let Some(ref k) = api_key
        && !crate::site_keys::is_site_key(k)
        && let Ok(rem) = state.try_debit(k, 10)
    {
        let mut resp = (StatusCode::OK, Json(json!({ "ok": true, "creditsRemaining": rem }))).into_response();
        if let Ok(hv) = HeaderValue::from_str(k) {
            resp.headers_mut().insert("x-holosol-tenant", hv);
        }
        return resp;
    }

    let (resource_path, description, chain_arg, wares_ctx) = resolve_port_context(&headers);
    let unlock_msg = format_zero_sdk_unlock_message(
        Some("Payment Required (x402 v2)"),
        chain_arg,
        &state.cfg.pay_to_sol,
        &state.cfg.pay_to_evm,
    );
    let pr = build_rpc_payment_required(
        &state,
        resource_path,
        description.into(),
        10,
        Some(unlock_msg.clone()),
    );
    let mut resp = (
        StatusCode::PAYMENT_REQUIRED,
        Json(json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "code": 16,
            "message": unlock_msg,
            "zeroSdkClaim": ZERO_SDK_CLAIM_URL,
            "error": {
                "code": JSONRPC_ERR_PAYMENT_REQUIRED,
                "message": unlock_msg,
                "data": {
                    "creditsRequired": 10,
                    "creditsRemaining": 0,
                    "x402Version": pr.x402_version,
                    "zeroSdkClaimEndpoint": ZERO_SDK_CLAIM_URL,
                    "paymentRequired": pr,
                }
            },
            "paymentRequired": pr,
            "wares": crate::wares::wares_for_context(&state, wares_ctx),
        })),
    )
        .into_response();
    resp.headers_mut().insert(
        "x-holosol-claim",
        HeaderValue::from_static(ZERO_SDK_CLAIM_URL),
    );
    resp.headers_mut()
        .insert("grpc-status", HeaderValue::from_static("16"));
    if let Ok(hv) = HeaderValue::from_str(&unlock_msg) {
        resp.headers_mut().insert("grpc-message", hv);
    }
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Router, routing::post};
    use clap::Parser;
    use http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn direct_multichain_port_402_exposes_claim_url_and_zero_sdk_one_liner() {
        let snap = format!("/tmp/holo-gw-grpc-auth-{}.json", uuid::Uuid::new_v4().simple());
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = snap.clone();
        let state = AppState::new(cfg);
        let app = Router::new()
            .route("/x402/grpc-auth", post(handle_grpc_ext_authz))
            .with_state(state);

        for (ctx, expected_chain) in [
            ("evm-ws", "ethereum"),
            ("bitcoin-rpc", "ethereum"),
            ("yellowstone-grpc", "solana"),
        ] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/x402/grpc-auth")
                        .header("x-holosol-port-context", ctx)
                        .body(axum::body::Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::PAYMENT_REQUIRED);
            let pr_hdr = resp.headers().get(HEADER_PAYMENT_REQUIRED).unwrap().to_str().unwrap();
            assert!(pr_hdr.len() <= 6_144, "PAYMENT-REQUIRED header too large: {}", pr_hdr.len());
            let grpc_msg = resp.headers().get("grpc-message").unwrap().to_str().unwrap();
            assert!(grpc_msg.contains(ZERO_SDK_CLAIM_URL));
            assert!(grpc_msg.contains("curl -sX POST https://holosol.xyz/x402/claim"));

            let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
            let v: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["error"]["code"], JSONRPC_ERR_PAYMENT_REQUIRED);
            let err_msg = v["error"]["message"].as_str().unwrap();
            assert!(err_msg.contains(ZERO_SDK_CLAIM_URL));
            assert!(err_msg.contains("curl -sX POST https://holosol.xyz/x402/claim"));
            assert!(err_msg.contains(&format!("\"chain\":\"{expected_chain}\"")));
            assert_eq!(v["message"], v["error"]["message"]);
            assert_eq!(v["zeroSdkClaim"], ZERO_SDK_CLAIM_URL);
        }
        let _ = std::fs::remove_file(&snap);
    }
}
