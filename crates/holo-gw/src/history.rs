//! Serves Solana history that the leaf has already pruned.
//!
//! The leaf answers first. When its answer is missing or may be cut short, the gap is filled from
//! Old Faithful and then from each full-history fallback in order. Every answer says whether it is
//! `complete` or `partial` (`x-holosol-history`), because a pruned ledger looks the same as no history.

use crate::{
    config::redact_rpc_url,
    router::{Cooldown, RoutedResult, cooldown_for, cooling_until, note_cooldown, patch_jsonrpc_id},
    state::{AppState, ArchivalProvider, ArchivalTier, CachedRpcBody},
};
use bytes::Bytes;
use holo_common::rpc::{JsonRpcRequest, jsonrpc_error};
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tracing::warn;

/// Timeout for one archival call.
const ARCHIVAL_HOP_TIMEOUT: Duration = Duration::from_secs(6);
/// Deadline across all archival providers, queueing included. Common clients give up after 12 s.
const ARCHIVAL_OVERFLOW_DEADLINE: Duration = Duration::from_secs(11);
/// How often a queued lookup looks at the leaf again.
const LEAF_RECHECK: Duration = Duration::from_secs(1);
/// Solana RPC max slot span for `getBlocks`.
const MAX_GET_BLOCKS_RANGE: u64 = 500_000;
/// Solana RPC max signatures per `getSignatureStatuses` call.
const MAX_SIGNATURE_STATUSES_BATCH: usize = 256;
/// Max pages per provider when deduplication uses up part of a page.
const MAX_GSFA_PAGES_PER_PROVIDER: usize = 3;
/// Larger archival answers are passed through uncached.
const MAX_CACHED_BODY: usize = 256 * 1024;
/// Slots above the leaf's oldest block before its signature index is trusted.
const LEAF_EDGE_SLOTS: u64 = 1_000;

pub const HISTORY_COMPLETE: &str = "complete";
pub const HISTORY_PARTIAL: &str = "partial";

impl RoutedResult {
    fn partial(mut self) -> Self {
        self.history = Some(HISTORY_PARTIAL);
        self
    }
}

fn routed(body: Bytes, plane_label: &'static str, non_billable_us: u64) -> RoutedResult {
    RoutedResult {
        body,
        plane_label,
        leaf_origin: if plane_label == "plane1-leaf" { "" } else { "upstream-archive" },
        cache_hit: false,
        non_billable_us,
        history: Some(HISTORY_COMPLETE),
    }
}

/// Completes a leaf's answer to a history method. `leaf_url` is the leaf that gave `leaf_body`.
pub async fn complete_leaf_answer(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    leaf_url: &str,
    leaf_body: Bytes,
) -> RoutedResult {
    match req.method.as_str() {
        "getSignaturesForAddress" => {
            handle_signatures_for_address_overflow(state, req, leaf_url, leaf_body).await
        }
        // Often a poll for a transaction that has only just been sent. It may land while we queue.
        "getSignatureStatuses" => tokio::select! {
            biased;
            res = handle_signature_statuses_overflow(state, req, leaf_body) => res,
            body = leaf_catches_up(state, req, leaf_url) => routed(body, "plane1-leaf", 0),
        },
        "getTransaction" => tokio::select! {
            biased;
            res = handle_point_history_overflow(state, req, leaf_url, leaf_body) => res,
            body = leaf_catches_up(state, req, leaf_url) => routed(body, "plane1-leaf", 0),
        },
        "getBlocks" => handle_get_blocks_overflow(state, req, leaf_url, leaf_body).await,
        _ => handle_point_history_overflow(state, req, leaf_url, leaf_body).await,
    }
}

/// Resolves once the leaf has a full answer to `req`, with that answer.
async fn leaf_catches_up(state: &Arc<AppState>, req: &JsonRpcRequest, leaf_url: &str) -> Bytes {
    loop {
        tokio::time::sleep(LEAF_RECHECK).await;
        let sent = state.http.post(leaf_url).timeout(ARCHIVAL_HOP_TIMEOUT).json(req).send().await;
        let Ok(resp) = sent else { continue };
        let ok = resp.status().is_success();
        let Ok(body) = resp.bytes().await else { continue };
        let found = classify_rpc_response(ok, body, &req.method, |result| match result.get("value") {
            Some(statuses) => statuses.as_array()?.iter().all(|s| !s.is_null()).then_some(()),
            None => Some(()),
        });
        if let UpstreamOutcome::Hit(_, body) = found {
            return body;
        }
    }
}

/// Providers that can take `req`, the ones that are ready now first.
fn archival_providers_for<'a>(state: &'a AppState, req: &JsonRpcRequest) -> Vec<&'a ArchivalProvider> {
    let mut providers: Vec<&ArchivalProvider> =
        state.archival_providers.iter().filter(|p| p.supports_request(req)).collect();
    providers.sort_by_key(|p| cooling_until(state, &p.url, &req.method));
    providers
}

/// Whether the Plane 3 archive still needs its own call, because it is not one of the fallbacks.
fn archive_is_separate(state: &AppState) -> bool {
    let archive = state.cfg.archive_endpoint().trim();
    !archive.is_empty() && !state.archival_providers.iter().any(|p| p.url == archive)
}

/// Whether the leaf's own index still covers `signature`, so nothing newer can be missing.
async fn leaf_holds_signature(state: &Arc<AppState>, leaf_url: &str, signature: &str) -> bool {
    let Some(oldest) = state.leaf_first_available_block(leaf_url) else {
        return false;
    };
    let probe = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getSignatureStatuses",
        "params": [[signature], {"searchTransactionHistory": true}],
    });
    let Ok(resp) = state.http.post(leaf_url).timeout(Duration::from_secs(3)).json(&probe).send().await
    else {
        return false;
    };
    let Ok(v) = resp.json::<Value>().await else {
        return false;
    };
    v.pointer("/result/value/0/slot")
        .and_then(|s| s.as_u64())
        .is_some_and(|slot| slot >= oldest + LEAF_EDGE_SLOTS)
}

/// How long an archival answer may be reused. The leaf is always asked first, so a signature or block
/// that appears later is served from there.
fn archival_cache_ttl(method: &str, body: &[u8]) -> Option<Duration> {
    if body.len() > MAX_CACHED_BODY {
        return None;
    }
    let v: Value = serde_json::from_slice(body).ok()?;
    if v.get("error").is_some() {
        return None;
    }
    let result = v.get("result")?;
    let secs = match method {
        _ if result.is_null() => 30,
        "getSignaturesForAddress" => {
            if result.as_array()?.is_empty() { 60 } else { 600 }
        }
        "getSignatureStatuses" => {
            let finalized = |s: &Value| {
                s.get("confirmationStatus").and_then(|c| c.as_str()) == Some("finalized")
            };
            if result.get("value")?.as_array()?.iter().all(finalized) { 600 } else { 30 }
        }
        "getTransaction" | "getBlockTime" => 60,
        _ => return None,
    };
    Some(Duration::from_secs(secs))
}

/// Answer for a history question that neither the leaf nor any archive could settle.
fn history_unavailable(req: &JsonRpcRequest) -> Bytes {
    let err = jsonrpc_error(
        req.id.clone(),
        -32019,
        "Older history is temporarily unavailable; retry shortly",
    );
    Bytes::from(serde_json::to_vec(&err).unwrap_or_default())
}

fn archival_error(req: &JsonRpcRequest, message: &str) -> (bool, Bytes, u64) {
    let body = serde_json::to_vec(&jsonrpc_error(req.id.clone(), -32603, message)).unwrap_or_default();
    (false, Bytes::from(body), 0)
}

/// Calls one archival provider and returns `(http_2xx, body, queued_us)`. Queues for a provider that is
/// only rate limited, skips one that is down or out of credits, reuses recent answers, and never puts a
/// provider URL in a log line or an error.
async fn post_archival(
    state: &Arc<AppState>,
    url: &str,
    req: &JsonRpcRequest,
    deadline: Instant,
) -> (bool, Bytes, u64) {
    let cache_key = format!("{url}#{}:{}", req.method, req.params);
    let started = Instant::now();
    let queue_until = deadline.min(started + Duration::from_secs(state.cfg.upstream_wait_secs));
    let mut queued_us = 0u64;
    loop {
        if let Some(hit) = state.archival_cache.get(&cache_key).await
            && Instant::now() < hit.expires_at
        {
            return (true, patch_jsonrpc_id(&hit.body, &req.id), queued_us);
        }
        if let Some(until) = cooling_until(state, url, &req.method) {
            if until >= queue_until {
                return archival_error(req, "archival provider cooling down");
            }
            tokio::time::sleep_until(until.into()).await;
            queued_us = started.elapsed().as_micros() as u64;
            continue;
        }
        // Requests that queued go through two at a time, so they do not trip the limit again.
        let share = if queued_us > 0 { 8 } else { 1 };
        let turn = state.archival_permits.acquire_many(share);
        let Ok(Ok(_permit)) = tokio::time::timeout_at(deadline.into(), turn).await else {
            return archival_error(req, "archival queue full");
        };
        if cooling_until(state, url, &req.method).is_some() {
            continue;
        }

        let timeout = deadline.saturating_duration_since(Instant::now()).min(ARCHIVAL_HOP_TIMEOUT);
        let sent = state.http.post(url).timeout(timeout).json(req).send().await;
        let (status, headers, read) = match sent {
            Ok(resp) => (resp.status(), resp.headers().clone(), resp.bytes().await),
            Err(e) => {
                warn!(endpoint = %redact_rpc_url(url), error = %e.without_url(), "archival call failed");
                note_cooldown(state, url, &req.method, Some(Cooldown::outage()));
                return archival_error(req, "archival provider unavailable");
            }
        };
        let body = match read {
            Ok(b) => b,
            Err(e) => {
                warn!(endpoint = %redact_rpc_url(url), error = %e.without_url(), "archival read failed");
                return archival_error(req, "archival read failed");
            }
        };
        note_cooldown(state, url, &req.method, cooldown_for(status, &headers, &body));
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            warn!(endpoint = %redact_rpc_url(url), status = %status, method = %req.method, "archival provider refused");
            let next_up = archival_providers_for(state, req)
                .first()
                .and_then(|p| cooling_until(state, &p.url, &req.method).map(|until| (until, p.url == url)));
            match next_up {
                // Nobody is ready and this provider is back first: queue for it.
                Some((until, true)) if until < queue_until => continue,
                _ => return archival_error(req, "archival provider unavailable"),
            }
        }
        if body.is_empty() {
            return archival_error(req, "empty archival answer");
        }
        if status.is_success() && let Some(ttl) = archival_cache_ttl(&req.method, &body) {
            let until = Instant::now() + ttl;
            let entry = CachedRpcBody { body: body.clone(), expires_at: until, stale_until: until };
            state.archival_cache.insert(cache_key, entry).await;
        }
        return (status.is_success(), body, queued_us);
    }
}

#[derive(Debug)]
enum UpstreamOutcome<T> {
    Hit(T, Bytes),
    Missing,
    UnresolvedCursor,
    RetryableFailure,
    TerminalError(Bytes),
    InvalidResponse,
}

/// Classifies an upstream JSON-RPC envelope using strict HTTP status + JSON-RPC 2.0 + method shape checks.
fn classify_rpc_response<T, F>(
    http_ok: bool,
    body: Bytes,
    method: &str,
    validate_result: F,
) -> UpstreamOutcome<T>
where
    F: FnOnce(&Value) -> Option<T>,
{
    if !http_ok {
        return UpstreamOutcome::RetryableFailure;
    }
    let Ok(v) = serde_json::from_slice::<Value>(&body) else {
        return UpstreamOutcome::InvalidResponse;
    };
    if v.get("jsonrpc").and_then(|j| j.as_str()) != Some("2.0") {
        return UpstreamOutcome::InvalidResponse;
    }
    if let Some(err) = v.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        // Agave unresolved before/until cursor (-32020)
        if code == -32020 && method == "getSignaturesForAddress" {
            return UpstreamOutcome::UnresolvedCursor;
        }
        // Terminal caller/parameter errors — NEVER convert into archival retries!
        if matches!(code, -32600 | -32602 | -32015 | -32016) {
            return UpstreamOutcome::TerminalError(body);
        }
        // Pruned / missing / history-unavailable codes per Agave custom_error.rs
        if matches!(code, -32001 | -32004 | -32007 | -32009 | -32011 | -32019)
            || msg.contains("cleaned up")
            || msg.contains("long-term storage")
            || msg.contains("first available block")
            || msg.contains("ledger jump")
            || msg.contains("pruned")
            || msg.contains("transaction history is not available")
        {
            return UpstreamOutcome::Missing;
        }
        // Retryable provider failures: unhealthy (-32005), unsupported (-32601), internal (-32603), rate limits (429)
        if matches!(code, -32005 | -32601 | -32603 | 429)
            || msg.contains("rate limit")
            || msg.contains("too many requests")
            || msg.contains("node is behind")
            || msg.contains("not supported")
        {
            return UpstreamOutcome::RetryableFailure;
        }
        return UpstreamOutcome::TerminalError(body);
    }

    let Some(result) = v.get("result") else {
        return UpstreamOutcome::InvalidResponse;
    };
    if result.is_null() {
        return UpstreamOutcome::Missing;
    }
    match validate_result(result) {
        Some(parsed) => UpstreamOutcome::Hit(parsed, body),
        None => UpstreamOutcome::InvalidResponse,
    }
}

fn validate_point_history_result(method: &str, result: &Value) -> Option<()> {
    match method {
        "getTransaction" | "getBlock" => result.is_object().then_some(()),
        "getBlockTime" => result.as_i64().map(|_| ()),
        _ => None,
    }
}

fn local_indexer_supports_point_request(req: &JsonRpcRequest) -> bool {
    // Local E8 indexer only emits base64 legacy representations; bypass it if caller requested jsonParsed.
    let encoding = req
        .params
        .as_array()
        .and_then(|a| a.get(1))
        .and_then(|cfg| cfg.get("encoding"))
        .and_then(|e| e.as_str());
    encoding != Some("jsonParsed")
}

/// Handles pruned/missing point historical reads (`getTransaction`, `getBlock`, `getBlockTime`).
async fn handle_point_history_overflow(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    leaf_url: &str,
    leaf_body: Bytes,
) -> RoutedResult {
    match classify_rpc_response(true, leaf_body.clone(), &req.method, |r| {
        validate_point_history_result(&req.method, r)
    }) {
        UpstreamOutcome::Hit(_, body) => {
            return routed(body, "plane1-leaf", 0);
        }
        UpstreamOutcome::TerminalError(body) => {
            return routed(body, "plane1-leaf", 0);
        }
        UpstreamOutcome::Missing
        | UpstreamOutcome::RetryableFailure
        | UpstreamOutcome::UnresolvedCursor
        | UpstreamOutcome::InvalidResponse => {}
    }

    // Short-circuit definite future slots for slot-indexed lookups (`getBlock`, `getBlockTime`)
    if matches!(req.method.as_str(), "getBlock" | "getBlockTime")
        && let Some(req_slot) = req.params.as_array().and_then(|a| a.first()).and_then(|v| v.as_u64())
        && let Some(tip_slot) = state.leaf_slot(leaf_url)
        && req_slot > tip_slot
    {
        return routed(leaf_body, "plane1-leaf", 0);
    }

    let mut non_billable_us = 0u64;

    // Try local Plane 3 E8 archive / indexer if encoding-compatible
    if archive_is_separate(state) && local_indexer_supports_point_request(req) {
        state
            .metrics
            .total_plane3_archive
            .fetch_add(1, Ordering::Relaxed);
        let t_local = Instant::now();
        let (ok, local_arch, queued_us) =
            post_archival(state, state.cfg.archive_endpoint(), req, Instant::now() + ARCHIVAL_HOP_TIMEOUT).await;
        non_billable_us += queued_us;
        if let UpstreamOutcome::Hit(_, body) =
            classify_rpc_response(ok, local_arch, &req.method, |r| {
                validate_point_history_result(&req.method, r)
            })
        {
            return routed(body, "plane3-archive", non_billable_us);
        }
        non_billable_us = non_billable_us.saturating_add(t_local.elapsed().as_micros() as u64);
    }

    let providers: Vec<&ArchivalProvider> = archival_providers_for(state, req);
    if providers.is_empty() {
        return routed(leaf_body, "plane1-leaf", non_billable_us).partial();
    }

    state
        .metrics
        .archival_overflow_requests_total
        .fetch_add(1, Ordering::Relaxed);
    let deadline = Instant::now() + ARCHIVAL_OVERFLOW_DEADLINE;

    for provider in providers {
        if Instant::now() >= deadline {
            break;
        }
        let t_hop = Instant::now();
        let (ok, overflow_body, queued_us) = post_archival(
            state,
            &provider.url,
            req,
            deadline,
        )
        .await;
        non_billable_us += queued_us;
        match classify_rpc_response(ok, overflow_body, &req.method, |r| {
            validate_point_history_result(&req.method, r)
        }) {
            UpstreamOutcome::Hit(_, body) => {
                state
                    .metrics
                    .archival_overflow_hits_total
                    .fetch_add(1, Ordering::Relaxed);
                return routed(body, "plane3-archival-overflow", non_billable_us);
            }
            UpstreamOutcome::TerminalError(body) => {
                return routed(body, "plane3-archival-overflow", non_billable_us);
            }
            // A full-history provider that answers "not found" settles it.
            UpstreamOutcome::Missing if provider.tier == ArchivalTier::FullArchivalFallback => {
                return routed(leaf_body, "plane1-leaf", non_billable_us);
            }
            UpstreamOutcome::Missing
            | UpstreamOutcome::RetryableFailure
            | UpstreamOutcome::UnresolvedCursor
            | UpstreamOutcome::InvalidResponse => {
                non_billable_us =
                    non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
            }
        }
    }

    routed(leaf_body, "plane1-leaf", non_billable_us).partial()
}

#[derive(Debug, Clone)]
struct ParsedGetBlocksParams {
    start_slot: u64,
    supplied_end: Option<u64>,
    config_obj: Option<Value>,
}

fn parse_get_blocks_params(params: &Value) -> Option<ParsedGetBlocksParams> {
    let arr = params.as_array()?;
    let start_slot = arr.first()?.as_u64()?;
    let (supplied_end, config_obj) = match (arr.get(1), arr.get(2)) {
        (None, _) => (None, None),
        (Some(p1), None) if p1.is_object() => (None, Some(p1.clone())),
        (Some(p1), p2) => (Some(p1.as_u64()?), p2.cloned()),
    };
    Some(ParsedGetBlocksParams {
        start_slot,
        supplied_end,
        config_obj,
    })
}

fn validate_blocks_array(result: &Value, min_slot: u64, max_slot: u64) -> Option<Vec<u64>> {
    let arr = result.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let slot = item.as_u64()?;
        if slot < min_slot || slot > max_slot {
            return None;
        }
        out.push(slot);
    }
    Some(out)
}

/// Handles `getBlocks` with strict Agave range enforcement (`<= 500_000`), explicit numeric
/// `[start, end, config?]` normalization for Old Faithful, stale/moved `firstAvailableBlock`
/// protection, and non-silent failure when a required pruned prefix cannot be retrieved.
async fn handle_get_blocks_overflow(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    leaf_url: &str,
    leaf_body: Bytes,
) -> RoutedResult {
    let Some(parsed_params) = parse_get_blocks_params(&req.params) else {
        return routed(leaf_body, "plane1-leaf", 0);
    };

    let leaf_tip = state.leaf_slot(leaf_url);
    let effective_end = match (parsed_params.supplied_end, leaf_tip) {
        (Some(end), _) => end,
        (None, Some(tip)) => parsed_params
            .start_slot
            .saturating_add(MAX_GET_BLOCKS_RANGE)
            .min(tip),
        (None, None) => parsed_params.start_slot.saturating_add(MAX_GET_BLOCKS_RANGE),
    };

    // Enforce Solana's max range & reversed-range rules before touching any archival tier
    if effective_end < parsed_params.start_slot {
        return routed(Bytes::from(
                serde_json::to_vec(&json!({
                    "jsonrpc": "2.0",
                    "id": req.id,
                    "result": []
                }))
                .unwrap_or_default(),
            ), "plane1-leaf", 0);
    }
    if effective_end.saturating_sub(parsed_params.start_slot) > MAX_GET_BLOCKS_RANGE {
        return routed(Bytes::from(
                serde_json::to_vec(&jsonrpc_error(
                    req.id.clone(),
                    -32602,
                    format!("Slot range too large; max {MAX_GET_BLOCKS_RANGE}"),
                ))
                .unwrap_or_default(),
            ), "plane1-leaf", 0);
    }

    let leaf_outcome = classify_rpc_response(true, leaf_body.clone(), &req.method, |r| {
        validate_blocks_array(r, parsed_params.start_slot, effective_end)
    });

    let leaf_slots: Option<Vec<u64>> = match leaf_outcome {
        UpstreamOutcome::TerminalError(body) => {
            return routed(body, "plane1-leaf", 0);
        }
        UpstreamOutcome::Hit(slots, _) => Some(slots),
        UpstreamOutcome::Missing
        | UpstreamOutcome::RetryableFailure
        | UpstreamOutcome::UnresolvedCursor
        | UpstreamOutcome::InvalidResponse => None,
    };

    let first_avail = state.leaf_first_available_block(leaf_url);
    let leaf_is_empty = leaf_slots.as_ref().map(|s| s.is_empty()).unwrap_or(false);
    let needs_pruned_prefix = match (first_avail, leaf_slots.as_ref()) {
        (Some(fab), _) => parsed_params.start_slot < fab,
        // If `firstAvailableBlock` is stale/unknown AND there is a leading gap before the first returned local slot,
        // verify the prefix against archival so moved retention boundaries never silently truncate ranges!
        (None, Some(slots)) => slots
            .first()
            .map(|&first_slot| first_slot > parsed_params.start_slot)
            .unwrap_or(true),
        (None, None) => true,
    };

    if leaf_slots.is_some() && !leaf_is_empty && !needs_pruned_prefix {
        return routed(leaf_body, "plane1-leaf", 0);
    }

    // Short-circuit future ranges completely above healthy tip
    if let Some(tip) = leaf_tip
        && parsed_params.start_slot > tip
    {
        return routed(leaf_body, "plane1-leaf", 0);
    }

    let mut non_billable_us = 0u64;

    let providers: Vec<&ArchivalProvider> = archival_providers_for(state, req);
    if providers.is_empty() {
        return routed(leaf_body, "plane1-leaf", non_billable_us).partial();
    }

    // Compute exact prefix window [start_slot, prefix_end]:
    // When we have a non-empty local tail, extend prefix all the way through `first_local_slot - 1`
    // (rather than only `cached_fab - 1`) so a recently advanced `firstAvailableBlock` cannot drop slots!
    let (prefix_start, prefix_end) = match leaf_slots.as_ref().and_then(|s| s.first().copied()) {
        Some(first_local) if first_local > parsed_params.start_slot => (
            parsed_params.start_slot,
            effective_end.min(first_local.saturating_sub(1)),
        ),
        _ => (parsed_params.start_slot, effective_end),
    };

    // Always normalize to explicit `[start, end, config?]` so Old Faithful (which requires 2 numeric bounds) succeeds!
    let mut norm_params = vec![json!(prefix_start), json!(prefix_end)];
    if let Some(ref cfg) = parsed_params.config_obj {
        norm_params.push(cfg.clone());
    }
    let overflow_req = JsonRpcRequest {
        jsonrpc: req.jsonrpc.clone(),
        id: req.id.clone(),
        method: req.method.clone(),
        params: Value::Array(norm_params),
    };

    state
        .metrics
        .archival_overflow_requests_total
        .fetch_add(1, Ordering::Relaxed);
    let deadline = Instant::now() + ARCHIVAL_OVERFLOW_DEADLINE;
    let mut merged_arch_slots: Vec<u64> = Vec::new();
    let mut archival_succeeded = false;
    let mut authoritative_empty_from_full_fallback = false;

    for provider in providers {
        if Instant::now() >= deadline {
            break;
        }
        let t_hop = Instant::now();
        let (ok, arch_body, queued_us) = post_archival(
            state,
            &provider.url,
            &overflow_req,
            deadline,
        )
        .await;
        non_billable_us += queued_us;
        match classify_rpc_response(ok, arch_body, &req.method, |r| {
            validate_blocks_array(r, prefix_start, prefix_end)
        }) {
            UpstreamOutcome::Hit(arch_slots, _) => {
                if !arch_slots.is_empty() {
                    merged_arch_slots.extend(arch_slots);
                    archival_succeeded = true;
                    // If Old Faithful returned blocks, check if full fallback is needed only when
                    // Old Faithful's highest slot leaves a gap before prefix_end; otherwise we're done.
                    if provider.tier == ArchivalTier::FullArchivalFallback {
                        break;
                    }
                    let max_of = merged_arch_slots.iter().copied().max().unwrap_or(0);
                    if max_of >= prefix_end {
                        break;
                    }
                } else if provider.tier == ArchivalTier::FullArchivalFallback {
                    authoritative_empty_from_full_fallback = true;
                    archival_succeeded = true;
                    break;
                } else {
                    // Empty `[]` from Old Faithful may mean epoch not sealed yet — continue to Tier 2!
                    non_billable_us =
                        non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
                }
            }
            UpstreamOutcome::TerminalError(body) => {
                return routed(body, "plane3-archival-overflow", non_billable_us);
            }
            UpstreamOutcome::Missing
            | UpstreamOutcome::RetryableFailure
            | UpstreamOutcome::UnresolvedCursor
            | UpstreamOutcome::InvalidResponse => {
                non_billable_us =
                    non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
            }
        }
    }

    if archival_succeeded {
        let mut combined = merged_arch_slots;
        if let Some(ref local) = leaf_slots {
            combined.extend_from_slice(local);
        }
        combined.sort_unstable();
        combined.dedup();
        if !combined.is_empty() || authoritative_empty_from_full_fallback {
            state
                .metrics
                .archival_overflow_hits_total
                .fetch_add(1, Ordering::Relaxed);
            let out = json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": combined,
            });
            return routed(Bytes::from(serde_json::to_vec(&out).unwrap_or_default()), "plane3-archival-overflow", non_billable_us);
        }
    }

    // If a known pruned prefix (`start < firstAvailableBlock`) could NOT be retrieved from any
    // archival tier, do NOT silently return an incomplete local tail as complete!
    let definitely_pruned = first_avail
        .map(|fab| parsed_params.start_slot < fab)
        .unwrap_or(false);
    if definitely_pruned && leaf_slots.is_some() {
        return routed(Bytes::from(
                serde_json::to_vec(&jsonrpc_error(
                    req.id.clone(),
                    -32019,
                    "Historical block range unavailable across archival backends",
                ))
                .unwrap_or_default(),
            ), "plane3-archival-overflow", non_billable_us).partial();
    }

    routed(leaf_body, "plane1-leaf", non_billable_us).partial()
}

fn parse_valid_sig_rows(result: &Value) -> Option<Vec<Value>> {
    let arr = result.as_array()?;
    let mut rows = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        let sig = obj.get("signature").and_then(|s| s.as_str())?;
        if sig.is_empty() {
            return None;
        }
        // Solana signature info rows always include numeric slot
        let _slot = obj.get("slot").and_then(|s| s.as_u64())?;
        rows.push(item.clone());
    }
    Some(rows)
}

/// Stable-sorts signature info rows newest-first (descending slot) while preserving within-slot order.
/// Needed because Old Faithful's multiepoch GSFA iterates a Go map across epochs in arbitrary order.
fn normalize_sig_rows_desc(rows: &mut [Value]) {
    rows.sort_by(|a, b| {
        let sa = a.get("slot").and_then(|v| v.as_u64()).unwrap_or(0);
        let sb = b.get("slot").and_then(|v| v.as_u64()).unwrap_or(0);
        sb.cmp(&sa)
    });
}

fn append_sig_rows(
    stitched: &mut Vec<Value>,
    seen: &mut HashSet<String>,
    rows: Vec<Value>,
    requested_limit: usize,
    caller_before: Option<&str>,
    caller_until: Option<&str>,
    max_allowed_slot: Option<u64>,
) -> (usize, bool) {
    let mut added = 0usize;
    let mut reached_until = false;
    for item in rows {
        if stitched.len() >= requested_limit {
            break;
        }
        let Some(sig) = item.get("signature").and_then(|s| s.as_str()) else {
            continue;
        };
        // Strictly exclude caller's `until` cursor and stop all further pagination!
        // (Fixes Old Faithful's inclusive `until` bug.)
        if caller_until == Some(sig) {
            reached_until = true;
            break;
        }
        // Strictly exclude caller's `before` cursor
        if caller_before == Some(sig) {
            continue;
        }
        if let Some(max_slot) = max_allowed_slot
            && let Some(item_slot) = item.get("slot").and_then(|s| s.as_u64())
            && item_slot > max_slot
        {
            continue;
        }
        if seen.insert(sig.to_string()) {
            stitched.push(item);
            added += 1;
        }
    }
    (added, reached_until)
}

/// Handles `getSignaturesForAddress` archival pagination, deduplication, `until` exclusion,
/// cross-epoch descending slot normalization, tip-lag gap filling, and multi-tier continuity.
async fn handle_signatures_for_address_overflow(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    leaf_url: &str,
    leaf_body: Bytes,
) -> RoutedResult {
    // Validate `limit` strictly WITHOUT silently clamping invalid values (e.g. limit=0 or limit>1000)
    let raw_limit = req
        .params
        .as_array()
        .and_then(|a| a.get(1))
        .and_then(|cfg| cfg.get("limit"));
    let requested_limit = match raw_limit {
        None => 1000usize,
        Some(v) => match v.as_u64() {
            Some(n) if (1..=1000).contains(&n) => n as usize,
            _ => {
                // Preserve leaf's terminal -32602 error (or emit -32602 if leaf didn't)
                return routed(leaf_body, "plane1-leaf", 0);
            }
        },
    };

    let orig_cfg = req
        .params
        .as_array()
        .and_then(|a| a.get(1))
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let caller_before = orig_cfg
        .get("before")
        .and_then(|v| v.as_str())
        .map(String::from);
    let caller_until = orig_cfg
        .get("until")
        .and_then(|v| v.as_str())
        .map(String::from);

    let leaf_outcome = classify_rpc_response(true, leaf_body.clone(), &req.method, parse_valid_sig_rows);
    let (mut local_sigs, mut leaf_errored, mut best_fallback_resp): (
        Vec<Value>,
        bool,
        (Bytes, &'static str),
    ) = match leaf_outcome {
        UpstreamOutcome::TerminalError(body) => {
            return routed(body, "plane1-leaf", 0);
        }
        UpstreamOutcome::Hit(rows, body) => (rows, false, (body, "plane1-leaf")),
        UpstreamOutcome::Missing
        | UpstreamOutcome::UnresolvedCursor
        | UpstreamOutcome::RetryableFailure
        | UpstreamOutcome::InvalidResponse => (Vec::new(), true, (leaf_body.clone(), "plane1-leaf")),
    };

    let mut non_billable_us = 0u64;

    // If leaf errored / unresolved cursor, try local Plane 3 archive/indexer first AND preserve any valid short page!
    if leaf_errored && archive_is_separate(state) {
        state
            .metrics
            .total_plane3_archive
            .fetch_add(1, Ordering::Relaxed);
        let t_local = Instant::now();
        let (ok, local_arch, queued_us) =
            post_archival(state, state.cfg.archive_endpoint(), req, Instant::now() + ARCHIVAL_HOP_TIMEOUT).await;
        non_billable_us += queued_us;
        if let UpstreamOutcome::Hit(rows, body) =
            classify_rpc_response(ok, local_arch, &req.method, parse_valid_sig_rows)
        {
            local_sigs = rows;
            leaf_errored = false;
            best_fallback_resp = (body, "plane3-archive");
        } else {
            non_billable_us = non_billable_us.saturating_add(t_local.elapsed().as_micros() as u64);
        }
    }

    // Deduplicate & enforce cursors on local signatures BEFORE checking full-page cardinality!
    let mut stitched: Vec<Value> = Vec::with_capacity(requested_limit);
    let mut seen: HashSet<String> = HashSet::with_capacity(requested_limit);
    let (_, mut reached_until) = append_sig_rows(
        &mut stitched,
        &mut seen,
        local_sigs,
        requested_limit,
        caller_before.as_deref(),
        caller_until.as_deref(),
        None,
    );

    // Fast path: bare-metal leaf (or local archive) satisfied full unique page or hit `until`!
    if !leaf_errored && (stitched.len() >= requested_limit || reached_until) {
        if stitched.len() == requested_limit && best_fallback_resp.1 == "plane1-leaf" {
            // Re-serialize only if we dropped duplicates or `until`, else return untouched fast path
            let out = json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": stitched,
            });
            return routed(Bytes::from(serde_json::to_vec(&out).unwrap_or_default()), "plane1-leaf", non_billable_us);
        }
        return routed(best_fallback_resp.0, best_fallback_resp.1, non_billable_us);
    }

    // A poll with a recent `until` is complete when the leaf still holds that signature.
    if !leaf_errored
        && best_fallback_resp.1 == "plane1-leaf"
        && let Some(until) = caller_until.as_deref()
        && leaf_holds_signature(state, leaf_url, until).await
    {
        return routed(best_fallback_resp.0, best_fallback_resp.1, non_billable_us);
    }

    let providers: Vec<&ArchivalProvider> = archival_providers_for(state, req);
    if providers.is_empty() {
        return routed(best_fallback_resp.0, best_fallback_resp.1, non_billable_us).partial();
    }

    let Some(address) = req
        .params
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
    else {
        return routed(best_fallback_resp.0, best_fallback_resp.1, non_billable_us);
    };

    state
        .metrics
        .archival_overflow_requests_total
        .fetch_add(1, Ordering::Relaxed);
    let deadline = Instant::now() + ARCHIVAL_OVERFLOW_DEADLINE;
    let initial_len = stitched.len();
    let has_full_fallback = providers
        .iter()
        .any(|p| p.tier == ArchivalTier::FullArchivalFallback);
    let leaf_fab = state.leaf_first_available_block(leaf_url);
    let mut archival_valid_response = false;
    // Set once a full-history provider has no older rows to give.
    let mut exhausted = false;

    // Multi-tier loop with:
    // - Per-provider dedup refill loop (up to MAX_GSFA_PAGES_PER_PROVIDER)
    // - Descending slot normalization (fixes Old Faithful Go-map cross-epoch disorder)
    // - Strict `until` exclusion & termination
    // - Tip-lag / unsealed-epoch gap protection (if Old Faithful returns results strictly older than
    //   `leaf.firstAvailableBlock` when Tier 2 full fallback is configured, query Tier 2 first so
    //   unsealed gap transactions between Old Faithful and the leaf are never permanently skipped!)
    for provider in &providers {
        if stitched.len() >= requested_limit || reached_until || exhausted {
            break;
        }
        let mut last_cursor_sent: Option<String> = None;

        for _page in 0..MAX_GSFA_PAGES_PER_PROVIDER {
            if stitched.len() >= requested_limit || reached_until {
                break;
            }
            if Instant::now() >= deadline {
            break;
        }

            let remaining_rows = requested_limit - stitched.len();
            let synthetic_before = stitched
                .last()
                .and_then(|v| v.get("signature"))
                .and_then(|s| s.as_str())
                .map(String::from);
            let oldest_local_slot = stitched
                .last()
                .and_then(|v| v.get("slot"))
                .and_then(|s| s.as_u64());

            let cursor_to_send = synthetic_before.clone().or_else(|| caller_before.clone());
            if cursor_to_send.is_some() && cursor_to_send == last_cursor_sent {
                // Cursor did not advance; stop paging this provider to prevent infinite loops
                break;
            }
            last_cursor_sent = cursor_to_send.clone();

            let mut cfg = orig_cfg.clone();
            cfg.insert("limit".to_string(), json!(remaining_rows));
            if let Some(ref before_sig) = cursor_to_send {
                cfg.insert("before".to_string(), json!(before_sig));
            }
            let arch_req = JsonRpcRequest {
                jsonrpc: req.jsonrpc.clone(),
                id: req.id.clone(),
                method: req.method.clone(),
                params: json!([address, Value::Object(cfg)]),
            };

            let t_hop = Instant::now();
            let (ok, arch_body, queued_us) = post_archival(
                state,
                &provider.url,
                &arch_req,
                deadline,
            )
            .await;
        non_billable_us += queued_us;

            let outcome = classify_rpc_response(ok, arch_body, &req.method, parse_valid_sig_rows);
            let (mut rows, used_unanchored) = match outcome {
                UpstreamOutcome::Hit(rows, _) => {
                    // Old Faithful returns `[]` (not an error!) when a synthetic live `before` cursor
                    // is in an unsealed epoch. If Tier 2 full fallback exists, let Tier 2 resolve
                    // the anchored cursor cleanly instead of skipping gap transactions!
                    if rows.is_empty()
                        && provider.tier == ArchivalTier::OldFaithful
                        && synthetic_before.is_some()
                    {
                        if has_full_fallback {
                            non_billable_us =
                                non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
                            break;
                        }
                        // Only provider is Old Faithful: do one bounded unanchored retry with caller's original bounds
                        if Instant::now() >= deadline {
            break;
        }
                        let mut retry_cfg = orig_cfg.clone();
                        retry_cfg.insert("limit".to_string(), json!(requested_limit));
                        let retry_req = JsonRpcRequest {
                            jsonrpc: req.jsonrpc.clone(),
                            id: req.id.clone(),
                            method: req.method.clone(),
                            params: json!([address, Value::Object(retry_cfg)]),
                        };
                        let (r_ok, r_body, queued_us) = post_archival(
                            state,
                            &provider.url,
                            &retry_req,
                            deadline,
                        )
                        .await;
        non_billable_us += queued_us;
                        match classify_rpc_response(r_ok, r_body, &req.method, parse_valid_sig_rows) {
                            UpstreamOutcome::Hit(r_rows, _) => (r_rows, true),
                            _ => break,
                        }
                    } else {
                        (rows, false)
                    }
                }
                UpstreamOutcome::UnresolvedCursor if synthetic_before.is_some() => {
                    if has_full_fallback && provider.tier == ArchivalTier::OldFaithful {
                        non_billable_us =
                            non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
                        break;
                    }
                    if Instant::now() >= deadline {
            break;
        }
                    let mut retry_cfg = orig_cfg.clone();
                    retry_cfg.insert("limit".to_string(), json!(requested_limit));
                    let retry_req = JsonRpcRequest {
                        jsonrpc: req.jsonrpc.clone(),
                        id: req.id.clone(),
                        method: req.method.clone(),
                        params: json!([address, Value::Object(retry_cfg)]),
                    };
                    let (r_ok, r_body, queued_us) = post_archival(
                        state,
                        &provider.url,
                        &retry_req,
                        deadline,
                    )
                    .await;
        non_billable_us += queued_us;
                    match classify_rpc_response(r_ok, r_body, &req.method, parse_valid_sig_rows) {
                        UpstreamOutcome::Hit(r_rows, _) => (r_rows, true),
                        _ => break,
                    }
                }
                UpstreamOutcome::TerminalError(body) => {
                    if stitched.is_empty() {
                        return routed(body, "plane3-archival-overflow", non_billable_us);
                    }
                    break;
                }
                UpstreamOutcome::Missing
                | UpstreamOutcome::UnresolvedCursor
                | UpstreamOutcome::RetryableFailure
                | UpstreamOutcome::InvalidResponse => {
                    non_billable_us =
                        non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
                    break;
                }
            };

            if rows.is_empty() {
                archival_valid_response = true;
                exhausted = provider.tier == ArchivalTier::FullArchivalFallback;
                break;
            }

            // Normalize cross-epoch order descending by slot (Old Faithful Go-map safety!)
            normalize_sig_rows_desc(&mut rows);

            // Gap-skip prevention (Codex #4): if we have Tier 2 full fallback AND Old Faithful
            // returned rows with NO local anchor and its newest slot is strictly below `leaf_fab`,
            // defer Old Faithful so Tier 2 fills the unsealed gap `[of_max + 1 .. leaf_fab - 1]` first!
            if provider.tier == ArchivalTier::OldFaithful
                && has_full_fallback
                && synthetic_before.is_none()
                && caller_before.is_none()
                && let (Some(fab), Some(newest_of_slot)) =
                    (leaf_fab, rows.first().and_then(|v| v.get("slot")).and_then(|s| s.as_u64()))
                && newest_of_slot < fab
            {
                // Defer to Tier 2 (FullArchivalFallback) so recent unsealed epochs aren't permanently skipped!
                break;
            }

            archival_valid_response = true;
            let raw_count = rows.len();
            let asked = if used_unanchored { requested_limit } else { remaining_rows };
            exhausted = provider.tier == ArchivalTier::FullArchivalFallback && raw_count < asked;
            let max_slot_bound = if used_unanchored {
                oldest_local_slot
            } else {
                None
            };

            let (added, hit_until) = append_sig_rows(
                &mut stitched,
                &mut seen,
                rows,
                requested_limit,
                caller_before.as_deref(),
                caller_until.as_deref(),
                max_slot_bound,
            );
            reached_until |= hit_until;

            // Stop paging this provider if provider returned fewer rows than asked (exhausted)
            // OR made zero unique progress OR hit `until`.
            if reached_until || added == 0 || raw_count < remaining_rows || used_unanchored {
                break;
            }
        }
    }

    // Re-normalize final stitched order descending by slot while preserving within-slot order
    normalize_sig_rows_desc(&mut stitched);
    stitched.truncate(requested_limit);

    let complete = exhausted || reached_until || stitched.len() >= requested_limit;
    let added_from_archive = stitched.len() > initial_len;
    if added_from_archive || (leaf_errored && archival_valid_response) {
        state
            .metrics
            .archival_overflow_hits_total
            .fetch_add(1, Ordering::Relaxed);
        let out = json!({
            "jsonrpc": "2.0",
            "id": req.id,
            "result": stitched,
        });
        let res = routed(Bytes::from(serde_json::to_vec(&out).unwrap_or_default()), "plane3-archival-overflow", non_billable_us);
        return if complete { res } else { res.partial() };
    }

    // An empty list would read as "never used", so say the history could not be checked.
    if !complete && !leaf_errored && stitched.is_empty() {
        return routed(history_unavailable(req), "plane3-archival-overflow", non_billable_us).partial();
    }

    // Never discard a valid short local archive response!
    let res = routed(best_fallback_resp.0, best_fallback_resp.1, non_billable_us);
    if complete { res } else { res.partial() }
}

fn validate_status_value(val: &Value) -> bool {
    if val.is_null() {
        return true;
    }
    val.as_object()
        .and_then(|o| o.get("slot"))
        .and_then(|s| s.as_u64())
        .is_some()
}

fn parse_signature_statuses_result(result: &Value, expected_len: usize) -> Option<(u64, Vec<Value>)> {
    let ctx_slot = result.get("context")?.get("slot")?.as_u64()?;
    let vals = result.get("value")?.as_array()?;
    if vals.len() != expected_len {
        return None;
    }
    if !vals.iter().all(validate_status_value) {
        return None;
    }
    Some((ctx_slot, vals.clone()))
}

/// Handles `getSignatureStatuses` archival overflow ONLY when `searchTransactionHistory: true`.
/// Enforces strict string/count (`<= 256`) validation, exact response cardinality (no `resize`),
/// coherent `context.slot`, and skips Old Faithful (which lacks `getSignatureStatuses`).
async fn handle_signature_statuses_overflow(
    state: &Arc<AppState>,
    req: &JsonRpcRequest,
    leaf_body: Bytes,
) -> RoutedResult {
    let search_history = req
        .params
        .as_array()
        .and_then(|a| a.get(1))
        .and_then(|cfg| cfg.get("searchTransactionHistory"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if !search_history {
        return routed(leaf_body, "plane1-leaf", 0);
    }

    // Strict input validation: every entry MUST be a string, and batch length <= 256!
    let Some(raw_sigs_arr) = req.params.as_array().and_then(|a| a.first()).and_then(|v| v.as_array()) else {
        return routed(leaf_body, "plane1-leaf", 0);
    };
    if raw_sigs_arr.is_empty() || raw_sigs_arr.len() > MAX_SIGNATURE_STATUSES_BATCH {
        return routed(leaf_body, "plane1-leaf", 0);
    }
    let Some(sigs): Option<Vec<String>> = raw_sigs_arr
        .iter()
        .map(|s| s.as_str().map(String::from))
        .collect()
    else {
        // Non-string entry present: preserve leaf's validation error without silently dropping entries!
        return routed(leaf_body, "plane1-leaf", 0);
    };

    let leaf_outcome = classify_rpc_response(true, leaf_body.clone(), &req.method, |r| {
        parse_signature_statuses_result(r, sigs.len())
    });

    let (leaf_errored, mut context_slot, mut merged_values) = match leaf_outcome {
        UpstreamOutcome::TerminalError(body) => {
            return routed(body, "plane1-leaf", 0);
        }
        UpstreamOutcome::Hit((slot, vals), body) => {
            if !vals.iter().any(|v| v.is_null()) {
                return routed(body, "plane1-leaf", 0);
            }
            (false, Some(slot), vals)
        }
        UpstreamOutcome::Missing
        | UpstreamOutcome::UnresolvedCursor
        | UpstreamOutcome::RetryableFailure
        | UpstreamOutcome::InvalidResponse => (true, None, vec![Value::Null; sigs.len()]),
    };

    // Route ONLY to archival providers that actually support `getSignatureStatuses` (skips Old Faithful!)
    let providers: Vec<&ArchivalProvider> = archival_providers_for(state, req);
    if providers.is_empty() {
        return routed(leaf_body, "plane1-leaf", 0).partial();
    }

    state
        .metrics
        .archival_overflow_requests_total
        .fetch_add(1, Ordering::Relaxed);
    let deadline = Instant::now() + ARCHIVAL_OVERFLOW_DEADLINE;
    let mut non_billable_us = 0u64;
    let mut filled_count: usize = 0;
    let mut archival_valid_response = false;

    let mut cfg_obj = req
        .params
        .as_array()
        .and_then(|a| a.get(1))
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_else(Map::new);
    cfg_obj.insert("searchTransactionHistory".to_string(), Value::Bool(true));

    for provider in providers {
        let missing_indices: Vec<usize> = merged_values
            .iter()
            .enumerate()
            .filter_map(|(i, v)| v.is_null().then_some(i))
            .collect();
        if missing_indices.is_empty() {
            break;
        }
        if Instant::now() >= deadline {
            break;
        }

        let missing_sigs: Vec<&str> = missing_indices.iter().map(|&i| sigs[i].as_str()).collect();
        let arch_req = JsonRpcRequest {
            jsonrpc: req.jsonrpc.clone(),
            id: req.id.clone(),
            method: req.method.clone(),
            params: json!([missing_sigs, Value::Object(cfg_obj.clone())]),
        };

        let t_hop = Instant::now();
        let (ok, arch_body, queued_us) = post_archival(
            state,
            &provider.url,
            &arch_req,
            deadline,
        )
        .await;
        non_billable_us += queued_us;

        match classify_rpc_response(ok, arch_body, &req.method, |r| {
            parse_signature_statuses_result(r, missing_indices.len())
        }) {
            UpstreamOutcome::Hit((arch_ctx_slot, arch_values), _) => {
                archival_valid_response = true;
                let selected_ctx = match context_slot {
                    Some(existing) => existing,
                    None => {
                        context_slot = Some(arch_ctx_slot);
                        arch_ctx_slot
                    }
                };
                for (pos, &orig_idx) in missing_indices.iter().enumerate() {
                    let status = &arch_values[pos];
                    if !status.is_null() {
                        let status_slot = status.get("slot").and_then(|s| s.as_u64()).unwrap_or(0);
                        // Enforce coherent context: do not accept a status newer than valid leaf context;
                        // if leaf errored, advance context_slot monotonically so context >= all status slots!
                        if !leaf_errored && status_slot > selected_ctx {
                            continue;
                        }
                        if leaf_errored {
                            let cur = context_slot.unwrap_or(0);
                            context_slot = Some(cur.max(arch_ctx_slot).max(status_slot));
                        }
                        merged_values[orig_idx] = status.clone();
                        filled_count += 1;
                    }
                }
                // Full history: what it does not know does not exist.
                break;
            }
            UpstreamOutcome::TerminalError(body) => {
                if leaf_errored {
                    return routed(body, "plane3-archival-overflow", non_billable_us);
                }
                non_billable_us =
                    non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
            }
            UpstreamOutcome::Missing
            | UpstreamOutcome::UnresolvedCursor
            | UpstreamOutcome::RetryableFailure
            | UpstreamOutcome::InvalidResponse => {
                non_billable_us =
                    non_billable_us.saturating_add(t_hop.elapsed().as_micros() as u64);
            }
        }
    }

    if (filled_count > 0 || (leaf_errored && archival_valid_response))
        && let Some(ctx_slot) = context_slot
    {
        state
            .metrics
            .archival_overflow_hits_total
            .fetch_add(1, Ordering::Relaxed);
        let out = json!({
            "jsonrpc": "2.0",
            "id": req.id,
            "result": {
                "context": { "slot": ctx_slot },
                "value": merged_values,
            }
        });
        return routed(Bytes::from(serde_json::to_vec(&out).unwrap_or_default()), "plane3-archival-overflow", non_billable_us);
    }

    let res = routed(leaf_body, "plane1-leaf", non_billable_us);
    if archival_valid_response { res } else { res.partial() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::router::dispatch_rpc_payload;
    use holo_common::rpc::JsonRpcPayload;
    use crate::config::GwConfig;
    use axum::{Json, Router, http::StatusCode, routing::post};
    use clap::Parser;
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering as AtomOrd},
    };

    async fn spawn_mock_rpc<F>(handler: F) -> String
    where
        F: Fn(JsonRpcRequest) -> (StatusCode, Value) + Send + Sync + 'static,
    {
        let handler = Arc::new(handler);
        let app = Router::new().route(
            "/",
            post(move |Json(req): Json<JsonRpcRequest>| {
                let h = handler.clone();
                async move {
                    let (status, body) = h(req);
                    (status, Json(body))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    fn make_test_state(
        leaf_url: String,
        indexer_url: String,
        old_faithful_url: Option<String>,
        archival_fallback_url: Option<String>,
    ) -> Arc<AppState> {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.leaf_urls = vec![leaf_url];
        cfg.indexer_url = indexer_url;
        cfg.archive_url = None;
        cfg.old_faithful_rpc_url = old_faithful_url;
        cfg.archival_fallback_rpc_url = archival_fallback_url.into_iter().collect();
        cfg.indexer_fallback_urls = vec![];
        cfg.state_path = format!(
            "/tmp/holo-gw-archival-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        AppState::new(cfg)
    }

    fn cleanup_state(state: &AppState) {
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn point_history_overflows_get_tx_block_blocktime_and_blocks_with_two_tier_priority() {
        let of_calls = Arc::new(AtomicUsize::new(0));
        let fb_calls = Arc::new(AtomicUsize::new(0));

        let leaf_url = spawn_mock_rpc(|req| match req.method.as_str() {
            "getHealth" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": "ok"})),
            "getSlot" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": 481_000_000u64})),
            "getFirstAvailableBlock" => (
                StatusCode::OK,
                json!({"jsonrpc": "2.0", "id": req.id, "result": 480_000_000u64}),
            ),
            "getTransaction" => {
                let sig = req.params[0].as_str().unwrap_or("");
                if sig == "live_tx" {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": {"slot": 480_999_999, "source": "leaf"}}))
                } else if sig == "history_disabled_tx" {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32011, "message": "Transaction history is not available from this node"}}))
                } else {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null}))
                }
            }
            "getBlock" => {
                let slot = req.params[0].as_u64().unwrap_or(0);
                if slot == 100_000 {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32009, "message": "Slot 100000 was skipped, or missing in long-term storage"}}))
                } else if slot == 100_001 {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32007, "message": "Slot 100001 was skipped, or missing due to ledger jump"}}))
                } else if slot == 100_002 {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32001, "message": "Block 100002 cleaned up"}}))
                } else if slot > 481_000_000 {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32004, "message": "Block not available for slot"}}))
                } else {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": {"blockHeight": 999, "source": "leaf"}}))
                }
            }
            "getBlockTime" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null})),
            "getBlocks" => {
                let start = req.params[0].as_u64().unwrap_or(0);
                if start == 100 {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32009, "message": "First available block is 480000000"}}))
                } else if start == 200 {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": []}))
                } else {
                    // Partial tail when range crosses firstAvailableBlock (480_000_000)
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [480_000_000u64, 480_000_002u64]}))
                }
            }
            _ => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null})),
        })
        .await;

        let indexer_url = spawn_mock_rpc(|req| {
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null}))
        })
        .await;

        let of_counter = of_calls.clone();
        let old_faithful_url = spawn_mock_rpc(move |req| {
            of_counter.fetch_add(1, AtomOrd::SeqCst);
            match req.method.as_str() {
                "getTransaction" => {
                    let sig = req.params[0].as_str().unwrap_or("");
                    if sig == "old_tx_of" || sig == "history_disabled_tx" {
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": {"slot": 123_456, "source": "old-faithful"}}))
                    } else if sig == "of_429_tx" {
                        // HTTP 429 MUST NOT count as a hit -> must cascade to Tier 2!
                        (StatusCode::TOO_MANY_REQUESTS, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": 429, "message": "rate limited"}}))
                    } else if sig == "of_malformed_tx" {
                        // Wrong shape (array instead of object) MUST NOT count as a hit!
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": []}))
                    } else {
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null}))
                    }
                }
                "getBlock" => {
                    let slot = req.params[0].as_u64().unwrap_or(0);
                    if slot == 100_000 || slot == 100_002 {
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": {"blockHeight": slot, "source": "old-faithful"}}))
                    } else {
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32009, "message": "not in old faithful"}}))
                    }
                }
                "getBlockTime" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": 1_700_000_000i64})),
                "getBlocks" => {
                    // Verify Old Faithful ALWAYS receives two numeric slot bounds!
                    assert!(req.params[0].is_u64() && req.params[1].is_u64());
                    let start = req.params[0].as_u64().unwrap();
                    if start == 100 {
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [100u64, 102u64]}))
                    } else if start == 200 {
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [200u64, 201u64]}))
                    } else {
                        (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [479_999_998u64, 479_999_999u64]}))
                    }
                }
                _ => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null})),
            }
        })
        .await;

        let fb_counter = fb_calls.clone();
        let fallback_url = spawn_mock_rpc(move |req| {
            fb_counter.fetch_add(1, AtomOrd::SeqCst);
            match req.method.as_str() {
                "getTransaction" => {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": {"slot": 479_999_000, "source": "archival-fallback"}}))
                }
                "getBlock" => {
                    (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": {"blockHeight": 100_001, "source": "archival-fallback"}}))
                }
                "getBlocks" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": []})),
                _ => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null})),
            }
        })
        .await;

        let state = make_test_state(
            leaf_url,
            indexer_url,
            Some(old_faithful_url),
            Some(fallback_url),
        );
        state.probe_leaves_once().await;

        // 1. Live tx hits leaf directly — ZERO archival overflow!
        let r_live = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(1),
                method: "getTransaction".into(),
                params: json!(["live_tx"]),
            }),
            None,
        )
        .await;
        assert_eq!(r_live.plane_label, "plane1-leaf");
        assert_eq!(of_calls.load(AtomOrd::SeqCst), 0);

        // 2. Future slot > tip_slot short-circuits without hammering archival!
        let r_future = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(101),
                method: "getBlock".into(),
                params: json!([499_999_999u64]),
            }),
            None,
        )
        .await;
        assert_eq!(r_future.plane_label, "plane1-leaf");
        assert_eq!(of_calls.load(AtomOrd::SeqCst), 0);

        // 3. -32011 (history disabled) & -32001 (cleaned up) overflow cleanly to Old Faithful!
        let r_32011 = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(2),
                method: "getTransaction".into(),
                params: json!(["history_disabled_tx"]),
            }),
            None,
        )
        .await;
        assert_eq!(r_32011.plane_label, "plane3-archival-overflow");
        assert_eq!(fb_calls.load(AtomOrd::SeqCst), 0);

        let r_32001 = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(3),
                method: "getBlock".into(),
                params: json!([100_002]),
            }),
            None,
        )
        .await;
        assert_eq!(r_32001.plane_label, "plane3-archival-overflow");

        // 4. Old Faithful HTTP 429 & malformed result `[]` MUST cascade to Tier 2 (never count as hit!)
        let r_429 = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(4),
                method: "getTransaction".into(),
                params: json!(["of_429_tx"]),
            }),
            None,
        )
        .await;
        let v_429: Value = serde_json::from_slice(&r_429.body).unwrap();
        assert_eq!(v_429["result"]["source"], "archival-fallback");

        let r_mal = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(5),
                method: "getTransaction".into(),
                params: json!(["of_malformed_tx"]),
            }),
            None,
        )
        .await;
        let v_mal: Value = serde_json::from_slice(&r_mal.body).unwrap();
        assert_eq!(v_mal["result"]["source"], "archival-fallback");

        // 5. jsonParsed encoding skips Old Faithful (default build lacks it) and goes straight to Tier 2!
        let of_before_jp = of_calls.load(AtomOrd::SeqCst);
        let r_jp = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(6),
                method: "getTransaction".into(),
                params: json!(["old_tx_of", {"encoding": "jsonParsed"}]),
            }),
            None,
        )
        .await;
        let v_jp: Value = serde_json::from_slice(&r_jp.body).unwrap();
        assert_eq!(v_jp["result"]["source"], "archival-fallback");
        assert_eq!(of_calls.load(AtomOrd::SeqCst), of_before_jp);

        // 6. getBlock -32009 / -32007 / getBlockTime / getBlocks omitted-end & crossing firstAvailableBlock
        let r_blk7 = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(7),
                method: "getBlock".into(),
                params: json!([100_001]),
            }),
            None,
        )
        .await;
        assert_eq!(r_blk7.plane_label, "plane3-archival-overflow");

        let r_bt = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(8),
                method: "getBlockTime".into(),
                params: json!([100_000]),
            }),
            None,
        )
        .await;
        let v_bt: Value = serde_json::from_slice(&r_bt.body).unwrap();
        assert_eq!(v_bt["result"], 1_700_000_000i64);

        // getBlocks with config-only second param `[200, {"commitment": "finalized"}]` normalized for Old Faithful!
        let r_blks_omit = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(9),
                method: "getBlocks".into(),
                params: json!([200, {"commitment": "finalized"}]),
            }),
            None,
        )
        .await;
        let v_blks_omit: Value = serde_json::from_slice(&r_blks_omit.body).unwrap();
        assert_eq!(v_blks_omit["result"], json!([200, 201]));

        // getBlocks exceeding 500,000 max range returns -32602 without calling archival!
        let of_before_big = of_calls.load(AtomOrd::SeqCst);
        let r_big = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(10),
                method: "getBlocks".into(),
                params: json!([100, 600_101]),
            }),
            None,
        )
        .await;
        let v_big: Value = serde_json::from_slice(&r_big.body).unwrap();
        assert_eq!(v_big["error"]["code"], -32602);
        assert_eq!(of_calls.load(AtomOrd::SeqCst), of_before_big);

        // getBlocks crossing firstAvailableBlock stitches archival prefix + local tail cleanly
        let r_stitch = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(11),
                method: "getBlocks".into(),
                params: json!([479_999_998u64, 480_000_002u64]),
            }),
            None,
        )
        .await;
        let v_stitch: Value = serde_json::from_slice(&r_stitch.body).unwrap();
        assert_eq!(
            v_stitch["result"],
            json!([479_999_998u64, 479_999_999u64, 480_000_000u64, 480_000_002u64])
        );

        cleanup_state(&state);
    }

    #[tokio::test]
    async fn get_signatures_for_address_enforces_until_normalizes_order_refills_dupes_and_preserves_errors() {
        let of_calls: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let fb_calls: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));

        let leaf_url = spawn_mock_rpc(|req| match req.method.as_str() {
            "getHealth" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": "ok"})),
            "getSlot" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": 481_000_000u64})),
            "getFirstAvailableBlock" => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": 480_000_000u64})),
            "getSignaturesForAddress" => {
                let addr = req.params[0].as_str().unwrap_or("");
                let limit = req.params[1].get("limit").and_then(|v| v.as_u64()).unwrap_or(1000);
                let before = req.params[1].get("before").and_then(|v| v.as_str());
                if limit == 0 {
                    return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32602, "message": "Invalid limit"}}));
                }
                if before == Some("unresolved_32020_sig") {
                    return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32020, "message": "Signature not found"}}));
                }
                if addr == "GapWallet" {
                    // Leaf has no recent txs (>= 480M)
                    return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": []}));
                }
                // Partial local page (2 recent sigs)
                (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [
                    {"signature": "sig_live_1", "slot": 481_000_002},
                    {"signature": "sig_live_2", "slot": 480_000_010}
                ]}))
            }
            _ => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null})),
        })
        .await;

        let indexer_url = spawn_mock_rpc(|req| {
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null}))
        })
        .await;

        let of_rec = of_calls.clone();
        let old_faithful_url = spawn_mock_rpc(move |req| {
            of_rec.lock().unwrap().push(req.params.clone());
            let addr = req.params[0].as_str().unwrap_or("");
            let before = req.params[1].get("before").and_then(|v| v.as_str());
            let until = req.params[1].get("until").and_then(|v| v.as_str());

            if addr == "UntilWallet" {
                // Simulate Old Faithful BUGS:
                // 1) Out-of-order cross-epoch Go-map iteration (slot 450M before 470M!)
                // 2) Inclusive `until` boundary returned in result!
                return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [
                    {"signature": "sig_until_stop", "slot": 450_000_000},
                    {"signature": "sig_old_mid", "slot": 470_000_000},
                    {"signature": "sig_old_older", "slot": 460_000_000}
                ]}));
            }
            if addr == "DupeRefillWallet" {
                // Strictly respects `limit`: echoes duplicate `sig_live_2` so page 1 yields only 2 unique out of 3 requested!
                if before == Some("sig_live_2") {
                    return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [
                        {"signature": "sig_live_2", "slot": 480_000_010},
                        {"signature": "sig_old_3", "slot": 470_000_000},
                        {"signature": "sig_old_4", "slot": 460_000_000}
                    ]}));
                } else if before == Some("sig_old_4") {
                    return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [
                        {"signature": "sig_old_5", "slot": 450_000_000}
                    ]}));
                }
            }
            if addr == "GapWallet" {
                // Old Faithful only sealed up to slot 475M (missing 476M..479.9M unsealed gap!)
                return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [
                    {"signature": "sig_of_70", "slot": 475_000_000},
                    {"signature": "sig_of_60", "slot": 474_000_000}
                ]}));
            }
            if before == Some("unresolved_32020_sig") {
                return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [
                    {"signature": "sig_ancient_1", "slot": 100_000}
                ]}));
            }
            let _ = until;
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": []}))
        })
        .await;

        let fb_rec = fb_calls.clone();
        let fallback_url = spawn_mock_rpc(move |req| {
            fb_rec.lock().unwrap().push(req.params.clone());
            let addr = req.params[0].as_str().unwrap_or("");
            if addr == "GapWallet" {
                // Tier 2 full archive HAS the unsealed gap slots 479M and 478M!
                return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": [
                    {"signature": "sig_gap_90", "slot": 479_000_000},
                    {"signature": "sig_gap_80", "slot": 478_000_000}
                ]}));
            }
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": []}))
        })
        .await;

        let state = make_test_state(
            leaf_url,
            indexer_url,
            Some(old_faithful_url),
            Some(fallback_url),
        );
        state.probe_leaves_once().await;

        // 1. Invalid `limit: 0` MUST preserve leaf's -32602 error (never clamp to 1!)
        let r_inv = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(1),
                method: "getSignaturesForAddress".into(),
                params: json!(["AnyWallet", {"limit": 0}]),
            }),
            None,
        )
        .await;
        let v_inv: Value = serde_json::from_slice(&r_inv.body).unwrap();
        assert_eq!(v_inv["error"]["code"], -32602);
        assert!(of_calls.lock().unwrap().is_empty());

        // 2. Old Faithful out-of-order cross-epoch + inclusive `until` -> sorted descending & `until` excluded & stops Tier 2!
        let r_until = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(2),
                method: "getSignaturesForAddress".into(),
                params: json!(["UntilWallet", {"limit": 10, "until": "sig_until_stop"}]),
            }),
            None,
        )
        .await;
        let v_until: Value = serde_json::from_slice(&r_until.body).unwrap();
        let until_sigs: Vec<&str> = v_until["result"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["signature"].as_str().unwrap())
            .collect();
        assert_eq!(
            until_sigs,
            vec!["sig_live_1", "sig_live_2", "sig_old_mid", "sig_old_older"]
        );
        assert!(
            fb_calls.lock().unwrap().is_empty(),
            "reaching `until` must stop pagination before calling tier 2"
        );

        // 3. Deduplication refills remaining capacity via follow-up page so limit=5 returns all 5 unique!
        let r_refill = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(3),
                method: "getSignaturesForAddress".into(),
                params: json!(["DupeRefillWallet", {"limit": 5}]),
            }),
            None,
        )
        .await;
        let v_refill: Value = serde_json::from_slice(&r_refill.body).unwrap();
        let refill_sigs: Vec<&str> = v_refill["result"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["signature"].as_str().unwrap())
            .collect();
        assert_eq!(
            refill_sigs,
            vec!["sig_live_1", "sig_live_2", "sig_old_3", "sig_old_4", "sig_old_5"]
        );

        // 4. Unsealed epoch gap between Old Faithful (<=475M) and leaf (>=480M): Tier 2 fills 479M/478M so nothing is skipped!
        let r_gap = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(4),
                method: "getSignaturesForAddress".into(),
                params: json!(["GapWallet", {"limit": 2}]),
            }),
            None,
        )
        .await;
        let v_gap: Value = serde_json::from_slice(&r_gap.body).unwrap();
        let gap_sigs: Vec<&str> = v_gap["result"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["signature"].as_str().unwrap())
            .collect();
        assert_eq!(gap_sigs, vec!["sig_gap_90", "sig_gap_80"]);

        // 5. Agave -32020 unresolved cursor overflows cleanly to archival!
        let r_32020 = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(5),
                method: "getSignaturesForAddress".into(),
                params: json!(["AnyWallet", {"before": "unresolved_32020_sig", "limit": 5}]),
            }),
            None,
        )
        .await;
        let v_32020: Value = serde_json::from_slice(&r_32020.body).unwrap();
        assert_eq!(v_32020["result"][0]["signature"], "sig_ancient_1");

        cleanup_state(&state);
    }

    #[tokio::test]
    async fn get_signature_statuses_skips_old_faithful_validates_params_cardinality_and_context() {
        let of_hits = Arc::new(AtomicUsize::new(0));
        let fb_calls: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));

        let leaf_url = spawn_mock_rpc(|req| match req.method.as_str() {
            "getSignatureStatuses" => {
                let first = req.params[0].as_array().and_then(|a| a.get(1));
                if first.map(|v| !v.is_string()).unwrap_or(false) {
                    return (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32602, "message": "Invalid signature param"}}));
                }
                (StatusCode::OK, json!({
                    "jsonrpc": "2.0",
                    "id": req.id,
                    "result": {
                        "context": { "slot": 481_333_000u64 },
                        "value": [
                            { "slot": 481_332_990u64, "confirmationStatus": "finalized", "err": null },
                            null,
                            { "slot": 481_332_995u64, "confirmationStatus": "confirmed", "err": null },
                            null
                        ]
                    }
                }))
            }
            _ => (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null})),
        })
        .await;

        let indexer_url = spawn_mock_rpc(|req| {
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null}))
        })
        .await;

        // Old Faithful MUST NOT even be called for getSignatureStatuses (no native handler upstream)!
        let of_cnt = of_hits.clone();
        let old_faithful_url = spawn_mock_rpc(move |req| {
            of_cnt.fetch_add(1, AtomOrd::SeqCst);
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32601, "message": "Method not found"}}))
        })
        .await;

        let fb_rec = fb_calls.clone();
        let fallback_url = spawn_mock_rpc(move |req| {
            fb_rec.lock().unwrap().push(req.params.clone());
            let first = req.params[0][0].as_str().unwrap_or("");
            if first == "bad_len_sig" {
                // Mismatched cardinality (1 instead of 2) MUST be rejected!
                return (StatusCode::OK, json!({
                    "jsonrpc": "2.0",
                    "id": req.id,
                    "result": { "context": { "slot": 481_000_000u64 }, "value": [null] }
                }));
            }
            (StatusCode::OK, json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": {
                    "context": { "slot": 481_000_000u64 },
                    "value": [
                        { "slot": 250_000_000u64, "confirmationStatus": "finalized", "err": null },
                        null
                    ]
                }
            }))
        })
        .await;

        let state = make_test_state(
            leaf_url,
            indexer_url,
            Some(old_faithful_url),
            Some(fallback_url),
        );

        // 1. Non-string param `["sig0", 123, "sig2"]` preserves leaf's -32602 (never drops `123`!)
        let r_bad = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(1),
                method: "getSignatureStatuses".into(),
                params: json!([["sig0", 123, "sig2"], {"searchTransactionHistory": true}]),
            }),
            None,
        )
        .await;
        let v_bad: Value = serde_json::from_slice(&r_bad.body).unwrap();
        assert_eq!(v_bad["error"]["code"], -32602);
        assert!(fb_calls.lock().unwrap().is_empty());

        // 2. searchTransactionHistory: false -> NO overflow!
        let r_no_hist = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(2),
                method: "getSignatureStatuses".into(),
                params: json!([["sig0", "sig1", "sig2", "sig3"], {"searchTransactionHistory": false}]),
            }),
            None,
        )
        .await;
        assert_eq!(r_no_hist.plane_label, "plane1-leaf");
        assert!(fb_calls.lock().unwrap().is_empty());

        // 3. searchTransactionHistory: true -> skips Old Faithful (0 hits!), queries Tier 2 ONLY for ["sig1", "sig3"]
        let r_hist = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(3),
                method: "getSignatureStatuses".into(),
                params: json!([["sig0", "sig1", "sig2", "sig3"], {"searchTransactionHistory": true}]),
            }),
            None,
        )
        .await;
        assert_eq!(r_hist.plane_label, "plane3-archival-overflow");
        assert_eq!(of_hits.load(AtomOrd::SeqCst), 0, "Old Faithful must be skipped for getSignatureStatuses");
        let v_hist: Value = serde_json::from_slice(&r_hist.body).unwrap();
        assert_eq!(v_hist["result"]["context"]["slot"], 481_333_000u64);
        assert_eq!(v_hist["result"]["value"][0]["slot"], 481_332_990u64);
        assert_eq!(v_hist["result"]["value"][1]["slot"], 250_000_000u64);
        assert_eq!(v_hist["result"]["value"][2]["slot"], 481_332_995u64);
        assert!(v_hist["result"]["value"][3].is_null());

        // 4. Mismatched archival response length is rejected cleanly (never shifts indices!)
        let r_mismatch = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(4),
                method: "getSignatureStatuses".into(),
                params: json!([["sig0", "bad_len_sig", "sig2", "sig3"], {"searchTransactionHistory": true}]),
            }),
            None,
        )
        .await;
        assert_eq!(r_mismatch.plane_label, "plane1-leaf");

        cleanup_state(&state);
    }

    #[tokio::test]
    async fn secret_redaction_strips_query_path_and_userinfo_credentials_even_on_errors() {
        assert_eq!(
            redact_rpc_url("https://user:SUPERSECRET@mainnet.helius-rpc.com:8443/v2/PATH_KEY?api-key=QUERY_KEY#frag"),
            "https://mainnet.helius-rpc.com:8443"
        );
        assert_eq!(
            redact_rpc_url("http://10.42.0.20:8888/secret-token-path"),
            "http://10.42.0.20:8888"
        );

        // Verify unreachable upstream error NEVER leaks API keys from query, path, or userinfo!
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.leaf_urls = vec!["http://user:PASS_SECRET@127.0.0.1:1/v2/PATH_SECRET?api-key=QUERY_SECRET".into()];
        cfg.state_path = format!(
            "/tmp/holo-gw-redact-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);

        let r = dispatch_rpc_payload(
            &state,
            &JsonRpcPayload::Single(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(1),
                method: "getSlot".into(),
                params: json!([]),
            }),
            None,
        )
        .await;
        let text = String::from_utf8_lossy(&r.body);
        assert!(!text.contains("PASS_SECRET"));
        assert!(!text.contains("PATH_SECRET"));
        assert!(!text.contains("QUERY_SECRET"));
        cleanup_state(&state);
    }

    fn history_request(address: &str) -> JsonRpcPayload {
        JsonRpcPayload::Single(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(7),
            method: "getSignaturesForAddress".into(),
            params: json!([address, {"limit": 5}]),
        })
    }

    async fn spawn_pruned_leaf() -> String {
        spawn_mock_rpc(|req| {
            let result = match req.method.as_str() {
                "getHealth" => json!("ok"),
                "getSlot" => json!(481_000_000u64),
                "getFirstAvailableBlock" => json!(480_000_000u64),
                _ => json!([]),
            };
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": result}))
        })
        .await
    }

    #[tokio::test]
    async fn a_provider_without_credits_is_skipped_and_the_next_one_answers() {
        let broke_calls = Arc::new(AtomicUsize::new(0));
        let good_calls = Arc::new(AtomicUsize::new(0));
        let (broke, good) = (broke_calls.clone(), good_calls.clone());
        let broke_url = spawn_mock_rpc(move |req| {
            broke.fetch_add(1, AtomOrd::SeqCst);
            (
                StatusCode::TOO_MANY_REQUESTS,
                json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32429, "message": "max usage reached"}}),
            )
        })
        .await;
        let good_url = spawn_mock_rpc(move |req| {
            good.fetch_add(1, AtomOrd::SeqCst);
            (
                StatusCode::OK,
                json!({"jsonrpc": "2.0", "id": req.id, "result": [{"signature": "old_sig", "slot": 100u64}]}),
            )
        })
        .await;
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.leaf_urls = vec![spawn_pruned_leaf().await];
        cfg.indexer_url = broke_url.clone();
        cfg.archive_url = None;
        cfg.old_faithful_rpc_url = None;
        cfg.archival_fallback_rpc_url = vec![broke_url, good_url];
        cfg.state_path = format!("/tmp/holo-gw-credits-{}.json", uuid::Uuid::new_v4().simple());
        let state = AppState::new(cfg);
        state.probe_leaves_once().await;

        for address in ["WalletA", "WalletB"] {
            let res = dispatch_rpc_payload(&state, &history_request(address), None).await;
            let v: Value = serde_json::from_slice(&res.body).unwrap();
            assert_eq!(v["result"][0]["signature"], "old_sig");
            assert_eq!(v["id"], 7);
            assert_eq!(res.history, Some(HISTORY_COMPLETE));
        }
        assert_eq!(broke_calls.load(AtomOrd::SeqCst), 1, "cools down after the first refusal");
        assert_eq!(good_calls.load(AtomOrd::SeqCst), 2);

        dispatch_rpc_payload(&state, &history_request("WalletA"), None).await;
        assert_eq!(good_calls.load(AtomOrd::SeqCst), 2, "a repeat poll is served from the cache");
        cleanup_state(&state);
    }

    #[tokio::test]
    async fn empty_history_is_an_error_when_no_archive_can_confirm_it() {
        let down_url = spawn_mock_rpc(|req| {
            (StatusCode::BAD_GATEWAY, json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": -32603, "message": "down"}}))
        })
        .await;
        let state = make_test_state(spawn_pruned_leaf().await, down_url.clone(), None, Some(down_url));
        state.probe_leaves_once().await;
        let res = dispatch_rpc_payload(&state, &history_request("UnusedOrPruned"), None).await;
        let v: Value = serde_json::from_slice(&res.body).unwrap();
        assert_eq!(v["error"]["code"], -32019);
        assert!(v.get("result").is_none());
        assert_eq!(res.history, Some(HISTORY_PARTIAL));
        cleanup_state(&state);
    }

    #[tokio::test]
    async fn a_peer_gateway_that_completed_the_answer_is_not_asked_to_prove_it() {
        let archive_calls = Arc::new(AtomicUsize::new(0));
        let counter = archive_calls.clone();
        let archive_url = spawn_mock_rpc(move |req| {
            counter.fetch_add(1, AtomOrd::SeqCst);
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": []}))
        })
        .await;
        let app = Router::new().route(
            "/",
            post(|Json(req): Json<JsonRpcRequest>| async move {
                let body = json!({"jsonrpc": "2.0", "id": req.id, "result": [{"signature": "peer_sig", "slot": 9u64}]});
                ([("x-holosol-history", HISTORY_COMPLETE)], Json(body))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let peer_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let state = make_test_state(peer_url, archive_url.clone(), None, Some(archive_url));
        let res = dispatch_rpc_payload(&state, &history_request("PeerWallet"), None).await;
        let v: Value = serde_json::from_slice(&res.body).unwrap();
        assert_eq!(v["result"][0]["signature"], "peer_sig");
        assert_eq!(res.history, Some(HISTORY_COMPLETE));
        assert_eq!(archive_calls.load(AtomOrd::SeqCst), 0);
        cleanup_state(&state);
    }

    /// Refuses `refusals` calls with a one second `Retry-After`, then answers with `result`.
    async fn spawn_rate_limited_archive(refusals: usize, result: Value) -> String {
        use axum::response::IntoResponse;
        let calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/",
            post(move |Json(req): Json<JsonRpcRequest>| {
                let (calls, result) = (calls.clone(), result.clone());
                async move {
                    if calls.fetch_add(1, AtomOrd::SeqCst) < refusals {
                        let body = json!({"jsonrpc": "2.0", "id": req.id, "error": {"code": 429, "message": "Too many requests"}});
                        return (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "1")], Json(body)).into_response();
                    }
                    Json(json!({"jsonrpc": "2.0", "id": req.id, "result": result})).into_response()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        url
    }

    fn transaction_request() -> JsonRpcPayload {
        JsonRpcPayload::Single(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "getTransaction".into(),
            params: json!(["some_sig", {"encoding": "json"}]),
        })
    }

    #[tokio::test]
    async fn an_old_transaction_queues_through_a_rate_limit() {
        let leaf = spawn_mock_rpc(|req| (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": null}))).await;
        let archive = spawn_rate_limited_archive(1, json!({"slot": 5})).await;
        let state = make_test_state(leaf, archive.clone(), None, Some(archive));
        let res = dispatch_rpc_payload(&state, &transaction_request(), None).await;
        let v: Value = serde_json::from_slice(&res.body).unwrap();
        assert_eq!(v["result"]["slot"], 5);
        assert_eq!(res.history, Some(HISTORY_COMPLETE));
        assert!(res.non_billable_us >= 900_000, "queueing is not billed");
        cleanup_state(&state);
    }

    #[tokio::test]
    async fn a_new_transaction_is_returned_as_soon_as_the_leaf_has_it() {
        let polls = Arc::new(AtomicUsize::new(0));
        let leaf = spawn_mock_rpc(move |req| {
            let landed = polls.fetch_add(1, AtomOrd::SeqCst) > 0;
            let result = if landed { json!({"slot": 9}) } else { Value::Null };
            (StatusCode::OK, json!({"jsonrpc": "2.0", "id": req.id, "result": result}))
        })
        .await;
        let archive = spawn_rate_limited_archive(usize::MAX, Value::Null).await;
        let state = make_test_state(leaf, archive.clone(), None, Some(archive));
        let started = Instant::now();
        let res = dispatch_rpc_payload(&state, &transaction_request(), None).await;
        let v: Value = serde_json::from_slice(&res.body).unwrap();
        assert_eq!(v["result"]["slot"], 9);
        assert_eq!(res.plane_label, "plane1-leaf");
        assert!(started.elapsed() < Duration::from_secs(3));
        cleanup_state(&state);
    }
}
