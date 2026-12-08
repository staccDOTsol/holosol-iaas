use crate::config::GwConfig;
use dashmap::DashMap;
use ed25519_dalek::SigningKey;
use holo_common::x402::BatchVoucher;
use moka::future::Cache;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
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

#[derive(Debug, Clone)]
pub struct LeafHealth {
    pub http_url: String,
    pub ws_url: String,
    pub healthy: bool,
    pub slot: u64,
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
    pub total_plane4_sendtx: AtomicU64,
    pub total_evm_requests: AtomicU64,
    pub total_evm_cache_hits: AtomicU64,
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

pub struct AppState {
    pub cfg: GwConfig,
    pub http: Client,
    pub fee_payer_key: SigningKey,
    pub fee_payer_pubkey: String,
    pub tenants: DashMap<String, TenantRecord>,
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
    /// Short-TTL cache for safe read-only JSON-RPC responses
    pub response_cache: Cache<String, CachedRpcBody>,
    /// Configured multi-chain EVM upstreams (`chain -> rpc_url`)
    pub evm_upstreams: BTreeMap<String, String>,
    /// Short-TTL & finalized-TTL cache for multi-chain EVM JSON-RPC responses
    pub evm_response_cache: Cache<String, CachedRpcBody>,
    pub metrics: GwMetrics,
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
            .tcp_nodelay(true)
            .timeout(Duration::from_secs(30))
            .build()
            .expect("reqwest client");

        let response_cache = Cache::builder()
            .max_capacity(50_000)
            .time_to_live(Duration::from_secs(65))
            .build();

        let evm_response_cache = Cache::builder()
            .max_capacity(50_000)
            .time_to_live(Duration::from_secs(65))
            .build();
        let evm_upstreams = cfg.parsed_evm_upstreams();
        let now_unix = chrono::Utc::now().timestamp();
        let metrics = GwMetrics::default();
        metrics.started_at_unix.store(now_unix, Ordering::Relaxed);

        let state = Arc::new(Self {
            cfg: cfg.clone(),
            http,
            fee_payer_key,
            fee_payer_pubkey,
            tenants: DashMap::new(),
            wallet_to_key: DashMap::new(),
            settled_txs: DashMap::new(),
            voucher_channels: DashMap::new(),
            ws_tickets: DashMap::new(),
            dedicated_nodes: DashMap::new(),
            leaf_health: DashMap::new(),
            rr_counter: AtomicUsize::new(0),
            response_cache,
            evm_upstreams,
            evm_response_cache,
            metrics,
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
                    last_rtt_ms: 0,
                    last_checked: Instant::now(),
                },
            );
        }

        // Load persisted snapshot if present
        state.load_snapshot();

        // Seed bootstrap API keys (e.g. for torosol.fun immediate Day-1 cutover)
        let now = chrono::Utc::now().timestamp();
        for entry in &cfg.bootstrap_api_keys {
            let entry = entry.trim();
            if entry.is_empty() {
                continue;
            }
            let (k, c) = match entry.split_once(':') {
                Some((k, c)) => (k.trim().to_string(), c.trim().parse::<u64>().unwrap_or(1_000_000)),
                None => (entry.to_string(), 10_000_000),
            };
            state.tenants.entry(k.clone()).or_insert(TenantRecord {
                api_key: k,
                owner_wallet: None,
                credits: c,
                total_requests: 0,
                total_credits_spent: 0,
                dedicated_leaf_http: None,
                dedicated_leaf_ws: None,
                dedicated_evm_http: BTreeMap::new(),
                dedicated_node_id: None,
                created_at_unix: now,
            });
        }

        state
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
                for t in snap.tenants {
                    tenant_spent_sum = tenant_spent_sum.saturating_add(t.total_credits_spent);
                    self.tenants.insert(t.api_key.clone(), t);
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
                        .total_plane4_sendtx
                        .store(m.total_plane4_sendtx, Ordering::Relaxed);
                    self.metrics
                        .total_evm_requests
                        .store(m.total_evm_requests, Ordering::Relaxed);
                    self.metrics
                        .total_evm_cache_hits
                        .store(m.total_evm_cache_hits, Ordering::Relaxed);
                    self.metrics.total_credits_spent.store(
                        m.total_credits_spent.max(tenant_spent_sum),
                        Ordering::Relaxed,
                    );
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
                info!(path = %self.cfg.state_path, tenants = self.tenants.len(), "loaded persisted holo-gw state");
            }
            None => warn!(path = %self.cfg.state_path, "failed to parse existing state snapshot"),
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
            metrics: Some(persisted_metrics),
        };
        if let Ok(bytes) = serde_json::to_vec_pretty(&snap) {
            let tmp = format!("{}.tmp", self.cfg.state_path);
            if std::fs::write(&tmp, &bytes).is_ok() {
                let _ = std::fs::rename(&tmp, &self.cfg.state_path);
            }
        }
    }

    /// Credits a wallet (or creates a new session API key if none exists yet). Returns `(api_key, new_balance)`.
    pub fn credit_wallet(&self, wallet: &str, credits: u64) -> (String, u64) {
        let now = chrono::Utc::now().timestamp();
        let api_key = if let Some(existing) = self.wallet_to_key.get(wallet) {
            existing.value().clone()
        } else {
            let new_key = format!("hk_x402_{}", uuid::Uuid::new_v4().simple());
            self.wallet_to_key
                .insert(wallet.to_string(), new_key.clone());
            new_key
        };

        let mut entry = self.tenants.entry(api_key.clone()).or_insert(TenantRecord {
            api_key: api_key.clone(),
            owner_wallet: Some(wallet.to_string()),
            credits: 0,
            total_requests: 0,
            total_credits_spent: 0,
            dedicated_leaf_http: None,
            dedicated_leaf_ws: None,
            dedicated_evm_http: BTreeMap::new(),
            dedicated_node_id: None,
            created_at_unix: now,
        });
        entry.credits = entry.credits.saturating_add(credits);
        let bal = entry.credits;
        drop(entry);
        self.save_snapshot();
        (api_key, bal)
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
        self.metrics
            .total_credits_spent
            .fetch_add(cost, Ordering::Relaxed);
        Ok(rem)
    }

    /// Records credits charged inline during an x402 settlement (bypassing `try_debit`).
    pub fn record_inline_spend(&self, api_key: &str, credits: u64) {
        if credits == 0 {
            return;
        }
        if let Some(mut rec) = self.tenants.get_mut(api_key) {
            rec.total_requests = rec.total_requests.saturating_add(1);
            rec.total_credits_spent = rec.total_credits_spent.saturating_add(credits);
        }
        self.metrics
            .total_credits_spent
            .fetch_add(credits, Ordering::Relaxed);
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

    /// Probes every configured Plane 1 Solana leaf via `getHealth` AND `getSlot` concurrently.
    /// Marks a leaf `healthy = true` ONLY when `getHealth` returns `"ok"` AND its slot lag
    /// relative to the highest observed leaf slot is `<= max_slot_lag`.
    pub async fn probe_leaves_once(&self) {
        let slot_body = serde_json::json!({"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"processed"}]});
        let health_body = serde_json::json!({"jsonrpc":"2.0","id":2,"method":"getHealth"});
        let count = self.cfg.leaf_urls.len();
        let mut results: Vec<(usize, bool, Option<u64>, u64)> = Vec::with_capacity(count);

        for i in 0..count {
            let url = self.cfg.leaf_urls[i].clone();
            let t0 = Instant::now();
            let (health_res, slot_res) = tokio::join!(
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

            results.push((i, health_ok, slot_opt, rtt));
        }

        let max_slot = results
            .iter()
            .filter_map(|(_, _, slot, _)| *slot)
            .max()
            .unwrap_or(0);

        for (i, health_ok, slot_opt, rtt) in results {
            if let Some(mut h) = self.leaf_health.get_mut(&i) {
                h.last_checked = Instant::now();
                h.last_rtt_ms = rtt;
                if let Some(slot) = slot_opt {
                    h.slot = slot;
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

    /// Background task: probes every Plane 1 leaf every 2s for `getHealth` + `getSlot` & drains lagging nodes (> max_slot_lag).
    /// Also periodically flushes metrics + tenant snapshot every 30s so counters survive restarts.
    pub fn spawn_health_loop(self: Arc<Self>) {
        tokio::spawn(async move {
            let mut ticks: u64 = 0;
            loop {
                self.probe_leaves_once().await;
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
