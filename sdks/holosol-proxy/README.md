# `holosol-proxy`

Zero-dependency local HTTP JSON-RPC bridge for [Holosol x402 v2 SuperRPC](https://holosol.xyz).

Swap `RPC_URL` on **any** existing Solana or EVM tool (`solana-cli`, `cast`, `forge`, `anchor`, `web3.py`, Rust `solana-client`, Alloy, bots) with zero code changes:

- **Solana**: `http://127.0.0.1:8899` -> `https://rpc.holosol.xyz` (override with `--upstream` or `HOLOSOL_UPSTREAM`)
- **All 13 EVM chains**: `http://127.0.0.1:8545/:chain` -> `https://holosol.xyz/evm/:chain`
  - `ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `bnb`, `monad`, `sei`, `xlayer`, `hyperevm`, `elysium`, `robinhood` (alias `4663`)
- **Free reads built in**: with no `HOLOSOL_API_KEY`, session or wallet, unpaid calls send `X-Holosol-Trial: 1`, so the first 5 eligible single reads per 10 minutes (`getSlot`, `getBalance`, `eth_blockNumber`, ...) return `200` with `X-Holosol-Trial-Remaining`. On a `402` it also tries a starter key from `POST https://holosol.xyz/api/trial-key` (never on install or import). Turn the header off with `--no-trial`.
- **No silent fallback**: when free reads run out and no wallet is set, you get the `402` back. `--public-fallback <url>` opts in to serving unpaid Solana calls from a public RPC instead; it logs a warning and every such response carries `x-holosol-fallback: <url>`.

## Quickstart (Node 20+, Zero `npm install`)

Run directly from `holosol.xyz` with zero dependencies or clone:

```bash
curl -fsSL https://holosol.xyz/proxy.mjs | node
# Or with an existing Zero-SDK session token:
# Passing flags through a pipe needs --input-type=module and a "-" for stdin:
curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module - --session hs_...
# Or import the hosted zero-dependency fetch drop-in directly in ESM:
# import { createHolosolFetch } from "https://holosol.xyz/fetch.mjs"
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

## How It Works

1. Forwards JSON-RPC 2.0 requests to `https://holosol.xyz/rpc` or `https://holosol.xyz/evm/:chain`.
2. Free probes (`getHealth`, `getVersion`, `eth_chainId`) return HTTP `200` at 0 credits.
3. On HTTP `402 PAYMENT-REQUIRED`, parses the x402 v2 quote, builds and partially signs a Solana v0 transaction (`0 SOL` gas via PayAI/Kobaru/Ultravioleta fee payer; includes SPL Memo on PayAI/Ultravioleta and echoes `extensions.bazaar`), retries with `PAYMENT-SIGNATURE`, caches `X-Holosol-Session`, and returns plain HTTP `200` JSON-RPC.
4. Never logs private keys, bearer tokens, or session tokens.
5. Serves only this computer: command-line tools, pages on `localhost`, and sites or browser extensions passed with `--allow-origin` (for an extension, use its exact ID: `--allow-origin chrome-extension://<id>`).
6. Refuses any single payment over 0.05 USDC or 0.0005 SOL. Change these with `--max-payment-usd` and `--max-payment-sol`. It also stops paying after 1 USDC or 0.01 SOL in total, until you restart it. Change these with `--max-total-usd` and `--max-total-sol`. A payment counts once it is signed, even if the request then fails.
