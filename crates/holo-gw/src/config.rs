use clap::Parser;
use holo_common::x402::{
    ELYSIUM_CAIP2, ELYSIUM_RPC_DEFAULT, NOFLOWERS_TOKEN_ADDRESS, SOLANA_MAINNET_CAIP2,
    USDC_MAINNET_MINT,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Parser, Serialize, Deserialize)]
#[command(name = "holo-gw", about = "Holosol Plane 0 x402 v2 Solana RPC + WSS + Cherry 1-Click Gateway")]
pub struct GwConfig {
    /// Listen bind address (e.g. 0.0.0.0:8080)
    #[arg(long, env = "HOLO_GW_BIND", default_value = "0.0.0.0:8080")]
    pub bind: String,

    /// Yellowstone Dragon's Mouth HTTP/2 gRPC bind address (set empty or "disabled" to skip)
    #[arg(long, env = "HOLO_GRPC_BIND", default_value = "127.0.0.1:10000")]
    pub grpc_bind: String,

    /// Public Yellowstone gRPC endpoint advertised in /stream/info & /.well-known/x402.json
    #[arg(long, env = "HOLO_GRPC_PUBLIC_URL", default_value = "https://grpc.holosol.xyz")]
    pub grpc_public_url: String,

    /// Yellowstone gRPC plugin on our own validator. When set, every `geyser.Geyser` call is metered and
    /// passed to it; when unset, the smaller built-in stream answers. Must be in HOLO_OWNED_UPSTREAMS.
    #[arg(long, env = "HOLO_GRPC_UPSTREAM")]
    pub grpc_upstream: Option<String>,

    /// Servers we run ourselves, as `host:port` or URLs. Loopback ports must be listed too.
    #[arg(long, env = "HOLO_OWNED_UPSTREAMS", value_delimiter = ',')]
    pub owned_upstreams: Vec<String>,

    /// Site endpoint that moves credits from a holosol.xyz key to this server. Needs HOLO_FLEET_TOKEN.
    #[arg(long, env = "HOLO_SESSION_DRAW_URL")]
    pub session_draw_url: Option<String>,

    /// Lanes that may only use HOLO_OWNED_UPSTREAMS: `solana`, `evm`
    #[arg(long, env = "HOLO_OWNED_ONLY", value_delimiter = ',')]
    pub owned_only: Vec<String>,

    /// Optional explicit region label (e.g. "eu-frankfurt", "eu-stockholm"); inferred from node_id if unset
    #[arg(long, env = "HOLO_NODE_REGION")]
    pub node_region: Option<String>,

    /// Public base URL advertised in x402 PaymentRequired resource.url
    #[arg(long, env = "HOLO_PUBLIC_URL", default_value = "https://rpc.holosol.xyz")]
    pub public_url: String,

    /// Comma-separated Plane 1 Holosol Agave HTTP RPC leaf URLs
    #[arg(long, env = "HOLO_LEAF_URLS", value_delimiter = ',', default_value = "http://127.0.0.1:8899")]
    pub leaf_urls: Vec<String>,

    /// Comma-separated Plane 1 Holosol Agave WebSocket URLs (paired with leaf_urls)
    #[arg(long, env = "HOLO_LEAF_WS_URLS", value_delimiter = ',', default_value = "ws://127.0.0.1:8900")]
    pub leaf_ws_urls: Vec<String>,

    /// Plane 2 + Plane 3 Holosol Indexer & E8 Archive HTTP URL
    #[arg(long, env = "HOLO_INDEXER_URL", default_value = "http://127.0.0.1:8891")]
    pub indexer_url: String,

    /// Comma-separated Plane 2 GPA/indexer failover URLs (used automatically on 429/5xx)
    #[arg(
        long,
        env = "HOLO_INDEXER_FALLBACK_URLS",
        value_delimiter = ',',
        default_value = "https://api.mainnet-beta.solana.com"
    )]
    pub indexer_fallback_urls: Vec<String>,

    /// Optional separate Plane 3 E8 Archive URL (defaults to indexer_url)
    #[arg(long, env = "HOLO_ARCHIVE_URL")]
    pub archive_url: Option<String>,

    /// Optional dedicated Old Faithful full-history Solana RPC endpoint tried first on pruned archival misses
    #[arg(long, env = "OLD_FAITHFUL_RPC_URL", hide_env_values = true)]
    pub old_faithful_rpc_url: Option<String>,

    /// Seconds a request may queue for a rate-limited upstream: one full 10 s window, and less than the
    /// 12 s after which common clients give up. Set 0 on a node that serves as another node's leaf, so
    /// the node facing the client does the waiting.
    #[arg(long, env = "HOLO_UPSTREAM_WAIT_SECS", default_value_t = 11)]
    pub upstream_wait_secs: u64,

    /// Comma-separated full-history RPC endpoints, tried in order when the leaf has pruned the answer
    /// (defaults to the indexer fallbacks)
    #[arg(long, env = "ARCHIVAL_FALLBACK_RPC_URL", value_delimiter = ',', hide_env_values = true)]
    pub archival_fallback_rpc_url: Vec<String>,

    /// Optional upstream SWQoS / Jito / Sender endpoints for Plane 4 sendTransaction fanout
    #[arg(long, env = "HOLO_SENDTX_FANOUT_URLS", value_delimiter = ',')]
    pub sendtx_fanout_urls: Vec<String>,

    /// Max allowed slot lag before draining a leaf node from rotation
    #[arg(long, env = "HOLO_MAX_SLOT_LAG", default_value_t = 8)]
    pub max_slot_lag: u64,

    /// Max seconds a leaf's on-chain Clock may trail wall time before it is
    /// marked unhealthy. Catches a leaf that is far behind the cluster even
    /// when every leaf this gateway sees is behind by the same amount.
    #[arg(long, env = "HOLO_MAX_CLOCK_LAG_SECS", default_value_t = 90)]
    pub max_clock_lag_secs: i64,

    /// Solana CAIP-2 network id
    #[arg(long, env = "HOLO_SOLANA_NETWORK", default_value = SOLANA_MAINNET_CAIP2)]
    pub solana_network: String,

    /// Solana USDC mint accepted for x402
    #[arg(long, env = "HOLO_USDC_MINT", default_value = USDC_MAINNET_MINT)]
    pub usdc_mint: String,

    /// Solana USDC ATA receiving x402 payments
    #[arg(long, env = "HOLO_PAY_TO_USDC", default_value = "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth")]
    pub pay_to_usdc: String,

    /// Solana native SOL pubkey receiving x402 SOL payments
    #[arg(long, env = "HOLO_PAY_TO_SOL", default_value = "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth")]
    pub pay_to_sol: String,

    /// Solana on-chain holo-escrow program ID for batch-settlement vouchers
    #[arg(long, env = "HOLO_ESCROW_PROGRAM", default_value = "HoLoEscrow111111111111111111111111111111111")]
    pub escrow_program: String,

    /// Hex-encoded 32-byte Ed25519 seed for gateway feePayer sponsorship & ticket HMAC
    /// (generated ephemerally if omitted; set explicitly in production!)
    #[arg(long, env = "HOLO_FEE_PAYER_SEED_HEX", hide_env_values = true)]
    pub fee_payer_seed_hex: Option<String>,

    /// Elysium CAIP-2 network for NOFLOWERS ERC-20 x402 rail
    #[arg(long, env = "HOLO_ELYSIUM_NETWORK", default_value = ELYSIUM_CAIP2)]
    pub elysium_network: String,

    /// Elysium JSON-RPC URL for verifying NOFLOWERS ERC-20 transfers
    #[arg(long, env = "HOLO_ELYSIUM_RPC", default_value = ELYSIUM_RPC_DEFAULT)]
    pub elysium_rpc: String,

    /// Comma-separated EVM `chain=rpc_url` upstreams served via `POST /evm/{chain}`
    #[arg(
        long,
        env = "HOLO_EVM_UPSTREAMS",
        default_value = holo_common::evm::DEFAULT_EVM_UPSTREAMS
    )]
    pub evm_upstreams: String,

    /// More providers for batched EVM reads, tried in order when the upstream above is rate limited or
    /// refuses the batch: `chain=url|url,chain2=url`
    #[arg(
        long,
        env = "HOLO_EVM_BATCH_PEERS",
        default_value = holo_common::evm::DEFAULT_EVM_BATCH_PEERS
    )]
    pub evm_batch_peers: String,

    /// Optional Holosol E8 EVM archive HTTP URL (`holo-evm-archive`) for local-first serving & historical fallback
    #[arg(long, env = "HOLO_EVM_ARCHIVE_URL")]
    pub evm_archive_url: Option<String>,

    /// Comma-separated EVM chain slugs owned locally by this shard's `holo-evm-archive`
    #[arg(long, env = "HOLO_EVM_LOCAL_CHAINS", value_delimiter = ',')]
    pub evm_local_chains: Vec<String>,

    /// NOFLOWERS ERC-20 contract address on Elysium (99901)
    #[arg(long, env = "HOLO_NOFLOWERS_TOKEN", default_value = NOFLOWERS_TOKEN_ADDRESS)]
    pub noflowers_token: String,

    /// EVM treasury address receiving NOFLOWERS x402 payments
    #[arg(long, env = "HOLO_PAY_TO_EVM", default_value = "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1")]
    pub pay_to_evm: String,

    /// Price per credit in micro-USDC (1e-6 USDC). Default: 5 = $0.000005/credit ($5 / 1M credits)
    #[arg(long, env = "HOLO_MICRO_USDC_PER_CREDIT", default_value_t = 5)]
    pub micro_usdc_per_credit: u64,

    /// Price per credit in lamports (1e-9 SOL). Default: 35 (~$0.000005 @ ~$140/SOL)
    #[arg(long, env = "HOLO_LAMPORTS_PER_CREDIT", default_value_t = 35)]
    pub lamports_per_credit: u64,

    /// Price for a 200,000-credit ($1) session top-up in NOFLOWERS wei (18 decimals, configurable)
    #[arg(long, env = "HOLO_NOFLOWERS_SESSION_WEI", default_value = "100000000000000000000")]
    pub noflowers_session_wei: String,

    /// Credits minted per $1 exact session top-up (default: 200,000 credits)
    #[arg(long, env = "HOLO_SESSION_TOPUP_CREDITS", default_value_t = 200_000)]
    pub session_topup_credits: u64,

    /// Micro-USDC charged for a 1-click dedicated Cherry 64GB leaf node (30-day default: $299 = 299_000_000)
    #[arg(long, env = "HOLO_DEDICATED_NODE_MICRO_USDC", default_value_t = 299_000_000)]
    pub dedicated_node_micro_usdc: u64,

    /// Pre-seeded API keys in format `key1:credits1,key2:credits2` (for internal apps like torosol.fun)
    #[arg(long, env = "HOLO_BOOTSTRAP_API_KEYS", value_delimiter = ',', hide_env_values = true)]
    pub bootstrap_api_keys: Vec<String>,

    /// Admin bearer secret for minting/topping up API keys or inspecting fleet state
    #[arg(long, env = "HOLO_ADMIN_SECRET", default_value = "holosol-dev-admin", hide_env_values = true)]
    pub admin_secret: String,

    /// Bearer token for trusted first-party apps (e.g. the FTL server) to charge prepaid sessions
    /// via POST /x402/session/charge. Endpoint is disabled (404) when unset, empty or whitespace.
    #[arg(long, env = "HOLOSOL_APP_CHARGE_TOKEN")]
    pub app_charge_token: Option<String>,

    /// Cherry Servers API token (enables live 1-click POST /x402/nodes bare-metal provisioning)
    #[arg(long, env = "CHERRY_AUTH_TOKEN", hide_env_values = true)]
    pub cherry_auth_token: Option<String>,

    /// Cherry Servers Project ID for 1-click deployments
    #[arg(long, env = "CHERRY_PROJECT_ID")]
    pub cherry_project_id: Option<String>,

    /// Local VLAN snapshot mirror URL passed to newly deployed dedicated Cherry leaves
    #[arg(long, env = "HOLO_VLAN_SNAPSHOT_URL", default_value = "http://10.42.0.10:8090")]
    pub vlan_snapshot_url: String,

    /// If true, allow verifying exact Solana/EVM payment txs in local dev mode without broadcasting to mainnet
    #[arg(long, env = "HOLO_DEV_OFFLINE_SETTLE", default_value_t = false)]
    pub dev_offline_settle: bool,

    /// Unique gateway node identifier for active-active CRDT peer sync (e.g. `holosol-eu-1`, `holosol-fra-1`)
    #[arg(long, env = "HOLO_NODE_ID", default_value = "holosol-node-1")]
    pub node_id: String,

    /// Comma-separated peer gateway base URLs for active-active CRDT session/credit/tx sync
    #[arg(long, env = "HOLO_PEER_URLS", value_delimiter = ',')]
    pub peer_urls: Vec<String>,

    /// Path to persist API keys, balances, vouchers, and dedicated nodes (JSON snapshot)
    #[arg(long, env = "HOLO_STATE_PATH", default_value = "./holo-gw-state.json")]
    pub state_path: String,

    /// Hourly hardware burn rate for this node in EUR (exposed via `GET /metrics` for fleet P&L)
    #[arg(long, env = "HOLO_NODE_HOURLY_BURN_EUR", default_value_t = 0.0)]
    pub node_hourly_burn_eur: f64,

    /// Max slots retained in the hot in-RAM stream replay ring (bounded for 64 GiB Agave co-residency)
    #[arg(long, env = "HOLO_STREAM_RING_SLOTS", default_value_t = crate::stream_hub::RAM_RING_CAPACITY_SLOTS)]
    pub stream_ring_slots: usize,

    /// Optional internal fleet bypass token (serves local-Agave-first RPC & snapshots with X-Holosol-Caller: stacc-fleet)
    #[arg(long, env = "HOLO_FLEET_TOKEN")]
    pub fleet_token: Option<String>,

    /// Local directory holding compact Solana mainnet snapshot archives (`snapshot-*.tar.zst`)
    #[arg(long, env = "HOLO_SNAPSHOTS_DIR", default_value = "/mnt/ledger/snapshots")]
    pub snapshots_dir: String,

    /// Local path to Solana mainnet `genesis.tar.bz2`
    #[arg(long, env = "HOLO_GENESIS_PATH", default_value = "/mnt/ledger/ledger/genesis.tar.bz2")]
    pub genesis_path: String,

    /// Optional 302 redirect target for `/genesis.tar.bz2` on gateway-only nodes without a local ledger
    #[arg(long, env = "HOLO_GENESIS_FALLBACK_URL")]
    pub genesis_fallback_url: Option<String>,

    /// Credits charged per full mainnet snapshot download (default: 200 cr = $0.01 @ 50 micro-USDC/cr)
    #[arg(long, env = "HOLO_SNAPSHOT_FULL_CREDITS", default_value_t = 200)]
    pub snapshot_full_credits: u64,

    /// Credits charged per incremental mainnet snapshot download (default: 20 cr = $0.001 @ 50 micro-USDC/cr)
    #[arg(long, env = "HOLO_SNAPSHOT_INC_CREDITS", default_value_t = 20)]
    pub snapshot_inc_credits: u64,
}

impl GwConfig {
    pub fn node_region_label(&self) -> String {
        if let Some(ref r) = self.node_region
            && !r.trim().is_empty()
        {
            return r.trim().to_string();
        }
        let lower = self.node_id.to_lowercase();
        if lower.contains("fra") {
            "eu-frankfurt".into()
        } else if lower.contains("eu-1") || lower.contains("sto") || lower.contains("se") {
            "eu-stockholm".into()
        } else {
            self.node_id.clone()
        }
    }

    /// Configured first-party app charge token, or None if unset/empty/whitespace.
    pub fn app_charge_token(&self) -> Option<&str> {
        self.app_charge_token
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
    }

    pub fn archive_endpoint(&self) -> &str {
        self.archive_url.as_deref().unwrap_or(&self.indexer_url)
    }

    /// Ordered deduplicated Plane 2 GPA/indexer failover chain: primary `indexer_url` followed
    /// by configured `indexer_fallback_urls`.
    pub fn indexer_failover_chain(&self) -> Vec<String> {
        let mut out = Vec::new();
        let primary = self.indexer_url.trim();
        if !primary.is_empty() {
            out.push(primary.to_string());
        }
        for u in &self.indexer_fallback_urls {
            let clean = u.trim();
            if !clean.is_empty() && !out.iter().any(|x| x == clean) {
                out.push(clean.to_string());
            }
        }
        out
    }

    pub fn parsed_evm_upstreams(&self) -> std::collections::BTreeMap<String, String> {
        holo_common::evm::parse_evm_upstreams(&self.evm_upstreams)
    }

    pub fn parsed_evm_batch_peers(&self) -> std::collections::BTreeMap<String, Vec<String>> {
        holo_common::evm::parse_evm_upstreams(&self.evm_batch_peers)
            .into_iter()
            .map(|(chain, urls)| {
                let urls = urls.split('|').map(str::trim).filter(|u| !u.is_empty());
                (chain, urls.map(String::from).collect())
            })
            .collect()
    }
}

/// Strips userinfo, path, query string, and fragment from an RPC URL so credentials in ANY
/// position (`?api-key=...`, `/v2/<secret>`, `user:pass@host`) are never leaked in logs, errors, or `/health`.
pub fn redact_rpc_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        let scheme = parsed.scheme();
        if let Some(host) = parsed.host_str() {
            let formatted_host = if host.contains(':') && !host.starts_with('[') {
                format!("[{host}]")
            } else {
                host.to_string()
            };
            return match parsed.port() {
                Some(port) => format!("{scheme}://{formatted_host}:{port}"),
                None => format!("{scheme}://{formatted_host}"),
            };
        }
        return format!("{scheme}://[REDACTED]");
    }
    "[REDACTED_URL]".to_string()
}

/// Normalizes an endpoint URL for duplicate/self-reference detection across logical tiers.
pub fn normalize_endpoint_identity(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut parsed) = reqwest::Url::parse(trimmed) {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.set_fragment(None);
        let path = parsed.path().trim_end_matches('/').to_string();
        parsed.set_path(&path);
        return parsed.to_string();
    }
    trimmed.trim_end_matches('/').to_string()
}
