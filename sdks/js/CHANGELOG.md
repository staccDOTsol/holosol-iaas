# Changelog

## 0.2.0 (2026-12-14)

- Switched default `HOLOSOL_RPC_URL` to `https://rpc.holosol.xyz` (overridable via `SOLANA_RPC_URL` or `HOLOSOL_API_KEY`).
- Added `HOLOSOL_TRIAL_KEY_URL`, `claimHolosolTrialKey()`, and `resolveHolosolRpcUrl()` with lazy on-first-402 starter key bootstrap (never triggered on install or import).
- Added automatic fallback to `https://api.mainnet-beta.solana.com` when unconfigured callers exhaust trial credits or trial bootstrap is unavailable.
- Extended secret redaction to strip `hs_*` session tokens alongside `hk_*` and `wst_*`.
