# `holosol-x402-client` (Rust Crate)

Lightweight drop-in x402 v2 `reqwest` client & middleware for Solana and all 13 Holosol EVM chains.

```rust
use holosol_x402_client::{EvmChain, Facilitator, HolosolConfig, HolosolRpcClient};
use serde_json::json;

let client = HolosolRpcClient::new(HolosolConfig {
    facilitator: Facilitator::PayAi,
    signer: Some(my_solana_signer),
    ..Default::default()
})?;

let slot = client.solana_rpc("getSlot", json!([])).await?;
let chain_id = client.evm_rpc(EvmChain::Base, "eth_chainId", json!([])).await?;
```
