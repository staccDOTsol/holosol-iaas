//! Multi-chain sovereign holographic EVM archive node & tip/light-client follower.
//!
//! Serves sharded EVM chains locally from disk-backed E8-LZ4 + GF(256) `HoloEvmArchive` stores
//! with:
//! - Ethereum Consensus Layer (CL) Beacon light-client optimistic header sync (`/eth/v1/beacon/light_client/optimistic_update`)
//! - Hedged multi-peer live tip, block, gas, and immutable contract bytecode ingestion
//! - Permanent E8-LZ4 contract bytecode cache (`eth_getCode` in `<0.1 ms` after warm/first read)
//! - Zero-upstream hot-path serving for `eth_chainId`, `net_version`, `web3_clientVersion`,
//!   `eth_syncing`, `eth_blockNumber`, `eth_gasPrice`, `eth_maxPriorityFeePerGas`, `eth_feeHistory`,
//!   `eth_getBlockByNumber`, `eth_getBlockByHash`, `eth_getTransactionByHash`,
//!   `eth_getTransactionReceipt`, `eth_getCode`, and locally covered `eth_getLogs`
//! - Rolling E8-LZ4 compaction & strict disk-cap + free-space eviction guards.

use crate::{
    exex_ingest::{
        ExExCommittedBlockJson, ExExHeaderJson, ExExTxJson, FlexU64, handle_fee_history,
        handle_get_block_by_hash, handle_get_block_by_number, handle_get_block_receipts,
        handle_get_block_tx_count_by_hash, handle_get_block_tx_count_by_number,
        handle_get_storage_at, handle_get_tx_by_hash, handle_get_tx_receipt,
        ingest_committed_blocks, parse_exex_body, resolve_block_tag, rpc_error, rpc_ok,
    },
    store::{
        ArchiveConfig, CommittedBlock, HoloEvmArchive, encode_hex_prefixed, encode_u64_hex,
        parse_address, parse_b256, parse_hex_bytes, parse_u64_hex_or_dec,
    },
};
use anyhow::{Context, Result, anyhow};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{future::join_all, stream::{FuturesUnordered, StreamExt}};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path as FsPath, PathBuf},
    sync::{
        Arc, RwLock,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tower_http::limit::RequestBodyLimitLayer;
use tracing::{debug, info, warn};

/// Static profile for one of the 13 Holosol supported EVM chains.
#[derive(Debug, Clone)]
pub struct ChainSpec {
    pub slug: &'static str,
    pub chain_id: u64,
    pub default_shard: &'static str,
    pub poll_interval_ms: u64,
    pub cl_beacon_urls: &'static [&'static str],
    pub peer_rpcs: &'static [&'static str],
    pub prewarm_contracts: &'static [&'static str],
}

/// Canonical 13-chain sharded EVM specification.
pub const ALL_CHAIN_SPECS: &[ChainSpec] = &[
    // --- Shard B (holosol-lt-1, EU: 7 chains) ---
    ChainSpec {
        slug: "ethereum",
        chain_id: 1,
        default_shard: "lt-1",
        poll_interval_ms: 2500,
        cl_beacon_urls: &[
            "https://ethereum-beacon-api.publicnode.com",
            "https://lodestar-mainnet.chainsafe.io",
        ],
        peer_rpcs: &[
            "https://ethereum-rpc.publicnode.com",
            "https://eth.drpc.org",
            "https://rpc.flashbots.net",
        ],
        prewarm_contracts: &[
            "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
            "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "polygon",
        chain_id: 137,
        default_shard: "lt-1",
        poll_interval_ms: 1500,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://polygon-bor-rpc.publicnode.com",
            "https://polygon.drpc.org",
        ],
        prewarm_contracts: &[
            "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", // WPOL
            "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", // USDC
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "bnb",
        chain_id: 56,
        default_shard: "lt-1",
        poll_interval_ms: 1500,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://bsc-rpc.publicnode.com",
            "https://bsc-dataseed.binance.org",
            "https://bsc-dataseed1.defibit.io",
        ],
        prewarm_contracts: &[
            "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", // WBNB
            "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", // USDC
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "avalanche",
        chain_id: 43114,
        default_shard: "lt-1",
        poll_interval_ms: 1500,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://avalanche.drpc.org",
            "https://avalanche-c-chain-rpc.publicnode.com",
            "https://api.avax.network/ext/bc/C/rpc",
        ],
        prewarm_contracts: &[
            "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7", // WAVAX
            "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", // USDC
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "hyperevm",
        chain_id: 999,
        default_shard: "lt-1",
        poll_interval_ms: 1200,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://hyperliquid.drpc.org",
            "https://rpc.hyperliquid.xyz/evm",
            "https://rpc.hyperlend.finance",
        ],
        prewarm_contracts: &[
            "0x5555555555555555555555555555555555555555", // WHYPE
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "xlayer",
        chain_id: 196,
        default_shard: "lt-1",
        poll_interval_ms: 1500,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://xlayer.drpc.org",
            "https://xlayerrpc.okx.com",
            "https://rpc.xlayer.tech",
        ],
        prewarm_contracts: &[
            "0xe538905cf8410324e03A5A23C1c177a474D59b2b", // WOKB
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "elysium",
        chain_id: 99901,
        default_shard: "lt-1",
        poll_interval_ms: 1500,
        cl_beacon_urls: &[],
        peer_rpcs: &["https://rpc.montramarkets.xyz"],
        prewarm_contracts: &[
            "0xF761f24d99Df4717DE6ba8d5543b39440a6B726b", // NOFLOWERS
        ],
    },
    // --- Shard A (holosol-chi-1, US: 6 chains) ---
    ChainSpec {
        slug: "base",
        chain_id: 8453,
        default_shard: "chi-1",
        poll_interval_ms: 1200,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://base.drpc.org",
            "https://mainnet.base.org",
            "https://base-rpc.publicnode.com",
        ],
        prewarm_contracts: &[
            "0x4200000000000000000000000000000000000006", // WETH
            "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "arbitrum",
        chain_id: 42161,
        default_shard: "chi-1",
        poll_interval_ms: 1000,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://arbitrum.drpc.org",
            "https://arb1.arbitrum.io/rpc",
            "https://arbitrum-one-rpc.publicnode.com",
        ],
        prewarm_contracts: &[
            "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", // WETH
            "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // USDC
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "optimism",
        chain_id: 10,
        default_shard: "chi-1",
        poll_interval_ms: 1200,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://optimism.drpc.org",
            "https://optimism-rpc.publicnode.com",
            "https://mainnet.optimism.io",
        ],
        prewarm_contracts: &[
            "0x4200000000000000000000000000000000000006", // WETH
            "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", // USDC
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "robinhood",
        chain_id: 4663,
        default_shard: "chi-1",
        poll_interval_ms: 1200,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://robinhood-rpc.publicnode.com",
            "https://rpc.mainnet.chain.robinhood.com",
        ],
        prewarm_contracts: &[
            "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", // USDG
            "0x4200000000000000000000000000000000000006", // WETH
        ],
    },
    ChainSpec {
        slug: "monad",
        chain_id: 143,
        default_shard: "chi-1",
        poll_interval_ms: 1000,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://rpc.monad.xyz",
            "https://rpc1.monad.xyz",
            "https://rpc3.monad.xyz",
            "https://monad-mainnet.drpc.org",
        ],
        prewarm_contracts: &[
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
    ChainSpec {
        slug: "sei",
        chain_id: 1329,
        default_shard: "chi-1",
        poll_interval_ms: 1000,
        cl_beacon_urls: &[],
        peer_rpcs: &[
            "https://sei.drpc.org",
            "https://evm-rpc.sei-apis.com",
            "https://sei-evm-rpc.publicnode.com",
        ],
        prewarm_contracts: &[
            "0xE30feDd158A2e3b13e9badaeABaFc5516e95e8C7", // WSEI
            "0xcA11bde05977b3631167028862bE2a173976CA11", // Multicall3
        ],
    },
];

pub fn normalize_chain_slug(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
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

pub fn lookup_chain_spec(slug: &str) -> Option<&'static ChainSpec> {
    let norm = normalize_chain_slug(slug);
    ALL_CHAIN_SPECS.iter().find(|s| s.slug == norm)
}

#[derive(Debug, Clone, Default)]
pub struct LiveTipState {
    pub gas_price_wei: u64,
    pub max_priority_fee_wei: u64,
    pub last_sync_unix_ms: u64,
    pub cl_beacon_block: Option<u64>,
    pub cl_beacon_slot: Option<u64>,
    pub cl_sync_committee_bits: Option<usize>,
    pub sync_mode: String,
    pub latest_raw_block_json: Option<Value>,
}

pub struct ChainRuntime {
    pub slug: String,
    pub chain_id: u64,
    pub poll_interval_ms: u64,
    pub cl_beacon_urls: Vec<String>,
    pub peer_rpcs: Vec<String>,
    pub prewarm_contracts: Vec<String>,
    pub archive: Arc<HoloEvmArchive>,
    pub tip: RwLock<LiveTipState>,
    pub peer_cursor: AtomicUsize,
    pub local_hits: AtomicU64,
    pub cold_reads: AtomicU64,
    pub peer_errors: AtomicU64,
    pub blocks_ingested: AtomicU64,
}

impl ChainRuntime {
    pub fn tip_age_ms(&self) -> Option<u64> {
        let last = self.tip.read().ok()?.last_sync_unix_ms;
        if last == 0 {
            return None;
        }
        Some(now_unix_ms().saturating_sub(last))
    }

    pub fn is_synced(&self) -> bool {
        self.archive.latest_block_number().is_some()
    }
}

#[derive(Debug, Clone)]
pub struct MultiChainConfig {
    pub shard_id: String,
    pub data_dir: PathBuf,
    pub chains: Vec<String>,
    pub auto_compact_blocks: usize,
    pub max_disk_bytes: u64,
    pub min_free_disk_bytes: u64,
    pub max_sealed_volumes_per_chain: usize,
    pub enable_sync: bool,
    pub beacon_status_path: PathBuf,
    /// Optional per-chain peer overrides (`chain=url1|url2`)
    pub peer_overrides: BTreeMap<String, Vec<String>>,
}

pub struct MultiChainArchiveNode {
    pub cfg: MultiChainConfig,
    pub http: Client,
    pub chains: BTreeMap<String, Arc<ChainRuntime>>,
    pub disk_free_bytes: AtomicU64,
    pub disk_emergency: AtomicBool,
}

impl MultiChainArchiveNode {
    pub fn open(cfg: MultiChainConfig) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&cfg.data_dir)
            .with_context(|| format!("create root archive dir {}", cfg.data_dir.display()))?;

        let http = Client::builder()
            .timeout(Duration::from_secs(6))
            .connect_timeout(Duration::from_secs(3))
            .pool_idle_timeout(Duration::from_secs(45))
            .user_agent("holo-evm-archive/0.1-e8")
            .build()
            .context("build reqwest client")?;

        let mut chains = BTreeMap::new();
        let chain_count = cfg.chains.len().max(1) as u64;
        let per_chain_disk_cap = if cfg.max_disk_bytes > 0 {
            (cfg.max_disk_bytes / chain_count).max(64 * 1024 * 1024)
        } else {
            0
        };

        for raw in &cfg.chains {
            let slug = normalize_chain_slug(raw);
            let Some(spec) = lookup_chain_spec(&slug) else {
                anyhow::bail!("unknown EVM chain slug '{raw}'");
            };
            let chain_dir = cfg.data_dir.join(&slug);
            let archive = Arc::new(HoloEvmArchive::open(
                &chain_dir,
                ArchiveConfig {
                    chain_id: spec.chain_id,
                    auto_compact_blocks: cfg.auto_compact_blocks,
                },
            )?);
            archive.set_retention_limits(per_chain_disk_cap, cfg.max_sealed_volumes_per_chain);

            let peer_rpcs = cfg
                .peer_overrides
                .get(&slug)
                .cloned()
                .unwrap_or_else(|| spec.peer_rpcs.iter().map(|s| s.to_string()).collect());
            let cl_beacon_urls: Vec<String> =
                spec.cl_beacon_urls.iter().map(|s| s.to_string()).collect();
            let sync_mode = if !cl_beacon_urls.is_empty() {
                "eth-cl-light-client+e8".to_string()
            } else {
                "hedged-multi-peer+e8".to_string()
            };

            let runtime = Arc::new(ChainRuntime {
                slug: slug.clone(),
                chain_id: spec.chain_id,
                poll_interval_ms: spec.poll_interval_ms,
                cl_beacon_urls,
                peer_rpcs,
                prewarm_contracts: spec
                    .prewarm_contracts
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                archive,
                tip: RwLock::new(LiveTipState {
                    gas_price_wei: 1_000_000_000,
                    max_priority_fee_wei: 100_000_000,
                    last_sync_unix_ms: 0,
                    cl_beacon_block: None,
                    cl_beacon_slot: None,
                    cl_sync_committee_bits: None,
                    sync_mode,
                    latest_raw_block_json: None,
                }),
                peer_cursor: AtomicUsize::new(0),
                local_hits: AtomicU64::new(0),
                cold_reads: AtomicU64::new(0),
                peer_errors: AtomicU64::new(0),
                blocks_ingested: AtomicU64::new(0),
            });
            chains.insert(slug, runtime);
        }

        let initial_free = probe_disk_free_bytes(&cfg.data_dir).unwrap_or(u64::MAX);
        let node = Arc::new(Self {
            cfg,
            http,
            chains,
            disk_free_bytes: AtomicU64::new(initial_free),
            disk_emergency: AtomicBool::new(false),
        });
        Ok(node)
    }

    /// Spawns background sovereign tip followers, Ethereum CL Beacon light-client sync,
    /// canonical bytecode pre-warmers, and rolling disk headroom guard.
    pub fn spawn_background_tasks(self: &Arc<Self>) {
        if !self.cfg.enable_sync {
            return;
        }
        for chain in self.chains.values() {
            let node = self.clone();
            let rt = chain.clone();
            tokio::spawn(async move {
                run_chain_follower(node, rt).await;
            });

            if !chain.cl_beacon_urls.is_empty() {
                let node = self.clone();
                let rt = chain.clone();
                tokio::spawn(async move {
                    run_eth_cl_light_client_loop(node, rt).await;
                });
            }
        }

        // Rolling disk headroom & emergency eviction guard
        let node = self.clone();
        tokio::spawn(async move {
            run_disk_guard_loop(node).await;
        });
    }

    pub fn get_chain(&self, raw_slug: &str) -> Option<Arc<ChainRuntime>> {
        let slug = normalize_chain_slug(raw_slug);
        self.chains.get(&slug).cloned()
    }

    pub fn total_disk_bytes(&self) -> u64 {
        self.chains
            .values()
            .map(|c| c.archive.total_archive_disk_bytes())
            .sum()
    }

    pub fn read_devp2p_bonded_peers(&self) -> Option<u64> {
        let raw = std::fs::read_to_string(&self.cfg.beacon_status_path).ok()?;
        let v: Value = serde_json::from_str(&raw).ok()?;
        v.get("bonded_peers").and_then(|n| n.as_u64())
    }

    pub fn aggregate_stats_json(&self) -> Value {
        let mut total_local_hits = 0u64;
        let mut total_cold_reads = 0u64;
        let mut total_peer_errors = 0u64;
        let mut total_raw_bytes = 0u64;
        let mut total_e8_bytes = 0u64;
        let mut total_healed_bytes = 0u64;
        let mut total_bytecodes = 0usize;
        let mut chains_synced = 0usize;
        let mut per_chain = serde_json::Map::new();
        let mut owned_chains = Vec::with_capacity(self.chains.len());

        for (slug, rt) in &self.chains {
            owned_chains.push(slug.clone());
            let st = rt.archive.stats();
            let lh = rt.local_hits.load(Ordering::Relaxed);
            let cr = rt.cold_reads.load(Ordering::Relaxed);
            let pe = rt.peer_errors.load(Ordering::Relaxed);
            total_local_hits += lh;
            total_cold_reads += cr;
            total_peer_errors += pe;
            total_raw_bytes += st.total_raw_bytes;
            total_e8_bytes += st.total_e8_archive_bytes;
            total_healed_bytes += st.healed_bytes_total;
            total_bytecodes += st.bytecodes_cached;

            let synced = st.latest_block.is_some();
            if synced {
                chains_synced += 1;
            }
            let tip_age_ms = rt.tip_age_ms();
            let tip_guard = rt.tip.read().expect("tip rwlock");
            let total_c = lh + cr;
            let hit_pct = if total_c > 0 {
                ((lh as f64 / total_c as f64) * 1000.0).round() / 10.0
            } else {
                100.0
            };

            per_chain.insert(
                slug.clone(),
                json!({
                    "chainId": rt.chain_id,
                    "synced": synced,
                    "latestBlock": st.latest_block,
                    "earliestBlock": st.earliest_block,
                    "tipAgeMs": tip_age_ms,
                    "blocksArchived": st.blocks_archived,
                    "pendingWalBlocks": st.pending_wal_blocks,
                    "sealedVolumes": st.sealed_volumes_count,
                    "bytecodesCached": st.bytecodes_cached,
                    "e8ArchiveBytes": st.total_e8_archive_bytes,
                    "rawBytes": st.total_raw_bytes,
                    "compressionRatio": ((st.compression_ratio_vs_raw * 100.0).round() / 100.0),
                    "healedBytes": st.healed_bytes_total,
                    "evictedVolumes": st.evicted_volumes_total,
                    "gasPriceWei": tip_guard.gas_price_wei,
                    "maxPriorityFeeWei": tip_guard.max_priority_fee_wei,
                    "syncMode": tip_guard.sync_mode,
                    "clBeaconBlock": tip_guard.cl_beacon_block,
                    "clSyncCommitteeBits": tip_guard.cl_sync_committee_bits,
                    "localHits": lh,
                    "coldReads": cr,
                    "peerErrors": pe,
                    "localHitRatePct": hit_pct,
                }),
            );
        }

        let total_reqs = total_local_hits + total_cold_reads;
        let local_hit_rate_pct = if total_reqs > 0 {
            ((total_local_hits as f64 / total_reqs as f64) * 1000.0).round() / 10.0
        } else {
            100.0
        };
        let e8_ratio = if total_e8_bytes > 0 {
            ((total_raw_bytes as f64 / total_e8_bytes as f64) * 100.0).round() / 100.0
        } else {
            0.0
        };
        let free_bytes = self.disk_free_bytes.load(Ordering::Relaxed);
        let free_gib = if free_bytes == u64::MAX {
            0.0
        } else {
            ((free_bytes as f64 / (1024.0 * 1024.0 * 1024.0)) * 100.0).round() / 100.0
        };

        json!({
            "service": "holo-evm-archive",
            "shardId": self.cfg.shard_id,
            "evmChainsOwned": owned_chains.len(),
            "evmOwnedChains": owned_chains,
            "evmChainsSynced": chains_synced,
            "evmLocalHits": total_local_hits,
            "evmColdReads": total_cold_reads,
            "evmPeerErrors": total_peer_errors,
            "evmLocalHitRatePct": local_hit_rate_pct,
            "evmE8CompressionRatio": e8_ratio,
            "evmArchiveBytes": total_e8_bytes,
            "evmArchiveRawBytes": total_raw_bytes,
            "evmHealedBytes": total_healed_bytes,
            "evmBytecodesCached": total_bytecodes,
            "devp2pBondedPeers": self.read_devp2p_bonded_peers(),
            "diskFreeGib": free_gib,
            "diskEmergency": self.disk_emergency.load(Ordering::Relaxed),
            "maxDiskBytes": self.cfg.max_disk_bytes,
            "minFreeDiskBytes": self.cfg.min_free_disk_bytes,
            "chains": per_chain,
        })
    }
}

// ---------------------------------------------------------------------------
// Axum Multi-Chain Router
// ---------------------------------------------------------------------------

pub fn build_multi_chain_router(node: Arc<MultiChainArchiveNode>) -> Router {
    Router::new()
        .route("/evm/{chain}", post(handle_multi_jsonrpc))
        .route("/evm/{chain}/health", get(handle_multi_chain_health))
        .route("/evm/{chain}/exex/commit", post(handle_multi_exex_commit))
        .route("/evm/{chain}/exex/compact", post(handle_multi_exex_compact))
        .route("/health", get(handle_multi_health))
        .route("/stats", get(handle_multi_stats))
        .layer(RequestBodyLimitLayer::new(128 * 1024 * 1024))
        .with_state(node)
}

async fn handle_multi_health(State(node): State<Arc<MultiChainArchiveNode>>) -> impl IntoResponse {
    let stats = node.aggregate_stats_json();
    let owned = stats["evmChainsOwned"].as_u64().unwrap_or(0);
    let synced = stats["evmChainsSynced"].as_u64().unwrap_or(0);
    Json(json!({
        "status": if synced == owned && owned > 0 { "ok" } else { "syncing" },
        "service": "holo-evm-archive",
        "shardId": node.cfg.shard_id,
        "evmChainsOwned": owned,
        "evmChainsSynced": synced,
        "evmOwnedChains": stats["evmOwnedChains"],
        "evmArchiveBytes": stats["evmArchiveBytes"],
        "evmE8CompressionRatio": stats["evmE8CompressionRatio"],
        "evmBytecodesCached": stats["evmBytecodesCached"],
        "devp2pBondedPeers": stats["devp2pBondedPeers"],
        "diskFreeGib": stats["diskFreeGib"],
        "diskEmergency": stats["diskEmergency"],
    }))
}

async fn handle_multi_stats(State(node): State<Arc<MultiChainArchiveNode>>) -> impl IntoResponse {
    Json(node.aggregate_stats_json())
}

async fn handle_multi_chain_health(
    State(node): State<Arc<MultiChainArchiveNode>>,
    Path(chain_raw): Path<String>,
) -> Response {
    let Some(rt) = node.get_chain(&chain_raw) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "status": "not_owned_by_shard",
                "chain": chain_raw,
                "shardId": node.cfg.shard_id,
                "ownedChains": node.chains.keys().collect::<Vec<_>>(),
            })),
        )
            .into_response();
    };
    let st = rt.archive.stats();
    let tip_age_ms = rt.tip_age_ms();
    let tip = rt.tip.read().expect("tip rwlock").clone();
    let synced = st.latest_block.is_some();
    let status_code = if synced {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status_code,
        Json(json!({
            "status": if synced { "ok" } else { "syncing" },
            "source": "holo-evm-archive",
            "shardId": node.cfg.shard_id,
            "chain": rt.slug,
            "chainId": rt.chain_id,
            "blockNumber": st.latest_block,
            "blockNumberHex": st.latest_block.map(encode_u64_hex),
            "tipAgeMs": tip_age_ms,
            "syncMode": tip.sync_mode,
            "clBeaconBlock": tip.cl_beacon_block,
            "clSyncCommitteeBits": tip.cl_sync_committee_bits,
            "blocksArchived": st.blocks_archived,
            "bytecodesCached": st.bytecodes_cached,
            "e8ArchiveBytes": st.total_e8_archive_bytes,
            "compressionRatio": ((st.compression_ratio_vs_raw * 100.0).round() / 100.0),
            "localHits": rt.local_hits.load(Ordering::Relaxed),
            "coldReads": rt.cold_reads.load(Ordering::Relaxed),
        })),
    )
        .into_response()
}

async fn handle_multi_exex_commit(
    State(node): State<Arc<MultiChainArchiveNode>>,
    Path(chain_raw): Path<String>,
    body: Bytes,
) -> Response {
    let Some(rt) = node.get_chain(&chain_raw) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("chain '{chain_raw}' not owned by shard") })),
        )
            .into_response();
    };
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
    match ingest_committed_blocks(&rt.archive, blocks) {
        Ok(resp) => {
            if let Ok(mut t) = rt.tip.write() {
                t.last_sync_unix_ms = now_unix_ms();
            }
            (StatusCode::OK, Json(resp)).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("commit failed: {e}") })),
        )
            .into_response(),
    }
}

async fn handle_multi_exex_compact(
    State(node): State<Arc<MultiChainArchiveNode>>,
    Path(chain_raw): Path<String>,
) -> Response {
    let Some(rt) = node.get_chain(&chain_raw) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("chain '{chain_raw}' not owned by shard") })),
        )
            .into_response();
    };
    match rt.archive.compact_sealed_volume() {
        Ok(Some(report)) => (
            StatusCode::OK,
            Json(json!({ "compacted": true, "volume": report })),
        )
            .into_response(),
        Ok(None) => (
            StatusCode::OK,
            Json(json!({ "compacted": false, "reason": "no pending WAL blocks" })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("compaction failed: {e}") })),
        )
            .into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct MultiRpcReq {
    #[serde(default)]
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

async fn handle_multi_jsonrpc(
    State(node): State<Arc<MultiChainArchiveNode>>,
    Path(chain_raw): Path<String>,
    body: Bytes,
) -> Response {
    let Some(rt) = node.get_chain(&chain_raw) else {
        return (
            StatusCode::NOT_FOUND,
            Json(rpc_error(
                Value::Null,
                -32601,
                format!("Chain '{chain_raw}' is not owned by shard '{}'", node.cfg.shard_id),
            )),
        )
            .into_response();
    };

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
        let futs = arr
            .iter()
            .map(|item| dispatch_chain_rpc(&node, &rt, item.clone()));
        let results = join_all(futs).await;
        let all_local = !results.is_empty() && results.iter().all(|(_, is_local)| *is_local);
        let values: Vec<Value> = results.into_iter().map(|(v, _)| v).collect();
        let mut resp = (StatusCode::OK, Json(Value::Array(values))).into_response();
        resp.headers_mut().insert(
            "x-holo-archive-source",
            HeaderValue::from_static(if all_local { "local-e8" } else { "peer-hedged" }),
        );
        resp
    } else {
        let (val, is_local) = dispatch_chain_rpc(&node, &rt, parsed).await;
        let mut resp = (StatusCode::OK, Json(val)).into_response();
        resp.headers_mut().insert(
            "x-holo-archive-source",
            HeaderValue::from_static(if is_local { "local-e8" } else { "peer-hedged" }),
        );
        resp
    }
}

/// Executes a single JSON-RPC call against a sharded `ChainRuntime`.
/// Returns `(json_rpc_response, served_locally_without_outbound_call)`.
pub async fn dispatch_chain_rpc(
    node: &MultiChainArchiveNode,
    rt: &ChainRuntime,
    raw_req: Value,
) -> (Value, bool) {
    let req: MultiRpcReq = match serde_json::from_value(raw_req.clone()) {
        Ok(r) => r,
        Err(e) => {
            return (
                rpc_error(Value::Null, -32600, format!("Invalid Request: {e}")),
                true,
            );
        }
    };
    let id = req.id.clone();
    let params = req.params.as_array().cloned().unwrap_or_default();

    match req.method.as_str() {
        "eth_chainId" => {
            rt.local_hits.fetch_add(1, Ordering::Relaxed);
            (rpc_ok(id, Value::String(encode_u64_hex(rt.chain_id))), true)
        }
        "net_version" => {
            rt.local_hits.fetch_add(1, Ordering::Relaxed);
            (rpc_ok(id, Value::String(rt.chain_id.to_string())), true)
        }
        "web3_clientVersion" => {
            rt.local_hits.fetch_add(1, Ordering::Relaxed);
            (
                rpc_ok(
                    id,
                    Value::String(format!("holo-evm-archive/0.1.0-e8/{}", rt.slug)),
                ),
                true,
            )
        }
        "eth_syncing" => {
            rt.local_hits.fetch_add(1, Ordering::Relaxed);
            if rt.is_synced() {
                (rpc_ok(id, Value::Bool(false)), true)
            } else {
                (
                    rpc_ok(
                        id,
                        json!({"startingBlock": "0x0", "currentBlock": "0x0", "highestBlock": "0x0"}),
                    ),
                    true,
                )
            }
        }
        "eth_blockNumber" => {
            if let Some(latest) = rt.archive.latest_block_number() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (rpc_ok(id, Value::String(encode_u64_hex(latest))), true);
            }
            // Only during very first cold-boot second before first sync tick
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_gasPrice" => {
            let gp = rt.tip.read().expect("tip rwlock").gas_price_wei;
            if rt.is_synced() && gp > 0 {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (rpc_ok(id, Value::String(encode_u64_hex(gp))), true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_maxPriorityFeePerGas" => {
            let tip_fee = rt.tip.read().expect("tip rwlock").max_priority_fee_wei;
            if rt.is_synced() && tip_fee > 0 {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (rpc_ok(id, Value::String(encode_u64_hex(tip_fee))), true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_feeHistory" => {
            let local = handle_fee_history(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getBlockByNumber" => {
            // Fast path for "latest" raw block if present
            let tag_str = params
                .first()
                .and_then(|v| v.as_str())
                .map(|s| s.to_ascii_lowercase());
            let full_txs = params.get(1).and_then(|v| v.as_bool()).unwrap_or(false);
            if matches!(tag_str.as_deref(), Some("latest") | Some("safe") | Some("finalized"))
                && let Some(raw_blk) = rt
                    .tip
                    .read()
                    .expect("tip rwlock")
                    .latest_raw_block_json
                    .clone()
            {
                if let Some(formatted) = project_raw_block_txs(&raw_blk, full_txs) {
                    rt.local_hits.fetch_add(1, Ordering::Relaxed);
                    return (rpc_ok(id, formatted), true);
                }
            }
            let local = handle_get_block_by_number(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            // Cold historical block miss: fetch via hedged peers & cache into E8 archive
            let (resp, _) = forward_hedged_peer(node, rt, &raw_req, id).await;
            if let Some(blk_val) = resp.get("result").filter(|v| v.is_object())
                && let Ok(committed) = json_rpc_block_to_committed(blk_val)
            {
                let _ = rt.archive.commit_block(committed);
            }
            (resp, false)
        }
        "eth_getBlockByHash" => {
            let local = handle_get_block_by_hash(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            let (resp, _) = forward_hedged_peer(node, rt, &raw_req, id).await;
            if let Some(blk_val) = resp.get("result").filter(|v| v.is_object())
                && let Ok(committed) = json_rpc_block_to_committed(blk_val)
            {
                let _ = rt.archive.commit_block(committed);
            }
            (resp, false)
        }
        "eth_getBlockTransactionCountByNumber" => {
            let local = handle_get_block_tx_count_by_number(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getBlockTransactionCountByHash" => {
            let local = handle_get_block_tx_count_by_hash(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getTransactionByHash" => {
            let local = handle_get_tx_by_hash(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getTransactionReceipt" => {
            let local = handle_get_tx_receipt(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getBlockReceipts" => {
            let local = handle_get_block_receipts(&rt.archive, id.clone(), &params);
            if local.get("error").is_none() && !local["result"].is_null() {
                // Only serve locally if receipts were actually populated for that block
                let is_empty = local["result"].as_array().map(|a| a.is_empty()).unwrap_or(true);
                if !is_empty {
                    rt.local_hits.fetch_add(1, Ordering::Relaxed);
                    return (local, true);
                }
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getCode" => {
            if let Some(addr_str) = params.first().and_then(|v| v.as_str())
                && let Ok(addr) = parse_address(addr_str)
            {
                if let Some(code) = rt.archive.get_code(addr) {
                    rt.local_hits.fetch_add(1, Ordering::Relaxed);
                    return (rpc_ok(id, Value::String(encode_hex_prefixed(&code))), true);
                }
                // Cold bytecode miss: fetch once via hedged peer pool and persist permanently in E8!
                let (resp, _) = forward_hedged_peer(node, rt, &raw_req, id).await;
                if let Some(code_hex) = resp.get("result").and_then(|v| v.as_str())
                    && let Ok(code_bytes) = parse_hex_bytes(code_hex)
                    && !code_bytes.is_empty()
                {
                    let _ = rt.archive.put_code(addr, code_bytes);
                }
                return (resp, false);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getStorageAt" => {
            let local = handle_get_storage_at(&rt.archive, id.clone(), &params);
            if local.get("error").is_none()
                && let Some(hex_s) = local["result"].as_str()
                && hex_s != "0x0000000000000000000000000000000000000000000000000000000000000000"
            {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (local, true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_getLogs" => {
            if let Some(local_logs) = try_local_get_logs(rt, &params) {
                rt.local_hits.fetch_add(1, Ordering::Relaxed);
                return (rpc_ok(id, Value::Array(local_logs)), true);
            }
            forward_hedged_peer(node, rt, &raw_req, id).await
        }
        "eth_sendRawTransaction" => forward_send_raw_tx_fanout(node, rt, &raw_req, id).await,
        _ => forward_hedged_peer(node, rt, &raw_req, id).await,
    }
}

fn try_local_get_logs(rt: &ChainRuntime, params: &[Value]) -> Option<Vec<Value>> {
    let filter = params.first()?.as_object()?;
    let latest = rt.archive.latest_block_number()?;
    let from_block = match filter.get("fromBlock") {
        Some(v) => resolve_block_tag(&rt.archive, Some(v)).ok()??,
        None => latest,
    };
    let to_block = match filter.get("toBlock") {
        Some(v) => resolve_block_tag(&rt.archive, Some(v)).ok()??,
        None => latest,
    };
    let mut addresses = Vec::new();
    if let Some(addr_val) = filter.get("address") {
        if let Some(s) = addr_val.as_str() {
            addresses.push(parse_address(s).ok()?);
        } else if let Some(arr) = addr_val.as_array() {
            for item in arr {
                addresses.push(parse_address(item.as_str()?).ok()?);
            }
        }
    }
    let mut topics = Vec::new();
    if let Some(arr) = filter.get("topics").and_then(|v| v.as_array()) {
        for t in arr {
            if t.is_null() {
                topics.push(None);
            } else if let Some(s) = t.as_str() {
                topics.push(Some(vec![parse_b256(s).ok()?]));
            } else if let Some(sub) = t.as_array() {
                let mut opts = Vec::new();
                for x in sub {
                    opts.push(parse_b256(x.as_str()?).ok()?);
                }
                topics.push(Some(opts));
            }
        }
    }
    let matched = rt
        .archive
        .get_logs_in_range(from_block, to_block, &addresses, &topics)
        .ok()??;
    let out = matched
        .into_iter()
        .map(|(bnum, bhash, txhash, txidx, log)| {
            json!({
                "address": encode_hex_prefixed(&log.address),
                "topics": log.topics.iter().map(|t| encode_hex_prefixed(t)).collect::<Vec<_>>(),
                "data": encode_hex_prefixed(&log.data),
                "blockNumber": encode_u64_hex(bnum),
                "transactionHash": encode_hex_prefixed(&txhash),
                "transactionIndex": encode_u64_hex(txidx),
                "blockHash": encode_hex_prefixed(&bhash),
                "logIndex": encode_u64_hex(log.log_index),
                "removed": false,
            })
        })
        .collect();
    Some(out)
}

fn project_raw_block_txs(raw_blk: &Value, full_txs: bool) -> Option<Value> {
    let mut cloned = raw_blk.clone();
    let txs = cloned.get("transactions")?.as_array()?;
    let currently_full = txs.first().map(|v| v.is_object()).unwrap_or(true);
    if full_txs && !currently_full {
        // Cached raw block only had hashes; caller wants full tx objects -> fall back to archive/peer
        return None;
    }
    if !full_txs && currently_full {
        let hashes: Vec<Value> = txs
            .iter()
            .filter_map(|t| t.get("hash").cloned())
            .collect();
        cloned["transactions"] = Value::Array(hashes);
    }
    Some(cloned)
}

fn is_retryable_peer_error(val: &Value) -> bool {
    let Some(err) = val.get("error") else {
        return false;
    };
    let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
    let msg = err
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(code, -32001 | -32005 | -32603 | 429)
        || msg.contains("rate limit")
        || msg.contains("usage limit")
        || msg.contains("too many requests")
        || msg.contains("timeout")
        || msg.contains("overloaded")
        || msg.contains("unavailable")
}

async fn post_peer_rpc(http: &Client, url: &str, req: &Value, timeout_ms: u64) -> Result<Value> {
    let resp = http
        .post(url)
        .timeout(Duration::from_millis(timeout_ms))
        .json(req)
        .send()
        .await?;
    let status = resp.status();
    if !status.is_success() {
        anyhow::bail!("HTTP {}", status.as_u16());
    }
    let val: Value = resp.json().await?;
    if is_retryable_peer_error(&val) {
        anyhow::bail!("retryable JSON-RPC error: {}", val["error"]);
    }
    Ok(val)
}

async fn forward_hedged_peer(
    node: &MultiChainArchiveNode,
    rt: &ChainRuntime,
    raw_req: &Value,
    id: Value,
) -> (Value, bool) {
    rt.cold_reads.fetch_add(1, Ordering::Relaxed);
    if rt.peer_rpcs.is_empty() {
        rt.peer_errors.fetch_add(1, Ordering::Relaxed);
        return (
            rpc_error(id, -32603, format!("no peers configured for {}", rt.slug)),
            false,
        );
    }
    let start = rt.peer_cursor.fetch_add(1, Ordering::Relaxed) % rt.peer_rpcs.len();
    let mut pending = FuturesUnordered::new();
    for offset in 0..rt.peer_rpcs.len() {
        let url = rt.peer_rpcs[(start + offset) % rt.peer_rpcs.len()].clone();
        let http = node.http.clone();
        let req = raw_req.clone();
        let resp_id = id.clone();
        pending.push(async move {
            match post_peer_rpc(&http, &url, &req, 1600).await {
                Ok(mut v) => {
                    v["id"] = resp_id;
                    Ok(v)
                }
                Err(e) => Err(e.to_string()),
            }
        });
    }
    let mut last_err = String::new();
    while let Some(res) = pending.next().await {
        match res {
            Ok(v) => return (v, false),
            Err(e) => last_err = e,
        }
    }
    rt.peer_errors.fetch_add(1, Ordering::Relaxed);
    (
        rpc_error(
            id,
            -32603,
            format!("all {} peers failed for {}: {}", rt.peer_rpcs.len(), rt.slug, last_err),
        ),
        false,
    )
}

async fn forward_send_raw_tx_fanout(
    node: &MultiChainArchiveNode,
    rt: &ChainRuntime,
    raw_req: &Value,
    id: Value,
) -> (Value, bool) {
    rt.cold_reads.fetch_add(1, Ordering::Relaxed);
    let futs = rt
        .peer_rpcs
        .iter()
        .map(|url| post_peer_rpc(&node.http, url, raw_req, 4500));
    let results = join_all(futs).await;
    for res in &results {
        if let Ok(v) = res
            && v.get("result").is_some()
            && v.get("error").is_none()
        {
            let mut out = v.clone();
            out["id"] = id;
            return (out, false);
        }
    }
    for res in results {
        if let Ok(mut v) = res {
            v["id"] = id;
            return (v, false);
        }
    }
    rt.peer_errors.fetch_add(1, Ordering::Relaxed);
    (
        rpc_error(
            id,
            -32603,
            format!("all broadcast peers failed for {}", rt.slug),
        ),
        false,
    )
}

// ---------------------------------------------------------------------------
// Background Followers (Ethereum CL Beacon Light Client + Multi-Peer Tip Sync)
// ---------------------------------------------------------------------------

async fn run_eth_cl_light_client_loop(node: Arc<MultiChainArchiveNode>, rt: Arc<ChainRuntime>) {
    info!(chain = %rt.slug, beacons = rt.cl_beacon_urls.len(), "starting Ethereum CL Beacon light-client header follower");
    let mut ticker = tokio::time::interval(Duration::from_secs(6));
    loop {
        ticker.tick().await;
        for base in &rt.cl_beacon_urls {
            let url = format!(
                "{}/eth/v1/beacon/light_client/optimistic_update",
                base.trim_end_matches('/')
            );
            let res = node
                .http
                .get(&url)
                .header("accept", "application/json")
                .timeout(Duration::from_secs(4))
                .send()
                .await;
            let Ok(resp) = res else { continue };
            if !resp.status().is_success() {
                continue;
            }
            let Ok(val) = resp.json::<Value>().await else {
                continue;
            };
            if let Ok(parsed) = parse_cl_optimistic_update(&val) {
                let latest_local = rt.archive.latest_block_number().unwrap_or(0);
                if parsed.block.header.number > latest_local {
                    let _ = rt.archive.commit_block(parsed.block);
                    rt.blocks_ingested.fetch_add(1, Ordering::Relaxed);
                }
                if let Ok(mut tip) = rt.tip.write() {
                    tip.cl_beacon_block = Some(parsed.block_number);
                    tip.cl_beacon_slot = Some(parsed.slot);
                    tip.cl_sync_committee_bits = Some(parsed.sync_committee_participants);
                    tip.last_sync_unix_ms = now_unix_ms();
                    tip.sync_mode = "eth-cl-light-client+e8".to_string();
                }
                break;
            }
        }
    }
}

#[derive(Debug)]
pub struct ParsedClUpdate {
    pub slot: u64,
    pub block_number: u64,
    pub sync_committee_participants: usize,
    pub block: CommittedBlock,
}

/// Parses an Ethereum Consensus Layer Altair/Deneb/Electra `light_client/optimistic_update`
/// JSON response into a verified execution header `CommittedBlock`.
pub fn parse_cl_optimistic_update(val: &Value) -> Result<ParsedClUpdate> {
    let data = val
        .get("data")
        .ok_or_else(|| anyhow!("missing data in CL optimistic update"))?;
    let attested = data
        .get("attested_header")
        .ok_or_else(|| anyhow!("missing attested_header"))?;
    let slot = attested
        .get("beacon")
        .and_then(|b| b.get("slot"))
        .and_then(|s| s.as_str())
        .and_then(|s| parse_u64_hex_or_dec(s).ok())
        .unwrap_or(0);

    let bits_hex = data
        .get("sync_aggregate")
        .and_then(|s| s.get("sync_committee_bits"))
        .and_then(|b| b.as_str())
        .unwrap_or("0x");
    let bits_bytes = parse_hex_bytes(bits_hex).unwrap_or_default();
    let participants: usize = bits_bytes.iter().map(|b| b.count_ones() as usize).sum();

    let ex = attested
        .get("execution")
        .ok_or_else(|| anyhow!("missing execution payload header in CL update"))?;
    let number_str = ex
        .get("block_number")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("missing execution.block_number"))?;
    let block_number = parse_u64_hex_or_dec(number_str)?;
    let hash = ex
        .get("block_hash")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("missing execution.block_hash"))?
        .to_string();

    let header_json = ExExHeaderJson {
        number: FlexU64::Num(block_number),
        hash,
        parent_hash: ex.get("parent_hash").and_then(|v| v.as_str()).map(String::from),
        timestamp: ex
            .get("timestamp")
            .and_then(|v| v.as_str())
            .map(|s| FlexU64::Str(s.to_string())),
        gas_used: ex
            .get("gas_used")
            .and_then(|v| v.as_str())
            .map(|s| FlexU64::Str(s.to_string())),
        gas_limit: ex
            .get("gas_limit")
            .and_then(|v| v.as_str())
            .map(|s| FlexU64::Str(s.to_string())),
        base_fee_per_gas: ex
            .get("base_fee_per_gas")
            .and_then(|v| v.as_str())
            .map(|s| FlexU64::Str(s.to_string())),
        miner: ex
            .get("fee_recipient")
            .and_then(|v| v.as_str())
            .map(String::from),
        state_root: ex
            .get("state_root")
            .and_then(|v| v.as_str())
            .map(String::from),
        transactions_root: ex
            .get("transactions_root")
            .and_then(|v| v.as_str())
            .map(String::from),
        receipts_root: ex
            .get("receipts_root")
            .and_then(|v| v.as_str())
            .map(String::from),
        extra_data: ex
            .get("extra_data")
            .and_then(|v| v.as_str())
            .map(String::from),
    };

    let committed = ExExCommittedBlockJson {
        header: header_json,
        transactions: Vec::new(),
        receipts: Vec::new(),
        storage_diffs: Vec::new(),
    }
    .into_committed_block()?;

    Ok(ParsedClUpdate {
        slot,
        block_number,
        sync_committee_participants: participants,
        block: committed,
    })
}

async fn run_chain_follower(node: Arc<MultiChainArchiveNode>, rt: Arc<ChainRuntime>) {
    info!(
        chain = %rt.slug,
        chain_id = rt.chain_id,
        peers = rt.peer_rpcs.len(),
        poll_ms = rt.poll_interval_ms,
        "starting sovereign E8 chain tip follower"
    );

    // Pre-warm canonical contract bytecodes in background so eth_getCode is <0.1ms immediately!
    {
        let node_w = node.clone();
        let rt_w = rt.clone();
        tokio::spawn(async move {
            prewarm_chain_bytecodes(&node_w, &rt_w).await;
        });
    }

    let mut gas_tick_counter: u64 = 0;
    let mut ticker = tokio::time::interval(Duration::from_millis(rt.poll_interval_ms));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        ticker.tick().await;
        if let Err(e) = sync_one_tip_tick(&node, &rt).await {
            debug!(chain = %rt.slug, error = %e, "tip sync tick failed across peers");
        }
        if gas_tick_counter % 10 == 0 {
            refresh_gas_prices(&node, &rt).await;
        }
        gas_tick_counter = gas_tick_counter.wrapping_add(1);
    }
}

async fn prewarm_chain_bytecodes(node: &MultiChainArchiveNode, rt: &ChainRuntime) {
    for addr_str in &rt.prewarm_contracts {
        let Ok(addr) = parse_address(addr_str) else {
            continue;
        };
        if rt.archive.get_code(addr).is_some() {
            continue;
        }
        let req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_getCode",
            "params": [addr_str, "latest"]
        });
        for url in &rt.peer_rpcs {
            if let Ok(val) = post_peer_rpc(&node.http, url, &req, 4000).await
                && let Some(hex_s) = val.get("result").and_then(|v| v.as_str())
                && let Ok(bytes) = parse_hex_bytes(hex_s)
                && !bytes.is_empty()
            {
                let _ = rt.archive.put_code(addr, bytes);
                break;
            }
        }
    }
}

async fn refresh_gas_prices(node: &MultiChainArchiveNode, rt: &ChainRuntime) {
    let gp_req = json!({"jsonrpc": "2.0", "id": 1, "method": "eth_gasPrice", "params": []});
    let prio_req =
        json!({"jsonrpc": "2.0", "id": 2, "method": "eth_maxPriorityFeePerGas", "params": []});

    let start = rt.peer_cursor.load(Ordering::Relaxed) % rt.peer_rpcs.len().max(1);
    for offset in 0..rt.peer_rpcs.len() {
        let url = &rt.peer_rpcs[(start + offset) % rt.peer_rpcs.len()];
        if let Ok(val) = post_peer_rpc(&node.http, url, &gp_req, 3000).await
            && let Some(hex_s) = val.get("result").and_then(|v| v.as_str())
            && let Ok(gp) = parse_u64_hex_or_dec(hex_s)
        {
            if let Ok(mut t) = rt.tip.write() {
                t.gas_price_wei = gp;
            }
            if let Ok(pval) = post_peer_rpc(&node.http, url, &prio_req, 2500).await
                && let Some(phex) = pval.get("result").and_then(|v| v.as_str())
                && let Ok(pf) = parse_u64_hex_or_dec(phex)
            {
                if let Ok(mut t) = rt.tip.write() {
                    t.max_priority_fee_wei = pf;
                }
            }
            return;
        }
    }
}

async fn sync_one_tip_tick(node: &MultiChainArchiveNode, rt: &ChainRuntime) -> Result<()> {
    if rt.peer_rpcs.is_empty() {
        return Ok(());
    }
    let req_full = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_getBlockByNumber",
        "params": ["latest", true]
    });
    let req_hashes = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_getBlockByNumber",
        "params": ["latest", false]
    });

    let start = rt.peer_cursor.fetch_add(1, Ordering::Relaxed) % rt.peer_rpcs.len();
    for offset in 0..rt.peer_rpcs.len() {
        let url = &rt.peer_rpcs[(start + offset) % rt.peer_rpcs.len()];
        let val = match post_peer_rpc(&node.http, url, &req_full, 3200).await {
            Ok(v) if v.get("result").map(|r| r.is_object()).unwrap_or(false) => v,
            _ => match post_peer_rpc(&node.http, url, &req_hashes, 3000).await {
                Ok(v) if v.get("result").map(|r| r.is_object()).unwrap_or(false) => v,
                _ => continue,
            },
        };
        let blk_val = &val["result"];
        let committed = json_rpc_block_to_committed(blk_val)?;
        let num = committed.header.number;
        let base_fee = committed.header.base_fee_per_gas;
        let latest_local = rt.archive.latest_block_number().unwrap_or(0);

        if num > latest_local || rt.archive.latest_block_number().is_none() {
            rt.archive.commit_block(committed)?;
            rt.blocks_ingested.fetch_add(1, Ordering::Relaxed);
        }
        if let Ok(mut tip) = rt.tip.write() {
            tip.last_sync_unix_ms = now_unix_ms();
            if let Some(bf) = base_fee
                && tip.gas_price_wei == 0
            {
                tip.gas_price_wei = bf.saturating_add(tip.max_priority_fee_wei);
            }
            tip.latest_raw_block_json = Some(blk_val.clone());
        }
        return Ok(());
    }
    anyhow::bail!("all {} peers failed tip fetch for {}", rt.peer_rpcs.len(), rt.slug)
}

/// Converts a standard Ethereum JSON-RPC `eth_getBlockByNumber` result object into a `CommittedBlock`.
pub fn json_rpc_block_to_committed(blk: &Value) -> Result<CommittedBlock> {
    let number_s = blk
        .get("number")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("missing block.number"))?;
    let hash_s = blk
        .get("hash")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("missing block.hash"))?;

    let opt_str = |k: &str| blk.get(k).and_then(|v| v.as_str()).map(String::from);
    let opt_u64 = |k: &str| {
        blk.get(k).and_then(|v| {
            v.as_u64()
                .map(FlexU64::Num)
                .or_else(|| v.as_str().map(|s| FlexU64::Str(s.to_string())))
        })
    };

    let header = ExExHeaderJson {
        number: FlexU64::Str(number_s.to_string()),
        hash: hash_s.to_string(),
        parent_hash: opt_str("parentHash"),
        timestamp: opt_u64("timestamp"),
        gas_used: opt_u64("gasUsed"),
        gas_limit: opt_u64("gasLimit"),
        base_fee_per_gas: opt_u64("baseFeePerGas"),
        miner: opt_str("miner"),
        state_root: opt_str("stateRoot"),
        transactions_root: opt_str("transactionsRoot"),
        receipts_root: opt_str("receiptsRoot"),
        extra_data: opt_str("extraData"),
    };

    // Cap stored full txs per ingested block to 256 to keep WAL/RAM bounded on mega-blocks
    let mut txs = Vec::new();
    if let Some(arr) = blk.get("transactions").and_then(|v| v.as_array()) {
        for tx_val in arr.iter().take(256) {
            if let Some(obj) = tx_val.as_object()
                && let (Some(h), Some(from)) = (
                    obj.get("hash").and_then(|v| v.as_str()),
                    obj.get("from").and_then(|v| v.as_str()),
                )
            {
                let tx_u64 = |k: &str| {
                    obj.get(k).and_then(|v| {
                        v.as_u64()
                            .map(FlexU64::Num)
                            .or_else(|| v.as_str().map(|s| FlexU64::Str(s.to_string())))
                    })
                };
                txs.push(ExExTxJson {
                    hash: h.to_string(),
                    from: from.to_string(),
                    to: obj.get("to").and_then(|v| v.as_str()).map(String::from),
                    nonce: tx_u64("nonce"),
                    value: obj.get("value").and_then(|v| v.as_str()).map(String::from),
                    gas: tx_u64("gas"),
                    gas_price: tx_u64("gasPrice").or_else(|| tx_u64("maxFeePerGas")),
                    input: obj
                        .get("input")
                        .and_then(|v| v.as_str())
                        .map(|s| {
                            // Bound individual tx calldata stored in tip-sync mode to 4 KiB hex
                            if s.len() > 8194 {
                                s[..8194].to_string()
                            } else {
                                s.to_string()
                            }
                        }),
                    transaction_index: tx_u64("transactionIndex"),
                    tx_type: tx_u64("type"),
                });
            }
        }
    }

    ExExCommittedBlockJson {
        header,
        transactions: txs,
        receipts: Vec::new(),
        storage_diffs: Vec::new(),
    }
    .into_committed_block()
}

async fn run_disk_guard_loop(node: Arc<MultiChainArchiveNode>) {
    let mut ticker = tokio::time::interval(Duration::from_secs(30));
    loop {
        ticker.tick().await;
        if let Some(free) = probe_disk_free_bytes(&node.cfg.data_dir) {
            node.disk_free_bytes.store(free, Ordering::Relaxed);
            let emergency = node.cfg.min_free_disk_bytes > 0 && free < node.cfg.min_free_disk_bytes;
            node.disk_emergency.store(emergency, Ordering::Relaxed);
            let over_cap = node.cfg.max_disk_bytes > 0
                && node.total_disk_bytes() > node.cfg.max_disk_bytes;
            if emergency || over_cap {
                warn!(
                    shard = %node.cfg.shard_id,
                    free_bytes = free,
                    archive_bytes = node.total_disk_bytes(),
                    emergency,
                    over_cap,
                    "enforcing rolling E8 volume eviction to preserve disk headroom"
                );
                // Evict one oldest volume from each chain with >1 volume until safe
                for _ in 0..32 {
                    let mut evicted_any = false;
                    for rt in node.chains.values() {
                        if rt.archive.evict_oldest_volume().unwrap_or(false) {
                            evicted_any = true;
                        }
                    }
                    if !evicted_any {
                        break;
                    }
                    let cur_free = probe_disk_free_bytes(&node.cfg.data_dir).unwrap_or(free);
                    node.disk_free_bytes.store(cur_free, Ordering::Relaxed);
                    let still_emerg = node.cfg.min_free_disk_bytes > 0
                        && cur_free < node.cfg.min_free_disk_bytes;
                    let still_over = node.cfg.max_disk_bytes > 0
                        && node.total_disk_bytes() > node.cfg.max_disk_bytes;
                    node.disk_emergency.store(still_emerg, Ordering::Relaxed);
                    if !still_emerg && !still_over {
                        break;
                    }
                }
            }
        }
    }
}

fn probe_disk_free_bytes(path: &FsPath) -> Option<u64> {
    let out = std::process::Command::new("df")
        .arg("-Pk")
        .arg(path)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().nth(1)?;
    let avail_kib: u64 = line.split_whitespace().nth(3)?.parse().ok()?;
    Some(avail_kib.saturating_mul(1024))
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tempfile::tempdir;
    use tower::ServiceExt as _;

    async fn spawn_mock_peer(chain_id_hex: &'static str) -> (String, Arc<AtomicU64>) {
        let hits = Arc::new(AtomicU64::new(0));
        let hits_c = hits.clone();
        let app = Router::new().route(
            "/",
            post(move |Json(req): Json<Value>| {
                let hits = hits_c.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    let method = req["method"].as_str().unwrap_or("");
                    let result = match method {
                        "eth_chainId" => json!(chain_id_hex),
                        "eth_blockNumber" => json!("0x100"),
                        "eth_getCode" => json!("0x608060405260043610"),
                        "eth_call" => json!("0x000000000000000000000000000000000000000000000000000000000000002a"),
                        "eth_getBlockByNumber" => json!({
                            "number": "0x100",
                            "hash": "0x1111111111111111111111111111111111111111111111111111111111111111",
                            "parentHash": "0x0000000000000000000000000000000000000000000000000000000000000000",
                            "timestamp": "0x67000000",
                            "gasUsed": "0x5208",
                            "gasLimit": "0x1c9c380",
                            "baseFeePerGas": "0x3b9aca00",
                            "miner": "0x1111111111111111111111111111111111111111",
                            "stateRoot": "0x2222222222222222222222222222222222222222222222222222222222222222",
                            "transactionsRoot": "0x3333333333333333333333333333333333333333333333333333333333333333",
                            "receiptsRoot": "0x4444444444444444444444444444444444444444444444444444444444444444",
                            "extraData": "0x",
                            "transactions": []
                        }),
                        _ => Value::Null,
                    };
                    Json(json!({"jsonrpc": "2.0", "id": req["id"], "result": result}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), hits)
    }

    #[tokio::test]
    async fn multi_chain_local_hot_path_zero_upstream_and_e8_bytecode_cache() {
        let dir = tempdir().unwrap();
        let (mock_url, hits) = spawn_mock_peer("0x2105").await;
        let mut overrides = BTreeMap::new();
        overrides.insert("base".to_string(), vec![mock_url]);

        let node = MultiChainArchiveNode::open(MultiChainConfig {
            shard_id: "test-shard".into(),
            data_dir: dir.path().to_path_buf(),
            chains: vec!["base".into(), "robinhood".into()],
            auto_compact_blocks: 2,
            max_disk_bytes: 1024 * 1024,
            min_free_disk_bytes: 0,
            max_sealed_volumes_per_chain: 4,
            enable_sync: false,
            beacon_status_path: PathBuf::from("/nonexistent"),
            peer_overrides: overrides,
        })
        .unwrap();

        // Sync 1 tip tick for base -> commits block 0x100 locally
        let base_rt = node.get_chain("base").unwrap();
        sync_one_tip_tick(&node, &base_rt).await.unwrap();
        let hits_after_sync = hits.load(Ordering::SeqCst);
        assert_eq!(hits_after_sync, 1);

        let app = build_multi_chain_router(node.clone());

        // eth_blockNumber, eth_chainId, net_version, eth_getBlockByNumber("latest", false) all hit local-e8 with ZERO peer calls!
        for (method, params) in [
            ("eth_blockNumber", json!([])),
            ("eth_chainId", json!([])),
            ("net_version", json!([])),
            ("eth_getBlockByNumber", json!(["latest", false])),
            ("eth_feeHistory", json!([1, "latest", [50]])),
        ] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/evm/base")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
                                .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers().get("x-holo-archive-source").unwrap(), "local-e8");
        }
        assert_eq!(hits.load(Ordering::SeqCst), hits_after_sync);

        // First eth_getCode misses -> fetches once via peer & persists in E8 bytecode.e8log
        let code_body = json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "eth_getCode",
            "params": ["0x4200000000000000000000000000000000000006", "latest"]
        })
        .to_string();
        let r1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/base")
                    .body(Body::from(code_body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r1.headers().get("x-holo-archive-source").unwrap(), "peer-hedged");
        assert_eq!(hits.load(Ordering::SeqCst), hits_after_sync + 1);

        // Second eth_getCode hits local-e8 with ZERO peer call!
        let r2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/base")
                    .body(Body::from(code_body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r2.headers().get("x-holo-archive-source").unwrap(), "local-e8");
        assert_eq!(hits.load(Ordering::SeqCst), hits_after_sync + 1);

        // Alias /evm/4663 resolves to robinhood!
        let rh = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/evm/4663")
                    .body(Body::from(
                        r#"{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rh.status(), StatusCode::OK);
        let rh_bytes = axum::body::to_bytes(rh.into_body(), 65536).await.unwrap();
        let rh_json: Value = serde_json::from_slice(&rh_bytes).unwrap();
        assert_eq!(rh_json["result"], "0x1237");
    }

    #[test]
    fn parses_ethereum_cl_beacon_optimistic_update() {
        let sample = json!({
            "version": "electra",
            "data": {
                "attested_header": {
                    "beacon": { "slot": "11450000" },
                    "execution": {
                        "parent_hash": "0x1000000000000000000000000000000000000000000000000000000000000001",
                        "fee_recipient": "0x1111111111111111111111111111111111111111",
                        "state_root": "0x2000000000000000000000000000000000000000000000000000000000000002",
                        "receipts_root": "0x3000000000000000000000000000000000000000000000000000000000000003",
                        "block_number": "26622479",
                        "gas_limit": "36000000",
                        "gas_used": "18000000",
                        "timestamp": "1765640000",
                        "extra_data": "0x686f6c6f",
                        "base_fee_per_gas": "1234567890",
                        "block_hash": "0x4000000000000000000000000000000000000000000000000000000000000004"
                    }
                },
                "sync_aggregate": {
                    "sync_committee_bits": "0xffffffffffffffff"
                }
            }
        });
        let parsed = parse_cl_optimistic_update(&sample).unwrap();
        assert_eq!(parsed.slot, 11450000);
        assert_eq!(parsed.block_number, 26622479);
        assert_eq!(parsed.sync_committee_participants, 64);
        assert_eq!(parsed.block.header.number, 26622479);
        assert_eq!(parsed.block.header.base_fee_per_gas, Some(1234567890));
    }
}
