mod app_usage;
mod browser_shim;
mod cherry;
mod config;
mod evm_rpc;
mod facilitator;
mod grpc_auth;
mod grpc_meter;
mod grpc_server;
mod history;
mod http_rpc;
mod owned;
mod router;
mod session_charge;
mod site_keys;
mod snapshots;
mod state;
mod stream_http;
mod stream_hub;
mod sweeper;
mod wares;
mod ws_rpc;

use axum::{
    Router, middleware,
    routing::{get, post},
};
use clap::Parser;
use config::GwConfig;
use state::AppState;
use tower_http::{
    cors::{Any, CorsLayer},
    limit::RequestBodyLimitLayer,
};
use tracing::{error, info};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "holo_gw=info,tower_http=warn".into()),
        )
        .init();

    let mut cfg = GwConfig::parse();
    for removed in owned::enforce(&mut cfg)? {
        info!(%removed, "own machines only: upstream switched off");
    }
    let bind = cfg.bind.clone();
    let grpc_bind = cfg.grpc_bind.clone();
    let state = AppState::new(cfg);

    // Background slot-lag health monitor + voucher sweeper + active-active CRDT sync + streaming hub pumps
    state.clone().spawn_health_loop();
    state.clone().spawn_peer_sync_loop();
    state.stream_hub.clone().spawn_background_loops(state.clone());
    sweeper::spawn_voucher_sweeper(state.clone());
    site_keys::spawn(state.clone());
    wares::spawn_wares_loop(state.clone());

    // Spawn Yellowstone Dragon's Mouth HTTP/2 gRPC server on HOLO_GRPC_BIND
    if !grpc_bind.trim().is_empty() && !grpc_bind.eq_ignore_ascii_case("disabled") {
        let grpc_addr: std::net::SocketAddr = grpc_bind.parse()?;
        let grpc_state = state.clone();
        tokio::spawn(async move {
            if let Err(e) = grpc_server::serve_grpc(grpc_state, grpc_addr).await {
                error!(error = %e, bind = %grpc_addr, "Yellowstone gRPC server exited with error");
            }
        });
    }

    let app = Router::new()
        // Unified Solana RPC HTTP (POST /), WebSocket (GET / Upgrade), & Plain GET/HEAD Discovery on one domain!
        .route(
            "/",
            post(http_rpc::handle_rpc_post)
                .get(ws_rpc::handle_ws_upgrade)
                .head(ws_rpc::handle_ws_upgrade),
        )
        .route(
            "/ws",
            get(ws_rpc::handle_ws_upgrade).head(ws_rpc::handle_ws_upgrade),
        )
        // Multi-chain EVM JSON-RPC 2.0 over x402 v2 (`elysium`, `base`, `ethereum`, `hyperevm`, `arbitrum`, ...)
        .route("/evm/{chain}", post(evm_rpc::handle_evm_rpc_post))
        .route("/evm/{chain}/health", get(evm_rpc::handle_evm_health))
        // Continuous streaming (NDJSON/SSE + public telemetry + internal multi-region peer relay)
        .route("/x402/stream", post(stream_http::handle_x402_stream))
        .route("/stream/info", get(stream_http::handle_stream_info))
        .route(
            "/internal/stream/push",
            post(stream_http::handle_internal_stream_push),
        )
        .route(
            "/internal/stream/replay",
            get(stream_http::handle_internal_stream_replay),
        )
        // x402 v2 discovery, zero-SDK browser shim, session top-up, browser WS ticket, 1-click Cherry dedicated deploy
        .route("/x402.js", get(browser_shim::handle_x402_browser_script))
        .route("/.well-known/x402.json", get(http_rpc::handle_pricing))
        .route("/x402/pricing", get(http_rpc::handle_pricing))
        .route("/x402/session", post(http_rpc::handle_session_topup))
        .route("/x402/session/charge", post(session_charge::handle_session_charge))
        .route("/x402/ws-ticket", post(http_rpc::handle_ws_ticket))
        .route("/x402/grpc-auth", post(grpc_auth::handle_grpc_ext_authz).get(grpc_auth::handle_grpc_ext_authz))
        .route("/x402/nodes", post(cherry::deploy_node))
        .route("/x402/nodes/{node_id}", get(cherry::get_node))
        .route("/x402/nodes/{node_id}/bind", post(cherry::bind_node_ready))
        .route("/x402/vouchers", get(http_rpc::handle_list_vouchers))
        // Solana mainnet genesis & x402-monetized compact snapshot streaming (:8899 & HTTPS)
        .route(
            "/genesis.tar.bz2",
            get(snapshots::handle_genesis).head(snapshots::handle_genesis),
        )
        .route(
            "/snapshot.tar.bz2",
            get(snapshots::handle_snapshot_alias).head(snapshots::handle_snapshot_alias),
        )
        .route(
            "/snapshot.tar.zst",
            get(snapshots::handle_snapshot_alias).head(snapshots::handle_snapshot_alias),
        )
        .route(
            "/incremental-snapshot.tar.bz2",
            get(snapshots::handle_snapshot_alias).head(snapshots::handle_snapshot_alias),
        )
        .route(
            "/incremental-snapshot.tar.zst",
            get(snapshots::handle_snapshot_alias).head(snapshots::handle_snapshot_alias),
        )
        .route(
            "/snapshots/{filename}",
            get(snapshots::handle_snapshot_named).head(snapshots::handle_snapshot_named),
        )
        // Health, telemetry, internal peer CRDT sync, and admin API key bootstrap
        .route("/health", get(http_rpc::handle_health))
        .route("/metrics", get(http_rpc::handle_metrics))
        .route(
            "/internal/sync",
            get(http_rpc::handle_internal_sync_get).post(http_rpc::handle_internal_sync_post),
        )
        .route("/admin/keys", post(http_rpc::handle_admin_mint_key))
        .fallback(snapshots::handle_root_snapshot_fallback)
        .layer(middleware::from_fn_with_state(state.clone(), site_keys::middleware))
        .layer(RequestBodyLimitLayer::new(16 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            wares::wares_headers_middleware,
        ))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods(Any)
                .allow_headers(Any)
                .expose_headers(Any),
        )
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind(&bind).await?;
    let archival_redacted: Vec<String> = state
        .archival_providers
        .iter()
        .map(|p| format!("{}:{}", p.label, config::redact_rpc_url(&p.url)))
        .collect();
    let leaves_redacted: Vec<String> = state
        .cfg
        .leaf_urls
        .iter()
        .map(|u| config::redact_rpc_url(u))
        .collect();
    let peers_redacted: Vec<String> = state
        .cfg
        .peer_urls
        .iter()
        .map(|u| config::redact_rpc_url(u))
        .collect();
    info!(
        bind = %bind,
        grpc_bind = %grpc_bind,
        node_id = %state.cfg.node_id,
        region = %state.cfg.node_region_label(),
        fee_payer = %state.fee_payer_pubkey,
        public_url = %config::redact_rpc_url(&state.cfg.public_url),
        peers = ?peers_redacted,
        leaves = ?leaves_redacted,
        evm_chains = ?state.evm_upstreams.keys().collect::<Vec<_>>(),
        indexer = %config::redact_rpc_url(&state.cfg.indexer_url),
        archival_overflow = ?archival_redacted,
        "holo-gw Plane 0 x402 v2 gateway listening"
    );
    axum::serve(listener, app).await?;
    Ok(())
}
