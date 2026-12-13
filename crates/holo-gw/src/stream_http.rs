//! Browser / Edge / Agent HTTP Continuous Streaming (`POST /x402/stream`),
//! Public Stream Telemetry (`GET /stream/info`), and Internal Peer Stream Relay
//! (`POST /internal/stream/push`, `GET /internal/stream/replay`).

use crate::{
    facilitator::{
        build_rpc_payment_required, outcome_to_payment_response, resolve_siwx_header,
        verify_and_settle,
    },
    http_rpc::{RpcQuery, extract_api_key},
    state::AppState,
    stream_hub::{
        AccountFilterSpec, AccountSubFilter, CompiledSubscriptionFilter, DataSliceSpec,
        MemcmpRule, SlotFilterSpec, StreamCommitment, StreamEvent, StreamEventPayload,
        TransactionFilterSpec,
    },
};
use axum::{
    Json,
    body::Body,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use holo_common::{
    rpc::{ZERO_SDK_CLAIM_URL, format_zero_sdk_unlock_message},
    x402::{
        HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE,
        HEADER_SIGN_IN_WITH_X, PaymentPayload, decode_header_json, encode_header_json,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    convert::Infallible,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tokio::sync::{broadcast, mpsc};
use tokio_stream::wrappers::ReceiverStream;

pub const HTTP_STREAM_OPEN_CREDITS: u64 = 10;

#[derive(Debug, Default, Deserialize)]
pub struct StreamHttpQuery {
    #[serde(rename = "api-key")]
    pub api_key: Option<String>,
    pub key: Option<String>,
    pub format: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpStreamRequest {
    #[serde(alias = "from_slot")]
    pub from_slot: Option<u64>,
    pub commitment: Option<String>,
    pub accounts: Option<Value>,
    pub transactions: Option<Value>,
    pub slots: Option<Value>,
    pub entries: Option<Value>,
    #[serde(alias = "blocks_meta")]
    pub blocks_meta: Option<Value>,
    #[serde(alias = "data_slice")]
    pub data_slice: Option<Value>,
    #[serde(alias = "accounts_data_slice")]
    pub accounts_data_slice: Option<Value>,
}

/// `GET /stream/info` — public real-time telemetry for Holosol continuous streaming.
pub async fn handle_stream_info(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(state.stream_hub.build_stream_info_json(&state))
}

fn check_internal_auth(state: &AppState, headers: &HeaderMap) -> bool {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|a| a.strip_prefix("Bearer ").or_else(|| a.strip_prefix("bearer ")))
        .map(|tok| tok.trim() == state.cfg.admin_secret)
        .unwrap_or(false)
}

/// `POST /internal/stream/push` — peer regional stream relay authenticated via `HOLO_ADMIN_SECRET`.
pub async fn handle_internal_stream_push(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(events): Json<Vec<StreamEvent>>,
) -> Response {
    if !check_internal_auth(&state, &headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }
    let (accepted, deduped) = state.stream_hub.ingest_peer_batch(events);
    (
        StatusCode::OK,
        Json(json!({ "accepted": accepted, "deduped": deduped })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct InternalStreamReplayQuery {
    pub from_slot: u64,
    pub to_slot: u64,
    pub include_accounts: Option<bool>,
    pub include_transactions: Option<bool>,
    pub owner: Option<String>,
    pub pubkey: Option<String>,
}

/// `GET /internal/stream/replay` — peer Tier-2 replay endpoint serving RAM ring + local indexer/E8.
pub async fn handle_internal_stream_replay(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<InternalStreamReplayQuery>,
) -> Response {
    if !check_internal_auth(&state, &headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }

    let mut filter = CompiledSubscriptionFilter {
        commitment: StreamCommitment::Processed,
        ..Default::default()
    };
    filter.slots.insert("slots".into(), SlotFilterSpec::default());
    filter.blocks_meta.insert("blocksMeta".into());
    filter.entries.insert("entries".into());

    if q.include_accounts.unwrap_or(true) {
        let mut af = AccountFilterSpec::default();
        if let Some(ref o) = q.owner {
            for s in o.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                af.owners.insert(s.to_string());
            }
        }
        if let Some(ref p) = q.pubkey {
            for s in p.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                af.accounts.insert(s.to_string());
            }
        }
        filter.accounts.insert("accounts".into(), af);
    }
    if q.include_transactions.unwrap_or(true) {
        filter
            .transactions
            .insert("transactions".into(), TransactionFilterSpec::default());
    }

    let mut events = state.stream_hub.ram_range_events(q.from_slot, q.to_slot);
    let ram_min = events.first().map(|e| e.slot);
    if ram_min.map(|m| q.from_slot < m).unwrap_or(true) {
        let backfill_to = ram_min
            .map(|m| m.saturating_sub(1))
            .unwrap_or(q.to_slot);
        let mut tier2 = state
            .stream_hub
            .fetch_tier2_backfill(&state, q.from_slot, backfill_to, &filter)
            .await;
        tier2.extend(events);
        events = tier2;
    }
    events.sort_by_key(|e| (e.slot, e.seq));
    (StatusCode::OK, Json(events)).into_response()
}

/// `POST /x402/stream` — Filtered continuous NDJSON or SSE stream with `fromSlot` cursor replay.
pub async fn handle_x402_stream(
    State(state): State<Arc<AppState>>,
    Query(q): Query<StreamHttpQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req: HttpStreamRequest = if body.is_empty() {
        HttpStreamRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(r) => r,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": format!("invalid stream filter JSON: {e}") })),
                )
                    .into_response();
            }
        }
    };

    // Auth resolution: x-token, x-api-key, Authorization Bearer, ?api-key=, SIGN-IN-WITH-X, PAYMENT-SIGNATURE
    let rpc_q = RpcQuery {
        api_key: q.api_key,
        key: q.key,
        app: None,
    };
    let mut active_key = headers
        .get("x-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| extract_api_key(&headers, &rpc_q));

    if active_key.is_none()
        && let Some(siwx) = headers
            .get(HEADER_SIGN_IN_WITH_X)
            .and_then(|v| v.to_str().ok())
        && let Ok(resolved) = resolve_siwx_header(&state, siwx)
    {
        active_key = Some(resolved);
    }

    let mut payment_resp_hdr: Option<String> = None;
    let mut paid_open = false;

    if let Some(sig) = headers
        .get(HEADER_PAYMENT_SIGNATURE)
        .and_then(|v| v.to_str().ok())
    {
        match decode_header_json::<PaymentPayload>(sig) {
            Ok(pay) => match verify_and_settle(&state, &pay, HTTP_STREAM_OPEN_CREDITS, None).await {
                Ok(outcome) => {
                    active_key = Some(outcome.api_key.clone());
                    paid_open = true;
                    payment_resp_hdr =
                        encode_header_json(&outcome_to_payment_response(&outcome)).ok();
                }
                Err(e) => return stream_402(&state, Some(e)),
            },
            Err(e) => return stream_402(&state, Some(format!("invalid PAYMENT-SIGNATURE: {e}"))),
        }
    }

    let Some(api_key) = active_key else {
        return stream_402(
            &state,
            Some("Provide x-token, Authorization Bearer, ?api-key=, or PAYMENT-SIGNATURE".into()),
        );
    };

    if !paid_open {
        match state.try_debit(&api_key, HTTP_STREAM_OPEN_CREDITS) {
            Ok(_) => {}
            Err(rem) => {
                return stream_402(
                    &state,
                    Some(format!(
                        "insufficient credits ({rem} < {HTTP_STREAM_OPEN_CREDITS} stream open floor)"
                    )),
                );
            }
        }
    }

    let use_sse = q
        .format
        .as_deref()
        .map(|f| f.eq_ignore_ascii_case("sse"))
        .unwrap_or(false)
        || headers
            .get("accept")
            .and_then(|v| v.to_str().ok())
            .map(|a| a.to_ascii_lowercase().contains("text/event-stream"))
            .unwrap_or(false);

    let filter = compile_http_filter(&req);
    let from_slot = req.from_slot;

    // Atomic subscribe + ring snapshot
    let snapshot = state.stream_hub.open_subscription_snapshot(from_slot);
    let (tx, rx) = mpsc::channel::<Result<Bytes, Infallible>>(256);

    let state_task = state.clone();
    tokio::spawn(async move {
        let _guard = state_task.stream_hub.track_sse_stream();
        let mut live_rx = snapshot.live_rx;
        let mut last_emitted_seq = snapshot.watermark_seq;
        let mut frame_counter: u64 = 0;
        let mut byte_accumulator: usize = 0;

        let format_chunk = |event_type: &str, payload: &Value| -> Bytes {
            let line = serde_json::to_string(payload).unwrap_or_else(|_| "{}".into());
            if use_sse {
                Bytes::from(format!("event: {event_type}\ndata: {line}\n\n"))
            } else {
                Bytes::from(format!("{line}\n"))
            }
        };

        let mut send_metered = |event_type: &str, payload: &Value| -> Result<Bytes, Value> {
            let chunk = format_chunk(event_type, payload);
            frame_counter += 1;
            byte_accumulator += chunk.len();
            let mut due = 0u64;
            if frame_counter.is_multiple_of(100) {
                due += 1;
            }
            if byte_accumulator >= 65_536 {
                due += (byte_accumulator / 65_536) as u64;
                byte_accumulator %= 65_536;
            }
            if due > 0
                && let Err(rem) = state_task.try_debit(&api_key, due)
            {
                return Err(json!({
                    "type": "error",
                    "code": 402,
                    "message": format!("Payment Required: credits exhausted ({rem} < {due})")
                }));
            }
            Ok(chunk)
        };

        // Phase 1: Historical `fromSlot` Replay
        if let Some(start_slot) = from_slot {
            let mut replayed_keys: HashSet<(u64, u8, String)> = HashSet::new();
            let mut replayed_count: u64 = 0;
            let mut used_tier2 = false;

            let need_tier2 = match snapshot.ram_first_slot {
                Some(min_ram) => start_slot < min_ram,
                None => true,
            };

            if need_tier2 {
                let tier2_to = snapshot
                    .ram_first_slot
                    .map(|m| m.saturating_sub(1))
                    .unwrap_or(snapshot.ram_head_slot);
                if tier2_to >= start_slot {
                    let tier2_events = state_task
                        .stream_hub
                        .fetch_tier2_backfill(&state_task, start_slot, tier2_to, &filter)
                        .await;
                    if !tier2_events.is_empty() {
                        used_tier2 = true;
                    }
                    for ev in tier2_events {
                        let matched = filter.matching_filters(&ev);
                        if matched.is_empty() {
                            continue;
                        }
                        if !replayed_keys.insert(ev.payload.dedupe_key()) {
                            continue;
                        }
                        let (ev_type, frame) = event_to_json_frame(&ev, &filter, true);
                        match send_metered(ev_type, &frame) {
                            Ok(chunk) => {
                                replayed_count += 1;
                                if tx.send(Ok(chunk)).await.is_err() {
                                    state_task.stream_hub.record_replayed(replayed_count);
                                    return;
                                }
                            }
                            Err(err_frame) => {
                                let _ = tx.send(Ok(format_chunk("error", &err_frame))).await;
                                state_task.stream_hub.record_replayed(replayed_count);
                                return;
                            }
                        }
                    }
                }
            }

            for ev in snapshot.ram_events {
                let matched = filter.matching_filters(&ev);
                if matched.is_empty() {
                    continue;
                }
                if !replayed_keys.insert(ev.payload.dedupe_key()) {
                    continue;
                }
                let (ev_type, frame) = event_to_json_frame(&ev, &filter, true);
                match send_metered(ev_type, &frame) {
                    Ok(chunk) => {
                        replayed_count += 1;
                        if tx.send(Ok(chunk)).await.is_err() {
                            state_task.stream_hub.record_replayed(replayed_count);
                            return;
                        }
                    }
                    Err(err_frame) => {
                        let _ = tx.send(Ok(format_chunk("error", &err_frame))).await;
                        state_task.stream_hub.record_replayed(replayed_count);
                        return;
                    }
                }
            }

            state_task.stream_hub.record_replayed(replayed_count);
            let done_frame = json!({
                "type": "replayComplete",
                "fromSlot": start_slot,
                "toSlot": snapshot.ram_head_slot,
                "replayedEvents": replayed_count,
                "source": if used_tier2 { "e8_archive_plus_ram" } else { "ram_ring" }
            });
            if tx.send(Ok(format_chunk("replayComplete", &done_frame))).await.is_err() {
                return;
            }
        }

        // Phase 2: Continuous Live Broadcast Loop
        let mut keepalive = tokio::time::interval(Duration::from_secs(15));
        keepalive.tick().await;
        let mut ping_id: i32 = 0;

        loop {
            tokio::select! {
                live_res = live_rx.recv() => {
                    match live_res {
                        Ok(ev) => {
                            if ev.seq <= last_emitted_seq {
                                continue;
                            }
                            last_emitted_seq = ev.seq;
                            let matched = filter.matching_filters(&ev);
                            if matched.is_empty() {
                                continue;
                            }
                            let (ev_type, frame) = event_to_json_frame(&ev, &filter, false);
                            match send_metered(ev_type, &frame) {
                                Ok(chunk) => {
                                    if tx.send(Ok(chunk)).await.is_err() {
                                        break;
                                    }
                                }
                                Err(err_frame) => {
                                    let _ = tx.send(Ok(format_chunk("error", &err_frame))).await;
                                    break;
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let missed = state_task.stream_hub.catchup_after_seq(last_emitted_seq);
                            for ev in missed {
                                if ev.seq <= last_emitted_seq {
                                    continue;
                                }
                                last_emitted_seq = ev.seq;
                                let matched = filter.matching_filters(&ev);
                                if matched.is_empty() {
                                    continue;
                                }
                                let (ev_type, frame) = event_to_json_frame(&ev, &filter, false);
                                match send_metered(ev_type, &frame) {
                                    Ok(chunk) => {
                                        if tx.send(Ok(chunk)).await.is_err() {
                                            return;
                                        }
                                    }
                                    Err(err_frame) => {
                                        let _ = tx.send(Ok(format_chunk("error", &err_frame))).await;
                                        return;
                                    }
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = keepalive.tick() => {
                    if tx.is_closed() {
                        break;
                    }
                    ping_id = ping_id.wrapping_add(1);
                    let head = state_task.stream_hub.head_slot.load(Ordering::Relaxed);
                    let ping = json!({
                        "type": "ping",
                        "id": ping_id,
                        "headSlot": head,
                    });
                    if tx.send(Ok(format_chunk("ping", &ping))).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let body = Body::from_stream(ReceiverStream::new(rx));
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    let hdrs = resp.headers_mut();
    hdrs.insert(
        "content-type",
        HeaderValue::from_static(if use_sse {
            "text/event-stream; charset=utf-8"
        } else {
            "application/x-ndjson; charset=utf-8"
        }),
    );
    hdrs.insert("cache-control", HeaderValue::from_static("no-cache"));
    hdrs.insert("x-accel-buffering", HeaderValue::from_static("no"));
    if let Some(pr_hdr) = payment_resp_hdr
        && let Ok(hv) = HeaderValue::from_str(&pr_hdr)
    {
        hdrs.insert(HEADER_PAYMENT_RESPONSE, hv);
    }
    resp
}

fn stream_402(state: &AppState, err: Option<String>) -> Response {
    state
        .metrics
        .total_402_challenges
        .fetch_add(1, Ordering::Relaxed);
    let unlock_msg = format_zero_sdk_unlock_message(
        err.as_deref(),
        "solana",
        &state.cfg.pay_to_sol,
        &state.cfg.pay_to_evm,
    );
    let pr = build_rpc_payment_required(
        state,
        "/x402/stream",
        "Holosol continuous filtered Solana stream (NDJSON/SSE + fromSlot replay)".into(),
        HTTP_STREAM_OPEN_CREDITS,
        Some(unlock_msg.clone()),
    );
    let mut resp = (
        StatusCode::PAYMENT_REQUIRED,
        Json(json!({
            "error": pr.error,
            "message": unlock_msg,
            "zeroSdkClaim": ZERO_SDK_CLAIM_URL,
            "paymentRequired": pr,
            "wares": crate::wares::wares_for_context(state, "stream"),
        })),
    )
        .into_response();
    resp.headers_mut().insert(
        "x-holosol-claim",
        HeaderValue::from_static(ZERO_SDK_CLAIM_URL),
    );
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(hv) = HeaderValue::from_str(&enc)
    {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, hv);
    }
    resp
}

fn str_or_vec(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|x| x.as_str().map(str::trim))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_data_slices(v: &Value, out: &mut Vec<DataSliceSpec>) {
    match v {
        Value::Object(map) => {
            if let (Some(off), Some(len)) = (
                map.get("offset").and_then(|x| x.as_u64()),
                map.get("length").and_then(|x| x.as_u64()),
            ) {
                out.push(DataSliceSpec {
                    offset: off as usize,
                    length: len as usize,
                });
            }
        }
        Value::Array(arr) => {
            for item in arr {
                parse_data_slices(item, out);
            }
        }
        _ => {}
    }
}

fn parse_memcmp_value(mc: &Value) -> Option<AccountSubFilter> {
    let offset = mc.get("offset").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
    let needle = if let Some(b64) = mc.get("base64").and_then(|x| x.as_str()) {
        STANDARD.decode(b64).ok()?
    } else if let Some(b58) = mc.get("base58").and_then(|x| x.as_str()) {
        bs58::decode(b58).into_vec().ok()?
    } else if let Some(bytes_str) = mc.get("bytes").and_then(|x| x.as_str()) {
        let enc = mc
            .get("encoding")
            .and_then(|x| x.as_str())
            .unwrap_or("base58");
        if enc.eq_ignore_ascii_case("base64") {
            STANDARD.decode(bytes_str).ok()?
        } else if enc.eq_ignore_ascii_case("hex") {
            hex::decode(bytes_str.trim_start_matches("0x")).ok()?
        } else {
            bs58::decode(bytes_str).into_vec().ok()?
        }
    } else if let Some(arr) = mc.get("bytes").and_then(|x| x.as_array()) {
        arr.iter()
            .filter_map(|x| x.as_u64().map(|b| b as u8))
            .collect()
    } else {
        return None;
    };
    Some(AccountSubFilter::Memcmp(MemcmpRule::Bytes { offset, needle }))
}

fn parse_single_account_filter(
    obj: &serde_json::Map<String, Value>,
    slices: &mut Vec<DataSliceSpec>,
) -> AccountFilterSpec {
    let mut spec = AccountFilterSpec::default();
    for k in ["pubkey", "pubkeys", "account", "accounts"] {
        for s in str_or_vec(obj.get(k)) {
            spec.accounts.insert(s);
        }
    }
    for k in ["owner", "owners"] {
        for s in str_or_vec(obj.get(k)) {
            spec.owners.insert(s);
        }
    }
    if let Some(ds) = obj
        .get("datasize")
        .or_else(|| obj.get("dataSize"))
        .and_then(|x| x.as_u64())
    {
        spec.filters.push(AccountSubFilter::Datasize(ds));
    }
    if let Some(mc) = obj.get("memcmp") {
        match mc {
            Value::Array(arr) => {
                for item in arr {
                    if let Some(rule) = parse_memcmp_value(item) {
                        spec.filters.push(rule);
                    }
                }
            }
            _ => {
                if let Some(rule) = parse_memcmp_value(mc) {
                    spec.filters.push(rule);
                }
            }
        }
    }
    if let Some(filters_arr) = obj.get("filters").and_then(|x| x.as_array()) {
        for f in filters_arr {
            if let Some(ds) = f
                .get("datasize")
                .or_else(|| f.get("dataSize"))
                .and_then(|x| x.as_u64())
            {
                spec.filters.push(AccountSubFilter::Datasize(ds));
            }
            if let Some(mc) = f.get("memcmp")
                && let Some(rule) = parse_memcmp_value(mc)
            {
                spec.filters.push(rule);
            }
        }
    }
    if let Some(ds_val) = obj
        .get("dataSlice")
        .or_else(|| obj.get("data_slice"))
        .or_else(|| obj.get("accountsDataSlice"))
    {
        parse_data_slices(ds_val, slices);
    }
    spec
}

fn parse_single_tx_filter(obj: &serde_json::Map<String, Value>) -> TransactionFilterSpec {
    let mut spec = TransactionFilterSpec {
        vote: obj.get("vote").and_then(|x| x.as_bool()),
        failed: obj.get("failed").and_then(|x| x.as_bool()),
        signature: obj
            .get("signature")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        ..Default::default()
    };
    for k in ["accountInclude", "account_include"] {
        for s in str_or_vec(obj.get(k)) {
            spec.account_include.insert(s);
        }
    }
    for k in ["accountExclude", "account_exclude"] {
        for s in str_or_vec(obj.get(k)) {
            spec.account_exclude.insert(s);
        }
    }
    for k in ["accountRequired", "account_required"] {
        for s in str_or_vec(obj.get(k)) {
            spec.account_required.push(s);
        }
    }
    spec
}

pub fn compile_http_filter(req: &HttpStreamRequest) -> CompiledSubscriptionFilter {
    let commitment = req
        .commitment
        .as_deref()
        .map(StreamCommitment::from_str_loose)
        .unwrap_or(StreamCommitment::Confirmed);

    let mut out = CompiledSubscriptionFilter {
        commitment,
        ..Default::default()
    };

    if let Some(ref ds) = req.data_slice {
        parse_data_slices(ds, &mut out.accounts_data_slice);
    }
    if let Some(ref ds) = req.accounts_data_slice {
        parse_data_slices(ds, &mut out.accounts_data_slice);
    }

    // Accounts (supports boolean, single filter object, or Yellowstone named filter map)
    if let Some(ref accts) = req.accounts {
        match accts {
            Value::Bool(true) => {
                out.accounts
                    .insert("accounts".into(), AccountFilterSpec::default());
            }
            Value::Object(map) => {
                let is_direct = map.contains_key("pubkey")
                    || map.contains_key("pubkeys")
                    || map.contains_key("account")
                    || map.contains_key("owner")
                    || map.contains_key("owners")
                    || map.contains_key("memcmp")
                    || map.contains_key("datasize")
                    || map.contains_key("dataSize")
                    || map.contains_key("dataSlice")
                    || map.contains_key("filters")
                    || map.is_empty();
                if is_direct {
                    let spec = parse_single_account_filter(map, &mut out.accounts_data_slice);
                    out.accounts.insert("accounts".into(), spec);
                } else {
                    for (name, val) in map {
                        if let Some(sub) = val.as_object() {
                            let spec =
                                parse_single_account_filter(sub, &mut out.accounts_data_slice);
                            out.accounts.insert(name.clone(), spec);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Transactions (supports boolean, single filter object, or Yellowstone named filter map)
    if let Some(ref txs) = req.transactions {
        match txs {
            Value::Bool(true) => {
                out.transactions
                    .insert("transactions".into(), TransactionFilterSpec::default());
            }
            Value::Object(map) => {
                let is_direct = map.contains_key("vote")
                    || map.contains_key("failed")
                    || map.contains_key("signature")
                    || map.contains_key("accountInclude")
                    || map.contains_key("account_include")
                    || map.contains_key("accountExclude")
                    || map.contains_key("account_exclude")
                    || map.contains_key("accountRequired")
                    || map.contains_key("account_required")
                    || map.is_empty();
                if is_direct {
                    out.transactions
                        .insert("transactions".into(), parse_single_tx_filter(map));
                } else {
                    for (name, val) in map {
                        if let Some(sub) = val.as_object() {
                            out.transactions
                                .insert(name.clone(), parse_single_tx_filter(sub));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Slots
    if let Some(ref slots) = req.slots {
        match slots {
            Value::Bool(true) => {
                out.slots.insert("slots".into(), SlotFilterSpec::default());
            }
            Value::Object(map) => {
                let fbc = map
                    .get("filterByCommitment")
                    .or_else(|| map.get("filter_by_commitment"))
                    .and_then(|x| x.as_bool())
                    .unwrap_or(false);
                let inter = map
                    .get("interslotUpdates")
                    .or_else(|| map.get("interslot_updates"))
                    .and_then(|x| x.as_bool())
                    .unwrap_or(false);
                out.slots.insert(
                    "slots".into(),
                    SlotFilterSpec {
                        filter_by_commitment: fbc,
                        interslot_updates: inter,
                    },
                );
            }
            _ => {}
        }
    }

    if matches!(req.entries, Some(Value::Bool(true)) | Some(Value::Object(_))) {
        out.entries.insert("entries".into());
    }
    if matches!(
        req.blocks_meta,
        Some(Value::Bool(true)) | Some(Value::Object(_))
    ) {
        out.blocks_meta.insert("blocksMeta".into());
    }

    // Default to slots if caller omitted all filter blocks (e.g. `{ "fromSlot": ... }`)
    if out.is_empty() {
        out.slots.insert("slots".into(), SlotFilterSpec::default());
    }

    out
}

fn event_to_json_frame(
    ev: &StreamEvent,
    filter: &CompiledSubscriptionFilter,
    replayed: bool,
) -> (&'static str, Value) {
    match &ev.payload {
        StreamEventPayload::Slot {
            slot,
            parent,
            status,
            commitment,
            dead_error,
        } => (
            "slot",
            json!({
                "type": "slot",
                "slot": slot,
                "parent": parent,
                "status": status,
                "commitment": commitment.as_str(),
                "deadError": dead_error,
                "replayed": replayed,
                "sourceNode": ev.source_node,
                "timestampMs": ev.timestamp_ms,
            }),
        ),
        StreamEventPayload::Account {
            slot,
            pubkey,
            owner,
            lamports,
            executable,
            rent_epoch,
            write_version,
            data_base64,
            txn_signature,
            commitment,
        } => {
            let raw = STANDARD.decode(data_base64).unwrap_or_default();
            let sliced = filter.apply_data_slices(&raw);
            let out_b64 = STANDARD.encode(&sliced);
            (
                "account",
                json!({
                    "type": "account",
                    "slot": slot,
                    "pubkey": pubkey,
                    "owner": owner,
                    "lamports": lamports,
                    "executable": executable,
                    "rentEpoch": rent_epoch,
                    "writeVersion": write_version,
                    "data": [out_b64, "base64"],
                    "dataBase64": out_b64,
                    "txnSignature": txn_signature,
                    "commitment": commitment.as_str(),
                    "replayed": replayed,
                    "sourceNode": ev.source_node,
                    "timestampMs": ev.timestamp_ms,
                }),
            )
        }
        StreamEventPayload::Transaction {
            slot,
            signature,
            is_vote,
            failed,
            err,
            fee,
            index,
            account_keys,
            logs,
            wire_base64,
            commitment,
        } => (
            "transaction",
            json!({
                "type": "transaction",
                "slot": slot,
                "signature": signature,
                "isVote": is_vote,
                "failed": failed,
                "err": err,
                "fee": fee,
                "index": index,
                "accountKeys": account_keys,
                "logs": logs,
                "wireBase64": wire_base64,
                "commitment": commitment.as_str(),
                "replayed": replayed,
                "sourceNode": ev.source_node,
                "timestampMs": ev.timestamp_ms,
            }),
        ),
        StreamEventPayload::BlockMeta {
            slot,
            parent_slot,
            blockhash,
            parent_blockhash,
            block_time,
            block_height,
            executed_transaction_count,
            entries_count,
            commitment,
        } => (
            "blockMeta",
            json!({
                "type": "blockMeta",
                "slot": slot,
                "parentSlot": parent_slot,
                "blockhash": blockhash,
                "parentBlockhash": parent_blockhash,
                "blockTime": block_time,
                "blockHeight": block_height,
                "executedTransactionCount": executed_transaction_count,
                "entriesCount": entries_count,
                "commitment": commitment.as_str(),
                "replayed": replayed,
                "sourceNode": ev.source_node,
                "timestampMs": ev.timestamp_ms,
            }),
        ),
        StreamEventPayload::Entry {
            slot,
            index,
            num_hashes,
            hash,
            executed_transaction_count,
            starting_transaction_index,
            commitment,
        } => (
            "entry",
            json!({
                "type": "entry",
                "slot": slot,
                "index": index,
                "numHashes": num_hashes,
                "hash": hash,
                "executedTransactionCount": executed_transaction_count,
                "startingTransactionIndex": starting_transaction_index,
                "commitment": commitment.as_str(),
                "replayed": replayed,
                "sourceNode": ev.source_node,
                "timestampMs": ev.timestamp_ms,
            }),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::GwConfig, http_rpc::handle_pricing};
    use axum::{Router, routing::{get, post}};
    use clap::Parser;
    use futures_util::StreamExt;
    use http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn http_stream_enforces_x402_replays_from_slot_and_streams_live_ndjson() {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.node_id = "holosol-eu-1".into();
        cfg.state_path = format!(
            "/tmp/holo-gw-stream-http-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);

        // Pre-seed RAM ring with slots 500..=502
        for s in 500..=502 {
            state.stream_hub.ingest_event(
                StreamEvent::new(
                    s,
                    "holosol-eu-1",
                    StreamEventPayload::Slot {
                        slot: s,
                        parent: Some(s - 1),
                        status: "confirmed".into(),
                        commitment: StreamCommitment::Confirmed,
                        dead_error: None,
                    },
                ),
                false,
            );
        }

        let app = Router::new()
            .route("/x402/stream", post(handle_x402_stream))
            .route("/stream/info", get(handle_stream_info))
            .route("/internal/stream/push", post(handle_internal_stream_push))
            .route("/.well-known/x402.json", get(handle_pricing))
            .with_state(state.clone());

        // 1. Unpaid POST /x402/stream -> HTTP 402 with PAYMENT-REQUIRED
        let resp_402 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/stream")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"fromSlot":500,"slots":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_402.status(), StatusCode::PAYMENT_REQUIRED);
        assert!(resp_402.headers().get(HEADER_PAYMENT_REQUIRED).is_some());

        // 2. Peer push with first-seen dedupe (`502` dup suppressed, `503` accepted)
        let push_payload = vec![
            StreamEvent::new(
                502,
                "holosol-fra-1",
                StreamEventPayload::Slot {
                    slot: 502,
                    parent: Some(501),
                    status: "confirmed".into(),
                    commitment: StreamCommitment::Confirmed,
                    dead_error: None,
                },
            ),
            StreamEvent::new(
                503,
                "holosol-fra-1",
                StreamEventPayload::Slot {
                    slot: 503,
                    parent: Some(502),
                    status: "confirmed".into(),
                    commitment: StreamCommitment::Confirmed,
                    dead_error: None,
                },
            ),
        ];
        let push_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/internal/stream/push")
                    .header("authorization", format!("Bearer {}", state.cfg.admin_secret))
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&push_payload).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(push_resp.status(), StatusCode::OK);
        let push_bytes = axum::body::to_bytes(push_resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let push_json: Value = serde_json::from_slice(&push_bytes).unwrap();
        assert_eq!(push_json["accepted"], 1);
        assert_eq!(push_json["deduped"], 1);

        // 3. Paid POST /x402/stream with fromSlot=501 replays 501, 502, 503 -> replayComplete -> live 504!
        let (api_key, _) = state.credit_wallet("wallet_stream_http", 500);
        let stream_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/stream")
                    .header("x-token", &api_key)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"fromSlot":501,"commitment":"confirmed","slots":true}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stream_resp.status(), StatusCode::OK);
        assert!(
            stream_resp
                .headers()
                .get("content-type")
                .unwrap()
                .to_str()
                .unwrap()
                .contains("application/x-ndjson")
        );

        let mut body_stream = stream_resp.into_body().into_data_stream();
        let mut frames: Vec<Value> = Vec::new();
        while frames.len() < 4 {
            let chunk = tokio::time::timeout(Duration::from_secs(2), body_stream.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            for line in std::str::from_utf8(&chunk).unwrap().lines() {
                if !line.trim().is_empty() {
                    frames.push(serde_json::from_str(line).unwrap());
                }
            }
        }
        assert_eq!(frames[0]["type"], "slot");
        assert_eq!(frames[0]["slot"], 501);
        assert_eq!(frames[0]["replayed"], true);
        assert_eq!(frames[1]["slot"], 502);
        assert_eq!(frames[2]["slot"], 503);
        assert_eq!(frames[3]["type"], "replayComplete");
        assert_eq!(frames[3]["replayedEvents"], 3);

        // Emit live slot 504 and confirm seamless live arrival
        state.stream_hub.ingest_event(
            StreamEvent::new(
                504,
                "holosol-eu-1",
                StreamEventPayload::Slot {
                    slot: 504,
                    parent: Some(503),
                    status: "confirmed".into(),
                    commitment: StreamCommitment::Confirmed,
                    dead_error: None,
                },
            ),
            false,
        );
        let live_chunk = tokio::time::timeout(Duration::from_secs(2), body_stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let live_frame: Value =
            serde_json::from_str(std::str::from_utf8(&live_chunk).unwrap().trim()).unwrap();
        assert_eq!(live_frame["type"], "slot");
        assert_eq!(live_frame["slot"], 504);
        assert_eq!(live_frame["replayed"], false);

        // 4. GET /stream/info returns real live metrics
        let info_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/stream/info")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(info_resp.status(), StatusCode::OK);
        let info_bytes = axum::body::to_bytes(info_resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let info: Value = serde_json::from_slice(&info_bytes).unwrap();
        assert_eq!(info["grpcEndpoint"], "https://grpc.holosol.xyz");
        assert_eq!(info["wsEndpoint"], "wss://rpc.holosol.xyz/ws");
        assert_eq!(info["streamEndpoint"], "https://rpc.holosol.xyz/x402/stream");
        assert_eq!(
            info["ramRingCapacitySlots"],
            crate::stream_hub::RAM_RING_CAPACITY_SLOTS
        );
        assert_eq!(info["ramRingBufferedSlots"], 5);
        assert_eq!(info["headSlot"], 504);
        assert_eq!(info["firstSeenDedupedCount"], 1);
        assert_eq!(info["replayedEventsTotal"], 3);
        assert_eq!(info["nodeRegion"], "eu-stockholm");
        assert_eq!(info["activeSseStreams"], 1);

        // 5. GET /.well-known/x402.json advertises grpc.holosol.xyz & /x402/stream
        let wk_resp = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/.well-known/x402.json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wk_resp.status(), StatusCode::OK);
        let wk_bytes = axum::body::to_bytes(wk_resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let wk: Value = serde_json::from_slice(&wk_bytes).unwrap();
        assert_eq!(wk["streaming"]["grpcEndpoint"], "https://grpc.holosol.xyz");
        assert_eq!(
            wk["streaming"]["httpStreamEndpoint"],
            "https://rpc.holosol.xyz/x402/stream"
        );

        drop(body_stream);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }

    #[tokio::test]
    async fn http_stream_supports_sse_and_memcmp_dataslice_vote_filters() {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.node_id = "holosol-fra-1".into();
        cfg.state_path = format!(
            "/tmp/holo-gw-stream-sse-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);

        // Seed 1 matching account + 1 non-matching account + 1 vote tx + 1 non-vote tx on slot 900
        let owner = bs58::encode([9u8; 32]).into_string();
        state.stream_hub.ingest_event(
            StreamEvent::new(
                900,
                "holosol-fra-1",
                StreamEventPayload::Account {
                    slot: 900,
                    pubkey: "AcctMatch".into(),
                    owner: owner.clone(),
                    lamports: 1234,
                    executable: false,
                    rent_epoch: 0,
                    write_version: 1,
                    data_base64: STANDARD.encode([0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]),
                    txn_signature: None,
                    commitment: StreamCommitment::Confirmed,
                },
            ),
            false,
        );
        state.stream_hub.ingest_event(
            StreamEvent::new(
                900,
                "holosol-fra-1",
                StreamEventPayload::Transaction {
                    slot: 900,
                    signature: "VoteSig".into(),
                    is_vote: true,
                    failed: false,
                    err: None,
                    fee: 5000,
                    index: 0,
                    account_keys: vec!["Wallet1".into()],
                    logs: vec![],
                    wire_base64: None,
                    commitment: StreamCommitment::Confirmed,
                },
            ),
            false,
        );
        state.stream_hub.ingest_event(
            StreamEvent::new(
                900,
                "holosol-fra-1",
                StreamEventPayload::Transaction {
                    slot: 900,
                    signature: "SwapSig".into(),
                    is_vote: false,
                    failed: false,
                    err: None,
                    fee: 5000,
                    index: 1,
                    account_keys: vec!["Wallet1".into()],
                    logs: vec![],
                    wire_base64: None,
                    commitment: StreamCommitment::Confirmed,
                },
            ),
            false,
        );

        let app = Router::new()
            .route("/x402/stream", post(handle_x402_stream))
            .with_state(state.clone());

        let (api_key, _) = state.credit_wallet("wallet_sse_test", 100);
        let body = json!({
            "fromSlot": 900,
            "commitment": "confirmed",
            "accounts": {
                "owner": owner,
                "datasize": 6,
                "memcmp": { "offset": 1, "bytes": STANDARD.encode([0xBB, 0xCC]), "encoding": "base64" },
                "dataSlice": { "offset": 1, "length": 3 }
            },
            "transactions": { "vote": false, "accountInclude": ["Wallet1"] }
        });

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/x402/stream")
                    .header("authorization", format!("Bearer {api_key}"))
                    .header("accept", "text/event-stream")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&body).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(
            resp.headers()
                .get("content-type")
                .unwrap()
                .to_str()
                .unwrap()
                .contains("text/event-stream")
        );

        let mut body_stream = resp.into_body().into_data_stream();
        let mut collected = String::new();
        while !collected.contains("event: replayComplete") {
            let chunk = tokio::time::timeout(Duration::from_secs(2), body_stream.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            collected.push_str(std::str::from_utf8(&chunk).unwrap());
        }
        assert!(collected.contains("event: account"));
        assert!(collected.contains(&STANDARD.encode([0xBB, 0xCC, 0xDD])));
        assert!(collected.contains("event: transaction"));
        assert!(collected.contains("SwapSig"));
        assert!(!collected.contains("VoteSig"));

        let _ = std::fs::remove_file(&state.cfg.state_path);
    }
}
