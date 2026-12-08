mod ingest;
mod live_feeder;
mod rpc_handlers;
mod spl_parse;
mod store;
mod webhooks;

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use clap::Parser;
use holo_common::rpc::{JsonRpcPayload, jsonrpc_error};
use ingest::{IngestBlockPayload, ingest_block_payload, ingest_holosol_ndjson, spawn_archive_watcher};
use rpc_handlers::handle_indexer_rpc;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{Arc, atomic::Ordering},
};
use store::{IndexStore, StoredAccount};
use tower_http::limit::RequestBodyLimitLayer;
use tracing::info;
use webhooks::{CreateWebhookReq, WebhookHub};

#[derive(Debug, Parser)]
#[command(name = "holo-indexer", about = "Holosol Plane 2 + Plane 3 LSM Secondary Indexer, Webhooks & E8 Archive Daemon")]
struct IndexerCli {
    #[arg(long, env = "HOLO_INDEXER_BIND", default_value = "0.0.0.0:8891")]
    bind: String,

    #[arg(long, env = "HOLO_INDEXER_DATA_DIR", default_value = "./holo-indexer-db")]
    data_dir: PathBuf,

    /// Optional Holosol E8-LZ4 archive directory to tail automatically
    #[arg(long, env = "HOLO_ARCHIVE_DIR")]
    archive_dir: Option<PathBuf>,

    /// Path to compiled `holosol-geyser-read` executable
    #[arg(long, env = "HOLO_READER_BIN", default_value = "/usr/local/bin/holosol-geyser-read")]
    reader_bin: PathBuf,

    /// Optional local Holosol leaf WebSocket URL for sub-second `confirmed` live account indexing
    #[arg(long, env = "HOLO_LIVE_FEEDER_WS")]
    live_feeder_ws: Option<String>,

    /// Extra program IDs to subscribe to at `confirmed` commitment (SPL Token & Token-2022 always included)
    #[arg(long, env = "HOLO_WATCHED_PROGRAMS", value_delimiter = ',')]
    watched_programs: Vec<String>,
}

struct IndexerState {
    store: Arc<IndexStore>,
    webhooks: Arc<WebhookHub>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "holo_indexer=info".into()),
        )
        .init();

    let cli = IndexerCli::parse();
    let store = Arc::new(IndexStore::open(&cli.data_dir)?);
    let webhooks = WebhookHub::new();

    if let Some(dir) = cli.archive_dir {
        spawn_archive_watcher(store.clone(), webhooks.clone(), dir, cli.reader_bin);
    }
    if let Some(ws_url) = cli.live_feeder_ws {
        live_feeder::spawn_confirmed_ws_feeder(
            store.clone(),
            webhooks.clone(),
            ws_url,
            cli.watched_programs,
        );
    }

    let state = Arc::new(IndexerState { store, webhooks });

    let app = Router::new()
        .route("/", post(handle_rpc))
        .route("/health", get(handle_health))
        .route("/ingest/accounts", post(handle_ingest_accounts))
        .route("/ingest/block", post(handle_ingest_block))
        .route("/ingest/ndjson", post(handle_ingest_ndjson))
        .route("/webhooks", post(handle_create_webhook).get(handle_list_webhooks))
        .layer(RequestBodyLimitLayer::new(64 * 1024 * 1024))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(&cli.bind).await?;
    info!(bind = %cli.bind, data_dir = %cli.data_dir.display(), "holo-indexer listening");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn handle_rpc(State(state): State<Arc<IndexerState>>, body: Bytes) -> Response {
    let payload = match JsonRpcPayload::parse(&body) {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(jsonrpc_error(Value::Null, -32700, format!("Parse error: {e}"))),
            )
                .into_response();
        }
    };

    match payload {
        JsonRpcPayload::Single(req) => {
            let res = handle_indexer_rpc(&state.store, &req);
            (StatusCode::OK, Json(res)).into_response()
        }
        JsonRpcPayload::Batch(reqs) => {
            let out: Vec<Value> = reqs
                .iter()
                .map(|r| handle_indexer_rpc(&state.store, r))
                .collect();
            (StatusCode::OK, Json(out)).into_response()
        }
    }
}

async fn handle_health(State(state): State<Arc<IndexerState>>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "highestSlot": state.store.highest_slot.load(Ordering::Relaxed),
        "indexedAccounts": state.store.total_accounts.load(Ordering::Relaxed),
        "totalLamports": state.store.total_lamports.load(Ordering::Relaxed),
        "webhooks": state.webhooks.hooks.len(),
    }))
}

async fn handle_ingest_accounts(
    State(state): State<Arc<IndexerState>>,
    Json(accts): Json<Vec<StoredAccount>>,
) -> Response {
    let mut ok = 0usize;
    for a in &accts {
        if let Err(e) = state.store.upsert_account(a) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": e.to_string(), "ingestedBeforeError": ok })),
            )
                .into_response();
        }
        ok += 1;
    }
    (StatusCode::OK, Json(json!({ "ingestedAccounts": ok }))).into_response()
}

async fn handle_ingest_block(
    State(state): State<Arc<IndexerState>>,
    Json(blk): Json<IngestBlockPayload>,
) -> Response {
    match ingest_block_payload(&state.store, &state.webhooks, blk) {
        Ok((accts, txs)) => (
            StatusCode::OK,
            Json(json!({ "ingestedAccounts": accts, "ingestedTransactions": txs })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_ingest_ndjson(State(state): State<Arc<IndexerState>>, body: String) -> Response {
    let slot = state.store.highest_slot.load(Ordering::Relaxed).saturating_add(1);
    match ingest_holosol_ndjson(&state.store, &state.webhooks, &body, slot, "", slot.saturating_sub(1), "") {
        Ok((accts, txs)) => (
            StatusCode::OK,
            Json(json!({ "ingestedAccounts": accts, "ingestedTransactions": txs })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_create_webhook(
    State(state): State<Arc<IndexerState>>,
    Json(req): Json<CreateWebhookReq>,
) -> Response {
    let reg = state.webhooks.register(req);
    (StatusCode::CREATED, Json(reg)).into_response()
}

async fn handle_list_webhooks(State(state): State<Arc<IndexerState>>) -> Json<Value> {
    let list: Vec<Value> = state
        .webhooks
        .hooks
        .iter()
        .map(|h| serde_json::to_value(h.value()).unwrap_or(Value::Null))
        .collect();
    Json(json!({ "webhooks": list }))
}
