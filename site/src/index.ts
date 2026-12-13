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
  GatewayEnv,
  TREASURY_EVM_DEFAULT,
  buildAgentGuide,
  createEdgeRuntime,
  getCurrentPricingSnapshot,
  getLiveEwmaCreditsPerHr,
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
const ACTIVE_NODE_TIMEOUT_MS = 1800;

const runtime = createEdgeRuntime();

const DEFAULT_FLEET_NODES: FleetNodeConfig[] = [
  {
    name: "holosol-eu-1",
    region: "SE-Stockholm",
    url: "https://eu1.holosol.xyz",
    hourlyBurnEur: 2.011,
    mode: "standby",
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
    // fall through to defaults
  }
  return DEFAULT_FLEET_NODES;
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
  leaves?: Array<{
    healthy?: boolean;
    slot?: number;
    rttMs?: number;
  }>;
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
  e8ArchiveFirstSlot?: number | null;
  e8_archive_first_slot?: number | null;
  e8ArchiveLastSlot?: number | null;
  e8_archive_last_slot?: number | null;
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
  firstSeenDedupedCount?: number | null;
  first_seen_deduped_count?: number | null;
  replayedEventsTotal?: number | null;
  replayed_events_total?: number | null;
}

async function fetchStreamInfo(env: Env) {
  const configs = parseFleetNodes(env);
  const activeConfigs = configs.filter((c) => c.mode === "active");
  const bareMetalOrigin = (env.BARE_METAL_RPC_ORIGIN ?? "https://rpc.holosol.xyz").replace(/\/$/, "");
  const wsFallback = `${bareMetalOrigin.replace(/^https?:\/\//, "wss://")}/ws`;

  if (activeConfigs.length === 0) {
    const edgeHealth = await probeHeliusEdgeHealth(env, runtime);
    return {
      available: edgeHealth.healthy,
      mode: "helius-edge",
      bareMetalStatus: "STANDBY: bare-metal promotes at 100% break-even",
      updatedAt: new Date().toISOString(),
      upstream: "helius-edge (CF Worker)",
      rttMs: edgeHealth.rttMs,
      nodesOnline: edgeHealth.healthy ? 1 : 0,
      nodesTotal: 1 + configs.length,
      grpcEndpoint: "https://grpc.holosol.xyz",
      wsEndpoint: wsFallback,
      streamEndpoint: `${bareMetalOrigin}/x402/stream`,
      headSlot: edgeHealth.slot > 0 ? edgeHealth.slot : null,
      firstAvailableReplaySlot: null,
      ramRingCapacitySlots: 4096,
      ramRingBufferedSlots: null,
      e8ArchiveFirstSlot: null,
      e8ArchiveLastSlot: null,
      e8ArchiveSlots: null,
      activeGrpcStreams: 0,
      activeSseStreams: 0,
      activeWsConnections: 0,
      firstSeenDedupedCount: 0,
      replayedEventsTotal: 0,
      peerRegions: ["global-cf-edge"],
      peerFailoverActive: false,
      nodeId: "helius-edge",
      nodeRegion: "Global-CF-Edge",
      nodes: [
        {
          name: "helius-edge",
          status: edgeHealth.healthy ? "LIVE" : "DEGRADED",
          healthy: edgeHealth.healthy,
          rttMs: edgeHealth.rttMs,
          headSlot: edgeHealth.slot > 0 ? edgeHealth.slot : null,
        },
        ...configs.map((c) => ({
          name: c.name,
          status: "STANDBY",
          statusDetail: "STANDBY: bare-metal promotes at 100% break-even",
          healthy: false,
          rttMs: 0,
        })),
      ],
    };
  }

  const probes = await Promise.all(
    activeConfigs.map(async (cfg) => {
      const base = cfg.url.replace(/\/$/, "");
      const res = await fetchJsonWithTimeout<StreamInfoUpstream>(`${base}/stream/info`, ACTIVE_NODE_TIMEOUT_MS);
      return { cfg, res };
    })
  );
  const ok = probes.filter((p) => p.res.ok && p.res.data);
  if (ok.length === 0) {
    const edgeHealth = await probeHeliusEdgeHealth(env, runtime);
    return {
      available: edgeHealth.healthy,
      mode: "helius-edge-fallback",
      updatedAt: new Date().toISOString(),
      upstream: "helius-edge (CF Worker)",
      rttMs: edgeHealth.rttMs,
      nodesOnline: edgeHealth.healthy ? 1 : 0,
      nodesTotal: 1 + configs.length,
      grpcEndpoint: "https://grpc.holosol.xyz",
      wsEndpoint: wsFallback,
      streamEndpoint: `${bareMetalOrigin}/x402/stream`,
      headSlot: edgeHealth.slot > 0 ? edgeHealth.slot : null,
      peerRegions: ["global-cf-edge"],
      peerFailoverActive: true,
      nodes: probes.map((p) => ({ name: p.cfg.name, healthy: false, rttMs: p.res.rttMs, error: p.res.error })),
    };
  }
  const first = ok[0].res.data!;
  return {
    available: true,
    mode: "bare-metal",
    updatedAt: new Date().toISOString(),
    upstream: ok.map((p) => `${p.cfg.url}/stream/info`).join(", "),
    rttMs: Math.max(...ok.map((p) => p.res.rttMs)),
    nodesOnline: ok.length,
    nodesTotal: configs.length,
    grpcEndpoint: String(first.grpcEndpoint ?? first.grpc_endpoint ?? "https://grpc.holosol.xyz"),
    wsEndpoint: String(first.wsEndpoint ?? first.ws_endpoint ?? wsFallback),
    streamEndpoint: String(first.streamEndpoint ?? first.stream_endpoint ?? `${bareMetalOrigin}/x402/stream`),
    headSlot: asNum(first.headSlot ?? first.head_slot) || null,
    firstAvailableReplaySlot: asNum(first.firstAvailableReplaySlot ?? first.first_available_replay_slot) || null,
    ramRingCapacitySlots: asNum(first.ramRingCapacitySlots ?? first.ram_ring_capacity_slots) || 4096,
    ramRingBufferedSlots: asNum(first.ramRingBufferedSlots ?? first.ram_ring_buffered_slots) || null,
    e8ArchiveSlots: asNum(first.e8ArchiveSlots ?? first.e8_archive_slots) || null,
    activeGrpcStreams: asNum(first.activeGrpcStreams ?? first.active_grpc_streams),
    activeSseStreams: asNum(first.activeSseStreams ?? first.active_sse_streams),
    activeWsConnections: asNum(first.activeWsConnections ?? first.active_ws_connections),
    peerRegions: Array.isArray(first.peerRegions ?? first.peer_regions)
      ? (first.peerRegions ?? first.peer_regions)
      : activeConfigs.map((c) => c.region),
    peerFailoverActive: Boolean(first.peerFailoverActive ?? first.peer_failover_active ?? false),
    nodes: probes.map((p) => ({ name: p.cfg.name, healthy: p.res.ok, rttMs: p.res.rttMs })),
  };
}

async function computeFleetStats(env: Env) {
  const configs = parseFleetNodes(env);
  const nowMs = Date.now();
  const nowUnix = Math.floor(nowMs / 1000);

  // Always probe Helius Edge (cached 5s in isolate, 0 key leaks)
  const edgeHealthPromise = probeHeliusEdgeHealth(env, runtime, nowMs);

  // Only poll bare-metal nodes explicitly marked active; standby nodes incur 0ms overhead!
  const activeConfigs = configs.filter((c) => c.mode === "active");
  const standbyConfigs = configs.filter((c) => c.mode !== "active");

  const [edgeHealth, activeProbes] = await Promise.all([
    edgeHealthPromise,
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
  let bareMetalBurnUsdPerHr = 0;
  let bareMetalRevRateUsdPerHr = 0;
  let bareMetalHealthyCount = 0;
  let leavesHealthy = edgeHealth.healthy ? 1 : 0;

  const bareMetalNodes = activeProbes.map(({ cfg, healthRes, metricsRes }) => {
    const h = healthRes.data;
    const m = metricsRes.data;
    const healthy = healthRes.ok && h?.status === "ok";
    if (healthy) bareMetalHealthyCount += 1;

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

    bareMetalBurnUsdPerHr += hourlyBurnUsd;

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
      bareMetalRevRateUsdPerHr += nodeSettledRevUsd / uptimeHours;
    }

    return {
      name: cfg.name,
      region: cfg.region,
      url: cfg.url,
      mode: "active" as const,
      status: healthy ? "LIVE" : "DEGRADED",
      statusDetail: healthy ? "ACTIVE BARE METAL" : "DEGRADED",
      healthy,
      leafHealthy,
      slot,
      rttMs,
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

  const liveBurnUsdPerHr = HELIUS_EDGE_BURN_USD_PER_HR + bareMetalBurnUsdPerHr;
  const ewmaCreditsPerHr = getLiveEwmaCreditsPerHr(runtime, nowMs);
  const pricing: DynamicPricingSnapshot = computePricingSnapshot(
    liveBurnUsdPerHr,
    ewmaCreditsPerHr,
    bareMetalRevRateUsdPerHr,
    bareMetalHealthyCount > 0,
    DEFAULT_PRICING_CONFIG
  );

  const edgeNode = {
    name: "helius-edge",
    region: "Global-CF-Edge",
    url: "https://holosol.xyz/rpc",
    mode: "active" as const,
    status: edgeHealth.healthy ? "LIVE" : "DEGRADED",
    statusDetail: edgeHealth.healthy
      ? `LIVE · Helius Edge ($${HELIUS_EDGE_MONTHLY_USD}/mo baseline)`
      : edgeHealth.error ?? "upstream degraded",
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

  const nodes = [edgeNode, ...bareMetalNodes, ...standbyNodes];
  const activeNodesTotal = 1 + bareMetalNodes.length;
  const activeNodesHealthy = (edgeHealth.healthy ? 1 : 0) + bareMetalHealthyCount;
  const cacheHitRatePct =
    totalHttpRequests > 0 ? Number(((totalCacheHits / totalHttpRequests) * 100).toFixed(2)) : 0;

  return {
    updatedAt: new Date(nowMs).toISOString(),
    activeBackend: bareMetalHealthyCount > 0 ? "bare-metal+helius-edge" : "helius-edge",
    nodesTotal: nodes.length,
    nodesActive: activeNodesTotal,
    nodesHealthy: activeNodesHealthy,
    nodesStandby: standbyNodes.length,
    leavesHealthy,
    pricing,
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

function wellKnownX402(env: Env, pricing: DynamicPricingSnapshot) {
  const edgeOrigin = "https://holosol.xyz";
  const bareMetalOrigin = (env.BARE_METAL_RPC_ORIGIN ?? "https://rpc.holosol.xyz").replace(/\/$/, "");
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  return {
    x402Version: 2,
    brand: "Holosol",
    site: edgeOrigin,
    activeBackend: "helius-edge",
    bareMetalStatus: "STANDBY: bare-metal promotes at 100% break-even",
    rpcEndpoint: `${edgeOrigin}/rpc`,
    rpcPostRoot: `${edgeOrigin}/`,
    bareMetalRpcOrigin: `${bareMetalOrigin}/`,
    pricingEndpoint: `${edgeOrigin}/x402/pricing`,
    fleetStatsEndpoint: `${edgeOrigin}/api/fleet-stats`,
    streamInfoEndpoint: `${edgeOrigin}/api/stream-info`,
    pricing,
    methodWeights: METHOD_CREDIT_WEIGHTS,
    agentGuide: buildAgentGuide(env, pricing, edgeOrigin),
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
        notes: "Zero-gas 175-byte Ed25519 monotonic vouchers verified at edge in sub-ms.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        payTo: env.TREASURY_SOL,
        symbol: "USDC",
        sessionCreditsPerUsd: pricing.sessionCreditsPerUsd,
        notes: "On-chain USDC transfer verified against Solana mainnet; mints live dynamic credits.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "So11111111111111111111111111111111111111112",
        payTo: env.TREASURY_SOL,
        symbol: "SOL",
        liveLamportsPerCredit: pricing.lamportsPerCredit,
        notes: "Direct SOL transfer verified on Solana mainnet; mints live dynamic credits.",
      },
      {
        scheme: "exact",
        network: "eip155:99901",
        asset: env.NOFLOWERS_CA,
        symbol: "NOFLOWERS",
        payTo: payToEvm,
        rpcUrl: env.ELYSIUM_RPC,
        notes: "Immutable ERC-20 on Elysium (99901 / Montra Markets). Direct Transfer receipt verified on-chain.",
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
      <stop offset="55%" stop-color="#0e1420"/>
      <stop offset="100%" stop-color="#07120e"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#52ffa8"/>
      <stop offset="55%" stop-color="#22d3ee"/>
      <stop offset="100%" stop-color="#6ea8fe"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <rect x="28" y="28" width="1144" height="574" rx="22" fill="#0d1118" stroke="#222836" stroke-width="2"/>
  <rect x="28" y="28" width="1144" height="6" rx="3" fill="url(#accent)"/>
  <rect x="72" y="78" width="690" height="36" rx="18" fill="#0b1a14" stroke="#52ffa8" stroke-width="1.5"/>
  <text x="94" y="102" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16" font-weight="700">HOLOSOL · x402 v2 · REAL-TIME BREAK-EVEN EDGE GATEWAY</text>
  <text x="72" y="198" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="60" font-weight="800">holosol.xyz</text>
  <text x="72" y="252" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="21">Pay-per-credit Solana RPC · Auto-scales price down with volume · Bare metal promotes at 100%</text>
  <rect x="72" y="294" width="330" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="96" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">LIVE DYNAMIC RATE</text>
  <text x="96" y="378" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="34" font-weight="800">$${pricing.effectiveCostPer1k.toFixed(2)} / 1k</text>
  <text x="96" y="406" fill="#ffd166" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14">${pricing.vsHeliusLowUtilMultiplier.toFixed(0)}x cheaper than Helius $8.54/1k</text>
  <rect x="424" y="294" width="340" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="448" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">BREAK-EVEN RPS (HELIUS EDGE)</text>
  <text x="448" y="378" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="34" font-weight="800">${heliusTier.breakEvenRps.toFixed(2)} RPS</text>
  <text x="448" y="406" fill="#6ea8fe" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14">${heliusTier.speedupVsStatic.toFixed(1)}x lower than static $0.000005/cr</text>
  <rect x="786" y="294" width="342" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="810" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">3 NATIVE x402 v2 RAILS</text>
  <text x="810" y="374" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22" font-weight="700">USDC · SOL · NOFLOWERS</text>
  <text x="810" y="406" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14">CA: ${env.NOFLOWERS_CA.slice(0, 14)}...${env.NOFLOWERS_CA.slice(-6)}</text>
  <rect x="72" y="458" width="1056" height="96" rx="14" fill="#091314" stroke="#1f3b36" stroke-width="1.5"/>
  <text x="98" y="498" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="20" font-weight="700">POST https://holosol.xyz/rpc  |  GET /.well-known/x402.json</text>
  <text x="98" y="532" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16">Burn: $${pricing.liveBurnUsdPerHr.toFixed(3)}/hr ($49/mo) · Cherry 9900X &amp; 7965WX on standby until 100% funded</text>
</svg>`;
}

function renderHtml(env: Env, initialPricing: DynamicPricingSnapshot): string {
  const ogTitle = "Holosol x402 v2: Real-Time Break-Even Solana RPC Gateway";
  const ogDesc = `Live pay-per-credit Solana RPC at $${initialPricing.effectiveCostPer1k.toFixed(2)}/1k reqs (${initialPricing.vsHeliusLowUtilMultiplier.toFixed(0)}x cheaper than Helius $8.54/1k). Dynamic break-even curve scales down automatically with volume; Cherry bare metal promotes at 100% funded.`;
  const heliusTier = initialPricing.tiers[0];
  const cherry9900x = initialPricing.tiers[1];
  const cherry7965wx = initialPricing.tiers[2];
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Holosol x402 v2 | Real-Time Break-Even Solana RPC</title>
<meta name="description" content="${ogDesc}" />
<link rel="canonical" href="https://holosol.xyz/" />
<link rel="icon" type="image/svg+xml" href="/og.svg" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="Holosol" />
<meta property="og:title" content="${ogTitle}" />
<meta property="og:description" content="${ogDesc}" />
<meta property="og:url" content="https://holosol.xyz/" />
<meta property="og:image" content="https://holosol.xyz/og.svg" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${ogTitle}" />
<meta name="twitter:description" content="${ogDesc}" />
<meta name="twitter:image" content="https://holosol.xyz/og.svg" />
<style>
  :root { --bg:#07080b; --card:#10131a; --line:#222836; --fg:#e8edf7; --mut:#8b95ab; --acc:#52ffa8; --acc2:#6ea8fe; --warn:#ffd166; --bad:#ff6b6b; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; }
  .wrap { max-width:980px; margin:0 auto; padding:28px 18px 64px; }
  h1 { font-size:28px; margin:0 0 8px; letter-spacing:-0.02em; }
  h2 { font-size:15px; margin:28px 0 10px; color:var(--acc); text-transform:uppercase; letter-spacing:0.06em; }
  p { color:var(--mut); margin:0 0 12px; }
  a { color:var(--acc2); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .top-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; margin-bottom:14px; }
  .badge { display:inline-flex; align-items:center; gap:7px; padding:4px 10px; border:1px solid #265f4b; background:#091813; color:var(--acc); border-radius:999px; font-size:11.5px; font-weight:700; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--acc); box-shadow:0 0 8px var(--acc); }
  .dot.warn { background:var(--warn); box-shadow:0 0 8px var(--warn); }
  .dot.bad { background:var(--bad); box-shadow:0 0 8px var(--bad); }
  .cta-strip { display:flex; flex-wrap:wrap; align-items:center; gap:10px; background:var(--card); border:1px solid #265f4b; border-radius:10px; padding:12px 14px; margin:14px 0 18px; }
  .btn-primary { background:var(--acc); color:#05130c; font-weight:800; padding:10px 16px; border-radius:7px; cursor:pointer; border:0; font:800 13px inherit; }
  .btn-primary:hover { filter:brightness(1.06); }
  .btn-sec { background:#0b0d13; color:var(--fg); border:1px solid var(--line); padding:8px 12px; border-radius:7px; font:600 12px inherit; cursor:pointer; display:inline-block; }
  .btn-sec:hover { border-color:var(--acc); color:var(--acc); text-decoration:none; }
  .code-pill { background:#0b0d13; border:1px solid var(--line); border-radius:6px; padding:6px 10px; color:#d8e6ff; font-size:12px; overflow-wrap:anywhere; }
  .viz { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px; margin:14px 0; }
  .viz-top { display:flex; flex-wrap:wrap; gap:10px; justify-content:space-between; align-items:center; margin-bottom:12px; }
  .kpi-row { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:10px; margin:10px 0 14px; }
  .kpi { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:10px 12px; min-width:0; }
  .kpi .lbl { font-size:10.5px; color:var(--mut); text-transform:uppercase; letter-spacing:0.04em; }
  .kpi .val { font-size:21px; font-weight:800; margin-top:2px; }
  .kpi .sub { font-size:11px; color:var(--mut); margin-top:3px; }
  .hi { color:var(--acc); }
  .warn { color:var(--warn); }
  .bad { color:var(--bad); }
  .pill { display:inline-block; padding:2px 7px; border:1px solid #265f4b; background:#091813; color:var(--acc); border-radius:5px; font-size:10.5px; font-weight:700; white-space:nowrap; }
  .pill.standby { color:var(--warn); border-color:#4d3f1a; background:#191407; }
  .pill.bad { color:var(--bad); border-color:#4a1d1d; background:#1a0909; }
  .tier-row { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:11px 12px; margin:8px 0; }
  .tier-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px; font-size:12.5px; }
  .track { height:12px; background:#07080b; border:1px solid var(--line); border-radius:999px; overflow:hidden; }
  .fill { height:100%; background:linear-gradient(90deg,#52ffa8,#22d3ee); min-width:2px; transition:width .25s ease; }
  .chip-strip { display:flex; flex-wrap:wrap; gap:8px; margin:10px 0; font-size:11.5px; }
  .chip { background:#0b0d13; border:1px solid var(--line); border-radius:6px; padding:4px 9px; color:var(--mut); }
  .chip b { color:var(--fg); }
  table { width:100%; border-collapse:collapse; font-size:12px; margin:8px 0 0; }
  th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); white-space:nowrap; }
  th { color:var(--mut); font-weight:600; }
  pre { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:12px; overflow-x:auto; color:#d8e6ff; font-size:12px; margin:10px 0 0; max-height:260px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:10px; margin:10px 0; }
  .card { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:12px; min-width:0; overflow-wrap:anywhere; }
  .card b { display:block; margin-bottom:4px; color:var(--fg); }
  footer { margin-top:34px; padding-top:16px; border-top:1px solid var(--line); color:var(--mut); font-size:11.5px; display:flex; flex-wrap:wrap; justify-content:space-between; gap:10px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top-bar">
    <span class="badge"><span id="fl-dot" class="dot"></span>HELIUS-EDGE LIVE · x402 v2 DYNAMIC PRICING</span>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <a class="btn-sec" href="/.well-known/x402.json">x402.json</a>
      <a class="btn-sec" href="/x402/pricing">/x402/pricing</a>
      <a class="btn-sec" href="/api/fleet-stats">/api/fleet-stats</a>
      <a class="btn-sec" href="${env.REPO_IAAS}" target="_blank" rel="noopener noreferrer">GitHub &#8599;</a>
    </div>
  </div>

  <h1>holosol.xyz: real-time break-even Solana x402 RPC</h1>
  <p>Zero signup. Zero idle bare-metal burn. Price auto-drops from <b class="hi">$0.00005/cr</b> to <b class="hi">$0.000005/cr</b> as paid RPS scales, and Cherry metal promotes only when funded to 100%.</p>

  <div class="cta-strip">
    <button id="probe-btn" class="btn-primary" type="button">Test Live 402 Pricing Now</button>
    <code class="code-pill">POST https://holosol.xyz/rpc</code>
    <button class="btn-sec copy-btn" type="button" data-copy="curl -i https://holosol.xyz/rpc -H 'Content-Type: application/json' -d '{&quot;jsonrpc&quot;:&quot;2.0&quot;,&quot;id&quot;:1,&quot;method&quot;:&quot;getSlot&quot;,&quot;params&quot;:[]}'">Copy curl</button>
    <span id="probe-status" style="font-size:12px;color:var(--mut);">Returns live HTTP 402 + PAYMENT-REQUIRED + agentGuide</span>
  </div>
  <pre id="probe-out" style="display:none;"></pre>

  <div class="viz">
    <div class="viz-top">
      <b style="font-size:15px;">Real-Time Break-Even Optimizer</b>
      <span id="fl-meta" style="font-size:11.5px;color:var(--mut);">Live SSR snapshot · hydrating 10s poll...</span>
    </div>

    <div class="kpi-row">
      <div class="kpi">
        <div class="lbl">Live Price / Credit</div>
        <div class="val hi" id="p-usd">$${initialPricing.liveUsdPerCredit.toFixed(6)}</div>
        <div class="sub" id="p-units">${initialPricing.microUsdcPerCredit} &#181;USDC · ${initialPricing.lamportsPerCredit} lamports</div>
      </div>
      <div class="kpi">
        <div class="lbl">Effective Cost / 1k Reqs</div>
        <div class="val hi" id="p-1k">$${initialPricing.effectiveCostPer1k.toFixed(3)}</div>
        <div class="sub" id="p-vs-helius">${initialPricing.vsHeliusLowUtilMultiplier.toFixed(1)}x cheaper than Helius $8.54/1k</div>
      </div>
      <div class="kpi">
        <div class="lbl">Active Burn / Live Rev</div>
        <div class="val warn" id="p-burn">$${initialPricing.liveBurnUsdPerHr.toFixed(3)}/hr</div>
        <div class="sub" id="p-rev">Rev: $${initialPricing.liveRevUsdPerHr.toFixed(4)}/hr · EWMA ${Math.round(initialPricing.ewmaCreditsPerHr)} cr/hr</div>
      </div>
      <div class="kpi">
        <div class="lbl">Helius Break-Even RPS</div>
        <div class="val hi" id="p-be-rps">${heliusTier.breakEvenRps.toFixed(2)} RPS</div>
        <div class="sub" id="p-be-speedup">${heliusTier.speedupVsStatic.toFixed(1)}x lower vs static (${heliusTier.staticBreakEvenRps.toFixed(2)} RPS)</div>
      </div>
    </div>

    <div class="chip-strip">
      <span class="chip">Margin: <b>${initialPricing.targetMargin}x</b></span>
      <span class="chip">cache_hit: <b>${METHOD_CREDIT_WEIGHTS.cache_hit} cr</b></span>
      <span class="chip">standard_read: <b>${METHOD_CREDIT_WEIGHTS.standard_read} cr</b></span>
      <span class="chip">getTokenAccountsByOwner: <b>${METHOD_CREDIT_WEIGHTS.getTokenAccountsByOwner} cr</b></span>
      <span class="chip">sendTransaction: <b>${METHOD_CREDIT_WEIGHTS.sendTransaction} cr</b></span>
      <span class="chip">getProgramAccounts: <b>${METHOD_CREDIT_WEIGHTS.getProgramAccounts} cr</b></span>
    </div>

    <div id="tiers-box">
      <div class="tier-row">
        <div class="tier-head">
          <span><b>${heliusTier.label}</b> · $${heliusTier.hourlyBurnUsd.toFixed(3)}/hr · Break-even <b class="hi">${heliusTier.breakEvenRps.toFixed(2)} RPS</b></span>
          <span><span class="pill">LIVE</span> <b id="t-helius-pct">${heliusTier.promotionProgressPct.toFixed(1)}%</b></span>
        </div>
        <div class="track"><div class="fill" id="t-helius-bar" style="width:${Math.max(heliusTier.promotionProgressPct, 1)}%"></div></div>
      </div>
      <div class="tier-row">
        <div class="tier-head">
          <span><b>${cherry9900x.label}</b> · $${cherry9900x.hourlyBurnUsd.toFixed(3)}/hr · Break-even <b class="hi">${cherry9900x.breakEvenRps.toFixed(2)} RPS</b></span>
          <span><span class="pill standby">STANDBY · promotes at 100%</span> <b id="t-9900x-pct">${cherry9900x.promotionProgressPct.toFixed(1)}%</b></span>
        </div>
        <div class="track"><div class="fill" id="t-9900x-bar" style="width:${cherry9900x.promotionProgressPct}%"></div></div>
      </div>
      <div class="tier-row">
        <div class="tier-head">
          <span><b>${cherry7965wx.label}</b> · $${cherry7965wx.hourlyBurnUsd.toFixed(3)}/hr · Break-even <b class="hi">${cherry7965wx.breakEvenRps.toFixed(2)} RPS</b></span>
          <span><span class="pill standby">STANDBY · promotes at 100%</span> <b id="t-7965wx-pct">${cherry7965wx.promotionProgressPct.toFixed(1)}%</b></span>
        </div>
        <div class="track"><div class="fill" id="t-7965wx-bar" style="width:${cherry7965wx.promotionProgressPct}%"></div></div>
      </div>
    </div>
  </div>

  <div class="viz">
    <div class="viz-top">
      <b style="font-size:15px;">Live Fleet &amp; Promotion Status</b>
      <span id="fl-usage-meta" style="font-size:11.5px;color:var(--mut);">Reqs: 0 · 402s: 0 · Paid: 0 · Cache: 0%</span>
    </div>
    <div style="overflow-x:auto;">
      <table>
        <thead>
          <tr><th>Node</th><th>Region</th><th>Status</th><th>Solana Tip</th><th>Latency</th><th>Active Burn</th><th>Notes</th></tr>
        </thead>
        <tbody id="fl-nodes">
          <tr>
            <td><b>helius-edge</b></td>
            <td>Global-CF-Edge</td>
            <td><span class="pill">LIVE</span></td>
            <td>hydrating...</td>
            <td>-</td>
            <td class="hi">$0.068/hr</td>
            <td>$49/mo baseline · edge-cached</td>
          </tr>
          <tr>
            <td>holosol-eu-1</td>
            <td>SE-Stockholm</td>
            <td><span class="pill standby">STANDBY</span></td>
            <td>-</td>
            <td>0ms (parked)</td>
            <td>$0.000/hr</td>
            <td>STANDBY: bare-metal promotes at 100% break-even</td>
          </tr>
          <tr>
            <td>holosol-fra-1</td>
            <td>DE-Frankfurt</td>
            <td><span class="pill standby">STANDBY</span></td>
            <td>-</td>
            <td>0ms (parked)</td>
            <td>$0.000/hr</td>
            <td>STANDBY: bare-metal promotes at 100% break-even</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>

  <h2>3 Native x402 v2 Rails</h2>
  <div class="grid">
    <div class="card">
      <b>Solana USDC</b>
      <p style="margin:0;"><code>batch-settlement</code> 175B Ed25519 voucher or <code>exact</code> transfer to <code>${env.TREASURY_SOL}</code>.</p>
    </div>
    <div class="card">
      <b>Solana Native SOL</b>
      <p style="margin:0;"><code>batch-settlement</code> voucher or <code>exact</code> SOL transfer to <code>${env.TREASURY_SOL}</code>.</p>
    </div>
    <div class="card">
      <b>$NOFLOWERS (Elysium 99901)</b>
      <p style="margin:0;">ERC-20 <code>${env.NOFLOWERS_CA}</code> to <code>${payToEvm}</code> via <code>${env.ELYSIUM_RPC}</code>.</p>
    </div>
  </div>

  <footer>
    <span>Holosol x402 v2 · Live Edge Gateway: <code>https://holosol.xyz/rpc</code></span>
    <span><a href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">noflowers.fyi</a> · <a href="https://torosol.fun" target="_blank" rel="noopener noreferrer">torosol.fun</a> · <a href="${env.REPO_AGAVE}" target="_blank" rel="noopener noreferrer">agave</a></span>
  </footer>
</div>

<script>
(function(){
  function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); }
  function setTxt(id, v){ var el = document.getElementById(id); if (el) el.textContent = v; }

  document.addEventListener("click", function(ev){
    var btn = ev.target && ev.target.closest ? ev.target.closest(".copy-btn") : null;
    if (!btn) return;
    var txt = btn.getAttribute("data-copy") || "";
    if (navigator.clipboard) navigator.clipboard.writeText(txt).catch(function(){});
    var prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(function(){ btn.textContent = prev; }, 1200);
  });

  var probeBtn = document.getElementById("probe-btn");
  if (probeBtn) {
    probeBtn.addEventListener("click", async function(){
      var out = document.getElementById("probe-out");
      setTxt("probe-status", "Probing POST /rpc...");
      try {
        var t0 = performance.now();
        var r = await fetch("/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] })
        });
        var dt = Math.round(performance.now() - t0);
        var j = await r.json();
        var p = j && j.error && j.error.data && j.error.data.paymentRequired && j.error.data.paymentRequired.extensions && j.error.data.paymentRequired.extensions.dynamicPricing;
        setTxt("probe-status", "HTTP " + r.status + " in " + dt + "ms · live $" + (p ? Number(p.liveUsdPerCredit).toFixed(6) : "?") + "/cr · PAYMENT-REQUIRED header attached");
        if (out) {
          out.style.display = "block";
          out.textContent = JSON.stringify({
            httpStatus: r.status,
            rttMs: dt,
            liveUsdPerCredit: p ? p.liveUsdPerCredit : null,
            effectiveCostPer1k: p ? p.effectiveCostPer1k : null,
            creditsRequired: j && j.error && j.error.data ? j.error.data.creditsRequired : null,
            rails: j && j.error && j.error.data && j.error.data.paymentRequired ? j.error.data.paymentRequired.accepts.map(function(a){ return a.scheme + ":" + (a.extra && a.extra.symbol ? a.extra.symbol : a.asset) + "=" + a.amount; }) : [],
            agentGuideSummary: j && j.error && j.error.data && j.error.data.paymentRequired && j.error.data.paymentRequired.extensions && j.error.data.paymentRequired.extensions.agentGuide ? j.error.data.paymentRequired.extensions.agentGuide.summary : ""
          }, null, 2);
        }
      } catch (e) {
        setTxt("probe-status", "Probe failed: " + (e && e.message ? e.message : "error"));
      }
    });
  }

  async function refresh(){
    try {
      var res = await fetch("/api/fleet-stats", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      var d = await res.json();
      var p = d.pricing || {};
      var u = d.usage || {};
      var tiers = Array.isArray(p.tiers) ? p.tiers : [];

      var dot = document.getElementById("fl-dot");
      if (dot) dot.className = "dot" + (d.nodesHealthy > 0 ? "" : " bad");
      var ts = d.updatedAt ? new Date(d.updatedAt).toISOString().slice(11, 19) + " UTC" : "";
      setTxt("fl-meta", d.activeBackend + " · " + d.nodesHealthy + "/" + d.nodesActive + " active healthy · " + d.nodesStandby + " standby · " + ts);

      setTxt("p-usd", "$" + Number(p.liveUsdPerCredit || 0).toFixed(6));
      setTxt("p-units", Number(p.microUsdcPerCredit || 0) + " \\u00b5USDC · " + Number(p.lamportsPerCredit || 0) + " lamports");
      setTxt("p-1k", "$" + Number(p.effectiveCostPer1k || 0).toFixed(3));
      setTxt("p-vs-helius", Number(p.vsHeliusLowUtilMultiplier || 0).toFixed(1) + "x cheaper than Helius $8.54/1k");
      setTxt("p-burn", "$" + Number(p.liveBurnUsdPerHr || 0).toFixed(3) + "/hr");
      setTxt("p-rev", "Rev: $" + Number(p.liveRevUsdPerHr || 0).toFixed(4) + "/hr · EWMA " + Math.round(Number(p.ewmaCreditsPerHr || 0)).toLocaleString() + " cr/hr");

      if (tiers[0]) {
        setTxt("p-be-rps", Number(tiers[0].breakEvenRps || 0).toFixed(2) + " RPS");
        setTxt("p-be-speedup", Number(tiers[0].speedupVsStatic || 0).toFixed(1) + "x lower vs static (" + Number(tiers[0].staticBreakEvenRps || 0).toFixed(2) + " RPS)");
      }

      var tiersBox = document.getElementById("tiers-box");
      if (tiersBox && tiers.length > 0) {
        tiersBox.innerHTML = tiers.map(function(t){
          var pill = t.status === "LIVE"
            ? '<span class="pill">LIVE</span>'
            : '<span class="pill standby">' + esc(t.status) + '</span>';
          var pct = Number(t.promotionProgressPct || 0);
          return '<div class="tier-row">' +
            '<div class="tier-head">' +
              '<span><b>' + esc(t.label) + '</b> · $' + Number(t.hourlyBurnUsd || 0).toFixed(3) + '/hr · Break-even <b class="hi">' + Number(t.breakEvenRps || 0).toFixed(2) + ' RPS</b></span>' +
              '<span>' + pill + ' <b>' + pct.toFixed(1) + '%</b></span>' +
            '</div>' +
            '<div class="track"><div class="fill" style="width:' + Math.max(pct, t.status === "LIVE" ? 1 : 0) + '%"></div></div>' +
          '</div>';
        }).join("");
      }

      setTxt(
        "fl-usage-meta",
        "Reqs: " + Number(u.totalHttpRequests || 0).toLocaleString() +
        " · 402s: " + Number(u.totalX402Challenges || 0).toLocaleString() +
        " · Paid: " + Number(u.totalX402Settlements || 0).toLocaleString() +
        " · Cache: " + Number(u.cacheHitRatePct || 0).toFixed(1) + "%"
      );

      var tbody = document.getElementById("fl-nodes");
      if (tbody && Array.isArray(d.nodes)) {
        tbody.innerHTML = d.nodes.map(function(n){
          var pill = n.status === "LIVE"
            ? '<span class="pill">LIVE</span>'
            : (n.status === "STANDBY" ? '<span class="pill standby">STANDBY</span>' : '<span class="pill bad">DEGRADED</span>');
          var tip = n.slot > 0 ? '<span class="hi">#' + Number(n.slot).toLocaleString() + '</span>' : '-';
          var lat = n.status === "STANDBY" ? '0ms (parked)' : (Number(n.rttMs || 0) + 'ms');
          return '<tr>' +
            '<td><b>' + esc(n.name) + '</b></td>' +
            '<td>' + esc(n.region) + '</td>' +
            '<td>' + pill + '</td>' +
            '<td>' + tip + '</td>' +
            '<td>' + lat + '</td>' +
            '<td>$' + Number(n.hourlyBurnUsd || 0).toFixed(3) + '/hr</td>' +
            '<td>' + esc(n.statusDetail || "") + '</td>' +
          '</tr>';
        }).join("");
      }
    } catch (e) {
      setTxt("fl-meta", "Telemetry refresh error: retrying in 10s");
    }
  }

  refresh();
  setInterval(refresh, 10000);
})();
</script>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers":
            "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE, SIGN-IN-WITH-X",
          "access-control-expose-headers":
            "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Credits-Required, X-Holosol-Credits-Charged, X-Holosol-Cache, X-Holosol-Plane",
          "access-control-max-age": "86400",
        },
      });
    }

    if (request.method === "POST" && (url.pathname === "/rpc" || url.pathname === "/")) {
      return handleRpcPost(request, env, runtime);
    }

    if (url.pathname === "/.well-known/x402.json") {
      const pricing = getCurrentPricingSnapshot(runtime);
      return new Response(JSON.stringify(wellKnownX402(env, pricing), null, 2), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
        },
      });
    }

    if (url.pathname === "/x402/pricing") {
      const pricing = getCurrentPricingSnapshot(runtime);
      return new Response(
        JSON.stringify(
          {
            x402Version: 2,
            updatedAt: new Date().toISOString(),
            pricing,
            agentGuide: buildAgentGuide(env, pricing),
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
      const pricing = getCurrentPricingSnapshot(runtime);
      return new Response(renderOgSvg(env, pricing), {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "public, max-age=300",
        },
      });
    }

    if (url.pathname === "/health") {
      const edgeHealth = await probeHeliusEdgeHealth(env, runtime);
      const pricing = getCurrentPricingSnapshot(runtime);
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

    const pricing = getCurrentPricingSnapshot(runtime);
    return new Response(renderHtml(env, pricing), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  },
};
