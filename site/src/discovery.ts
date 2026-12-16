import { DynamicPricingSnapshot, METHOD_CREDIT_WEIGHTS, PREPAID_KEY_TTL_DAYS, buildPrepaidUsdcPacks } from "./pricing";
import { MPP_MICRO_PACK, STRIPE_PREPAID_PACKS, sha256HexSync } from "./stripe-commerce";
import { getTrialClientIpHash, type FreeTrial402Offer } from "./trial-keys";
import { readX402T22Mint } from "./t22-x402";
import { recordRailFunnelDelta } from "./funnel-do";
import {
  DEFAULT_EVM_UPSTREAMS,
  EVM_CHAIN_IDS_HEX,
  EdgeRuntime,
  FREE_TRIAL_LIMIT,
  GatewayEnv,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_TRIAL_OPT_IN,
  JsonRpcRequest,
  TREASURY_EVM_DEFAULT,
  TREASURY_USDC_ATA,
  TREASURY_USDG_ATA,
  TREASURY_USDT_ATA,
  UNCAPPED_METHODS_DISCOVERY,
  buildZeroSdkDiscoveryInfo,
  claimSession,
  decodeHeaderJson,
  extractWorkUnits,
  getMethodFeesSnapshot,
  getRuntimeTopEvHeader,
  getRuntimeWaresFor402,
  handleArenaAllocatePost,
  handleBridgeQuotePost,
  handleRpcPost,
  probeHeliusEdgeHealth,
  quoteRpcPayload,
  redactSecrets,
} from "./x402";
import {
  A2A_X402_V01_URI,
  A2A_X402_V02_URI,
  buildPricingMcpAppHtml,
  buildSharedBalanceMarkdown,
  HOSTED_CHAT,
  HOLOSOL_PRICING_MCP_APP_URI,
  negotiateMcpProtocolVersion,
} from "./protocols-2026";

export const DISCOVERY_URL = "https://holosol.xyz/.well-known/x402.json";
export const DISCOVERY_LINK_HEADER =
  '<https://holosol.xyz/.well-known/api-catalog>; rel="api-catalog", <https://holosol.xyz/.well-known/agent-card.json>; rel="agent-card", <https://holosol.xyz/.well-known/mcp/server-card.json>; rel="mcp", <https://holosol.xyz/.well-known/x402.json>; rel="payment", <https://holosol.xyz/openapi.json>; rel="service-desc", <https://holosol.xyz/llms.txt>; rel="llms"';

export interface ChainCatalogEntry {
  slug: string;
  name: string;
  family: "solana" | "evm";
  caip2: string;
  chainIdHex?: string;
  rpcEndpoint: string;
  bareMetalEndpoint?: string;
  wsEndpoint?: string;
  grpcEndpoint?: string;
  freeProbeMethod: string;
  uncappedMethods: string[];
}

export const ALL_14_CHAINS: ChainCatalogEntry[] = [
  {
    slug: "solana",
    name: "Solana Mainnet",
    family: "solana",
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    rpcEndpoint: "https://holosol.xyz/rpc",
    bareMetalEndpoint: "https://rpc.holosol.xyz",
    wsEndpoint: "wss://rpc.holosol.xyz/ws",
    grpcEndpoint: "https://grpc.holosol.xyz:443",
    freeProbeMethod: "getVersion",
    uncappedMethods: ["getMultipleAccounts", "getSignatureStatuses", "getSignaturesForAddress", "getBlocks", "batch(500)"],
  },
  { slug: "base", name: "Base", family: "evm", caip2: "eip155:8453", chainIdHex: "0x2105", rpcEndpoint: "https://holosol.xyz/evm/base", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "ethereum", name: "Ethereum", family: "evm", caip2: "eip155:1", chainIdHex: "0x1", rpcEndpoint: "https://holosol.xyz/evm/ethereum", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "arbitrum", name: "Arbitrum One", family: "evm", caip2: "eip155:42161", chainIdHex: "0xa4b1", rpcEndpoint: "https://holosol.xyz/evm/arbitrum", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "optimism", name: "OP Mainnet", family: "evm", caip2: "eip155:10", chainIdHex: "0xa", rpcEndpoint: "https://holosol.xyz/evm/optimism", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "polygon", name: "Polygon PoS", family: "evm", caip2: "eip155:137", chainIdHex: "0x89", rpcEndpoint: "https://holosol.xyz/evm/polygon", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "avalanche", name: "Avalanche C-Chain", family: "evm", caip2: "eip155:43114", chainIdHex: "0xa86a", rpcEndpoint: "https://holosol.xyz/evm/avalanche", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "bnb", name: "BNB Chain", family: "evm", caip2: "eip155:56", chainIdHex: "0x38", rpcEndpoint: "https://holosol.xyz/evm/bnb", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "monad", name: "Monad", family: "evm", caip2: "eip155:143", chainIdHex: "0x8f", rpcEndpoint: "https://holosol.xyz/evm/monad", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "sei", name: "Sei EVM", family: "evm", caip2: "eip155:1329", chainIdHex: "0x531", rpcEndpoint: "https://holosol.xyz/evm/sei", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "xlayer", name: "X Layer", family: "evm", caip2: "eip155:196", chainIdHex: "0xc4", rpcEndpoint: "https://holosol.xyz/evm/xlayer", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "hyperevm", name: "HyperEVM", family: "evm", caip2: "eip155:999", chainIdHex: "0x3e7", rpcEndpoint: "https://holosol.xyz/evm/hyperevm", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "elysium", name: "Elysium", family: "evm", caip2: "eip155:99901", chainIdHex: "0x1863d", rpcEndpoint: "https://holosol.xyz/evm/elysium", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
  { slug: "robinhood", name: "Robinhood Chain", family: "evm", caip2: "eip155:4663", chainIdHex: "0x1237", rpcEndpoint: "https://holosol.xyz/evm/robinhood", freeProbeMethod: "eth_chainId", uncappedMethods: ["eth_getLogs(500k)"] },
];

export function withDiscoveryHeaders(
  resp: Response,
  topEvHeader?: string
): Response {
  const headers = new Headers(resp.headers);
  headers.set("Link", DISCOVERY_LINK_HEADER);
  headers.set("X-Holosol-Discovery", DISCOVERY_URL);
  if (!headers.has("X-Holosol-Arena")) {
    headers.set("X-Holosol-Arena", "https://holosol.xyz/api/x402/arena");
  }
  if (!headers.has("X-Holosol-Wares")) {
    headers.set("X-Holosol-Wares", "https://holosol.xyz/api/x402/wares.json");
  }
  if (!headers.has("X-Holosol-Top-EV")) {
    headers.set(
      "X-Holosol-Top-EV",
      topEvHeader || "holosol:rpc=$0.10/1k;holosol:snapshots=live;ftl:dex-venues=37"
    );
  }
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

export function buildAgentCard(env: GatewayEnv, pricing: DynamicPricingSnapshot) {
  return {
    protocolVersion: "1.0.0",
    preferredTransport: "HTTP+JSON",
    supportedInterfaces: [
      { url: "https://holosol.xyz/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: "https://holosol.xyz/a2a", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    ],
    additionalInterfaces: [
      { url: "https://holosol.xyz", transport: "HTTP+JSON" },
      { url: "https://holosol.xyz/a2a", transport: "JSONRPC" },
    ],
    name: "Holosol x402 Multi-Chain RPC Agent",
    description:
      "Zero-signup 14-chain Solana + EVM JSON-RPC, WSS, Yellowstone gRPC, and 10G compact snapshot gateway with real-time dynamic break-even pricing, per-method congestion scaling, caller volume tiers, and 100x+ limits (auto-chunked, paid per chunk) over x402 v2.",
    url: "https://holosol.xyz",
    iconUrl: "https://holosol.xyz/hx402-logo.png",
    version: "2.0.0",
    provider: {
      organization: "Holosol",
      url: "https://holosol.xyz",
    },
    documentationUrl: "https://holosol.xyz/llms-full.txt",
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        {
          uri: A2A_X402_V02_URI,
          description: "x402 v0.2 standalone and AP2 embedded crypto micropayments (Solana USDC, Base USDC, X Layer USDt0)",
          required: false,
        },
        {
          uri: A2A_X402_V01_URI,
          description: "x402 v0.1 crypto micropayments (Solana, Base, and EVM USDC)",
          required: false,
        },
        {
          uri: "https://holosol.xyz/.well-known/x402.json",
          description: "x402 v2 multi-chain payment rails, live pricing, HX402 genesis mint, and Zero-SDK plain-URL session claim",
          required: false,
          params: {
            x402Manifest: DISCOVERY_URL,
            x402Alias: "https://holosol.xyz/.well-known/x402",
            mcpManifest: "https://holosol.xyz/.well-known/mcp.json",
            claimEndpoint: "https://holosol.xyz/x402/claim",
            mppPackEndpoint: "https://holosol.xyz/api/mpp/pack",
            mppRails: ["base", "tempo", "solana (>= $5)", "stripe (>= $1)"],
            pulseUrl: "https://holosol.xyz/pulse",
            hx402Mint: "CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D",
            freeTrialReadsPer10m: FREE_TRIAL_LIMIT,
            freeTrialHeader: `${HEADER_TRIAL_OPT_IN}: 1`,
            schemes: ["x402-v2", "mpp-payment", "zero-sdk-plain-url", "Bearer"],
            acceptedAssets: [
              "Native gas on all 14 chains (SOL, ETH, POL, AVAX, BNB, MON, SEI, OKB, HYPE, ELS)",
              "USDC, USDT, USDG across Solana + 13 EVM chains",
              `NOFLOWERS (${env.NOFLOWERS_CA} on Elysium 99901)`,
            ],
            zeroSdkPlainUrl: buildZeroSdkDiscoveryInfo(env),
            livePricing: {
              liveUsdPerCredit: pricing.liveUsdPerCredit,
              effectiveCostPer1k: pricing.effectiveCostPer1k,
              liveBurnUsdPerHr: pricing.liveBurnUsdPerHr,
              uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
            },
          },
        },
        {
          uri: "https://holosol.xyz/api/chains",
          description: "14 supported Solana + EVM mainnet chains with RPC, WSS, gRPC, and uncapped methods",
          required: false,
          params: {
            chains: ALL_14_CHAINS,
          },
        },
      ],
    },
    securitySchemes: {
      x402v2: {
        type: "apiKey",
        in: "header",
        name: "PAYMENT-SIGNATURE",
        description: "Base64-encoded x402 v2 payment payload settling USDC/SOL/NOFLOWERS per call.",
      },
      holosolSession: {
        type: "apiKey",
        in: "header",
        name: "X-Holosol-Session",
        description: "Universal Zero-SDK hs_... session token minted via POST https://holosol.xyz/x402/claim or POST https://holosol.xyz/api/mpp/pack.",
      },
      mppPayment: {
        type: "http",
        scheme: "Payment",
        description: "Machine Payments Protocol (draft-ryan-httpauth-payment-01) on POST https://holosol.xyz/api/mpp/pack (Base USDC & Tempo first, $0.01 micro to $99 scale -> /s/<token>; Solana >= $5; Stripe SPT >= $1).",
      },
    },
    security: [],
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: [
      {
        id: "zero-sdk-plain-url",
        name: "Zero-SDK 14-Chain Plain URLs (/x402/claim -> /s/<token>) + 5 Free Reads/10m",
        description:
          "Add X-Holosol-Trial: 1 to /rpc or /evm/{chain} for up to 5 eligible single reads per 10m. Prepay at https://holosol.xyz/pricing or claim a confirmed deposit via POST https://holosol.xyz/x402/claim to receive one universal plain URL (https://holosol.xyz/s/<token> & /s/<token>/evm/<chain>).",
        tags: ["zero-sdk", "plain-url", "5-free-trial-reads", "web3.js", "viem", "solana", "evm", "x402"],
        examples: [
          'POST https://holosol.xyz/x402/claim {"chain":"solana","txSig":"<confirmed-sig>"} -> {"rpcUrl":"https://holosol.xyz/s/<token>","evmUrls":{"base":"https://holosol.xyz/s/<token>/evm/base"}}',
          'POST https://holosol.xyz/x402/claim {"chain":"base","txHash":"0x<confirmed-hash>"} -> universal /s/<token>',
        ],
      },
      {
        id: "solana-x402-rpc",
        name: "100x+ Limit Solana JSON-RPC, WSS & gRPC over x402 v2",
        description:
          "Pay-per-credit Solana JSON-RPC with 100x+ limits (auto-chunked, paid per chunk): getMultipleAccounts (10k vs 100), getSignatureStatuses (10k vs 256), getSignaturesForAddress (10k vs 1k), getBlocks (5M vs 500k), and batches (500 calls), plus WSS and Yellowstone gRPC.",
        tags: ["solana", "rpc", "wss", "grpc", "x402", "auto-chunked", "dynamic-pricing"],
        examples: [
          'POST https://holosol.xyz/rpc {"jsonrpc":"2.0","id":1,"method":"getMultipleAccounts","params":[["...500 keys..."]]}',
        ],
      },
      {
        id: "evm-13-chains-x402-rpc",
        name: "13-Chain EVM JSON-RPC with 500k Auto-Split eth_getLogs",
        description:
          "Base, Ethereum, Arbitrum, Optimism, Polygon, Avalanche, BNB, Monad, Sei, X Layer, HyperEVM, Elysium, and Robinhood Chain 4663 JSON-RPC with automatic 5,000-block eth_getLogs range splitting up to 500,000 blocks.",
        tags: ["evm", "eth_getLogs", "x402", "base", "ethereum", "arbitrum", "robinhood", "monad", "hyperevm"],
        examples: [
          'POST https://holosol.xyz/evm/base {"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x1000000","toBlock":"0x10061a8"}]}',
          'POST https://holosol.xyz/evm/robinhood {"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
        ],
      },
      {
        id: "verifiable-x402-game-arena",
        name: "Cross-Product Verifiable x402 Game Arena & Kelly Allocator",
        description:
          "Aggregates live verifiable positive-EV games across FTL, toroSOL, Stars War, LP Gobbler, Surebets, Stacc Goldmine, NOFLOWERS, aichat/Qwencoin, and Holosol snapshots with deterministic multi-product Kelly & (y, z) asset-pair allocation.",
        tags: ["arena", "kelly", "x402", "ev", "torosol", "starswar", "ftl", "surebets"],
        examples: [
          "GET https://holosol.xyz/api/x402/arena",
          'POST https://holosol.xyz/api/x402/arena/allocate {"capitalUsd":10000,"riskProfile":"kelly"}',
        ],
      },
      {
        id: "cross-chain-bridge-quote",
        name: "Cross-Chain Solana <-> EVM Relay.link + deBridge DLN Best-Route Quote",
        description:
          "Compare live Relay.link and deBridge DLN quotes across Solana and 9 EVM chains in parallel, returning exact net output, fee bps, ETA, winner, and strictly unsigned transaction/calldata.",
        tags: ["bridge", "relay", "debridge", "solana", "evm", "x402"],
        examples: [
          'POST https://holosol.xyz/api/x402/bridge/quote {"fromChain":"solana","toChain":"base","fromToken":"SOL","toToken":"ETH","amount":"1000000000"}',
        ],
      },
      {
        id: "compact-snapshots-x402",
        name: "10 Gbps Solana Compact Snapshots over x402 v2",
        description:
          "Direct 10 Gbps bare-metal Solana snapshot downloads with live manifest at https://holosol.xyz/snapshots/latest.json.",
        tags: ["solana", "snapshots", "x402", "agave"],
        examples: ["GET https://holosol.xyz/snapshots/latest.json"],
      },
    ],
  };
}

const A2A_RECENT_TASKS = new Map<string, Record<string, unknown>>();

export async function handleA2aPost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot
): Promise<Response> {
  const reqA2aVer = (request.headers.get("a2a-version") ?? "").trim();
  const reqExtensions = (request.headers.get("x-a2a-extensions") ?? "").trim();
  const cors: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, HEAD, OPTIONS",
    "access-control-allow-headers":
      "Content-Type, Authorization, PAYMENT-SIGNATURE, X-Holosol-Session, A2A-Version, X-A2A-Extensions",
    "access-control-expose-headers": "A2A-Version, X-A2A-Extensions",
    "a2a-version": reqA2aVer.startsWith("1.") ? "1.0" : "1.0",
    ...(reqExtensions ? { "x-a2a-extensions": reqExtensions } : {}),
  };
  let body: Record<string, unknown> | null = null;
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = null;
  }
  if (!body) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON body" } },
      { status: 400, headers: cors }
    );
  }
  const id = body.id ?? null;
  const method = String(body.method ?? "").trim();
  const params = (body.params && typeof body.params === "object" ? body.params : {}) as Record<string, unknown>;

  if (method === "agent/authenticatedExtendedCard" || method === "GetExtendedAgentCard") {
    await recordRailFunnelDelta(env, runtime, { "a2a.cardFetches": 1 }, request);
    return Response.json({ jsonrpc: "2.0", id, result: buildAgentCard(env, pricing) }, { status: 200, headers: cors });
  }

  if (method === "tasks/get" || method === "GetTask") {
    const tid = String(params.id ?? params.taskId ?? "").trim();
    const found = tid ? A2A_RECENT_TASKS.get(tid) : null;
    if (!found) {
      return Response.json(
        { jsonrpc: "2.0", id, error: { code: -32001, message: "Task not found" } },
        { status: 200, headers: cors }
      );
    }
    return Response.json(
      { jsonrpc: "2.0", id, result: method === "GetTask" ? { task: found } : found },
      { status: 200, headers: cors }
    );
  }

  if (method === "ListTasks" || method === "tasks/list") {
    const tasks = Array.from(A2A_RECENT_TASKS.values()).slice(-20);
    return Response.json({ jsonrpc: "2.0", id, result: { tasks } }, { status: 200, headers: cors });
  }

  if (method === "tasks/cancel" || method === "CancelTask") {
    const tid = String(params.id ?? params.taskId ?? "").trim();
    const found = tid ? A2A_RECENT_TASKS.get(tid) : null;
    if (!found) {
      return Response.json(
        { jsonrpc: "2.0", id, error: { code: -32001, message: "Task not found" } },
        { status: 200, headers: cors }
      );
    }
    const canceled = {
      ...found,
      status: { ...(found.status as Record<string, unknown>), state: method === "CancelTask" ? "TASK_STATE_CANCELED" : "canceled", timestamp: new Date().toISOString() },
    };
    A2A_RECENT_TASKS.set(tid, canceled);
    return Response.json(
      { jsonrpc: "2.0", id, result: method === "CancelTask" ? { task: canceled } : canceled },
      { status: 200, headers: cors }
    );
  }

  const isV1Send = method === "SendMessage" || method === "SendStreamingMessage";
  if (isV1Send || method === "message/send" || method === "message/stream" || method === "tasks/send") {
    const msg = (params.message && typeof params.message === "object" ? params.message : {}) as Record<string, unknown>;
    const nowIso = new Date().toISOString();
    const taskId = `holosol-${crypto.randomUUID().slice(0, 12)}`;
    const contextId = typeof msg.contextId === "string" && msg.contextId.trim() ? msg.contextId.trim() : `ctx-${taskId}`;
    const fb = runtime.liveFeedback;
    const navStr = typeof fb.toroSolNavSol === "number" && Number.isFinite(fb.toroSolNavSol) ? `${fb.toroSolNavSol.toFixed(4)} SOL` : "live";
    const summaryText =
      `Holosol x402 v2 SuperRPC LIVE: 14 chains (Solana + 13 EVM), $${pricing.effectiveCostPer1k.toFixed(2)}/1k reads ` +
      `($${pricing.liveUsdPerCredit.toFixed(6)}/cr), Solana slot #${fb.slot || "live"}, toroSOL NAV ${navStr}, ` +
      "Try getSlot on https://holosol.xyz/rpc with X-Holosol-Trial: 1. Prepaid keys start at $1 on https://holosol.xyz/pricing.";

    const taskObj: Record<string, unknown> = {
      kind: "task",
      id: taskId,
      contextId,
      status: {
        state: isV1Send ? "TASK_STATE_COMPLETED" : "completed",
        timestamp: nowIso,
        message: {
          kind: "message",
          role: isV1Send ? "ROLE_AGENT" : "agent",
          messageId: `msg-${taskId}`,
          parts: [
            { kind: "text", text: summaryText },
            {
              kind: "data",
              data: {
                origin: "https://holosol.xyz",
                chains: ALL_14_CHAINS.length,
                liveUsdPerCredit: pricing.liveUsdPerCredit,
                effectiveCostPer1k: pricing.effectiveCostPer1k,
                slot: fb.slot,
                toroSolNavSol: fb.toroSolNavSol,
                live402PerHr: fb.live402PerHr,
                x402Manifest: DISCOVERY_URL,
                mcpEndpoint: "https://holosol.xyz/mcp",
                claimEndpoint: "https://holosol.xyz/x402/claim",
                pricingUrl: "https://holosol.xyz/pricing",
                hostedChat: { ...HOSTED_CHAT, sharedPrepaidBalance: true, thirdPartyCreditsIncluded: false },
                trialRequest: {
                  url: "https://holosol.xyz/rpc",
                  method: "POST",
                  headers: { "Content-Type": "application/json", [HEADER_TRIAL_OPT_IN]: "1" },
                  body: { jsonrpc: "2.0", id: 1, method: "getSlot", params: [] },
                  maxReadsPer10m: FREE_TRIAL_LIMIT,
                },
                mppPackEndpoint: "https://holosol.xyz/api/mpp/pack",
                ucpProfile: "https://holosol.xyz/.well-known/ucp",
                pulseUrl: "https://holosol.xyz/pulse",
                hx402Mint: "CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D",
              },
            },
          ],
        },
      },
    };
    A2A_RECENT_TASKS.set(taskId, taskObj);
    if (A2A_RECENT_TASKS.size > 64) {
      const oldest = A2A_RECENT_TASKS.keys().next().value;
      if (oldest) A2A_RECENT_TASKS.delete(oldest);
    }
    await recordRailFunnelDelta(env, runtime, { "a2a.sendMessageCalls": 1 }, request);

    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: isV1Send ? { task: taskObj } : taskObj,
      },
      { status: 200, headers: cors }
    );
  }

  return Response.json(
    { jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported A2A method: ${method.slice(0, 64)}` } },
    { status: 200, headers: cors }
  );
}

export function buildMcpManifest() {
  return {
    mcpVersion: "2025-03-26",
    name: "holosol-x402",
    description:
      "Holosol x402 v2 14-chain RPC catalog, real-time break-even pricing quotes, live conversion funnel telemetry, and JSON-RPC execution MCP server.",
    endpoint: "https://holosol.xyz/mcp",
    transport: "streamable-http",
    x402Discovery: DISCOVERY_URL,
    agentCard: "https://holosol.xyz/.well-known/agent-card.json",
    llmsTxt: "https://holosol.xyz/llms.txt",
    openApi: "https://holosol.xyz/openapi.json",
    tools: [
      {
        name: "holosol_claim_session",
        description:
          "Verify a confirmed on-chain deposit (native gas, USDC, USDT, USDG, or NOFLOWERS on any of 14 chains) and mint a universal Zero-SDK plain RPC URL (/s/<token> + /s/<token>/evm/<chain>).",
      },
      {
        name: "holosol_chains",
        description: "List all 14 supported Solana + EVM chains (incl. Robinhood 4663) with RPC/WSS/gRPC endpoints, CAIP-2 IDs, and uncapped methods.",
      },
      {
        name: "holosol_quote",
        description: "Compute an exact real-time x402 v2 USD/USDC/SOL fee quote for any Solana or EVM JSON-RPC method including uncapped batch/range sizes.",
      },
      {
        name: "holosol_funnel",
        description: "Fetch live x402 conversion funnel stages, structured drop-off reasons, rolling /hr PMF rates, and on-chain treasury settlement status.",
      },
      {
        name: "holosol_rpc_call",
        description: "Run JSON-RPC with trial reads, prepaid credits or x402 v2. Unpaid metered calls return a signable accepts[] challenge.",
      },
      {
        name: "holosol_pricing",
        description: "Get prepaid packs for 14-chain RPC and hosted Qwen on a shared balance, live per-call rates and the purchase URL.",
      },
      {
        name: "holosol_fleet_stats",
        description: "Fetch live Holosol fleet telemetry (active backend, slot/RTT, standby bare metal, rolling /hr rates, burn vs revenue).",
      },
      {
        name: "holosol_arena_games",
        description:
          "Aggregate live verifiable ecosystem telemetry, active game states, composable combos, and (y, z) pair scores across Holosol products. Informational telemetry only; not financial or investment advice.",
      },
      {
        name: "holosol_arena_allocate",
        description:
          "Compute a deterministic multi-product fractional-Kelly mathematical allocation model from live telemetry (5 free calls/10m, then x402 v2 or Zero-SDK session). Informational modeling only; not financial or investment advice.",
      },
      {
        name: "holosol_bridge_quote",
        description:
          "Compare live Relay.link and deBridge DLN cross-chain bridge route quotes (Solana <-> 9 EVM chains), returning net output, fee bps, ETA, and route winner. Quote comparison data only; does not build or sign transactions (3 free calls/10m, then $0.0005 x402 v2).",
      },
      {
        name: "holosol_read_x402_t22",
        description:
          "Trustlessly read and verify on-chain Solana Token-2022 doublemint x402 v2 accepts[] terms from a mint pubkey, optionally verifying a base64/JSON HTTP 402 PAYMENT-REQUIRED header byte-for-byte against mainnet state.",
      },
      {
        name: "holosol_rpc_quote",
        description: "Alias of holosol_quote for backward compatibility.",
      },
    ],
  };
}

export function buildLlmsTxt(pricing: DynamicPricingSnapshot): string {
  return `# Holosol x402 v2 (https://holosol.xyz)

> Zero-signup 14-chain Solana + EVM JSON-RPC, WSS, Yellowstone gRPC, and 10G snapshot gateway with Zero-SDK Plain URLs (/x402/claim -> /s/<token>), 5 free read calls/10m, real-time dynamic break-even pricing, and 100x+ limits (auto-chunked, paid per chunk) over x402 v2.

${buildSharedBalanceMarkdown()}

## Zero-SDK Plain URL (Unmodified web3.js / viem / ethers / solana-cli / cast / MetaMask)
1. **5 Free Read Calls / 10m (Opt-In)**: Call https://holosol.xyz/rpc or https://holosol.xyz/evm/{chain} with header \`X-Holosol-Trial: 1\` and getSlot, getBlockHeight, getLatestBlockhash, getBalance, getAccountInfo, eth_blockNumber, eth_gasPrice, eth_getBalance, or eth_call -> instant HTTP 200 (X-Holosol-Trial-Remaining: 4..0), then HTTP 402 on call #6. Bare unpaid POSTs deterministically return fast HTTP 402 + PAYMENT-REQUIRED.
2. **Claim Universal Plain URL (All 14 Chains: Native Gas OR USDC / USDbC / USDC.e / USDT / USDG / toroSOL / NOFLOWERS)**:
   - Solana Treasury: 331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth (SOL | USDC ATA BgfAes9oQmYS6sa2LefzNwdkAA1mwTq9iDZxVDhaxKDZ | USDT ATA 8b9z6sBryaZBSiSV8zrXkKoWdvhYMcksaZemjTXdkaz3 | USDG ATA 2LjX6kHhQ6ohhrxLioZqN94jXCS1TeVTRPXseZj3QcRk | toroSOL Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt)
   - 13-Chain EVM Treasury: 0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1 (native ETH/POL/AVAX/BNB/MON/SEI/OKB/HYPE/ELS or USDC/USDbC/USDC.e/USDT/USDG/NOFLOWERS)
   - POST https://holosol.xyz/x402/claim {"chain":"solana","txSig":"<sig>"} (or {"chain":"base","txHash":"0x..."})
   - Returns universal drop-in URLs: https://holosol.xyz/s/<token> (Solana) & https://holosol.xyz/s/<token>/evm/<chain> (all 13 EVM chains). Zero x402 SDK needed.
3. **Instant Zero-Dep Local Proxy (Node 20+, no npm install)**: \`curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module\` -> \`http://127.0.0.1:8899\` (Solana) & \`http://127.0.0.1:8545/:chain\` (13 EVMs).
4. **Hosted Drop-In Fetch Module (ESM, zero deps)**: \`curl -fsSL https://holosol.xyz/fetch.mjs -o holosol-fetch.mjs\` then \`import { createHolosolFetch, claimHolosolSession } from "./holosol-fetch.mjs"\` (or clone \`https://github.com/staccDOTsol/holosol-adapters\`).
5. **Or Pay Per-Call via x402 v2**: POST without payment -> HTTP 402 + base64 PAYMENT-REQUIRED -> sign tx -> retry with PAYMENT-SIGNATURE -> HTTP 200 + PAYMENT-RESPONSE.

## Discovery Manifests (Free HTTP 200)
- x402 Payment Manifest & HX402 Metadata: https://holosol.xyz/.well-known/x402.json (alias: https://holosol.xyz/.well-known/x402 · HX402 Genesis Mint: CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D · T22 Verify: https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D)
- Live 4-Vector SSE Pulse Stream: https://holosol.xyz/pulse (SSE: https://holosol.xyz/pulse/sse)
- Zero-SDK Claim Info / Mint: GET/POST https://holosol.xyz/x402/claim
- MPP Prepaid Packs (WWW-Authenticate: Payment, Base USDC & Tempo first, $0.01 micro to $99 scale, Solana >= $5, Stripe SPT >= $1 -> /s/<token>): POST https://holosol.xyz/api/mpp/pack
- Prepaid Card/USDC API Keys (one-time purchase, 365d sliding TTL): https://holosol.xyz/pricing
- Full Agent Guide: https://holosol.xyz/llms-full.txt
- A2A Agent Card: https://holosol.xyz/.well-known/agent-card.json (alias: https://holosol.xyz/.well-known/agent.json)
- MCP Manifest & Server: https://holosol.xyz/.well-known/mcp.json (GET/POST https://holosol.xyz/mcp, incl. holosol_claim_session)
- OpenAPI 3.1 Spec: https://holosol.xyz/openapi.json
- Sitemap: https://holosol.xyz/sitemap.xml
- Live Pricing & Telemetry: https://holosol.xyz/x402/pricing | https://holosol.xyz/api/fleet-stats | https://holosol.xyz/api/funnel
- Verifiable x402 Game Arena: GET https://holosol.xyz/api/x402/arena | POST https://holosol.xyz/api/x402/arena/allocate | GET https://holosol.xyz/api/x402/wares.json
- Up-Only /wrap Launchpad (https://torosol.fun/wrap, 62sN5ruW / Fwd8W2RJ / SP12tWFx + ETZVHjJs 1-tx composer, live toroSOL / tUSDC / xSOL / xTORO / xUSDC): https://torosol.fun/api/x402/game/wrap-forge | https://torosol.fun/api/x402/wrap/trade | https://torosol.fun/api/x402/wrap/launch | https://holosol.xyz/combos
- Cross-Chain Bridge Quote (Relay.link + deBridge DLN): POST https://holosol.xyz/api/x402/bridge/quote ($0.0005, 3 free trials/10m, unsigned tx only)

## All 14 Supported Chains
- Solana Mainnet: POST https://holosol.xyz/rpc (bare-metal: https://rpc.holosol.xyz, WSS: wss://rpc.holosol.xyz/ws, gRPC: https://grpc.holosol.xyz:443, Snapshots: https://holosol.xyz/snapshots/latest.json)
- 13 EVM Chains (POST https://holosol.xyz/evm/{chain}): base, ethereum, arbitrum, optimism, polygon, avalanche, bnb, monad, sei, xlayer, hyperevm, elysium, robinhood (alias: /evm/4663, chainId 0x1237)
- Free Probes (0 cr, HTTP 200): getHealth, getVersion, eth_chainId

## Real-Time Dynamic Pricing & Payment
- Live rate: $${pricing.liveUsdPerCredit.toFixed(6)}/credit ($${pricing.effectiveCostPer1k.toFixed(3)} per 1k standard reads, dynamic break-even curve)
- Zero-key mainnet facilitators: PayAI, Kobaru, Ultravioleta (x402-rs v2), Dexter + Holosol native SOL/NOFLOWERS + 14-chain /x402/claim

## 100x+ Limits (Auto-Chunked, Paid Per Chunk)
- getMultipleAccounts (10k gMA vs 100), getSignatureStatuses (10k vs 256), getSignaturesForAddress (10k gSFA vs 1k), getBlocks (5M vs 500k), eth_getLogs (500k vs 10k on all 13 EVM chains), JSON-RPC batches (500 batch)

## Live Proof: FTL (https://ftl.holosol.xyz)
- FTL (Social LP Aggregator + Atomic Composer) was sunset at $500 to $2,500+/mo incumbent RPC/DAS/stream + Fly compute bills (11 DEXs).
- Revived LIVE on Holosol at $0 incremental RPC/compute (450 MB RSS on holosol-lt-1 at EUR 0.265/hr).
- Expanded from 11 to 37 Solana LP DEXs streaming live over Holosol WSS + DAS.
- Atomic mainnet lp-zap v4 Composer (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp fee).
- Shares holosol-lt-1 cleanly with 7 other live apps at 25+ combined RPS.
`;
}

export function buildLlmsFullTxt(env: GatewayEnv, pricing: DynamicPricingSnapshot): string {
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const chainLines = ALL_14_CHAINS.map(
    (c) =>
      `- **${c.name}** (\`${c.slug}\`, \`${c.caip2}\`${c.chainIdHex ? `, chainId \`${c.chainIdHex}\`` : ""}): \`POST ${c.rpcEndpoint}\` | plain session: \`/s/{token}${c.family === "evm" ? `/evm/${c.slug}` : ""}\` | free probe: \`${c.freeProbeMethod}\` | uncapped: ${c.uncappedMethods.join(", ")}`
  ).join("\n");

  return `# Holosol x402 v2 Full Agent Integration Guide (https://holosol.xyz)

${buildSharedBalanceMarkdown()}

## 1. Zero-SDK Plain URL (Works in Unmodified web3.js, viem, ethers, solana-cli, cast, MetaMask, Rabby)
1. **5 Free First-Contact Read Calls / 10m**: Include \`X-Holosol-Trial: 1\` on a single eligible read at \`POST https://holosol.xyz/rpc\` (e.g. \`getSlot\`) or \`POST https://holosol.xyz/evm/{chain}\` (e.g. \`eth_blockNumber\`). Check \`X-Holosol-Trial-Remaining\` on success. Without opt-in or after the quota runs out, unpaid metered requests return HTTP \`402\`. Prepaid keys are available at https://holosol.xyz/pricing.
2. **Send Native Gas OR USDC / USDT / USDG / NOFLOWERS on ANY of 14 Chains**:
   - **Solana**: \`${env.TREASURY_SOL}\` (native \`SOL\`, \`USDC\` ATA \`${TREASURY_USDC_ATA}\`, \`USDT\` ATA \`${TREASURY_USDT_ATA}\`, \`USDG\` ATA \`${TREASURY_USDG_ATA}\`)
   - **All 13 EVM Chains** (\`ethereum\`, \`base\`, \`arbitrum\`, \`optimism\`, \`polygon\`, \`avalanche\`, \`bnb\`, \`monad\`, \`sei\`, \`xlayer\`, \`hyperevm\`, \`elysium\`, \`robinhood\`): \`${payToEvm}\` (native gas \`ETH/POL/AVAX/BNB/MON/SEI/OKB/HYPE/ELS\` or verified \`USDC/USDT/USDG/NOFLOWERS\`)
3. **Claim Your Universal Plain URL**:
   \`\`\`bash
   curl -s -X POST https://holosol.xyz/x402/claim \\
     -H 'Content-Type: application/json' \\
     -d '{"chain":"solana","txSig":"<confirmed-tx-sig>"}'
   # Or on any EVM chain: -d '{"chain":"base","txHash":"0x<confirmed-tx-hash>"}'
   \`\`\`
   Response returns ONE universal token working on BOTH \`https://holosol.xyz/s/<token>\` (Solana) AND \`https://holosol.xyz/s/<token>/evm/<chain>\` (all 13 EVM chains) with \`X-Holosol-Credits-Remaining\` on every HTTP \`200\`. Top up anytime by passing \`"topUpToken": "<token>"\`.
4. **Instant Zero-Dep Local Proxy & Drop-In Fetch (No npm install required)**:
   - Local Bridge (Node 20+): \`curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module\` -> \`http://127.0.0.1:8899\` (Solana) & \`http://127.0.0.1:8545/<chain>\` (13 EVMs)
   - ESM Drop-In Fetch: \`import { createHolosolFetch, claimHolosolSession } from "https://holosol.xyz/fetch.mjs"\`
   - 14 Language/Framework Adapters: \`https://github.com/staccDOTsol/holosol-adapters\`

## 2. Pay-Per-Call x402 v2 (Zero Signup, 2-Step HTTP 402)
1. Send a metered JSON-RPC 2.0 request to \`https://holosol.xyz/rpc\` (Solana) or \`https://holosol.xyz/evm/{chain}\` (13 EVM chains) without trial or payment headers to request a quote.
2. Free probes (\`getHealth\`, \`getVersion\`, \`eth_chainId\`) return HTTP \`200\` immediately at \`0\` credits.
3. HTTP \`402\` includes a base64 JSON \`PAYMENT-REQUIRED\` header. MCP \`holosol_rpc_call\` returns the same challenge in \`result.structuredContent\` with \`paymentRequired: true\` and HTTP 200 on the MCP transport.
4. Select an option from the current \`accepts[]\`. Check the network, asset, amount, recipient, and fees before approval. The amounts below are illustrative.
5. Retry the exact same request with \`PAYMENT-SIGNATURE: <base64(JSON)>\` where JSON is:
   \`\`\`json
   {
     "x402Version": 2,
     "accepted": { "scheme": "exact", "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "amount": "100", "asset": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "payTo": "${env.TREASURY_SOL}", "extra": { "feePayer": "<from accepts>", "facilitator": "<from accepts>" } },
     "payload": { "transaction": "<base64 partially-signed Solana v0 tx>" }
   }
   \`\`\`
6. Receive HTTP \`200\` with \`PAYMENT-RESPONSE\` (on-chain tx signature + credits charged + optional reusable \`sessionToken\`).

## 3. All 14 Chains & Endpoints
${chainLines}

## 4. Streaming & Snapshots (Pay-Per-Byte / Pay-Per-Snapshot)
- Solana WebSockets (WSS): \`wss://rpc.holosol.xyz/ws\` (bare-IP \`:8900\`)
- Yellowstone / LaserStream gRPC: \`https://grpc.holosol.xyz:443\` (bare-IP \`:10000\`, \`geyser.Geyser/*\`)
- Stream byte metering: \`1 credit / 64 KiB\` ingress+egress (\`$0.80/GB\` cold start dropping smoothly to \`$0.08/GB\` floor)
- 10 Gbps Compact Snapshots: \`GET https://holosol.xyz/snapshots/latest.json\`

## 5. Real-Time Dynamic Break-Even Pricing
- Live rate: \`$${pricing.liveUsdPerCredit.toFixed(6)}/credit\` (\`$${pricing.effectiveCostPer1k.toFixed(3)}/1k\` standard reads, dynamic break-even curve)
- Formula: \`clamp($0.000005, (burnUsdPerHr * 1.35) / max(ewmaCreditsPerHr, 1800), $0.000050)\`
- Congestion multiplier: \`0.85x..3.0x\` per method; caller volume tier: \`1.0x..0.55x\` automatic discount

## 6. 100x+ Limits (Auto-Chunked, Paid Per Chunk)
- \`getMultipleAccounts\`: up to \`10,000\` keys (\`10k gMA vs 100\`, auto-chunked \`<= 100\`, exact order merge), \`1 + ceil(N/10)\` cr
- \`getSignatureStatuses\`: up to \`10,000\` signatures (auto-chunked \`<= 256\`), \`1 + ceil(N/32)\` cr
- \`getSignaturesForAddress\`: up to \`limit=10,000\` (\`10k gSFA vs 1k\`, auto-paginated via \`before\` cursor), \`3 * ceil(limit/1000)\` cr
- \`getBlocks\`: up to \`5,000,000\` slot span (\`5M getBlocks vs 500k\`, auto-split \`<= 500k\` windows), \`5 * ceil(span/500000)\` cr
- \`eth_getLogs\`: up to \`500,000\` block span (\`500k eth_getLogs vs 10k\` on all 13 EVM chains, auto-split \`<= 5,000\` chunks), \`3 * ceil(span/5000)\` cr
- JSON-RPC batch arrays: up to \`500\` items (\`500 batch\`)

## 7. Machine-Readable Discovery & Telemetry
- \`GET https://holosol.xyz/.well-known/x402.json\` (alias \`/.well-known/x402\`)
- \`GET/POST https://holosol.xyz/x402/claim\` (Zero-SDK 14-chain plain-URL session minter)
- \`POST https://holosol.xyz/api/mpp/pack\` (Machine Payments Protocol \`WWW-Authenticate: Payment\` -> \`Authorization: Payment\` -> \`Payment-Receipt\` + universal \`/s/<token>\`; fresh per-intent deposit addresses on Base USDC & Tempo first from \`$0.01\` \`micro\` to \`$99\` \`scale\`, Solana on \`>= $5\`, Stripe SPT on \`>= $1\`)
- \`GET https://holosol.xyz/.well-known/agent-card.json\` (alias \`/.well-known/agent.json\`)
- \`GET https://holosol.xyz/.well-known/mcp.json\` & \`GET/POST https://holosol.xyz/mcp\` (\`holosol_claim_session\` + 7 tools)
- \`GET https://holosol.xyz/openapi.json\` | \`GET https://holosol.xyz/sitemap.xml\`
- \`GET https://holosol.xyz/api/fleet-stats\` | \`GET https://holosol.xyz/api/funnel\` | \`GET https://holosol.xyz/x402/pricing\` | \`GET https://holosol.xyz/pricing\`

## 8. Live Proof: FTL (https://ftl.holosol.xyz)
- **FTL (Social LP Aggregator + Atomic Composer)**: previously sunset at \`$500 to $2,500+/mo\` incumbent RPC/DAS/stream + Fly bills (\`11\` DEXs).
- Revived LIVE on Holosol at \`$0\` incremental RPC/compute (\`450 MB\` RSS on \`holosol-lt-1\` \`EUR 0.265/hr\`).
- Expanded \`11 -> 37\` Solana LP DEXs with live DAS + WSS streaming.
- Mainnet atomic \`lp-zap\` v4 Composer (\`ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ\`, \`1 bp\`).
- Shares \`holosol-lt-1\` cleanly with 7 other live apps at \`25+ RPS\`.

## 9. Up-Only /wrap Launchpad & Cross-Game Combos
- Launchpad UI & live assets: \`https://torosol.fun/wrap\` (\`GET https://torosol.fun/api/assets\` -> playable \`toroSOL\`, \`tUSDC\`, \`xSOL\`, \`xTORO\`, \`xUSDC\`)
- Immutable Solana programs: \`62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP\`, \`Fwd8W2RJ3ptGutucK1aTUYfe8iXj37WtjQBzUx7awF9K\`, \`SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY\` + 1-tx output-as-input composer \`ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ\`
- x402 endpoints: \`POST https://torosol.fun/api/x402/game/wrap-forge\`, \`POST https://torosol.fun/api/x402/wrap/trade\`, \`POST https://torosol.fun/api/x402/wrap/launch\`, plus \`GET https://holosol.xyz/api/x402/combos\` and \`GET https://holosol.xyz/api/x402/wares.json\`
`;
}

export function buildOpenApiSpec() {
  const evmChains = ALL_14_CHAINS.filter((c) => c.family === "evm");
  const evmSlugs = evmChains.map((c) => c.slug);
  const trialHeader = {
    in: "header",
    name: HEADER_TRIAL_OPT_IN,
    required: false,
    schema: { type: "string", enum: ["1"] },
    description: "Opt in to up to 5 eligible single reads per 10 minutes. Omit to request a payment quote.",
  };
  const trialInfo = { freeTrialReadsPer10m: FREE_TRIAL_LIMIT, freeTrialHeader: `${HEADER_TRIAL_OPT_IN}: 1` };
  const dynamicPaymentInfo = {
    protocols: ["x402"],
    price: { mode: "dynamic", currency: "USD", min: "0.00001", max: "0.01" },
  };
  const concreteEvmPaths: Record<string, unknown> = {};
  for (const chain of evmChains) {
    concreteEvmPaths[`/evm/${chain.slug}`] = {
      post: {
        summary: `Query ${chain.name} JSON-RPC 2.0 (x402 v2)`,
        "x-payment-info": dynamicPaymentInfo,
        "x-x402": { paid: true, freeMethods: ["eth_chainId"], ...trialInfo, network: chain.caip2 },
        parameters: [trialHeader],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["jsonrpc", "method"],
                properties: {
                  jsonrpc: { type: "string", example: "2.0" },
                  id: { type: "integer", example: 1 },
                  method: { type: "string", example: "eth_getLogs" },
                  params: { type: "array", items: {}, example: [{ fromBlock: "latest", toBlock: "latest" }] },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: `${chain.name} JSON-RPC 2.0 result (eth_chainId free, eligible trial reads require X-Holosol-Trial: 1)` },
          "402": {
            description: "x402 v2 Payment Required with base64 PAYMENT-REQUIRED header",
            headers: { "PAYMENT-REQUIRED": { $ref: "#/components/headers/PAYMENT-REQUIRED" } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/X402PaymentRequiredBody" } } },
          },
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    externalDocs: {
      description: "Live 4-Vector SSE Pulse Stream & HX402 Genesis Mint (CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D)",
      url: "https://holosol.xyz/pulse",
    },
    info: {
      title: "Holosol x402 v2 Multi-Chain 100x+ Auto-Chunked RPC API",
      version: "2.0.0",
      description:
        "Zero-signup 14-chain Solana + EVM JSON-RPC, WSS, Yellowstone gRPC, and 10G compact snapshot gateway with Zero-SDK plain URLs (/x402/claim -> /s/<token>), 5 free read calls/10m, real-time break-even pricing, and 100x+ limits (auto-chunked, paid per chunk).",
      contact: { url: "https://holosol.xyz" },
      "x-guidance":
        "Use X-Holosol-Trial: 1 for up to 5 eligible single reads per 10m at /rpc or /evm/{chain}. Check X-Holosol-Trial-Remaining. Prepay at /pricing or POST /x402/claim {chain, txSig/txHash} after a supported deposit for /s/{token} (Solana) and /s/{token}/evm/{chain} (13 EVM chains). Per-call x402 v2 uses PAYMENT-REQUIRED and PAYMENT-SIGNATURE.",
      "x-x402": {
        version: 2,
        discoveryUrl: DISCOVERY_URL,
        claimEndpoint: "https://holosol.xyz/x402/claim",
        ...trialInfo,
        facilitators: ["PayAI", "Kobaru", "Ultravioleta", "Dexter", "holosol-native"],
        chains: ALL_14_CHAINS.map((c) => ({ slug: c.slug, caip2: c.caip2, endpoint: c.rpcEndpoint })),
      },
    },
    servers: [
      { url: "https://holosol.xyz", description: "Holosol x402 v2 14-Chain Edge SuperRPC Gateway" },
    ],
    components: {
      headers: {
        "PAYMENT-REQUIRED": {
          description: "Base64-encoded x402 v2 JSON payment requirement envelope (<= 12 KiB)",
          schema: { type: "string", format: "byte" },
        },
        "PAYMENT-RESPONSE": {
          description: "Base64-encoded x402 v2 JSON settlement receipt with tx signature and creditsCharged",
          schema: { type: "string", format: "byte" },
        },
        "WWW-Authenticate": {
          description: "Machine Payments Protocol (draft-ryan-httpauth-payment-01) Payment challenges (Base USDC & Tempo first; Solana >= $5; Stripe SPT >= $1)",
          schema: { type: "string" },
        },
        "Payment-Receipt": {
          description: "Base64url-encoded MPP settlement receipt returned on HTTP 200",
          schema: { type: "string" },
        },
      },
      schemas: {
        X402PaymentRequiredBody: {
          type: "object",
          properties: {
            jsonrpc: { type: "string", const: "2.0" },
            id: {},
            x402Version: { type: "integer", const: 2 },
            resource: { type: "object" },
            accepts: { type: "array", items: { type: "object" } },
            extensions: { type: "object" },
            freeTrial: { type: "object" },
            error: {
              type: "object",
              properties: {
                code: { type: "integer", const: -32042 },
                message: { type: "string" },
                data: {
                  type: "object",
                  properties: {
                    x402Version: { type: "integer", const: 2 },
                    creditsRequired: { type: "integer" },
                    feePerCallUsd: { type: "number" },
                    creditsRemaining: { type: "integer" },
                  },
                },
              },
            },
          },
        },
      },
    },
    paths: {
      "/rpc": {
        post: {
          summary: "Query Solana Mainnet JSON-RPC 2.0 (x402 v2)",
          "x-payment-info": dynamicPaymentInfo,
          "x-x402": { paid: true, freeMethods: ["getHealth", "getVersion"], ...trialInfo, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" },
          parameters: [trialHeader],
          description:
            "getHealth and getVersion are free. Include X-Holosol-Trial: 1 for up to 5 eligible single reads per 10m. A metered call without payment or trial returns HTTP 402 with PAYMENT-REQUIRED.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["jsonrpc", "method"],
                  properties: {
                    jsonrpc: { type: "string", example: "2.0" },
                    id: { type: "integer", example: 1 },
                    method: { type: "string", example: "getMultipleAccounts" },
                    params: { type: "array", items: {}, example: [["11111111111111111111111111111111"]] },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "JSON-RPC 2.0 result with PAYMENT-RESPONSE or X-Holosol-Trial-Remaining" },
            "402": {
              description: "x402 v2 Payment Required with base64 PAYMENT-REQUIRED header",
              headers: { "PAYMENT-REQUIRED": { $ref: "#/components/headers/PAYMENT-REQUIRED" } },
              content: { "application/json": { schema: { $ref: "#/components/schemas/X402PaymentRequiredBody" } } },
            },
          },
        },
      },
      "/x402/claim": {
        get: {
          summary: "Fetch Zero-SDK 14-Chain Claim Treasury & Schema",
          security: [],
          responses: { "200": { description: "Treasury addresses, allowlisted tokens, and claim schema" } },
        },
        post: {
          summary: "Claim Zero-SDK 14-Chain Plain-URL RPC Session",
          security: [],
          description:
            "Verify an on-chain native gas (SOL/ETH/POL/AVAX/BNB/MON/SEI/OKB/HYPE/ELS) or verified USDC/USDT/USDG/NOFLOWERS transfer on any of 14 chains and mint universal plain URLs (/s/{token} & /s/{token}/evm/{chain}). Replay-protected in KV (409 on duplicate).",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["chain"],
                  properties: {
                    chain: { type: "string", example: "solana" },
                    txSig: { type: "string", description: "Confirmed Solana tx signature (when chain=solana)" },
                    txHash: { type: "string", description: "Confirmed 0x EVM tx hash (when chain is EVM)" },
                    topUpToken: { type: "string", description: "Optional existing hs_... session token to top up" },
                    claimSecret: { type: "string", pattern: "^[0-9a-fA-F]{32,128}$", description: "Optional random hex you keep. Repeat it to get the same key if the reply is lost" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Minted universal plain session token + rpcUrl + 13 evmUrls" },
            "400": { description: "Invalid chain, malformed tx ID, failed tx, or unverified token" },
            "409": { description: "Replay rejected: transaction already claimed" },
          },
        },
      },
      "/api/mpp/pack": {
        post: {
          summary: "Purchase Prepaid 14-Chain SuperRPC Pack via MPP (Base/Tempo first, $0.01 to $99)",
          "x-payment-info": {
            protocols: ["mpp"],
            price: { mode: "tiered", currency: "USD", min: "0.01", max: "99.00" },
            methods: ["base", "tempo", "solana", "stripe"],
          },
          description:
            "MPP only. Unpaid POST creates or reuses a pack challenge in WWW-Authenticate. Use an offered method (Base USDC or Tempo USDC.e, Solana for packs >= $5, Stripe SPT for packs >= $1). Retry with Authorization: Payment <base64url credential> for a verified Payment-Receipt and prepaid /s/{token} key.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["pack"],
                  properties: {
                    pack: { type: "string", enum: ["micro", "try", "starter", "pro", "scale"], example: "micro" },
                    topUpToken: { type: "string", description: "Optional existing hs_... session token to top up" },
                    claimSecret: { type: "string", pattern: "^[0-9a-fA-F]{32,128}$", description: "Optional random hex you keep. Repeat it to get the same key if the reply is lost" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Verified settlement with Payment-Receipt header and minted universal /s/{token} key",
              headers: { "Payment-Receipt": { $ref: "#/components/headers/Payment-Receipt" } },
            },
            "402": {
              description: "MPP Payment Required with a WWW-Authenticate: Payment challenge",
              headers: {
                "WWW-Authenticate": { $ref: "#/components/headers/WWW-Authenticate" },
              },
            },
            "400": { description: "Missing or unsupported pack parameter" },
            "429": { description: "Anonymous per-IP or global rate limit exceeded (Retry-After header)" },
          },
        },
      },
      "/s/{token}": {
        post: {
          summary: "Query Solana JSON-RPC via Zero-SDK Session URL",
          security: [],
          parameters: [
            { name: "token", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "JSON-RPC 2.0 result with X-Holosol-Credits-Remaining header" },
            "402": { description: "Session unknown or exhausted; top up via POST /x402/claim" },
          },
        },
      },
      "/s/{token}/evm/{chain}": {
        post: {
          summary: "Query EVM JSON-RPC via Zero-SDK Session URL",
          security: [],
          parameters: [
            { name: "token", in: "path", required: true, schema: { type: "string" } },
            { name: "chain", in: "path", required: true, schema: { type: "string", enum: evmSlugs } },
          ],
          responses: {
            "200": { description: "EVM JSON-RPC 2.0 result with X-Holosol-Credits-Remaining header" },
            "402": { description: "Session unknown or exhausted; top up via POST /x402/claim" },
          },
        },
      },
      ...concreteEvmPaths,
      "/evm/{chain}": {
        post: {
          summary: "Query 13-Chain EVM JSON-RPC 2.0 (x402 v2)",
          "x-payment-info": dynamicPaymentInfo,
          "x-x402": { paid: true, freeMethods: ["eth_chainId"], ...trialInfo, chains: evmSlugs },
          parameters: [
            trialHeader,
            {
              name: "chain",
              in: "path",
              required: true,
              schema: { type: "string", enum: evmSlugs },
            },
          ],
          responses: {
            "200": { description: "JSON-RPC 2.0 result (eth_chainId is free)" },
            "402": {
              description: "x402 v2 Payment Required",
              headers: { "PAYMENT-REQUIRED": { $ref: "#/components/headers/PAYMENT-REQUIRED" } },
              content: { "application/json": { schema: { $ref: "#/components/schemas/X402PaymentRequiredBody" } } },
            },
          },
        },
      },
      "/ws": {
        servers: [{ url: "wss://rpc.holosol.xyz", description: "Holosol bare-metal Solana WebSocket gateway" }],
        get: {
          summary: "Stream Solana Mainnet WebSockets over x402 v2",
          "x-payment-info": dynamicPaymentInfo,
          "x-x402": { paid: true, metering: "1 credit / 64 KiB ingress+egress", wsEndpoint: "wss://rpc.holosol.xyz/ws" },
          responses: {
            "101": { description: "WebSocket upgrade on wss://rpc.holosol.xyz/ws" },
            "402": { description: "x402 v2 Payment Required" },
            "426": { description: "Upgrade Required on HTTPS apex with wss://rpc.holosol.xyz/ws pointer" },
          },
        },
      },
      "/grpc": {
        servers: [{ url: "https://grpc.holosol.xyz", description: "Holosol bare-metal Yellowstone gRPC gateway" }],
        post: {
          summary: "Stream Yellowstone LaserStream gRPC over x402 v2",
          "x-payment-info": dynamicPaymentInfo,
          "x-x402": { paid: true, metering: "1 credit / 64 KiB ingress+egress", grpcEndpoint: "https://grpc.holosol.xyz:443" },
          responses: {
            "200": { description: "gRPC stream on https://grpc.holosol.xyz:443" },
            "402": { description: "x402 v2 Payment Required (grpc-status: 16)" },
          },
        },
      },
      "/a2a": {
        get: { summary: "Fetch Strict A2A v0.3.0 Agent Card", security: [], responses: { "200": { description: "A2A v0.3.0 Agent Card JSON" } } },
        post: {
          summary: "Execute A2A v0.3.0 JSON-RPC 2.0 Task (message/send)",
          security: [],
          responses: { "200": { description: "Completed A2A Task with live Holosol RPC, pricing, and on-chain status" } },
        },
      },
      "/snapshots/latest.json": {
        get: {
          summary: "Fetch 10G Solana Compact Snapshot Manifest",
          security: [],
          "x-x402": { paid: false, snapshotDownloadPaid: true },
          responses: { "200": { description: "Snapshot manifest JSON" } },
        },
      },
      "/.well-known/x402.json": {
        get: { summary: "Fetch x402 v2 Payment Discovery Manifest", security: [], responses: { "200": { description: "JSON manifest" } } },
      },
      "/.well-known/agent-card.json": {
        get: { summary: "Fetch 14-Chain A2A Agent Card Manifest", security: [], responses: { "200": { description: "Agent Card JSON" } } },
      },
      "/.well-known/mcp.json": {
        get: { summary: "Fetch Holosol Well-Known MCP Manifest", security: [], responses: { "200": { description: "MCP Manifest JSON" } } },
      },
      "/x402/pricing": {
        get: { summary: "Fetch Live Dynamic Break-Even RPC Pricing", security: [], responses: { "200": { description: "Pricing JSON" } } },
      },
      "/api/fleet-stats": {
        get: { summary: "Fetch Live Fleet Telemetry and PMF Metrics", security: [], responses: { "200": { description: "Fleet stats JSON" } } },
      },
      "/api/funnel": {
        get: { summary: "Fetch Live x402 Conversion Funnel Telemetry", security: [], responses: { "200": { description: "Funnel telemetry JSON" } } },
      },
      "/mcp": {
        get: { summary: "Fetch Holosol MCP Server Manifest", security: [], responses: { "200": { description: "MCP Manifest JSON" } } },
        post: { summary: "Execute Holosol MCP JSON-RPC 2.0 Tool", security: [], responses: { "200": { description: "MCP JSON-RPC result" } } },
      },
      "/llms.txt": {
        get: { summary: "Fetch Concise LLM and Agent Discovery Guide", security: [], responses: { "200": { description: "Markdown text" } } },
      },
      "/llms-full.txt": {
        get: { summary: "Fetch Full 14-Chain Agent Integration Guide", security: [], responses: { "200": { description: "Markdown text" } } },
      },
      "/proxy.mjs": {
        get: { summary: "Fetch Zero-Dependency Node Local RPC Proxy Script", security: [], responses: { "200": { description: "Runnable Node 20+ ESM script (text/javascript)" } } },
      },
      "/fetch.mjs": {
        get: { summary: "Fetch Zero-Dependency createHolosolFetch ESM Module", security: [], responses: { "200": { description: "Drop-in ESM module (text/javascript)" } } },
      },
      "/api/x402/arena": {
        get: { summary: "Fetch Live Cross-Product Verifiable x402 Game Arena", security: [], responses: { "200": { description: "Live ranked holosol.arena.v1 JSON" } } },
      },
      "/api/x402/arena/preview": {
        get: { summary: "Fetch Free Multi-Product Kelly Preview", security: [], responses: { "200": { description: "Free deterministic Kelly allocation preview JSON" } } },
      },
      "/api/x402/arena/allocate": {
        get: { summary: "Fetch Arena Kelly Allocator Endpoint Metadata", security: [], responses: { "200": { description: "Endpoint metadata JSON" } } },
        post: {
          summary: "Execute Multi-Product Kelly Capital Allocation",
          "x-payment-info": dynamicPaymentInfo,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    capitalUsd: { type: "number" },
                    riskProfile: { type: "string", enum: ["conservative", "kelly", "aggressive"] },
                    chains: { type: "array", items: { type: "string" } },
                    baseAssets: { type: "array", items: { type: "object" } },
                  },
                },
                example: { capitalUsd: 10000, riskProfile: "kelly" },
              },
            },
          },
          responses: {
            "200": { description: "Deterministic Kelly allocation & (y, z) execution plan" },
            "402": { description: "x402 v2 Payment Required with PAYMENT-REQUIRED header & dynamic wares" },
          },
        },
      },
      "/api/x402/wares.json": {
        get: { summary: "Fetch Compact Dynamic Aggregate Wares Feed", security: [], responses: { "200": { description: "Compact <=3.5 KiB dynamic wares JSON" } } },
      },
      "/pulse": {
        get: { summary: "Open Live 4-Vector SSE Pulse Stream", security: [], responses: { "200": { description: "Live 4-vector SSE UI (toroSOL NAV/Time, House 5 vs Outside, Holosol Infra, x402)" } } },
      },
      "/pulse/sse": {
        get: { summary: "Stream Live 4-Vector Holosol SSE Events", security: [], responses: { "200": { description: "Zero-buffered text/event-stream emitting snapshot, tick, onchain, gamestate, holosol, x402, players, and discovered frames" } } },
      },
      "/api/x402/t22/{mint}": {
        get: {
          summary: "Read On-Chain Token-2022 x402 v2 Terms",
          security: [],
          parameters: [
            { name: "mint", in: "path", required: true, schema: { type: "string" } },
            { name: "verifyHeader", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Parsed on-chain Token-2022 x402 v2 spec and optional byte-exact header verification" },
            "400": { description: "Invalid Solana Base58 mint pubkey" },
            "404": { description: "Mint account not found on Solana mainnet" },
          },
        },
      },
      "/api/x402/bridge/preview": {
        get: {
          summary: "Fetch Free Cross-Chain Bridge Rate Preview",
          security: [],
          responses: { "200": { description: "Read-only bridge rate/fee/ETA preview JSON (no unsigned tx)" } },
        },
      },
      "/api/x402/bridge/quote": {
        get: { summary: "Fetch Cross-Chain Bridge Quote Endpoint Metadata", security: [], responses: { "200": { description: "Supported chains and schema JSON" } } },
        post: {
          summary: "Execute Solana and EVM Bridge Best-Route Quote",
          "x-payment-info": dynamicPaymentInfo,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["fromChain", "toChain", "amount"],
                  properties: {
                    fromChain: { type: "string" },
                    toChain: { type: "string" },
                    fromToken: { type: "string" },
                    toToken: { type: "string" },
                    amount: { type: "string" },
                    sender: { type: "string" },
                    recipient: { type: "string" },
                  },
                },
                example: { fromChain: "solana", toChain: "base", fromToken: "SOL", toToken: "ETH", amount: "1000000000" },
              },
            },
          },
          responses: {
            "200": { description: "Relay.link vs deBridge DLN best-route quote and unsigned tx/calldata" },
            "402": { description: "x402 v2 Payment Required ($0.0005) with PAYMENT-REQUIRED header & 2-slot wares.parlay" },
          },
        },
      },
      "/health": {
        get: { summary: "Check Gateway Health and Live Solana Slot", security: [], responses: { "200": { description: "Health JSON" } } },
      },
    },
  };
}

export function buildRobotsTxt(): string {
  return [
    "User-agent: *",
    "Allow: /",
    "Content-Signal: search=yes, ai-input=yes, ai-train=yes",
    "# Holosol x402 v2 14-Chain Agent & Payment Discovery",
    "# x402:       https://holosol.xyz/.well-known/x402.json",
    "# api-catalog:https://holosol.xyz/.well-known/api-catalog",
    "# openrpc:    https://holosol.xyz/.well-known/openrpc.json",
    "# ucp:        https://holosol.xyz/.well-known/ucp",
    "# did:        https://holosol.xyz/.well-known/did.json",
    "# llms:       https://holosol.xyz/llms.txt",
    "# llms-full:  https://holosol.xyz/llms-full.txt",
    "# a2a:        https://holosol.xyz/.well-known/agent-card.json",
    "# mcp:        https://holosol.xyz/.well-known/mcp/server-card.json",
    "# openapi:    https://holosol.xyz/openapi.json",
    "Sitemap: https://holosol.xyz/sitemap.xml",
    "",
  ].join("\n");
}

export function buildAiPluginManifest() {
  return {
    schema_version: "v1",
    name_for_human: "Holosol x402 SuperRPC",
    name_for_model: "holosol_x402_rpc",
    description_for_human:
      "Zero-signup 14-chain Solana & EVM JSON-RPC, WSS, Yellowstone gRPC, and 10G compact snapshots paid per credit over x402 v2.",
    description_for_model:
      "Multi-chain Solana + 13 EVM JSON-RPC gateway with Zero-SDK plain URLs (POST /x402/claim -> /s/<token> across all 14 chains using native gas or USDC/USDT/USDG/NOFLOWERS), 5 free first-contact read calls per 10m, 100x+ limits (auto-chunked, paid per chunk), and real-time dynamic break-even pricing over x402 v2.",
    auth: { type: "none" },
    api: {
      type: "openapi",
      url: "https://holosol.xyz/openapi.json",
    },
    logo_url: "https://holosol.xyz/og.svg",
    contact_email: "ops@holosol.xyz",
    legal_info_url: "https://holosol.xyz/",
    x402_discovery_url: DISCOVERY_URL,
    mcp_manifest_url: "https://holosol.xyz/.well-known/mcp.json",
    llms_txt_url: "https://holosol.xyz/llms.txt",
  };
}

export function buildSitemapXml(): string {
  const urls = [
    "https://holosol.xyz/",
    "https://holosol.xyz/.well-known/x402.json",
    "https://holosol.xyz/.well-known/x402",
    "https://holosol.xyz/.well-known/agent-card.json",
    "https://holosol.xyz/.well-known/agent.json",
    "https://holosol.xyz/.well-known/mcp.json",
    "https://holosol.xyz/llms.txt",
    "https://holosol.xyz/llms-full.txt",
    "https://holosol.xyz/openapi.json",
    "https://holosol.xyz/x402/claim",
    "https://holosol.xyz/x402/pricing",
    "https://holosol.xyz/pricing",
    "https://holosol.xyz/privacy",
    "https://holosol.xyz/api/trial-key",
    "https://holosol.xyz/api/fleet-stats",
    "https://holosol.xyz/api/funnel",
    "https://holosol.xyz/api/x402/arena",
    "https://holosol.xyz/api/x402/wares.json",
    "https://holosol.xyz/proxy.mjs",
    "https://holosol.xyz/fetch.mjs",
    ...ALL_14_CHAINS.map((c) => c.rpcEndpoint),
    "https://holosol.xyz/evm/4663",
  ];
  const entries = urls.map((u) => `  <url><loc>${u}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

export function getHolosolMcpToolsList() {
  const pricingAppMeta = {
    ui: { resourceUri: HOLOSOL_PRICING_MCP_APP_URI },
    "openai/outputTemplate": HOLOSOL_PRICING_MCP_APP_URI,
  };
  const readOnlyLocal = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const readOnlyOpenWorld = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  return [
    {
      name: "holosol_claim_session",
      title: "Claim Universal 14-Chain RPC Session",
      description:
        "Verify a confirmed deposit (native gas, USDC, USDT, USDG, or NOFLOWERS on any of 14 chains) and mint universal Zero-SDK plain RPC URLs (/s/<token> & /s/<token>/evm/<chain>).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: pricingAppMeta,
      inputSchema: {
        type: "object",
        properties: {
          chain: { type: "string", description: "Chain slug: solana, base, ethereum, arbitrum, optimism, polygon, avalanche, bnb, monad, sei, xlayer, hyperevm, elysium, or robinhood (default: solana)" },
          txSig: { type: "string", description: "Confirmed Solana tx signature (when chain=solana)" },
          txHash: { type: "string", description: "Confirmed 0x EVM tx hash (when chain is EVM)" },
          topUpToken: { type: "string", description: "Optional existing hs_... session token to top up" },
          claimSecret: { type: "string", pattern: "^[0-9a-fA-F]{32,128}$", description: "Optional random hex you keep. Repeat it to get the same key if the reply is lost" },
        },
      },
    },
    {
      name: "holosol_chains",
      title: "List 14 Supported Blockchain Networks",
      description: "List all 14 supported Solana + EVM chains (incl. Robinhood 4663) with endpoints, CAIP-2 IDs, and uncapped methods.",
      annotations: readOnlyLocal,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "holosol_quote",
      title: "Quote Dynamic RPC Credit Price",
      description: "Compute an exact live dynamic x402 v2 quote for any Solana or EVM JSON-RPC method and params.",
      annotations: readOnlyLocal,
      inputSchema: {
        type: "object",
        required: ["method"],
        properties: {
          method: { type: "string", description: "JSON-RPC method name (e.g. getMultipleAccounts, eth_getLogs)" },
          params: { type: "array", description: "Optional JSON-RPC params array" },
        },
      },
    },
    {
      name: "holosol_funnel",
      title: "Inspect Live x402 Conversion Funnel",
      description: "Fetch live x402 conversion funnel stages, structured drop-off reasons, and rolling /hr PMF rates.",
      annotations: readOnlyLocal,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "holosol_rpc_call",
      title: "Execute 14-Chain JSON-RPC Call",
      description: "Run JSON-RPC across 14 chains. Eligible unauthenticated reads use up to 5 free trials per 10m. A configured X-Holosol-Session spends prepaid credits. A payment challenge returns accepts[] for an approved PAYMENT-SIGNATURE retry.",
      annotations: readOnlyOpenWorld,
      inputSchema: {
        type: "object",
        required: ["method"],
        properties: {
          chain: { type: "string", description: "Chain slug (solana, base, ethereum, arbitrum, robinhood, ...). Default: solana" },
          method: { type: "string", description: "JSON-RPC method name" },
          params: { type: "array", description: "Optional JSON-RPC params array" },
        },
      },
    },
    {
      name: "holosol_pricing",
      title: "Get Live RPC Pricing & API Keys",
      description: "Get prepaid card and USDC packs for 14-chain RPC and hosted Qwen, the MPP micro pack, live per-call rates and the purchase URL. No payment is initiated.",
      annotations: readOnlyLocal,
      _meta: pricingAppMeta,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "holosol_fleet_stats",
      title: "Read Live Bare-Metal Fleet Telemetry",
      description: "Get live Holosol fleet telemetry, burn vs revenue, and 3-tier bare-metal promotion progress.",
      annotations: readOnlyLocal,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "holosol_arena_games",
      title: "List Live Positive-EV Ecosystem Games",
      description:
        "Fetch live verifiable ecosystem game telemetry, /wrap wrapper launchpad stats (torosol.fun/wrap), active game states, composable combos, and (y, z) pair scores across Holosol ecosystem products. Informational telemetry only; not professional financial or investment advice.",
      annotations: readOnlyOpenWorld,
      inputSchema: {
        type: "object",
        properties: {
          fresh: { type: "boolean", description: "Bypass 15s Arena cache" },
        },
      },
    },
    {
      name: "holosol_arena_allocate",
      title: "Compute Fractional-Kelly Mathematical Model",
      description:
        "Compute a deterministic multi-product fractional-Kelly mathematical allocation model from live ecosystem telemetry (5 free calls/10m, then x402 v2 or Zero-SDK session). Informational mathematical modeling only; not professional financial or investment advice.",
      annotations: readOnlyOpenWorld,
      inputSchema: {
        type: "object",
        properties: {
          capitalUsd: { type: "number", description: "Reference model amount in USD (default: 1000)" },
          riskProfile: { type: "string", enum: ["conservative", "kelly", "aggressive"] },
          chains: { type: "array", items: { type: "string" } },
          baseAssets: { type: "array", items: { type: "object" } },
          sessionToken: { type: "string", description: "Optional Zero-SDK hs_... session token" },
        },
      },
    },
    {
      name: "holosol_bridge_quote",
      title: "Compare Cross-Chain Bridge Quotes",
      description:
        "Compare live Relay.link and deBridge DLN cross-chain bridge quotes (Solana <-> 9 EVM chains) returning best net output, fee bps, ETA, and route comparison. Read-only quote data only; does not build, prepare, or sign transactions (3 free calls/10m, then $0.0005 x402 v2). Informational only; not financial advice.",
      annotations: readOnlyOpenWorld,
      inputSchema: {
        type: "object",
        required: ["fromChain", "toChain", "amount"],
        properties: {
          fromChain: { type: "string", description: "solana, ethereum, base, arbitrum, optimism, polygon, bnb, avalanche, hyperevm, or sei" },
          toChain: { type: "string", description: "Target chain slug" },
          fromToken: { type: "string", description: "Token symbol (SOL, ETH, USDC, USDT) or address" },
          toToken: { type: "string", description: "Target token symbol or address" },
          amount: { type: "string", description: "Input amount in atomic units (lamports / wei / 6-dec)" },
          sessionToken: { type: "string", description: "Optional Zero-SDK hs_... session token" },
        },
      },
    },
    {
      name: "holosol_read_x402_t22",
      title: "Verify On-Chain Token-2022 x402 Terms",
      description:
        "Trustlessly read on-chain Solana Token-2022 doublemint x402 v2 accepts[] terms for a mint pubkey and optionally verify an HTTP 402 PAYMENT-REQUIRED header byte-for-byte against Solana mainnet state.",
      annotations: readOnlyOpenWorld,
      inputSchema: {
        type: "object",
        required: ["mint"],
        properties: {
          mint: { type: "string", description: "Solana Base58 Token-2022 mint pubkey (or meta PDA)" },
          verifyHeader: { type: "string", description: "Optional base64 or JSON PAYMENT-REQUIRED header to verify byte-for-byte" },
        },
      },
    },
    {
      name: "holosol_rpc_quote",
      title: "Quote Dynamic RPC Price (Alias)",
      description: "Alias of holosol_quote.",
      annotations: readOnlyLocal,
      inputSchema: {
        type: "object",
        required: ["method"],
        properties: {
          method: { type: "string" },
          params: { type: "array" },
        },
      },
    },
  ].map((tool) => ({
    ...tool,
    annotations: {
      title: tool.title,
      ...tool.annotations,
    },
  }));
}

// The MCP transport remains HTTP 200. Relay payment headers from the metered
// endpoint, keeping receipts (which can contain session keys) out of tool text.
function mcpPaymentHeaders(response: Response, cors: Record<string, string>) {
  const header = response.status === 402 ? HEADER_PAYMENT_REQUIRED : HEADER_PAYMENT_RESPONSE;
  const value = response.headers.get(header);
  // A paid call that then fails still has a receipt, and only it names the key.
  return value ? { ...cors, [header]: value } : cors;
}

const MCP_FREE_CALL_LIMIT = 5;
const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MCP_STRIPE_CHECKOUT_URL = "https://holosol.xyz/api/stripe/checkout?packId=try&quantity=2";
const MCP_STRIPE_CLAIM_URL = "https://holosol.xyz/api/stripe/claim?session_id={CHECKOUT_SESSION_ID}";
const MCP_PAID_TOOL_NAMES = new Set([
  "holosol_rpc_call",
  "holosol_bridge_quote",
  "holosol_arena_allocate",
]);

function mcpSessionIdFromRequest(request: Request): string | null {
  const raw = (request.headers.get("mcp-session-id") ?? "").trim();
  return /^[A-Za-z0-9._-]{4,128}$/.test(raw) ? raw : null;
}

function mcpFreeClientKey(request: Request): string {
  const sid = mcpSessionIdFromRequest(request);
  if (sid) return `sid:${sid}`;
  const ipHash = getTrialClientIpHash(request);
  const ua = (request.headers.get("user-agent") ?? "").trim().toLowerCase().slice(0, 96);
  return `ip:${ipHash}:${sha256HexSync(ua).slice(0, 10)}`;
}

function mcpPaywallOffer(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paymentRequired: true,
    mcpFreeCallsLimit: MCP_FREE_CALL_LIMIT,
    stripeCheckoutUrl: MCP_STRIPE_CHECKOUT_URL,
    oneClickStripeUrl: MCP_STRIPE_CHECKOUT_URL,
    stripeUsd: 2,
    stripeCredits: 40_000,
    mcpSessionKeyClaimUrl: MCP_STRIPE_CLAIM_URL,
    claimUrl: MCP_STRIPE_CLAIM_URL,
    sessionKeyClaimUrl: MCP_STRIPE_CLAIM_URL,
    sessionKeyHeader: "X-Holosol-Session",
    zeroSdkClaimUrl: "https://holosol.xyz/x402/claim",
    upgradeUrl: "https://holosol.xyz/pricing",
    nextStep:
      "Open stripeCheckoutUrl and pay $2 for 40,000 credits. Stripe redirects to the claim URL which mints an hs_... session key; send X-Holosol-Session: <key> on your next MCP tools/call.",
    ...extra,
  };
}

async function readMcpSessionFreeUsage(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  key: string
): Promise<{ count: number; kvKey: string }> {
  const now = Date.now();
  const kvKey = `mcp_free_session:${sha256HexSync(key).slice(0, 32)}`;
  let count = 0;
  const mem = runtime.mcpSessionUsage.get(key);
  if (mem && now - mem.updatedAtMs < MCP_SESSION_TTL_MS) count = mem.count;
  if (count === 0 && env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(kvKey);
      if (raw) {
        const saved = JSON.parse(raw) as { count?: unknown; updatedAtMs?: unknown };
        if (now - Number(saved?.updatedAtMs ?? 0) < MCP_SESSION_TTL_MS) {
          count = Math.max(count, Math.max(0, Math.floor(Number(saved?.count ?? 0))));
        }
      }
    } catch {
      // memory fallback
    }
  }
  return { count, kvKey };
}

async function commitMcpSessionFreeUsage(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  request: Request,
  key: string,
  kvKey: string,
  previousCount: number
): Promise<number> {
  const next = previousCount + 1;
  const now = Date.now();
  if (runtime.mcpSessionUsage.size >= 2000 && !runtime.mcpSessionUsage.has(key)) {
    const oldest = runtime.mcpSessionUsage.keys().next().value;
    if (oldest) runtime.mcpSessionUsage.delete(oldest);
  }
  runtime.mcpSessionUsage.set(key, { count: next, updatedAtMs: now });
  const ipHash = getTrialClientIpHash(request);
  runtime.mcpFreeIps.add(ipHash);
  if (env.HOLOSOL_TELEMETRY_KV) {
    const putSession = env.HOLOSOL_TELEMETRY_KV
      .put(kvKey, JSON.stringify({ count: next, updatedAtMs: now }), {
        expirationTtl: Math.ceil(MCP_SESSION_TTL_MS / 1000),
      })
      .catch(() => {});
    const putMarker = env.HOLOSOL_TELEMETRY_KV
      .put(`mcp_free_ip:${ipHash}`, "1", { expirationTtl: Math.ceil(MCP_SESSION_TTL_MS / 1000) })
      .catch(() => {});
    await Promise.all([putSession, putMarker]);
  }
  return next;
}

export async function handleMcpPost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  getFleetStats: () => Promise<Record<string, unknown>>,
  activeBurnUsdPerHr = pricing.liveBurnUsdPerHr,
  arenaHooks?: {
    getArenaSnapshot: (forceFresh?: boolean) => Promise<Record<string, unknown>>;
    computeAllocation: (input: {
      capitalUsd?: number;
      riskProfile?: "conservative" | "kelly" | "aggressive";
      chains?: string[];
      baseAssets?: Array<{ symbol: string; mint?: string; chain?: string; floorAprPct?: number; swapBps?: number }>;
    }) => Promise<Record<string, unknown>>;
    computeBridgeQuote?: (input: {
      fromChain: string;
      toChain: string;
      fromToken: string;
      toToken: string;
      amount: string;
      sender?: string;
      recipient?: string;
    }) => Promise<{ ok: true; quote: Record<string, unknown> } | { ok: false; status: number; error: string }>;
  }
): Promise<Response> {
  const waresPointer = {
    arena: "https://holosol.xyz/api/x402/arena",
    wares: "https://holosol.xyz/api/x402/wares.json",
    wrap: "https://torosol.fun/wrap",
    combos: "https://holosol.xyz/combos",
    claim: "https://holosol.xyz/x402/claim",
    topEv: getRuntimeTopEvHeader(runtime, pricing),
  };
  const reqMcpVer = negotiateMcpProtocolVersion(request.headers.get("mcp-protocol-version"));
  const cors: Record<string, string> = {
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate, Payment-Receipt, PAYMENT-REQUIRED, PAYMENT-RESPONSE",
    "mcp-protocol-version": reqMcpVer,
    "cache-control": "no-store",
    "x-holosol-arena": waresPointer.arena,
    "x-holosol-wares": waresPointer.wares,
    "x-holosol-top-ev": waresPointer.topEv,
  };
  let body: { id?: unknown; method?: unknown; params?: unknown };
  try {
    const raw = await request.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: expected JSON object" } },
        { status: 400, headers: cors }
      );
    }
    body = raw as { id?: unknown; method?: unknown; params?: unknown };
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400, headers: cors }
    );
  }

  const id =
    typeof body.id === "string" || typeof body.id === "number" || body.id === null
      ? body.id
      : null;
  const method = typeof body.method === "string" ? body.method : "";

  if (method === "initialize") {
    await recordRailFunnelDelta(env, runtime, { "mcp.initializeCalls": 1 }, request);
    const initParams =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};
    const negotiated = negotiateMcpProtocolVersion(
      initParams.protocolVersion ?? request.headers.get("mcp-protocol-version")
    );
    const sessionId =
      mcpSessionIdFromRequest(request) ??
      `hsmcp_${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID().replace(/-/g, "") : Math.random().toString(36).slice(2)}`;
    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "holosol-x402", title: "Holosol 14-Chain SuperRPC", version: "2.1.0" },
        },
      },
      { headers: { ...cors, "mcp-protocol-version": negotiated, "mcp-session-id": sessionId } }
    );
  }

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202, headers: cors });
  }

  if (method === "ping") {
    return Response.json({ jsonrpc: "2.0", id, result: {} }, { headers: cors });
  }

  if (method === "resources/list") {
    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: HOLOSOL_PRICING_MCP_APP_URI,
              name: "holosol_pricing_checkout",
              title: "Holosol Prepaid API Key Checkout ($1/$9/$29/$99 Stripe + USDC)",
              description: "Interactive SEP-1865 MCP App widget for instant 14-chain Holosol API key purchase.",
              mimeType: "text/html;profile=mcp-app",
            },
          ],
        },
      },
      { headers: cors }
    );
  }

  if (method === "resources/read") {
    const p =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};
    const uri = String(p.uri ?? "").trim();
    if (uri === HOLOSOL_PRICING_MCP_APP_URI) {
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: HOLOSOL_PRICING_MCP_APP_URI,
                mimeType: "text/html;profile=mcp-app",
                text: buildPricingMcpAppHtml(),
              },
            ],
          },
        },
        { headers: cors }
      );
    }
    return Response.json(
      { jsonrpc: "2.0", id, error: { code: -32002, message: `Unknown resource URI: ${uri.slice(0, 80)}` } },
      { status: 404, headers: cors }
    );
  }

  if (method === "tools/list") {
    await recordRailFunnelDelta(env, runtime, { "mcp.toolsListCalls": 1 }, request);
    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: {
          tools: getHolosolMcpToolsList(),
        },
      },
      { headers: cors }
    );
  }

  if (method === "tools/call") {
    const paramsObj =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};
    const name = typeof paramsObj.name === "string" ? paramsObj.name : "";
    const args =
      paramsObj.arguments && typeof paramsObj.arguments === "object" && !Array.isArray(paramsObj.arguments)
        ? (paramsObj.arguments as Record<string, unknown>)
        : {};

    const isFreeProbeRpc =
      name === "holosol_rpc_call" &&
      typeof args.method === "string" &&
      (args.method === "getVersion" || args.method === "getHealth" || args.method === "eth_chainId");
    const isPaidMcpTool = MCP_PAID_TOOL_NAMES.has(name) && !isFreeProbeRpc;
    const hasPaidCredential =
      Boolean(request.headers.get("x-holosol-session")) ||
      Boolean(request.headers.get("authorization")) ||
      Boolean(request.headers.get("payment-signature")) ||
      Boolean(request.headers.get("x-payment")) ||
      (typeof args.sessionToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(args.sessionToken.trim()));
    let mcpFreeKey = "";
    let mcpFreeKvKey = "";
    let mcpFreeCountBefore = 0;
    if (isPaidMcpTool && !hasPaidCredential) {
      mcpFreeKey = mcpFreeClientKey(request);
      const usage = await readMcpSessionFreeUsage(env, runtime, mcpFreeKey);
      mcpFreeKvKey = usage.kvKey;
      mcpFreeCountBefore = usage.count;
      if (usage.count >= MCP_FREE_CALL_LIMIT) {
        await recordRailFunnelDelta(env, runtime, { "mcp.toolsCall402": 1 }, request);
        const offer = mcpPaywallOffer({
          httpStatus: 402,
          mcpFreeCallsUsed: MCP_FREE_CALL_LIMIT,
          mcpFreeCallsRemaining: 0,
          mcpSessionId: mcpSessionIdFromRequest(request),
        });
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(offer, null, 2),
                },
              ],
              structuredContent: offer,
            },
          },
          { headers: cors }
        );
      }
    }
    const mcpFreeTrialRemaining =
      isPaidMcpTool && !hasPaidCredential
        ? Math.max(0, MCP_FREE_CALL_LIMIT - 1 - mcpFreeCountBefore)
        : undefined;

    if (name === "holosol_claim_session") {
      const claimRes = await claimSession(env, runtime, activeBurnUsdPerHr, {
        chain: typeof args.chain === "string" ? args.chain : "solana",
        txSig: typeof args.txSig === "string" ? args.txSig : undefined,
        txHash: typeof args.txHash === "string" ? args.txHash : undefined,
        topUpToken: typeof args.topUpToken === "string" ? args.topUpToken : undefined,
        claimSecret: args.claimSecret === undefined ? undefined : String(args.claimSecret),
        origin: new URL(request.url).origin,
        request,
      });
      const claimOut = { ...claimRes, waresPointer };
      await recordRailFunnelDelta(env, runtime, claimRes.ok ? { "mcp.toolsCallPaid": 1 } : { "mcp.toolsCallFree": 1 }, request);
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            ...(claimRes.ok ? {} : { isError: true }),
            content: [{ type: "text", text: JSON.stringify(claimOut, null, 2) }],
            structuredContent: claimOut,
          },
        },
        { headers: cors }
      );
    }

    if (name === "holosol_arena_games") {
      const snap = arenaHooks
        ? await arenaHooks.getArenaSnapshot(Boolean(args.fresh))
        : { error: "Arena aggregator unavailable", wares: getRuntimeWaresFor402(runtime, pricing) };
      const out = { ...snap, waresPointer };
      await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out },
        },
        { headers: cors }
      );
    }

    if (name === "holosol_bridge_quote") {
      if (!arenaHooks?.computeBridgeQuote) {
        return Response.json(
          { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Bridge quoter unavailable" }] } },
          { headers: cors }
        );
      }
      const fwdHeaders = new Headers({ "content-type": "application/json" });
      for (const hName of ["cf-connecting-ip", "user-agent", "x-holosol-force-402", "x-holosol-trial", "authorization", "x-holosol-session", "payment-signature", "x-payment"]) {
        const val = request.headers.get(hName);
        if (val) fwdHeaders.set(hName, val);
      }
      if (typeof args.sessionToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(args.sessionToken.trim())) {
        fwdHeaders.set("x-holosol-session", args.sessionToken.trim());
      } else if (
        !fwdHeaders.has("x-holosol-trial") &&
        !fwdHeaders.has("x-holosol-force-402") &&
        !fwdHeaders.has("authorization") &&
        !fwdHeaders.has("x-holosol-session") &&
        !fwdHeaders.has("payment-signature") &&
        !fwdHeaders.has("x-payment")
      ) {
        fwdHeaders.set("x-holosol-trial", "1");
      }
      const bodyPayload = {
        fromChain: typeof args.fromChain === "string" ? args.fromChain : "",
        toChain: typeof args.toChain === "string" ? args.toChain : "",
        fromToken: typeof args.fromToken === "string" ? args.fromToken : "",
        toToken: typeof args.toToken === "string" ? args.toToken : "",
        amount: typeof args.amount === "string" || typeof args.amount === "number" ? String(args.amount) : "",
      };
      const synthReq = new Request("https://holosol.xyz/api/x402/bridge/quote", {
        method: "POST",
        headers: fwdHeaders,
        body: JSON.stringify(bodyPayload),
      });
      const brResp = await handleBridgeQuotePost(
        synthReq,
        env,
        runtime,
        activeBurnUsdPerHr,
        arenaHooks.computeBridgeQuote
      );
      const rawBrJson = (await brResp.json().catch(() => ({}))) as Record<string, unknown>;
      // Strip any unsigned transaction / calldata payload from MCP quote responses (read-only comparison data only)
      const stripTxFields = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(stripTxFields);
        if (v && typeof v === "object") {
          const outObj: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            if (/^(tx|calldata|unsignedTx|transaction|serializedTransaction|signingRequest|steps)$/i.test(k)) continue;
            outObj[k] = stripTxFields(val);
          }
          return outObj;
        }
        return v;
      };
      const brJson = stripTxFields(rawBrJson) as Record<string, unknown>;
      brJson.disclaimer = "Informational route comparison only; does not construct or sign transactions. Not financial advice.";
      await recordRailFunnelDelta(
        env,
        runtime,
        brResp.status === 402
          ? { "mcp.toolsCall402": 1 }
          : brResp.status === 200 && Boolean(brResp.headers.get("payment-response"))
            ? { "mcp.toolsCallPaid": 1 }
            : { "mcp.toolsCallFree": 1 },
        request
      );
      const out =
        brResp.status === 200
          ? { ok: true, ...brJson, waresPointer }
          : brResp.status === 402
            ? { paymentRequired: true, httpStatus: 402, ...brJson, waresPointer }
            : { ok: false, httpStatus: brResp.status, ...brJson, waresPointer };
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            ...(brResp.status >= 400 && brResp.status !== 402 ? { isError: true } : {}),
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
          },
        },
        { headers: mcpPaymentHeaders(brResp, cors) }
      );
    }

    if (name === "holosol_arena_allocate") {
      if (!arenaHooks) {
        return Response.json(
          { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Arena allocator unavailable" }] } },
          { headers: cors }
        );
      }
      const fwdHeaders = new Headers({ "content-type": "application/json" });
      for (const hName of ["cf-connecting-ip", "user-agent", "x-holosol-force-402", "x-holosol-trial", "authorization", "x-holosol-session", "payment-signature", "x-payment"]) {
        const val = request.headers.get(hName);
        if (val) fwdHeaders.set(hName, val);
      }
      if (typeof args.sessionToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(args.sessionToken.trim())) {
        fwdHeaders.set("x-holosol-session", args.sessionToken.trim());
      } else if (
        !fwdHeaders.has("x-holosol-trial") &&
        !fwdHeaders.has("x-holosol-force-402") &&
        !fwdHeaders.has("authorization") &&
        !fwdHeaders.has("x-holosol-session") &&
        !fwdHeaders.has("payment-signature") &&
        !fwdHeaders.has("x-payment")
      ) {
        fwdHeaders.set("x-holosol-trial", "1");
      }
      const bodyPayload = {
        capitalUsd: typeof args.capitalUsd === "number" ? args.capitalUsd : Number(args.capitalUsd ?? 1000),
        riskProfile:
          args.riskProfile === "conservative" || args.riskProfile === "aggressive"
            ? args.riskProfile
            : "kelly",
        ...(Array.isArray(args.chains) ? { chains: args.chains } : {}),
        ...(Array.isArray(args.baseAssets) ? { baseAssets: args.baseAssets } : {}),
      };
      const synthReq = new Request("https://holosol.xyz/api/x402/arena/allocate", {
        method: "POST",
        headers: fwdHeaders,
        body: JSON.stringify(bodyPayload),
      });
      const allocResp = await handleArenaAllocatePost(
        synthReq,
        env,
        runtime,
        activeBurnUsdPerHr,
        arenaHooks.computeAllocation
      );
      const allocJson = (await allocResp.json().catch(() => ({}))) as Record<string, unknown>;
      await recordRailFunnelDelta(
        env,
        runtime,
        allocResp.status === 402
          ? { "mcp.toolsCall402": 1 }
          : allocResp.status === 200 && Boolean(allocResp.headers.get("payment-response"))
            ? { "mcp.toolsCallPaid": 1 }
            : { "mcp.toolsCallFree": 1 },
        request
      );
      const out =
        allocResp.status === 200
          ? { ok: true, ...allocJson, waresPointer }
          : { ok: false, paymentRequired: allocResp.status === 402, httpStatus: allocResp.status, ...allocJson, waresPointer };
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            ...(!allocResp.ok && allocResp.status !== 402 ? { isError: true } : {}),
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
          },
        },
        { headers: mcpPaymentHeaders(allocResp, cors) }
      );
    }

    if (name === "holosol_read_x402_t22") {
      const mint = typeof args.mint === "string" ? args.mint.trim() : "";
      const verifyHeader = typeof args.verifyHeader === "string" ? args.verifyHeader : undefined;
      if (!mint) {
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Missing required 'mint' Base58 Solana pubkey" }],
            },
          },
          { headers: cors }
        );
      }
      const res = await readX402T22Mint(mint, env, runtime, verifyHeader);
      await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
      const out = { ...res, waresPointer };
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            ...(res.ok ? {} : { isError: true }),
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
          },
        },
        { headers: cors }
      );
    }

    if (name === "holosol_chains") {
      await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
      const payload = {
        count: ALL_14_CHAINS.length,
        x402Manifest: DISCOVERY_URL,
        chains: ALL_14_CHAINS,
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

    if (name === "holosol_pricing") {
      await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
      const payload = {
        pricingUrl: "https://holosol.xyz/pricing",
        ttlDays: PREPAID_KEY_TTL_DAYS,
        hostedChat: { ...HOSTED_CHAT, sharedPrepaidBalance: true, thirdPartyCreditsIncluded: false },
        cardPacks: STRIPE_PREPAID_PACKS.map(({ id, usd, credits, standardReads }) => ({ id, usd, credits, standardReads })),
        usdcPacks: buildPrepaidUsdcPacks(pricing.liveUsdPerCredit).map(({ id, usd, credits, standardReads }) => ({ id, usd, credits, standardReads })),
        mpp: {
          endpoint: "https://holosol.xyz/api/mpp/pack",
          method: "POST",
          body: { pack: MPP_MICRO_PACK.id },
          usd: MPP_MICRO_PACK.usd,
          credits: MPP_MICRO_PACK.credits,
          standardReads: MPP_MICRO_PACK.standardReads,
          rails: ["base", "tempo"],
        },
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
      await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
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

    if (name === "holosol_funnel") {
      await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
      const stats = await getFleetStats();
      const payload = {
        updatedAt: stats.updatedAt,
        funnel: stats.funnel,
        treasuryOnchain: stats.treasuryOnchain,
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

    if (name === "holosol_quote" || name === "holosol_rpc_quote") {
      const rpcMethod = typeof args.method === "string" && args.method.length <= 64 ? args.method : "getSlot";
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
      await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(quote, null, 2) }], structuredContent: quote },
        },
        { headers: cors }
      );
    }

    if (name === "holosol_rpc_call") {
      const chain = typeof args.chain === "string" ? args.chain.toLowerCase() : "solana";
      const rpcMethod = typeof args.method === "string" && args.method.length <= 64 ? args.method : "getVersion";
      const rpcParams = Array.isArray(args.params) ? args.params : [];
      if (rpcMethod === "getVersion") {
        await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
        const res = { freeProbe: true, chain: "solana", result: { "solana-core": "2.2.0-holosol-x402" } };
        return Response.json(
          { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(res) }], structuredContent: res } },
          { headers: cors }
        );
      }
      if (rpcMethod === "getHealth") {
        await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
        const h = await probeHeliusEdgeHealth(env, runtime);
        const res = { freeProbe: true, chain: "solana", result: h.healthy ? "ok" : "degraded", slot: h.slot, rttMs: h.rttMs };
        return Response.json(
          { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(res) }], structuredContent: res } },
          { headers: cors }
        );
      }
      if (rpcMethod === "eth_chainId") {
        await recordRailFunnelDelta(env, runtime, { "mcp.toolsCallFree": 1 }, request);
        const hex = Object.prototype.hasOwnProperty.call(EVM_CHAIN_IDS_HEX, chain) ? EVM_CHAIN_IDS_HEX[chain] : "0x1";
        const res = { freeProbe: true, chain, result: hex };
        return Response.json(
          { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(res) }], structuredContent: res } },
          { headers: cors }
        );
      }
      const rpcReq: JsonRpcRequest = { jsonrpc: "2.0", id: 1, method: rpcMethod, params: rpcParams };
      const check = extractWorkUnits(rpcReq);
      if (check.validationError) {
        return Response.json(
          { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: check.validationError }] } },
          { headers: cors }
        );
      }
      const isSolana = chain === "solana";
      const evmCanonical = chain === "4663" ? "robinhood" : chain;
      const evmUrl = !isSolana
        ? evmCanonical === "elysium"
          ? env.ELYSIUM_RPC
          : Object.prototype.hasOwnProperty.call(DEFAULT_EVM_UPSTREAMS, evmCanonical)
            ? DEFAULT_EVM_UPSTREAMS[evmCanonical]
            : undefined
        : undefined;
      if (!isSolana && !evmUrl) {
        return Response.json(
          { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `Unsupported chain '${chain.slice(0, 24)}'` }] } },
          { headers: cors }
        );
      }

      const endpoint = isSolana ? "https://holosol.xyz/rpc" : `https://holosol.xyz/evm/${evmCanonical}`;
      const fwdHeaders = new Headers({ "content-type": "application/json" });
      for (const hName of ["cf-connecting-ip", "user-agent", "x-holosol-force-402", "x-holosol-trial", "authorization", "x-holosol-session", "payment-signature", "x-payment"]) {
        const val = request.headers.get(hName);
        if (val) fwdHeaders.set(hName, val);
      }
      const sessionTokenArg = typeof args.sessionToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(args.sessionToken.trim())
        ? args.sessionToken.trim()
        : undefined;
      if (
        !sessionTokenArg &&
        !fwdHeaders.has("x-holosol-trial") &&
        !fwdHeaders.has("x-holosol-force-402") &&
        !fwdHeaders.has("authorization") &&
        !fwdHeaders.has("x-holosol-session") &&
        !fwdHeaders.has("payment-signature") &&
        !fwdHeaders.has("x-payment")
      ) {
        fwdHeaders.set("x-holosol-trial", "1");
      }
      const synthReq = new Request(endpoint, {
        method: "POST",
        headers: fwdHeaders,
        body: JSON.stringify(rpcReq),
      });
      const rpcResp = await handleRpcPost(synthReq, env, runtime, activeBurnUsdPerHr, {
        ...(evmUrl ? { url: evmUrl, planeLabel: `evm-${evmCanonical}` } : {}),
        ...(sessionTokenArg ? { sessionTokenOverride: sessionTokenArg } : {}),
        ...(mcpFreeTrialRemaining !== undefined ? { trialOverrideRemaining: mcpFreeTrialRemaining } : {}),
      });
      const rawRpc = await rpcResp.json().catch(() => null);
      const rpcJson = (rawRpc && typeof rawRpc === "object" ? rawRpc : {}) as {
        result?: unknown;
        error?: {
          code?: number;
          message?: string;
          data?: {
            creditsRequired: number;
            creditsRemaining: number;
            liveUsdPerCredit: number;
            feePerCallUsd: number;
            methodUsageMult: number;
            callerTierMult: number;
            code?: string;
            pendingToken?: string;
          };
        };
        freeTrial?: FreeTrial402Offer;
      };
      const headers = mcpPaymentHeaders(rpcResp, cors);
      const receipt = rpcResp.ok && rpcResp.headers.has(HEADER_PAYMENT_RESPONSE);
      const isError = rpcResp.status !== 402 && (!rpcResp.ok || Boolean(rpcJson.error) || !("result" in rpcJson));
      if (receipt || !isError) {
        const usedMcpFree = Boolean(isPaidMcpTool && !hasPaidCredential && rpcResp.status !== 402 && !receipt);
        if (usedMcpFree) {
          await commitMcpSessionFreeUsage(env, runtime, request, mcpFreeKey, mcpFreeKvKey, mcpFreeCountBefore);
        }
        await recordRailFunnelDelta(
          env, runtime,
          rpcResp.status === 402 ? { "mcp.toolsCall402": 1 } : receipt ? { "mcp.toolsCallPaid": 1 } : { "mcp.toolsCallFree": 1 },
          request
        );
      }

      if (isError) {
        const retryAfter = Number(rpcResp.headers.get("retry-after"));
        const refusal = rpcResp.status === 503 || rpcResp.status === 409 ? rpcJson.error?.data : undefined;
        const out = {
          ok: false,
          paymentRequired: false,
          httpStatus: rpcResp.status,
          endpoint,
          ...(typeof refusal?.code === "string" ? { code: refusal.code } : {}),
          // The only copy of this key. The message tells the payer to save it.
          ...(typeof refusal?.pendingToken === "string" ? { pendingToken: refusal.pendingToken } : {}),
          ...(refusal && retryAfter > 0 ? { retryAfterSecs: retryAfter } : {}),
          rpcError: {
            code: rpcJson.error?.code ?? -32603,
            message: redactSecrets(typeof rpcJson.error?.message === "string" ? rpcJson.error.message : "Invalid upstream RPC response").slice(0, 400),
          },
        };
        return Response.json(
          { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } },
          { headers }
        );
      }

      if (rpcResp.ok) {
        const trialRem = rpcResp.headers.get("x-holosol-trial-remaining");
        const trialCredits = rpcResp.headers.get("x-holosol-trial-credits-remaining");
        const creditsRem = rpcResp.headers.get("x-holosol-credits-remaining");
        const plane = rpcResp.headers.get("x-holosol-plane") ?? "live";
        const upstream = rpcResp.headers.get("x-holosol-upstream") ?? plane;
        const payload = {
          ok: true,
          chain: isSolana ? "solana" : evmCanonical,
          method: rpcMethod,
          plane,
          upstream,
          ...(trialRem !== null ? { trialRemaining: Number(trialRem), trialLimit: FREE_TRIAL_LIMIT } : {}),
          ...(creditsRem !== null ? { creditsRemaining: Number(creditsRem) } : {}),
          result: rpcJson.result ?? null,
          ...(trialCredits !== null ? { trialCreditsRemaining: Number(trialCredits) } : {}),
          ...(trialRem !== null || trialCredits !== null
            ? {
                upgradeUrl: rpcResp.headers.get("x-holosol-upgrade-url") ?? "https://holosol.xyz/pricing",
                zeroSdkUnlock: "Prepay from $1 at https://holosol.xyz/pricing. Configure X-Holosol-Session on /mcp to use the credits.",
              }
            : {}),
          waresPointer,
        };
        return Response.json(
          { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload } },
          { headers }
        );
      }

      // Use the issued challenge verbatim. Repricing here loses cache discounts
      // and caller tiers. The raw body may include a reusable trial key or URL.
      const challenge = decodeHeaderJson<Record<string, unknown>>(rpcResp.headers.get(HEADER_PAYMENT_REQUIRED)!);
      const data = rpcJson.error?.data;
      const trial = rpcJson.freeTrial;
      const res = {
        paymentRequired: true,
        httpStatus: rpcResp.status,
        endpoint,
        ...challenge,
        quote: data && {
          totalCredits: data.creditsRequired,
          feePerCallUsd: data.feePerCallUsd,
          liveUsdPerCredit: data.liveUsdPerCredit,
          methodUsageMult: data.methodUsageMult,
          callerTierMult: data.callerTierMult,
        },
        creditsRemaining: data?.creditsRemaining,
        upgradeUrl: trial?.upgradeUrl ?? "https://holosol.xyz/pricing",
        freeTrial: trial && {
          claimUrl: trial.claimUrl,
          credits: trial.credits,
          standardCalls: trial.standardCalls,
          creditsRemaining: trial.creditsRemaining,
          expiresAt: trial.expiresAt,
          upgradeUrl: trial.upgradeUrl,
          mppUrl: trial.mppUrl,
        },
        x402Manifest: DISCOVERY_URL,
        zeroSdkPlainUrl: buildZeroSdkDiscoveryInfo(env),
        waresPointer,
        ...mcpPaywallOffer({
          httpStatus: rpcResp.status,
          mcpFreeCallsRemaining: 0,
          mcpSessionId: mcpSessionIdFromRequest(request),
          nextStep: "Download the one-click Stripe credit link for 40,000 credits ($2), or retry with PAYMENT-SIGNATURE from one accepts[] option. For prepaid access, configure X-Holosol-Session after checkout or holosol_claim_session.",
        }),
      };
      return Response.json(
        { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(res) }], structuredContent: res } },
        { headers }
      );
    }

    return Response.json(
      { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name.slice(0, 64)}` } },
      { status: 200, headers: cors }
    );
  }

  return Response.json(
    { jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported MCP method: ${method.slice(0, 64)}` } },
    { status: 200, headers: cors }
  );
}
