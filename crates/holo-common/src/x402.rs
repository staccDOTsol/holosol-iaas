use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub const X402_VERSION: u8 = 2;

pub const HEADER_PAYMENT_REQUIRED: &str = "PAYMENT-REQUIRED";
pub const HEADER_PAYMENT_SIGNATURE: &str = "PAYMENT-SIGNATURE";
pub const HEADER_PAYMENT_RESPONSE: &str = "PAYMENT-RESPONSE";
pub const HEADER_SIGN_IN_WITH_X: &str = "SIGN-IN-WITH-X";

pub const WS_SUBPROTOCOL_V2: &str = "solana-x402-v2";
pub const WS_CLOSE_PAYMENT_REQUIRED: u16 = 4402;
pub const JSONRPC_ERR_PAYMENT_REQUIRED: i64 = -32042;

pub const SOLANA_MAINNET_CAIP2: &str = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
pub const SOLANA_DEVNET_CAIP2: &str = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
pub const USDC_MAINNET_MINT: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
pub const NATIVE_SOL_ASSET: &str = "So11111111111111111111111111111111111111112";

/// No Flowers (`NOFLOWERS`) immutable ERC-20 on Elysium (`Chain ID 99901`, Montra Markets).
pub const ELYSIUM_CAIP2: &str = "eip155:99901";
pub const ELYSIUM_RPC_DEFAULT: &str = "https://rpc.montramarkets.xyz";
pub const NOFLOWERS_TOKEN_ADDRESS: &str = "0xF761f24d99Df4717DE6ba8d5543b39440a6B726b";
/// keccak256("Transfer(address,address,uint256)")
pub const ERC20_TRANSFER_TOPIC0: &str =
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/// Canonical domain prefix shared byte-for-byte across `holo-common`, `holo-escrow` (on-chain SBF),
/// and `@holosol/x402-solana` (TypeScript SDK).
pub const VOUCHER_DOMAIN_PREFIX: &[u8] = b"holosol-x402-voucher-v1";

#[derive(Debug, Error)]
pub enum X402Error {
    #[error("invalid base64 payload: {0}")]
    Base64(String),
    #[error("invalid json payload: {0}")]
    Json(String),
    #[error("invalid base58 key or signature: {0}")]
    Base58(String),
    #[error("invalid ed25519 signature")]
    InvalidSignature,
    #[error("voucher expired at {0}")]
    Expired(i64),
    #[error("unsupported scheme or network: {0}")]
    Unsupported(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceInfo {
    pub url: String,
    pub description: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequirements {
    pub scheme: String,
    pub network: String,
    pub amount: String,
    pub asset: String,
    pub pay_to: String,
    pub max_timeout_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequired {
    pub x402_version: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub resource: ResourceInfo,
    pub accepts: Vec<PaymentRequirements>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentPayload {
    pub x402_version: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<ResourceInfo>,
    pub accepted: PaymentRequirements,
    pub payload: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentResponse {
    pub success: bool,
    pub transaction: String,
    pub network: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits_charged: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits_remaining: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_reason: Option<String>,
}

/// Off-chain monotonic payment channel voucher for `scheme: "batch-settlement"`.
///
/// Canonical message layout (151 bytes):
/// - 23 bytes: `b"holosol-x402-voucher-v1"`
/// - 32 bytes: `channel_pda` (raw pubkey bytes)
/// - 32 bytes: `payer` (raw pubkey bytes)
/// - 32 bytes: `payee` (raw pubkey bytes)
/// - 32 bytes: `asset` (raw mint bytes; `So111...` for native SOL)
/// - 8 bytes:  `seq` (little-endian u64)
/// - 8 bytes:  `cumulative_amount` (little-endian u64)
/// - 8 bytes:  `expiry_unix` (little-endian i64)
/// Total = 23 + 128 + 24 = 175 bytes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchVoucher {
    pub channel_pda: String,
    pub payer: String,
    pub payee: String,
    pub asset: String,
    pub seq: u64,
    pub cumulative_amount: u64,
    pub expiry_unix: i64,
    pub signature: String,
}

impl BatchVoucher {
    pub fn canonical_message(&self) -> Result<Vec<u8>, X402Error> {
        let channel = decode_pubkey32(&self.channel_pda)?;
        let payer = decode_pubkey32(&self.payer)?;
        let payee = decode_pubkey32(&self.payee)?;
        let asset = decode_pubkey32(&self.asset)?;

        let mut buf = Vec::with_capacity(VOUCHER_DOMAIN_PREFIX.len() + 32 * 4 + 24);
        buf.extend_from_slice(VOUCHER_DOMAIN_PREFIX);
        buf.extend_from_slice(&channel);
        buf.extend_from_slice(&payer);
        buf.extend_from_slice(&payee);
        buf.extend_from_slice(&asset);
        buf.extend_from_slice(&self.seq.to_le_bytes());
        buf.extend_from_slice(&self.cumulative_amount.to_le_bytes());
        buf.extend_from_slice(&self.expiry_unix.to_le_bytes());
        Ok(buf)
    }

    pub fn sign(&mut self, signing_key: &SigningKey) -> Result<(), X402Error> {
        let msg = self.canonical_message()?;
        let sig = signing_key.sign(&msg);
        self.signature = bs58::encode(sig.to_bytes()).into_string();
        Ok(())
    }

    pub fn verify(&self, now_unix: i64) -> Result<(), X402Error> {
        if self.expiry_unix < now_unix {
            return Err(X402Error::Expired(self.expiry_unix));
        }
        let msg = self.canonical_message()?;
        let payer_bytes = decode_pubkey32(&self.payer)?;
        let vk = VerifyingKey::from_bytes(&payer_bytes).map_err(|_| X402Error::InvalidSignature)?;
        let sig_bytes = decode_sig64(&self.signature)?;
        let sig = Signature::from_bytes(&sig_bytes);
        vk.verify(&msg, &sig)
            .map_err(|_| X402Error::InvalidSignature)
    }
}

/// CAIP-122 `sign-in-with-x` payload for returning Solana wallets.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInWithXPayload {
    pub domain: String,
    pub address: String,
    pub uri: String,
    pub version: String,
    pub chain_id: String,
    #[serde(rename = "type")]
    pub sig_type: String,
    pub nonce: String,
    pub issued_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expiration_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement: Option<String>,
    pub signature: String,
}

impl SignInWithXPayload {
    pub fn canonical_message(&self) -> String {
        let mut s = format!(
            "{} wants you to sign in with your Solana account:\n{}\n\n",
            self.domain, self.address
        );
        if let Some(stmt) = &self.statement {
            s.push_str(stmt);
            s.push_str("\n\n");
        }
        s.push_str(&format!(
            "URI: {}\nVersion: {}\nChain ID: {}\nNonce: {}\nIssued At: {}",
            self.uri, self.version, self.chain_id, self.nonce, self.issued_at
        ));
        if let Some(exp) = &self.expiration_time {
            s.push_str(&format!("\nExpiration Time: {exp}"));
        }
        s
    }

    pub fn verify(&self) -> Result<(), X402Error> {
        if self.sig_type != "ed25519" {
            return Err(X402Error::Unsupported(self.sig_type.clone()));
        }
        let pubkey = decode_pubkey32(&self.address)?;
        let vk = VerifyingKey::from_bytes(&pubkey).map_err(|_| X402Error::InvalidSignature)?;
        let sig_bytes = decode_sig64(&self.signature)?;
        let sig = Signature::from_bytes(&sig_bytes);
        vk.verify(self.canonical_message().as_bytes(), &sig)
            .map_err(|_| X402Error::InvalidSignature)
    }
}

pub fn decode_pubkey32(s: &str) -> Result<[u8; 32], X402Error> {
    let raw = bs58::decode(s)
        .into_vec()
        .map_err(|e| X402Error::Base58(e.to_string()))?;
    raw.try_into()
        .map_err(|_| X402Error::Base58("pubkey must be 32 bytes".into()))
}

pub fn decode_sig64(s: &str) -> Result<[u8; 64], X402Error> {
    let raw = bs58::decode(s)
        .into_vec()
        .map_err(|e| X402Error::Base58(e.to_string()))?;
    raw.try_into()
        .map_err(|_| X402Error::Base58("signature must be 64 bytes".into()))
}

pub fn encode_header_json<T: Serialize>(value: &T) -> Result<String, X402Error> {
    let bytes = serde_json::to_vec(value).map_err(|e| X402Error::Json(e.to_string()))?;
    Ok(STANDARD.encode(bytes))
}

pub fn decode_header_json<T: for<'de> Deserialize<'de>>(header: &str) -> Result<T, X402Error> {
    let trimmed = header.trim();
    let bytes = STANDARD
        .decode(trimmed)
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
        .map_err(|e| X402Error::Base64(e.to_string()))?;
    serde_json::from_slice(&bytes).map_err(|e| X402Error::Json(e.to_string()))
}

pub fn encode_ws_subprotocol_payload<T: Serialize>(value: &T) -> Result<String, X402Error> {
    let bytes = serde_json::to_vec(value).map_err(|e| X402Error::Json(e.to_string()))?;
    Ok(format!("x402.{}", URL_SAFE_NO_PAD.encode(bytes)))
}

pub fn extract_ws_subprotocol_payload(header_val: &str) -> Option<String> {
    for proto in header_val.split(',') {
        let p = proto.trim();
        if let Some(rest) = p.strip_prefix("x402.") {
            return Some(rest.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_voucher_sign_and_verify() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let payer = bs58::encode(sk.verifying_key().as_bytes()).into_string();
        let channel = bs58::encode([1u8; 32]).into_string();
        let payee = bs58::encode([2u8; 32]).into_string();

        let mut v = BatchVoucher {
            channel_pda: channel,
            payer,
            payee,
            asset: USDC_MAINNET_MINT.to_string(),
            seq: 42,
            cumulative_amount: 500_000,
            expiry_unix: 2_000_000_000,
            signature: String::new(),
        };
        assert_eq!(v.canonical_message().unwrap().len(), 175);
        v.sign(&sk).unwrap();
        v.verify(1_700_000_000).unwrap();
        assert!(v.verify(2_000_000_001).is_err());

        v.cumulative_amount += 1;
        assert!(v.verify(1_700_000_000).is_err());
    }

    #[test]
    fn siwx_sign_and_verify() {
        let sk = SigningKey::from_bytes(&[9u8; 32]);
        let address = bs58::encode(sk.verifying_key().as_bytes()).into_string();
        let mut p = SignInWithXPayload {
            domain: "rpc.holosol.xyz".into(),
            address,
            uri: "https://rpc.holosol.xyz/".into(),
            version: "1".into(),
            chain_id: SOLANA_MAINNET_CAIP2.into(),
            sig_type: "ed25519".into(),
            nonce: "deadbeef".into(),
            issued_at: "2026-12-07T00:00:00Z".into(),
            expiration_time: None,
            statement: Some("Sign in to Holosol RPC".into()),
            signature: String::new(),
        };
        let sig = sk.sign(p.canonical_message().as_bytes());
        p.signature = bs58::encode(sig.to_bytes()).into_string();
        p.verify().unwrap();
    }
}
