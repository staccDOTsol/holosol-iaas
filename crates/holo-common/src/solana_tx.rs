//! Minimal, zero-bloat Solana wire transaction parser + co-signer for x402 `exact` payments.
//!
//! Supports both Legacy and Version 0 (v0) serialized Solana transactions. Extracts signatures,
//! static account keys, compiled instructions, verifies payer Ed25519 signature(s), inspects
//! SPL Token `Transfer` / `TransferChecked` and System Program `Transfer` instructions, and
//! optionally co-signs slot 0 as the gateway's sponsored `feePayer`.

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use thiserror::Error;

pub const SYSTEM_PROGRAM_ID: &str = "11111111111111111111111111111111";
pub const SPL_TOKEN_PROGRAM_ID: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const SPL_TOKEN_2022_PROGRAM_ID: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
pub const V1_TX_PREFIX: u8 = 0x81;

#[derive(Debug, Error)]
pub enum TxParseError {
    #[error("unexpected end of transaction wire")]
    Truncated,
    #[error("invalid compact-u16 encoding")]
    InvalidCompactU16,
    #[error("unsupported transaction version: {0}")]
    UnsupportedVersion(u8),
    #[error("signature count {0} exceeds required signers {1}")]
    SignatureMismatch(usize, usize),
    #[error("invalid Ed25519 signature for signer {0}")]
    InvalidSignerSignature(String),
    #[error("no qualifying payment instruction found for pay_to={0} min_amount={1}")]
    PaymentNotFound(String, u64),
    #[error("fee payer pubkey mismatch")]
    FeePayerMismatch,
}

#[derive(Debug, Clone)]
pub struct CompiledIx {
    pub program_id_index: u8,
    pub account_indices: Vec<u8>,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct DecodedSolanaTx {
    pub raw: Vec<u8>,
    pub message_offset: usize,
    pub message_end: usize,
    pub signatures_offset: usize,
    pub is_v0: bool,
    pub is_v1: bool,
    pub signatures: Vec<[u8; 64]>,
    pub num_required_signatures: u8,
    pub account_keys: Vec<[u8; 32]>,
    pub recent_blockhash: [u8; 32],
    pub instructions: Vec<CompiledIx>,
}

#[derive(Debug, Clone)]
pub struct VerifiedPaymentTransfer {
    pub payer: String,
    pub destination: String,
    pub amount: u64,
    pub is_spl_token: bool,
    pub first_signature: String,
}

fn read_compact_u16(data: &[u8], cursor: &mut usize) -> Result<usize, TxParseError> {
    let mut val: usize = 0;
    let mut shift = 0;
    for i in 0..3 {
        let b = *data.get(*cursor).ok_or(TxParseError::Truncated)?;
        *cursor += 1;
        val |= ((b & 0x7f) as usize) << shift;
        if (b & 0x80) == 0 {
            if i == 2 && b > 3 {
                return Err(TxParseError::InvalidCompactU16);
            }
            return Ok(val);
        }
        shift += 7;
    }
    Err(TxParseError::InvalidCompactU16)
}

fn read_bytes<'a>(data: &'a [u8], cursor: &mut usize, n: usize) -> Result<&'a [u8], TxParseError> {
    let end = cursor.checked_add(n).ok_or(TxParseError::Truncated)?;
    let slice = data.get(*cursor..end).ok_or(TxParseError::Truncated)?;
    *cursor = end;
    Ok(slice)
}

impl DecodedSolanaTx {
    pub fn decode(raw: &[u8]) -> Result<Self, TxParseError> {
        let first_byte = *raw.first().ok_or(TxParseError::Truncated)?;
        // SIMD-0385 Transaction V1 starts directly with 0x81 (MSB set); legacy/v0 start with compact-u16 sig count (MSB clear).
        if first_byte == V1_TX_PREFIX {
            return Self::decode_v1(raw);
        }
        if (first_byte & 0x80) != 0 {
            return Err(TxParseError::UnsupportedVersion(first_byte & 0x7f));
        }

        let mut cur = 0usize;
        let sig_count = read_compact_u16(raw, &mut cur)?;
        let signatures_offset = cur;
        let mut signatures = Vec::with_capacity(sig_count);
        for _ in 0..sig_count {
            let s: [u8; 64] = read_bytes(raw, &mut cur, 64)?
                .try_into()
                .map_err(|_| TxParseError::Truncated)?;
            signatures.push(s);
        }

        let message_offset = cur;
        let first_msg_byte = *raw.get(cur).ok_or(TxParseError::Truncated)?;
        let is_v0 = (first_msg_byte & 0x80) != 0;
        if is_v0 {
            let version = first_msg_byte & 0x7f;
            if version != 0 {
                return Err(TxParseError::UnsupportedVersion(version));
            }
            cur += 1;
        }

        let header = read_bytes(raw, &mut cur, 3)?;
        let num_required_signatures = header[0];
        if num_required_signatures == 0 {
            return Err(TxParseError::SignatureMismatch(signatures.len(), 1));
        }
        if signatures.len() != num_required_signatures as usize {
            return Err(TxParseError::SignatureMismatch(
                signatures.len(),
                num_required_signatures as usize,
            ));
        }

        let key_count = read_compact_u16(raw, &mut cur)?;
        let mut account_keys = Vec::with_capacity(key_count);
        for _ in 0..key_count {
            let k: [u8; 32] = read_bytes(raw, &mut cur, 32)?
                .try_into()
                .map_err(|_| TxParseError::Truncated)?;
            account_keys.push(k);
        }

        let recent_blockhash: [u8; 32] = read_bytes(raw, &mut cur, 32)?
            .try_into()
            .map_err(|_| TxParseError::Truncated)?;

        let ix_count = read_compact_u16(raw, &mut cur)?;
        let mut instructions = Vec::with_capacity(ix_count);
        for _ in 0..ix_count {
            let program_id_index = *read_bytes(raw, &mut cur, 1)?
                .first()
                .ok_or(TxParseError::Truncated)?;
            let acct_len = read_compact_u16(raw, &mut cur)?;
            let account_indices = read_bytes(raw, &mut cur, acct_len)?.to_vec();
            let data_len = read_compact_u16(raw, &mut cur)?;
            let data = read_bytes(raw, &mut cur, data_len)?.to_vec();
            instructions.push(CompiledIx {
                program_id_index,
                account_indices,
                data,
            });
        }

        Ok(Self {
            raw: raw.to_vec(),
            message_offset,
            message_end: raw.len(),
            signatures_offset,
            is_v0,
            is_v1: false,
            signatures,
            num_required_signatures,
            account_keys,
            recent_blockhash,
            instructions,
        })
    }

    /// Decodes a SIMD-0385 Transaction V1 (`0x81`) wire packet:
    /// `[0x81][header:3B][config_mask:u32le][blockhash:32B][num_ix:u8][num_addrs:u8]`
    /// `[addrs:32B*N][config_vals:4B*popcnt(mask)][ix_headers:4B*M][ix_payloads][sigs:64B*S]`
    fn decode_v1(raw: &[u8]) -> Result<Self, TxParseError> {
        let mut cur = 0usize;
        let prefix = *read_bytes(raw, &mut cur, 1)?.first().ok_or(TxParseError::Truncated)?;
        if prefix != V1_TX_PREFIX {
            return Err(TxParseError::UnsupportedVersion(prefix & 0x7f));
        }

        let header = read_bytes(raw, &mut cur, 3)?;
        let num_required_signatures = header[0];
        if num_required_signatures == 0 {
            return Err(TxParseError::SignatureMismatch(0, 1));
        }

        let mask_bytes: [u8; 4] = read_bytes(raw, &mut cur, 4)?
            .try_into()
            .map_err(|_| TxParseError::Truncated)?;
        let config_mask = u32::from_le_bytes(mask_bytes);
        let config_words = config_mask.count_ones() as usize;

        let recent_blockhash: [u8; 32] = read_bytes(raw, &mut cur, 32)?
            .try_into()
            .map_err(|_| TxParseError::Truncated)?;

        let counts = read_bytes(raw, &mut cur, 2)?;
        let num_instructions = counts[0] as usize;
        let num_addresses = counts[1] as usize;

        let mut account_keys = Vec::with_capacity(num_addresses);
        for _ in 0..num_addresses {
            let k: [u8; 32] = read_bytes(raw, &mut cur, 32)?
                .try_into()
                .map_err(|_| TxParseError::Truncated)?;
            account_keys.push(k);
        }

        // Skip packed 4-byte config values (1 word per set bit in config_mask)
        let _config_vals = read_bytes(raw, &mut cur, config_words.saturating_mul(4))?;

        // Read fixed 4-byte V1 instruction headers: (program_id_index: u8, num_accounts: u8, data_len: u16le)
        let mut ix_headers: Vec<(u8, usize, usize)> = Vec::with_capacity(num_instructions);
        for _ in 0..num_instructions {
            let h = read_bytes(raw, &mut cur, 4)?;
            let prog_idx = h[0];
            let num_accts = h[1] as usize;
            let data_len = u16::from_le_bytes([h[2], h[3]]) as usize;
            ix_headers.push((prog_idx, num_accts, data_len));
        }

        // Read contiguous instruction payloads: for each ix, account_indices then data
        let mut instructions = Vec::with_capacity(num_instructions);
        for (program_id_index, num_accts, data_len) in ix_headers {
            let account_indices = read_bytes(raw, &mut cur, num_accts)?.to_vec();
            let data = read_bytes(raw, &mut cur, data_len)?.to_vec();
            instructions.push(CompiledIx {
                program_id_index,
                account_indices,
                data,
            });
        }

        let message_end = cur;
        let signatures_offset = cur;
        let sig_count = num_required_signatures as usize;
        let mut signatures = Vec::with_capacity(sig_count);
        for _ in 0..sig_count {
            let s: [u8; 64] = read_bytes(raw, &mut cur, 64)?
                .try_into()
                .map_err(|_| TxParseError::Truncated)?;
            signatures.push(s);
        }

        Ok(Self {
            raw: raw.to_vec(),
            message_offset: 0,
            message_end,
            signatures_offset,
            is_v0: false,
            is_v1: true,
            signatures,
            num_required_signatures,
            account_keys,
            recent_blockhash,
            instructions,
        })
    }

    pub fn message_bytes(&self) -> &[u8] {
        &self.raw[self.message_offset..self.message_end]
    }

    /// Co-signs signature slot 0 if `account_keys[0]` equals `fee_payer_key.verifying_key()`.
    /// Returns the updated raw transaction bytes.
    pub fn cosign_as_fee_payer(&mut self, fee_payer_key: &SigningKey) -> Result<&[u8], TxParseError> {
        let expected = fee_payer_key.verifying_key().to_bytes();
        let Some(first_key) = self.account_keys.first() else {
            return Err(TxParseError::FeePayerMismatch);
        };
        if *first_key != expected {
            return Err(TxParseError::FeePayerMismatch);
        }
        let sig = fee_payer_key.sign(self.message_bytes()).to_bytes();
        let Some(slot0) = self.signatures.first_mut() else {
            return Err(TxParseError::SignatureMismatch(0, 1));
        };
        *slot0 = sig;

        // Patch signature 0 directly in `self.raw` at `signatures_offset` (works for legacy, v0, and v1!).
        let start = self.signatures_offset;
        if start + 64 > self.raw.len() {
            return Err(TxParseError::Truncated);
        }
        self.raw[start..start + 64].copy_from_slice(&sig);
        Ok(&self.raw)
    }

    /// Verifies every required signer except an optional unsponsored slot 0 `fee_payer`
    /// (which the gateway will co-sign after verification).
    pub fn verify_signatures(&self, sponsor_pubkey: Option<[u8; 32]>) -> Result<(), TxParseError> {
        let req_sigs = self.num_required_signatures as usize;
        if req_sigs == 0 || self.signatures.len() != req_sigs {
            return Err(TxParseError::SignatureMismatch(
                self.signatures.len(),
                req_sigs.max(1),
            ));
        }
        let msg = self.message_bytes();
        for i in 0..req_sigs {
            let key = *self.account_keys.get(i).ok_or(TxParseError::Truncated)?;
            if i == 0 && sponsor_pubkey == Some(key) && self.signatures[0] == [0u8; 64] {
                continue;
            }
            let vk = VerifyingKey::from_bytes(&key)
                .map_err(|_| TxParseError::InvalidSignerSignature(bs58::encode(key).into_string()))?;
            let sig = Signature::from_bytes(&self.signatures[i]);
            vk.verify(msg, &sig).map_err(|_| {
                TxParseError::InvalidSignerSignature(bs58::encode(key).into_string())
            })?;
        }
        Ok(())
    }

    /// Verifies that the transaction transfers at least `min_amount` to `pay_to`
    /// via either SPL Token / Token-2022 (`Transfer` / `TransferChecked`) or System `Transfer`.
    pub fn verify_payment_instruction(
        &self,
        pay_to: &str,
        min_amount: u64,
        expect_spl_token: bool,
    ) -> Result<VerifiedPaymentTransfer, TxParseError> {
        let system_id = bs58::decode(SYSTEM_PROGRAM_ID)
            .into_vec()
            .unwrap_or_default();
        let spl_id = bs58::decode(SPL_TOKEN_PROGRAM_ID)
            .into_vec()
            .unwrap_or_default();
        let spl22_id = bs58::decode(SPL_TOKEN_2022_PROGRAM_ID)
            .into_vec()
            .unwrap_or_default();
        let target_bytes = bs58::decode(pay_to)
            .into_vec()
            .map_err(|_| TxParseError::PaymentNotFound(pay_to.into(), min_amount))?;

        let first_sig = self
            .signatures
            .first()
            .map(|s| bs58::encode(s).into_string())
            .unwrap_or_default();

        for ix in &self.instructions {
            let Some(prog) = self.account_keys.get(ix.program_id_index as usize) else {
                continue;
            };

            if !expect_spl_token && prog.as_slice() == system_id.as_slice() {
                // SystemProgram::Transfer => u32 LE opcode 2 + u64 LE lamports
                if ix.data.len() >= 12
                    && u32::from_le_bytes(ix.data[0..4].try_into().unwrap()) == 2
                    && ix.account_indices.len() >= 2
                {
                    let from_idx = ix.account_indices[0] as usize;
                    if from_idx >= self.num_required_signatures as usize {
                        continue;
                    }
                    let amount = u64::from_le_bytes(ix.data[4..12].try_into().unwrap());
                    let from_k = self.account_keys.get(from_idx);
                    let to_k = self.account_keys.get(ix.account_indices[1] as usize);
                    if let (Some(from_k), Some(to_k)) = (from_k, to_k)
                        && to_k.as_slice() == target_bytes.as_slice()
                        && amount >= min_amount
                    {
                        return Ok(VerifiedPaymentTransfer {
                            payer: bs58::encode(from_k).into_string(),
                            destination: pay_to.to_string(),
                            amount,
                            is_spl_token: false,
                            first_signature: first_sig,
                        });
                    }
                }
            } else if expect_spl_token
                && (prog.as_slice() == spl_id.as_slice() || prog.as_slice() == spl22_id.as_slice())
            {
                // SPL Transfer (opcode 3: [source, dest, authority], data = [3, amount:u64])
                if ix.data.len() >= 9 && ix.data[0] == 3 && ix.account_indices.len() >= 3 {
                    let auth_idx = ix.account_indices[2] as usize;
                    if auth_idx >= self.num_required_signatures as usize {
                        continue;
                    }
                    let amount = u64::from_le_bytes(ix.data[1..9].try_into().unwrap());
                    let dest_k = self.account_keys.get(ix.account_indices[1] as usize);
                    let auth_k = self.account_keys.get(auth_idx);
                    if let (Some(dest_k), Some(auth_k)) = (dest_k, auth_k)
                        && dest_k.as_slice() == target_bytes.as_slice()
                        && amount >= min_amount
                    {
                        return Ok(VerifiedPaymentTransfer {
                            payer: bs58::encode(auth_k).into_string(),
                            destination: pay_to.to_string(),
                            amount,
                            is_spl_token: true,
                            first_signature: first_sig,
                        });
                    }
                }
                // SPL TransferChecked (opcode 12: [source, mint, dest, authority], data = [12, amount:u64, decimals:u8])
                if ix.data.len() >= 10 && ix.data[0] == 12 && ix.account_indices.len() >= 4 {
                    let auth_idx = ix.account_indices[3] as usize;
                    if auth_idx >= self.num_required_signatures as usize {
                        continue;
                    }
                    let amount = u64::from_le_bytes(ix.data[1..9].try_into().unwrap());
                    let dest_k = self.account_keys.get(ix.account_indices[2] as usize);
                    let auth_k = self.account_keys.get(auth_idx);
                    if let (Some(dest_k), Some(auth_k)) = (dest_k, auth_k)
                        && dest_k.as_slice() == target_bytes.as_slice()
                        && amount >= min_amount
                    {
                        return Ok(VerifiedPaymentTransfer {
                            payer: bs58::encode(auth_k).into_string(),
                            destination: pay_to.to_string(),
                            amount,
                            is_spl_token: true,
                            first_signature: first_sig,
                        });
                    }
                }
            }
        }

        Err(TxParseError::PaymentNotFound(pay_to.into(), min_amount))
    }
}

/// Helper used by tests & CLI to craft a valid legacy System Transfer transaction wire.
pub fn build_test_system_transfer_tx(
    payer_key: &SigningKey,
    dest_pubkey: [u8; 32],
    lamports: u64,
    recent_blockhash: [u8; 32],
    fee_payer_sponsor: Option<[u8; 32]>,
) -> Vec<u8> {
    let payer_pk = payer_key.verifying_key().to_bytes();
    let sys_pk: [u8; 32] = bs58::decode(SYSTEM_PROGRAM_ID)
        .into_vec()
        .unwrap()
        .try_into()
        .unwrap();

    let (keys, num_sigs, from_idx, to_idx, prog_idx) = if let Some(sponsor) = fee_payer_sponsor {
        (vec![sponsor, payer_pk, dest_pubkey, sys_pk], 2u8, 1u8, 2u8, 3u8)
    } else {
        (vec![payer_pk, dest_pubkey, sys_pk], 1u8, 0u8, 1u8, 2u8)
    };

    let mut msg = Vec::new();
    msg.push(num_sigs);
    msg.push(0); // readonly signed
    msg.push(1); // readonly unsigned (system program)
    msg.push(keys.len() as u8);
    for k in &keys {
        msg.extend_from_slice(k);
    }
    msg.extend_from_slice(&recent_blockhash);
    msg.push(1); // 1 ix
    msg.push(prog_idx);
    msg.push(2); // 2 accounts
    msg.push(from_idx);
    msg.push(to_idx);
    let mut ix_data = Vec::with_capacity(12);
    ix_data.extend_from_slice(&2u32.to_le_bytes());
    ix_data.extend_from_slice(&lamports.to_le_bytes());
    msg.push(ix_data.len() as u8);
    msg.extend_from_slice(&ix_data);

    let payer_sig = payer_key.sign(&msg).to_bytes();
    let mut tx = Vec::new();
    tx.push(num_sigs);
    if fee_payer_sponsor.is_some() {
        tx.extend_from_slice(&[0u8; 64]); // placeholder for gateway feePayer co-sign
    }
    tx.extend_from_slice(&payer_sig);
    tx.extend_from_slice(&msg);
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_cosign_and_verify_sponsored_transfer() {
        let sponsor = SigningKey::from_bytes(&[3u8; 32]);
        let user = SigningKey::from_bytes(&[4u8; 32]);
        let dest = [5u8; 32];
        let dest_str = bs58::encode(dest).into_string();

        let raw = build_test_system_transfer_tx(
            &user,
            dest,
            1_000_000,
            [8u8; 32],
            Some(sponsor.verifying_key().to_bytes()),
        );
        let mut decoded = DecodedSolanaTx::decode(&raw).unwrap();
        decoded
            .verify_signatures(Some(sponsor.verifying_key().to_bytes()))
            .unwrap();
        decoded.cosign_as_fee_payer(&sponsor).unwrap();
        decoded.verify_signatures(None).unwrap();
        let verified = decoded
            .verify_payment_instruction(&dest_str, 500_000, false)
            .unwrap();
        assert_eq!(verified.amount, 1_000_000);
        assert_eq!(verified.payer, bs58::encode(user.verifying_key().as_bytes()).into_string());
    }

    #[test]
    fn decode_verify_and_cosign_simd_0385_v1_transaction() {
        let payer_key = SigningKey::from_bytes(&[7u8; 32]);
        let payer_pk = payer_key.verifying_key().to_bytes();
        let dest_pk = [9u8; 32];
        let dest_str = bs58::encode(dest_pk).into_string();
        let sys_pk: [u8; 32] = bs58::decode(SYSTEM_PROGRAM_ID)
            .into_vec()
            .unwrap()
            .try_into()
            .unwrap();
        let blockhash = [0x42u8; 32];

        // Build canonical SIMD-0385 V1 (0x81) wire message with config_mask = 0x0f (4 u32 words)
        let mut msg = Vec::new();
        msg.push(V1_TX_PREFIX); // 0x81
        msg.push(1); // num_required_signatures
        msg.push(0); // num_readonly_signed
        msg.push(1); // num_readonly_unsigned (System Program)
        msg.extend_from_slice(&0x0fu32.to_le_bytes()); // transaction_config_mask (4 words)
        msg.extend_from_slice(&blockhash); // lifetime specifier
        msg.push(1); // num_instructions
        msg.push(3); // num_addresses
        msg.extend_from_slice(&payer_pk);
        msg.extend_from_slice(&dest_pk);
        msg.extend_from_slice(&sys_pk);
        // 4 config u32 words (priority fee lo/hi, cu limit, loaded accounts data size)
        msg.extend_from_slice(&1_000u32.to_le_bytes());
        msg.extend_from_slice(&0u32.to_le_bytes());
        msg.extend_from_slice(&200_000u32.to_le_bytes());
        msg.extend_from_slice(&65_536u32.to_le_bytes());
        // V1InstructionHeader: program_id_index=2, num_accounts=2, data_len=12
        let mut ix_data = Vec::with_capacity(12);
        ix_data.extend_from_slice(&2u32.to_le_bytes()); // System Transfer
        ix_data.extend_from_slice(&750_000u64.to_le_bytes());
        msg.push(2);
        msg.push(2);
        msg.extend_from_slice(&(ix_data.len() as u16).to_le_bytes());
        // Contiguous payload: accounts [0, 1] + ix_data
        msg.extend_from_slice(&[0u8, 1u8]);
        msg.extend_from_slice(&ix_data);

        // Trailing signature (after V1 message!)
        let sig = payer_key.sign(&msg).to_bytes();
        let mut raw_v1 = msg.clone();
        raw_v1.extend_from_slice(&sig);

        let decoded = DecodedSolanaTx::decode(&raw_v1).unwrap();
        assert!(decoded.is_v1);
        assert!(!decoded.is_v0);
        assert_eq!(decoded.num_required_signatures, 1);
        assert_eq!(decoded.account_keys.len(), 3);
        assert_eq!(decoded.recent_blockhash, blockhash);
        assert_eq!(decoded.instructions.len(), 1);
        assert_eq!(decoded.instructions[0].program_id_index, 2);
        assert_eq!(decoded.instructions[0].account_indices, vec![0, 1]);
        assert_eq!(decoded.signatures[0], sig);
        decoded.verify_signatures(None).unwrap();
        let verified = decoded
            .verify_payment_instruction(&dest_str, 500_000, false)
            .unwrap();
        assert_eq!(verified.amount, 750_000);
        assert_eq!(verified.payer, bs58::encode(payer_pk).into_string());
    }

    #[test]
    fn zero_signature_tx_and_unsigned_payer_are_rejected() {
        // 1. Legacy tx with 0 required signatures must be rejected (no panic on signatures[0])
        let mut raw_zero = vec![0u8]; // sig_count = 0
        raw_zero.extend_from_slice(&[0u8, 0u8, 0u8]); // header: num_required_signatures = 0
        raw_zero.push(0u8); // key_count = 0
        raw_zero.extend_from_slice(&[0u8; 32]); // blockhash
        raw_zero.push(0u8); // ix_count = 0
        assert!(DecodedSolanaTx::decode(&raw_zero).is_err());

        // 2. Signed tx where System::Transfer `from` index is >= num_required_signatures (unsigned victim!)
        let attacker = SigningKey::from_bytes(&[55u8; 32]);
        let attacker_pk = attacker.verifying_key().to_bytes();
        let victim_pk = [66u8; 32];
        let dest_pk = [77u8; 32];
        let dest_str = bs58::encode(dest_pk).into_string();
        let sys_pk: [u8; 32] = bs58::decode(SYSTEM_PROGRAM_ID)
            .into_vec()
            .unwrap()
            .try_into()
            .unwrap();
        let mut ix_data = Vec::with_capacity(12);
        ix_data.extend_from_slice(&2u32.to_le_bytes());
        ix_data.extend_from_slice(&500_000u64.to_le_bytes());
        let mut msg = vec![1, 0, 1, 4]; // 1 required sig (attacker only!), 4 keys
        msg.extend_from_slice(&attacker_pk); // idx 0 (signed)
        msg.extend_from_slice(&victim_pk); // idx 1 (UNSIGNED!)
        msg.extend_from_slice(&dest_pk); // idx 2
        msg.extend_from_slice(&sys_pk); // idx 3
        msg.extend_from_slice(&[1u8; 32]); // blockhash
        msg.push(1); // 1 ix
        msg.extend_from_slice(&[3, 2, 1, 2, ix_data.len() as u8]); // from=1 (unsigned!), to=2
        msg.extend_from_slice(&ix_data);
        let sig = attacker.sign(&msg).to_bytes();
        let mut wire = vec![1];
        wire.extend_from_slice(&sig);
        wire.extend_from_slice(&msg);

        let decoded = DecodedSolanaTx::decode(&wire).unwrap();
        decoded.verify_signatures(None).unwrap();
        assert!(
            decoded
                .verify_payment_instruction(&dest_str, 100_000, false)
                .is_err()
        );
    }
}
