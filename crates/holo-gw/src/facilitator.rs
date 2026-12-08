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

#[derive(Debug, Clone)]
pub struct SettlementOutcome {
    pub api_key: String,
    pub payer: String,
    pub transaction_id: String,
    pub network: String,
    pub credits_charged: u64,
    pub credits_remaining: u64,
}

/// Builds a multi-chain x402 v2 `PaymentRequired` challenge accepting:
/// 1. Solana USDC `batch-settlement` (off-chain Ed25519 voucher, sub-ms!)
/// 2. Solana SOL  `batch-settlement`
/// 3. Solana USDC `exact` (session top-up w/ local feePayer sponsorship)
/// 4. Solana SOL  `exact` (session top-up)
/// 5. Elysium `eip155:99901` `NOFLOWERS` (`0xF761f24d99Df4717DE6ba8d5543b39440a6B726b`) `exact`
pub fn build_rpc_payment_required(
    state: &AppState,
    resource_path: &str,
    description: String,
    credits_required: u64,
    error_msg: Option<String>,
) -> PaymentRequired {
    let cfg = &state.cfg;
    let url = format!("{}{}", cfg.public_url.trim_end_matches('/'), resource_path);
    let usdc_call_amount = credits_required.saturating_mul(cfg.micro_usdc_per_credit);
    let sol_call_amount = credits_required.saturating_mul(cfg.lamports_per_credit);

    let session_credits = cfg.session_topup_credits.max(credits_required);
    let usdc_session_amount = session_credits.saturating_mul(cfg.micro_usdc_per_credit);
    let sol_session_amount = session_credits.saturating_mul(cfg.lamports_per_credit);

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
            description,
            mime_type: "application/json".into(),
        },
        accepts: vec![
            // 1. Sub-ms per-call Solana USDC voucher (batch-settlement)
            PaymentRequirements {
                scheme: "batch-settlement".into(),
                network: cfg.solana_network.clone(),
                amount: usdc_call_amount.to_string(),
                asset: cfg.usdc_mint.clone(),
                pay_to: cfg.pay_to_usdc.clone(),
                max_timeout_seconds: 30,
                extra: Some(json!({
                    "escrowProgram": cfg.escrow_program,
                    "credits": credits_required,
                    "symbol": "USDC",
                    "decimals": 6,
                })),
            },
            // 2. Sub-ms per-call Solana native SOL voucher (batch-settlement)
            PaymentRequirements {
                scheme: "batch-settlement".into(),
                network: cfg.solana_network.clone(),
                amount: sol_call_amount.to_string(),
                asset: NATIVE_SOL_ASSET.into(),
                pay_to: cfg.pay_to_sol.clone(),
                max_timeout_seconds: 30,
                extra: Some(json!({
                    "escrowProgram": cfg.escrow_program,
                    "credits": credits_required,
                    "symbol": "SOL",
                    "decimals": 9,
                })),
            },
            // 3. Solana USDC `exact` session top-up (feePayer sponsored by Holosol!)
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.solana_network.clone(),
                amount: usdc_session_amount.to_string(),
                asset: cfg.usdc_mint.clone(),
                pay_to: cfg.pay_to_usdc.clone(),
                max_timeout_seconds: 60,
                extra: Some(json!({
                    "feePayer": state.fee_payer_pubkey,
                    "mintSessionCredits": session_credits,
                    "symbol": "USDC",
                    "decimals": 6,
                })),
            },
            // 4. Solana SOL `exact` session top-up
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.solana_network.clone(),
                amount: sol_session_amount.to_string(),
                asset: NATIVE_SOL_ASSET.into(),
                pay_to: cfg.pay_to_sol.clone(),
                max_timeout_seconds: 60,
                extra: Some(json!({
                    "feePayer": state.fee_payer_pubkey,
                    "mintSessionCredits": session_credits,
                    "symbol": "SOL",
                    "decimals": 9,
                })),
            },
            // 5. Elysium (99901) NOFLOWERS ERC-20 `exact` session top-up
            PaymentRequirements {
                scheme: "exact".into(),
                network: cfg.elysium_network.clone(),
                amount: cfg.noflowers_session_wei.clone(),
                asset: cfg.noflowers_token.clone(),
                pay_to: cfg.pay_to_evm.clone(),
                max_timeout_seconds: 120,
                extra: Some(json!({
                    "rpcUrl": cfg.elysium_rpc,
                    "mintSessionCredits": session_credits,
                    "symbol": "NOFLOWERS",
                    "decimals": 18,
                    "settlementMode": "erc20_transfer_receipt",
                })),
            },
        ],
        extensions: Some(json!({
            "sign-in-with-x": {
                "info": {
                    "domain": domain,
                    "uri": url,
                    "version": "1",
                    "nonce": nonce,
                    "issuedAt": now_rfc3339,
                    "statement": "Sign in to spend your prepaid Holosol RPC credits"
                },
                "supportedChains": [
                    { "chainId": cfg.solana_network, "type": "ed25519" },
                    { "chainId": cfg.elysium_network, "type": "eip191" }
                ]
            },
            "agentGuide": build_agent_guide(state)
        })),
    }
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
            "deployDedicatedNode": format!("{base}/x402/nodes"),
            "evmEndpoints": evm_endpoints
        },
        "evmRpc": {
            "endpointTemplate": format!("{base}/evm/{{chain}}"),
            "healthTemplate": format!("{base}/evm/{{chain}}/health"),
            "supportedChains": evm_chains,
            "endpoints": evm_endpoints,
            "auth": "Uses the exact same x402 v2 auth headers (PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE, SIGN-IN-WITH-X, or Bearer/api-key session token) and shared credit balance across Solana and all EVM chains.",
            "dynamicCostFormula": "cache_hit ? 1 : clamp(admission_floor + floor(resp_bytes / 131072) + floor(exec_us / 25000), 1, 500)",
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
            "1. Pick any rail in `accepts[]` (fastest for bots: Solana USDC/SOL `exact` session top-up -> 1 tx mints 200,000 credits, then 0.3ms calls; or `batch-settlement` Ed25519 voucher for zero-gas per-call; or Elysium 99901 NOFLOWERS ERC-20 transfer).",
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
            "solana_batch_settlement_voucher": {
                "payloadShape": {
                    "channelPda": "<base58 PDA>",
                    "payer": "<base58 Ed25519 pubkey>",
                    "payee": "<accepted.payTo>",
                    "asset": "<accepted.asset>",
                    "seq": "monotonic u64 > previous seq",
                    "cumulativeAmount": "previous + >= accepted.amount",
                    "expiryUnix": "unix timestamp > now",
                    "signature": "<base58 64-byte Ed25519 sig>"
                },
                "canonicalSigningBytes": "175 bytes exact: b\"holosol-x402-voucher-v1\" (23B) || channel_pda(32B) || payer(32B) || payee(32B) || asset(32B) || seq(u64le) || cumulative_amount(u64le) || expiry_unix(i64le)"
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
            "formula": "cache_hit ? 1 : clamp(admission_floor + floor(resp_bytes / 131072) + floor(exec_us / 25000), 1, 500)",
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

    PaymentRequired {
        x402_version: X402_VERSION,
        error: Some("PAYMENT-SIGNATURE header is required to provision dedicated Cherry node".into()),
        resource: ResourceInfo {
            url,
            description: format!("30-day dedicated Holosol {chain} Cherry node ({plan} in {region})"),
            mime_type: "application/json".into(),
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
                amount: cfg.noflowers_session_wei.clone(),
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

    let outcome = match (scheme, network) {
        ("batch-settlement", n) if n == state.cfg.solana_network => {
            settle_solana_voucher(state, payload, credits_to_charge)?
        }
        ("exact", n) if n == state.cfg.solana_network => {
            settle_solana_exact(state, payload, credits_to_charge, override_min_usdc).await?
        }
        ("exact", n) if n == state.cfg.elysium_network => {
            settle_elysium_noflowers(state, payload, credits_to_charge).await?
        }
        _ => {
            return Err(format!(
                "unsupported x402 scheme={} network={}",
                scheme, network
            ));
        }
    };

    state
        .metrics
        .total_x402_settlements
        .fetch_add(1, Ordering::Relaxed);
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

    // Convert any excess voucher delta into prepaid credits on the wallet's session
    let credits_minted = delta_paid / unit_price.max(1);
    let net_mint = credits_minted.saturating_sub(credits_to_charge);
    let (api_key, remaining) = state.credit_wallet(&voucher.payer, net_mint);
    if credits_to_charge > 0 {
        state.record_inline_spend(&api_key, credits_to_charge);
        state.save_snapshot();
    }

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
    if decoded.account_keys.first() == Some(&sponsor_pk) && decoded.signatures[0] == [0u8; 64] {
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

    let tx_sig = bs58::encode(decoded.signatures[0]).into_string();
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
            .map_err(|e| format!("local facilitator sendTransaction failed: {e}"))?;
        let val: Value = resp
            .json()
            .await
            .map_err(|e| format!("local facilitator bad JSON: {e}"))?;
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

    let minted = if override_min_usdc.is_some() {
        0 // Fixed-SKU purchase (e.g. dedicated node)
    } else {
        (transfer.amount / unit_price.max(1)).saturating_sub(credits_to_charge)
    };
    let (api_key, remaining) = state.credit_wallet(&transfer.payer, minted);
    if credits_to_charge > 0 {
        state.record_inline_spend(&api_key, credits_to_charge);
        state.save_snapshot();
    }

    Ok(SettlementOutcome {
        api_key,
        payer: transfer.payer,
        transaction_id: tx_sig,
        network: state.cfg.solana_network.clone(),
        credits_charged: credits_to_charge,
        credits_remaining: remaining,
    })
}

/// Mode A/C (Multi-chain): Elysium `eip155:99901` `NOFLOWERS` (`0xF761f24d99Df4717DE6ba8d5543b39440a6B726b`)
/// ERC-20 transfer receipt verification against `https://rpc.montramarkets.xyz`.
async fn settle_elysium_noflowers(
    state: &Arc<AppState>,
    payload: &PaymentPayload,
    credits_to_charge: u64,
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

    let min_wei: u128 = state
        .cfg
        .noflowers_session_wei
        .parse()
        .unwrap_or(100_000_000_000_000_000_000u128);

    let (payer_evm, settled_wei) = if state.cfg.dev_offline_settle {
        let payer = payload
            .payload
            .get("payer")
            .and_then(|v| v.as_str())
            .unwrap_or("0x0000000000000000000000000000000000000001")
            .to_lowercase();
        let wei = payload
            .payload
            .get("amountWei")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u128>().ok())
            .unwrap_or(min_wei);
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

        if receipt.get("status").and_then(|s| s.as_str()) != Some("0x1") {
            return Err("Elysium tx reverted (status != 0x1)".into());
        }

        let target_token = state.cfg.noflowers_token.to_lowercase();
        let target_to_suffix = state
            .cfg
            .pay_to_evm
            .trim_start_matches("0x")
            .to_lowercase();
        let mut matched: Option<(String, u128)> = None;

        if let Some(logs) = receipt.get("logs").and_then(|l| l.as_array()) {
            for log in logs {
                let addr = log
                    .get("address")
                    .and_then(|a| a.as_str())
                    .unwrap_or("")
                    .to_lowercase();
                if addr != target_token {
                    continue;
                }
                let Some(topics) = log.get("topics").and_then(|t| t.as_array()) else {
                    continue;
                };
                if topics.len() < 3 {
                    continue;
                }
                let t0 = topics[0].as_str().unwrap_or("").to_lowercase();
                let t1 = topics[1].as_str().unwrap_or("").to_lowercase();
                let t2 = topics[2].as_str().unwrap_or("").to_lowercase();
                if t0 != ERC20_TRANSFER_TOPIC0 || !t2.ends_with(&target_to_suffix) {
                    continue;
                }
                let data_hex = log
                    .get("data")
                    .and_then(|d| d.as_str())
                    .unwrap_or("0x0")
                    .trim_start_matches("0x");
                let amount_wei = u128::from_str_radix(data_hex, 16).unwrap_or(0);
                if amount_wei >= min_wei {
                    let from_addr = format!("0x{}", &t1[t1.len().saturating_sub(40)..]);
                    matched = Some((from_addr, amount_wei));
                    break;
                }
            }
        }
        matched.ok_or_else(|| {
            warn!(tx = %tx_hash, "no qualifying NOFLOWERS Transfer log found on Elysium");
            format!(
                "tx {tx_hash} has no NOFLOWERS Transfer >= {min_wei} wei to {}",
                state.cfg.pay_to_evm
            )
        })?
    };

    state
        .settled_txs
        .insert(tx_hash.clone(), chrono::Utc::now().timestamp());
    state.metrics.add_noflowers_wei(settled_wei);

    let net_mint = state
        .cfg
        .session_topup_credits
        .saturating_sub(credits_to_charge);
    let (api_key, remaining) = state.credit_wallet(&payer_evm, net_mint);
    if credits_to_charge > 0 {
        state.record_inline_spend(&api_key, credits_to_charge);
        state.save_snapshot();
    }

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
