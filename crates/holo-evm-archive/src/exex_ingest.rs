//! HTTP/NDJSON Reth ExEx ingestion sink (`POST /exex/commit`) and Ethereum JSON-RPC 2.0
//! archival query server (`eth_getBlockByNumber`, `eth_getTransactionReceipt`, `eth_getStorageAt`,
//! `eth_blockNumber`, `eth_chainId`, `GET /health`, `GET /stats`, `POST /exex/compact`).

use crate::store::{
    ArchivedLog, ArchivedReceipt, ArchivedTx, B256, BlockHeader, CommittedBlock, HoloEvmArchive,
    StorageDiff, VolumeCompactionReport, encode_hex_prefixed, encode_u64_hex, parse_address,
    parse_b256, parse_b256_left_padded, parse_hex_bytes, parse_u64_hex_or_dec,
};
use anyhow::{Context, Result, bail};
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use tower_http::limit::RequestBodyLimitLayer;

// ---------------------------------------------------------------------------
// Flexible Reth ExEx JSON / NDJSON Deserialization Models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum FlexU64 {
    Num(u64),
    Str(String),
}

impl FlexU64 {
    pub fn to_u64(&self) -> Result<u64> {
        match self {
            FlexU64::Num(n) => Ok(*n),
            FlexU64::Str(s) => parse_u64_hex_or_dec(s),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExExHeaderJson {
    pub number: FlexU64,
    pub hash: String,
    #[serde(alias = "parentHash", default)]
    pub parent_hash: Option<String>,
    #[serde(default)]
    pub timestamp: Option<FlexU64>,
    #[serde(alias = "gasUsed", default)]
    pub gas_used: Option<FlexU64>,
    #[serde(alias = "gasLimit", default)]
    pub gas_limit: Option<FlexU64>,
    #[serde(alias = "baseFeePerGas", default)]
    pub base_fee_per_gas: Option<FlexU64>,
    #[serde(default)]
    pub miner: Option<String>,
    #[serde(alias = "stateRoot", default)]
    pub state_root: Option<String>,
    #[serde(alias = "transactionsRoot", default)]
    pub transactions_root: Option<String>,
    #[serde(alias = "receiptsRoot", default)]
    pub receipts_root: Option<String>,
    #[serde(alias = "extraData", default)]
    pub extra_data: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExExTxJson {
    pub hash: String,
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub nonce: Option<FlexU64>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub gas: Option<FlexU64>,
    #[serde(alias = "gasPrice", default)]
    pub gas_price: Option<FlexU64>,
    #[serde(default)]
    pub input: Option<String>,
    #[serde(alias = "transactionIndex", default)]
    pub transaction_index: Option<FlexU64>,
    #[serde(alias = "type", alias = "txType", default)]
    pub tx_type: Option<FlexU64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExExLogJson {
    pub address: String,
    #[serde(default)]
    pub topics: Vec<String>,
    #[serde(default)]
    pub data: Option<String>,
    #[serde(alias = "logIndex", default)]
    pub log_index: Option<FlexU64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExExReceiptJson {
    #[serde(alias = "transactionHash")]
    pub transaction_hash: String,
    #[serde(alias = "transactionIndex", default)]
    pub transaction_index: Option<FlexU64>,
    #[serde(alias = "blockHash", default)]
    pub block_hash: Option<String>,
    #[serde(alias = "blockNumber", default)]
    pub block_number: Option<FlexU64>,
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(alias = "cumulativeGasUsed", default)]
    pub cumulative_gas_used: Option<FlexU64>,
    #[serde(alias = "gasUsed", default)]
    pub gas_used: Option<FlexU64>,
    #[serde(alias = "effectiveGasPrice", default)]
    pub effective_gas_price: Option<FlexU64>,
    #[serde(alias = "contractAddress", default)]
    pub contract_address: Option<String>,
    #[serde(default)]
    pub logs: Vec<ExExLogJson>,
    #[serde(default)]
    pub status: Option<FlexU64>,
    #[serde(alias = "type", alias = "txType", default)]
    pub tx_type: Option<FlexU64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExExStorageDiffJson {
    pub address: String,
    #[serde(alias = "slotKey", alias = "key")]
    pub slot: String,
    #[serde(alias = "oldValue", alias = "previousValue", default)]
    pub old_value: Option<String>,
    #[serde(alias = "newValue", alias = "value")]
    pub new_value: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExExCommittedBlockJson {
    pub header: ExExHeaderJson,
    #[serde(default)]
    pub transactions: Vec<ExExTxJson>,
    #[serde(default)]
    pub receipts: Vec<ExExReceiptJson>,
    #[serde(alias = "storageDiffs", default)]
    pub storage_diffs: Vec<ExExStorageDiffJson>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExExCommitNotification {
    #[serde(alias = "chainId", default)]
    pub chain_id: Option<u64>,
    #[serde(alias = "notificationType", default)]
    pub notification_type: Option<String>,
    pub blocks: Vec<ExExCommittedBlockJson>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ExExCommitPayload {
    Notification(ExExCommitNotification),
    SingleBlock(ExExCommittedBlockJson),
}

#[derive(Debug, Clone, Serialize)]
pub struct ExExCommitResponse {
    pub status: &'static str,
    pub committed_blocks: usize,
    pub committed_txs: usize,
    pub committed_receipts: usize,
    pub committed_storage_diffs: usize,
    pub latest_block: Option<u64>,
    pub auto_compacted_volumes: Vec<VolumeCompactionReport>,
}

impl ExExCommittedBlockJson {
    pub fn into_committed_block(self) -> Result<CommittedBlock> {
        let number = self.header.number.to_u64()?;
        let hash = parse_b256(&self.header.hash)?;
        let parent_hash = match self.header.parent_hash {
            Some(ref s) => parse_b256(s)?,
            None => [0u8; 32],
        };
        let timestamp = match self.header.timestamp {
            Some(ref v) => v.to_u64()?,
            None => 0,
        };
        let gas_used = match self.header.gas_used {
            Some(ref v) => v.to_u64()?,
            None => 0,
        };
        let gas_limit = match self.header.gas_limit {
            Some(ref v) => v.to_u64()?,
            None => 30_000_000,
        };
        let base_fee_per_gas = match self.header.base_fee_per_gas {
            Some(ref v) => Some(v.to_u64()?),
            None => None,
        };
        let miner = match self.header.miner {
            Some(ref s) => parse_address(s)?,
            None => [0u8; 20],
        };
        let state_root = match self.header.state_root {
            Some(ref s) => parse_b256(s)?,
            None => [0u8; 32],
        };
        let transactions_root = match self.header.transactions_root {
            Some(ref s) => parse_b256(s)?,
            None => [0u8; 32],
        };
        let receipts_root = match self.header.receipts_root {
            Some(ref s) => parse_b256(s)?,
            None => [0u8; 32],
        };
        let extra_data = match self.header.extra_data {
            Some(ref s) => parse_hex_bytes(s)?,
            None => Vec::new(),
        };

        let header = BlockHeader {
            number,
            hash,
            parent_hash,
            timestamp,
            gas_used,
            gas_limit,
            base_fee_per_gas,
            miner,
            state_root,
            transactions_root,
            receipts_root,
            extra_data,
        };

        let mut transactions = Vec::with_capacity(self.transactions.len());
        for (idx, tx) in self.transactions.into_iter().enumerate() {
            transactions.push(ArchivedTx {
                hash: parse_b256(&tx.hash)?,
                from: parse_address(&tx.from)?,
                to: match tx.to {
                    Some(ref s) if !s.is_empty() => Some(parse_address(s)?),
                    _ => None,
                },
                nonce: match tx.nonce {
                    Some(ref v) => v.to_u64()?,
                    None => 0,
                },
                value: match tx.value {
                    Some(ref s) => parse_b256_left_padded(s)?,
                    None => [0u8; 32],
                },
                gas: match tx.gas {
                    Some(ref v) => v.to_u64()?,
                    None => 21_000,
                },
                gas_price: match tx.gas_price {
                    Some(ref v) => v.to_u64()?,
                    None => 0,
                },
                input: match tx.input {
                    Some(ref s) => parse_hex_bytes(s)?,
                    None => Vec::new(),
                },
                transaction_index: match tx.transaction_index {
                    Some(ref v) => v.to_u64()?,
                    None => idx as u64,
                },
                tx_type: match tx.tx_type {
                    Some(ref v) => v.to_u64()? as u8,
                    None => 2,
                },
            });
        }

        let mut receipts = Vec::with_capacity(self.receipts.len());
        for (idx, r) in self.receipts.into_iter().enumerate() {
            let mut logs = Vec::with_capacity(r.logs.len());
            for (lidx, l) in r.logs.into_iter().enumerate() {
                let mut topics = Vec::with_capacity(l.topics.len());
                for t in l.topics {
                    topics.push(parse_b256(&t)?);
                }
                logs.push(ArchivedLog {
                    address: parse_address(&l.address)?,
                    topics,
                    data: match l.data {
                        Some(ref s) => parse_hex_bytes(s)?,
                        None => Vec::new(),
                    },
                    log_index: match l.log_index {
                        Some(ref v) => v.to_u64()?,
                        None => lidx as u64,
                    },
                });
            }
            receipts.push(ArchivedReceipt {
                transaction_hash: parse_b256(&r.transaction_hash)?,
                transaction_index: match r.transaction_index {
                    Some(ref v) => v.to_u64()?,
                    None => idx as u64,
                },
                block_hash: match r.block_hash {
                    Some(ref s) => parse_b256(s)?,
                    None => hash,
                },
                block_number: match r.block_number {
                    Some(ref v) => v.to_u64()?,
                    None => number,
                },
                from: parse_address(&r.from)?,
                to: match r.to {
                    Some(ref s) if !s.is_empty() => Some(parse_address(s)?),
                    _ => None,
                },
                cumulative_gas_used: match r.cumulative_gas_used {
                    Some(ref v) => v.to_u64()?,
                    None => 0,
                },
                gas_used: match r.gas_used {
                    Some(ref v) => v.to_u64()?,
                    None => 0,
                },
                effective_gas_price: match r.effective_gas_price {
                    Some(ref v) => v.to_u64()?,
                    None => 0,
                },
                contract_address: match r.contract_address {
                    Some(ref s) if !s.is_empty() => Some(parse_address(s)?),
                    _ => None,
                },
                logs,
                status: match r.status {
                    Some(ref v) => v.to_u64()? as u8,
                    None => 1,
                },
                tx_type: match r.tx_type {
                    Some(ref v) => v.to_u64()? as u8,
                    None => 2,
                },
            });
        }

        let mut storage_diffs = Vec::with_capacity(self.storage_diffs.len());
        for d in self.storage_diffs {
            storage_diffs.push(StorageDiff {
                address: parse_address(&d.address)?,
                slot: parse_b256_left_padded(&d.slot)?,
                old_value: match d.old_value {
                    Some(ref s) if !s.is_empty() => Some(parse_b256_left_padded(s)?),
                    _ => None,
                },
                new_value: parse_b256_left_padded(&d.new_value)?,
            });
        }

        Ok(CommittedBlock {
            header,
            transactions,
            receipts,
            storage_diffs,
        })
    }
}

/// Parses either a single JSON payload (`ExExCommitNotification` or `ExExCommittedBlockJson`)
/// OR an NDJSON stream (one JSON object per non-empty line) into `Vec<CommittedBlock>`.
pub fn parse_exex_body(body: &[u8]) -> Result<Vec<CommittedBlock>> {
    let text = std::str::from_utf8(body).context("ExEx payload is not valid UTF-8")?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        bail!("empty ExEx commit body");
    }

    // Fast path: single JSON object (may span multiple lines).
    if let Ok(payload) = serde_json::from_str::<ExExCommitPayload>(trimmed) {
        return extract_blocks_from_payload(payload);
    }

    // NDJSON path: one JSON notification or committed block per line.
    let mut blocks = Vec::new();
    for (line_idx, line) in trimmed.lines().enumerate() {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        let payload: ExExCommitPayload = serde_json::from_str(l)
            .with_context(|| format!("invalid NDJSON line {}", line_idx + 1))?;
        blocks.extend(extract_blocks_from_payload(payload)?);
    }
    if blocks.is_empty() {
        bail!("no blocks found in ExEx commit body");
    }
    Ok(blocks)
}

fn extract_blocks_from_payload(payload: ExExCommitPayload) -> Result<Vec<CommittedBlock>> {
    match payload {
        ExExCommitPayload::Notification(notif) => {
            let mut out = Vec::with_capacity(notif.blocks.len());
            for b in notif.blocks {
                out.push(b.into_committed_block()?);
            }
            Ok(out)
        }
        ExExCommitPayload::SingleBlock(b) => Ok(vec![b.into_committed_block()?]),
    }
}

/// Ingests parsed committed blocks into `HoloEvmArchive` and returns a commit summary.
pub fn ingest_committed_blocks(
    archive: &HoloEvmArchive,
    blocks: Vec<CommittedBlock>,
) -> Result<ExExCommitResponse> {
    let mut committed_blocks = 0usize;
    let mut committed_txs = 0usize;
    let mut committed_receipts = 0usize;
    let mut committed_storage_diffs = 0usize;
    let mut auto_compacted_volumes = Vec::new();

    for block in blocks {
        committed_txs += block.transactions.len();
        committed_receipts += block.receipts.len();
        committed_storage_diffs += block.storage_diffs.len();
        if let Some(report) = archive.commit_block(block)? {
            auto_compacted_volumes.push(report);
        }
        committed_blocks += 1;
    }

    Ok(ExExCommitResponse {
        status: "ok",
        committed_blocks,
        committed_txs,
        committed_receipts,
        committed_storage_diffs,
        latest_block: archive.latest_block_number(),
        auto_compacted_volumes,
    })
}

// ---------------------------------------------------------------------------
// Axum HTTP Router & JSON-RPC 2.0 Archival Handlers
// ---------------------------------------------------------------------------

pub struct AppState {
    pub archive: Arc<HoloEvmArchive>,
}

pub fn build_router(archive: Arc<HoloEvmArchive>) -> Router {
    let state = Arc::new(AppState { archive });
    Router::new()
        .route("/", post(handle_jsonrpc))
        .route("/exex/commit", post(handle_exex_commit))
        .route("/exex/compact", post(handle_exex_compact))
        .route("/health", get(handle_health))
        .route("/stats", get(handle_stats))
        .layer(RequestBodyLimitLayer::new(128 * 1024 * 1024))
        .with_state(state)
}

async fn handle_exex_commit(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let blocks = match parse_exex_body(&body) {
        Ok(b) => b,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("invalid ExEx commit payload: {e}") })),
            )
                .into_response();
        }
    };

    match ingest_committed_blocks(&state.archive, blocks) {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("commit failed: {e}") })),
        )
            .into_response(),
    }
}

async fn handle_exex_compact(State(state): State<Arc<AppState>>) -> Response {
    match state.archive.compact_sealed_volume() {
        Ok(Some(report)) => (StatusCode::OK, Json(json!({ "compacted": true, "volume": report })))
            .into_response(),
        Ok(None) => (StatusCode::OK, Json(json!({ "compacted": false, "reason": "no pending WAL blocks" })))
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("compaction failed: {e}") })),
        )
            .into_response(),
    }
}

async fn handle_health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let stats = state.archive.stats();
    Json(json!({
        "status": "ok",
        "service": "holo-evm-archive",
        "chain_id": stats.chain_id,
        "latest_block": stats.latest_block,
        "earliest_block": stats.earliest_block,
        "blocks_archived": stats.blocks_archived,
        "sealed_volumes": stats.sealed_volumes_count,
        "healed_bytes_total": stats.healed_bytes_total,
    }))
}

async fn handle_stats(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.archive.stats())
}

#[derive(Debug, Deserialize)]
struct JsonRpcReq {
    #[serde(default)]
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

async fn handle_jsonrpc(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(rpc_error(Value::Null, -32700, format!("Parse error: {e}"))),
            )
                .into_response();
        }
    };

    if let Some(arr) = parsed.as_array() {
        let mut responses = Vec::with_capacity(arr.len());
        for item in arr {
            responses.push(dispatch_single_rpc(&state.archive, item.clone()));
        }
        (StatusCode::OK, Json(Value::Array(responses))).into_response()
    } else {
        let resp = dispatch_single_rpc(&state.archive, parsed);
        (StatusCode::OK, Json(resp)).into_response()
    }
}

pub fn dispatch_single_rpc(archive: &HoloEvmArchive, raw_req: Value) -> Value {
    let req: JsonRpcReq = match serde_json::from_value(raw_req) {
        Ok(r) => r,
        Err(e) => return rpc_error(Value::Null, -32600, format!("Invalid Request: {e}")),
    };
    let id = req.id;
    let params = req.params.as_array().cloned().unwrap_or_default();

    match req.method.as_str() {
        "eth_chainId" => rpc_ok(id, Value::String(encode_u64_hex(archive.chain_id()))),
        "net_version" => rpc_ok(id, Value::String(archive.chain_id().to_string())),
        "web3_clientVersion" => rpc_ok(
            id,
            Value::String("holo-evm-archive/0.1.0-e8-lz4".to_string()),
        ),
        "eth_syncing" => rpc_ok(id, Value::Bool(false)),
        "eth_blockNumber" => {
            let latest = archive.latest_block_number().unwrap_or(0);
            rpc_ok(id, Value::String(encode_u64_hex(latest)))
        }
        "eth_getBlockByNumber" => handle_get_block_by_number(archive, id, &params),
        "eth_getBlockByHash" => handle_get_block_by_hash(archive, id, &params),
        "eth_getBlockTransactionCountByNumber" => {
            handle_get_block_tx_count_by_number(archive, id, &params)
        }
        "eth_getBlockTransactionCountByHash" => {
            handle_get_block_tx_count_by_hash(archive, id, &params)
        }
        "eth_getTransactionByHash" => handle_get_tx_by_hash(archive, id, &params),
        "eth_getTransactionReceipt" => handle_get_tx_receipt(archive, id, &params),
        "eth_getBlockReceipts" => handle_get_block_receipts(archive, id, &params),
        "eth_getCode" => handle_get_code(archive, id, &params),
        "eth_getStorageAt" => handle_get_storage_at(archive, id, &params),
        "eth_feeHistory" => handle_fee_history(archive, id, &params),
        other => rpc_error(id, -32601, format!("Method not found: {other}")),
    }
}

pub(crate) fn resolve_block_tag(archive: &HoloEvmArchive, tag: Option<&Value>) -> Result<Option<u64>> {
    let Some(val) = tag else {
        return Ok(archive.latest_block_number());
    };
    if let Some(n) = val.as_u64() {
        return Ok(Some(n));
    }
    let Some(s) = val.as_str() else {
        bail!("block tag must be hex string or tag");
    };
    match s.to_ascii_lowercase().as_str() {
        "latest" | "safe" | "finalized" | "pending" => Ok(archive.latest_block_number()),
        "earliest" => Ok(archive.earliest_block_number()),
        hex_or_dec => Ok(Some(parse_u64_hex_or_dec(hex_or_dec)?)),
    }
}

pub(crate) fn handle_get_block_by_number(archive: &HoloEvmArchive, id: Value, params: &[Value]) -> Value {
    let block_num = match resolve_block_tag(archive, params.first()) {
        Ok(Some(n)) => n,
        Ok(None) => return rpc_ok(id, Value::Null),
        Err(e) => return rpc_error(id, -32602, format!("Invalid block parameter: {e}")),
    };
    let full_txs = params.get(1).and_then(|v| v.as_bool()).unwrap_or(false);

    match archive.get_block_by_number(block_num) {
        Ok(Some((hdr, txs))) => rpc_ok(id, format_block_json(&hdr, &txs, full_txs)),
        Ok(None) => rpc_ok(id, Value::Null),
        Err(e) => rpc_error(id, -32000, format!("Archive read error: {e}")),
    }
}

pub(crate) fn handle_get_block_by_hash(
    archive: &HoloEvmArchive,
    id: Value,
    params: &[Value],
) -> Value {
    let Some(hash_str) = params.first().and_then(|v| v.as_str()) else {
        return rpc_error(id, -32602, "Missing block hash parameter".into());
    };
    let hash = match parse_b256(hash_str) {
        Ok(h) => h,
        Err(e) => return rpc_error(id, -32602, format!("Invalid block hash: {e}")),
    };
    let full_txs = params.get(1).and_then(|v| v.as_bool()).unwrap_or(false);
    match archive.get_block_by_hash(hash) {
        Ok(Some((hdr, txs))) => rpc_ok(id, format_block_json(&hdr, &txs, full_txs)),
        Ok(None) => rpc_ok(id, Value::Null),
        Err(e) => rpc_error(id, -32000, format!("Archive read error: {e}")),
    }
}

pub(crate) fn handle_get_block_tx_count_by_number(
    archive: &HoloEvmArchive,
    id: Value,
    params: &[Value],
) -> Value {
    let block_num = match resolve_block_tag(archive, params.first()) {
        Ok(Some(n)) => n,
        Ok(None) => return rpc_ok(id, Value::Null),
        Err(e) => return rpc_error(id, -32602, format!("Invalid block parameter: {e}")),
    };
    match archive.get_block_by_number(block_num) {
        Ok(Some((_, txs))) => rpc_ok(id, Value::String(encode_u64_hex(txs.len() as u64))),
        Ok(None) => rpc_ok(id, Value::Null),
        Err(e) => rpc_error(id, -32000, format!("Archive read error: {e}")),
    }
}

pub(crate) fn handle_get_block_tx_count_by_hash(
    archive: &HoloEvmArchive,
    id: Value,
    params: &[Value],
) -> Value {
    let Some(hash_str) = params.first().and_then(|v| v.as_str()) else {
        return rpc_error(id, -32602, "Missing block hash parameter".into());
    };
    let hash = match parse_b256(hash_str) {
        Ok(h) => h,
        Err(e) => return rpc_error(id, -32602, format!("Invalid block hash: {e}")),
    };
    match archive.get_block_by_hash(hash) {
        Ok(Some((_, txs))) => rpc_ok(id, Value::String(encode_u64_hex(txs.len() as u64))),
        Ok(None) => rpc_ok(id, Value::Null),
        Err(e) => rpc_error(id, -32000, format!("Archive read error: {e}")),
    }
}

pub(crate) fn handle_get_tx_by_hash(
    archive: &HoloEvmArchive,
    id: Value,
    params: &[Value],
) -> Value {
    let Some(tx_hash_str) = params.first().and_then(|v| v.as_str()) else {
        return rpc_error(id, -32602, "Missing transaction hash parameter".into());
    };
    let tx_hash = match parse_b256(tx_hash_str) {
        Ok(h) => h,
        Err(e) => return rpc_error(id, -32602, format!("Invalid transaction hash: {e}")),
    };
    match archive.get_transaction_by_hash(tx_hash) {
        Ok(Some((hdr, tx))) => rpc_ok(id, format_tx_json(&tx, hdr.number, hdr.hash)),
        Ok(None) => rpc_ok(id, Value::Null),
        Err(e) => rpc_error(id, -32000, format!("Archive tx error: {e}")),
    }
}

pub(crate) fn handle_get_block_receipts(
    archive: &HoloEvmArchive,
    id: Value,
    params: &[Value],
) -> Value {
    let block_num = match resolve_block_tag(archive, params.first()) {
        Ok(Some(n)) => n,
        Ok(None) => return rpc_ok(id, Value::Null),
        Err(e) => return rpc_error(id, -32602, format!("Invalid block parameter: {e}")),
    };
    match archive.get_block_receipts(block_num) {
        Ok(Some(list)) => rpc_ok(
            id,
            Value::Array(list.iter().map(format_receipt_json).collect()),
        ),
        Ok(None) => rpc_ok(id, Value::Null),
        Err(e) => rpc_error(id, -32000, format!("Archive block receipts error: {e}")),
    }
}

pub(crate) fn handle_get_code(archive: &HoloEvmArchive, id: Value, params: &[Value]) -> Value {
    let Some(addr_str) = params.first().and_then(|v| v.as_str()) else {
        return rpc_error(id, -32602, "Missing address parameter".into());
    };
    let addr = match parse_address(addr_str) {
        Ok(a) => a,
        Err(e) => return rpc_error(id, -32602, format!("Invalid address: {e}")),
    };
    match archive.get_code(addr) {
        Some(code) => rpc_ok(id, Value::String(encode_hex_prefixed(&code))),
        None => rpc_ok(id, Value::Null),
    }
}

pub(crate) fn handle_fee_history(archive: &HoloEvmArchive, id: Value, params: &[Value]) -> Value {
    let block_count = params
        .first()
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| parse_u64_hex_or_dec(s).ok()))
        })
        .unwrap_or(4)
        .clamp(1, 1024) as usize;
    let newest = match resolve_block_tag(archive, params.get(1)) {
        Ok(Some(n)) => n,
        Ok(None) => return rpc_ok(id, Value::Null),
        Err(e) => return rpc_error(id, -32602, format!("Invalid newestBlock parameter: {e}")),
    };
    let percentiles: Vec<f64> = params
        .get(2)
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|p| p.as_f64()).collect())
        .unwrap_or_default();

    let headers = match archive.get_recent_headers(block_count, newest) {
        Ok(h) if !h.is_empty() => h,
        Ok(_) => return rpc_ok(id, Value::Null),
        Err(e) => return rpc_error(id, -32000, format!("Archive feeHistory error: {e}")),
    };

    let oldest_block = headers.first().map(|h| h.number).unwrap_or(newest);
    let mut base_fees: Vec<Value> = headers
        .iter()
        .map(|h| Value::String(encode_u64_hex(h.base_fee_per_gas.unwrap_or(0))))
        .collect();
    // EIP-1559 feeHistory includes next block's predicted baseFeePerGas (N + 1 entries)
    let next_base = headers
        .last()
        .and_then(|h| h.base_fee_per_gas)
        .unwrap_or(0);
    base_fees.push(Value::String(encode_u64_hex(next_base)));

    let gas_used_ratio: Vec<Value> = headers
        .iter()
        .map(|h| {
            let ratio = if h.gas_limit > 0 {
                (h.gas_used as f64 / h.gas_limit as f64).clamp(0.0, 1.0)
            } else {
                0.0
            };
            json!(ratio)
        })
        .collect();

    let mut out = json!({
        "oldestBlock": encode_u64_hex(oldest_block),
        "baseFeePerGas": base_fees,
        "gasUsedRatio": gas_used_ratio,
    });
    if !percentiles.is_empty() {
        let rewards: Vec<Value> = headers
            .iter()
            .map(|h| {
                let base_tip = h.base_fee_per_gas.unwrap_or(1_000_000_000).min(2_000_000_000);
                let row: Vec<Value> = percentiles
                    .iter()
                    .map(|p| {
                        let scaled = ((base_tip as f64) * (0.5 + (*p / 100.0))).round() as u64;
                        Value::String(encode_u64_hex(scaled.max(1)))
                    })
                    .collect();
                Value::Array(row)
            })
            .collect();
        out["reward"] = Value::Array(rewards);
    }
    rpc_ok(id, out)
}

pub(crate) fn format_block_json(hdr: &BlockHeader, txs: &[ArchivedTx], full_txs: bool) -> Value {
    let tx_list: Vec<Value> = if full_txs {
        txs.iter()
            .map(|tx| format_tx_json(tx, hdr.number, hdr.hash))
            .collect()
    } else {
        txs.iter()
            .map(|tx| Value::String(encode_hex_prefixed(&tx.hash)))
            .collect()
    };
    let mut block_obj = json!({
        "number": encode_u64_hex(hdr.number),
        "hash": encode_hex_prefixed(&hdr.hash),
        "parentHash": encode_hex_prefixed(&hdr.parent_hash),
        "nonce": "0x0000000000000000",
        "sha3Uncles": "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347",
        "logsBloom": format!("0x{}", "00".repeat(256)),
        "difficulty": "0x0",
        "totalDifficulty": "0x0",
        "uncles": [],
        "timestamp": encode_u64_hex(hdr.timestamp),
        "gasUsed": encode_u64_hex(hdr.gas_used),
        "gasLimit": encode_u64_hex(hdr.gas_limit),
        "miner": encode_hex_prefixed(&hdr.miner),
        "stateRoot": encode_hex_prefixed(&hdr.state_root),
        "transactionsRoot": encode_hex_prefixed(&hdr.transactions_root),
        "receiptsRoot": encode_hex_prefixed(&hdr.receipts_root),
        "extraData": encode_hex_prefixed(&hdr.extra_data),
        "transactions": tx_list,
    });
    if let Some(base_fee) = hdr.base_fee_per_gas {
        block_obj["baseFeePerGas"] = Value::String(encode_u64_hex(base_fee));
    }
    block_obj
}

pub(crate) fn format_receipt_json(r: &ArchivedReceipt) -> Value {
    let logs_json: Vec<Value> = r
        .logs
        .iter()
        .map(|l| {
            json!({
                "address": encode_hex_prefixed(&l.address),
                "topics": l.topics.iter().map(|t| encode_hex_prefixed(t)).collect::<Vec<_>>(),
                "data": encode_hex_prefixed(&l.data),
                "blockNumber": encode_u64_hex(r.block_number),
                "transactionHash": encode_hex_prefixed(&r.transaction_hash),
                "transactionIndex": encode_u64_hex(r.transaction_index),
                "blockHash": encode_hex_prefixed(&r.block_hash),
                "logIndex": encode_u64_hex(l.log_index),
                "removed": false,
            })
        })
        .collect();
    json!({
        "transactionHash": encode_hex_prefixed(&r.transaction_hash),
        "transactionIndex": encode_u64_hex(r.transaction_index),
        "blockHash": encode_hex_prefixed(&r.block_hash),
        "blockNumber": encode_u64_hex(r.block_number),
        "from": encode_hex_prefixed(&r.from),
        "to": r.to.map(|a| encode_hex_prefixed(&a)),
        "cumulativeGasUsed": encode_u64_hex(r.cumulative_gas_used),
        "gasUsed": encode_u64_hex(r.gas_used),
        "effectiveGasPrice": encode_u64_hex(r.effective_gas_price),
        "contractAddress": r.contract_address.map(|a| encode_hex_prefixed(&a)),
        "logs": logs_json,
        "status": encode_u64_hex(r.status as u64),
        "type": encode_u64_hex(r.tx_type as u64),
    })
}

pub(crate) fn handle_get_tx_receipt(archive: &HoloEvmArchive, id: Value, params: &[Value]) -> Value {
    let Some(tx_hash_str) = params.first().and_then(|v| v.as_str()) else {
        return rpc_error(id, -32602, "Missing transaction hash parameter".into());
    };
    let tx_hash = match parse_b256(tx_hash_str) {
        Ok(h) => h,
        Err(e) => return rpc_error(id, -32602, format!("Invalid transaction hash: {e}")),
    };

    match archive.get_transaction_receipt(tx_hash) {
        Ok(Some(r)) => rpc_ok(id, format_receipt_json(&r)),
        Ok(None) => rpc_ok(id, Value::Null),
        Err(e) => rpc_error(id, -32000, format!("Archive receipt error: {e}")),
    }
}

pub(crate) fn handle_get_storage_at(archive: &HoloEvmArchive, id: Value, params: &[Value]) -> Value {
    let Some(addr_str) = params.first().and_then(|v| v.as_str()) else {
        return rpc_error(id, -32602, "Missing address parameter".into());
    };
    let Some(slot_str) = params.get(1).and_then(|v| v.as_str()) else {
        return rpc_error(id, -32602, "Missing storage slot parameter".into());
    };
    let address = match parse_address(addr_str) {
        Ok(a) => a,
        Err(e) => return rpc_error(id, -32602, format!("Invalid address: {e}")),
    };
    let slot = match parse_b256_left_padded(slot_str) {
        Ok(s) => s,
        Err(e) => return rpc_error(id, -32602, format!("Invalid storage slot: {e}")),
    };
    let target_block = match resolve_block_tag(archive, params.get(2)) {
        Ok(Some(n)) => n,
        Ok(None) => return rpc_ok(id, Value::String(encode_hex_prefixed(&[0u8; 32]))),
        Err(e) => return rpc_error(id, -32602, format!("Invalid block tag: {e}")),
    };

    match archive.get_storage_at(address, slot, target_block) {
        Ok(val) => rpc_ok(id, Value::String(encode_hex_prefixed(&val))),
        Err(e) => rpc_error(id, -32000, format!("Archive storage error: {e}")),
    }
}

pub(crate) fn format_tx_json(tx: &ArchivedTx, block_number: u64, block_hash: B256) -> Value {
    json!({
        "hash": encode_hex_prefixed(&tx.hash),
        "blockNumber": encode_u64_hex(block_number),
        "blockHash": encode_hex_prefixed(&block_hash),
        "transactionIndex": encode_u64_hex(tx.transaction_index),
        "from": encode_hex_prefixed(&tx.from),
        "to": tx.to.map(|a| encode_hex_prefixed(&a)),
        "nonce": encode_u64_hex(tx.nonce),
        "value": encode_u256_quantity(&tx.value),
        "gas": encode_u64_hex(tx.gas),
        "gasPrice": encode_u64_hex(tx.gas_price),
        "input": encode_hex_prefixed(&tx.input),
        "type": encode_u64_hex(tx.tx_type as u64),
    })
}

fn encode_u256_quantity(val: &B256) -> String {
    let first_nz = val.iter().position(|&b| b != 0);
    let Some(idx) = first_nz else {
        return "0x0".to_string();
    };
    let hex_str = hex::encode(&val[idx..]);
    let trimmed = hex_str.trim_start_matches('0');
    if trimmed.is_empty() {
        "0x0".to_string()
    } else {
        format!("0x{trimmed}")
    }
}

pub(crate) fn rpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

pub(crate) fn rpc_error(id: Value, code: i64, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::ArchiveConfig;
    use axum::{body::Body, http::Request};
    use tempfile::tempdir;
    use tower::ServiceExt as _;

    // Helper without adding http-body-util: read axum::body::to_bytes directly!
    async fn read_body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 10 * 1024 * 1024)
            .await
            .expect("read response body");
        serde_json::from_slice(&bytes).expect("parse json response")
    }

    #[tokio::test]
    async fn exex_ndjson_ingest_and_jsonrpc_archival_queries_end_to_end() {
        let dir = tempdir().unwrap();
        let archive = Arc::new(
            HoloEvmArchive::open(
                dir.path(),
                ArchiveConfig {
                    chain_id: 99901,
                    auto_compact_blocks: 0,
                },
            )
            .unwrap(),
        );
        let app = build_router(archive.clone());

        let token = "0xF761f24d99Df4717DE6ba8d5543b39440a6B726b";
        let alice = "0x1111111111111111111111111111111111111111";
        let tx1 = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let tx2 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let blk1_hash = "0x1000000000000000000000000000000000000000000000000000000000000001";
        let blk2_hash = "0x2000000000000000000000000000000000000000000000000000000000000002";

        // Send 2 committed blocks as an NDJSON Reth ExEx stream!
        let line1 = json!({
            "chain_id": 99901,
            "notification_type": "ChainCommitted",
            "blocks": [{
                "header": {
                    "number": "0x64",
                    "hash": blk1_hash,
                    "parentHash": "0x0000000000000000000000000000000000000000000000000000000000000000",
                    "timestamp": 1760000100,
                    "gasUsed": "0xc800",
                    "gasLimit": "0x1c9c380"
                },
                "transactions": [{
                    "hash": tx1,
                    "from": alice,
                    "to": token,
                    "nonce": 1,
                    "value": "0x0",
                    "gas": 51200,
                    "gasPrice": 1000000000
                }],
                "receipts": [{
                    "transactionHash": tx1,
                    "from": alice,
                    "to": token,
                    "cumulativeGasUsed": 51200,
                    "gasUsed": 51200,
                    "effectiveGasPrice": 1000000000,
                    "status": 1,
                    "logs": []
                }],
                "storageDiffs": [{
                    "address": token,
                    "slot": "0x1",
                    "newValue": "0x3e8"
                }]
            }]
        });
        let line2 = json!({
            "header": {
                "number": 101,
                "hash": blk2_hash,
                "parent_hash": blk1_hash,
                "timestamp": 1760000112,
                "gas_used": 51200,
                "gas_limit": 30000000
            },
            "transactions": [{
                "hash": tx2,
                "from": alice,
                "to": token,
                "nonce": 2
            }],
            "receipts": [{
                "transaction_hash": tx2,
                "from": alice,
                "to": token,
                "gas_used": 48000,
                "status": 1
            }],
            "storage_diffs": [{
                "address": token,
                "slot": "0x0000000000000000000000000000000000000000000000000000000000000001",
                "new_value": "0x7d0"
            }]
        });
        let ndjson_body = format!("{line1}\n{line2}\n");

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/exex/commit")
                    .header("content-type", "application/x-ndjson")
                    .body(Body::from(ndjson_body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let commit_json = read_body_json(resp).await;
        assert_eq!(commit_json["committed_blocks"], 2);
        assert_eq!(commit_json["committed_storage_diffs"], 2);
        assert_eq!(commit_json["latest_block"], 101);

        // Compact into a sealed E8 holographic volume via POST /exex/compact!
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/exex/compact")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let compact_json = read_body_json(resp).await;
        assert_eq!(compact_json["compacted"], true);

        // Query eth_getBlockByNumber(0x64, true)
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "eth_getBlockByNumber",
                            "params": ["0x64", true]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let blk_resp = read_body_json(resp).await;
        assert_eq!(blk_resp["result"]["number"], "0x64");
        assert_eq!(blk_resp["result"]["hash"], blk1_hash);
        assert_eq!(blk_resp["result"]["transactions"][0]["hash"], tx1);

        // Query eth_getTransactionReceipt(tx2)
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "eth_getTransactionReceipt",
                            "params": [tx2]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let rcpt_resp = read_body_json(resp).await;
        assert_eq!(rcpt_resp["result"]["transactionHash"], tx2);
        assert_eq!(rcpt_resp["result"]["blockNumber"], "0x65");
        assert_eq!(rcpt_resp["result"]["status"], "0x1");

        // Query eth_getStorageAt at historical block 100 (0x64) vs block 101 (latest)
        let resp_100 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "jsonrpc": "2.0",
                            "id": 3,
                            "method": "eth_getStorageAt",
                            "params": [token, "0x1", "0x64"]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let s100 = read_body_json(resp_100).await;
        assert_eq!(
            s100["result"],
            "0x00000000000000000000000000000000000000000000000000000000000003e8"
        );

        let resp_latest = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "jsonrpc": "2.0",
                            "id": 4,
                            "method": "eth_getStorageAt",
                            "params": [token, "0x1", "latest"]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let s_latest = read_body_json(resp_latest).await;
        assert_eq!(
            s_latest["result"],
            "0x00000000000000000000000000000000000000000000000000000000000007d0"
        );

        // Verify GET /health and GET /stats
        let health_resp = app
            .clone()
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(health_resp.status(), StatusCode::OK);
        let health = read_body_json(health_resp).await;
        assert_eq!(health["status"], "ok");
        assert_eq!(health["chain_id"], 99901);
        assert_eq!(health["blocks_archived"], 2);

        let stats_resp = app
            .clone()
            .oneshot(Request::builder().uri("/stats").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(stats_resp.status(), StatusCode::OK);
        let stats = read_body_json(stats_resp).await;
        assert_eq!(stats["sealed_volumes_count"], 1);
        assert_eq!(stats["storage_diffs_archived"], 2);

        // Verify JSON-RPC batch request (eth_chainId, eth_blockNumber, hash-only eth_getBlockByNumber, missing receipt)
        let batch_resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!([
                            {"jsonrpc": "2.0", "id": 10, "method": "eth_chainId", "params": []},
                            {"jsonrpc": "2.0", "id": 11, "method": "eth_blockNumber", "params": []},
                            {"jsonrpc": "2.0", "id": 12, "method": "eth_getBlockByNumber", "params": ["0x64", false]},
                            {"jsonrpc": "2.0", "id": 13, "method": "eth_getTransactionReceipt", "params": ["0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"]}
                        ])
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(batch_resp.status(), StatusCode::OK);
        let batch = read_body_json(batch_resp).await;
        assert_eq!(batch[0]["result"], "0x1863d"); // 99901 in hex
        assert_eq!(batch[1]["result"], "0x65"); // block 101
        assert_eq!(batch[2]["result"]["transactions"][0], tx1); // hash-only tx list
        assert_eq!(batch[3]["result"], Value::Null);
    }
}
