use crate::x402::{JSONRPC_ERR_PAYMENT_REQUIRED, PaymentRequired};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetPlane {
    /// Plane 1: Hot non-voting Holosol Agave leaves (64 GB compact-file, 0 secondary indexes)
    Leaf,
    /// Plane 2: Disk-backed RocksDB/LSM secondary indexer (Agave v5 removed scans + DAS + sigs)
    Indexer,
    /// Plane 3: Persistent E8-LZ4 archival daemon (fallback when leaf lacks old block/tx)
    Archive,
    /// Plane 4: SWQoS + Jito Block Engine parallel transaction landing fanout
    SendTx,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    #[serde(default = "default_jsonrpc")]
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

fn default_jsonrpc() -> String {
    "2.0".to_string()
}

pub const MAX_JSONRPC_BATCH: usize = 500;

#[derive(Debug, Clone)]
pub enum JsonRpcPayload {
    Single(JsonRpcRequest),
    Batch(Vec<JsonRpcRequest>),
}

impl JsonRpcPayload {
    pub fn parse(bytes: &[u8]) -> Result<Self, serde_json::Error> {
        let v: Value = serde_json::from_slice(bytes)?;
        match v {
            Value::Array(items) => {
                let mut reqs = Vec::with_capacity(items.len());
                for item in items {
                    reqs.push(serde_json::from_value::<JsonRpcRequest>(item)?);
                }
                Ok(Self::Batch(reqs))
            }
            other => Ok(Self::Single(serde_json::from_value(other)?)),
        }
    }

    pub fn requests(&self) -> &[JsonRpcRequest] {
        match self {
            Self::Single(r) => std::slice::from_ref(r),
            Self::Batch(v) => v.as_slice(),
        }
    }

    pub fn total_credits(&self) -> u64 {
        self.requests().iter().map(method_credit_cost).sum()
    }

    pub fn first_id(&self) -> Value {
        self.requests()
            .first()
            .map(|r| r.id.clone())
            .unwrap_or(Value::Null)
    }

    pub fn summary_methods(&self) -> String {
        let mut names: Vec<&str> = self.requests().iter().map(|r| r.method.as_str()).collect();
        names.sort_unstable();
        names.dedup();
        let joined = names.join(",");
        if joined.len() <= 120 {
            return joined;
        }
        let mut end = 117;
        while !joined.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &joined[..end])
    }
}

/// Maps every Solana JSON-RPC method to its owning plane.
///
/// Crucially, all 6 methods removed in upstream Agave v5 (`anza-xyz/agave#17068`)
/// route to `TargetPlane::Indexer` so 64 GiB leaves stay secondary-index free.
pub fn classify_method(method: &str) -> TargetPlane {
    match method {
        // Plane 4: SWQoS + Jito parallel transaction landing
        "sendTransaction" | "sendBundle" => TargetPlane::SendTx,

        // Plane 2: Agave-v5-removed scan methods + DAS + address history
        "getProgramAccounts"
        | "getProgramAccountsV2"
        | "getTokenAccountsByOwner"
        | "getTokenAccountsByDelegate"
        | "getTokenLargestAccounts"
        | "getLargestAccounts"
        | "getSupply"
        | "getAsset"
        | "getAssetBatch"
        | "getAssetsByOwner"
        | "getAssetsByGroup"
        | "getAssetsByCreator"
        | "getAssetsByAuthority"
        | "getAssetProof"
        | "getAssetProofBatch"
        | "getSignaturesForAsset"
        | "getNftEditions"
        | "getTokenAccounts"
        | "getPriorityFeeEstimate"
        | "searchAssets" => TargetPlane::Indexer,

        // Plane 1 by default; gateway falls back to Plane 3 (E8 Archive) / Plane 2 (Indexer)
        // on null/pruned slot errors for getBlock, getTransaction, getSignaturesForAddress.
        _ => TargetPlane::Leaf,
    }
}

/// Single source of truth for methods supporting historical archive / archival overflow fallback.
pub fn supports_archival_overflow(method: &str) -> bool {
    matches!(
        method,
        "getTransaction"
            | "getBlock"
            | "getBlockTime"
            | "getBlocks"
            | "getSignaturesForAddress"
            | "getSignatureStatuses"
    )
}

/// Alias retained for local Plane 3 archive lookup eligibility (excludes status-only backfill).
pub fn supports_archive_fallback(method: &str) -> bool {
    supports_archival_overflow(method) && method != "getSignatureStatuses"
}

/// Method credit weight (1 credit = 5 micro-USDC = $0.000005 by default, i.e., $5 / 1M credits).
pub fn method_credit_cost(req: &JsonRpcRequest) -> u64 {
    match req.method.as_str() {
        "getHealth" | "getVersion" | "getIdentity" | "getSlot" | "getBlockHeight"
        | "getLatestBlockhash" | "isBlockhashValid" | "getBalance" | "getAccountInfo"
        | "getTokenAccountBalance" | "getTokenSupply" | "getMinimumBalanceForRentExemption"
        | "getEpochInfo" | "getSlotLeader" | "getFeeForMessage" => 1,

        "getMultipleAccounts" => {
            let keys = req
                .params
                .as_array()
                .and_then(|a| a.first())
                .and_then(|v| v.as_array())
                .map(|a| a.len() as u64)
                .unwrap_or(1);
            keys.div_ceil(10).clamp(1, 20)
        }

        "simulateTransaction" | "getSignatureStatuses" | "getTransaction" => 2,
        "getSignaturesForAddress" => 3,
        "sendTransaction" => 5,
        "getProgramAccountsV2" => 2,

        "getBlock"
        | "getBlocks"
        | "getTokenAccountsByOwner"
        | "getTokenAccountsByDelegate"
        | "getTokenLargestAccounts"
        | "getLargestAccounts"
        | "getSupply"
        | "getAsset"
        | "getAssetsByOwner"
        | "searchAssets" => 10,

        "getProgramAccounts" => {
            // Cheaper when properly filtered (memcmp/dataSize), heavier when unfiltered
            let has_filters = req
                .params
                .as_array()
                .and_then(|a| a.get(1))
                .and_then(|cfg| cfg.get("filters"))
                .and_then(|f| f.as_array())
                .map(|f| !f.is_empty())
                .unwrap_or(false);
            if has_filters { 10 } else { 25 }
        }

        _ => 2,
    }
}

/// Short-TTL cache durations (in milliseconds) for safe read-only RPC responses.
/// Absorbs 50-80% of dApp read RPS at Plane 0 with zero origin load.
pub fn cache_ttl_ms(req: &JsonRpcRequest) -> Option<u64> {
    match req.method.as_str() {
        "getSlot" | "getBlockHeight" | "getHealth" => Some(400),
        "getLatestBlockhash" | "getRecentPrioritizationFees" => Some(1_000),
        "getAccountInfo"
        | "getMultipleAccounts"
        | "getBalance"
        | "getTokenSupply"
        | "getTokenAccountBalance" => Some(400),
        "getProgramAccounts"
        | "getProgramAccountsV2"
        | "getTokenAccountsByOwner"
        | "getTokenAccountsByDelegate"
        | "getTokenLargestAccounts"
        | "getAsset"
        | "getAssetBatch"
        | "getAssetsByOwner" => Some(3_000),
        "getEpochInfo" | "getVersion" | "getMinimumBalanceForRentExemption" => Some(5_000),
        "getBlock" | "getBlockTime" | "getTransaction" => {
            // Only cache finalized lookups aggressively
            let commitment = req
                .params
                .as_array()
                .and_then(|a| a.get(1))
                .and_then(|o| o.get("commitment"))
                .and_then(|c| c.as_str())
                .unwrap_or("finalized");
            if commitment == "finalized" {
                Some(60_000)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Dynamic post-execution cost model: meters real work (`elapsed_us`, `response_bytes`, `cache_hit`)
/// instead of punishing tiny filtered calls with arbitrary Helius-style flat multipliers.
///
/// - Cache hit: flat `1` credit.
/// - Live execution: `base_floor + (response_bytes / 131_072) + (elapsed_us / 25_000)`
///   (e.g., 0.3 ms / 500 B `getAccountInfo` = 1 cr; 3 ms / 8 KB filtered `GPA` = 2 cr;
///   53 ms / 2 MB full `getBlock` = 18 cr; 300 ms / 10 MB unfiltered `GPA` = 90 cr).
pub fn dynamic_execution_credits(
    base_floor: u64,
    elapsed_us: u64,
    response_bytes: usize,
    cache_hit: bool,
) -> u64 {
    if cache_hit {
        return 1;
    }
    let bw_credits = (response_bytes as u64) / 131_072; // +1 cr per 128 KiB egress
    let cpu_credits = elapsed_us / 25_000; // +1 cr per 25 ms backend exec time
    base_floor
        .saturating_add(bw_credits)
        .saturating_add(cpu_credits)
        .clamp(1, 500)
}

/// Minimum admission credit reserve checked *before* execution so tiny filtered calls aren't
/// over-gated up front; true cost is settled after execution via `dynamic_execution_credits`.
pub fn admission_floor_credits(payload: &JsonRpcPayload) -> u64 {
    payload
        .requests()
        .iter()
        .map(|r| match classify_method(&r.method) {
            TargetPlane::SendTx => 5,
            TargetPlane::Indexer => 2,
            TargetPlane::Archive => 2,
            TargetPlane::Leaf => 1,
        })
        .sum::<u64>()
        .max(1)
}

pub const ZERO_SDK_CLAIM_URL: &str = "https://holosol.xyz/x402/claim";

pub fn format_zero_sdk_unlock_message(
    reason: Option<&str>,
    chain: &str,
    pay_to_sol: &str,
    pay_to_evm: &str,
) -> String {
    let prefix = reason
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Payment Required (x402 v2)");
    if prefix.contains(ZERO_SDK_CLAIM_URL) && prefix.contains("curl -sX POST") {
        return prefix.to_string();
    }
    let (chain_arg, tx_field, tx_val, drop_in) = if chain == "solana" {
        (
            "solana",
            "txSig",
            "<sig>",
            "https://holosol.xyz/s/<token>".to_string(),
        )
    } else if chain == "multi" {
        (
            "ethereum",
            "txHash",
            "0x...",
            "https://holosol.xyz/s/<token>/evm/ethereum or https://holosol.xyz/s/<token>"
                .to_string(),
        )
    } else {
        (
            chain,
            "txHash",
            "0x...",
            format!("https://holosol.xyz/s/<token>/evm/{chain}"),
        )
    };
    format!(
        "{prefix}. Unlock zero-SDK plain URL: send ETH/USDC to {pay_to_evm} (EVM) or SOL/USDC to {pay_to_sol} (Solana), then run: curl -sX POST {ZERO_SDK_CLAIM_URL} -H 'Content-Type: application/json' -d '{{\"chain\":\"{chain_arg}\",\"{tx_field}\":\"{tx_val}\"}}' for {drop_in} (or attach PAYMENT-SIGNATURE header; manifest https://holosol.xyz/.well-known/x402.json)."
    )
}

pub fn payment_required_jsonrpc_body(
    id: Value,
    credits_required: u64,
    credits_remaining: u64,
    pr: &PaymentRequired,
) -> Value {
    let message = pr
        .error
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Payment Required (x402 v2). Unlock via https://holosol.xyz/x402/claim");
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "x402Version": pr.x402_version,
        "resource": &pr.resource,
        "accepts": &pr.accepts,
        "extensions": &pr.extensions,
        "freeTrialHeader": "X-Holosol-Trial: 1",
        "freeTrial": {
            "credits": 100,
            "standardCalls": 50,
            "claimUrl": "https://holosol.xyz/api/trial-key",
            "upgradeUrl": "https://holosol.xyz/pricing",
            "mppUrl": "https://holosol.xyz/api/mpp/pack",
            "note": "POST https://holosol.xyz/api/trial-key for 50 free calls (100 credits, 24h TTL) or upgrade at https://holosol.xyz/pricing"
        },
        "error": {
            "code": JSONRPC_ERR_PAYMENT_REQUIRED,
            "message": message,
            "data": {
                "creditsRequired": credits_required,
                "creditsRemaining": credits_remaining,
                "x402Version": pr.x402_version,
                "zeroSdkClaimEndpoint": ZERO_SDK_CLAIM_URL,
                "paymentRequired": pr,
            }
        }
    })
}

pub fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        }
    })
}

pub fn pricing_menu_json(micro_usdc_per_credit: u64, lamports_per_credit: u64) -> Value {
    json!({
        "x402Version": 2,
        "microUsdcPerCredit": micro_usdc_per_credit,
        "lamportsPerCredit": lamports_per_credit,
        "methods": {
            "getSlot": 1,
            "getHealth": 1,
            "getLatestBlockhash": 1,
            "getBalance": 1,
            "getAccountInfo": 1,
            "getTokenAccountBalance": 1,
            "getTokenSupply": 1,
            "getMultipleAccounts": "ceil(keys/10), max 20",
            "simulateTransaction": 2,
            "getTransaction": 2,
            "getSignaturesForAddress": 3,
            "sendTransaction": 5,
            "getBlock": 10,
            "getTokenAccountsByOwner": 10,
            "getTokenAccountsByDelegate": 10,
            "getTokenLargestAccounts": 10,
            "getLargestAccounts": 10,
            "getSupply": 10,
            "getProgramAccountsV2": 2,
            "getProgramAccounts": "10 (filtered) / 25 (unfiltered)",
            "getAsset": 10,
            "getAssetsByOwner": 10,
            "searchAssets": 10,
            "wsSubscribeOpen": 5,
            "wsNotificationPer100": 1,
            "wsEgressPerMb": 16,
            "grpcSubscribeOpen": 10,
            "grpcEgressPer64KiB": 1,
            "grpcUpdatePer100": 1,
            "httpStreamOpen": 10
        }
    })
}
