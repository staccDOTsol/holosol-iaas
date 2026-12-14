# Getting paying agents to holosol, ftl and torosol

Paying agents do not read awesome-lists. They pick x402 services from catalogs:

| Catalog | Read by | How a resource gets in |
|---|---|---|
| x402scan | AgentCash MCP/CLI, x402scan UI | pulls the discovery lists of PayAI, Ultravioleta, Dexter and CDP; or direct `registerFromOrigin` |
| PayAI discovery | x402scan, PayAI clients | after a settle through PayAI whose `paymentPayload` carries `resource` + `extensions.bazaar` |
| CDP Bazaar / agentic.market | Coinbase AgentKit `x402` actions, awal, CDP MCP | after a settle through the CDP facilitator, same two fields |

Kobaru is not read by any of them. A resource that never settled through an indexed facilitator, or settled without `extensions.bazaar`, is invisible.

## Status (Dec 14 2026, live-probed by your Mac agent)

- holosol.xyz and torosol.fun 402s already carry `extensions.bazaar` and name PayAI on Base; x402scan already has the origins.
- The gap is settle time: each server must send server-built `paymentPayload.resource` + `paymentPayload.extensions.bazaar` on `/verify` and `/settle` (ftl fixed in `8eb4cf3`; holo-gw, the holosol.xyz worker and torosol `_x402.ts` in progress), then one seeded settle per service via PayAI.
- PayAI discovery: holosol.xyz 1 entry, rpc.holosol.xyz, ftl, torosol, aichat 0. CDP Bazaar: 0.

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
