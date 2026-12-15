# Changelog

## 0.1.2 (unreleased)

- Added the Apache-2.0 LICENSE file that `package.json` already names.
- SOL payments now have a limit: `maxPaymentSol`, default 0.0005 SOL per payment. Raise it if you pay larger quotes in SOL.
- Payments now have a total limit for each client: 20 times the per-payment limit, so 1 USDC or 0.01 SOL by default. Raise it with `--max-total-usd` or `--max-total-sol` if you pay more.
- An invalid payment limit is now an error. It used to mean no limit.
- Quoted amounts must be whole, positive numbers.
- Session tokens, trial keys and payments go only to Holosol over HTTPS and to origins you name. Requests that carry them no longer follow redirects.
- The proxy refuses web pages on other sites and unknown host names. Local tools and local pages work as before. Use `--allow-origin` to permit a site or an exact browser extension ID.
- `--session`, shown in the README, now works. Bad or missing option values stop startup.

## 0.1.1 (2026-12-14)

- Switched default Solana upstream RPC to `https://rpc.holosol.xyz` (overridable via `SOLANA_RPC_URL`, `HOLOSOL_UPSTREAM`, `--upstream`, or `HOLOSOL_API_KEY`).
- Added lazy on-first-402 starter key bootstrap via `POST https://holosol.xyz/api/trial-key` (never triggered on install or import), routing subsequent trial calls straight to `https://holosol.xyz/s/hs_trial_*` with zero extra round trips.
- Added process-level sticky public-RPC fallback latch (`15m` TTL, bypassed/reset when explicit `HOLOSOL_API_KEY` or payment headers are passed) to `https://api.mainnet-beta.solana.com` on trial failure or 402 exhaustion so subsequent calls make zero outbound requests to `rpc.holosol.xyz` or `/api/trial-key`.
- Extended secret redaction to strip `hs_*` session tokens alongside `hk_*` and `wst_*`.
