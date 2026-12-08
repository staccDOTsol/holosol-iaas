//! Tier-2 historical slot replay (`GET /internal/replay`) & E8-LZ4 archive telemetry
//! (`GET /internal/archive-stats`) for `holo-gw`'s `from_slot` continuous streaming engine.
//!
//! Reads directly from `/mnt/archive/e8/archive-<slot>.holo` via `holosol-geyser-read`
//! when available (hours/days of byte-verified mainnet history), and falls back seamlessly
//! to `fjall` LSM (`blocks_by_slot`, `tx_by_sig`, `accounts_by_slot`).

use crate::store::{IndexStore, StoredTransaction};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream};
use holo_common::solana_tx::DecodedSolanaTx;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, RwLock, atomic::Ordering},
    time::Duration,
};
use tokio::process::Command;
use tracing::{debug, warn};

pub const VOTE_PROGRAM_ID: &str = "Vote111111111111111111111111111111111111111";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveStats {
    pub archive_dir: Option<String>,
    pub e8_archive_slots: u64,
    pub e8_archive_first_slot: Option<u64>,
    pub e8_archive_last_slot: Option<u64>,
    pub fjall_highest_slot: u64,
    pub fjall_lowest_block_slot: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct ReplayQuery {
    pub from_slot: u64,
    pub to_slot: Option<u64>,
    pub max_slots: Option<u64>,
    pub include_accounts: Option<bool>,
    pub include_transactions: Option<bool>,
    pub owner: Option<String>,
    pub pubkey: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayAccount {
    pub pubkey: String,
    pub owner: String,
    pub lamports: u64,
    pub executable: bool,
    pub rent_epoch: u64,
    pub write_version: u64,
    pub slot: u64,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayTransaction {
    pub signature: String,
    pub slot: u64,
    pub index: u64,
    pub is_vote: bool,
    pub failed: bool,
    pub err: Option<Value>,
    pub fee: u64,
    pub account_keys: Vec<String>,
    pub logs: Vec<String>,
    pub wire_base64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySlotBundle {
    pub slot: u64,
    pub parent_slot: u64,
    pub status: String,
    pub blockhash: String,
    pub parent_blockhash: String,
    pub block_time: Option<i64>,
    pub block_height: Option<u64>,
    pub executed_transaction_count: u64,
    pub source: String,
    pub accounts: Vec<ReplayAccount>,
    pub transactions: Vec<ReplayTransaction>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayResponse {
    pub from_slot: u64,
    pub to_slot: u64,
    pub next_from_slot: Option<u64>,
    pub slots: Vec<ReplaySlotBundle>,
}

/// Scans `archive_dir` filenames (`archive-<slot>.holo`) to compute E8 archive coverage.
pub fn scan_e8_archive_dir(archive_dir: Option<&Path>) -> (u64, Option<u64>, Option<u64>) {
    let Some(dir) = archive_dir else {
        return (0, None, None);
    };
    let Ok(rd) = std::fs::read_dir(dir) else {
        return (0, None, None);
    };
    let mut count = 0u64;
    let mut min_slot: Option<u64> = None;
    let mut max_slot: Option<u64> = None;

    for entry in rd.flatten() {
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else {
            continue;
        };
        let slot_opt = name
            .strip_prefix("archive-")
            .and_then(|s| s.strip_suffix(".holo"))
            .and_then(|num| num.parse::<u64>().ok());
        if let Some(slot) = slot_opt {
            count += 1;
            min_slot = Some(min_slot.map_or(slot, |m| m.min(slot)));
            max_slot = Some(max_slot.map_or(slot, |m| m.max(slot)));
        }
    }

    (count, min_slot, max_slot)
}

pub fn spawn_archive_stats_refresher(
    store: Arc<IndexStore>,
    archive_dir: Option<PathBuf>,
    stats: Arc<RwLock<ArchiveStats>>,
) {
    tokio::spawn(async move {
        loop {
            let dir_clone = archive_dir.clone();
            let store_clone = store.clone();
            let computed = tokio::task::spawn_blocking(move || {
                let (e8_slots, first_slot, last_slot) =
                    scan_e8_archive_dir(dir_clone.as_deref());
                let fjall_highest = store_clone.highest_slot.load(Ordering::Relaxed);
                let fjall_lowest = store_clone.lowest_block_slot().ok().flatten();
                ArchiveStats {
                    archive_dir: dir_clone.map(|p| p.display().to_string()),
                    e8_archive_slots: e8_slots,
                    e8_archive_first_slot: first_slot,
                    e8_archive_last_slot: last_slot,
                    fjall_highest_slot: fjall_highest,
                    fjall_lowest_block_slot: fjall_lowest,
                }
            })
            .await;

            if let Ok(new_stats) = computed
                && let Ok(mut guard) = stats.write()
            {
                *guard = new_stats;
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
}

fn parse_csv_set(opt: &Option<String>) -> Option<HashSet<String>> {
    let raw = opt.as_deref()?;
    let set: HashSet<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if set.is_empty() { None } else { Some(set) }
}

pub fn is_vote_tx(decoded: &DecodedSolanaTx) -> bool {
    let vote_bytes: Option<[u8; 32]> = bs58::decode(VOTE_PROGRAM_ID)
        .into_vec()
        .ok()
        .and_then(|v| v.try_into().ok());
    let Some(vote_pk) = vote_bytes else {
        return false;
    };
    if decoded.instructions.iter().any(|ix| {
        decoded
            .account_keys
            .get(ix.program_id_index as usize)
            .map(|pk| pk == &vote_pk)
            .unwrap_or(false)
    }) {
        return true;
    }
    decoded.account_keys.iter().any(|pk| pk == &vote_pk)
}

pub async fn build_replay_response(
    store: Arc<IndexStore>,
    archive_dir: Option<PathBuf>,
    reader_bin: PathBuf,
    stats: Arc<RwLock<ArchiveStats>>,
    query: ReplayQuery,
) -> ReplayResponse {
    let max_slots = query.max_slots.unwrap_or(64).clamp(1, 256);
    let include_accounts = query.include_accounts.unwrap_or(true);
    let include_transactions = query.include_transactions.unwrap_or(true);
    let owner_filter = Arc::new(parse_csv_set(&query.owner));
    let pubkey_filter = Arc::new(parse_csv_set(&query.pubkey));

    let cached_stats = stats.read().map(|g| g.clone()).unwrap_or_default();
    let max_known = cached_stats
        .e8_archive_last_slot
        .unwrap_or(0)
        .max(store.highest_slot.load(Ordering::Relaxed));
    let requested_to = query
        .to_slot
        .unwrap_or_else(|| max_known.max(query.from_slot));
    if requested_to < query.from_slot {
        return ReplayResponse {
            from_slot: query.from_slot,
            to_slot: requested_to,
            next_from_slot: None,
            slots: Vec::new(),
        };
    }

    let effective_to = query
        .from_slot
        .saturating_add(max_slots.saturating_sub(1))
        .min(requested_to);
    let next_from_slot = if effective_to < requested_to {
        Some(effective_to.saturating_add(1))
    } else {
        None
    };

    let slot_list: Vec<u64> = (query.from_slot..=effective_to).collect();
    let mut bundles: Vec<ReplaySlotBundle> = stream::iter(slot_list)
        .map(|slot| {
            let store = store.clone();
            let archive_dir = archive_dir.clone();
            let reader_bin = reader_bin.clone();
            let owner_filter = owner_filter.clone();
            let pubkey_filter = pubkey_filter.clone();
            async move {
                load_slot_bundle(
                    &store,
                    archive_dir.as_deref(),
                    &reader_bin,
                    slot,
                    include_accounts,
                    include_transactions,
                    owner_filter.as_ref().as_ref(),
                    pubkey_filter.as_ref().as_ref(),
                )
                .await
            }
        })
        .buffer_unordered(8)
        .filter_map(|opt| async move { opt })
        .collect()
        .await;

    bundles.sort_by_key(|b| b.slot);

    ReplayResponse {
        from_slot: query.from_slot,
        to_slot: effective_to,
        next_from_slot,
        slots: bundles,
    }
}

#[allow(clippy::too_many_arguments)]
async fn load_slot_bundle(
    store: &IndexStore,
    archive_dir: Option<&Path>,
    reader_bin: &Path,
    slot: u64,
    include_accounts: bool,
    include_transactions: bool,
    owner_filter: Option<&HashSet<String>>,
    pubkey_filter: Option<&HashSet<String>>,
) -> Option<ReplaySlotBundle> {
    // Tier 2a: Direct E8-LZ4 `.holo` archive read via `holosol-geyser-read`
    if let Some(dir) = archive_dir {
        let archive_path = dir.join(format!("archive-{slot}.holo"));
        if archive_path.exists() {
            match read_e8_holo_slot(
                reader_bin,
                &archive_path,
                slot,
                include_accounts,
                include_transactions,
                owner_filter,
                pubkey_filter,
            )
            .await
            {
                Ok(bundle) => return Some(bundle),
                Err(e) => {
                    warn!(slot = slot, path = %archive_path.display(), error = %e, "e8 .holo replay read failed; falling back to fjall");
                }
            }
        }
    }

    // Tier 2b: Fjall LSM fallback (`blocks_by_slot` + `tx_by_sig` + `accounts_by_slot`)
    read_fjall_slot(
        store,
        slot,
        include_accounts,
        include_transactions,
        owner_filter,
        pubkey_filter,
    )
}

#[allow(clippy::too_many_arguments)]
async fn read_e8_holo_slot(
    reader_bin: &Path,
    archive_path: &Path,
    slot: u64,
    include_accounts: bool,
    include_transactions: bool,
    owner_filter: Option<&HashSet<String>>,
    pubkey_filter: Option<&HashSet<String>>,
) -> anyhow::Result<ReplaySlotBundle> {
    // 1. Read manifest metadata JSON (`holosol-geyser-read <archive-slot.holo>`)
    let meta_out = Command::new(reader_bin).arg(archive_path).output().await?;
    let meta: Value = if meta_out.status.success() {
        serde_json::from_slice(&meta_out.stdout).unwrap_or(Value::Null)
    } else {
        Value::Null
    };

    let parent_slot = meta["parent_slot"]
        .as_u64()
        .unwrap_or_else(|| slot.saturating_sub(1));
    let blockhash = meta["blockhash"].as_str().unwrap_or_default().to_string();
    let parent_blockhash = meta["parent_blockhash"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let meta_tx_count = meta["transactions"].as_u64().unwrap_or(0);

    let mut accounts = Vec::new();
    let mut transactions = Vec::new();

    // 2. Unpack records only when caller actually needs accounts or transactions
    if include_accounts || include_transactions {
        let rec_out = Command::new(reader_bin)
            .arg("records")
            .arg(archive_path)
            .output()
            .await?;
        if !rec_out.status.success() {
            anyhow::bail!(
                "holosol-geyser-read records failed ({}): {}",
                rec_out.status,
                String::from_utf8_lossy(&rec_out.stderr)
            );
        }
        let stdout = String::from_utf8_lossy(&rec_out.stdout);
        for line in stdout.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            match v.get("kind").and_then(|k| k.as_str()) {
                Some("account") if include_accounts => {
                    let pubkey = v["pubkey"].as_str().unwrap_or_default();
                    let owner = v["owner"].as_str().unwrap_or_default();
                    if let Some(pf) = pubkey_filter
                        && !pf.contains(pubkey)
                    {
                        continue;
                    }
                    if let Some(of) = owner_filter
                        && !of.contains(owner)
                    {
                        continue;
                    }
                    accounts.push(ReplayAccount {
                        pubkey: pubkey.to_string(),
                        owner: owner.to_string(),
                        lamports: v["lamports"].as_u64().unwrap_or(0),
                        executable: v["executable"].as_bool().unwrap_or(false),
                        rent_epoch: v["rent_epoch"].as_u64().unwrap_or(0),
                        write_version: v["write_version"].as_u64().unwrap_or(0),
                        slot: v["source_slot"].as_u64().unwrap_or(slot),
                        data_base64: v["data_base64"].as_str().unwrap_or_default().to_string(),
                    });
                }
                Some("transaction") if include_transactions => {
                    let wire_b64 = v["wire_base64"].as_str().unwrap_or_default();
                    let index = v["index"].as_u64().unwrap_or(transactions.len() as u64);
                    let mut sig = v["signature"].as_str().unwrap_or_default().to_string();
                    let mut account_keys = Vec::new();
                    let mut is_vote = false;
                    if let Ok(raw) = STANDARD.decode(wire_b64)
                        && let Ok(decoded) = DecodedSolanaTx::decode(&raw)
                    {
                        if sig.is_empty()
                            && let Some(first_sig) = decoded.signatures.first()
                        {
                            sig = bs58::encode(first_sig).into_string();
                        }
                        account_keys = decoded
                            .account_keys
                            .iter()
                            .map(|k| bs58::encode(k).into_string())
                            .collect();
                        is_vote = is_vote_tx(&decoded);
                    }
                    if sig.is_empty() {
                        continue;
                    }
                    let err = v.get("err").cloned().filter(|e| !e.is_null());
                    transactions.push(ReplayTransaction {
                        signature: sig,
                        slot,
                        index,
                        is_vote,
                        failed: err.is_some(),
                        err,
                        fee: v["fee"].as_u64().unwrap_or(5_000),
                        account_keys,
                        logs: Vec::new(),
                        wire_base64: if wire_b64.is_empty() {
                            None
                        } else {
                            Some(wire_b64.to_string())
                        },
                    });
                }
                _ => {}
            }
        }
    }

    debug!(
        slot = slot,
        accounts = accounts.len(),
        txs = transactions.len(),
        "replayed E8 .holo slot"
    );

    Ok(ReplaySlotBundle {
        slot,
        parent_slot,
        status: "finalized".into(),
        blockhash,
        parent_blockhash,
        block_time: meta["block_time"].as_i64(),
        block_height: meta["block_height"].as_u64(),
        executed_transaction_count: meta_tx_count.max(transactions.len() as u64),
        source: "e8_archive".into(),
        accounts,
        transactions,
    })
}

fn read_fjall_slot(
    store: &IndexStore,
    slot: u64,
    include_accounts: bool,
    include_transactions: bool,
    owner_filter: Option<&HashSet<String>>,
    pubkey_filter: Option<&HashSet<String>>,
) -> Option<ReplaySlotBundle> {
    let blk = store.get_block(slot).ok().flatten();
    let raw_accts = if include_accounts {
        store.accounts_for_slot(slot).unwrap_or_default()
    } else {
        Vec::new()
    };

    if blk.is_none() && raw_accts.is_empty() {
        return None;
    }

    let accounts: Vec<ReplayAccount> = raw_accts
        .into_iter()
        .filter(|a| pubkey_filter.is_none_or(|pf| pf.contains(&a.pubkey)))
        .filter(|a| owner_filter.is_none_or(|of| of.contains(&a.owner)))
        .map(|a| ReplayAccount {
            pubkey: a.pubkey,
            owner: a.owner,
            lamports: a.lamports,
            executable: a.executable,
            rent_epoch: a.rent_epoch,
            write_version: 0,
            slot: a.slot,
            data_base64: a.data_base64,
        })
        .collect();

    let mut transactions = Vec::new();
    let (parent_slot, blockhash, parent_blockhash, block_time, block_height, tx_count) =
        if let Some(b) = blk {
            let total_txs = b.transaction_signatures.len() as u64;
            if include_transactions {
                for sig in &b.transaction_signatures {
                    if let Ok(Some(tx)) = store.get_transaction(sig) {
                        transactions.push(stored_tx_to_replay(tx));
                    }
                }
            }
            (
                b.parent_slot,
                b.blockhash,
                b.previous_blockhash,
                b.block_time,
                b.block_height,
                total_txs,
            )
        } else {
            (
                slot.saturating_sub(1),
                String::new(),
                String::new(),
                None,
                None,
                0,
            )
        };

    Some(ReplaySlotBundle {
        slot,
        parent_slot,
        status: "finalized".into(),
        blockhash,
        parent_blockhash,
        block_time,
        block_height,
        executed_transaction_count: tx_count.max(transactions.len() as u64),
        source: "fjall".into(),
        accounts,
        transactions,
    })
}

fn stored_tx_to_replay(tx: StoredTransaction) -> ReplayTransaction {
    let mut is_vote = tx.account_keys.iter().any(|k| k == VOTE_PROGRAM_ID);
    if !is_vote
        && !tx.wire_base64.is_empty()
        && let Ok(raw) = STANDARD.decode(&tx.wire_base64)
        && let Ok(decoded) = DecodedSolanaTx::decode(&raw)
    {
        is_vote = is_vote_tx(&decoded);
    }
    let logs = tx
        .meta
        .as_ref()
        .and_then(|m| m.get("logMessages"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    ReplayTransaction {
        signature: tx.signature,
        slot: tx.slot,
        index: tx.tx_index as u64,
        is_vote,
        failed: tx.err.is_some(),
        err: tx.err,
        fee: tx.fee,
        account_keys: tx.account_keys,
        logs,
        wire_base64: if tx.wire_base64.is_empty() {
            None
        } else {
            Some(tx.wire_base64)
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ingest::{IngestBlockPayload, ingest_block_payload},
        store::StoredAccount,
        webhooks::WebhookHub,
    };

    #[tokio::test]
    async fn replay_reads_fjall_blocks_and_accounts_in_slot_order() {
        let dir = format!("/tmp/holo-idx-replay-{}", uuid::Uuid::new_v4().simple());
        let store = Arc::new(IndexStore::open(&dir).unwrap());
        let webhooks = WebhookHub::new();

        let pk1 = bs58::encode([11u8; 32]).into_string();
        let owner1 = bs58::encode([22u8; 32]).into_string();
        let sig1 = bs58::encode([33u8; 64]).into_string();

        ingest_block_payload(
            &store,
            &webhooks,
            IngestBlockPayload {
                slot: 1000,
                parent_slot: 999,
                blockhash: "BH1000".into(),
                previous_blockhash: "BH999".into(),
                block_time: Some(1_700_000_000),
                block_height: Some(900),
                accounts: vec![StoredAccount {
                    pubkey: pk1.clone(),
                    owner: owner1.clone(),
                    lamports: 42_000,
                    executable: false,
                    rent_epoch: 0,
                    slot: 1000,
                    data_base64: STANDARD.encode([1u8, 2, 3, 4]),
                }],
                transactions: vec![StoredTransaction {
                    signature: sig1.clone(),
                    slot: 1000,
                    tx_index: 0,
                    block_time: Some(1_700_000_000),
                    err: None,
                    fee: 5_000,
                    wire_base64: String::new(),
                    account_keys: vec![pk1.clone()],
                    meta: None,
                }],
            },
        )
        .unwrap();

        let stats = Arc::new(RwLock::new(ArchiveStats {
            fjall_highest_slot: 1000,
            ..Default::default()
        }));

        let resp = build_replay_response(
            store,
            None,
            PathBuf::from("/nonexistent"),
            stats,
            ReplayQuery {
                from_slot: 999,
                to_slot: Some(1002),
                max_slots: Some(10),
                include_accounts: Some(true),
                include_transactions: Some(true),
                owner: None,
                pubkey: None,
            },
        )
        .await;

        assert_eq!(resp.slots.len(), 1);
        assert_eq!(resp.slots[0].slot, 1000);
        assert_eq!(resp.slots[0].source, "fjall");
        assert_eq!(resp.slots[0].accounts.len(), 1);
        assert_eq!(resp.slots[0].accounts[0].pubkey, pk1);
        assert_eq!(resp.slots[0].transactions.len(), 1);
        assert_eq!(resp.slots[0].transactions[0].signature, sig1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_e8_archive_dir_counts_archive_holo_files() {
        let dir = format!("/tmp/holo-e8-scan-{}", uuid::Uuid::new_v4().simple());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(format!("{dir}/archive-500.holo"), b"{}").unwrap();
        std::fs::write(format!("{dir}/archive-502.holo"), b"{}").unwrap();
        std::fs::write(format!("{dir}/rooted-502.holo"), b"{}").unwrap();
        let (cnt, first, last) = scan_e8_archive_dir(Some(Path::new(&dir)));
        assert_eq!(cnt, 2);
        assert_eq!(first, Some(500));
        assert_eq!(last, Some(502));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
