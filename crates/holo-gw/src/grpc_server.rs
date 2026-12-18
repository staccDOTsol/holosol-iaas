//! Production Yellowstone Dragon's Mouth (`geyser.Geyser`) HTTP/2 Tonic gRPC Server.
//!
//! Wire-compatible with `@triton-one/yellowstone-grpc`, `yellowstone-grpc-client`, and
//! Helius LaserStream clients. Enforces `AppState`'s live PN-Counter CRDT x402 ledger on
//! every call (`x-token` / `x-api-key` / `authorization: Bearer` / `payment-signature`):
//! - Unary RPCs (`Ping`, `GetSlot`, `GetBlockHeight`, `GetLatestBlockhash`, `IsBlockhashValid`,
//!   `GetVersion`, `SubscribeReplayInfo`): `1 cr`
//! - `Subscribe` stream: `10 cr` open + `1 cr` per started 64 KiB (both directions) + `1 cr / 100` updates
//! - Returns `UNAUTHENTICATED` or `RESOURCE_EXHAUSTED` with x402 `payment-required` metadata when unpaid.

pub mod geyser {
    tonic::include_proto!("geyser");
}

use crate::{
    facilitator::{build_rpc_payment_required, verify_and_settle},
    state::AppState,
    stream_hub::{
        AccountFilterSpec, AccountSubFilter, CompiledSubscriptionFilter, DataSliceSpec,
        LamportsCmp, MemcmpRule, SlotFilterSpec, StreamCommitment, StreamEvent, StreamEventPayload,
        TransactionFilterSpec,
    },
};
use base64::{Engine, engine::general_purpose::STANDARD};
use geyser::{
    BlockHeight, CommitmentLevel, CompiledInstruction, GetBlockHeightRequest,
    GetBlockHeightResponse, GetLatestBlockhashRequest, GetLatestBlockhashResponse, GetSlotRequest,
    GetSlotResponse, GetVersionRequest, GetVersionResponse, IsBlockhashValidRequest,
    IsBlockhashValidResponse, MessageHeader, PingRequest, PongResponse, ProtoTimestamp, SlotStatus,
    SolanaMessage, SolanaTransaction, SolanaTransactionStatusMeta, SubscribeReplayInfoRequest,
    SubscribeReplayInfoResponse, SubscribeRequest, SubscribeUpdate, SubscribeUpdateAccount,
    SubscribeUpdateAccountInfo, SubscribeUpdateBlockMeta, SubscribeUpdateEntry,
    SubscribeUpdatePing, SubscribeUpdatePong, SubscribeUpdateSlot, SubscribeUpdateTransaction,
    SubscribeUpdateTransactionInfo, SubscribeUpdateTransactionStatus, TransactionError,
    UnixTimestamp,
    geyser_server::{Geyser, GeyserServer},
    subscribe_request_filter_accounts_filter::Filter as ProtoAcctFilter,
    subscribe_request_filter_accounts_filter_lamports::Cmp as ProtoLamportsCmp,
    subscribe_request_filter_accounts_filter_memcmp::Data as ProtoMemcmpData,
    subscribe_update::UpdateOneof,
};
use holo_common::{
    pricing::StreamUsage,
    solana_tx::DecodedSolanaTx,
    x402::{PaymentPayload, decode_header_json, encode_header_json},
};
use prost::Message as ProstMessage;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    net::SocketAddr,
    sync::{Arc, atomic::Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, mpsc};
use tokio_stream::wrappers::ReceiverStream;
use tonic::{
    Code, Request, Response, Status, Streaming,
    metadata::{MetadataMap, MetadataValue},
    service::Routes,
    transport::Server,
};
use tracing::{info, warn};

pub const GRPC_UNARY_CREDITS: u64 = 1;
pub const GRPC_SUBSCRIBE_OPEN_CREDITS: u64 = 10;

pub struct HolosolGeyserService {
    pub state: Arc<AppState>,
}

impl HolosolGeyserService {
    pub fn new(state: Arc<AppState>) -> Self {
        Self { state }
    }

    pub fn into_server(self) -> GeyserServer<Self> {
        GeyserServer::new(self)
            .max_decoding_message_size(64 * 1024 * 1024)
            .max_encoding_message_size(64 * 1024 * 1024)
    }
}

pub async fn serve_grpc(state: Arc<AppState>, bind_addr: SocketAddr) -> anyhow::Result<()> {
    let upstream = state.cfg.grpc_upstream.as_deref().map(str::trim).filter(|u| !u.is_empty());
    let routes = match upstream {
        Some(url) => Routes::from(crate::grpc_meter::router(state.clone(), url)?),
        None => Routes::new(HolosolGeyserService::new(state.clone()).into_server()),
    };
    info!(
        grpc_bind = %bind_addr,
        own_yellowstone_node = upstream.is_some(),
        public_grpc = %state.cfg.grpc_public_url,
        "holo-gw Yellowstone Dragon's Mouth gRPC server listening"
    );
    Server::builder()
        .http2_keepalive_interval(Some(Duration::from_secs(20)))
        .http2_keepalive_timeout(Some(Duration::from_secs(10)))
        .tcp_nodelay(true)
        .add_routes(routes)
        .serve(bind_addr)
        .await?;
    Ok(())
}

fn now_proto_timestamp() -> Option<ProtoTimestamp> {
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    Some(ProtoTimestamp {
        seconds: dur.as_secs() as i64,
        nanos: dur.subsec_nanos() as i32,
    })
}

pub(crate) fn grpc_payment_status(
    state: &AppState,
    code: Code,
    msg: String,
    credits_required: u64,
) -> Status {
    state
        .metrics
        .total_402_challenges
        .fetch_add(1, Ordering::Relaxed);
    let pr = build_rpc_payment_required(
        state,
        "/grpc",
        "Yellowstone Dragon's Mouth gRPC stream (x402 v2)".into(),
        credits_required,
        Some(msg.clone()),
    );
    let mut status = Status::new(code, msg);
    if let Ok(enc) = encode_header_json(&pr)
        && let Ok(val) = MetadataValue::try_from(enc.as_str())
    {
        status
            .metadata_mut()
            .insert("payment-required", val);
    }
    status
}

pub(crate) async fn authenticate_grpc_metadata(
    state: &Arc<AppState>,
    md: &MetadataMap,
    cost_credits: u64,
) -> Result<(String, u64), Status> {
    let token = md
        .get("x-token")
        .or_else(|| md.get("x-api-key"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            md.get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|a| a.strip_prefix("Bearer ").or_else(|| a.strip_prefix("bearer ")))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    if let Some(ref key) = token {
        crate::site_keys::ensure(state, key).await;
    }
    if let Some(sig) = md
        .get("payment-signature")
        .and_then(|v| v.to_str().ok())
    {
        let pay: PaymentPayload = decode_header_json(sig).map_err(|e| {
            grpc_payment_status(
                state,
                Code::Unauthenticated,
                format!("invalid payment-signature metadata: {e}"),
                cost_credits,
            )
        })?;
        let outcome = verify_and_settle(state, &pay, cost_credits, None)
            .await
            .map_err(|e| {
                grpc_payment_status(state, Code::ResourceExhausted, e, cost_credits)
            })?;
        return Ok((outcome.api_key, outcome.credits_remaining));
    }

    let Some(api_key) = token else {
        return Err(grpc_payment_status(
            state,
            Code::Unauthenticated,
            "Yellowstone x-token, Authorization Bearer, or payment-signature metadata required"
                .into(),
            cost_credits,
        ));
    };

    if !state.tenants.contains_key(&api_key) {
        return Err(grpc_payment_status(
            state,
            Code::Unauthenticated,
            "unknown x-token / session token".into(),
            cost_credits,
        ));
    }

    match state.try_debit(&api_key, cost_credits) {
        Ok(rem) => Ok((api_key, rem)),
        Err(rem) => Err(grpc_payment_status(
            state,
            Code::ResourceExhausted,
            format!("insufficient credits ({rem} < {cost_credits})"),
            cost_credits,
        )),
    }
}

fn commitment_to_rpc_str(c: Option<i32>) -> &'static str {
    match c.and_then(|v| CommitmentLevel::try_from(v).ok()) {
        Some(CommitmentLevel::Processed) => "processed",
        Some(CommitmentLevel::Finalized) => "finalized",
        _ => "confirmed",
    }
}

fn compile_proto_filter(req: &SubscribeRequest) -> CompiledSubscriptionFilter {
    let commitment = match req
        .commitment
        .and_then(|v| CommitmentLevel::try_from(v).ok())
    {
        Some(CommitmentLevel::Processed) => StreamCommitment::Processed,
        Some(CommitmentLevel::Finalized) => StreamCommitment::Finalized,
        Some(CommitmentLevel::Confirmed) => StreamCommitment::Confirmed,
        None => StreamCommitment::Processed,
    };

    let mut out = CompiledSubscriptionFilter {
        commitment,
        ..Default::default()
    };

    for (name, af) in &req.accounts {
        let mut spec = AccountFilterSpec {
            accounts: af.account.iter().cloned().collect(),
            owners: af.owner.iter().cloned().collect(),
            filters: Vec::new(),
            nonempty_txn_signature: af.nonempty_txn_signature,
        };
        for f in &af.filters {
            if let Some(ref inner) = f.filter {
                match inner {
                    ProtoAcctFilter::Datasize(sz) => {
                        spec.filters.push(AccountSubFilter::Datasize(*sz));
                    }
                    ProtoAcctFilter::TokenAccountState(req_state) => {
                        spec.filters
                            .push(AccountSubFilter::TokenAccountState(*req_state));
                    }
                    ProtoAcctFilter::Memcmp(mc) => {
                        let needle = match &mc.data {
                            Some(ProtoMemcmpData::Bytes(b)) => b.clone(),
                            Some(ProtoMemcmpData::Base58(s)) => {
                                bs58::decode(s).into_vec().unwrap_or_default()
                            }
                            Some(ProtoMemcmpData::Base64(s)) => {
                                STANDARD.decode(s).unwrap_or_default()
                            }
                            None => Vec::new(),
                        };
                        spec.filters.push(AccountSubFilter::Memcmp(MemcmpRule::Bytes {
                            offset: mc.offset as usize,
                            needle,
                        }));
                    }
                    ProtoAcctFilter::Lamports(lc) => {
                        if let Some(ref cmp) = lc.cmp {
                            let mapped = match cmp {
                                ProtoLamportsCmp::Eq(v) => LamportsCmp::Eq(*v),
                                ProtoLamportsCmp::Ne(v) => LamportsCmp::Ne(*v),
                                ProtoLamportsCmp::Lt(v) => LamportsCmp::Lt(*v),
                                ProtoLamportsCmp::Gt(v) => LamportsCmp::Gt(*v),
                            };
                            spec.filters.push(AccountSubFilter::Lamports(mapped));
                        }
                    }
                }
            }
        }
        out.accounts.insert(name.clone(), spec);
    }

    for (name, sf) in &req.slots {
        out.slots.insert(
            name.clone(),
            SlotFilterSpec {
                filter_by_commitment: sf.filter_by_commitment.unwrap_or(false),
                interslot_updates: sf.interslot_updates.unwrap_or(false),
            },
        );
    }

    for (name, tf) in &req.transactions {
        out.transactions.insert(
            name.clone(),
            TransactionFilterSpec {
                vote: tf.vote,
                failed: tf.failed,
                signature: tf.signature.clone(),
                account_include: tf.account_include.iter().cloned().collect(),
                account_exclude: tf.account_exclude.iter().cloned().collect(),
                account_required: tf.account_required.clone(),
            },
        );
    }

    for (name, tf) in &req.transactions_status {
        out.transactions_status.insert(
            name.clone(),
            TransactionFilterSpec {
                vote: tf.vote,
                failed: tf.failed,
                signature: tf.signature.clone(),
                account_include: tf.account_include.iter().cloned().collect(),
                account_exclude: tf.account_exclude.iter().cloned().collect(),
                account_required: tf.account_required.clone(),
            },
        );
    }

    for name in req.blocks_meta.keys() {
        out.blocks_meta.insert(name.clone());
    }
    for name in req.entry.keys() {
        out.entries.insert(name.clone());
    }

    for ds in &req.accounts_data_slice {
        out.accounts_data_slice.push(DataSliceSpec {
            offset: ds.offset as usize,
            length: ds.length as usize,
        });
    }

    // If caller sent from_slot with empty filter maps (and not just a ping), default to slots
    if out.is_empty() && req.from_slot.is_some() {
        out.slots.insert("slots".into(), SlotFilterSpec::default());
    }

    out
}

fn event_to_proto_update(
    ev: &StreamEvent,
    filters: Vec<String>,
    compiled: &CompiledSubscriptionFilter,
    is_startup: bool,
) -> Option<SubscribeUpdate> {
    let oneof = match &ev.payload {
        StreamEventPayload::Slot {
            slot,
            parent,
            status,
            dead_error,
            ..
        } => {
            let st = match status.as_str() {
                "confirmed" => SlotStatus::SlotConfirmed,
                "finalized" => SlotStatus::SlotFinalized,
                "first_shred_received" => SlotStatus::SlotFirstShredReceived,
                "completed" => SlotStatus::SlotCompleted,
                "created_bank" => SlotStatus::SlotCreatedBank,
                "dead" => SlotStatus::SlotDead,
                _ => SlotStatus::SlotProcessed,
            };
            UpdateOneof::Slot(SubscribeUpdateSlot {
                slot: *slot,
                parent: *parent,
                status: st as i32,
                dead_error: dead_error.clone(),
            })
        }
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
            ..
        } => {
            let raw_data = STANDARD.decode(data_base64).unwrap_or_default();
            let sliced = compiled.apply_data_slices(&raw_data);
            let pk_bytes = bs58::decode(pubkey)
                .into_vec()
                .unwrap_or_else(|_| pubkey.as_bytes().to_vec());
            let owner_bytes = bs58::decode(owner)
                .into_vec()
                .unwrap_or_else(|_| owner.as_bytes().to_vec());
            let txn_sig_bytes = txn_signature
                .as_deref()
                .map(|s| bs58::decode(s).into_vec().unwrap_or_else(|_| s.as_bytes().to_vec()));
            UpdateOneof::Account(SubscribeUpdateAccount {
                account: Some(SubscribeUpdateAccountInfo {
                    pubkey: pk_bytes,
                    lamports: *lamports,
                    owner: owner_bytes,
                    executable: *executable,
                    rent_epoch: *rent_epoch,
                    data: sliced,
                    write_version: *write_version,
                    txn_signature: txn_sig_bytes,
                }),
                slot: *slot,
                is_startup,
            })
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
            ..
        } => {
            let sig_bytes = bs58::decode(signature)
                .into_vec()
                .unwrap_or_else(|_| signature.as_bytes().to_vec());
            let tx_err = if *failed {
                let err_bytes = err
                    .as_ref()
                    .and_then(|v| serde_json::to_vec(v).ok())
                    .unwrap_or_else(|| b"TransactionError".to_vec());
                Some(TransactionError { err: err_bytes })
            } else {
                None
            };

            let status_only = !compiled.transactions_status.is_empty()
                && compiled.transactions.is_empty();
            if status_only {
                UpdateOneof::TransactionStatus(SubscribeUpdateTransactionStatus {
                    slot: *slot,
                    signature: sig_bytes,
                    is_vote: *is_vote,
                    index: *index,
                    err: tx_err,
                })
            } else {
                let proto_tx = build_proto_solana_tx(wire_base64.as_deref(), &sig_bytes, account_keys);
                let meta = SolanaTransactionStatusMeta {
                    err: tx_err,
                    fee: *fee,
                    pre_balances: Vec::new(),
                    post_balances: Vec::new(),
                    log_messages: logs.clone(),
                    log_messages_none: logs.is_empty(),
                    compute_units_consumed: None,
                };
                UpdateOneof::Transaction(SubscribeUpdateTransaction {
                    transaction: Some(SubscribeUpdateTransactionInfo {
                        signature: sig_bytes,
                        is_vote: *is_vote,
                        transaction: Some(proto_tx),
                        meta: Some(meta),
                        index: *index,
                    }),
                    slot: *slot,
                })
            }
        }
        StreamEventPayload::BlockMeta {
            slot,
            parent_slot,
            blockhash,
            parent_blockhash,
            block_time,
            block_height,
            executed_transaction_count,
            entries_count,
            ..
        } => UpdateOneof::BlockMeta(SubscribeUpdateBlockMeta {
            slot: *slot,
            blockhash: blockhash.clone(),
            block_time: block_time.map(|t| UnixTimestamp { timestamp: t }),
            block_height: block_height.map(|h| BlockHeight { block_height: h }),
            parent_slot: *parent_slot,
            parent_blockhash: parent_blockhash.clone(),
            executed_transaction_count: *executed_transaction_count,
            entries_count: *entries_count,
        }),
        StreamEventPayload::Entry {
            slot,
            index,
            num_hashes,
            hash,
            executed_transaction_count,
            starting_transaction_index,
            ..
        } => {
            let hash_bytes = bs58::decode(hash)
                .into_vec()
                .unwrap_or_else(|_| hash.as_bytes().to_vec());
            UpdateOneof::Entry(SubscribeUpdateEntry {
                slot: *slot,
                index: *index,
                num_hashes: *num_hashes,
                hash: hash_bytes,
                executed_transaction_count: *executed_transaction_count,
                starting_transaction_index: *starting_transaction_index,
            })
        }
    };

    Some(SubscribeUpdate {
        filters,
        update_oneof: Some(oneof),
        created_at: now_proto_timestamp(),
    })
}

fn build_proto_solana_tx(
    wire_b64: Option<&str>,
    sig_bytes: &[u8],
    account_keys: &[String],
) -> SolanaTransaction {
    if let Some(b64) = wire_b64
        && let Ok(raw) = STANDARD.decode(b64)
        && let Ok(decoded) = DecodedSolanaTx::decode(&raw)
    {
        return SolanaTransaction {
            signatures: decoded.signatures.iter().map(|s| s.to_vec()).collect(),
            message: Some(SolanaMessage {
                header: Some(MessageHeader {
                    num_required_signatures: decoded.num_required_signatures as u32,
                    num_readonly_signed_accounts: 0,
                    num_readonly_unsigned_accounts: 0,
                }),
                account_keys: decoded.account_keys.iter().map(|k| k.to_vec()).collect(),
                recent_blockhash: decoded.recent_blockhash.to_vec(),
                instructions: decoded
                    .instructions
                    .iter()
                    .map(|ix| CompiledInstruction {
                        program_id_index: ix.program_id_index as u32,
                        accounts: ix.account_indices.clone(),
                        data: ix.data.clone(),
                    })
                    .collect(),
                versioned: decoded.is_v0 || decoded.is_v1,
                address_table_lookups: Vec::new(),
            }),
        };
    }

    SolanaTransaction {
        signatures: vec![sig_bytes.to_vec()],
        message: Some(SolanaMessage {
            header: Some(MessageHeader {
                num_required_signatures: 1,
                num_readonly_signed_accounts: 0,
                num_readonly_unsigned_accounts: 0,
            }),
            account_keys: account_keys
                .iter()
                .map(|k| bs58::decode(k).into_vec().unwrap_or_else(|_| k.as_bytes().to_vec()))
                .collect(),
            recent_blockhash: Vec::new(),
            instructions: Vec::new(),
            versioned: false,
            address_table_lookups: Vec::new(),
        }),
    }
}

async fn leaf_jsonrpc_call(state: &AppState, api_key: &str, body: Value) -> Result<Value, Status> {
    let url = state.pick_leaf_http(Some(api_key));
    let resp = state
        .http
        .post(&url)
        .timeout(Duration::from_secs(5))
        .json(&body)
        .send()
        .await
        .map_err(|e| Status::unavailable(format!("leaf RPC unreachable: {e}")))?;
    let v: Value = resp
        .json()
        .await
        .map_err(|e| Status::internal(format!("leaf JSON decode failed: {e}")))?;
    if let Some(err) = v.get("error") {
        return Err(Status::internal(format!("leaf RPC error: {err}")));
    }
    Ok(v.get("result").cloned().unwrap_or(Value::Null))
}

#[tonic::async_trait]
impl Geyser for HolosolGeyserService {
    type SubscribeStream = ReceiverStream<Result<SubscribeUpdate, Status>>;

    async fn subscribe(
        &self,
        request: Request<Streaming<SubscribeRequest>>,
    ) -> Result<Response<Self::SubscribeStream>, Status> {
        let (api_key, _rem) = authenticate_grpc_metadata(
            &self.state,
            request.metadata(),
            GRPC_SUBSCRIBE_OPEN_CREDITS,
        )
        .await?;

        let mut in_stream = request.into_inner();
        let state = self.state.clone();
        let (out_tx, out_rx) = mpsc::channel::<Result<SubscribeUpdate, Status>>(512);

        tokio::spawn(async move {
            let _guard = state.stream_hub.track_grpc_stream();
            let mut usage = StreamUsage::default();

            // Pays for `bytes` in either direction and `messages` delivered.
            let charge = |usage: &mut StreamUsage, bytes: usize, messages: u64| -> Result<(), Status> {
                let due = usage.add(bytes as u64, messages);
                if due > 0 {
                    state.try_debit(&api_key, due).map_err(|rem| {
                        grpc_payment_status(
                            &state,
                            Code::ResourceExhausted,
                            format!(
                                "x402 credits exhausted mid-stream ({rem} < {due}); top up via POST /x402/session"
                            ),
                            due,
                        )
                    })?;
                    usage.mark_paid(due);
                }
                Ok(())
            };

            // Wait for initial SubscribeRequest (handling early pings cleanly)
            let initial_req = loop {
                match in_stream.message().await {
                    Ok(Some(req)) => {
                        if let Err(st) = charge(&mut usage, req.encoded_len(), 0) {
                            let _ = out_tx.send(Err(st)).await;
                            return;
                        }
                        let is_only_ping = req.ping.is_some()
                            && req.accounts.is_empty()
                            && req.slots.is_empty()
                            && req.transactions.is_empty()
                            && req.transactions_status.is_empty()
                            && req.blocks.is_empty()
                            && req.blocks_meta.is_empty()
                            && req.entry.is_empty()
                            && req.from_slot.is_none();
                        if is_only_ping {
                            let id = req.ping.map(|p| p.id).unwrap_or(0);
                            let pong = SubscribeUpdate {
                                filters: Vec::new(),
                                update_oneof: Some(UpdateOneof::Pong(SubscribeUpdatePong { id })),
                                created_at: now_proto_timestamp(),
                            };
                            if out_tx.send(Ok(pong)).await.is_err() {
                                return;
                            }
                            continue;
                        }
                        break req;
                    }
                    Ok(None) => return,
                    Err(e) => {
                        warn!(error = %e, "gRPC Subscribe client stream error before initial request");
                        return;
                    }
                }
            };

            // If initial request also included a ping, answer it immediately
            if let Some(ref ping) = initial_req.ping {
                let pong = SubscribeUpdate {
                    filters: Vec::new(),
                    update_oneof: Some(UpdateOneof::Pong(SubscribeUpdatePong { id: ping.id })),
                    created_at: now_proto_timestamp(),
                };
                if out_tx.send(Ok(pong)).await.is_err() {
                    return;
                }
            }

            if !initial_req.blocks.is_empty() {
                // The built-in stream has no full blocks. Say so and return the opening price.
                state.reconcile_execution_cost(&api_key, GRPC_SUBSCRIBE_OPEN_CREDITS, 0);
                let _ = out_tx
                    .send(Err(Status::unimplemented("block subscriptions are not available on this node")))
                    .await;
                return;
            }

            let mut filter = compile_proto_filter(&initial_req);
            let from_slot = initial_req.from_slot;

            // Atomic subscribe + ring snapshot at exact watermark_seq
            let snapshot = state.stream_hub.open_subscription_snapshot(from_slot);
            let mut live_rx = snapshot.live_rx;
            let mut last_emitted_seq = snapshot.watermark_seq;
            let mut replayed_keys: HashSet<(u64, u8, String)> = HashSet::new();
            let mut replayed_count: u64 = 0;

            // Phase 1: Historical `from_slot` Replay (Tier-2 E8/Fjall + Tier-1 RAM Ring)
            if let Some(start_slot) = from_slot {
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
                        let tier2_events = state
                            .stream_hub
                            .fetch_tier2_backfill(&state, start_slot, tier2_to, &filter)
                            .await;
                        for ev in tier2_events {
                            let matched = filter.matching_filters(&ev);
                            if matched.is_empty() {
                                continue;
                            }
                            let dk = ev.payload.dedupe_key();
                            if !replayed_keys.insert(dk) {
                                continue;
                            }
                            if let Some(upd) = event_to_proto_update(&ev, matched, &filter, true) {
                                let enc_len = upd.encoded_len();
                                if let Err(st) = charge(&mut usage, enc_len, 1) {
                                    let _ = out_tx.send(Err(st)).await;
                                    return;
                                }
                                replayed_count += 1;
                                if out_tx.send(Ok(upd)).await.is_err() {
                                    state.stream_hub.record_replayed(replayed_count);
                                    return;
                                }
                            }
                        }
                    }
                }

                // Tier-1 hot RAM ring events (`start_slot..=watermark_seq`)
                for ev in snapshot.ram_events {
                    let matched = filter.matching_filters(&ev);
                    if matched.is_empty() {
                        continue;
                    }
                    let dk = ev.payload.dedupe_key();
                    if !replayed_keys.insert(dk) {
                        continue;
                    }
                    if let Some(upd) = event_to_proto_update(&ev, matched, &filter, true) {
                        let enc_len = upd.encoded_len();
                        if let Err(st) = charge(&mut usage, enc_len, 1) {
                            let _ = out_tx.send(Err(st)).await;
                            return;
                        }
                        replayed_count += 1;
                        if out_tx.send(Ok(upd)).await.is_err() {
                            state.stream_hub.record_replayed(replayed_count);
                            return;
                        }
                    }
                }
                state.stream_hub.record_replayed(replayed_count);
            }

            // Phase 2: Continuous Live Broadcast Loop (handles dynamic filter updates + pings + lag recovery)
            let mut keepalive = tokio::time::interval(Duration::from_secs(15));
            keepalive.tick().await;
            let mut client_stream_open = true;

            loop {
                tokio::select! {
                    biased;

                    req_msg = in_stream.message(), if client_stream_open => {
                        match req_msg {
                            Ok(Some(req)) => {
                                if let Err(st) = charge(&mut usage, req.encoded_len(), 0) {
                                    let _ = out_tx.send(Err(st)).await;
                                    break;
                                }
                                if let Some(ref ping) = req.ping {
                                    let pong = SubscribeUpdate {
                                        filters: Vec::new(),
                                        update_oneof: Some(UpdateOneof::Pong(SubscribeUpdatePong { id: ping.id })),
                                        created_at: now_proto_timestamp(),
                                    };
                                    if out_tx.send(Ok(pong)).await.is_err() {
                                        break;
                                    }
                                }
                                let has_filters = !req.accounts.is_empty()
                                    || !req.slots.is_empty()
                                    || !req.transactions.is_empty()
                                    || !req.transactions_status.is_empty()
                                    || !req.blocks.is_empty()
                                    || !req.blocks_meta.is_empty()
                                    || !req.entry.is_empty();
                                if has_filters {
                                    filter = compile_proto_filter(&req);
                                }
                            }
                            Ok(None) => {
                                // Client half-closed request stream; keep streaming updates until response closes!
                                client_stream_open = false;
                            }
                            Err(_) => break,
                        }
                    }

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
                                if let Some(upd) = event_to_proto_update(&ev, matched, &filter, false) {
                                    let enc_len = upd.encoded_len();
                                    if let Err(st) = charge(&mut usage, enc_len, 1) {
                                        let _ = out_tx.send(Err(st)).await;
                                        break;
                                    }
                                    if out_tx.send(Ok(upd)).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                // Catch up seamlessly from hot RAM ring with zero missed slots
                                let missed = state.stream_hub.catchup_after_seq(last_emitted_seq);
                                for ev in missed {
                                    if ev.seq <= last_emitted_seq {
                                        continue;
                                    }
                                    last_emitted_seq = ev.seq;
                                    let matched = filter.matching_filters(&ev);
                                    if matched.is_empty() {
                                        continue;
                                    }
                                    if let Some(upd) = event_to_proto_update(&ev, matched, &filter, false) {
                                        let enc_len = upd.encoded_len();
                                        if let Err(st) = charge(&mut usage, enc_len, 1) {
                                            let _ = out_tx.send(Err(st)).await;
                                            return;
                                        }
                                        if out_tx.send(Ok(upd)).await.is_err() {
                                            return;
                                        }
                                    }
                                }
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }

                    _ = keepalive.tick() => {
                        if out_tx.is_closed() {
                            break;
                        }
                        let ping_upd = SubscribeUpdate {
                            filters: Vec::new(),
                            update_oneof: Some(UpdateOneof::Ping(SubscribeUpdatePing {})),
                            created_at: now_proto_timestamp(),
                        };
                        if out_tx.send(Ok(ping_upd)).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        Ok(Response::new(ReceiverStream::new(out_rx)))
    }

    async fn subscribe_replay_info(
        &self,
        request: Request<SubscribeReplayInfoRequest>,
    ) -> Result<Response<SubscribeReplayInfoResponse>, Status> {
        let (_api_key, _rem) =
            authenticate_grpc_metadata(&self.state, request.metadata(), GRPC_UNARY_CREDITS).await?;
        let first_available = self.state.stream_hub.first_available_replay_slot();
        Ok(Response::new(SubscribeReplayInfoResponse {
            first_available,
        }))
    }

    async fn ping(&self, request: Request<PingRequest>) -> Result<Response<PongResponse>, Status> {
        let (_api_key, _rem) =
            authenticate_grpc_metadata(&self.state, request.metadata(), GRPC_UNARY_CREDITS).await?;
        let count = request.into_inner().count;
        Ok(Response::new(PongResponse { count }))
    }

    async fn get_latest_blockhash(
        &self,
        request: Request<GetLatestBlockhashRequest>,
    ) -> Result<Response<GetLatestBlockhashResponse>, Status> {
        let (api_key, _rem) =
            authenticate_grpc_metadata(&self.state, request.metadata(), GRPC_UNARY_CREDITS).await?;
        let commitment = commitment_to_rpc_str(request.into_inner().commitment);
        let res = leaf_jsonrpc_call(
            &self.state,
            &api_key,
            json!({"jsonrpc":"2.0","id":1,"method":"getLatestBlockhash","params":[{"commitment": commitment}]}),
        )
        .await?;
        let slot = res["context"]["slot"].as_u64().unwrap_or(0);
        let blockhash = res["value"]["blockhash"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let last_valid_block_height = res["value"]["lastValidBlockHeight"].as_u64().unwrap_or(0);
        Ok(Response::new(GetLatestBlockhashResponse {
            slot,
            blockhash,
            last_valid_block_height,
        }))
    }

    async fn get_block_height(
        &self,
        request: Request<GetBlockHeightRequest>,
    ) -> Result<Response<GetBlockHeightResponse>, Status> {
        let (api_key, _rem) =
            authenticate_grpc_metadata(&self.state, request.metadata(), GRPC_UNARY_CREDITS).await?;
        let commitment = commitment_to_rpc_str(request.into_inner().commitment);
        let res = leaf_jsonrpc_call(
            &self.state,
            &api_key,
            json!({"jsonrpc":"2.0","id":1,"method":"getBlockHeight","params":[{"commitment": commitment}]}),
        )
        .await?;
        Ok(Response::new(GetBlockHeightResponse {
            block_height: res.as_u64().unwrap_or(0),
        }))
    }

    async fn get_slot(
        &self,
        request: Request<GetSlotRequest>,
    ) -> Result<Response<GetSlotResponse>, Status> {
        let (api_key, _rem) =
            authenticate_grpc_metadata(&self.state, request.metadata(), GRPC_UNARY_CREDITS).await?;
        let commitment = commitment_to_rpc_str(request.into_inner().commitment);
        let slot = match leaf_jsonrpc_call(
            &self.state,
            &api_key,
            json!({"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment": commitment}]}),
        )
        .await
        {
            Ok(v) => v.as_u64().unwrap_or_else(|| self.state.stream_hub.head_slot.load(Ordering::Relaxed)),
            Err(_) => self.state.stream_hub.head_slot.load(Ordering::Relaxed),
        };
        Ok(Response::new(GetSlotResponse { slot }))
    }

    async fn is_blockhash_valid(
        &self,
        request: Request<IsBlockhashValidRequest>,
    ) -> Result<Response<IsBlockhashValidResponse>, Status> {
        let (api_key, _rem) =
            authenticate_grpc_metadata(&self.state, request.metadata(), GRPC_UNARY_CREDITS).await?;
        let inner = request.into_inner();
        let commitment = commitment_to_rpc_str(inner.commitment);
        let res = leaf_jsonrpc_call(
            &self.state,
            &api_key,
            json!({"jsonrpc":"2.0","id":1,"method":"isBlockhashValid","params":[inner.blockhash, {"commitment": commitment}]}),
        )
        .await?;
        Ok(Response::new(IsBlockhashValidResponse {
            slot: res["context"]["slot"].as_u64().unwrap_or(0),
            valid: res["value"].as_bool().unwrap_or(false),
        }))
    }

    async fn get_version(
        &self,
        request: Request<GetVersionRequest>,
    ) -> Result<Response<GetVersionResponse>, Status> {
        let (api_key, _rem) =
            authenticate_grpc_metadata(&self.state, request.metadata(), GRPC_UNARY_CREDITS).await?;
        let node = leaf_jsonrpc_call(
            &self.state,
            &api_key,
            json!({"jsonrpc":"2.0","id":1,"method":"getVersion"}),
        )
        .await
        .unwrap_or(Value::Null);
        let version = json!({
            "version": {
                "package": "holosol-yellowstone-grpc",
                "version": env!("CARGO_PKG_VERSION"),
                "proto": "geyser.Geyser",
                "solana": node["solana-core"],
                "nodeId": self.state.cfg.node_id,
                "region": self.state.cfg.node_region_label(),
            }
        })
        .to_string();
        Ok(Response::new(GetVersionResponse { version }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use axum::{Json, Router, extract::Query, routing::{get, post}};
    use clap::Parser;
    use geyser::{
        SubscribeRequestAccountsDataSlice, SubscribeRequestFilterAccounts,
        SubscribeRequestFilterAccountsFilter, SubscribeRequestFilterAccountsFilterMemcmp,
        SubscribeRequestFilterSlots, SubscribeRequestFilterTransactions, SubscribeRequestPing,
        geyser_client::GeyserClient,
    };
    use std::collections::HashMap;
    use tokio_stream::StreamExt as TokioStreamExt;
    use tonic::transport::Channel;

    async fn spawn_test_grpc_stack() -> (String, Arc<AppState>, String) {
        // Mock Plane 1 leaf HTTP server
        let leaf_app = Router::new().route(
            "/",
            post(|Json(v): Json<Value>| async move {
                let method = v["method"].as_str().unwrap_or("");
                match method {
                    "getSlot" => Json(json!({"jsonrpc":"2.0","id":1,"result": 200u64})),
                    "getBlockHeight" => Json(json!({"jsonrpc":"2.0","id":1,"result": 180u64})),
                    "getLatestBlockhash" => Json(json!({
                        "jsonrpc":"2.0","id":1,
                        "result": {"context":{"slot":200},"value":{"blockhash":"BH200","lastValidBlockHeight":350}}
                    })),
                    "isBlockhashValid" => Json(json!({
                        "jsonrpc":"2.0","id":1,
                        "result": {"context":{"slot":200},"value": true}
                    })),
                    _ => Json(json!({"jsonrpc":"2.0","id":1,"result": null})),
                }
            }),
        );
        let leaf_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let leaf_addr = leaf_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(leaf_listener, leaf_app).await;
        });

        // Mock Tier-2 holo-indexer `/internal/replay` serving cold slots 195..=197
        #[derive(serde::Deserialize)]
        struct Q {
            from_slot: u64,
            to_slot: u64,
        }
        let idx_app = Router::new().route(
            "/internal/replay",
            get(|Query(q): Query<Q>| async move {
                let mut slots = Vec::new();
                for s in q.from_slot..=q.to_slot {
                    if (195..=197).contains(&s) {
                        slots.push(json!({
                            "slot": s,
                            "parentSlot": s - 1,
                            "status": "finalized",
                            "blockhash": format!("BH{s}"),
                            "parentBlockhash": format!("BH{}", s - 1),
                            "blockTime": 1_796_712_000,
                            "blockHeight": s - 10,
                            "executedTransactionCount": 1,
                            "source": "e8_archive",
                            "accounts": [],
                            "transactions": []
                        }));
                    }
                }
                Json(json!({
                    "fromSlot": q.from_slot,
                    "toSlot": q.to_slot,
                    "nextFromSlot": null,
                    "slots": slots
                }))
            }),
        );
        let idx_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let idx_addr = idx_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(idx_listener, idx_app).await;
        });

        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.leaf_urls = vec![format!("http://{leaf_addr}")];
        cfg.indexer_url = format!("http://{idx_addr}");
        cfg.state_path = format!(
            "/tmp/holo-gw-grpc-test-{}.json",
            uuid::Uuid::new_v4().simple()
        );
        let state = AppState::new(cfg);

        // Seed RAM ring slots 198..=200 (Tier-1)
        for s in 198..=200 {
            state.stream_hub.ingest_event(
                StreamEvent::new(
                    s,
                    "holosol-test",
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

        let (api_key, _) = state.credit_wallet("wallet_grpc_test", 1_000);

        // Bind real Tonic HTTP/2 gRPC server on ephemeral port
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let grpc_addr = tcp.local_addr().unwrap();
        let incoming = tokio_stream::wrappers::TcpListenerStream::new(tcp);
        let svc = HolosolGeyserService::new(state.clone()).into_server();
        tokio::spawn(async move {
            let _ = Server::builder().add_service(svc).serve_with_incoming(incoming).await;
        });

        (format!("http://{grpc_addr}"), state, api_key)
    }

    fn with_x_token<T>(msg: T, token: &str) -> Request<T> {
        let mut req = Request::new(msg);
        req.metadata_mut()
            .insert("x-token", MetadataValue::try_from(token).unwrap());
        req
    }

    #[tokio::test]
    async fn grpc_auth_unary_and_two_tier_from_slot_replay_with_filters() {
        let (endpoint, state, api_key) = spawn_test_grpc_stack().await;
        let channel = Channel::from_shared(endpoint).unwrap().connect().await.unwrap();
        let mut client = GeyserClient::new(channel);

        // 1. Unauthenticated call returns UNAUTHENTICATED + x402 payment-required metadata
        let err = client
            .ping(Request::new(PingRequest { count: 7 }))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::Unauthenticated);
        assert!(err.metadata().get("payment-required").is_some());

        // 2. Underfunded tenant (< 10 cr) gets RESOURCE_EXHAUSTED on Subscribe
        let (low_key, _) = state.credit_wallet("wallet_grpc_low", 5);
        let (tx_low, rx_low) = mpsc::channel(2);
        drop(tx_low);
        let sub_err = client
            .subscribe(with_x_token(ReceiverStream::new(rx_low), &low_key))
            .await
            .unwrap_err();
        assert_eq!(sub_err.code(), Code::ResourceExhausted);
        assert!(sub_err.metadata().get("payment-required").is_some());

        // 3. Authenticated unary calls (Ping, GetSlot, SubscribeReplayInfo, GetVersion)
        let pong = client
            .ping(with_x_token(PingRequest { count: 42 }, &api_key))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(pong.count, 42);

        let slot_res = client
            .get_slot(with_x_token(GetSlotRequest { commitment: None }, &api_key))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(slot_res.slot, 200);

        let replay_info = client
            .subscribe_replay_info(with_x_token(SubscribeReplayInfoRequest {}, &api_key))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(replay_info.first_available, Some(198));

        // 4. Two-tier Subscribe replay (`from_slot = 195`) + live handoff (`201`) + memcmp/data_slice/vote:false + ping/pong!
        let mut slots_map = HashMap::new();
        slots_map.insert("all_slots".into(), SubscribeRequestFilterSlots::default());

        let mut accts_map = HashMap::new();
        accts_map.insert(
            "memcmp_pool".into(),
            SubscribeRequestFilterAccounts {
                account: vec![],
                owner: vec![bs58::encode([7u8; 32]).into_string()],
                filters: vec![
                    SubscribeRequestFilterAccountsFilter {
                        filter: Some(ProtoAcctFilter::Datasize(8)),
                    },
                    SubscribeRequestFilterAccountsFilter {
                        filter: Some(ProtoAcctFilter::Memcmp(
                            SubscribeRequestFilterAccountsFilterMemcmp {
                                offset: 1,
                                data: Some(ProtoMemcmpData::Bytes(vec![0xCA, 0xFE])),
                            },
                        )),
                    },
                ],
                nonempty_txn_signature: None,
            },
        );

        let mut txs_map = HashMap::new();
        txs_map.insert(
            "non_votes".into(),
            SubscribeRequestFilterTransactions {
                vote: Some(false),
                failed: Some(false),
                signature: None,
                account_include: vec!["TraderA".into()],
                account_exclude: vec![],
                account_required: vec![],
            },
        );

        let (req_tx, req_rx) = mpsc::channel::<SubscribeRequest>(8);
        req_tx
            .send(SubscribeRequest {
                accounts: accts_map,
                slots: slots_map,
                transactions: txs_map,
                transactions_status: HashMap::new(),
                blocks: HashMap::new(),
                blocks_meta: HashMap::new(),
                entry: HashMap::new(),
                commitment: Some(CommitmentLevel::Confirmed as i32),
                accounts_data_slice: vec![SubscribeRequestAccountsDataSlice {
                    offset: 1,
                    length: 3,
                }],
                ping: Some(SubscribeRequestPing { id: 99 }),
                from_slot: Some(195),
            })
            .await
            .unwrap();

        let mut stream = client
            .subscribe(with_x_token(ReceiverStream::new(req_rx), &api_key))
            .await
            .unwrap()
            .into_inner();

        // Collect pong + 6 replayed slots (195..=200: 195-197 from Tier-2, 198-200 from RAM ring)
        let mut saw_pong = false;
        let mut replayed_slots = Vec::new();
        while replayed_slots.len() < 6 {
            let upd = tokio::time::timeout(Duration::from_secs(3), stream.next())
                .await
                .expect("replay timeout")
                .expect("stream open")
                .unwrap();
            match upd.update_oneof {
                Some(UpdateOneof::Pong(p)) => {
                    assert_eq!(p.id, 99);
                    saw_pong = true;
                }
                Some(UpdateOneof::Slot(s)) => {
                    replayed_slots.push(s.slot);
                }
                _ => {}
            }
        }
        assert!(saw_pong);
        assert_eq!(replayed_slots, vec![195, 196, 197, 198, 199, 200]);

        // Now ingest live events on slot 201:
        // - 1 matching account (sliced to [0xCA, 0xFE, 0x42])
        // - 1 vote tx (must be filtered out by vote:false!)
        // - 1 non-vote tx (must pass!)
        let owner_b58 = bs58::encode([7u8; 32]).into_string();
        let pk_b58 = bs58::encode([8u8; 32]).into_string();
        state.stream_hub.ingest_event(
            StreamEvent::new(
                201,
                "holosol-test",
                StreamEventPayload::Account {
                    slot: 201,
                    pubkey: pk_b58.clone(),
                    owner: owner_b58,
                    lamports: 9_999,
                    executable: false,
                    rent_epoch: 0,
                    write_version: 1,
                    data_base64: STANDARD.encode([0x00, 0xCA, 0xFE, 0x42, 4, 5, 6, 7]),
                    txn_signature: None,
                    commitment: StreamCommitment::Confirmed,
                },
            ),
            false,
        );
        state.stream_hub.ingest_event(
            StreamEvent::new(
                201,
                "holosol-test",
                StreamEventPayload::Transaction {
                    slot: 201,
                    signature: bs58::encode([1u8; 64]).into_string(),
                    is_vote: true,
                    failed: false,
                    err: None,
                    fee: 5_000,
                    index: 0,
                    account_keys: vec!["TraderA".into()],
                    logs: vec![],
                    wire_base64: None,
                    commitment: StreamCommitment::Confirmed,
                },
            ),
            false,
        );
        let swap_sig = bs58::encode([2u8; 64]).into_string();
        state.stream_hub.ingest_event(
            StreamEvent::new(
                201,
                "holosol-test",
                StreamEventPayload::Transaction {
                    slot: 201,
                    signature: swap_sig.clone(),
                    is_vote: false,
                    failed: false,
                    err: None,
                    fee: 5_000,
                    index: 1,
                    account_keys: vec!["TraderA".into()],
                    logs: vec!["Program log: swap ok".into()],
                    wire_base64: None,
                    commitment: StreamCommitment::Confirmed,
                },
            ),
            false,
        );

        let upd_acct = tokio::time::timeout(Duration::from_secs(3), stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(upd_acct.filters, vec!["memcmp_pool"]);
        match upd_acct.update_oneof {
            Some(UpdateOneof::Account(a)) => {
                let info = a.account.unwrap();
                assert_eq!(a.slot, 201);
                assert_eq!(info.data, vec![0xCA, 0xFE, 0x42]);
            }
            other => panic!("expected Account update, got {other:?}"),
        }

        let upd_tx = tokio::time::timeout(Duration::from_secs(3), stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(upd_tx.filters, vec!["non_votes"]);
        match upd_tx.update_oneof {
            Some(UpdateOneof::Transaction(t)) => {
                let info = t.transaction.unwrap();
                assert!(!info.is_vote);
                assert_eq!(bs58::encode(&info.signature).into_string(), swap_sig);
            }
            other => panic!("expected Transaction update, got {other:?}"),
        }

        // Verify CRDT credit debits: 3 unary (3 cr) + 1 subscribe open (10 cr) + 1 started 64 KiB (1 cr) = 14 cr spent
        let remaining = state.tenants.get(&api_key).unwrap().credits;
        assert_eq!(remaining, 1_000 - 14);

        drop(req_tx);
        drop(stream);
        let _ = std::fs::remove_file(&state.cfg.state_path);
    }
}
