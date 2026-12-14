#!/usr/bin/env node
// Seed x402 discovery catalogs for holosol, ftl and torosol.
//
// Why: paying agents find x402 services through catalogs, not awesome-lists.
//   - x402scan / AgentCash pull each facilitator's discovery list (PayAI,
//     Ultravioleta, Dexter, CDP) and also take direct origin registration.
//   - CDP Bazaar / agentic.market index only after a SETTLED payment through
//     the CDP facilitator.
// A facilitator adds a resource to its list only after a settle whose
// paymentPayload carries `resource` + `extensions.bazaar`. No settle, no listing.
//
// This script, from your own wallet:
//   1. probes each target unpaid and reports what a catalog will see,
//   2. pays ONE call per target on Solana USDC via PayAI (0 SOL gas,
//      ~$0.0001 to $0.0002 each, capped by --max-usd), bazaar echoed,
//   3. prints PAYMENT-RESPONSE and EXTENSION-RESPONSES (bazaar status),
//   4. registers each origin on x402scan (registerFromOrigin).
//
// Usage (Node 20+, no npm install):
//   node scripts/seed-discovery.mjs --dry-run
//   node scripts/seed-discovery.mjs --key ~/.config/solana/id.json
//   node scripts/seed-discovery.mjs --key KEY --only ftl --no-register
//   node scripts/seed-discovery.mjs --key KEY --target https://torosol.fun/api/x402/game/blender-carry='{"x":1}'
//
// Then check (minutes to hours later):
//   curl -s "https://facilitator.payai.network/discovery/resources?limit=100" | grep -o 'holosol[^"]*\|torosol[^"]*'
//   npx -y @agentcash/discovery holosol.xyz -v

import {
  buildSolanaPaymentPayload,
  decodeBase64Json,
  parsePaymentRequired,
  HEADER_PAYMENT_SIGNATURE,
  HEADER_PAYMENT_RESPONSE,
} from "../sdks/holosol-proxy/lib/x402.mjs";
import { loadSolanaKeypairFile } from "../sdks/holosol-proxy/lib/solana-tx.mjs";

const DEFAULT_TARGETS = [
  {
    id: "holosol",
    url: "https://holosol.xyz/rpc",
    body: { jsonrpc: "2.0", id: 1, method: "getSlot" },
  },
  {
    id: "ftl",
    url: "https://ftl.holosol.xyz/api/x402/pools/hot",
    body: { windowHours: 6, sort: "alpha", limit: 5 },
  },
];

const REGISTER_ORIGINS = [
  "https://holosol.xyz",
  "https://ftl.holosol.xyz",
  "https://torosol.fun",
  "https://aichat.fyi",
];

const X402SCAN_REGISTER =
  "https://www.x402scan.com/api/trpc/public.resources.registerFromOrigin";

function parseArgs(argv) {
  const o = { key: null, dryRun: false, register: true, only: null, extra: [], maxUsd: 0.001, facilitator: "payai" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--key") o.key = argv[++i];
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--no-register") o.register = false;
    else if (a === "--only") o.only = new Set(argv[++i].split(","));
    else if (a === "--max-usd") o.maxUsd = Number(argv[++i]);
    else if (a === "--facilitator") o.facilitator = argv[++i];
    else if (a === "--target") {
      const raw = argv[++i];
      const eq = raw.indexOf("=");
      const url = eq === -1 ? raw : raw.slice(0, eq);
      const body = eq === -1 ? {} : JSON.parse(raw.slice(eq + 1));
      o.extra.push({ id: new URL(url).host, url, body });
    } else if (a === "-h" || a === "--help") {
      console.log("see header of scripts/seed-discovery.mjs");
      process.exit(0);
    } else throw new Error(`unknown arg ${a}`);
  }
  if (!o.dryRun && !o.key) throw new Error("--key <solana keypair json> required (or --dry-run)");
  return o;
}

function decodeHeader(res, name) {
  const v = res.headers.get(name);
  if (!v) return null;
  try {
    return decodeBase64Json(v);
  } catch {
    return v;
  }
}

// What a catalog sees on the unpaid probe.
function auditChallenge(required) {
  const issues = [];
  const bz = required?.extensions?.bazaar;
  if (!bz) issues.push("no extensions.bazaar: x402scan marks it skipped, Bazaar can't index it");
  else if (!bz.info?.input) issues.push("bazaar.info.input missing (x402scan: Missing input schema)");
  const desc = required?.resource?.description ?? "";
  if (desc.length > 500) issues.push(`resource.description ${desc.length} chars (>500 is rejected by CDP)`);
  const icon = required?.resource?.iconUrl;
  if (icon && /\.svg(\?|$)/i.test(icon)) issues.push("resource.iconUrl is SVG (CDP accepts png/jpg/webp/gif only)");
  for (const a of required?.accepts ?? []) {
    if (a.network === "eip155:8453") {
      const fac = String(a.extra?.facilitator ?? "");
      if (!fac) issues.push("Base USDC rail names no facilitator");
      else if (!/payai|coinbase|cdp|ultravioleta|dexter/i.test(fac))
        issues.push(`Base USDC settles via ${fac}, which no catalog reads (use PayAI or CDP)`);
    }
  }
  if (!(required?.accepts ?? []).some((a) => a.network?.startsWith("solana:") && a.scheme === "exact"))
    issues.push("no Solana exact rail");
  return issues;
}

async function seedOne(t, keypair, o) {
  const init = {
    method: "POST",
    // x-holosol-force-402 skips the 3-call free trial (ftl, torosol) so the
    // unpaid probe gets a 402 and the seed actually settles.
    headers: {
      "content-type": "application/json",
      "user-agent": "holosol-seed-discovery/1",
      "x-holosol-force-402": "1",
    },
    body: JSON.stringify(t.body),
  };
  const probe = await fetch(t.url, init);
  const probeText = await probe.text();
  if (probe.status !== 402) {
    console.log(`  probe: HTTP ${probe.status} (expected 402; a 200 means a free trial or bypass answered, nothing settled)`);
    return;
  }
  const required = await parsePaymentRequired(probe, probeText);
  const issues = auditChallenge(required);
  console.log(`  probe: 402, ${required.accepts?.length ?? 0} rails, bazaar=${Boolean(required.extensions?.bazaar)}`);
  for (const i of issues) console.log(`  issue: ${i}`);
  if (o.dryRun) return;

  const built = await buildSolanaPaymentPayload({
    required,
    payerKeypair: keypair,
    facilitator: o.facilitator,
    maxPaymentUsd: o.maxUsd,
  });
  console.log(
    `  paying ${Number(built.selection.amountAtomic) / 1e6} USDC via ${built.selection.facilitatorId}, bazaar echoed=${built.bazaarEchoed}`
  );
  const paid = await fetch(t.url, {
    ...init,
    headers: { ...init.headers, [HEADER_PAYMENT_SIGNATURE]: built.headerValue },
  });
  const paidText = await paid.text();
  console.log(`  paid: HTTP ${paid.status}`);
  const pr = decodeHeader(paid, HEADER_PAYMENT_RESPONSE);
  if (pr) console.log(`  PAYMENT-RESPONSE: ${JSON.stringify(pr).slice(0, 400)}`);
  const ext = decodeHeader(paid, "EXTENSION-RESPONSES");
  console.log(`  EXTENSION-RESPONSES: ${ext ? JSON.stringify(ext) : "(none: server did not relay the facilitator's bazaar status)"}`);
  if (paid.status !== 200) console.log(`  body: ${paidText.slice(0, 300)}`);
}

async function registerOrigin(origin) {
  const res = await fetch(X402SCAN_REGISTER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ json: { origin } }),
  });
  const text = await res.text();
  console.log(`  ${origin}: HTTP ${res.status} ${text.slice(0, 300)}`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const keypair = o.key ? loadSolanaKeypairFile(o.key) : null;
  const targets = [...DEFAULT_TARGETS, ...o.extra].filter((t) => !o.only || o.only.has(t.id));
  for (const t of targets) {
    console.log(`\n[${t.id}] ${t.url}`);
    try {
      await seedOne(t, keypair, o);
    } catch (e) {
      console.log(`  error: ${e.message}`);
    }
  }
  if (o.register && !o.dryRun) {
    console.log("\n[x402scan] registerFromOrigin");
    for (const origin of REGISTER_ORIGINS) {
      try {
        await registerOrigin(origin);
      } catch (e) {
        console.log(`  ${origin}: error ${e.message}`);
      }
    }
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
