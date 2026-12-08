//! Helius-compatible webhook registry & async dispatcher (direct drop-in for `torosol/web/functions/api/webhook/helius.ts`).

use crate::store::StoredTransaction;
use dashmap::DashMap;
use hmac::{Hmac, Mac};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::Sha256;
use std::sync::Arc;
use tracing::warn;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRegistration {
    pub webhook_id: String,
    pub webhook_url: String,
    pub account_addresses: Vec<String>,
    /// Sent as `Authorization: <auth_header>` (matches Helius webhook secret convention)
    pub auth_header: Option<String>,
    pub hmac_secret: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWebhookReq {
    pub webhook_url: String,
    pub account_addresses: Vec<String>,
    pub auth_header: Option<String>,
    pub hmac_secret: Option<String>,
}

pub struct WebhookHub {
    pub hooks: DashMap<String, WebhookRegistration>,
    pub http: Client,
}

impl WebhookHub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            hooks: DashMap::new(),
            http: Client::builder()
                .timeout(std::time::Duration::from_secs(10))
                .build()
                .expect("webhook http client"),
        })
    }

    pub fn register(&self, req: CreateWebhookReq) -> WebhookRegistration {
        let id = format!("wh_{}", uuid::Uuid::new_v4().simple());
        let reg = WebhookRegistration {
            webhook_id: id.clone(),
            webhook_url: req.webhook_url,
            account_addresses: req.account_addresses,
            auth_header: req.auth_header,
            hmac_secret: req.hmac_secret,
        };
        self.hooks.insert(id, reg.clone());
        reg
    }

    pub fn dispatch_tx(self: &Arc<Self>, tx: StoredTransaction) {
        if self.hooks.is_empty() {
            return;
        }
        let matching: Vec<WebhookRegistration> = self
            .hooks
            .iter()
            .filter(|h| {
                h.account_addresses.is_empty()
                    || h.account_addresses
                        .iter()
                        .any(|addr| tx.account_keys.iter().any(|k| k == addr))
            })
            .map(|h| h.value().clone())
            .collect();

        if matching.is_empty() {
            return;
        }

        // Helius-compatible array payload
        let payload_bytes = serde_json::to_vec(&json!([{
            "signature": tx.signature,
            "slot": tx.slot,
            "timestamp": tx.block_time.unwrap_or(0),
            "fee": tx.fee,
            "accountData": tx.account_keys.iter().map(|k| json!({"account": k})).collect::<Vec<_>>(),
            "transactionError": tx.err,
            "source": "HOLOSOL_GEYSER",
        }]))
        .unwrap_or_default();

        let http = self.http.clone();
        tokio::spawn(async move {
            for hook in matching {
                let mut req = http
                    .post(&hook.webhook_url)
                    .header("content-type", "application/json")
                    .body(payload_bytes.clone());
                if let Some(auth) = &hook.auth_header {
                    req = req.header("authorization", auth);
                }
                if let Some(secret) = &hook.hmac_secret
                    && let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes())
                {
                    mac.update(&payload_bytes);
                    let sig = hex::encode(mac.finalize().into_bytes());
                    req = req.header("x-holosol-signature", sig);
                }
                if let Err(e) = req.send().await {
                    warn!(webhook = %hook.webhook_id, url = %hook.webhook_url, error = %e, "webhook delivery failed");
                }
            }
        });
    }
}
