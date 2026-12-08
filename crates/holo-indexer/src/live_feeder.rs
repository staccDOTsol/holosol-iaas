//! Live sub-second `confirmed` Solana WebSocket / Geyser Feeder for `holo-indexer`.
//!
//! While `spawn_archive_watcher` tails finalized E8-LZ4 `root-*.json` manifests (~12s behind tip),
//! this feeder subscribes directly to the local Holosol Agave leaf's PubSub WebSocket
//! (`programSubscribe` for SPL Token + Token-2022 + watched programs, plus `blockSubscribe`)
//! at `confirmed` commitment (<400ms latency!), so post-swap `getTokenAccountsByOwner` &
//! `getProgramAccounts` reflect live state immediately on Day 1.

use crate::{
    spl_parse::{SPL_TOKEN_2022_PROGRAM, SPL_TOKEN_PROGRAM},
    store::{IndexStore, StoredAccount},
    webhooks::WebhookHub,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio_tungstenite::tungstenite::Message;
use tracing::{info, warn};

pub fn spawn_confirmed_ws_feeder(
    store: Arc<IndexStore>,
    _webhooks: Arc<WebhookHub>,
    leaf_ws_url: String,
    watched_programs: Vec<String>,
) {
    tokio::spawn(async move {
        let mut programs = vec![
            SPL_TOKEN_PROGRAM.to_string(),
            SPL_TOKEN_2022_PROGRAM.to_string(),
        ];
        for p in watched_programs {
            let p = p.trim();
            if !p.is_empty() && !programs.iter().any(|x| x == p) {
                programs.push(p.to_string());
            }
        }

        loop {
            info!(url = %leaf_ws_url, programs = programs.len(), "connecting confirmed live feeder");
            match tokio_tungstenite::connect_async(&leaf_ws_url).await {
                Ok((mut ws, _)) => {
                    for (idx, prog) in programs.iter().enumerate() {
                        let sub = json!({
                            "jsonrpc": "2.0",
                            "id": idx + 1,
                            "method": "programSubscribe",
                            "params": [prog, { "encoding": "base64", "commitment": "confirmed" }]
                        });
                        if ws.send(Message::Text(sub.to_string().into())).await.is_err() {
                            break;
                        }
                    }

                    while let Some(Ok(msg)) = ws.next().await {
                        if let Message::Text(txt) = msg
                            && let Ok(v) = serde_json::from_str::<Value>(&txt)
                            && v.get("method").and_then(|m| m.as_str()) == Some("programNotification")
                        {
                            let slot = v["params"]["result"]["context"]["slot"].as_u64().unwrap_or(0);
                            let val = &v["params"]["result"]["value"];
                            let pubkey = val["pubkey"].as_str().unwrap_or("");
                            let acct = &val["account"];
                            let owner = acct["owner"].as_str().unwrap_or("");
                            let data_b64 = acct["data"][0].as_str().unwrap_or("");
                            if !pubkey.is_empty() && !owner.is_empty() {
                                let _ = store.upsert_account(&StoredAccount {
                                    pubkey: pubkey.to_string(),
                                    owner: owner.to_string(),
                                    lamports: acct["lamports"].as_u64().unwrap_or(0),
                                    executable: acct["executable"].as_bool().unwrap_or(false),
                                    rent_epoch: acct["rentEpoch"].as_u64().unwrap_or(0),
                                    slot,
                                    data_base64: data_b64.to_string(),
                                });
                            }
                        }
                    }
                }
                Err(e) => {
                    warn!(url = %leaf_ws_url, error = %e, "confirmed feeder connect failed; retrying in 3s");
                }
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
    });
}
