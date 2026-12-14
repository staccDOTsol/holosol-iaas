import { sha256HexSync, STRIPE_PREPAID_PACKS } from "./stripe-commerce";
import { TREASURY_EVM_DEFAULT, TREASURY_USDC_ATA } from "./x402";
import type { DynamicPricingSnapshot } from "./pricing";

export const HOLOSOL_MCP_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;

export const A2A_X402_V02_URI = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";
export const A2A_X402_V01_URI = "https://github.com/google-a2a/a2a-x402/v0.1";
export const HOLOSOL_PRICING_MCP_APP_URI = "ui://holosol/pricing-checkout";

export function negotiateMcpProtocolVersion(requested?: unknown): string {
  const reqStr = typeof requested === "string" ? requested.trim() : "";
  if (reqStr && (HOLOSOL_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(reqStr)) {
    return reqStr;
  }
  return "2025-11-25";
}

export function buildHolosolSkillMd(): string {
  return `---
name: holosol-superrpc
description: Zero-signup 14-chain Solana + EVM JSON-RPC, WSS, gRPC, and 10G snapshots paid via Stripe Checkout, MPP, ACP, USDC keys, or x402 v2.
---

# Holosol SuperRPC (https://holosol.xyz)

## Instant Ways to Pay & Connect (Zero Sign-Up)
1. **Card / Apple Pay / Link / USDC Prepaid Key (365d TTL)**:
   - \`https://holosol.xyz/pricing\` -> \`$1\` (20k cr), \`$9\` (180k cr), \`$29 Pro\` (580k cr), \`$99 Scale\` (1.98M cr).
   - Mints universal drop-in \`https://holosol.xyz/s/<token>\` (Solana) and \`https://holosol.xyz/s/<token>/evm/<chain>\` (13 EVMs).
2. **MPP Prepaid Packs (Base USDC & Tempo first, $0.01 micro to $99 scale)**:
   - \`POST https://holosol.xyz/api/mpp/pack {"pack":"micro"}\` -> \`HTTP 402\` \`WWW-Authenticate: Payment\` (fresh per-intent deposit address, Base/Tempo first, Solana \`>= $5\`, Stripe SPT \`>= $1\`) -> retry with \`Authorization: Payment <b64url>\` -> \`200\` + \`Payment-Receipt\` + \`/s/<token>\`.
3. **Free Opt-In Trial (5 reads / 10m)**:
   - \`curl -s -X POST https://holosol.xyz/rpc -H 'Content-Type: application/json' -H 'X-Holosol-Trial: 1' -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[]}'\`
4. **Pay Per-Call via x402 v2**:
   - Supports Solana USDC, Base USDC, X Layer USDt0 (\`eip155:196\`), and 11 additional EVM chains via PayAI / Kobaru / Ultravioleta.
4. **OpenRPC Introspection (FREE)**:
   - \`POST https://holosol.xyz/rpc {"jsonrpc":"2.0","id":1,"method":"rpc.discover","params":[]}\` or \`GET https://holosol.xyz/.well-known/openrpc.json\`.
5. **Streamable HTTP MCP & A2A**:
   - MCP: \`POST https://holosol.xyz/mcp\` (\`/.well-known/mcp/server-card.json\`)
   - A2A v1.0 + v0.3: \`POST https://holosol.xyz/a2a\` (\`/.well-known/agent-card.json\`)
`;
}

export function buildAgentSkillsIndex() {
  const skillMd = buildHolosolSkillMd();
  const digest = `sha256:${sha256HexSync(skillMd)}`;
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [
      {
        name: "holosol-superrpc",
        description:
          "Zero-signup 14-chain Solana + EVM SuperRPC with 100x uncapped limits, Stripe/USDC prepaid keys, ACP, and x402 v2.",
        type: "skill-md",
        url: "https://holosol.xyz/.well-known/agent-skills/holosol-superrpc/SKILL.md",
        digest,
      },
    ],
  };
}

export function buildApiCatalog() {
  return {
    linkset: [
      {
        anchor: "https://holosol.xyz/",
        item: [
          { href: "https://holosol.xyz/rpc", type: "application/json" },
          { href: "https://holosol.xyz/evm/base", type: "application/json" },
          { href: "https://holosol.xyz/mcp", type: "application/json" },
          { href: "https://holosol.xyz/a2a", type: "application/json" },
          { href: "https://holosol.xyz/api/mpp/pack", type: "application/json" },
          { href: "https://holosol.xyz/acp/checkout_sessions", type: "application/json" },
        ],
        "service-desc": [
          { href: "https://holosol.xyz/openapi.json", type: "application/openapi+json" },
          { href: "https://holosol.xyz/.well-known/openrpc.json", type: "application/json" },
          { href: "https://holosol.xyz/.well-known/mcp/server-card.json", type: "application/mcp-server-card+json" },
          { href: "https://holosol.xyz/.well-known/agent-card.json", type: "application/json" },
          { href: "https://holosol.xyz/.well-known/x402.json", type: "application/json" },
          { href: "https://holosol.xyz/.well-known/ucp", type: "application/json" },
        ],
        "service-doc": [
          { href: "https://holosol.xyz/llms.txt", type: "text/markdown" },
          { href: "https://holosol.xyz/llms-full.txt", type: "text/markdown" },
          { href: "https://holosol.xyz/pricing", type: "text/html" },
        ],
        status: [
          { href: "https://holosol.xyz/health", type: "application/json" },
          { href: "https://holosol.xyz/api/fleet-stats", type: "application/json" },
        ],
      },
    ],
  };
}

export function buildDidDocument() {
  return {
    "@context": ["https://www.w3.org/ns/did/v1", "https://w3id.org/security/multikey/v1"],
    id: "did:web:holosol.xyz",
    alsoKnownAs: ["https://holosol.xyz"],
    verificationMethod: [
      {
        id: "did:web:holosol.xyz#mcp-ed25519",
        type: "Ed25519VerificationKey2020",
        controller: "did:web:holosol.xyz",
        publicKeyBase64: "/+bmBvYF1Ll8AfcPd1uW4yZRdajzYYN0uZIv/3s5KMk=",
      },
    ],
    authentication: ["did:web:holosol.xyz#mcp-ed25519"],
    assertionMethod: ["did:web:holosol.xyz#mcp-ed25519"],
    service: [
      { id: "did:web:holosol.xyz#a2a", type: "AgentCard", serviceEndpoint: "https://holosol.xyz/.well-known/agent-card.json" },
      { id: "did:web:holosol.xyz#mcp", type: "MCPServer", serviceEndpoint: "https://holosol.xyz/mcp" },
      { id: "did:web:holosol.xyz#x402", type: "X402PaymentGateway", serviceEndpoint: "https://holosol.xyz/.well-known/x402.json" },
      { id: "did:web:holosol.xyz#ucp", type: "UCPCommerceProfile", serviceEndpoint: "https://holosol.xyz/.well-known/ucp" },
    ],
  };
}

export function buildErc8004Registration() {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Holosol SuperRPC",
    description:
      "Zero-signup 14-chain Solana + EVM JSON-RPC, WSS, gRPC, and 10G compact snapshot gateway with 100x uncapped limits over x402 v2, ACP, and UCP.",
    image: "https://holosol.xyz/hx402-logo.png",
    active: true,
    x402Support: true,
    services: [
      { name: "A2A", endpoint: "https://holosol.xyz/.well-known/agent-card.json", version: "1.0.1" },
      { name: "MCP", endpoint: "https://holosol.xyz/mcp", version: "2025-11-25" },
      { name: "DID", endpoint: "did:web:holosol.xyz", version: "1.0" },
      { name: "OpenRPC", endpoint: "https://holosol.xyz/.well-known/openrpc.json", version: "1.4.1" },
      { name: "UCP", endpoint: "https://holosol.xyz/.well-known/ucp", version: "2026-08-25" },
    ],
    supportedTrust: ["reputation"],
    registrations: [],
  };
}

export function buildMcpServerCard(tools: Array<{ name: string; title: string; description: string; inputSchema: unknown }>) {
  return {
    $schema: "https://modelcontextprotocol.io/schemas/server-card/2025-11-25.json",
    serverInfo: {
      name: "holosol-x402",
      title: "Holosol 14-Chain SuperRPC & x402 Gateway",
      version: "2.1.0",
      websiteUrl: "https://holosol.xyz",
    },
    description:
      "Zero-signup 14-chain Solana + EVM JSON-RPC, WSS, Yellowstone gRPC, 10G snapshots, Stripe/USDC prepaid API keys, and cross-game EV arena.",
    protocolVersions: [...HOLOSOL_MCP_PROTOCOL_VERSIONS],
    transport: {
      type: "streamable-http",
      endpoint: "https://holosol.xyz/mcp",
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
    },
    authentication: {
      schemes: ["x402-v2", "mpp-payment", "holosol-session"],
      freeTrial: "5 free read calls per 10m via X-Holosol-Trial: 1",
      pricingUrl: "https://holosol.xyz/pricing",
      mppPackEndpoint: "https://holosol.xyz/api/mpp/pack",
      mppRails: ["base", "tempo", "solana (>= $5)", "stripe (>= $1)"],
    },
    tools,
    resources: [
      {
        uri: HOLOSOL_PRICING_MCP_APP_URI,
        name: "Holosol Prepaid API Key Checkout",
        title: "Buy Holosol API Key (Stripe + USDC)",
        mimeType: "text/html;profile=mcp-app",
      },
    ],
  };
}

export function buildAiCatalog() {
  return {
    version: "1.0",
    issuer: "https://holosol.xyz",
    servers: [
      {
        id: "xyz.holosol/superrpc",
        name: "Holosol 14-Chain SuperRPC",
        serverCardUrl: "https://holosol.xyz/mcp/server-card",
        endpoint: "https://holosol.xyz/mcp",
        protocol: "mcp",
      },
      {
        id: "xyz.holosol/combos",
        name: "Holosol Live Combos Engine",
        serverCardUrl: "https://holosol.xyz/combos/mcp/server-card",
        endpoint: "https://holosol.xyz/combos/mcp",
        protocol: "mcp",
      },
    ],
  };
}

export function buildOpenRpcDocument(chainSlug?: string) {
  const isEvm = Boolean(chainSlug && chainSlug !== "solana");
  const slug = isEvm ? String(chainSlug) : "solana";
  const serverUrl = isEvm ? `https://holosol.xyz/evm/${slug}` : "https://holosol.xyz/rpc";
  const solMethods = [
    { name: "rpc.discover", summary: "Free OpenRPC v1.4.1 schema discovery (0 credits)", params: [], result: { name: "schema", schema: { type: "object" } } },
    { name: "getHealth", summary: "Free node health probe (0 credits)", params: [], result: { name: "status", schema: { type: "string" } } },
    { name: "getVersion", summary: "Free Agave version probe (0 credits)", params: [], result: { name: "version", schema: { type: "object" } } },
    { name: "getSlot", summary: "Current Solana slot (2 credits)", params: [], result: { name: "slot", schema: { type: "integer" } } },
    { name: "getBalance", summary: "Account lamport balance (2 credits)", params: [{ name: "pubkey", required: true, schema: { type: "string" } }], result: { name: "balance", schema: { type: "object" } } },
    { name: "getAccountInfo", summary: "Account state and data (2 credits)", params: [{ name: "pubkey", required: true, schema: { type: "string" } }], result: { name: "account", schema: { type: "object" } } },
    { name: "getMultipleAccounts", summary: "Uncapped auto-chunked up to 10,000 keys (1 + ceil(N/10) credits)", params: [{ name: "pubkeys", required: true, schema: { type: "array", items: { type: "string" }, maxItems: 10000 } }], result: { name: "accounts", schema: { type: "object" } } },
    { name: "getSignatureStatuses", summary: "Uncapped auto-chunked up to 10,000 signatures (1 + ceil(N/32) credits)", params: [{ name: "signatures", required: true, schema: { type: "array", items: { type: "string" }, maxItems: 10000 } }], result: { name: "statuses", schema: { type: "object" } } },
    { name: "getSignaturesForAddress", summary: "Auto-paginated up to 10,000 signatures (3 * ceil(limit/1000) credits)", params: [{ name: "address", required: true, schema: { type: "string" } }], result: { name: "signatures", schema: { type: "array" } } },
    { name: "getBlocks", summary: "Auto-split up to 5,000,000 slot span (5 * ceil(span/500000) credits)", params: [{ name: "startSlot", required: true, schema: { type: "integer" } }, { name: "endSlot", required: false, schema: { type: "integer" } }], result: { name: "slots", schema: { type: "array" } } },
    { name: "sendTransaction", summary: "Submit signed Solana transaction (12 credits)", params: [{ name: "transaction", required: true, schema: { type: "string" } }], result: { name: "signature", schema: { type: "string" } } },
  ];
  const evmMethods = [
    { name: "rpc.discover", summary: "Free OpenRPC v1.4.1 schema discovery (0 credits)", params: [], result: { name: "schema", schema: { type: "object" } } },
    { name: "eth_chainId", summary: "Free EVM chain ID hex probe (0 credits)", params: [], result: { name: "chainId", schema: { type: "string" } } },
    { name: "eth_blockNumber", summary: "Latest block height (2 credits)", params: [], result: { name: "blockNumber", schema: { type: "string" } } },
    { name: "eth_getBalance", summary: "Native gas balance (2 credits)", params: [{ name: "address", required: true, schema: { type: "string" } }, { name: "blockTag", required: false, schema: { type: "string" } }], result: { name: "weiHex", schema: { type: "string" } } },
    { name: "eth_call", summary: "Read-only contract call (2 credits)", params: [{ name: "callObject", required: true, schema: { type: "object" } }], result: { name: "returnData", schema: { type: "string" } } },
    { name: "eth_getLogs", summary: "Uncapped auto-split up to 500,000 block span (3 * ceil(span/5000) credits)", params: [{ name: "filter", required: true, schema: { type: "object" } }], result: { name: "logs", schema: { type: "array" } } },
    { name: "eth_sendRawTransaction", summary: "Broadcast signed EVM transaction (12 credits)", params: [{ name: "signedTxHex", required: true, schema: { type: "string" } }], result: { name: "txHash", schema: { type: "string" } } },
  ];
  return {
    openrpc: "1.4.1",
    info: {
      title: isEvm ? `Holosol EVM SuperRPC (${slug})` : "Holosol 14-Chain SuperRPC (Solana + 13 EVM)",
      version: "2.1.0",
      description:
        "Zero-signup JSON-RPC with 100x uncapped auto-chunked limits over x402 v2, Stripe/USDC prepaid keys (/s/<token>), and 5 free reads/10m via X-Holosol-Trial: 1.",
    },
    servers: [
      { name: slug, url: serverUrl },
      { name: "solana", url: "https://holosol.xyz/rpc" },
      { name: "base", url: "https://holosol.xyz/evm/base" },
      { name: "xlayer", url: "https://holosol.xyz/evm/xlayer" },
    ],
    methods: isEvm ? evmMethods : [...solMethods, ...evmMethods.slice(1)],
  };
}

export const HOSTED_CHAT = {
  endpoint: "https://aichat.fyi/v1/chat/completions",
  model: "staccs/Qwen3.5-9B-Ablit-Qwencoin-GGUF",
  creditsPerCall: 2,
} as const;

export function buildSharedBalanceMarkdown(): string {
  return `## One prepaid key for 14-chain RPC and hosted Qwen

**$1 by card buys 20,000 credits for 10,000 standard calls total.** Your \`hs_\` key shares one balance across Holosol RPC and aichat.fyi. Each standard RPC read or hosted Qwen chat call uses 2 credits. Heavier RPC methods cost more. Third-party provider credits are excluded.

Get a key at https://holosol.xyz/pricing and set \`HOLOSOL_KEY\` privately. This example spends 2 credits.

\`\`\`bash
curl -fsS ${HOSTED_CHAT.endpoint} \\
  -H "X-Holosol-Session: $HOLOSOL_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${HOSTED_CHAT.model}","messages":[{"role":"user","content":"What is a Solana slot?"}],"max_tokens":128}'
\`\`\``;
}

export function buildPricingMarkdown(pricing: DynamicPricingSnapshot, treasurySol: string, treasuryEvm?: string): string {
  const payToEvm = treasuryEvm || TREASURY_EVM_DEFAULT;
  const rows = STRIPE_PREPAID_PACKS.map(
    (p) => `- **${p.label}** (\`packId: "${p.id}"\`, Stripe \`${p.stripePriceId}\`): \`$${p.usd}\` = \`${p.credits.toLocaleString()}\` credits (\`${p.standardReads.toLocaleString()}\` standard reads, 365d sliding TTL)`
  ).join("\n");
  return `# Holosol Prepaid API Keys & Pay-Per-Call Pricing (https://holosol.xyz/pricing)

> Universal 14-chain plain RPC URL (\`https://holosol.xyz/s/<token>\` + \`/s/<token>/evm/<chain>\`), 365d sliding TTL, zero sign-up.

${buildSharedBalanceMarkdown()}

## Prepaid card packs (Card / Apple Pay / Link)
${rows}

## Endpoints
- **Stripe Card / Apple Pay / Link Checkout**: \`POST https://holosol.xyz/api/stripe/checkout {"packId":"try"}\` -> \`GET https://holosol.xyz/api/stripe/claim?session_id={CHECKOUT_SESSION_ID}\`
- **MPP Prepaid Packs (Base USDC & Tempo first, $0.01 micro to $99 scale; Solana >= $5; Stripe SPT >= $1)**: \`POST https://holosol.xyz/api/mpp/pack {"pack":"micro"}\` (\`WWW-Authenticate: Payment\` -> \`Payment-Receipt\` + \`/s/<token>\`)
- **ACP 2026-04-17 Checkout**: \`POST https://holosol.xyz/acp/checkout_sessions\` -> \`POST /acp/checkout_sessions/{id}/complete\`
- **UCP Discovery**: \`GET https://holosol.xyz/.well-known/ucp\`
- **Zero-SDK Crypto Claim**: send USDC/SOL/ETH to Solana \`${treasurySol}\` (USDC ATA \`${TREASURY_USDC_ATA}\`) or EVM \`${payToEvm}\` -> \`POST https://holosol.xyz/x402/claim\`
- **Pay-Per-Call Live Rate**: \`$${pricing.liveUsdPerCredit.toFixed(6)}/credit\` (\`$${pricing.effectiveCostPer1k.toFixed(3)}/1k\` standard reads)
`;
}

export function buildPricingMcpAppHtml(): string {
  const starter = STRIPE_PREPAID_PACKS.find((p) => p.id === "try")!;
  const packBtns = STRIPE_PREPAID_PACKS.map(
    (p) =>
      `<button type="button" class="pk" aria-pressed="${p.id === starter.id}" data-id="${p.id}" data-usd="${p.usd}" data-cr="${p.credits}">${p.label} · ${p.standardReads.toLocaleString("en-US")} calls</button>`
  ).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Holosol API Key Checkout</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#070b14;color:#edf2f7;font-family:system-ui,-apple-system,sans-serif;padding:14px}
.card{max-width:460px;margin:0 auto;background:#0d1424;border:1px solid #1e3152;border-radius:14px;padding:16px;display:grid;gap:12px}
.hdr{display:flex;justify-content:space-between;align-items:center;font:800 11px ui-monospace,monospace;color:#22f59a}
.amt{font:900 32px/1 system-ui,sans-serif;color:#f8fafc}
.sub{font:700 12px ui-monospace,monospace;color:#94a3b8}
.pks{display:grid;grid-template-columns:repeat(2,1fr);gap:7px}
.pk{appearance:none;cursor:pointer;padding:9px;border-radius:10px;border:1px solid #24395e;background:#111c33;color:#cbd5e1;font:800 12px ui-monospace,monospace}
.pk[aria-pressed=true]{border-color:#22f59a;background:#0b231b;color:#22f59a}
button:disabled{opacity:.65;cursor:progress}
.ctas{display:grid;gap:8px}
.btn{appearance:none;border:none;cursor:pointer;padding:12px;border-radius:10px;font:900 13px system-ui,sans-serif;text-align:center;text-decoration:none}
.btn-card{background:linear-gradient(90deg,#22f59a,#38bdf8);color:#041014}
.btn-usdc{text-align:center;color:#cbd5e1;font:600 12px system-ui,sans-serif}
.note{font:600 11px ui-monospace,monospace;color:#94a3b8;line-height:1.4}
.out{font:700 11px ui-monospace,monospace;color:#38bdf8;word-break:break-all}
.out:empty{display:none}
</style></head><body>
<div class="card">
  <div class="hdr"><span>14-CHAIN RPC + HOSTED QWEN</span><span>ONE KEY</span></div>
  <div aria-live="polite"><div class="amt" id="amt">${starter.standardReads.toLocaleString("en-US")} calls</div><div class="sub" id="cr">${starter.credits.toLocaleString("en-US")} shared credits · $${starter.usd} once</div></div>
  <div class="pks" id="pks">${packBtns}</div>
  <div class="note">2 credits per standard RPC read or hosted Qwen call on aichat.fyi. Heavier RPC methods cost more. No third-party provider credits. Key expires after 365 days of inactivity.</div>
  <div class="ctas">
    <button type="button" class="btn btn-card" id="cardBtn">Continue to Stripe · $${starter.usd}</button>
    <a class="btn-usdc" id="usdcLink" href="https://holosol.xyz/pricing" target="_blank" rel="noopener">View USDC options on Holosol</a>
  </div>
  <div class="out" role="status" id="out"></div>
</div>
<script>
(function(){
  var sel = { id: "${starter.id}", usd: ${starter.usd}, cr: ${starter.credits} };
  var pks = document.querySelectorAll(".pk");
  var cardBtn = document.getElementById("cardBtn");
  var out = document.getElementById("out");
  function sync(){
    document.getElementById("amt").textContent = (sel.cr / 2).toLocaleString("en-US") + " calls";
    document.getElementById("cr").textContent = sel.cr.toLocaleString("en-US") + " shared credits · $" + sel.usd + " once";
    cardBtn.textContent = "Continue to Stripe · $" + sel.usd;
  }
  for (var i = 0; i < pks.length; i++){
    pks[i].addEventListener("click", function(){
      for (var j = 0; j < pks.length; j++) pks[j].setAttribute("aria-pressed", String(pks[j] === this));
      out.textContent = "";
      sel = { id: this.getAttribute("data-id"), usd: Number(this.getAttribute("data-usd")), cr: Number(this.getAttribute("data-cr")) };
      sync();
    });
  }
  cardBtn.addEventListener("click", async function(){
    if (cardBtn.disabled) return;
    cardBtn.disabled = true;
    for (var i = 0; i < pks.length; i++) pks[i].disabled = true;
    cardBtn.textContent = "Opening Stripe…";
    out.textContent = "";
    try {
      var r = await fetch("https://holosol.xyz/api/stripe/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ packId: sel.id })
      });
      var j = await r.json();
      if (!r.ok || !j.url || j.packId !== sel.id || j.usd !== sel.usd || new URL(j.url).origin !== "https://checkout.stripe.com") throw new Error("Checkout unavailable");
      var link = document.createElement("a");
      link.href = j.url;
      link.target = "_blank";
      link.rel = "noopener";
      link.style.color = "#22f59a";
      link.textContent = "If blocked, open Stripe Checkout · $" + sel.usd;
      out.appendChild(link);
      window.open(j.url, "_blank", "noopener");
    } catch (e) {
      out.textContent = "Couldn’t open Stripe. Retry or use the Holosol pricing page.";
    } finally {
      cardBtn.disabled = false;
      for (var i = 0; i < pks.length; i++) pks[i].disabled = false;
      sync();
    }
  });
})();
</script></body></html>`;
}

export function buildIdeInstallLinks(name: string, mcpUrl: string): { cursorUrl: string; vscodeUrl: string } {
  const cfg = JSON.stringify({ url: mcpUrl });
  const b64 = btoa(cfg);
  const vsCfg = encodeURIComponent(JSON.stringify({ name, type: "http", url: mcpUrl }));
  return {
    cursorUrl: `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(name)}&config=${encodeURIComponent(b64)}`,
    vscodeUrl: `vscode:mcp/install?${vsCfg}`,
  };
}
