//! x402 v2 Auth Endpoint for Yellowstone gRPC / Envoy `ext_authz` (`POST /x402/grpc-auth`).
//!
//! Enables `grpc.holosol.xyz` (Yellowstone Dragon's Mouth gRPC behind Envoy/Caddy HTTP/2) to
//! enforce the EXACT same API-key + x402 v2 (`PAYMENT-SIGNATURE` / `Bearer`) credit ledger as
//! HTTP and WSS with sub-millisecond verification.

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
use holo_common::x402::{
    HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_SIGNATURE, PaymentPayload, decode_header_json,
    encode_header_json,
};
use serde_json::json;
use std::sync::Arc;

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

    if let Some(ref k) = api_key
        && let Ok(rem) = state.try_debit(k, 10)
    {
        let mut resp = (StatusCode::OK, Json(json!({ "ok": true, "creditsRemaining": rem }))).into_response();
        if let Ok(hv) = HeaderValue::from_str(k) {
            resp.headers_mut().insert("x-holosol-tenant", hv);
        }
        return resp;
    }

    let pr = build_rpc_payment_required(
        &state,
        "/grpc",
        "Yellowstone gRPC subscription stream (x402 v2)".into(),
        10,
        Some("Provide Yellowstone x-token / Bearer sessionToken or PAYMENT-SIGNATURE".into()),
    );
    let mut resp = (
        StatusCode::PAYMENT_REQUIRED,
        Json(json!({ "paymentRequired": pr, "wares": crate::wares::wares_for_context(&state, "grpc") })),
    )
        .into_response();
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
    resp
}
