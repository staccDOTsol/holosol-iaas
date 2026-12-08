//! Holosol E8 Holographic EVM Archive Daemon & Reth ExEx Sink.

use clap::Parser;
use holo_evm_archive::{
    exex_ingest::build_router,
    store::{ArchiveConfig, HoloEvmArchive},
};
use std::{path::PathBuf, sync::Arc};
use tracing::info;

#[derive(Debug, Parser)]
#[command(
    name = "holo-evm-archive",
    about = "Holosol E8 holographic self-healing EVM archive server & Reth ExEx sink"
)]
struct ArchiveCli {
    /// Listen address for JSON-RPC archival queries & Reth ExEx commit sink
    #[arg(long, env = "HOLO_EVM_ARCHIVE_BIND", default_value = "0.0.0.0:8895")]
    bind: String,

    /// On-disk archive directory (`wal.e8log` + `volumes/*.he8v`)
    #[arg(
        long,
        env = "HOLO_EVM_ARCHIVE_DATA_DIR",
        default_value = "./holo-evm-archive-db"
    )]
    data_dir: PathBuf,

    /// EVM chain ID served by `eth_chainId` and reported on `/health` & `/stats`
    #[arg(long, env = "HOLO_EVM_CHAIN_ID", default_value_t = 1)]
    chain_id: u64,

    /// Automatically seal pending WAL blocks into an E8 volume every N blocks (0 disables)
    #[arg(long, env = "HOLO_EVM_AUTO_COMPACT_BLOCKS", default_value_t = 64)]
    auto_compact_blocks: usize,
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
    let archive = Arc::new(HoloEvmArchive::open(
        &cli.data_dir,
        ArchiveConfig {
            chain_id: cli.chain_id,
            auto_compact_blocks: cli.auto_compact_blocks,
        },
    )?);

    let app = build_router(archive.clone());
    let listener = tokio::net::TcpListener::bind(&cli.bind).await?;
    info!(
        bind = %cli.bind,
        data_dir = %cli.data_dir.display(),
        chain_id = cli.chain_id,
        auto_compact_blocks = cli.auto_compact_blocks,
        "holo-evm-archive listening"
    );
    axum::serve(listener, app).await?;
    Ok(())
}
