> **Support independent research (one-time or monthly):** [Sponsor on GitHub Sponsors](https://github.com/sponsors/staccDOTsol)

<a href="https://fullstacc.fun"><img src="https://fullstacc.fun/hero.svg" alt="FullStacc Radio — Night Shift 24/7. Listen live." width="100%"></a>

▶ **[Listen live — FullStacc Radio 24/7](https://fullstacc.fun)** · [Embed the player](https://fullstacc.fun/embed) · [Stream URL](https://fullstacc.fun/stream)

---

# Holosol IaaS: Day-1 x402 v2 Solana & 13-Chain EVM SuperRPC, Reth E8 Archive & 1-Click Cherry Bare Metal

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-staccdotsol-holosol-iaas-6913aed7/badge.svg)](https://www.tensorblock.co/mcp/servers/github-staccdotsol-holosol-iaas-6913aed7)

[![Live Site](https://img.shields.io/badge/holosol.xyz-LIVE_x402_RPC-10e5a0?style=flat-square)](https://holosol.xyz)
[![Live Pulse](https://img.shields.io/badge/holosol.xyz%2Fpulse-LIVE_TELEMETRY-0ea5e9?style=flat-square)](https://holosol.xyz/pulse)
[![x402 Manifest](https://img.shields.io/badge/holosol.xyz-/.well--known/x402.json-0ea5e9?style=flat-square)](https://holosol.xyz/.well-known/x402.json)
[![NOFLOWERS Rail](https://img.shields.io/badge/NOFLOWERS-noflowers.fyi_(Elysium_99901)-f5c451?style=flat-square)](https://noflowers.fyi)
[![toroSOL dApp](https://img.shields.io/badge/toroSOL-torosol.fun-a855f7?style=flat-square)](https://torosol.fun)

Single-domain (`https://holosol.xyz`, bare-metal alias `https://rpc.holosol.xyz`), zero-signup **Solana + 13-Chain EVM (`ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `bnb`, `monad`, `sei`, `xlayer`, `hyperevm`, `elysium`, `robinhood` / `4663`)** SuperRPC + WebSocket + Indexer + E8 Holographic Archive + 1-Click Dedicated Bare Metal IaaS built on top of [`staccDOTsol/agave`](https://github.com/staccDOTsol/agave) (`main`, Holosol).

> **Ecosystem Mesh**: **[holosol.xyz](https://holosol.xyz)** (Bare-metal x402 v2 SuperRPC, live fleet P&L & Cherry IaaS) + **[holosol.xyz/pulse](https://holosol.xyz/pulse)** (live fleet telemetry, honest PMF, and settlement proofs) + **[noflowers.fyi](https://noflowers.fyi)** (`NOFLOWERS` ERC-20 `0xF761f24d99Df4717DE6ba8d5543b39440a6B726b` on Elysium `99901`, Day-1 x402 payment rail alongside Solana USDC & SOL) + **[torosol.fun](https://torosol.fun)** (live Solana LST dApp).

## Zero-SDK Plain URLs (All 14 Chains) + 5 Free Read Calls/10m

Unmodified `@solana/web3.js`, `@solana/kit`, `viem`, `ethers`, `solana-cli`, `cast`, MetaMask, and Rabby work out of the box with zero x402 SDK rewrite:

1. **5 Free First-Contact Read Calls / 10m**: Call `POST https://holosol.xyz/rpc` (Solana) or `POST https://holosol.xyz/evm/{chain}` (`ethereum`, `base`, `arbitrum`, `optimism`, `polygon`, `avalanche`, `bnb`, `monad`, `sei`, `xlayer`, `hyperevm`, `elysium`, `robinhood`) with lightweight read methods (`getSlot`, `getBlockHeight`, `getLatestBlockhash`, `getBalance`, `getAccountInfo`, `eth_blockNumber`, `eth_gasPrice`, `eth_getBalance`, `eth_call`) -> instant HTTP `200` (`X-Holosol-Trial-Remaining: 4..0`), transitioning cleanly to HTTP `402` on call #6.
2. **Mint a Universal Plain Session URL on Any of 14 Chains**:
   - Send native gas (`SOL`, `ETH`, `POL`, `AVAX`, `BNB`, `MON`, `SEI`, `OKB`, `HYPE`, `ELS`) OR verified `USDC`, `USDT`, `USDG`, or `NOFLOWERS` (Elysium) to:
     - **Solana**: `331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth` (`USDC` ATA `BgfAes9oQmYS6sa2LefzNwdkAA1mwTq9iDZxVDhaxKDZ`, `USDT` ATA `8b9z6sBryaZBSiSV8zrXkKoWdvhYMcksaZemjTXdkaz3`, `USDG` Token-2022 ATA `2LjX6kHhQ6ohhrxLioZqN94jXCS1TeVTRPXseZj3QcRk`)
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

## Zero-Install Quickstart (Node 20+, No npm Package Required)

```bash
# 1. Start local x402 RPC bridge (127.0.0.1:8899 Solana + 127.0.0.1:8545/<chain> 13 EVM chains):
curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
# Pass flags (Node 20/22/24 stdin requires "-" before flags):
curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module - --session hs_...

# 2. Download the zero-dependency ESM fetch drop-in for Node 20+ / Bun:
curl -fsSL https://holosol.xyz/fetch.mjs -o holosol-fetch.mjs
#    import { createHolosolFetch } from "./holosol-fetch.mjs";
# (Deno and browsers also support direct URL import from "https://holosol.xyz/fetch.mjs".)

# 3. Zero-SDK plain URL (works in unmodified web3.js, viem, ethers, solana-cli, cast):
#    GET https://holosol.xyz/x402/claim for deposit treasuries, then mint /s/<token> + /s/<token>/evm/<chain>:
curl -sS -X POST https://holosol.xyz/x402/claim \
  -H 'Content-Type: application/json' \
  -d '{"chain":"solana","txSig":"<confirmed_tx_sig>"}'

# 4. Connect Streamable HTTP MCP (5 free reads built in):
#    https://holosol.xyz/mcp       (Official MCP Registry: xyz.holosol/superrpc)
#    https://holosol.xyz/pulse/mcp (Live 4-vector telemetry & House vs Outside ledger)
#    https://ftl.holosol.xyz/mcp   (Official MCP Registry: xyz.holosol/ftl-composer)

# 5. Solana mainnet genesis & x402 v2 range-streamable snapshots (holosol-chi-1):
#    Dry-run live probe (free genesis + live slot/size/402 pricing + Agave flags):
curl -fsSL https://raw.githubusercontent.com/staccDOTsol/holosol-iaas/main/scripts/holosol-fastboot.sh | bash -s -- --dry-run
#    Direct endpoints:
#    GET https://chi1.holosol.xyz/genesis.tar.bz2
#    GET https://chi1.holosol.xyz/snapshots/latest.json
#    GET https://chi1.holosol.xyz/snapshot.tar.bz2
#    GET https://chi1.holosol.xyz/incremental-snapshot.tar.bz2
```

## Live Verification: Holosol Pulse & HX402

- **Live Telemetry & Honest PMF**: [`https://holosol.xyz/pulse`](https://holosol.xyz/pulse) (JSON snapshot: `GET https://holosol.xyz/pulse/api/snapshot`, SSE stream: `https://holosol.xyz/pulse/sse`)
- **Reproducible Speed, Slot-Race & 100x+ Auto-Chunking Benchmarks**: [`BENCHMARKS.md`](./BENCHMARKS.md) (`10,000`-key `getMultipleAccounts` in `1,586.7 ms` single call, `500,000`-block Base `eth_getLogs` in `2,457.1 ms` returning `358` logs, `50.15 ms` p50 Solana `chi-1`, slot race vs `api.mainnet-beta.solana.com` over `30` rounds: ahead in `3`, tied in `12`, behind in `15`; raw JSON receipts and zero-dep runner in [`benchmarks/`](./benchmarks/))
- **HX402 On-Chain x402 v2 Verification (Token-2022 Genesis Mint)**:
  - Mint: `CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D`
  - Settlement program (`sBPFv3`): `HKiSnPXaozmjKS3LavS4ic6w5JghC15gQKX7RYAwC24V`
  - Canonical wrap program: `Fwd8W2RJ3ptGutucK1aTUYfe8iXj37WtjQBzUx7awF9K`
  - Verify live on-chain metadata + x402 v2 spec:
    ```bash
    curl -sS https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D
    ```

## Solana Validator Fastboot (`scripts/holosol-fastboot.sh`)

Cold-boot an Agave or Firedancer mainnet validator with free `genesis.tar.bz2`, live manifest discovery, resumable HTTP Range streaming, atomic `.part` integrity checks (byte count + bzip2/zstd magic), and zero-SDK x402 v2 settlement (no private keys in the script):

```bash
# 1. Inspect live snapshot slot, archive sizes, 402 quote & local disk check (read-only)
./scripts/holosol-fastboot.sh --dry-run --ledger-dir /mnt/ledger

# 2. Download free mainnet genesis.tar.bz2 right now
./scripts/holosol-fastboot.sh --mode genesis --ledger-dir /mnt/ledger

# 3. Fund once via solana CLI or any wallet (SOL/USDC/USDT/USDG), then claim & fastboot
TX=$(solana transfer 331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth 0.001 --allow-unfunded-recipient --output json | jq -r .signature)
./scripts/holosol-fastboot.sh --tx-sig "$TX" --ledger-dir /mnt/ledger --snapshots-dir /mnt/snapshots
```

## One-Click MCP Install (Cursor, VS Code, Claude, Windsurf, Cline)

Connect any Streamable HTTP MCP client with zero API keys to start (`holosol_chains`, `holosol_quote`, `holosol_pricing`, `holosol_rpc_call` free probes, `pulse_snapshot`, plus built-in free trials; optional `X-Holosol-Session` unlock via [holosol.xyz/x402/claim](https://holosol.xyz/x402/claim)):

| Server | Endpoint | Cursor | VS Code |
| --- | --- | --- | --- |
| **Holosol SuperRPC** (12 tools, 14 chains) | `https://holosol.xyz/mcp` | [![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=holosol-superrpc&config=eyJ1cmwiOiJodHRwczovL2hvbG9zb2wueHl6L21jcCJ9) | [![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?style=flat-square&logo=visualstudiocode)](https://vscode.dev/redirect/mcp/install?name=holosol-superrpc&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fholosol.xyz%2Fmcp%22%7D) |
| **Holosol Pulse** (4 live telemetry tools) | `https://holosol.xyz/pulse/mcp` | [![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=holosol-pulse&config=eyJ1cmwiOiJodHRwczovL2hvbG9zb2wueHl6L3B1bHNlL21jcCJ9) | [![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?style=flat-square&logo=visualstudiocode)](https://vscode.dev/redirect/mcp/install?name=holosol-pulse&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fholosol.xyz%2Fpulse%2Fmcp%22%7D) |
| **FTL Solana Composer** (37-DEX LP tools) | `https://ftl.holosol.xyz/mcp` | [![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=ftl-composer&config=eyJ1cmwiOiJodHRwczovL2Z0bC5ob2xvc29sLnh5ei9tY3AifQ%3D%3D) | [![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?style=flat-square&logo=visualstudiocode)](https://vscode.dev/redirect/mcp/install?name=ftl-composer&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fftl.holosol.xyz%2Fmcp%22%7D) |

```bash
# Claude Code (1-line Streamable HTTP):
claude mcp add --transport http holosol-superrpc https://holosol.xyz/mcp
claude mcp add --transport http holosol-pulse https://holosol.xyz/pulse/mcp
```

```json
// Cursor (~/.cursor/mcp.json) | Windsurf uses "serverUrl" | Cline uses "type": "streamableHttp"
// Claude Desktop: Settings > Connectors > https://holosol.xyz/mcp (or npx -y mcp-remote https://holosol.xyz/mcp)
{
  "mcpServers": {
    "holosol-superrpc": { "url": "https://holosol.xyz/mcp" },
    "holosol-pulse": { "url": "https://holosol.xyz/pulse/mcp" }
  }
}
```

Full IDE snippets (Claude Desktop, Windsurf, Cline, Cursor, VS Code): [docs/MCP-INSTALL.md](./docs/MCP-INSTALL.md) | Automated LLM setup: [llms-install.md](./llms-install.md) | Marketplace metadata: [smithery.yaml](./smithery.yaml), [glama.json](./glama.json), [.well-known/mcp/server-card.json](./.well-known/mcp/server-card.json).
## Components (All Day 1)

- **`crates/holo-common`**: x402 v2 wire structs (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`, `SIGN-IN-WITH-X`, `batch-settlement` 175-byte Ed25519 vouchers), JSON-RPC 2.0 single/batch parser, EVM method classifier (`eth_blockNumber`/`eth_gasPrice`/`eth_chainId` short-TTL cache, finalized block/receipt cache, `eth_getLogs`/`debug_trace*` admission floors), dynamic execution-cost metering (`cache_hit ? 1 : floor + bytes/128KiB + exec_us/25ms`), and zero-bloat Solana legacy/v0 wire tx decoder + `feePayer` co-signer.
- **`crates/holo-gw`** (Plane 0 + Plane 4): Rust Axum edge gateway serving Solana RPC/WSS + 13-chain EVM `POST /evm/{chain}` over x402 v2 (**Solana USDC**, **Solana SOL**, **EVM USDC**, **Elysium 99901 `NOFLOWERS` `0xF761f24d99Df4717DE6ba8d5543b39440a6B726b`**), self-describing `agentGuide` on every `402` + `GET /.well-known/x402.json`, hosted drop-ins (`GET /proxy.mjs`, `GET /fetch.mjs`, `GET /x402/claim`), live telemetry (`https://holosol.xyz/pulse`), short-TTL `moka` cache, slot-lag circuit breaker (`> 8` slots auto-drain), x402 WebSockets, parallel SWQoS/Jito `sendTransaction` fanout, and 1-click Cherry dedicated node provisioning (`POST /x402/nodes` for Solana or EVM).
- **`crates/holo-indexer`** (Plane 2 + Plane 3): Pure-Rust `fjall` LSM disk-backed secondary indexer serving all 6 scan methods removed in Agave v5 (`getProgramAccounts` + `V2`, `getTokenAccountsByOwner`, `getTokenAccountsByDelegate`, `getTokenLargestAccounts`, `getLargestAccounts`, `getSupply`), `getSignaturesForAddress`, DAS (`getAsset`/`getAssetsByOwner`), Helius-compatible webhooks, and Holosol E8-LZ4 archive ingestion/fallback (`holosol-geyser-read`).
- **`crates/holo-evm-archive`**: Pure-Rust Reth ExEx HTTP/NDJSON sink (`POST /exex/commit`) and E8 holographic self-healing EVM archival server (`eth_getBlockByNumber`, `eth_getTransactionReceipt`, `eth_getStorageAt` across delta blocks, `GET /health`, `GET /stats`). Measured **16.48×** compression vs canonical binary raw (**-67.04%** vs plain LZ4 whole-volume; **-81.91%** vs plain LZ4 on ERC-20/AMM storage-diff packs) with GF(256) dual-syndrome + E8 cyclic neighbor-delta single-byte bit-flip self-healing.
- **`programs/holo-escrow`**: On-chain Solana SBF escrow program for `batch-settlement` monotonic Ed25519 voucher settlement via native `Ed25519SigVerify` precompile introspection.
- **`crates/holo-bench`**: Multi-stage async RPS ramp tester (`50 -> 200 -> 500 -> 1500+ RPS`) reporting achieved RPS, p50/p95/p99, cache hit rate, and actual dynamic credits charged.
- **`sdk/x402-solana`**: `@holosol/x402-solana` drop-in `createX402Fetch`, `connectX402WebSocket`, `VoucherSigner`, `buildElysiumNoFlowersPayload`, and `deployDedicatedCherryNode` for `@solana/web3.js` / `@solana/kit` / `torosol.fun`.
- **`sdks/`**: Zero-bloat drop-in local HTTP proxy (`sdks/holosol-proxy`, zero runtime deps, `127.0.0.1:8899` Solana + `127.0.0.1:8545/:chain` for all 13 EVM chains) and multi-language x402 v2 SDKs (`sdks/js`, `sdks/python`, `sdks/rust/holosol-x402-client`, `sdks/go/holosolx402`).
- **`deploy/cherry/`**: Automated 3-node FRA + CHI Cherry Servers bare-metal provisioner (`provision_fleet.py`), `cloud-init-leaf.sh`, `cloud-init-indexer.sh`, and `torosol-cutover.env.example`.

### First-party session billing (`POST /x402/session/charge`)

Lets a trusted first-party app (e.g. the FTL server) charge a prepaid session a per-call price. Disabled (`404`) unless `HOLOSOL_APP_CHARGE_TOKEN` is set; auth is `Authorization: Bearer <HOLOSOL_APP_CHARGE_TOKEN>` (`401` otherwise).
Body: `{"sessionToken": "<session api key>", "microUsdc": 1..=10000000, "memo"?: "<=64 chars"}` (`400` on bad input). Charges `ceil(microUsdc / HOLO_MICRO_USDC_PER_CREDIT)` credits (min 1).
`200 {"ok":true,"creditsCharged":N,"creditsRemaining":M}` on success; `402 {"ok":false,"reason":"insufficient_credits","creditsRemaining":M}` when the balance is short or the session is unknown (no debit).

## Ecosystem Adapters & Native SDK Forks

- **14 Drop-In Adapters, CLI Kit, Agent Plugins, IDE MCP Configs & API Collections**: [staccDOTsol/holosol-adapters](https://github.com/staccDOTsol/holosol-adapters) (`wagmi`, `anchor`, `web3py`, `solana-py`, `go`, `cli-kit`, `defi-bots`, `langchain`, `ai-sdk`, `eliza-plugin-holosol`, `solana-agent-kit-holosol`, `ide-mcp-configs`, `a2a-crewai`, `api-collections`)
- **Public SDK Forks (Native x402 v2 SuperRPC Support)**:
  - [`staccDOTsol/solana-web3.js`](https://github.com/staccDOTsol/solana-web3.js/tree/feat/holosol-x402-rpc) (`feat/holosol-x402-rpc`)
  - [`staccDOTsol/kit`](https://github.com/staccDOTsol/kit/tree/feat/holosol-x402-transport) (`feat/holosol-x402-transport`)
  - [`staccDOTsol/viem`](https://github.com/staccDOTsol/viem/tree/feat/holosol-x402-transport) (`feat/holosol-x402-transport`)
  - [`staccDOTsol/ethers.js`](https://github.com/staccDOTsol/ethers.js/tree/feat/holosol-x402-provider) (`feat/holosol-x402-provider`)
- **Live Proof (37-DEX Solana LP Aggregator & Mainnet `lp-zap` Composer)**: [staccDOTsol/ftl](https://github.com/staccDOTsol/ftl) ([https://ftl.holosol.xyz](https://ftl.holosol.xyz))

## License

MIT. See [LICENSE](./LICENSE).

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
