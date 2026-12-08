//! Pure-Rust E8 holographic byte representation, neighbor-delta + parity self-healing codec,
//! and LZ4-compressed GF(256)-protected sealed block format.
//!
//! Two composable layers are provided:
//! 1. **E8 Holographic Byte-Cell Layer (`E8HoloBuffer`)**:
//!    Partitions input bytes into 8-byte E8 lattice cells. Each cell stores 8 value coordinates,
//!    8 cyclic neighbor-delta coordinates (`d[j] = v[j] - v[(j + 7) % 8] mod 256`, satisfying the
//!    closed-ring conservation law `sum(d) == 0 mod 256`), and an 8-lane XOR parity coordinate.
//!    Any single-byte corruption in any value, neighbor-delta, or parity coordinate within a cell
//!    self-heals deterministically.
//! 2. **Sealed Compressed E8 Block Layer (`e8_encode_block` / `e8_decode_block`)**:
//!    Applies adaptive E8 lane/neighbor-delta preconditioning (8-byte E8 stride transpose, 32-byte
//!    EVM word-plane transpose, stream neighbor-delta, or raw identity), compresses with `lz4_flex`,
//!    and wraps the entire frame (including its 16-byte CRC32 header) in 253-byte GF(256) dual-syndrome
//!    (`P, Q`) codewords (<0.8% overhead). Any single-byte corruption at *any* byte offset in the
//!    serialized on-disk block (header, compressed stream, or parity bytes) is localized and healed
//!    before LZ4 decompression and CRC32 verification.

use thiserror::Error;

/// Magic header inside an E8 sealed block (`Holosol E8 Block`).
pub const E8_BLOCK_MAGIC: [u8; 4] = *b"HE8B";
pub const E8_BLOCK_VERSION: u8 = 1;
pub const E8_BLOCK_HEADER_LEN: usize = 16;

/// Maximum data bytes per GF(256) dual-syndrome codeword (253 data + 2 parity = 255 bytes).
pub const GF256_CODEWORD_DATA_LEN: usize = 253;
pub const GF256_CODEWORD_TOTAL_LEN: usize = 255;

/// Bytes per uncompressed E8 holographic cell: 8 values + 8 cyclic neighbor-deltas + 1 XOR parity.
pub const E8_CELL_ENCODED_LEN: usize = 17;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum E8Error {
    #[error("invalid E8 format: {0}")]
    InvalidFormat(&'static str),
    #[error("uncorrectable multi-byte corruption near byte offset {offset}")]
    UncorrectableCorruption { offset: usize },
    #[error("LZ4 decompression failed: {0}")]
    DecompressionFailed(String),
    #[error("integrity CRC32 mismatch: expected 0x{expected:08x}, got 0x{actual:08x}")]
    ChecksumMismatch { expected: u32, actual: u32 },
    #[error("decoded length mismatch: expected {expected}, got {actual}")]
    LengthMismatch { expected: usize, actual: usize },
}

/// Invertible E8 pre-compression transform selected per block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum E8Transform {
    /// Raw identity (best for already high-entropy/incompressible payloads).
    Raw = 0,
    /// Sequential neighbor-delta (`d[i] = x[i] - x[i-1] mod 256`).
    NeighborDelta = 1,
    /// 32-byte EVM word-plane transpose + within-lane neighbor-delta.
    /// Separates zero-padded `uint256` / ABI / storage slots into contiguous byte planes.
    Word32PlaneDelta = 2,
    /// 8-byte E8 lattice lane transpose + within-lane neighbor-delta.
    Stride8PlaneDelta = 3,
}

impl E8Transform {
    pub fn from_u8(v: u8) -> Result<Self, E8Error> {
        match v {
            0 => Ok(Self::Raw),
            1 => Ok(Self::NeighborDelta),
            2 => Ok(Self::Word32PlaneDelta),
            3 => Ok(Self::Stride8PlaneDelta),
            _ => Err(E8Error::InvalidFormat("unknown E8 transform id")),
        }
    }
}

/// Result of decoding an `E8SealedBlock`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct E8DecodeResult {
    pub data: Vec<u8>,
    pub healed_bytes: usize,
    pub transform: E8Transform,
}

/// Result of encoding an `E8SealedBlock`, including compression telemetry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct E8EncodeReport {
    pub encoded: Vec<u8>,
    pub transform: E8Transform,
    pub raw_len: usize,
    pub compressed_payload_len: usize,
}

// ---------------------------------------------------------------------------
// Compile-time IEEE CRC32 & GF(256) tables
// ---------------------------------------------------------------------------

const fn make_crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
}

static CRC32_TABLE: [u32; 256] = make_crc32_table();

/// Pure-Rust IEEE 802.3 CRC32 checksum.
pub fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        let idx = ((crc ^ b as u32) & 0xFF) as usize;
        crc = (crc >> 8) ^ CRC32_TABLE[idx];
    }
    !crc
}

/// Primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d), generator alpha = 2.
const fn make_gf256_tables() -> ([u8; 512], [u8; 256]) {
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut x: u16 = 1;
    let mut i = 0usize;
    while i < 255 {
        exp[i] = x as u8;
        exp[i + 255] = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if (x & 0x100) != 0 {
            x ^= 0x11d;
        }
        i += 1;
    }
    exp[510] = exp[0];
    exp[511] = exp[1];
    (exp, log)
}

const GF256_TABLES: ([u8; 512], [u8; 256]) = make_gf256_tables();
const GF_EXP: [u8; 512] = GF256_TABLES.0;
const GF_LOG: [u8; 256] = GF256_TABLES.1;

#[inline]
fn gf_mul(a: u8, b: u8) -> u8 {
    if a == 0 || b == 0 {
        0
    } else {
        GF_EXP[GF_LOG[a as usize] as usize + GF_LOG[b as usize] as usize]
    }
}

#[inline]
fn gf_div(a: u8, b: u8) -> u8 {
    debug_assert!(b != 0);
    if a == 0 {
        0
    } else {
        GF_EXP[GF_LOG[a as usize] as usize + 255 - GF_LOG[b as usize] as usize]
    }
}

// ---------------------------------------------------------------------------
// Layer 1: E8 Holographic Byte-Cell Representation (Value + Neighbor-Delta + Parity)
// ---------------------------------------------------------------------------

/// Encodes an 8-byte E8 lattice cell into 17 holographic bytes:
/// `[v0..v7, d0..d7, parity]` where `d[j] = v[j].wrapping_sub(v[(j + 7) % 8])`.
pub fn encode_e8_cell(values: [u8; 8]) -> [u8; E8_CELL_ENCODED_LEN] {
    let mut out = [0u8; E8_CELL_ENCODED_LEN];
    let mut parity = 0u8;
    for j in 0..8 {
        out[j] = values[j];
        let prev = values[(j + 7) % 8];
        out[8 + j] = values[j].wrapping_sub(prev);
        parity ^= values[j];
    }
    out[16] = parity;
    out
}

/// Decodes a 17-byte E8 holographic cell, self-healing any single-byte corruption across
/// value coordinates, neighbor-delta coordinates, or cell parity.
/// Returns `(values, healed_bytes)`.
pub fn decode_e8_cell(
    cell: &[u8; E8_CELL_ENCODED_LEN],
    cell_offset: usize,
) -> Result<([u8; 8], usize), E8Error> {
    let mut v = [0u8; 8];
    let mut d = [0u8; 8];
    v.copy_from_slice(&cell[0..8]);
    d.copy_from_slice(&cell[8..16]);
    let p = cell[16];

    let mut mismatch = [false; 8];
    let mut mismatch_count = 0usize;
    let mut xor_p = 0u8;
    for j in 0..8 {
        xor_p ^= v[j];
        let expected_d = v[j].wrapping_sub(v[(j + 7) % 8]);
        if expected_d != d[j] {
            mismatch[j] = true;
            mismatch_count += 1;
        }
    }
    let parity_ok = xor_p == p;

    match mismatch_count {
        0 => {
            if parity_ok {
                Ok((v, 0))
            } else {
                // Only the parity byte itself was corrupted; all 8 values and deltas agree.
                Ok((v, 1))
            }
        }
        1 => {
            // A single neighbor-delta coordinate was corrupted; values remain intact iff parity holds.
            if parity_ok {
                Ok((v, 1))
            } else {
                Err(E8Error::UncorrectableCorruption {
                    offset: cell_offset,
                })
            }
        }
        2 => {
            // A single value coordinate v[k] was corrupted iff mismatches are adjacent: {k, (k+1)%8}.
            let mut target_k = None;
            for k in 0..8 {
                if mismatch[k] && mismatch[(k + 1) % 8] {
                    target_k = Some(k);
                    break;
                }
            }
            let Some(k) = target_k else {
                return Err(E8Error::UncorrectableCorruption {
                    offset: cell_offset,
                });
            };
            let healed_val = v[(k + 7) % 8].wrapping_add(d[k]);
            v[k] = healed_val;

            // Cross-verify right-hand neighbor delta and cell XOR parity.
            let right_ok = v[(k + 1) % 8].wrapping_sub(v[k]) == d[(k + 1) % 8];
            let healed_xor = v.iter().fold(0u8, |acc, &b| acc ^ b);
            if right_ok && healed_xor == p {
                Ok((v, 1))
            } else {
                Err(E8Error::UncorrectableCorruption {
                    offset: cell_offset,
                })
            }
        }
        _ => Err(E8Error::UncorrectableCorruption {
            offset: cell_offset,
        }),
    }
}

/// Uncompressed E8 holographic byte buffer:
/// 12-byte TMR (triple-modular redundant) length header + sequence of 17-byte E8 lattice cells.
/// Any single-byte flip in the header OR in every 17-byte cell self-heals deterministically.
pub struct E8HoloBuffer;

impl E8HoloBuffer {
    pub fn encode(raw: &[u8]) -> Vec<u8> {
        let len_bytes = (raw.len() as u32).to_le_bytes();
        let num_cells = raw.len().div_ceil(8);
        let mut out = Vec::with_capacity(12 + num_cells * E8_CELL_ENCODED_LEN);
        // Triple-redundant 4-byte length header so header flips self-heal via majority vote.
        out.extend_from_slice(&len_bytes);
        out.extend_from_slice(&len_bytes);
        out.extend_from_slice(&len_bytes);

        for chunk in raw.chunks(8) {
            let mut vals = [0u8; 8];
            vals[..chunk.len()].copy_from_slice(chunk);
            out.extend_from_slice(&encode_e8_cell(vals));
        }
        out
    }

    pub fn decode(encoded: &[u8]) -> Result<(Vec<u8>, usize), E8Error> {
        if encoded.len() < 12 {
            return Err(E8Error::InvalidFormat("E8HoloBuffer shorter than 12-byte header"));
        }
        let body = &encoded[12..];
        if !body.len().is_multiple_of(E8_CELL_ENCODED_LEN) {
            return Err(E8Error::InvalidFormat("E8HoloBuffer body not aligned to 17-byte cells"));
        }

        let mut healed_total = 0usize;
        let mut len_bytes = [0u8; 4];
        for i in 0..4 {
            let a = encoded[i];
            let b = encoded[4 + i];
            let c = encoded[8 + i];
            if a == b && b == c {
                len_bytes[i] = a;
            } else if a == b || a == c {
                len_bytes[i] = a;
                healed_total += 1;
            } else if b == c {
                len_bytes[i] = b;
                healed_total += 1;
            } else {
                return Err(E8Error::UncorrectableCorruption { offset: i });
            }
        }
        let raw_len = u32::from_le_bytes(len_bytes) as usize;
        let expected_cells = raw_len.div_ceil(8);
        if body.len() != expected_cells * E8_CELL_ENCODED_LEN {
            return Err(E8Error::LengthMismatch {
                expected: expected_cells * E8_CELL_ENCODED_LEN,
                actual: body.len(),
            });
        }

        let mut out = Vec::with_capacity(expected_cells * 8);
        for (idx, chunk) in body.chunks_exact(E8_CELL_ENCODED_LEN).enumerate() {
            let cell: &[u8; E8_CELL_ENCODED_LEN] = chunk
                .try_into()
                .map_err(|_| E8Error::InvalidFormat("cell slice mismatch"))?;
            let (vals, healed) = decode_e8_cell(cell, 12 + idx * E8_CELL_ENCODED_LEN)?;
            healed_total += healed;
            out.extend_from_slice(&vals);
        }
        out.truncate(raw_len);
        Ok((out, healed_total))
    }
}

// ---------------------------------------------------------------------------
// Layer 2: Invertible E8 Transforms + LZ4 + GF(256) Dual-Syndrome Striping
// ---------------------------------------------------------------------------

pub fn apply_e8_transform(raw: &[u8], transform: E8Transform) -> Vec<u8> {
    match transform {
        E8Transform::Raw => raw.to_vec(),
        E8Transform::NeighborDelta => {
            let mut out = Vec::with_capacity(raw.len());
            let mut prev = 0u8;
            for &b in raw {
                out.push(b.wrapping_sub(prev));
                prev = b;
            }
            out
        }
        E8Transform::Word32PlaneDelta => apply_stride_plane_delta(raw, 32),
        E8Transform::Stride8PlaneDelta => apply_stride_plane_delta(raw, 8),
    }
}

pub fn invert_e8_transform(transformed: &[u8], transform: E8Transform) -> Vec<u8> {
    match transform {
        E8Transform::Raw => transformed.to_vec(),
        E8Transform::NeighborDelta => {
            let mut out = Vec::with_capacity(transformed.len());
            let mut acc = 0u8;
            for &d in transformed {
                acc = acc.wrapping_add(d);
                out.push(acc);
            }
            out
        }
        E8Transform::Word32PlaneDelta => invert_stride_plane_delta(transformed, 32),
        E8Transform::Stride8PlaneDelta => invert_stride_plane_delta(transformed, 8),
    }
}

fn apply_stride_plane_delta(raw: &[u8], stride: usize) -> Vec<u8> {
    let n = raw.len();
    let full_rows = n / stride;
    let rem = n % stride;
    let mut out = Vec::with_capacity(n);

    for lane in 0..stride {
        let mut prev = 0u8;
        for row in 0..full_rows {
            let b = raw[row * stride + lane];
            out.push(b.wrapping_sub(prev));
            prev = b;
        }
    }
    // Tail bytes (fewer than `stride`) use sequential neighbor-delta.
    let mut prev = 0u8;
    for &b in &raw[full_rows * stride..full_rows * stride + rem] {
        out.push(b.wrapping_sub(prev));
        prev = b;
    }
    out
}

fn invert_stride_plane_delta(transformed: &[u8], stride: usize) -> Vec<u8> {
    let n = transformed.len();
    let full_rows = n / stride;
    let rem = n % stride;
    let mut out = vec![0u8; n];

    let mut cursor = 0usize;
    for lane in 0..stride {
        let mut acc = 0u8;
        for row in 0..full_rows {
            acc = acc.wrapping_add(transformed[cursor]);
            cursor += 1;
            out[row * stride + lane] = acc;
        }
    }
    let mut acc = 0u8;
    for i in 0..rem {
        acc = acc.wrapping_add(transformed[cursor]);
        cursor += 1;
        out[full_rows * stride + i] = acc;
    }
    out
}

/// Encodes arbitrary bytes into 253-byte GF(256) dual-syndrome `(P, Q)` codewords.
/// Every 253 data bytes produce 255 encoded bytes (0.79% overhead), healing any single-byte
/// corruption within each codeword (data OR parity byte).
pub fn encode_gf256_codewords(data: &[u8]) -> Vec<u8> {
    let chunks = data.len().div_ceil(GF256_CODEWORD_DATA_LEN);
    let mut out = Vec::with_capacity(data.len() + chunks * 2);
    for chunk in data.chunks(GF256_CODEWORD_DATA_LEN) {
        let mut p = 0u8;
        let mut q = 0u8;
        for (i, &b) in chunk.iter().enumerate() {
            p ^= b;
            q ^= gf_mul(b, GF_EXP[i]);
        }
        out.extend_from_slice(chunk);
        out.push(p);
        out.push(q);
    }
    out
}

/// Decodes GF(256) dual-syndrome codewords, healing up to 1 corrupted byte per 255-byte codeword.
pub fn decode_gf256_codewords(encoded: &[u8]) -> Result<(Vec<u8>, usize), E8Error> {
    if encoded.is_empty() {
        return Err(E8Error::InvalidFormat("empty GF(256) encoded block"));
    }
    let tail = encoded.len() % GF256_CODEWORD_TOTAL_LEN;
    if tail == 1 || tail == 2 {
        return Err(E8Error::InvalidFormat("truncated GF(256) codeword"));
    }

    let full_chunks = encoded.len() / GF256_CODEWORD_TOTAL_LEN;
    let out_cap = full_chunks * GF256_CODEWORD_DATA_LEN + tail.saturating_sub(2);
    let mut out = Vec::with_capacity(out_cap);
    let mut healed_total = 0usize;
    let mut offset = 0usize;

    while offset < encoded.len() {
        let cw_len = (encoded.len() - offset).min(GF256_CODEWORD_TOTAL_LEN);
        let data_len = cw_len - 2;
        let cw = &encoded[offset..offset + cw_len];
        let data_slice = &cw[..data_len];
        let recv_p = cw[data_len];
        let recv_q = cw[data_len + 1];

        let out_start = out.len();
        out.extend_from_slice(data_slice);

        let mut calc_p = 0u8;
        let mut calc_q = 0u8;
        for (i, &b) in data_slice.iter().enumerate() {
            calc_p ^= b;
            calc_q ^= gf_mul(b, GF_EXP[i]);
        }

        let s0 = recv_p ^ calc_p;
        let s1 = recv_q ^ calc_q;

        match (s0, s1) {
            (0, 0) => {}
            (_, 0) | (0, _) => {
                // Error isolated to parity byte P or Q; data bytes are intact.
                healed_total += 1;
            }
            (err_val, weighted_err) => {
                let alpha_k = gf_div(weighted_err, err_val);
                let k = GF_LOG[alpha_k as usize] as usize;
                if k < data_len {
                    out[out_start + k] ^= err_val;
                    healed_total += 1;
                } else {
                    return Err(E8Error::UncorrectableCorruption { offset });
                }
            }
        }

        offset += cw_len;
    }

    Ok((out, healed_total))
}

/// Encodes `raw` into a self-healing, LZ4-compressed E8 sealed block.
/// Automatically selects the best E8 transform (`Raw`, `NeighborDelta`, `Stride8PlaneDelta`,
/// `Word32PlaneDelta`) minimizing compressed size, then wraps the header + compressed stream
/// in GF(256) dual-syndrome codewords.
pub fn e8_encode_block_with_report(raw: &[u8]) -> E8EncodeReport {
    let candidates: &[E8Transform] = if raw.len() >= 64 {
        &[
            E8Transform::Raw,
            E8Transform::NeighborDelta,
            E8Transform::Stride8PlaneDelta,
            E8Transform::Word32PlaneDelta,
        ]
    } else if raw.len() >= 16 {
        &[
            E8Transform::Raw,
            E8Transform::NeighborDelta,
            E8Transform::Stride8PlaneDelta,
        ]
    } else {
        &[E8Transform::Raw, E8Transform::NeighborDelta]
    };

    let mut best_transform = E8Transform::Raw;
    let mut best_compressed = lz4_flex::block::compress(raw);

    for &candidate in &candidates[1..] {
        let transformed = apply_e8_transform(raw, candidate);
        let compressed = lz4_flex::block::compress(&transformed);
        if compressed.len() < best_compressed.len() {
            best_transform = candidate;
            best_compressed = compressed;
        }
    }

    let raw_len = raw.len();
    let crc = crc32_ieee(raw);
    let mut inner = Vec::with_capacity(E8_BLOCK_HEADER_LEN + best_compressed.len());
    inner.extend_from_slice(&E8_BLOCK_MAGIC);
    inner.push(E8_BLOCK_VERSION);
    inner.push(best_transform as u8);
    inner.extend_from_slice(&0u16.to_le_bytes());
    inner.extend_from_slice(&(raw_len as u32).to_le_bytes());
    inner.extend_from_slice(&crc.to_le_bytes());
    inner.extend_from_slice(&best_compressed);

    let compressed_payload_len = best_compressed.len();
    let encoded = encode_gf256_codewords(&inner);

    E8EncodeReport {
        encoded,
        transform: best_transform,
        raw_len,
        compressed_payload_len,
    }
}

/// Convenience wrapper returning only the encoded bytes.
pub fn e8_encode_block(raw: &[u8]) -> Vec<u8> {
    e8_encode_block_with_report(raw).encoded
}

/// Decodes a self-healing E8 sealed block, automatically repairing single-byte corruptions
/// per 255-byte codeword across the header, LZ4 payload, or parity bytes, then verifies CRC32.
pub fn e8_decode_block(encoded: &[u8]) -> Result<E8DecodeResult, E8Error> {
    let (inner, healed_bytes) = decode_gf256_codewords(encoded)?;
    if inner.len() < E8_BLOCK_HEADER_LEN {
        return Err(E8Error::InvalidFormat("inner block shorter than 16-byte header"));
    }
    if inner[0..4] != E8_BLOCK_MAGIC {
        return Err(E8Error::InvalidFormat("invalid E8 block magic"));
    }
    if inner[4] != E8_BLOCK_VERSION {
        return Err(E8Error::InvalidFormat("unsupported E8 block version"));
    }
    let transform = E8Transform::from_u8(inner[5])?;
    let expected_len = u32::from_le_bytes([inner[8], inner[9], inner[10], inner[11]]) as usize;
    let expected_crc = u32::from_le_bytes([inner[12], inner[13], inner[14], inner[15]]);

    let transformed = lz4_flex::block::decompress(&inner[E8_BLOCK_HEADER_LEN..], expected_len)
        .map_err(|e| E8Error::DecompressionFailed(e.to_string()))?;

    if transformed.len() != expected_len {
        return Err(E8Error::LengthMismatch {
            expected: expected_len,
            actual: transformed.len(),
        });
    }

    let data = invert_e8_transform(&transformed, transform);
    let actual_crc = crc32_ieee(&data);
    if actual_crc != expected_crc {
        return Err(E8Error::ChecksumMismatch {
            expected: expected_crc,
            actual: actual_crc,
        });
    }

    Ok(E8DecodeResult {
        data,
        healed_bytes,
        transform,
    })
}

/// Baseline plain LZ4 compression helper for apples-to-apples ratio accounting.
pub fn plain_lz4_size(raw: &[u8]) -> usize {
    lz4_flex::block::compress_prepend_size(raw).len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gf256_tables_form_valid_field() {
        let mut seen = [false; 256];
        for i in 0..255 {
            let v = GF_EXP[i];
            assert_ne!(v, 0, "EXP[{i}] must be non-zero");
            assert!(!seen[v as usize], "EXP[{i}] = {v} duplicated");
            seen[v as usize] = true;
            assert_eq!(GF_LOG[v as usize] as usize, i);
        }
        for a in 1u8..=255 {
            let inv = gf_div(1, a);
            assert_eq!(gf_mul(a, inv), 1, "a * a^-1 != 1 for a={a}");
        }
    }

    #[test]
    fn e8_holo_cell_heals_every_single_byte_position() {
        let original = [0xde, 0xad, 0xbe, 0xef, 0x01, 0x23, 0x45, 0x67];
        let encoded = encode_e8_cell(original);

        let (dec, healed) = decode_e8_cell(&encoded, 0).expect("clean decode");
        assert_eq!(dec, original);
        assert_eq!(healed, 0);

        for pos in 0..E8_CELL_ENCODED_LEN {
            for mask in [0x01u8, 0x80, 0x5a, 0xff] {
                let mut corrupted = encoded;
                corrupted[pos] ^= mask;
                let (recovered, healed_cnt) = decode_e8_cell(&corrupted, 0)
                    .unwrap_or_else(|e| panic!("failed to heal pos={pos} mask={mask:#x}: {e}"));
                assert_eq!(recovered, original, "mismatch at pos={pos} mask={mask:#x}");
                assert_eq!(healed_cnt, 1, "expected 1 healed byte at pos={pos}");
            }
        }
    }

    #[test]
    fn e8_holo_buffer_roundtrip_and_header_healing() {
        let payload = b"Holosol E8 holographic EVM state diff buffer: 0xF761f24d99Df4717DE6ba8d5543b39440a6B726b";
        let encoded = E8HoloBuffer::encode(payload);
        let (decoded, healed) = E8HoloBuffer::decode(&encoded).expect("clean decode");
        assert_eq!(decoded, payload);
        assert_eq!(healed, 0);

        // Flip every byte in the 12-byte TMR header and every byte in the first 3 cells.
        for pos in 0..encoded.len() {
            let mut corrupted = encoded.clone();
            corrupted[pos] ^= 0x3c;
            let (recovered, healed_cnt) = E8HoloBuffer::decode(&corrupted)
                .unwrap_or_else(|e| panic!("failed at pos={pos}: {e}"));
            assert_eq!(recovered, payload, "mismatch at pos={pos}");
            assert_eq!(healed_cnt, 1, "expected 1 healed byte at pos={pos}");
        }
    }

    #[test]
    fn e8_sealed_block_roundtrip_and_full_bitflip_healing() {
        // Synthetic EVM 32-byte storage words with slow balance increments (like ERC-20 reserves).
        let mut evm_pack = Vec::with_capacity(64 * 32);
        let mut bal: u128 = 1_000_000_000_000_000_000;
        for i in 0..64u128 {
            bal += 250_000 + i * 1_000;
            let mut word = [0u8; 32];
            word[16..32].copy_from_slice(&bal.to_be_bytes());
            evm_pack.extend_from_slice(&word);
        }

        let report = e8_encode_block_with_report(&evm_pack);
        let plain_lz4 = plain_lz4_size(&evm_pack);
        assert!(
            report.encoded.len() < plain_lz4,
            "E8 word32-plane-delta should beat plain LZ4: e8={} vs lz4={}",
            report.encoded.len(),
            plain_lz4
        );

        let clean = e8_decode_block(&report.encoded).expect("clean sealed decode");
        assert_eq!(clean.data, evm_pack);
        assert_eq!(clean.healed_bytes, 0);

        // Flip EVERY SINGLE BYTE position across the entire serialized E8 sealed block
        // (header magic, version, transform, raw_len, CRC32, LZ4 stream, AND GF256 parity!).
        for pos in 0..report.encoded.len() {
            let mut corrupted = report.encoded.clone();
            corrupted[pos] ^= 0x55;
            let res = e8_decode_block(&corrupted)
                .unwrap_or_else(|e| panic!("failed healing sealed block at byte {pos}: {e}"));
            assert_eq!(res.data, evm_pack, "data mismatch after healing byte {pos}");
            assert_eq!(res.healed_bytes, 1, "expected 1 healed byte at {pos}");
        }
    }

    #[test]
    fn e8_sealed_block_detects_uncorrectable_burst_corruption() {
        let payload = vec![0x42u8; 1024];
        let encoded = e8_encode_block(&payload);
        let mut corrupted = encoded.clone();
        // Corrupt 4 bytes inside the same codeword so recovery must fail rather than return bad data.
        for i in 0..4.min(corrupted.len()) {
            corrupted[i] ^= 0xFF;
        }
        assert!(e8_decode_block(&corrupted).is_err());
    }
}
