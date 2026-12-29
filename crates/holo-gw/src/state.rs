use crate::{config::GwConfig, stream_hub::StreamHub, wares::WaresCache};
use dashmap::DashMap;
use ed25519_dalek::SigningKey;
use futures_util::future::join_all;
use holo_common::x402::BatchVoucher;
use moka::future::Cache;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TenantRecord {
    pub api_key: String,
    pub owner_wallet: Option<String>,
    pub credits: u64,
    pub total_requests: u64,
    pub total_credits_spent: u64,
    /// If set, Plane 1 point-read/WS traffic pins exclusively to this customer's dedicated Cherry leaf!
    pub dedicated_leaf_http: Option<String>,
    pub dedicated_leaf_ws: Option<String>,
    /// Optional per-EVM-chain dedicated Cherry Reth/EVM endpoints (`chain -> http_url`)
    #[serde(default)]
    pub dedicated_evm_http: BTreeMap<String, String>,
    pub dedicated_node_id: Option<String>,
    pub created_at_unix: i64,
}

fn default_node_chain() -> String {
    "solana".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DedicatedNodeRecord {
    pub node_id: String,
    pub cherry_server_id: Option<u64>,
    pub owner_api_key: String,
    pub owner_wallet: String,
    #[serde(default = "default_node_chain")]
    pub chain: String,
    pub region: String,
    pub plan: String,
    pub networking_mode: String, // "public_domain" | "private_wireguard" | "hybrid"
    pub public_rpc_url: String,
    pub public_ws_url: String,
    pub private_vlan_ip: Option<String>,
    pub wireguard_pubkey: Option<String>,
    pub status: String,
    pub created_at_unix: i64,
    pub expires_at_unix: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoucherChannelState {
    pub channel_pda: String,
    pub payer: String,
    pub asset: String,
    pub highest_seq: u64,
    pub settled_cumulative: u64,
    pub latest_cumulative: u64,
    pub latest_voucher: BatchVoucher,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchivalTier {
    /// Self-hosted Old Faithful (`faithful-cli rpc`): supports block/tx/blockTime/blocks/gsfa,
    /// does NOT natively support `getSignatureStatuses` or default-build `jsonParsed`.
    OldFaithful,
    /// Full Solana JSON-RPC archival fallback (e.g. archival Cherry node or Helius): supports all 6 methods.
    FullArchivalFallback,
}

#[derive(Debug, Clone)]
pub struct ArchivalProvider {
    pub tier: ArchivalTier,
    pub label: &'static str,
    pub url: String,
}

impl ArchivalProvider {
    /// Returns whether this archival provider can natively serve `req` without a guaranteed-failing hop.
    pub fn supports_request(&self, req: &holo_common::rpc::JsonRpcRequest) -> bool {
        match self.tier {
            ArchivalTier::FullArchivalFallback => true,
            ArchivalTier::OldFaithful => {
                // Upstream yellowstone-faithful@fe631879 has no getSignatureStatuses handler
                if req.method == "getSignatureStatuses" {
                    return false;
                }
                // Default Go builds of faithful-cli lack jsonParsed support unless built with jsonParsed-linux
                if matches!(req.method.as_str(), "getTransaction" | "getBlock") {
                    let encoding = req
                        .params
                        .as_array()
                        .and_then(|a| a.get(1))
                        .and_then(|cfg| cfg.get("encoding"))
                        .and_then(|e| e.as_str());
                    if encoding == Some("jsonParsed") {
                        return false;
                    }
                }
                true
            }
        }
    }
}

/// How long a probed `firstAvailableBlock` boundary is considered fresh before triggering safety refresh.
pub const FIRST_AVAILABLE_BLOCK_MAX_AGE: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub struct LeafHealth {
    pub http_url: String,
    pub ws_url: String,
    pub healthy: bool,
    pub slot: u64,
    pub first_available_block: Option<u64>,
    pub first_available_block_checked_at: Option<Instant>,
    pub last_rtt_ms: u64,
    pub last_checked: Instant,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsTicket {
    pub api_key: String,
    pub expires_at_unix: i64,
}

#[derive(Debug, Clone)]
pub struct CachedRpcBody {
    pub body: bytes::Bytes,
    pub expires_at: Instant,
    pub stale_until: Instant,
}

#[derive(Debug, Default)]
pub struct GwMetrics {
    pub total_http_requests: AtomicU64,
    pub total_ws_connections: AtomicU64,
    pub total_402_challenges: AtomicU64,
    pub total_x402_settlements: AtomicU64,
    pub total_cache_hits: AtomicU64,
    pub total_plane1_leaf: AtomicU64,
    pub total_plane2_indexer: AtomicU64,
    pub total_plane3_archive: AtomicU64,
    pub archival_overflow_requests_total: AtomicU64,
    pub archival_overflow_hits_total: AtomicU64,
    pub total_plane4_sendtx: AtomicU64,
    pub total_evm_requests: AtomicU64,
    pub total_evm_cache_hits: AtomicU64,
    pub total_evm_local_hits: AtomicU64,
    pub total_credits_spent: AtomicU64,
    pub x402_usdc_micro_settled: AtomicU64,
    pub x402_sol_lamports_settled: AtomicU64,
    pub x402_noflowers_wei_settled: Mutex<u128>,
    pub tip_credits_minted: AtomicU64,
    pub dedicated_nodes_revenue_micro_usdc: AtomicU64,
    pub started_at_unix: AtomicI64,
}

impl GwMetrics {
    pub fn sub_credits_spent(&self, amount: u64) {
        let _ = self.total_credits_spent.fetch_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |cur| Some(cur.saturating_sub(amount)),
        );
    }

    pub fn add_noflowers_wei(&self, amount_wei: u128) {
        if let Ok(mut guard) = self.x402_noflowers_wei_settled.lock() {
            *guard = guard.saturating_add(amount_wei);
        }
    }

    pub fn noflowers_wei_settled(&self) -> u128 {
        self.x402_noflowers_wei_settled
            .lock()
            .map(|g| *g)
            .unwrap_or(0)
    }

    pub fn set_noflowers_wei_settled(&self, amount_wei: u128) {
        if let Ok(mut guard) = self.x402_noflowers_wei_settled.lock() {
            *guard = amount_wei;
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreditGrant {
    pub api_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wallet: Option<String>,
    pub credits: u64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerSyncPayload {
    pub source_node_id: String,
    pub exported_at_unix: i64,
    #[serde(default)]
    pub credit_grants: Vec<(String, CreditGrant)>,
    #[serde(default)]
    pub spend_by_node: Vec<(String, BTreeMap<String, u64>)>,
    #[serde(default)]
    pub wallet_to_key: Vec<(String, String)>,
    #[serde(default)]
    pub settled_txs: Vec<(String, i64)>,
    #[serde(default)]
    pub voucher_channels: Vec<VoucherChannelState>,
    #[serde(default)]
    pub dedicated_nodes: Vec<DedicatedNodeRecord>,
}

/// Batch behaviour learned from one EVM provider.
#[derive(Debug, Clone, Copy, Default)]
pub struct EvmBatchLimit {
    /// How many of the batch sizes, largest first, it has refused
    pub refused: usize,
    /// Rate limited until then
    pub rest_until: Option<Instant>,
    /// Rests in a row
    pub rests: u32,
}

impl EvmBatchLimit {
    pub fn is_resting(&self) -> bool {
        self.rest_until.is_some_and(|t| Instant::now() < t)
    }

    /// Leaves the provider alone for `base`, and twice as long each time it is still limited afterwards.
    pub fn rest(&mut self, base: Duration) {
        if !self.is_resting() {
            self.rest_until = Some(Instant::now() + base * (1 << self.rests.min(3)));
            self.rests += 1;
        }
    }
}

pub struct AppState {
    pub cfg: GwConfig,
    pub http: Client,
    pub fee_payer_key: SigningKey,
    pub fee_payer_pubkey: String,
    pub tenants: DashMap<String, TenantRecord>,
    pub app_usage: crate::app_usage::AppUsage,
    /// Credits drawn from keys sold on holosol.xyz
    pub site_keys: crate::site_keys::SiteKeys,
    /// Grow-only CRDT set of idempotent credit grants (`grant_id -> CreditGrant`)
    pub credit_grants: DashMap<String, CreditGrant>,
    /// Per-node G-Counter spend ledger (`api_key -> { node_id -> credits_spent }`)
    pub spend_by_node: DashMap<String, BTreeMap<String, u64>>,
    /// Maps wallet pubkey / EVM address -> primary api_key (used by `sign-in-with-x`)
    pub wallet_to_key: DashMap<String, String>,
    /// Tracks settled exact tx signatures/hashes to prevent replay
    pub settled_txs: DashMap<String, i64>,
    /// Tracks highest monotonic voucher per channel PDA for `batch-settlement`
    pub voucher_channels: DashMap<String, VoucherChannelState>,
    /// One-shot / short-lived tickets for browser `new WebSocket("wss://.../?ticket=...")`
    pub ws_tickets: DashMap<String, WsTicket>,
    /// Provisioned 1-click Cherry dedicated nodes
    pub dedicated_nodes: DashMap<String, DedicatedNodeRecord>,
    /// Live health + slot lag of Plane 1 shared leaves
    pub leaf_health: DashMap<usize, LeafHealth>,
    pub rr_counter: AtomicUsize,
    /// Pre-parsed, deduplicated archival overflow providers (parsed once at startup; zero per-request alloc)
    pub archival_providers: Vec<ArchivalProvider>,
    /// Answers from archival providers. Old history does not change, so repeat polls stay off the providers.
    pub archival_cache: Cache<String, CachedRpcBody>,
    /// Caps archival calls in flight, so a burst of misses cannot flood a provider
    pub archival_permits: tokio::sync::Semaphore,
    /// Short-TTL + stale-while-revalidate cache for safe read-only JSON-RPC responses
    pub response_cache: Cache<String, CachedRpcBody>,
    /// Upstreams to leave alone for a while (`url`, or `url#method` for a per-method rate limit)
    pub indexer_cooldowns: DashMap<String, Instant>,
    /// In-flight singleflight coalescer for identical Plane 2 scan queries (`cache_key -> broadcast`)
    pub inflight_scans: DashMap<String, tokio::sync::broadcast::Sender<bytes::Bytes>>,
    /// Lets scans that waited out a rate limit through a few at a time, so they do not trip it again
    pub indexer_queue: tokio::sync::Semaphore,
    /// Configured multi-chain EVM upstreams (`chain -> rpc_url`)
    pub evm_upstreams: BTreeMap<String, String>,
    /// More providers per chain for batched EVM reads
    pub evm_batch_peers: BTreeMap<String, Vec<String>>,
    /// What each EVM provider has shown it accepts, keyed by URL
    pub evm_batch_limits: DashMap<String, EvmBatchLimit>,
    /// EVM chain slugs owned locally by this shard's `holo-evm-archive`
    pub evm_local_chains: HashSet<String>,
    /// Cached latest JSON snapshot from local `holo-evm-archive` `/stats`
    pub evm_archive_stats: Mutex<Option<Value>>,
    /// Short-TTL & finalized-TTL cache for multi-chain EVM JSON-RPC responses
    pub evm_response_cache: Cache<String, CachedRpcBody>,
    pub metrics: GwMetrics,
    pub stream_hub: Arc<StreamHub>,
    pub wares: Arc<WaresCache>,
}

fn default_zero_str() -> String {
    "0".into()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedMetrics {
    #[serde(default)]
    total_http_requests: u64,
    #[serde(default)]
    total_ws_connections: u64,
    #[serde(default)]
    total_402_challenges: u64,
    #[serde(default)]
    total_x402_settlements: u64,
    #[serde(default)]
    total_cache_hits: u64,
    #[serde(default)]
    total_plane1_leaf: u64,
    #[serde(default)]
    total_plane2_indexer: u64,
    #[serde(default)]
    total_plane3_archive: u64,
    #[serde(default)]
    archival_overflow_requests_total: u64,
    #[serde(default)]
    archival_overflow_hits_total: u64,
    #[serde(default)]
    total_plane4_sendtx: u64,
    #[serde(default)]
    total_evm_requests: u64,
    #[serde(default)]
    total_evm_cache_hits: u64,
    #[serde(default)]
    total_credits_spent: u64,
    #[serde(default)]
    x402_usdc_micro_settled: u64,
    #[serde(default)]
    x402_sol_lamports_settled: u64,
    #[serde(default = "default_zero_str")]
    x402_noflowers_wei_settled: String,
    #[serde(default)]
    tip_credits_minted: u64,
    #[serde(default)]
    dedicated_nodes_revenue_micro_usdc: u64,
    #[serde(default)]
    started_at_unix: i64,
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedSnapshot {
    tenants: Vec<TenantRecord>,
    wallet_to_key: Vec<(String, String)>,
    voucher_channels: Vec<VoucherChannelState>,
    dedicated_nodes: Vec<DedicatedNodeRecord>,
    settled_txs: Vec<(String, i64)>,
    #[serde(default)]
    credit_grants: Vec<(String, CreditGrant)>,
    #[serde(default)]
    spend_by_node: Vec<(String, BTreeMap<String, u64>)>,
    #[serde(default)]
    metrics: Option<PersistedMetrics>,
}

impl AppState {
    pub fn new(cfg: GwConfig) -> Arc<Self> {
        let fee_payer_key = if let Some(hex_seed) = &cfg.fee_payer_seed_hex {
            let bytes = hex::decode(hex_seed.trim()).expect("invalid HOLO_FEE_PAYER_SEED_HEX");
            let arr: [u8; 32] = bytes
                .try_into()
                .expect("HOLO_FEE_PAYER_SEED_HEX must be 32 bytes (64 hex chars)");
            SigningKey::from_bytes(&arr)
        } else {
            let mut rng = rand::rngs::OsRng;
            SigningKey::generate(&mut rng)
        };
        let fee_payer_pubkey = bs58::encode(fee_payer_key.verifying_key().as_bytes()).into_string();

        let http = Client::builder()
            .pool_max_idle_per_host(64)
            // Keep upstream/TLS connections alive across 120s benchmark/probe gaps
            // instead of re-handshaking on every request.
            .pool_idle_timeout(Duration::from_secs(600))
            .connect_timeout(Duration::from_secs(3))
            .tcp_nodelay(true)
            .timeout(Duration::from_secs(30))
            .build()
            .expect("reqwest client");

        let response_cache = Cache::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(65))
            .build();

        let evm_response_cache = Cache::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(65))
            .build();
        let evm_upstreams = cfg.parsed_evm_upstreams();
        let evm_batch_peers = cfg.parsed_evm_batch_peers();
        let evm_local_chains: HashSet<String> = cfg
            .evm_local_chains
            .iter()
            .map(|s| holo_common::evm::normalize_evm_chain_slug(s))
            .filter(|s| !s.is_empty())
            .collect();
        let archival_providers = Self::build_archival_providers(&cfg);
        let now_unix = chrono::Utc::now().timestamp();
        let metrics = GwMetrics::default();
        metrics.started_at_unix.store(now_unix, Ordering::Relaxed);
        let stream_hub = StreamHub::new(
            cfg.node_id.clone(),
            cfg.node_region_label(),
            cfg.stream_ring_slots.max(1),
        );

        let state = Arc::new(Self {
            cfg: cfg.clone(),
            http,
            fee_payer_key,
            fee_payer_pubkey,
            tenants: DashMap::new(),
            app_usage: Default::default(),
            site_keys: Default::default(),
            credit_grants: DashMap::new(),
            spend_by_node: DashMap::new(),
            wallet_to_key: DashMap::new(),
            settled_txs: DashMap::new(),
            voucher_channels: DashMap::new(),
            ws_tickets: DashMap::new(),
            dedicated_nodes: DashMap::new(),
            leaf_health: DashMap::new(),
            rr_counter: AtomicUsize::new(0),
            archival_providers,
            archival_cache: Cache::builder()
                .weigher(|k: &String, v: &CachedRpcBody| (k.len() + v.body.len()) as u32)
                .max_capacity(64 * 1024 * 1024)
                .time_to_live(Duration::from_secs(600))
                .build(),
            archival_permits: tokio::sync::Semaphore::new(16),
            response_cache,
            indexer_cooldowns: DashMap::new(),
            inflight_scans: DashMap::new(),
            indexer_queue: tokio::sync::Semaphore::new(2),
            evm_upstreams,
            evm_batch_peers,
            evm_batch_limits: DashMap::new(),
            evm_local_chains,
            evm_archive_stats: Mutex::new(None),
            evm_response_cache,
            metrics,
            stream_hub,
            wares: Arc::new(WaresCache::new_default()),
        });

        // Initialize leaf health slots
        for (i, http_url) in cfg.leaf_urls.iter().enumerate() {
            let ws_url = cfg
                .leaf_ws_urls
                .get(i)
                .cloned()
                .unwrap_or_else(|| http_url.replace("http://", "ws://").replace("https://", "wss://"));
            state.leaf_health.insert(
                i,
                LeafHealth {
                    http_url: http_url.clone(),
                    ws_url,
                    healthy: true,
                    slot: 0,
                    first_available_block: None,
                    first_available_block_checked_at: None,
                    last_rtt_ms: 0,
                    last_checked: Instant::now(),
                },
            );
        }

        // Load persisted snapshot if present
        state.load_snapshot();

        // Seed bootstrap API keys with idempotent grant_id (`bootstrap:{k}`) so active-active
        // peers sharing HOLO_BOOTSTRAP_API_KEYS never double bootstrap balances on CRDT merge.
        let now = chrono::Utc::now().timestamp();
        for (k, c) in state.parsed_bootstrap_keys() {
            let grant_id = format!("bootstrap:{k}");
            state
                .credit_grants
                .entry(grant_id)
                .or_insert_with(|| CreditGrant {
                    api_key: k.clone(),
                    wallet: None,
                    credits: c,
                    created_at: now,
                });
            state.recompute_tenant_from_crdt(&k);
        }

        state
    }

    fn parsed_bootstrap_keys(&self) -> BTreeMap<String, u64> {
        let mut out = BTreeMap::new();
        for entry in &self.cfg.bootstrap_api_keys {
            let entry = entry.trim();
            if entry.is_empty() {
                continue;
            }
            let (k, c) = match entry.split_once(':') {
                Some((k, c)) => (
                    k.trim().to_string(),
                    c.trim().parse::<u64>().unwrap_or(1_000_000),
                ),
                None => (entry.to_string(), 10_000_000),
            };
            if !k.is_empty() {
                out.insert(k, c);
            }
        }
        out
    }

    /// Generates a deterministic, secret-keyed API key for `wallet` so all peers sharing
    /// `HOLO_FEE_PAYER_SEED_HEX` converge to the exact same `sessionToken` for new wallets
    /// without allowing external parties to predict keys from public addresses.
    pub fn deterministic_api_key_for_wallet(&self, wallet: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"holosol-x402-apikey-v1:");
        hasher.update(self.fee_payer_key.to_bytes());
        hasher.update(b":");
        hasher.update(wallet.as_bytes());
        let digest = hasher.finalize();
        format!("hk_x402_{}", hex::encode(&digest[..16]))
    }

    pub fn load_snapshot(&self) {
        let p = Path::new(&self.cfg.state_path);
        if !p.exists() {
            return;
        }
        match std::fs::read(p)
            .ok()
            .and_then(|b| serde_json::from_slice::<PersistedSnapshot>(&b).ok())
        {
            Some(snap) => {
                let mut tenant_spent_sum: u64 = 0;
                for t in &snap.tenants {
                    tenant_spent_sum = tenant_spent_sum.saturating_add(t.total_credits_spent);
                    self.tenants.insert(t.api_key.clone(), t.clone());
                }
                for (w, k) in snap.wallet_to_key {
                    self.wallet_to_key.insert(w, k);
                }
                for vc in snap.voucher_channels {
                    self.voucher_channels.insert(vc.channel_pda.clone(), vc);
                }
                for dn in snap.dedicated_nodes {
                    self.dedicated_nodes.insert(dn.node_id.clone(), dn);
                }
                for (tx, ts) in snap.settled_txs {
                    self.settled_txs.insert(tx, ts);
                }

                let has_crdt_state = !snap.credit_grants.is_empty() || !snap.spend_by_node.is_empty();
                if has_crdt_state {
                    for (gid, grant) in snap.credit_grants {
                        self.credit_grants.insert(gid, grant);
                    }
                    for (api_key, node_map) in snap.spend_by_node {
                        self.spend_by_node.insert(api_key, node_map);
                    }
                    // Ensure any pre-CRDT tenant without a grant still gets a legacy backfill
                    let bootstrap_keys = self.parsed_bootstrap_keys();
                    let granted_keys: HashSet<String> = self
                        .credit_grants
                        .iter()
                        .map(|e| e.value().api_key.clone())
                        .collect();
                    for t in &snap.tenants {
                        if !granted_keys.contains(&t.api_key) {
                            self.seed_legacy_crdt_for_tenant(t, &bootstrap_keys);
                        }
                    }
                } else {
                    // Seamless upgrade from pre-CRDT `holo-gw-state.json` snapshot:
                    // preserve every existing paid session balance & spend without doubling bootstrap keys!
                    let bootstrap_keys = self.parsed_bootstrap_keys();
                    for t in &snap.tenants {
                        self.seed_legacy_crdt_for_tenant(t, &bootstrap_keys);
                    }
                }

                if let Some(m) = snap.metrics {
                    self.metrics
                        .total_http_requests
                        .store(m.total_http_requests, Ordering::Relaxed);
                    self.metrics
                        .total_ws_connections
                        .store(m.total_ws_connections, Ordering::Relaxed);
                    self.metrics
                        .total_402_challenges
                        .store(m.total_402_challenges, Ordering::Relaxed);
                    self.metrics
                        .total_x402_settlements
                        .store(m.total_x402_settlements, Ordering::Relaxed);
                    self.metrics
                        .total_cache_hits
                        .store(m.total_cache_hits, Ordering::Relaxed);
                    self.metrics
                        .total_plane1_leaf
                        .store(m.total_plane1_leaf, Ordering::Relaxed);
                    self.metrics
                        .total_plane2_indexer
                        .store(m.total_plane2_indexer, Ordering::Relaxed);
                    self.metrics
                        .total_plane3_archive
                        .store(m.total_plane3_archive, Ordering::Relaxed);
                    self.metrics
                        .archival_overflow_requests_total
                        .store(m.archival_overflow_requests_total, Ordering::Relaxed);
                    self.metrics
                        .archival_overflow_hits_total
                        .store(m.archival_overflow_hits_total, Ordering::Relaxed);
                    self.metrics
                        .total_plane4_sendtx
                        .store(m.total_plane4_sendtx, Ordering::Relaxed);
                    self.metrics
                        .total_evm_requests
                        .store(m.total_evm_requests, Ordering::Relaxed);
                    self.metrics
                        .total_evm_cache_hits
                        .store(m.total_evm_cache_hits, Ordering::Relaxed);
                    let local_spent = if has_crdt_state {
                        m.total_credits_spent
                    } else {
                        m.total_credits_spent.max(tenant_spent_sum)
                    };
                    self.metrics
                        .total_credits_spent
                        .store(local_spent, Ordering::Relaxed);
                    self.metrics
                        .x402_usdc_micro_settled
                        .store(m.x402_usdc_micro_settled, Ordering::Relaxed);
                    self.metrics
                        .x402_sol_lamports_settled
                        .store(m.x402_sol_lamports_settled, Ordering::Relaxed);
                    self.metrics.set_noflowers_wei_settled(
                        m.x402_noflowers_wei_settled.parse::<u128>().unwrap_or(0),
                    );
                    self.metrics
                        .tip_credits_minted
                        .store(m.tip_credits_minted, Ordering::Relaxed);
                    self.metrics
                        .dedicated_nodes_revenue_micro_usdc
                        .store(m.dedicated_nodes_revenue_micro_usdc, Ordering::Relaxed);
                    if m.started_at_unix > 0 {
                        self.metrics
                            .started_at_unix
                            .store(m.started_at_unix, Ordering::Relaxed);
                    }
                } else if tenant_spent_sum > 0 {
                    self.metrics
                        .total_credits_spent
                        .store(tenant_spent_sum, Ordering::Relaxed);
                }

                let all_keys: Vec<String> = self
                    .tenants
                    .iter()
                    .map(|e| e.key().clone())
                    .collect();
                for k in all_keys {
                    self.recompute_tenant_from_crdt(&k);
                }

                info!(
                    path = %self.cfg.state_path,
                    tenants = self.tenants.len(),
                    grants = self.credit_grants.len(),
                    "loaded persisted holo-gw state"
                );
            }
            None => warn!(path = %self.cfg.state_path, "failed to parse existing state snapshot"),
        }
    }

    fn seed_legacy_crdt_for_tenant(
        &self,
        t: &TenantRecord,
        bootstrap_keys: &BTreeMap<String, u64>,
    ) {
        let total_historical_granted = t.credits.saturating_add(t.total_credits_spent);
        if let Some(&boot_amt) = bootstrap_keys.get(&t.api_key) {
            self.credit_grants
                .entry(format!("bootstrap:{}", t.api_key))
                .or_insert_with(|| CreditGrant {
                    api_key: t.api_key.clone(),
                    wallet: t.owner_wallet.clone(),
                    credits: boot_amt,
                    created_at: t.created_at_unix,
                });
            if total_historical_granted > boot_amt {
                self.credit_grants.insert(
                    format!("legacy:{}:{}", self.cfg.node_id, t.api_key),
                    CreditGrant {
                        api_key: t.api_key.clone(),
                        wallet: t.owner_wallet.clone(),
                        credits: total_historical_granted - boot_amt,
                        created_at: t.created_at_unix,
                    },
                );
            }
        } else {
            self.credit_grants.insert(
                format!("legacy:{}:{}", self.cfg.node_id, t.api_key),
                CreditGrant {
                    api_key: t.api_key.clone(),
                    wallet: t.owner_wallet.clone(),
                    credits: total_historical_granted,
                    created_at: t.created_at_unix,
                },
            );
        }
        if t.total_credits_spent > 0 {
            let mut spends = self.spend_by_node.entry(t.api_key.clone()).or_default();
            let entry = spends.entry(self.cfg.node_id.clone()).or_insert(0);
            *entry = (*entry).max(t.total_credits_spent);
        }
    }

    pub fn save_snapshot(&self) {
        let m = &self.metrics;
        let persisted_metrics = PersistedMetrics {
            total_http_requests: m.total_http_requests.load(Ordering::Relaxed),
            total_ws_connections: m.total_ws_connections.load(Ordering::Relaxed),
            total_402_challenges: m.total_402_challenges.load(Ordering::Relaxed),
            total_x402_settlements: m.total_x402_settlements.load(Ordering::Relaxed),
            total_cache_hits: m.total_cache_hits.load(Ordering::Relaxed),
            total_plane1_leaf: m.total_plane1_leaf.load(Ordering::Relaxed),
            total_plane2_indexer: m.total_plane2_indexer.load(Ordering::Relaxed),
            total_plane3_archive: m.total_plane3_archive.load(Ordering::Relaxed),
            archival_overflow_requests_total: m
                .archival_overflow_requests_total
                .load(Ordering::Relaxed),
            archival_overflow_hits_total: m.archival_overflow_hits_total.load(Ordering::Relaxed),
            total_plane4_sendtx: m.total_plane4_sendtx.load(Ordering::Relaxed),
            total_evm_requests: m.total_evm_requests.load(Ordering::Relaxed),
            total_evm_cache_hits: m.total_evm_cache_hits.load(Ordering::Relaxed),
            total_credits_spent: m.total_credits_spent.load(Ordering::Relaxed),
            x402_usdc_micro_settled: m.x402_usdc_micro_settled.load(Ordering::Relaxed),
            x402_sol_lamports_settled: m.x402_sol_lamports_settled.load(Ordering::Relaxed),
            x402_noflowers_wei_settled: m.noflowers_wei_settled().to_string(),
            tip_credits_minted: m.tip_credits_minted.load(Ordering::Relaxed),
            dedicated_nodes_revenue_micro_usdc: m
                .dedicated_nodes_revenue_micro_usdc
                .load(Ordering::Relaxed),
            started_at_unix: m.started_at_unix.load(Ordering::Relaxed),
        };
        let snap = PersistedSnapshot {
            tenants: self.tenants.iter().map(|e| e.value().clone()).collect(),
            wallet_to_key: self
                .wallet_to_key
                .iter()
                .map(|e| (e.key().clone(), e.value().clone()))
                .collect(),
            voucher_channels: self
                .voucher_channels
                .iter()
                .map(|e| e.value().clone())
                .collect(),
            dedicated_nodes: self
                .dedicated_nodes
                .iter()
                .map(|e| e.value().clone())
                .collect(),
            settled_txs: self
                .settled_txs
                .iter()
                .map(|e| (e.key().clone(), *e.value()))
                .collect(),
            credit_grants: self
                .credit_grants
                .iter()
                .map(|e| (e.key().clone(), e.value().clone()))
                .collect(),
            spend_by_node: self
                .spend_by_node
                .iter()
                .map(|e| (e.key().clone(), e.value().clone()))
                .collect(),
            metrics: Some(persisted_metrics),
        };
        if let Ok(bytes) = serde_json::to_vec_pretty(&snap) {
            let tmp = format!("{}.tmp", self.cfg.state_path);
            if std::fs::write(&tmp, &bytes).is_ok() {
                let _ = std::fs::rename(&tmp, &self.cfg.state_path);
            }
        }
    }

    fn add_local_spend(&self, api_key: &str, amount: u64) {
        if amount == 0 {
            return;
        }
        let mut entry = self.spend_by_node.entry(api_key.to_string()).or_default();
        let slot = entry.entry(self.cfg.node_id.clone()).or_insert(0);
        *slot = slot.saturating_add(amount);
    }

    fn sub_local_spend(&self, api_key: &str, amount: u64) {
        if amount == 0 {
            return;
        }
        if let Some(mut entry) = self.spend_by_node.get_mut(api_key)
            && let Some(slot) = entry.get_mut(&self.cfg.node_id)
        {
            *slot = slot.saturating_sub(amount);
        }
    }

    /// Recomputes `tenants[api_key].credits` and `.total_credits_spent` from the PN-Counter CRDT:
    /// `credits = sum(credit_grants[api_key]) - sum(spend_by_node[api_key].values())`.
    pub fn recompute_tenant_from_crdt(&self, api_key: &str) -> u64 {
        let mut total_granted: u64 = 0;
        let mut wallet_opt: Option<String> = None;
        let mut earliest_created: Option<i64> = None;

        for g in self.credit_grants.iter() {
            let grant = g.value();
            if grant.api_key == api_key {
                total_granted = total_granted.saturating_add(grant.credits);
                if wallet_opt.is_none() && grant.wallet.is_some() {
                    wallet_opt = grant.wallet.clone();
                }
                earliest_created = Some(match earliest_created {
                    Some(prev) => prev.min(grant.created_at),
                    None => grant.created_at,
                });
            }
        }

        let total_spent: u64 = self
            .spend_by_node
            .get(api_key)
            .map(|m| m.values().copied().fold(0u64, u64::saturating_add))
            .unwrap_or(0);
        let new_balance = total_granted.saturating_sub(total_spent);
        let now = chrono::Utc::now().timestamp();

        let mut rec = self
            .tenants
            .entry(api_key.to_string())
            .or_insert_with(|| TenantRecord {
                api_key: api_key.to_string(),
                owner_wallet: wallet_opt.clone(),
                credits: new_balance,
                total_requests: 0,
                total_credits_spent: total_spent,
                dedicated_leaf_http: None,
                dedicated_leaf_ws: None,
                dedicated_evm_http: BTreeMap::new(),
                dedicated_node_id: None,
                created_at_unix: earliest_created.unwrap_or(now),
            });
        rec.credits = new_balance;
        rec.total_credits_spent = total_spent;
        if rec.owner_wallet.is_none() && wallet_opt.is_some() {
            rec.owner_wallet = wallet_opt;
        }
        new_balance
    }

    /// Idempotently grants `grant_credits` to `wallet` under `grant_id`, records any `inline_spend`
    /// under this node's CRDT spend counter, recomputes the live balance, and saves snapshot.
    /// Returns `(api_key, new_balance)`.
    pub fn credit_wallet_with_grant(
        &self,
        grant_id: impl Into<String>,
        wallet: &str,
        grant_credits: u64,
        inline_spend: u64,
    ) -> (String, u64) {
        let now = chrono::Utc::now().timestamp();
        let api_key = if let Some(existing) = self.wallet_to_key.get(wallet) {
            existing.value().clone()
        } else {
            let new_key = self.deterministic_api_key_for_wallet(wallet);
            self.wallet_to_key
                .insert(wallet.to_string(), new_key.clone());
            new_key
        };

        self.credit_grants
            .entry(grant_id.into())
            .or_insert_with(|| CreditGrant {
                api_key: api_key.clone(),
                wallet: Some(wallet.to_string()),
                credits: grant_credits,
                created_at: now,
            });

        if inline_spend > 0 {
            self.add_local_spend(&api_key, inline_spend);
            self.metrics
                .total_credits_spent
                .fetch_add(inline_spend, Ordering::Relaxed);
        }

        let bal = self.recompute_tenant_from_crdt(&api_key);
        if inline_spend > 0
            && let Some(mut rec) = self.tenants.get_mut(&api_key)
        {
            rec.total_requests = rec.total_requests.saturating_add(1);
        }
        self.save_snapshot();
        (api_key, bal)
    }

    /// Credits a wallet (or creates a deterministic session API key if none exists yet). Returns `(api_key, new_balance)`.
    pub fn credit_wallet(&self, wallet: &str, credits: u64) -> (String, u64) {
        let grant_id = format!(
            "grant:{}:{}",
            self.cfg.node_id,
            uuid::Uuid::new_v4().simple()
        );
        self.credit_wallet_with_grant(grant_id, wallet, credits, 0)
    }

    /// Grants credits directly to a specific `api_key` (e.g. `POST /admin/keys`), persisting in the CRDT.
    pub fn grant_api_key_credits(
        &self,
        grant_id: impl Into<String>,
        api_key: &str,
        owner_wallet: Option<String>,
        credits: u64,
    ) -> TenantRecord {
        let now = chrono::Utc::now().timestamp();
        self.credit_grants
            .entry(grant_id.into())
            .or_insert_with(|| CreditGrant {
                api_key: api_key.to_string(),
                wallet: owner_wallet.clone(),
                credits,
                created_at: now,
            });
        if let Some(ref w) = owner_wallet {
            self.wallet_to_key.insert(w.clone(), api_key.to_string());
        }
        self.recompute_tenant_from_crdt(api_key);
        self.save_snapshot();
        self.tenants
            .get(api_key)
            .map(|r| r.value().clone())
            .expect("tenant created by recompute_tenant_from_crdt")
    }

    /// Atomically debits `cost` credits from `api_key`. Returns `Ok(remaining)` or `Err(current_balance)`.
    pub fn try_debit(&self, api_key: &str, cost: u64) -> Result<u64, u64> {
        let Some(mut rec) = self.tenants.get_mut(api_key) else {
            return Err(0);
        };
        if rec.credits < cost {
            return Err(rec.credits);
        }
        rec.credits -= cost;
        rec.total_requests += 1;
        rec.total_credits_spent += cost;
        let rem = rec.credits;
        drop(rec);
        self.add_local_spend(api_key, cost);
        self.metrics
            .total_credits_spent
            .fetch_add(cost, Ordering::Relaxed);
        self.site_keys.after_debit(api_key, rem);
        Ok(rem)
    }

    /// Reconciles post-execution dynamic cost (`actual_cost`) vs `pre_reserved` admission floor.
    /// Keeps `tenants`, `spend_by_node[api_key][node_id]`, and local `metrics.total_credits_spent` in lockstep.
    pub fn reconcile_execution_cost(
        &self,
        api_key: &str,
        pre_reserved: u64,
        actual_cost: u64,
    ) -> u64 {
        if actual_cost > pre_reserved {
            let extra = actual_cost - pre_reserved;
            let mut take = 0u64;
            let mut rem = 0u64;
            if let Some(mut rec) = self.tenants.get_mut(api_key) {
                take = extra.min(rec.credits);
                rec.credits -= take;
                rec.total_credits_spent += take;
                rem = rec.credits;
            }
            if take > 0 {
                self.add_local_spend(api_key, take);
                self.metrics
                    .total_credits_spent
                    .fetch_add(take, Ordering::Relaxed);
            }
            rem
        } else {
            let refund = pre_reserved - actual_cost;
            let mut rem = 0u64;
            if let Some(mut rec) = self.tenants.get_mut(api_key) {
                rec.credits += refund;
                rec.total_credits_spent = rec.total_credits_spent.saturating_sub(refund);
                rem = rec.credits;
            }
            if refund > 0 {
                self.sub_local_spend(api_key, refund);
                self.metrics.sub_credits_spent(refund);
            }
            rem
        }
    }

    /// Exports CRDT session, credit grant, per-node spend, replay-protection, and voucher state
    /// for active-active peer replication. Intentionally excludes local `metrics` so each node
    /// reports strictly its own locally settled revenue and `/api/fleet-stats` never double-counts.
    pub fn export_peer_sync(&self) -> PeerSyncPayload {
        PeerSyncPayload {
            source_node_id: self.cfg.node_id.clone(),
            exported_at_unix: chrono::Utc::now().timestamp(),
            credit_grants: self
                .credit_grants
                .iter()
                .map(|e| (e.key().clone(), e.value().clone()))
                .collect(),
            spend_by_node: self
                .spend_by_node
                .iter()
                .map(|e| (e.key().clone(), e.value().clone()))
                .collect(),
            wallet_to_key: self
                .wallet_to_key
                .iter()
                .map(|e| (e.key().clone(), e.value().clone()))
                .collect(),
            settled_txs: self
                .settled_txs
                .iter()
                .map(|e| (e.key().clone(), *e.value()))
                .collect(),
            voucher_channels: self
                .voucher_channels
                .iter()
                .map(|e| e.value().clone())
                .collect(),
            dedicated_nodes: self
                .dedicated_nodes
                .iter()
                .map(|e| e.value().clone())
                .collect(),
        }
    }

    /// Commutatively & idempotently merges an incoming peer CRDT payload into local state.
    /// NEVER mutates local `self.metrics`. Returns `true` if any replicated state changed.
    pub fn merge_peer_sync(&self, incoming: PeerSyncPayload) -> bool {
        let mut changed = false;
        let mut dirty_keys: HashSet<String> = HashSet::new();
        let mut wallet_candidates: Vec<(String, String)> = incoming.wallet_to_key;

        // 1. G-Set union of idempotent credit_grants
        for (grant_id, grant) in incoming.credit_grants {
            if let Some(ref w) = grant.wallet {
                wallet_candidates.push((w.clone(), grant.api_key.clone()));
            }
            if !self.credit_grants.contains_key(&grant_id) {
                dirty_keys.insert(grant.api_key.clone());
                self.credit_grants.insert(grant_id, grant);
                changed = true;
            }
        }

        // 2. Per-node G-Counter max of spend_by_node
        for (api_key, peer_spends) in incoming.spend_by_node {
            let mut local_map = self.spend_by_node.entry(api_key.clone()).or_default();
            for (node_id, spent) in peer_spends {
                let slot = local_map.entry(node_id).or_insert(0);
                if spent > *slot {
                    *slot = spent;
                    dirty_keys.insert(api_key.clone());
                    changed = true;
                }
            }
        }

        // 3. Recompute affected tenants cleanly from CRDT grants & spends
        for api_key in dirty_keys {
            self.recompute_tenant_from_crdt(&api_key);
        }

        // 4. Merge wallet_to_key cleanly: both old & new api_keys stay valid in `tenants`,
        //    and `wallet_to_key` deterministically converges on (largest balance, newest created_at, key).
        for (wallet, candidate_key) in wallet_candidates {
            if !self.tenants.contains_key(&candidate_key) {
                self.recompute_tenant_from_crdt(&candidate_key);
            }
            let current = self.wallet_to_key.get(&wallet).map(|v| v.value().clone());
            match current {
                None => {
                    self.wallet_to_key.insert(wallet, candidate_key);
                    changed = true;
                }
                Some(existing_key) if existing_key != candidate_key => {
                    let score = |k: &str| -> (u64, i64, String) {
                        self.tenants
                            .get(k)
                            .map(|t| (t.credits, t.created_at_unix, t.api_key.clone()))
                            .unwrap_or((0, 0, k.to_string()))
                    };
                    if score(&candidate_key) > score(&existing_key) {
                        self.wallet_to_key.insert(wallet, candidate_key);
                        changed = true;
                    }
                }
                Some(_) => {}
            }
        }

        // 5. G-Set union of settled_txs (cross-node double-redemption prevention!)
        for (tx_id, ts) in incoming.settled_txs {
            if !self.settled_txs.contains_key(&tx_id) {
                self.settled_txs.insert(tx_id, ts);
                changed = true;
            }
        }

        // 6. Max-register per channel_pda for voucher_channels
        for vc in incoming.voucher_channels {
            match self.voucher_channels.get_mut(&vc.channel_pda) {
                Some(mut existing) => {
                    if vc.highest_seq > existing.highest_seq
                        || (vc.highest_seq == existing.highest_seq
                            && vc.latest_cumulative > existing.latest_cumulative)
                    {
                        let max_settled = existing.settled_cumulative.max(vc.settled_cumulative);
                        existing.highest_seq = vc.highest_seq;
                        existing.latest_cumulative = vc.latest_cumulative;
                        existing.latest_voucher = vc.latest_voucher;
                        existing.settled_cumulative = max_settled;
                        changed = true;
                    } else if vc.settled_cumulative > existing.settled_cumulative {
                        existing.settled_cumulative = vc.settled_cumulative;
                        changed = true;
                    }
                }
                None => {
                    self.voucher_channels.insert(vc.channel_pda.clone(), vc);
                    changed = true;
                }
            }
        }

        // 7. Replicate dedicated node bindings
        for dn in incoming.dedicated_nodes {
            let should_insert = match self.dedicated_nodes.get(&dn.node_id) {
                None => true,
                Some(cur) => cur.status != "active" && dn.status == "active",
            };
            if should_insert {
                self.dedicated_nodes.insert(dn.node_id.clone(), dn);
                changed = true;
            }
        }

        if changed {
            self.save_snapshot();
        }
        changed
    }

    /// Immediately pushes local CRDT state to all configured peers with a short 600ms timeout
    /// (called right after `verify_and_settle` so the customer's next request never 402s on another node).
    pub async fn push_sync_to_peers(&self) {
        let peers: Vec<String> = self
            .cfg
            .peer_urls
            .iter()
            .map(|u| u.trim().trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty())
            .collect();
        if peers.is_empty() {
            return;
        }
        let payload = self.export_peer_sync();
        let futs = peers.into_iter().map(|peer| {
            let url = format!("{peer}/internal/sync");
            let payload_ref = &payload;
            async move {
                match self
                    .http
                    .post(&url)
                    .bearer_auth(&self.cfg.admin_secret)
                    .timeout(Duration::from_millis(600))
                    .json(payload_ref)
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        if let Ok(peer_reply) = resp.json::<PeerSyncPayload>().await {
                            self.merge_peer_sync(peer_reply);
                        }
                    }
                    Ok(resp) => {
                        warn!(peer = %url, status = %resp.status(), "peer sync push rejected");
                    }
                    Err(e) => {
                        warn!(peer = %url, error = %e, "peer sync push failed (non-fatal)");
                    }
                }
            }
        });
        join_all(futs).await;
    }

    /// Background active-active CRDT sync loop: every 5s pulls `GET /internal/sync` and pushes
    /// `POST /internal/sync` across all configured `HOLO_PEER_URLS`.
    pub fn spawn_peer_sync_loop(self: Arc<Self>) {
        let peers: Vec<String> = self
            .cfg
            .peer_urls
            .iter()
            .map(|u| u.trim().trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty())
            .collect();
        if peers.is_empty() {
            return;
        }
        tokio::spawn(async move {
            loop {
                for peer in &peers {
                    let url = format!("{peer}/internal/sync");
                    // 1. Pull peer state
                    match self
                        .http
                        .get(&url)
                        .bearer_auth(&self.cfg.admin_secret)
                        .timeout(Duration::from_secs(2))
                        .send()
                        .await
                    {
                        Ok(resp) if resp.status().is_success() => {
                            if let Ok(incoming) = resp.json::<PeerSyncPayload>().await {
                                self.merge_peer_sync(incoming);
                            }
                        }
                        Ok(resp) => {
                            warn!(peer = %url, status = %resp.status(), "peer sync pull HTTP error");
                        }
                        Err(e) => {
                            warn!(peer = %url, error = %e, "peer sync pull unreachable");
                        }
                    }

                    // 2. Push local state
                    let payload = self.export_peer_sync();
                    match self
                        .http
                        .post(&url)
                        .bearer_auth(&self.cfg.admin_secret)
                        .timeout(Duration::from_secs(2))
                        .json(&payload)
                        .send()
                        .await
                    {
                        Ok(resp) if resp.status().is_success() => {
                            if let Ok(reply) = resp.json::<PeerSyncPayload>().await {
                                self.merge_peer_sync(reply);
                            }
                        }
                        Ok(resp) => {
                            warn!(peer = %url, status = %resp.status(), "peer sync push HTTP error");
                        }
                        Err(e) => {
                            warn!(peer = %url, error = %e, "peer sync push unreachable");
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
    }

    /// Selects a healthy Plane 1 leaf node (or tenant's pinned dedicated leaf if provisioned!).
    pub fn pick_leaf_http(&self, api_key: Option<&str>) -> String {
        if let Some(k) = api_key
            && let Some(rec) = self.tenants.get(k)
            && let Some(dedicated) = &rec.dedicated_leaf_http
        {
            return dedicated.clone();
        }
        let max_slot = self
            .leaf_health
            .iter()
            .filter(|e| e.healthy)
            .map(|e| e.slot)
            .max()
            .unwrap_or(0);

        let candidates: Vec<String> = self
            .leaf_health
            .iter()
            .filter(|e| {
                e.healthy && (max_slot == 0 || max_slot.saturating_sub(e.slot) <= self.cfg.max_slot_lag)
            })
            .map(|e| e.http_url.clone())
            .collect();

        if candidates.is_empty() {
            return self
                .cfg
                .leaf_urls
                .first()
                .cloned()
                .unwrap_or_else(|| "http://127.0.0.1:8899".into());
        }
        let idx = self.rr_counter.fetch_add(1, Ordering::Relaxed) % candidates.len();
        candidates[idx].clone()
    }

    /// Returns ordered leaf URLs (primary healthy leaf first, followed by remaining configured leaves)
    /// so `router.rs` can immediately fail over on HTTP 429 / 5xx without dropping a single call.
    pub fn leaf_http_failover_chain(&self, api_key: Option<&str>) -> Vec<String> {
        let mut out = Vec::new();
        let primary = self.pick_leaf_http(api_key);
        out.push(primary.clone());
        let mut healthy_others: Vec<(usize, String)> = self
            .leaf_health
            .iter()
            .filter(|e| e.healthy && e.http_url != primary)
            .map(|e| (*e.key(), e.http_url.clone()))
            .collect();
        healthy_others.sort_by_key(|(idx, _)| *idx);
        for (_, u) in healthy_others {
            if !out.contains(&u) {
                out.push(u);
            }
        }
        for u in &self.cfg.leaf_urls {
            let trimmed = u.trim().to_string();
            if !trimmed.is_empty() && !out.contains(&trimmed) {
                out.push(trimmed);
            }
        }
        out
    }

    pub fn pick_leaf_ws(&self, api_key: Option<&str>) -> String {
        if let Some(k) = api_key
            && let Some(rec) = self.tenants.get(k)
            && let Some(dedicated) = &rec.dedicated_leaf_ws
        {
            return dedicated.clone();
        }
        let max_slot = self
            .leaf_health
            .iter()
            .filter(|e| e.healthy)
            .map(|e| e.slot)
            .max()
            .unwrap_or(0);

        let candidates: Vec<String> = self
            .leaf_health
            .iter()
            .filter(|e| {
                e.healthy && (max_slot == 0 || max_slot.saturating_sub(e.slot) <= self.cfg.max_slot_lag)
            })
            .map(|e| e.ws_url.clone())
            .collect();

        if candidates.is_empty() {
            return self
                .cfg
                .leaf_ws_urls
                .first()
                .cloned()
                .unwrap_or_else(|| "ws://127.0.0.1:8900".into());
        }
        let idx = self.rr_counter.fetch_add(1, Ordering::Relaxed) % candidates.len();
        candidates[idx].clone()
    }

    /// Resolves the upstream EVM JSON-RPC URL for `chain`, preferring any dedicated Cherry node
    /// bound to `api_key` before falling back to the configured shared `HOLO_EVM_UPSTREAMS` pool.
    pub fn pick_evm_upstream(&self, chain: &str, api_key: Option<&str>) -> Option<String> {
        if let Some(k) = api_key
            && let Some(rec) = self.tenants.get(k)
            && let Some(dedicated) = rec.dedicated_evm_http.get(chain)
        {
            return Some(dedicated.clone());
        }
        self.evm_upstreams.get(chain).cloned()
    }

    /// Parses and deduplicates archival overflow endpoints once at startup, rejecting
    /// duplicates and self-references to leaves or the public gateway URL.
    ///
    /// Full-history fallbacks are tried in order. When none are set, the indexer fallbacks are used, so a
    /// node never answers from its own pruned ledger alone.
    fn build_archival_providers(cfg: &GwConfig) -> Vec<ArchivalProvider> {
        let mut forbidden: HashSet<String> = HashSet::new();
        for leaf in &cfg.leaf_urls {
            forbidden.insert(crate::config::normalize_endpoint_identity(leaf));
        }
        forbidden.insert(crate::config::normalize_endpoint_identity(&cfg.public_url));

        let mut providers = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let full_fallbacks = if cfg.archival_fallback_rpc_url.iter().any(|u| !u.trim().is_empty()) {
            &cfg.archival_fallback_rpc_url
        } else {
            &cfg.indexer_fallback_urls
        };
        let candidates = cfg
            .old_faithful_rpc_url
            .iter()
            .map(|u| (ArchivalTier::OldFaithful, "old-faithful", u))
            .chain(
                full_fallbacks
                    .iter()
                    .map(|u| (ArchivalTier::FullArchivalFallback, "archival-fallback", u)),
            );
        for (tier, label, raw) in candidates {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let norm = crate::config::normalize_endpoint_identity(trimmed);
            if forbidden.contains(&norm) {
                warn!(
                    tier = label,
                    endpoint = %crate::config::redact_rpc_url(trimmed),
                    "ignoring archival overflow URL that points back at a leaf or this gateway"
                );
                continue;
            }
            if seen.insert(norm) {
                providers.push(ArchivalProvider {
                    tier,
                    label,
                    url: trimmed.to_string(),
                });
            }
        }
        providers
    }

    /// Returns a FRESH `firstAvailableBlock` for `leaf_http_url` (expires after `FIRST_AVAILABLE_BLOCK_MAX_AGE`).
    pub fn leaf_first_available_block(&self, leaf_http_url: &str) -> Option<u64> {
        self.leaf_health
            .iter()
            .find(|e| e.http_url == leaf_http_url)
            .and_then(|e| {
                let checked = e.first_available_block_checked_at?;
                if checked.elapsed() <= FIRST_AVAILABLE_BLOCK_MAX_AGE {
                    e.first_available_block
                } else {
                    None
                }
            })
    }

    /// Returns the last observed healthy slot tip for `leaf_http_url` (if > 0).
    pub fn leaf_slot(&self, leaf_http_url: &str) -> Option<u64> {
        self.leaf_health
            .iter()
            .find(|e| e.http_url == leaf_http_url && e.healthy && e.slot > 0)
            .map(|e| e.slot)
    }

    /// Probes every configured Plane 1 Solana leaf via `getHealth`, `getSlot`, and `getFirstAvailableBlock` concurrently.
    /// Marks a leaf `healthy = true` ONLY when `getHealth` returns `"ok"` AND its slot lag
    /// relative to the highest observed leaf slot is `<= max_slot_lag`.
    pub async fn probe_leaves_once(&self) {
        let slot_body = serde_json::json!({"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"processed"}]});
        let health_body = serde_json::json!({"jsonrpc":"2.0","id":2,"method":"getHealth"});
        let fab_body = serde_json::json!({"jsonrpc":"2.0","id":3,"method":"getFirstAvailableBlock"});
        let clock_body = serde_json::json!({"jsonrpc":"2.0","id":4,"method":"getAccountInfo","params":["SysvarC1ock11111111111111111111111111111111",{"encoding":"jsonParsed","commitment":"processed"}]});
        let count = self.cfg.leaf_urls.len();
        let mut results: Vec<(usize, bool, Option<u64>, Option<u64>, u64)> = Vec::with_capacity(count);

        for i in 0..count {
            let url = self.cfg.leaf_urls[i].clone();
            let t0 = Instant::now();
            let (health_res, slot_res, fab_res, clock_res) = tokio::join!(
                self.http
                    .post(&url)
                    .timeout(Duration::from_secs(3))
                    .json(&health_body)
                    .send(),
                self.http
                    .post(&url)
                    .timeout(Duration::from_secs(3))
                    .json(&slot_body)
                    .send(),
                self.http
                    .post(&url)
                    .timeout(Duration::from_secs(3))
                    .json(&fab_body)
                    .send(),
                self.http
                    .post(&url)
                    .timeout(Duration::from_secs(3))
                    .json(&clock_body)
                    .send(),
            );
            let rtt = t0.elapsed().as_millis() as u64;

            let health_ok = match health_res {
                Ok(r) if r.status().is_success() => r
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| {
                        v.get("result")
                            .and_then(|res| res.as_str())
                            .map(|s| s == "ok")
                    })
                    .unwrap_or(false),
                _ => false,
            };

            let slot_opt = match slot_res {
                Ok(r) if r.status().is_success() => r
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("result").and_then(|s| s.as_u64())),
                _ => None,
            };

            let fab_opt = match fab_res {
                Ok(r) if r.status().is_success() => r
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("result").and_then(|s| s.as_u64())),
                _ => None,
            };

            let chain_ts = match clock_res {
                Ok(r) if r.status().is_success() => r.json::<Value>().await.ok().and_then(|v| {
                    v.pointer("/result/value/data/parsed/info/unixTimestamp")
                        .and_then(|t| t.as_i64())
                }),
                _ => None,
            };
            let now_ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let clock_ok = leaf_clock_within(chain_ts, now_ts, self.cfg.max_clock_lag_secs);

            results.push((i, health_ok && clock_ok, slot_opt, fab_opt, rtt));
        }

        let max_slot = results
            .iter()
            .filter_map(|(_, _, slot, _, _)| *slot)
            .max()
            .unwrap_or(0);

        for (i, health_ok, slot_opt, fab_opt, rtt) in results {
            if let Some(mut h) = self.leaf_health.get_mut(&i) {
                h.last_checked = Instant::now();
                h.last_rtt_ms = rtt;
                if let Some(slot) = slot_opt {
                    h.slot = slot;
                }
                if let Some(fab) = fab_opt {
                    h.first_available_block = Some(fab);
                    h.first_available_block_checked_at = Some(Instant::now());
                } else if h
                    .first_available_block_checked_at
                    .map(|t| t.elapsed() > FIRST_AVAILABLE_BLOCK_MAX_AGE)
                    .unwrap_or(false)
                {
                    h.first_available_block = None;
                    h.first_available_block_checked_at = None;
                }
                let lag_ok = match slot_opt {
                    Some(slot) => {
                        max_slot == 0 || max_slot.saturating_sub(slot) <= self.cfg.max_slot_lag
                    }
                    None => false,
                };
                h.healthy = health_ok && lag_ok;
            }
        }
    }

    /// Polls local `holo-evm-archive` `/stats` so `GET /metrics` exposes live E8 shard telemetry.
    pub async fn probe_evm_archive_stats_once(&self) {
        let Some(ref base) = self.cfg.evm_archive_url else {
            return;
        };
        let url = format!("{}/stats", base.trim_end_matches('/'));
        if let Ok(resp) = self
            .http
            .get(&url)
            .timeout(Duration::from_secs(2))
            .send()
            .await
            && resp.status().is_success()
            && let Ok(val) = resp.json::<Value>().await
            && let Ok(mut guard) = self.evm_archive_stats.lock()
        {
            *guard = Some(val);
        }
    }

    pub fn evm_archive_stats_snapshot(&self) -> Option<Value> {
        self.evm_archive_stats
            .lock()
            .ok()
            .and_then(|g| g.clone())
    }

    /// Returns whether `chain` is supported either locally on this shard's `holo-evm-archive`
    /// or via configured `HOLO_EVM_UPSTREAMS`.
    pub fn supports_evm_chain(&self, chain: &str) -> bool {
        self.evm_local_chains.contains(chain) || self.evm_upstreams.contains_key(chain)
    }

    pub fn supported_evm_chains(&self) -> Vec<String> {
        let mut set: std::collections::BTreeSet<String> = self.evm_upstreams.keys().cloned().collect();
        for c in &self.evm_local_chains {
            set.insert(c.clone());
        }
        set.into_iter().collect()
    }

    /// Background task: probes every Plane 1 leaf every 2s for `getHealth` + `getSlot` & drains lagging nodes (> max_slot_lag).
    /// Also polls local `holo-evm-archive` stats every 4s and flushes metrics + tenant snapshot every 30s.
    pub fn spawn_health_loop(self: Arc<Self>) {
        tokio::spawn(async move {
            let mut ticks: u64 = 0;
            loop {
                self.probe_leaves_once().await;
                if ticks.is_multiple_of(2) {
                    self.probe_evm_archive_stats_once().await;
                }
                ticks = ticks.wrapping_add(1);
                if ticks.is_multiple_of(15) {
                    self.save_snapshot();
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, routing::post};
    use clap::Parser;
    use holo_common::rpc::JsonRpcRequest;
    use serde_json::json;

    async fn spawn_mock_solana_leaf(health_ok: bool, slot: u64) -> String {
        let app = Router::new().route(
            "/",
            post(move |Json(req): Json<JsonRpcRequest>| async move {
                match req.method.as_str() {
                    "getHealth" if health_ok => {
                        Json(json!({"jsonrpc": "2.0", "id": req.id, "result": "ok"}))
                    }
                    "getHealth" => Json(json!({
                        "jsonrpc": "2.0",
                        "id": req.id,
                        "error": {
                            "code": -32005,
                            "message": "Node is behind by 4200 slots",
                            "data": { "numSlotsBehind": 4200 }
                        }
                    })),
                    "getSlot" => Json(json!({"jsonrpc": "2.0", "id": req.id, "result": slot})),
                    _ => Json(json!({"jsonrpc": "2.0", "id": req.id, "result": null})),
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn single_leaf_health_probe_stays_unhealthy_while_agave_is_behind() {
        let lagging_url = spawn_mock_solana_leaf(false, 478_800_000).await;
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.leaf_urls = vec![lagging_url];
        cfg.state_path = format!(
            "/tmp/holo-gw-health-single-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);

        state.probe_leaves_once().await;
        let h = state.leaf_health.get(&0).unwrap();
        assert!(!h.healthy, "single leaf behind on getHealth must NOT be marked healthy");
        assert_eq!(h.slot, 478_800_000);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn multi_leaf_health_probe_requires_both_gethealth_ok_and_slot_lag_within_limit() {
        let tip_url = spawn_mock_solana_leaf(true, 478_900_100).await;
        let lag_url = spawn_mock_solana_leaf(true, 478_900_050).await; // 50 slots behind (> 8)
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.leaf_urls = vec![tip_url, lag_url];
        cfg.max_slot_lag = 8;
        cfg.state_path = format!(
            "/tmp/holo-gw-health-multi-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);

        state.probe_leaves_once().await;
        assert!(state.leaf_health.get(&0).unwrap().healthy);
        assert!(!state.leaf_health.get(&1).unwrap().healthy);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }
}

/// True when the leaf's on-chain Clock (unix seconds) is no more than
/// `max_lag_secs` behind wall time. An unreadable clock counts as fine, so a
/// failed sysvar read never drains a leaf on its own.
pub(crate) fn leaf_clock_within(chain_ts: Option<i64>, now_ts: i64, max_lag_secs: i64) -> bool {
    chain_ts
        .map(|t| now_ts.saturating_sub(t) <= max_lag_secs)
        .unwrap_or(true)
}

#[cfg(test)]
mod leaf_clock_tests {
    use super::leaf_clock_within;

    #[test]
    fn leaf_clock_lag_marks_far_behind_leaf_unhealthy() {
        let now = 1_800_000_000;
        assert!(leaf_clock_within(Some(now - 2), now, 90));
        assert!(leaf_clock_within(Some(now - 90), now, 90));
        assert!(!leaf_clock_within(Some(now - 7738), now, 90));
        assert!(leaf_clock_within(None, now, 90));
    }
}
