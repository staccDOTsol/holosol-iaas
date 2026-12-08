//! Holosol x402 `batch-settlement` On-Chain Voucher Escrow Program (Solana SBF).
//!
//! Allows any agent or app to deposit SOL (or SPL USDC via vault ATA) once into a deterministic
//! Channel PDA `["holo-escrow", payer, payee, asset]`, then issue unlimited sub-millisecond
//! off-chain Ed25519 monotonic vouchers (`holosol-x402-voucher-v1`, 175 bytes).
//!
//! The gateway sweeps the highest voucher on-chain in 1 transaction by including Solana's native
//! `Ed25519SigVerify111111111111111111111111111` precompile instruction in the same tx.

#![allow(unexpected_cfgs)]

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::{instructions as ix_sysvar, Sysvar},
};

pub const CHANNEL_SEED: &[u8] = b"holo-escrow";
pub const VOUCHER_DOMAIN_PREFIX: &[u8] = b"holosol-x402-voucher-v1";
pub const CLOSE_TIMELOCK_SECS: i64 = 3_600; // 1h grace window for gateway to sweep final voucher
pub const CHANNEL_ACCOUNT_SIZE: usize = 1 + 32 + 32 + 32 + 8 + 8 + 8 + 8 + 1; // 130 bytes

/// Native Ed25519 signature verification precompile program ID.
pub const ED25519_PROGRAM_ID: Pubkey =
    solana_program::pubkey!("Ed25519SigVerify111111111111111111111111111");

/// Native SOL wrapped-mint sentinel (`So11111111111111111111111111111111111111112`).
pub const NATIVE_SOL_MINT: Pubkey =
    solana_program::pubkey!("So11111111111111111111111111111111111111112");

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelState {
    pub is_initialized: bool,
    pub payer: Pubkey,
    pub payee: Pubkey,
    pub asset: Pubkey,
    pub deposited: u64,
    pub settled_cumulative: u64,
    pub highest_seq: u64,
    pub unlock_at_unix: i64,
    pub bump: u8,
}

impl ChannelState {
    pub fn pack(&self, dst: &mut [u8]) -> Result<(), ProgramError> {
        if dst.len() < CHANNEL_ACCOUNT_SIZE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        dst[0] = u8::from(self.is_initialized);
        dst[1..33].copy_from_slice(self.payer.as_ref());
        dst[33..65].copy_from_slice(self.payee.as_ref());
        dst[65..97].copy_from_slice(self.asset.as_ref());
        dst[97..105].copy_from_slice(&self.deposited.to_le_bytes());
        dst[105..113].copy_from_slice(&self.settled_cumulative.to_le_bytes());
        dst[113..121].copy_from_slice(&self.highest_seq.to_le_bytes());
        dst[121..129].copy_from_slice(&self.unlock_at_unix.to_le_bytes());
        dst[129] = self.bump;
        Ok(())
    }

    pub fn unpack(src: &[u8]) -> Result<Self, ProgramError> {
        if src.len() < CHANNEL_ACCOUNT_SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        let is_initialized = src[0] != 0;
        if !is_initialized {
            return Err(ProgramError::UninitializedAccount);
        }
        Ok(Self {
            is_initialized,
            payer: Pubkey::new_from_array(src[1..33].try_into().unwrap()),
            payee: Pubkey::new_from_array(src[33..65].try_into().unwrap()),
            asset: Pubkey::new_from_array(src[65..97].try_into().unwrap()),
            deposited: u64::from_le_bytes(src[97..105].try_into().unwrap()),
            settled_cumulative: u64::from_le_bytes(src[105..113].try_into().unwrap()),
            highest_seq: u64::from_le_bytes(src[113..121].try_into().unwrap()),
            unlock_at_unix: i64::from_le_bytes(src[121..129].try_into().unwrap()),
            bump: src[129],
        })
    }
}

/// Builds the exact 175-byte canonical voucher message shared with `holo-common` & TypeScript SDK.
pub fn build_voucher_message(
    channel_pda: &Pubkey,
    payer: &Pubkey,
    payee: &Pubkey,
    asset: &Pubkey,
    seq: u64,
    cumulative_amount: u64,
    expiry_unix: i64,
) -> [u8; 175] {
    let mut buf = [0u8; 175];
    buf[0..23].copy_from_slice(VOUCHER_DOMAIN_PREFIX);
    buf[23..55].copy_from_slice(channel_pda.as_ref());
    buf[55..87].copy_from_slice(payer.as_ref());
    buf[87..119].copy_from_slice(payee.as_ref());
    buf[119..151].copy_from_slice(asset.as_ref());
    buf[151..159].copy_from_slice(&seq.to_le_bytes());
    buf[159..167].copy_from_slice(&cumulative_amount.to_le_bytes());
    buf[167..175].copy_from_slice(&expiry_unix.to_le_bytes());
    buf
}

#[cfg(not(feature = "no-entrypoint"))]
entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    let (&tag, rest) = instruction_data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;

    match tag {
        // 0: OpenAndDeposit { asset: [u8;32], amount: u64 }
        // Accounts: [payer(signer,w), payee, channel_pda(w), system_program]
        0 => process_open_and_deposit(program_id, accounts, rest),

        // 1: TopUp { amount: u64 }
        // Accounts: [payer(signer,w), channel_pda(w), system_program]
        1 => process_top_up(program_id, accounts, rest),

        // 2: SettleVoucher { seq: u64, cumulative_amount: u64, expiry_unix: i64 }
        // Accounts: [payee(signer,w), channel_pda(w), ix_sysvar] (+ optional [token_program, channel_vault_ata, payee_ata] for SPL)
        2 => process_settle_voucher(program_id, accounts, rest),

        // 3: RequestClose {}
        // Accounts: [payer(signer), channel_pda(w)]
        3 => process_request_close(program_id, accounts),

        // 4: WithdrawRemaining {}
        // Accounts: [payer(signer,w), channel_pda(w)]
        4 => process_withdraw_remaining(program_id, accounts),

        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn process_open_and_deposit(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() < 40 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let asset = Pubkey::new_from_array(data[0..32].try_into().unwrap());
    let amount = u64::from_le_bytes(data[32..40].try_into().unwrap());

    let iter = &mut accounts.iter();
    let payer = next_account_info(iter)?;
    let payee = next_account_info(iter)?;
    let channel_pda = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let (expected_pda, bump) = Pubkey::find_program_address(
        &[CHANNEL_SEED, payer.key.as_ref(), payee.key.as_ref(), asset.as_ref()],
        program_id,
    );
    if expected_pda != *channel_pda.key {
        return Err(ProgramError::InvalidSeeds);
    }

    let rent = Rent::get()?.minimum_balance(CHANNEL_ACCOUNT_SIZE);
    let initial_lamports = if asset == NATIVE_SOL_MINT {
        rent.checked_add(amount).ok_or(ProgramError::ArithmeticOverflow)?
    } else {
        rent
    };

    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            channel_pda.key,
            initial_lamports,
            CHANNEL_ACCOUNT_SIZE as u64,
            program_id,
        ),
        &[payer.clone(), channel_pda.clone(), system_program.clone()],
        &[&[
            CHANNEL_SEED,
            payer.key.as_ref(),
            payee.key.as_ref(),
            asset.as_ref(),
            &[bump],
        ]],
    )?;

    let state = ChannelState {
        is_initialized: true,
        payer: *payer.key,
        payee: *payee.key,
        asset,
        deposited: amount,
        settled_cumulative: 0,
        highest_seq: 0,
        unlock_at_unix: 0,
        bump,
    };
    state.pack(&mut channel_pda.try_borrow_mut_data()?)?;
    msg!("holo-escrow: opened channel {} deposited={}", channel_pda.key, amount);
    Ok(())
}

fn process_top_up(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let amount = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let iter = &mut accounts.iter();
    let payer = next_account_info(iter)?;
    let channel_pda = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;

    if !payer.is_signer || channel_pda.owner != program_id {
        return Err(ProgramError::IllegalOwner);
    }
    let mut state = ChannelState::unpack(&channel_pda.try_borrow_data()?)?;
    if state.payer != *payer.key {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if state.asset == NATIVE_SOL_MINT {
        invoke(
            &system_instruction::transfer(payer.key, channel_pda.key, amount),
            &[payer.clone(), channel_pda.clone(), system_program.clone()],
        )?;
    }
    state.deposited = state
        .deposited
        .checked_add(amount)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    state.unlock_at_unix = 0; // cancel pending close on top-up
    state.pack(&mut channel_pda.try_borrow_mut_data()?)?;
    Ok(())
}

fn process_settle_voucher(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() < 24 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let seq = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let cumulative_amount = u64::from_le_bytes(data[8..16].try_into().unwrap());
    let expiry_unix = i64::from_le_bytes(data[16..24].try_into().unwrap());

    let iter = &mut accounts.iter();
    let payee = next_account_info(iter)?;
    let channel_pda = next_account_info(iter)?;
    let ix_sysvar_acc = next_account_info(iter)?;

    if !payee.is_signer || channel_pda.owner != program_id {
        return Err(ProgramError::IllegalOwner);
    }
    let mut state = ChannelState::unpack(&channel_pda.try_borrow_data()?)?;
    if state.payee != *payee.key {
        return Err(ProgramError::InvalidAccountData);
    }
    if seq <= state.highest_seq || cumulative_amount <= state.settled_cumulative {
        return Err(ProgramError::InvalidArgument);
    }
    let clock = Clock::get()?;
    if expiry_unix < clock.unix_timestamp {
        return Err(ProgramError::InvalidArgument);
    }

    // Introspect immediately preceding Ed25519SigVerify precompile instruction
    let expected_msg = build_voucher_message(
        channel_pda.key,
        &state.payer,
        &state.payee,
        &state.asset,
        seq,
        cumulative_amount,
        expiry_unix,
    );
    verify_ed25519_precompile(ix_sysvar_acc, &state.payer, &expected_msg)?;

    let capped_cum = cumulative_amount.min(state.deposited);
    let delta = capped_cum
        .checked_sub(state.settled_cumulative)
        .ok_or(ProgramError::ArithmeticOverflow)?;

    if delta > 0 {
        if state.asset == NATIVE_SOL_MINT {
            **channel_pda.try_borrow_mut_lamports()? = channel_pda
                .lamports()
                .checked_sub(delta)
                .ok_or(ProgramError::InsufficientFunds)?;
            **payee.try_borrow_mut_lamports()? = payee
                .lamports()
                .checked_add(delta)
                .ok_or(ProgramError::ArithmeticOverflow)?;
        } else {
            // SPL Token / Token-2022 Transfer CPI (opcode 3) signed by Channel PDA authority!
            let token_program = next_account_info(iter)?;
            let channel_vault_ata = next_account_info(iter)?;
            let payee_ata = next_account_info(iter)?;
            spl_transfer_signed(
                token_program,
                channel_vault_ata,
                payee_ata,
                channel_pda,
                delta,
                &[
                    CHANNEL_SEED,
                    state.payer.as_ref(),
                    state.payee.as_ref(),
                    state.asset.as_ref(),
                    &[state.bump],
                ],
            )?;
        }
    }

    state.highest_seq = seq;
    state.settled_cumulative = capped_cum;
    state.pack(&mut channel_pda.try_borrow_mut_data()?)?;
    msg!(
        "holo-escrow: settled seq={} delta={} cumulative={}",
        seq,
        delta,
        capped_cum
    );
    Ok(())
}

fn process_request_close(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let payer = next_account_info(iter)?;
    let channel_pda = next_account_info(iter)?;
    if !payer.is_signer || channel_pda.owner != program_id {
        return Err(ProgramError::IllegalOwner);
    }
    let mut state = ChannelState::unpack(&channel_pda.try_borrow_data()?)?;
    if state.payer != *payer.key {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let now = Clock::get()?.unix_timestamp;
    state.unlock_at_unix = now.saturating_add(CLOSE_TIMELOCK_SECS);
    state.pack(&mut channel_pda.try_borrow_mut_data()?)?;
    Ok(())
}

fn process_withdraw_remaining(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let payer = next_account_info(iter)?;
    let channel_pda = next_account_info(iter)?;
    if !payer.is_signer || channel_pda.owner != program_id {
        return Err(ProgramError::IllegalOwner);
    }
    let mut state = ChannelState::unpack(&channel_pda.try_borrow_data()?)?;
    if state.payer != *payer.key {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let now = Clock::get()?.unix_timestamp;
    if state.unlock_at_unix == 0 || now < state.unlock_at_unix {
        return Err(ProgramError::InvalidArgument);
    }
    let refund = state
        .deposited
        .saturating_sub(state.settled_cumulative);
    if refund > 0 {
        if state.asset == NATIVE_SOL_MINT {
            **channel_pda.try_borrow_mut_lamports()? = channel_pda
                .lamports()
                .checked_sub(refund)
                .ok_or(ProgramError::InsufficientFunds)?;
            **payer.try_borrow_mut_lamports()? = payer
                .lamports()
                .checked_add(refund)
                .ok_or(ProgramError::ArithmeticOverflow)?;
        } else {
            let token_program = next_account_info(iter)?;
            let channel_vault_ata = next_account_info(iter)?;
            let payer_ata = next_account_info(iter)?;
            spl_transfer_signed(
                token_program,
                channel_vault_ata,
                payer_ata,
                channel_pda,
                refund,
                &[
                    CHANNEL_SEED,
                    state.payer.as_ref(),
                    state.payee.as_ref(),
                    state.asset.as_ref(),
                    &[state.bump],
                ],
            )?;
        }
    }
    state.deposited = state.settled_cumulative;
    state.pack(&mut channel_pda.try_borrow_mut_data()?)?;
    Ok(())
}

/// Raw SPL Token / Token-2022 `Transfer` (opcode 3) CPI with zero external crate bloat.
fn spl_transfer_signed<'a>(
    token_program: &AccountInfo<'a>,
    source_ata: &AccountInfo<'a>,
    dest_ata: &AccountInfo<'a>,
    authority_pda: &AccountInfo<'a>,
    amount: u64,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    let mut data = [0u8; 9];
    data[0] = 3; // SPL Token::Transfer
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    let ix = Instruction {
        program_id: *token_program.key,
        accounts: vec![
            AccountMeta::new(*source_ata.key, false),
            AccountMeta::new(*dest_ata.key, false),
            AccountMeta::new_readonly(*authority_pda.key, true),
        ],
        data: data.to_vec(),
    };
    invoke_signed(
        &ix,
        &[
            source_ata.clone(),
            dest_ata.clone(),
            authority_pda.clone(),
            token_program.clone(),
        ],
        &[signer_seeds],
    )
}

/// Validates that the instruction immediately before `SettleVoucher` is a single-signature
/// `Ed25519SigVerify` instruction verifying `expected_pubkey` over `expected_msg` (175 bytes).
fn verify_ed25519_precompile(
    ix_sysvar_acc: &AccountInfo,
    expected_pubkey: &Pubkey,
    expected_msg: &[u8; 175],
) -> ProgramResult {
    let current_idx = ix_sysvar::load_current_index_checked(ix_sysvar_acc)?;
    if current_idx == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let ed_ix = ix_sysvar::load_instruction_at_checked((current_idx - 1) as usize, ix_sysvar_acc)?;
    if ed_ix.program_id != ED25519_PROGRAM_ID || ed_ix.data.len() < 16 {
        return Err(ProgramError::InvalidInstructionData);
    }
    // Ed25519SignatureOffsets header: [num_sigs: u8, pad: u8, sig_off: u16, sig_ix: u16, pk_off: u16, pk_ix: u16, msg_off: u16, msg_len: u16, msg_ix: u16]
    if ed_ix.data[0] != 1 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let pk_off = u16::from_le_bytes(ed_ix.data[6..8].try_into().unwrap()) as usize;
    let pk_ix = u16::from_le_bytes(ed_ix.data[8..10].try_into().unwrap());
    let msg_off = u16::from_le_bytes(ed_ix.data[10..12].try_into().unwrap()) as usize;
    let msg_len = u16::from_le_bytes(ed_ix.data[12..14].try_into().unwrap()) as usize;
    let msg_ix = u16::from_le_bytes(ed_ix.data[14..16].try_into().unwrap());

    if pk_ix != u16::MAX || msg_ix != u16::MAX || msg_len != expected_msg.len() {
        return Err(ProgramError::InvalidInstructionData);
    }
    if pk_off + 32 > ed_ix.data.len() || msg_off + msg_len > ed_ix.data.len() {
        return Err(ProgramError::InvalidInstructionData);
    }
    if &ed_ix.data[pk_off..pk_off + 32] != expected_pubkey.as_ref() {
        return Err(ProgramError::InvalidAccountData);
    }
    if &ed_ix.data[msg_off..msg_off + msg_len] != expected_msg.as_slice() {
        return Err(ProgramError::InvalidInstructionData);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_state_roundtrip_and_voucher_bytes() {
        let s = ChannelState {
            is_initialized: true,
            payer: Pubkey::new_unique(),
            payee: Pubkey::new_unique(),
            asset: NATIVE_SOL_MINT,
            deposited: 1_000_000_000,
            settled_cumulative: 250_000,
            highest_seq: 9,
            unlock_at_unix: 0,
            bump: 254,
        };
        let mut buf = [0u8; CHANNEL_ACCOUNT_SIZE];
        s.pack(&mut buf).unwrap();
        let unpacked = ChannelState::unpack(&buf).unwrap();
        assert_eq!(s, unpacked);

        let pda = Pubkey::new_unique();
        let msg = build_voucher_message(&pda, &s.payer, &s.payee, &s.asset, 10, 300_000, 1_900_000_000);
        assert_eq!(&msg[0..23], VOUCHER_DOMAIN_PREFIX);
        assert_eq!(msg.len(), 175);
    }
}
