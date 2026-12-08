//! Background `batch-settlement` Voucher Sweeper Keeper for `holo-gw`.
//!
//! Periodically scans `state.voucher_channels` for channels whose unsettled delta exceeds
//! `SWEEP_MIN_UNITS`, constructs the exact 2-instruction Solana transaction:
//!   ix 0: `Ed25519SigVerify111111111111111111111111111` over the 175-byte voucher message
//!   ix 1: `holo-escrow::SettleVoucher(seq, cumulative_amount, expiry_unix)`
//! signs as `fee_payer_key` (payee), and submits via local Plane 1 leaf RPC!

use crate::state::AppState;
use base64::{Engine, engine::general_purpose::STANDARD};
use ed25519_dalek::Signer;
use holo_common::x402::{BatchVoucher, NATIVE_SOL_ASSET, decode_pubkey32, decode_sig64};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tracing::{info, warn};

const ED25519_PROGRAM_B58: &str = "Ed25519SigVerify111111111111111111111111111";
const SYSVAR_INSTRUCTIONS_B58: &str = "Sysvar1nstructions1111111111111111111111111";

/// Spawns the background sweeper loop (runs every 60s when not in dev_offline_settle mode).
pub fn spawn_voucher_sweeper(state: Arc<AppState>) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            if state.cfg.dev_offline_settle {
                continue;
            }
            let due: Vec<BatchVoucher> = state
                .voucher_channels
                .iter()
                .filter(|e| {
                    let delta = e.latest_cumulative.saturating_sub(e.settled_cumulative);
                    // Sweep when >= $5 USDC (5_000_000 micro-USDC) or >= 0.05 SOL (50_000_000 lamports)
                    let min = if e.asset == NATIVE_SOL_ASSET { 50_000_000 } else { 5_000_000 };
                    delta >= min
                })
                .map(|e| e.latest_voucher.clone())
                .collect();

            for v in due {
                if let Err(e) = sweep_one_voucher(&state, &v).await {
                    warn!(channel = %v.channel_pda, seq = v.seq, error = %e, "voucher sweep deferred");
                }
            }
        }
    });
}

/// Builds the exact 2-instruction `[Ed25519SigVerify, SettleVoucher]` legacy Solana wire tx.
pub fn build_settle_voucher_tx(
    payee_key: &ed25519_dalek::SigningKey,
    escrow_program_b58: &str,
    voucher: &BatchVoucher,
    recent_blockhash: [u8; 32],
) -> anyhow::Result<Vec<u8>> {
    let payee_pk = payee_key.verifying_key().to_bytes();
    let channel_pk = decode_pubkey32(&voucher.channel_pda)?;
    let payer_pk = decode_pubkey32(&voucher.payer)?;
    let sig_bytes = decode_sig64(&voucher.signature)?;
    let msg_175 = voucher.canonical_message()?;
    let ed_prog = decode_pubkey32(ED25519_PROGRAM_B58)?;
    let ix_sysvar = decode_pubkey32(SYSVAR_INSTRUCTIONS_B58)?;
    let escrow_prog = decode_pubkey32(escrow_program_b58)?;

    // ix 0 data: Ed25519SignatureOffsets (16B) + pubkey(32B) + sig(64B) + msg(175B) = 287 bytes
    let pk_off: u16 = 16;
    let sig_off: u16 = 48;
    let msg_off: u16 = 112;
    let mut ed_data = Vec::with_capacity(16 + 32 + 64 + msg_175.len());
    ed_data.push(1); // num_signatures
    ed_data.push(0); // padding
    ed_data.extend_from_slice(&sig_off.to_le_bytes());
    ed_data.extend_from_slice(&u16::MAX.to_le_bytes()); // current ix
    ed_data.extend_from_slice(&pk_off.to_le_bytes());
    ed_data.extend_from_slice(&u16::MAX.to_le_bytes());
    ed_data.extend_from_slice(&msg_off.to_le_bytes());
    ed_data.extend_from_slice(&(msg_175.len() as u16).to_le_bytes());
    ed_data.extend_from_slice(&u16::MAX.to_le_bytes());
    ed_data.extend_from_slice(&payer_pk);
    ed_data.extend_from_slice(&sig_bytes);
    ed_data.extend_from_slice(&msg_175);

    // ix 1 data: tag=2 (SettleVoucher) + seq(8) + cumulative(8) + expiry(8) = 25 bytes
    let mut settle_data = Vec::with_capacity(25);
    settle_data.push(2u8);
    settle_data.extend_from_slice(&voucher.seq.to_le_bytes());
    settle_data.extend_from_slice(&voucher.cumulative_amount.to_le_bytes());
    settle_data.extend_from_slice(&voucher.expiry_unix.to_le_bytes());

    // Static account keys:
    // 0: payee (signer, writable)
    // 1: channel_pda (writable)
    // 2: ix_sysvar (readonly)
    // 3: ed25519_program (readonly)
    // 4: escrow_program (readonly)
    let mut msg = Vec::new();
    msg.extend_from_slice(&[1, 0, 3, 5]); // header + 5 keys
    msg.extend_from_slice(&payee_pk);
    msg.extend_from_slice(&channel_pk);
    msg.extend_from_slice(&ix_sysvar);
    msg.extend_from_slice(&ed_prog);
    msg.extend_from_slice(&escrow_prog);
    msg.extend_from_slice(&recent_blockhash);
    msg.push(2); // 2 instructions

    // Compiled ix 0: ed25519 precompile (0 accounts)
    msg.push(3); // prog idx
    msg.push(0); // 0 accounts
    write_compact_u16(&mut msg, ed_data.len());
    msg.extend_from_slice(&ed_data);

    // Compiled ix 1: holo-escrow::SettleVoucher ([0, 1, 2])
    msg.push(4); // prog idx
    msg.push(3); // 3 accounts
    msg.extend_from_slice(&[0, 1, 2]);
    write_compact_u16(&mut msg, settle_data.len());
    msg.extend_from_slice(&settle_data);

    let tx_sig = payee_key.sign(&msg).to_bytes();
    let mut wire = Vec::with_capacity(1 + 64 + msg.len());
    wire.push(1);
    wire.extend_from_slice(&tx_sig);
    wire.extend_from_slice(&msg);
    Ok(wire)
}

fn write_compact_u16(out: &mut Vec<u8>, mut val: usize) {
    loop {
        let mut b = (val & 0x7f) as u8;
        val >>= 7;
        if val == 0 {
            out.push(b);
            break;
        }
        b |= 0x80;
        out.push(b);
    }
}

async fn sweep_one_voucher(state: &AppState, voucher: &BatchVoucher) -> anyhow::Result<()> {
    let leaf = state.pick_leaf_http(None);
    let bh_resp: Value = state
        .http
        .post(&leaf)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"getLatestBlockhash","params":[{"commitment":"finalized"}]}))
        .send()
        .await?
        .json()
        .await?;
    let bh_str = bh_resp["result"]["value"]["blockhash"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("missing blockhash from leaf"))?;
    let bh = decode_pubkey32(bh_str)?;

    let wire = build_settle_voucher_tx(&state.fee_payer_key, &state.cfg.escrow_program, voucher, bh)?;
    let resp: Value = state
        .http
        .post(&leaf)
        .json(&json!({"jsonrpc":"2.0","id":2,"method":"sendTransaction","params":[STANDARD.encode(&wire), {"encoding":"base64"}]}))
        .send()
        .await?
        .json()
        .await?;

    if let Some(err) = resp.get("error") {
        anyhow::bail!("settle tx rejected: {err}");
    }
    let sig = resp["result"].as_str().unwrap_or("");
    if let Some(mut ch) = state.voucher_channels.get_mut(&voucher.channel_pda) {
        ch.settled_cumulative = voucher.cumulative_amount;
    }
    state.save_snapshot();
    info!(channel = %voucher.channel_pda, seq = voucher.seq, sig = %sig, "swept x402 voucher on-chain");
    Ok(())
}
