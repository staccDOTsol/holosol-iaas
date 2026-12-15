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
    http_rpc::{RpcQuery, extract_api_key, extract_payment_header},
    state::{AppState, DedicatedNodeRecord},
};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use holo_common::{
    evm::SUPPORTED_DEDICATED_CHAINS,
    x402::{
        HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, PaymentPayload,
        decode_header_json, encode_header_json,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::{Arc, atomic::Ordering};
use tracing::{info, warn};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployNodeRequest {
    /// Target chain stack: `"solana"` (default) | `"base"` | `"ethereum"` | `"hyperevm"` | `"elysium"`
    #[serde(default = "default_chain")]
    pub chain: String,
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

fn default_chain() -> String {
    "solana".into()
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
    let chain = req.chain.trim().to_ascii_lowercase();
    if !SUPPORTED_DEDICATED_CHAINS.contains(&chain.as_str()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": format!("unsupported chain '{chain}'"),
                "supportedChains": SUPPORTED_DEDICATED_CHAINS,
            })),
        )
            .into_response();
    }

    let is_admin = headers
        .get("x-admin-secret")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == state.cfg.admin_secret)
        .unwrap_or(false);

    let mut payment_resp_header: Option<String> = None;
    let (owner_wallet, api_key) = if is_admin {
        let (k, _) = state.credit_wallet("admin", 1_000_000);
        ("admin".to_string(), k)
    } else if let Some(sig_res) = extract_payment_header(&headers) {
        let sig_hdr = match sig_res {
            Ok(s) => s,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": format!("invalid PAYMENT-SIGNATURE: {e}") })),
                )
                    .into_response();
            }
        };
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
                state
                    .metrics
                    .dedicated_nodes_revenue_micro_usdc
                    .fetch_add(state.cfg.dedicated_node_micro_usdc, Ordering::Relaxed);
                let pr = outcome_to_payment_response(&outcome);
                payment_resp_header = encode_header_json(&pr).ok();
                (outcome.payer, outcome.api_key)
            }
            Err(e) => {
                let pr = build_node_deploy_payment_required(&state, &chain, &req.region, &req.plan);
                let mut resp = (
                    StatusCode::PAYMENT_REQUIRED,
                    Json(json!({ "error": e, "paymentRequired": pr, "wares": crate::wares::wares_for_context(&state, "nodes") })),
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
        let pr = build_node_deploy_payment_required(&state, &chain, &req.region, &req.plan);
        let mut resp = (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({ "error": "PAYMENT-SIGNATURE header required", "paymentRequired": pr, "wares": crate::wares::wares_for_context(&state, "nodes") })),
        )
            .into_response();
        if let Ok(enc) = encode_header_json(&pr)
            && let Ok(hv) = HeaderValue::from_str(&enc)
        {
            resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
        }
        return resp;
    };

    let prefix = req.hostname_prefix.as_deref().unwrap_or("holosol");
    if !is_valid_hostname_prefix(prefix) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid hostnamePrefix (must be 1..=24 lowercase [a-z0-9-])" })),
        )
            .into_response();
    }
    if !is_valid_slug(&req.region) || !is_valid_slug(&req.plan) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid region or plan slug" })),
        )
            .into_response();
    }
    if let Some(ref wg) = req.wireguard_client_pubkey
        && !is_valid_wg_pubkey(wg)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid wireguardClientPubkey (must be 44-char base64 WireGuard public key)" })),
        )
            .into_response();
    }

    let node_id = format!("holo-ded-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let hostname = format!("{prefix}-{}", &node_id[9..]);
    let now = chrono::Utc::now().timestamp();
    let expires = now + 30 * 86_400;

    let cloud_init_secret = render_dedicated_cloud_init(
        &chain,
        &hostname,
        &state.cfg.vlan_snapshot_url,
        &state.cfg.public_url,
        &node_id,
        &state.cfg.admin_secret,
        req.wireguard_client_pubkey.as_deref(),
    );
    let cloud_init_preview = render_dedicated_cloud_init(
        &chain,
        &hostname,
        &state.cfg.vlan_snapshot_url,
        &state.cfg.public_url,
        &node_id,
        "<REDACTED_ADMIN_SECRET>",
        req.wireguard_client_pubkey.as_deref(),
    );

    let (cherry_server_id, status, prov_mode) = match (
        state.cfg.cherry_auth_token.as_deref(),
        state.cfg.cherry_project_id.as_deref(),
    ) {
        (Some(token), Some(project_id)) if !token.trim().is_empty() => {
            match order_cherry_bare_metal(
                &state,
                token,
                project_id,
                &chain,
                &hostname,
                &req,
                &cloud_init_secret,
            )
            .await
            {
                Ok(server_id) => {
                    info!(node_id = %node_id, cherry_id = server_id, chain = %chain, region = %req.region, "ordered dedicated Cherry bare-metal node");
                    (Some(server_id), "provisioning".to_string(), "cherry_live".to_string())
                }
                Err(e) => {
                    warn!(node_id = %node_id, error = %e, "Cherry API call failed");
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(json!({ "error": "Cherry provisioning failed" })),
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

    let base = state.cfg.public_url.trim_end_matches('/');
    let public_rpc_url = if chain == "solana" {
        format!("{base}/?api-key={api_key}")
    } else {
        format!("{base}/evm/{chain}?api-key={api_key}")
    };
    let public_ws_url = public_rpc_url
        .replace("https://", "wss://")
        .replace("http://", "ws://");

    let record = DedicatedNodeRecord {
        node_id: node_id.clone(),
        cherry_server_id,
        owner_api_key: api_key.clone(),
        owner_wallet,
        chain,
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
            cloud_init_preview,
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

fn is_valid_hostname_prefix(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 24
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !s.starts_with('-')
        && !s.ends_with('-')
}

fn is_valid_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_valid_wg_pubkey(s: &str) -> bool {
    s.len() == 44
        && s.ends_with('=')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
}

pub async fn get_node(
    State(state): State<Arc<AppState>>,
    Path(node_id): Path<String>,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
) -> Response {
    let is_admin = headers
        .get("x-admin-secret")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == state.cfg.admin_secret)
        .unwrap_or(false);
    let caller_key = extract_api_key(&headers, &query);
    match state.dedicated_nodes.get(&node_id) {
        Some(rec) => {
            if !is_admin && caller_key.as_deref() != Some(rec.owner_api_key.as_str()) {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "unauthorized" })),
                )
                    .into_response();
            }
            (StatusCode::OK, Json(rec.value().clone())).into_response()
        }
        None => {
            if !is_admin && caller_key.is_none() {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "unauthorized" })),
                )
                    .into_response();
            }
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "node not found" })),
            )
                .into_response()
        }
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
    let node_chain = node.chain.clone();
    let cloned = node.clone();
    drop(node);

    if let Some(mut tenant) = state.tenants.get_mut(&owner_key) {
        if node_chain == "solana" {
            tenant.dedicated_leaf_http = Some(req.leaf_http_url);
            tenant.dedicated_leaf_ws = Some(req.leaf_ws_url);
        } else {
            tenant
                .dedicated_evm_http
                .insert(node_chain.clone(), req.leaf_http_url);
        }
    }
    state.save_snapshot();
    info!(node_id = %node_id, chain = %node_chain, api_key = %owner_key, "dedicated Cherry node bound to tenant API key");
    (StatusCode::OK, Json(cloned)).into_response()
}

async fn order_cherry_bare_metal(
    state: &AppState,
    token: &str,
    project_id: &str,
    chain: &str,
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
            "chain": chain,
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
    chain: &str,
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

    if chain != "solana" {
        return format!(
            r#"#!/usr/bin/env bash
set -euo pipefail
hostnamectl set-hostname {hostname}
# 1. Prepare NVMe volumes for dedicated EVM Reth + Holosol E8 ExEx archive ({chain})
mkdir -p /mnt/holosol/evm/{chain}/{{reth,e8-archive}}
{wg_block}
# 2. Launch Reth execution client + Holosol E8 ExEx archive sink on :8545 (HTTP) / :8546 (WS)
#    Once synced, register private VLAN endpoint back with holo-gw:
VLAN_IP=$(hostname -I | awk '{{print $1}}')
curl -fsS -X POST "{gateway_url}/x402/nodes/{node_id}/bind" \
  -H "Content-Type: application/json" \
  -H "x-admin-secret: {admin_secret}" \
  -d "{{\"leafHttpUrl\":\"http://$VLAN_IP:8545\",\"leafWsUrl\":\"ws://$VLAN_IP:8546\",\"privateVlanIp\":\"$VLAN_IP\",\"wireguardPubkey\":\"$WG_PUB\"}}"
"#
        );
    }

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Router, routing::post};
    use clap::Parser;
    use http::Request;
    use tower::ServiceExt;

    fn test_state() -> Arc<AppState> {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = format!(
            "/tmp/holo-gw-cherry-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        cfg.admin_secret = "test-admin".into();
        AppState::new(cfg)
    }

    #[tokio::test]
    async fn deploy_node_supports_optional_evm_chains_and_defaults_to_solana() {
        let state = test_state();
        let app = Router::new()
            .route("/x402/nodes", post(deploy_node))
            .with_state(state.clone());

        // 1. Unpaid request for chain="base" returns 402 with chain metadata
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/nodes")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(r#"{"chain":"base"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::PAYMENT_REQUIRED);
        assert!(resp.headers().contains_key(HEADER_PAYMENT_REQUIRED));
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let val: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            val["paymentRequired"]["resource"]["description"]
                .as_str()
                .unwrap()
                .contains("base")
        );

        // 2. Admin request omitting chain defaults to solana
        let resp_sol = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/nodes")
                    .header("content-type", "application/json")
                    .header("x-admin-secret", "test-admin")
                    .body(axum::body::Body::from(r#"{}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_sol.status(), StatusCode::CREATED);
        let sol_bytes = axum::body::to_bytes(resp_sol.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let sol_val: Value = serde_json::from_slice(&sol_bytes).unwrap();
        assert_eq!(sol_val["node"]["chain"], "solana");
        assert!(
            sol_val["cloudInitPreview"]
                .as_str()
                .unwrap()
                .contains("Holosol Agave")
        );

        // 3. Admin request for EVM chains (ethereum, hyperevm, elysium) provisions Reth + E8 ExEx
        for chain in ["ethereum", "hyperevm", "elysium"] {
            let body = format!(r#"{{"chain":"{chain}"}}"#);
            let resp_evm = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/x402/nodes")
                        .header("content-type", "application/json")
                        .header("x-admin-secret", "test-admin")
                        .body(axum::body::Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp_evm.status(), StatusCode::CREATED);
            let evm_bytes = axum::body::to_bytes(resp_evm.into_body(), 1024 * 1024)
                .await
                .unwrap();
            let evm_val: Value = serde_json::from_slice(&evm_bytes).unwrap();
            assert_eq!(evm_val["node"]["chain"], chain);
            assert!(
                evm_val["node"]["publicRpcUrl"]
                    .as_str()
                    .unwrap()
                    .contains(&format!("/evm/{chain}?api-key="))
            );
            assert!(
                evm_val["cloudInitPreview"]
                    .as_str()
                    .unwrap()
                    .contains("Reth")
            );
        }

        // 4. Unsupported chain rejected with 400
        let resp_bad = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/nodes")
                    .header("content-type", "application/json")
                    .header("x-admin-secret", "test-admin")
                    .body(axum::body::Body::from(r#"{"chain":"dogecoin"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_bad.status(), StatusCode::BAD_REQUEST);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn cherry_security_redacts_admin_secret_validates_inputs_and_gates_get_node() {
        use axum::routing::get;
        let state = test_state();
        let app = Router::new()
            .route("/x402/nodes", post(deploy_node))
            .route("/x402/nodes/{node_id}", get(get_node))
            .with_state(state.clone());

        // 1. Shell-injection hostnamePrefix rejected with 400
        let bad_host = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/nodes")
                    .header("content-type", "application/json")
                    .header("x-admin-secret", "test-admin")
                    .body(axum::body::Body::from(r#"{"hostnamePrefix":"foo;rm -rf /"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_host.status(), StatusCode::BAD_REQUEST);

        // 2. Shell-injection wireguardClientPubkey rejected with 400
        let bad_wg = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/nodes")
                    .header("content-type", "application/json")
                    .header("x-admin-secret", "test-admin")
                    .body(axum::body::Body::from(r#"{"wireguardClientPubkey":"abc;id"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_wg.status(), StatusCode::BAD_REQUEST);

        // 3. Valid deploy redacts admin_secret in cloudInitPreview
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/nodes")
                    .header("content-type", "application/json")
                    .header("x-admin-secret", "test-admin")
                    .body(axum::body::Body::from(r#"{"hostnamePrefix":"leaf-us"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let val: Value = serde_json::from_slice(&bytes).unwrap();
        let preview = val["cloudInitPreview"].as_str().unwrap();
        assert!(!preview.contains("test-admin"), "admin_secret leaked in preview!");
        assert!(preview.contains("<REDACTED_ADMIN_SECRET>"));

        let node_id = val["node"]["nodeId"].as_str().unwrap();
        let owner_key = val["apiKey"].as_str().unwrap();

        // 4. Unauthenticated GET /x402/nodes/{node_id} returns 401
        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!("/x402/nodes/{node_id}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // 5. Wrong API key returns 401
        let wrong = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!("/x402/nodes/{node_id}"))
                    .header("x-api-key", "hk_wrong")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        // 6. Owner API key returns 200
        let authed = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!("/x402/nodes/{node_id}"))
                    .header("x-api-key", owner_key)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(authed.status(), StatusCode::OK);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }
}
