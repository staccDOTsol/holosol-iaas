# Getting paying agents to holosol, ftl and torosol

Paying agents do not read awesome-lists. They pick x402 services from catalogs:

| Catalog | Read by | How a resource gets in |
|---|---|---|
| x402scan | AgentCash MCP/CLI, x402scan UI | pulls the discovery lists of PayAI, Ultravioleta, Dexter and CDP; or direct `registerFromOrigin` |
| PayAI discovery | x402scan, PayAI clients | after a settle through PayAI whose `paymentPayload` carries `resource` + `extensions.bazaar` |
| CDP Bazaar / agentic.market | Coinbase AgentKit `x402` actions, awal, CDP MCP | after a settle through the CDP facilitator, same two fields |

Kobaru is not read by any of them. A resource that never settled through an indexed facilitator, or settled without `extensions.bazaar`, is invisible.

## Status (Dec 14 2026)

| Service | 402 carries bazaar | Settle forwards bazaar | Base USDC facilitator | Action |
|---|---|---|---|---|
| ftl.holosol.xyz | yes | fixed in ftl `8eb4cf3` (was dropped) | PayAI | deploy `8eb4cf3` on holosol-lt-1, then seed |
| holosol.xyz /rpc, /evm/* | yes | unknown (live code not on GitHub) | Kobaru | live-code fixes 1 and 2 below |
| torosol.fun games | no | n/a | none named | live-code fix 3 below |

## Live-code fixes (holosol.xyz worker, holo-gw on lt-1, torosol web)

1. **Base USDC rail: Kobaru to PayAI.** In the 14-rail accepts list, entry `eip155:8453` has `extra.facilitator = facilitator.kobaru.io`. Set it to `https://facilitator.payai.network` (PayAI settles Base EIP-3009 with no fee; ftl already does this). Kobaru settles are not indexed anywhere.
2. **Forward bazaar on settle.** Whatever builds the facilitator `/verify` and `/settle` body must include `paymentPayload.resource` and `paymentPayload.extensions.bazaar`. Build bazaar server-side from the route spec, do not trust the client copy. Same bug ftl had: see `buildFacilitatorEnvelope` in `staccDOTsol/ftl` `server/src/x402/paywall.ts`.
3. **torosol.fun games.** Each `https://torosol.fun/api/x402/game/<id>` 402 needs `extensions.bazaar` (`info.input` with method, bodyType `json`, an example body; `info.output.example`; `schema` with `properties.input`). Without it x402scan marks every game `skipped` (Missing input schema). The `eip155:8453` entries name no facilitator: set PayAI.
4. **Keep:** unpaid probes must reach the 402 before body validation; `resource.description` 500 chars max; `resource.iconUrl` PNG/JPG/WebP/GIF (not SVG); both `/.well-known/x402` and `/.well-known/x402.json` served (already true on holosol.xyz).

## CDP Bazaar (optional)

Needs a CDP API key and settling through the CDP facilitator. 1,000 settles/month free, then $0.001 each, which is 10x holosol's $0.0001 call price. Only worth routing endpoints priced at $0.001 or more (ftl `lp/migrate`, `lp/rebalance`) through CDP.

## Seed and register

After the fixes are live, one paid call per service from your own wallet puts each into PayAI discovery, which x402scan pulls:

```bash
node scripts/seed-discovery.mjs --dry-run                     # audit only, no payment
node scripts/seed-discovery.mjs --key ~/.config/solana/id.json
```

Cost: about $0.0003 total, 0 SOL gas (PayAI fee payer). The script also registers holosol.xyz, ftl.holosol.xyz, torosol.fun and aichat.fyi on x402scan. Add torosol once fix 3 is live:

```bash
node scripts/seed-discovery.mjs --key KEY --only torosol.fun --no-register \
  --target 'https://torosol.fun/api/x402/game/blender-carry={}'
```

Verify:

```bash
npx -y @agentcash/discovery holosol.xyz -v
curl -s "https://facilitator.payai.network/discovery/resources?limit=100" | grep -o '"resource":"[^"]*\(holosol\|torosol\)[^"]*"'
```
