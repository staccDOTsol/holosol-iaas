use crate::config::GwConfig;
use dashmap::DashMap;
use ed25519_dalek::SigningKey;
use holo_common::x402::BatchVoucher;
use moka::future::Cache;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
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
    pub dedicated_node_id: Option<String>,
    pub created_at_unix: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DedicatedNodeRecord {
    pub node_id: String,
    pub cherry_server_id: Option<u64>,
    pub owner_api_key: String,
    pub owner_wallet: String,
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
    pub metrics: GwMetrics,
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedSnapshot {
    tenants: Vec<TenantRecord>,
    wallet_to_key: Vec<(String, String)>,
    voucher_channels: Vec<VoucherChannelState>,
    dedicated_nodes: Vec<DedicatedNodeRecord>,
    settled_txs: Vec<(String, i64)>,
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
            metrics: GwMetrics::default(),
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
                for t in snap.tenants {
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
                info!(path = %self.cfg.state_path, tenants = self.tenants.len(), "loaded persisted holo-gw state");
            }
            None => warn!(path = %self.cfg.state_path, "failed to parse existing state snapshot"),
        }
    }

    pub fn save_snapshot(&self) {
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
        Ok(rec.credits)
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

    /// Background task: probes every Plane 1 leaf every 2s for `getSlot` & drains lagging nodes (> max_slot_lag).
    pub fn spawn_health_loop(self: Arc<Self>) {
        tokio::spawn(async move {
            let body = serde_json::json!({"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"processed"}]});
            loop {
                let count = self.cfg.leaf_urls.len();
                for i in 0..count {
                    let url = self.cfg.leaf_urls[i].clone();
                    let t0 = Instant::now();
                    let res = self.http.post(&url).json(&body).send().await;
                    let rtt = t0.elapsed().as_millis() as u64;
                    if let Some(mut h) = self.leaf_health.get_mut(&i) {
                        h.last_checked = Instant::now();
                        h.last_rtt_ms = rtt;
                        match res {
                            Ok(r) if r.status().is_success() => {
                                if let Ok(v) = r.json::<Value>().await
                                    && let Some(slot) = v.get("result").and_then(|s| s.as_u64())
                                {
                                    h.healthy = true;
                                    h.slot = slot;
                                } else {
                                    h.healthy = false;
                                }
                            }
                            _ => {
                                h.healthy = false;
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }
}
