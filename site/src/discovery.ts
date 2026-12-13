import { DynamicPricingSnapshot, METHOD_CREDIT_WEIGHTS } from "./pricing";
import {
  EdgeRuntime,
  GatewayEnv,
  JsonRpcRequest,
  UNCAPPED_METHODS_DISCOVERY,
  extractWorkUnits,
  getMethodFeesSnapshot,
  quoteRpcPayload,
} from "./x402";

export const DISCOVERY_LINK_HEADER = '<https://holosol.xyz/.well-known/x402.json>; rel="payment"';
export const DISCOVERY_URL = "https://holosol.xyz/.well-known/x402.json";

export function withDiscoveryHeaders(resp: Response): Response {
  const headers = new Headers(resp.headers);
  headers.set("Link", DISCOVERY_LINK_HEADER);
  headers.set("X-Holosol-Discovery", DISCOVERY_URL);
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

export function buildAgentCard(env: GatewayEnv, pricing: DynamicPricingSnapshot) {
  return {
    name: "Holosol x402 RPC Agent",
    description:
      "Zero-signup Solana + 5-chain EVM JSON-RPC edge gateway with real-time dynamic break-even pricing, per-method congestion scaling, caller volume tiers, and uncapped auto-chunked RPC methods over x402 v2.",
    url: "https://holosol.xyz",
    version: "2.0.0",
    provider: {
      organization: "Holosol",
      url: "https://holosol.xyz",
    },
    documentationUrl: "https://holosol.xyz/llms.txt",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
    },
    authentication: {
      schemes: ["x402-v2", "Bearer"],
      x402Manifest: DISCOVERY_URL,
      acceptedAssets: ["USDC (Solana)", "SOL (Solana)", `NOFLOWERS (${env.NOFLOWERS_CA} on Elysium 99901)`],
    },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      {
        id: "solana-x402-rpc",
        name: "Uncapped Solana JSON-RPC over x402 v2",
        description:
          "Pay-per-credit Solana JSON-RPC including uncapped getMultipleAccounts (10k keys), getSignatureStatuses (10k sigs), getSignaturesForAddress (limit 10k), getBlocks (5M slot span), and batches (500 calls).",
        tags: ["solana", "rpc", "x402", "uncapped", "dynamic-pricing"],
        examples: [
          'POST https://holosol.xyz/rpc {"jsonrpc":"2.0","id":1,"method":"getMultipleAccounts","params":[["...500 keys..."]]}',
        ],
      },
      {
        id: "evm-x402-rpc",
        name: "Multi-Chain EVM JSON-RPC with Uncapped eth_getLogs",
        description:
          "Base, Ethereum, Arbitrum, HyperEVM, and Elysium JSON-RPC with automatic 5,000-block eth_getLogs range splitting up to 500,000 blocks.",
        tags: ["evm", "eth_getLogs", "x402", "base", "ethereum"],
        examples: [
          'POST https://holosol.xyz/evm/base {"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x1000000","toBlock":"0x10061a8"}]}',
        ],
      },
    ],
    livePricing: {
      liveUsdPerCredit: pricing.liveUsdPerCredit,
      effectiveCostPer1k: pricing.effectiveCostPer1k,
      liveBurnUsdPerHr: pricing.liveBurnUsdPerHr,
      uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
    },
  };
}

export function buildMcpManifest() {
  return {
    mcpVersion: "2025-03-26",
    name: "holosol-x402",
    description:
      "Holosol x402 v2 real-time break-even pricing, fleet telemetry, and uncapped Solana/EVM RPC quote MCP server.",
    endpoint: "https://holosol.xyz/mcp",
    transport: "streamable-http",
    x402Discovery: DISCOVERY_URL,
    tools: [
      {
        name: "holosol_pricing",
        description: "Fetch live real-time dynamic break-even usdPerCredit, 3-tier promotion progress, and per-method dynamic fees.",
      },
      {
        name: "holosol_fleet_stats",
        description: "Fetch live Holosol fleet telemetry (active backend, Helius edge slot/RTT, standby bare metal, burn vs revenue).",
      },
      {
        name: "holosol_rpc_quote",
        description: "Compute an exact real-time x402 v2 USD/USDC/SOL fee quote for any Solana or EVM JSON-RPC method including uncapped batch/range sizes.",
      },
    ],
  };
}

export function buildLlmsTxt(pricing: DynamicPricingSnapshot): string {
  return `# Holosol x402 v2 (https://holosol.xyz)

> Zero-signup Solana + 5-chain EVM JSON-RPC edge gateway with real-time dynamic break-even pricing, per-method usage scaling, caller volume tiers, and uncapped auto-chunked RPC methods over x402 v2.

## Discovery Endpoints
- x402 Payment Manifest: https://holosol.xyz/.well-known/x402.json
- Live Dynamic Pricing: https://holosol.xyz/x402/pricing
- Live Fleet Telemetry: https://holosol.xyz/api/fleet-stats
- A2A Agent Card: https://holosol.xyz/.well-known/agent.json
- MCP Manifest & Server: https://holosol.xyz/.well-known/mcp.json (POST https://holosol.xyz/mcp)
- OpenAPI 3.1 Spec: https://holosol.xyz/openapi.json

## RPC & Streaming Endpoints
- Solana Mainnet JSON-RPC (POST): https://holosol.xyz/rpc (and POST https://holosol.xyz/, https://rpc.holosol.xyz/)
- Solana Live WebSockets (WSS): wss://rpc.holosol.xyz/ws (bare-IP port :8900)
- Live Yellowstone / LaserStream gRPC (HTTP/2): https://grpc.holosol.xyz:443 (bare-IP port :10000, geyser.Geyser/*)
- 10 Gbps Compact Snapshots (x402): https://lt1.holosol.xyz/snapshots/latest.json (pay-per-snapshot over x402 v2)
- EVM JSON-RPC (POST): https://holosol.xyz/evm/{base|ethereum|arbitrum|hyperevm|elysium}
- Free Probes (0 cr, HTTP 200): getHealth, getVersion, eth_chainId

## Real-Time Dynamic Pricing
- Live rate: $${pricing.liveUsdPerCredit.toFixed(6)}/credit ($${pricing.effectiveCostPer1k.toFixed(3)} per 1,000 standard reads; ${pricing.vsHeliusLowUtilMultiplier.toFixed(1)}x cheaper than Helius $8.54/1k)
- Credit formula: clamp(floor $0.000005, (burnUsdPerHr * 1.35) / max(ewmaCreditsPerHr, 1800), ceiling $0.000050)
- Per-call fee formula: max(effectiveCredits * floor, effectiveCredits * liveUsdPerCredit * methodUsageMult[0.85..3.0] * callerTierMult[0.55..1.35])
- Payment rails: Solana USDC (batch-settlement 175B Ed25519 voucher & exact), Solana SOL (voucher & exact), Elysium 99901 NOFLOWERS ERC-20 (exact)

## Uncapped Auto-Chunked Methods (No Artificial Paid RPS Wall)
- getMultipleAccounts: up to 10,000 keys (auto-chunked <=100, exact order merge), 1 + ceil(N/10) cr
- getSignatureStatuses: up to 10,000 sigs (auto-chunked <=256, exact order merge), 1 + ceil(N/32) cr
- getSignaturesForAddress: up to limit=10,000 (auto-paginated via before cursor), 3 * ceil(limit/1000) cr
- getBlocks: up to 5,000,000 slot span (auto-split <=500k windows), 5 * ceil(span/500000) cr
- eth_getLogs: up to 500,000 block span (auto-split <=5k chunks on /evm/{chain}), 3 * ceil(span/5000) cr
- JSON-RPC batch arrays: up to 500 calls, summing exact uncapped credits
`;
}

export function buildOpenApiSpec() {
  return {
    openapi: "3.1.0",
    info: {
      title: "Holosol x402 v2 Real-Time Break-Even RPC API",
      version: "2.0.0",
      description:
        "Zero-signup Solana + 5-chain EVM JSON-RPC gateway with real-time break-even pricing, per-method congestion scaling, caller volume tiers, and uncapped auto-chunked RPC methods.",
    },
    servers: [
      { url: "https://holosol.xyz", description: "Cloudflare Edge x402 v2 Gateway" },
      { url: "https://rpc.holosol.xyz", description: "Cherry SE-Stockholm x402 v2 RPC & WSS (:8899 / :8900 / :8545)" },
      { url: "https://grpc.holosol.xyz:443", description: "Live Yellowstone / LaserStream HTTP/2 gRPC (:443 / :10000)" },
    ],
    paths: {
      "/rpc": {
        post: {
          summary: "Solana Mainnet JSON-RPC 2.0 (x402 v2)",
          description:
            "Free for getHealth and getVersion. All other methods return HTTP 402 PAYMENT-REQUIRED with live dynamic pricing + agentGuide, or execute on valid PAYMENT-SIGNATURE / Bearer session token.",
          responses: {
            "200": { description: "JSON-RPC 2.0 result with PAYMENT-RESPONSE header" },
            "402": { description: "x402 v2 Payment Required with base64 PAYMENT-REQUIRED header" },
          },
        },
      },
      "/evm/{chain}": {
        post: {
          summary: "EVM JSON-RPC 2.0 with uncapped auto-split eth_getLogs (x402 v2)",
          parameters: [
            {
              name: "chain",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["base", "ethereum", "arbitrum", "hyperevm", "elysium"] },
            },
          ],
          responses: {
            "200": { description: "JSON-RPC 2.0 result (eth_chainId is free)" },
            "402": { description: "x402 v2 Payment Required" },
          },
        },
      },
      "/.well-known/x402.json": {
        get: { summary: "x402 v2 payment discovery manifest & live pricing", responses: { "200": { description: "JSON manifest" } } },
      },
      "/x402/pricing": {
        get: { summary: "Live dynamic break-even pricing & per-method fee table", responses: { "200": { description: "Pricing JSON" } } },
      },
      "/api/fleet-stats": {
        get: { summary: "Live fleet telemetry, burn vs revenue, and 3-tier promotion progress", responses: { "200": { description: "Fleet stats JSON" } } },
      },
      "/mcp": {
        post: { summary: "Model Context Protocol (MCP) JSON-RPC 2.0 server", responses: { "200": { description: "MCP JSON-RPC result" } } },
      },
      "/health": {
        get: { summary: "Gateway health & live Solana slot probe", responses: { "200": { description: "Health JSON" } } },
      },
    },
  };
}

export function buildRobotsTxt(): string {
  return [
    "User-agent: *",
    "Allow: /",
    "# Holosol x402 v2 Agent & Payment Discovery",
    "# x402: https://holosol.xyz/.well-known/x402.json",
    "# llms: https://holosol.xyz/llms.txt",
    "# a2a:  https://holosol.xyz/.well-known/agent.json",
    "# mcp:  https://holosol.xyz/.well-known/mcp.json",
    "Sitemap: https://holosol.xyz/openapi.json",
    "",
  ].join("\n");
}

export async function handleMcpPost(
  request: Request,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  getFleetStats: () => Promise<Record<string, unknown>>
): Promise<Response> {
  let body: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    body = (await request.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400, headers: { "access-control-allow-origin": "*" } }
    );
  }

  const id = body.id ?? null;
  const method = String(body.method ?? "");
  const cors = { "access-control-allow-origin": "*", "cache-control": "no-store" };

  if (method === "initialize") {
    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "holosol-x402", version: "2.0.0" },
        },
      },
      { headers: cors }
    );
  }

  if (method === "notifications/initialized" || method === "ping") {
    return Response.json({ jsonrpc: "2.0", id, result: {} }, { headers: cors });
  }

  if (method === "tools/list") {
    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "holosol_pricing",
              description: "Get live real-time dynamic break-even pricing, per-method multipliers, and uncapped method specs.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
            {
              name: "holosol_fleet_stats",
              description: "Get live Holosol fleet telemetry, burn vs revenue, and 3-tier bare-metal promotion progress.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
            {
              name: "holosol_rpc_quote",
              description: "Compute an exact live dynamic x402 v2 quote for a Solana or EVM JSON-RPC method and params.",
              inputSchema: {
                type: "object",
                required: ["method"],
                properties: {
                  method: { type: "string", description: "JSON-RPC method name (e.g. getMultipleAccounts, eth_getLogs)" },
                  params: { type: "array", description: "Optional JSON-RPC params array" },
                },
              },
            },
          ],
        },
      },
      { headers: cors }
    );
  }

  if (method === "tools/call") {
    const name = String(body.params?.name ?? "");
    const args = (body.params?.arguments ?? {}) as Record<string, unknown>;

    if (name === "holosol_pricing") {
      const payload = {
        pricing,
        methodWeights: METHOD_CREDIT_WEIGHTS,
        methodFees: getMethodFeesSnapshot(runtime, pricing),
        uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
      };
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload },
        },
        { headers: cors }
      );
    }

    if (name === "holosol_fleet_stats") {
      const stats = await getFleetStats();
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(stats, null, 2) }], structuredContent: stats },
        },
        { headers: cors }
      );
    }

    if (name === "holosol_rpc_quote") {
      const rpcMethod = String(args.method ?? "getSlot");
      const rpcParams = Array.isArray(args.params) ? args.params : [];
      const rpcReq: JsonRpcRequest = { jsonrpc: "2.0", id: 1, method: rpcMethod, params: rpcParams };
      const check = extractWorkUnits(rpcReq);
      if (check.validationError) {
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: check.validationError }] },
          },
          { headers: cors }
        );
      }
      const quote = quoteRpcPayload([rpcReq], false, runtime, pricing);
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(quote, null, 2) }], structuredContent: quote },
        },
        { headers: cors }
      );
    }

    return Response.json(
      { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } },
      { status: 400, headers: cors }
    );
  }

  return Response.json(
    { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } },
    { status: 404, headers: cors }
  );
}
