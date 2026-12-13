import {
  DEFAULT_PRICING_CONFIG,
  DynamicPricingSnapshot,
  HELIUS_EDGE_BURN_USD_PER_HR,
  HELIUS_EDGE_MONTHLY_USD,
  METHOD_CREDIT_WEIGHTS,
  NOFLOWERS_WEI_PER_USD,
  computePricingSnapshot,
} from "./pricing";
import {
  buildAgentCard,
  buildLlmsTxt,
  buildMcpManifest,
  buildOpenApiSpec,
  buildRobotsTxt,
  handleMcpPost,
  withDiscoveryHeaders,
} from "./discovery";
import {
  DEFAULT_EVM_UPSTREAMS,
  GatewayEnv,
  LiveMethodFeeRow,
  TREASURY_EVM_DEFAULT,
  UNCAPPED_GMA_DISCOVERY,
  UNCAPPED_METHODS_DISCOVERY,
  buildAgentGuide,
  createEdgeRuntime,
  getCurrentPricingSnapshot,
  getLiveEwmaCreditsPerHr,
  getMethodFeesSnapshot,
  handleRpcPost,
  probeHeliusEdgeHealth,
  redactSecrets,
} from "./x402";

interface FleetNodeConfig {
  name: string;
  region: string;
  url: string;
  hourlyBurnEur: number;
  hourlyBurnUsd?: number;
  mode?: "active" | "standby";
}

export interface Env extends GatewayEnv {
  BARE_METAL_RPC_ORIGIN?: string;
  FLEET_NODES?: string | FleetNodeConfig[];
}

const EUR_TO_USD = 1.08;
const LAMPORTS_PER_CREDIT_STATIC = 35;
const USD_PER_CREDIT_STATIC = 0.000005;
const ACTIVE_NODE_TIMEOUT_MS = 1500;

const runtime = createEdgeRuntime();

const DEFAULT_FLEET_NODES: FleetNodeConfig[] = [
  {
    name: "holosol-eu-1",
    region: "SE-Stockholm",
    url: "https://eu1.holosol.xyz",
    hourlyBurnEur: 0.06,
    mode: "active",
  },
  {
    name: "holosol-fra-1",
    region: "DE-Frankfurt",
    url: "https://fra1.holosol.xyz",
    hourlyBurnEur: 2.567,
    mode: "standby",
  },
];

function parseFleetNodes(env: Env): FleetNodeConfig[] {
  const raw = env.FLEET_NODES;
  if (!raw) return DEFAULT_FLEET_NODES;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed) && parsed.length > 0) {
      const valid = parsed
        .filter((n) => n && typeof n.url === "string" && n.url.trim().length > 0)
        .map((n) => ({
          name: String(n.name ?? n.url),
          region: String(n.region ?? "unknown"),
          url: String(n.url).replace(/\/$/, ""),
          hourlyBurnEur: Number.isFinite(Number(n.hourlyBurnEur)) ? Number(n.hourlyBurnEur) : 0,
          ...(Number.isFinite(Number(n.hourlyBurnUsd)) ? { hourlyBurnUsd: Number(n.hourlyBurnUsd) } : {}),
          mode: (n.mode === "active" ? "active" : "standby") as "active" | "standby",
        }));
      if (valid.length > 0) return valid;
    }
  } catch {
    // fall through
  }
  return DEFAULT_FLEET_NODES;
}

function getActiveBurnUsdPerHr(env: Env): number {
  const configs = parseFleetNodes(env);
  let burn = HELIUS_EDGE_BURN_USD_PER_HR;
  for (const c of configs) {
    if (c.mode === "active") {
      burn += c.hourlyBurnUsd !== undefined ? c.hourlyBurnUsd : c.hourlyBurnEur * EUR_TO_USD;
    }
  }
  return burn;
}

function asNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function asBigInt(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === "string") {
    const clean = v.trim();
    if (/^\d+$/.test(clean)) return BigInt(clean);
  }
  return 0n;
}

async function fetchJsonWithTimeout<T>(
  url: string,
  timeoutMs = ACTIVE_NODE_TIMEOUT_MS
): Promise<{ ok: boolean; data: T | null; rttMs: number; error?: string }> {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: ac.signal,
      headers: { accept: "application/json" },
    });
    const rttMs = Date.now() - started;
    if (!resp.ok) {
      return { ok: false, data: null, rttMs, error: `HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as T;
    return { ok: true, data, rttMs };
  } catch (err) {
    const rttMs = Date.now() - started;
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    return { ok: false, data: null, rttMs, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

interface NodeHealthPayload {
  status?: string;
  tenants?: number;
  dedicatedNodes?: number;
  openVoucherChannels?: number;
  leaves?: Array<{ healthy?: boolean; slot?: number; rttMs?: number }>;
}

interface NodeMetricsPayload {
  httpRequests?: number;
  wsConnections?: number;
  x402Challenges?: number;
  x402Settlements?: number;
  cacheHits?: number;
  plane1Leaf?: number;
  plane2Indexer?: number;
  plane3Archive?: number;
  plane4SendTx?: number;
  evmRequests?: number;
  totalCreditsSpent?: number;
  totalCreditsRemaining?: number;
  x402UsdcMicroSettled?: number;
  x402SolLamportsSettled?: number;
  x402NoflowersWeiSettled?: string | number;
  tipCreditsMinted?: number;
  dedicatedNodesRevenueMicroUsdc?: number;
  startedAtUnix?: number;
  activeTenants?: number;
  dedicatedNodes?: number;
  openVoucherChannels?: number;
  pendingVoucherMicroUsdc?: number;
  nodeHourlyBurnEur?: number;
}

interface StreamInfoUpstream {
  grpcEndpoint?: string;
  grpc_endpoint?: string;
  wsEndpoint?: string;
  ws_endpoint?: string;
  streamEndpoint?: string;
  stream_endpoint?: string;
  ramRingCapacitySlots?: number;
  ram_ring_capacity_slots?: number;
  ramRingBufferedSlots?: number;
  ram_ring_buffered_slots?: number;
  firstAvailableReplaySlot?: number | null;
  first_available_replay_slot?: number | null;
  headSlot?: number | null;
  head_slot?: number | null;
  e8ArchiveSlots?: number | null;
  e8_archive_slots?: number | null;
  peerRegions?: string[];
  peer_regions?: string[];
  peerFailoverActive?: boolean;
  peer_failover_active?: boolean;
  activeGrpcStreams?: number | null;
  active_grpc_streams?: number | null;
  activeSseStreams?: number | null;
  active_sse_streams?: number | null;
  activeWsConnections?: number | null;
  active_ws_connections?: number | null;
}

async function fetchStreamInfo(env: Env) {
  const configs = parseFleetNodes(env);
  const activeConfigs = configs.filter((c) => c.mode === "active");
  const bareMetalOrigin = (env.BARE_METAL_RPC_ORIGIN ?? "https://rpc.holosol.xyz").replace(/\/$/, "");
  const wsFallback = `${bareMetalOrigin.replace(/^https?:\/\//, "wss://")}/ws`;

  const [edgeHealth, probes] = await Promise.all([
    probeHeliusEdgeHealth(env, runtime),
    Promise.all(
      activeConfigs.map(async (cfg) => {
        const res = await fetchJsonWithTimeout<StreamInfoUpstream>(`${cfg.url}/stream/info`, ACTIVE_NODE_TIMEOUT_MS);
        return { cfg, res };
      })
    ),
  ]);

  const ok = probes.filter((p) => p.res.ok && p.res.data);
  const first = ok[0]?.res.data;
  const headSlot = Math.max(edgeHealth.slot, asNum(first?.headSlot ?? first?.head_slot));

  return {
    available: edgeHealth.healthy || ok.length > 0,
    mode: ok.length > 0 ? "cherry+helius-edge" : "helius-edge",
    updatedAt: new Date().toISOString(),
    upstream: ok.length > 0 ? ok.map((p) => p.cfg.name).join(", ") : "helius-edge (CF Worker)",
    rttMs: edgeHealth.rttMs,
    nodesOnline: (edgeHealth.healthy ? 1 : 0) + ok.length,
    nodesTotal: 1 + configs.length,
    grpcEndpoint: String(first?.grpcEndpoint ?? first?.grpc_endpoint ?? "https://grpc.holosol.xyz"),
    wsEndpoint: String(first?.wsEndpoint ?? first?.ws_endpoint ?? wsFallback),
    streamEndpoint: String(first?.streamEndpoint ?? first?.stream_endpoint ?? `${bareMetalOrigin}/x402/stream`),
    headSlot: headSlot > 0 ? headSlot : null,
    ramRingCapacitySlots: asNum(first?.ramRingCapacitySlots ?? first?.ram_ring_capacity_slots) || 4096,
    e8ArchiveSlots: asNum(first?.e8ArchiveSlots ?? first?.e8_archive_slots) || null,
    activeGrpcStreams: asNum(first?.activeGrpcStreams ?? first?.active_grpc_streams),
    activeSseStreams: asNum(first?.activeSseStreams ?? first?.active_sse_streams),
    activeWsConnections: asNum(first?.activeWsConnections ?? first?.active_ws_connections),
    peerRegions: ["global-cf-edge", ...ok.map((p) => p.cfg.region)],
    peerFailoverActive: ok.length === 0,
    nodes: [
      {
        name: "helius-edge",
        status: edgeHealth.healthy ? "LIVE" : "DEGRADED",
        healthy: edgeHealth.healthy,
        rttMs: edgeHealth.rttMs,
        headSlot: edgeHealth.slot > 0 ? edgeHealth.slot : null,
      },
      ...probes.map((p) => ({
        name: p.cfg.name,
        status: p.res.ok ? "LIVE" : "WARMING",
        healthy: p.res.ok,
        rttMs: p.res.rttMs,
      })),
      ...configs
        .filter((c) => c.mode !== "active")
        .map((c) => ({
          name: c.name,
          status: "STANDBY",
          statusDetail: "STANDBY: bare-metal promotes at 100% break-even",
          healthy: false,
          rttMs: 0,
        })),
    ],
  };
}

async function computeFleetStats(env: Env) {
  const configs = parseFleetNodes(env);
  const nowMs = Date.now();
  const nowUnix = Math.floor(nowMs / 1000);

  const activeConfigs = configs.filter((c) => c.mode === "active");
  const standbyConfigs = configs.filter((c) => c.mode !== "active");

  const [edgeHealth, activeProbes] = await Promise.all([
    probeHeliusEdgeHealth(env, runtime, nowMs),
    Promise.all(
      activeConfigs.map(async (cfg) => {
        const base = cfg.url.replace(/\/$/, "");
        const [healthRes, metricsRes] = await Promise.all([
          fetchJsonWithTimeout<NodeHealthPayload>(`${base}/health`, ACTIVE_NODE_TIMEOUT_MS),
          fetchJsonWithTimeout<NodeMetricsPayload>(`${base}/metrics`, ACTIVE_NODE_TIMEOUT_MS),
        ]);
        return { cfg, healthRes, metricsRes };
      })
    ),
  ]);

  let totalHttpRequests = runtime.metrics.httpRequests;
  let totalWsConnections = 0;
  let totalX402Challenges = runtime.metrics.x402Challenges;
  let totalX402Settlements = runtime.metrics.x402Settlements;
  let totalCacheHits = runtime.metrics.cacheHits;
  let totalCreditsSpent = runtime.metrics.totalCreditsSpent;
  let totalCreditsRemaining = Array.from(runtime.sessions.values()).reduce((s, e) => s + e.credits, 0);
  let activeTenants = runtime.sessions.size;
  let dedicatedNodes = 0;
  let openVoucherChannels = runtime.voucherSeqByChannel.size;

  let plane1Leaf = 0;
  let plane2Indexer = 0;
  let plane3Archive = 0;
  let plane4SendTx = 0;
  let evmRequests = 0;

  let settledRevenueUsd = runtime.metrics.settledRevenueUsd;
  let usdcMicroSettled = runtime.metrics.usdcMicroSettled;
  let solSettledLamports = runtime.metrics.solLamportsSettled;
  let noflowersSettledWei = runtime.metrics.noflowersWeiSettled;
  let dedicatedNodesRevenueMicroUsdc = 0;
  let tipCreditsMinted = 0;
  let pendingVoucherMicroUsdc = 0;
  let activeInfraBurnUsdPerHr = 0;
  let activeRevRateUsdPerHr = 0;
  let activeNodesHealthyExtra = 0;
  let leavesHealthy = edgeHealth.healthy ? 1 : 0;

  const extraNodes = activeProbes.map(({ cfg, healthRes, metricsRes }) => {
    const h = healthRes.data;
    const m = metricsRes.data;
    const healthy = healthRes.ok && h?.status === "ok";
    if (healthy) activeNodesHealthyExtra += 1;

    const leaves = Array.isArray(h?.leaves) ? h.leaves : [];
    const leafHealthy = leaves.some((l) => Boolean(l?.healthy));
    if (leafHealthy) leavesHealthy += 1;

    const slot = leaves.reduce((mx, l) => Math.max(mx, asNum(l?.slot)), 0);
    const rttMs = asNum(leaves.find((l) => l?.healthy)?.rttMs);
    const gatewayRttMs = Math.max(healthRes.rttMs, metricsRes.rttMs);
    const hourlyBurnEur =
      m && asNum(m.nodeHourlyBurnEur) > 0 ? asNum(m.nodeHourlyBurnEur) : cfg.hourlyBurnEur;
    const hourlyBurnUsd =
      cfg.hourlyBurnUsd !== undefined ? cfg.hourlyBurnUsd : hourlyBurnEur * EUR_TO_USD;

    activeInfraBurnUsdPerHr += hourlyBurnUsd;

    const nodeHttpRequests = asNum(m?.httpRequests);
    const nodeX402Challenges = asNum(m?.x402Challenges);
    const nodeX402Settlements = asNum(m?.x402Settlements);
    const nodeCacheHits = asNum(m?.cacheHits);

    totalHttpRequests += nodeHttpRequests;
    totalWsConnections += asNum(m?.wsConnections);
    totalX402Challenges += nodeX402Challenges;
    totalX402Settlements += nodeX402Settlements;
    totalCacheHits += nodeCacheHits;
    totalCreditsSpent += asNum(m?.totalCreditsSpent);
    totalCreditsRemaining += asNum(m?.totalCreditsRemaining);
    activeTenants += asNum(m?.activeTenants ?? h?.tenants);
    dedicatedNodes += asNum(m?.dedicatedNodes ?? h?.dedicatedNodes);
    openVoucherChannels += asNum(m?.openVoucherChannels ?? h?.openVoucherChannels);

    plane1Leaf += asNum(m?.plane1Leaf);
    plane2Indexer += asNum(m?.plane2Indexer);
    plane3Archive += asNum(m?.plane3Archive);
    plane4SendTx += asNum(m?.plane4SendTx);
    evmRequests += asNum(m?.evmRequests);

    const nodeUsdcMicro = asNum(m?.x402UsdcMicroSettled);
    const nodeSolLamports = asNum(m?.x402SolLamportsSettled);
    const nodeNoflowersWei = asBigInt(m?.x402NoflowersWeiSettled);
    const nodeDedicatedRevMicro = asNum(m?.dedicatedNodesRevenueMicroUsdc);
    const nodeSettledRevUsd =
      nodeUsdcMicro / 1_000_000 +
      (nodeSolLamports / LAMPORTS_PER_CREDIT_STATIC) * USD_PER_CREDIT_STATIC +
      Number(nodeNoflowersWei) / NOFLOWERS_WEI_PER_USD +
      nodeDedicatedRevMicro / 1_000_000;

    settledRevenueUsd += nodeSettledRevUsd;
    usdcMicroSettled += nodeUsdcMicro;
    solSettledLamports += nodeSolLamports;
    noflowersSettledWei += nodeNoflowersWei;
    dedicatedNodesRevenueMicroUsdc += nodeDedicatedRevMicro;
    tipCreditsMinted += asNum(m?.tipCreditsMinted);
    pendingVoucherMicroUsdc += asNum(m?.pendingVoucherMicroUsdc);

    const startedAtUnix = asNum(m?.startedAtUnix);
    if (nodeSettledRevUsd > 0 && startedAtUnix > 0 && nowUnix > startedAtUnix) {
      const uptimeHours = Math.max(nowUnix - startedAtUnix, 60) / 3600;
      activeRevRateUsdPerHr += nodeSettledRevUsd / uptimeHours;
    }

    return {
      name: cfg.name,
      region: cfg.region,
      url: cfg.url,
      mode: "active" as const,
      status: healthy ? "LIVE" : "WARMING",
      statusDetail: healthy
        ? `LIVE · Cherry €${hourlyBurnEur.toFixed(2)}/hr`
        : "WARMING · awaiting DNS/TLS cutover",
      healthy,
      leafHealthy,
      slot,
      rttMs: healthy ? rttMs || gatewayRttMs : 0,
      gatewayRttMs,
      hourlyBurnEur: Number(hourlyBurnEur.toFixed(3)),
      hourlyBurnUsd: Number(hourlyBurnUsd.toFixed(4)),
      httpRequests: nodeHttpRequests,
      x402Challenges: nodeX402Challenges,
      x402Settlements: nodeX402Settlements,
      settledUsd: Number(nodeSettledRevUsd.toFixed(6)),
      cacheHits: nodeCacheHits,
    };
  });

  const standbyNodes = standbyConfigs.map((cfg) => ({
    name: cfg.name,
    region: cfg.region,
    url: cfg.url,
    mode: "standby" as const,
    status: "STANDBY",
    statusDetail: "STANDBY: bare-metal promotes at 100% break-even",
    healthy: false,
    leafHealthy: false,
    slot: 0,
    rttMs: 0,
    gatewayRttMs: 0,
    hourlyBurnEur: 0,
    hourlyBurnUsd: 0,
    standbyHourlyBurnEur: Number(cfg.hourlyBurnEur.toFixed(3)),
    httpRequests: 0,
    x402Challenges: 0,
    x402Settlements: 0,
    settledUsd: 0,
    cacheHits: 0,
  }));

  const liveBurnUsdPerHr = HELIUS_EDGE_BURN_USD_PER_HR + activeInfraBurnUsdPerHr;
  const ewmaCreditsPerHr = getLiveEwmaCreditsPerHr(runtime, nowMs);
  const pricing: DynamicPricingSnapshot = computePricingSnapshot(
    liveBurnUsdPerHr,
    ewmaCreditsPerHr,
    activeRevRateUsdPerHr,
    false,
    DEFAULT_PRICING_CONFIG
  );
  const methodFees = getMethodFeesSnapshot(runtime, pricing, nowMs);

  const edgeNode = {
    name: "helius-edge",
    region: "Global-CF-Edge",
    url: "https://holosol.xyz/rpc",
    mode: "active" as const,
    status: edgeHealth.healthy ? "LIVE" : "DEGRADED",
    statusDetail: edgeHealth.healthy
      ? `LIVE · $${HELIUS_EDGE_MONTHLY_USD}/mo baseline`
      : edgeHealth.error ?? "degraded",
    healthy: edgeHealth.healthy,
    leafHealthy: edgeHealth.healthy,
    slot: edgeHealth.slot,
    rttMs: edgeHealth.rttMs,
    gatewayRttMs: edgeHealth.rttMs,
    hourlyBurnEur: Number((HELIUS_EDGE_BURN_USD_PER_HR / EUR_TO_USD).toFixed(3)),
    hourlyBurnUsd: Number(HELIUS_EDGE_BURN_USD_PER_HR.toFixed(4)),
    httpRequests: runtime.metrics.httpRequests,
    x402Challenges: runtime.metrics.x402Challenges,
    x402Settlements: runtime.metrics.x402Settlements,
    settledUsd: Number(runtime.metrics.settledRevenueUsd.toFixed(6)),
    cacheHits: runtime.metrics.cacheHits,
  };

  const nodes = [edgeNode, ...extraNodes, ...standbyNodes];
  const activeNodesTotal = 1 + extraNodes.length;
  const activeNodesHealthy = (edgeHealth.healthy ? 1 : 0) + activeNodesHealthyExtra;
  const cacheHitRatePct =
    totalHttpRequests > 0 ? Number(((totalCacheHits / totalHttpRequests) * 100).toFixed(2)) : 0;

  return {
    updatedAt: new Date(nowMs).toISOString(),
    activeBackend: activeNodesHealthyExtra > 0 ? "cherry-eu1+helius-edge" : "helius-edge",
    nodesTotal: nodes.length,
    nodesActive: activeNodesTotal,
    nodesHealthy: activeNodesHealthy,
    nodesStandby: standbyNodes.length,
    leavesHealthy,
    pricing,
    methodFees,
    uncappedGetMultipleAccounts: UNCAPPED_GMA_DISCOVERY,
    uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
    liveUsdPerCredit: pricing.liveUsdPerCredit,
    effectiveCostPer1k: pricing.effectiveCostPer1k,
    liveBurnUsdPerHr: pricing.liveBurnUsdPerHr,
    liveRevUsdPerHr: pricing.liveRevUsdPerHr,
    ewmaCreditsPerHr: pricing.ewmaCreditsPerHr,
    tiers: pricing.tiers,
    usage: {
      totalHttpRequests,
      totalWsConnections,
      totalX402Challenges,
      totalX402Settlements,
      totalCacheHits,
      cacheHitRatePct,
      totalCreditsSpent,
      totalCreditsRemaining,
      activeTenants,
      dedicatedNodes,
      openVoucherChannels,
      plane1Leaf,
      plane2Indexer,
      plane3Archive,
      plane4SendTx,
      evmRequests,
    },
    financials: {
      settledRevenueUsd: Number(settledRevenueUsd.toFixed(6)),
      meteredCreditValueUsd: Number((totalCreditsSpent * pricing.liveUsdPerCredit).toFixed(6)),
      usdcSettledUsd: Number((usdcMicroSettled / 1_000_000).toFixed(6)),
      solSettledLamports,
      solSettledUsd: Number(((solSettledLamports / pricing.lamportsPerCredit) * pricing.liveUsdPerCredit).toFixed(6)),
      noflowersSettledWei: noflowersSettledWei.toString(),
      noflowersSettledUsd: Number((Number(noflowersSettledWei) / NOFLOWERS_WEI_PER_USD).toFixed(6)),
      dedicatedNodesRevenueUsd: Number((dedicatedNodesRevenueMicroUsdc / 1_000_000).toFixed(6)),
      tipCreditsMinted,
      pendingVoucherUsd: Number((pendingVoucherMicroUsdc / 1_000_000).toFixed(6)),
      fleetHourlyBurnEur: Number((liveBurnUsdPerHr / EUR_TO_USD).toFixed(3)),
      fleetDailyBurnEur: Number(((liveBurnUsdPerHr / EUR_TO_USD) * 24).toFixed(2)),
      eurToUsd: EUR_TO_USD,
      fleetHourlyBurnUsd: Number(liveBurnUsdPerHr.toFixed(4)),
      fleetDailyBurnUsd: Number((liveBurnUsdPerHr * 24).toFixed(2)),
      breakEvenCreditsPerHour: Math.round(pricing.tiers[0].breakEvenCreditsPerHr),
      breakEvenRps: pricing.tiers[0].breakEvenRps,
      revenueRunRateUsdPerHour: Number(pricing.liveRevUsdPerHr.toFixed(6)),
      netRunRateUsdPerHour: Number(pricing.netRunRateUsdPerHr.toFixed(6)),
    },
    nodes,
  };
}

function wellKnownX402(env: Env, pricing: DynamicPricingSnapshot, methodFees: LiveMethodFeeRow[]) {
  const edgeOrigin = "https://holosol.xyz";
  const bareMetalOrigin = (env.BARE_METAL_RPC_ORIGIN ?? "https://rpc.holosol.xyz").replace(/\/$/, "");
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  return {
    x402Version: 2,
    brand: "Holosol",
    site: edgeOrigin,
    activeBackend: "helius-edge",
    rpcEndpoint: `${edgeOrigin}/rpc`,
    rpcPostRoot: `${edgeOrigin}/`,
    evmEndpoints: {
      base: `${edgeOrigin}/evm/base`,
      ethereum: `${edgeOrigin}/evm/ethereum`,
      arbitrum: `${edgeOrigin}/evm/arbitrum`,
      hyperevm: `${edgeOrigin}/evm/hyperevm`,
      elysium: `${edgeOrigin}/evm/elysium`,
    },
    bareMetalRpcOrigin: `${bareMetalOrigin}/`,
    wsEndpoint: "wss://rpc.holosol.xyz/ws",
    grpcEndpoint: "https://grpc.holosol.xyz:443",
    streaming: {
      yellowstoneGrpc: {
        endpoint: "https://grpc.holosol.xyz:443",
        bareIpPort: 10000,
        service: "geyser.Geyser",
        status: "LIVE",
      },
      solanaWebSockets: {
        endpoint: "wss://rpc.holosol.xyz/ws",
        bareIpPort: 8900,
        status: "LIVE",
      },
    },
    pricingEndpoint: `${edgeOrigin}/x402/pricing`,
    fleetStatsEndpoint: `${edgeOrigin}/api/fleet-stats`,
    streamInfoEndpoint: `${edgeOrigin}/api/stream-info`,
    discovery: {
      agentCard: `${edgeOrigin}/.well-known/agent.json`,
      mcpManifest: `${edgeOrigin}/.well-known/mcp.json`,
      mcpEndpoint: `${edgeOrigin}/mcp`,
      llmsTxt: `${edgeOrigin}/llms.txt`,
      openapi: `${edgeOrigin}/openapi.json`,
    },
    freeProbes: ["getHealth", "getVersion", "eth_chainId"],
    pricing,
    methodWeights: METHOD_CREDIT_WEIGHTS,
    methodFees,
    uncappedGetMultipleAccounts: UNCAPPED_GMA_DISCOVERY,
    uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
    agentGuide: buildAgentGuide(env, pricing, runtime, edgeOrigin),
    source: {
      validatorFork: env.REPO_AGAVE,
      iaasStack: env.REPO_IAAS,
    },
    acceptedRails: [
      {
        scheme: "batch-settlement",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        payTo: env.TREASURY_SOL,
        symbol: "USDC",
        liveMicroUsdcPerCredit: pricing.microUsdcPerCredit,
        notes: "Zero-gas 175B Ed25519 monotonic vouchers verified at edge.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        payTo: env.TREASURY_SOL,
        symbol: "USDC",
        sessionCreditsPerUsd: pricing.sessionCreditsPerUsd,
        notes: "On-chain USDC transfer; mints live dynamic credits + volume tier discounts.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "So11111111111111111111111111111111111111112",
        payTo: env.TREASURY_SOL,
        symbol: "SOL",
        liveLamportsPerCredit: pricing.lamportsPerCredit,
        notes: "Direct SOL transfer verified on Solana mainnet.",
      },
      {
        scheme: "exact",
        network: "eip155:99901",
        asset: env.NOFLOWERS_CA,
        symbol: "NOFLOWERS",
        payTo: payToEvm,
        rpcUrl: env.ELYSIUM_RPC,
        notes: "Immutable ERC-20 on Elysium 99901.",
      },
    ],
  };
}

function renderOgSvg(env: Env, pricing: DynamicPricingSnapshot): string {
  const heliusTier = pricing.tiers[0];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#07080b"/>
      <stop offset="100%" stop-color="#07120e"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#52ffa8"/>
      <stop offset="100%" stop-color="#22d3ee"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <rect x="28" y="28" width="1144" height="574" rx="22" fill="#0d1118" stroke="#222836" stroke-width="2"/>
  <rect x="28" y="28" width="1144" height="6" rx="3" fill="url(#accent)"/>
  <text x="72" y="130" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22" font-weight="700">HOLOSOL x402 v2 · LIVE · UNCAPPED</text>
  <text x="72" y="245" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="78" font-weight="800">$${pricing.effectiveCostPer1k.toFixed(2)} / 1k</text>
  <text x="72" y="305" fill="#ffd166" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="28" font-weight="700">${pricing.vsHeliusLowUtilMultiplier.toFixed(0)}x cheaper than Helius $8.54/1k · ${heliusTier.breakEvenRps.toFixed(2)} RPS break-even</text>
  <text x="72" y="390" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22">10k getMultipleAccounts · 10k sigs · 5M getBlocks · 500k eth_getLogs · 500 batch</text>
  <text x="72" y="495" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="24" font-weight="700">POST https://holosol.xyz/rpc  |  USDC · SOL · NOFLOWERS</text>
  <text x="72" y="545" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="18">NOFLOWERS CA ${env.NOFLOWERS_CA} · /.well-known/x402.json</text>
</svg>`;
}

function renderHtml(
  env: Env,
  initialPricing: DynamicPricingSnapshot,
  initialMethodFees: LiveMethodFeeRow[]
): string {
  const ogTitle = `Holosol x402: $${initialPricing.effectiveCostPer1k.toFixed(2)}/1k Uncapped Solana & EVM RPC`;
  const ogDesc = `Live pay-per-credit RPC (${initialPricing.vsHeliusLowUtilMultiplier.toFixed(0)}x cheaper than Helius). 10k auto-chunked getMultipleAccounts, 10k sigs, 5M getBlocks, 500k eth_getLogs.`;
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const tiers = initialPricing.tiers;

  const tierRowsHtml = tiers
    .map((t) => {
      const pct = t.promotionProgressPct;
      const isLive = t.status === "LIVE";
      return `<div class="tier-pill">
        <div class="tier-top">
          <b>${t.label.replace(" ($", " · $").replace(")", "")}</b>
          <span class="hi">${t.breakEvenRps.toFixed(2)} RPS</span>
          <span class="pill ${isLive ? "" : "standby"}">${isLive ? "LIVE" : "STANDBY"} ${pct.toFixed(0)}%</span>
        </div>
        <div class="track"><div class="fill" style="width:${Math.max(pct, isLive ? 2 : 0)}%"></div></div>
      </div>`;
    })
    .join("");

  const methodBadgesHtml = initialMethodFees
    .map(
      (m) => `<div class="m-badge">
        <span class="m-name">${m.label}</span>
        <span class="m-nums"><b class="hi">$${m.feePerCallUsd.toFixed(5)}</b> <span class="pill ${m.methodUsageMult > 1.05 ? "standby" : ""}">${m.methodUsageMult.toFixed(2)}x</span> <span class="mut">${m.credits}cr</span></span>
      </div>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Holosol x402 · $${initialPricing.effectiveCostPer1k.toFixed(2)}/1k Uncapped RPC</title>
<meta name="description" content="${ogDesc}" />
<link rel="canonical" href="https://holosol.xyz/" />
<link rel="icon" type="image/svg+xml" href="/og.svg" />
<meta property="og:title" content="${ogTitle}" />
<meta property="og:description" content="${ogDesc}" />
<meta property="og:image" content="https://holosol.xyz/og.svg" />
<meta name="twitter:card" content="summary_large_image" />
<style>
  :root { --bg:#06080c; --card:#0e121a; --line:#1e2636; --fg:#edf2fc; --mut:#8794ac; --acc:#52ffa8; --cyan:#22d3ee; --warn:#ffd166; --bad:#ff6b6b; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:13.5px/1.4 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; }
  .wrap { max-width:960px; margin:0 auto; padding:22px 16px 48px; }
  .hero { background:linear-gradient(135deg,#0b1613 0%,#0d111a 60%,#0a121b 100%); border:1px solid #224a3c; border-radius:14px; padding:18px 20px; }
  .status-line { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px; }
  .badge { display:inline-flex; align-items:center; gap:7px; padding:3px 10px; border:1px solid #265f4b; background:#091813; color:var(--acc); border-radius:999px; font-size:11px; font-weight:800; letter-spacing:0.04em; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--acc); box-shadow:0 0 8px var(--acc); display:inline-block; }
  .dot.bad { background:var(--bad); box-shadow:0 0 8px var(--bad); }
  .hero-main { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:14px; }
  .hero-num { font-size:44px; font-weight:900; letter-spacing:-0.03em; line-height:1.05; color:var(--acc); }
  .hero-sub { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:8px; }
  .delta { background:#0b1f17; border:1px solid var(--acc); color:var(--acc); padding:3px 9px; border-radius:6px; font-weight:800; font-size:12px; }
  .cta-bar { display:flex; flex-wrap:wrap; align-items:center; gap:10px; margin-top:16px; padding-top:14px; border-top:1px solid #1b2833; }
  .btn-primary { background:var(--acc); color:#04120b; border:0; border-radius:8px; padding:11px 18px; font:900 13.5px inherit; cursor:pointer; transition:transform .08s ease; }
  .btn-primary:active { transform:scale(0.98); }
  .btn-probe { background:#0c1420; color:var(--cyan); border:1px solid #1e4b5a; border-radius:8px; padding:10px 14px; font:700 12.5px inherit; cursor:pointer; }
  .btn-probe:hover { border-color:var(--cyan); }
  .url-chip { background:#070a0f; border:1px solid var(--line); border-radius:7px; padding:9px 11px; color:#d8e6ff; font-size:12px; }
  .disc-line { font-size:11px; color:var(--mut); margin-top:8px; display:flex; flex-wrap:wrap; gap:10px; }
  .disc-line b { color:var(--fg); }
  #probe-res { display:none; margin-top:10px; background:#070a0f; border:1px solid #1e4b5a; border-radius:8px; padding:10px 12px; font-size:12px; color:#d8e6ff; }
  .sec-title { font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:0.08em; color:var(--mut); margin:18px 0 8px; display:flex; justify-content:space-between; align-items:center; }
  .tier-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:8px; }
  .tier-pill { background:var(--card); border:1px solid var(--line); border-radius:9px; padding:10px 12px; }
  .tier-top { display:flex; justify-content:space-between; align-items:center; gap:6px; font-size:11.5px; margin-bottom:6px; }
  .track { height:7px; background:#06080c; border-radius:999px; overflow:hidden; }
  .fill { height:100%; background:linear-gradient(90deg,var(--acc),var(--cyan)); }
  .pill { display:inline-block; padding:2px 6px; border:1px solid #265f4b; background:#091813; color:var(--acc); border-radius:5px; font-size:10.5px; font-weight:700; white-space:nowrap; }
  .pill.standby { color:var(--warn); border-color:#4d3f1a; background:#191407; }
  .pill.bad { color:var(--bad); border-color:#4a1d1d; background:#1a0909; }
  .uncap-strip { display:flex; flex-wrap:wrap; gap:7px; margin:8px 0 10px; }
  .u-chip { background:#0a131c; border:1px solid #1c3647; color:#bfefff; border-radius:6px; padding:4px 9px; font-size:11px; font-weight:700; }
  .m-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(270px,1fr)); gap:7px; }
  .m-badge { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:8px 10px; display:flex; justify-content:space-between; align-items:center; gap:8px; font-size:11.5px; }
  .m-name { color:#d0dbee; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .m-nums { display:flex; align-items:center; gap:5px; white-space:nowrap; }
  .hi { color:var(--acc); }
  .mut { color:var(--mut); }
  .fleet-strip { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:8px; }
  .node-card { background:var(--card); border:1px solid var(--line); border-radius:9px; padding:9px 11px; font-size:11.5px; display:flex; flex-direction:column; gap:4px; }
  .node-top { display:flex; justify-content:space-between; align-items:center; }
  .disc-pills { display:flex; flex-wrap:wrap; gap:7px; margin-top:16px; padding-top:14px; border-top:1px solid var(--line); align-items:center; }
  .d-link { background:var(--card); border:1px solid var(--line); color:#c5d4ec; padding:5px 10px; border-radius:6px; font-size:11.5px; text-decoration:none; font-weight:700; }
  .d-link:hover { border-color:var(--acc); color:var(--acc); }
</style>
</head>
<body>
<div class="wrap">
  <section class="hero">
    <div class="status-line">
      <span class="badge"><span id="fl-dot" class="dot"></span><span id="live-pill">LIVE · EDGE · UNCAPPED</span></span>
      <span id="fl-meta" class="mut" style="font-size:11px;">Burn $${initialPricing.liveBurnUsdPerHr.toFixed(3)}/hr · Rev $${initialPricing.liveRevUsdPerHr.toFixed(4)}/hr · Margin 1.35x</span>
    </div>

    <div class="hero-main">
      <div>
        <div class="hero-num" id="hero-1k">$${initialPricing.effectiveCostPer1k.toFixed(2)} <span style="font-size:18px;color:var(--mut);font-weight:700;">/ 1k calls</span></div>
        <div class="hero-sub">
          <span class="delta" id="hero-mult">${initialPricing.vsHeliusLowUtilMultiplier.toFixed(0)}x cheaper vs Helius $8.54/1k</span>
          <span class="pill" id="hero-cr">$${initialPricing.liveUsdPerCredit.toFixed(6)}/cr · ${initialPricing.microUsdcPerCredit} &#181;USDC</span>
          <span class="pill">0 RPS wall</span>
        </div>
      </div>
      <div style="text-align:right;">
        <div class="mut" style="font-size:10.5px;">SOLANA TIP</div>
        <div id="hero-slot" style="font-size:20px;font-weight:800;color:#d8e6ff;">hydrating...</div>
      </div>
    </div>

    <div class="cta-bar">
      <button id="copy-rpc-btn" class="btn-primary" type="button">Copy RPC Endpoint</button>
      <code class="url-chip">https://holosol.xyz/rpc</code>
      <button id="probe-500-btn" class="btn-probe" type="button">Test 500-Key Quote</button>
    </div>

    <div class="disc-line">
      <span>Rails: <b>USDC</b> / <b>SOL</b> (<code>${env.TREASURY_SOL.slice(0, 8)}...${env.TREASURY_SOL.slice(-6)}</code>) · <b>NOFLOWERS</b> Elysium 99901 (<code>${payToEvm.slice(0, 8)}...${payToEvm.slice(-4)}</code>)</span>
      <span>Volume tier: <b>1.0x &rarr; 0.55x</b></span>
      <span>Free: <b>getHealth · getVersion · eth_chainId</b></span>
    </div>

    <div id="probe-res"></div>
  </section>

  <div class="sec-title">
    <span>Real-Time Break-Even Promotion</span>
    <span id="be-meta">10x faster break-even at cold start</span>
  </div>
  <div class="tier-grid" id="tiers-grid">${tierRowsHtml}</div>

  <div class="sec-title">
    <span>Live Per-Method Fees &amp; Uncapped Auto-Chunking</span>
    <span>No 100-key / 256-sig / 1k-log caps</span>
  </div>
    <div class="uncap-strip">
    <span class="u-chip">gRPC: grpc.holosol.xyz:443 / :10000 (Yellowstone LIVE)</span>
    <span class="u-chip">WSS: wss://rpc.holosol.xyz / :8900 (LIVE)</span>
    <span class="u-chip">getMultipleAccounts: 10k keys</span>
    <span class="u-chip">getSignatureStatuses: 10k sigs</span>
    <span class="u-chip">getSignaturesForAddress: 10k history</span>
    <span class="u-chip">getBlocks: 5M slots</span>
    <span class="u-chip">eth_getLogs: 500k blocks (/evm/{chain})</span>
    <span class="u-chip">Batch: 500 calls</span>
  </div>
  <div class="m-grid" id="methods-grid">${methodBadgesHtml}</div>

  <div class="sec-title">
    <span>Live Fleet</span>
    <span id="usage-meta">Reqs 0 · 402s 0 · Paid 0 · Cache 0%</span>
  </div>
  <div class="fleet-strip" id="fleet-grid"></div>

  <div class="disc-pills">
    <span class="mut" style="font-size:11px;font-weight:700;">DISCOVERY:</span>
    <a class="d-link" href="/.well-known/x402.json">x402.json</a>
    <a class="d-link" href="/.well-known/agent.json">agent.json</a>
    <a class="d-link" href="/.well-known/mcp.json">mcp</a>
    <a class="d-link" href="/llms.txt">llms.txt</a>
    <a class="d-link" href="/openapi.json">openapi</a>
    <a class="d-link" href="/x402/pricing">pricing</a>
    <a class="d-link" href="/api/fleet-stats">fleet-stats</a>
    <a class="d-link" href="${env.REPO_IAAS}" target="_blank" rel="noopener noreferrer">github &#8599;</a>
  </div>
</div>

<script>
(function(){
  function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); }
  function setTxt(id, v){ var el = document.getElementById(id); if (el) el.textContent = v; }

  var copyBtn = document.getElementById("copy-rpc-btn");
  if (copyBtn) {
    copyBtn.addEventListener("click", function(){
      if (navigator.clipboard) navigator.clipboard.writeText("https://holosol.xyz/rpc").catch(function(){});
      copyBtn.textContent = "Copied \\u2713";
      setTimeout(function(){ copyBtn.textContent = "Copy RPC Endpoint"; }, 1400);
    });
  }

  var probeBtn = document.getElementById("probe-500-btn");
  if (probeBtn) {
    probeBtn.addEventListener("click", async function(){
      var box = document.getElementById("probe-res");
      probeBtn.textContent = "Quoting 500 keys...";
      try {
        var keys = [];
        for (var i = 0; i < 500; i++) keys.push("11111111111111111111111111111111");
        var t0 = performance.now();
        var r = await fetch("/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [keys] })
        });
        var ms = Math.round(performance.now() - t0);
        var j = await r.json();
        var d = j && j.error && j.error.data ? j.error.data : {};
        var usdc = d.paymentRequired && d.paymentRequired.accepts && d.paymentRequired.accepts[0] ? d.paymentRequired.accepts[0].amount : "?";
        if (box) {
          box.style.display = "block";
          box.innerHTML = '<b class="hi">HTTP ' + r.status + ' (' + ms + 'ms)</b> · 500-key <code>getMultipleAccounts</code> -> <b>' + esc(d.creditsRequired) + ' cr</b> · <b class="hi">$' + Number(d.feePerCallUsd || 0).toFixed(5) + '</b> (' + esc(usdc) + ' &#181;USDC) · usage mult <b>' + Number(d.methodUsageMult || 1).toFixed(2) + 'x</b> · auto-chunked &lt;=100';
        }
      } catch (e) {
        if (box) { box.style.display = "block"; box.textContent = "Probe failed"; }
      } finally {
        probeBtn.textContent = "Test 500-Key Quote";
      }
    });
  }

  async function refresh(){
    try {
      var res = await fetch("/api/fleet-stats", { cache: "no-store" });
      if (!res.ok) return;
      var d = await res.json();
      var p = d.pricing || {};
      var u = d.usage || {};
      var nodes = Array.isArray(d.nodes) ? d.nodes : [];
      var edge = nodes[0] || {};

      var dot = document.getElementById("fl-dot");
      if (dot) dot.className = "dot" + (d.nodesHealthy > 0 ? "" : " bad");
      setTxt("live-pill", "LIVE · " + Number(edge.rttMs || 0) + "ms · UNCAPPED");
      setTxt("fl-meta", "Burn $" + Number(p.liveBurnUsdPerHr || 0).toFixed(3) + "/hr · Rev $" + Number(p.liveRevUsdPerHr || 0).toFixed(4) + "/hr · EWMA " + Math.round(Number(p.ewmaCreditsPerHr || 0)).toLocaleString() + " cr/hr");
      var h1k = document.getElementById("hero-1k");
      if (h1k) h1k.innerHTML = '$' + Number(p.effectiveCostPer1k || 0).toFixed(2) + ' <span style="font-size:18px;color:var(--mut);font-weight:700;">/ 1k calls</span>';
      setTxt("hero-mult", Number(p.vsHeliusLowUtilMultiplier || 0).toFixed(0) + "x cheaper vs Helius $8.54/1k");
      setTxt("hero-cr", "$" + Number(p.liveUsdPerCredit || 0).toFixed(6) + "/cr · " + Number(p.microUsdcPerCredit || 0) + " \\u00b5USDC");
      setTxt("hero-slot", edge.slot > 0 ? "#" + Number(edge.slot).toLocaleString() : "n/a");

      var tGrid = document.getElementById("tiers-grid");
      if (tGrid && Array.isArray(p.tiers)) {
        tGrid.innerHTML = p.tiers.map(function(t){
          var isLive = t.status === "LIVE";
          var pct = Number(t.promotionProgressPct || 0);
          return '<div class="tier-pill">' +
            '<div class="tier-top"><b>' + esc(t.label.replace(" ($", " · $").replace(")", "")) + '</b><span class="hi">' + Number(t.breakEvenRps || 0).toFixed(2) + ' RPS</span><span class="pill ' + (isLive ? '' : 'standby') + '">' + (isLive ? 'LIVE' : 'STANDBY') + ' ' + pct.toFixed(0) + '%</span></div>' +
            '<div class="track"><div class="fill" style="width:' + Math.max(pct, isLive ? 2 : 0) + '%"></div></div>' +
          '</div>';
        }).join("");
      }

      var mGrid = document.getElementById("methods-grid");
      if (mGrid && Array.isArray(d.methodFees)) {
        mGrid.innerHTML = d.methodFees.map(function(m){
          return '<div class="m-badge">' +
            '<span class="m-name">' + esc(m.label) + '</span>' +
            '<span class="m-nums"><b class="hi">$' + Number(m.feePerCallUsd || 0).toFixed(5) + '</b> <span class="pill ' + (Number(m.methodUsageMult || 1) > 1.05 ? 'standby' : '') + '">' + Number(m.methodUsageMult || 1).toFixed(2) + 'x</span> <span class="mut">' + Number(m.credits || 0) + 'cr</span></span>' +
          '</div>';
        }).join("");
      }

      setTxt("usage-meta", "Reqs " + Number(u.totalHttpRequests || 0).toLocaleString() + " · 402s " + Number(u.totalX402Challenges || 0).toLocaleString() + " · Paid " + Number(u.totalX402Settlements || 0).toLocaleString() + " · Cache " + Number(u.cacheHitRatePct || 0).toFixed(1) + "%");

      var fGrid = document.getElementById("fleet-grid");
      if (fGrid) {
        fGrid.innerHTML = nodes.map(function(n){
          var cls = n.status === "LIVE" ? "" : (n.status === "DEGRADED" ? "bad" : "standby");
          return '<div class="node-card">' +
            '<div class="node-top"><b>' + esc(n.name) + ' <span class="mut">(' + esc(n.region) + ')</span></b><span class="pill ' + cls + '">' + esc(n.status) + '</span></div>' +
            '<div class="mut">' + (n.slot > 0 ? 'Tip #' + Number(n.slot).toLocaleString() + ' · ' + Number(n.rttMs || 0) + 'ms · ' : '') + '$' + Number(n.hourlyBurnUsd || 0).toFixed(3) + '/hr · ' + esc(n.statusDetail || '') + '</div>' +
          '</div>';
        }).join("");
      }
    } catch (e) {}
  }

  refresh();
  setInterval(refresh, 10000);
})();
</script>
</body>
</html>`;
}

async function routeRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const activeBurn = getActiveBurnUsdPerHr(env);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers":
          "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE, SIGN-IN-WITH-X",
        "access-control-expose-headers":
          "PAYMENT-REQUIRED, PAYMENT-RESPONSE, Link, X-Holosol-Discovery, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Fee-Usd, X-Holosol-Usage-Mult, X-Holosol-Caller-Mult, X-Holosol-Credits-Required, X-Holosol-Credits-Charged, X-Holosol-Cache, X-Holosol-Plane, X-Holosol-Auto-Chunks",
        "access-control-max-age": "86400",
      },
    });
  }

  if (request.method === "POST" && (url.pathname === "/rpc" || url.pathname === "/")) {
    return handleRpcPost(request, env, runtime, activeBurn);
  }

  if (request.method === "POST" && url.pathname.startsWith("/evm/")) {
    const chain = url.pathname.slice("/evm/".length).split("/")[0].toLowerCase();
    const evmUrl = chain === "elysium" ? env.ELYSIUM_RPC : DEFAULT_EVM_UPSTREAMS[chain];
    if (!evmUrl) {
      return Response.json(
        { error: `unsupported EVM chain '${chain}'; supported: base, ethereum, arbitrum, hyperevm, elysium` },
        { status: 404, headers: { "access-control-allow-origin": "*" } }
      );
    }
    return handleRpcPost(request, env, runtime, activeBurn, {
      url: evmUrl,
      planeLabel: `evm-${chain}`,
    });
  }

  if (request.method === "POST" && url.pathname === "/mcp") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return handleMcpPost(request, runtime, pricing, () => computeFleetStats(env));
  }

  if (url.pathname === "/.well-known/x402.json") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const methodFees = getMethodFeesSnapshot(runtime, pricing);
    return new Response(JSON.stringify(wellKnownX402(env, pricing, methodFees), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      },
    });
  }

  if (url.pathname === "/.well-known/agent.json") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(JSON.stringify(buildAgentCard(env, pricing), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      },
    });
  }

  if (url.pathname === "/.well-known/mcp.json") {
    return new Response(JSON.stringify(buildMcpManifest(), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/llms.txt") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(buildLlmsTxt(pricing), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      },
    });
  }

  if (url.pathname === "/openapi.json") {
    return new Response(JSON.stringify(buildOpenApiSpec(), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/robots.txt") {
    return new Response(buildRobotsTxt(), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/x402/pricing") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const methodFees = getMethodFeesSnapshot(runtime, pricing);
    return new Response(
      JSON.stringify(
        {
          x402Version: 2,
          updatedAt: new Date().toISOString(),
          pricing,
          methodFees,
          uncappedGetMultipleAccounts: UNCAPPED_GMA_DISCOVERY,
          uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
          agentGuide: buildAgentGuide(env, pricing, runtime),
        },
        null,
        2
      ),
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
        },
      }
    );
  }

  if (url.pathname === "/api/fleet-stats") {
    const stats = await computeFleetStats(env);
    return new Response(JSON.stringify(stats, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store, max-age=0",
      },
    });
  }

  if (url.pathname === "/api/stream-info") {
    const info = await fetchStreamInfo(env);
    return new Response(JSON.stringify(info, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store, max-age=0",
      },
    });
  }

  if (url.pathname === "/og.svg") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(renderOgSvg(env, pricing), {
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/health") {
    const edgeHealth = await probeHeliusEdgeHealth(env, runtime);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return Response.json(
      {
        status: edgeHealth.healthy ? "ok" : "degraded",
        service: "holosol-xyz",
        activeBackend: "helius-edge",
        heliusEdge: {
          healthy: edgeHealth.healthy,
          configured: edgeHealth.configured,
          slot: edgeHealth.slot,
          rttMs: edgeHealth.rttMs,
          ...(edgeHealth.error ? { error: redactSecrets(edgeHealth.error, env.HELIUS_RPC_URL) } : {}),
        },
        liveUsdPerCredit: pricing.liveUsdPerCredit,
        effectiveCostPer1k: pricing.effectiveCostPer1k,
      },
      { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } }
    );
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const methodFees = getMethodFeesSnapshot(runtime, pricing);
    return new Response(renderHtml(env, pricing, methodFees), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  return Response.json(
    {
      error: "Not Found",
      discovery: "https://holosol.xyz/.well-known/x402.json",
    },
    { status: 404, headers: { "access-control-allow-origin": "*" } }
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const resp = await routeRequest(request, env);
    return withDiscoveryHeaders(resp);
  },
};
