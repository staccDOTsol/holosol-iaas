# Holosol IaaS — Day-1 x402 v2 Solana & Multi-Chain EVM RPC, Reth E8 Archive & 1-Click Cherry Bare Metal

[![Live Site](https://img.shields.io/badge/holosol.xyz-LIVE_x402_RPC-10e5a0?style=flat-square)](https://holosol.xyz)
[![x402 Manifest](https://img.shields.io/badge/rpc.holosol.xyz-/.well--known/x402.json-0ea5e9?style=flat-square)](https://rpc.holosol.xyz/.well-known/x402.json)
[![NOFLOWERS Rail](https://img.shields.io/badge/NOFLOWERS-noflowers.fyi_(Elysium_99901)-f5c451?style=flat-square)](https://noflowers.fyi)
[![toroSOL dApp](https://img.shields.io/badge/toroSOL-torosol.fun-a855f7?style=flat-square)](https://torosol.fun)

Single-domain (`https://rpc.holosol.xyz`), zero-signup **Solana + 5-Chain EVM (`base`, `ethereum`, `arbitrum`, `hyperevm`, `elysium`)** RPC + WebSocket + Indexer + E8 Holographic Archive + 1-Click Dedicated Bare Metal IaaS built on top of [`staccDOTsol/agave`](https://github.com/staccDOTsol/agave) (`main`, Holosol).

> **Ecosystem Mesh**: **[holosol.xyz](https://holosol.xyz)** (Bare-metal x402 v2 RPC, live fleet P&L & Cherry IaaS) ↔ **[noflowers.fyi](https://noflowers.fyi)** (`NOFLOWERS` ERC-20 `0xF761f24d99Df4717DE6ba8d5543b39440a6B726b` on Elysium `99901` — official Day-1 x402 payment rail alongside Solana USDC & SOL) ↔ **[torosol.fun](https://torosol.fun)** (live Solana LST dApp migrating off `$49/mo` Helius flat tiers onto Holosol x402).

## Zero-SDK Plain URLs (All 14 Chains) + 5 Free Read Calls/10m

Unmodified `@solana/web3.js`, `@solana/kit`, `viem`, `ethers`, `solana-cli`, `cast`, MetaMask, and Rabby work out of the box with zero x402 SDK rewrite:

1. **5 Free First-Contact Read Calls / 10m**: Call `POST https://holosol.xyz/rpc` (Solana) or `POST https://holosol.xyz/evm/{chain}` (`ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `bnb`, `monad`, `sei`, `xlayer`, `hyperevm`, `elysium`, `robinhood`) with lightweight read methods (`getSlot`, `getBlockHeight`, `getLatestBlockhash`, `getBalance`, `getAccountInfo`, `eth_blockNumber`, `eth_gasPrice`, `eth_getBalance`, `eth_call`) -> instant HTTP `200` (`X-Holosol-Trial-Remaining: 4..0`), transitioning cleanly to HTTP `402` on call #6.
2. **Mint a Universal Plain Session URL on Any of 14 Chains**:
   - Send native gas (`SOL`, `ETH`, `POL`, `AVAX`, `BNB`, `MON`, `SEI`, `OKB`, `HYPE`, `ELS`) OR verified `USDC`, `USDT`, `USDG`, or `NOFLOWERS` (Elysium) to:
     - **Solana**: `EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv` (`USDC` ATA `GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK`, `USDT` ATA `8VM3gbvNYd9LydmCcdtZwMgPuyLSzRzdeaEavK7SHfYn`, `USDG` Token-2022 ATA `Dibtg6GPVibCrDdX3FEs5gBVQksziGeaVTuSNus4TZLC`)
     - **All 13 EVM Chains**: `0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1`
   - Claim your universal plain URL (works on BOTH Solana and all 13 EVM chains):
     ```bash
     curl -s -X POST https://holosol.xyz/x402/claim \
       -H 'Content-Type: application/json' \
       -d '{"chain":"solana","txSig":"<confirmed-tx-sig>"}'
     # Or EVM: -d '{"chain":"base","txHash":"0x<confirmed-tx-hash>"}'
     # Returns: https://holosol.xyz/s/<token> & https://holosol.xyz/s/<token>/evm/<chain>
     ```
3. **Or Pay Per-Call via x402 v2**: Every HTTP `402` returns `PAYMENT-REQUIRED` (`<= 12 KiB`, PayAI / Kobaru / Ultravioleta / Dexter / Mogami / native rails) + `GET/POST https://holosol.xyz/mcp` (`holosol_claim_session` + 7 tools).

## Live Proof: FTL ([ftl.holosol.xyz](https://ftl.holosol.xyz))

- **Previous incumbent stack**: `FTL` (Social LP Aggregator + Atomic Composer) was sunset under `$500 to $2,500+/mo` incumbent RPC, DAS, stream, and Fly compute bills covering `11` DEXs.
- **Revived on Holosol**: running live at **`$0` incremental RPC and compute** (`450 MB` RSS on `holosol-lt-1` at `EUR 0.265/hr`).
- **Expanded DEX coverage**: `11 -> 37` Solana LP DEXs streaming live over Holosol WSS and DAS.
- **On-chain Composer**: mainnet `lp-zap` v4 (`ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ`, `1 bp` fee).
- **Shared fleet load**: co-hosted cleanly on `holosol-lt-1` alongside 7 other live apps at `25+` combined RPS.

## Components (All Day 1)

- **`crates/holo-common`**: x402 v2 wire structs (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`, `SIGN-IN-WITH-X`, `batch-settlement` 175-byte Ed25519 vouchers), JSON-RPC 2.0 single/batch parser, EVM method classifier (`eth_blockNumber`/`eth_gasPrice`/`eth_chainId` short-TTL cache, finalized block/receipt cache, `eth_getLogs`/`debug_trace*` admission floors), dynamic execution-cost metering (`cache_hit ? 1 : floor + bytes/128KiB + exec_us/25ms`), and zero-bloat Solana legacy/v0 wire tx decoder + `feePayer` co-signer.
- **`crates/holo-gw`** (Plane 0 + Plane 4): Rust Axum edge gateway serving Solana RPC/WSS + multi-chain EVM `POST /evm/{chain}` (`base`, `ethereum`, `arbitrum`, `hyperevm`, `elysium`) over x402 v2 (**Solana USDC**, **Solana SOL**, **Elysium 99901 `NOFLOWERS` `0xF761f24d99Df4717DE6ba8d5543b39440a6B726b`**), self-describing `agentGuide` on every `402` + `GET /.well-known/x402.json`, zero-SDK browser drop-in (`GET /x402.js`), live financial telemetry (`GET /metrics`), short-TTL `moka` cache, slot-lag circuit breaker (`> 8` slots auto-drain), x402 WebSockets, parallel SWQoS/Jito `sendTransaction` fanout, and 1-click Cherry dedicated node provisioning (`POST /x402/nodes` for Solana or EVM).
- **`crates/holo-indexer`** (Plane 2 + Plane 3): Pure-Rust `fjall` LSM disk-backed secondary indexer serving all 6 scan methods removed in Agave v5 (`getProgramAccounts` + `V2`, `getTokenAccountsByOwner`, `getTokenAccountsByDelegate`, `getTokenLargestAccounts`, `getLargestAccounts`, `getSupply`), `getSignaturesForAddress`, DAS (`getAsset`/`getAssetsByOwner`), Helius-compatible webhooks, and Holosol E8-LZ4 archive ingestion/fallback (`holosol-geyser-read`).
- **`crates/holo-evm-archive`**: Pure-Rust Reth ExEx HTTP/NDJSON sink (`POST /exex/commit`) and E8 holographic self-healing EVM archival server (`eth_getBlockByNumber`, `eth_getTransactionReceipt`, `eth_getStorageAt` across delta blocks, `GET /health`, `GET /stats`). Measured **16.48×** compression vs canonical binary raw (**-67.04%** vs plain LZ4 whole-volume; **-81.91%** vs plain LZ4 on ERC-20/AMM storage-diff packs) with GF(256) dual-syndrome + E8 cyclic neighbor-delta single-byte bit-flip self-healing.
- **`programs/holo-escrow`**: On-chain Solana SBF escrow program for `batch-settlement` monotonic Ed25519 voucher settlement via native `Ed25519SigVerify` precompile introspection.
- **`crates/holo-bench`**: Multi-stage async RPS ramp tester (`50 -> 200 -> 500 -> 1500+ RPS`) reporting achieved RPS, p50/p95/p99, cache hit rate, and actual dynamic credits charged.
- **`sdk/x402-solana`**: `@holosol/x402-solana` drop-in `createX402Fetch`, `connectX402WebSocket`, `VoucherSigner`, `buildElysiumNoFlowersPayload`, and `deployDedicatedCherryNode` for `@solana/web3.js` / `@solana/kit` / `torosol.fun`.
- **`deploy/cherry/`**: Automated 3-node FRA + CHI Cherry Servers bare-metal provisioner (`provision_fleet.py`), `cloud-init-leaf.sh`, `cloud-init-indexer.sh`, and `torosol-cutover.env.example`.

## Quick Verification

```bash
# 1. Build & unit-test Rust workspace
cargo test --workspace

# 2. Build on-chain Solana SBF escrow program
cd programs/holo-escrow && cargo build-sbf

# 3. Install & run TypeScript SDK + E2E integration tests
cd sdk/x402-solana && bun install && bun test
```

## Day-1 Cherry Servers Provisioning (FRA + CHI 3-Node Split)

```bash
# Preview BOM & scripts (dry run)
python3 deploy/cherry/provision_fleet.py

# Execute once CHERRY_AUTH_TOKEN & CHERRY_PROJECT_ID are topped up
CHERRY_AUTH_TOKEN=... CHERRY_PROJECT_ID=... python3 deploy/cherry/provision_fleet.py --execute
```
