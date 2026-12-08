//! Ingestion layer for `holo-indexer`:
//! 1. Live HTTP batch / NDJSON ingestion (compatible with Yellowstone bridges & `holosol-geyser-read records`).
//! 2. Background watcher tailing Holosol's E8-LZ4 archive directory (`base-*.json` & `root-*.json`)
//!    via `holosol-geyser-read` so Planes 2 & 3 stay continuously populated from `libholosol_geyser.so`.

use crate::{
    store::{IndexStore, StoredAccount, StoredBlock, StoredTransaction},
    webhooks::WebhookHub,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use holo_common::solana_tx::DecodedSolanaTx;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::process::Command;
use tracing::{info, warn};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestBlockPayload {
    pub slot: u64,
    #[serde(default)]
    pub parent_slot: u64,
    #[serde(default)]
    pub blockhash: String,
    #[serde(default)]
    pub previous_blockhash: String,
    pub block_time: Option<i64>,
    pub block_height: Option<u64>,
    #[serde(default)]
    pub accounts: Vec<StoredAccount>,
    #[serde(default)]
    pub transactions: Vec<StoredTransaction>,
}

/// Ingests an entire block (accounts + transactions + block header) and fires matching webhooks.
pub fn ingest_block_payload(
    store: &IndexStore,
    webhooks: &Arc<WebhookHub>,
    blk: IngestBlockPayload,
) -> anyhow::Result<(usize, usize)> {
    let mut acct_count = 0usize;
    for a in &blk.accounts {
        store.upsert_account(a)?;
        acct_count += 1;
    }

    let mut sigs = Vec::with_capacity(blk.transactions.len());
    for mut tx in blk.transactions {
        // Auto-extract account keys & primary signature from wire_base64 if omitted
        if (tx.account_keys.is_empty() || tx.signature.is_empty())
            && let Ok(raw) = STANDARD.decode(&tx.wire_base64)
            && let Ok(decoded) = DecodedSolanaTx::decode(&raw)
        {
            if tx.signature.is_empty()
                && let Some(first_sig) = decoded.signatures.first()
            {
                tx.signature = bs58::encode(first_sig).into_string();
            }
            if tx.account_keys.is_empty() {
                tx.account_keys = decoded
                    .account_keys
                    .iter()
                    .map(|k| bs58::encode(k).into_string())
                    .collect();
            }
        }
        if tx.signature.is_empty() {
            continue;
        }
        sigs.push(tx.signature.clone());
        store.insert_transaction(&tx)?;
        webhooks.dispatch_tx(tx);
    }

    let tx_count = sigs.len();
    store.insert_block(&StoredBlock {
        slot: blk.slot,
        parent_slot: blk.parent_slot,
        blockhash: blk.blockhash,
        previous_blockhash: blk.previous_blockhash,
        block_time: blk.block_time,
        block_height: blk.block_height,
        transaction_signatures: sigs,
    })?;

    Ok((acct_count, tx_count))
}

/// Parses NDJSON output straight from `holosol-geyser-read records <MANIFEST>`.
pub fn ingest_holosol_ndjson(
    store: &IndexStore,
    webhooks: &Arc<WebhookHub>,
    ndjson: &str,
    default_slot: u64,
    blockhash: &str,
    parent_slot: u64,
    parent_blockhash: &str,
) -> anyhow::Result<(usize, usize)> {
    let mut accounts = Vec::new();
    let mut transactions = Vec::new();

    for line in ndjson.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match v.get("kind").and_then(|k| k.as_str()) {
            Some("account") => {
                accounts.push(StoredAccount {
                    pubkey: v["pubkey"].as_str().unwrap_or_default().to_string(),
                    owner: v["owner"].as_str().unwrap_or_default().to_string(),
                    lamports: v["lamports"].as_u64().unwrap_or(0),
                    executable: v["executable"].as_bool().unwrap_or(false),
                    rent_epoch: v["rent_epoch"].as_u64().unwrap_or(0),
                    slot: v["source_slot"].as_u64().unwrap_or(default_slot),
                    data_base64: v["data_base64"].as_str().unwrap_or_default().to_string(),
                });
            }
            Some("transaction") => {
                transactions.push(StoredTransaction {
                    signature: String::new(), // auto-derived from wire_base64
                    slot: default_slot,
                    tx_index: v["index"].as_u64().unwrap_or(0) as u32,
                    block_time: None,
                    err: None,
                    fee: 5_000,
                    wire_base64: v["wire_base64"].as_str().unwrap_or_default().to_string(),
                    account_keys: Vec::new(),
                    meta: None,
                });
            }
            _ => {}
        }
    }

    ingest_block_payload(
        store,
        webhooks,
        IngestBlockPayload {
            slot: default_slot,
            parent_slot,
            blockhash: blockhash.to_string(),
            previous_blockhash: parent_blockhash.to_string(),
            block_time: Some(chrono::Utc::now().timestamp()),
            block_height: Some(default_slot),
            accounts,
            transactions,
        },
    )
}

/// Spawns a background watcher that tails `base-*.json` and `root-*.json` manifests produced by
/// `libholosol_geyser.so` and streams them through `holosol-geyser-read records` into Fjall LSM.
pub fn spawn_archive_watcher(
    store: Arc<IndexStore>,
    webhooks: Arc<WebhookHub>,
    archive_dir: PathBuf,
    reader_bin: PathBuf,
) {
    tokio::spawn(async move {
        let mut seen: HashSet<PathBuf> = HashSet::new();
        info!(dir = %archive_dir.display(), reader = %reader_bin.display(), "started Holosol E8-LZ4 archive watcher");

        loop {
            if let Ok(entries) = std::fs::read_dir(&archive_dir) {
                let mut paths: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok().map(|e| e.path()))
                    .filter(|p| {
                        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                        (name.starts_with("base-") || name.starts_with("root-"))
                            && name.ends_with(".json")
                            && !seen.contains(p)
                    })
                    .collect();
                paths.sort();

                for path in paths {
                    if let Err(e) = ingest_manifest_file(&store, &webhooks, &reader_bin, &path).await {
                        warn!(manifest = %path.display(), error = %e, "archive manifest ingest failed");
                    } else {
                        seen.insert(path);
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });
}

async fn ingest_manifest_file(
    store: &IndexStore,
    webhooks: &Arc<WebhookHub>,
    reader_bin: &Path,
    manifest_path: &Path,
) -> anyhow::Result<()> {
    let manifest_text = tokio::fs::read_to_string(manifest_path).await?;
    let meta: Value = serde_json::from_str(&manifest_text)?;
    let slot = meta["slot"].as_u64().unwrap_or(0);
    let parent_slot = meta["parent_slot"].as_u64().unwrap_or(slot.saturating_sub(1));
    let blockhash = meta["blockhash"].as_str().unwrap_or("");
    let parent_blockhash = meta["parent_blockhash"].as_str().unwrap_or("");

    let output = Command::new(reader_bin)
        .arg("records")
        .arg(manifest_path)
        .output()
        .await?;
    if !output.status.success() {
        anyhow::bail!(
            "holosol-geyser-read exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let (accts, txs) = ingest_holosol_ndjson(
        store,
        webhooks,
        &stdout,
        slot,
        blockhash,
        parent_slot,
        parent_blockhash,
    )?;
    info!(slot = slot, accounts = accts, transactions = txs, "indexed Holosol E8 archive manifest");
    Ok(())
}
