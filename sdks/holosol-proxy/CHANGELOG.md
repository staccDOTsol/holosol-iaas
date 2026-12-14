# Changelog

## 0.2.0 (2026-12-14)

- Switched default Solana upstream RPC to `https://rpc.holosol.xyz` (overridable via `SOLANA_RPC_URL`, `HOLOSOL_UPSTREAM`, `--upstream`, or `HOLOSOL_API_KEY`).
- Added lazy on-first-402 starter key bootstrap via `POST https://holosol.xyz/api/trial-key` (never triggered on install or import).
- Added automatic fallback to `https://api.mainnet-beta.solana.com` when unconfigured callers exhaust trial credits or when trial bootstrap is unavailable.
- Extended secret redaction to strip `hs_*` session tokens alongside `hk_*` and `wst_*`.
