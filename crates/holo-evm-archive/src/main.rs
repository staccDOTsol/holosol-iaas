//! Holosol E8 Holographic EVM Archive Daemon, Multi-Chain Shard Node & Reth ExEx Sink.

use clap::Parser;
use holo_evm_archive::{
    exex_ingest::build_router,
    store::{ArchiveConfig, HoloEvmArchive},
    sync::{MultiChainArchiveNode, MultiChainConfig, build_multi_chain_router},
};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};
use tracing::info;

#[derive(Debug, Parser)]
#[command(
    name = "holo-evm-archive",
    about = "Holosol E8 holographic self-healing EVM archive server, multi-chain shard follower & Reth ExEx sink"
)]
struct ArchiveCli {
    /// Listen address for JSON-RPC archival queries & Reth ExEx commit sink
    #[arg(long, env = "HOLO_EVM_ARCHIVE_BIND", default_value = "127.0.0.1:18545")]
    bind: String,

    /// On-disk archive directory (`wal.e8log` + `volumes/*.he8v` + `bytecode.e8log`)
    #[arg(
        long,
        env = "HOLO_EVM_ARCHIVE_DATA_DIR",
        default_value = "/var/lib/holo-evm-archive"
    )]
    data_dir: PathBuf,

    /// Single-chain mode: EVM chain ID served by `eth_chainId` (ignored when `--chains` is set)
    #[arg(long, env = "HOLO_EVM_CHAIN_ID", default_value_t = 1)]
    chain_id: u64,

    /// Multi-chain sharded mode: comma-separated owned chain slugs
    /// (e.g. `ethereum,polygon,bnb,avalanche,hyperevm,xlayer,elysium` on lt-1,
    /// or `base,arbitrum,optimism,robinhood,monad,sei` on chi-1)
    #[arg(long, env = "HOLO_EVM_CHAINS", value_delimiter = ',')]
    chains: Vec<String>,

    /// Shard identifier exposed on `/health` and `/stats` (e.g. `lt-1`, `chi-1`)
    #[arg(long, env = "HOLO_EVM_SHARD_ID", default_value = "shard-local")]
    shard_id: String,

    /// Enable continuous sovereign CL light-client + hedged multi-peer tip & bytecode followers
    #[arg(long, env = "HOLO_EVM_SYNC", default_value_t = false)]
    sync: bool,

    /// Automatically seal pending WAL blocks into an E8 volume every N blocks (0 disables)
    #[arg(long, env = "HOLO_EVM_AUTO_COMPACT_BLOCKS", default_value_t = 64)]
    auto_compact_blocks: usize,

    /// Maximum total E8 archive disk usage in GiB before rolling oldest volume eviction (0 = unlimited)
    #[arg(long, env = "HOLO_EVM_MAX_DISK_GIB", default_value_t = 60)]
    max_disk_gib: u64,

    /// Minimum free filesystem headroom in GiB before triggering emergency rolling eviction (0 = disabled)
    #[arg(long, env = "HOLO_EVM_MIN_FREE_GIB", default_value_t = 100)]
    min_free_gib: u64,

    /// Maximum sealed `.he8v` volumes retained per chain before rolling eviction (0 = unlimited)
    #[arg(long, env = "HOLO_EVM_MAX_VOLUMES_PER_CHAIN", default_value_t = 1024)]
    max_volumes_per_chain: usize,

    /// Path to `holo-evm-enr-beacon` JSON status file for live bonded peer count telemetry
    #[arg(
        long,
        env = "HOLO_EVM_BEACON_STATUS_PATH",
        default_value = "/run/holo-evm-enr-beacon.json"
    )]
    beacon_status_path: PathBuf,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "holo_evm_archive=info".into()),
        )
        .init();

    let cli = ArchiveCli::parse();
    let owned_chains: Vec<String> = cli
        .chains
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let listener = tokio::net::TcpListener::bind(&cli.bind).await?;

    if !owned_chains.is_empty() {
        let gib = 1024u64 * 1024 * 1024;
        let node = MultiChainArchiveNode::open(MultiChainConfig {
            shard_id: cli.shard_id.clone(),
            data_dir: cli.data_dir.clone(),
            chains: owned_chains.clone(),
            auto_compact_blocks: cli.auto_compact_blocks,
            max_disk_bytes: cli.max_disk_gib.saturating_mul(gib),
            min_free_disk_bytes: cli.min_free_gib.saturating_mul(gib),
            max_sealed_volumes_per_chain: cli.max_volumes_per_chain,
            enable_sync: cli.sync,
            beacon_status_path: cli.beacon_status_path,
            peer_overrides: BTreeMap::new(),
        })?;
        node.spawn_background_tasks();

        let app = build_multi_chain_router(node);
        info!(
            bind = %cli.bind,
            shard_id = %cli.shard_id,
            data_dir = %cli.data_dir.display(),
            chains = ?owned_chains,
            sync = cli.sync,
            max_disk_gib = cli.max_disk_gib,
            min_free_gib = cli.min_free_gib,
            auto_compact_blocks = cli.auto_compact_blocks,
            "holo-evm-archive multi-chain shard listening"
        );
        axum::serve(listener, app).await?;
    } else {
        let archive = Arc::new(HoloEvmArchive::open(
            &cli.data_dir,
            ArchiveConfig {
                chain_id: cli.chain_id,
                auto_compact_blocks: cli.auto_compact_blocks,
            },
        )?);

        let app = build_router(archive.clone());
        info!(
            bind = %cli.bind,
            data_dir = %cli.data_dir.display(),
            chain_id = cli.chain_id,
            auto_compact_blocks = cli.auto_compact_blocks,
            "holo-evm-archive single-chain listening"
        );
        axum::serve(listener, app).await?;
    }
    Ok(())
}
