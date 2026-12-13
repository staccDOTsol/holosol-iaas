# `holosol-proxy`

Zero-dependency local HTTP JSON-RPC bridge for [Holosol x402 v2 SuperRPC](https://holosol.xyz).

Swap `RPC_URL` on **any** existing Solana or EVM tool (`solana-cli`, `cast`, `forge`, `anchor`, `web3.py`, Rust `solana-client`, Alloy, bots) with zero code changes:

- **Solana**: `http://127.0.0.1:8899` -> `https://holosol.xyz/rpc`
- **All 13 EVM chains**: `http://127.0.0.1:8545/:chain` -> `https://holosol.xyz/evm/:chain`
  - `ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `bnb`, `monad`, `sei`, `xlayer`, `hyperevm`, `elysium`, `robinhood` (alias `4663`)

## Quickstart (Node 20+, Zero `npm install`)

Run directly from `holosol.xyz` with zero dependencies or clone:

```bash
curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
# Or with an existing Zero-SDK session token (pass "-" before flags when piping to node):
curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module - --session hs_...
# Or download the zero-dependency fetch drop-in for Node 20+ / Bun:
curl -fsSL https://holosol.xyz/fetch.mjs -o holosol-fetch.mjs
# Then: import { createHolosolFetch } from "./holosol-fetch.mjs";
# (Deno and browsers also support direct URL import from "https://holosol.xyz/fetch.mjs".)
```

Or run locally from this repo:

```bash
# Dry-run / quote inspection mode (no wallet needed)
node bin/holosol-proxy.mjs --simulate-only

# Live x402 v2 auto-payment (0 SOL gas via PayAI / Kobaru / Ultravioleta USDC)
node bin/holosol-proxy.mjs --key ~/.config/solana/id.json --facilitator payai
```

Then point any tool at localhost:

```bash
solana slot -u http://127.0.0.1:8899
cast chain-id --rpc-url http://127.0.0.1:8545/base
cast block-number --rpc-url http://127.0.0.1:8545/robinhood
```

## Live Verification: Pulse & HX402

- **Live Fleet & Telemetry**: [https://holosol.xyz/pulse](https://holosol.xyz/pulse) (`GET https://holosol.xyz/pulse/api/snapshot`)
- **HX402 Token-2022 Genesis Mint**: `CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D` (verify live via `curl -sS https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D`)

## How It Works

1. Forwards JSON-RPC 2.0 requests to `https://holosol.xyz/rpc` or `https://holosol.xyz/evm/:chain`.
2. Free probes (`getVersion`, `eth_chainId`) return HTTP `200` at 0 credits.
3. On HTTP `402 PAYMENT-REQUIRED`, parses the x402 v2 quote, builds and partially signs a Solana v0 transaction (`0 SOL` gas via PayAI/Kobaru/Ultravioleta fee payer; includes SPL Memo on PayAI/Ultravioleta and echoes `extensions.bazaar`), retries with `PAYMENT-SIGNATURE`, caches `X-Holosol-Session`, and returns plain HTTP `200` JSON-RPC.
4. Never logs private keys, bearer tokens, or session tokens (`hs_*`, `hk_*`, `wst_*`, and `/s/<token>` paths are redacted).
