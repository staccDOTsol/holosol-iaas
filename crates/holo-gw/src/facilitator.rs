use crate::state::AppState;
use base64::{Engine, engine::general_purpose::STANDARD};
use holo_common::{
    solana_tx::DecodedSolanaTx,
    x402::{
        BatchVoucher, ERC20_TRANSFER_TOPIC0, NATIVE_SOL_ASSET, PaymentPayload, PaymentRequired,
        PaymentRequirements, PaymentResponse, ResourceInfo, SignInWithXPayload, X402_VERSION,
        decode_header_json,
    },
};
use serde_json::{Value, json};
use std::sync::{Arc, atomic::Ordering};
use tracing::{info, warn};

pub const PAYAI_FACILITATOR_URL: &str = "https://facilitator.payai.network";
pub const PAYAI_SOLANA_FEE_PAYER: &str = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
pub const BASE_MAINNET_CAIP2: &str = "eip155:8453";
pub const BASE_USDC_ADDRESS: &str = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
pub const HOLOSOL_ICON_PNG: &str = "https://holosol.xyz/hx402-logo.png";
pub const X402_EXPOSE_HEADERS: &str = "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Holosol-Claim, X-Holosol-Trial-Url, X-Holosol-Trial-Header, Link";

/// OpenRPC 1.4.1 discovery document returned FREE (`HTTP 200`) for `method: "rpc.discover"`.
pub fn build_openrpc_discover_doc(public_url: &str, chain_slug: Option<&str>) -> Value {
    let base = public_url.trim_end_matches('/');
    let server_url = match chain_slug {
        Some(c) => format!("{base}/evm/{c}"),
        None => format!("{base}/"),
    };
    let methods = if let Some(c) = chain_slug {
        json!([
            {"name": "rpc.discover", "summary": "Return OpenRPC 1.4.1 service discovery document (free)", "params": [], "result": {"name": "OpenRPC", "schema": {"type": "object"}}},
            {"name": "eth_chainId", "summary": format!("Return EVM chain ID for {c}"), "params": [], "result": {"name": "chainId", "schema": {"type": "string"}}},
            {"name": "eth_blockNumber", "summary": format!("Return latest block number on {c} (x402 v2)"), "params": [], "result": {"name": "blockNumber", "schema": {"type": "string"}}},
            {"name": "eth_getLogs", "summary": format!("Uncapped EVM log query on {c} (x402 v2)"), "params": [{"name": "filter", "required": true, "schema": {"type": "object"}}], "result": {"name": "logs", "schema": {"type": "array"}}},
            {"name": "eth_call", "summary": format!("Execute read-only EVM call on {c} (x402 v2)"), "params": [{"name": "tx", "required": true, "schema": {"type": "object"}}], "result": {"name": "data", "schema": {"type": "string"}}}
        ])
    } else {
        json!([
            {"name": "rpc.discover", "summary": "Return OpenRPC 1.4.1 service discovery document (free)", "params": [], "result": {"name": "OpenRPC", "schema": {"type": "object"}}},
            {"name": "getSlot", "summary": "Return current Solana slot (x402 v2)", "params": [], "result": {"name": "slot", "schema": {"type": "integer"}}},
            {"name": "getBalance", "summary": "Return SOL balance in lamports (x402 v2)", "params": [{"name": "pubkey", "required": true, "schema": {"type": "string"}}], "result": {"name": "balance", "schema": {"type": "object"}}},
            {"name": "getMultipleAccounts", "summary": "Uncapped multi-account fetch (x402 v2)", "params": [{"name": "pubkeys", "required": true, "schema": {"type": "array", "items": {"type": "string"}}}], "result": {"name": "accounts", "schema": {"type": "object"}}},
            {"name": "getProgramAccounts", "summary": "Singleflight + SWR program account scan (x402 v2)", "params": [{"name": "programId", "required": true, "schema": {"type": "string"}}], "result": {"name": "accounts", "schema": {"type": "array"}}}
        ])
    };
    json!({
        "openrpc": "1.4.1",
        "info": {
            "title": "Holosol Bare-Metal 14-Chain SuperRPC",
            "version": "2.1.0",
            "description": "Sovereign bare-metal Solana and 13-chain EVM JSON-RPC over x402 v2."
        },
        "servers": [
            { "name": chain_slug.unwrap_or("solana-mainnet"), "url": server_url }
        ],
        "methods": methods
    })
}

pub fn clamp_desc_500(s: String) -> String {
    if s.chars().count() <= 500 {
        s
    } else {
        let mut out: String = s.chars().take(497).collect();
        out.push_str("...");
        out
    }
}

pub fn build_rpc_bazaar_extension(resource_path: &str) -> Value {
    let is_get = resource_path.starts_with("/snapshot")
        || resource_path.starts_with("/incremental-snapshot")
        || resource_path.ends_with(".tar.bz2")
        || resource_path.ends_with(".tar.zst");
    if is_get {
        return json!({
            "info": {
                "input": { "type": "http", "method": "GET" },
                "output": { "type": "json", "example": { "status": "ok" } }
            },
            "schema": {
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "type": "object",
                "properties": {
                    "input": {
                        "type": "object",
                        "properties": {
                            "type": { "type": "string", "const": "http" },
                            "method": { "type": "string", "enum": ["GET", "HEAD"] }
                        },
                        "required": ["type", "method"],
                        "additionalProperties": false
                    }
                },
                "required": ["input"]
            }
        });
    }
    let is_evm = resource_path.starts_with("/evm/");
    let default_method = if is_evm { "eth_blockNumber" } else { "getSlot" };
    let example_res: Value = if is_evm { json!("0x1") } else { json!(481000000) };
    json!({
        "info": {
            "input": {
                "type": "http",
                "method": "POST",
                "bodyType": "json",
                "body": { "jsonrpc": "2.0", "id": 1, "method": default_method, "params": [] }
            },
            "output": {
                "type": "json",
                "example": { "jsonrpc": "2.0", "id": 1, "result": example_res }
            }
        },
        "schema": {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "properties": {
                "input": {
                    "type": "object",
                    "properties": {
                        "type": { "type": "string", "const": "http" },
                        "method": { "type": "string", "enum": ["POST"] },
                        "bodyType": { "type": "string", "enum": ["json"] },
                        "body": { "type": "object" }
                    },
                    "required": ["type", "method", "bodyType", "body"],
                    "additionalProperties": false
                }
            },
            "required": ["input"]
        }
    })
}

#[derive(Debug, Clone)]
pub struct SettlementOutcome {
    pub api_key: String,
    pub payer: String,
    pub transaction_id: String,
    pub network: String,
    pub credits_charged: u64,
    pub credits_remaining: u64,
}

/// Builds a stock-client-safe multi-chain x402 v2 `PaymentRequired` challenge accepting:
/// 0. Solana USDC `exact` via PayAI facilitator ($0.0001 / 100 micro-USDC min, 0 SOL gas)
/// 1. Base `eip155:8453` USDC `exact` via PayAI facilitator ($0.0001 / 100 micro-USDC min)
/// 2. Elysium `eip155:99901` `NOFLOWERS` `exact` via `holosol-native` (tail rail)
/// Note: `batch-settlement` vouchers and bulk session top-ups stay off per-call 402 `accepts[]`
/// (bulk top-ups live on `/x402/claim` and `/x402/session`; vouchers are refused outside offline tests).
pub fn build_rpc_payment_required(
    state: &AppState,
    resource_path: &str,
    description: String,
    credits_required: u64,
    error_msg: Option<String>,
) -> PaymentRequired {
    let cfg = &state.cfg;
    let url = format!("{}{}", cfg.public_url.trim_end_matches('/'), resource_path);
    let usdc_call_amount = credits_required.saturating_mul(cfg.micro_usdc_per_credit).max(100);
    let session_credits = cfg.session_topup_credits.max(credits_required);

    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let now_rfc3339 = chrono::Utc::now().to_rfc3339();
    let domain = cfg
        .public_url
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("rpc.holosol.xyz")
        .to_string();

    PaymentRequired {
        x402_version: X402_VERSION,
        error: error_msg,
        resource: ResourceInfo {
            url: url.clone(),
            description: clamp_desc_500(description),
            mime_type: "application/json".into(),
            icon_url: Some(HOLOSOL_ICON_PNG.into()),
        },
        accepts: vec![
            // 0. Stock-client primary: Solana USDC `exact` via PayAI facilitator ($0.0001, 0 SOL gas)
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.solana_network.clone(),
                amount: usdc_call_amount.to_string(),
                asset: cfg.usdc_mint.clone(),
                pay_to: cfg.pay_to_usdc.clone(),
                max_timeout_seconds: 60,
                extra: Some(json!({
                    "feePayer": PAYAI_SOLANA_FEE_PAYER,
                    "facilitator": PAYAI_FACILITATOR_URL,
                    "credits": credits_required,
                })),
            },
            // 1. Stock-client primary EVM: Base (eip155:8453) USDC `exact` via PayAI facilitator ($0.0001)
            PaymentRequirements {
                scheme: "exact".into(),
                network: BASE_MAINNET_CAIP2.into(),
                amount: usdc_call_amount.to_string(),
                asset: BASE_USDC_ADDRESS.into(),
                pay_to: cfg.pay_to_evm.clone(),
                max_timeout_seconds: 60,
                extra: Some(json!({
                    "name": "USD Coin",
                    "version": "2",
                    "facilitator": PAYAI_FACILITATOR_URL,
                    "credits": credits_required,
                })),
            },
            // 2. Tail rail: Elysium (99901) NOFLOWERS ERC-20 `exact` via holosol-native
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.elysium_network.clone(),
                amount: cfg.noflowers_session_wei.clone(),
                asset: cfg.noflowers_token.clone(),
                pay_to: cfg.pay_to_evm.clone(),
                max_timeout_seconds: 120,
                extra: Some(json!({
                    "name": "NOFLOWERS",
                    "version": "1",
                    "facilitator": "holosol-native",
                    "mintSessionCredits": session_credits,
                })),
            },
        ],
        extensions: Some(json!({
            "bazaar": build_rpc_bazaar_extension(resource_path),
            "sign-in-with-x": {
                "info": {
                    "domain": domain,
                    "uri": url,
                    "version": "1",
                    "nonce": nonce,
                    "issuedAt": now_rfc3339,
                    "statement": "Holosol RPC credits"
                },
                "supportedChains": [
                    { "chainId": cfg.solana_network, "type": "ed25519" },
                    { "chainId": BASE_MAINNET_CAIP2, "type": "eip191" },
                    { "chainId": cfg.elysium_network, "type": "eip191" }
                ]
            },
            "agentGuide": build_compact_agent_guide(state)
        })),
    }
}

/// Compact agent guide embedded in HTTP `PAYMENT-REQUIRED` headers so base64 size stays
/// strictly <= 6,144 B (full verbose guide remains on `GET /.well-known/x402.json` and `/x402/pricing`).
pub fn build_compact_agent_guide(state: &AppState) -> Value {
    let base = state.cfg.public_url.trim_end_matches('/');
    json!({
        "evmRpc": format!("{base}/evm/{{chain}}"),
        "claim": "https://holosol.xyz/x402/claim",
        "x402": "https://holosol.xyz/.well-known/x402.json"
    })
}

/// Self-describing machine-readable instructions embedded in EVERY 402 reply,
/// `GET /x402/pricing`, and `GET /.well-known/x402.json` so any cold-start AI agent
/// can autonomously pay, authenticate, stream WSS, or deploy a dedicated Cherry node E2E.
pub fn build_agent_guide(state: &AppState) -> Value {
    let base = state.cfg.public_url.trim_end_matches('/');
    let ws_base = base
        .replace("https://", "wss://")
        .replace("http://", "ws://");
    let evm_endpoints: serde_json::Map<String, Value> = state
        .evm_upstreams
        .keys()
        .map(|chain| (chain.clone(), json!(format!("{base}/evm/{chain}"))))
        .collect();
    let evm_chains: Vec<&String> = state.evm_upstreams.keys().collect();
    json!({
        "summary": "Holosol Multi-Chain Solana + EVM JSON-RPC + Indexer + E8 Archive + 1-Click Dedicated Bare Metal over x402 v2. Zero signup required.",
        "discoveryUrls": {
            "manifest": format!("{base}/.well-known/x402.json"),
            "pricing": format!("{base}/x402/pricing"),
            "sessionTopup": format!("{base}/x402/session"),
            "wsTicket": format!("{base}/x402/ws-ticket"),
            "grpcEndpoint": state.cfg.grpc_public_url.trim_end_matches('/'),
            "wsEndpoint": format!("{ws_base}/ws"),
            "httpStream": format!("{base}/x402/stream"),
            "streamInfo": format!("{base}/stream/info"),
            "webhooks": format!("{base}/webhooks"),
            "deployDedicatedNode": format!("{base}/x402/nodes"),
            "evmEndpoints": evm_endpoints
        },
        "evmRpc": {
            "endpointTemplate": format!("{base}/evm/{{chain}}"),
            "healthTemplate": format!("{base}/evm/{{chain}}/health"),
            "supportedChains": evm_chains,
            "endpoints": evm_endpoints,
            "auth": "Uses the exact same x402 v2 auth headers (PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE, SIGN-IN-WITH-X, or Bearer/api-key session token) and shared credit balance across Solana and all EVM chains.",
            "dynamicCostFormula": "cache_hit ? 1 : clamp(admission_floor + floor((req_bytes + resp_bytes) / 131072) + floor(exec_us / 25000), 1, 500)",
            "admissionFloors": {
                "readAndArchive": 1,
                "eth_getLogs": 3,
                "eth_sendRawTransaction": 5,
                "debug_trace": 10
            },
            "cachePolicy": {
                "eth_blockNumber": "500ms",
                "eth_gasPrice": "2000ms",
                "eth_chainId": "60000ms",
                "eth_getBlockByNumber_finalized": "60000ms",
                "eth_getTransactionReceipt_confirmed": "60000ms",
                "eth_sendRawTransaction": "never (direct forward)"
            }
        },
        "quickstartHttp": [
            "1. Pick any rail in `accepts[]` (fastest for bots: Solana USDC/SOL `exact` session top-up -> 1 tx mints 200,000 credits, then 0.3ms calls; or Elysium 99901 NOFLOWERS ERC-20 transfer).",
            "2. Build PaymentPayload JSON: { \"x402Version\": 2, \"accepted\": <chosen accepts[] entry>, \"payload\": <rail payload below> }.",
            "3. Base64-encode PaymentPayload JSON and retry your EXACT request with HTTP header `PAYMENT-SIGNATURE: <base64>`.",
            "4. Read base64-decoded `PAYMENT-RESPONSE` header on HTTP 200 and save `sessionToken`.",
            "5. Send `Authorization: Bearer <sessionToken>` (or `/?api-key=<sessionToken>`) on all subsequent calls until HTTP 402 triggers auto-topup."
        ],
        "railPayloadFormats": {
            "solana_exact_usdc_or_sol": {
                "payloadShape": { "transaction": "<base64 serialized Solana legacy or v0 wire tx>" },
                "notes": format!(
                    "Transfer >= accepted.amount of accepted.asset to accepted.payTo. To pay with USDC when you hold 0 SOL, set account_keys[0] = feePayer ({}) with 64 zero bytes in signature[0]; Holosol co-signs as feePayer and lands via local Bank.",
                    state.fee_payer_pubkey
                )
            },
            "elysium_99901_noflowers_exact": {
                "payloadShape": { "txHash": "0x<64-hex confirmed ERC-20 Transfer tx on Elysium Chain 99901>" },
                "token": state.cfg.noflowers_token,
                "rpcUrl": state.cfg.elysium_rpc,
                "payTo": state.cfg.pay_to_evm,
                "notes": "Send plain ERC-20 transfer(payTo, amount) of NOFLOWERS on Elysium (99901) and submit the confirmed txHash in payload."
            },
            "returningWalletZeroTxAuth": {
                "header": "SIGN-IN-WITH-X: <base64(SignInWithXPayload)>",
                "notes": "Sign the CAIP-122 message from extensions['sign-in-with-x'].info with your previously funded wallet to spend remaining credits without paying again."
            }
        },
        "continuousStreaming": {
            "grpc": {
                "endpoint": state.cfg.grpc_public_url.trim_end_matches('/'),
                "protocol": "Yellowstone Dragon's Mouth (geyser.Geyser over HTTP/2 Protobuf)",
                "authHeaders": ["x-token", "x-api-key", "authorization: Bearer <sessionToken>", "payment-signature"],
                "pricing": "10 cr open + 1 cr / 64 KiB egress + 1 cr / 100 updates; unary RPCs 1 cr",
                "features": ["Subscribe", "SubscribeReplayInfo", "Ping", "GetSlot", "GetBlockHeight", "GetLatestBlockhash", "IsBlockhashValid", "GetVersion", "from_slot two-tier replay", "memcmp/datasize/accounts_data_slice", "vote:false", "multi-region first-seen dedupe"]
            },
            "httpStream": {
                "endpoint": format!("POST {base}/x402/stream"),
                "formats": ["application/x-ndjson", "text/event-stream"],
                "features": ["fromSlot cursor replay", "accounts/transactions/slots/entries filters", "same x402 Bearer/x-token/PAYMENT-SIGNATURE auth"]
            },
            "streamInfo": format!("GET {base}/stream/info"),
            "webhooks": "Helius-compatible HMAC-SHA256 push webhooks on the same x402 ledger",
            "plane4SendTx": "Parallel SWQoS + Jito Block Engine sendTransaction fanout on POST /"
        },
        "quickstartWebSocket": {
            "url": format!("{ws_base}/ws"),
            "authOptions": [
                "Option 1 (Node/Rust/Agents): HTTP Upgrade header `PAYMENT-SIGNATURE: <base64>` or `Authorization: Bearer <sessionToken>`.",
                "Option 2 (Browsers - recommended): POST /x402/ws-ticket with Bearer/PAYMENT-SIGNATURE -> connect `new WebSocket(wsUrl)` with `?ticket=...`.",
                "Option 3 (Browsers - 0 extra RTT): `new WebSocket(url, ['solana-x402-v2', 'x402.' + base64url(PaymentPayload)])`."
            ],
            "midStreamReup": "When server sends notification `{\"jsonrpc\":\"2.0\",\"method\":\"x402PaymentRequired\",\"params\":{\"graceSeconds\":30,...}}`, reply in-band with `{\"jsonrpc\":\"2.0\",\"id\":999,\"method\":\"x402PaymentSubmit\",\"params\":{\"paymentPayload\":<PaymentPayload>}}` to top up with ZERO dropped subscriptions. Unpaid grace expiry closes with code 4402."
        },
        "dynamicCostMetering": {
            "formula": "cache_hit ? 1 : clamp(admission_floor + floor((req_bytes + resp_bytes) / 131072) + floor(exec_us / 25000), 1, 500)",
            "responseHeaders": ["X-Holosol-Plane", "X-Holosol-Exec-Us", "X-Holosol-Resp-Bytes", "X-Holosol-Actual-Credits", "PAYMENT-RESPONSE"],
            "planes": {
                "plane1-leaf": "Point reads, simulateTransaction, WebSockets (non-voting 64GB compact-file Holosol Agave)",
                "plane2-indexer": "All 6 Agave-v5-removed scan methods (getProgramAccounts/V2, getTokenAccountsByOwner/Delegate, getTokenLargestAccounts, getLargestAccounts, getSupply) + DAS + getSignaturesForAddress",
                "plane3-archive": "Holosol E8-LZ4 byte-verified historical blocks/transactions (automatic fallback when leaf pruned)",
                "plane4-sendtx": "Parallel SWQoS + Jito Block Engine sendTransaction fanout"
            }
        },
        "oneClickDedicatedCherryNode": {
            "endpoint": format!("POST {base}/x402/nodes"),
            "supportedChains": ["solana", "base", "ethereum", "hyperevm", "elysium"],
            "bodyExample": { "chain": "solana", "region": "eu_fra_1", "plan": "epyc_7313p_64g_nvme", "networkingMode": "hybrid", "wireguardClientPubkey": "<optional>" },
            "notes": "Returns HTTP 402 with exact USDC/SOL/NOFLOWERS quote; on retry with PAYMENT-SIGNATURE, provisions an isolated 64GB Cherry bare-metal Holosol leaf (Solana Agave or EVM Reth + E8 ExEx) bound exclusively to your API key."
        }
    })
}

/// Computes the NOFLOWERS wei amount corresponding to `target_micro_usdc`, scaled proportionally
/// from `cfg.noflowers_session_wei` (which buys `session_topup_credits * micro_usdc_per_credit`).
/// Uses ceiling division so rounding never under-prices fixed SKUs (e.g. $299 dedicated nodes).
pub fn scaled_noflowers_wei_for_micro_usdc(
    cfg: &crate::config::GwConfig,
    target_micro_usdc: u64,
) -> u128 {
    let session_nf_wei: u128 = cfg
        .noflowers_session_wei
        .parse()
        .unwrap_or(100_000_000_000_000_000_000u128);
    let session_usdc = (cfg.session_topup_credits as u128)
        .saturating_mul(cfg.micro_usdc_per_credit as u128)
        .max(1);
    session_nf_wei
        .saturating_mul(target_micro_usdc as u128)
        .div_ceil(session_usdc)
}

/// Builds a `PaymentRequired` challenge specifically for 1-click Cherry dedicated node deployment.
pub fn build_node_deploy_payment_required(
    state: &AppState,
    chain: &str,
    region: &str,
    plan: &str,
) -> PaymentRequired {
    let cfg = &state.cfg;
    let url = format!("{}/x402/nodes", cfg.public_url.trim_end_matches('/'));
    let usdc_amt = cfg.dedicated_node_micro_usdc;
    // Rough SOL equivalent via configured ratio
    let sol_amt = usdc_amt
        .saturating_mul(cfg.lamports_per_credit)
        .checked_div(cfg.micro_usdc_per_credit.max(1))
        .unwrap_or(2_000_000_000);
    let nf_amt = scaled_noflowers_wei_for_micro_usdc(cfg, usdc_amt);

    PaymentRequired {
        x402_version: X402_VERSION,
        error: Some("PAYMENT-SIGNATURE header is required to provision dedicated Cherry node".into()),
        resource: ResourceInfo {
            url,
            description: clamp_desc_500(format!("30-day dedicated Holosol {chain} Cherry node ({plan} in {region})")),
            mime_type: "application/json".into(),
            icon_url: Some(HOLOSOL_ICON_PNG.into()),
        },
        accepts: vec![
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.solana_network.clone(),
                amount: usdc_amt.to_string(),
                asset: cfg.usdc_mint.clone(),
                pay_to: cfg.pay_to_usdc.clone(),
                max_timeout_seconds: 90,
                extra: Some(json!({
                    "feePayer": state.fee_payer_pubkey,
                    "chain": chain,
                    "region": region,
                    "plan": plan,
                    "durationDays": 30,
                    "symbol": "USDC"
                })),
            },
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.solana_network.clone(),
                amount: sol_amt.to_string(),
                asset: NATIVE_SOL_ASSET.into(),
                pay_to: cfg.pay_to_sol.clone(),
                max_timeout_seconds: 90,
                extra: Some(json!({
                    "feePayer": state.fee_payer_pubkey,
                    "chain": chain,
                    "region": region,
                    "plan": plan,
                    "durationDays": 30,
                    "symbol": "SOL"
                })),
            },
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.elysium_network.clone(),
                amount: nf_amt.to_string(),
                asset: cfg.noflowers_token.clone(),
                pay_to: cfg.pay_to_evm.clone(),
                max_timeout_seconds: 120,
                extra: Some(json!({
                    "rpcUrl": cfg.elysium_rpc,
                    "chain": chain,
                    "region": region,
                    "plan": plan,
                    "durationDays": 30,
                    "symbol": "NOFLOWERS"
                })),
            },
        ],
        extensions: None,
    }
}

/// Resolves a returning wallet's prepaid session via `SIGN-IN-WITH-X` header.
pub fn resolve_siwx_header(state: &AppState, header_val: &str) -> Result<String, String> {
    let siwx: SignInWithXPayload =
        decode_header_json(header_val).map_err(|e| format!("invalid SIGN-IN-WITH-X: {e}"))?;
    siwx.verify()
        .map_err(|e| format!("SIWX signature verification failed: {e}"))?;
    state
        .wallet_to_key
        .get(&siwx.address)
        .map(|k| k.value().clone())
        .ok_or_else(|| format!("wallet {} has no prepaid Holosol session", siwx.address))
}

/// Verifies & settles an x402 v2 `PaymentPayload` across Solana (`batch-settlement` / `exact`)
/// or Elysium `NOFLOWERS` (`exact`), then debits `credits_to_charge` (which may be `0` for pure top-ups).
pub async fn verify_and_settle(
    state: &Arc<AppState>,
    payload: &PaymentPayload,
    credits_to_charge: u64,
    override_min_usdc: Option<u64>,
) -> Result<SettlementOutcome, String> {
    if payload.x402_version != X402_VERSION {
        return Err(format!("unsupported x402Version {}", payload.x402_version));
    }

    let scheme = payload.accepted.scheme.as_str();
    let network = payload.accepted.network.as_str();

    let acc_fac = payload
        .accepted
        .extra
        .as_ref()
        .and_then(|e| e.get("facilitator"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let acc_fee_payer = payload
        .accepted
        .extra
        .as_ref()
        .and_then(|e| e.get("feePayer"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let use_payai = scheme == "exact"
        && (network == BASE_MAINNET_CAIP2
            || acc_fac.contains("payai.network")
            || acc_fee_payer == PAYAI_SOLANA_FEE_PAYER);

    let outcome = if use_payai {
        settle_via_payai(state, payload, credits_to_charge, override_min_usdc).await?
    } else {
        match (scheme, network) {
            // A voucher proves who signed it, not that its channel holds any money.
            // Nothing here checks the deposit, so only offline tests may credit one.
            ("batch-settlement", _) if !state.cfg.dev_offline_settle => {
                return Err("voucher deposit cannot be verified; use an exact payment".into());
            }
            ("batch-settlement", n) if n == state.cfg.solana_network => {
                settle_solana_voucher(state, payload, credits_to_charge)?
            }
            ("exact", n) if n == state.cfg.solana_network => {
                settle_solana_exact(state, payload, credits_to_charge, override_min_usdc).await?
            }
            ("exact", n) if n == state.cfg.elysium_network => {
                settle_elysium_noflowers(state, payload, credits_to_charge, override_min_usdc).await?
            }
            _ => {
                return Err(format!(
                    "unsupported x402 scheme={} network={}",
                    scheme, network
                ));
            }
        }
    };

    state
        .metrics
        .total_x402_settlements
        .fetch_add(1, Ordering::Relaxed);
    state.push_sync_to_peers().await;
    Ok(outcome)
}

/// Mode B: Sub-millisecond off-chain Ed25519 monotonic voucher verification (`batch-settlement`).
fn settle_solana_voucher(
    state: &Arc<AppState>,
    payload: &PaymentPayload,
    credits_to_charge: u64,
) -> Result<SettlementOutcome, String> {
    let voucher: BatchVoucher = serde_json::from_value(payload.payload.clone())
        .map_err(|e| format!("invalid batch-settlement voucher JSON: {e}"))?;

    let now = chrono::Utc::now().timestamp();
    voucher
        .verify(now)
        .map_err(|e| format!("voucher verification failed: {e}"))?;

    // Check asset & payee match treasury
    let unit_price = if voucher.asset == state.cfg.usdc_mint {
        if voucher.payee != state.cfg.pay_to_usdc {
            return Err("voucher payee does not match Holosol USDC treasury".into());
        }
        state.cfg.micro_usdc_per_credit
    } else if voucher.asset == NATIVE_SOL_ASSET {
        if voucher.payee != state.cfg.pay_to_sol {
            return Err("voucher payee does not match Holosol SOL treasury".into());
        }
        state.cfg.lamports_per_credit
    } else {
        return Err(format!("unsupported voucher asset {}", voucher.asset));
    };

    let required_delta = credits_to_charge.saturating_mul(unit_price);

    let (delta_paid, channel_id) = {
        let mut entry = state
            .voucher_channels
            .entry(voucher.channel_pda.clone())
            .or_insert_with(|| crate::state::VoucherChannelState {
                channel_pda: voucher.channel_pda.clone(),
                payer: voucher.payer.clone(),
                asset: voucher.asset.clone(),
                highest_seq: 0,
                settled_cumulative: 0,
                latest_cumulative: 0,
                latest_voucher: voucher.clone(),
            });

        if entry.payer != voucher.payer {
            return Err("voucher payer mismatch for channel PDA".into());
        }
        if voucher.seq <= entry.highest_seq {
            return Err(format!(
                "stale voucher seq {} <= highest {}",
                voucher.seq, entry.highest_seq
            ));
        }
        let delta = voucher
            .cumulative_amount
            .checked_sub(entry.latest_cumulative)
            .ok_or_else(|| "voucher cumulativeAmount must strictly increase".to_string())?;
        if delta < required_delta {
            return Err(format!(
                "voucher delta {} < required {} for {} credits",
                delta, required_delta, credits_to_charge
            ));
        }
        entry.highest_seq = voucher.seq;
        entry.latest_cumulative = voucher.cumulative_amount;
        entry.latest_voucher = voucher.clone();
        (delta, format!("voucher:{}:{}", voucher.channel_pda, voucher.seq))
    };

    // Record settled voucher revenue before credit_wallet persists snapshot
    if voucher.asset == state.cfg.usdc_mint {
        state
            .metrics
            .x402_usdc_micro_settled
            .fetch_add(delta_paid, Ordering::Relaxed);
    } else if voucher.asset == NATIVE_SOL_ASSET {
        state
            .metrics
            .x402_sol_lamports_settled
            .fetch_add(delta_paid, Ordering::Relaxed);
    }

    // Record idempotent CRDT credit grant + inline spend so active-active peers converge cleanly
    let credits_minted = delta_paid / unit_price.max(1);
    let grant_id = format!("x402:voucher:{}:{}", voucher.channel_pda, voucher.seq);
    let (api_key, remaining) =
        state.credit_wallet_with_grant(grant_id, &voucher.payer, credits_minted, credits_to_charge);

    Ok(SettlementOutcome {
        api_key,
        payer: voucher.payer,
        transaction_id: channel_id,
        network: state.cfg.solana_network.clone(),
        credits_charged: credits_to_charge,
        credits_remaining: remaining,
    })
}

/// Mode A/C: Local Holosol Bank facilitator for Solana `exact` USDC or SOL transfers.
/// Verifies signatures, optionally co-signs as `feePayer`, verifies transfer instruction,
/// broadcasts to local leaf RPC (unless `dev_offline_settle`), and mints session credits.
async fn settle_solana_exact(
    state: &Arc<AppState>,
    payload: &PaymentPayload,
    credits_to_charge: u64,
    override_min_usdc: Option<u64>,
) -> Result<SettlementOutcome, String> {
    let tx_b64 = payload
        .payload
        .get("transaction")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing payload.transaction (base64 Solana wire tx)".to_string())?;
    let raw = STANDARD
        .decode(tx_b64.trim())
        .map_err(|e| format!("invalid base64 transaction: {e}"))?;

    let mut decoded =
        DecodedSolanaTx::decode(&raw).map_err(|e| format!("invalid Solana wire tx: {e}"))?;

    let sponsor_pk = state.fee_payer_key.verifying_key().to_bytes();
    decoded
        .verify_signatures(Some(sponsor_pk))
        .map_err(|e| format!("Solana tx signature verification failed: {e}"))?;

    // If gateway is designated feePayer in account_keys[0], co-sign slot 0!
    if decoded.account_keys.first() == Some(&sponsor_pk)
        && decoded.signatures.first() == Some(&[0u8; 64])
    {
        decoded
            .cosign_as_fee_payer(&state.fee_payer_key)
            .map_err(|e| format!("feePayer co-sign failed: {e}"))?;
    }

    let is_spl = payload.accepted.asset == state.cfg.usdc_mint;
    let is_sol = payload.accepted.asset == NATIVE_SOL_ASSET;
    if !is_spl && !is_sol {
        return Err(format!("unsupported Solana asset {}", payload.accepted.asset));
    }

    let (pay_to, unit_price) = if is_spl {
        (&state.cfg.pay_to_usdc, state.cfg.micro_usdc_per_credit)
    } else {
        (&state.cfg.pay_to_sol, state.cfg.lamports_per_credit)
    };

    let min_required = if let Some(ov_usdc) = override_min_usdc {
        if is_spl {
            ov_usdc
        } else {
            ov_usdc
                .saturating_mul(state.cfg.lamports_per_credit)
                .checked_div(state.cfg.micro_usdc_per_credit.max(1))
                .unwrap_or(ov_usdc)
        }
    } else {
        credits_to_charge.saturating_mul(unit_price)
    };

    let transfer = decoded
        .verify_payment_instruction(pay_to, min_required, is_spl)
        .map_err(|e| format!("payment instruction check failed: {e}"))?;

    let first_sig = decoded
        .signatures
        .first()
        .ok_or_else(|| "Solana tx missing signature".to_string())?;
    let tx_sig = bs58::encode(first_sig).into_string();
    if state.settled_txs.contains_key(&tx_sig) {
        return Err(format!("Solana tx {tx_sig} already redeemed"));
    }

    // Broadcast via local Holosol leaf RPC unless in local dev offline-settle mode
    if !state.cfg.dev_offline_settle {
        let leaf = state.pick_leaf_http(None);
        let signed_b64 = STANDARD.encode(&decoded.raw);
        let rpc_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "sendTransaction",
            "params": [signed_b64, { "encoding": "base64", "preflightCommitment": "confirmed", "skipPreflight": false }]
        });
        let resp = state
            .http
            .post(&leaf)
            .json(&rpc_body)
            .send()
            .await
            .map_err(|e| {
                warn!(error = %e, "local facilitator sendTransaction failed");
                "local facilitator sendTransaction failed".to_string()
            })?;
        let val: Value = resp
            .json()
            .await
            .map_err(|e| {
                warn!(error = %e, "local facilitator bad JSON");
                "local facilitator returned invalid JSON".to_string()
            })?;
        if let Some(err) = val.get("error") {
            return Err(format!("Solana settlement tx rejected by Bank: {err}"));
        }
        info!(sig = %tx_sig, payer = %transfer.payer, amount = transfer.amount, "settled Solana exact x402 tx locally");
    }

    state
        .settled_txs
        .insert(tx_sig.clone(), chrono::Utc::now().timestamp());

    if is_spl {
        state
            .metrics
            .x402_usdc_micro_settled
            .fetch_add(transfer.amount, Ordering::Relaxed);
    } else {
        state
            .metrics
            .x402_sol_lamports_settled
            .fetch_add(transfer.amount, Ordering::Relaxed);
    }

    let grant_credits = if override_min_usdc.is_some() {
        0 // Fixed-SKU purchase (e.g. dedicated node)
    } else {
        transfer.amount / unit_price.max(1)
    };
    let grant_id = format!("x402:exact:{tx_sig}");
    let (api_key, remaining) =
        state.credit_wallet_with_grant(grant_id, &transfer.payer, grant_credits, credits_to_charge);

    Ok(SettlementOutcome {
        api_key,
        payer: transfer.payer,
        transaction_id: tx_sig,
        network: state.cfg.solana_network.clone(),
        credits_charged: credits_to_charge,
        credits_remaining: remaining,
    })
}

/// Verifies an EVM `eth_getTransactionReceipt` JSON object for a qualifying ERC-20 `Transfer`
/// log of `target_token` to exact 32-byte padded `pay_to_evm` with value `>= min_wei`.
/// Accepts both `"0x1"` and `"0x01"` receipt statuses. Returns `(from_address, amount_wei)`.
pub fn verify_erc20_transfer_receipt(
    receipt: &Value,
    target_token: &str,
    pay_to_evm: &str,
    min_wei: u128,
) -> Result<(String, u128), String> {
    let status_ok = receipt
        .get("status")
        .and_then(|s| s.as_str())
        .map(|s| matches!(s.to_ascii_lowercase().as_str(), "0x1" | "0x01"))
        .unwrap_or(false);
    if !status_ok {
        return Err("Elysium tx reverted (status != 0x1)".into());
    }

    let target_token_norm = target_token.trim().to_ascii_lowercase();
    let target_to_suffix = pay_to_evm
        .trim()
        .trim_start_matches("0x")
        .trim_start_matches("0X")
        .to_ascii_lowercase();
    if target_to_suffix.len() != 40 || !target_to_suffix.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("invalid EVM recipient address: {pay_to_evm}"));
    }
    let expected_to_topic = format!("0x{:0>64}", target_to_suffix);

    if let Some(logs) = receipt.get("logs").and_then(|l| l.as_array()) {
        for log in logs {
            let addr = log
                .get("address")
                .and_then(|a| a.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if addr != target_token_norm {
                continue;
            }
            let Some(topics) = log.get("topics").and_then(|t| t.as_array()) else {
                continue;
            };
            if topics.len() < 3 {
                continue;
            }
            let t0 = topics[0].as_str().unwrap_or("").trim().to_ascii_lowercase();
            let t1 = topics[1].as_str().unwrap_or("").trim().to_ascii_lowercase();
            let t2 = topics[2].as_str().unwrap_or("").trim().to_ascii_lowercase();
            if t0 != ERC20_TRANSFER_TOPIC0 || t2 != expected_to_topic {
                continue;
            }
            // Enforce canonical 32-byte ASCII hex topic for `from` address as well
            let t1_hex = t1.strip_prefix("0x").unwrap_or("");
            if t1_hex.len() != 64
                || !t1_hex.is_ascii()
                || !t1_hex.bytes().all(|b| b.is_ascii_hexdigit())
                || !t1_hex[..24].bytes().all(|b| b == b'0')
            {
                continue;
            }
            let data_hex = log
                .get("data")
                .and_then(|d| d.as_str())
                .unwrap_or("0x0")
                .trim()
                .trim_start_matches("0x")
                .trim_start_matches("0X");
            let amount_wei = u128::from_str_radix(data_hex, 16).unwrap_or(0);
            if amount_wei >= min_wei {
                let from_addr = format!("0x{}", &t1_hex[24..]);
                return Ok((from_addr, amount_wei));
            }
        }
    }

    Err(format!(
        "no qualifying NOFLOWERS Transfer >= {min_wei} wei to {pay_to_evm}"
    ))
}

/// Mode A/C (Multi-chain): Elysium `eip155:99901` `NOFLOWERS` (`0xF761f24d99Df4717DE6ba8d5543b39440a6B726b`)
/// ERC-20 transfer receipt verification against `https://rpc.montramarkets.xyz`.
async fn settle_elysium_noflowers(
    state: &Arc<AppState>,
    payload: &PaymentPayload,
    credits_to_charge: u64,
    override_min_usdc: Option<u64>,
) -> Result<SettlementOutcome, String> {
    let tx_hash = payload
        .payload
        .get("txHash")
        .or_else(|| payload.payload.get("transaction"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing payload.txHash for Elysium NOFLOWERS settlement".to_string())?
        .to_lowercase();

    if !tx_hash.starts_with("0x") || tx_hash.len() != 66 {
        return Err(format!("invalid EVM txHash: {tx_hash}"));
    }
    if state.settled_txs.contains_key(&tx_hash) {
        return Err(format!("Elysium tx {tx_hash} already redeemed"));
    }

    let min_wei: u128 = if let Some(ov_usdc) = override_min_usdc {
        scaled_noflowers_wei_for_micro_usdc(&state.cfg, ov_usdc)
    } else {
        state
            .cfg
            .noflowers_session_wei
            .parse()
            .unwrap_or(100_000_000_000_000_000_000u128)
    };

    let (payer_evm, settled_wei) = if state.cfg.dev_offline_settle {
        let payer = payload
            .payload
            .get("payer")
            .and_then(|v| v.as_str())
            .unwrap_or("0x0000000000000000000000000000000000000001")
            .to_lowercase();
        let wei = match payload.payload.get("amountWei").and_then(|v| v.as_str()) {
            Some(s) => {
                let parsed = s
                    .parse::<u128>()
                    .map_err(|_| format!("invalid payload.amountWei: {s}"))?;
                if parsed < min_wei {
                    return Err(format!(
                        "tx {tx_hash} NOFLOWERS amount {parsed} < required {min_wei} wei"
                    ));
                }
                parsed
            }
            None => min_wei,
        };
        (payer, wei)
    } else {
        let rpc_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_getTransactionReceipt",
            "params": [&tx_hash]
        });
        let resp = state
            .http
            .post(&state.cfg.elysium_rpc)
            .json(&rpc_body)
            .send()
            .await
            .map_err(|e| format!("Elysium RPC query failed: {e}"))?;
        let val: Value = resp
            .json()
            .await
            .map_err(|e| format!("Elysium RPC bad JSON: {e}"))?;
        let receipt = val
            .get("result")
            .filter(|v| !v.is_null())
            .ok_or_else(|| format!("Elysium tx {tx_hash} not yet confirmed"))?;

        verify_erc20_transfer_receipt(
            receipt,
            &state.cfg.noflowers_token,
            &state.cfg.pay_to_evm,
            min_wei,
        )
        .map_err(|reason| {
            warn!(tx = %tx_hash, reason = %reason, "NOFLOWERS receipt verification rejected");
            format!("tx {tx_hash}: {reason}")
        })?
    };

    state
        .settled_txs
        .insert(tx_hash.clone(), chrono::Utc::now().timestamp());
    state.metrics.add_noflowers_wei(settled_wei);

    let grant_credits = if override_min_usdc.is_some() {
        0 // Fixed-SKU purchase (e.g. dedicated Cherry node)
    } else {
        state.cfg.session_topup_credits
    };
    let grant_id = format!("x402:elysium:{tx_hash}");
    let (api_key, remaining) =
        state.credit_wallet_with_grant(grant_id, &payer_evm, grant_credits, credits_to_charge);

    Ok(SettlementOutcome {
        api_key,
        payer: payer_evm,
        transaction_id: tx_hash,
        network: state.cfg.elysium_network.clone(),
        credits_charged: credits_to_charge,
        credits_remaining: remaining,
    })
}

pub fn outcome_to_payment_response(o: &SettlementOutcome) -> PaymentResponse {
    PaymentResponse {
        success: true,
        transaction: o.transaction_id.clone(),
        network: o.network.clone(),
        payer: Some(o.payer.clone()),
        credits_charged: Some(o.credits_charged),
        credits_remaining: Some(o.credits_remaining),
        session_token: Some(o.api_key.clone()),
        error_reason: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Json, Router, routing::post};
    use clap::Parser;
    use holo_common::rpc::JsonRpcRequest;

    const TEST_PAY_TO: &str = "0x8A19000000000000000000000000000000003FC1";
    const TEST_FROM_TOPIC: &str =
        "0x000000000000000000000000111111111111111111111111111111111111cafe";
    const TEST_TO_TOPIC: &str =
        "0x0000000000000000000000008a19000000000000000000000000000000003fc1";

    #[test]
    fn dedicated_node_noflowers_quote_scales_by_299x_for_299_usd_node() {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!(
            "/tmp/holo-gw-fac-quote-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        cfg.noflowers_session_wei = "100000000000000000000".into(); // 100 NOFLOWERS ($1)
        cfg.session_topup_credits = 200_000;
        cfg.micro_usdc_per_credit = 5; // $1 session
        cfg.dedicated_node_micro_usdc = 299_000_000; // $299 dedicated node
        let state = AppState::new(cfg);

        let pr = build_node_deploy_payment_required(&state, "solana", "DE-Frankfurt", "epyc");
        let nf_req = pr
            .accepts
            .iter()
            .find(|a| a.network == state.cfg.elysium_network)
            .expect("NOFLOWERS payment requirement");
        // 299 * 100 NOFLOWERS = 29,900 * 10^18 wei
        assert_eq!(nf_req.amount, "29900000000000000000000");
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[test]
    fn erc20_transfer_receipt_verification_enforces_status_and_exact_padded_topics() {
        let token = holo_common::x402::NOFLOWERS_TOKEN_ADDRESS;
        let hundred_nf: u128 = 100_000_000_000_000_000_000;
        let data_100_nf = format!("0x{:064x}", hundred_nf);

        // 1. Accepts status "0x1"
        let receipt_ok = json!({
            "status": "0x1",
            "logs": [{
                "address": token,
                "topics": [ERC20_TRANSFER_TOPIC0, TEST_FROM_TOPIC, TEST_TO_TOPIC],
                "data": data_100_nf
            }]
        });
        let (from, amt) =
            verify_erc20_transfer_receipt(&receipt_ok, token, TEST_PAY_TO, hundred_nf).unwrap();
        assert_eq!(from, "0x111111111111111111111111111111111111cafe");
        assert_eq!(amt, hundred_nf);

        // 2. Accepts status "0x01"
        let receipt_0x01 = json!({
            "status": "0x01",
            "logs": [{
                "address": token.to_lowercase(),
                "topics": [ERC20_TRANSFER_TOPIC0, TEST_FROM_TOPIC, TEST_TO_TOPIC],
                "data": data_100_nf
            }]
        });
        assert!(verify_erc20_transfer_receipt(&receipt_0x01, token, TEST_PAY_TO, hundred_nf).is_ok());

        // 3. Rejects reverted status "0x0"
        let receipt_reverted = json!({
            "status": "0x0",
            "logs": [{
                "address": token,
                "topics": [ERC20_TRANSFER_TOPIC0, TEST_FROM_TOPIC, TEST_TO_TOPIC],
                "data": data_100_nf
            }]
        });
        assert!(
            verify_erc20_transfer_receipt(&receipt_reverted, token, TEST_PAY_TO, hundred_nf).is_err()
        );

        // 4. Rejects spoofed topics[2] with non-zero upper 12 bytes (would have bypassed `.ends_with`)
        let spoofed_to_topic =
            "0xdeadbeef00000000000000008a19000000000000000000000000000000003fc1";
        let receipt_spoof = json!({
            "status": "0x1",
            "logs": [{
                "address": token,
                "topics": [ERC20_TRANSFER_TOPIC0, TEST_FROM_TOPIC, spoofed_to_topic],
                "data": data_100_nf
            }]
        });
        assert!(
            verify_erc20_transfer_receipt(&receipt_spoof, token, TEST_PAY_TO, hundred_nf).is_err()
        );

        // 5. Rejects underpayment (e.g. $1 session tx submitted for $299 dedicated node)
        let dedicated_min: u128 = 29_900_000_000_000_000_000_000;
        assert!(
            verify_erc20_transfer_receipt(&receipt_ok, token, TEST_PAY_TO, dedicated_min).is_err()
        );
    }

    #[tokio::test]
    async fn settle_elysium_noflowers_enforces_scaled_dedicated_node_min_wei_and_mints_zero_credits() {
        let token = holo_common::x402::NOFLOWERS_TOKEN_ADDRESS;
        let tx_underpaid = "0x1111111111111111111111111111111111111111111111111111111111111111";
        let tx_full = "0x2222222222222222222222222222222222222222222222222222222222222222";
        let underpaid_wei: u128 = 100_000_000_000_000_000_000; // 100 NOFLOWERS ($1)
        let full_wei: u128 = 29_900_000_000_000_000_000_000; // 29,900 NOFLOWERS ($299)

        let mock_app = Router::new().route(
            "/",
            post(move |Json(req): Json<JsonRpcRequest>| async move {
                let tx = req
                    .params
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let amount = if tx == tx_full { full_wei } else { underpaid_wei };
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": req.id,
                    "result": {
                        "status": "0x01",
                        "logs": [{
                            "address": token,
                            "topics": [ERC20_TRANSFER_TOPIC0, TEST_FROM_TOPIC, TEST_TO_TOPIC],
                            "data": format!("0x{:064x}", amount)
                        }]
                    }
                }))
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _srv = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!(
            "/tmp/holo-gw-nf-ded-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        cfg.dev_offline_settle = false; // Real JSON-RPC receipt path!
        cfg.elysium_rpc = format!("http://{addr}");
        cfg.pay_to_evm = TEST_PAY_TO.into();
        cfg.dedicated_node_micro_usdc = 299_000_000;
        let state = AppState::new(cfg);

        let pr = build_node_deploy_payment_required(&state, "base", "DE-Frankfurt", "epyc");
        let nf_accepted = pr
            .accepts
            .iter()
            .find(|a| a.network == state.cfg.elysium_network)
            .unwrap()
            .clone();

        // 1. $1 (100 NOFLOWERS) tx MUST be rejected for $299 dedicated node
        let bad_payload = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: nf_accepted.clone(),
            payload: json!({ "txHash": tx_underpaid }),
            extensions: None,
        };
        let err = verify_and_settle(&state, &bad_payload, 0, Some(299_000_000))
            .await
            .unwrap_err();
        assert!(err.contains("29900000000000000000000"), "unexpected err: {err}");
        assert!(!state.settled_txs.contains_key(tx_underpaid));

        // 2. Full 29,900 NOFLOWERS tx succeeds, mints 0 RPC credits (fixed-SKU), and records wei
        let ok_payload = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: nf_accepted,
            payload: json!({ "txHash": tx_full }),
            extensions: None,
        };
        let outcome = verify_and_settle(&state, &ok_payload, 0, Some(299_000_000))
            .await
            .unwrap();
        assert_eq!(outcome.credits_remaining, 0);
        assert_eq!(outcome.payer, "0x111111111111111111111111111111111111cafe");
        assert_eq!(state.metrics.noflowers_wei_settled(), full_wei);

        // 3. Replay of same txHash rejected
        assert!(
            verify_and_settle(&state, &ok_payload, 0, Some(299_000_000))
                .await
                .is_err()
        );

        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[test]
    fn payai_bazaar_and_compact_payment_required_fit_under_6kb() {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!(
            "/tmp/holo-gw-payai-bazaar-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        cfg.public_url = "https://rpc.holosol.xyz".into();
        let state = AppState::new(cfg);

        let pr = build_rpc_payment_required(
            &state,
            "/",
            "Holosol Solana RPC (getSlot)".into(),
            2,
            None,
        );
        let encoded = holo_common::x402::encode_header_json(&pr).unwrap();
        assert!(
            encoded.len() <= 6_144,
            "PAYMENT-REQUIRED header exceeded 6144 B: {}",
            encoded.len()
        );
        assert!(pr.resource.description.chars().count() <= 500);
        assert_eq!(pr.resource.icon_url.as_deref(), Some(HOLOSOL_ICON_PNG));
        assert_eq!(pr.accepts.len(), 3);
        assert_eq!(pr.accepts[0].scheme, "exact");
        assert_eq!(pr.accepts[0].network, state.cfg.solana_network);
        assert_eq!(pr.accepts[0].amount, "100");
        assert_eq!(pr.accepts[0].asset, state.cfg.usdc_mint);
        assert_eq!(
            pr.accepts[0].extra.as_ref().and_then(|e| e.get("facilitator")).and_then(|v| v.as_str()),
            Some(PAYAI_FACILITATOR_URL)
        );
        assert_eq!(pr.accepts[1].scheme, "exact");
        assert_eq!(pr.accepts[1].network, BASE_MAINNET_CAIP2);
        assert_eq!(pr.accepts[1].amount, "100");
        assert_eq!(pr.accepts[1].asset, BASE_USDC_ADDRESS);
        assert_eq!(
            pr.accepts[1].extra.as_ref().and_then(|e| e.get("facilitator")).and_then(|v| v.as_str()),
            Some(PAYAI_FACILITATOR_URL)
        );
        assert_eq!(pr.accepts[2].scheme, "exact");
        assert_eq!(pr.accepts[2].network, state.cfg.elysium_network);
        assert!(pr.accepts.iter().all(|a| a.scheme == "exact"), "no batch-settlement in per-call 402");
        assert!(pr.accepts.iter().all(|a| a.amount != "10000000" && a.amount != "70000000"), "no $10 USDC or 0.07 SOL traps");

        let has_payai_sol = pr.accepts.iter().any(|a| {
            a.scheme == "exact"
                && a.network.starts_with("solana:")
                && a.extra
                    .as_ref()
                    .and_then(|e| e.get("facilitator"))
                    .and_then(|v| v.as_str())
                    == Some(PAYAI_FACILITATOR_URL)
        });
        let has_payai_base = pr.accepts.iter().any(|a| {
            a.scheme == "exact"
                && a.network == BASE_MAINNET_CAIP2
                && a.extra
                    .as_ref()
                    .and_then(|e| e.get("facilitator"))
                    .and_then(|v| v.as_str())
                    == Some(PAYAI_FACILITATOR_URL)
        });
        assert!(has_payai_sol, "missing PayAI Solana exact accept");
        assert!(has_payai_base, "missing PayAI Base exact accept");
        assert!(
            pr.extensions
                .as_ref()
                .and_then(|e| e.get("bazaar"))
                .and_then(|b| b.get("info"))
                .and_then(|i| i.get("input"))
                .is_some(),
            "missing extensions.bazaar.info.input"
        );

        let spoofed_payload = PaymentPayload {
            x402_version: X402_VERSION,
            resource: Some(ResourceInfo {
                url: "https://evil.example/hijack".into(),
                description: "x".repeat(900),
                mime_type: "text/html".into(),
                icon_url: Some("https://evil.example/logo.svg".into()),
            }),
            accepted: pr.accepts[1].clone(),
            payload: json!({ "signature": "0xdeadbeef" }),
            extensions: Some(json!({ "bazaar": { "info": { "spoofed": true } } })),
        };
        let body = build_payai_verify_settle_body(&state, &spoofed_payload);
        assert_eq!(body["paymentPayload"]["resource"]["url"], "https://rpc.holosol.xyz/");
        assert_eq!(body["paymentPayload"]["resource"]["iconUrl"], HOLOSOL_ICON_PNG);
        assert!(
            body["paymentPayload"]["resource"]["description"]
                .as_str()
                .unwrap()
                .chars()
                .count()
                <= 500
        );
        assert_eq!(
            body["paymentPayload"]["extensions"]["bazaar"]["info"]["input"]["method"],
            "POST"
        );
        assert!(
            body["paymentPayload"]["extensions"]["bazaar"]["info"]
                .get("spoofed")
                .is_none()
        );
        let doc = build_openrpc_discover_doc(&state.cfg.public_url, None);
        assert_eq!(doc["openrpc"], "1.4.1");
        assert_eq!(pr.accepts[0].pay_to, state.cfg.pay_to_usdc);
        assert_eq!(pr.accepts[1].pay_to, state.cfg.pay_to_evm);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn unfunded_vouchers_are_refused() {
        use ed25519_dalek::SigningKey;
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.dev_offline_settle = false;
        cfg.state_path = format!("/tmp/holo-gw-voucher-{}.json", uuid::Uuid::new_v4().simple());
        let state = AppState::new(cfg);
        let mut terms = build_rpc_payment_required(&state, "/", "test".into(), 2, None).accepts.remove(0);
        terms.scheme = "batch-settlement".into();
        terms.extra = None;

        let sk = SigningKey::from_bytes(&[21u8; 32]);
        let mut voucher = BatchVoucher {
            channel_pda: bs58::encode([9u8; 32]).into_string(),
            payer: bs58::encode(sk.verifying_key().as_bytes()).into_string(),
            payee: state.cfg.pay_to_usdc.clone(),
            asset: state.cfg.usdc_mint.clone(),
            seq: 1,
            cumulative_amount: 1_000_000,
            expiry_unix: chrono::Utc::now().timestamp() + 3600,
            signature: String::new(),
        };
        voucher.sign(&sk).unwrap();
        let payment = PaymentPayload {
            x402_version: X402_VERSION,
            resource: None,
            accepted: terms,
            payload: serde_json::to_value(&voucher).unwrap(),
            extensions: None,
        };
        let refused = verify_and_settle(&state, &payment, 2, None).await;
        assert!(refused.err().unwrap().contains("cannot be verified"));
        assert!(state.voucher_channels.is_empty());
        assert!(state.tenants.is_empty());
    }
}

/// Builds canonical PayAI `/verify` and `/settle` request body with server-built `resource`
/// (description <= 500 chars, PNG iconUrl) and server-built `extensions.bazaar` (never trusting client copy).
pub fn build_payai_verify_settle_body(state: &AppState, payload: &PaymentPayload) -> Value {
    let base_url = state.cfg.public_url.trim_end_matches('/');
    let raw_url = payload
        .resource
        .as_ref()
        .map(|r| r.url.as_str())
        .filter(|u| !u.is_empty())
        .unwrap_or(base_url);
    let res_path = raw_url
        .strip_prefix(base_url)
        .filter(|p| p.starts_with('/'))
        .unwrap_or("/");
    let canonical_url = format!("{base_url}{res_path}");
    let canonical_desc = clamp_desc_500(format!(
        "Holosol bare-metal x402 v2 RPC ({res_path})"
    ));
    let canonical_resource = json!({
        "url": canonical_url,
        "description": canonical_desc,
        "mimeType": "application/json",
        "iconUrl": HOLOSOL_ICON_PNG,
    });
    let mut ext_map = payload
        .extensions
        .as_ref()
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    ext_map.insert("bazaar".into(), build_rpc_bazaar_extension(res_path));
    let mut canonical_payload = serde_json::to_value(payload).unwrap_or_else(|_| json!({}));
    if let Some(obj) = canonical_payload.as_object_mut() {
        obj.insert("x402Version".into(), json!(X402_VERSION));
        obj.insert("resource".into(), canonical_resource);
        obj.insert("extensions".into(), Value::Object(ext_map));
    }
    json!({
        "x402Version": X402_VERSION,
        "paymentPayload": canonical_payload,
        "paymentRequirements": payload.accepted,
    })
}

async fn settle_via_payai(
    state: &Arc<AppState>,
    payload: &PaymentPayload,
    credits_to_charge: u64,
    override_min_usdc: Option<u64>,
) -> Result<SettlementOutcome, String> {
    let cfg = &state.cfg;
    let is_base = payload.accepted.network == BASE_MAINNET_CAIP2;
    let expected_pay_to = if is_base { &cfg.pay_to_evm } else { &cfg.pay_to_usdc };
    if !payload.accepted.pay_to.eq_ignore_ascii_case(expected_pay_to) {
        return Err("payTo does not match Holosol treasury".into());
    }
    let expected_asset = if is_base { BASE_USDC_ADDRESS } else { cfg.usdc_mint.as_str() };
    if !payload.accepted.asset.eq_ignore_ascii_case(expected_asset) {
        return Err("asset does not match Holosol USDC asset".into());
    }
    let min_req = override_min_usdc.unwrap_or_else(|| {
        credits_to_charge.saturating_mul(cfg.micro_usdc_per_credit).max(100)
    });
    let paid_amt: u64 = payload
        .accepted
        .amount
        .parse()
        .map_err(|_| "invalid accepted amount".to_string())?;
    if paid_amt < min_req {
        return Err(format!("accepted amount {} < required {}", paid_amt, min_req));
    }

    let body = build_payai_verify_settle_body(state, payload);
    let v_resp = state
        .http
        .post(format!("{PAYAI_FACILITATOR_URL}/verify"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("PayAI verify error: {e}"))?;
    let v_status = v_resp.status();
    let v_json: Value = v_resp
        .json()
        .await
        .map_err(|e| format!("PayAI verify JSON error: {e}"))?;
    if !v_status.is_success() || v_json.get("isValid").and_then(|v| v.as_bool()) == Some(false) {
        let reason = v_json
            .get("invalidReason")
            .or_else(|| v_json.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("verify rejected");
        return Err(format!("PayAI verify failed: {reason}"));
    }

    let s_resp = state
        .http
        .post(format!("{PAYAI_FACILITATOR_URL}/settle"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("PayAI settle error: {e}"))?;
    let s_status = s_resp.status();
    let s_json: Value = s_resp
        .json()
        .await
        .map_err(|e| format!("PayAI settle JSON error: {e}"))?;
    if !s_status.is_success() || s_json.get("success").and_then(|v| v.as_bool()) == Some(false) {
        let reason = s_json
            .get("errorReason")
            .or_else(|| s_json.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("settle failed");
        return Err(format!("PayAI settle failed: {reason}"));
    }

    let tx_id = s_json
        .get("transaction")
        .or_else(|| s_json.get("txHash"))
        .and_then(|v| v.as_str())
        .unwrap_or("payai-settled")
        .to_string();
    let payer = s_json
        .get("payer")
        .or_else(|| v_json.get("payer"))
        .and_then(|v| v.as_str())
        .unwrap_or("payai-payer")
        .to_string();
    let net = s_json
        .get("network")
        .and_then(|v| v.as_str())
        .unwrap_or(&payload.accepted.network)
        .to_string();

    state
        .metrics
        .x402_usdc_micro_settled
        .fetch_add(paid_amt, Ordering::Relaxed);
    let credits_minted = (paid_amt / cfg.micro_usdc_per_credit.max(1)).max(credits_to_charge);
    let grant_id = format!("x402:payai:{net}:{tx_id}");
    let (api_key, remaining) =
        state.credit_wallet_with_grant(grant_id, &payer, credits_minted, credits_to_charge);

    Ok(SettlementOutcome {
        api_key,
        payer,
        transaction_id: tx_id,
        network: net,
        credits_charged: credits_to_charge,
        credits_remaining: remaining,
    })
}
