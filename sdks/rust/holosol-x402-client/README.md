# `holosol-x402-client` (Rust Crate)

Lightweight drop-in x402 v2 `reqwest` client & middleware for Solana and all 13 Holosol EVM chains.

## Install

Add from Git in `Cargo.toml`:

```toml
[dependencies]
holosol-x402-client = { git = "https://github.com/staccDOTsol/holosol-iaas", branch = "main" }
```

## Quickstart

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

## Live Verification: Pulse & HX402

- **Live Telemetry**: [https://holosol.xyz/pulse](https://holosol.xyz/pulse)
- **HX402 Verification**: `CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D` (`GET https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D`)
