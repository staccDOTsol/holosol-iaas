//! Disk-backed LSM secondary index store (`fjall`) for Planes 2 & 3.
//!
//! Replaces 226–350+ GiB of in-RAM Agave secondary indexes with compressed NVMe LSM partitions:
//! - `accounts`:           pubkey(32) -> JSON AccountRecord
//! - `by_program`:         owner_program(32) || pubkey(32) -> []
//! - `by_token_owner`:     token_owner(32) || mint(32) || pubkey(32) -> token_program_flag(1)
//! - `by_token_delegate`:  delegate(32) || pubkey(32) -> []
//! - `by_token_mint`:      mint(32) || pubkey(32) -> amount_le(8)
//! - `tx_by_sig`:          sig_bytes -> JSON IndexedTx
//! - `sigs_by_addr`:       addr(32) || (!slot_be)(8) || (!tx_idx_be)(4) -> sig_utf8
//! - `blocks_by_slot`:     slot_be(8) -> JSON IndexedBlock

use crate::spl_parse::{SPL_TOKEN_2022_PROGRAM, parse_token_account};
use anyhow::Result;
use fjall::{Config, Keyspace, PartitionCreateOptions, PartitionHandle};
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAccount {
    pub pubkey: String,
    pub owner: String,
    pub lamports: u64,
    pub executable: bool,
    pub rent_epoch: u64,
    pub slot: u64,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredTransaction {
    pub signature: String,
    pub slot: u64,
    pub tx_index: u32,
    pub block_time: Option<i64>,
    pub err: Option<serde_json::Value>,
    pub fee: u64,
    pub wire_base64: String,
    pub account_keys: Vec<String>,
    pub meta: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredBlock {
    pub slot: u64,
    pub parent_slot: u64,
    pub blockhash: String,
    pub previous_blockhash: String,
    pub block_time: Option<i64>,
    pub block_height: Option<u64>,
    pub transaction_signatures: Vec<String>,
}

pub struct IndexStore {
    pub _keyspace: Keyspace,
    pub accounts: PartitionHandle,
    pub by_program: PartitionHandle,
    pub by_token_owner: PartitionHandle,
    pub by_token_delegate: PartitionHandle,
    pub by_token_mint: PartitionHandle,
    pub tx_by_sig: PartitionHandle,
    pub sigs_by_addr: PartitionHandle,
    pub blocks_by_slot: PartitionHandle,
    pub accounts_by_slot: PartitionHandle,
    pub highest_slot: AtomicU64,
    pub total_lamports: AtomicU64,
    pub total_accounts: AtomicU64,
}

impl IndexStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let keyspace = Config::new(path).open()?;
        let opts = PartitionCreateOptions::default;
        let accounts = keyspace.open_partition("accounts", opts())?;
        let by_program = keyspace.open_partition("by_program", opts())?;
        let by_token_owner = keyspace.open_partition("by_token_owner", opts())?;
        let by_token_delegate = keyspace.open_partition("by_token_delegate", opts())?;
        let by_token_mint = keyspace.open_partition("by_token_mint", opts())?;
        let tx_by_sig = keyspace.open_partition("tx_by_sig", opts())?;
        let sigs_by_addr = keyspace.open_partition("sigs_by_addr", opts())?;
        let blocks_by_slot = keyspace.open_partition("blocks_by_slot", opts())?;
        let accounts_by_slot = keyspace.open_partition("accounts_by_slot", opts())?;

        Ok(Self {
            _keyspace: keyspace,
            accounts,
            by_program,
            by_token_owner,
            by_token_delegate,
            by_token_mint,
            tx_by_sig,
            sigs_by_addr,
            blocks_by_slot,
            accounts_by_slot,
            highest_slot: AtomicU64::new(0),
            total_lamports: AtomicU64::new(0),
            total_accounts: AtomicU64::new(0),
        })
    }

    pub fn upsert_account(&self, acct: &StoredAccount) -> Result<()> {
        let pk = decode32(&acct.pubkey)?;
        let owner_bytes = decode32(&acct.owner)?;
        let new_data = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            &acct.data_base64,
        )
        .unwrap_or_default();

        // Remove stale secondary index entries if account already existed
        if let Some(prev_bytes) = self.accounts.get(pk)?
            && let Ok(prev) = serde_json::from_slice::<StoredAccount>(&prev_bytes)
        {
            if prev.slot > acct.slot {
                return Ok(()); // Ignore out-of-order older update
            }
            self.total_lamports
                .fetch_sub(prev.lamports.min(self.total_lamports.load(Ordering::Relaxed)), Ordering::Relaxed);
            self.total_accounts
                .fetch_sub(1u64.min(self.total_accounts.load(Ordering::Relaxed)), Ordering::Relaxed);

            if let Ok(prev_owner) = decode32(&prev.owner) {
                self.by_program.remove(concat2(&prev_owner, &pk))?;
            }
            let prev_data = base64::Engine::decode(
                &base64::engine::general_purpose::STANDARD,
                &prev.data_base64,
            )
            .unwrap_or_default();
            if let Some(tok) = parse_token_account(&prev.owner, &prev_data) {
                self.by_token_owner
                    .remove(concat3(&tok.owner, &tok.mint, &pk))?;
                self.by_token_mint.remove(concat2(&tok.mint, &pk))?;
                if let Some(del) = tok.delegate {
                    self.by_token_delegate.remove(concat2(&del, &pk))?;
                }
            }
        }

        self.highest_slot.fetch_max(acct.slot, Ordering::Relaxed);

        // Zero-lamport account = closed/purged on Solana
        if acct.lamports == 0 {
            self.accounts.remove(pk)?;
            return Ok(());
        }

        let serialized = serde_json::to_vec(acct)?;
        self.accounts.insert(pk, serialized)?;
        self.by_program.insert(concat2(&owner_bytes, &pk), [])?;
        self.accounts_by_slot.insert(concat_slot_pk(acct.slot, &pk), [])?;
        self.total_lamports
            .fetch_add(acct.lamports, Ordering::Relaxed);
        self.total_accounts.fetch_add(1, Ordering::Relaxed);

        if let Some(tok) = parse_token_account(&acct.owner, &new_data) {
            let prog_flag = if acct.owner == SPL_TOKEN_2022_PROGRAM {
                [1u8]
            } else {
                [0u8]
            };
            self.by_token_owner
                .insert(concat3(&tok.owner, &tok.mint, &pk), prog_flag)?;
            self.by_token_mint
                .insert(concat2(&tok.mint, &pk), tok.amount.to_le_bytes())?;
            if let Some(del) = tok.delegate {
                self.by_token_delegate.insert(concat2(&del, &pk), [])?;
            }
        }

        Ok(())
    }

    pub fn get_account(&self, pubkey_b58: &str) -> Result<Option<StoredAccount>> {
        let pk = decode32(pubkey_b58)?;
        let Some(raw) = self.accounts.get(pk)? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(&raw)?))
    }

    pub fn scan_program_accounts(
        &self,
        program_b58: &str,
        cursor_pubkey_b58: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<StoredAccount>, Option<String>)> {
        let prog = decode32(program_b58)?;
        let cursor_pk = cursor_pubkey_b58.and_then(|c| decode32(c).ok());

        let mut results = Vec::new();
        let mut next_cursor: Option<String> = None;

        for item in self.by_program.prefix(prog) {
            let (k, _) = item?;
            if k.len() != 64 {
                continue;
            }
            let pk: [u8; 32] = k[32..64].try_into().unwrap();
            if let Some(c) = cursor_pk
                && pk <= c
            {
                continue;
            }
            if results.len() >= limit {
                next_cursor = Some(bs58::encode(pk).into_string());
                break;
            }
            if let Some(raw) = self.accounts.get(pk)?
                && let Ok(acct) = serde_json::from_slice::<StoredAccount>(&raw)
            {
                results.push(acct);
            }
        }
        Ok((results, next_cursor))
    }

    pub fn scan_token_accounts_by_owner(
        &self,
        owner_b58: &str,
        mint_filter: Option<&str>,
        program_filter: Option<&str>,
    ) -> Result<Vec<StoredAccount>> {
        let owner = decode32(owner_b58)?;
        let prefix: Vec<u8> = if let Some(m) = mint_filter {
            concat2(&owner, &decode32(m)?).to_vec()
        } else {
            owner.to_vec()
        };

        let mut out = Vec::new();
        for item in self.by_token_owner.prefix(prefix) {
            let (k, v) = item?;
            if k.len() != 96 {
                continue;
            }
            if let Some(pf) = program_filter {
                let is_22 = v.first().copied().unwrap_or(0) == 1;
                if pf == SPL_TOKEN_2022_PROGRAM && !is_22 {
                    continue;
                }
                if pf != SPL_TOKEN_2022_PROGRAM && is_22 {
                    continue;
                }
            }
            let pk: [u8; 32] = k[64..96].try_into().unwrap();
            if let Some(raw) = self.accounts.get(pk)?
                && let Ok(acct) = serde_json::from_slice::<StoredAccount>(&raw)
            {
                out.push(acct);
            }
        }
        Ok(out)
    }

    pub fn scan_token_accounts_by_delegate(
        &self,
        delegate_b58: &str,
        mint_filter: Option<&str>,
        program_filter: Option<&str>,
    ) -> Result<Vec<StoredAccount>> {
        let del = decode32(delegate_b58)?;
        let mint_bytes = mint_filter.and_then(|m| decode32(m).ok());
        let mut out = Vec::new();
        for item in self.by_token_delegate.prefix(del) {
            let (k, _) = item?;
            if k.len() != 64 {
                continue;
            }
            let pk: [u8; 32] = k[32..64].try_into().unwrap();
            if let Some(raw) = self.accounts.get(pk)?
                && let Ok(acct) = serde_json::from_slice::<StoredAccount>(&raw)
            {
                if let Some(pf) = program_filter
                    && acct.owner != pf
                {
                    continue;
                }
                if let Some(mb) = mint_bytes {
                    let data = base64::Engine::decode(
                        &base64::engine::general_purpose::STANDARD,
                        &acct.data_base64,
                    )
                    .unwrap_or_default();
                    if data.len() < 32 || data[0..32] != mb {
                        continue;
                    }
                }
                out.push(acct);
            }
        }
        Ok(out)
    }

    pub fn token_largest_accounts(&self, mint_b58: &str, top_n: usize) -> Result<Vec<(String, u64)>> {
        let mint = decode32(mint_b58)?;
        let mut rows: Vec<(String, u64)> = Vec::new();
        for item in self.by_token_mint.prefix(mint) {
            let (k, v) = item?;
            if k.len() != 64 || v.len() != 8 {
                continue;
            }
            let pk = bs58::encode(&k[32..64]).into_string();
            let amt = u64::from_le_bytes(v[0..8].try_into().unwrap());
            rows.push((pk, amt));
        }
        rows.sort_by(|a, b| b.1.cmp(&a.1));
        rows.truncate(top_n);
        Ok(rows)
    }

    pub fn largest_accounts(&self, top_n: usize) -> Result<Vec<(String, u64)>> {
        let mut rows: Vec<(String, u64)> = Vec::new();
        for item in self.accounts.iter() {
            let (_, v) = item?;
            if let Ok(acct) = serde_json::from_slice::<StoredAccount>(&v) {
                rows.push((acct.pubkey, acct.lamports));
            }
        }
        rows.sort_by(|a, b| b.1.cmp(&a.1));
        rows.truncate(top_n);
        Ok(rows)
    }

    pub fn insert_transaction(&self, tx: &StoredTransaction) -> Result<()> {
        let serialized = serde_json::to_vec(tx)?;
        self.tx_by_sig.insert(tx.signature.as_bytes(), serialized)?;
        self.highest_slot.fetch_max(tx.slot, Ordering::Relaxed);

        let inv_slot = (!tx.slot).to_be_bytes();
        let inv_idx = (!tx.tx_index).to_be_bytes();
        for addr in &tx.account_keys {
            if let Ok(addr_bytes) = decode32(addr) {
                let mut k = [0u8; 44];
                k[0..32].copy_from_slice(&addr_bytes);
                k[32..40].copy_from_slice(&inv_slot);
                k[40..44].copy_from_slice(&inv_idx);
                self.sigs_by_addr.insert(k, tx.signature.as_bytes())?;
            }
        }
        Ok(())
    }

    pub fn get_transaction(&self, sig: &str) -> Result<Option<StoredTransaction>> {
        let Some(raw) = self.tx_by_sig.get(sig.as_bytes())? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(&raw)?))
    }

    pub fn signatures_for_address(
        &self,
        addr_b58: &str,
        limit: usize,
        before: Option<&str>,
        until: Option<&str>,
    ) -> Result<Vec<StoredTransaction>> {
        let addr = decode32(addr_b58)?;
        let mut passed_before = before.is_none();
        let mut out = Vec::new();

        for item in self.sigs_by_addr.prefix(addr) {
            let (_, v) = item?;
            let sig = String::from_utf8_lossy(&v).to_string();
            if !passed_before {
                if before == Some(sig.as_str()) {
                    passed_before = true;
                }
                continue;
            }
            if until == Some(sig.as_str()) {
                break;
            }
            if let Some(tx) = self.get_transaction(&sig)? {
                out.push(tx);
                if out.len() >= limit {
                    break;
                }
            }
        }
        Ok(out)
    }

    pub fn insert_block(&self, block: &StoredBlock) -> Result<()> {
        let key = block.slot.to_be_bytes();
        let val = serde_json::to_vec(block)?;
        self.blocks_by_slot.insert(key, val)?;
        self.highest_slot.fetch_max(block.slot, Ordering::Relaxed);
        Ok(())
    }

    pub fn get_block(&self, slot: u64) -> Result<Option<StoredBlock>> {
        let Some(raw) = self.blocks_by_slot.get(slot.to_be_bytes())? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(&raw)?))
    }

    pub fn accounts_for_slot(&self, slot: u64) -> Result<Vec<StoredAccount>> {
        let mut out = Vec::new();
        for item in self.accounts_by_slot.prefix(slot.to_be_bytes()) {
            let (k, _) = item?;
            if k.len() != 40 {
                continue;
            }
            let pk: [u8; 32] = k[8..40].try_into().unwrap();
            if let Some(raw) = self.accounts.get(pk)?
                && let Ok(acct) = serde_json::from_slice::<StoredAccount>(&raw)
            {
                out.push(acct);
            }
        }
        Ok(out)
    }

    pub fn lowest_block_slot(&self) -> Result<Option<u64>> {
        if let Some((k, _)) = self.blocks_by_slot.first_key_value()?
            && k.len() == 8
        {
            return Ok(Some(u64::from_be_bytes(k[0..8].try_into().unwrap())));
        }
        Ok(None)
    }
}

fn concat_slot_pk(slot: u64, pk: &[u8; 32]) -> [u8; 40] {
    let mut out = [0u8; 40];
    out[0..8].copy_from_slice(&slot.to_be_bytes());
    out[8..40].copy_from_slice(pk);
    out
}

fn decode32(b58: &str) -> Result<[u8; 32]> {
    let raw = bs58::decode(b58).into_vec()?;
    raw.try_into()
        .map_err(|_| anyhow::anyhow!("expected 32-byte base58 pubkey: {b58}"))
}

fn concat2(a: &[u8; 32], b: &[u8; 32]) -> [u8; 64] {
    let mut out = [0u8; 64];
    out[0..32].copy_from_slice(a);
    out[32..64].copy_from_slice(b);
    out
}

fn concat3(a: &[u8; 32], b: &[u8; 32], c: &[u8; 32]) -> [u8; 96] {
    let mut out = [0u8; 96];
    out[0..32].copy_from_slice(a);
    out[32..64].copy_from_slice(b);
    out[64..96].copy_from_slice(c);
    out
}
