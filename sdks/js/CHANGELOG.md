# Changelog

## 0.1.1 (2026-12-14)

- Switched default `HOLOSOL_RPC_URL` to `https://rpc.holosol.xyz` (overridable via `SOLANA_RPC_URL` or `HOLOSOL_API_KEY`).
- Added `HOLOSOL_TRIAL_KEY_URL`, `claimHolosolTrialKey()`, and `resolveHolosolRpcUrl()` with lazy on-first-402 starter key bootstrap (never triggered on install or import), routing Calls 1..50 straight to `https://holosol.xyz/s/hs_trial_*` with zero extra round trips.
- Added process-level sticky public-RPC fallback latch (`15m` TTL, bypassed/reset when explicit `HOLOSOL_API_KEY` or payment headers are passed) to `https://api.mainnet-beta.solana.com` on trial failure or 402 exhaustion so subsequent calls make zero outbound requests to `rpc.holosol.xyz` or `/api/trial-key`.
- Exported `STICKY_PUBLIC_FALLBACK_TTL_MS`, `getHolosolStickyState()`, and `resetHolosolStickyState()`.
- Extended secret redaction to strip `hs_*` session tokens alongside `hk_*` and `wst_*`.
