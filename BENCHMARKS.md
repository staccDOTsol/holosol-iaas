# Holosol Live RPC Speed, Slot-Race, and 100x+ Auto-Chunking Benchmarks

Reproducible live mainnet benchmarks comparing **`holosol.xyz`** (Cloudflare edge routing to sovereign Cherry bare metal `holosol-chi-1` in US-Chicago and `holosol-lt-1` in LT-Siauliai) against public Solana and EVM RPC endpoints (`api.mainnet-beta.solana.com`, `publicnode`, `mainnet.base.org`, `ankr`, `drpc`).

All measurements below were collected live on **2026-12-13 UTC** from a single North America vantage (`CF-Ray: EWR`) using the zero-dependency Python 3 harness in [`benchmarks/benchmark_holosol.py`](./benchmarks/benchmark_holosol.py), backed by sanitized raw JSON receipts:

- Latency and synchronized slot/block tip races: [`benchmarks/receipts/latency-and-lead.json`](./benchmarks/receipts/latency-and-lead.json) (`2026-12-13T19:33:54Z` to `19:38:45Z`)
- 10,000-key `getMultipleAccounts` and 500,000-block `eth_getLogs`: [`benchmarks/receipts/gma10k-and-getlogs500k.json`](./benchmarks/receipts/gma10k-and-getlogs500k.json) (`2026-12-13T19:39:05Z` to `19:41:18Z`)
- 10,000 unique real Solana mainnet account pubkeys fixture: [`benchmarks/fixtures/solana_10k_pubkeys.json`](./benchmarks/fixtures/solana_10k_pubkeys.json) (sampled at slot `481126023`)

## Executive Summary

1. **10,000-key `getMultipleAccounts` in a single JSON-RPC call**: `https://holosol.xyz/rpc` auto-chunked `10,000` unique mainnet pubkeys across `100` chunks on `cherry-chi1` in **`1,586.7 ms`** (`HTTP 200`, `10,000/10,000` accounts returned, `6,964` non-null live accounts, exact order verified, `1,001` credits = `$0.050` at cold-start ceiling or `$0.005` at floor). That is **`2.11x` faster** than client-side `100 x 100` chunking against `chi-1` (`3,349.4 ms`, identical `6,964` non-null accounts). Every tested public Solana RPC rejected the single call (`api.mainnet-beta.solana.com`: `HTTP 413`, and `-32602 max 100` at 101 keys; `publicnode`: `HTTP 403 max 10 accounts`; `ankr`: `HTTP 403` key-gated; `drpc`: `HTTP 400` paid-plan-gated). Under client-side `100 x 100` chunking (concurrency 6), `api.mainnet-beta.solana.com` hit `HTTP 429` after 39 chunks (`3,900` accounts).
2. **500,000-block `eth_getLogs` on Base in a single JSON-RPC call**: `https://holosol.xyz/evm/base` auto-split `500,000` Base mainnet blocks (`69,502,088` to `70,002,087`, ~11.5 days) across `100` windows on `cherry-chi1-evm` in **`2,457.1 ms`**, returning all **`358`** real Uniswap V2 Factory `PairCreated` logs (`358 == 358` exact match with a direct bare-metal `chi-1` `100 x 5,000`-block sweep taking `4,618.1 ms`, **`1.88x` faster** end-to-end, `300` credits = `$0.015` ceiling / `$0.0015` floor). Every tested public Base RPC failed (`publicnode`: `exceed maximum block range: 50000`; `mainnet.base.org`: `HTTP 429`; `drpc`: `ranges over 100 blocks`; `ankr`: `Unauthorized`).
3. **Solana latency and synchronized slot races**: `holosol-chi-1` achieved **`50.15 ms` p50 / `89.95 ms` p95** on `getSlot` (`15/15`, 6 of them from its own cache), beating `publicnode` (`73.18 ms` p50 / `162.17 ms` p95) and beating `api.mainnet-beta.solana.com` on p95 tail (`112.58 ms`). In 30 barrier-synchronized rounds (15 `processed`, 15 `confirmed`), `holosol.xyz/rpc` was ahead of `api.mainnet-beta.solana.com` in **3**, tied in **12** and behind in **15**. Its mean is still `+0.20` slots on both, because one round in each counts `+11`: there its answer came about 2.5 seconds after the official one. Without those two rounds the mean is `-0.57` on both. Against `publicnode` it was ahead in **21** of the 30 rounds, tied in 6 and behind in 3, on average by **`+3.67` slots (`processed`)** and **`+1.27` slots (`confirmed`)**.
4. **Base latency**: `holosol-chi-1` E8 EVM shard achieved **`49.69 ms` p50 / `115.11 ms` p95** on `eth_blockNumber` (`15/15`), ahead of `publicnode` (`57.74 ms` / `142.42 ms`), `drpc` (`52.09 ms` / `149.44 ms`), and `mainnet.base.org` p95 (`116.87 ms`).
5. **Honest limitations observed**:
   - **Vantage and EU node tail**: `holosol-lt-1` is hosted in Lithuania (EU). From a US East vantage, transatlantic RTT plus shared fleet workload produced `171.31 ms` p50 on Ethereum `eth_blockNumber` and `674.41 ms` p50 spaced (`14/15`, 1 read timeout) / `209.08 ms` p50 burst (`15/15`) on Solana `getSlot`. Because `holosol.xyz/rpc` weights `chi-1` (`2`) alongside `lt-1` (`1`), the 5/15 spaced calls routed to `lt-1` raised edge p95 to `886.9 ms`.
   - **Base shard tip lag**: `chi-1` Base E8 shard trailed `publicnode`/`mainnet.base.org`/`drpc` by `-2.9` blocks mean (`-2.5` median, ~5.8s at 2s/block) on synchronized tip races, while Ethereum `lt-1` tied tip `9/10` (`90.0%`, `-0.1` block mean).
   - **Ethereum L1 500,000-block (~69-day) `eth_getLogs` deep archive**: Scanning 500,000 Ethereum L1 blocks (`26,123,470` to `26,623,469`) exceeds local E8 retention on `lt-1` and falls through to hedged public upstreams that enforce archive tokens/quotas (`publicnode` `-32602 Archive requests require a personal token`; `1rpc` usage limit). Recent Ethereum L1 windows (5,000 blocks) succeed directly on `lt-1` (`11` Uniswap V3 `PoolCreated` logs).

---

## 1. Latency Benchmarks

Warm latency uses persistent HTTPS keep-alive connections (2 warmup requests excluded, then `n = 15` measured calls). Spaced runs wait `350 ms` between calls (> `250 ms` edge cache TTL) to measure live upstream execution. Cold TLS runs open a fresh TCP+TLS connection per request (`n = 5`).

### 1.1 Solana `getSlot` (`commitment: "confirmed"`, 350ms spacing)

| Endpoint | OK | Min (ms) | p50 (ms) | Mean (ms) | p95 (ms) | Max (ms) | Cold TLS p50 (ms) | Observed Plane / Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `holosol.xyz/rpc` | 15/15 | 74.77 | 110.63 | 257.99 | 886.90 | 959.45 | 224.28 | `cherry-chi1` (9), `cherry-lt1` (5), `edge-cache` (1) |
| `chi1.holosol.xyz` | 15/15 | 47.88 | **50.15** | 58.89 | **89.95** | 118.00 | 154.14 | `plane1-leaf` (9), `cache` (6), US-Chicago bare metal |
| `lt1.holosol.xyz` | 14/15 | 148.95 | 674.41 | 1069.31 | 3533.58 | 4502.66 | 601.37 | EU Lithuania node from US vantage; 1 read timeout |
| `api.mainnet-beta.solana.com` | 15/15 | 32.38 | 39.64 | 53.48 | 112.58 | 176.35 | 162.80 | Official public endpoint (strict rate limits on heavy calls) |
| `solana-rpc.publicnode.com` | 15/15 | 60.13 | 73.18 | 93.64 | 162.17 | 180.38 | 172.29 | Shared public endpoint (caps `getMultipleAccounts` at 10) |
| `rpc.ankr.com/solana` | 0/15 | N/A | N/A | N/A | N/A | N/A | N/A | `HTTP 403` (`-32052`: API key required) |
| `solana.drpc.org` | 0/15 | N/A | N/A | N/A | N/A | N/A | N/A | `HTTP 400` (`code 35`: chain unavailable on free plan) |

### 1.2 Solana `getSlot` (`commitment: "confirmed"`, 0ms warm burst)

| Endpoint | OK | Min (ms) | p50 (ms) | Mean (ms) | p95 (ms) | Max (ms) | Observed Plane / Cache |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `holosol.xyz/rpc` | 15/15 | 48.37 | 70.15 | 245.83 | 891.93 | 2615.98 | `edge-cache` HIT (11), `cherry-chi1` MISS (4) |
| `chi1.holosol.xyz` | 15/15 | 47.72 | 65.48 | 94.32 | 201.22 | 202.58 | `cache` (9), `plane1-leaf` (6) |
| `lt1.holosol.xyz` | 15/15 | 156.18 | 209.08 | 654.37 | 1958.67 | 3669.60 | `cache` (8), `plane1-leaf` (7) |
| `api.mainnet-beta.solana.com` | 15/15 | 33.68 | 36.32 | 44.38 | 95.92 | 97.44 | Public baseline |
| `solana-rpc.publicnode.com` | 15/15 | 58.32 | 63.00 | 74.32 | 124.38 | 190.78 | Public baseline |

### 1.3 Base Mainnet `eth_blockNumber` (350ms spacing)

| Endpoint | OK | Min (ms) | p50 (ms) | Mean (ms) | p95 (ms) | Max (ms) | Cold TLS p50 (ms) | Observed Plane / Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `holosol.xyz/evm/base` | 15/15 | 64.58 | 97.72 | 96.62 | 141.58 | 187.02 | 297.00 | `cherry-chi1-evm` (15/15) |
| `chi1.holosol.xyz/evm/base` | 15/15 | 47.35 | **49.69** | 63.87 | **115.11** | 127.51 | 148.63 | `evm-cache` (8), `evm-e8-local` (7) |
| `base-rpc.publicnode.com` | 15/15 | 49.34 | 57.74 | 76.22 | 142.42 | 143.37 | 132.92 | Public baseline |
| `mainnet.base.org` | 15/15 | 41.16 | 45.83 | 58.73 | 116.87 | 128.59 | 183.48 | Official Base public endpoint |
| `base.drpc.org` | 15/15 | 47.28 | 52.09 | 70.46 | 149.44 | 217.82 | 154.43 | Public baseline (caps `eth_getLogs` at 100 blocks) |
| `rpc.ankr.com/base` | 0/15 | N/A | N/A | N/A | N/A | N/A | N/A | `-32000 Unauthorized`: API key required |

### 1.4 Ethereum Mainnet `eth_blockNumber` (350ms spacing)

| Endpoint | OK | Min (ms) | p50 (ms) | Mean (ms) | p95 (ms) | Max (ms) | Cold TLS p50 (ms) | Observed Plane / Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `holosol.xyz/evm/ethereum` | 15/15 | 165.63 | 254.41 | 381.68 | 781.24 | 1282.05 | 390.91 | `cherry-lt1-evm` (15/15, EU shard from US vantage) |
| `lt1.holosol.xyz/evm/ethereum` | 15/15 | 167.13 | 171.31 | 223.12 | 458.26 | 462.68 | 538.18 | `evm-e8-local` (14), `evm-cache` (1) |
| `ethereum-rpc.publicnode.com` | 15/15 | 57.85 | 64.23 | 84.78 | 147.35 | 210.95 | 135.39 | Public baseline |
| `eth.drpc.org` | 15/15 | 48.18 | 51.18 | 65.02 | 120.92 | 135.36 | 140.39 | Public baseline (caps `eth_getLogs` at 100 blocks) |
| `rpc.ankr.com/eth` | 0/15 | N/A | N/A | N/A | N/A | N/A | N/A | `-32000 Unauthorized`: API key required |

---

## 2. Synchronized Slot and Block Tip Races

All live endpoints are pre-warmed and dispatched simultaneously using a `threading.Barrier` across synchronized rounds spaced beyond edge cache TTLs (`1.2 s` on Solana, `1.5 s` on Base, `2.0 s` on Ethereum). Positive `Mean Delta vs Baseline` means ahead of baseline; `0` means tied with the round leader.

### 2.1 Solana `getSlot` (`processed`, 15 rounds, baseline = `api.mainnet-beta.solana.com`)

| Endpoint | Leader Win/Tie | Mean Delta vs Leader | Mean Delta vs Baseline | Ahead / Tied / Behind Baseline | Race p50 (ms) |
| --- | --- | --- | --- | --- | --- |
| `holosol.xyz/rpc` | 7/15 (46.7%) | **-1.33** | **+0.20** | 2 / 5 / 8 | 95.41 |
| `chi1.holosol.xyz` | 5/15 (33.3%) | -2.27 | -0.73 | 0 / 6 / 9 | **49.54** |
| `lt1.holosol.xyz` | 6/15 (40.0%) | -2.47 | -0.93 | 4 / 4 / 7 | 487.99 |
| `api.mainnet-beta.solana.com` | 10/15 (66.7%) | -1.53 | 0.00 | 0 / 15 / 0 | 40.41 |
| `solana-rpc.publicnode.com` | 2/15 (13.3%) | -5.00 | -3.47 | 0 / 2 / 13 | 54.32 |

### 2.2 Solana `getSlot` (`confirmed`, 15 rounds, baseline = `api.mainnet-beta.solana.com`)

| Endpoint | Leader Win/Tie | Mean Delta vs Leader | Mean Delta vs Baseline | Ahead / Tied / Behind Baseline | Race p50 (ms) |
| --- | --- | --- | --- | --- | --- |
| `holosol.xyz/rpc` | 7/15 (46.7%) | **-0.60** | **+0.20** | 1 / 7 / 7 | 97.04 |
| `chi1.holosol.xyz` | 5/15 (33.3%) | -1.60 | -0.80 | 0 / 5 / 10 | 54.33 |
| `lt1.holosol.xyz` | 8/15 (53.3%) | -1.20 | -0.40 | 1 / 7 / 7 | 591.38 |
| `api.mainnet-beta.solana.com` | 13/15 (86.7%) | -0.80 | 0.00 | 0 / 15 / 0 | 39.10 |
| `solana-rpc.publicnode.com` | 2/15 (13.3%) | -1.87 | -1.07 | 0 / 2 / 13 | 62.83 |

**Why the mean of `holosol.xyz/rpc` is positive in both tables.** The requests start together, but the answers do not come back together, and a later answer can carry a newer slot. Two rounds show it: `processed` round 8 (`+11`, answer after `2,583.68 ms` against `37.96 ms`) and `confirmed` round 11 (`+11`, `2,586.20 ms` against `36.45 ms`). Slots rose by about 4.7 per second during the test, so 2.5 seconds are about 12 slots. Without those two rounds both means against `api.mainnet-beta.solana.com` are `-0.57`; the medians over all rounds are `-1` (`processed`) and `0` (`confirmed`). The same two rounds are in the means against `publicnode`: `+3.67` and `+1.27` with them, `+2.93` and `+0.50` without.

### 2.3 EVM Synchronized Block Tip (`eth_blockNumber`, 10 rounds, baseline = PublicNode)

| Chain | Endpoint | Leader Win/Tie | Mean Delta vs Leader | Mean Delta vs PublicNode | Race p50 (ms) |
| --- | --- | --- | --- | --- | --- |
| Base | `holosol.xyz/evm/base` | 1/10 (10.0%) | -3.10 | -2.90 | 135.70 |
| Base | `chi1.holosol.xyz/evm/base` | 1/10 (10.0%) | -3.10 | -2.90 | 56.18 |
| Base | `base-rpc.publicnode.com` | 8/10 (80.0%) | -0.20 | 0.00 | 58.44 |
| Base | `mainnet.base.org` | 8/10 (80.0%) | -0.20 | 0.00 | 54.82 |
| Base | `base.drpc.org` | 10/10 (100.0%) | 0.00 | +0.20 | 62.94 |
| Ethereum | `holosol.xyz/evm/ethereum` | 9/10 (90.0%) | -0.10 | -0.10 | 207.53 |
| Ethereum | `lt1.holosol.xyz/evm/ethereum` | 9/10 (90.0%) | -0.10 | -0.10 | 173.40 |
| Ethereum | `ethereum-rpc.publicnode.com` | 10/10 (100.0%) | 0.00 | 0.00 | 64.39 |
| Ethereum | `eth.drpc.org` | 10/10 (100.0%) | 0.00 | 0.00 | 60.44 |

---

## 3. 10,000-Key `getMultipleAccounts` Chunking Benchmark

Input: `10,000` unique, strictly validated 32-byte real Solana mainnet pubkeys ([`benchmarks/fixtures/solana_10k_pubkeys.json`](./benchmarks/fixtures/solana_10k_pubkeys.json)) with `dataSlice: { offset: 0, length: 0 }` and `commitment: "confirmed"`.

### 3.1 Single JSON-RPC Request (`10,000` keys and `101`-key threshold probe)

| Endpoint | 10,000-Key Result | 10,000-Key Latency | Accounts Returned (Non-Null) | 101-Key Result | Exact Response / Headers |
| --- | --- | --- | --- | --- | --- |
| `holosol.xyz/rpc` | **PASS (`HTTP 200`)** | **1,586.7 ms** | **10,000 (6,964)** | **PASS (`221.8 ms`)** | `x-holosol-auto-chunks: 100`, `x-holosol-plane: cherry-chi1`, `x-holosol-credits-charged: 1001`, slot `481128114`, order spot-check `true` |
| `api.mainnet-beta.solana.com` | FAIL (`HTTP 413`) | 561.5 ms | 0 | FAIL (`-32602`) | 10k: `Request body too large`; 101: `Too many inputs provided; max 100` |
| `solana-rpc.publicnode.com` | FAIL (`HTTP 403`) | 3,460.5 ms | 0 | FAIL (`HTTP 403`) | `-32602`: `A maximum of 10 accounts is allowed` |
| `rpc.ankr.com/solana` | FAIL (`HTTP 403`) | 316.1 ms | 0 | FAIL (`HTTP 403`) | `-32052`: API key required |
| `solana.drpc.org` | FAIL (`HTTP 400`) | 426.1 ms | 0 | FAIL (`HTTP 400`) | `code 35`: chain unavailable on free plan |

### 3.2 Client-Side `100 x 100`-Key Chunked Sweep (Concurrency 6)

| Endpoint | Chunks OK | Wall Time (ms) | Chunk p50 (ms) | Accounts Returned (Non-Null) | HTTP Statuses / Notes |
| --- | --- | --- | --- | --- | --- |
| `holosol.xyz/rpc` (server auto-chunk, 1 req) | **100/100** | **1,586.7** | N/A (1 HTTP req) | **10,000 (6,964)** | **2.11x faster** than client-side `chi-1` chunking |
| `chi1.holosol.xyz` (client 100x100) | 100/100 | 3,349.4 | 172.30 | 10,000 (6,964) | `200: 100`, exact same non-null count (`6,964`) |
| `lt1.holosol.xyz` (client 100x100) | 100/100 | 33,588.7 | 1,041.90 | 10,000 (6,964) | `200: 100`, EU node from US vantage, exact same count (`6,964`) |
| `api.mainnet-beta.solana.com` (client 100x100) | 39/100 | 1,159.0 | 120.66 | 3,900 (1,403) | Aborted early on `HTTP 429` (`200: 39`, `429: 6`) |
| `solana-rpc.publicnode.com` (client 100x100) | 0/100 | 3,262.6 | N/A | 0 | Aborted on `HTTP 403` (10-account hard cap requires 1,000 requests) |

---

## 4. 500,000-Block `eth_getLogs` Benchmark

### 4.1 Base Mainnet (500,000 blocks: `69,502,088` to `70,002,087`, Uniswap V2 Factory `0x8909...8eC6`)

| Endpoint | Mode | Result | Wall Time (ms) | Logs Returned | Exact Response / Headers |
| --- | --- | --- | --- | --- | --- |
| `holosol.xyz/evm/base` | Single JSON-RPC call | **PASS (`HTTP 200`)** | **2,457.1** | **358** | `x-holosol-auto-chunks: 100`, `x-holosol-plane: cherry-chi1-evm`, `x-holosol-credits-charged: 300` |
| `chi1.holosol.xyz/evm/base` | Client `100 x 5,000` sweep | PASS (`100/100`) | 4,618.1 | 358 | `win_p50: 258.09 ms`, exact `358 == 358` log count match |
| `base-rpc.publicnode.com` | Single JSON-RPC call | FAIL (`-32701`) | 151.6 | 0 | `exceed maximum block range: 50000` (10x smaller cap) |
| `mainnet.base.org` | Single JSON-RPC call | FAIL (`HTTP 429`) | 126.6 | 0 | `-32011`: `request limit reached` |
| `base.drpc.org` | Single JSON-RPC call | FAIL (`HTTP 400`) | 141.1 | 0 | `code 35`: `ranges over 100 blocks are not supported on free plan` |
| `rpc.ankr.com/base` | Single JSON-RPC call | FAIL (`-32000`) | 185.3 | 0 | `Unauthorized`: API key required |

### 4.2 Ethereum Mainnet (500,000 blocks: `26,123,470` to `26,623,469`, Uniswap V3 Factory `PoolCreated`)

| Endpoint | Mode | Result | Wall Time (ms) | Logs Returned | Exact Response / Notes |
| --- | --- | --- | --- | --- | --- |
| `holosol.xyz/evm/ethereum` | Single JSON-RPC call | FAIL (`HTTP 502`) | 59,029.6 | 0 | Deep ~69-day L1 history fell through local E8 shard to upstream plan quota (`1rpc` limit) |
| `lt1.holosol.xyz/evm/ethereum` | Client `100 x 5,000` sweep | FAIL (`0/100`) | 13,247.0 | 0 | Hedged public upstream returned `-32602`: `Archive requests require a personal token` |
| `ethereum-rpc.publicnode.com` | Single JSON-RPC call | FAIL (`HTTP 403`) | 126.8 | 0 | `-32602`: `Archive requests require a personal token` |
| `eth.drpc.org` | Single JSON-RPC call | FAIL (`HTTP 400`) | 192.8 | 0 | `code 35`: `ranges over 100 blocks are not supported on free plan` |
| `rpc.ankr.com/eth` | Single JSON-RPC call | FAIL (`-32000`) | 213.6 | 0 | `Unauthorized`: API key required |

Note: Recent Ethereum L1 `eth_getLogs` windows within local/non-archive range (such as `5,000` blocks behind tip) succeed directly on `lt1.holosol.xyz/evm/ethereum` (`HTTP 200`, `11` Uniswap V3 `PoolCreated` logs). Full multi-month Ethereum L1 archive log indexing is tracked on the `holo-evm-archive` roadmap.

---

## 5. Reproduce These Benchmarks Yourself

No external Python packages or API signup required. Mint a Zero-SDK plain session URL on any of 14 chains via `POST https://holosol.xyz/x402/claim` (as little as `$0.01` = `200` credits; a full 10k `getMultipleAccounts` + 500k `eth_getLogs` run uses `1,301` credits = `$0.065` at cold-start ceiling), then run:

```bash
git clone https://github.com/staccDOTsol/holosol-iaas.git
cd holosol-iaas/benchmarks

python3 benchmark_holosol.py \
  --holosol-session-url "https://holosol.xyz/s/<your-session-token>" \
  --suites all
```

All session tokens, Bearer tokens, and raw IPv4 addresses are scrubbed in memory before any receipt JSON is written to disk. Live fleet telemetry and pricing are verifiable at [https://holosol.xyz/pulse](https://holosol.xyz/pulse) and [https://holosol.xyz/x402/pricing](https://holosol.xyz/x402/pricing).
