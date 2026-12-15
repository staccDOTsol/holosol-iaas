//! `POST /x402/session/charge` — lets a trusted first-party app (e.g. the FTL server) charge a
//! prepaid Holosol session (tenant API key / `sessionToken`) a per-call micro-USDC price.
//!
//! Gated by `Authorization: Bearer <HOLOSOL_APP_CHARGE_TOKEN>`; returns 404 when the token is unset.

use crate::state::AppState;
use axum::{
    Json,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tracing::info;

pub const MAX_SESSION_TOKEN_CHARS: usize = 256;
pub const MAX_CHARGE_MICRO_USDC: u64 = 10_000_000;
pub const MAX_MEMO_CHARS: usize = 64;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionChargeReq {
    pub session_token: String,
    pub micro_usdc: u64,
    #[serde(default)]
    pub memo: Option<String>,
}

/// Constant-time equality: compares SHA-256 digests so neither content nor length leaks via timing.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let da = Sha256::digest(a);
    let db = Sha256::digest(b);
    da.iter().zip(db.iter()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|a| a.strip_prefix("Bearer ").or_else(|| a.strip_prefix("bearer ")))
        .map(str::trim)
}

/// Short, non-reversible prefix for logs (never log a full token).
fn token_hint(tok: &str) -> String {
    let prefix: String = tok.chars().take(6).collect();
    format!("{prefix}…")
}

fn bad_request(msg: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response()
}

/// Credits charged for `micro_usdc` at `micro_usdc_per_credit`: ceil division, at least 1.
pub fn credits_for_micro_usdc(micro_usdc: u64, micro_usdc_per_credit: u64) -> u64 {
    micro_usdc.div_ceil(micro_usdc_per_credit.max(1)).max(1)
}

pub async fn handle_session_charge(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(expected) = state.cfg.app_charge_token() else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "session charge disabled" })),
        )
            .into_response();
    };

    let authed = bearer_token(&headers)
        .map(|tok| constant_time_eq(tok.as_bytes(), expected.as_bytes()))
        .unwrap_or(false);
    if !authed {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }

    let req: SessionChargeReq = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(_) => {
            return bad_request(
                "invalid body: expected {\"sessionToken\": string, \"microUsdc\": u64, \"memo\"?: string}",
            );
        }
    };

    let session_token = req.session_token.trim();
    if session_token.is_empty() || session_token.chars().count() > MAX_SESSION_TOKEN_CHARS {
        return bad_request("sessionToken must be 1..=256 chars");
    }
    if req.micro_usdc < 1 || req.micro_usdc > MAX_CHARGE_MICRO_USDC {
        return bad_request("microUsdc must be 1..=10000000");
    }
    if let Some(ref memo) = req.memo
        && memo.chars().count() > MAX_MEMO_CHARS
    {
        return bad_request("memo must be <= 64 chars");
    }

    let credits = credits_for_micro_usdc(req.micro_usdc, state.cfg.micro_usdc_per_credit);

    crate::site_keys::ensure(&state, session_token).await;
    match state.try_debit(session_token, credits) {
        Ok(rem) => {
            info!(
                session = %token_hint(session_token),
                micro_usdc = req.micro_usdc,
                credits,
                remaining = rem,
                memo = ?req.memo.as_deref().unwrap_or(""),
                "app session charge ok"
            );
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "creditsCharged": credits,
                    "creditsRemaining": rem,
                })),
            )
                .into_response()
        }
        Err(balance) => {
            info!(
                session = %token_hint(session_token),
                micro_usdc = req.micro_usdc,
                credits,
                balance,
                "app session charge rejected: insufficient credits"
            );
            (
                StatusCode::PAYMENT_REQUIRED,
                Json(json!({
                    "ok": false,
                    "reason": "insufficient_credits",
                    "creditsRemaining": balance,
                })),
            )
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Router, routing::post};
    use clap::Parser;
    use http::Request;
    use serde_json::Value;
    use tower::ServiceExt;

    const TOKEN: &str = "ftl-test-charge-token";

    fn test_state(charge_token: Option<&str>) -> Arc<AppState> {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!(
            "/tmp/holo-gw-session-charge-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        cfg.micro_usdc_per_credit = 5;
        cfg.app_charge_token = charge_token.map(str::to_string);
        AppState::new(cfg)
    }

    async fn call(state: &Arc<AppState>, auth: Option<&str>, body: Value) -> (StatusCode, Value) {
        let app = Router::new()
            .route("/x402/session/charge", post(handle_session_charge))
            .with_state(state.clone());
        let mut rb = Request::builder()
            .method("POST")
            .uri("/x402/session/charge")
            .header("content-type", "application/json");
        if let Some(a) = auth {
            rb = rb.header("authorization", a);
        }
        let resp = app
            .oneshot(rb.body(axum::body::Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn bearer() -> String {
        format!("Bearer {TOKEN}")
    }

    fn balance(state: &AppState, key: &str) -> u64 {
        state.tenants.get(key).map(|t| t.credits).unwrap_or(0)
    }

    #[tokio::test]
    async fn disabled_when_token_unset_or_blank() {
        for tok in [None, Some(""), Some("   ")] {
            let state = test_state(tok);
            let (s, v) = call(
                &state,
                Some("Bearer anything"),
                json!({"sessionToken":"k","microUsdc":5}),
            )
            .await;
            assert_eq!(s, StatusCode::NOT_FOUND);
            assert_eq!(v["error"], "session charge disabled");
        }
    }

    #[tokio::test]
    async fn bad_or_missing_auth_is_401_and_does_not_debit() {
        let state = test_state(Some(TOKEN));
        let (key, _) = state.credit_wallet("wallet_auth", 100);
        let body = json!({"sessionToken": key, "microUsdc": 50});
        for auth in [
            None,
            Some("Bearer wrong-token"),
            Some("Bearer ftl-test-charge-toke"),
            Some(TOKEN),
            Some("Basic ftl-test-charge-token"),
        ] {
            let (s, _) = call(&state, auth, body.clone()).await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "auth={auth:?}");
        }
        assert_eq!(balance(&state, &key), 100);
    }

    #[tokio::test]
    async fn success_debits_and_returns_remaining() {
        let state = test_state(Some(TOKEN));
        let (key, _) = state.credit_wallet("wallet_ok", 100);
        let (s, v) = call(
            &state,
            Some(&bearer()),
            json!({"sessionToken": key, "microUsdc": 50, "memo": "ftl:getBalance"}),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v["ok"], true);
        assert_eq!(v["creditsCharged"], 10);
        assert_eq!(v["creditsRemaining"], 90);
        assert_eq!(balance(&state, &key), 90);
    }

    #[tokio::test]
    async fn insufficient_is_402_with_no_debit() {
        let state = test_state(Some(TOKEN));
        let (key, _) = state.credit_wallet("wallet_poor", 3);
        let (s, v) = call(
            &state,
            Some(&bearer()),
            json!({"sessionToken": key, "microUsdc": 20}),
        )
        .await;
        assert_eq!(s, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(v["ok"], false);
        assert_eq!(v["reason"], "insufficient_credits");
        assert_eq!(v["creditsRemaining"], 3);
        assert_eq!(balance(&state, &key), 3);
    }

    #[tokio::test]
    async fn unknown_session_is_402() {
        let state = test_state(Some(TOKEN));
        let (s, v) = call(
            &state,
            Some(&bearer()),
            json!({"sessionToken": "hk_does_not_exist", "microUsdc": 5}),
        )
        .await;
        assert_eq!(s, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(v["reason"], "insufficient_credits");
        assert_eq!(v["creditsRemaining"], 0);
        assert!(state.tenants.get("hk_does_not_exist").is_none());
    }

    #[tokio::test]
    async fn rounds_up_to_whole_credits() {
        assert_eq!(credits_for_micro_usdc(1, 5), 1);
        assert_eq!(credits_for_micro_usdc(5, 5), 1);
        assert_eq!(credits_for_micro_usdc(6, 5), 2);
        assert_eq!(credits_for_micro_usdc(7, 0), 7);

        let state = test_state(Some(TOKEN));
        let (key, _) = state.credit_wallet("wallet_round", 10);
        let (s, v) = call(
            &state,
            Some(&bearer()),
            json!({"sessionToken": key, "microUsdc": 11}),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v["creditsCharged"], 3);
        assert_eq!(v["creditsRemaining"], 7);
    }

    #[tokio::test]
    async fn invalid_input_is_400() {
        let state = test_state(Some(TOKEN));
        let (key, _) = state.credit_wallet("wallet_bad", 2_000_000);
        let long_tok = "x".repeat(257);
        let long_memo = "m".repeat(65);
        for body in [
            json!({"sessionToken": key, "microUsdc": 0}),
            json!({"sessionToken": key, "microUsdc": 10_000_001u64}),
            json!({"sessionToken": key, "microUsdc": -1}),
            json!({"sessionToken": key, "microUsdc": 1.5}),
            json!({"sessionToken": key}),
            json!({"sessionToken": "", "microUsdc": 5}),
            json!({"sessionToken": "   ", "microUsdc": 5}),
            json!({"sessionToken": long_tok, "microUsdc": 5}),
            json!({"sessionToken": key, "microUsdc": 5, "memo": long_memo}),
            json!("not an object"),
        ] {
            let (s, _) = call(&state, Some(&bearer()), body.clone()).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "body={body}");
        }
        assert_eq!(balance(&state, &key), 2_000_000);

        // Upper bound is inclusive
        let (s, v) = call(
            &state,
            Some(&bearer()),
            json!({"sessionToken": key, "microUsdc": 10_000_000u64}),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v["creditsCharged"], 2_000_000);
        assert_eq!(v["creditsRemaining"], 0);
    }
}
