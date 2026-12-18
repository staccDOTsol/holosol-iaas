//! Lightweight drop-in Holosol x402 v2 SuperRPC client & `reqwest` middleware
//! for Solana (`solana-client` / custom bots) and EVM (`alloy` / `ethers-rs`).
//!
//! Features:
//! - Automatic HTTP `402 PAYMENT-REQUIRED` parsing (header or JSON body fallback)
//! - Zero-SOL-gas facilitator pinning (`PayAi`, `Kobaru`, `Ultravioleta`, `Auto`) with SPL Memo policy
//! - Automatic `extensions.bazaar` echo for x402 Bazaar indexing
//! - Thread-safe `X-Holosol-Session` + `Authorization: Bearer` session token caching & refresh
//! - All 13 Holosol EVM chains (`ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`,
//!   `bnb`, `monad`, `sei`, `xlayer`, `hyperevm`, `elysium`, `robinhood`)
//! - Strict secret redaction (session tokens and private keys never appear in `Debug` or errors)

use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine as _};
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::RwLock;

pub const X402_VERSION: u32 = 2;
pub const HEADER_PAYMENT_REQUIRED: &str = "PAYMENT-REQUIRED";
pub const HEADER_PAYMENT_SIGNATURE: &str = "PAYMENT-SIGNATURE";
pub const HEADER_PAYMENT_RESPONSE: &str = "PAYMENT-RESPONSE";
pub const HEADER_HOLOSOL_SESSION: &str = "X-Holosol-Session";

pub const HOLOSOL_UPSTREAM_URL: &str = "https://holosol.xyz";
pub const HOLOSOL_RPC_URL: &str = "https://holosol.xyz/rpc";
pub const SOLANA_MAINNET_CAIP2: &str = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
pub const USDC_SOLANA_MINT: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
pub const WSOL_MINT: &str = "So11111111111111111111111111111111111111112";
pub const HOLOSOL_DISCOVERY_MEMO: &str = "holosol.xyz/.well-known/x402.json";

pub const PAYAI_FACILITATOR_URL: &str = "https://facilitator.payai.network";
pub const PAYAI_FEE_PAYER: &str = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
pub const KOBARU_FACILITATOR_URL: &str = "https://facilitator.kobaru.io";
pub const KOBARU_FEE_PAYER: &str = "DGPxUsg8CXEAaniz7Qo5jXJpn5oGGBtWKQGcF2Z9XjKi";
pub const ULTRAVIOLETA_FACILITATOR_URL: &str = "https://facilitator.ultravioletadao.xyz";
pub const ULTRAVIOLETA_FEE_PAYER: &str = "F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvmChain {
    Ethereum,
    Base,
    Arbitrum,
    Optimism,
    Polygon,
    Avalanche,
    Bnb,
    Monad,
    Sei,
    XLayer,
    HyperEvm,
    Elysium,
    Robinhood,
}

impl EvmChain {
    pub const ALL: &'static [EvmChain] = &[
        EvmChain::Ethereum,
        EvmChain::Base,
        EvmChain::Arbitrum,
        EvmChain::Optimism,
        EvmChain::Polygon,
        EvmChain::Avalanche,
        EvmChain::Bnb,
        EvmChain::Monad,
        EvmChain::Sei,
        EvmChain::XLayer,
        EvmChain::HyperEvm,
        EvmChain::Elysium,
        EvmChain::Robinhood,
    ];

    pub fn slug(self) -> &'static str {
        match self {
            EvmChain::Ethereum => "ethereum",
            EvmChain::Base => "base",
            EvmChain::Arbitrum => "arbitrum",
            EvmChain::Optimism => "optimism",
            EvmChain::Polygon => "polygon",
            EvmChain::Avalanche => "avalanche",
            EvmChain::Bnb => "bnb",
            EvmChain::Monad => "monad",
            EvmChain::Sei => "sei",
            EvmChain::XLayer => "xlayer",
            EvmChain::HyperEvm => "hyperevm",
            EvmChain::Elysium => "elysium",
            EvmChain::Robinhood => "robinhood",
        }
    }

    pub fn chain_id(self) -> u64 {
        match self {
            EvmChain::Ethereum => 1,
            EvmChain::Base => 8453,
            EvmChain::Arbitrum => 42161,
            EvmChain::Optimism => 10,
            EvmChain::Polygon => 137,
            EvmChain::Avalanche => 43114,
            EvmChain::Bnb => 56,
            EvmChain::Monad => 143,
            EvmChain::Sei => 1329,
            EvmChain::XLayer => 196,
            EvmChain::HyperEvm => 999,
            EvmChain::Elysium => 99901,
            EvmChain::Robinhood => 4663,
        }
    }

    pub fn from_slug_or_alias(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "ethereum" | "eth" | "1" => Some(EvmChain::Ethereum),
            "base" | "8453" => Some(EvmChain::Base),
            "arbitrum" | "arb" | "42161" => Some(EvmChain::Arbitrum),
            "optimism" | "op" | "10" => Some(EvmChain::Optimism),
            "polygon" | "matic" | "137" => Some(EvmChain::Polygon),
            "avalanche" | "avax" | "43114" => Some(EvmChain::Avalanche),
            "bnb" | "bsc" | "56" => Some(EvmChain::Bnb),
            "monad" | "143" => Some(EvmChain::Monad),
            "sei" | "1329" => Some(EvmChain::Sei),
            "xlayer" | "196" => Some(EvmChain::XLayer),
            "hyperevm" | "999" => Some(EvmChain::HyperEvm),
            "elysium" | "99901" => Some(EvmChain::Elysium),
            "robinhood" | "4663" => Some(EvmChain::Robinhood),
            _ => None,
        }
    }

    pub fn rpc_url(self, base_url: &str) -> String {
        format!("{}/evm/{}", base_url.trim_end_matches('/'), self.slug())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Facilitator {
    #[default]
    Auto,
    PayAi,
    Kobaru,
    Ultravioleta,
}

impl Facilitator {
    pub fn supports_memo(self) -> bool {
        matches!(self, Facilitator::PayAi | Facilitator::Ultravioleta)
    }

    pub fn fee_payer(self) -> Option<&'static str> {
        match self {
            Facilitator::Auto => None,
            Facilitator::PayAi => Some(PAYAI_FEE_PAYER),
            Facilitator::Kobaru => Some(KOBARU_FEE_PAYER),
            Facilitator::Ultravioleta => Some(ULTRAVIOLETA_FEE_PAYER),
        }
    }

    pub fn url(self) -> Option<&'static str> {
        match self {
            Facilitator::Auto => None,
            Facilitator::PayAi => Some(PAYAI_FACILITATOR_URL),
            Facilitator::Kobaru => Some(KOBARU_FACILITATOR_URL),
            Facilitator::Ultravioleta => Some(ULTRAVIOLETA_FACILITATOR_URL),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequirements {
    pub scheme: String,
    pub network: String,
    pub amount: String,
    pub asset: String,
    pub pay_to: String,
    #[serde(default)]
    pub max_timeout_seconds: Option<u64>,
    #[serde(default)]
    pub extra: Option<serde_json::Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequired {
    pub x402_version: u32,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub resource: Option<Value>,
    pub accepts: Vec<PaymentRequirements>,
    #[serde(default)]
    pub extensions: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentPayload {
    pub x402_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<Value>,
    pub accepted: PaymentRequirements,
    pub payload: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentResponse {
    #[serde(default)]
    pub success: bool,
    #[serde(default)]
    pub transaction: Option<String>,
    #[serde(default)]
    pub network: Option<String>,
    #[serde(default)]
    pub session_token: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SelectedRail {
    pub accepted: PaymentRequirements,
    pub facilitator_id: String,
    pub fee_payer: Option<String>,
    pub include_memo: bool,
    pub amount_atomic: u64,
    pub zero_sol_gas: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum HolosolError {
    #[error("HTTP transport error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("x402 protocol error: {0}")]
    Protocol(String),
    #[error("payment signer error: {0}")]
    Signer(String),
    #[error("JSON-RPC error {code}: {message}")]
    JsonRpc { code: i64, message: String },
    #[error("HTTP 402 Payment Required without signer (facilitator={facilitator}, amount={amount})")]
    PaymentRequiredNoSigner { facilitator: String, amount: u64 },
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Async payment signer trait implemented by Solana / EVM wallet integrations.
pub trait PaymentSigner: Send + Sync {
    fn sign_x402<'a>(
        &'a self,
        required: &'a PaymentRequired,
        selected: &'a SelectedRail,
    ) -> BoxFuture<'a, Result<PaymentPayload, HolosolError>>;
}

pub fn decode_base64_json<T: for<'de> Deserialize<'de>>(b64: &str) -> Result<T, HolosolError> {
    let normalized = b64.trim().replace('-', "+").replace('_', "/");
    let padded = match normalized.len() % 4 {
        2 => format!("{normalized}=="),
        3 => format!("{normalized}="),
        _ => normalized,
    };
    let bytes = BASE64_STD
        .decode(padded.as_bytes())
        .map_err(|e| HolosolError::Protocol(format!("invalid base64 header: {e}")))?;
    serde_json::from_slice(&bytes)
        .map_err(|e| HolosolError::Protocol(format!("invalid x402 JSON: {e}")))
}

pub fn encode_base64_json<T: Serialize>(value: &T) -> Result<String, HolosolError> {
    let bytes = serde_json::to_vec(value)
        .map_err(|e| HolosolError::Protocol(format!("serialize x402 payload: {e}")))?;
    Ok(BASE64_STD.encode(bytes))
}

pub fn parse_payment_required(
    headers: &HeaderMap,
    fallback_body: &[u8],
) -> Result<PaymentRequired, HolosolError> {
    if let Some(val) = headers
        .get(HEADER_PAYMENT_REQUIRED)
        .and_then(|v| v.to_str().ok())
    {
        return decode_base64_json(val);
    }
    if !fallback_body.is_empty() {
        if let Ok(parsed) = serde_json::from_slice::<PaymentRequired>(fallback_body) {
            if !parsed.accepts.is_empty() {
                return Ok(parsed);
            }
        }
    }
    Err(HolosolError::Protocol(
        "HTTP 402 response missing PAYMENT-REQUIRED header and accepts[] body".into(),
    ))
}

pub fn detect_facilitator_id(rail: &PaymentRequirements) -> &'static str {
    let extra = rail.extra.as_ref();
    let fac = extra
        .and_then(|m| m.get("facilitator"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let fp = extra
        .and_then(|m| m.get("feePayer"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if fac.contains("payai") || fp == PAYAI_FEE_PAYER {
        "payai"
    } else if fac.contains("kobaru") || fp == KOBARU_FEE_PAYER {
        "kobaru"
    } else if fac.contains("ultravioleta") || fp == ULTRAVIOLETA_FEE_PAYER {
        "ultravioleta"
    } else {
        "custom"
    }
}

pub fn select_solana_usdc_rail(
    required: &PaymentRequired,
    facilitator: Facilitator,
) -> Result<SelectedRail, HolosolError> {
    let base = required
        .accepts
        .iter()
        .find(|a| {
            a.scheme == "exact"
                && a.network == SOLANA_MAINNET_CAIP2
                && a.asset == USDC_SOLANA_MINT
        })
        .ok_or_else(|| {
            HolosolError::Protocol("no Solana exact USDC rail advertised in 402 accepts[]".into())
        })?;

    let detected = match facilitator {
        Facilitator::Auto => detect_facilitator_id(base),
        Facilitator::PayAi => "payai",
        Facilitator::Kobaru => "kobaru",
        Facilitator::Ultravioleta => "ultravioleta",
    };

    let include_memo = match facilitator {
        Facilitator::Auto => matches!(detected, "payai" | "ultravioleta"),
        other => other.supports_memo(),
    };

    let mut extra = base.extra.clone().unwrap_or_default();
    let fee_payer = facilitator
        .fee_payer()
        .map(str::to_string)
        .or_else(|| extra.get("feePayer").and_then(Value::as_str).map(str::to_string));
    if let Some(ref fp) = fee_payer {
        extra.insert("feePayer".into(), Value::String(fp.clone()));
    }
    if let Some(url) = facilitator.url() {
        extra.insert("facilitator".into(), Value::String(url.into()));
    }
    extra.insert("symbol".into(), Value::String("USDC".into()));
    extra.insert("decimals".into(), Value::Number(6.into()));

    let quoted: u64 = base.amount.parse().unwrap_or(100);
    let amount_atomic = quoted.max(100);

    let accepted = PaymentRequirements {
        amount: amount_atomic.to_string(),
        extra: Some(extra),
        ..base.clone()
    };

    Ok(SelectedRail {
        accepted,
        facilitator_id: detected.into(),
        zero_sol_gas: fee_payer.is_some(),
        fee_payer,
        include_memo,
        amount_atomic,
    })
}

/// Wraps a partially-signed base64 Solana v0 tx into an x402 v2 PaymentPayload with automatic Bazaar echo.
pub fn build_payment_payload_envelope(
    required: &PaymentRequired,
    accepted: PaymentRequirements,
    tx_base64: String,
) -> PaymentPayload {
    let bazaar_ext = required
        .extensions
        .as_ref()
        .and_then(|e| e.get("bazaar"))
        .cloned()
        .map(|b| json!({ "bazaar": b }));

    PaymentPayload {
        x402_version: X402_VERSION,
        resource: required.resource.clone(),
        accepted,
        payload: json!({ "transaction": tx_base64 }),
        extensions: bazaar_ext,
    }
}

pub fn extract_session_token(headers: &HeaderMap) -> Option<String> {
    if let Some(tok) = headers
        .get(HEADER_HOLOSOL_SESSION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(tok.to_string());
    }
    if let Some(pay_resp) = headers
        .get(HEADER_PAYMENT_RESPONSE)
        .and_then(|v| v.to_str().ok())
    {
        if let Ok(decoded) = decode_base64_json::<PaymentResponse>(pay_resp) {
            if let Some(tok) = decoded.session_token.filter(|s| !s.trim().is_empty()) {
                return Some(tok);
            }
        }
    }
    None
}

pub fn redact_secrets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for word in input.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        if word.starts_with("hk_") || word.starts_with("wst_") {
            out.push_str("[REDACTED_SESSION]");
        } else {
            out.push_str(word);
        }
    }
    out
}

pub struct HolosolConfig {
    pub upstream_url: String,
    pub facilitator: Facilitator,
    pub initial_session_token: Option<String>,
    pub signer: Option<Arc<dyn PaymentSigner>>,
}

impl Default for HolosolConfig {
    fn default() -> Self {
        Self {
            upstream_url: HOLOSOL_UPSTREAM_URL.to_string(),
            facilitator: Facilitator::Auto,
            initial_session_token: None,
            signer: None,
        }
    }
}

impl fmt::Debug for HolosolConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HolosolConfig")
            .field("upstream_url", &self.upstream_url)
            .field("facilitator", &self.facilitator)
            .field(
                "initial_session_token",
                &self.initial_session_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("has_signer", &self.signer.is_some())
            .finish()
    }
}

/// Drop-in async Holosol x402 v2 HTTP JSON-RPC client & `reqwest` middleware.
#[derive(Clone)]
pub struct HolosolRpcClient {
    http: reqwest::Client,
    upstream_url: String,
    facilitator: Facilitator,
    session_token: Arc<RwLock<Option<String>>>,
    signer: Option<Arc<dyn PaymentSigner>>,
}

impl fmt::Debug for HolosolRpcClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HolosolRpcClient")
            .field("upstream_url", &self.upstream_url)
            .field("facilitator", &self.facilitator)
            .field("has_signer", &self.signer.is_some())
            .finish()
    }
}

impl HolosolRpcClient {
    pub fn new(config: HolosolConfig) -> Result<Self, HolosolError> {
        let http = reqwest::Client::builder().build()?;
        Ok(Self::with_http_client(http, config))
    }

    pub fn with_http_client(http: reqwest::Client, config: HolosolConfig) -> Self {
        Self {
            http,
            upstream_url: config.upstream_url.trim_end_matches('/').to_string(),
            facilitator: config.facilitator,
            session_token: Arc::new(RwLock::new(config.initial_session_token)),
            signer: config.signer,
        }
    }

    pub fn solana_rpc_url(&self) -> String {
        format!("{}/rpc", self.upstream_url)
    }

    pub fn evm_rpc_url(&self, chain: EvmChain) -> String {
        chain.rpc_url(&self.upstream_url)
    }

    pub async fn has_session_token(&self) -> bool {
        self.session_token.read().await.is_some()
    }

    /// Sends a JSON-RPC POST request to `url`, automatically handling HTTP 402 -> sign -> retry
    /// and caching `X-Holosol-Session` across subsequent calls.
    pub async fn post_json_with_x402(
        &self,
        url: &str,
        body: &Value,
    ) -> Result<reqwest::Response, HolosolError> {
        let mut req = self
            .http
            .post(url)
            .header(CONTENT_TYPE, "application/json")
            .json(body);

        if let Some(tok) = self.session_token.read().await.clone() {
            if let Ok(hv) = HeaderValue::from_str(&tok) {
                req = req.header(HEADER_HOLOSOL_SESSION, hv);
            }
            if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {tok}")) {
                req = req.header(AUTHORIZATION, hv);
            }
        }

        let resp = req.send().await?;
        if let Some(tok) = extract_session_token(resp.headers()) {
            *self.session_token.write().await = Some(tok);
        }

        if resp.status().as_u16() != 402 {
            return Ok(resp);
        }

        *self.session_token.write().await = None;
        let headers = resp.headers().clone();
        let raw_body = resp.bytes().await?;
        let required = parse_payment_required(&headers, &raw_body)?;
        let selected = select_solana_usdc_rail(&required, self.facilitator)?;

        let Some(ref signer) = self.signer else {
            return Err(HolosolError::PaymentRequiredNoSigner {
                facilitator: selected.facilitator_id,
                amount: selected.amount_atomic,
            });
        };

        let mut payment_payload = signer.sign_x402(&required, &selected).await?;
        if payment_payload.extensions.is_none() {
            if let Some(bazaar) = required.extensions.as_ref().and_then(|e| e.get("bazaar")) {
                payment_payload.extensions = Some(json!({ "bazaar": bazaar }));
            }
        }

        let sig_header = encode_base64_json(&payment_payload)?;
        let retry_resp = self
            .http
            .post(url)
            .header(CONTENT_TYPE, "application/json")
            .header(HEADER_PAYMENT_SIGNATURE, sig_header)
            .json(body)
            .send()
            .await?;

        if let Some(tok) = extract_session_token(retry_resp.headers()) {
            *self.session_token.write().await = Some(tok);
        }
        Ok(retry_resp)
    }

    pub async fn solana_rpc(&self, method: &str, params: Value) -> Result<Value, HolosolError> {
        self.rpc_call(&self.solana_rpc_url(), method, params).await
    }

    pub async fn evm_rpc(
        &self,
        chain: EvmChain,
        method: &str,
        params: Value,
    ) -> Result<Value, HolosolError> {
        self.rpc_call(&self.evm_rpc_url(chain), method, params)
            .await
    }

    pub async fn rpc_call(
        &self,
        url: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, HolosolError> {
        let req_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params,
        });
        let resp = self.post_json_with_x402(url, &req_body).await?;
        let json: Value = resp.json().await?;
        if let Some(err) = json.get("error") {
            return Err(HolosolError::JsonRpc {
                code: err.get("code").and_then(Value::as_i64).unwrap_or(-32000),
                message: err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown JSON-RPC error")
                    .to_string(),
            });
        }
        Ok(json.get("result").cloned().unwrap_or(Value::Null))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct DummySigner;

    impl PaymentSigner for DummySigner {
        fn sign_x402<'a>(
            &'a self,
            required: &'a PaymentRequired,
            selected: &'a SelectedRail,
        ) -> BoxFuture<'a, Result<PaymentPayload, HolosolError>> {
            Box::pin(async move {
                Ok(build_payment_payload_envelope(
                    required,
                    selected.accepted.clone(),
                    "AQIDBA==".to_string(),
                ))
            })
        }
    }

    fn sample_402_header() -> String {
        let pr = json!({
            "x402Version": 2,
            "resource": { "url": "https://holosol.xyz/rpc" },
            "accepts": [{
                "scheme": "exact",
                "network": SOLANA_MAINNET_CAIP2,
                "amount": "100",
                "asset": USDC_SOLANA_MINT,
                "payTo": "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv",
                "extra": {
                    "feePayer": KOBARU_FEE_PAYER,
                    "facilitator": KOBARU_FACILITATOR_URL,
                    "symbol": "USDC",
                    "decimals": 6
                }
            }],
            "extensions": {
                "bazaar": { "info": { "input": { "type": "http" } } }
            }
        });
        encode_base64_json(&pr).unwrap()
    }

    #[test]
    fn facilitator_pinning_and_memo_policy() {
        let pr: PaymentRequired = decode_base64_json(&sample_402_header()).unwrap();
        let auto = select_solana_usdc_rail(&pr, Facilitator::Auto).unwrap();
        assert_eq!(auto.facilitator_id, "kobaru");
        assert!(!auto.include_memo);

        let payai = select_solana_usdc_rail(&pr, Facilitator::PayAi).unwrap();
        assert_eq!(payai.facilitator_id, "payai");
        assert_eq!(payai.fee_payer.as_deref(), Some(PAYAI_FEE_PAYER));
        assert!(payai.include_memo);

        let uv = select_solana_usdc_rail(&pr, Facilitator::Ultravioleta).unwrap();
        assert_eq!(uv.facilitator_id, "ultravioleta");
        assert_eq!(uv.fee_payer.as_deref(), Some(ULTRAVIOLETA_FEE_PAYER));
        assert!(uv.include_memo);
    }

    #[test]
    fn debug_redacts_session_token() {
        let cfg = HolosolConfig {
            initial_session_token: Some("hk_super_secret_token_123456".into()),
            ..Default::default()
        };
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("hk_super_secret_token_123456"));
        assert!(dbg.contains("[REDACTED]"));
        assert_eq!(EvmChain::ALL.len(), 13);
        assert_eq!(EvmChain::from_slug_or_alias("4663"), Some(EvmChain::Robinhood));
    }

    #[tokio::test]
    async fn end_to_end_402_retry_bazaar_echo_and_session_reuse() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let pr_hdr = sample_402_header();

        let server = tokio::spawn(async move {
            let mut call = 0u32;
            while call < 3 {
                let (mut sock, _) = listener.accept().await.unwrap();
                call += 1;
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                let lower = req_str.to_ascii_lowercase();

                if lower.contains("x-holosol-session: hk_session_cached_999") {
                    let body = r#"{"jsonrpc":"2.0","id":1,"result":480900002}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if lower.contains("payment-signature:") {
                    let sig_line = req_str
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("payment-signature:"))
                        .unwrap();
                    let b64 = sig_line.split_once(':').unwrap().1.trim();
                    let decoded: PaymentPayload = decode_base64_json(b64).unwrap();
                    assert_eq!(decoded.x402_version, 2);
                    assert!(decoded.extensions.as_ref().and_then(|e| e.get("bazaar")).is_some());
                    assert_eq!(
                        decoded.accepted.extra.as_ref().and_then(|e| e.get("feePayer")).and_then(Value::as_str),
                        Some(PAYAI_FEE_PAYER)
                    );

                    let pay_resp = encode_base64_json(&json!({
                        "success": true,
                        "transaction": "5fakeSig",
                        "sessionToken": "hk_session_cached_999"
                    }))
                    .unwrap();
                    let body = r#"{"jsonrpc":"2.0","id":1,"result":480900001}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nPAYMENT-RESPONSE: {}\r\nContent-Length: {}\r\n\r\n{}",
                        pay_resp,
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let body = r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32002,"message":"pay"}}"#;
                    let resp = format!(
                        "HTTP/1.1 402 Payment Required\r\nContent-Type: application/json\r\nPAYMENT-REQUIRED: {}\r\nContent-Length: {}\r\n\r\n{}",
                        pr_hdr,
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let client = HolosolRpcClient::new(HolosolConfig {
            upstream_url: format!("http://{addr}"),
            facilitator: Facilitator::PayAi,
            initial_session_token: None,
            signer: Some(Arc::new(DummySigner)),
        })
        .unwrap();

        let slot1 = client.solana_rpc("getSlot", json!([])).await.unwrap();
        assert_eq!(slot1, json!(480900001));
        assert!(client.has_session_token().await);

        let slot2 = client.solana_rpc("getSlot", json!([])).await.unwrap();
        assert_eq!(slot2, json!(480900002));

        server.await.unwrap();
    }
}
