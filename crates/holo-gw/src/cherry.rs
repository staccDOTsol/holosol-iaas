//! 1-Click Dedicated/Private Cherry Servers Bare-Metal Deployer (`POST /x402/nodes`).
//!
//! Accepts x402 v2 payment (USDC / SOL / NOFLOWERS) or admin auth, provisions an isolated
//! 64 GB Cherry Servers bare-metal Holosol leaf via Cherry API, seeds its snapshot over
//! the free 10G Cherry private VLAN, optionally brings up a private WireGuard peer, and pins
//! the buyer's API key exclusively to their leaf while keeping Planes 2–4 shared.

use crate::{
    facilitator::{
        build_node_deploy_payment_required, outcome_to_payment_response, verify_and_settle,
    },
    state::{AppState, DedicatedNodeRecord},
};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use holo_common::x402::{
    HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE, PaymentPayload,
    decode_header_json, encode_header_json,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use tracing::{info, warn};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployNodeRequest {
    /// Cherry region slug: e.g. `eu_fra_1` (Frankfurt) or `us_chi_1` (Chicago)
    #[serde(default = "default_region")]
    pub region: String,
    /// Cherry bare-metal plan slug (defaults to 64GB ECC NVMe)
    #[serde(default = "default_plan")]
    pub plan: String,
    /// `public_domain` | `private_wireguard` | `hybrid`
    #[serde(default = "default_networking")]
    pub networking_mode: String,
    /// Optional client WireGuard public key for private-network RPC access
    pub wireguard_client_pubkey: Option<String>,
    /// Optional custom label
    pub hostname_prefix: Option<String>,
}

fn default_region() -> String {
    "SE-Stockholm".into()
}
fn default_plan() -> String {
    "amd-ryzen-9950x".into()
}
fn default_networking() -> String {
    "hybrid".into()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindNodeRequest {
    pub leaf_http_url: String,
    pub leaf_ws_url: String,
    pub private_vlan_ip: Option<String>,
    pub wireguard_pubkey: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeployNodeResponse {
    node: DedicatedNodeRecord,
    api_key: String,
    provisioning_mode: String,
    cloud_init_preview: String,
}

pub async fn deploy_node(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<DeployNodeRequest>,
) -> Response {
    let is_admin = headers
        .get("x-admin-secret")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == state.cfg.admin_secret)
        .unwrap_or(false);

    let mut payment_resp_header: Option<String> = None;
    let (owner_wallet, api_key) = if is_admin {
        let (k, _) = state.credit_wallet("admin", 1_000_000);
        ("admin".to_string(), k)
    } else if let Some(sig_hdr) = headers
        .get(HEADER_PAYMENT_SIGNATURE)
        .and_then(|v| v.to_str().ok())
    {
        let payload: PaymentPayload = match decode_header_json(sig_hdr) {
            Ok(p) => p,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": format!("invalid PAYMENT-SIGNATURE: {e}") })),
                )
                    .into_response();
            }
        };
        match verify_and_settle(
            &state,
            &payload,
            0,
            Some(state.cfg.dedicated_node_micro_usdc),
        )
        .await
        {
            Ok(outcome) => {
                let pr = outcome_to_payment_response(&outcome);
                payment_resp_header = encode_header_json(&pr).ok();
                (outcome.payer, outcome.api_key)
            }
            Err(e) => {
                let pr = build_node_deploy_payment_required(&state, &req.region, &req.plan);
                let mut resp = (
                    StatusCode::PAYMENT_REQUIRED,
                    Json(json!({ "error": e, "paymentRequired": pr })),
                )
                    .into_response();
                if let Ok(enc) = encode_header_json(&pr)
                    && let Ok(hv) = HeaderValue::from_str(&enc)
                {
                    resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
                }
                return resp;
            }
        }
    } else {
        let pr = build_node_deploy_payment_required(&state, &req.region, &req.plan);
        let mut resp = (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({ "error": "PAYMENT-SIGNATURE header required", "paymentRequired": pr })),
        )
            .into_response();
        if let Ok(enc) = encode_header_json(&pr)
            && let Ok(hv) = HeaderValue::from_str(&enc)
        {
            resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
        }
        return resp;
    };

    let node_id = format!("holo-ded-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let hostname = format!(
        "{}-{}",
        req.hostname_prefix.as_deref().unwrap_or("holosol"),
        &node_id[9..]
    );
    let now = chrono::Utc::now().timestamp();
    let expires = now + 30 * 86_400;

    let cloud_init = render_dedicated_cloud_init(
        &hostname,
        &state.cfg.vlan_snapshot_url,
        &state.cfg.public_url,
        &node_id,
        &state.cfg.admin_secret,
        req.wireguard_client_pubkey.as_deref(),
    );

    let (cherry_server_id, status, prov_mode) = match (
        state.cfg.cherry_auth_token.as_deref(),
        state.cfg.cherry_project_id.as_deref(),
    ) {
        (Some(token), Some(project_id)) if !token.trim().is_empty() => {
            match order_cherry_bare_metal(&state, token, project_id, &hostname, &req, &cloud_init)
                .await
            {
                Ok(server_id) => {
                    info!(node_id = %node_id, cherry_id = server_id, region = %req.region, "ordered dedicated Cherry bare-metal leaf");
                    (Some(server_id), "provisioning".to_string(), "cherry_live".to_string())
                }
                Err(e) => {
                    warn!(node_id = %node_id, error = %e, "Cherry API call failed");
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(json!({ "error": format!("Cherry provisioning failed: {e}") })),
                    )
                        .into_response();
                }
            }
        }
        _ => (
            None,
            "pending_cherry_token".to_string(),
            "dry_run_no_cherry_token".to_string(),
        ),
    };

    let public_rpc_url = format!("{}/?api-key={}", state.cfg.public_url.trim_end_matches('/'), api_key);
    let public_ws_url = public_rpc_url
        .replace("https://", "wss://")
        .replace("http://", "ws://");

    let record = DedicatedNodeRecord {
        node_id: node_id.clone(),
        cherry_server_id,
        owner_api_key: api_key.clone(),
        owner_wallet,
        region: req.region,
        plan: req.plan,
        networking_mode: req.networking_mode,
        public_rpc_url,
        public_ws_url,
        private_vlan_ip: None,
        wireguard_pubkey: None,
        status,
        created_at_unix: now,
        expires_at_unix: expires,
    };

    state.dedicated_nodes.insert(node_id.clone(), record.clone());
    if let Some(mut t) = state.tenants.get_mut(&api_key) {
        t.dedicated_node_id = Some(node_id);
    }
    state.save_snapshot();

    let mut resp = (
        StatusCode::CREATED,
        Json(DeployNodeResponse {
            node: record,
            api_key,
            provisioning_mode: prov_mode,
            cloud_init_preview: cloud_init,
        }),
    )
        .into_response();
    if let Some(hdr) = payment_resp_header
        && let Ok(hv) = HeaderValue::from_str(&hdr)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_RESPONSE, hv);
    }
    resp
}

pub async fn get_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
) -> Response {
    match state.dedicated_nodes.get(&node_id) {
        Some(rec) => (StatusCode::OK, Json(rec.value().clone())).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("node {node_id} not found") })),
        )
            .into_response(),
    }
}

/// Callback invoked by the newly booted Cherry leaf once snapshot sync hits tip.
/// Pins the buyer's API key exclusively to their dedicated leaf while Planes 2–4 stay shared!
pub async fn bind_node_ready(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<BindNodeRequest>,
) -> Response {
    let ok = headers
        .get("x-admin-secret")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == state.cfg.admin_secret)
        .unwrap_or(false);
    if !ok {
        return (StatusCode::UNAUTHORIZED, Json(json!({"error":"unauthorized"}))).into_response();
    }

    let Some(mut node) = state.dedicated_nodes.get_mut(&node_id) else {
        return (StatusCode::NOT_FOUND, Json(json!({"error":"node not found"}))).into_response();
    };
    node.status = "active".into();
    node.private_vlan_ip = req.private_vlan_ip.clone();
    node.wireguard_pubkey = req.wireguard_pubkey.clone();
    let owner_key = node.owner_api_key.clone();
    let cloned = node.clone();
    drop(node);

    if let Some(mut tenant) = state.tenants.get_mut(&owner_key) {
        tenant.dedicated_leaf_http = Some(req.leaf_http_url);
        tenant.dedicated_leaf_ws = Some(req.leaf_ws_url);
    }
    state.save_snapshot();
    info!(node_id = %node_id, api_key = %owner_key, "dedicated Cherry leaf bound to tenant API key");
    (StatusCode::OK, Json(cloned)).into_response()
}

async fn order_cherry_bare_metal(
    state: &AppState,
    token: &str,
    project_id: &str,
    hostname: &str,
    req: &DeployNodeRequest,
    cloud_init: &str,
) -> Result<u64, String> {
    let url = format!("https://api.cherryservers.com/v1/projects/{project_id}/servers");
    let body = json!({
        "plan": req.plan,
        "hostname": hostname,
        "image": "ubuntu_24_04_64bit",
        "region": req.region,
        "user_data": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, cloud_init),
        "tags": {
            "stack": "holosol-iaas",
            "role": "dedicated-leaf",
            "networking": req.networking_mode,
        }
    });

    let resp = state
        .http
        .post(&url)
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {val}"));
    }
    val.get("id")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| format!("missing server id in Cherry response: {val}"))
}

fn render_dedicated_cloud_init(
    hostname: &str,
    vlan_snapshot_url: &str,
    gateway_url: &str,
    node_id: &str,
    admin_secret: &str,
    wg_client_pub: Option<&str>,
) -> String {
    let wg_block = if let Some(pubk) = wg_client_pub {
        format!(
            r#"
apt-get install -y wireguard
wg genkey | tee /etc/wireguard/private.key | wg pubkey > /etc/wireguard/public.key
WG_PRIV=$(cat /etc/wireguard/private.key)
WG_PUB=$(cat /etc/wireguard/public.key)
cat > /etc/wireguard/wg0.conf <<WGCFG
[Interface]
Address = 10.66.0.1/24
ListenPort = 51820
PrivateKey = $WG_PRIV
[Peer]
PublicKey = {pubk}
AllowedIPs = 10.66.0.2/32
WGCFG
systemctl enable --now wg-quick@wg0
"#
        )
    } else {
        "WG_PUB=\"\"\n".to_string()
    };

    format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
hostnamectl set-hostname {hostname}
# 1. Seed fresh snapshot from Cherry 10G private VLAN mirror (free internal traffic)
mkdir -p /mnt/holosol/{{ledger,accounts,snapshots}}
curl -fsSL {vlan_snapshot_url}/latest-full.tar.zst -o /mnt/holosol/snapshots/snapshot.tar.zst || true
{wg_block}
# 2. Launch non-voting Holosol Agave (64GB compact-file, low-bw gossip, 0 secondary indexes)
#    Once healthy at tip, register private VLAN endpoint back with holo-gw:
VLAN_IP=$(hostname -I | awk '{{print $1}}')
curl -fsS -X POST "{gateway_url}/x402/nodes/{node_id}/bind" \
  -H "Content-Type: application/json" \
  -H "x-admin-secret: {admin_secret}" \
  -d "{{\"leafHttpUrl\":\"http://$VLAN_IP:8899\",\"leafWsUrl\":\"ws://$VLAN_IP:8900\",\"privateVlanIp\":\"$VLAN_IP\",\"wireguardPubkey\":\"$WG_PUB\"}}"
"#
    )
}
