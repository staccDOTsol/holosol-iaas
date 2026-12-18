# Holosol Reproducible Live RPC Benchmarks

Zero-dependency Python 3 harness comparing `holosol.xyz` (`holosol-chi-1` US-Chicago and `holosol-lt-1` LT-Siauliai bare metal) against public Solana and EVM RPC endpoints (`api.mainnet-beta.solana.com`, `publicnode`, `mainnet.base.org`, `ankr`, `drpc`).

## Suites Included

1. **Latency (`latency`)**: Warm keep-alive (`min`, `p50`, `mean`, `p95`, `p99`, `max`) and cold TLS latency on Solana `getSlot` (both 350ms-spaced uncached and 0ms warm burst) plus Ethereum and Base `eth_blockNumber`.
2. **Synchronized Tip Lead (`lead`)**: Barrier-synchronized simultaneous probes comparing Solana `getSlot` (`processed` and `confirmed`), Base `eth_blockNumber`, and Ethereum `eth_blockNumber` against round leaders and public baselines.
3. **10,000-Key `getMultipleAccounts` (`gma10k`)**: Single-call 10,000-key lookup over `fixtures/solana_10k_pubkeys.json` (10,000 unique mainnet pubkeys), 101-key threshold check, and client-side `100 x 100` chunked comparison.
4. **500,000-Block `eth_getLogs` (`getlogs500k`)**: Single-call 500,000-block log scan on Base (Uniswap V2 Factory `PairCreated`) and Ethereum (Uniswap V3 Factory `PoolCreated`), plus bare-metal `100 x 5,000`-block shard verification.

## Reproduce Yourself

No `pip install` or external packages required (Python 3.10+ standard library only).

```bash
# Option 1: Zero-SDK plain session URL minted via POST https://holosol.xyz/x402/claim
python3 benchmark_holosol.py \
  --holosol-session-url "https://holosol.xyz/s/<your-session-token>" \
  --suites all

# Option 2: Bearer token from a local file (read only in memory, auto-redacted from receipts)
python3 benchmark_holosol.py \
  --token-file ~/.config/holosol/fleet-token \
  --suites all

# Run a single suite
python3 benchmark_holosol.py --suites gma10k --holosol-session-url "https://holosol.xyz/s/<token>"
```

All tokens, `hs_...` session IDs, and raw IPv4 addresses are automatically scrubbed before any JSON receipt is written to disk.
