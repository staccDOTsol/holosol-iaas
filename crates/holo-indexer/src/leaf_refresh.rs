//! Read-through check of token-account answers against the leaf.
//!
//! The live feeder uses `programSubscribe`, which sends nothing when a token account is closed
//! (its owner leaves the token program) and nothing for changes missed while the socket was down.
//! So before answering `getTokenAccountsByOwner` / `getTokenAccountsByDelegate`, re-read the
//! accounts it would return, and their mints, from the leaf with `getMultipleAccounts`, and write
//! what the leaf says back into the index: closed accounts drop out, stale balances refresh, and
//! missing mints arrive so decimals come from the mint.

use crate::{
    spl_parse::parse_token_account,
    store::{IndexStore, StoredAccount},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use holo_common::rpc::JsonRpcRequest;
use serde_json::{Value, json};
use std::{collections::BTreeSet, time::Duration};
use tracing::warn;

const CHUNK: usize = 100;
pub const SYSTEM_PROGRAM: &str = "11111111111111111111111111111111";

/// Account keys (and their mints) that the token-account handlers would answer with.
pub fn keys_to_check(store: &IndexStore, req: &JsonRpcRequest) -> Vec<String> {
    let arr = req.params.as_array();
    let Some(subject) = arr.and_then(|a| a.first()).and_then(|v| v.as_str()) else {
        return vec![];
    };
    let filter = arr.and_then(|a| a.get(1));
    let mint = filter.and_then(|f| f.get("mint")).and_then(|v| v.as_str());
    let prog = filter.and_then(|f| f.get("programId")).and_then(|v| v.as_str());
    let accts = match req.method.as_str() {
        "getTokenAccountsByOwner" => store.scan_token_accounts_by_owner(subject, mint, prog),
        "getTokenAccountsByDelegate" => store.scan_token_accounts_by_delegate(subject, mint, prog),
        _ => return vec![],
    };
    let mut keys = BTreeSet::new();
    for a in accts.unwrap_or_default() {
        if let Ok(raw) = STANDARD.decode(&a.data_base64)
            && let Some(tok) = parse_token_account(&a.owner, &raw)
        {
            keys.insert(bs58::encode(tok.mint).into_string());
        }
        keys.insert(a.pubkey);
    }
    if let Some(m) = mint {
        keys.insert(m.to_string());
    }
    keys.into_iter().collect()
}

/// Turns one `getMultipleAccounts` (base64) result into index writes. A null entry is a closed
/// account: it is written with 0 lamports, which the store treats as a delete.
pub fn upserts_from_leaf(keys: &[String], result: &Value) -> Vec<StoredAccount> {
    let slot = result["context"]["slot"].as_u64().unwrap_or(0);
    let Some(values) = result["value"].as_array() else {
        return vec![];
    };
    if slot == 0 || values.len() != keys.len() {
        return vec![];
    }
    keys.iter()
        .zip(values)
        .map(|(k, v)| {
            if v.is_null() {
                StoredAccount {
                    pubkey: k.clone(),
                    owner: SYSTEM_PROGRAM.to_string(),
                    lamports: 0,
                    executable: false,
                    rent_epoch: 0,
                    slot,
                    data_base64: String::new(),
                }
            } else {
                StoredAccount {
                    pubkey: k.clone(),
                    owner: v["owner"].as_str().unwrap_or(SYSTEM_PROGRAM).to_string(),
                    lamports: v["lamports"].as_u64().unwrap_or(0),
                    executable: v["executable"].as_bool().unwrap_or(false),
                    rent_epoch: v["rentEpoch"].as_u64().unwrap_or(0),
                    slot,
                    data_base64: v["data"][0].as_str().unwrap_or("").to_string(),
                }
            }
        })
        .collect()
}

/// Re-reads `keys` from the leaf and writes the leaf's view into the index. Best effort: on any
/// error the index is left as it was and the handler answers from it.
pub async fn refresh(store: &IndexStore, http: &reqwest::Client, leaf_http: &str, keys: &[String]) {
    for chunk in keys.chunks(CHUNK) {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getMultipleAccounts",
            "params": [chunk, { "encoding": "base64", "commitment": "confirmed" }]
        });
        let resp = match http
            .post(leaf_http)
            .timeout(Duration::from_secs(5))
            .json(&body)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                warn!(error = %e, "leaf refresh request failed");
                return;
            }
        };
        let Ok(v) = resp.json::<Value>().await else {
            warn!("leaf refresh: unreadable response");
            return;
        };
        for acct in upserts_from_leaf(chunk, &v["result"]) {
            if let Err(e) = store.upsert_account(&acct) {
                warn!(pubkey = %acct.pubkey, error = %e, "leaf refresh upsert failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn null_entries_become_deletes_and_live_ones_carry_leaf_data() {
        let keys = vec!["A".to_string(), "B".to_string()];
        let result = json!({
            "context": { "slot": 42 },
            "value": [
                null,
                { "owner": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "lamports": 2039280,
                  "executable": false, "rentEpoch": 18446744073709551615u64, "data": ["AAAA", "base64"] }
            ]
        });
        let out = upserts_from_leaf(&keys, &result);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].pubkey, "A");
        assert_eq!(out[0].lamports, 0);
        assert_eq!(out[0].slot, 42);
        assert_eq!(out[1].lamports, 2039280);
        assert_eq!(out[1].data_base64, "AAAA");
    }

    #[test]
    fn mismatched_or_slotless_results_change_nothing() {
        let keys = vec!["A".to_string()];
        assert!(upserts_from_leaf(&keys, &json!({ "context": { "slot": 0 }, "value": [null] })).is_empty());
        assert!(upserts_from_leaf(&keys, &json!({ "context": { "slot": 5 }, "value": [] })).is_empty());
    }
}
