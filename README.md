# Holosol IaaS — Day-1 x402 v2 Solana RPC, Indexer, Archive & 1-Click Cherry Bare Metal

Single-domain (`https://rpc.holosol.xyz`), zero-signup Solana RPC + WebSocket + Indexer + E8-LZ4 Archive + 1-Click Dedicated Bare Metal IaaS built on top of [`staccDOTsol/agave`](https://github.com/staccDOTsol/agave) (`main`, Holosol).

## Components (All Day 1)

- **`crates/holo-common`**: x402 v2 wire structs (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`, `SIGN-IN-WITH-X`, `batch-settlement` 175-byte Ed25519 vouchers), JSON-RPC 2.0 single/batch parser, dynamic execution-cost metering (`cache_hit ? 1 : floor + bytes/128KiB + exec_us/25ms`), and zero-bloat Solana legacy/v0 wire tx decoder + `feePayer` co-signer.
- **`crates/holo-gw`** (Plane 0 + Plane 4): Rust Axum edge gateway supporting multi-chain x402 v2 (**Solana USDC**, **Solana SOL**, **Elysium 99901 `NOFLOWERS` `0xF761f24d99Df4717DE6ba8d5543b39440a6B726b`**), self-describing `agentGuide` on every `402` + `GET /.well-known/x402.json`, short-TTL response cache, slot-lag circuit breaker (`> 8` slots auto-drain), x402 WebSockets (`POST /x402/ws-ticket`, `Sec-WebSocket-Protocol`, in-band `x402PaymentRequired`/`x402PaymentSubmit`, close code `4402`), parallel SWQoS/Jito `sendTransaction` fanout, and 1-click Cherry dedicated node provisioning (`POST /x402/nodes`).
- **`crates/holo-indexer`** (Plane 2 + Plane 3): Pure-Rust `fjall` LSM disk-backed secondary indexer serving all 6 scan methods removed in Agave v5 (`getProgramAccounts` + `V2`, `getTokenAccountsByOwner`, `getTokenAccountsByDelegate`, `getTokenLargestAccounts`, `getLargestAccounts`, `getSupply`), `getSignaturesForAddress`, DAS (`getAsset`/`getAssetsByOwner`), Helius-compatible webhooks, and Holosol E8-LZ4 archive ingestion/fallback (`holosol-geyser-read`).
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
