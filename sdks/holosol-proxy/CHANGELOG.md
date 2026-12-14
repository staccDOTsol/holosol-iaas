# Changelog

## 0.1.1 (2026-12-14)

- Switched default Solana upstream RPC to `https://rpc.holosol.xyz` (overridable via `SOLANA_RPC_URL`, `HOLOSOL_UPSTREAM`, `--upstream`, or `HOLOSOL_API_KEY`).
- Added lazy on-first-402 starter key bootstrap via `POST https://holosol.xyz/api/trial-key` (never triggered on install or import), routing subsequent trial calls straight to `https://holosol.xyz/s/hs_trial_*` with zero extra round trips.
- Added process-level sticky public-RPC fallback latch (`15m` TTL, bypassed/reset when explicit `HOLOSOL_API_KEY` or payment headers are passed) to `https://api.mainnet-beta.solana.com` on trial failure or 402 exhaustion so subsequent calls make zero outbound requests to `rpc.holosol.xyz` or `/api/trial-key`.
- Extended secret redaction to strip `hs_*` session tokens alongside `hk_*` and `wst_*`.
