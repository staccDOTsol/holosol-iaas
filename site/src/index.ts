interface FleetNodeConfig {
  name: string;
  region: string;
  url: string;
  hourlyBurnEur: number;
}

interface Env {
  RPC_ORIGIN: string;
  NOFLOWERS_CA: string;
  ELYSIUM_RPC: string;
  TREASURY_SOL: string;
  REPO_AGAVE: string;
  REPO_IAAS: string;
  FLEET_NODES?: string | FleetNodeConfig[];
}

const EUR_TO_USD = 1.08;
const USD_PER_CREDIT = 0.000005; // 5 micro-USDC per credit (200,000 credits = $1)
const LAMPORTS_PER_CREDIT = 35; // matches holo-gw default lamports_per_credit
const NOFLOWERS_WEI_PER_USD = 1e20; // matches holo-gw default 100 NOFLOWERS = $1 session
const NODE_FETCH_TIMEOUT_MS = 4000;

const DEFAULT_FLEET_NODES: FleetNodeConfig[] = [
  {
    name: "holosol-eu-1",
    region: "SE-Stockholm",
    url: "https://eu1.holosol.xyz",
    hourlyBurnEur: 2.011,
  },
  {
    name: "holosol-fra-1",
    region: "DE-Frankfurt",
    url: "https://fra1.holosol.xyz",
    hourlyBurnEur: 2.567,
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

function asOptNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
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

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = NODE_FETCH_TIMEOUT_MS): Promise<{ ok: boolean; data: T | null; rttMs: number; error?: string }> {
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
    const msg = err instanceof Error ? err.message : String(err);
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
    httpUrl?: string;
  }>;
}

interface NodeMetricsPayload {
  httpRequests?: number;
  wsConnections?: number;
  x402Challenges?: number;
  x402Settlements?: number;
  cacheHits?: number;
  cacheHitRatePct?: number;
  plane1Leaf?: number;
  plane2Indexer?: number;
  plane3Archive?: number;
  plane4SendTx?: number;
  evmRequests?: number;
  evmCacheHits?: number;
  totalCreditsSpent?: number;
  totalCreditsRemaining?: number;
  x402UsdcMicroSettled?: number;
  x402SolLamportsSettled?: number;
  x402NoflowersWeiSettled?: string | number;
  tipCreditsMinted?: number;
  dedicatedNodesRevenueMicroUsdc?: number;
  startedAtUnix?: number;
  impliedRevenueUsd?: number;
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
  nodeId?: string | null;
  node_id?: string | null;
  nodeRegion?: string | null;
  node_region?: string | null;
  [key: string]: unknown;
}

function normalizeStreamNode(d: StreamInfoUpstream, rpcOrigin: string, wsFallback: string) {
  const rawPeers = d.peerRegions ?? d.peer_regions;
  const peerRegions = Array.isArray(rawPeers) ? rawPeers.map((r) => String(r)).filter(Boolean) : [];
  const rawNodeRegion = d.nodeRegion ?? d.node_region;
  const rawNodeId = d.nodeId ?? d.node_id;
  return {
    grpcEndpoint: String(d.grpcEndpoint ?? d.grpc_endpoint ?? "https://grpc.holosol.xyz"),
    wsEndpoint: String(d.wsEndpoint ?? d.ws_endpoint ?? wsFallback),
    streamEndpoint: String(d.streamEndpoint ?? d.stream_endpoint ?? `${rpcOrigin}/x402/stream`),
    ramRingCapacitySlots: asOptNum(d.ramRingCapacitySlots ?? d.ram_ring_capacity_slots),
    ramRingBufferedSlots: asOptNum(d.ramRingBufferedSlots ?? d.ram_ring_buffered_slots),
    firstAvailableReplaySlot: asOptNum(d.firstAvailableReplaySlot ?? d.first_available_replay_slot),
    headSlot: asOptNum(d.headSlot ?? d.head_slot),
    e8ArchiveFirstSlot: asOptNum(d.e8ArchiveFirstSlot ?? d.e8_archive_first_slot),
    e8ArchiveLastSlot: asOptNum(d.e8ArchiveLastSlot ?? d.e8_archive_last_slot),
    e8ArchiveSlots: asOptNum(d.e8ArchiveSlots ?? d.e8_archive_slots),
    activeGrpcStreams: asOptNum(d.activeGrpcStreams ?? d.active_grpc_streams),
    activeSseStreams: asOptNum(d.activeSseStreams ?? d.active_sse_streams),
    activeWsConnections: asOptNum(d.activeWsConnections ?? d.active_ws_connections),
    firstSeenDedupedCount: asOptNum(d.firstSeenDedupedCount ?? d.first_seen_deduped_count),
    replayedEventsTotal: asOptNum(d.replayedEventsTotal ?? d.replayed_events_total),
    peerRegions,
    peerFailoverActive: Boolean(d.peerFailoverActive ?? d.peer_failover_active ?? false),
    nodeId: typeof rawNodeId === "string" && rawNodeId.length > 0 ? rawNodeId : null,
    nodeRegion: typeof rawNodeRegion === "string" && rawNodeRegion.length > 0 ? rawNodeRegion : null,
  };
}

function sumOpt(vals: Array<number | null>): number | null {
  const nums = vals.filter((v): v is number => v !== null);
  return nums.length > 0 ? nums.reduce((a, b) => a + b, 0) : null;
}

function maxOpt(vals: Array<number | null>): number | null {
  const nums = vals.filter((v): v is number => v !== null);
  return nums.length > 0 ? Math.max(...nums) : null;
}

function minPositiveOpt(vals: Array<number | null>): number | null {
  const nums = vals.filter((v): v is number => v !== null && v > 0);
  return nums.length > 0 ? Math.min(...nums) : null;
}

async function fetchStreamInfo(env: Env) {
  const rpcOrigin = env.RPC_ORIGIN.replace(/\/$/, "");
  const wsFallback = `${rpcOrigin.replace(/^https?:\/\//, "wss://")}/ws`;
  const configs = parseFleetNodes(env);

  const fleetProbes = await Promise.all(
    configs.map(async (cfg) => {
      const base = cfg.url.replace(/\/$/, "");
      const res = await fetchJsonWithTimeout<StreamInfoUpstream>(`${base}/stream/info`, NODE_FETCH_TIMEOUT_MS);
      return { name: cfg.name, url: `${base}/stream/info`, res };
    })
  );

  const okFleet = fleetProbes.filter((p) => p.res.ok && p.res.data && typeof p.res.data === "object");

  let activeProbes = okFleet;
  let upstreamLabel = fleetProbes.map((p) => p.url).join(", ");

  if (activeProbes.length === 0) {
    const fallbackUrl = `${rpcOrigin}/stream/info`;
    const fb = await fetchJsonWithTimeout<StreamInfoUpstream>(fallbackUrl, NODE_FETCH_TIMEOUT_MS);
    upstreamLabel = fallbackUrl;
    if (fb.ok && fb.data && typeof fb.data === "object") {
      activeProbes = [{ name: "rpc-origin", url: fallbackUrl, res: fb }];
    } else {
      const errs = fleetProbes
        .map((p) => (p.res.error ? `${p.name}: ${p.res.error}` : null))
        .filter(Boolean);
      if (fb.error) errs.push(`rpc: ${fb.error}`);
      return {
        available: false,
        updatedAt: new Date().toISOString(),
        upstream: fallbackUrl,
        rttMs: fb.rttMs,
        nodesOnline: 0,
        nodesTotal: configs.length,
        error: errs.join("; ") || "stream/info unavailable",
        grpcEndpoint: "https://grpc.holosol.xyz",
        wsEndpoint: wsFallback,
        streamEndpoint: `${rpcOrigin}/x402/stream`,
        ramRingCapacitySlots: null,
        ramRingBufferedSlots: null,
        firstAvailableReplaySlot: null,
        headSlot: null,
        e8ArchiveFirstSlot: null,
        e8ArchiveLastSlot: null,
        e8ArchiveSlots: null,
        activeGrpcStreams: null,
        activeSseStreams: null,
        activeWsConnections: null,
        firstSeenDedupedCount: null,
        replayedEventsTotal: null,
        peerRegions: [] as string[],
        peerFailoverActive: false,
        nodeId: null,
        nodeRegion: null,
        nodes: [] as Array<Record<string, unknown>>,
      };
    }
  }

  const normalized = activeProbes.map((p) => ({
    probe: p,
    norm: normalizeStreamNode(p.res.data!, rpcOrigin, wsFallback),
  }));

  const peerSet = new Set<string>();
  const nodeIds: string[] = [];
  const nodeRegions: string[] = [];
  for (const item of normalized) {
    for (const r of item.norm.peerRegions) peerSet.add(r);
    if (item.norm.nodeId && !nodeIds.includes(item.norm.nodeId)) nodeIds.push(item.norm.nodeId);
    if (item.norm.nodeRegion) {
      peerSet.add(item.norm.nodeRegion);
      if (!nodeRegions.includes(item.norm.nodeRegion)) nodeRegions.push(item.norm.nodeRegion);
    }
  }

  const nodes = fleetProbes.map((p) => {
    if (p.res.ok && p.res.data && typeof p.res.data === "object") {
      const n = normalizeStreamNode(p.res.data, rpcOrigin, wsFallback);
      return {
        name: p.name,
        healthy: true,
        rttMs: p.res.rttMs,
        nodeId: n.nodeId ?? p.name,
        nodeRegion: n.nodeRegion,
        headSlot: n.headSlot,
        firstAvailableReplaySlot: n.firstAvailableReplaySlot,
        ramRingBufferedSlots: n.ramRingBufferedSlots,
        ramRingCapacitySlots: n.ramRingCapacitySlots,
        e8ArchiveSlots: n.e8ArchiveSlots,
        e8ArchiveFirstSlot: n.e8ArchiveFirstSlot,
        e8ArchiveLastSlot: n.e8ArchiveLastSlot,
        activeGrpcStreams: n.activeGrpcStreams,
        activeSseStreams: n.activeSseStreams,
        activeWsConnections: n.activeWsConnections,
        firstSeenDedupedCount: n.firstSeenDedupedCount,
        replayedEventsTotal: n.replayedEventsTotal,
        peerFailoverActive: n.peerFailoverActive,
      };
    }
    return {
      name: p.name,
      healthy: false,
      rttMs: p.res.rttMs,
      error: p.res.error ?? "unavailable",
    };
  });

  const first = normalized[0].norm;

  return {
    available: true,
    updatedAt: new Date().toISOString(),
    upstream: upstreamLabel,
    rttMs: Math.max(...normalized.map((x) => x.probe.res.rttMs)),
    nodesOnline: okFleet.length > 0 ? okFleet.length : 1,
    nodesTotal: configs.length,
    grpcEndpoint: first.grpcEndpoint,
    wsEndpoint: first.wsEndpoint,
    streamEndpoint: first.streamEndpoint,
    ramRingCapacitySlots: maxOpt(normalized.map((x) => x.norm.ramRingCapacitySlots)),
    ramRingBufferedSlots: maxOpt(normalized.map((x) => x.norm.ramRingBufferedSlots)),
    firstAvailableReplaySlot: minPositiveOpt(normalized.map((x) => x.norm.firstAvailableReplaySlot)),
    headSlot: maxOpt(normalized.map((x) => x.norm.headSlot)),
    e8ArchiveFirstSlot: minPositiveOpt(normalized.map((x) => x.norm.e8ArchiveFirstSlot)),
    e8ArchiveLastSlot: maxOpt(normalized.map((x) => x.norm.e8ArchiveLastSlot)),
    e8ArchiveSlots: maxOpt(normalized.map((x) => x.norm.e8ArchiveSlots)),
    activeGrpcStreams: sumOpt(normalized.map((x) => x.norm.activeGrpcStreams)),
    activeSseStreams: sumOpt(normalized.map((x) => x.norm.activeSseStreams)),
    activeWsConnections: sumOpt(normalized.map((x) => x.norm.activeWsConnections)),
    firstSeenDedupedCount: sumOpt(normalized.map((x) => x.norm.firstSeenDedupedCount)),
    replayedEventsTotal: sumOpt(normalized.map((x) => x.norm.replayedEventsTotal)),
    peerRegions: Array.from(peerSet).sort(),
    peerFailoverActive: normalized.some((x) => x.norm.peerFailoverActive),
    nodeId: nodeIds.length > 0 ? nodeIds.join(", ") : null,
    nodeRegion: nodeRegions.length > 0 ? nodeRegions.join(", ") : null,
    nodes,
  };
}

async function computeFleetStats(env: Env) {
  const configs = parseFleetNodes(env);
  const nowUnix = Math.floor(Date.now() / 1000);

  const probes = await Promise.all(
    configs.map(async (cfg) => {
      const base = cfg.url.replace(/\/$/, "");
      const [healthRes, metricsRes] = await Promise.all([
        fetchJsonWithTimeout<NodeHealthPayload>(`${base}/health`),
        fetchJsonWithTimeout<NodeMetricsPayload>(`${base}/metrics`),
      ]);
      return { cfg, healthRes, metricsRes };
    })
  );

  let totalHttpRequests = 0;
  let totalWsConnections = 0;
  let totalX402Challenges = 0;
  let totalX402Settlements = 0;
  let totalCacheHits = 0;
  let totalCreditsSpent = 0;
  let totalCreditsRemaining = 0;
  let activeTenants = 0;
  let dedicatedNodes = 0;
  let openVoucherChannels = 0;

  let plane1Leaf = 0;
  let plane2Indexer = 0;
  let plane3Archive = 0;
  let plane4SendTx = 0;
  let evmRequests = 0;

  let settledRevenueUsd = 0;
  let usdcMicroSettled = 0;
  let solSettledLamports = 0;
  let noflowersSettledWei = 0n;
  let dedicatedNodesRevenueMicroUsdc = 0;
  let tipCreditsMinted = 0;
  let pendingVoucherMicroUsdc = 0;
  let fleetHourlyBurnEur = 0;
  let revenueRunRateUsdPerHour = 0;
  let nodesHealthy = 0;
  let leavesHealthy = 0;

  const nodes = probes.map(({ cfg, healthRes, metricsRes }) => {
    const h = healthRes.data;
    const m = metricsRes.data;
    const healthy = healthRes.ok && h?.status === "ok";
    if (healthy) nodesHealthy += 1;

    const leaves = Array.isArray(h?.leaves) ? h.leaves : [];
    const bestLeaf =
      leaves.find((l) => l?.healthy) ??
      leaves.reduce<NonNullable<NodeHealthPayload["leaves"]>[number] | undefined>(
        (best, cur) => (asNum(cur?.slot) > asNum(best?.slot) ? cur : best),
        leaves[0]
      );
    const leafHealthy = leaves.some((l) => Boolean(l?.healthy));
    if (leafHealthy) leavesHealthy += 1;

    const slot = leaves.reduce((mx, l) => Math.max(mx, asNum(l?.slot)), 0);
    const rttMs = asNum(bestLeaf?.rttMs);
    const gatewayRttMs = Math.max(healthRes.rttMs, metricsRes.rttMs);
    const hourlyBurnEur =
      m && asNum(m.nodeHourlyBurnEur) > 0 ? asNum(m.nodeHourlyBurnEur) : cfg.hourlyBurnEur;

    fleetHourlyBurnEur += hourlyBurnEur;

    const nodeHttpRequests = asNum(m?.httpRequests);
    const nodeWsConnections = asNum(m?.wsConnections);
    const nodeX402Challenges = asNum(m?.x402Challenges);
    const nodeX402Settlements = asNum(m?.x402Settlements);
    const nodeCacheHits = asNum(m?.cacheHits);
    const nodeCreditsSpent = asNum(m?.totalCreditsSpent);
    const nodeCreditsRemaining = asNum(m?.totalCreditsRemaining);
    const nodeTenants = asNum(m?.activeTenants ?? h?.tenants);
    const nodeDedicated = asNum(m?.dedicatedNodes ?? h?.dedicatedNodes);
    const nodeVouchers = asNum(m?.openVoucherChannels ?? h?.openVoucherChannels);

    totalHttpRequests += nodeHttpRequests;
    totalWsConnections += nodeWsConnections;
    totalX402Challenges += nodeX402Challenges;
    totalX402Settlements += nodeX402Settlements;
    totalCacheHits += nodeCacheHits;
    totalCreditsSpent += nodeCreditsSpent;
    totalCreditsRemaining += nodeCreditsRemaining;
    activeTenants += nodeTenants;
    dedicatedNodes += nodeDedicated;
    openVoucherChannels += nodeVouchers;

    plane1Leaf += asNum(m?.plane1Leaf);
    plane2Indexer += asNum(m?.plane2Indexer);
    plane3Archive += asNum(m?.plane3Archive);
    plane4SendTx += asNum(m?.plane4SendTx);
    evmRequests += asNum(m?.evmRequests);

    const nodeUsdcMicro = asNum(m?.x402UsdcMicroSettled);
    const nodeSolLamports = asNum(m?.x402SolLamportsSettled);
    const nodeNoflowersWei = asBigInt(m?.x402NoflowersWeiSettled);
    const nodeDedicatedRevMicro = asNum(m?.dedicatedNodesRevenueMicroUsdc);

    const nodeUsdcUsd = nodeUsdcMicro / 1_000_000;
    const nodeSolUsd = (nodeSolLamports / LAMPORTS_PER_CREDIT) * USD_PER_CREDIT;
    const nodeNoflowersUsd = Number(nodeNoflowersWei) / NOFLOWERS_WEI_PER_USD;
    const nodeDedicatedRevUsd = nodeDedicatedRevMicro / 1_000_000;
    const nodeSettledRevUsd =
      nodeUsdcUsd + nodeSolUsd + nodeNoflowersUsd + nodeDedicatedRevUsd;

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
      revenueRunRateUsdPerHour += nodeSettledRevUsd / uptimeHours;
    }

    const errors: string[] = [];
    if (!healthRes.ok && healthRes.error) errors.push(`health: ${healthRes.error}`);
    if (!metricsRes.ok && metricsRes.error) errors.push(`metrics: ${metricsRes.error}`);

    return {
      name: cfg.name,
      region: cfg.region,
      url: cfg.url,
      healthy,
      leafHealthy,
      slot,
      rttMs,
      gatewayRttMs,
      hourlyBurnEur: Number(hourlyBurnEur.toFixed(3)),
      httpRequests: nodeHttpRequests,
      x402Challenges: nodeX402Challenges,
      x402Settlements: nodeX402Settlements,
      settledUsd: Number(nodeSettledRevUsd.toFixed(6)),
      cacheHits: nodeCacheHits,
      ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
    };
  });

  const cacheHitRatePct =
    totalHttpRequests > 0 ? Number(((totalCacheHits / totalHttpRequests) * 100).toFixed(2)) : 0;
  const roundedHourlyBurnEur = Number(fleetHourlyBurnEur.toFixed(3));
  const fleetDailyBurnEur = Number((fleetHourlyBurnEur * 24).toFixed(2));
  const fleetHourlyBurnUsd = Number((fleetHourlyBurnEur * EUR_TO_USD).toFixed(4));
  const fleetDailyBurnUsd = Number((fleetHourlyBurnUsd * 24).toFixed(2));
  const breakEvenCreditsPerHour = Math.round((fleetHourlyBurnEur * EUR_TO_USD) / USD_PER_CREDIT);
  const roundedRevRate = Number(revenueRunRateUsdPerHour.toFixed(4));
  const netRunRateUsdPerHour = Number((revenueRunRateUsdPerHour - fleetHourlyBurnUsd).toFixed(4));

  return {
    updatedAt: new Date().toISOString(),
    nodesTotal: nodes.length,
    nodesHealthy,
    leavesHealthy,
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
      meteredCreditValueUsd: Number((totalCreditsSpent * USD_PER_CREDIT).toFixed(6)),
      usdcSettledUsd: Number((usdcMicroSettled / 1_000_000).toFixed(6)),
      solSettledLamports,
      solSettledUsd: Number(((solSettledLamports / LAMPORTS_PER_CREDIT) * USD_PER_CREDIT).toFixed(6)),
      noflowersSettledWei: noflowersSettledWei.toString(),
      noflowersSettledUsd: Number((Number(noflowersSettledWei) / NOFLOWERS_WEI_PER_USD).toFixed(6)),
      dedicatedNodesRevenueUsd: Number((dedicatedNodesRevenueMicroUsdc / 1_000_000).toFixed(6)),
      tipCreditsMinted,
      pendingVoucherUsd: Number((pendingVoucherMicroUsdc / 1_000_000).toFixed(6)),
      fleetHourlyBurnEur: roundedHourlyBurnEur,
      fleetDailyBurnEur,
      eurToUsd: EUR_TO_USD,
      fleetHourlyBurnUsd,
      fleetDailyBurnUsd,
      breakEvenCreditsPerHour,
      revenueRunRateUsdPerHour: roundedRevRate,
      netRunRateUsdPerHour,
    },
    nodes,
  };
}

function wellKnownX402(env: Env) {
  const rpcOrigin = env.RPC_ORIGIN.replace(/\/$/, "");
  return {
    x402Version: 2,
    brand: "Holosol",
    site: "https://holosol.xyz",
    rpcEndpoint: `${rpcOrigin}/`,
    wsEndpoint: `${rpcOrigin.replace(/^https?:\/\//, "wss://")}/ws`,
    grpcEndpoint: "https://grpc.holosol.xyz",
    streamEndpoint: `${rpcOrigin}/x402/stream`,
    streamInfoEndpoint: `${rpcOrigin}/stream/info`,
    webhooksEndpoint: `${rpcOrigin}/x402/webhooks`,
    streaming: {
      yellowstoneGrpc: {
        endpoint: "https://grpc.holosol.xyz",
        service: "geyser.Geyser",
        authHeaders: ["x-token", "x-api-key", "authorization: Bearer", "payment-signature"],
        methods: ["Subscribe", "SubscribeReplayInfo", "Ping", "GetSlot", "GetLatestBlockhash", "GetBlockHeight", "IsBlockhashValid", "GetVersion"],
        metering: "10 cr open + 1 cr / 64 KiB egress + 1 cr / 100 updates; unary RPCs 1 cr",
      },
      solanaWebSockets: {
        endpoint: `${rpcOrigin.replace(/^https?:\/\//, "wss://")}/ws`,
        metering: "5 cr open + 1 cr / 64 KiB egress + 1 cr / 100 frames",
        midStreamTopUp: "x402PaymentSubmit (30s grace after x402PaymentRequired, close code 4402 on expiry)",
      },
      httpContinuousStream: {
        endpoint: `${rpcOrigin}/x402/stream`,
        formats: ["application/x-ndjson", "text/event-stream"],
        replayCursor: "fromSlot",
      },
      replayArchitecture: {
        tier1HotRamRingSlots: 4096,
        tier2Archive: "fjall LSM + E8-LZ4 .holo slot archives",
        multiRegionDedupe: ["eu-frankfurt", "eu-stockholm"],
      },
      webhooksAndSwqos: {
        webhooks: "Helius-compatible HMAC-SHA256 push webhooks on the same x402 session",
        sendTransaction: "Plane 4 SWQoS + Jito Block Engine parallel fanout on the same x402 session",
      },
    },
    evmEndpoints: {
      base: `${rpcOrigin}/evm/base`,
      ethereum: `${rpcOrigin}/evm/ethereum`,
      arbitrum: `${rpcOrigin}/evm/arbitrum`,
      hyperevm: `${rpcOrigin}/evm/hyperevm`,
      elysium: `${rpcOrigin}/evm/elysium`,
    },
    evmArchive: {
      engine: "holo-evm-archive (Reth ExEx + E8 holographic neighbor-delta + LZ4)",
      meteringFormula: "cache_hit ? 1 : clamp(admission_floor + floor(resp_bytes / 131072) + floor(exec_us / 25000), 1, 500)",
      capabilities: [
        "eth_getBlockByNumber",
        "eth_getTransactionReceipt",
        "eth_getStorageAt",
        "single-byte self-healing E8 parity",
        "19-24% smaller than plain zstd on storage-slot diffs",
      ],
    },
    browserDropInScript: `${rpcOrigin}/x402.js`,
    dedicatedNodeDeployEndpoint: `${rpcOrigin}/x402/nodes`,
    source: {
      validatorFork: env.REPO_AGAVE,
      iaasStack: env.REPO_IAAS,
    },
    acceptedRails: [
      {
        scheme: "batch-settlement",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        symbol: "USDC",
        notes: "Zero-gas 175-byte Ed25519 monotonic vouchers verified in ~25us, swept on-chain via holo-escrow.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        symbol: "USDC",
        notes: "1 tx mints 200,000 credits ($1). Local Holosol node co-signs feePayer so 0-SOL agents work.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "So11111111111111111111111111111111111111112",
        symbol: "SOL",
        payTo: env.TREASURY_SOL,
        notes: "Direct SOL top-up OR 50,000-lamport sendTransaction piggyback tip (80% user / 20% ?app= dApp kickback).",
      },
      {
        scheme: "exact",
        network: "eip155:99901",
        asset: env.NOFLOWERS_CA,
        symbol: "NOFLOWERS",
        payTo: "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1",
        rpcUrl: env.ELYSIUM_RPC,
        notes: "Immutable ERC-20 on Elysium (99901 / Montra Markets). Direct transfer receipt verified on-chain.",
      },
    ],
  };
}

function renderOgSvg(env: Env): string {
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
  <rect x="72" y="78" width="676" height="36" rx="18" fill="#0b1a14" stroke="#52ffa8" stroke-width="1.5"/>
  <text x="94" y="102" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16" font-weight="700">HOLOSOL · x402 v2 · YELLOWSTONE gRPC + WSS + E8 REPLAY + 5 EVM</text>
  <text x="72" y="198" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="60" font-weight="800">holosol.xyz</text>
  <text x="72" y="252" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="21">Live Yellowstone gRPC + WSS + E8 from_slot replay + 1,499.6 RPS RPC (0.46ms p50)</text>
  <rect x="72" y="294" width="330" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="96" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">HELIUS $49/MO (5.74K REQS)</text>
  <text x="96" y="378" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="38" font-weight="800">$0.14 x402</text>
  <text x="96" y="406" fill="#ffd166" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14">341x cheaper · zero $500..3k/mo</text>
  <rect x="424" y="294" width="340" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="448" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">4 LIVE STREAMING PLANES</text>
  <text x="448" y="374" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="20" font-weight="700">gRPC · WSS · SSE · SWQoS</text>
  <text x="448" y="406" fill="#6ea8fe" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14">4,096 RAM ring + E8-LZ4 replay</text>
  <rect x="786" y="294" width="342" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="810" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">3 NATIVE x402 v2 RAILS</text>
  <text x="810" y="374" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22" font-weight="700">NOFLOWERS · USDC · SOL</text>
  <text x="810" y="406" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14">CA: ${env.NOFLOWERS_CA.slice(0, 14)}...${env.NOFLOWERS_CA.slice(-6)}</text>
  <rect x="72" y="458" width="1056" height="96" rx="14" fill="#091314" stroke="#1f3b36" stroke-width="1.5"/>
  <text x="98" y="498" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="20" font-weight="700">ECOSYSTEM: holosol.xyz  &lt;-&gt;  noflowers.fyi  &lt;-&gt;  torosol.fun</text>
  <text x="98" y="532" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16">grpc.holosol.xyz · wss://rpc.holosol.xyz/ws · POST /x402/stream · /.well-known/x402.json</text>
</svg>`;
}

function renderHtml(env: Env): string {
  const rpcOrigin = env.RPC_ORIGIN.replace(/\/$/, "");
  const wsOrigin = rpcOrigin.replace(/^https?:\/\//, "wss://");
  const ogTitle = "Holosol: Zero-Signup Solana Yellowstone gRPC Streaming, x402 RPC & 5-Chain EVM + E8 Archive";
  const ogDesc =
    "Live Solana Mainnet continuous streaming (Yellowstone Dragon's Mouth gRPC at grpc.holosol.xyz, Agave v5 WSS, NDJSON/SSE /x402/stream, two-tier 4,096-slot RAM ring + 41k+ slot E8-LZ4 .holo from_slot replay, HMAC webhooks, SWQoS) + 1,499.6 RPS RPC (0.46ms p50) + 5 EVM chains. Pay per egress in SOL, USDC, or NOFLOWERS (Elysium 99901).";

  const snipYellowstone = `import Client, { CommitmentLevel } from "@triton-one/yellowstone-grpc";
// Or use getYellowstoneGrpcConfig({ sessionToken }) from "@holosol/x402-solana"

// 1-line cutover from Helius LaserStream / Triton One (same proto, same filters)
const client = new Client("https://grpc.holosol.xyz", process.env.HOLOSOL_X402_TOKEN, {});
const stream = await client.subscribe();

stream.on("data", (update) => {
  if (update.transaction) console.log(update.transaction.slot, update.transaction.transaction?.signature);
});

stream.write({
  fromSlot: String(lastSeenSlot + 1),
  commitment: CommitmentLevel.CONFIRMED,
  transactions: {
    dex: {
      vote: false,
      failed: false,
      accountInclude: ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"],
      accountExclude: [],
      accountRequired: [],
    },
  },
  accounts: {},
  slots: { head: {} },
  blocks: {},
  blocksMeta: {},
  entry: {},
  accountsDataSlice: [],
});`;

  const snipSdkStream = `import { connectHoloStream } from "@holosol/x402-solana";

// Auto-reconnect cursor resume (fromSlot = lastProcessedSlot + 1) + HTTP 402 auto-retry
const stream = connectHoloStream({
  rpcUrl: "${rpcOrigin}",
  sessionToken: process.env.HOLOSOL_X402_TOKEN,
  fromSlot: 478900000,
  commitment: "confirmed",
  slots: true,
  transactions: {
    vote: false,
    failed: false,
    accountInclude: ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"],
  },
  onReplayComplete: (ev) => console.log("caught up to live tip", ev),
  onTransaction: (tx) => console.log("tx slot", tx.slot, tx.signature),
  onReconnect: (info) => console.log("resuming fromSlot", info.fromSlot),
});

// Inspect cursor or stop cleanly: stream.getLastSlot(), stream.getStats(), stream.close()`;

  const snipCurlStream = `curl -N -sS ${rpcOrigin}/x402/stream \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/x-ndjson" \\
  -H "x-token: $HOLOSOL_X402_TOKEN" \\
  -d '{"fromSlot":478900000,"commitment":"confirmed","slots":true,"transactions":{"vote":false,"failed":false}}'`;

  const escHtml = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Holosol: x402 v2 Solana Streaming, gRPC, RPC &amp; Multi-Chain EVM + Reth E8 Archive</title>
<meta name="description" content="${ogDesc}" />
<link rel="canonical" href="https://holosol.xyz/" />
<link rel="icon" type="image/svg+xml" href="/og.svg" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="Holosol" />
<meta property="og:title" content="${ogTitle}" />
<meta property="og:description" content="${ogDesc}" />
<meta property="og:url" content="https://holosol.xyz/" />
<meta property="og:image" content="https://holosol.xyz/og.svg" />
<meta property="og:image:type" content="image/svg+xml" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${ogTitle}" />
<meta name="twitter:description" content="${ogDesc}" />
<meta name="twitter:image" content="https://holosol.xyz/og.svg" />
<style>
  :root { --bg:#07080b; --card:#10131a; --line:#222836; --fg:#e8edf7; --mut:#8b95ab; --acc:#52ffa8; --acc2:#6ea8fe; --warn:#ffd166; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.55 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; }
  .wrap { max-width:960px; margin:0 auto; padding:40px 20px 80px; }
  h1 { font-size:32px; margin:0 0 8px; letter-spacing:-0.02em; }
  h2 { font-size:18px; margin:36px 0 12px; color:var(--acc); text-transform:uppercase; letter-spacing:0.06em; }
  h3 { font-size:13.5px; margin:22px 0 10px; color:var(--fg); text-transform:uppercase; letter-spacing:0.05em; }
  p { color:var(--mut); margin:0 0 14px; }
  a { color:var(--acc2); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .badge { display:inline-block; padding:3px 9px; border:1px solid var(--acc); color:var(--acc); border-radius:999px; font-size:12px; margin-bottom:14px; }
  .pill { display:inline-block; padding:2px 6px; border:1px solid var(--line); background:#0b0d13; color:var(--acc); border-radius:5px; font-size:11px; white-space:nowrap; }
  .pill.warn { color:var(--warn); border-color:#4d3f1a; }
  .pill.bad { color:#ff6b6b; border-color:#4a1d1d; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--acc); margin-right:6px; vertical-align:middle; box-shadow:0 0 8px var(--acc); }
  .dot.warn { background:var(--warn); box-shadow:0 0 8px var(--warn); }
  .dot.bad { background:#ff6b6b; box-shadow:0 0 8px #ff6b6b; }
  .kpi .sub { font-size:10.5px; line-height:1.35; letter-spacing:-0.01em; color:var(--mut); margin-top:3px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .plane-strip { display:flex; flex-wrap:wrap; gap:8px; margin:12px 0 14px; font-size:12px; color:var(--mut); }
  .plane-chip { background:#0b0d13; border:1px solid var(--line); border-radius:6px; padding:4px 9px; }
  .plane-chip b { color:var(--fg); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr)); gap:14px; margin:18px 0; }
  .grid-2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr)); gap:14px; margin:16px 0; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; min-width:0; overflow-wrap:anywhere; }
  .card b { color:var(--fg); display:block; margin-bottom:6px; }
  .card code, p code, td code, li code { font-size:11.5px; overflow-wrap:anywhere; word-break:break-word; }
  .addr-code { font-size:11px; overflow-wrap:anywhere; word-break:break-all; background:#0b0d13; padding:2px 6px; border-radius:4px; border:1px solid var(--line); color:#d8e6ff; }
  .plane-tag { display:inline-block; padding:2px 7px; border-radius:5px; font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; background:#091813; color:var(--acc); border:1px solid #265f4b; margin-bottom:8px; }
  .endpoint-row { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:6px 0 8px; }
  .copy-btn { background:#0b1a14; color:var(--acc); border:1px solid #265f4b; border-radius:6px; padding:3px 9px; font:600 11px ui-monospace,SFMono-Regular,Menlo,monospace; cursor:pointer; white-space:nowrap; }
  .copy-btn:hover { background:#11291f; border-color:var(--acc); }
  .copy-btn.copied { background:var(--acc); color:#05130c; border-color:var(--acc); }
  .ca-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; background:#0b0d13; border:1px solid #265f4b; border-radius:10px; padding:12px 14px; margin:16px 0 8px; font-size:12px; color:#c8d3e6; }
  .ca-bar-left { flex:1 1 380px; min-width:0; overflow-wrap:anywhere; }
  .ca-bar-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .code-wrap { margin:12px 0; }
  .code-bar { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; background:#0d1119; border:1px solid var(--line); border-bottom:0; border-radius:8px 8px 0 0; padding:7px 12px; font-size:11.5px; color:var(--mut); }
  .code-bar b { color:var(--fg); }
  .code-wrap pre { margin:0; border-radius:0 0 8px 8px; }
  pre { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:14px; overflow-x:auto; color:#d8e6ff; font-size:12.5px; line-height:1.5; }
  table { width:100%; border-collapse:collapse; margin:12px 0; font-size:13px; }
  th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--mut); font-weight:600; }
  .fleet-table { font-size:12px; margin:8px 0 4px; }
  .fleet-table th, .fleet-table td { padding:8px 6px; white-space:nowrap; vertical-align:middle; }
  .cmp-table { font-size:12.5px; }
  .hi { color:var(--acc); font-weight:700; }
  .btn { display:inline-block; background:var(--acc); color:#05130c; font-weight:700; padding:9px 14px; border-radius:7px; margin-right:8px; margin-top:6px; cursor:pointer; border:0; font-family:inherit; }
  .btn.sec { background:transparent; color:var(--fg); border:1px solid var(--line); }
  .viz { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px; margin:18px 0; }
  .viz-top { display:flex; flex-wrap:wrap; gap:14px; justify-content:space-between; align-items:baseline; margin-bottom:14px; }
  .kpi-row { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:10px; margin:14px 0 18px; }
  .kpi { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:10px 12px; min-width:0; }
  .kpi .lbl { font-size:11px; color:var(--mut); text-transform:uppercase; }
  .kpi .val { font-size:20px; font-weight:700; margin-top:2px; }
  .bar-row { margin:11px 0; }
  .bar-meta { display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px; gap:10px; }
  .track { height:24px; background:#090b10; border:1px solid var(--line); border-radius:6px; overflow:hidden; position:relative; }
  .fill-bad { height:100%; background:linear-gradient(90deg,#e05353,#ff8a4c); }
  .fill-ok { height:100%; background:var(--acc); min-width:3px; }
  .fill-util { height:100%; background:#0066b3; min-width:3px; }
  .slider-box { margin-top:16px; padding-top:14px; border-top:1px solid var(--line); }
  input[type=range] { width:100%; accent-color:var(--acc); }
  .faq-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr)); gap:14px; margin:14px 0; }
  .faq-card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:15px 16px; min-width:0; overflow-wrap:anywhere; }
  .faq-q { color:var(--acc); font-weight:700; font-size:13.5px; margin:0 0 8px; }
  .faq-a { color:#c8d3e6; font-size:12.5px; line-height:1.55; margin:0; }
  .eco-banner { background:linear-gradient(135deg,#0c1614 0%,#101522 100%); border:1px solid #1e3f35; border-radius:12px; padding:14px 16px; margin:18px 0 6px; display:flex; flex-wrap:wrap; gap:12px; justify-content:space-between; align-items:center; }
  .eco-banner-copy { flex:1 1 420px; font-size:13px; color:#c8d3e6; min-width:0; overflow-wrap:anywhere; }
  .eco-banner-copy b { color:var(--acc); }
  .eco-links { display:flex; flex-wrap:wrap; gap:8px; }
  .eco-pill { display:inline-block; padding:6px 10px; border-radius:7px; border:1px solid var(--line); background:#090c12; color:var(--fg); font-size:12px; font-weight:600; }
  .eco-pill:hover { border-color:var(--acc); color:var(--acc); text-decoration:none; }
  .eco-pill.hi-pill { border-color:#265f4b; color:var(--acc); background:#091813; }
  .eco-footer-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; margin:14px 0 18px; }
  .eco-foot-card { display:block; background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:10px 12px; color:var(--fg); min-width:0; overflow-wrap:anywhere; }
  .eco-foot-card:hover { border-color:var(--acc); text-decoration:none; }
  .eco-foot-card .t { color:var(--acc); font-weight:700; font-size:12.5px; display:block; margin-bottom:3px; }
  .eco-foot-card .d { color:var(--mut); font-size:11.5px; line-height:1.4; }
  footer { margin-top:48px; padding-top:20px; border-top:1px solid var(--line); color:var(--mut); font-size:12px; overflow-wrap:anywhere; }
</style>
</head>
<body>
<div class="wrap">
  <span class="badge">HOLOSOL · x402 v2 · YELLOWSTONE gRPC + WSS + E8 REPLAY + 5 EVM CHAINS</span>
  <h1>holosol.xyz: zero-signup Solana streaming, RPC &amp; 1-click bare metal</h1>
  <p>Built on <a href="${env.REPO_AGAVE}">staccDOTsol/agave</a>: live continuous Solana Mainnet streaming (Yellowstone Dragon's Mouth gRPC at <code>grpc.holosol.xyz</code>, Agave v5 WSS, NDJSON/SSE <code>/x402/stream</code>, two-tier <code>from_slot</code> E8-LZ4 replay, HMAC webhooks, SWQoS) plus <b>1,499.6 RPS</b> sustained RPC (<b>0.46 ms p50 / 1.09 ms p95 / 3.44 ms p99</b>, 0 errors across 11,456 reqs, <b>+6 slots ahead</b> of public RPC, 0.53 ms <code>getSlot</code>, 4.09 ms Plane-2 <code>getTokenAccountsByOwner</code>) and <code>holo-evm-archive</code> (Reth ExEx E8 archive: <b>16.48&times;</b> vs raw, <b>-67.04%</b> vs plain LZ4). No accounts. No API dashboards. No forgotten Helius or Alchemy invoices.</p>
  <div>
    <a class="btn" href="#streaming">Continuous Streaming</a>
    <a class="btn sec" href="/.well-known/x402.json">/.well-known/x402.json</a>
    <a class="btn sec" href="/api/fleet-stats">/api/fleet-stats</a>
    <a class="btn sec" href="/api/stream-info">/api/stream-info</a>
    <a class="btn sec" href="${env.REPO_IAAS}" target="_blank" rel="noopener noreferrer">GitHub: holosol-iaas &#8599;</a>
  </div>

  <div class="eco-banner">
    <div class="eco-banner-copy">
      <b>LIVE ECOSYSTEM UTILITY:</b> Get <code>$NOFLOWERS</code> (<code>${env.NOFLOWERS_CA.slice(0, 10)}...${env.NOFLOWERS_CA.slice(-6)}</code> on Elysium 99901 / Montra Markets) at <a href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">noflowers.fyi</a> to pay directly for zero-subscription Solana streaming, RPC, 5-chain EVM &amp; 1-click bare metal. Live production dApp rescued from Helius $49/mo outage: <a href="https://torosol.fun" target="_blank" rel="noopener noreferrer">torosol.fun</a>.
    </div>
    <div class="eco-links">
      <a class="eco-pill hi-pill" href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">noflowers.fyi &#8599;</a>
      <a class="eco-pill" href="https://torosol.fun" target="_blank" rel="noopener noreferrer">torosol.fun &#8599;</a>
      <a class="eco-pill" href="${env.REPO_AGAVE}" target="_blank" rel="noopener noreferrer">agave &#8599;</a>
    </div>
  </div>

  <h2>1. Live Fleetwide Usage &amp; Financials</h2>
  <div class="viz" id="fleet-dashboard">
    <div class="viz-top">
      <div><span id="fl-dot" class="dot warn"></span><b style="color:var(--fg);font-size:16px;">Live Bare-Metal Fleet Telemetry</b></div>
      <div id="fl-meta" style="font-size:12px;color:var(--mut);">Hydrating live from <code>/api/fleet-stats</code> (auto-refresh 10s)...</div>
    </div>

    <div class="kpi-row">
      <div class="kpi">
        <div class="lbl">Aggregate Requests</div>
        <div class="val" id="fl-reqs">-</div>
        <div class="sub" id="fl-reqs-sub">WS: - · EVM: -</div>
      </div>
      <div class="kpi">
        <div class="lbl">x402 Challenges / Paid</div>
        <div class="val" id="fl-x402">-</div>
        <div class="sub" id="fl-x402-sub">Tenants: - · Vouchers: -</div>
      </div>
      <div class="kpi">
        <div class="lbl">Cache Hit Rate</div>
        <div class="val hi" id="fl-cache">-</div>
        <div class="sub" id="fl-cache-sub">- cache hits</div>
      </div>
      <div class="kpi">
        <div class="lbl">Credits Spent</div>
        <div class="val" id="fl-credits">-</div>
        <div class="sub" id="fl-credits-sub">- rem · - metered</div>
      </div>
    </div>

    <div class="kpi-row" style="margin-top:0;">
      <div class="kpi">
        <div class="lbl">Settled Revenue (Live)</div>
        <div class="val hi" id="fl-rev">-</div>
        <div class="sub" id="fl-rev-sub">USDC - · SOL - · NF -</div>
      </div>
      <div class="kpi">
        <div class="lbl">Cherry Hardware Burn</div>
        <div class="val" style="color:var(--warn);" id="fl-burn">-</div>
        <div class="sub" id="fl-burn-sub">-/hr · -/day</div>
      </div>
      <div class="kpi">
        <div class="lbl">Net Run Rate</div>
        <div class="val" id="fl-net">-</div>
        <div class="sub" id="fl-net-sub">Rev rate: - /hr</div>
      </div>
      <div class="kpi">
        <div class="lbl">Break-Even Volume</div>
        <div class="val" id="fl-be">-</div>
        <div class="sub" id="fl-be-sub">Pending vouchers: -</div>
      </div>
    </div>

    <div class="plane-strip" id="fl-planes">
      <span class="plane-chip">Plane 1 Leaf: <b id="fl-p1">-</b></span>
      <span class="plane-chip">Plane 2 Indexer: <b id="fl-p2">-</b></span>
      <span class="plane-chip">Plane 3 Archive: <b id="fl-p3">-</b></span>
      <span class="plane-chip">Plane 4 SendTx: <b id="fl-p4">-</b></span>
      <span class="plane-chip">EVM RPC: <b id="fl-evm">-</b></span>
      <span class="plane-chip">Dedicated Nodes: <b id="fl-ded">-</b></span>
    </div>

    <div style="overflow-x:auto;">
    <table class="fleet-table">
      <thead>
        <tr><th>Node</th><th>Region</th><th>GW</th><th>Leaf / Slot</th><th>Reqs / 402s</th><th>Paid</th><th>Latency</th><th>Burn</th></tr>
      </thead>
      <tbody id="fl-nodes">
        <tr><td colspan="8" style="color:var(--mut);">Querying live bare-metal nodes...</td></tr>
      </tbody>
    </table>
    </div>
  </div>

  <h2 id="streaming">2. Continuous Streaming &amp; LaserStream Parity</h2>
  <p>Holosol is not limited to sub-ms point reads. Every bare-metal gateway runs a live continuous streaming plane across Yellowstone Dragon's Mouth gRPC, Agave v5 WebSockets, browser/edge NDJSON &amp; SSE streams, Helius-compatible HMAC webhooks, and Plane 4 SWQoS/Jito landing, all metered per egress on one x402 v2 session.</p>

  <div class="viz" id="stream-dashboard">
    <div class="viz-top">
      <div><span id="st-dot" class="dot warn"></span><b style="color:var(--fg);font-size:16px;">Live Continuous Streaming Telemetry</b></div>
      <div id="st-meta" style="font-size:12px;color:var(--mut);">Hydrating live from <code>/api/stream-info</code> (auto-refresh 10s)...</div>
    </div>

    <div class="kpi-row" style="margin-bottom:12px;">
      <div class="kpi">
        <div class="lbl">Head Slot / Replay Floor</div>
        <div class="val hi" id="st-head">-</div>
        <div class="sub" id="st-head-sub">Replay floor: -</div>
      </div>
      <div class="kpi">
        <div class="lbl">Hot RAM Ring (Tier 1)</div>
        <div class="val" id="st-ring">-</div>
        <div class="sub" id="st-ring-sub">4,096-slot &lt;1 ms backfill</div>
      </div>
      <div class="kpi">
        <div class="lbl">E8 Archive Depth (Tier 2)</div>
        <div class="val" id="st-e8">-</div>
        <div class="sub" id="st-e8-sub">E8-LZ4 .holo historical backfill</div>
      </div>
      <div class="kpi">
        <div class="lbl">Active Streams (Live)</div>
        <div class="val" id="st-active">-</div>
        <div class="sub" id="st-active-sub">gRPC - · SSE - · WS -</div>
      </div>
    </div>

    <div class="plane-strip" id="st-strip" style="margin-bottom:0;">
      <span class="plane-chip">gRPC Streams: <b id="st-grpc">-</b></span>
      <span class="plane-chip">SSE / NDJSON: <b id="st-sse">-</b></span>
      <span class="plane-chip">WS Conns: <b id="st-ws">-</b></span>
      <span class="plane-chip">First-Seen Deduped: <b id="st-dedupe">-</b></span>
      <span class="plane-chip">Replayed Events: <b id="st-replayed">-</b></span>
      <span class="plane-chip">Peer Regions: <b id="st-regions">-</b></span>
      <span class="plane-chip">Failover: <b id="st-failover">-</b></span>
    </div>
  </div>

  <h3>4 Live Streaming Planes (One x402 Session)</h3>
  <div class="grid-2">
    <div class="card">
      <span class="plane-tag">Plane A · Yellowstone gRPC</span>
      <b>Yellowstone Dragon's Mouth HTTP/2 Protobuf gRPC</b>
      <div class="endpoint-row">
        <code class="addr-code">https://grpc.holosol.xyz</code>
        <button class="copy-btn" type="button" data-copy="https://grpc.holosol.xyz">Copy URL</button>
      </div>
      <p style="margin-bottom:6px;">Standard <code>geyser.Geyser</code> service over HTTP/2: <code>Subscribe</code>, <code>SubscribeReplayInfo</code>, <code>Ping</code>, <code>GetSlot</code>, <code>GetLatestBlockhash</code>, <code>GetBlockHeight</code>, <code>IsBlockhashValid</code>, and <code>GetVersion</code>.</p>
      <p style="margin-bottom:0;">Full binary filter parity (<code>memcmp</code>, <code>datasize</code>, <code>accounts_data_slice</code>, <code>vote:false</code>, <code>failed</code>, <code>account_include</code>/<code>exclude</code>/<code>required</code>, <code>from_slot</code>) with native <code>x-token</code> x402 auth (<code>10 cr</code> open + <code>1 cr / 64 KiB</code> + <code>1 cr / 100</code> updates; unary RPCs <code>1 cr</code>).</p>
    </div>

    <div class="card">
      <span class="plane-tag">Plane B · Agave v5 WebSockets</span>
      <b>x402 v2 Solana WebSockets (Zero-Drop Top-Up)</b>
      <div class="endpoint-row">
        <code class="addr-code">${wsOrigin}/ws</code>
        <button class="copy-btn" type="button" data-copy="${wsOrigin}/ws">Copy URL</button>
      </div>
      <p style="margin-bottom:6px;">Full Agave v5 PubSub (<code>accountSubscribe</code>, <code>programSubscribe</code>, <code>logsSubscribe</code>, <code>slotSubscribe</code>, <code>slotsUpdatesSubscribe</code>, <code>signatureSubscribe</code>, <code>blockSubscribe</code>).</p>
      <p style="margin-bottom:0;">Metered at <span class="hi">5 cr open + 1 cr / 64 KiB + 1 cr / 100 frames</span>. Reply in-band with <code>x402PaymentSubmit</code> during the 30s grace window after <code>x402PaymentRequired</code> to replenish credits with zero dropped messages or disconnects.</p>
    </div>

    <div class="card">
      <span class="plane-tag">Plane C · HTTP NDJSON / SSE</span>
      <b>Filtered Continuous HTTP Stream with <code>fromSlot</code> Replay</b>
      <div class="endpoint-row">
        <code class="addr-code">POST ${rpcOrigin}/x402/stream</code>
        <button class="copy-btn" type="button" data-copy="${rpcOrigin}/x402/stream">Copy URL</button>
      </div>
      <p style="margin-bottom:6px;">Built for browsers, Cloudflare Workers, edge runtimes, and AI agents where HTTP/2 gRPC libraries are unavailable. Returns <code>application/x-ndjson</code> or <code>text/event-stream</code> SSE.</p>
      <p style="margin-bottom:0;">Replays <code>fromSlot..=head</code> atomically and continues streaming live filtered <code>slots</code>, <code>accounts</code>, <code>transactions</code>, and <code>entries</code> on the exact same HTTP connection.</p>
    </div>

    <div class="card">
      <span class="plane-tag">Plane D · Webhooks + SWQoS</span>
      <b>HMAC Push Webhooks + Plane 4 SWQoS / Jito Landing</b>
      <div class="endpoint-row">
        <code class="addr-code">POST ${rpcOrigin}/x402/webhooks</code>
        <button class="copy-btn" type="button" data-copy="${rpcOrigin}/x402/webhooks">Copy URL</button>
      </div>
      <p style="margin-bottom:6px;">Helius-compatible HMAC-SHA256 push webhooks for account, transaction, and program events without managing separate subscription plans.</p>
      <p style="margin-bottom:0;">Pair directly with Plane 4 SWQoS + Jito Block Engine parallel <code>sendTransaction</code> on the exact same x402 session token: read the tip and land trades on one bare-metal stack.</p>
    </div>
  </div>

  <h3>Two-Tier <code>from_slot</code> Historical Replay &amp; Active-Active EU Deduplication</h3>
  <div class="grid">
    <div class="card">
      <b>Tier 1: 4,096-Slot Hot RAM Ring (&lt; 1 ms)</b>
      <p style="margin-bottom:0;">Continuously fed by local Agave leaves (<code>ws://127.0.0.1:8900</code>) and peer relays. Instant sub-millisecond catch-up after brief network blips with atomic deduplicated handoff to the live broadcast stream.</p>
    </div>
    <div class="card">
      <b>Tier 2: E8-LZ4 <code>.holo</code> Archive (41,000+ Slots Live)</b>
      <p style="margin-bottom:0;">When <code>from_slot</code> predates the RAM ring, Holosol backfills from <code>fjall</code> LSM and live E8-LZ4 <code>.holo</code> slot archives (41,000+ live slots growing continuously for hours/days backfill vs 20-min RAM-only caps).</p>
    </div>
    <div class="card">
      <b>Active-Active <code>fra-1</code> + <code>eu-1</code> Dedupe</b>
      <p style="margin-bottom:0;">Frankfurt (<code>eu-frankfurt</code>) and Stockholm (<code>eu-stockholm</code>) run first-seen deduplication by <code>(slot, kind, key)</code> with zero-disconnect leaf failover whenever a local leaf lags <code>&gt; 2</code> slots.</p>
    </div>
  </div>

  <h3>Holosol Continuous Streaming vs Helius LaserStream</h3>
  <div style="overflow-x:auto;">
    <table class="cmp-table">
      <thead>
        <tr><th>Capability</th><th class="hi">Holosol Streaming (x402 v2)</th><th>Helius LaserStream</th></tr>
      </thead>
      <tbody>
        <tr>
          <td>Monthly Lock-In</td>
          <td class="hi">$0/mo flat lock-in: pure pay-per-egress (credits never expire)</td>
          <td>$500..$3,000/mo flat subscription tiers</td>
        </tr>
        <tr>
          <td>Streaming Protocols</td>
          <td class="hi">Yellowstone gRPC (<code>grpc.holosol.xyz</code>) + Agave v5 WSS + NDJSON/SSE <code>/x402/stream</code> + HMAC Webhooks + SWQoS</td>
          <td>Yellowstone gRPC + Enhanced WSS (separate add-on / tier limits)</td>
        </tr>
        <tr>
          <td><code>from_slot</code> Replay Depth</td>
          <td class="hi">Two-tier: 4,096-slot hot RAM ring (&lt; 1 ms) + 41,000+ live slot E8-LZ4 <code>.holo</code> archive (hours/days backfill)</td>
          <td>RAM-only replay window (up to ~20 min / ~3,000 slots)</td>
        </tr>
        <tr>
          <td>Failover &amp; Deduplication</td>
          <td class="hi">Active-active Frankfurt (<code>fra-1</code>) + Stockholm (<code>eu-1</code>) first-seen dedupe + zero-disconnect leaf failover</td>
          <td>Regional gRPC endpoints / enterprise HA tiers</td>
        </tr>
        <tr>
          <td>Auth &amp; Mid-Stream Billing</td>
          <td class="hi">Zero-signup <code>x-token</code> / x402 v2 + in-band <code>x402PaymentSubmit</code> zero-drop top-up</td>
          <td>Account signup, dashboard API key, monthly quota / card invoice</td>
        </tr>
        <tr>
          <td>Payment Rails</td>
          <td class="hi">Solana SOL, Solana USDC (0-SOL agent co-signed), or <code>$NOFLOWERS</code> (Elysium 99901 ERC-20)</td>
          <td>Fiat / credit card / enterprise invoice</td>
        </tr>
      </tbody>
    </table>
  </div>

  <div class="ca-bar">
    <div class="ca-bar-left">
      <b style="color:var(--acc);">$NOFLOWERS Verified Payment Rail (Elysium Chain ID 99901 / Montra Markets):</b><br />
      ERC-20 CA <code class="addr-code" id="nf-ca-code">${env.NOFLOWERS_CA}</code> · RPC <code>${env.ELYSIUM_RPC}</code> (EVM ERC-20, not a Solana SPL mint)
    </div>
    <div class="ca-bar-actions">
      <button class="copy-btn" type="button" data-copy="${env.NOFLOWERS_CA}">Copy $NOFLOWERS CA</button>
      <a class="eco-pill hi-pill" href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">noflowers.fyi &#8599;</a>
    </div>
  </div>

  <h3>Copy-Paste Drop-In Migration Snippets</h3>
  <div class="code-wrap">
    <div class="code-bar">
      <span><b>(a) 1-Line Yellowstone / LaserStream Cutover</b> (<code>https://grpc.holosol.xyz</code> + <code>x-token</code>)</span>
      <button class="copy-btn" type="button" data-copy-target="code-yellowstone">Copy Snippet</button>
    </div>
    <pre id="code-yellowstone">${escHtml(snipYellowstone)}</pre>
  </div>

  <div class="code-wrap">
    <div class="code-bar">
      <span><b>(b) <code>@holosol/x402-solana</code> <code>connectHoloStream({ fromSlot })</code></b> (auto-reconnect cursor resume)</span>
      <button class="copy-btn" type="button" data-copy-target="code-sdk-stream">Copy Snippet</button>
    </div>
    <pre id="code-sdk-stream">${escHtml(snipSdkStream)}</pre>
  </div>

  <div class="code-wrap">
    <div class="code-bar">
      <span><b>(c) <code>curl</code> <code>POST /x402/stream</code> NDJSON</b> (browsers, Cloudflare Workers, &amp; agents)</span>
      <button class="copy-btn" type="button" data-copy-target="code-curl-stream">Copy Snippet</button>
    </div>
    <pre id="code-curl-stream">${escHtml(snipCurlStream)}</pre>
  </div>

  <h3>Streaming &amp; Payment Technical FAQ</h3>
  <div class="faq-grid">
    <div class="faq-card">
      <div class="faq-q">Is Holosol only for sub-ms 1-off lookups?</div>
      <p class="faq-a">No. Sub-ms point reads (<code>0.46 ms</code> p50 <code>getSlot</code>, <code>4.09 ms</code> <code>getTokenAccountsByOwner</code>) are Plane 1 and Plane 2. Holosol also runs 4 live continuous streaming planes: Yellowstone Dragon's Mouth HTTP/2 gRPC (<code>https://grpc.holosol.xyz</code>), Agave v5 WebSockets (<code>wss://rpc.holosol.xyz/ws</code>), NDJSON/SSE <code>POST /x402/stream</code>, and Helius-compatible HMAC push webhooks, plus Plane 4 SWQoS/Jito landing.</p>
    </div>
    <div class="faq-card">
      <div class="faq-q">How does <code>from_slot</code> replay work?</div>
      <p class="faq-a">Each gateway keeps a 4,096-slot hot RAM ring (<code>&lt; 1 ms</code>) fed by local Agave leaves and cross-region peer relays (<code>fra-1</code> + <code>eu-1</code>). Requests older than the RAM ring automatically backfill from Tier 2 (<code>fjall</code> LSM + E8-LZ4 <code>.holo</code> archives, 41,000+ live slots deep) and hand off atomically into the live broadcast stream with zero missed slots and zero duplicates.</p>
    </div>
    <div class="faq-card">
      <div class="faq-q">How do I pay with <code>$NOFLOWERS</code> (which chain &amp; CA)?</div>
      <p class="faq-a"><code>$NOFLOWERS</code> is an immutable ERC-20 on <b>Elysium (Chain ID 99901 / Montra Markets)</b>, RPC <code>${env.ELYSIUM_RPC}</code>, CA <code class="addr-code">${env.NOFLOWERS_CA}</code> (not a Solana SPL token; acquire via <a href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">noflowers.fyi</a>). Submit a confirmed Elysium transfer tx hash in <code>PAYMENT-SIGNATURE</code> to mint credits usable across Solana gRPC/WSS/RPC, 5 EVM chains, and dedicated metal. Solana SOL and USDC work on the same ledger.</p>
    </div>
    <div class="faq-card">
      <div class="faq-q">How does zero-drop mid-stream billing work?</div>
      <p class="faq-a">Credits replicate across Frankfurt and Stockholm via Holosol's PN-Counter CRDT ledger. Over WebSockets (<code>5 cr</code> open + <code>1 cr / 64 KiB</code> + <code>1 cr / 100</code> frames), when balance runs low the server sends <code>x402PaymentRequired</code> with a 30s grace window; replying in-band with <code>x402PaymentSubmit</code> tops up with zero dropped events (unpaid expiry closes with code <code>4402</code>). Over gRPC (<code>10 cr</code> open + <code>1 cr / 64 KiB</code> + <code>1 cr / 100</code> updates) and <code>/x402/stream</code>, topping up the same <code>x-token</code> keeps streams alive while <code>connectHoloStream</code> auto-retries HTTP 402 and resumes at <code>lastProcessedSlot + 1</code>.</p>
    </div>
  </div>

  <script>
    (function(){
      function fmtInt(n){ return Number(n || 0).toLocaleString(); }
      function fmtOptInt(v){
        if (v === null || v === undefined || v === "") return "n/a";
        var n = Number(v);
        return Number.isFinite(n) ? n.toLocaleString() : "n/a";
      }
      function fmtCompact(n){
        var v = Number(n || 0);
        var abs = Math.abs(v);
        var sign = v < 0 ? "-" : "";
        if (abs >= 1e9) return sign + (abs / 1e9).toFixed(1).replace(/\\.0$/, "") + "B";
        if (abs >= 1e6) return sign + (abs / 1e6).toFixed(1).replace(/\\.0$/, "") + "M";
        if (abs >= 1e3) return sign + (abs / 1e3).toFixed(1).replace(/\\.0$/, "") + "k";
        return Math.round(v).toLocaleString();
      }
      function fmtSolCompact(lamports){
        var sol = Number(lamports || 0) / 1e9;
        if (sol === 0) return "0";
        if (sol < 0.01) return sol.toFixed(4);
        if (sol < 100) return sol.toFixed(2).replace(/\\.?0+$/, "");
        return fmtCompact(sol);
      }
      function fmtUsd(n, d){
        var v = Number(n || 0);
        var abs = Math.abs(v);
        var prec = d != null ? d : (abs > 0 && abs < 0.01 ? 4 : 2);
        return (v < 0 ? "-$" : "$") + abs.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec });
      }
      function fmtWeiShort(s){
        var str = String(s || "0");
        if (str === "0") return "0";
        if (str.length <= 18) return "0." + str.padStart(18, "0").slice(0, 4).replace(/0+$/, "");
        var whole = Number(str.slice(0, str.length - 18));
        if (whole >= 1000) return fmtCompact(whole);
        var frac = str.slice(str.length - 18, str.length - 16).replace(/0+$/, "");
        return whole.toLocaleString() + (frac ? "." + frac : "");
      }
      function setTxt(id, val, title){
        var el = document.getElementById(id);
        if (el) {
          el.textContent = val;
          if (title != null) el.title = title;
        }
      }
      function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); }

      async function copyText(text, btn){
        var ok = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            ok = true;
          }
        } catch (e) {}
        if (!ok) {
          try {
            var ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand("copy");
            document.body.removeChild(ta);
          } catch (e2) {}
        }
        if (btn && ok) {
          var prev = btn.getAttribute("data-prev-label") || btn.textContent;
          btn.setAttribute("data-prev-label", prev);
          btn.textContent = "Copied!";
          btn.classList.add("copied");
          setTimeout(function(){
            btn.textContent = prev;
            btn.classList.remove("copied");
          }, 1600);
        }
      }

      document.addEventListener("click", function(ev){
        var target = ev.target;
        if (!target || !target.closest) return;
        var btn = target.closest(".copy-btn");
        if (!btn) return;
        var direct = btn.getAttribute("data-copy");
        if (direct) {
          copyText(direct, btn);
          return;
        }
        var refId = btn.getAttribute("data-copy-target");
        if (refId) {
          var src = document.getElementById(refId);
          if (src) copyText(src.textContent || "", btn);
        }
      });

      async function loadFleetStats(){
        try {
          var res = await fetch("/api/fleet-stats", { cache: "no-store" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          var d = await res.json();
          var u = d.usage || {}, f = d.financials || {}, nodes = d.nodes || [];

          var dot = document.getElementById("fl-dot");
          if (dot) {
            dot.className = "dot" + (d.nodesHealthy === d.nodesTotal && d.nodesTotal > 0 ? "" : (d.nodesHealthy > 0 ? " warn" : " bad"));
          }
          var ts = d.updatedAt ? new Date(d.updatedAt).toISOString().slice(11, 19) + " UTC" : "";
          setTxt("fl-meta", d.nodesHealthy + "/" + d.nodesTotal + " gateways online · " + d.leavesHealthy + "/" + d.nodesTotal + " leaves at tip · updated " + ts + " · 10s poll");

          var bootstrapOnly = Number(f.settledRevenueUsd || 0) === 0 && Number(u.totalX402Settlements || 0) === 0 && Number(u.openVoucherChannels || 0) === 0;

          setTxt("fl-reqs", fmtInt(u.totalHttpRequests));
          setTxt("fl-reqs-sub", "WS: " + fmtInt(u.totalWsConnections) + " · EVM: " + fmtInt(u.evmRequests));
          setTxt("fl-x402", fmtInt(u.totalX402Challenges) + " / " + fmtInt(u.totalX402Settlements));
          setTxt(
            "fl-x402-sub",
            bootstrapOnly
              ? "Keys: " + fmtInt(u.activeTenants) + " (bootstrap)"
              : "Tenants: " + fmtInt(u.activeTenants) + " · Vouchers: " + fmtInt(u.openVoucherChannels),
            bootstrapOnly
              ? "Internal/bootstrap API keys only (" + fmtInt(u.activeTenants) + ") · Vouchers: 0"
              : "Active tenants: " + fmtInt(u.activeTenants) + " · Open voucher channels: " + fmtInt(u.openVoucherChannels)
          );
          setTxt("fl-cache", Number(u.cacheHitRatePct || 0).toFixed(2) + "%");
          setTxt("fl-cache-sub", fmtInt(u.totalCacheHits) + " cache hits");
          setTxt("fl-credits", fmtInt(u.totalCreditsSpent));
          setTxt(
            "fl-credits-sub",
            fmtCompact(u.totalCreditsRemaining) + (bootstrapOnly ? " seeded" : " rem") + " · " + fmtUsd(f.meteredCreditValueUsd) + " metered",
            fmtInt(u.totalCreditsRemaining) + (bootstrapOnly ? " bootstrap-seeded credits" : " credits remaining") + " · " + fmtUsd(f.meteredCreditValueUsd, 4) + " metered credit value · " + fmtInt(f.tipCreditsMinted) + " tip credits"
          );

          setTxt("fl-rev", fmtUsd(f.settledRevenueUsd));
          var solFull = (Number(f.solSettledLamports || 0) / 1e9).toFixed(4);
          var nfShort = fmtWeiShort(f.noflowersSettledWei);
          setTxt(
            "fl-rev-sub",
            "USDC " + fmtUsd(f.usdcSettledUsd) + " · SOL " + fmtSolCompact(f.solSettledLamports) + " · NF " + nfShort,
            "USDC " + fmtUsd(f.usdcSettledUsd) + " · SOL " + solFull + " · NOFLOWERS " + nfShort
          );
          setTxt("fl-burn", "€" + Number(f.fleetHourlyBurnEur || 0).toFixed(3) + "/hr");
          setTxt(
            "fl-burn-sub",
            fmtUsd(f.fleetHourlyBurnUsd) + "/hr · €" + Number(f.fleetDailyBurnEur || 0).toFixed(2) + "/day",
            fmtUsd(f.fleetHourlyBurnUsd) + "/hr (@" + (f.eurToUsd || 1.08) + " EUR/USD) · €" + Number(f.fleetDailyBurnEur || 0).toFixed(2) + "/day"
          );

          var netEl = document.getElementById("fl-net");
          if (netEl) {
            var net = Number(f.netRunRateUsdPerHour || 0);
            netEl.textContent = (net > 0 ? "+" : "") + fmtUsd(net) + "/hr";
            netEl.style.color = net >= 0 ? "var(--acc)" : "#ff6b6b";
          }
          setTxt("fl-net-sub", "Rev run rate: " + fmtUsd(f.revenueRunRateUsdPerHour) + "/hr");
          setTxt("fl-be", fmtInt(f.breakEvenCreditsPerHour) + " cr/hr");
          setTxt("fl-be-sub", "Pending vouchers: " + fmtUsd(f.pendingVoucherUsd));

          setTxt("fl-p1", fmtInt(u.plane1Leaf));
          setTxt("fl-p2", fmtInt(u.plane2Indexer));
          setTxt("fl-p3", fmtInt(u.plane3Archive));
          setTxt("fl-p4", fmtInt(u.plane4SendTx));
          setTxt("fl-evm", fmtInt(u.evmRequests));
          setTxt("fl-ded", fmtInt(u.dedicatedNodes));

          var tbody = document.getElementById("fl-nodes");
          if (tbody) {
            tbody.innerHTML = nodes.map(function(n){
              var gwPill = n.healthy ? '<span class="pill">ONLINE</span>' : '<span class="pill bad">DEGRADED</span>';
              var leafPill = n.leafHealthy
                ? '<span class="pill">TIP #' + fmtInt(n.slot) + '</span>'
                : (n.healthy ? '<span class="pill warn">SYNCING' + (n.slot > 0 ? ' #' + fmtInt(n.slot) : '') + '</span>' : '<span class="pill bad">OFFLINE</span>');
              var leafLat = Number(n.rttMs || 0) > 0 ? (fmtInt(n.rttMs) + 'ms leaf') : '&lt;1ms leaf';
              var lat = n.healthy
                ? (fmtInt(n.gatewayRttMs) + 'ms · ' + (n.leafHealthy ? leafLat : '<span style="color:var(--mut);">syncing</span>'))
                : '<span style="color:#ff6b6b;">offline</span>';
              var paidCount = Number(n.x402Settlements || 0);
              var paidUsd = Number(n.settledUsd || 0);
              var paidHtml = (paidCount > 0 || paidUsd > 0)
                ? '<span class="hi">' + fmtInt(paidCount) + ' · ' + fmtUsd(paidUsd) + '</span>'
                : '<span style="color:var(--mut);">0 · $0.00</span>';
              return '<tr>' +
                '<td><a href="' + esc(n.url) + '/health">' + esc(n.name) + '</a></td>' +
                '<td>' + esc(n.region) + '</td>' +
                '<td>' + gwPill + '</td>' +
                '<td>' + leafPill + '</td>' +
                '<td>' + fmtInt(n.httpRequests) + ' / ' + fmtInt(n.x402Challenges) + '</td>' +
                '<td>' + paidHtml + '</td>' +
                '<td>' + lat + '</td>' +
                '<td>€' + Number(n.hourlyBurnEur || 0).toFixed(3) + '/hr</td>' +
              '</tr>';
            }).join("");
          }
        } catch (err) {
          var dot2 = document.getElementById("fl-dot");
          if (dot2) dot2.className = "dot bad";
          setTxt("fl-meta", "Telemetry fetch failed (" + (err && err.message ? err.message : "network error") + "): retrying in 10s");
        }
      }

      async function loadStreamInfo(){
        try {
          var res = await fetch("/api/stream-info", { cache: "no-store" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          var d = await res.json();
          var dot = document.getElementById("st-dot");
          var ts = d.updatedAt ? new Date(d.updatedAt).toISOString().slice(11, 19) + " UTC" : "";
          var peers = Array.isArray(d.peerRegions) ? d.peerRegions : [];

          if (!d.available) {
            if (dot) dot.className = "dot warn";
            setTxt("st-meta", "Stream telemetry unavailable (" + (d.error || "offline") + "): retrying in 10s");
            setTxt("st-head", "n/a");
            setTxt("st-head-sub", "Replay floor: n/a");
            setTxt("st-ring", "n/a");
            setTxt("st-ring-sub", "Hot RAM ring unavailable");
            setTxt("st-e8", "n/a");
            setTxt("st-e8-sub", "E8-LZ4 .holo archive unavailable");
            setTxt("st-active", "n/a");
            setTxt("st-active-sub", "gRPC n/a · SSE n/a · WS n/a");
            setTxt("st-grpc", "n/a");
            setTxt("st-sse", "n/a");
            setTxt("st-ws", "n/a");
            setTxt("st-dedupe", "n/a");
            setTxt("st-replayed", "n/a");
            setTxt("st-regions", "n/a");
            setTxt("st-failover", "n/a");
            return;
          }

          if (dot) dot.className = Number(d.headSlot || 0) > 0 ? "dot" : "dot warn";
          var regionLabel = peers.length > 0 ? peers.join(", ") : (d.nodeRegion || "n/a");
          var metaParts = [];
          if (d.nodesOnline != null && d.nodesTotal != null) {
            metaParts.push(d.nodesOnline + "/" + d.nodesTotal + " stream edges live");
          }
          if (peers.length > 0) metaParts.push("Regions: " + peers.join(", "));
          if (d.rttMs != null) metaParts.push(fmtInt(d.rttMs) + "ms");
          if (ts) metaParts.push("updated " + ts);
          metaParts.push("10s poll");
          setTxt("st-meta", metaParts.join(" · "));

          setTxt("st-head", d.headSlot != null ? "#" + fmtInt(d.headSlot) : "n/a");
          setTxt(
            "st-head-sub",
            "Replay floor: " + (d.firstAvailableReplaySlot != null ? "#" + fmtInt(d.firstAvailableReplaySlot) : "n/a"),
            "First available from_slot replay cursor: " + (d.firstAvailableReplaySlot != null ? "#" + fmtInt(d.firstAvailableReplaySlot) : "n/a")
          );

          var ringBuf = fmtOptInt(d.ramRingBufferedSlots);
          var ringCap = d.ramRingCapacitySlots != null ? " / " + fmtInt(d.ramRingCapacitySlots) : "";
          setTxt("st-ring", ringBuf + ringCap);
          setTxt("st-ring-sub", "slots buffered (<1 ms hot replay)");

          setTxt("st-e8", d.e8ArchiveSlots != null ? fmtInt(d.e8ArchiveSlots) + " slots" : "n/a");
          var e8Range = (d.e8ArchiveFirstSlot != null && d.e8ArchiveLastSlot != null)
            ? "#" + fmtInt(d.e8ArchiveFirstSlot) + ".." + fmtInt(d.e8ArchiveLastSlot)
            : "E8-LZ4 .holo Tier-2 backfill";
          setTxt("st-e8-sub", e8Range, "E8-LZ4 .holo archive slot span: " + e8Range);

          var hasAnyActive = d.activeGrpcStreams != null || d.activeSseStreams != null || d.activeWsConnections != null;
          var activeTotal = Number(d.activeGrpcStreams || 0) + Number(d.activeSseStreams || 0) + Number(d.activeWsConnections || 0);
          setTxt("st-active", hasAnyActive ? fmtInt(activeTotal) + " live" : "n/a");
          setTxt(
            "st-active-sub",
            "gRPC " + fmtOptInt(d.activeGrpcStreams) + " · SSE " + fmtOptInt(d.activeSseStreams) + " · WS " + fmtOptInt(d.activeWsConnections),
            "Active Yellowstone gRPC: " + fmtOptInt(d.activeGrpcStreams) + " · HTTP/SSE: " + fmtOptInt(d.activeSseStreams) + " · WebSockets: " + fmtOptInt(d.activeWsConnections)
          );

          setTxt("st-grpc", fmtOptInt(d.activeGrpcStreams));
          setTxt("st-sse", fmtOptInt(d.activeSseStreams));
          setTxt("st-ws", fmtOptInt(d.activeWsConnections));
          setTxt("st-dedupe", fmtOptInt(d.firstSeenDedupedCount));
          setTxt("st-replayed", fmtOptInt(d.replayedEventsTotal));
          setTxt("st-regions", regionLabel);
          setTxt("st-failover", d.peerFailoverActive ? "ACTIVE" : "standby");
        } catch (err) {
          var dot3 = document.getElementById("st-dot");
          if (dot3) dot3.className = "dot bad";
          setTxt("st-meta", "Stream telemetry fetch failed (" + (err && err.message ? err.message : "network error") + "): retrying in 10s");
        }
      }

      loadFleetStats();
      loadStreamInfo();
      setInterval(loadFleetStats, 10000);
      setInterval(loadStreamInfo, 10000);
    })();
  </script>

  <h2>3. Drop-in dApp Delegation (Zero Helius Bill)</h2>
  <pre>// 1. Point any Solana SDK at ${rpcOrigin}/?app=yourapp.xyz
&lt;script src="${rpcOrigin}/x402.js" data-app="yourapp.xyz"&gt;&lt;/script&gt;</pre>
  <p>Or append a <b>50,000-lamport (~$0.007) piggyback tip</b> on user swaps to <code class="addr-code">${env.TREASURY_SOL}</code>: <b>80%</b> auto-credits the signer's portable wallet session (0 extra popups) and <b>20%</b> funds your <code>?app=</code> anonymous visitor pool.</p>

  <h2>4. Three Native x402 v2 Rails (Zero New Solana Coin)</h2>
  <div class="grid">
    <div class="card">
      <b>Solana USDC (0-SOL agents OK)</b>
      <p>1 <code>exact</code> tx ($1 &rarr; 200,000 credits) or zero-gas 25&micro;s <code>batch-settlement</code> Ed25519 vouchers. Local Holosol node co-signs <code>feePayer</code> &amp; settles directly.</p>
    </div>
    <div class="card">
      <b>Solana Native SOL</b>
      <p>Direct SOL <code>exact</code> top-ups, <code>holo-escrow</code> PDA voucher channels, or 80/20 <code>sendTransaction</code> swap tip piggybacks.</p>
    </div>
    <div class="card">
      <b>NOFLOWERS (Elysium 99901)</b>
      <p style="margin-bottom:8px;">Plain immutable ERC-20 <code class="addr-code">${env.NOFLOWERS_CA}</code> on Montra Markets (<code class="addr-code">${env.ELYSIUM_RPC}</code>). Direct transfer receipt &rarr; Solana streaming, RPC, EVM &amp; dedicated metal.</p>
      <button class="copy-btn" type="button" data-copy="${env.NOFLOWERS_CA}">Copy CA</button>
    </div>
  </div>

  <h2>5. Real Receipt: 1 Month on $49 Helius Dev vs Holosol x402</h2>
  <div class="viz">
    <div class="viz-top">
      <div><b style="color:var(--fg);font-size:16px;">Actual Mainnet Dashboard · Past 30 Days</b></div>
      <div style="font-size:12px;color:var(--warn);">5,740 requests (<code>websocketconnect</code>) · 100.000% success · 67.2ms avg (22ms min / 235ms max)</div>
    </div>

    <div class="kpi-row">
      <div class="kpi"><div class="lbl">Helius Dev Flat Bill</div><div class="val" style="color:#ff6b6b;">$49.00</div></div>
      <div class="kpi"><div class="lbl">Credits Actually Used</div><div class="val" style="color:var(--warn);">0.057%</div></div>
      <div class="kpi"><div class="lbl">Holosol x402 (Exact Same 5.74k)</div><div class="val hi">$0.14</div></div>
      <div class="kpi"><div class="lbl">Savings / Multiplier</div><div class="val hi">341&times; cheaper</div></div>
    </div>

    <div class="bar-row">
      <div class="bar-meta"><span><b>Helius Developer ($49/mo flat)</b> · $8.54 per 1,000 reqs · hard outage when unpaid</span><span style="color:#ff6b6b;font-weight:700;">$49.00 (100%)</span></div>
      <div class="track"><div class="fill-bad" style="width:100%"></div></div>
    </div>
    <div class="bar-row">
      <div class="bar-meta"><span><b>Holosol x402 Dynamic</b> · 5,740 WS opens &times; 5 cr &times; $0.000005/cr · never expires</span><span class="hi">$0.14 (0.29%)</span></div>
      <div class="track"><div class="fill-ok" style="width:0.29%"></div></div>
    </div>
    <div class="bar-row">
      <div class="bar-meta"><span><b>Holosol + 80/20 Swap Tip Piggyback</b> (<code>?app=torosol.fun</code>, ~100 user swaps @ 50k lamports)</span><span class="hi">$0.00 (net positive)</span></div>
      <div class="track"><div class="fill-ok" style="width:0.05%"></div></div>
    </div>

    <div class="bar-row" style="margin-top:16px;">
      <div class="bar-meta"><span><b>Monthly Subscription Waste</b> · 5,740 used out of 10,000,000 paid Helius Dev credits</span><span style="color:var(--warn);">99.943% unused</span></div>
      <div class="track"><div class="fill-util" style="width:0.15%"></div></div>
    </div>

    <div class="slider-box">
      <div class="bar-meta"><span><b>Compare your own monthly calls:</b> <span id="calc-reqs" class="hi">5,740</span> reqs/mo</span><span id="calc-out">Helius: <b>$49.00</b> &middot; Holosol x402: <b class="hi">$0.14</b></span></div>
      <input id="req-slider" type="range" min="3" max="8.3" step="0.05" value="3.76" />
    </div>
  </div>
  <script>
    (function(){
      var s = document.getElementById("req-slider"), rEl = document.getElementById("calc-reqs"), oEl = document.getElementById("calc-out");
      function upd(){
        var n = Math.round(Math.pow(10, parseFloat(s.value)));
        var helius = n <= 10e6 ? 49 : (n <= 100e6 ? 499 : (n <= 200e6 ? 999 : 999 + Math.ceil((n - 200e6)/1e6)*5));
        var holo = n * 0.0000075; // ~1.5 avg dynamic credits/call * $0.000005
        rEl.textContent = n.toLocaleString();
        oEl.innerHTML = 'Helius: <b style="color:#ff6b6b">$' + helius.toLocaleString() + '/mo</b> &middot; Holosol x402: <b class="hi">$' + (holo < 1 ? holo.toFixed(2) : Math.round(holo).toLocaleString()) + '</b>';
      }
      if (s) { s.addEventListener("input", upd); }
    })();
  </script>

  <h2>6. Multi-Chain EVM + Reth E8 Holographic Archive</h2>
  <p>The exact same x402 v2 rails (Solana USDC, SOL, or Elysium <code>NOFLOWERS</code>) meter multi-chain EVM JSON-RPC by real execution cost (<code>exec_us + resp_bytes</code>) instead of Alchemy/QuickNode flat Compute Unit (CU) markups and monthly seat tiers.</p>

  <div class="viz">
    <div class="viz-top">
      <div><b style="color:var(--fg);font-size:16px;">Multi-Chain EVM x402 Endpoints</b></div>
      <div style="font-size:12px;color:var(--acc);">1 cr ($0.000005) on hot/finalized cache hits · zero flat CU multipliers</div>
    </div>
    <div style="overflow-x:auto;">
    <table>
      <thead><tr><th>Chain</th><th>CAIP-2</th><th>x402 JSON-RPC Endpoint</th><th>Health</th></tr></thead>
      <tbody>
        <tr><td class="hi">Base</td><td><code>eip155:8453</code></td><td><code>POST ${rpcOrigin}/evm/base</code></td><td><code>/evm/base/health</code></td></tr>
        <tr><td class="hi">Ethereum</td><td><code>eip155:1</code></td><td><code>POST ${rpcOrigin}/evm/ethereum</code></td><td><code>/evm/ethereum/health</code></td></tr>
        <tr><td class="hi">Arbitrum</td><td><code>eip155:42161</code></td><td><code>POST ${rpcOrigin}/evm/arbitrum</code></td><td><code>/evm/arbitrum/health</code></td></tr>
        <tr><td class="hi">HyperEVM</td><td><code>eip155:999</code></td><td><code>POST ${rpcOrigin}/evm/hyperevm</code></td><td><code>/evm/hyperevm/health</code></td></tr>
        <tr><td class="hi">Elysium</td><td><code>eip155:99901</code></td><td><code>POST ${rpcOrigin}/evm/elysium</code></td><td><code>/evm/elysium/health</code></td></tr>
      </tbody>
    </table>
    </div>

    <div class="grid" style="margin-bottom:0;">
      <div class="card" style="background:#0b0d13;">
        <b>Kill Flat CU Pricing (<code>exec_us + resp_bytes</code>)</b>
        <p style="margin-bottom:6px;">Alchemy &amp; QuickNode charge rigid CU multipliers (<code>eth_getLogs</code> 75+ CU, <code>debug_trace*</code> 300 to 1,000+ CU) plus $49..$499/mo unused quotas.</p>
        <p style="margin-bottom:0;">Holosol meters actual work: <code>cache_hit ? 1 : floor + resp_bytes/131072 + exec_us/25000</code>. Hot reads (<code>eth_blockNumber</code>, <code>eth_gasPrice</code>, <code>eth_chainId</code>) &amp; finalized receipts/blocks hit in-memory <code>moka</code> cache at <span class="hi">1 credit flat</span>.</p>
      </div>
      <div class="card" style="background:#0b0d13;">
        <b>Reth ExEx + E8 Holographic Archive</b>
        <p style="margin-bottom:6px;"><code>holo-evm-archive</code> ingests Reth Execution Extension (ExEx) block headers, txs, receipts &amp; <code>(address, slot_key)</code> storage diffs via E8 neighbor-delta + parity + LZ4 encoding.</p>
        <p style="margin-bottom:0;"><span class="pill">Self-Healing</span> GF(256) single-byte recovery · <span class="hi">16.48&times; vs raw (-67.04% vs LZ4)</span> full sealed volumes &amp; <span class="hi">30.28&times; (-81.91% vs LZ4)</span> on ERC-20/AMM storage diffs with historical <code>eth_getStorageAt</code>.</p>
      </div>
    </div>
  </div>

  <pre>import { createEvmX402Fetch, buildElysiumNoFlowersPayload } from "@holosol/x402-solana";

// Drop-in fetchFn for viem / ethers targeting ${rpcOrigin}/evm/base
const baseFetch = createEvmX402Fetch("base", {
  payHandler: async (req) =&gt; buildElysiumNoFlowersPayload(req, confirmedElysiumTxHash),
});
// Or deploy a dedicated Reth/EVM Cherry leaf via POST /x402/nodes { chain: "base", ... }</pre>

  <h2>7. Side-by-Side Plans (Honest Numbers)</h2>
  <div style="overflow-x:auto;">
  <table>
    <thead><tr><th>Tier / Stack</th><th>Cost</th><th>Throughput / Quota</th><th>Streaming + Agave v5 Scans + EVM + Archive</th></tr></thead>
    <tbody>
      <tr><td>Helius Developer</td><td>$49/mo flat (breaks if unpaid)</td><td>50 RPS / 10M cr (5.74k real reqs/mo still costs $49)</td><td>No mainnet gRPC; 10x flat GPA/DAS credits; 67ms avg WS connect</td></tr>
      <tr><td>Helius Business / Pro</td><td>$499 / $999 mo</td><td>200 / 500 RPS (100M / 200M cr)</td><td>Shared multi-tenant, 10x flat GPA/DAS credits</td></tr>
      <tr><td>Helius LaserStream</td><td>$500..$3,000/mo flat tiers</td><td>Yellowstone gRPC streaming seats</td><td>RAM-only replay window (~20 min); separate from flat RPC/WSS billing</td></tr>
      <tr><td>Alchemy / QuickNode EVM</td><td>$49..$499+/mo flat CU tiers</td><td>Static CU multipliers (75 to 1,000+ CU on logs/traces)</td><td>Monthly quota burn even when idle; extra archive add-ons</td></tr>
      <tr><td>Helius Dedicated</td><td>~$2,900+ mo</td><td>Single-tenant node</td><td>Custom enterprise contract</td></tr>
      <tr><td>Triton One PAYG / Ded</td><td>$0.08/GB + $10/M / $3k+</td><td>Flexible burst / Dedicated</td><td>Yellowstone gRPC, high-4-fig dedicated</td></tr>
      <tr><td class="hi">Holosol Shared x402</td><td class="hi">Dynamic exec_us + bytes (~$0.03..$0.15 for 5.74k reqs, or $0 w/ 80/20 swap tips)</td><td class="hi">Cherry bare-metal 10G fleet (zero monthly subscription)</td><td class="hi">Yellowstone gRPC + WSS + /x402/stream + Two-Tier E8 Replay + Fjall LSM + 5 EVM + SWQoS</td></tr>
      <tr><td class="hi">Holosol 1-Click Dedicated</td><td class="hi">~$299/mo via POST /x402/nodes</td><td class="hi">Isolated 64GB Cherry leaf (<code>chain</code>: solana / base / ethereum / hyperevm / elysium)</td><td class="hi">Public domain or private WireGuard + shared Planes 2 to 4</td></tr>
    </tbody>
  </table>
  </div>

  <h2>8. AI Agent Cold-Start (Self-Describing 402)</h2>
  <pre># Solana Mainnet JSON-RPC
curl -i ${rpcOrigin}/ \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[]}'

# Live Streaming Telemetry (public JSON)
curl -sS ${rpcOrigin}/stream/info

# Multi-Chain EVM (base | ethereum | arbitrum | hyperevm | elysium)
curl -i ${rpcOrigin}/evm/base \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
# -&gt; HTTP 402 + PAYMENT-REQUIRED (base64) + extensions.agentGuide (full E2E instructions)</pre>

  <footer>
    <div style="color:var(--fg);font-weight:700;text-transform:uppercase;letter-spacing:0.06em;font-size:11.5px;">Bidirectional Ecosystem &amp; Open-Source Stack (to &harr; from)</div>
    <div class="eco-footer-grid">
      <a class="eco-foot-card" href="https://holosol.xyz">
        <span class="t">holosol.xyz</span>
        <span class="d">Zero-signup bare-metal Solana streaming (gRPC/WSS/SSE), 5-chain EVM x402 RPC, E8 archive &amp; 1-click Cherry servers.</span>
      </a>
      <a class="eco-foot-card" href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">
        <span class="t">noflowers.fyi &#8599;</span>
        <span class="d">Get NOFLOWERS on Elysium 99901 / Montra Markets: Day-1 x402 payment rail for Holosol streaming, RPC &amp; metal.</span>
      </a>
      <a class="eco-foot-card" href="https://torosol.fun" target="_blank" rel="noopener noreferrer">
        <span class="t">torosol.fun &#8599;</span>
        <span class="d">Live Solana dApp rescued from $49/mo Helius Dev outage via Holosol x402 + 80/20 swap tip piggybacks.</span>
      </a>
      <a class="eco-foot-card" href="${env.REPO_IAAS}" target="_blank" rel="noopener noreferrer">
        <span class="t">staccDOTsol/holosol-iaas &#8599;</span>
        <span class="d">Open-source x402 gateway, Yellowstone gRPC hub, Fjall scan indexer, Reth ExEx E8 archive &amp; TypeScript SDK.</span>
      </a>
      <a class="eco-foot-card" href="${env.REPO_AGAVE}" target="_blank" rel="noopener noreferrer">
        <span class="t">staccDOTsol/agave &#8599;</span>
        <span class="d">Holosol Agave validator fork (32..64 GiB RAM, -81.4% gossip TX, E8-LZ4 archive).</span>
      </a>
    </div>
    <div>
      Holosol IaaS · <a href="${env.REPO_AGAVE}">staccDOTsol/agave</a> · <a href="${env.REPO_IAAS}">staccDOTsol/holosol-iaas</a> · <a href="https://noflowers.fyi">noflowers.fyi</a> · <a href="https://torosol.fun">torosol.fun</a> · NOFLOWERS CA: <code>${env.NOFLOWERS_CA}</code> (Elysium 99901: experimental ERC-20, no financial or yield guarantees).
    </div>
  </footer>
</div>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/x402.json") {
      return new Response(JSON.stringify(wellKnownX402(env), null, 2), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=60",
        },
      });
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
      return new Response(renderOgSvg(env), {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "public, max-age=3600",
        },
      });
    }
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "holosol-xyz", rpcOrigin: env.RPC_ORIGIN });
    }
    return new Response(renderHtml(env), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
      },
    });
  },
};
