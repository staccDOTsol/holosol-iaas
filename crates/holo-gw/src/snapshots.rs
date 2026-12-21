//! Solana mainnet genesis & compact snapshot HTTP server with x402 v2 paywall + zero-RAM Range streaming.
//!
//! Turns Solana gossip probes (`GET/HEAD /genesis.tar.bz2`, `/snapshot.tar.bz2`,
//! `/incremental-snapshot.tar.bz2`, `/snapshot-*.tar.zst`, `/incremental-snapshot-*.tar.zst`)
//! into verified genesis delivery + monetized x402 v2 / Zero-SDK snapshot endpoints.

use crate::{
    facilitator::{
        build_rpc_payment_required, outcome_to_payment_response, resolve_siwx_header,
        verify_and_settle,
    },
    http_rpc::{RpcQuery, extract_api_key, extract_payment_header, is_fleet_authorized},
    state::AppState,
};
use axum::{
    Json,
    body::Body,
    extract::{OriginalUri, Path, Query, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use futures_util::stream;
use holo_common::x402::{
    HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_SIGN_IN_WITH_X, PaymentPayload,
    decode_header_json, encode_header_json,
};
use serde_json::json;
use std::{
    path::{Path as FsPath, PathBuf},
    sync::{Arc, atomic::Ordering},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const DISCOVERY_LINK: &str = "<https://holosol.xyz/.well-known/x402.json>; rel=\"payment\", <https://holosol.xyz/.well-known/mcp.json>; rel=\"mcp\", <https://holosol.xyz/llms.txt>; rel=\"llms\"";
const DISCOVERY_URL: &str = "https://holosol.xyz/.well-known/x402.json";
const SERVER_BANNER: &str = "holosol-x402/2 (https://holosol.xyz/.well-known/x402.json)";
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const MAINNET_GENESIS_HASH: &str = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotKind {
    Full,
    Incremental,
}

#[derive(Debug, Clone)]
struct SnapshotEntry {
    filename: String,
    path: PathBuf,
    kind: SnapshotKind,
    slot: u64,
    bytes: u64,
}

fn attach_discovery_headers(resp: &mut Response) {
    let h = resp.headers_mut();
    h.insert("link", HeaderValue::from_static(DISCOVERY_LINK));
    h.insert(
        "x-holosol-discovery",
        HeaderValue::from_static(DISCOVERY_URL),
    );
    h.insert("server", HeaderValue::from_static(SERVER_BANNER));
}

/// Validates strict Solana snapshot archive filenames (no slashes, no `..`, ASCII only).
pub fn parse_snapshot_filename(name: &str) -> Option<(SnapshotKind, u64)> {
    if name.is_empty()
        || name.len() > 160
        || !name.is_ascii()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
    {
        return None;
    }
    let stem = name
        .strip_suffix(".tar.zst")
        .or_else(|| name.strip_suffix(".tar.bz2"))
        .or_else(|| name.strip_suffix(".tar.gz"))?;

    if let Some(rest) = stem.strip_prefix("incremental-snapshot-") {
        let mut parts = rest.split('-');
        let base_slot = parts.next()?.parse::<u64>().ok()?;
        let slot = parts.next()?.parse::<u64>().ok()?;
        let hash = parts.next()?;
        if parts.next().is_some()
            || base_slot == 0
            || slot == 0
            || hash.len() < 16
            || !hash.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return None;
        }
        return Some((SnapshotKind::Incremental, slot));
    }

    if let Some(rest) = stem.strip_prefix("snapshot-") {
        let mut parts = rest.split('-');
        let slot = parts.next()?.parse::<u64>().ok()?;
        let hash = parts.next()?;
        if parts.next().is_some()
            || slot == 0
            || hash.len() < 16
            || !hash.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return None;
        }
        return Some((SnapshotKind::Full, slot));
    }

    None
}

/// True when the snapshots directory holds at least one full or incremental archive.
pub fn any_snapshot_published(dir: &str) -> bool {
    let d = FsPath::new(dir);
    find_latest_snapshot(d, SnapshotKind::Full).is_some()
        || find_latest_snapshot(d, SnapshotKind::Incremental).is_some()
}

fn find_latest_snapshot(dir: &FsPath, kind: SnapshotKind) -> Option<SnapshotEntry> {
    let rd = std::fs::read_dir(dir).ok()?;
    let mut best: Option<SnapshotEntry> = None;
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let Ok(fname) = entry.file_name().into_string() else {
            continue;
        };
        let Some((k, slot)) = parse_snapshot_filename(&fname) else {
            continue;
        };
        if k != kind {
            continue;
        }
        let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        if best.as_ref().map(|b| slot > b.slot).unwrap_or(true) {
            best = Some(SnapshotEntry {
                filename: fname,
                path: entry.path(),
                kind,
                slot,
                bytes,
            });
        }
    }
    best
}

fn resolve_named_snapshot(dir: &FsPath, filename: &str) -> Option<SnapshotEntry> {
    let (kind, slot) = parse_snapshot_filename(filename)?;
    let candidate = dir.join(filename);
    let canon_dir = std::fs::canonicalize(dir).ok()?;
    let canon_file = std::fs::canonicalize(&candidate).ok()?;
    if !canon_file.starts_with(&canon_dir) {
        return None;
    }
    let meta = std::fs::metadata(&canon_file).ok()?;
    if !meta.is_file() {
        return None;
    }
    Some(SnapshotEntry {
        filename: filename.to_string(),
        path: canon_file,
        kind,
        slot,
        bytes: meta.len(),
    })
}

fn content_type_for_archive(filename: &str) -> &'static str {
    if filename.ends_with(".tar.zst") {
        "application/zstd"
    } else if filename.ends_with(".tar.bz2") {
        "application/x-bzip2"
    } else if filename.ends_with(".tar.gz") {
        "application/gzip"
    } else {
        "application/octet-stream"
    }
}

/// Parses a single HTTP `Range: bytes=start-end` header against `total_len`.
/// Returns `Ok(Some((start, end_inclusive)))`, `Ok(None)` if absent, or `Err(())` if unsatisfiable.
fn parse_byte_range(headers: &HeaderMap, total_len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(raw) = headers.get("range").and_then(|v| v.to_str().ok()) else {
        return Ok(None);
    };
    let spec = raw.trim().strip_prefix("bytes=").ok_or(())?;
    if spec.contains(',') || total_len == 0 {
        return Err(());
    }
    let (start_s, end_s) = spec.split_once('-').ok_or(())?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = total_len.saturating_sub(suffix);
        return Ok(Some((start, total_len - 1)));
    }
    let start: u64 = start_s.parse().map_err(|_| ())?;
    if start >= total_len {
        return Err(());
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed: u64 = end_s.parse().map_err(|_| ())?;
        if parsed < start {
            return Err(());
        }
        parsed.min(total_len - 1)
    };
    Ok(Some((start, end)))
}

async fn stream_file_response(
    path: &FsPath,
    filename: &str,
    method: &Method,
    headers: &HeaderMap,
    extra_headers: Vec<(&'static str, String)>,
) -> Response {
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        let mut resp = (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "archive not available on this node" })),
        )
            .into_response();
        attach_discovery_headers(&mut resp);
        return resp;
    };
    let Ok(meta) = file.metadata().await else {
        let mut resp = (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "archive metadata unavailable" })),
        )
            .into_response();
        attach_discovery_headers(&mut resp);
        return resp;
    };
    let total_len = meta.len();
    let range = match parse_byte_range(headers, total_len) {
        Ok(r) => r,
        Err(()) => {
            let mut resp = Response::new(Body::empty());
            *resp.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
            if let Ok(v) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                resp.headers_mut().insert("content-range", v);
            }
            attach_discovery_headers(&mut resp);
            return resp;
        }
    };

    let (status, start, send_len, content_range) = match range {
        Some((s, e)) => (
            StatusCode::PARTIAL_CONTENT,
            s,
            e - s + 1,
            Some(format!("bytes {s}-{e}/{total_len}")),
        ),
        None => (StatusCode::OK, 0, total_len, None),
    };

    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        if start > 0
            && file.seek(std::io::SeekFrom::Start(start)).await.is_err()
        {
            let mut resp = (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "archive seek failed" })),
            )
                .into_response();
            attach_discovery_headers(&mut resp);
            return resp;
        }
        let s = stream::unfold((file, send_len), |(mut f, rem)| async move {
            if rem == 0 {
                return None;
            }
            let want = (rem as usize).min(STREAM_CHUNK_BYTES);
            let mut buf = vec![0u8; want];
            match f.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok::<Bytes, std::io::Error>(Bytes::from(buf)), (f, rem - n as u64)))
                }
                Err(e) => Some((Err(e), (f, 0))),
            }
        });
        Body::from_stream(s)
    };

    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    let h = resp.headers_mut();
    h.insert(
        "content-type",
        HeaderValue::from_static(content_type_for_archive(filename)),
    );
    h.insert("accept-ranges", HeaderValue::from_static("bytes"));
    if let Ok(v) = HeaderValue::from_str(&send_len.to_string()) {
        h.insert("content-length", v);
    }
    if let Some(cr) = content_range
        && let Ok(v) = HeaderValue::from_str(&cr)
    {
        h.insert("content-range", v);
    }
    if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{filename}\"")) {
        h.insert("content-disposition", v);
    }
    for (k, v) in extra_headers {
        if let Ok(hv) = HeaderValue::from_str(&v) {
            h.insert(k, hv);
        }
    }
    attach_discovery_headers(&mut resp);
    resp
}

/// `GET` / `HEAD` `/genesis.tar.bz2`: serves local Solana mainnet genesis archive (free, zero 404s)
/// or redirects/returns clean genesis metadata on gateway-only nodes without a local ledger.
pub async fn handle_genesis(
    State(state): State<Arc<AppState>>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let primary = PathBuf::from(&state.cfg.genesis_path);
    let fallback = PathBuf::from("/mnt/holosol/ledger/genesis.tar.bz2");
    let found = if primary.is_file() {
        Some(primary)
    } else if fallback.is_file() {
        Some(fallback)
    } else {
        None
    };

    if let Some(path) = found {
        return stream_file_response(
            &path,
            "genesis.tar.bz2",
            &method,
            &headers,
            vec![("cache-control", "public, max-age=3600".into())],
        )
        .await;
    }

    if let Some(ref redir) = state.cfg.genesis_fallback_url
        && !redir.trim().is_empty()
        && let Ok(hv) = HeaderValue::from_str(redir.trim())
    {
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::FOUND;
        resp.headers_mut().insert("location", hv);
        attach_discovery_headers(&mut resp);
        return resp;
    }

    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(
            serde_json::to_vec(&json!({
                "network": "solana-mainnet-beta",
                "genesisHash": MAINNET_GENESIS_HASH,
                "genesisArchive": "https://chi1.holosol.xyz/genesis.tar.bz2",
                "snapshots": "https://chi1.holosol.xyz/snapshots/latest.json",
                "discovery": DISCOVERY_URL,
            }))
            .unwrap_or_default(),
        )
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert(
        "content-type",
        HeaderValue::from_static("application/json"),
    );
    attach_discovery_headers(&mut resp);
    resp
}

fn build_snapshot_402(
    state: &AppState,
    method: &Method,
    path: &str,
    kind: SnapshotKind,
    entry: Option<&SnapshotEntry>,
    credits_required: u64,
    err_reason: Option<String>,
) -> Response {
    state
        .metrics
        .total_402_challenges
        .fetch_add(1, Ordering::Relaxed);
    let kind_label = match kind {
        SnapshotKind::Full => "full",
        SnapshotKind::Incremental => "incremental",
    };
    let desc = match entry {
        Some(e) => format!(
            "Solana mainnet compact {kind_label} snapshot ({}, slot {}, {} bytes). Zero-SDK plain URL: POST https://holosol.xyz/x402/claim -> https://holosol.xyz/s/<token>",
            e.filename, e.slot, e.bytes
        ),
        None => format!(
            "Solana mainnet compact {kind_label} snapshot (x402 v2). Zero-SDK plain URL: POST https://holosol.xyz/x402/claim -> https://holosol.xyz/s/<token>"
        ),
    };
    let default_err = format!(
        "x402 payment required for Solana mainnet {kind_label} snapshot. Zero-SDK plain URL: send SOL/USDC/USDT/USDG & POST https://holosol.xyz/x402/claim -> https://holosol.xyz/s/<token>, or pay via PAYMENT-SIGNATURE."
    );
    let pr = build_rpc_payment_required(
        state,
        path,
        desc,
        credits_required,
        Some(err_reason.unwrap_or(default_err)),
    );
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(
            serde_json::to_vec(&json!({
                "error": pr.error,
                "creditsRequired": credits_required,
                "zeroSdkClaim": "https://holosol.xyz/x402/claim",
                "snapshot": entry.map(|e| json!({
                    "kind": kind_label,
                    "filename": e.filename,
                    "slot": e.slot,
                    "bytes": e.bytes,
                })),
                "paymentRequired": pr,
                "wares": crate::wares::wares_for_context(state, "snapshots"),
            }))
            .unwrap_or_default(),
        )
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::PAYMENT_REQUIRED;
    resp.headers_mut().insert(
        "content-type",
        HeaderValue::from_static("application/json"),
    );
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
    attach_discovery_headers(&mut resp);
    resp
}

async fn serve_snapshot_request(
    state: Arc<AppState>,
    method: Method,
    req_path: String,
    query: RpcQuery,
    headers: HeaderMap,
    kind: SnapshotKind,
    explicit_filename: Option<&str>,
) -> Response {
    let snap_dir = PathBuf::from(&state.cfg.snapshots_dir);
    let entry = match explicit_filename {
        Some(fname) => resolve_named_snapshot(&snap_dir, fname),
        None => find_latest_snapshot(&snap_dir, kind),
    };
    let credits_required = match kind {
        SnapshotKind::Full => state.cfg.snapshot_full_credits.max(1),
        SnapshotKind::Incremental => state.cfg.snapshot_inc_credits.max(1),
    };

    // 0. Nothing on disk: answer 503 before any 402 or payment check, so no caller pays for a missing file.
    if entry.is_none() {
        let mut resp = (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": "snapshot not yet available on this node",
                "manifest": "/snapshots/latest.json"
            })),
        )
            .into_response();
        attach_discovery_headers(&mut resp);
        return resp;
    }

    // 1. Internal fleet bypass (zero credit charge, tagged stacc-fleet)
    if is_fleet_authorized(&state, &headers, &query) {
        let Some(e) = entry else {
            let mut resp = (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "snapshot not yet available on this node" })),
            )
                .into_response();
            attach_discovery_headers(&mut resp);
            return resp;
        };
        return stream_file_response(
            &e.path,
            &e.filename,
            &method,
            &headers,
            vec![
                ("x-holosol-caller", "stacc-fleet".into()),
                ("x-holosol-snapshot-filename", e.filename.clone()),
                ("x-holosol-snapshot-slot", e.slot.to_string()),
            ],
        )
        .await;
    }

    // 2. Check prepaid API key / Bearer / SIGN-IN-WITH-X
    let mut active_key = extract_api_key(&headers, &query);
    if active_key.is_none()
        && let Some(siwx_hdr) = headers
            .get(HEADER_SIGN_IN_WITH_X)
            .and_then(|v| v.to_str().ok())
        && let Ok(resolved) = resolve_siwx_header(&state, siwx_hdr)
    {
        active_key = Some(resolved);
    }

    // 3. Check x402 v2 PAYMENT-SIGNATURE / X-PAYMENT
    let mut payment_resp_hdr: Option<String> = None;
    let mut paid_via_x402 = false;
    if let Some(sig_res) = extract_payment_header(&headers) {
        let sig_hdr = match sig_res {
            Ok(s) => s,
            Err(e) => {
                return build_snapshot_402(
                    &state,
                    &method,
                    &req_path,
                    kind,
                    entry.as_ref(),
                    credits_required,
                    Some(format!("invalid PAYMENT-SIGNATURE: {e}")),
                );
            }
        };
        let pay_payload: PaymentPayload = match decode_header_json(sig_hdr) {
            Ok(p) => p,
            Err(e) => {
                return build_snapshot_402(
                    &state,
                    &method,
                    &req_path,
                    kind,
                    entry.as_ref(),
                    credits_required,
                    Some(format!("invalid PAYMENT-SIGNATURE: {e}")),
                );
            }
        };
        match verify_and_settle(&state, &pay_payload, credits_required, None).await {
            Ok(outcome) => {
                active_key = Some(outcome.api_key.clone());
                let pr = outcome_to_payment_response(&outcome);
                payment_resp_hdr = encode_header_json(&pr).ok();
                paid_via_x402 = true;
            }
            Err(err_msg) => {
                return build_snapshot_402(
                    &state,
                    &method,
                    &req_path,
                    kind,
                    entry.as_ref(),
                    credits_required,
                    Some(err_msg),
                );
            }
        }
    }

    if !paid_via_x402 {
        let Some(ref k) = active_key else {
            return build_snapshot_402(
                &state,
                &method,
                &req_path,
                kind,
                entry.as_ref(),
                credits_required,
                None,
            );
        };
        if method == Method::HEAD {
            let bal = state.tenants.get(k).map(|t| t.credits).unwrap_or(0);
            if bal < credits_required {
                return build_snapshot_402(
                    &state,
                    &method,
                    &req_path,
                    kind,
                    entry.as_ref(),
                    credits_required,
                    Some(format!("insufficient credits ({bal} < {credits_required})")),
                );
            }
        } else if let Err(rem) = state.try_debit(k, credits_required) {
            return build_snapshot_402(
                &state,
                &method,
                &req_path,
                kind,
                entry.as_ref(),
                credits_required,
                Some(format!("insufficient credits ({rem} < {credits_required})")),
            );
        }
    }

    let Some(e) = entry else {
        let mut resp = (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "snapshot not yet available on this node; check https://chi1.holosol.xyz/snapshots/latest.json" })),
        )
            .into_response();
        attach_discovery_headers(&mut resp);
        return resp;
    };

    let mut extra = vec![
        ("x-holosol-snapshot-filename", e.filename.clone()),
        ("x-holosol-snapshot-slot", e.slot.to_string()),
    ];
    if let Some(hdr) = payment_resp_hdr {
        extra.push((HEADER_PAYMENT_RESPONSE, hdr));
    }
    stream_file_response(&e.path, &e.filename, &method, &headers, extra).await
}

/// Handles generic Solana alias paths (`/snapshot.tar.bz2`, `/incremental-snapshot.tar.bz2`, `.tar.zst`).
pub async fn handle_snapshot_alias(
    State(state): State<Arc<AppState>>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
) -> Response {
    let path = uri.path().to_string();
    let kind = if path.contains("incremental-snapshot") {
        SnapshotKind::Incremental
    } else {
        SnapshotKind::Full
    };
    serve_snapshot_request(state, method, path, query, headers, kind, None).await
}

/// Handles `/snapshots/{filename}` for exact snapshot archives.
pub async fn handle_snapshot_named(
    State(state): State<Arc<AppState>>,
    method: Method,
    Path(filename): Path<String>,
    OriginalUri(uri): OriginalUri,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
) -> Response {
    let Some((kind, _)) = parse_snapshot_filename(&filename) else {
        // Also allow alias filenames under /snapshots/ (e.g. /snapshots/snapshot.tar.bz2)
        if matches!(
            filename.as_str(),
            "snapshot.tar.bz2" | "snapshot.tar.zst" | "incremental-snapshot.tar.bz2" | "incremental-snapshot.tar.zst"
        ) {
            let kind = if filename.starts_with("incremental-") {
                SnapshotKind::Incremental
            } else {
                SnapshotKind::Full
            };
            return serve_snapshot_request(
                state,
                method,
                uri.path().to_string(),
                query,
                headers,
                kind,
                None,
            )
            .await;
        }
        let mut resp = (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "snapshot not found" })),
        )
            .into_response();
        attach_discovery_headers(&mut resp);
        return resp;
    };
    serve_snapshot_request(
        state,
        method,
        uri.path().to_string(),
        query,
        headers,
        kind,
        Some(&filename),
    )
    .await
}

/// Fallback handler catching root-level `/snapshot-<slot>-<hash>.tar.zst` and
/// `/incremental-snapshot-<base>-<slot>-<hash>.tar.zst` requests cleanly without 404ing.
pub async fn handle_root_snapshot_fallback(
    State(state): State<Arc<AppState>>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    Query(query): Query<RpcQuery>,
    headers: HeaderMap,
) -> Response {
    let path = uri.path();
    if matches!(method, Method::GET | Method::HEAD)
        && let Some(fname) = path.strip_prefix('/')
        && let Some((kind, _)) = parse_snapshot_filename(fname)
    {
        return serve_snapshot_request(
            state,
            method,
            path.to_string(),
            query,
            headers,
            kind,
            Some(fname),
        )
        .await;
    }

    let mut resp = (
        StatusCode::NOT_FOUND,
        Json(json!({
            "error": "not found",
            "discovery": DISCOVERY_URL,
            "zeroSdkClaim": "https://holosol.xyz/x402/claim",
            "wares": crate::wares::wares_for_context(&state, "snapshots"),
        })),
    )
        .into_response();
    attach_discovery_headers(&mut resp);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Router, routing::get};
    use clap::Parser;
    use http::Request;
    use tower::ServiceExt;

    fn mk_snapshot_test_app() -> (Router, Arc<AppState>, PathBuf) {
        let base = std::env::temp_dir().join(format!("holo-snap-test-{}", uuid::Uuid::new_v4().simple()));
        let snaps = base.join("snapshots");
        std::fs::create_dir_all(&snaps).unwrap();
        let genesis = base.join("genesis.tar.bz2");
        std::fs::write(&genesis, b"BZh9-mock-genesis-payload").unwrap();
        let full_snap = snaps.join("snapshot-481040000-E2WHZ2Yz9ctk48srM2AgbZjN1xHWnxfARf5QSM4GDVSK.tar.zst");
        std::fs::write(&full_snap, b"0123456789abcdefghijklmnopqrstuvwxyz").unwrap();
        let inc_snap = snaps.join("incremental-snapshot-481040000-481049292-8G7WYrKhX44KX3Wx138fc1BYNnf25nprhdm2AE8GfmF7.tar.zst");
        std::fs::write(&inc_snap, b"INC-SNAPSHOT-DATA-STREAM-OK").unwrap();

        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path = base.join("state.json").to_string_lossy().to_string();
        cfg.snapshots_dir = snaps.to_string_lossy().to_string();
        cfg.genesis_path = genesis.to_string_lossy().to_string();
        cfg.fleet_token = Some("test-fleet-secret-token".into());
        let state = AppState::new(cfg);

        let app = Router::new()
            .route("/genesis.tar.bz2", get(handle_genesis).head(handle_genesis))
            .route("/snapshot.tar.bz2", get(handle_snapshot_alias).head(handle_snapshot_alias))
            .route("/incremental-snapshot.tar.bz2", get(handle_snapshot_alias).head(handle_snapshot_alias))
            .route("/snapshots/{filename}", get(handle_snapshot_named).head(handle_snapshot_named))
            .fallback(handle_root_snapshot_fallback)
            .with_state(state.clone());

        (app, state, base)
    }

    #[tokio::test]
    async fn missing_snapshot_returns_503_before_any_402() {
        let (app, _state, tmp) = mk_snapshot_test_app();
        for entry in std::fs::read_dir(tmp.join("snapshots")).unwrap().flatten() {
            std::fs::remove_file(entry.path()).unwrap();
        }
        for uri in ["/snapshot.tar.bz2", "/incremental-snapshot.tar.bz2"] {
            let r = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE, "expected 503 on {uri}");
            assert!(r.headers().get(HEADER_PAYMENT_REQUIRED).is_none(), "no 402 terms on {uri}");
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn genesis_serves_200_and_unpaid_snapshots_return_402_under_6kb() {
        let (app, _state, tmp) = mk_snapshot_test_app();

        // 1. GET /genesis.tar.bz2 -> 200 streaming actual file + Link headers
        let g = app
            .clone()
            .oneshot(Request::builder().uri("/genesis.tar.bz2").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(g.status(), StatusCode::OK);
        assert!(g.headers().get("link").unwrap().to_str().unwrap().contains("rel=\"payment\""));
        let g_bytes = axum::body::to_bytes(g.into_body(), 1024 * 1024).await.unwrap();
        assert_eq!(g_bytes.as_ref(), b"BZh9-mock-genesis-payload");

        // 2. Unpaid GET/HEAD on /snapshot.tar.bz2, /incremental-snapshot.tar.bz2, and exact root .tar.zst -> 402 + PAYMENT-REQUIRED <= 6 KiB
        for uri in [
            "/snapshot.tar.bz2",
            "/incremental-snapshot.tar.bz2",
            "/snapshot-481040000-E2WHZ2Yz9ctk48srM2AgbZjN1xHWnxfARf5QSM4GDVSK.tar.zst",
            "/incremental-snapshot-481040000-481049292-8G7WYrKhX44KX3Wx138fc1BYNnf25nprhdm2AE8GfmF7.tar.zst",
        ] {
            let r = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::PAYMENT_REQUIRED, "expected 402 on {uri}");
            let pr = r.headers().get(HEADER_PAYMENT_REQUIRED).unwrap();
            assert!(
                pr.len() <= 6_144,
                "PAYMENT-REQUIRED on {uri} is {} B (> 6144 B)",
                pr.len()
            );
            assert!(r.headers().get("link").unwrap().to_str().unwrap().contains("rel=\"payment\""));
            let body = axum::body::to_bytes(r.into_body(), 1024 * 1024).await.unwrap();
            assert!(String::from_utf8_lossy(&body).contains("https://holosol.xyz/x402/claim"));
        }

        // 3. Fleet-authenticated GET with Range header -> 206 Partial Content streaming exact bytes
        let r206 = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/snapshot.tar.bz2")
                    .header("authorization", "Bearer test-fleet-secret-token")
                    .header("range", "bytes=10-19")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r206.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r206.headers().get("x-holosol-caller").unwrap(), "stacc-fleet");
        assert_eq!(r206.headers().get("content-range").unwrap(), "bytes 10-19/36");
        let chunk = axum::body::to_bytes(r206.into_body(), 1024 * 1024).await.unwrap();
        assert_eq!(chunk.as_ref(), b"abcdefghij");

        // 4. Paid API key streams incremental snapshot and debits credits
        let (paid_key, _) = _state.credit_wallet("snap_buyer", 100);
        let r_paid = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/incremental-snapshot.tar.bz2")
                    .header("x-api-key", &paid_key)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r_paid.status(), StatusCode::OK);
        let inc_bytes = axum::body::to_bytes(r_paid.into_body(), 1024 * 1024).await.unwrap();
        assert_eq!(inc_bytes.as_ref(), b"INC-SNAPSHOT-DATA-STREAM-OK");
        assert_eq!(_state.tenants.get(&paid_key).unwrap().credits, 80);

        // 5. Path traversal rejected cleanly with 404
        let trav = app
            .oneshot(
                Request::builder()
                    .uri("/snapshots/..%2Fgenesis.tar.bz2")
                    .header("authorization", "Bearer test-fleet-secret-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(trav.status(), StatusCode::NOT_FOUND);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
