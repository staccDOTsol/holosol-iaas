//! JSON-RPC 2.0 handlers for ALL 6 Agave-v5-removed scan methods + pagination + history + DAS.

use crate::{
    spl_parse::{parse_mint_account, parse_token_account},
    store::{IndexStore, StoredAccount},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use holo_common::rpc::{JsonRpcRequest, jsonrpc_error};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;

pub fn handle_indexer_rpc(store: &IndexStore, req: &JsonRpcRequest) -> Value {
    let slot = store.highest_slot.load(Ordering::Relaxed);
    match req.method.as_str() {
        "getProgramAccounts" => handle_get_program_accounts(store, req, slot, false),
        "getProgramAccountsV2" => handle_get_program_accounts(store, req, slot, true),
        "getTokenAccountsByOwner" => handle_token_accounts_by_owner(store, req, slot),
        "getTokenAccountsByDelegate" => handle_token_accounts_by_delegate(store, req, slot),
        "getTokenLargestAccounts" => handle_token_largest_accounts(store, req, slot),
        "getLargestAccounts" => handle_largest_accounts(store, req, slot),
        "getSupply" => handle_get_supply(store, req, slot),
        "getSignaturesForAddress" => handle_signatures_for_address(store, req),
        "getTransaction" => handle_get_transaction(store, req),
        "getBlock" => handle_get_block(store, req),
        "getAccountInfo" => handle_get_account_info(store, req, slot),
        "getAsset" => handle_get_asset(store, req),
        "getAssetsByOwner" => handle_get_assets_by_owner(store, req),
        "searchAssets" => handle_get_assets_by_owner(store, req),
        _ => jsonrpc_error(
            req.id.clone(),
            -32601,
            format!("Method not found on holo-indexer: {}", req.method),
        ),
    }
}

fn handle_get_account_info(store: &IndexStore, req: &JsonRpcRequest, slot: u64) -> Value {
    let Some(pubkey) = req.params.as_array().and_then(|a| a.first()).and_then(|v| v.as_str()) else {
        return jsonrpc_error(req.id.clone(), -32602, "missing pubkey param");
    };
    let encoding = req
        .params
        .as_array()
        .and_then(|a| a.get(1))
        .and_then(|c| c.get("encoding"))
        .and_then(|e| e.as_str())
        .unwrap_or("base64");
    match store.get_account(pubkey) {
        Ok(Some(acct)) => json!({
            "jsonrpc": "2.0",
            "id": req.id,
            "result": {
                "context": { "slot": slot },
                "value": format_account_json(&acct, encoding, None)
            }
        }),
        Ok(None) => json!({
            "jsonrpc": "2.0",
            "id": req.id,
            "result": { "context": { "slot": slot }, "value": null }
        }),
        Err(e) => jsonrpc_error(req.id.clone(), -32603, e.to_string()),
    }
}

fn handle_get_program_accounts(
    store: &IndexStore,
    req: &JsonRpcRequest,
    slot: u64,
    v2_paginated: bool,
) -> Value {
    let Some(program_id) = req
        .params
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
    else {
        return jsonrpc_error(req.id.clone(), -32602, "missing programId");
    };

    let cfg = req.params.as_array().and_then(|a| a.get(1));
    let encoding = cfg
        .and_then(|c| c.get("encoding"))
        .and_then(|v| v.as_str())
        .unwrap_or("base64");
    let with_context = cfg
        .and_then(|c| c.get("withContext"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let data_slice = cfg.and_then(|c| c.get("dataSlice")).and_then(|ds| {
        let offset = ds.get("offset")?.as_u64()? as usize;
        let length = ds.get("length")?.as_u64()? as usize;
        Some((offset, length))
    });
    let filters = cfg
        .and_then(|c| c.get("filters"))
        .and_then(|f| f.as_array())
        .cloned()
        .unwrap_or_default();

    let limit = cfg
        .and_then(|c| c.get("limit"))
        .and_then(|v| v.as_u64())
        .map(|l| l as usize)
        .unwrap_or(if v2_paginated { 1_000 } else { 50_000 });
    let cursor = cfg
        .and_then(|c| c.get("paginationKey"))
        .and_then(|v| v.as_str());

    // Pull a window large enough to satisfy post-filtering
    let scan_cap = (limit.saturating_mul(10)).min(250_000);
    let (candidates, raw_next) = match store.scan_program_accounts(program_id, cursor, scan_cap) {
        Ok(r) => r,
        Err(e) => return jsonrpc_error(req.id.clone(), -32602, e.to_string()),
    };

    let mut matched = Vec::new();
    let mut next_pagination_key: Option<String> = None;

    for acct in candidates {
        let raw_data = STANDARD.decode(&acct.data_base64).unwrap_or_default();
        if !matches_filters(&raw_data, &filters) {
            continue;
        }
        if matched.len() >= limit {
            next_pagination_key = Some(acct.pubkey.clone());
            break;
        }
        matched.push(json!({
            "pubkey": acct.pubkey,
            "account": format_account_json(&acct, encoding, data_slice),
        }));
    }
    if next_pagination_key.is_none() {
        next_pagination_key = raw_next;
    }

    if v2_paginated {
        return json!({
            "jsonrpc": "2.0",
            "id": req.id,
            "result": {
                "accounts": matched,
                "paginationKey": next_pagination_key,
                "context": { "slot": slot }
            }
        });
    }

    if with_context {
        json!({
            "jsonrpc": "2.0",
            "id": req.id,
            "result": { "context": { "slot": slot }, "value": matched }
        })
    } else {
        json!({ "jsonrpc": "2.0", "id": req.id, "result": matched })
    }
}

fn handle_token_accounts_by_owner(store: &IndexStore, req: &JsonRpcRequest, slot: u64) -> Value {
    let arr = req.params.as_array();
    let Some(owner) = arr.and_then(|a| a.first()).and_then(|v| v.as_str()) else {
        return jsonrpc_error(req.id.clone(), -32602, "missing owner pubkey");
    };
    let filter = arr.and_then(|a| a.get(1));
    let mint_filter = filter.and_then(|f| f.get("mint")).and_then(|v| v.as_str());
    let prog_filter = filter
        .and_then(|f| f.get("programId"))
        .and_then(|v| v.as_str());
    let encoding = arr
        .and_then(|a| a.get(2))
        .and_then(|c| c.get("encoding"))
        .and_then(|v| v.as_str())
        .unwrap_or("base64");

    match store.scan_token_accounts_by_owner(owner, mint_filter, prog_filter) {
        Ok(accts) => {
            let value: Vec<Value> = accts
                .into_iter()
                .map(|a| {
                    json!({
                        "pubkey": a.pubkey,
                        "account": format_account_json(&a, encoding, None),
                    })
                })
                .collect();
            json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": { "context": { "slot": slot }, "value": value }
            })
        }
        Err(e) => jsonrpc_error(req.id.clone(), -32602, e.to_string()),
    }
}

fn handle_token_accounts_by_delegate(store: &IndexStore, req: &JsonRpcRequest, slot: u64) -> Value {
    let arr = req.params.as_array();
    let Some(delegate) = arr.and_then(|a| a.first()).and_then(|v| v.as_str()) else {
        return jsonrpc_error(req.id.clone(), -32602, "missing delegate pubkey");
    };
    let filter = arr.and_then(|a| a.get(1));
    let mint_filter = filter.and_then(|f| f.get("mint")).and_then(|v| v.as_str());
    let prog_filter = filter
        .and_then(|f| f.get("programId"))
        .and_then(|v| v.as_str());
    let encoding = arr
        .and_then(|a| a.get(2))
        .and_then(|c| c.get("encoding"))
        .and_then(|v| v.as_str())
        .unwrap_or("base64");

    match store.scan_token_accounts_by_delegate(delegate, mint_filter, prog_filter) {
        Ok(accts) => {
            let value: Vec<Value> = accts
                .into_iter()
                .map(|a| {
                    json!({
                        "pubkey": a.pubkey,
                        "account": format_account_json(&a, encoding, None),
                    })
                })
                .collect();
            json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": { "context": { "slot": slot }, "value": value }
            })
        }
        Err(e) => jsonrpc_error(req.id.clone(), -32602, e.to_string()),
    }
}

fn handle_token_largest_accounts(store: &IndexStore, req: &JsonRpcRequest, slot: u64) -> Value {
    let Some(mint) = req
        .params
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
    else {
        return jsonrpc_error(req.id.clone(), -32602, "missing mint pubkey");
    };

    let decimals = store
        .get_account(mint)
        .ok()
        .flatten()
        .and_then(|m| {
            let bytes = STANDARD.decode(&m.data_base64).ok()?;
            parse_mint_account(&m.owner, &bytes).map(|pm| pm.decimals)
        })
        .unwrap_or(9);

    match store.token_largest_accounts(mint, 20) {
        Ok(rows) => {
            let value: Vec<Value> = rows
                .into_iter()
                .map(|(addr, amt)| {
                    let ui = (amt as f64) / 10f64.powi(decimals as i32);
                    json!({
                        "address": addr,
                        "amount": amt.to_string(),
                        "decimals": decimals,
                        "uiAmount": ui,
                        "uiAmountString": format!("{ui}"),
                    })
                })
                .collect();
            json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": { "context": { "slot": slot }, "value": value }
            })
        }
        Err(e) => jsonrpc_error(req.id.clone(), -32602, e.to_string()),
    }
}

fn handle_largest_accounts(store: &IndexStore, req: &JsonRpcRequest, slot: u64) -> Value {
    match store.largest_accounts(20) {
        Ok(rows) => {
            let value: Vec<Value> = rows
                .into_iter()
                .map(|(address, lamports)| json!({ "address": address, "lamports": lamports }))
                .collect();
            json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": { "context": { "slot": slot }, "value": value }
            })
        }
        Err(e) => jsonrpc_error(req.id.clone(), -32603, e.to_string()),
    }
}

fn handle_get_supply(store: &IndexStore, req: &JsonRpcRequest, slot: u64) -> Value {
    let total = store.total_lamports.load(Ordering::Relaxed);
    json!({
        "jsonrpc": "2.0",
        "id": req.id,
        "result": {
            "context": { "slot": slot },
            "value": {
                "total": total,
                "circulating": total,
                "nonCirculating": 0,
                "nonCirculatingAccounts": []
            }
        }
    })
}

fn handle_signatures_for_address(store: &IndexStore, req: &JsonRpcRequest) -> Value {
    let arr = req.params.as_array();
    let Some(addr) = arr.and_then(|a| a.first()).and_then(|v| v.as_str()) else {
        return jsonrpc_error(req.id.clone(), -32602, "missing address");
    };
    let cfg = arr.and_then(|a| a.get(1));
    let limit = cfg
        .and_then(|c| c.get("limit"))
        .and_then(|v| v.as_u64())
        .map(|l| l.min(1_000) as usize)
        .unwrap_or(1_000);
    let before = cfg.and_then(|c| c.get("before")).and_then(|v| v.as_str());
    let until = cfg.and_then(|c| c.get("until")).and_then(|v| v.as_str());

    match store.signatures_for_address(addr, limit, before, until) {
        Ok(txs) => {
            let rows: Vec<Value> = txs
                .into_iter()
                .map(|t| {
                    json!({
                        "signature": t.signature,
                        "slot": t.slot,
                        "err": t.err,
                        "memo": null,
                        "blockTime": t.block_time,
                        "confirmationStatus": "finalized"
                    })
                })
                .collect();
            json!({ "jsonrpc": "2.0", "id": req.id, "result": rows })
        }
        Err(e) => jsonrpc_error(req.id.clone(), -32602, e.to_string()),
    }
}

fn handle_get_transaction(store: &IndexStore, req: &JsonRpcRequest) -> Value {
    let Some(sig) = req
        .params
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
    else {
        return jsonrpc_error(req.id.clone(), -32602, "missing signature");
    };

    match store.get_transaction(sig) {
        Ok(Some(tx)) => json!({
            "jsonrpc": "2.0",
            "id": req.id,
            "result": {
                "slot": tx.slot,
                "blockTime": tx.block_time,
                "transaction": [tx.wire_base64, "base64"],
                "meta": tx.meta.unwrap_or_else(|| json!({
                    "err": tx.err,
                    "fee": tx.fee,
                    "status": if tx.err.is_none() { json!({"Ok": null}) } else { json!({"Err": tx.err}) }
                })),
                "version": "legacy"
            }
        }),
        Ok(None) => json!({ "jsonrpc": "2.0", "id": req.id, "result": null }),
        Err(e) => jsonrpc_error(req.id.clone(), -32603, e.to_string()),
    }
}

fn handle_get_block(store: &IndexStore, req: &JsonRpcRequest) -> Value {
    let Some(slot) = req
        .params
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_u64())
    else {
        return jsonrpc_error(req.id.clone(), -32602, "missing slot u64");
    };

    match store.get_block(slot) {
        Ok(Some(blk)) => {
            let mut txs = Vec::with_capacity(blk.transaction_signatures.len());
            for sig in &blk.transaction_signatures {
                if let Ok(Some(tx)) = store.get_transaction(sig) {
                    txs.push(json!({
                        "transaction": [tx.wire_base64, "base64"],
                        "meta": tx.meta.unwrap_or_else(|| json!({ "err": tx.err, "fee": tx.fee }))
                    }));
                }
            }
            json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": {
                    "blockHeight": blk.block_height.unwrap_or(blk.slot),
                    "blockTime": blk.block_time,
                    "blockhash": blk.blockhash,
                    "parentSlot": blk.parent_slot,
                    "previousBlockhash": blk.previous_blockhash,
                    "transactions": txs
                }
            })
        }
        Ok(None) => jsonrpc_error(req.id.clone(), -32007, format!("Slot {slot} not in archive")),
        Err(e) => jsonrpc_error(req.id.clone(), -32603, e.to_string()),
    }
}

/// DAS-compatible `getAsset` for SPL / Token-2022 mints and accounts.
fn handle_get_asset(store: &IndexStore, req: &JsonRpcRequest) -> Value {
    let id_str = req
        .params
        .get("id")
        .and_then(|v| v.as_str())
        .or_else(|| req.params.as_array().and_then(|a| a.first()).and_then(|v| v.as_str()));
    let Some(id_str) = id_str else {
        return jsonrpc_error(req.id.clone(), -32602, "missing params.id");
    };

    match store.get_account(id_str) {
        Ok(Some(acct)) => {
            let raw = STANDARD.decode(&acct.data_base64).unwrap_or_default();
            let mint_info = parse_mint_account(&acct.owner, &raw).map(|m| {
                json!({
                    "supply": m.supply,
                    "decimals": m.decimals,
                    "token_program": acct.owner,
                })
            });
            json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": {
                    "interface": if mint_info.is_some() { "FungibleToken" } else { "Custom" },
                    "id": acct.pubkey,
                    "ownership": { "owner": acct.owner },
                    "token_info": mint_info,
                    "lamports": acct.lamports,
                    "slot": acct.slot
                }
            })
        }
        Ok(None) => jsonrpc_error(req.id.clone(), -32000, format!("Asset {id_str} not found")),
        Err(e) => jsonrpc_error(req.id.clone(), -32603, e.to_string()),
    }
}

/// DAS-compatible `getAssetsByOwner` backed by our NVMe `by_token_owner` partition.
fn handle_get_assets_by_owner(store: &IndexStore, req: &JsonRpcRequest) -> Value {
    let owner = req
        .params
        .get("ownerAddress")
        .and_then(|v| v.as_str())
        .or_else(|| req.params.as_array().and_then(|a| a.first()).and_then(|v| v.as_str()));
    let Some(owner) = owner else {
        return jsonrpc_error(req.id.clone(), -32602, "missing ownerAddress");
    };

    match store.scan_token_accounts_by_owner(owner, None, None) {
        Ok(accts) => {
            let items: Vec<Value> = accts
                .into_iter()
                .filter_map(|a| {
                    let raw = STANDARD.decode(&a.data_base64).ok()?;
                    let tok = parse_token_account(&a.owner, &raw)?;
                    let mint_b58 = bs58::encode(tok.mint).into_string();
                    Some(json!({
                        "interface": "FungibleToken",
                        "id": mint_b58,
                        "tokenAccount": a.pubkey,
                        "token_info": {
                            "balance": tok.amount,
                            "token_program": a.owner,
                            "associated_token_address": a.pubkey
                        }
                    }))
                })
                .collect();
            json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "result": {
                    "total": items.len(),
                    "limit": 1000,
                    "page": 1,
                    "items": items
                }
            })
        }
        Err(e) => jsonrpc_error(req.id.clone(), -32602, e.to_string()),
    }
}

fn matches_filters(data: &[u8], filters: &[Value]) -> bool {
    for f in filters {
        if let Some(ds) = f.get("dataSize").and_then(|v| v.as_u64())
            && data.len() != ds as usize
        {
            return false;
        }
        if let Some(mc) = f.get("memcmp") {
            let offset = mc.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let bytes_str = mc.get("bytes").and_then(|v| v.as_str()).unwrap_or("");
            let enc = mc.get("encoding").and_then(|v| v.as_str()).unwrap_or("base58");
            let needle = if enc == "base64" {
                STANDARD.decode(bytes_str).unwrap_or_default()
            } else {
                bs58::decode(bytes_str).into_vec().unwrap_or_default()
            };
            if offset + needle.len() > data.len() || &data[offset..offset + needle.len()] != needle.as_slice() {
                return false;
            }
        }
    }
    true
}

fn format_account_json(
    acct: &StoredAccount,
    encoding: &str,
    data_slice: Option<(usize, usize)>,
) -> Value {
    let raw = STANDARD.decode(&acct.data_base64).unwrap_or_default();
    let space = raw.len();

    let data_field = if encoding == "jsonParsed"
        && let Some(tok) = parse_token_account(&acct.owner, &raw)
    {
        json!({
            "program": if tok.is_token_2022 { "spl-token-2022" } else { "spl-token" },
            "space": space,
            "parsed": {
                "type": "account",
                "info": {
                    "mint": bs58::encode(tok.mint).into_string(),
                    "owner": bs58::encode(tok.owner).into_string(),
                    "isNative": tok.is_native,
                    "state": match tok.state { 1 => "initialized", 2 => "frozen", _ => "uninitialized" },
                    "tokenAmount": {
                        "amount": tok.amount.to_string(),
                        "decimals": 9,
                        "uiAmountString": tok.amount.to_string()
                    }
                }
            }
        })
    } else {
        let sliced = if let Some((off, len)) = data_slice {
            let start = off.min(raw.len());
            let end = start.saturating_add(len).min(raw.len());
            &raw[start..end]
        } else {
            raw.as_slice()
        };
        if encoding == "base58" {
            json!([bs58::encode(sliced).into_string(), "base58"])
        } else {
            json!([STANDARD.encode(sliced), "base64"])
        }
    };

    json!({
        "lamports": acct.lamports,
        "owner": acct.owner,
        "data": data_field,
        "executable": acct.executable,
        "rentEpoch": acct.rent_epoch,
        "space": space
    })
}
