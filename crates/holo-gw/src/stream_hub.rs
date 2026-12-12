//! Two-Tier `from_slot` Historical Replay Engine + Multi-Region First-Seen Deduplication Hub.
//!
//! - Tier 1 (Hot RAM Ring): 4,096-slot bounded in-RAM ring (`< 1 ms` replay) fed continuously by:
//!   (a) Local Agave leaf WS (`slotsUpdatesSubscribe`, `slotSubscribe`, `programSubscribe` for
//!       SPL Token / Token-2022) + local leaf `getBlock` pump on confirmed slots, AND
//!   (b) Peer regional streams (`HOLO_PEER_URLS` via `POST /internal/stream/push`, authenticated
//!       with existing `HOLO_ADMIN_SECRET`) with first-seen deduplication by `(slot, kind, key)`
//!       and zero-disconnect failover if local leaf lags `> 2` slots.
//! - Tier 2 (Cold Archive Backfill): Queries local `holo-indexer` `GET /internal/replay`
//!   (`fjall` LSM + `/mnt/archive/e8/archive-<slot>.holo` via `holosol-geyser-read`) and falls
//!   back to peers' `GET /internal/stream/replay` whenever `from_slot` predates the RAM ring.
//! - Atomic Handoff: Subscribers subscribe to the broadcast channel *while holding the ring lock*
//!   to capture an exact `watermark_seq`, ensuring zero missed slots and zero duplicate events
//!   across the replay -> live transition.

use crate::state::AppState;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use holo_common::solana_tx::DecodedSolanaTx;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet, VecDeque},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::Message as TungMsg;
use tracing::{debug, info, warn};

pub const RAM_RING_CAPACITY_SLOTS: usize = 4_096;
pub const MAX_EVENTS_PER_SLOT: usize = 2_048;
pub const MAX_DEDUPE_KEYS: usize = 500_000;
pub const LIVE_BROADCAST_CAPACITY: usize = 8_192;

pub const SPL_TOKEN_PROGRAM_ID: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const SPL_TOKEN_2022_PROGRAM_ID: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
pub const VOTE_PROGRAM_ID: &str = "Vote111111111111111111111111111111111111111";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamCommitment {
    Processed = 0,
    Confirmed = 1,
    Finalized = 2,
}

impl StreamCommitment {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Processed => "processed",
            Self::Confirmed => "confirmed",
            Self::Finalized => "finalized",
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "processed" => Self::Processed,
            "finalized" | "rooted" => Self::Finalized,
            _ => Self::Confirmed,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StreamEventPayload {
    Slot {
        slot: u64,
        parent: Option<u64>,
        status: String,
        commitment: StreamCommitment,
        dead_error: Option<String>,
    },
    Account {
        slot: u64,
        pubkey: String,
        owner: String,
        lamports: u64,
        executable: bool,
        rent_epoch: u64,
        write_version: u64,
        data_base64: String,
        txn_signature: Option<String>,
        commitment: StreamCommitment,
    },
    Transaction {
        slot: u64,
        signature: String,
        is_vote: bool,
        failed: bool,
        err: Option<Value>,
        fee: u64,
        index: u64,
        account_keys: Vec<String>,
        logs: Vec<String>,
        wire_base64: Option<String>,
        commitment: StreamCommitment,
    },
    BlockMeta {
        slot: u64,
        parent_slot: u64,
        blockhash: String,
        parent_blockhash: String,
        block_time: Option<i64>,
        block_height: Option<u64>,
        executed_transaction_count: u64,
        entries_count: u64,
        commitment: StreamCommitment,
    },
    Entry {
        slot: u64,
        index: u64,
        num_hashes: u64,
        hash: String,
        executed_transaction_count: u64,
        starting_transaction_index: u64,
        commitment: StreamCommitment,
    },
}

impl StreamEventPayload {
    pub fn dedupe_key(&self) -> (u64, u8, String) {
        match self {
            Self::Slot { slot, status, .. } => (*slot, 1, status.clone()),
            Self::Account {
                slot,
                pubkey,
                write_version,
                ..
            } => (*slot, 2, format!("{pubkey}:{write_version}")),
            Self::Transaction {
                slot, signature, ..
            } => (*slot, 3, signature.clone()),
            Self::BlockMeta { slot, .. } => (*slot, 4, "meta".into()),
            Self::Entry { slot, index, .. } => (*slot, 5, index.to_string()),
        }
    }

    #[allow(dead_code)]
    pub fn commitment(&self) -> StreamCommitment {
        match self {
            Self::Slot { commitment, .. }
            | Self::Account { commitment, .. }
            | Self::Transaction { commitment, .. }
            | Self::BlockMeta { commitment, .. }
            | Self::Entry { commitment, .. } => *commitment,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEvent {
    #[serde(default)]
    pub seq: u64,
    pub slot: u64,
    pub source_node: String,
    pub timestamp_ms: u64,
    pub payload: StreamEventPayload,
}

impl StreamEvent {
    pub fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    pub fn new(slot: u64, source_node: impl Into<String>, payload: StreamEventPayload) -> Self {
        Self {
            seq: 0,
            slot,
            source_node: source_node.into(),
            timestamp_ms: Self::now_ms(),
            payload,
        }
    }
}

// ---------------------------------------------------------------------------
// Shared Yellowstone + HTTP/SSE Filter Model
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum MemcmpRule {
    Bytes { offset: usize, needle: Vec<u8> },
}

#[derive(Debug, Clone)]
pub enum LamportsCmp {
    Eq(u64),
    Ne(u64),
    Lt(u64),
    Gt(u64),
}

#[derive(Debug, Clone)]
pub enum AccountSubFilter {
    Memcmp(MemcmpRule),
    Datasize(u64),
    TokenAccountState(bool),
    Lamports(LamportsCmp),
}

#[derive(Debug, Clone, Default)]
pub struct AccountFilterSpec {
    pub accounts: HashSet<String>,
    pub owners: HashSet<String>,
    pub filters: Vec<AccountSubFilter>,
    pub nonempty_txn_signature: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct TransactionFilterSpec {
    pub vote: Option<bool>,
    pub failed: Option<bool>,
    pub signature: Option<String>,
    pub account_include: HashSet<String>,
    pub account_exclude: HashSet<String>,
    pub account_required: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SlotFilterSpec {
    pub filter_by_commitment: bool,
    pub interslot_updates: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct DataSliceSpec {
    pub offset: usize,
    pub length: usize,
}

#[derive(Debug, Clone)]
pub struct CompiledSubscriptionFilter {
    pub commitment: StreamCommitment,
    pub accounts: BTreeMap<String, AccountFilterSpec>,
    pub slots: BTreeMap<String, SlotFilterSpec>,
    pub transactions: BTreeMap<String, TransactionFilterSpec>,
    pub transactions_status: BTreeMap<String, TransactionFilterSpec>,
    pub blocks_meta: BTreeSet<String>,
    pub entries: BTreeSet<String>,
    pub accounts_data_slice: Vec<DataSliceSpec>,
}

impl Default for CompiledSubscriptionFilter {
    fn default() -> Self {
        Self {
            commitment: StreamCommitment::Confirmed,
            accounts: BTreeMap::new(),
            slots: BTreeMap::new(),
            transactions: BTreeMap::new(),
            transactions_status: BTreeMap::new(),
            blocks_meta: BTreeSet::new(),
            entries: BTreeSet::new(),
            accounts_data_slice: Vec::new(),
        }
    }
}

impl CompiledSubscriptionFilter {
    pub fn wants_accounts(&self) -> bool {
        !self.accounts.is_empty()
    }

    pub fn wants_transactions(&self) -> bool {
        !self.transactions.is_empty() || !self.transactions_status.is_empty()
    }

    pub fn is_empty(&self) -> bool {
        self.accounts.is_empty()
            && self.slots.is_empty()
            && self.transactions.is_empty()
            && self.transactions_status.is_empty()
            && self.blocks_meta.is_empty()
            && self.entries.is_empty()
    }

    pub fn collect_account_owners(&self) -> Vec<String> {
        let mut out = BTreeSet::new();
        for f in self.accounts.values() {
            if f.owners.is_empty() {
                return Vec::new(); // at least one filter accepts any owner
            }
            for o in &f.owners {
                out.insert(o.clone());
            }
        }
        out.into_iter().collect()
    }

    pub fn collect_account_pubkeys(&self) -> Vec<String> {
        let mut out = BTreeSet::new();
        for f in self.accounts.values() {
            if f.accounts.is_empty() {
                return Vec::new(); // at least one filter accepts any pubkey
            }
            for a in &f.accounts {
                out.insert(a.clone());
            }
        }
        out.into_iter().collect()
    }

    /// Evaluates whether `event` matches this subscription and returns the list of matching
    /// filter labels (non-empty = matched).
    pub fn matching_filters(&self, event: &StreamEvent) -> Vec<String> {
        let mut matched = Vec::new();
        match &event.payload {
            StreamEventPayload::Slot {
                status, commitment, ..
            } => {
                if self.slots.is_empty() {
                    return matched;
                }
                let is_interslot = matches!(
                    status.as_str(),
                    "first_shred_received" | "completed" | "created_bank" | "dead"
                );
                for (name, sf) in &self.slots {
                    if is_interslot && !sf.interslot_updates {
                        continue;
                    }
                    if sf.filter_by_commitment && *commitment != self.commitment {
                        continue;
                    }
                    matched.push(name.clone());
                }
            }
            StreamEventPayload::Account {
                pubkey,
                owner,
                lamports,
                data_base64,
                txn_signature,
                commitment,
                ..
            } => {
                if self.accounts.is_empty() || *commitment < self.commitment {
                    return matched;
                }
                let raw_data = STANDARD.decode(data_base64).unwrap_or_default();
                for (name, af) in &self.accounts {
                    if matches_account_filter(
                        af,
                        pubkey,
                        owner,
                        *lamports,
                        &raw_data,
                        txn_signature.as_deref(),
                    ) {
                        matched.push(name.clone());
                    }
                }
            }
            StreamEventPayload::Transaction {
                signature,
                is_vote,
                failed,
                account_keys,
                commitment,
                ..
            } => {
                if *commitment < self.commitment {
                    return matched;
                }
                for (name, tf) in &self.transactions {
                    if matches_tx_filter(tf, signature, *is_vote, *failed, account_keys) {
                        matched.push(name.clone());
                    }
                }
                for (name, tf) in &self.transactions_status {
                    if matches_tx_filter(tf, signature, *is_vote, *failed, account_keys)
                        && !matched.contains(name)
                    {
                        matched.push(name.clone());
                    }
                }
            }
            StreamEventPayload::BlockMeta { commitment, .. } => {
                if !self.blocks_meta.is_empty() && *commitment >= self.commitment {
                    matched.extend(self.blocks_meta.iter().cloned());
                }
            }
            StreamEventPayload::Entry { commitment, .. } => {
                if !self.entries.is_empty() && *commitment >= self.commitment {
                    matched.extend(self.entries.iter().cloned());
                }
            }
        }
        matched
    }

    pub fn apply_data_slices(&self, raw: &[u8]) -> Vec<u8> {
        if self.accounts_data_slice.is_empty() {
            return raw.to_vec();
        }
        let mut out = Vec::new();
        for s in &self.accounts_data_slice {
            let start = s.offset.min(raw.len());
            let end = start.saturating_add(s.length).min(raw.len());
            out.extend_from_slice(&raw[start..end]);
        }
        out
    }
}

fn matches_account_filter(
    af: &AccountFilterSpec,
    pubkey: &str,
    owner: &str,
    lamports: u64,
    raw_data: &[u8],
    txn_signature: Option<&str>,
) -> bool {
    if !af.accounts.is_empty() && !af.accounts.contains(pubkey) {
        return false;
    }
    if !af.owners.is_empty() && !af.owners.contains(owner) {
        return false;
    }
    if af.nonempty_txn_signature == Some(true)
        && txn_signature.map(|s| s.is_empty()).unwrap_or(true)
    {
        return false;
    }
    for sub in &af.filters {
        match sub {
            AccountSubFilter::Datasize(sz) => {
                if raw_data.len() as u64 != *sz {
                    return false;
                }
            }
            AccountSubFilter::Memcmp(MemcmpRule::Bytes { offset, needle }) => {
                let end = offset.saturating_add(needle.len());
                if end > raw_data.len() || &raw_data[*offset..end] != needle.as_slice() {
                    return false;
                }
            }
            AccountSubFilter::TokenAccountState(required) => {
                if *required {
                    let is_spl = owner == SPL_TOKEN_PROGRAM_ID || owner == SPL_TOKEN_2022_PROGRAM_ID;
                    if !is_spl || raw_data.len() < 165 || raw_data[108] == 0 {
                        return false;
                    }
                }
            }
            AccountSubFilter::Lamports(cmp) => {
                let ok = match cmp {
                    LamportsCmp::Eq(v) => lamports == *v,
                    LamportsCmp::Ne(v) => lamports != *v,
                    LamportsCmp::Lt(v) => lamports < *v,
                    LamportsCmp::Gt(v) => lamports > *v,
                };
                if !ok {
                    return false;
                }
            }
        }
    }
    true
}

fn matches_tx_filter(
    tf: &TransactionFilterSpec,
    signature: &str,
    is_vote: bool,
    failed: bool,
    account_keys: &[String],
) -> bool {
    if let Some(want_vote) = tf.vote
        && is_vote != want_vote
    {
        return false;
    }
    if let Some(want_failed) = tf.failed
        && failed != want_failed
    {
        return false;
    }
    if let Some(ref want_sig) = tf.signature
        && !want_sig.is_empty()
        && signature != want_sig
    {
        return false;
    }
    if !tf.account_include.is_empty()
        && !account_keys.iter().any(|k| tf.account_include.contains(k))
    {
        return false;
    }
    if !tf.account_exclude.is_empty()
        && account_keys.iter().any(|k| tf.account_exclude.contains(k))
    {
        return false;
    }
    for req in &tf.account_required {
        if !account_keys.iter().any(|k| k == req) {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// Ring State + StreamHub
// ---------------------------------------------------------------------------

struct RingState {
    max_slots: usize,
    next_seq: u64,
    slots: BTreeMap<u64, Vec<StreamEvent>>,
    seen_keys: HashSet<(u64, u8, String)>,
    seen_order: VecDeque<(u64, u8, String)>,
}

impl RingState {
    fn new(max_slots: usize) -> Self {
        Self {
            max_slots: max_slots.max(1),
            next_seq: 0,
            slots: BTreeMap::new(),
            seen_keys: HashSet::new(),
            seen_order: VecDeque::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveCoverage {
    pub e8_archive_slots: u64,
    pub e8_archive_first_slot: Option<u64>,
    pub e8_archive_last_slot: Option<u64>,
    pub fjall_lowest_block_slot: Option<u64>,
    pub peer_regions: Vec<String>,
}

pub struct ReplaySnapshot {
    pub watermark_seq: u64,
    pub ram_first_slot: Option<u64>,
    pub ram_head_slot: u64,
    pub ram_events: Vec<StreamEvent>,
    pub live_rx: broadcast::Receiver<StreamEvent>,
}

pub struct ActiveStreamGuard {
    counter: Arc<AtomicU64>,
}

impl Drop for ActiveStreamGuard {
    fn drop(&mut self) {
        let _ = self
            .counter
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                Some(v.saturating_sub(1))
            });
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexerReplayAccount {
    pubkey: String,
    owner: String,
    lamports: u64,
    executable: bool,
    rent_epoch: u64,
    #[serde(default)]
    write_version: u64,
    slot: u64,
    data_base64: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexerReplayTx {
    signature: String,
    slot: u64,
    index: u64,
    is_vote: bool,
    failed: bool,
    err: Option<Value>,
    fee: u64,
    account_keys: Vec<String>,
    #[serde(default)]
    logs: Vec<String>,
    wire_base64: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexerReplaySlot {
    slot: u64,
    parent_slot: u64,
    status: String,
    blockhash: String,
    parent_blockhash: String,
    block_time: Option<i64>,
    block_height: Option<u64>,
    executed_transaction_count: u64,
    #[allow(dead_code)]
    source: String,
    #[serde(default)]
    accounts: Vec<IndexerReplayAccount>,
    #[serde(default)]
    transactions: Vec<IndexerReplayTx>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexerReplayResp {
    #[allow(dead_code)]
    from_slot: u64,
    #[allow(dead_code)]
    to_slot: u64,
    next_from_slot: Option<u64>,
    #[serde(default)]
    slots: Vec<IndexerReplaySlot>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexerArchiveStatsResp {
    #[serde(default)]
    e8_archive_slots: u64,
    e8_archive_first_slot: Option<u64>,
    e8_archive_last_slot: Option<u64>,
    fjall_lowest_block_slot: Option<u64>,
}

pub struct StreamHub {
    pub node_id: String,
    pub node_region: String,
    ring: Mutex<RingState>,
    live_tx: broadcast::Sender<StreamEvent>,
    peer_outbox_tx: mpsc::Sender<StreamEvent>,
    peer_outbox_rx: Mutex<Option<mpsc::Receiver<StreamEvent>>>,
    pub head_slot: AtomicU64,
    pub local_leaf_slot: AtomicU64,
    pub local_processed_slot: AtomicU64,
    pub peer_head_slot: AtomicU64,
    pub active_grpc_streams: Arc<AtomicU64>,
    pub active_sse_streams: Arc<AtomicU64>,
    pub active_ws_connections: Arc<AtomicU64>,
    pub first_seen_deduped_count: AtomicU64,
    pub replayed_events_total: AtomicU64,
    pub archive_coverage: RwLock<ArchiveCoverage>,
}

impl StreamHub {
    pub fn new(node_id: String, node_region: String, max_slots: usize) -> Arc<Self> {
        let (live_tx, _) = broadcast::channel(LIVE_BROADCAST_CAPACITY);
        let (peer_outbox_tx, peer_outbox_rx) = mpsc::channel(4_096);
        Arc::new(Self {
            node_id,
            node_region: node_region.clone(),
            ring: Mutex::new(RingState::new(max_slots)),
            live_tx,
            peer_outbox_tx,
            peer_outbox_rx: Mutex::new(Some(peer_outbox_rx)),
            head_slot: AtomicU64::new(0),
            local_leaf_slot: AtomicU64::new(0),
            local_processed_slot: AtomicU64::new(0),
            peer_head_slot: AtomicU64::new(0),
            active_grpc_streams: Arc::new(AtomicU64::new(0)),
            active_sse_streams: Arc::new(AtomicU64::new(0)),
            active_ws_connections: Arc::new(AtomicU64::new(0)),
            first_seen_deduped_count: AtomicU64::new(0),
            replayed_events_total: AtomicU64::new(0),
            archive_coverage: RwLock::new(ArchiveCoverage {
                peer_regions: vec![node_region],
                ..Default::default()
            }),
        })
    }

    pub fn track_grpc_stream(&self) -> ActiveStreamGuard {
        self.active_grpc_streams.fetch_add(1, Ordering::Relaxed);
        ActiveStreamGuard {
            counter: self.active_grpc_streams.clone(),
        }
    }

    pub fn track_sse_stream(&self) -> ActiveStreamGuard {
        self.active_sse_streams.fetch_add(1, Ordering::Relaxed);
        ActiveStreamGuard {
            counter: self.active_sse_streams.clone(),
        }
    }

    pub fn track_ws_connection(&self) -> ActiveStreamGuard {
        self.active_ws_connections.fetch_add(1, Ordering::Relaxed);
        ActiveStreamGuard {
            counter: self.active_ws_connections.clone(),
        }
    }

    /// Ingests an event (from local leaf OR peer relay) with atomic first-seen deduplication
    /// on `(slot, kind, key)`. Returns `true` if novel (stored & broadcast), `false` if deduped.
    pub fn ingest_event(&self, mut event: StreamEvent, from_peer: bool) -> bool {
        let key = event.payload.dedupe_key();
        let is_local_origin = !from_peer && event.source_node == self.node_id;

        if from_peer {
            self.peer_head_slot.fetch_max(event.slot, Ordering::Relaxed);
        } else {
            self.local_leaf_slot
                .fetch_max(event.slot, Ordering::Relaxed);
            if matches!(
                &event.payload,
                StreamEventPayload::Slot { status, .. }
                    if matches!(status.as_str(), "processed" | "confirmed" | "finalized")
            ) {
                self.local_processed_slot
                    .fetch_max(event.slot, Ordering::Relaxed);
            }
        }

        let seq_assigned = {
            let mut ring = self.ring.lock().expect("stream ring lock");
            if ring.seen_keys.contains(&key) {
                self.first_seen_deduped_count
                    .fetch_add(1, Ordering::Relaxed);
                return false;
            }
            ring.seen_keys.insert(key.clone());
            ring.seen_order.push_back(key);
            while ring.seen_order.len() > MAX_DEDUPE_KEYS {
                if let Some(old) = ring.seen_order.pop_front() {
                    ring.seen_keys.remove(&old);
                }
            }

            ring.next_seq = ring.next_seq.saturating_add(1);
            event.seq = ring.next_seq;
            self.head_slot.fetch_max(event.slot, Ordering::Relaxed);

            let slot_vec = ring.slots.entry(event.slot).or_default();
            if slot_vec.len() < MAX_EVENTS_PER_SLOT {
                slot_vec.push(event.clone());
            } else if matches!(
                event.payload,
                StreamEventPayload::Slot { .. }
                    | StreamEventPayload::BlockMeta { .. }
                    | StreamEventPayload::Entry { .. }
            ) {
                slot_vec.push(event.clone());
            }

            while ring.slots.len() > ring.max_slots {
                ring.slots.pop_first();
            }

            let _ = self.live_tx.send(event.clone());
            event.seq
        };

        let _ = seq_assigned;

        // Forward locally-originated non-vote events to peer regions (zero loop!)
        if is_local_origin {
            let should_relay = match &event.payload {
                StreamEventPayload::Transaction { is_vote, .. } => !*is_vote,
                _ => true,
            };
            if should_relay {
                let _ = self.peer_outbox_tx.try_send(event);
            }
        }
        true
    }

    pub fn ingest_peer_batch(&self, events: Vec<StreamEvent>) -> (usize, usize) {
        let mut accepted = 0usize;
        let mut deduped = 0usize;
        for ev in events {
            if self.ingest_event(ev, true) {
                accepted += 1;
            } else {
                deduped += 1;
            }
        }
        (accepted, deduped)
    }

    /// Atomically subscribes to the live broadcast stream AND snapshots the hot RAM ring
    /// at a consistent `watermark_seq` so replay -> live handoff has zero gaps & zero duplicates.
    pub fn open_subscription_snapshot(&self, from_slot: Option<u64>) -> ReplaySnapshot {
        let ring = self.ring.lock().expect("stream ring lock");
        let live_rx = self.live_tx.subscribe();
        let watermark_seq = ring.next_seq;
        let ram_first_slot = ring.slots.keys().next().copied();
        let ram_head_slot = ring
            .slots
            .keys()
            .next_back()
            .copied()
            .unwrap_or_else(|| self.head_slot.load(Ordering::Relaxed));

        let mut ram_events = Vec::new();
        if let Some(start) = from_slot {
            for (_slot, evs) in ring.slots.range(start..) {
                ram_events.extend(evs.iter().cloned());
            }
            ram_events.sort_by_key(|e| (e.slot, e.seq));
        }

        ReplaySnapshot {
            watermark_seq,
            ram_first_slot,
            ram_head_slot,
            ram_events,
            live_rx,
        }
    }

    /// Catches up any missed events after `after_seq` from the RAM ring if broadcast lagged.
    pub fn catchup_after_seq(&self, after_seq: u64) -> Vec<StreamEvent> {
        let ring = self.ring.lock().expect("stream ring lock");
        let mut out = Vec::new();
        for evs in ring.slots.values() {
            for ev in evs {
                if ev.seq > after_seq {
                    out.push(ev.clone());
                }
            }
        }
        out.sort_by_key(|e| e.seq);
        out
    }

    /// Returns events in `from_slot..=to_slot` currently held in the hot RAM ring.
    pub fn ram_range_events(&self, from_slot: u64, to_slot: u64) -> Vec<StreamEvent> {
        let ring = self.ring.lock().expect("stream ring lock");
        let mut out = Vec::new();
        if to_slot < from_slot {
            return out;
        }
        for (_slot, evs) in ring.slots.range(from_slot..=to_slot) {
            out.extend(evs.iter().cloned());
        }
        out.sort_by_key(|e| (e.slot, e.seq));
        out
    }

    pub fn ram_ring_stats(&self) -> (usize, usize, Option<u64>, u64) {
        let ring = self.ring.lock().expect("stream ring lock");
        let cap = ring.max_slots;
        let len = ring.slots.len();
        let first = ring.slots.keys().next().copied();
        let head = self
            .head_slot
            .load(Ordering::Relaxed)
            .max(ring.slots.keys().next_back().copied().unwrap_or(0));
        (cap, len, first, head)
    }

    pub fn first_available_replay_slot(&self) -> Option<u64> {
        let (_, _, ram_first, _) = self.ram_ring_stats();
        let cov = self.archive_coverage.read().ok().map(|g| g.clone());
        let candidates = [
            ram_first,
            cov.as_ref().and_then(|c| c.e8_archive_first_slot),
            cov.as_ref().and_then(|c| c.fjall_lowest_block_slot),
        ];
        candidates.into_iter().flatten().min()
    }

    pub fn is_peer_failover_active(&self) -> bool {
        let local = self.local_leaf_slot.load(Ordering::Relaxed);
        let peer = self.peer_head_slot.load(Ordering::Relaxed);
        peer > local.saturating_add(2)
    }

    pub fn record_replayed(&self, count: u64) {
        if count > 0 {
            self.replayed_events_total
                .fetch_add(count, Ordering::Relaxed);
        }
    }

    pub fn build_stream_info_json(&self, state: &AppState) -> Value {
        let (cap, buffered, ram_first, head) = self.ram_ring_stats();
        let cov = self
            .archive_coverage
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let first_avail = self.first_available_replay_slot().or(ram_first).unwrap_or(0);
        let base = state.cfg.public_url.trim_end_matches('/');
        let ws_base = base
            .replace("https://", "wss://")
            .replace("http://", "ws://");

        json!({
            "grpcEndpoint": state.cfg.grpc_public_url.trim_end_matches('/'),
            "wsEndpoint": format!("{ws_base}/ws"),
            "streamEndpoint": format!("{base}/x402/stream"),
            "ramRingCapacitySlots": cap,
            "ramRingBufferedSlots": buffered,
            "firstAvailableReplaySlot": first_avail,
            "headSlot": head,
            "e8ArchiveSlots": cov.e8_archive_slots,
            "e8ArchiveFirstSlot": cov.e8_archive_first_slot,
            "e8ArchiveLastSlot": cov.e8_archive_last_slot,
            "peerRegions": cov.peer_regions,
            "activeGrpcStreams": self.active_grpc_streams.load(Ordering::Relaxed),
            "activeSseStreams": self.active_sse_streams.load(Ordering::Relaxed),
            "activeWsConnections": self.active_ws_connections.load(Ordering::Relaxed),
            "firstSeenDedupedCount": self.first_seen_deduped_count.load(Ordering::Relaxed),
            "replayedEventsTotal": self.replayed_events_total.load(Ordering::Relaxed),
            "peerFailoverActive": self.is_peer_failover_active(),
            "nodeRegion": self.node_region,
            "nodeId": self.node_id,
        })
    }

    /// Tier-2 historical backfill from local `holo-indexer` (`GET /internal/replay`)
    /// and (when local E8 archive is absent or incomplete) peer gateways (`GET /internal/stream/replay`).
    pub async fn fetch_tier2_backfill(
        &self,
        state: &AppState,
        from_slot: u64,
        to_slot: u64,
        filter: &CompiledSubscriptionFilter,
    ) -> Vec<StreamEvent> {
        if to_slot < from_slot {
            return Vec::new();
        }
        let max_backfill_span: u64 = 512;
        let clamped_to = to_slot.min(from_slot.saturating_add(max_backfill_span - 1));
        let include_accounts = filter.wants_accounts();
        let include_transactions = filter.wants_transactions();
        let owners = filter.collect_account_owners();
        let pubkeys = filter.collect_account_pubkeys();

        // 1. Try local holo-indexer first
        let mut by_slot: BTreeMap<u64, Vec<StreamEvent>> = BTreeMap::new();
        let local_events = query_indexer_replay(
            &state.http,
            state.cfg.archive_endpoint(),
            None,
            from_slot,
            clamped_to,
            include_accounts,
            include_transactions,
            &owners,
            &pubkeys,
            &self.node_id,
        )
        .await;
        for ev in local_events {
            by_slot.entry(ev.slot).or_default().push(ev);
        }

        // 2. If any slots in [from_slot..=clamped_to] are missing locally, ask peers (e.g., eu-1 E8 archive!)
        let expected_slots = clamped_to.saturating_sub(from_slot).saturating_add(1) as usize;
        if by_slot.len() < expected_slots {
            for peer in &state.cfg.peer_urls {
                let peer_base = peer.trim().trim_end_matches('/');
                if peer_base.is_empty() {
                    continue;
                }
                let peer_events = query_peer_stream_replay(
                    &state.http,
                    peer_base,
                    &state.cfg.admin_secret,
                    from_slot,
                    clamped_to,
                    include_accounts,
                    include_transactions,
                    &owners,
                    &pubkeys,
                )
                .await;
                for ev in peer_events {
                    by_slot.entry(ev.slot).or_insert_with(Vec::new);
                    let list = by_slot.get_mut(&ev.slot).unwrap();
                    let dk = ev.payload.dedupe_key();
                    if !list.iter().any(|x| x.payload.dedupe_key() == dk) {
                        list.push(ev);
                    }
                }
                if by_slot.len() >= expected_slots {
                    break;
                }
            }
        }

        let mut out = Vec::new();
        for (_slot, evs) in by_slot {
            out.extend(evs);
        }
        out
    }

    /// Spawns all background streaming ingestion & multi-region relay loops for `AppState`.
    pub fn spawn_background_loops(self: Arc<Self>, state: Arc<AppState>) {
        self.clone().spawn_leaf_ws_pump(state.clone());
        self.clone().spawn_peer_relay_loop(state.clone());
        self.spawn_telemetry_sync_loop(state);
    }

    fn spawn_leaf_ws_pump(self: Arc<Self>, state: Arc<AppState>) {
        let (block_tx, mut block_rx) = mpsc::channel::<u64>(64);

        // Worker task: fetches confirmed blocks from local Agave leaf HTTP RPC (`getBlock`)
        // to emit rich `BlockMeta`, `Entry`, and decoded `Transaction` events with full account_keys.
        let hub_blk = self.clone();
        let state_blk = state.clone();
        tokio::spawn(async move {
            let mut fetched_slots: VecDeque<u64> = VecDeque::new();
            let mut fetched_set: HashSet<u64> = HashSet::new();
            while let Some(slot) = block_rx.recv().await {
                if fetched_set.contains(&slot) {
                    continue;
                }
                fetched_set.insert(slot);
                fetched_slots.push_back(slot);
                while fetched_slots.len() > 2_048 {
                    if let Some(old) = fetched_slots.pop_front() {
                        fetched_set.remove(&old);
                    }
                }
                let hub_i = hub_blk.clone();
                let st_i = state_blk.clone();
                tokio::spawn(async move {
                    fetch_and_ingest_leaf_block(&hub_i, &st_i, slot).await;
                });
            }
        });

        // Main WS pump connecting to local Agave leaf `ws://127.0.0.1:8900`
        let block_tx_ws = block_tx.clone();
        let hub_ws = self.clone();
        let state_ws = state.clone();
        tokio::spawn(async move {
            loop {
                let ws_url = state_ws.pick_leaf_ws(None);
                debug!(url = %ws_url, "stream_hub connecting to local Agave leaf WS");
                match tokio_tungstenite::connect_async(&ws_url).await {
                    Ok((mut ws, _)) => {
                        info!(url = %ws_url, node = %hub_ws.node_id, "stream_hub connected to local Agave leaf WS");
                        let subs = [
                            json!({"jsonrpc":"2.0","id":1,"method":"slotsUpdatesSubscribe"}),
                            json!({"jsonrpc":"2.0","id":2,"method":"slotSubscribe"}),
                            json!({"jsonrpc":"2.0","id":3,"method":"programSubscribe","params":[SPL_TOKEN_PROGRAM_ID, {"encoding":"base64","commitment":"confirmed"}]}),
                            json!({"jsonrpc":"2.0","id":4,"method":"programSubscribe","params":[SPL_TOKEN_2022_PROGRAM_ID, {"encoding":"base64","commitment":"confirmed"}]}),
                        ];
                        let mut sub_ok = true;
                        for s in subs {
                            if ws.send(TungMsg::Text(s.to_string().into())).await.is_err() {
                                sub_ok = false;
                                break;
                            }
                        }
                        if !sub_ok {
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            continue;
                        }

                        while let Some(msg_res) = ws.next().await {
                            let Ok(msg) = msg_res else {
                                break;
                            };
                            if let TungMsg::Text(txt) = msg
                                && let Ok(v) = serde_json::from_str::<Value>(&txt)
                            {
                                handle_leaf_ws_notification(&hub_ws, &block_tx_ws, &v);
                            }
                        }
                        warn!(url = %ws_url, "stream_hub local leaf WS disconnected; reconnecting in 2s");
                    }
                    Err(e) => {
                        warn!(url = %ws_url, error = %e, "stream_hub leaf WS connect failed; retrying in 3s");
                    }
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        });

        // Startup warm-seed + backup slot poller: seeds last 8 confirmed slots immediately on boot
        // and keeps head_slot & recent blocks flowing even if local WS momentarily stalls.
        let hub_poll = self;
        tokio::spawn(async move {
            let mut last_polled_slot = 0u64;
            let mut warmed = false;
            loop {
                let leaf_http = state.pick_leaf_http(None);
                let body = json!({"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"confirmed"}]});
                if let Ok(resp) = state
                    .http
                    .post(&leaf_http)
                    .timeout(Duration::from_secs(2))
                    .json(&body)
                    .send()
                    .await
                    && let Ok(v) = resp.json::<Value>().await
                    && let Some(slot) = v.get("result").and_then(|s| s.as_u64())
                {
                    if !warmed && slot > 8 {
                        warmed = true;
                        for s in slot.saturating_sub(7)..=slot {
                            hub_poll.ingest_event(
                                StreamEvent::new(
                                    s,
                                    hub_poll.node_id.clone(),
                                    StreamEventPayload::Slot {
                                        slot: s,
                                        parent: Some(s.saturating_sub(1)),
                                        status: "confirmed".into(),
                                        commitment: StreamCommitment::Confirmed,
                                        dead_error: None,
                                    },
                                ),
                                false,
                            );
                            let _ = block_tx.try_send(s);
                        }
                        last_polled_slot = slot;
                    } else if slot > last_polled_slot {
                        last_polled_slot = slot;
                        hub_poll.ingest_event(
                            StreamEvent::new(
                                slot,
                                hub_poll.node_id.clone(),
                                StreamEventPayload::Slot {
                                    slot,
                                    parent: Some(slot.saturating_sub(1)),
                                    status: "confirmed".into(),
                                    commitment: StreamCommitment::Confirmed,
                                    dead_error: None,
                                },
                            ),
                            false,
                        );
                        let _ = block_tx.try_send(slot);
                    }
                }
                tokio::time::sleep(Duration::from_millis(800)).await;
            }
        });
    }

    fn spawn_peer_relay_loop(self: Arc<Self>, state: Arc<AppState>) {
        let peers: Vec<String> = state
            .cfg
            .peer_urls
            .iter()
            .map(|u| u.trim().trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty())
            .collect();
        let Some(mut rx) = self.peer_outbox_rx.lock().expect("outbox lock").take() else {
            return;
        };
        if peers.is_empty() {
            // Drain outbox silently so try_send never stalls
            tokio::spawn(async move {
                while rx.recv().await.is_some() {}
            });
            return;
        }

        tokio::spawn(async move {
            let mut batch: Vec<StreamEvent> = Vec::with_capacity(64);
            let mut interval = tokio::time::interval(Duration::from_millis(100));
            loop {
                tokio::select! {
                    maybe_ev = rx.recv() => {
                        let Some(ev) = maybe_ev else { break; };
                        batch.push(ev);
                        if batch.len() < 48 {
                            continue;
                        }
                    }
                    _ = interval.tick() => {
                        if batch.is_empty() {
                            continue;
                        }
                    }
                }
                let to_send = std::mem::take(&mut batch);
                for peer in &peers {
                    let url = format!("{peer}/internal/stream/push");
                    let http = state.http.clone();
                    let secret = state.cfg.admin_secret.clone();
                    let payload = to_send.clone();
                    tokio::spawn(async move {
                        let _ = http
                            .post(&url)
                            .bearer_auth(&secret)
                            .timeout(Duration::from_millis(1_500))
                            .json(&payload)
                            .send()
                            .await;
                    });
                }
            }
        });
    }

    fn spawn_telemetry_sync_loop(self: Arc<Self>, state: Arc<AppState>) {
        tokio::spawn(async move {
            loop {
                let mut e8_slots: u64 = 0;
                let mut e8_first: Option<u64> = None;
                let mut e8_last: Option<u64> = None;
                let mut fjall_lowest: Option<u64> = None;
                let mut regions = BTreeSet::new();
                regions.insert(self.node_region.clone());

                // 1. Poll local holo-indexer archive stats
                let idx_url = format!(
                    "{}/internal/archive-stats",
                    state.cfg.archive_endpoint().trim_end_matches('/')
                );
                if let Ok(resp) = state
                    .http
                    .get(&idx_url)
                    .timeout(Duration::from_secs(2))
                    .send()
                    .await
                    && resp.status().is_success()
                    && let Ok(st) = resp.json::<IndexerArchiveStatsResp>().await
                {
                    e8_slots = st.e8_archive_slots;
                    e8_first = st.e8_archive_first_slot;
                    e8_last = st.e8_archive_last_slot;
                    fjall_lowest = st.fjall_lowest_block_slot;
                }

                // 2. Poll peers' /stream/info so fra-1 & eu-1 report unified fleet E8 coverage & regions
                for peer in &state.cfg.peer_urls {
                    let peer_base = peer.trim().trim_end_matches('/');
                    if peer_base.is_empty() {
                        continue;
                    }
                    let url = format!("{peer_base}/stream/info");
                    if let Ok(resp) = state
                        .http
                        .get(&url)
                        .timeout(Duration::from_secs(2))
                        .send()
                        .await
                        && resp.status().is_success()
                        && let Ok(v) = resp.json::<Value>().await
                    {
                        if let Some(nr) = v.get("nodeRegion").and_then(|x| x.as_str())
                            && !nr.is_empty()
                        {
                            regions.insert(nr.to_string());
                        }
                        let peer_e8 = v
                            .get("e8ArchiveSlots")
                            .and_then(|x| x.as_u64())
                            .unwrap_or(0);
                        if peer_e8 > e8_slots {
                            e8_slots = peer_e8;
                        }
                        if let Some(pf) = v.get("e8ArchiveFirstSlot").and_then(|x| x.as_u64()) {
                            e8_first = Some(e8_first.map_or(pf, |cur| cur.min(pf)));
                        }
                        if let Some(pl) = v.get("e8ArchiveLastSlot").and_then(|x| x.as_u64()) {
                            e8_last = Some(e8_last.map_or(pl, |cur| cur.max(pl)));
                        }
                    }
                }

                if let Ok(mut guard) = self.archive_coverage.write() {
                    guard.e8_archive_slots = e8_slots;
                    guard.e8_archive_first_slot = e8_first;
                    guard.e8_archive_last_slot = e8_last;
                    guard.fjall_lowest_block_slot = fjall_lowest;
                    guard.peer_regions = regions.into_iter().collect();
                }

                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        });
    }
}

fn handle_leaf_ws_notification(
    hub: &StreamHub,
    block_tx: &mpsc::Sender<u64>,
    v: &Value,
) {
    let Some(method) = v.get("method").and_then(|m| m.as_str()) else {
        return;
    };
    match method {
        "slotsUpdatesNotification" => {
            let res = &v["params"]["result"];
            let Some(slot) = res.get("slot").and_then(|s| s.as_u64()) else {
                return;
            };
            let parent = res.get("parent").and_then(|p| p.as_u64());
            let kind = res.get("type").and_then(|t| t.as_str()).unwrap_or("");
            let (status, commitment, dead_error) = match kind {
                "firstShredReceived" => ("first_shred_received", StreamCommitment::Processed, None),
                "completed" => ("completed", StreamCommitment::Processed, None),
                "createdBank" => ("created_bank", StreamCommitment::Processed, None),
                "frozen" => ("processed", StreamCommitment::Processed, None),
                "optimisticConfirmation" => {
                    let _ = block_tx.try_send(slot);
                    ("confirmed", StreamCommitment::Confirmed, None)
                }
                "root" => ("finalized", StreamCommitment::Finalized, None),
                "dead" => (
                    "dead",
                    StreamCommitment::Processed,
                    res.get("err").and_then(|e| e.as_str()).map(str::to_string),
                ),
                _ => return,
            };
            hub.ingest_event(
                StreamEvent::new(
                    slot,
                    hub.node_id.clone(),
                    StreamEventPayload::Slot {
                        slot,
                        parent,
                        status: status.into(),
                        commitment,
                        dead_error,
                    },
                ),
                false,
            );
        }
        "slotNotification" => {
            let res = &v["params"]["result"];
            let Some(slot) = res.get("slot").and_then(|s| s.as_u64()) else {
                return;
            };
            let parent = res.get("parent").and_then(|p| p.as_u64());
            hub.ingest_event(
                StreamEvent::new(
                    slot,
                    hub.node_id.clone(),
                    StreamEventPayload::Slot {
                        slot,
                        parent,
                        status: "processed".into(),
                        commitment: StreamCommitment::Processed,
                        dead_error: None,
                    },
                ),
                false,
            );
        }
        "programNotification" => {
            let res = &v["params"]["result"];
            let slot = res["context"]["slot"].as_u64().unwrap_or(0);
            let val = &res["value"];
            let pubkey = val["pubkey"].as_str().unwrap_or("");
            let acct = &val["account"];
            let owner = acct["owner"].as_str().unwrap_or("");
            let data_b64 = acct["data"][0].as_str().unwrap_or("");
            if slot > 0 && !pubkey.is_empty() && !owner.is_empty() {
                hub.ingest_event(
                    StreamEvent::new(
                        slot,
                        hub.node_id.clone(),
                        StreamEventPayload::Account {
                            slot,
                            pubkey: pubkey.to_string(),
                            owner: owner.to_string(),
                            lamports: acct["lamports"].as_u64().unwrap_or(0),
                            executable: acct["executable"].as_bool().unwrap_or(false),
                            rent_epoch: acct["rentEpoch"].as_u64().unwrap_or(0),
                            write_version: 0,
                            data_base64: data_b64.to_string(),
                            txn_signature: None,
                            commitment: StreamCommitment::Confirmed,
                        },
                    ),
                    false,
                );
            }
        }
        _ => {}
    }
}

async fn fetch_and_ingest_leaf_block(hub: &StreamHub, state: &AppState, slot: u64) {
    let leaf_http = state.pick_leaf_http(None);
    let req_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getBlock",
        "params": [
            slot,
            {
                "encoding": "base64",
                "transactionDetails": "full",
                "rewards": false,
                "maxSupportedTransactionVersion": 1,
                "commitment": "confirmed"
            }
        ]
    });

    // Retry once after 150ms if Agave blockstore hasn't finished committing the confirmed slot
    let mut result_val: Option<Value> = None;
    for attempt in 0..2 {
        if let Ok(resp) = state
            .http
            .post(&leaf_http)
            .timeout(Duration::from_secs(3))
            .json(&req_body)
            .send()
            .await
            && let Ok(v) = resp.json::<Value>().await
            && let Some(r) = v.get("result")
            && !r.is_null()
        {
            result_val = Some(r.clone());
            break;
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    let Some(res) = result_val else {
        return;
    };

    let parent_slot = res["parentSlot"]
        .as_u64()
        .unwrap_or_else(|| slot.saturating_sub(1));
    let blockhash = res["blockhash"].as_str().unwrap_or_default().to_string();
    let parent_blockhash = res["previousBlockhash"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let block_time = res["blockTime"].as_i64();
    let block_height = res["blockHeight"].as_u64();
    let txs = res["transactions"].as_array();
    let tx_count = txs.map(|a| a.len() as u64).unwrap_or(0);

    hub.ingest_event(
        StreamEvent::new(
            slot,
            hub.node_id.clone(),
            StreamEventPayload::BlockMeta {
                slot,
                parent_slot,
                blockhash: blockhash.clone(),
                parent_blockhash,
                block_time,
                block_height,
                executed_transaction_count: tx_count,
                entries_count: 1,
                commitment: StreamCommitment::Confirmed,
            },
        ),
        false,
    );

    hub.ingest_event(
        StreamEvent::new(
            slot,
            hub.node_id.clone(),
            StreamEventPayload::Entry {
                slot,
                index: 0,
                num_hashes: 1,
                hash: blockhash,
                executed_transaction_count: tx_count,
                starting_transaction_index: 0,
                commitment: StreamCommitment::Confirmed,
            },
        ),
        false,
    );

    if let Some(arr) = txs {
        for (idx, item) in arr.iter().enumerate() {
            let wire_b64 = item["transaction"][0].as_str().unwrap_or("");
            let meta = &item["meta"];
            let err = meta.get("err").cloned().filter(|e| !e.is_null());
            let fee = meta["fee"].as_u64().unwrap_or(5_000);
            let logs: Vec<String> = meta
                .get("logMessages")
                .and_then(|l| l.as_array())
                .map(|l| {
                    l.iter()
                        .filter_map(|s| s.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();

            let mut sig = String::new();
            let mut account_keys = Vec::new();
            let mut is_vote = false;

            if let Ok(raw) = STANDARD.decode(wire_b64)
                && let Ok(decoded) = DecodedSolanaTx::decode(&raw)
            {
                if let Some(first_sig) = decoded.signatures.first() {
                    sig = bs58::encode(first_sig).into_string();
                }
                account_keys = decoded
                    .account_keys
                    .iter()
                    .map(|k| bs58::encode(k).into_string())
                    .collect();
                is_vote = account_keys.iter().any(|k| k == VOTE_PROGRAM_ID);
            }
            if sig.is_empty() {
                continue;
            }
            // Append loaded addresses from meta if present (v0 LUTs)
            for side in ["writable", "readonly"] {
                if let Some(loaded) = meta["loadedAddresses"][side].as_array() {
                    for addr in loaded.iter().filter_map(|a| a.as_str()) {
                        if !account_keys.iter().any(|k| k == addr) {
                            account_keys.push(addr.to_string());
                        }
                    }
                }
            }

            hub.ingest_event(
                StreamEvent::new(
                    slot,
                    hub.node_id.clone(),
                    StreamEventPayload::Transaction {
                        slot,
                        signature: sig,
                        is_vote,
                        failed: err.is_some(),
                        err,
                        fee,
                        index: idx as u64,
                        account_keys,
                        logs,
                        wire_base64: Some(wire_b64.to_string()),
                        commitment: StreamCommitment::Confirmed,
                    },
                ),
                false,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn query_indexer_replay(
    http: &reqwest::Client,
    base_url: &str,
    bearer_auth: Option<&str>,
    from_slot: u64,
    to_slot: u64,
    include_accounts: bool,
    include_transactions: bool,
    owners: &[String],
    pubkeys: &[String],
    source_node: &str,
) -> Vec<StreamEvent> {
    let mut out = Vec::new();
    let mut cursor = from_slot;
    let base = base_url.trim_end_matches('/');

    while cursor <= to_slot {
        let mut url = format!(
            "{base}/internal/replay?from_slot={cursor}&to_slot={to_slot}&max_slots=64&include_accounts={include_accounts}&include_transactions={include_transactions}"
        );
        if !owners.is_empty() {
            url.push_str("&owner=");
            url.push_str(&owners.join(","));
        }
        if !pubkeys.is_empty() {
            url.push_str("&pubkey=");
            url.push_str(&pubkeys.join(","));
        }

        let mut req = http.get(&url).timeout(Duration::from_secs(10));
        if let Some(tok) = bearer_auth {
            req = req.bearer_auth(tok);
        }
        let Ok(resp) = req.send().await else {
            break;
        };
        if !resp.status().is_success() {
            break;
        }
        let Ok(parsed) = resp.json::<IndexerReplayResp>().await else {
            break;
        };
        for slot_bundle in parsed.slots {
            out.extend(slot_bundle_to_events(slot_bundle, source_node));
        }
        match parsed.next_from_slot {
            Some(next) if next > cursor && next <= to_slot => cursor = next,
            _ => break,
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
async fn query_peer_stream_replay(
    http: &reqwest::Client,
    peer_base: &str,
    admin_secret: &str,
    from_slot: u64,
    to_slot: u64,
    include_accounts: bool,
    include_transactions: bool,
    owners: &[String],
    pubkeys: &[String],
) -> Vec<StreamEvent> {
    let mut url = format!(
        "{peer_base}/internal/stream/replay?from_slot={from_slot}&to_slot={to_slot}&include_accounts={include_accounts}&include_transactions={include_transactions}"
    );
    if !owners.is_empty() {
        url.push_str("&owner=");
        url.push_str(&owners.join(","));
    }
    if !pubkeys.is_empty() {
        url.push_str("&pubkey=");
        url.push_str(&pubkeys.join(","));
    }

    let Ok(resp) = http
        .get(&url)
        .bearer_auth(admin_secret)
        .timeout(Duration::from_secs(12))
        .send()
        .await
    else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    resp.json::<Vec<StreamEvent>>().await.unwrap_or_default()
}

fn slot_bundle_to_events(b: IndexerReplaySlot, source_node: &str) -> Vec<StreamEvent> {
    let mut out = Vec::new();
    let commitment = StreamCommitment::from_str_loose(&b.status);
    let slot = b.slot;

    out.push(StreamEvent::new(
        slot,
        source_node,
        StreamEventPayload::Slot {
            slot,
            parent: Some(b.parent_slot),
            status: b.status,
            commitment,
            dead_error: None,
        },
    ));

    if !b.blockhash.is_empty() {
        out.push(StreamEvent::new(
            slot,
            source_node,
            StreamEventPayload::BlockMeta {
                slot,
                parent_slot: b.parent_slot,
                blockhash: b.blockhash.clone(),
                parent_blockhash: b.parent_blockhash,
                block_time: b.block_time,
                block_height: b.block_height,
                executed_transaction_count: b.executed_transaction_count,
                entries_count: 1,
                commitment,
            },
        ));
        out.push(StreamEvent::new(
            slot,
            source_node,
            StreamEventPayload::Entry {
                slot,
                index: 0,
                num_hashes: 1,
                hash: b.blockhash,
                executed_transaction_count: b.executed_transaction_count,
                starting_transaction_index: 0,
                commitment,
            },
        ));
    }

    for a in b.accounts {
        out.push(StreamEvent::new(
            slot,
            source_node,
            StreamEventPayload::Account {
                slot: a.slot,
                pubkey: a.pubkey,
                owner: a.owner,
                lamports: a.lamports,
                executable: a.executable,
                rent_epoch: a.rent_epoch,
                write_version: a.write_version,
                data_base64: a.data_base64,
                txn_signature: None,
                commitment,
            },
        ));
    }

    for tx in b.transactions {
        out.push(StreamEvent::new(
            slot,
            source_node,
            StreamEventPayload::Transaction {
                slot: tx.slot,
                signature: tx.signature,
                is_vote: tx.is_vote,
                failed: tx.failed,
                err: tx.err,
                fee: tx.fee,
                index: tx.index,
                account_keys: tx.account_keys,
                logs: tx.logs,
                wire_base64: tx.wire_base64,
                commitment,
            },
        ));
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_seen_dedupe_suppresses_cross_region_duplicates_and_tracks_failover() {
        let hub = StreamHub::new("holosol-fra-1".into(), "eu-frankfurt".into(), 4_096);

        let ev_local = StreamEvent::new(
            500,
            "holosol-fra-1",
            StreamEventPayload::Slot {
                slot: 500,
                parent: Some(499),
                status: "confirmed".into(),
                commitment: StreamCommitment::Confirmed,
                dead_error: None,
            },
        );
        let ev_peer_dup = StreamEvent::new(
            500,
            "holosol-eu-1",
            StreamEventPayload::Slot {
                slot: 500,
                parent: Some(499),
                status: "confirmed".into(),
                commitment: StreamCommitment::Confirmed,
                dead_error: None,
            },
        );
        let ev_peer_ahead = StreamEvent::new(
            505,
            "holosol-eu-1",
            StreamEventPayload::Slot {
                slot: 505,
                parent: Some(504),
                status: "confirmed".into(),
                commitment: StreamCommitment::Confirmed,
                dead_error: None,
            },
        );

        assert!(hub.ingest_event(ev_local, false));
        assert!(!hub.ingest_event(ev_peer_dup, true));
        assert_eq!(hub.first_seen_deduped_count.load(Ordering::Relaxed), 1);
        assert!(!hub.is_peer_failover_active());

        // Peer advances 5 slots ahead (> 2 slot lag threshold) -> seamless failover active
        assert!(hub.ingest_event(ev_peer_ahead, true));
        assert!(hub.is_peer_failover_active());
        assert_eq!(hub.head_slot.load(Ordering::Relaxed), 505);
    }

    #[test]
    fn ram_ring_evicts_oldest_slots_at_capacity_and_filters_memcmp_datasize_vote() {
        let hub = StreamHub::new("holosol-eu-1".into(), "eu-stockholm".into(), 4);
        for slot in 10..=15 {
            hub.ingest_event(
                StreamEvent::new(
                    slot,
                    "holosol-eu-1",
                    StreamEventPayload::Slot {
                        slot,
                        parent: Some(slot - 1),
                        status: "confirmed".into(),
                        commitment: StreamCommitment::Confirmed,
                        dead_error: None,
                    },
                ),
                false,
            );
        }
        let (cap, buffered, first, head) = hub.ram_ring_stats();
        assert_eq!(cap, 4);
        assert_eq!(buffered, 4);
        assert_eq!(first, Some(12));
        assert_eq!(head, 15);

        // Verify binary memcmp + datasize + data_slice + vote:false filters
        let mut filter = CompiledSubscriptionFilter {
            commitment: StreamCommitment::Confirmed,
            ..Default::default()
        };
        let mut acct_f = AccountFilterSpec::default();
        acct_f.owners.insert("ProgA".into());
        acct_f.filters.push(AccountSubFilter::Datasize(8));
        acct_f.filters.push(AccountSubFilter::Memcmp(MemcmpRule::Bytes {
            offset: 2,
            needle: vec![0xDE, 0xAD],
        }));
        filter.accounts.insert("pool_watch".into(), acct_f);
        filter.accounts_data_slice.push(DataSliceSpec {
            offset: 2,
            length: 4,
        });

        let mut tx_f = TransactionFilterSpec::default();
        tx_f.vote = Some(false);
        tx_f.failed = Some(false);
        tx_f.account_include.insert("WalletX".into());
        filter.transactions.insert("nonvote_x".into(), tx_f);

        let acct_match = StreamEvent::new(
            15,
            "holosol-eu-1",
            StreamEventPayload::Account {
                slot: 15,
                pubkey: "Acct1".into(),
                owner: "ProgA".into(),
                lamports: 1_000,
                executable: false,
                rent_epoch: 0,
                write_version: 1,
                data_base64: STANDARD.encode([0, 1, 0xDE, 0xAD, 0xBE, 0xEF, 6, 7]),
                txn_signature: None,
                commitment: StreamCommitment::Confirmed,
            },
        );
        let acct_miss = StreamEvent::new(
            15,
            "holosol-eu-1",
            StreamEventPayload::Account {
                slot: 15,
                pubkey: "Acct2".into(),
                owner: "ProgA".into(),
                lamports: 1_000,
                executable: false,
                rent_epoch: 0,
                write_version: 1,
                data_base64: STANDARD.encode([0, 1, 0x00, 0x00, 0xBE, 0xEF, 6, 7]),
                txn_signature: None,
                commitment: StreamCommitment::Confirmed,
            },
        );
        assert_eq!(filter.matching_filters(&acct_match), vec!["pool_watch"]);
        assert!(filter.matching_filters(&acct_miss).is_empty());
        assert_eq!(
            filter.apply_data_slices(&[0, 1, 0xDE, 0xAD, 0xBE, 0xEF, 6, 7]),
            vec![0xDE, 0xAD, 0xBE, 0xEF]
        );

        let vote_tx = StreamEvent::new(
            15,
            "holosol-eu-1",
            StreamEventPayload::Transaction {
                slot: 15,
                signature: "SigVote".into(),
                is_vote: true,
                failed: false,
                err: None,
                fee: 5_000,
                index: 0,
                account_keys: vec!["WalletX".into(), VOTE_PROGRAM_ID.into()],
                logs: vec![],
                wire_base64: None,
                commitment: StreamCommitment::Confirmed,
            },
        );
        let swap_tx = StreamEvent::new(
            15,
            "holosol-eu-1",
            StreamEventPayload::Transaction {
                slot: 15,
                signature: "SigSwap".into(),
                is_vote: false,
                failed: false,
                err: None,
                fee: 5_000,
                index: 1,
                account_keys: vec!["WalletX".into(), "ProgA".into()],
                logs: vec![],
                wire_base64: None,
                commitment: StreamCommitment::Confirmed,
            },
        );
        assert!(filter.matching_filters(&vote_tx).is_empty());
        assert_eq!(filter.matching_filters(&swap_tx), vec!["nonvote_x"]);
    }
}
