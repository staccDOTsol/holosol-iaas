//! Compact disk-backed E8 holographic EVM archive store.
//!
//! Stores EVM block headers, transactions, receipts, and `(address, slot_key) -> delta chain`
//! storage-slot state diffs on disk across:
//! - an append-only E8-protected WAL (`wal.e8log`) for immediate durability on Reth ExEx commits, and
//! - sealed holographic volumes (`volumes/vol_<id>_<start>_<end>.he8v`) using columnar storage-slot
//!   dictionary interning + 256-bit arithmetic/XOR delta chaining + E8 lane transforms + LZ4 +
//!   GF(256) dual-syndrome single-byte self-healing across every byte of the file.

use crate::e8_codec::{
    decode_gf256_codewords, e8_decode_block, e8_encode_block, encode_gf256_codewords,
    plain_lz4_size,
};
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        RwLock,
        atomic::{AtomicU64, Ordering},
    },
};

pub type Address = [u8; 20];
pub type B256 = [u8; 32];

const VOLUME_MAGIC: [u8; 4] = *b"HE8V";
const VOLUME_VERSION: u32 = 1;
const VOLUME_MANIFEST_RAW_LEN: usize = 80;
const VOLUME_MANIFEST_ENCODED_LEN: usize = 82; // 80 data + 2 GF(256) parity bytes

const WAL_FRAME_MAGIC: [u8; 4] = *b"HE8F";
const WAL_HEADER_RAW_LEN: usize = 8;
const WAL_HEADER_ENCODED_LEN: usize = 10; // 8 data + 2 GF(256) parity bytes

// ---------------------------------------------------------------------------
// Hex & U256 Helpers
// ---------------------------------------------------------------------------

pub fn encode_hex_prefixed(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

pub fn encode_u64_hex(v: u64) -> String {
    format!("0x{v:x}")
}

pub fn parse_hex_bytes(s: &str) -> Result<Vec<u8>> {
    let trimmed = s
        .trim()
        .strip_prefix("0x")
        .or_else(|| s.trim().strip_prefix("0X"))
        .unwrap_or(s.trim());
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let normalized = if trimmed.len() % 2 == 1 {
        format!("0{trimmed}")
    } else {
        trimmed.to_string()
    };
    hex::decode(&normalized).with_context(|| format!("invalid hex string: {s}"))
}

pub fn parse_address(s: &str) -> Result<Address> {
    let bytes = parse_hex_bytes(s)?;
    if bytes.len() != 20 {
        bail!("expected 20-byte address, got {} bytes ({s})", bytes.len());
    }
    let mut out = [0u8; 20];
    out.copy_from_slice(&bytes);
    Ok(out)
}

pub fn parse_b256(s: &str) -> Result<B256> {
    let bytes = parse_hex_bytes(s)?;
    if bytes.len() != 32 {
        bail!("expected 32-byte hash/word, got {} bytes ({s})", bytes.len());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// Parses a 0x-prefixed hex quantity or 32-byte slot key, left-padding shorter quantities to 32 bytes.
/// Matches Ethereum JSON-RPC `eth_getStorageAt` semantics where `"0x0"` == 32 zero bytes.
pub fn parse_b256_left_padded(s: &str) -> Result<B256> {
    let bytes = parse_hex_bytes(s)?;
    if bytes.len() > 32 {
        bail!("slot/word exceeds 32 bytes: {} bytes ({s})", bytes.len());
    }
    let mut out = [0u8; 32];
    let start = 32 - bytes.len();
    out[start..].copy_from_slice(&bytes);
    Ok(out)
}

pub fn parse_u64_hex_or_dec(s: &str) -> Result<u64> {
    let t = s.trim();
    if let Some(hex_part) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        if hex_part.is_empty() {
            return Ok(0);
        }
        u64::from_str_radix(hex_part, 16).with_context(|| format!("invalid hex u64: {s}"))
    } else {
        t.parse::<u64>()
            .with_context(|| format!("invalid decimal u64: {s}"))
    }
}

pub fn u256_from_u128(v: u128) -> B256 {
    let mut out = [0u8; 32];
    out[16..32].copy_from_slice(&v.to_be_bytes());
    out
}

pub fn u256_wrapping_add(a: B256, b: B256) -> B256 {
    let mut out = [0u8; 32];
    let mut carry: u16 = 0;
    for i in (0..32).rev() {
        let sum = a[i] as u16 + b[i] as u16 + carry;
        out[i] = (sum & 0xFF) as u8;
        carry = sum >> 8;
    }
    out
}

pub fn u256_wrapping_sub(a: B256, b: B256) -> B256 {
    let mut out = [0u8; 32];
    let mut borrow: i16 = 0;
    for i in (0..32).rev() {
        let diff = a[i] as i16 - b[i] as i16 - borrow;
        if diff < 0 {
            out[i] = (diff + 256) as u8;
            borrow = 1;
        } else {
            out[i] = diff as u8;
            borrow = 0;
        }
    }
    out
}

pub fn u256_xor(a: B256, b: B256) -> B256 {
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = a[i] ^ b[i];
    }
    out
}

fn strip_leading_zeros(v: &B256) -> &[u8] {
    let first_non_zero = v.iter().position(|&b| b != 0).unwrap_or(32);
    &v[first_non_zero..]
}

fn from_stripped_u256(bytes: &[u8]) -> Result<B256> {
    if bytes.len() > 32 {
        bail!("stripped u256 exceeds 32 bytes: {}", bytes.len());
    }
    let mut out = [0u8; 32];
    out[32 - bytes.len()..].copy_from_slice(bytes);
    Ok(out)
}

// ---------------------------------------------------------------------------
// Core EVM Archive Models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SlotKey {
    pub address: Address,
    pub slot: B256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockHeader {
    pub number: u64,
    pub hash: B256,
    pub parent_hash: B256,
    pub timestamp: u64,
    pub gas_used: u64,
    pub gas_limit: u64,
    pub base_fee_per_gas: Option<u64>,
    pub miner: Address,
    pub state_root: B256,
    pub transactions_root: B256,
    pub receipts_root: B256,
    pub extra_data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedTx {
    pub hash: B256,
    pub from: Address,
    pub to: Option<Address>,
    pub nonce: u64,
    pub value: B256,
    pub gas: u64,
    pub gas_price: u64,
    pub input: Vec<u8>,
    pub transaction_index: u64,
    pub tx_type: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedLog {
    pub address: Address,
    pub topics: Vec<B256>,
    pub data: Vec<u8>,
    pub log_index: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedReceipt {
    pub transaction_hash: B256,
    pub transaction_index: u64,
    pub block_hash: B256,
    pub block_number: u64,
    pub from: Address,
    pub to: Option<Address>,
    pub cumulative_gas_used: u64,
    pub gas_used: u64,
    pub effective_gas_price: u64,
    pub contract_address: Option<Address>,
    pub logs: Vec<ArchivedLog>,
    pub status: u8,
    pub tx_type: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageDiff {
    pub address: Address,
    pub slot: B256,
    pub old_value: Option<B256>,
    pub new_value: B256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedBlock {
    pub header: BlockHeader,
    pub transactions: Vec<ArchivedTx>,
    pub receipts: Vec<ArchivedReceipt>,
    pub storage_diffs: Vec<StorageDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VolumeCompactionReport {
    pub volume_id: u64,
    pub file_name: String,
    pub start_block: u64,
    pub end_block: u64,
    pub blocks_count: usize,
    pub txs_count: usize,
    pub receipts_count: usize,
    pub storage_diffs_count: usize,
    pub unique_storage_slots: usize,
    /// Canonical uncompressed binary size of blocks + receipts + flat storage diffs.
    pub raw_bytes: u64,
    /// Direct plain LZ4 baseline over the canonical binary sections.
    pub plain_lz4_bytes: u64,
    /// Actual serialized `.he8v` E8 holographic volume size on disk (including GF(256) parity).
    pub e8_archive_bytes: u64,
    /// Storage-diff-only breakdown for isolating ERC-20 / reserve delta-chain savings.
    pub storage_raw_bytes: u64,
    pub storage_plain_lz4_bytes: u64,
    pub storage_e8_bytes: u64,
    pub compression_ratio_vs_raw: f64,
    pub savings_vs_raw_pct: f64,
    pub savings_vs_lz4_pct: f64,
    pub storage_savings_vs_lz4_pct: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveStats {
    pub chain_id: u64,
    pub latest_block: Option<u64>,
    pub earliest_block: Option<u64>,
    pub blocks_archived: u64,
    pub pending_wal_blocks: usize,
    pub txs_archived: u64,
    pub receipts_archived: u64,
    pub storage_diffs_archived: u64,
    pub unique_storage_slots: usize,
    pub sealed_volumes_count: usize,
    pub total_raw_bytes: u64,
    pub total_plain_lz4_bytes: u64,
    pub total_e8_archive_bytes: u64,
    pub total_storage_raw_bytes: u64,
    pub total_storage_plain_lz4_bytes: u64,
    pub total_storage_e8_bytes: u64,
    pub compression_ratio_vs_raw: f64,
    pub savings_vs_raw_pct: f64,
    pub savings_vs_lz4_pct: f64,
    pub storage_savings_vs_lz4_pct: f64,
    pub healed_bytes_total: u64,
    pub bytecodes_cached: usize,
    pub bytecode_raw_bytes: u64,
    pub bytecode_e8_bytes: u64,
    pub evicted_volumes_total: u64,
    pub volumes: Vec<VolumeCompactionReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VolumeScrubReport {
    pub volume_id: u64,
    pub healed_bytes: usize,
    pub rewritten: bool,
}

#[derive(Debug, Clone)]
pub struct ArchiveConfig {
    pub chain_id: u64,
    /// Automatically compact pending WAL blocks into a sealed E8 volume once this threshold is met.
    /// Set to `0` to disable automatic compaction.
    pub auto_compact_blocks: usize,
}

impl Default for ArchiveConfig {
    fn default() -> Self {
        Self {
            chain_id: 1,
            auto_compact_blocks: 64,
        }
    }
}

// ---------------------------------------------------------------------------
// Compact Binary Serialization & Columnar Storage Delta-Chain Encoding
// ---------------------------------------------------------------------------

fn write_varint(out: &mut Vec<u8>, mut val: u64) {
    loop {
        let mut byte = (val & 0x7F) as u8;
        val >>= 7;
        if val != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if val == 0 {
            break;
        }
    }
}

struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn read_u8(&mut self) -> Result<u8> {
        if self.pos >= self.buf.len() {
            bail!("unexpected EOF reading u8");
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    fn read_u32_le(&mut self) -> Result<u32> {
        let b = self.read_fixed::<4>()?;
        Ok(u32::from_le_bytes(b))
    }

    fn read_u64_le(&mut self) -> Result<u64> {
        let b = self.read_fixed::<8>()?;
        Ok(u64::from_le_bytes(b))
    }

    fn read_varint(&mut self) -> Result<u64> {
        let mut res = 0u64;
        let mut shift = 0u32;
        loop {
            let b = self.read_u8()?;
            if shift >= 64 {
                bail!("varint overflow");
            }
            res |= ((b & 0x7F) as u64) << shift;
            if (b & 0x80) == 0 {
                return Ok(res);
            }
            shift += 7;
        }
    }

    fn read_fixed<const N: usize>(&mut self) -> Result<[u8; N]> {
        if self.pos + N > self.buf.len() {
            bail!("unexpected EOF reading {N} fixed bytes");
        }
        let mut out = [0u8; N];
        out.copy_from_slice(&self.buf[self.pos..self.pos + N]);
        self.pos += N;
        Ok(out)
    }

    fn read_slice(&mut self, len: usize) -> Result<&'a [u8]> {
        if self.pos + len > self.buf.len() {
            bail!("unexpected EOF reading {len} bytes");
        }
        let s = &self.buf[self.pos..self.pos + len];
        self.pos += len;
        Ok(s)
    }

    fn read_bytes_prefixed(&mut self) -> Result<Vec<u8>> {
        let len = self.read_varint()? as usize;
        Ok(self.read_slice(len)?.to_vec())
    }
}

fn write_bytes_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
    write_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn encode_header_and_txs(out: &mut Vec<u8>, header: &BlockHeader, txs: &[ArchivedTx]) {
    out.extend_from_slice(&header.number.to_le_bytes());
    out.extend_from_slice(&header.hash);
    out.extend_from_slice(&header.parent_hash);
    out.extend_from_slice(&header.timestamp.to_le_bytes());
    out.extend_from_slice(&header.gas_used.to_le_bytes());
    out.extend_from_slice(&header.gas_limit.to_le_bytes());
    match header.base_fee_per_gas {
        Some(fee) => {
            out.push(1);
            out.extend_from_slice(&fee.to_le_bytes());
        }
        None => out.push(0),
    }
    out.extend_from_slice(&header.miner);
    out.extend_from_slice(&header.state_root);
    out.extend_from_slice(&header.transactions_root);
    out.extend_from_slice(&header.receipts_root);
    write_bytes_prefixed(out, &header.extra_data);

    write_varint(out, txs.len() as u64);
    for tx in txs {
        out.extend_from_slice(&tx.hash);
        out.extend_from_slice(&tx.from);
        match tx.to {
            Some(to) => {
                out.push(1);
                out.extend_from_slice(&to);
            }
            None => out.push(0),
        }
        write_varint(out, tx.nonce);
        let stripped_val = strip_leading_zeros(&tx.value);
        out.push(stripped_val.len() as u8);
        out.extend_from_slice(stripped_val);
        write_varint(out, tx.gas);
        write_varint(out, tx.gas_price);
        write_bytes_prefixed(out, &tx.input);
        write_varint(out, tx.transaction_index);
        out.push(tx.tx_type);
    }
}

fn decode_header_and_txs(cur: &mut Cursor<'_>) -> Result<(BlockHeader, Vec<ArchivedTx>)> {
    let number = cur.read_u64_le()?;
    let hash = cur.read_fixed::<32>()?;
    let parent_hash = cur.read_fixed::<32>()?;
    let timestamp = cur.read_u64_le()?;
    let gas_used = cur.read_u64_le()?;
    let gas_limit = cur.read_u64_le()?;
    let base_fee_per_gas = if cur.read_u8()? != 0 {
        Some(cur.read_u64_le()?)
    } else {
        None
    };
    let miner = cur.read_fixed::<20>()?;
    let state_root = cur.read_fixed::<32>()?;
    let transactions_root = cur.read_fixed::<32>()?;
    let receipts_root = cur.read_fixed::<32>()?;
    let extra_data = cur.read_bytes_prefixed()?;

    let tx_count = cur.read_varint()? as usize;
    let mut txs = Vec::with_capacity(tx_count);
    for _ in 0..tx_count {
        let hash = cur.read_fixed::<32>()?;
        let from = cur.read_fixed::<20>()?;
        let to = if cur.read_u8()? != 0 {
            Some(cur.read_fixed::<20>()?)
        } else {
            None
        };
        let nonce = cur.read_varint()?;
        let val_len = cur.read_u8()? as usize;
        let value = from_stripped_u256(cur.read_slice(val_len)?)?;
        let gas = cur.read_varint()?;
        let gas_price = cur.read_varint()?;
        let input = cur.read_bytes_prefixed()?;
        let transaction_index = cur.read_varint()?;
        let tx_type = cur.read_u8()?;
        txs.push(ArchivedTx {
            hash,
            from,
            to,
            nonce,
            value,
            gas,
            gas_price,
            input,
            transaction_index,
            tx_type,
        });
    }

    Ok((
        BlockHeader {
            number,
            hash,
            parent_hash,
            timestamp,
            gas_used,
            gas_limit,
            base_fee_per_gas,
            miner,
            state_root,
            transactions_root,
            receipts_root,
            extra_data,
        },
        txs,
    ))
}

fn encode_blocks_section(blocks: &[CommittedBlock]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(blocks.len() as u32).to_le_bytes());
    for b in blocks {
        encode_header_and_txs(&mut out, &b.header, &b.transactions);
    }
    out
}

fn decode_blocks_section(data: &[u8]) -> Result<Vec<(BlockHeader, Vec<ArchivedTx>)>> {
    let mut cur = Cursor::new(data);
    let count = cur.read_u32_le()? as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(decode_header_and_txs(&mut cur)?);
    }
    Ok(out)
}

fn encode_receipt(out: &mut Vec<u8>, r: &ArchivedReceipt) {
    out.extend_from_slice(&r.transaction_hash);
    write_varint(out, r.transaction_index);
    out.extend_from_slice(&r.block_hash);
    write_varint(out, r.block_number);
    out.extend_from_slice(&r.from);
    match r.to {
        Some(to) => {
            out.push(1);
            out.extend_from_slice(&to);
        }
        None => out.push(0),
    }
    write_varint(out, r.cumulative_gas_used);
    write_varint(out, r.gas_used);
    write_varint(out, r.effective_gas_price);
    match r.contract_address {
        Some(ca) => {
            out.push(1);
            out.extend_from_slice(&ca);
        }
        None => out.push(0),
    }
    write_varint(out, r.logs.len() as u64);
    for log in &r.logs {
        out.extend_from_slice(&log.address);
        write_varint(out, log.topics.len() as u64);
        for t in &log.topics {
            out.extend_from_slice(t);
        }
        write_bytes_prefixed(out, &log.data);
        write_varint(out, log.log_index);
    }
    out.push(r.status);
    out.push(r.tx_type);
}

fn decode_receipt(cur: &mut Cursor<'_>) -> Result<ArchivedReceipt> {
    let transaction_hash = cur.read_fixed::<32>()?;
    let transaction_index = cur.read_varint()?;
    let block_hash = cur.read_fixed::<32>()?;
    let block_number = cur.read_varint()?;
    let from = cur.read_fixed::<20>()?;
    let to = if cur.read_u8()? != 0 {
        Some(cur.read_fixed::<20>()?)
    } else {
        None
    };
    let cumulative_gas_used = cur.read_varint()?;
    let gas_used = cur.read_varint()?;
    let effective_gas_price = cur.read_varint()?;
    let contract_address = if cur.read_u8()? != 0 {
        Some(cur.read_fixed::<20>()?)
    } else {
        None
    };
    let log_count = cur.read_varint()? as usize;
    let mut logs = Vec::with_capacity(log_count);
    for _ in 0..log_count {
        let address = cur.read_fixed::<20>()?;
        let topic_count = cur.read_varint()? as usize;
        let mut topics = Vec::with_capacity(topic_count);
        for _ in 0..topic_count {
            topics.push(cur.read_fixed::<32>()?);
        }
        let data = cur.read_bytes_prefixed()?;
        let log_index = cur.read_varint()?;
        logs.push(ArchivedLog {
            address,
            topics,
            data,
            log_index,
        });
    }
    let status = cur.read_u8()?;
    let tx_type = cur.read_u8()?;

    Ok(ArchivedReceipt {
        transaction_hash,
        transaction_index,
        block_hash,
        block_number,
        from,
        to,
        cumulative_gas_used,
        gas_used,
        effective_gas_price,
        contract_address,
        logs,
        status,
        tx_type,
    })
}

fn encode_receipts_section(blocks: &[CommittedBlock]) -> Vec<u8> {
    let total: usize = blocks.iter().map(|b| b.receipts.len()).sum();
    let mut out = Vec::new();
    out.extend_from_slice(&(total as u32).to_le_bytes());
    for b in blocks {
        for r in &b.receipts {
            encode_receipt(&mut out, r);
        }
    }
    out
}

fn decode_receipts_section(data: &[u8]) -> Result<Vec<ArchivedReceipt>> {
    let mut cur = Cursor::new(data);
    let count = cur.read_u32_le()? as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(decode_receipt(&mut cur)?);
    }
    Ok(out)
}

/// Canonical uncompressed flat binary representation of all storage diffs:
/// `[block_number: u64 LE, address: 20B, slot: 32B, new_value: 32B]` (92 bytes per diff).
/// Used both as WAL serialization and as the exact apples-to-apples raw/LZ4 baseline.
pub fn encode_flat_storage_diffs(blocks: &[CommittedBlock]) -> Vec<u8> {
    let total: usize = blocks.iter().map(|b| b.storage_diffs.len()).sum();
    let mut out = Vec::with_capacity(4 + total * 92);
    out.extend_from_slice(&(total as u32).to_le_bytes());
    for b in blocks {
        for d in &b.storage_diffs {
            out.extend_from_slice(&b.header.number.to_le_bytes());
            out.extend_from_slice(&d.address);
            out.extend_from_slice(&d.slot);
            out.extend_from_slice(&d.new_value);
        }
    }
    out
}

fn encode_single_committed_block(block: &CommittedBlock) -> Vec<u8> {
    let mut out = Vec::new();
    encode_header_and_txs(&mut out, &block.header, &block.transactions);
    write_varint(&mut out, block.receipts.len() as u64);
    for r in &block.receipts {
        encode_receipt(&mut out, r);
    }
    write_varint(&mut out, block.storage_diffs.len() as u64);
    for d in &block.storage_diffs {
        out.extend_from_slice(&d.address);
        out.extend_from_slice(&d.slot);
        match d.old_value {
            Some(old) => {
                out.push(1);
                out.extend_from_slice(&old);
            }
            None => out.push(0),
        }
        out.extend_from_slice(&d.new_value);
    }
    out
}

fn decode_single_committed_block(data: &[u8]) -> Result<CommittedBlock> {
    let mut cur = Cursor::new(data);
    let (header, transactions) = decode_header_and_txs(&mut cur)?;
    let receipt_count = cur.read_varint()? as usize;
    let mut receipts = Vec::with_capacity(receipt_count);
    for _ in 0..receipt_count {
        receipts.push(decode_receipt(&mut cur)?);
    }
    let diff_count = cur.read_varint()? as usize;
    let mut storage_diffs = Vec::with_capacity(diff_count);
    for _ in 0..diff_count {
        let address = cur.read_fixed::<20>()?;
        let slot = cur.read_fixed::<32>()?;
        let old_value = if cur.read_u8()? != 0 {
            Some(cur.read_fixed::<32>()?)
        } else {
            None
        };
        let new_value = cur.read_fixed::<32>()?;
        storage_diffs.push(StorageDiff {
            address,
            slot,
            old_value,
            new_value,
        });
    }
    Ok(CommittedBlock {
        header,
        transactions,
        receipts,
        storage_diffs,
    })
}

/// Encodes a single storage transition into `(tag, compact_bytes)`.
/// - Mode 0 (`0b00`): `new = prev + u256(bytes)` (positive arithmetic delta)
/// - Mode 1 (`0b01`): `new = prev - u256(bytes)` (negative arithmetic delta)
/// - Mode 2 (`0b10`): `new = prev ^ u256(bytes)` (XOR delta)
/// - Mode 3 (`0b11`): `new = u256(bytes)` (absolute checkpoint, leading zeros stripped)
fn encode_storage_delta_op(prev: Option<B256>, new_val: B256) -> (u8, Vec<u8>) {
    let abs_slice = strip_leading_zeros(&new_val);
    let Some(p) = prev else {
        return ((3u8 << 6) | (abs_slice.len() as u8), abs_slice.to_vec());
    };

    let pos = u256_wrapping_sub(new_val, p);
    let pos_s = strip_leading_zeros(&pos);

    let neg = u256_wrapping_sub(p, new_val);
    let neg_s = strip_leading_zeros(&neg);

    let xor = u256_xor(p, new_val);
    let xor_s = strip_leading_zeros(&xor);

    let mut best_mode = 0u8;
    let mut best_bytes = pos_s;

    if neg_s.len() < best_bytes.len() {
        best_mode = 1;
        best_bytes = neg_s;
    }
    if xor_s.len() < best_bytes.len() {
        best_mode = 2;
        best_bytes = xor_s;
    }
    if abs_slice.len() < best_bytes.len() {
        best_mode = 3;
        best_bytes = abs_slice;
    }

    ((best_mode << 6) | (best_bytes.len() as u8), best_bytes.to_vec())
}

fn decode_storage_delta_op(prev: Option<B256>, tag: u8, payload: &[u8]) -> Result<B256> {
    let mode = tag >> 6;
    let expected_len = (tag & 0x3F) as usize;
    if payload.len() != expected_len {
        bail!(
            "storage delta op length mismatch: tag={expected_len}, actual={}",
            payload.len()
        );
    }
    let val = from_stripped_u256(payload)?;
    match mode {
        0 => Ok(u256_wrapping_add(prev.unwrap_or([0u8; 32]), val)),
        1 => Ok(u256_wrapping_sub(prev.unwrap_or([0u8; 32]), val)),
        2 => Ok(u256_xor(prev.unwrap_or([0u8; 32]), val)),
        3 => Ok(val),
        _ => unreachable!(),
    }
}

/// Columnar storage delta-chain representation stored inside a sealed volume.
#[derive(Debug, Clone)]
struct DecodedStoragePack {
    /// For each unique `(address, slot)`, chronologically sorted `(block_number, full_value)` writes.
    chains: BTreeMap<SlotKey, Vec<(u64, B256)>>,
}

/// Builds the columnar delta-chained storage pack for a batch of blocks.
/// Groups diffs by `(address, slot)`, deduplicates contract addresses, delta-encodes block numbers,
/// and applies compact 256-bit arithmetic/XOR delta chaining per slot.
fn encode_columnar_storage_pack(
    start_block: u64,
    blocks: &[CommittedBlock],
) -> (Vec<u8>, BTreeMap<SlotKey, (u64, u64)>) {
    // Consolidate writes per (SlotKey, block_number) keeping final post-block value.
    let mut per_slot: BTreeMap<SlotKey, BTreeMap<u64, B256>> = BTreeMap::new();
    for b in blocks {
        for d in &b.storage_diffs {
            per_slot
                .entry(SlotKey {
                    address: d.address,
                    slot: d.slot,
                })
                .or_default()
                .insert(b.header.number, d.new_value);
        }
    }

    // Deduplicate contract addresses.
    let mut unique_addrs: Vec<Address> = Vec::new();
    let mut addr_to_idx: HashMap<Address, u32> = HashMap::new();
    for key in per_slot.keys() {
        if !addr_to_idx.contains_key(&key.address) {
            let idx = unique_addrs.len() as u32;
            unique_addrs.push(key.address);
            addr_to_idx.insert(key.address, idx);
        }
    }

    let mut addr_idx_col = Vec::new();
    let mut slot_keys_col = Vec::with_capacity(per_slot.len() * 32);
    let mut chain_lens_col = Vec::new();
    let mut block_deltas_col = Vec::new();
    let mut tags_col = Vec::new();
    let mut magnitudes_col = Vec::new();
    let mut slot_block_spans: BTreeMap<SlotKey, (u64, u64)> = BTreeMap::new();

    for (key, writes) in &per_slot {
        let a_idx = addr_to_idx[&key.address];
        write_varint(&mut addr_idx_col, a_idx as u64);
        slot_keys_col.extend_from_slice(&key.slot);
        write_varint(&mut chain_lens_col, writes.len() as u64);

        let mut prev_block = start_block;
        let mut prev_val: Option<B256> = None;
        let mut first_b = u64::MAX;
        let mut last_b = 0u64;

        for (&blk, &val) in writes {
            first_b = first_b.min(blk);
            last_b = last_b.max(blk);
            let b_delta = blk.saturating_sub(prev_block);
            write_varint(&mut block_deltas_col, b_delta);
            prev_block = blk;

            let (tag, mag) = encode_storage_delta_op(prev_val, val);
            tags_col.push(tag);
            magnitudes_col.extend_from_slice(&mag);
            prev_val = Some(val);
        }
        slot_block_spans.insert(*key, (first_b, last_b));
    }

    let mut out = Vec::new();
    out.extend_from_slice(&start_block.to_le_bytes());
    out.extend_from_slice(&(unique_addrs.len() as u32).to_le_bytes());
    for a in &unique_addrs {
        out.extend_from_slice(a);
    }
    out.extend_from_slice(&(per_slot.len() as u32).to_le_bytes());
    write_bytes_prefixed(&mut out, &addr_idx_col);
    out.extend_from_slice(&slot_keys_col);
    write_bytes_prefixed(&mut out, &chain_lens_col);
    write_bytes_prefixed(&mut out, &block_deltas_col);
    write_bytes_prefixed(&mut out, &tags_col);
    write_bytes_prefixed(&mut out, &magnitudes_col);

    (out, slot_block_spans)
}

fn decode_columnar_storage_pack(data: &[u8]) -> Result<DecodedStoragePack> {
    let mut cur = Cursor::new(data);
    let start_block = cur.read_u64_le()?;
    let addr_count = cur.read_u32_le()? as usize;
    let mut addrs = Vec::with_capacity(addr_count);
    for _ in 0..addr_count {
        addrs.push(cur.read_fixed::<20>()?);
    }

    let slot_count = cur.read_u32_le()? as usize;
    let addr_idx_bytes = cur.read_bytes_prefixed()?;
    let mut addr_idx_cur = Cursor::new(&addr_idx_bytes);

    let mut keys = Vec::with_capacity(slot_count);
    let slot_keys_raw = cur.read_slice(slot_count * 32)?;
    for i in 0..slot_count {
        let a_idx = addr_idx_cur.read_varint()? as usize;
        let address = *addrs
            .get(a_idx)
            .ok_or_else(|| anyhow!("invalid address index {a_idx}"))?;
        let mut slot = [0u8; 32];
        slot.copy_from_slice(&slot_keys_raw[i * 32..(i + 1) * 32]);
        keys.push(SlotKey { address, slot });
    }

    let chain_lens_bytes = cur.read_bytes_prefixed()?;
    let block_deltas_bytes = cur.read_bytes_prefixed()?;
    let tags_bytes = cur.read_bytes_prefixed()?;
    let magnitudes_bytes = cur.read_bytes_prefixed()?;

    let mut len_cur = Cursor::new(&chain_lens_bytes);
    let mut blk_cur = Cursor::new(&block_deltas_bytes);
    let mut tag_pos = 0usize;
    let mut mag_pos = 0usize;

    let mut chains = BTreeMap::new();
    for key in keys {
        let count = len_cur.read_varint()? as usize;
        let mut entries = Vec::with_capacity(count);
        let mut cur_block = start_block;
        let mut prev_val: Option<B256> = None;

        for _ in 0..count {
            let b_delta = blk_cur.read_varint()?;
            cur_block = cur_block
                .checked_add(b_delta)
                .ok_or_else(|| anyhow!("block delta overflow"))?;
            if tag_pos >= tags_bytes.len() {
                bail!("unexpected EOF in storage delta tags");
            }
            let tag = tags_bytes[tag_pos];
            tag_pos += 1;
            let mag_len = (tag & 0x3F) as usize;
            if mag_pos + mag_len > magnitudes_bytes.len() {
                bail!("unexpected EOF in storage delta magnitudes");
            }
            let val = decode_storage_delta_op(
                prev_val,
                tag,
                &magnitudes_bytes[mag_pos..mag_pos + mag_len],
            )?;
            mag_pos += mag_len;
            prev_val = Some(val);
            entries.push((cur_block, val));
        }

        chains.insert(key, entries);
    }

    Ok(DecodedStoragePack { chains })
}

// ---------------------------------------------------------------------------
// Sealed Volume File Manifest (80 raw bytes -> 82 GF(256)-protected bytes)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct VolumeManifest {
    start_block: u64,
    end_block: u64,
    blocks_e8_len: u64,
    receipts_e8_len: u64,
    storage_e8_len: u64,
    raw_bytes: u64,
    plain_lz4_bytes: u64,
    storage_raw_bytes: u64,
    storage_plain_lz4_bytes: u64,
}

impl VolumeManifest {
    fn encode_protected(&self) -> Vec<u8> {
        let mut raw = Vec::with_capacity(VOLUME_MANIFEST_RAW_LEN);
        raw.extend_from_slice(&VOLUME_MAGIC);
        raw.extend_from_slice(&VOLUME_VERSION.to_le_bytes());
        raw.extend_from_slice(&self.start_block.to_le_bytes());
        raw.extend_from_slice(&self.end_block.to_le_bytes());
        raw.extend_from_slice(&self.blocks_e8_len.to_le_bytes());
        raw.extend_from_slice(&self.receipts_e8_len.to_le_bytes());
        raw.extend_from_slice(&self.storage_e8_len.to_le_bytes());
        raw.extend_from_slice(&self.raw_bytes.to_le_bytes());
        raw.extend_from_slice(&self.plain_lz4_bytes.to_le_bytes());
        raw.extend_from_slice(&self.storage_raw_bytes.to_le_bytes());
        raw.extend_from_slice(&self.storage_plain_lz4_bytes.to_le_bytes());
        debug_assert_eq!(raw.len(), VOLUME_MANIFEST_RAW_LEN);
        let encoded = encode_gf256_codewords(&raw);
        debug_assert_eq!(encoded.len(), VOLUME_MANIFEST_ENCODED_LEN);
        encoded
    }

    fn decode_protected(encoded: &[u8]) -> Result<(Self, usize)> {
        if encoded.len() != VOLUME_MANIFEST_ENCODED_LEN {
            bail!(
                "manifest length mismatch: expected {VOLUME_MANIFEST_ENCODED_LEN}, got {}",
                encoded.len()
            );
        }
        let (raw, healed) = decode_gf256_codewords(encoded)?;
        if raw.len() != VOLUME_MANIFEST_RAW_LEN {
            bail!("decoded manifest length mismatch");
        }
        if raw[0..4] != VOLUME_MAGIC {
            bail!("invalid sealed volume magic");
        }
        let version = u32::from_le_bytes(raw[4..8].try_into()?);
        if version != VOLUME_VERSION {
            bail!("unsupported sealed volume version: {version}");
        }
        let rd = |off: usize| -> u64 {
            u64::from_le_bytes([
                raw[off],
                raw[off + 1],
                raw[off + 2],
                raw[off + 3],
                raw[off + 4],
                raw[off + 5],
                raw[off + 6],
                raw[off + 7],
            ])
        };
        Ok((
            Self {
                start_block: rd(8),
                end_block: rd(16),
                blocks_e8_len: rd(24),
                receipts_e8_len: rd(32),
                storage_e8_len: rd(40),
                raw_bytes: rd(48),
                plain_lz4_bytes: rd(56),
                storage_raw_bytes: rd(64),
                storage_plain_lz4_bytes: rd(72),
            },
            healed,
        ))
    }

    fn blocks_offset(&self) -> u64 {
        VOLUME_MANIFEST_ENCODED_LEN as u64
    }

    fn receipts_offset(&self) -> u64 {
        self.blocks_offset() + self.blocks_e8_len
    }

    fn storage_offset(&self) -> u64 {
        self.receipts_offset() + self.receipts_e8_len
    }

    fn total_file_len(&self) -> u64 {
        self.storage_offset() + self.storage_e8_len
    }
}

#[derive(Debug, Clone)]
struct VolumeMeta {
    path: PathBuf,
    report: VolumeCompactionReport,
}

#[derive(Debug, Clone, Copy)]
struct SlotVolumeRef {
    volume_id: u64,
    first_block: u64,
    last_block: u64,
}

struct StoreInner {
    pending_blocks: BTreeMap<u64, CommittedBlock>,
    /// Index of uncompacted WAL writes per slot: `SlotKey -> BTreeMap<block_number, B256>`.
    pending_slot_history: HashMap<SlotKey, BTreeMap<u64, B256>>,
    /// Sealed volumes indexed by `volume_id`.
    volumes: BTreeMap<u64, VolumeMeta>,
    /// `block_number -> volume_id` for blocks already sealed into volumes.
    block_to_volume: BTreeMap<u64, u64>,
    /// `block_hash -> block_number` across both sealed volumes and pending WAL.
    block_hash_to_number: HashMap<B256, u64>,
    /// `tx_hash -> block_number` across both sealed volumes and pending WAL.
    tx_to_block: HashMap<B256, u64>,
    /// `SlotKey -> list of sealed volumes touching this slot`.
    slot_to_volumes: HashMap<SlotKey, Vec<SlotVolumeRef>>,
    /// Permanent E8-persisted contract bytecodes (`address -> bytecode`).
    bytecodes: HashMap<Address, Vec<u8>>,
    bytecode_raw_bytes: u64,
    bytecode_e8_bytes: u64,
    next_volume_id: u64,
}

/// Disk-backed E8 holographic EVM archive store.
pub struct HoloEvmArchive {
    data_dir: PathBuf,
    volumes_dir: PathBuf,
    wal_path: PathBuf,
    bytecode_log_path: PathBuf,
    config: ArchiveConfig,
    inner: RwLock<StoreInner>,
    latest_block_atomic: AtomicU64,
    has_blocks_atomic: std::sync::atomic::AtomicBool,
    healed_bytes_total: AtomicU64,
    max_disk_bytes: AtomicU64,
    max_sealed_volumes: AtomicU64,
    evicted_volumes_total: AtomicU64,
}

impl HoloEvmArchive {
    /// Opens or initializes an E8 holographic EVM archive directory, loading sealed volumes
    /// and replaying any uncompacted WAL frames (automatically healing single-byte bit-flips).
    pub fn open(data_dir: impl AsRef<Path>, config: ArchiveConfig) -> Result<Self> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let volumes_dir = data_dir.join("volumes");
        let wal_path = data_dir.join("wal.e8log");
        let bytecode_log_path = data_dir.join("bytecode.e8log");
        fs::create_dir_all(&volumes_dir)
            .with_context(|| format!("create archive dir {}", volumes_dir.display()))?;

        let archive = Self {
            data_dir,
            volumes_dir,
            wal_path,
            bytecode_log_path,
            config,
            inner: RwLock::new(StoreInner {
                pending_blocks: BTreeMap::new(),
                pending_slot_history: HashMap::new(),
                volumes: BTreeMap::new(),
                block_to_volume: BTreeMap::new(),
                block_hash_to_number: HashMap::new(),
                tx_to_block: HashMap::new(),
                slot_to_volumes: HashMap::new(),
                bytecodes: HashMap::new(),
                bytecode_raw_bytes: 0,
                bytecode_e8_bytes: 0,
                next_volume_id: 1,
            }),
            latest_block_atomic: AtomicU64::new(0),
            has_blocks_atomic: std::sync::atomic::AtomicBool::new(false),
            healed_bytes_total: AtomicU64::new(0),
            max_disk_bytes: AtomicU64::new(0),
            max_sealed_volumes: AtomicU64::new(0),
            evicted_volumes_total: AtomicU64::new(0),
        };

        archive.reload_from_disk()?;
        Ok(archive)
    }

    /// Configures rolling E8-LZ4 disk/volume retention bounds (`0` = unlimited).
    pub fn set_retention_limits(&self, max_disk_bytes: u64, max_sealed_volumes: usize) {
        self.max_disk_bytes.store(max_disk_bytes, Ordering::Relaxed);
        self.max_sealed_volumes
            .store(max_sealed_volumes as u64, Ordering::Relaxed);
    }

    /// Returns total E8 bytes on disk across sealed volumes + persisted bytecode log.
    pub fn total_archive_disk_bytes(&self) -> u64 {
        let guard = self.inner.read().expect("store rwlock poisoned");
        let vol_bytes: u64 = guard
            .volumes
            .values()
            .map(|m| m.report.e8_archive_bytes)
            .sum();
        vol_bytes + guard.bytecode_e8_bytes
    }

    /// Permanently persists immutable contract bytecode in the E8-LZ4 + GF(256) bytecode log.
    pub fn put_code(&self, address: Address, code: Vec<u8>) -> Result<bool> {
        {
            let guard = self.inner.read().expect("store rwlock poisoned");
            if let Some(existing) = guard.bytecodes.get(&address)
                && existing == &code
            {
                return Ok(false);
            }
        }
        let mut raw = Vec::with_capacity(20 + code.len());
        raw.extend_from_slice(&address);
        raw.extend_from_slice(&code);
        let e8_frame = e8_encode_block(&raw);

        let mut hdr_raw = [0u8; WAL_HEADER_RAW_LEN];
        hdr_raw[0..4].copy_from_slice(&WAL_FRAME_MAGIC);
        hdr_raw[4..8].copy_from_slice(&(e8_frame.len() as u32).to_le_bytes());
        let hdr_enc = encode_gf256_codewords(&hdr_raw);

        let mut guard = self.inner.write().expect("store rwlock poisoned");
        if let Some(existing) = guard.bytecodes.get(&address)
            && existing == &code
        {
            return Ok(false);
        }
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.bytecode_log_path)
            .with_context(|| format!("open bytecode log {}", self.bytecode_log_path.display()))?;
        f.write_all(&hdr_enc)?;
        f.write_all(&e8_frame)?;
        f.flush()?;

        guard.bytecode_raw_bytes += raw.len() as u64;
        guard.bytecode_e8_bytes += (hdr_enc.len() + e8_frame.len()) as u64;
        guard.bytecodes.insert(address, code);
        Ok(true)
    }

    /// Reads permanently cached contract bytecode in `<0.1 ms` from RAM.
    pub fn get_code(&self, address: Address) -> Option<Vec<u8>> {
        let guard = self.inner.read().expect("store rwlock poisoned");
        guard.bytecodes.get(&address).cloned()
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn chain_id(&self) -> u64 {
        self.config.chain_id
    }

    pub fn healed_bytes_total(&self) -> u64 {
        self.healed_bytes_total.load(Ordering::Relaxed)
    }

    /// Commits a Reth ExEx block (header, txs, receipts, storage diffs) durably to the E8 WAL.
    /// Automatically compacts a sealed holographic volume if `auto_compact_blocks` is reached.
    pub fn commit_block(&self, block: CommittedBlock) -> Result<Option<VolumeCompactionReport>> {
        let wal_payload = encode_single_committed_block(&block);
        let e8_frame = e8_encode_block(&wal_payload);

        let mut hdr_raw = [0u8; WAL_HEADER_RAW_LEN];
        hdr_raw[0..4].copy_from_slice(&WAL_FRAME_MAGIC);
        hdr_raw[4..8].copy_from_slice(&(e8_frame.len() as u32).to_le_bytes());
        let hdr_enc = encode_gf256_codewords(&hdr_raw);
        debug_assert_eq!(hdr_enc.len(), WAL_HEADER_ENCODED_LEN);

        let should_compact = {
            let mut guard = self.inner.write().expect("store rwlock poisoned");

            let mut wal = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.wal_path)
                .with_context(|| format!("open WAL {}", self.wal_path.display()))?;
            wal.write_all(&hdr_enc)?;
            wal.write_all(&e8_frame)?;
            wal.flush()?;

            let block_num = block.header.number;
            guard.block_hash_to_number.insert(block.header.hash, block_num);
            for tx in &block.transactions {
                guard.tx_to_block.insert(tx.hash, block_num);
            }
            for r in &block.receipts {
                guard.tx_to_block.insert(r.transaction_hash, block_num);
            }
            for d in &block.storage_diffs {
                guard
                    .pending_slot_history
                    .entry(SlotKey {
                        address: d.address,
                        slot: d.slot,
                    })
                    .or_default()
                    .insert(block_num, d.new_value);
            }
            guard.pending_blocks.insert(block_num, block);
            self.latest_block_atomic
                .fetch_max(block_num, Ordering::Relaxed);
            self.has_blocks_atomic.store(true, Ordering::Release);

            self.config.auto_compact_blocks > 0
                && guard.pending_blocks.len() >= self.config.auto_compact_blocks
        };

        if should_compact {
            self.compact_sealed_volume()
        } else {
            Ok(None)
        }
    }

    /// Compacts all pending WAL blocks into an immutable, self-healing `.he8v` sealed volume
    /// on disk and returns exact compression telemetry vs raw and plain LZ4.
    pub fn compact_sealed_volume(&self) -> Result<Option<VolumeCompactionReport>> {
        let mut guard = self.inner.write().expect("store rwlock poisoned");
        if guard.pending_blocks.is_empty() {
            return Ok(None);
        }

        let blocks: Vec<CommittedBlock> = guard.pending_blocks.values().cloned().collect();
        let start_block = blocks.first().expect("non-empty").header.number;
        let end_block = blocks.last().expect("non-empty").header.number;
        let volume_id = guard.next_volume_id;

        // 1. Build canonical binary sections & measure exact honest raw + plain-LZ4 baselines.
        let blocks_raw = encode_blocks_section(&blocks);
        let receipts_raw = encode_receipts_section(&blocks);
        let flat_storage_raw = encode_flat_storage_diffs(&blocks);

        let storage_raw_bytes = flat_storage_raw.len() as u64;
        let storage_plain_lz4_bytes = plain_lz4_size(&flat_storage_raw) as u64;
        let raw_bytes = (blocks_raw.len() + receipts_raw.len() + flat_storage_raw.len()) as u64;
        let plain_lz4_bytes = (plain_lz4_size(&blocks_raw)
            + plain_lz4_size(&receipts_raw)
            + storage_plain_lz4_bytes as usize) as u64;

        // 2. Build Holosol E8 holographic delta-chained packs with GF(256) self-healing.
        let blocks_e8 = e8_encode_block(&blocks_raw);
        let receipts_e8 = e8_encode_block(&receipts_raw);
        let (columnar_storage_raw, slot_spans) =
            encode_columnar_storage_pack(start_block, &blocks);
        let storage_e8 = e8_encode_block(&columnar_storage_raw);

        let manifest = VolumeManifest {
            start_block,
            end_block,
            blocks_e8_len: blocks_e8.len() as u64,
            receipts_e8_len: receipts_e8.len() as u64,
            storage_e8_len: storage_e8.len() as u64,
            raw_bytes,
            plain_lz4_bytes,
            storage_raw_bytes,
            storage_plain_lz4_bytes,
        };
        let manifest_enc = manifest.encode_protected();

        let file_name = format!("vol_{volume_id:06}_{start_block:010}_{end_block:010}.he8v");
        let vol_path = self.volumes_dir.join(&file_name);
        let tmp_path = self.volumes_dir.join(format!("{file_name}.tmp"));

        {
            let mut f = File::create(&tmp_path)
                .with_context(|| format!("create volume tmp {}", tmp_path.display()))?;
            f.write_all(&manifest_enc)?;
            f.write_all(&blocks_e8)?;
            f.write_all(&receipts_e8)?;
            f.write_all(&storage_e8)?;
            f.sync_all()?;
        }
        fs::rename(&tmp_path, &vol_path)
            .with_context(|| format!("commit volume {}", vol_path.display()))?;

        let e8_archive_bytes = fs::metadata(&vol_path)?.len();
        debug_assert_eq!(e8_archive_bytes, manifest.total_file_len());
        let storage_e8_bytes = storage_e8.len() as u64;

        let txs_count: usize = blocks.iter().map(|b| b.transactions.len()).sum();
        let receipts_count: usize = blocks.iter().map(|b| b.receipts.len()).sum();
        let storage_diffs_count: usize = blocks.iter().map(|b| b.storage_diffs.len()).sum();

        let report = VolumeCompactionReport {
            volume_id,
            file_name,
            start_block,
            end_block,
            blocks_count: blocks.len(),
            txs_count,
            receipts_count,
            storage_diffs_count,
            unique_storage_slots: slot_spans.len(),
            raw_bytes,
            plain_lz4_bytes,
            e8_archive_bytes,
            storage_raw_bytes,
            storage_plain_lz4_bytes,
            storage_e8_bytes,
            compression_ratio_vs_raw: ratio(raw_bytes, e8_archive_bytes),
            savings_vs_raw_pct: savings_pct(raw_bytes, e8_archive_bytes),
            savings_vs_lz4_pct: savings_pct(plain_lz4_bytes, e8_archive_bytes),
            storage_savings_vs_lz4_pct: savings_pct(storage_plain_lz4_bytes, storage_e8_bytes),
        };

        // Update indices and rotate WAL.
        for b in &blocks {
            guard.block_to_volume.insert(b.header.number, volume_id);
        }
        for (slot_key, (first_block, last_block)) in slot_spans {
            let entry = guard.slot_to_volumes.entry(slot_key).or_default();
            entry.push(SlotVolumeRef {
                volume_id,
                first_block,
                last_block,
            });
            entry.sort_by_key(|r| r.last_block);
        }
        guard.volumes.insert(
            volume_id,
            VolumeMeta {
                path: vol_path,
                report: report.clone(),
            },
        );
        guard.next_volume_id += 1;
        guard.pending_blocks.clear();
        guard.pending_slot_history.clear();

        // Truncate WAL now that all blocks are safely synced in the sealed volume.
        let _ = File::create(&self.wal_path)?;

        // Enforce rolling E8-LZ4 retention bounds if configured.
        let max_bytes = self.max_disk_bytes.load(Ordering::Relaxed);
        let max_vols = self.max_sealed_volumes.load(Ordering::Relaxed) as usize;
        if max_bytes > 0 || max_vols > 0 {
            self.evict_volumes_locked(&mut guard, max_bytes, max_vols);
        }

        Ok(Some(report))
    }

    /// Evicts oldest sealed `.he8v` volume from disk + indices (used by disk headroom guard).
    pub fn evict_oldest_volume(&self) -> Result<bool> {
        let mut guard = self.inner.write().expect("store rwlock poisoned");
        if guard.volumes.len() <= 1 {
            return Ok(false);
        }
        let Some(&oldest_id) = guard.volumes.keys().next() else {
            return Ok(false);
        };
        Ok(self.remove_volume_locked(&mut guard, oldest_id))
    }

    fn evict_volumes_locked(
        &self,
        guard: &mut StoreInner,
        max_bytes: u64,
        max_vols: usize,
    ) {
        while guard.volumes.len() > 1 {
            let cur_bytes: u64 = guard
                .volumes
                .values()
                .map(|m| m.report.e8_archive_bytes)
                .sum::<u64>()
                + guard.bytecode_e8_bytes;
            let over_bytes = max_bytes > 0 && cur_bytes > max_bytes;
            let over_vols = max_vols > 0 && guard.volumes.len() > max_vols;
            if !over_bytes && !over_vols {
                break;
            }
            let Some(&oldest_id) = guard.volumes.keys().next() else {
                break;
            };
            if !self.remove_volume_locked(guard, oldest_id) {
                break;
            }
        }
    }

    fn remove_volume_locked(&self, guard: &mut StoreInner, vol_id: u64) -> bool {
        let Some(meta) = guard.volumes.remove(&vol_id) else {
            return false;
        };
        let _ = fs::remove_file(&meta.path);
        let start = meta.report.start_block;
        let end = meta.report.end_block;
        let removed_blocks: std::collections::HashSet<u64> = guard
            .block_to_volume
            .iter()
            .filter_map(|(&b, &v)| if v == vol_id { Some(b) } else { None })
            .collect();
        for b in &removed_blocks {
            guard.block_to_volume.remove(b);
        }
        guard
            .block_hash_to_number
            .retain(|_, b| !removed_blocks.contains(b) && !(*b >= start && *b <= end && !guard.pending_blocks.contains_key(b)));
        guard
            .tx_to_block
            .retain(|_, b| !removed_blocks.contains(b));
        guard.slot_to_volumes.retain(|_, refs| {
            refs.retain(|r| r.volume_id != vol_id);
            !refs.is_empty()
        });
        self.evicted_volumes_total.fetch_add(1, Ordering::Relaxed);
        true
    }

    /// Returns the archived block header + transactions at `block_number` (reading & self-healing
    /// from the sealed `.he8v` volume on disk if compacted).
    pub fn get_block_by_number(
        &self,
        block_number: u64,
    ) -> Result<Option<(BlockHeader, Vec<ArchivedTx>)>> {
        let vol_path = {
            let guard = self.inner.read().expect("store rwlock poisoned");
            if let Some(b) = guard.pending_blocks.get(&block_number) {
                return Ok(Some((b.header.clone(), b.transactions.clone())));
            }
            let Some(&vol_id) = guard.block_to_volume.get(&block_number) else {
                return Ok(None);
            };
            guard.volumes.get(&vol_id).map(|m| m.path.clone())
        };

        let Some(path) = vol_path else {
            return Ok(None);
        };
        let (manifest, blocks_bytes, healed) = self.read_volume_section(&path, VolumeSection::Blocks)?;
        let _ = manifest;
        if healed > 0 {
            self.healed_bytes_total
                .fetch_add(healed as u64, Ordering::Relaxed);
        }
        let entries = decode_blocks_section(&blocks_bytes)?;
        Ok(entries
            .into_iter()
            .find(|(hdr, _)| hdr.number == block_number))
    }

    /// Returns the archived block header + transactions by 32-byte block hash.
    pub fn get_block_by_hash(&self, hash: B256) -> Result<Option<(BlockHeader, Vec<ArchivedTx>)>> {
        let block_num = {
            let guard = self.inner.read().expect("store rwlock poisoned");
            guard.block_hash_to_number.get(&hash).copied()
        };
        match block_num {
            Some(n) => self.get_block_by_number(n),
            None => Ok(None),
        }
    }

    /// Returns the archived transaction + enclosing block header by 32-byte tx hash.
    pub fn get_transaction_by_hash(
        &self,
        tx_hash: B256,
    ) -> Result<Option<(BlockHeader, ArchivedTx)>> {
        let block_num = {
            let guard = self.inner.read().expect("store rwlock poisoned");
            guard.tx_to_block.get(&tx_hash).copied()
        };
        let Some(n) = block_num else {
            return Ok(None);
        };
        let Some((hdr, txs)) = self.get_block_by_number(n)? else {
            return Ok(None);
        };
        Ok(txs
            .into_iter()
            .find(|tx| tx.hash == tx_hash)
            .map(|tx| (hdr, tx)))
    }

    /// Returns all archived transaction receipts for `block_number`, if present locally.
    pub fn get_block_receipts(&self, block_number: u64) -> Result<Option<Vec<ArchivedReceipt>>> {
        let vol_path = {
            let guard = self.inner.read().expect("store rwlock poisoned");
            if let Some(b) = guard.pending_blocks.get(&block_number) {
                return Ok(Some(b.receipts.clone()));
            }
            let Some(&vol_id) = guard.block_to_volume.get(&block_number) else {
                return Ok(None);
            };
            guard.volumes.get(&vol_id).map(|m| m.path.clone())
        };
        let Some(path) = vol_path else {
            return Ok(None);
        };
        let (_, receipts_bytes, healed) =
            self.read_volume_section(&path, VolumeSection::Receipts)?;
        if healed > 0 {
            self.healed_bytes_total
                .fetch_add(healed as u64, Ordering::Relaxed);
        }
        let receipts = decode_receipts_section(&receipts_bytes)?;
        Ok(Some(
            receipts
                .into_iter()
                .filter(|r| r.block_number == block_number)
                .collect(),
        ))
    }

    /// Returns up to `count` headers ending at `newest_block` (ascending order) for local `eth_feeHistory`.
    pub fn get_recent_headers(&self, count: usize, newest_block: u64) -> Result<Vec<BlockHeader>> {
        if count == 0 {
            return Ok(Vec::new());
        }
        let start = newest_block.saturating_sub((count as u64).saturating_sub(1));
        let mut out = Vec::with_capacity(count);
        for n in start..=newest_block {
            if let Some((hdr, _)) = self.get_block_by_number(n)? {
                out.push(hdr);
            }
        }
        Ok(out)
    }

    /// Scans archived receipts across `[from_block, to_block]` when fully covered locally.
    /// Returns `Ok(None)` if any block in the range is not locally archived with receipts.
    pub fn get_logs_in_range(
        &self,
        from_block: u64,
        to_block: u64,
        addresses: &[Address],
        topics: &[Option<Vec<B256>>],
    ) -> Result<Option<Vec<(u64, B256, B256, u64, ArchivedLog)>>> {
        if from_block > to_block || to_block.saturating_sub(from_block) > 1024 {
            return Ok(None);
        }
        // Verify full range coverage locally before scanning
        {
            let guard = self.inner.read().expect("store rwlock poisoned");
            for b in from_block..=to_block {
                let present = guard.pending_blocks.contains_key(&b)
                    || guard.block_to_volume.contains_key(&b);
                if !present {
                    return Ok(None);
                }
            }
        }
        let mut matched = Vec::new();
        for b in from_block..=to_block {
            let Some(receipts) = self.get_block_receipts(b)? else {
                return Ok(None);
            };
            // If block had transactions but 0 receipts were ingested, treat as cold miss
            if receipts.is_empty()
                && let Some((_, txs)) = self.get_block_by_number(b)?
                && !txs.is_empty()
            {
                return Ok(None);
            }
            for r in receipts {
                for log in r.logs {
                    if !addresses.is_empty() && !addresses.contains(&log.address) {
                        continue;
                    }
                    let mut topic_ok = true;
                    for (idx, filt) in topics.iter().enumerate() {
                        if let Some(allowed) = filt {
                            let Some(actual) = log.topics.get(idx) else {
                                topic_ok = false;
                                break;
                            };
                            if !allowed.contains(actual) {
                                topic_ok = false;
                                break;
                            }
                        }
                    }
                    if topic_ok {
                        matched.push((
                            r.block_number,
                            r.block_hash,
                            r.transaction_hash,
                            r.transaction_index,
                            log,
                        ));
                    }
                }
            }
        }
        Ok(Some(matched))
    }

    /// Returns the archived transaction receipt for `tx_hash` (reading & self-healing from disk).
    pub fn get_transaction_receipt(&self, tx_hash: B256) -> Result<Option<ArchivedReceipt>> {
        let vol_path = {
            let guard = self.inner.read().expect("store rwlock poisoned");
            let Some(&block_num) = guard.tx_to_block.get(&tx_hash) else {
                return Ok(None);
            };
            if let Some(b) = guard.pending_blocks.get(&block_num) {
                return Ok(b
                    .receipts
                    .iter()
                    .find(|r| r.transaction_hash == tx_hash)
                    .cloned());
            }
            let Some(&vol_id) = guard.block_to_volume.get(&block_num) else {
                return Ok(None);
            };
            guard.volumes.get(&vol_id).map(|m| m.path.clone())
        };

        let Some(path) = vol_path else {
            return Ok(None);
        };
        let (_, receipts_bytes, healed) = self.read_volume_section(&path, VolumeSection::Receipts)?;
        if healed > 0 {
            self.healed_bytes_total
                .fetch_add(healed as u64, Ordering::Relaxed);
        }
        let receipts = decode_receipts_section(&receipts_bytes)?;
        Ok(receipts
            .into_iter()
            .find(|r| r.transaction_hash == tx_hash))
    }

    /// Reconstructs the exact 32-byte EVM storage value for `(address, slot)` at `target_block`
    /// across sealed delta-chain volumes and pending WAL writes.
    /// Returns `[0u8; 32]` if the slot was never written at or before `target_block`.
    pub fn get_storage_at(
        &self,
        address: Address,
        slot: B256,
        target_block: u64,
    ) -> Result<B256> {
        let key = SlotKey { address, slot };

        let (wal_candidate, candidate_vol_paths) = {
            let guard = self.inner.read().expect("store rwlock poisoned");
            let wal_cand = guard
                .pending_slot_history
                .get(&key)
                .and_then(|hist| hist.range(..=target_block).next_back().map(|(&b, &v)| (b, v)));

            let mut vol_paths = Vec::new();
            if let Some(refs) = guard.slot_to_volumes.get(&key) {
                // Collect candidate volumes whose first write is <= target_block, newest first.
                for r in refs.iter().rev() {
                    if r.first_block <= target_block
                        && let Some(meta) = guard.volumes.get(&r.volume_id)
                    {
                        vol_paths.push((r.last_block, meta.path.clone()));
                    }
                }
            }
            (wal_cand, vol_paths)
        };

        let mut best: Option<(u64, B256)> = wal_candidate;

        for (vol_last_block, path) in candidate_vol_paths {
            if let Some((best_blk, _)) = best
                && best_blk >= vol_last_block
            {
                // Already found a newer write <= target_block than anything this volume can contain.
                break;
            }
            let (_, storage_bytes, healed) =
                self.read_volume_section(&path, VolumeSection::Storage)?;
            if healed > 0 {
                self.healed_bytes_total
                    .fetch_add(healed as u64, Ordering::Relaxed);
            }
            let pack = decode_columnar_storage_pack(&storage_bytes)?;
            if let Some(chain) = pack.chains.get(&key) {
                // Find the latest write in the reconstructed delta chain at block <= target_block.
                if let Some(&(blk, val)) = chain.iter().rfind(|&&(b, _)| b <= target_block)
                    && best.map(|(b, _)| blk > b).unwrap_or(true)
                {
                    best = Some((blk, val));
                }
            }
        }

        Ok(best.map(|(_, v)| v).unwrap_or([0u8; 32]))
    }

    pub fn latest_block_number(&self) -> Option<u64> {
        if self.has_blocks_atomic.load(Ordering::Acquire) {
            return Some(self.latest_block_atomic.load(Ordering::Relaxed));
        }
        None
    }

    pub fn earliest_block_number(&self) -> Option<u64> {
        let guard = self.inner.read().expect("store rwlock poisoned");
        let wal_min = guard.pending_blocks.keys().next().copied();
        let vol_min = guard.block_to_volume.keys().next().copied();
        match (wal_min, vol_min) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }

    /// Returns path of a sealed volume file on disk (useful for ops scrubbing & bit-flip tests).
    pub fn volume_path(&self, volume_id: u64) -> Option<PathBuf> {
        let guard = self.inner.read().expect("store rwlock poisoned");
        guard.volumes.get(&volume_id).map(|m| m.path.clone())
    }

    /// Reads, verifies, and heals a sealed volume on disk, rewriting it atomically if corruption
    /// was detected and self-healed.
    pub fn scrub_and_heal_volume(&self, volume_id: u64) -> Result<VolumeScrubReport> {
        let path = self
            .volume_path(volume_id)
            .ok_or_else(|| anyhow!("volume {volume_id} not found"))?;
        let raw_file = fs::read(&path)?;
        if raw_file.len() < VOLUME_MANIFEST_ENCODED_LEN {
            bail!("volume file truncated");
        }
        let (manifest, m_healed) =
            VolumeManifest::decode_protected(&raw_file[..VOLUME_MANIFEST_ENCODED_LEN])?;
        if raw_file.len() as u64 != manifest.total_file_len() {
            bail!("volume length mismatch");
        }

        let b_start = manifest.blocks_offset() as usize;
        let r_start = manifest.receipts_offset() as usize;
        let s_start = manifest.storage_offset() as usize;

        let b_dec = e8_decode_block(&raw_file[b_start..r_start])?;
        let r_dec = e8_decode_block(&raw_file[r_start..s_start])?;
        let s_dec = e8_decode_block(&raw_file[s_start..])?;

        let total_healed = m_healed + b_dec.healed_bytes + r_dec.healed_bytes + s_dec.healed_bytes;
        if total_healed > 0 {
            self.healed_bytes_total
                .fetch_add(total_healed as u64, Ordering::Relaxed);
            // Re-encode clean sections and replace atomically on disk.
            let b_clean = e8_encode_block(&b_dec.data);
            let r_clean = e8_encode_block(&r_dec.data);
            let s_clean = e8_encode_block(&s_dec.data);
            let clean_manifest = VolumeManifest {
                blocks_e8_len: b_clean.len() as u64,
                receipts_e8_len: r_clean.len() as u64,
                storage_e8_len: s_clean.len() as u64,
                ..manifest
            };
            let tmp = path.with_extension("he8v.heal");
            {
                let mut f = File::create(&tmp)?;
                f.write_all(&clean_manifest.encode_protected())?;
                f.write_all(&b_clean)?;
                f.write_all(&r_clean)?;
                f.write_all(&s_clean)?;
                f.sync_all()?;
            }
            fs::rename(&tmp, &path)?;
            return Ok(VolumeScrubReport {
                volume_id,
                healed_bytes: total_healed,
                rewritten: true,
            });
        }

        Ok(VolumeScrubReport {
            volume_id,
            healed_bytes: 0,
            rewritten: false,
        })
    }

    pub fn stats(&self) -> ArchiveStats {
        let guard = self.inner.read().expect("store rwlock poisoned");

        let mut total_raw = 0u64;
        let mut total_lz4 = 0u64;
        let mut total_e8 = 0u64;
        let mut total_storage_raw = 0u64;
        let mut total_storage_lz4 = 0u64;
        let mut total_storage_e8 = 0u64;
        let mut sealed_blocks = 0u64;
        let mut txs_archived = 0u64;
        let mut receipts_archived = 0u64;
        let mut diffs_archived = 0u64;

        let mut volumes = Vec::with_capacity(guard.volumes.len());
        for meta in guard.volumes.values() {
            let r = &meta.report;
            total_raw += r.raw_bytes;
            total_lz4 += r.plain_lz4_bytes;
            total_e8 += r.e8_archive_bytes;
            total_storage_raw += r.storage_raw_bytes;
            total_storage_lz4 += r.storage_plain_lz4_bytes;
            total_storage_e8 += r.storage_e8_bytes;
            sealed_blocks += r.blocks_count as u64;
            txs_archived += r.txs_count as u64;
            receipts_archived += r.receipts_count as u64;
            diffs_archived += r.storage_diffs_count as u64;
            volumes.push(r.clone());
        }

        for b in guard.pending_blocks.values() {
            txs_archived += b.transactions.len() as u64;
            receipts_archived += b.receipts.len() as u64;
            diffs_archived += b.storage_diffs.len() as u64;
        }

        let mut unique_slots = guard.slot_to_volumes.len();
        for k in guard.pending_slot_history.keys() {
            if !guard.slot_to_volumes.contains_key(k) {
                unique_slots += 1;
            }
        }

        let wal_max = guard.pending_blocks.keys().next_back().copied();
        let vol_max = guard.block_to_volume.keys().next_back().copied();
        let latest_block = match (wal_max, vol_max) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        let wal_min = guard.pending_blocks.keys().next().copied();
        let vol_min = guard.block_to_volume.keys().next().copied();
        let earliest_block = match (wal_min, vol_min) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        let total_raw = total_raw + guard.bytecode_raw_bytes;
        let total_e8 = total_e8 + guard.bytecode_e8_bytes;

        ArchiveStats {
            chain_id: self.config.chain_id,
            latest_block,
            earliest_block,
            blocks_archived: sealed_blocks + guard.pending_blocks.len() as u64,
            pending_wal_blocks: guard.pending_blocks.len(),
            txs_archived,
            receipts_archived,
            storage_diffs_archived: diffs_archived,
            unique_storage_slots: unique_slots,
            sealed_volumes_count: volumes.len(),
            total_raw_bytes: total_raw,
            total_plain_lz4_bytes: total_lz4,
            total_e8_archive_bytes: total_e8,
            total_storage_raw_bytes: total_storage_raw,
            total_storage_plain_lz4_bytes: total_storage_lz4,
            total_storage_e8_bytes: total_storage_e8,
            compression_ratio_vs_raw: ratio(total_raw, total_e8),
            savings_vs_raw_pct: savings_pct(total_raw, total_e8),
            savings_vs_lz4_pct: savings_pct(total_lz4, total_e8),
            storage_savings_vs_lz4_pct: savings_pct(total_storage_lz4, total_storage_e8),
            healed_bytes_total: self.healed_bytes_total(),
            bytecodes_cached: guard.bytecodes.len(),
            bytecode_raw_bytes: guard.bytecode_raw_bytes,
            bytecode_e8_bytes: guard.bytecode_e8_bytes,
            evicted_volumes_total: self.evicted_volumes_total.load(Ordering::Relaxed),
            volumes,
        }
    }

    // -----------------------------------------------------------------------
    // Internal Disk Reload & Partial Section Reader
    // -----------------------------------------------------------------------

    fn read_volume_section(
        &self,
        path: &Path,
        section: VolumeSection,
    ) -> Result<(VolumeManifest, Vec<u8>, usize)> {
        let mut f = File::open(path).with_context(|| format!("open volume {}", path.display()))?;
        let mut manifest_buf = [0u8; VOLUME_MANIFEST_ENCODED_LEN];
        f.read_exact(&mut manifest_buf)?;
        let (manifest, m_healed) = VolumeManifest::decode_protected(&manifest_buf)?;

        let (offset, len) = match section {
            VolumeSection::Blocks => (manifest.blocks_offset(), manifest.blocks_e8_len),
            VolumeSection::Receipts => (manifest.receipts_offset(), manifest.receipts_e8_len),
            VolumeSection::Storage => (manifest.storage_offset(), manifest.storage_e8_len),
        };
        f.seek(SeekFrom::Start(offset))?;
        let mut encoded = vec![0u8; len as usize];
        f.read_exact(&mut encoded)?;
        let decoded = e8_decode_block(&encoded)?;
        Ok((manifest, decoded.data, m_healed + decoded.healed_bytes))
    }

    fn reload_from_disk(&self) -> Result<()> {
        let mut guard = self.inner.write().expect("store rwlock poisoned");

        // 1. Discover and index all sealed `.he8v` volumes.
        let mut vol_entries: Vec<(u64, PathBuf)> = Vec::new();
        for entry in fs::read_dir(&self.volumes_dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("he8v") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            // vol_<id>_<start>_<end>
            let parts: Vec<&str> = stem.split('_').collect();
            if parts.len() >= 2
                && parts[0] == "vol"
                && let Ok(vol_id) = parts[1].parse::<u64>()
            {
                vol_entries.push((vol_id, path));
            }
        }
        vol_entries.sort_by_key(|(id, _)| *id);

        let mut max_vol_id = 0u64;
        for (vol_id, path) in vol_entries {
            max_vol_id = max_vol_id.max(vol_id);
            let raw_file = fs::read(&path)?;
            if raw_file.len() < VOLUME_MANIFEST_ENCODED_LEN {
                bail!("truncated volume {}", path.display());
            }
            let (manifest, m_healed) =
                VolumeManifest::decode_protected(&raw_file[..VOLUME_MANIFEST_ENCODED_LEN])?;
            let b_start = manifest.blocks_offset() as usize;
            let r_start = manifest.receipts_offset() as usize;
            let s_start = manifest.storage_offset() as usize;

            let b_dec = e8_decode_block(&raw_file[b_start..r_start])?;
            let r_dec = e8_decode_block(&raw_file[r_start..s_start])?;
            let s_dec = e8_decode_block(&raw_file[s_start..])?;

            let total_healed =
                m_healed + b_dec.healed_bytes + r_dec.healed_bytes + s_dec.healed_bytes;
            if total_healed > 0 {
                self.healed_bytes_total
                    .fetch_add(total_healed as u64, Ordering::Relaxed);
            }

            let blocks = decode_blocks_section(&b_dec.data)?;
            let receipts = decode_receipts_section(&r_dec.data)?;
            let storage_pack = decode_columnar_storage_pack(&s_dec.data)?;

            let mut txs_count = 0usize;
            for (hdr, txs) in &blocks {
                guard.block_to_volume.insert(hdr.number, vol_id);
                guard.block_hash_to_number.insert(hdr.hash, hdr.number);
                txs_count += txs.len();
                for tx in txs {
                    guard.tx_to_block.insert(tx.hash, hdr.number);
                }
            }
            for r in &receipts {
                guard.tx_to_block.insert(r.transaction_hash, r.block_number);
            }
            let mut diffs_count = 0usize;
            for (slot_key, entries) in &storage_pack.chains {
                diffs_count += entries.len();
                if let (Some(&(first_b, _)), Some(&(last_b, _))) = (entries.first(), entries.last())
                {
                    let list = guard.slot_to_volumes.entry(*slot_key).or_default();
                    list.push(SlotVolumeRef {
                        volume_id: vol_id,
                        first_block: first_b,
                        last_block: last_b,
                    });
                    list.sort_by_key(|r| r.last_block);
                }
            }

            let e8_archive_bytes = raw_file.len() as u64;
            let storage_e8_bytes = manifest.storage_e8_len;
            let file_name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();

            let report = VolumeCompactionReport {
                volume_id: vol_id,
                file_name,
                start_block: manifest.start_block,
                end_block: manifest.end_block,
                blocks_count: blocks.len(),
                txs_count,
                receipts_count: receipts.len(),
                storage_diffs_count: diffs_count,
                unique_storage_slots: storage_pack.chains.len(),
                raw_bytes: manifest.raw_bytes,
                plain_lz4_bytes: manifest.plain_lz4_bytes,
                e8_archive_bytes,
                storage_raw_bytes: manifest.storage_raw_bytes,
                storage_plain_lz4_bytes: manifest.storage_plain_lz4_bytes,
                storage_e8_bytes,
                compression_ratio_vs_raw: ratio(manifest.raw_bytes, e8_archive_bytes),
                savings_vs_raw_pct: savings_pct(manifest.raw_bytes, e8_archive_bytes),
                savings_vs_lz4_pct: savings_pct(manifest.plain_lz4_bytes, e8_archive_bytes),
                storage_savings_vs_lz4_pct: savings_pct(
                    manifest.storage_plain_lz4_bytes,
                    storage_e8_bytes,
                ),
            };
            guard.volumes.insert(vol_id, VolumeMeta { path, report });
        }
        guard.next_volume_id = max_vol_id + 1;

        // 2. Replay active WAL (`wal.e8log`) if present.
        if self.wal_path.exists() {
            let wal_bytes = fs::read(&self.wal_path)?;
            let mut offset = 0usize;
            while offset + WAL_HEADER_ENCODED_LEN <= wal_bytes.len() {
                let (hdr_raw, hdr_healed) =
                    decode_gf256_codewords(&wal_bytes[offset..offset + WAL_HEADER_ENCODED_LEN])?;
                if hdr_raw[0..4] != WAL_FRAME_MAGIC {
                    bail!("corrupt WAL frame magic at offset {offset}");
                }
                let frame_len =
                    u32::from_le_bytes([hdr_raw[4], hdr_raw[5], hdr_raw[6], hdr_raw[7]]) as usize;
                offset += WAL_HEADER_ENCODED_LEN;
                if offset + frame_len > wal_bytes.len() {
                    bail!("truncated WAL frame at offset {offset}");
                }
                let dec = e8_decode_block(&wal_bytes[offset..offset + frame_len])?;
                offset += frame_len;
                let total_healed = hdr_healed + dec.healed_bytes;
                if total_healed > 0 {
                    self.healed_bytes_total
                        .fetch_add(total_healed as u64, Ordering::Relaxed);
                }
                let block = decode_single_committed_block(&dec.data)?;
                let bnum = block.header.number;
                guard.block_hash_to_number.insert(block.header.hash, bnum);
                for tx in &block.transactions {
                    guard.tx_to_block.insert(tx.hash, bnum);
                }
                for r in &block.receipts {
                    guard.tx_to_block.insert(r.transaction_hash, bnum);
                }
                for d in &block.storage_diffs {
                    guard
                        .pending_slot_history
                        .entry(SlotKey {
                            address: d.address,
                            slot: d.slot,
                        })
                        .or_default()
                        .insert(bnum, d.new_value);
                }
                guard.pending_blocks.insert(bnum, block);
            }
        }

        // 3. Replay permanent E8-protected contract bytecode log (`bytecode.e8log`) if present.
        if self.bytecode_log_path.exists() {
            let log_bytes = fs::read(&self.bytecode_log_path)?;
            let mut offset = 0usize;
            while offset + WAL_HEADER_ENCODED_LEN <= log_bytes.len() {
                let Ok((hdr_raw, hdr_healed)) =
                    decode_gf256_codewords(&log_bytes[offset..offset + WAL_HEADER_ENCODED_LEN])
                else {
                    break;
                };
                if hdr_raw[0..4] != WAL_FRAME_MAGIC {
                    break;
                }
                let frame_len =
                    u32::from_le_bytes([hdr_raw[4], hdr_raw[5], hdr_raw[6], hdr_raw[7]]) as usize;
                let frame_start = offset + WAL_HEADER_ENCODED_LEN;
                if frame_start + frame_len > log_bytes.len() {
                    break;
                }
                let Ok(dec) = e8_decode_block(&log_bytes[frame_start..frame_start + frame_len]) else {
                    break;
                };
                offset = frame_start + frame_len;
                let total_healed = hdr_healed + dec.healed_bytes;
                if total_healed > 0 {
                    self.healed_bytes_total
                        .fetch_add(total_healed as u64, Ordering::Relaxed);
                }
                if dec.data.len() >= 20 {
                    let mut addr = [0u8; 20];
                    addr.copy_from_slice(&dec.data[..20]);
                    let code = dec.data[20..].to_vec();
                    guard.bytecode_raw_bytes += dec.data.len() as u64;
                    guard.bytecode_e8_bytes += (WAL_HEADER_ENCODED_LEN + frame_len) as u64;
                    guard.bytecodes.insert(addr, code);
                }
            }
        }

        // Sync lock-free tip height atomic from reloaded disk state
        let wal_max = guard.pending_blocks.keys().next_back().copied();
        let vol_max = guard.block_to_volume.keys().next_back().copied();
        let reloaded_max = match (wal_max, vol_max) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        if let Some(m) = reloaded_max {
            self.latest_block_atomic.store(m, Ordering::Relaxed);
            self.has_blocks_atomic.store(true, Ordering::Release);
        }

        Ok(())
    }
}

#[derive(Debug, Clone, Copy)]
enum VolumeSection {
    Blocks,
    Receipts,
    Storage,
}

fn ratio(raw: u64, compressed: u64) -> f64 {
    if compressed == 0 {
        0.0
    } else {
        raw as f64 / compressed as f64
    }
}

fn savings_pct(baseline: u64, actual: u64) -> f64 {
    if baseline == 0 {
        0.0
    } else {
        (1.0 - (actual as f64 / baseline as f64)) * 100.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn make_addr(tag: u8) -> Address {
        let mut a = [0u8; 20];
        a[0] = 0xAA;
        a[19] = tag;
        a
    }

    fn make_slot(tag: u64) -> B256 {
        let mut s = [0u8; 32];
        s[0..8].copy_from_slice(&0x5107_0000_0000_0000u64.to_be_bytes());
        s[24..32].copy_from_slice(&tag.to_be_bytes());
        s
    }

    fn make_hash(seed: u64, salt: u8) -> B256 {
        let mut h = [0u8; 32];
        h[0] = salt;
        h[1..9].copy_from_slice(&seed.to_be_bytes());
        h[24..32].copy_from_slice(&(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15)).to_be_bytes());
        h
    }

    fn make_test_block(
        number: u64,
        diffs: Vec<StorageDiff>,
        tx_count: usize,
    ) -> CommittedBlock {
        let block_hash = make_hash(number, 0xB0);
        let parent_hash = make_hash(number.saturating_sub(1), 0xB0);
        let mut txs = Vec::with_capacity(tx_count);
        let mut receipts = Vec::with_capacity(tx_count);
        for i in 0..tx_count {
            let tx_hash = make_hash(number * 1000 + i as u64, 0x7A);
            let from = make_addr((i % 8 + 1) as u8);
            let to = make_addr(0xEE);
            txs.push(ArchivedTx {
                hash: tx_hash,
                from,
                to: Some(to),
                nonce: number + i as u64,
                value: u256_from_u128(1_000_000_000_000_000),
                gas: 65_000,
                gas_price: 15_000_000_000,
                input: vec![0xa9, 0x05, 0x9c, 0xbb, 0x00, 0x01, 0x02, 0x03],
                transaction_index: i as u64,
                tx_type: 2,
            });
            receipts.push(ArchivedReceipt {
                transaction_hash: tx_hash,
                transaction_index: i as u64,
                block_hash,
                block_number: number,
                from,
                to: Some(to),
                cumulative_gas_used: (i as u64 + 1) * 51_200,
                gas_used: 51_200,
                effective_gas_price: 15_000_000_000,
                contract_address: None,
                logs: vec![ArchivedLog {
                    address: to,
                    topics: vec![make_hash(1, 0x70), make_slot(i as u64)],
                    data: u256_from_u128(50_000_000 + (number as u128) * 1000).to_vec(),
                    log_index: i as u64,
                }],
                status: 1,
                tx_type: 2,
            });
        }
        CommittedBlock {
            header: BlockHeader {
                number,
                hash: block_hash,
                parent_hash,
                timestamp: 1_760_000_000 + number * 12,
                gas_used: (tx_count as u64) * 51_200,
                gas_limit: 30_000_000,
                base_fee_per_gas: Some(12_000_000_000),
                miner: make_addr(0xFE),
                state_root: make_hash(number, 0x57),
                transactions_root: make_hash(number, 0x77),
                receipts_root: make_hash(number, 0x88),
                extra_data: b"holosol-e8".to_vec(),
            },
            transactions: txs,
            receipts,
            storage_diffs: diffs,
        }
    }

    #[test]
    fn historical_eth_get_storage_at_reconstructs_across_delta_blocks_and_volumes() {
        let dir = tempdir().unwrap();
        let store = HoloEvmArchive::open(
            dir.path(),
            ArchiveConfig {
                chain_id: 8453,
                auto_compact_blocks: 0,
            },
        )
        .unwrap();

        let usdc = make_addr(0x01);
        let alice_slot = make_slot(100);
        let pool_slot = make_slot(200);

        // Volume 1: blocks 100..=105 with positive, negative, zero, and full-clear transitions.
        let mut expected_alice: BTreeMap<u64, u128> = BTreeMap::new();
        let mut bal_alice = 1_000_000_000u128;
        let deltas: &[(u64, i128)] = &[
            (100, 0),
            (101, 250_000),
            (102, -400_000),
            (104, 1_500_000),
            (105, -1_001_350_000), // drops to exact 0
        ];
        for &(blk, d) in deltas {
            bal_alice = (bal_alice as i128 + d) as u128;
            expected_alice.insert(blk, bal_alice);
            let diffs = vec![
                StorageDiff {
                    address: usdc,
                    slot: alice_slot,
                    old_value: None,
                    new_value: u256_from_u128(bal_alice),
                },
                StorageDiff {
                    address: usdc,
                    slot: pool_slot,
                    old_value: None,
                    new_value: u256_from_u128(50_000_000_000 + (blk as u128) * 10_000),
                },
            ];
            store.commit_block(make_test_block(blk, diffs, 1)).unwrap();
        }
        let vol1 = store.compact_sealed_volume().unwrap().expect("vol1 compacted");
        assert_eq!(vol1.volume_id, 1);

        // Volume 2: blocks 110, 115 (gap from 105..110!).
        store
            .commit_block(make_test_block(
                110,
                vec![StorageDiff {
                    address: usdc,
                    slot: alice_slot,
                    old_value: None,
                    new_value: u256_from_u128(9_999_999),
                }],
                1,
            ))
            .unwrap();
        let vol2 = store.compact_sealed_volume().unwrap().expect("vol2 compacted");
        assert_eq!(vol2.volume_id, 2);

        // Uncompacted WAL block 120.
        store
            .commit_block(make_test_block(
                120,
                vec![StorageDiff {
                    address: usdc,
                    slot: alice_slot,
                    old_value: None,
                    new_value: u256_from_u128(12_345_678),
                }],
                1,
            ))
            .unwrap();

        // Reopen from disk to prove full persistence across restarts!
        drop(store);
        let reopened = HoloEvmArchive::open(
            dir.path(),
            ArchiveConfig {
                chain_id: 8453,
                auto_compact_blocks: 0,
            },
        )
        .unwrap();

        assert_eq!(reopened.get_storage_at(usdc, alice_slot, 99).unwrap(), [0u8; 32]);
        assert_eq!(
            reopened.get_storage_at(usdc, alice_slot, 100).unwrap(),
            u256_from_u128(1_000_000_000)
        );
        assert_eq!(
            reopened.get_storage_at(usdc, alice_slot, 101).unwrap(),
            u256_from_u128(1_000_250_000)
        );
        // Block 103 had no write -> inherits block 102's value (999_850_000).
        assert_eq!(
            reopened.get_storage_at(usdc, alice_slot, 103).unwrap(),
            u256_from_u128(999_850_000)
        );
        assert_eq!(
            reopened.get_storage_at(usdc, alice_slot, 105).unwrap(),
            u256_from_u128(0)
        );
        // Block 108 falls between vol1 (105) and vol2 (110) -> still 0!
        assert_eq!(
            reopened.get_storage_at(usdc, alice_slot, 108).unwrap(),
            u256_from_u128(0)
        );
        // Block 110..119 -> vol2's value (9_999_999).
        assert_eq!(
            reopened.get_storage_at(usdc, alice_slot, 114).unwrap(),
            u256_from_u128(9_999_999)
        );
        // Block 120+ -> pending WAL value (12_345_678).
        assert_eq!(
            reopened.get_storage_at(usdc, alice_slot, 120).unwrap(),
            u256_from_u128(12_345_678)
        );
        // Pool slot was only written in vol1 -> querying at block 120 still resolves vol1's block 105!
        assert_eq!(
            reopened.get_storage_at(usdc, pool_slot, 120).unwrap(),
            u256_from_u128(50_000_000_000 + 105 * 10_000)
        );
    }

    #[test]
    fn sealed_volume_self_heals_on_disk_bit_flips_in_storage_and_receipt_packs() {
        let dir = tempdir().unwrap();
        let store = HoloEvmArchive::open(
            dir.path(),
            ArchiveConfig {
                chain_id: 99901,
                auto_compact_blocks: 0,
            },
        )
        .unwrap();

        let token = make_addr(0xF7);
        let slot = make_slot(42);
        let mut expected_tx_hash = [0u8; 32];
        for blk in 1..=16u64 {
            let block = make_test_block(
                blk,
                vec![StorageDiff {
                    address: token,
                    slot,
                    old_value: None,
                    new_value: u256_from_u128(1_000_000 + (blk as u128) * 77_777),
                }],
                2,
            );
            if blk == 10 {
                expected_tx_hash = block.transactions[1].hash;
            }
            store.commit_block(block).unwrap();
        }
        let report = store.compact_sealed_volume().unwrap().unwrap();
        let vol_path = store.volume_path(report.volume_id).unwrap();

        // Inject real on-disk single-byte corruptions into:
        // 1) Volume manifest header (byte 10)
        // 2) Blocks section
        // 3) Receipts section
        // 4) Storage delta-chain section
        let orig = fs::read(&vol_path).unwrap();
        let (manifest, _) =
            VolumeManifest::decode_protected(&orig[..VOLUME_MANIFEST_ENCODED_LEN]).unwrap();
        let mut corrupted = orig.clone();
        corrupted[10] ^= 0x80; // Manifest bit flip
        corrupted[manifest.blocks_offset() as usize + 5] ^= 0x40; // Blocks pack bit flip
        corrupted[manifest.receipts_offset() as usize + 12] ^= 0x20; // Receipts pack bit flip
        corrupted[manifest.storage_offset() as usize + 8] ^= 0x10; // Storage pack bit flip
        fs::write(&vol_path, &corrupted).unwrap();

        // Reads directly from the corrupted on-disk volume MUST self-heal transparently!
        let (hdr, txs) = store.get_block_by_number(10).unwrap().expect("block 10");
        assert_eq!(hdr.number, 10);
        assert_eq!(txs.len(), 2);

        let receipt = store
            .get_transaction_receipt(expected_tx_hash)
            .unwrap()
            .expect("receipt for tx");
        assert_eq!(receipt.block_number, 10);
        assert_eq!(receipt.status, 1);

        let val = store.get_storage_at(token, slot, 12).unwrap();
        assert_eq!(val, u256_from_u128(1_000_000 + 12 * 77_777));
        assert!(
            store.healed_bytes_total() >= 4,
            "expected >= 4 healed bytes recorded, got {}",
            store.healed_bytes_total()
        );

        // Active scrub repairs and rewrites the file cleanly back to disk.
        let scrub = store.scrub_and_heal_volume(report.volume_id).unwrap();
        assert_eq!(scrub.healed_bytes, 4);
        assert!(scrub.rewritten);

        // Second scrub after healing must report 0 corrupted bytes!
        let scrub2 = store.scrub_and_heal_volume(report.volume_id).unwrap();
        assert_eq!(scrub2.healed_bytes, 0);
        assert!(!scrub2.rewritten);
    }

    #[test]
    fn measured_compression_savings_on_erc20_balances_and_amm_reserves() {
        let dir = tempdir().unwrap();
        let store = HoloEvmArchive::open(
            dir.path(),
            ArchiveConfig {
                chain_id: 8453,
                auto_compact_blocks: 0,
            },
        )
        .unwrap();

        // Simulate 128 blocks of realistic ERC-20 balance & Uniswap V2/V3 pool reserve diffs:
        // 4 popular contracts, 32 hot holder/pool slots updated repeatedly across blocks.
        let contracts = [make_addr(0x01), make_addr(0x02), make_addr(0x03), make_addr(0x04)];
        let mut balances = [[0u128; 32]; 4];
        for c in 0..4 {
            for s in 0..32 {
                balances[c][s] = 1_000_000_000_000_000_000u128 + ((c * 32 + s) as u128) * 10_000_000;
            }
        }

        let mut prng: u64 = 0xDEAD_BEEF_CAFE_BABE;
        let mut next_rand = || -> u64 {
            prng ^= prng << 13;
            prng ^= prng >> 7;
            prng ^= prng << 17;
            prng
        };

        for blk in 1..=128u64 {
            let mut diffs = Vec::with_capacity(48);
            for step in 0..48usize {
                let c = step % 4;
                let s = (step * 7 + blk as usize) % 32;
                let delta = ((next_rand() % 50_000_000) + 1_000) as u128;
                if (step + blk as usize).is_multiple_of(2) {
                    balances[c][s] += delta;
                } else {
                    balances[c][s] = balances[c][s].saturating_sub(delta);
                }
                diffs.push(StorageDiff {
                    address: contracts[c],
                    slot: make_slot((c * 1000 + s) as u64),
                    old_value: None,
                    new_value: u256_from_u128(balances[c][s]),
                });
            }
            store.commit_block(make_test_block(blk, diffs, 2)).unwrap();
        }

        let report = store.compact_sealed_volume().unwrap().expect("sealed volume");
        println!(
            "ERC-20/AMM 128-block sealed volume metrics:\n  total raw={}B | plain_lz4={}B | e8_archive={}B | ratio={:.2}x | vs_raw={:.2}% | vs_lz4={:.2}%\n  storage-only raw={}B | plain_lz4={}B | e8_storage={}B | storage_vs_lz4={:.2}%",
            report.raw_bytes,
            report.plain_lz4_bytes,
            report.e8_archive_bytes,
            report.compression_ratio_vs_raw,
            report.savings_vs_raw_pct,
            report.savings_vs_lz4_pct,
            report.storage_raw_bytes,
            report.storage_plain_lz4_bytes,
            report.storage_e8_bytes,
            report.storage_savings_vs_lz4_pct,
        );

        assert!(
            report.e8_archive_bytes < report.plain_lz4_bytes,
            "E8 archive ({}) must beat plain LZ4 ({})",
            report.e8_archive_bytes,
            report.plain_lz4_bytes
        );
        assert!(
            report.savings_vs_lz4_pct >= 20.0,
            "Expected >= 20% overall savings over plain LZ4, got {:.2}%",
            report.savings_vs_lz4_pct
        );
        assert!(
            report.storage_savings_vs_lz4_pct >= 40.0,
            "Expected >= 40% storage-diff savings over plain LZ4, got {:.2}%",
            report.storage_savings_vs_lz4_pct
        );

        // Spot-check final reconstructed storage values against ground truth!
        for c in 0..4 {
            for s in 0..32 {
                let got = store
                    .get_storage_at(contracts[c], make_slot((c * 1000 + s) as u64), 128)
                    .unwrap();
                assert_eq!(got, u256_from_u128(balances[c][s]));
            }
        }
    }

    #[test]
    fn wal_self_heals_on_disk_bit_flip_across_restart_and_auto_compacts() {
        let dir = tempdir().unwrap();
        let token = make_addr(0x42);
        let slot = make_slot(7);

        {
            let store = HoloEvmArchive::open(
                dir.path(),
                ArchiveConfig {
                    chain_id: 1,
                    auto_compact_blocks: 4,
                },
            )
            .unwrap();

            // Commit 6 blocks -> first 4 auto-compact into vol 1; blocks 5 & 6 stay in WAL.
            for blk in 1..=6u64 {
                let block = make_test_block(
                    blk,
                    vec![StorageDiff {
                        address: token,
                        slot,
                        old_value: None,
                        new_value: u256_from_u128(blk as u128 * 100_000),
                    }],
                    1,
                );
                let compacted = store.commit_block(block).unwrap();
                if blk == 4 {
                    assert!(compacted.is_some(), "expected auto-compaction at block 4");
                } else {
                    assert!(compacted.is_none());
                }
            }
            let st = store.stats();
            assert_eq!(st.sealed_volumes_count, 1);
            assert_eq!(st.pending_wal_blocks, 2);
        }

        // Flip 1 byte in the WAL header AND 1 byte in the WAL E8 block payload on disk!
        let wal_path = dir.path().join("wal.e8log");
        let mut wal_bytes = fs::read(&wal_path).unwrap();
        assert!(wal_bytes.len() > 25);
        wal_bytes[2] ^= 0x11; // WAL frame header byte flip
        wal_bytes[20] ^= 0x88; // WAL E8 block payload byte flip
        fs::write(&wal_path, &wal_bytes).unwrap();

        let reopened = HoloEvmArchive::open(
            dir.path(),
            ArchiveConfig {
                chain_id: 1,
                auto_compact_blocks: 4,
            },
        )
        .unwrap();
        assert!(
            reopened.healed_bytes_total() >= 2,
            "expected >= 2 WAL healed bytes on reload, got {}",
            reopened.healed_bytes_total()
        );
        assert_eq!(reopened.latest_block_number(), Some(6));
        assert_eq!(
            reopened.get_storage_at(token, slot, 3).unwrap(),
            u256_from_u128(300_000)
        );
        assert_eq!(
            reopened.get_storage_at(token, slot, 6).unwrap(),
            u256_from_u128(600_000)
        );
    }
}
