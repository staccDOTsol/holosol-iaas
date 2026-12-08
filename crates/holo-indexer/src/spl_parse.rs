//! Exact SPL Token (165 B) & SPL Token-2022 (>= 165 B) account & mint binary parser.
//! Matches Solana's `spl-generic-token` layout without pulling heavy runtime crates.

pub const SPL_TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const SPL_TOKEN_2022_PROGRAM: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct ParsedTokenAccount {
    pub mint: [u8; 32],
    pub owner: [u8; 32],
    pub amount: u64,
    pub delegate: Option<[u8; 32]>,
    pub state: u8,
    pub is_native: bool,
    pub delegated_amount: u64,
    pub is_token_2022: bool,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct ParsedMint {
    pub supply: u64,
    pub decimals: u8,
    pub is_initialized: bool,
}

pub fn is_token_program(owner_b58: &str) -> bool {
    owner_b58 == SPL_TOKEN_PROGRAM || owner_b58 == SPL_TOKEN_2022_PROGRAM
}

/// Parses an SPL Token or Token-2022 TokenAccount.
/// - Legacy SPL Token accounts are exactly 165 bytes.
/// - Token-2022 accounts are either 165 bytes or `> 165` bytes with AccountType byte `[165] == 2`.
pub fn parse_token_account(owner_b58: &str, data: &[u8]) -> Option<ParsedTokenAccount> {
    let is_token_2022 = match owner_b58 {
        SPL_TOKEN_PROGRAM => {
            if data.len() != 165 {
                return None;
            }
            false
        }
        SPL_TOKEN_2022_PROGRAM => {
            if data.len() < 165 {
                return None;
            }
            if data.len() > 165 && data[165] != 2 {
                return None;
            }
            true
        }
        _ => return None,
    };

    let state = data[108];
    if state == 0 {
        return None; // Uninitialized
    }

    let mint: [u8; 32] = data[0..32].try_into().ok()?;
    let owner: [u8; 32] = data[32..64].try_into().ok()?;
    let amount = u64::from_le_bytes(data[64..72].try_into().ok()?);

    let delegate_tag = u32::from_le_bytes(data[72..76].try_into().ok()?);
    let delegate = if delegate_tag == 1 {
        Some(data[76..108].try_into().ok()?)
    } else {
        None
    };

    let is_native_tag = u32::from_le_bytes(data[109..113].try_into().ok()?);
    let delegated_amount = u64::from_le_bytes(data[121..129].try_into().ok()?);

    Some(ParsedTokenAccount {
        mint,
        owner,
        amount,
        delegate,
        state,
        is_native: is_native_tag == 1,
        delegated_amount,
        is_token_2022,
    })
}

/// Parses an SPL Token or Token-2022 Mint account (82 bytes base; Token-2022 AccountType byte [165] == 1).
pub fn parse_mint_account(owner_b58: &str, data: &[u8]) -> Option<ParsedMint> {
    if !is_token_program(owner_b58) || data.len() < 82 {
        return None;
    }
    if owner_b58 == SPL_TOKEN_PROGRAM && data.len() != 82 {
        return None;
    }
    if owner_b58 == SPL_TOKEN_2022_PROGRAM && data.len() > 165 && data[165] != 1 {
        return None;
    }
    let supply = u64::from_le_bytes(data[36..44].try_into().ok()?);
    let decimals = data[44];
    let is_initialized = data[45] == 1;
    if !is_initialized {
        return None;
    }
    Some(ParsedMint {
        supply,
        decimals,
        is_initialized,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_spl_and_token2022_accounts() {
        let mut buf = vec![0u8; 165];
        buf[0..32].fill(1); // mint
        buf[32..64].fill(2); // owner
        buf[64..72].copy_from_slice(&123_456u64.to_le_bytes());
        buf[72..76].copy_from_slice(&1u32.to_le_bytes()); // Some delegate
        buf[76..108].fill(3); // delegate
        buf[108] = 1; // Initialized

        let parsed = parse_token_account(SPL_TOKEN_PROGRAM, &buf).unwrap();
        assert_eq!(parsed.amount, 123_456);
        assert_eq!(parsed.mint, [1u8; 32]);
        assert_eq!(parsed.owner, [2u8; 32]);
        assert_eq!(parsed.delegate, Some([3u8; 32]));
        assert!(!parsed.is_token_2022);

        let mut buf22 = buf.clone();
        buf22.push(2); // AccountType::Account
        buf22.extend_from_slice(&[0u8; 16]); // extension TLV bytes
        let parsed22 = parse_token_account(SPL_TOKEN_2022_PROGRAM, &buf22).unwrap();
        assert!(parsed22.is_token_2022);
        assert_eq!(parsed22.amount, 123_456);
    }
}
