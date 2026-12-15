use crate::rpc::{JsonRpcPayload, JsonRpcRequest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Default multi-chain EVM JSON-RPC upstream map (`chain=url,...`).
/// Can be overridden via `HOLO_EVM_UPSTREAMS`.
pub const DEFAULT_EVM_UPSTREAMS: &str = "elysium=https://rpc.montramarkets.xyz,base=https://mainnet.base.org,ethereum=https://ethereum-rpc.publicnode.com,hyperevm=https://rpc.hyperliquid.xyz/evm,arbitrum=https://arb1.arbitrum.io/rpc";

/// More providers for batched reads, all of them already in the `holo-evm-archive` pools
/// (`chain=url|url,...`). Ethereum and Polygon have no other public one that takes batches.
/// Can be overridden via `HOLO_EVM_BATCH_PEERS`.
pub const DEFAULT_EVM_BATCH_PEERS: &str = "arbitrum=https://arbitrum-one-rpc.publicnode.com,avalanche=https://api.avax.network/ext/bc/C/rpc,base=https://mainnet.base.org,bnb=https://bsc-dataseed.binance.org|https://bsc-dataseed1.defibit.io,hyperevm=https://rpc.hyperlend.finance,monad=https://rpc1.monad.xyz|https://rpc3.monad.xyz,optimism=https://mainnet.optimism.io,robinhood=https://robinhood-rpc.publicnode.com,sei=https://sei-evm-rpc.publicnode.com,xlayer=https://xlayerrpc.okx.com|https://rpc.xlayer.tech";

/// Supported chains for 1-click dedicated Cherry bare-metal node provisioning (`POST /x402/nodes`).
pub const SUPPORTED_DEDICATED_CHAINS: &[&str] = &[
    "solana",
    "base",
    "ethereum",
    "hyperevm",
    "elysium",
    "arbitrum",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvmTargetPlane {
    /// Standard fast EVM read calls (`eth_blockNumber`, `eth_gasPrice`, `eth_chainId`, `eth_call`, `eth_getBalance`, etc.)
    Read,
    /// Historical block/transaction/receipt lookups eligible for long finalized caching & archival fallback
    Archive,
    /// Event log / filter scans (`eth_getLogs`, `eth_getFilterLogs`, etc.)
    Logs,
    /// Heavy execution traces (`debug_trace*`, `trace_*`)
    Trace,
    /// Direct transaction submission (`eth_sendRawTransaction`, etc.) — never cached
    SendTx,
}

impl EvmTargetPlane {
    pub fn label(self) -> &'static str {
        match self {
            Self::Read => "evm-read",
            Self::Archive => "evm-archive",
            Self::Logs => "evm-logs",
            Self::Trace => "evm-trace",
            Self::SendTx => "evm-sendtx",
        }
    }
}

/// Classifies an EVM JSON-RPC method into its routing/metering plane.
pub fn classify_evm_method(method: &str) -> EvmTargetPlane {
    if method.starts_with("debug_trace") || method.starts_with("trace_") {
        return EvmTargetPlane::Trace;
    }
    match method {
        "eth_sendRawTransaction"
        | "eth_sendTransaction"
        | "eth_sendPrivateTransaction"
        | "eth_sendBundle" => EvmTargetPlane::SendTx,

        "eth_getLogs" | "eth_getFilterLogs" | "eth_getFilterChanges" | "eth_newFilter" => {
            EvmTargetPlane::Logs
        }

        "eth_getBlockByNumber"
        | "eth_getBlockByHash"
        | "eth_getBlockTransactionCountByHash"
        | "eth_getBlockTransactionCountByNumber"
        | "eth_getTransactionByHash"
        | "eth_getTransactionByBlockHashAndIndex"
        | "eth_getTransactionByBlockNumberAndIndex"
        | "eth_getTransactionReceipt"
        | "eth_getBlockReceipts" => EvmTargetPlane::Archive,

        _ => EvmTargetPlane::Read,
    }
}

/// Returns whether an EVM JSON-RPC block parameter refers to an immutable / finalized block
/// (`"finalized"`, `"earliest"`, or an explicit hex block number like `"0x1234"`),
/// as opposed to moving tags (`"latest"`, `"pending"`, `"safe"`).
pub fn is_finalized_block_param(val: Option<&Value>) -> bool {
    let Some(s) = val.and_then(|v| v.as_str()) else {
        return false;
    };
    let lower = s.trim().to_ascii_lowercase();
    if matches!(lower.as_str(), "finalized" | "earliest") {
        return true;
    }
    if let Some(hex_digits) = lower.strip_prefix("0x") {
        return !hex_digits.is_empty() && hex_digits.chars().all(|c| c.is_ascii_hexdigit());
    }
    false
}

/// Short- and finalized-TTL cache durations (in milliseconds) for safe read-only EVM JSON-RPC calls.
///
/// - `eth_chainId` / `net_version` / `web3_clientVersion`: 60s (chain metadata)
/// - `eth_blockNumber`: 500ms short-TTL cache
/// - `eth_gasPrice` / `eth_maxPriorityFeePerGas` / `eth_blobBaseFee`: 2s short-TTL cache
/// - Finalized `eth_getBlockByNumber` (`finalized`, `earliest`, or hex block number) & `eth_getBlockReceipts`: 60s
/// - `eth_getTransactionReceipt` / `eth_getBlockByHash` / `eth_getTransactionByHash`: 60s (only cached when confirmed/non-null)
/// - `eth_sendRawTransaction`, `eth_getLogs`, `debug_trace*`, mutable `eth_getBlockByNumber("latest")`: `None` (never cached)
pub fn evm_cache_ttl_ms(req: &JsonRpcRequest) -> Option<u64> {
    match req.method.as_str() {
        "eth_chainId" | "net_version" | "web3_clientVersion" => Some(60_000),
        "eth_blockNumber" => Some(500),
        "eth_gasPrice" | "eth_maxPriorityFeePerGas" | "eth_blobBaseFee" => Some(2_000),

        "eth_getBlockByNumber"
        | "eth_getBlockReceipts"
        | "eth_getBlockTransactionCountByNumber"
        | "eth_getTransactionByBlockNumberAndIndex" => {
            let block_param = req.params.as_array().and_then(|a| a.first());
            if is_finalized_block_param(block_param) {
                Some(60_000)
            } else {
                None
            }
        }

        "eth_getBlockByHash"
        | "eth_getBlockTransactionCountByHash"
        | "eth_getTransactionReceipt"
        | "eth_getTransactionByHash"
        | "eth_getTransactionByBlockHashAndIndex" => Some(60_000),

        _ => None,
    }
}

/// Checks whether a JSON-RPC response body is safe to insert into the EVM response cache.
/// Never caches JSON-RPC errors, `result: null`, pending/unmined tx receipts, or unsealed blocks.
pub fn is_cacheable_evm_response(method: &str, body: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    if v.get("error").is_some() {
        return false;
    }
    let Some(result) = v.get("result") else {
        return false;
    };
    if result.is_null() {
        return false;
    }

    match method {
        "eth_getTransactionReceipt" | "eth_getTransactionByHash" => {
            // Only cache mined/finalized receipts & transactions with a non-null blockNumber & blockHash
            result
                .get("blockNumber")
                .map(|b| !b.is_null())
                .unwrap_or(false)
                && result
                    .get("blockHash")
                    .map(|b| !b.is_null())
                    .unwrap_or(false)
        }
        "eth_getBlockByNumber" | "eth_getBlockByHash" => {
            // Pending blocks have `hash: null` and must never be cached as finalized
            result.get("hash").map(|h| !h.is_null()).unwrap_or(false)
        }
        _ => true,
    }
}

/// Per-method minimum admission credit floor checked before executing an EVM RPC request.
/// Final credit charge is dynamically metered via `dynamic_execution_credits(floor, exec_us, resp_bytes, cache_hit)`.
pub fn evm_method_admission_floor(req: &JsonRpcRequest) -> u64 {
    match classify_evm_method(&req.method) {
        EvmTargetPlane::Read => 1,
        EvmTargetPlane::Archive => 1,
        EvmTargetPlane::Logs => 3,
        EvmTargetPlane::SendTx => 5,
        EvmTargetPlane::Trace => 10,
    }
}

/// Minimum admission credit reserve for a single or batch EVM JSON-RPC payload.
pub fn evm_admission_floor_credits(payload: &JsonRpcPayload) -> u64 {
    payload
        .requests()
        .iter()
        .map(evm_method_admission_floor)
        .sum::<u64>()
        .max(1)
}

/// Returns whether an archival EVM method can transparently fall back to `holo-evm-archive`
/// when the primary upstream returns `null` or a pruned-history error.
pub fn supports_evm_archive_fallback(method: &str) -> bool {
    matches!(
        method,
        "eth_getBlockByNumber"
            | "eth_getBlockByHash"
            | "eth_getTransactionReceipt"
            | "eth_getTransactionByHash"
            | "eth_getStorageAt"
    )
}

/// Parses `HOLO_EVM_UPSTREAMS` (`chain=url,chain2=url2`) into a deterministic `BTreeMap`.
pub fn parse_evm_upstreams(spec: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for item in spec.split(',') {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((chain, url)) = trimmed.split_once('=') {
            let chain_key = chain.trim().to_ascii_lowercase();
            let url_val = url.trim().to_string();
            if !chain_key.is_empty() && !url_val.is_empty() {
                map.insert(chain_key, url_val);
            }
        }
    }
    map
}

/// Normalizes EVM chain slug aliases (`4663` -> `robinhood`, `bsc` -> `bnb`, etc.).
pub fn normalize_evm_chain_slug(chain: &str) -> String {
    match chain.trim().to_ascii_lowercase().as_str() {
        "4663" => "robinhood".to_string(),
        "bsc" => "bnb".to_string(),
        "eth" => "ethereum".to_string(),
        "arb" => "arbitrum".to_string(),
        "op" => "optimism".to_string(),
        "avax" => "avalanche".to_string(),
        "matic" => "polygon".to_string(),
        other => other.to_string(),
    }
}

/// Returns the well-known EIP-155 chain ID for all 13 built-in EVM chain slugs (+ aliases).
pub fn known_evm_chain_id(chain: &str) -> Option<u64> {
    match normalize_evm_chain_slug(chain).as_str() {
        "ethereum" => Some(1),
        "optimism" => Some(10),
        "bnb" => Some(56),
        "polygon" => Some(137),
        "monad" => Some(143),
        "xlayer" => Some(196),
        "hyperevm" => Some(999),
        "sei" => Some(1329),
        "robinhood" => Some(4663),
        "base" => Some(8453),
        "arbitrum" => Some(42161),
        "avalanche" => Some(43114),
        "elysium" => Some(99901),
        _ => None,
    }
}

/// Machine-readable EVM pricing and caching menu for `GET /.well-known/x402.json` and `GET /x402/pricing`.
pub fn evm_pricing_menu_json(micro_usdc_per_credit: u64, lamports_per_credit: u64) -> Value {
    json!({
        "x402Version": 2,
        "microUsdcPerCredit": micro_usdc_per_credit,
        "lamportsPerCredit": lamports_per_credit,
        "dynamicCostFormula": "cache_hit ? 1 : clamp(admission_floor + floor((req_bytes + resp_bytes) / 131072) + floor(exec_us / 25000), 1, 500)",
        "admissionFloors": {
            "eth_blockNumber": 1,
            "eth_gasPrice": 1,
            "eth_chainId": 1,
            "eth_call": 1,
            "eth_getBalance": 1,
            "eth_getStorageAt": 1,
            "eth_getBlockByNumber": 1,
            "eth_getTransactionReceipt": 1,
            "eth_getLogs": 3,
            "eth_sendRawTransaction": 5,
            "debug_traceTransaction": 10,
            "debug_traceBlockByNumber": 10,
            "debug_traceCall": 10
        },
        "cacheTtlMs": {
            "eth_blockNumber": 500,
            "eth_gasPrice": 2000,
            "eth_chainId": 60000,
            "eth_getBlockByNumber_finalized": 60000,
            "eth_getTransactionReceipt_confirmed": 60000,
            "eth_sendRawTransaction": 0
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn req(method: &str, params: Value) -> JsonRpcRequest {
        JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: method.into(),
            params,
        }
    }

    #[test]
    fn classifies_evm_methods_into_planes() {
        assert_eq!(classify_evm_method("eth_blockNumber"), EvmTargetPlane::Read);
        assert_eq!(classify_evm_method("eth_gasPrice"), EvmTargetPlane::Read);
        assert_eq!(classify_evm_method("eth_chainId"), EvmTargetPlane::Read);
        assert_eq!(classify_evm_method("eth_call"), EvmTargetPlane::Read);

        assert_eq!(
            classify_evm_method("eth_getBlockByNumber"),
            EvmTargetPlane::Archive
        );
        assert_eq!(
            classify_evm_method("eth_getTransactionReceipt"),
            EvmTargetPlane::Archive
        );
        assert_eq!(
            classify_evm_method("eth_getBlockByHash"),
            EvmTargetPlane::Archive
        );

        assert_eq!(classify_evm_method("eth_getLogs"), EvmTargetPlane::Logs);
        assert_eq!(
            classify_evm_method("eth_getFilterLogs"),
            EvmTargetPlane::Logs
        );

        assert_eq!(
            classify_evm_method("debug_traceTransaction"),
            EvmTargetPlane::Trace
        );
        assert_eq!(
            classify_evm_method("debug_traceBlockByNumber"),
            EvmTargetPlane::Trace
        );
        assert_eq!(
            classify_evm_method("debug_traceCall"),
            EvmTargetPlane::Trace
        );
        assert_eq!(classify_evm_method("trace_block"), EvmTargetPlane::Trace);

        assert_eq!(
            classify_evm_method("eth_sendRawTransaction"),
            EvmTargetPlane::SendTx
        );
    }

    #[test]
    fn cache_ttl_rules_for_short_ttl_finalized_and_uncacheable_methods() {
        assert_eq!(evm_cache_ttl_ms(&req("eth_blockNumber", json!([]))), Some(500));
        assert_eq!(evm_cache_ttl_ms(&req("eth_gasPrice", json!([]))), Some(2_000));
        assert_eq!(evm_cache_ttl_ms(&req("eth_chainId", json!([]))), Some(60_000));

        // Finalized / historical block lookups cache for 60s
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getBlockByNumber", json!(["finalized", false]))),
            Some(60_000)
        );
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getBlockByNumber", json!(["earliest", false]))),
            Some(60_000)
        );
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getBlockByNumber", json!(["0x10a4f", true]))),
            Some(60_000)
        );

        // Moving block tags must NOT cache
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getBlockByNumber", json!(["latest", false]))),
            None
        );
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getBlockByNumber", json!(["pending", false]))),
            None
        );
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getBlockByNumber", json!(["safe", false]))),
            None
        );
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getBlockByNumber", json!(["0xZZZ", false]))),
            None
        );

        // Receipts cache when confirmed (checked by is_cacheable_evm_response)
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_getTransactionReceipt", json!(["0xabc"]))),
            Some(60_000)
        );

        // Writes, logs, traces, and generic calls never cache
        assert_eq!(
            evm_cache_ttl_ms(&req("eth_sendRawTransaction", json!(["0xdeadbeef"]))),
            None
        );
        assert_eq!(evm_cache_ttl_ms(&req("eth_getLogs", json!([{}]))), None);
        assert_eq!(
            evm_cache_ttl_ms(&req("debug_traceTransaction", json!(["0xabc"]))),
            None
        );
        assert_eq!(evm_cache_ttl_ms(&req("eth_call", json!([{}, "latest"]))), None);
    }

    #[test]
    fn cacheable_response_validation_rejects_errors_nulls_and_pending_receipts() {
        let confirmed_receipt = br#"{"jsonrpc":"2.0","id":1,"result":{"blockHash":"0x1234","blockNumber":"0x10","status":"0x1"}}"#;
        assert!(is_cacheable_evm_response(
            "eth_getTransactionReceipt",
            confirmed_receipt
        ));

        let pending_receipt = br#"{"jsonrpc":"2.0","id":1,"result":{"blockHash":null,"blockNumber":null}}"#;
        assert!(!is_cacheable_evm_response(
            "eth_getTransactionReceipt",
            pending_receipt
        ));

        let null_result = br#"{"jsonrpc":"2.0","id":1,"result":null}"#;
        assert!(!is_cacheable_evm_response(
            "eth_getTransactionReceipt",
            null_result
        ));

        let rpc_err = br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"pruned"}}"#;
        assert!(!is_cacheable_evm_response("eth_blockNumber", rpc_err));

        let sealed_block = br#"{"jsonrpc":"2.0","id":1,"result":{"number":"0x10","hash":"0xabcd"}}"#;
        assert!(is_cacheable_evm_response("eth_getBlockByNumber", sealed_block));

        let pending_block = br#"{"jsonrpc":"2.0","id":1,"result":{"number":null,"hash":null}}"#;
        assert!(!is_cacheable_evm_response("eth_getBlockByNumber", pending_block));
    }

    #[test]
    fn admission_floors_reflect_method_heaviness() {
        assert_eq!(
            evm_admission_floor_credits(&JsonRpcPayload::Single(req("eth_blockNumber", json!([])))),
            1
        );
        assert_eq!(
            evm_admission_floor_credits(&JsonRpcPayload::Single(req("eth_getLogs", json!([{}])))),
            3
        );
        assert_eq!(
            evm_admission_floor_credits(&JsonRpcPayload::Single(req(
                "eth_sendRawTransaction",
                json!(["0x01"])
            ))),
            5
        );
        assert_eq!(
            evm_admission_floor_credits(&JsonRpcPayload::Single(req(
                "debug_traceTransaction",
                json!(["0x01"])
            ))),
            10
        );

        let batch = JsonRpcPayload::Batch(vec![
            req("eth_blockNumber", json!([])),
            req("eth_getLogs", json!([{}])),
            req("debug_traceCall", json!([{}])),
        ]);
        assert_eq!(evm_admission_floor_credits(&batch), 14);
    }

    #[test]
    fn parses_default_and_custom_evm_upstreams() {
        let defaults = parse_evm_upstreams(DEFAULT_EVM_UPSTREAMS);
        assert_eq!(defaults.len(), 5);
        assert_eq!(
            defaults.get("elysium").map(String::as_str),
            Some("https://rpc.montramarkets.xyz")
        );
        assert_eq!(
            defaults.get("base").map(String::as_str),
            Some("https://mainnet.base.org")
        );
        assert_eq!(
            defaults.get("ethereum").map(String::as_str),
            Some("https://ethereum-rpc.publicnode.com")
        );
        assert_eq!(
            defaults.get("hyperevm").map(String::as_str),
            Some("https://rpc.hyperliquid.xyz/evm")
        );
        assert_eq!(
            defaults.get("arbitrum").map(String::as_str),
            Some("https://arb1.arbitrum.io/rpc")
        );

        let custom = parse_evm_upstreams(" Base = http://127.0.0.1:8545 , , OPTIMISM=http://127.0.0.1:8546 ");
        assert_eq!(custom.len(), 2);
        assert_eq!(custom.get("base").map(String::as_str), Some("http://127.0.0.1:8545"));
        assert_eq!(
            custom.get("optimism").map(String::as_str),
            Some("http://127.0.0.1:8546")
        );
    }
}
