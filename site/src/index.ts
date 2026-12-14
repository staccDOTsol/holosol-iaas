import { getOgPngBytes } from "./og-image";
import { getHx402LogoBytes } from "./hx402-logo";
import { HOSTED_FETCH_MJS, HOSTED_PROXY_MJS } from "./hosted-scripts";
import { BRIDGE_SUPPORTED_CHAINS, computeCrossChainBridgeQuote } from "./bridge";
import {
  ARENA_CACHE_TTL_MS,
  HolosolNativeArenaContext,
  WARES_CACHE_TTL_MS,
  buildDynamicWaresPayload,
  computeArenaAllocation,
  createArenaCacheState,
  fetchArenaSnapshot,
  getCachedWaresFast,
} from "./arena";
import {
  DEFAULT_PRICING_CONFIG,
  DynamicPricingSnapshot,
  HELIUS_EDGE_BURN_USD_PER_HR,
  HELIUS_EDGE_MONTHLY_USD,
  METHOD_CREDIT_WEIGHTS,
  NOFLOWERS_WEI_PER_USD,
  PREPAID_KEY_TTL_DAYS,
  buildPrepaidUsdcPacks,
  buildStreamingMetering,
  computePricingSnapshot,
} from "./pricing";
import {
  ALL_14_CHAINS,
  buildAgentCard,
  buildAiPluginManifest,
  buildLlmsFullTxt,
  buildLlmsTxt,
  buildMcpManifest,
  buildOpenApiSpec,
  buildRobotsTxt,
  buildSitemapXml,
  getHolosolMcpToolsList,
  handleA2aPost,
  handleMcpPost,
  withDiscoveryHeaders,
} from "./discovery";
import {
  buildUcpProfile,
  cancelExpiredUnpaidMppIntents,
  handleAcpRequest,
  handleMppPackRequest,
  handleStripeCheckoutPost,
  handleStripeClaimGet,
  STRIPE_PREPAID_PACKS,
} from "./stripe-commerce";
import { handleTrialKeyRequest, renderPrivacyHtml } from "./trial-keys";
import { HolosolFunnelDO, readCumulativeRailFunnel, recordRailFunnelDelta } from "./funnel-do";
export { HolosolFunnelDO };
import {
  buildAgentSkillsIndex,
  buildAiCatalog,
  buildApiCatalog,
  buildDidDocument,
  buildErc8004Registration,
  buildHolosolSkillMd,
  buildIdeInstallLinks,
  buildMcpServerCard,
  buildOpenRpcDocument,
  buildPricingMarkdown,
} from "./protocols-2026";
import {
  buildBazaarExtension,
  buildMultiChainAccepts,
  getFacilitatorStatusSummary,
  refreshFacilitatorSupported,
} from "./facilitators";
import {
  CANONICAL_WRAP_PROGRAM_ID,
  EVM_ATOMIC_SETTLE_BASE,
  ONCHAIN_EVM_WAVE2_REGISTRY,
  ONCHAIN_SBFV3_REGISTRY,
  X402_GENESIS_MINT,
  X402_SETTLEMENT_PROGRAM_ID,
  readX402T22Mint,
} from "./t22-x402";
import {
  DEFAULT_EVM_UPSTREAMS,
  EVM_SHARD_MAP,
  ESCROW_PROGRAM_ID,
  FunnelSnapshot,
  GatewayEnv,
  LiveMethodFeeRow,
  SESSION_KV_TTL_SECS,
  TREASURY_EVM_DEFAULT,
  TREASURY_USDC_ATA,
  TREASURY_USDG_ATA,
  TREASURY_USDT_ATA,
  TreasuryOnchainSnapshot,
  UNCAPPED_GMA_DISCOVERY,
  UNCAPPED_METHODS_DISCOVERY,
  UpstreamExternalFunnel,
  build402Response,
  buildAgentGuide,
  buildFunnelSnapshot,
  buildGetRpc402Response,
  buildZeroSdkDiscoveryInfo,
  createEdgeRuntime,
  getCurrentPricingSnapshot,
  getLiveBucketEwmaCreditsPerHr,
  getLiveEwmaCreditsPerHr,
  getMethodFeesSnapshot,
  getRuntimeTopEvHeader,
  handleArenaAllocatePost,
  handleBridgeQuotePost,
  handleClaimInfoGet,
  handleClaimPost,
  handleRpcPost,
  handleSnapshotEdgeRequest,
  hydrateRecentExternalX402FromKv,
  hydrateTelemetryFromKv,
  isValidSnapshotUpstreamPath,
  ingestUpstreamFunnelDelta,
  persistExternalX402EventToKv,
  persistTelemetryToKv,
  probeHeliusEdgeHealth,
  probeTreasuryOnchainSettlements,
  recordExternalX402Request,
  recordFunnelDiscovery,
  redactSecrets,
} from "./x402";

interface FleetNodeConfig {
  name: string;
  region: string;
  url: string;
  hourlyBurnEur: number;
  hourlyBurnUsd?: number;
  mode?: "active" | "standby";
  spec?: string;
}

export interface Env extends GatewayEnv {
  BARE_METAL_RPC_ORIGIN?: string;
  FLEET_NODES?: string | FleetNodeConfig[];
  CHERRY_CREDIT_EUR?: string;
  CHERRY_API_TOKEN?: string;
}

const EUR_TO_USD = 1.08;
const LAMPORTS_PER_CREDIT_STATIC = 35;
const USD_PER_CREDIT_STATIC = 0.000005;
const ACTIVE_NODE_TIMEOUT_MS = 2200;
const FLEET_CACHE_TTL_MS = 30_000;
const FTL_STATUS_CACHE_TTL_MS = 60_000;
const ARENA_KV_SNAP_KEY = "holosol:arena:snapshot:v1";
const ARENA_KV_LOCK_KEY = "holosol:arena:lock:v1";
const FLEET_KV_SNAP_KEY = "holosol:fleet:stats:v1";
const FLEET_KV_LOCK_KEY = "holosol:fleet:lock:v1";
const EDGE_ARENA_CACHE_URL = "https://holosol.xyz/__edge-cache/arena-v1";
const EDGE_FLEET_CACHE_URL = "https://holosol.xyz/__edge-cache/fleet-v1";

function getWorkerEdgeCache(): Cache | null {
  try {
    const c = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
    return c && typeof c.match === "function" && typeof c.put === "function" ? c : null;
  } catch {
    return null;
  }
}
const FTL_STATUS_URL = "https://ftl.holosol.xyz/api/status";
const FTL_FLY_PERF_8X_USD_MO = 247;
const FTL_HELIUS_BIZ_STREAM_USD_MO = 499;
const FTL_EGRESS_USD_PER_GB = 0.08;
const DEFAULT_CHERRY_CREDIT_EUR = 220.47;
const CHERRY_CREDIT_KV_KEY = "cherry:credit:v1";
const CHERRY_CREDIT_CACHE_TTL_MS = 60_000;
const CHERRY_API_SYNC_TTL_MS = 5 * 60_000;
const PULSE_UPSTREAM_ORIGIN = "https://holosol-pulse.jarettrsdunn.workers.dev";
const COMBOS_UPSTREAM_ORIGIN = "https://holosol-combos.jarettrsdunn.workers.dev";

interface CherryCreditRecord {
  creditEur: number;
  updatedAtMs: number;
  source: "cherry-api" | "kv-sync" | "env-default";
}

let cherryCreditCache: { fetchedAtMs: number; record: CherryCreditRecord } | null = null;

async function resolveLiveCherryCredit(
  env: Env,
  hourlyBurnEur: number,
  nowMs: number,
  forceRefresh = false
): Promise<{ creditEur: number; updatedAt: string; source: CherryCreditRecord["source"] }> {
  const applyDecay = (rec: CherryCreditRecord) => {
    const elapsedHrs = Math.max(0, (nowMs - rec.updatedAtMs) / 3_600_000);
    // Bound decay to <= 30d so a stale record never produces NaN/negative
    const decayed = Math.max(0, rec.creditEur - Math.min(elapsedHrs, 720) * Math.max(0, hourlyBurnEur));
    return {
      creditEur: Number(decayed.toFixed(2)),
      updatedAt: new Date(rec.updatedAtMs).toISOString(),
      source: rec.source,
    };
  };

  if (!forceRefresh && cherryCreditCache && nowMs - cherryCreditCache.fetchedAtMs < CHERRY_CREDIT_CACHE_TTL_MS) {
    return applyDecay(cherryCreditCache.record);
  }

  let bestRec: CherryCreditRecord | null = null;

  // 1. Optional live read-only Cherry API sync (when CHERRY_API_TOKEN secret is configured)
  const cherryToken = env.CHERRY_API_TOKEN?.trim();
  const shouldPollApi =
    Boolean(cherryToken) &&
    (forceRefresh ||
      !cherryCreditCache ||
      cherryCreditCache.record.source !== "cherry-api" ||
      nowMs - cherryCreditCache.record.updatedAtMs >= CHERRY_API_SYNC_TTL_MS);
  if (cherryToken && shouldPollApi) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 2000);
    try {
      const resp = await fetch("https://api.cherryservers.com/v1/teams", {
        signal: ac.signal,
        headers: { Authorization: `Bearer ${cherryToken}`, Accept: "application/json" },
      });
      if (resp.ok) {
        const teams = (await resp.json()) as Array<{
          credit?: { account?: { remaining?: number; usage?: number } };
        }>;
        const first = Array.isArray(teams) ? teams[0] : null;
        const rawRem = Number(first?.credit?.account?.remaining);
        if (Number.isFinite(rawRem) && rawRem >= 0) {
          bestRec = { creditEur: Number(rawRem.toFixed(2)), updatedAtMs: nowMs, source: "cherry-api" };
          if (env.HOLOSOL_TELEMETRY_KV) {
            await env.HOLOSOL_TELEMETRY_KV.put(CHERRY_CREDIT_KV_KEY, JSON.stringify(bestRec), {
              expirationTtl: 30 * 24 * 3600,
            }).catch(() => {});
          }
        }
      }
    } catch {
      // Fall through cleanly to KV or env default; never leak token
    } finally {
      clearTimeout(t);
    }
  }

  // 2. Dynamic KV-backed credit record (updated via authenticated /api/internal/cherry-credit or wrangler kv)
  if (!bestRec && env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(CHERRY_CREDIT_KV_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CherryCreditRecord>;
        const cVal = Number(parsed?.creditEur);
        const uMs = Number(parsed?.updatedAtMs);
        if (Number.isFinite(cVal) && cVal >= 0 && Number.isFinite(uMs) && uMs > 0) {
          const src =
            parsed.source === "cherry-api" || parsed.source === "kv-sync"
              ? parsed.source
              : "kv-sync";
          bestRec = { creditEur: Number(cVal.toFixed(2)), updatedAtMs: uMs, source: src };
        }
      }
    } catch {
      // ignore malformed KV
    }
  }

  // 3. Fallback to explicit env.CHERRY_CREDIT_EUR or baseline constant
  if (!bestRec) {
    const envVal = Number(env.CHERRY_CREDIT_EUR);
    bestRec = {
      creditEur: Number.isFinite(envVal) && envVal >= 0 ? envVal : DEFAULT_CHERRY_CREDIT_EUR,
      updatedAtMs: nowMs,
      source: "env-default",
    };
  }

  cherryCreditCache = { fetchedAtMs: nowMs, record: bestRec };
  return applyDecay(bestRec);
}

interface FtlProofSnapshot {
  live: boolean;
  url: string;
  filterPrograms: number;
  eventsPerHr: number;
  msgsPerHr: number;
  mibPerHr: number;
  ftlRpcPerHr: number;
  uptimeSec: number;
  incumbentUsdPerMo: number;
  egressOverageUsdPerMo: number;
  holosolIncrementalUsdPerMo: number;
  incumbentFormula: string;
}

interface FtlStatusRawCache {
  checkedAtMs: number;
  live: boolean;
  filterPrograms: number;
  eventsPerHr: number;
  msgsPerHr: number;
  mibPerHr: number;
  uptimeSec: number;
}

let lastFtlStatusCache: FtlStatusRawCache | null = null;

async function fetchFtlLiveStatus(nowMs = Date.now()): Promise<FtlStatusRawCache> {
  if (lastFtlStatusCache && nowMs - lastFtlStatusCache.checkedAtMs < FTL_STATUS_CACHE_TTL_MS) {
    return lastFtlStatusCache;
  }
  const fallback: FtlStatusRawCache = lastFtlStatusCache
    ? { ...lastFtlStatusCache, checkedAtMs: nowMs }
    : {
        checkedAtMs: nowMs,
        live: false,
        filterPrograms: 37,
        eventsPerHr: 0,
        msgsPerHr: 0,
        mibPerHr: 0,
        uptimeSec: 0,
      };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1800);
  try {
    const resp = await fetch(FTL_STATUS_URL, {
      signal: ac.signal,
      headers: { accept: "application/json", "user-agent": "holosol-x402/2 (+https://holosol.xyz)" },
    });
    if (!resp.ok) {
      lastFtlStatusCache = fallback;
      return fallback;
    }
    const data = (await resp.json()) as {
      startedTs?: number;
      liveRates?: {
        uptimeSec?: number;
        msgsPerHr?: number;
        eventsPerHr?: number;
        mibPerHr?: number;
        filterPrograms?: number;
      };
      lanes?: Array<{
        lane?: string;
        connected?: boolean;
        msgs?: number;
        events?: number;
        filterPrograms?: number;
        estimatedWindowPayloadBytes?: number;
        budgetWindowMs?: number;
      }>;
    };
    const primary = Array.isArray(data.lanes)
      ? data.lanes.find((l) => l.lane === "geyser-primary") ?? data.lanes.find((l) => l.connected)
      : undefined;
    const lr = data.liveRates;
    const startedTs = asNum(data.startedTs);
    const derivedUptimeSec = startedTs > 0 && nowMs > startedTs ? Math.max(1, (nowMs - startedTs) / 1000) : 0;
    const uptimeSec = Math.max(1, Math.round(asNum(lr?.uptimeSec) || derivedUptimeSec || 60));
    const windowHrs = Math.max(1 / 60, Math.min(1, uptimeSec / 3600));
    const filterPrograms = Math.max(1, Math.round(asNum(lr?.filterPrograms) || asNum(primary?.filterPrograms) || 37));
    const msgsPerHr = Math.round(
      asNum(lr?.msgsPerHr) > 0 ? asNum(lr?.msgsPerHr) : asNum(primary?.msgs) / windowHrs
    );
    const eventsPerHr = Math.round(
      asNum(lr?.eventsPerHr) > 0 ? asNum(lr?.eventsPerHr) : asNum(primary?.events) / windowHrs
    );
    const estBytes = asNum(primary?.estimatedWindowPayloadBytes);
    const mibPerHr = Number(
      (asNum(lr?.mibPerHr) > 0 ? asNum(lr?.mibPerHr) : estBytes > 0 ? estBytes / (1024 * 1024) / windowHrs : 0).toFixed(1)
    );
    const fresh: FtlStatusRawCache = {
      checkedAtMs: nowMs,
      live: Boolean(primary?.connected ?? true),
      filterPrograms,
      eventsPerHr,
      msgsPerHr,
      mibPerHr,
      uptimeSec,
    };
    lastFtlStatusCache = fresh;
    return fresh;
  } catch {
    lastFtlStatusCache = fallback;
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

const runtime = createEdgeRuntime();

interface FleetStatsSample {
  computedAtMs: number;
  configKey: string;
  totalReqs: number;
  total402s: number;
  totalPaid: number;
  totalCacheHits: number;
  staccReqs: number;
  staccRps: number;
  maxSlot: number;
  liveRps: number;
  payload: FleetStatsPayload;
}

interface ActivityEvent {
  ts: string;
  bucket: "ext" | "stacc";
  kind: "slot" | "req" | "402" | "paid" | "cache" | "price";
  label: string;
  detail: string;
}

let lastFleetSample: FleetStatsSample | null = null;
const recentEvents: ActivityEvent[] = [];

function pushActivityEvent(
  bucket: ActivityEvent["bucket"],
  kind: ActivityEvent["kind"],
  label: string,
  detail: string,
  nowMs = Date.now()
) {
  recentEvents.unshift({
    ts: new Date(nowMs).toISOString().slice(11, 19),
    bucket,
    kind,
    label,
    detail,
  });
  if (recentEvents.length > 24) recentEvents.length = 24;
}

const DEFAULT_FLEET_NODES: FleetNodeConfig[] = [
  {
    name: "holosol-lt-1",
    region: "LT-Siauliai",
    url: "https://lt1.holosol.xyz",
    hourlyBurnEur: 0.2652,
    mode: "active",
    spec: "G1-16-64gb-400nv-ded · 64GB RPC+FTL",
  },
  {
    name: "holosol-chi-1",
    region: "US-Chicago",
    url: "https://chi1.holosol.xyz",
    hourlyBurnEur: 0.3264,
    mode: "active",
    spec: "Ryzen 7700X · 64GB · 2TB NVMe Agave",
  },
  {
    name: "holosol-fra-1",
    region: "DE-Frankfurt",
    url: "https://holosol.xyz",
    hourlyBurnEur: 2.567,
    mode: "standby",
    spec: "Scale Leaf (standby)",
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
          ...(typeof n.spec === "string" ? { spec: n.spec } : {}),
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

interface RawFleetEvent {
  ts?: string | number;
  method?: string;
  proto?: string;
  app?: string;
  caller?: string;
  rttMs?: number;
  rtt_ms?: number;
  status?: number;
  node?: string;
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
  // Live stacc-fleet dogfood counters from eu-1 / lt-1
  fleet_reqs?: number;
  fleetReqs?: number;
  stacc_fleet_reqs?: number;
  staccFleetReqs?: number;
  fleet_ok?: number;
  fleetOk?: number;
  fleet_rps?: number;
  fleetRps?: number;
  stacc_fleet_rps?: number;
  staccFleetRps?: number;
  fleet_apps?: string[] | Record<string, number>;
  fleetApps?: string[] | Record<string, number>;
  active_apps?: string[] | Record<string, number>;
  activeApps?: string[] | Record<string, number>;
  external_reqs?: number;
  externalReqs?: number;
  external_402s?: number;
  external402s?: number;
  external_402s_60m?: number;
  external402s60m?: number;
  external_unique_callers?: number;
  externalUniqueCallers?: number;
  unique_external_callers?: number;
  uniqueExternalCallers?: number;
  external_funnel?: UpstreamExternalFunnel;
  externalFunnel?: UpstreamExternalFunnel;
  disk_free_gib?: number;
  disk_total_free_gib?: number;
  disk_used_pct?: number;
  disk_emergency?: boolean;
  fleet_recent?: RawFleetEvent[];
  fleetRecent?: RawFleetEvent[];
  recent_fleet_events?: RawFleetEvent[];
  recentFleetEvents?: RawFleetEvent[];
  recent_events?: RawFleetEvent[];
  recentEvents?: RawFleetEvent[];
  evmShardId?: string;
  evmChainsOwned?: number;
  evmChainsSynced?: number;
  evmOwnedChains?: string[];
  evmLocalHits?: number;
  evmLocalHitRatePct?: number;
  evmE8CompressionRatio?: number;
  evmArchiveBytes?: number;
  evmBytecodesCached?: number;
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
  headSlot?: number | null;
  head_slot?: number | null;
  e8ArchiveSlots?: number | null;
  e8_archive_slots?: number | null;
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
    grpcEndpoint: "https://grpc.holosol.xyz:443",
    wsEndpoint: wsFallback,
    streamEndpoint: `${bareMetalOrigin}/x402/stream`,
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

interface FleetNodeView {
  name: string;
  region: string;
  url: string;
  mode: "active" | "standby";
  status: string;
  statusDetail: string;
  healthy: boolean;
  leafHealthy: boolean;
  slot: number;
  rttMs: number;
  gatewayRttMs: number;
  hourlyBurnEur: number;
  hourlyBurnUsd: number;
  standbyHourlyBurnEur?: number;
  httpRequests: number;
  x402Challenges: number;
  x402Settlements: number;
  settledUsd: number;
  cacheHits: number;
  fleetReqs: number;
  fleetOk: number;
  fleetRps: number;
  diskFreeGib?: number | null;
  diskUsedPct?: number | null;
  diskEmergency?: boolean;
  runwayDays: number | null;
  evmShardId?: string | null;
  evmChainsSynced?: number;
  evmLocalHitRatePct?: number;
  evmE8CompressionRatio?: number;
  evmBytecodesCached?: number;
}

interface FleetStatsPayload {
  updatedAt: string;
  activeBackend: string;
  nodesTotal: number;
  nodesActive: number;
  nodesHealthy: number;
  nodesStandby: number;
  leavesHealthy: number;
  pmf: {
    liveRevUsdPerHr: number;
    liveBurnUsdPerHr: number;
    cherryBurnEurPerHr: number;
    cherryCreditEur: number;
    cherryCreditSource: "cherry-api" | "kv-sync" | "env-default";
    cherryCreditUpdatedAt: string;
    cherryRunwayDays: number | null;
    pmfCoveragePct: number;
    conv402ToPaidPct: number;
    activeBreakEvenRps: number;
    liveRps: number;
    maxSlot: number;
    external: {
      reqs: number;
      reqsPerHr: number;
      challenges402: number;
      challenges402PerHr: number;
      challenges402Rps: number;
      paidCalls: number;
      paidCallsPerHr: number;
      convPct: number;
      uniqueCallers: number;
      activeCallersPerHr: number;
      revUsdPerHr: number;
      projected24hUsd: number;
      settledUsd: number;
      coveragePct: number;
    };
    stacc: {
      reqs: number;
      reqsPerHr: number;
      projected24hReqs: number;
      sustainedRps: number;
      ok: number;
      challenges402: number;
      rps: number;
      paidUsd: number;
      settledCalls: number;
      activeApps: string[];
      breakEvenPaidPerHr: number;
      breakEvenRps: number;
    };
  };
  funnel: FunnelSnapshot & {
    ratesPerHr: {
      windowMinutes: number;
      discoveredPerHr: number;
      challenged402PerHr: number;
      attemptedPaymentPerHr: number;
      verifyFailedPerHr: number;
      settleFailedPerHr: number;
      settled200PerHr: number;
    };
    upstreamStatusAudit?: {
      source: string;
      byNode: Record<string, Record<string, number>>;
      liveDeltas: Record<string, number>;
      status0Note: string;
      status502Note: string;
    };
  };
  treasuryOnchain: TreasuryOnchainSnapshot;
  ftlProof: FtlProofSnapshot;
  pricing: DynamicPricingSnapshot;
  streamingMetering: ReturnType<typeof buildStreamingMetering>;
  facilitators: ReturnType<typeof getFacilitatorStatusSummary>;
  methodFees: LiveMethodFeeRow[];
  uncappedGetMultipleAccounts: typeof UNCAPPED_GMA_DISCOVERY;
  uncappedMethods: typeof UNCAPPED_METHODS_DISCOVERY;
  liveUsdPerCredit: number;
  effectiveCostPer1k: number;
  liveBurnUsdPerHr: number;
  liveRevUsdPerHr: number;
  ewmaCreditsPerHr: number;
  tiers: DynamicPricingSnapshot["tiers"];
  recentEvents: ActivityEvent[];
  usage: {
    totalHttpRequests: number;
    totalWsConnections: number;
    totalX402Challenges: number;
    totalX402Settlements: number;
    totalCacheHits: number;
    cacheHitRatePct: number;
    totalCreditsSpent: number;
    totalCreditsRemaining: number;
    activeTenants: number;
    dedicatedNodes: number;
    openVoucherChannels: number;
    plane1Leaf: number;
    plane2Indexer: number;
    plane3Archive: number;
    plane4SendTx: number;
    evmRequests: number;
  };
  financials: {
    settledRevenueUsd: number;
    meteredCreditValueUsd: number;
    usdcSettledUsd: number;
    solSettledLamports: number;
    solSettledUsd: number;
    noflowersSettledWei: string;
    noflowersSettledUsd: number;
    dedicatedNodesRevenueUsd: number;
    tipCreditsMinted: number;
    pendingVoucherUsd: number;
    fleetHourlyBurnEur: number;
    fleetDailyBurnEur: number;
    eurToUsd: number;
    fleetHourlyBurnUsd: number;
    fleetDailyBurnUsd: number;
    breakEvenCreditsPerHour: number;
    breakEvenRps: number;
    revenueRunRateUsdPerHour: number;
    netRunRateUsdPerHour: number;
  };
  nodes: FleetNodeView[];
  standbyNodes: FleetNodeView[];
}

let baselineUpstreamStatusMap: Record<string, number> | null = null;

async function computeFleetStats(env: Env, allowCache = true): Promise<FleetStatsPayload> {
  const nowMs = Date.now();
  const configKey = typeof env.FLEET_NODES === "string" ? env.FLEET_NODES : JSON.stringify(env.FLEET_NODES ?? "");
  if (
    allowCache &&
    lastFleetSample &&
    lastFleetSample.configKey === configKey &&
    nowMs - lastFleetSample.computedAtMs < FLEET_CACHE_TTL_MS
  ) {
    return lastFleetSample.payload;
  }

  const hydrateFleetSample = (payload: FleetStatsPayload, computedAtMs: number): FleetStatsPayload => {
    runtime.liveFeedback.slot = payload.pmf.maxSlot > 0 ? payload.pmf.maxSlot : runtime.liveFeedback.slot;
    runtime.liveFeedback.live402PerHr = Number((payload.pmf.external.challenges402PerHr ?? 0).toFixed(1));
    runtime.liveFeedback.updatedAt = payload.updatedAt;
    lastFleetSample = {
      computedAtMs,
      configKey,
      totalReqs: payload.usage.totalHttpRequests,
      total402s: payload.usage.totalX402Challenges,
      totalPaid: payload.usage.totalX402Settlements,
      totalCacheHits: payload.usage.totalCacheHits,
      staccReqs: payload.pmf.stacc.reqs,
      staccRps: payload.pmf.stacc.rps,
      maxSlot: payload.pmf.maxSlot,
      liveRps: payload.pmf.liveRps,
      payload,
    };
    return payload;
  };

  const edgeCache = getWorkerEdgeCache();
  if (allowCache && env.HOLOSOL_TELEMETRY_KV) {
    if (edgeCache) {
      try {
        const hit = await edgeCache.match(EDGE_FLEET_CACHE_URL);
        if (hit) {
          const cached = (await hit.json()) as { computedAtMs?: number; configKey?: string; payload?: FleetStatsPayload };
          if (
            cached?.payload &&
            cached.configKey === configKey &&
            typeof cached.computedAtMs === "number" &&
            nowMs - cached.computedAtMs < FLEET_CACHE_TTL_MS
          ) {
            return hydrateFleetSample(cached.payload, cached.computedAtMs);
          }
        }
      } catch {
        // ignore edge cache read errors
      }
    }
    try {
      const [rawSnap, rawLock] = await Promise.all([
        env.HOLOSOL_TELEMETRY_KV.get(FLEET_KV_SNAP_KEY),
        env.HOLOSOL_TELEMETRY_KV.get(FLEET_KV_LOCK_KEY),
      ]);
      if (rawSnap) {
        const parsed = JSON.parse(rawSnap) as { computedAtMs?: number; configKey?: string; payload?: FleetStatsPayload };
        const ageMs = typeof parsed?.computedAtMs === "number" ? nowMs - parsed.computedAtMs : Number.POSITIVE_INFINITY;
        if (
          parsed?.payload &&
          parsed.configKey === configKey &&
          (ageMs < FLEET_CACHE_TTL_MS || (Boolean(rawLock) && ageMs < 5 * 60_000))
        ) {
          if (edgeCache) {
            await edgeCache
              .put(
                EDGE_FLEET_CACHE_URL,
                new Response(rawSnap, {
                  headers: { "content-type": "application/json", "cache-control": "public, max-age=15" },
                })
              )
              .catch(() => {});
          }
          return hydrateFleetSample(parsed.payload, parsed.computedAtMs!);
        }
      }
      await env.HOLOSOL_TELEMETRY_KV.put(FLEET_KV_LOCK_KEY, String(nowMs), { expirationTtl: 60 }).catch(() => {});
    } catch {
      // fall through to live probe
    }
  }

  const prevSample = lastFleetSample && lastFleetSample.configKey === configKey ? lastFleetSample : null;

  const configs = parseFleetNodes(env);
  const nowUnix = Math.floor(nowMs / 1000);
  const activeConfigs = configs.filter((c) => c.mode === "active");
  const standbyConfigs = configs.filter((c) => c.mode !== "active");
  const expectedCherryBurnEurPerHr = activeConfigs.reduce((acc, c) => acc + c.hourlyBurnEur, 0);

  const [edgeHealth, treasuryOnchain, ftlRaw, activeProbes, cherryCreditState] = await Promise.all([
    probeHeliusEdgeHealth(env, runtime, nowMs),
    probeTreasuryOnchainSettlements(env, runtime, nowMs),
    fetchFtlLiveStatus(nowMs),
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
    resolveLiveCherryCredit(env, expectedCherryBurnEurPerHr, nowMs, !allowCache),
    hydrateTelemetryFromKv(env, runtime, nowMs),
  ]);
  const cherryCreditEur = cherryCreditState.creditEur;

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
  let cherryBurnEurPerHr = 0;
  let activeInfraBurnUsdPerHr = 0;
  let activeRevRateUsdPerHr = 0;
  let activeNodesHealthyExtra = 0;
  let leavesHealthy = edgeHealth.healthy ? 1 : 0;
  let maxSlot = edgeHealth.slot;
  let upstreamReportedFleetReqs = 0;
  let upstreamReportedFleetOk = 0;
  let upstreamReportedFleetRps = 0;
  let upstreamExtReqsReported = 0;
  let upstreamExt402s60m = 0;
  let upstreamExtUniqueCallers = 0;
  let earliestStartedAtUnix = runtime.metrics.startedAtUnix;
  const mergedUpstreamFunnel: UpstreamExternalFunnel = {
    discovered: 0,
    challenged_402: 0,
    attempted_payment: 0,
    verify_failed: 0,
    settle_failed: 0,
    settled_200: 0,
    repeat_callers: 0,
    no_retry_after_402: 0,
    top_paths: {},
    top_uas: {},
    top_statuses: {},
  };
  const upstreamFleetAppCounts = new Map<string, number>();
  const upstreamFleetTape: ActivityEvent[] = [];
  const upstreamStatusesByNode: Record<string, Record<string, number>> = {};

  const extraNodes: FleetNodeView[] = activeProbes.map(({ cfg, healthRes, metricsRes }) => {
    const h = healthRes.data;
    const m = metricsRes.data;
    const healthy = healthRes.ok && h?.status === "ok";
    if (healthy) activeNodesHealthyExtra += 1;

    const leaves = Array.isArray(h?.leaves) ? h.leaves : [];
    const leafHealthy = leaves.some((l) => Boolean(l?.healthy));
    if (leafHealthy) leavesHealthy += 1;

    const slot = leaves.reduce((mx, l) => Math.max(mx, asNum(l?.slot)), 0);
    if (slot > maxSlot) maxSlot = slot;
    const rttMs = asNum(leaves.find((l) => l?.healthy)?.rttMs);
    const gatewayRttMs = Math.max(healthRes.rttMs, metricsRes.rttMs);
    const hourlyBurnEur =
      m && asNum(m.nodeHourlyBurnEur) > 0 ? asNum(m.nodeHourlyBurnEur) : cfg.hourlyBurnEur;
    const hourlyBurnUsd =
      cfg.hourlyBurnUsd !== undefined ? cfg.hourlyBurnUsd : hourlyBurnEur * EUR_TO_USD;

    cherryBurnEurPerHr += hourlyBurnEur;
    activeInfraBurnUsdPerHr += hourlyBurnUsd;

    const nodeX402Challenges = Math.max(
      asNum(m?.x402Challenges),
      asNum(m?.external_402s ?? m?.external402s)
    );
    upstreamExt402s60m += asNum(m?.external_402s_60m ?? m?.external402s60m);
    const nodeX402Settlements = asNum(m?.x402Settlements);
    const nodeExtReqs = Math.max(
      asNum(m?.external_reqs ?? m?.externalReqs),
      nodeX402Challenges + nodeX402Settlements
    );
    upstreamExtReqsReported += nodeExtReqs;
    const nodeFleetReqs = asNum(
      m?.fleet_reqs ?? m?.fleetReqs ?? m?.stacc_fleet_reqs ?? m?.staccFleetReqs
    );
    const nodeFleetOk = asNum(m?.fleet_ok ?? m?.fleetOk);
    const nodeFleetRps = asNum(
      m?.fleet_rps ?? m?.fleetRps ?? m?.stacc_fleet_rps ?? m?.staccFleetRps
    );
    upstreamReportedFleetReqs += nodeFleetReqs;
    upstreamReportedFleetOk += nodeFleetOk;
    upstreamReportedFleetRps += nodeFleetRps;
    upstreamExtUniqueCallers += asNum(
      m?.external_unique_callers ??
        m?.externalUniqueCallers ??
        m?.unique_external_callers ??
        m?.uniqueExternalCallers
    );
    const ef = m?.external_funnel ?? m?.externalFunnel;
    if (ef && typeof ef === "object") {
      mergedUpstreamFunnel.discovered = (mergedUpstreamFunnel.discovered ?? 0) + asNum(ef.discovered);
      mergedUpstreamFunnel.challenged_402 =
        (mergedUpstreamFunnel.challenged_402 ?? 0) + asNum(ef.challenged_402 ?? ef.challenged402);
      mergedUpstreamFunnel.attempted_payment =
        (mergedUpstreamFunnel.attempted_payment ?? 0) + asNum(ef.attempted_payment ?? ef.attemptedPayment);
      mergedUpstreamFunnel.verify_failed =
        (mergedUpstreamFunnel.verify_failed ?? 0) + asNum(ef.verify_failed ?? ef.verifyFailed);
      mergedUpstreamFunnel.settle_failed =
        (mergedUpstreamFunnel.settle_failed ?? 0) + asNum(ef.settle_failed ?? ef.settleFailed);
      mergedUpstreamFunnel.settled_200 =
        (mergedUpstreamFunnel.settled_200 ?? 0) + asNum(ef.settled_200 ?? ef.settled200);
      mergedUpstreamFunnel.repeat_callers =
        (mergedUpstreamFunnel.repeat_callers ?? 0) + asNum(ef.repeat_callers ?? ef.repeatCallers);
      mergedUpstreamFunnel.no_retry_after_402 =
        (mergedUpstreamFunnel.no_retry_after_402 ?? 0) + asNum(ef.no_retry_after_402 ?? ef.noRetryAfter402);
      const mergeMap = (dst: Record<string, number>, src?: Record<string, number>) => {
        if (!src || typeof src !== "object") return;
        for (const [k, v] of Object.entries(src)) {
          const cnt = asNum(v);
          if (cnt > 0) dst[k] = (dst[k] ?? 0) + cnt;
        }
      };
      mergeMap(mergedUpstreamFunnel.top_paths!, ef.top_paths ?? ef.topPaths);
      mergeMap(mergedUpstreamFunnel.top_uas!, ef.top_uas ?? ef.topUas);
      const nodeStatuses = ef.top_statuses ?? ef.topStatuses;
      mergeMap(mergedUpstreamFunnel.top_statuses!, nodeStatuses);
      if (nodeStatuses && typeof nodeStatuses === "object") {
        const cleanNodeMap: Record<string, number> = {};
        for (const [k, v] of Object.entries(nodeStatuses)) {
          const cnt = asNum(v);
          if (cnt > 0) cleanNodeMap[k] = cnt;
        }
        if (Object.keys(cleanNodeMap).length > 0) {
          upstreamStatusesByNode[cfg.name] = cleanNodeMap;
        }
      }
    }

    const rawApps = m?.fleet_apps ?? m?.fleetApps ?? m?.active_apps ?? m?.activeApps;
    if (Array.isArray(rawApps)) {
      for (const a of rawApps) {
        const clean = redactSecrets(String(a ?? "").trim());
        if (clean) upstreamFleetAppCounts.set(clean, (upstreamFleetAppCounts.get(clean) ?? 0) + 1);
      }
    } else if (rawApps && typeof rawApps === "object") {
      for (const [k, v] of Object.entries(rawApps as Record<string, unknown>)) {
        const clean = redactSecrets(String(k ?? "").trim());
        const cnt = Math.max(1, asNum(v));
        if (clean) upstreamFleetAppCounts.set(clean, (upstreamFleetAppCounts.get(clean) ?? 0) + cnt);
      }
    }
    const rawRecent =
      m?.fleet_recent ??
      m?.fleetRecent ??
      m?.recent_fleet_events ??
      m?.recentFleetEvents ??
      m?.recent_events ??
      m?.recentEvents;
    if (Array.isArray(rawRecent)) {
      for (const ev of rawRecent.slice(0, 10)) {
        if (!ev || typeof ev !== "object") continue;
        const app = redactSecrets(String(ev.app ?? ev.caller ?? cfg.name));
        if (app && !upstreamFleetAppCounts.has(app)) upstreamFleetAppCounts.set(app, 1);
        const method = redactSecrets(String(ev.method ?? ev.proto ?? "rpc"));
        const evRtt = Math.round(asNum(ev.rttMs ?? ev.rtt_ms));
        const evStatus = asNum(ev.status) || 200;
        const tsStr =
          typeof ev.ts === "number"
            ? new Date(ev.ts > 1e12 ? ev.ts : ev.ts * 1000).toISOString().slice(11, 19)
            : typeof ev.ts === "string" && ev.ts.length >= 8
              ? ev.ts.includes("T")
                ? ev.ts.slice(11, 19)
                : ev.ts.slice(0, 8)
              : new Date(nowMs).toISOString().slice(11, 19);
        upstreamFleetTape.push({
          ts: tsStr,
          bucket: "stacc",
          kind: evStatus === 402 ? "402" : "req",
          label: `${method} ${evStatus}`,
          detail: `${app} · ${evRtt > 0 ? evRtt + "ms · " : ""}${cfg.name}`,
        });
      }
    }

    const nodeHttpRequests = Math.max(
      asNum(m?.httpRequests) + nodeFleetReqs,
      nodeX402Challenges + nodeX402Settlements + nodeFleetReqs
    );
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
    if (startedAtUnix > 0 && startedAtUnix < earliestStartedAtUnix) {
      earliestStartedAtUnix = startedAtUnix;
    }
    if (nodeSettledRevUsd > 0 && startedAtUnix > 0 && nowUnix > startedAtUnix) {
      const uptimeHours = Math.max(nowUnix - startedAtUnix, 60) / 3600;
      activeRevRateUsdPerHr += nodeSettledRevUsd / uptimeHours;
    }

    const runwayDays =
      hourlyBurnEur > 0 ? Number((cherryCreditEur / (hourlyBurnEur * 24)).toFixed(1)) : null;

    const statusLabel = healthy
      ? leafHealthy
        ? "LIVE"
        : "SYNCING"
      : "SYNCING";
    const statusDetail = healthy
      ? leafHealthy
        ? `Cherry €${hourlyBurnEur.toFixed(2)}/hr · LIVE`
        : `Cherry €${hourlyBurnEur.toFixed(2)}/hr · syncing leaf`
      : `Cherry €${hourlyBurnEur.toFixed(2)}/hr · provisioning/syncing`;

    return {
      name: cfg.name,
      region: cfg.region,
      url: cfg.url,
      mode: "active",
      status: statusLabel,
      statusDetail,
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
      fleetReqs: nodeFleetReqs,
      fleetOk: nodeFleetOk,
      fleetRps: Number(nodeFleetRps.toFixed(2)),
      diskFreeGib:
        m && (m.disk_total_free_gib !== undefined || m.disk_free_gib !== undefined)
          ? Number(asNum(m.disk_total_free_gib ?? m.disk_free_gib).toFixed(1))
          : null,
      diskUsedPct:
        m && m.disk_used_pct !== undefined ? Number(asNum(m.disk_used_pct).toFixed(1)) : null,
      diskEmergency: Boolean(m?.disk_emergency),
      runwayDays,
      ...(m?.evmShardId
        ? {
            evmShardId: String(m.evmShardId),
            evmChainsSynced: Math.round(asNum(m.evmChainsSynced)),
            evmLocalHitRatePct: Number(asNum(m.evmLocalHitRatePct).toFixed(2)),
            evmE8CompressionRatio: Number(asNum(m.evmE8CompressionRatio).toFixed(2)),
            evmBytecodesCached: Math.round(asNum(m.evmBytecodesCached)),
          }
        : {}),
    };
  });

  const standbyNodes: FleetNodeView[] = standbyConfigs.map((cfg) => ({
    name: cfg.name,
    region: cfg.region,
    url: cfg.url,
    mode: "standby",
    status: "STANDBY",
    statusDetail: "STANDBY: promotes at 100% break-even",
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
    fleetReqs: 0,
    fleetOk: 0,
    fleetRps: 0,
    runwayDays: null,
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

  const edgeNode: FleetNodeView = {
    name: "helius-edge",
    region: "Global-CF-Edge",
    url: "https://holosol.xyz/rpc",
    mode: "active",
    status: edgeHealth.healthy ? "LIVE" : "DEGRADED",
    statusDetail: edgeHealth.healthy
      ? `CF Edge · $${HELIUS_EDGE_MONTHLY_USD}/mo fallback`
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
    fleetReqs: runtime.metrics.stacc.reqs,
    fleetOk: runtime.metrics.stacc.reqs - runtime.metrics.stacc.challenges402,
    fleetRps: 0,
    runwayDays: null,
  };

  // Separate upstream Cherry node counters honestly: external unpaid 402s vs internal fleet dogfood reqs
  // Never mix node-level all-time x402Settlements / settledUsd (which include 331n self-seeds) into pmf.external!
  let upstreamExtChallenges = 0;
  let upstreamStaccReqs = 0;
  for (const n of extraNodes) {
    upstreamExtChallenges += n.x402Challenges;
    const inferredInternal = Math.max(0, n.httpRequests - n.x402Challenges - n.x402Settlements);
    upstreamStaccReqs += Math.max(n.fleetReqs, inferredInternal);
  }

  const extChallenges402 = runtime.metrics.external.challenges402 + upstreamExtChallenges;
  const extReqs = Math.max(
    runtime.metrics.external.reqs + upstreamExtReqsReported,
    extChallenges402 + runtime.metrics.external.paidCalls
  );
  const extEwmaCredits = getLiveBucketEwmaCreditsPerHr(runtime.metrics.external, nowMs);

  const staccReqs = runtime.metrics.stacc.reqs + upstreamStaccReqs;
  const staccChallenges402 = runtime.metrics.stacc.challenges402;
  // Ground-truth on-chain floor from Eimgziy USDC ATA (GpbdS3gc...) + KV persistence so deploys/colo switches NEVER show 0
  const staccPaidCalls = Math.max(runtime.metrics.stacc.paidCalls, treasuryOnchain.confirmedTxCount);
  const staccPaidUsd = Math.max(runtime.metrics.stacc.settledUsd, treasuryOnchain.usdcUsdBalance);

  let staccDeltaRps = 0;
  if (prevSample) {
    const dtSecs = Math.max(0.5, (nowMs - prevSample.computedAtMs) / 1000);
    const dStacc = Math.max(0, staccReqs - prevSample.staccReqs);
    staccDeltaRps = prevSample.staccRps * 0.5 + (dStacc / dtSecs) * 0.5;
  }
  const staccOk = Math.max(0, runtime.metrics.stacc.reqs - runtime.metrics.stacc.challenges402) + upstreamReportedFleetOk;
  const staccRps = Number(Math.max(upstreamReportedFleetRps, staccDeltaRps).toFixed(2));
  for (const a of runtime.metrics.stacc.activeApps) {
    if (!upstreamFleetAppCounts.has(a)) upstreamFleetAppCounts.set(a, 1);
  }
  const staccApps = Array.from(upstreamFleetAppCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);
  if (staccApps.length === 0) {
    staccApps.push("kash-mac", "torosol.fun", "staccgoldmine.fun", "surebets.fun", "holosol.xyz");
  }

  // Compute live RPS and emit activity deltas into isolate tape
  let liveRps = staccRps;
  if (prevSample) {
    const dtSecs = Math.max(0.5, (nowMs - prevSample.computedAtMs) / 1000);
    const dReqs = Math.max(0, totalHttpRequests - prevSample.totalReqs);
    const d402 = Math.max(0, totalX402Challenges - prevSample.total402s);
    const dPaid = Math.max(0, totalX402Settlements - prevSample.totalPaid);
    const dCache = Math.max(0, totalCacheHits - prevSample.totalCacheHits);
    const dStacc = Math.max(0, staccReqs - prevSample.staccReqs);
    const dSlot = Math.max(0, maxSlot - prevSample.maxSlot);
    const instantRps = dReqs / dtSecs;
    liveRps = Number(Math.max(staccRps, prevSample.liveRps * 0.5 + instantRps * 0.5).toFixed(2));
    if (dPaid > 0) pushActivityEvent("ext", "paid", `+${dPaid} PAID 200`, `Settled $${settledRevenueUsd.toFixed(4)}`, nowMs);
    if (d402 > 0) pushActivityEvent("ext", "402", `+${d402} x402 402`, `$${pricing.liveUsdPerCredit.toFixed(6)}/cr`, nowMs);
    if (dStacc > 0) pushActivityEvent("stacc", "req", `+${dStacc} FLEET`, `${staccRps.toFixed(2)} RPS · dogfood`, nowMs);
    if (dCache > 0) pushActivityEvent("stacc", "cache", `+${dCache} CACHE HIT`, `1 cr`, nowMs);
    if (dSlot > 0) pushActivityEvent("stacc", "slot", `SLOT #${maxSlot.toLocaleString()}`, `+${dSlot} slots · ${edgeHealth.rttMs}ms`, nowMs);
  } else if (maxSlot > 0) {
    pushActivityEvent("stacc", "slot", `SLOT #${maxSlot.toLocaleString()}`, `helius-edge + lt1 LIVE`, nowMs);
  }
  const mergedEvents = [...upstreamFleetTape, ...recentEvents].slice(0, 16);

  // Keep fleet-stats.nodes strictly to live active provisioned nodes; cold unprovisioned standby targets live in standbyNodes (#1146)
  const nodes = [...extraNodes, edgeNode];
  totalHttpRequests = Math.max(totalHttpRequests, totalX402Challenges + totalX402Settlements);
  const activeNodesTotal = nodes.length;
  const activeNodesHealthy = (edgeHealth.healthy ? 1 : 0) + activeNodesHealthyExtra;
  const cacheHitRatePct =
    totalHttpRequests > 0 ? Number(((totalCacheHits / totalHttpRequests) * 100).toFixed(2)) : 0;
  const cherryRunwayDays =
    cherryBurnEurPerHr > 0 ? Number((cherryCreditEur / (cherryBurnEurPerHr * 24)).toFixed(1)) : null;
  const activeBreakEvenRps = Number(
    (liveBurnUsdPerHr / pricing.liveUsdPerCredit / (3600 * DEFAULT_PRICING_CONFIG.avgCreditsPerReq)).toFixed(2)
  );
  const breakEvenPaidPerHr = Math.max(
    1,
    Math.round(liveBurnUsdPerHr / (pricing.liveUsdPerCredit * DEFAULT_PRICING_CONFIG.avgCreditsPerReq))
  );
  // Single unified monotonic 15m rolling window for BOTH PMF External and Funnel Strip (#563 restart-safe!)
  const rollingWindowMinutes = 15;
  const rollingWindowHrs = rollingWindowMinutes / 60;
  const unifiedUpstreamInput: UpstreamExternalFunnel = {
    ...mergedUpstreamFunnel,
    challenged_402: Math.max(mergedUpstreamFunnel.challenged_402 ?? 0, upstreamExtChallenges),
    settled_200: mergedUpstreamFunnel.settled_200 ?? 0,
  };
  const rollingUpstream15m = ingestUpstreamFunnelDelta(runtime, unifiedUpstreamInput, nowMs);
  // Ground-truth cap from live 60m node counters: a 15m window can NEVER exceed 60m node totals,
  // and right after cold-start/restart (delta=0) derive honest 15m estimate from external_402s_60m / 4.
  const groundedChallenged15m =
    upstreamExt402s60m > 0
      ? rollingUpstream15m.challenged_402 > 0
        ? Math.min(rollingUpstream15m.challenged_402, upstreamExt402s60m)
        : Math.round(upstreamExt402s60m / 4)
      : rollingUpstream15m.challenged_402;
  const rollingFunnelUpstream: UpstreamExternalFunnel = {
    ...unifiedUpstreamInput,
    ...rollingUpstream15m,
    challenged_402: groundedChallenged15m,
  };
  const baseFunnel = buildFunnelSnapshot(runtime, rollingFunnelUpstream);
  const unifiedExtChallenges402 = baseFunnel.external.challenged_402;
  // Honest non-stacc external settlements strictly from funnel.external.settled_200 (0 when external.settled_200 === 0, #1146)
  const unifiedExtPaidCalls = baseFunnel.external.settled_200;
  const unifiedExtReqs = Math.max(extReqs, unifiedExtChallenges402 + unifiedExtPaidCalls);
  const unifiedExtConvPct =
    unifiedExtChallenges402 > 0
      ? Number(((unifiedExtPaidCalls / unifiedExtChallenges402) * 100).toFixed(2))
      : 0;

  const extReqsPerHr = Number((unifiedExtReqs / rollingWindowHrs).toFixed(1));
  const extChallenges402PerHr = Number((unifiedExtChallenges402 / rollingWindowHrs).toFixed(1));
  const extChallenges402Rps = Number((extChallenges402PerHr / 3600).toFixed(3));
  const extPaidCallsPerHr = Number((unifiedExtPaidCalls / rollingWindowHrs).toFixed(1));
  const extRevUsdPerHr =
    unifiedExtPaidCalls > 0
      ? Number(
          Math.max(
            extEwmaCredits * pricing.liveUsdPerCredit,
            extPaidCallsPerHr * DEFAULT_PRICING_CONFIG.avgCreditsPerReq * pricing.liveUsdPerCredit
          ).toFixed(6)
        )
      : 0;
  const extSettledUsd = unifiedExtPaidCalls > 0 ? runtime.metrics.external.settledUsd : 0;
  const extCoveragePct =
    liveBurnUsdPerHr > 0 && extRevUsdPerHr > 0
      ? Number(Math.min(100, (extRevUsdPerHr / liveBurnUsdPerHr) * 100).toFixed(2))
      : 0;
  const extProjected24hUsd = Number((extRevUsdPerHr * 24).toFixed(4));
  const extActiveCallersPerHr = runtime.metrics.external.uniqueCallerHashes.size + upstreamExtUniqueCallers;

  const staccReqsPerHr = Math.round(staccRps * 3600);
  const staccProjected24hReqs = Math.round(staccRps * 86400);

  const ftlCountInWindow = upstreamFleetAppCounts.get("ftl") ?? 0;
  const ftlRpcPerHr = Math.round(ftlCountInWindow / rollingWindowHrs);
  const egressOverageUsdPerMo = Number(((ftlRaw.mibPerHr * 730) / 1024 * FTL_EGRESS_USD_PER_GB).toFixed(2));
  const incumbentUsdPerMo = Math.round(FTL_FLY_PERF_8X_USD_MO + FTL_HELIUS_BIZ_STREAM_USD_MO + egressOverageUsdPerMo);
  const ftlProof: FtlProofSnapshot = {
    live: ftlRaw.live,
    url: "https://ftl.holosol.xyz",
    filterPrograms: ftlRaw.filterPrograms,
    eventsPerHr: ftlRaw.eventsPerHr,
    msgsPerHr: ftlRaw.msgsPerHr,
    mibPerHr: ftlRaw.mibPerHr,
    ftlRpcPerHr,
    uptimeSec: ftlRaw.uptimeSec,
    incumbentUsdPerMo,
    egressOverageUsdPerMo,
    holosolIncrementalUsdPerMo: 0,
    incumbentFormula: `Fly perf-8x 16GB ($${FTL_FLY_PERF_8X_USD_MO}/mo) + Helius Biz Stream ($${FTL_HELIUS_BIZ_STREAM_USD_MO}/mo) + ${ftlRaw.mibPerHr.toFixed(1)} MiB/hr * 730 / 1024 * $${FTL_EGRESS_USD_PER_GB}/GB ($${egressOverageUsdPerMo.toFixed(2)}/mo) = $${incumbentUsdPerMo}/mo`,
  };

  const mergedRawStatuses = mergedUpstreamFunnel.top_statuses ?? {};
  if (!baselineUpstreamStatusMap && Object.keys(mergedRawStatuses).length > 0) {
    baselineUpstreamStatusMap = { ...mergedRawStatuses };
  }
  const liveStatusDeltas: Record<string, number> = {};
  for (const [code, val] of Object.entries(mergedRawStatuses)) {
    const baseVal = baselineUpstreamStatusMap?.[code] ?? val;
    liveStatusDeltas[code] = Math.max(0, val - baseVal);
  }
  const funnel = {
    ...baseFunnel,
    external: {
      ...baseFunnel.external,
      challenged402PerHr: extChallenges402PerHr,
    },
    ratesPerHr: {
      windowMinutes: rollingWindowMinutes,
      discoveredPerHr: Number((baseFunnel.external.discovered / rollingWindowHrs).toFixed(1)),
      challenged402PerHr: extChallenges402PerHr,
      attemptedPaymentPerHr: Number((baseFunnel.external.attempted_payment / rollingWindowHrs).toFixed(1)),
      verifyFailedPerHr: Number((baseFunnel.external.verify_failed / rollingWindowHrs).toFixed(1)),
      settleFailedPerHr: Number((baseFunnel.external.settle_failed / rollingWindowHrs).toFixed(1)),
      settled200PerHr: extPaidCallsPerHr,
    },
    upstreamStatusAudit: {
      source: "lt1.holosol.xyz/metrics + chi1.holosol.xyz/metrics (cumulative Caddy access-log rollup)",
      byNode: upstreamStatusesByNode,
      liveDeltas: liveStatusDeltas,
      status0Note: "Caddy status 0 represents client-aborted or incomplete TLS/HTTP2 streams (predominantly historical surebets-x402/1.0 fleet bursts), separated into clientAbortedStatus0.",
      status502Note: "Cumulative upstream 502 count from lt1/chi1 Caddy logs; check liveDeltas['502'] for live active 502 rate.",
    },
  };

  const payload: FleetStatsPayload = {
    updatedAt: new Date(nowMs).toISOString(),
    activeBackend: activeNodesHealthyExtra > 1 ? "cherry-lt1+chi1+helius-edge" : activeNodesHealthyExtra > 0 ? "cherry-lt1+helius-edge" : "helius-edge",
    nodesTotal: nodes.length,
    nodesActive: activeNodesTotal,
    nodesHealthy: activeNodesHealthy,
    nodesStandby: standbyNodes.length,
    leavesHealthy,
    pmf: {
      liveRevUsdPerHr: Number(extRevUsdPerHr.toFixed(6)),
      liveBurnUsdPerHr: Number(liveBurnUsdPerHr.toFixed(6)),
      cherryBurnEurPerHr: Number(cherryBurnEurPerHr.toFixed(4)),
      cherryCreditEur: Number(cherryCreditEur.toFixed(2)),
      cherryCreditSource: cherryCreditState.source,
      cherryCreditUpdatedAt: cherryCreditState.updatedAt,
      cherryRunwayDays,
      pmfCoveragePct: extCoveragePct,
      conv402ToPaidPct: unifiedExtConvPct,
      activeBreakEvenRps,
      liveRps,
      maxSlot,
      external: {
        reqs: unifiedExtReqs,
        reqsPerHr: extReqsPerHr,
        challenges402: unifiedExtChallenges402,
        challenges402PerHr: extChallenges402PerHr,
        challenges402Rps: extChallenges402Rps,
        paidCalls: unifiedExtPaidCalls,
        paidCallsPerHr: extPaidCallsPerHr,
        convPct: unifiedExtConvPct,
        uniqueCallers: extActiveCallersPerHr,
        activeCallersPerHr: extActiveCallersPerHr,
        revUsdPerHr: Number(extRevUsdPerHr.toFixed(6)),
        projected24hUsd: extProjected24hUsd,
        settledUsd: Number(extSettledUsd.toFixed(6)),
        coveragePct: extCoveragePct,
      },
      stacc: {
        reqs: staccReqs,
        reqsPerHr: staccReqsPerHr,
        projected24hReqs: staccProjected24hReqs,
        sustainedRps: staccRps,
        ok: staccOk,
        challenges402: staccChallenges402,
        rps: staccRps,
        paidUsd: Number(staccPaidUsd.toFixed(6)),
        settledCalls: staccPaidCalls,
        activeApps: staccApps,
        breakEvenPaidPerHr,
        breakEvenRps: activeBreakEvenRps,
      },
    },
    funnel,
    treasuryOnchain,
    ftlProof,
    pricing,
    streamingMetering: buildStreamingMetering(pricing.liveUsdPerCredit),
    facilitators: getFacilitatorStatusSummary(runtime.facilitators, nowMs),
    methodFees,
    uncappedGetMultipleAccounts: UNCAPPED_GMA_DISCOVERY,
    uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
    liveUsdPerCredit: pricing.liveUsdPerCredit,
    effectiveCostPer1k: pricing.effectiveCostPer1k,
    liveBurnUsdPerHr: pricing.liveBurnUsdPerHr,
    liveRevUsdPerHr: pricing.liveRevUsdPerHr,
    ewmaCreditsPerHr: pricing.ewmaCreditsPerHr,
    tiers: pricing.tiers,
    recentEvents: mergedEvents,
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
    standbyNodes,
  };

  runtime.liveFeedback.slot = maxSlot > 0 ? maxSlot : runtime.liveFeedback.slot;
  runtime.liveFeedback.live402PerHr = Number((payload.pmf.external.challenges402PerHr ?? 0).toFixed(1));
  runtime.liveFeedback.updatedAt = payload.updatedAt;

  lastFleetSample = {
    computedAtMs: nowMs,
    configKey,
    totalReqs: totalHttpRequests,
    total402s: totalX402Challenges,
    totalPaid: totalX402Settlements,
    totalCacheHits,
    staccReqs,
    staccRps,
    maxSlot,
    liveRps,
    payload,
  };

  if (env.HOLOSOL_TELEMETRY_KV) {
    const serialized = JSON.stringify({ computedAtMs: nowMs, configKey, payload });
    await env.HOLOSOL_TELEMETRY_KV.put(FLEET_KV_SNAP_KEY, serialized, { expirationTtl: 1800 }).catch(() => {});
    if (edgeCache) {
      await edgeCache
        .put(
          EDGE_FLEET_CACHE_URL,
          new Response(serialized, {
            headers: { "content-type": "application/json", "cache-control": "public, max-age=15" },
          })
        )
        .catch(() => {});
    }
  }

  return payload;
}

function wellKnownX402(env: Env, pricing: DynamicPricingSnapshot, methodFees: LiveMethodFeeRow[]) {
  const edgeOrigin = "https://holosol.xyz";
  const bareMetalOrigin = (env.BARE_METAL_RPC_ORIGIN ?? "https://rpc.holosol.xyz").replace(/\/$/, "");
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const standardFeeUsd = 2 * pricing.liveUsdPerCredit;
  const standardUsdcMicro = Math.max(1, Math.ceil(standardFeeUsd * 1_000_000));
  const standardSolLamports = Math.max(1, Math.ceil(2 * pricing.lamportsPerCredit));
  const standardNfWei = BigInt(Math.max(1, Math.ceil(standardFeeUsd * NOFLOWERS_WEI_PER_USD))).toString();
  const acceptedRails = buildMultiChainAccepts({
    pool: runtime.facilitators,
    treasurySol: env.TREASURY_SOL,
    treasuryEvm: payToEvm,
    noflowersCa: env.NOFLOWERS_CA,
    elysiumRpc: env.ELYSIUM_RPC,
    escrowProgram: ESCROW_PROGRAM_ID,
    usdcMicroAmount: standardUsdcMicro,
    solLamportsAmount: standardSolLamports,
    noflowersWeiAmount: standardNfWei,
    credits: 2,
    usdPerCredit: pricing.liveUsdPerCredit,
    methodUsageMult: 1,
    callerTierMult: 1,
    feePerCallUsd: standardFeeUsd,
  });
  const evmEndpoints = {
    ethereum: `${edgeOrigin}/evm/ethereum`,
    base: `${edgeOrigin}/evm/base`,
    arbitrum: `${edgeOrigin}/evm/arbitrum`,
    optimism: `${edgeOrigin}/evm/optimism`,
    polygon: `${edgeOrigin}/evm/polygon`,
    avalanche: `${edgeOrigin}/evm/avalanche`,
    bnb: `${edgeOrigin}/evm/bnb`,
    monad: `${edgeOrigin}/evm/monad`,
    sei: `${edgeOrigin}/evm/sei`,
    xlayer: `${edgeOrigin}/evm/xlayer`,
    hyperevm: `${edgeOrigin}/evm/hyperevm`,
    elysium: `${edgeOrigin}/evm/elysium`,
    robinhood: `${edgeOrigin}/evm/robinhood`,
  };
  return {
    version: 1,
    x402Version: 2,
    brand: "Holosol",
    site: edgeOrigin,
    resources: [`${edgeOrigin}/rpc`, ...Object.values(evmEndpoints)],
    accepts: acceptedRails,
    chains: ALL_14_CHAINS,
    name: "Holosol x402 Genesis",
    symbol: "HX402",
    description:
      "Holosol x402 v2 on-chain payment specification genesis mint for sovereign 14-chain SuperRPC.",
    image: `${edgeOrigin}/hx402-logo.png`,
    external_url: edgeOrigin,
    activeBackend: "cherry-lt1+helius-edge",
    rpcEndpoint: `${bareMetalOrigin}/`,
    edgeRpcEndpoint: `${edgeOrigin}/rpc`,
    rpcPostRoot: `${edgeOrigin}/`,
    evmEndpoints,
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
    compactSnapshots: {
      latestManifest: `${edgeOrigin}/snapshots/latest.json`,
      genesisUrl: `${edgeOrigin}/genesis.tar.bz2`,
      fullSnapshotUrl: `${edgeOrigin}/snapshot.tar.bz2`,
      incrementalSnapshotUrl: `${edgeOrigin}/incremental-snapshot.tar.bz2`,
      sessionSnapshotTemplate: `${edgeOrigin}/s/{token}/snapshot.tar.bz2`,
      downloadBase: `${edgeOrigin}/snapshots/`,
      network: "10 Gbps",
      billing: "pay-per-snapshot over x402 v2 or /s/<token> 24h Range resume pass (latest.json + genesis.tar.bz2 free)",
      node: "holosol-chi-1 (sovereign bare metal, live 2-file full+inc)",
    },
    pricingEndpoint: `${edgeOrigin}/x402/pricing`,
    fleetStatsEndpoint: `${edgeOrigin}/api/fleet-stats`,
    streamInfoEndpoint: `${edgeOrigin}/api/stream-info`,
    arenaEndpoint: `${edgeOrigin}/api/x402/arena`,
    arenaAllocateEndpoint: `${edgeOrigin}/api/x402/arena/allocate`,
    bridgeQuoteEndpoint: `${edgeOrigin}/api/x402/bridge/quote`,
    waresEndpoint: `${edgeOrigin}/api/x402/wares.json`,
    pulseUrl: `${edgeOrigin}/pulse`,
    pulseSseEndpoint: `${edgeOrigin}/pulse/sse`,
    pulseOrigin: PULSE_UPSTREAM_ORIGIN,
    t22VerifyEndpoint: `${edgeOrigin}/api/x402/t22/{mint}`,
    x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
    x402GenesisMint: X402_GENESIS_MINT,
    canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
    evmAtomicSettleBase: EVM_ATOMIC_SETTLE_BASE,
    onchainRegistry: ONCHAIN_SBFV3_REGISTRY,
    evmWave2Registry: ONCHAIN_EVM_WAVE2_REGISTRY,
    discovery: {
      agentCard: `${edgeOrigin}/.well-known/agent-card.json`,
      agentJson: `${edgeOrigin}/.well-known/agent.json`,
      aiPlugin: `${edgeOrigin}/.well-known/ai-plugin.json`,
      mcpManifest: `${edgeOrigin}/.well-known/mcp.json`,
      mcpEndpoint: `${edgeOrigin}/mcp`,
      claimEndpoint: `${edgeOrigin}/x402/claim`,
      hostedProxy: `${edgeOrigin}/proxy.mjs`,
      hostedFetch: `${edgeOrigin}/fetch.mjs`,
      llmsTxt: `${edgeOrigin}/llms.txt`,
      llmsFullTxt: `${edgeOrigin}/llms-full.txt`,
      openapi: `${edgeOrigin}/openapi.json`,
      swagger: `${edgeOrigin}/swagger.json`,
      sitemap: `${edgeOrigin}/sitemap.xml`,
    },
    zeroSdkPlainUrl: buildZeroSdkDiscoveryInfo(env, edgeOrigin),
    freeProbes: ["getHealth", "getVersion", "eth_chainId"],
    pricing,
    streamingMetering: buildStreamingMetering(pricing.liveUsdPerCredit),
    facilitators: getFacilitatorStatusSummary(runtime.facilitators),
    extensions: {
      bazaar: buildBazaarExtension(runtime.facilitators, `${edgeOrigin}/rpc`, "getSlot", false),
    },
    methodWeights: METHOD_CREDIT_WEIGHTS,
    methodFees,
    uncappedGetMultipleAccounts: UNCAPPED_GMA_DISCOVERY,
    uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
    agentGuide: buildAgentGuide(env, pricing, runtime, edgeOrigin),
    source: {
      validatorFork: env.REPO_AGAVE,
      iaasStack: env.REPO_IAAS,
    },
    acceptedRails,
  };
}

function renderOgSvg(env: Env, pricing: DynamicPricingSnapshot): string {
  const heliusTier = pricing.tiers[0];
  const fb = runtime.liveFeedback;
  const slotTxt = fb.slot > 0 ? `SLOT #${fb.slot.toLocaleString()}` : "SOLANA + 13 EVMs LIVE";
  const navTxt = fb.toroSolNavSol ? `toroSOL ${fb.toroSolNavSol.toFixed(4)} SOL` : "toroSOL LIVE";
  const syncTxt = `3-WAY SYNC ${fb.originsLive}/${fb.originsCount} · ${Math.round(fb.live402PerHr).toLocaleString()} 402/HR`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#06080c"/>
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
  <text x="72" y="122" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22" font-weight="700">HOLOSOL x402 v2 · ${slotTxt} · ${syncTxt}</text>
  <text x="72" y="238" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="78" font-weight="800">$${pricing.effectiveCostPer1k.toFixed(2)} / 1k</text>
  <text x="72" y="302" fill="#ffd166" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="28" font-weight="700">${navTxt} · 14 CHAINS · ${heliusTier.breakEvenRps.toFixed(2)} RPS BREAK-EVEN</text>
  <text x="72" y="388" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22">10k getMultipleAccounts · 500k eth_getLogs · 1-Tap Wallet Unlock</text>
  <text x="72" y="488" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="24" font-weight="700">https://holosol.xyz  |  https://holosol.xyz/pulse  |  USDC · SOL</text>
  <text x="72" y="544" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="18">HX402 CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D · NOFLOWERS ${env.NOFLOWERS_CA}</text>
</svg>`;
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
}

function buildChainSnippets(): Record<string, { c1: string; c2: string; c3: string }> {
  const out: Record<string, { c1: string; c2: string; c3: string }> = {
    solana: {
      c1: `curl -s https://holosol.xyz/rpc -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getSlot"}'`,
      c2: `curl -fsSL https://holosol.xyz/proxy.mjs | node\n// or ESM: import { createHolosolFetch } from 'https://holosol.xyz/fetch.mjs'`,
      c3: `WSS: wss://rpc.holosol.xyz/ws · gRPC: https://grpc.holosol.xyz · MCP: https://holosol.xyz/mcp\nRail: Solana USDC/SOL (PayAI/Kobaru/Ultravioleta/Dexter) · Claim: https://holosol.xyz/x402/claim`,
    },
  };
  const evmMeta: Array<[string, string, string, string, string]> = [
    ["base", "Base", "eip155:8453", "0x2105", "USDC (PayAI/Kobaru/Dexter/Ultravioleta)"],
    ["ethereum", "Ethereum", "eip155:1", "0x1", "USDC (Ultravioleta) + Zero-SDK ETH/USDC/USDT"],
    ["arbitrum", "Arbitrum", "eip155:42161", "0xa4b1", "USDC (Dexter/Ultravioleta)"],
    ["optimism", "Optimism", "eip155:10", "0xa", "USDC (Dexter/Ultravioleta)"],
    ["polygon", "Polygon", "eip155:137", "0x89", "USDC (PayAI/Dexter/Ultravioleta)"],
    ["avalanche", "Avalanche", "eip155:43114", "0xa86a", "USDC (PayAI/Ultravioleta)"],
    ["bnb", "BNB Chain", "eip155:56", "0x38", "USDC 18-dec Permit2 (PayAI)"],
    ["monad", "Monad", "eip155:143", "0x8f", "USDC (Ultravioleta/Dexter)"],
    ["sei", "Sei", "eip155:1329", "0x531", "USDC (PayAI)"],
    ["xlayer", "X Layer", "eip155:196", "0xc4", "USDC (PayAI)"],
    ["hyperevm", "HyperEVM", "eip155:999", "0x3e7", "Multi-chain USDC/SOL/NOFLOWERS"],
    ["elysium", "Elysium", "eip155:99901", "0x1863d", "NOFLOWERS ERC-20 (holosol-native)"],
    ["robinhood", "Robinhood Chain", "eip155:4663", "0x1237", "Multi-chain USDC/SOL/NOFLOWERS (ftl/delta-LP/aggregator.ag)"],
  ];
  for (const [slug, name, caip, hexId, rail] of evmMeta) {
    const url = `https://holosol.xyz/evm/${slug}`;
    out[slug] = {
      c1: `curl -s ${url} -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber"}'`,
      c2: `curl -fsSL https://holosol.xyz/proxy.mjs | node\n// point viem/ethers at http://127.0.0.1:8545/${slug} or import { createHolosolFetch } from 'https://holosol.xyz/fetch.mjs'`,
      c3: `Chain: ${name} (${caip} · eth_chainId ${hexId} FREE)\nAccepts #1 (affinity): ${rail} · Auto-chunked eth_getLogs 500k blks (50x vs 10k)`,
    };
  }
  return out;
}

function renderHtml(env: Env, stats: FleetStatsPayload, opts?: { focusKeys?: boolean }): string {
  const focusKeys = Boolean(opts?.focusKeys);
  const p = stats.pricing;
  const u = stats.usage;
  const pmf = stats.pmf;
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const prepaidPacks = buildPrepaidUsdcPacks(p.liveUsdPerCredit);
  const defaultPack = prepaidPacks.find((pk) => pk.recommended) ?? prepaidPacks[2] ?? prepaidPacks[0];
  const safePacksJson = JSON.stringify(prepaidPacks)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const pageTitle = focusKeys
    ? "Holosol Pricing: Prepaid USDC API Keys & x402 SuperRPC"
    : "Holosol: 14-Chain Prepaid USDC API Keys & x402 v2 SuperRPC";
  const canonicalUrl = focusKeys ? "https://holosol.xyz/pricing" : "https://holosol.xyz/";
  const ogTitle = focusKeys ? "Holosol Prepaid USDC API Keys ($1/$9/$29/$99)" : "Holosol: 14-Chain x402 v2 SuperRPC";
  const ogDesc =
    "Prepaid USDC API keys (365d TTL, 0 sign-up) or pay-per-call x402 v2 across Solana + 13 EVM chains. 100x+ limits (10k gMA, 500k eth_getLogs). Live proof: ftl.holosol.xyz.";
  const safeChainsJson = JSON.stringify(buildChainSnippets())
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const liveFacs = stats.facilitators.filter((f) => f.healthy).length;
  const facNames = stats.facilitators.map((f) => f.name).join(" · ");

  const methodsHtml = stats.methodFees
    .map(
      (m) => `<tr>
        <td><b>${escHtml(m.label)}</b></td>
        <td class="num">${m.callsPerMin.toFixed(1)}/m</td>
        <td class="num hi">$${m.feePerCallUsd.toFixed(5)}</td>
        <td class="num"><span class="pill ${m.methodUsageMult > 1.05 ? "warn" : ""}">${m.methodUsageMult.toFixed(2)}x</span></td>
        <td class="num mut">${m.credits} cr</td>
      </tr>`
    )
    .join("");

  const nodesHtml = [...stats.nodes, ...(stats.standbyNodes ?? [])]
    .map((n) => {
      const cls = n.status === "LIVE" ? "" : n.status === "DEGRADED" ? "bad" : "warn";
      if (n.mode === "standby") {
        return `<div class="node-card">
        <div class="node-top">
          <b>${escHtml(n.name)} <span class="mut">${escHtml(n.region)}</span></b>
          <span class="pill warn">STANDBY</span>
        </div>
        <div class="node-metrics">
          <span>State <b class="warn-t">READY · COLD</b></span>
          <span>Trigger <b>100% BE</b></span>
          <span>Burn <b>$0.000/hr</b></span>
        </div>
      </div>`;
      }
      const runway = n.runwayDays !== null ? ` · ${n.runwayDays}d runway` : "";
      const fleetTag = n.fleetReqs > 0 ? `<span>Fleet <b class="hi">${n.fleetRps.toFixed(1)} RPS</b></span>` : "";
      const evmTag =
        n.evmChainsSynced && n.evmChainsSynced > 0
          ? `<span>EVM <b class="hi">${n.evmChainsSynced} E8 · ${Math.round(n.evmLocalHitRatePct ?? 100)}%</b></span>`
          : "";
      const diskTag =
        n.diskFreeGib !== null && n.diskFreeGib !== undefined && n.diskFreeGib > 0
          ? `<span>Disk <b class="${n.diskEmergency ? "warn-t" : "hi"}">${Math.round(n.diskFreeGib)}G free</b></span>`
          : "";
      return `<div class="node-card">
        <div class="node-top">
          <b>${escHtml(n.name)} <span class="mut">${escHtml(n.region)}</span></b>
          <span class="pill ${cls}">${escHtml(n.status)}</span>
        </div>
        <div class="node-metrics">
          <span>Tip <b class="hi">${n.slot > 0 ? "#" + n.slot.toLocaleString() : "syncing"}</b></span>
          <span>RTT <b>${n.rttMs > 0 ? n.rttMs + "ms" : "syncing"}</b></span>
          <span>Reqs <b>${n.httpRequests.toLocaleString()}</b></span>
          <span>402s <b>${n.x402Challenges.toLocaleString()}</b></span>
          ${evmTag}${fleetTag}${diskTag}
          <span>Rev <b class="hi">$${n.settledUsd.toFixed(4)}</b></span>
          <span>Burn <b class="warn-t">$${n.hourlyBurnUsd.toFixed(3)}/hr</b>${runway}</span>
        </div>
      </div>`;
    })
    .join("");

  const fmtCompactRate = (n: number): string => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return Number.isInteger(n) ? String(n) : n.toFixed(0);
  };
  const fn = stats.funnel;
  const fnR = fn.ratesPerHr;
  const initialDropoffsHtml =
    fn.dropoffs.length > 0
      ? fn.dropoffs
          .slice(0, 5)
          .map(
            (d) =>
              `<span class="pill ${d.stage === "verify_failed" || d.stage === "settle_failed" ? "bad" : "warn"}" title="${escHtml(d.sampleMethod + " · " + d.sampleUa)}">${escHtml(d.reason)} (${d.count})</span>`
          )
          .join("")
      : '<span class="pill">0 DROP-OFFS</span>';

  const ftl = stats.ftlProof;
  const ftlStreamPill =
    ftl.mibPerHr > 0
      ? `${ftl.mibPerHr.toFixed(1)} MiB/hr`
      : ftl.msgsPerHr > 0
        ? `${fmtCompactRate(ftl.msgsPerHr)} msgs/hr`
        : "live WSS";
  const totalEvmSynced = stats.nodes.reduce((acc, n) => acc + (n.evmChainsSynced ?? 0), 0);
  const heroSovLabel = totalEvmSynced >= 13 ? "14/14 SOVEREIGN · 100% LOCAL E8" : "14/14 SOVEREIGN · SHARDED E8";
  const heroRpsVal = Math.max(pmf.liveRps, pmf.stacc.sustainedRps + pmf.external.challenges402Rps);
  const cachedSnap = arenaCache.snapshot;
  const ssrArenaLive = cachedSnap ? `${cachedSnap.productsLive}/${cachedSnap.productsChecked}` : "10/10";
  const ssrArenaGames = cachedSnap ? cachedSnap.totalVerifiableGames : 48;
  const ssrArenaPlayable = cachedSnap ? cachedSnap.playableGamesCount : 36;
  const ssrCapitalPlayable = cachedSnap?.capitalPlayableGames ?? [];
  const ssrTopGame = cachedSnap?.topPlayableGame ?? ssrCapitalPlayable[0];
  const ssrTopGameId = ssrTopGame?.gameId ?? "lping:fee-gobbler";
  const ssrTopGameChain = (ssrTopGame?.chains?.[0] ?? "solana").toUpperCase();
  const ssrTopGameEv = ssrTopGame
    ? ssrTopGame.netAprPct !== null
      ? `${ssrTopGame.netAprPct.toFixed(1)}% APR`
      : ssrTopGame.expectedValueBps !== null
        ? `+${ssrTopGame.expectedValueBps} bps`
        : "LIVE"
    : "+3810 bps";
  const ssrTopGameCurl =
    ssrTopGame?.verifyCurl ??
    "curl -s https://lping.fun/api/x402/games";
  const ssrArenaRowsHtml = ssrCapitalPlayable.length
    ? ssrCapitalPlayable
        .slice(0, 8)
        .map((g) => {
          const evTxt =
            g.netAprPct !== null
              ? `${g.netAprPct.toFixed(1)}% APR`
              : g.expectedValueBps !== null
                ? `${g.expectedValueBps >= 0 ? "+" : ""}${g.expectedValueBps} bps`
                : "LIVE";
          const ch = (g.chains?.[0] ?? "solana").toUpperCase();
          return `<tr><td><span class="dot-sm"></span><b>${escHtml(g.gameId)}</b></td><td class="col-chain"><span class="pill mut-p">${escHtml(ch)}</span></td><td class="num hi">${escHtml(evTxt)}</td><td class="num"><button class="copy-mini" type="button" data-copy="${escHtml(g.verifyCurl)}">Play</button></td></tr>`;
        })
        .join("")
    : `<tr><td><span class="dot-sm"></span><b>${escHtml(ssrTopGameId)}</b></td><td class="col-chain"><span class="pill mut-p">${escHtml(ssrTopGameChain)}</span></td><td class="num hi">${escHtml(ssrTopGameEv)}</td><td class="num"><button class="copy-mini" type="button" data-copy="${escHtml(ssrTopGameCurl)}">Play</button></td></tr>`;

  const initialEventsHtml = stats.recentEvents
    .map(
      (e) =>
        `<div class="tape-row"><span class="mut">${escHtml(e.ts)}</span> <span class="pill ${e.bucket === "ext" ? "" : "warn"}">${e.bucket === "ext" ? "EXT" : "STACC"}</span> <span class="pill ${e.kind === "402" ? "warn" : ""}">${escHtml(e.label)}</span> <span>${escHtml(e.detail)}</span></div>`
    )
    .join("");

  const ideLinks = buildIdeInstallLinks("holosol-superrpc", "https://holosol.xyz/mcp");
  const webApiJsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "WebAPI",
    name: "Holosol 14-Chain x402 SuperRPC",
    url: "https://holosol.xyz",
    documentation: "https://holosol.xyz/llms.txt",
    termsOfService: "https://holosol.xyz/pricing",
    provider: { "@type": "Organization", name: "Holosol", url: "https://holosol.xyz" },
    offers: STRIPE_PREPAID_PACKS.map((pk) => ({
      "@type": "Offer",
      name: pk.name,
      price: String(pk.usd),
      priceCurrency: "USD",
      url: "https://holosol.xyz/pricing",
    })),
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${pageTitle}</title>
<meta name="description" content="${ogDesc}" />
<link rel="canonical" href="${canonicalUrl}" />
<link rel="icon" type="image/svg+xml" href="/og.svg" />
<script type="application/ld+json">${webApiJsonLd}</script>
<meta property="og:type" content="website" />
<meta property="og:url" content="https://holosol.xyz/" />
<meta property="og:site_name" content="Holosol" />
<meta property="og:title" content="${ogTitle}" />
<meta property="og:description" content="${ogDesc}" />
<meta property="og:image" content="https://holosol.xyz/og.png?v=2" />
<meta property="og:image:type" content="image/png" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="Holosol: 14-Chain x402 v2 SuperRPC" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${ogTitle}" />
<meta name="twitter:description" content="${ogDesc}" />
<meta name="twitter:image" content="https://holosol.xyz/og.png?v=2" />
<style>
  :root { --bg:#05070b; --card:#0d1119; --line:#1d2536; --fg:#edf2fc; --mut:#7f8da6; --acc:#52ffa8; --cyan:#22d3ee; --warn:#ffd166; --bad:#ff6b6b; }
  * { box-sizing:border-box; }
  html, body { margin:0; background:var(--bg); color:var(--fg); font:13px/1.38 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; overflow-x:hidden; max-width:100vw; }
  .wrap { max-width:1180px; margin:0 auto; padding:14px 12px 36px; overflow-x:hidden; }
  .hero-strip { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-top:10px; background:linear-gradient(90deg,#081c15 0%,#0b1420 55%,#0d1119 100%); border:1px solid #265f4b; border-radius:11px; padding:10px 12px; }
  .hero-metrics { display:flex; flex-wrap:wrap; align-items:center; gap:7px; min-width:0; }
  .hero-rps { font-size:20px; font-weight:900; color:var(--acc); letter-spacing:-0.02em; white-space:nowrap; }
  .hero-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  .pill-btn { cursor:pointer; font-family:inherit; transition:border-color .1s, background .1s; }
  .pill-btn:hover { border-color:var(--acc); background:#0d291e; }
  .pill-cyan { color:var(--cyan); border-color:#1e4b5a; background:#091520; }
  .pill-cyan:hover { border-color:var(--cyan); background:#0d2030; }
  .hero-out { display:none; margin-top:8px; background:#06090f; border:1px solid #1e4b5a; border-radius:8px; padding:8px 10px; font-size:11px; color:#d8e6ff; white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; }
  .hero-out.open { display:block; }
  .sync-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px; margin-top:8px; background:#07111a; border:1px solid #1c3d52; border-radius:9px; padding:7px 10px; font-size:11px; max-width:100%; overflow:hidden; }
  .sync-l, .sync-r { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; max-width:100%; }
  .sync-bar .pill { max-width:100%; overflow:hidden; text-overflow:ellipsis; }
  .social-bar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:6px; background:#090d16; border:1px solid #1b2438; border-radius:9px; padding:6px 10px; font-size:10.5px; max-width:100%; overflow:hidden; }
  .play-chip { display:inline-flex; align-items:center; gap:5px; padding:2px 8px; border-radius:999px; background:#0e1726; border:1px solid #22324d; color:#d8e6ff; text-decoration:none; white-space:nowrap; max-width:calc(100vw - 44px); overflow:hidden; text-overflow:ellipsis; min-width:0; }
  .play-chip.hot { border-color:#f97316; background:#231308; color:#fdba74; font-weight:800; }
  .btn-wallet { background:linear-gradient(90deg,#52ffa8,#22d3ee); color:#04120b; border:0; border-radius:7px; padding:9px 14px; font:900 12.5px inherit; cursor:pointer; white-space:nowrap; }
  .btn-wallet:active { transform:scale(0.98); }
  .arena-spot { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; background:linear-gradient(90deg,#092017,#0d1422); border:1px solid #2b6e56; border-radius:9px; padding:10px 12px; margin-bottom:10px; }
  .arena-spot-l { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
  .arena-spot-ev { font-size:20px; font-weight:900; color:var(--acc); white-space:nowrap; }
  .arena-spot-r { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  .arena-disc { font-size:10px; color:var(--mut); width:100%; margin-top:2px; }
  .dot-sm { display:inline-block; width:6px; height:6px; border-radius:50%; background:var(--acc); box-shadow:0 0 6px var(--acc); margin-right:6px; vertical-align:middle; }
  .pill.mut-p { color:#b9c7df; border-color:#263248; background:#0b1019; }
  @media (max-width:480px) {
    .wrap { padding:10px 8px 28px; }
    .top-bar { padding:10px; gap:8px; }
    .btn-primary { padding:8px 11px; font-size:11.5px; }
    .btn-probe { padding:7px 9px; font-size:11px; }
    .lens-btn { padding:5px 8px; font-size:10.5px; }
    .hero-rps { font-size:17px; }
    .arena-spot-ev { font-size:17px; }
    .mk .v { font-size:14px; }
    th, td { padding:5px 3px; font-size:10.5px; }
    .arena-tbl { table-layout:fixed; width:100%; }
    .arena-tbl .col-chain { display:none; }
    .arena-tbl td:first-child { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  }
  .top-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; background:var(--card); border:1px solid #224a3c; border-radius:12px; padding:12px 14px; }
  .brand-left { display:flex; flex-wrap:wrap; align-items:center; gap:9px; }
  .live-tag { display:inline-flex; align-items:center; gap:6px; padding:3px 9px; border-radius:999px; background:#091a14; border:1px solid #265f4b; color:var(--acc); font-weight:800; font-size:11px; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--acc); box-shadow:0 0 8px var(--acc); display:inline-block; animation:pulse 2s infinite; }
  .dot.bad { background:var(--bad); box-shadow:0 0 8px var(--bad); animation:none; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.45} }
  .cta-group { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .btn-primary { background:var(--acc); color:#04120b; border:0; border-radius:7px; padding:9px 15px; font:900 12.5px inherit; cursor:pointer; }
  .btn-primary:active { transform:scale(0.98); }
  .btn-probe { background:#0a1520; color:var(--cyan); border:1px solid #1e4b5a; border-radius:7px; padding:8px 12px; font:700 12px inherit; cursor:pointer; }
  .btn-probe:hover { border-color:var(--cyan); }
  .pmf-split { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:10px; }
  @media (max-width:980px) { .pmf-split { grid-template-columns:1fr; } }
  .keys-split { display:grid; grid-template-columns:1.28fr 0.92fr; gap:10px; margin-top:10px; }
  @media (max-width:920px) { .keys-split { grid-template-columns:1fr; } }
  .keys-card { background:linear-gradient(135deg,#081c16 0%,#0c1320 65%,#0d1119 100%); border:1px solid #2b7a5e; border-radius:12px; padding:12px 14px; min-width:0; display:flex; flex-direction:column; gap:9px; }
  .keys-card.focused { border-color:var(--acc); box-shadow:0 0 22px rgba(82,255,168,0.18); }
  .x402-card { background:linear-gradient(135deg,#081520 0%,#0d1119 75%); border:1px solid #1e4b5a; border-radius:12px; padding:12px 14px; min-width:0; display:flex; flex-direction:column; gap:9px; justify-content:space-between; }
  .key-price-row { display:flex; flex-wrap:wrap; align-items:baseline; gap:8px; }
  .key-price { font-size:24px; font-weight:900; color:var(--acc); letter-spacing:-0.02em; white-space:nowrap; }
  .key-cr { font-size:14px; font-weight:800; color:#eef4ff; white-space:nowrap; }
  .pack-pills { display:flex; flex-wrap:wrap; gap:6px; }
  .pack-pill { background:#08101a; border:1px solid #22344d; color:#c5d4ec; border-radius:7px; padding:6px 10px; font:800 11.5px inherit; cursor:pointer; transition:border-color .1s, background .1s, color .1s; white-space:nowrap; }
  .pack-pill:hover { border-color:var(--acc); color:#eef4ff; }
  .pack-pill.active { background:#0b281d; border-color:var(--acc); color:var(--acc); box-shadow:0 0 10px rgba(82,255,168,0.2); }
  .key-rails { font-size:11px; color:#b9c7df; line-height:1.4; }
  .key-rails code { color:#e2eeff; background:#070c14; border:1px solid #1b283d; border-radius:4px; padding:1px 4px; font-size:10.5px; }
  .key-cta-row { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
  .key-cta { padding:11px 18px; font-size:13px; border-radius:8px; box-shadow:0 6px 20px rgba(82,255,168,0.22); }
  .key-disc { flex:1 1 220px; font-size:10.5px; color:var(--mut); line-height:1.38; min-width:0; }
  .key-disc b { color:#d8e6ff; }
  .key-disc code { color:#b8ffdf; font-size:10px; }
  .key-minted { display:none; background:#050a10; border:1px solid #266b51; border-radius:9px; padding:10px; font-size:11.5px; color:#d8e6ff; }
  .key-minted.open { display:block; }
  .key-minted.err { border-color:#7f2323; background:#19090b; color:#fecaca; }
  .key-url-box { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px; background:#09131d; border:1px solid #1e4b5a; border-radius:7px; padding:7px 9px; margin-top:7px; font-weight:800; color:var(--acc); word-break:break-all; }
  .key-snip-row { display:flex; flex-wrap:wrap; gap:6px; margin-top:7px; }
  .key-snip-pre { margin:7px 0 0; background:#04070c; border:1px solid #162235; border-radius:6px; padding:7px 8px; font-size:10.5px; color:#c8defa; white-space:pre-wrap; word-break:break-all; }
  .score-box { background:var(--card); border:1px solid #224a3c; border-radius:10px; padding:10px 11px; min-width:0; }
  .score-box.dogfood { border-color:#4d3f1a; }
  .score-head { display:flex; justify-content:space-between; align-items:center; gap:6px; font-size:10.5px; font-weight:800; text-transform:uppercase; letter-spacing:0.05em; margin-bottom:8px; }
  .mini-kpis { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:6px; }
  @media (max-width:600px) { .mini-kpis { grid-template-columns:repeat(2,minmax(0,1fr)); } }
  .mk { background:#080b12; border:1px solid #161d2b; border-radius:7px; padding:6px 7px; min-width:0; }
  .mk .l { font-size:9px; color:var(--mut); text-transform:uppercase; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .mk .v { font-size:15.5px; font-weight:900; margin-top:1px; white-space:nowrap; }
  .mk .s { font-size:9.5px; color:var(--mut); margin-top:2px; line-height:1.25; }
  .chain-bar { display:flex; flex-wrap:wrap; gap:4px; margin-top:10px; align-items:center; }
  .c-pill { background:var(--card); border:1px solid var(--line); color:#b9c7df; border-radius:5px; padding:3px 7px; font:700 10.5px inherit; cursor:pointer; white-space:nowrap; }
  .c-pill:hover { border-color:var(--acc); color:var(--acc); }
  .c-pill.active { background:#091a14; border-color:var(--acc); color:var(--acc); }
  .kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px; margin-top:10px; }
  .kpi { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 11px; min-width:0; }
  .kpi .lbl { font-size:10px; color:var(--mut); text-transform:uppercase; letter-spacing:0.06em; }
  .kpi .val { font-size:21px; font-weight:900; margin-top:2px; letter-spacing:-0.02em; }
  .kpi .sub { font-size:10.5px; color:var(--mut); margin-top:3px; line-height:1.3; white-space:normal; overflow-wrap:anywhere; }
  .pmf-bar-card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 12px; margin-top:8px; }
  .pmf-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; font-size:11.5px; margin-bottom:6px; }
  .track { height:9px; background:#05070b; border:1px solid var(--line); border-radius:999px; overflow:hidden; }
  .fill { height:100%; background:linear-gradient(90deg,var(--acc),var(--cyan)); transition:width .25s ease; }
  .tier-mini { display:flex; flex-wrap:wrap; gap:8px; margin-top:7px; font-size:11px; color:var(--mut); }
  .tier-mini span { background:#080b12; border:1px solid var(--line); border-radius:5px; padding:3px 7px; }
  .split { display:grid; grid-template-columns:1.05fr 1.25fr; gap:10px; margin-top:10px; }
  @media (max-width:780px) { .split { grid-template-columns:1fr; } }
  .panel { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:11px 12px; min-width:0; }
  .p-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:0.06em; color:var(--mut); }
  .tape { display:flex; flex-direction:column; gap:5px; max-height:265px; overflow-y:auto; font-size:11.5px; }
  .tape-row { display:flex; align-items:center; gap:7px; padding:4px 6px; background:#080b12; border:1px solid #161d2b; border-radius:6px; }
  table { width:100%; border-collapse:collapse; font-size:11.5px; }
  th, td { padding:5px 4px; border-bottom:1px solid #161d2b; text-align:left; }
  th { color:var(--mut); font-size:10px; text-transform:uppercase; }
  .num { text-align:right; white-space:nowrap; }
  .fleet-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px; margin-top:10px; }
  @media (max-width:960px) { .fleet-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
  @media (max-width:540px) { .fleet-grid { grid-template-columns:1fr; } }
  .funnel-card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:9px 12px; margin-top:8px; }
  .funnel-stages { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:6px; margin-top:6px; }
  @media (max-width:720px) { .funnel-stages { grid-template-columns:repeat(2,minmax(0,1fr)); } }
  .f-step { background:#080b12; border:1px solid #161d2b; border-radius:7px; padding:6px 8px; }
  .f-step .fl { font-size:9.5px; color:var(--mut); text-transform:uppercase; font-weight:800; }
  .f-step .fv { font-size:15px; font-weight:900; margin-top:1px; }
  .f-step .fs { font-size:10px; color:var(--mut); margin-top:1px; }
  .drop-bar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:7px; font-size:10.5px; }
  .proof-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; background:linear-gradient(90deg,#091914,#0c1421); border:1px solid #265f4b; border-radius:10px; padding:8px 12px; margin-top:8px; }
  .proof-pills { display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:11px; }
  .proof-cta { background:var(--acc); color:#04120b; border-radius:6px; padding:5px 11px; font:900 11.5px inherit; text-decoration:none; white-space:nowrap; }
  .proof-cta:hover { filter:brightness(1.08); }
  .node-card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 11px; min-width:0; }
  .node-top { display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:6px; font-size:11.5px; }
  .node-top b { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; }
  .node-metrics { display:flex; flex-wrap:wrap; gap:6px 8px; font-size:10.5px; color:var(--mut); }
  .node-metrics b { color:var(--fg); }
  .pill { display:inline-block; padding:2px 6px; border:1px solid #265f4b; background:#091813; color:var(--acc); border-radius:5px; font-size:10px; font-weight:800; white-space:nowrap; }
  .pill.warn { color:var(--warn); border-color:#4d3f1a; background:#191407; }
  .pill.bad { color:var(--bad); border-color:#4a1d1d; background:#1a0909; }
  .hi { color:var(--acc); }
  .warn-t { color:var(--warn); }
  .mut { color:var(--mut); }
  .uncap-bar { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
  .u-chip { background:#08121b; border:1px solid #1b3648; color:#bceeff; border-radius:5px; padding:4px 8px; font:700 10.5px inherit; cursor:pointer; transition:border-color .1s, background .1s; }
  .u-chip:hover { border-color:var(--acc); background:#0c1e24; color:var(--acc); }
  .u-chip.flashed { border-color:var(--acc); background:#0a2219; color:var(--acc); }
  .footer-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-top:12px; padding-top:10px; border-top:1px solid var(--line); font-size:11px; }
  .setup-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; margin-top:10px; }
  @media (max-width:860px) { .setup-grid { grid-template-columns:1fr; } }
  .setup-card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 11px; display:flex; flex-direction:column; gap:6px; min-width:0; }
  .setup-top { display:flex; justify-content:space-between; align-items:center; gap:6px; font-size:11px; font-weight:800; color:var(--acc); text-transform:uppercase; letter-spacing:0.04em; white-space:nowrap; min-width:0; }
  .setup-top span { min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .setup-code { margin:0; background:#070a10; border:1px solid #161d2b; border-radius:6px; padding:7px 8px; font-size:10.5px; color:#d8e6ff; white-space:pre-wrap; word-break:break-all; overflow-wrap:anywhere; line-height:1.4; }
  .copy-mini { background:#091a14; color:var(--acc); border:1px solid #265f4b; border-radius:5px; padding:3px 8px; font:700 10.5px inherit; cursor:pointer; flex-shrink:0; }
  .sdk-bar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:8px; font-size:10.5px; }
  .copy-mini:hover { border-color:var(--acc); }
  .disc-links { display:flex; flex-wrap:wrap; gap:6px; align-items:center; max-width:100%; }
  .disc-links .pill { max-width:100%; white-space:normal; word-break:break-word; text-align:left; }
  .d-link { background:var(--card); border:1px solid var(--line); color:#c5d4ec; padding:4px 8px; border-radius:5px; text-decoration:none; font-weight:700; font-size:11px; }
  .d-link:hover { border-color:var(--acc); color:var(--acc); }
  .lens-seg { display:inline-flex; align-items:center; gap:2px; background:#070a10; border:1px solid var(--line); border-radius:7px; padding:2px; }
  .lens-btn { background:transparent; color:var(--mut); border:0; border-radius:5px; padding:5px 10px; font:800 11px inherit; cursor:pointer; letter-spacing:0.04em; }
  .lens-btn:hover { color:var(--fg); }
  .lens-btn.active { background:#0c2219; color:var(--acc); border:1px solid #265f4b; }
  #main-stack { display:flex; flex-direction:column; }
  .sec-keys { order:0; }
  .sec-pmf { order:1; }
  .sec-proof { order:2; }
  .sec-arena { order:3; }
  .sec-funnel { order:4; }
  .sec-cov { order:5; }
  .sec-split { order:6; }
  .sec-fleet { order:7; }
  .sec-dev { order:8; }
  .sec-agent { order:9; }
  #main-stack[data-lens="arena"] .sec-arena { order:0; }
  #main-stack[data-lens="arena"] .sec-proof { order:1; }
  #main-stack[data-lens="dev"] .sec-keys { order:0; }
  #main-stack[data-lens="dev"] .sec-dev { order:1; }
  #main-stack[data-lens="dev"] .sec-proof { order:2; }
  #main-stack[data-lens="agent"] .sec-agent { order:0; }
  #main-stack[data-lens="agent"] .sec-dev { order:1; }
  .arena-deck { background:linear-gradient(90deg,#081713,#0d1119); border:1px solid #224a3c; border-radius:10px; padding:10px 12px; margin-top:10px; }
  .arena-top { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; font-size:11px; font-weight:800; }
  .arena-controls { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
  .arena-out { margin:8px 0 0; background:#06090f; border:1px solid #1b3648; border-radius:6px; padding:8px; font-size:10.5px; color:#d8e6ff; max-height:190px; overflow:auto; white-space:pre-wrap; word-break:break-all; }
  .combo-bar { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; font-size:10.5px; }
  .agent-deck { background:linear-gradient(90deg,#08131d,#0d1119); border:1px solid #1e4b5a; border-radius:10px; padding:10px 12px; margin-top:10px; }
  .agent-top { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:7px; font-size:11px; font-weight:800; }
  .agent-grid { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
  .schema-out { display:none; margin:8px 0 0; background:#06090f; border:1px solid #1b3648; border-radius:6px; padding:8px; font-size:10.5px; color:#bceeff; max-height:220px; overflow:auto; white-space:pre-wrap; word-break:break-all; }
  .schema-out.open { display:block; }
  .wm-backdrop { display:none; position:fixed; inset:0; background:rgba(4,7,14,0.82); z-index:9999; align-items:center; justify-content:center; padding:12px; }
  .wm-backdrop.open { display:flex; }
  .wm-box { background:#0c1320; border:1px solid #243652; border-radius:12px; width:100%; max-width:360px; padding:14px; box-shadow:0 18px 48px rgba(0,0,0,0.65); }
  .wm-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; }
  .wm-title { font-size:13px; font-weight:900; color:#eef4ff; letter-spacing:0.04em; text-transform:uppercase; }
  .wm-x { background:#131d2e; border:1px solid #263650; color:#9eb2cc; border-radius:6px; padding:2px 8px; cursor:pointer; font:800 12px inherit; }
  .wm-list { display:flex; flex-direction:column; gap:7px; max-height:60vh; overflow-y:auto; }
  .wm-item { display:flex; align-items:center; justify-content:space-between; gap:8px; width:100%; background:#09101b; border:1px solid #1f314a; border-radius:8px; padding:9px 11px; color:#e6eefc; font:800 12px inherit; cursor:pointer; text-align:left; text-decoration:none; }
  .wm-item:hover { border-color:var(--acc); background:#0c1e1b; }
  .wm-item-l { display:flex; align-items:center; gap:8px; min-width:0; }
  .wm-ico { width:20px; height:20px; border-radius:5px; object-fit:contain; flex-shrink:0; background:#142033; display:inline-flex; align-items:center; justify-content:center; font-size:10px; font-weight:900; color:var(--acc); }
  .wm-foot { margin-top:10px; display:flex; justify-content:space-between; align-items:center; font-size:10.5px; color:var(--mut); }
  .btn-w-badge { display:none; background:#091f19; color:var(--acc); border:1px solid #265f4b; border-radius:7px; padding:6px 9px; font:800 11px inherit; cursor:pointer; white-space:nowrap; }
  .btn-w-badge.on { display:inline-flex; align-items:center; gap:5px; }
  @keyframes ssePulse { 0% { box-shadow:0 0 0 0 rgba(70,247,168,0.65); border-color:#46f7a8; } 100% { box-shadow:0 0 0 8px rgba(70,247,168,0); } }
  @keyframes chipSlideIn { 0% { opacity:0; transform:translateX(-10px) scale(0.95); border-color:#52ffa8; box-shadow:0 0 12px rgba(82,255,168,0.55); } 60% { opacity:1; transform:translateX(0) scale(1.02); border-color:#38bdf8; } 100% { opacity:1; transform:translateX(0) scale(1); } }
  .flash-tick { animation:ssePulse 420ms ease-out; }
  .chip-new { animation:chipSlideIn 550ms cubic-bezier(0.22,1,0.36,1); border-color:#46f7a8 !important; color:#b8ffdf !important; }
  .btn-wallet { transition:transform 80ms ease, box-shadow 180ms ease; }
  .btn-wallet:active { transform:scale(0.96); }
  .btn-dopamine { box-shadow:0 0 18px rgba(70,247,168,0.72) !important; }
</style>
</head>
<body>
<div class="wrap">
  <header class="top-bar">
    <div class="brand-left">
      <span class="live-tag"><span id="fl-dot" class="dot"></span><span id="live-status">LIVE SSE · 500ms</span></span>
      <b style="font-size:15px;">holosol.xyz</b>
      <span class="mut" id="tip-badge">TIP #${pmf.maxSlot.toLocaleString()}</span>
      <span class="pill">15 RAILS · 14 CHAINS</span>
      <span class="pill" id="fac-badge" title="${escHtml(facNames)} + Native">${liveFacs}/${stats.facilitators.length} FACS LIVE</span>
    </div>
    <div class="cta-group">
      <div class="lens-seg" id="lens-seg" role="tablist" aria-label="Audience Lens">
        <button class="lens-btn active" type="button" data-lens="live">LIVE</button>
        <button class="lens-btn" type="button" data-lens="arena">ARENA</button>
        <button class="lens-btn" type="button" data-lens="dev">DEV</button>
        <button class="lens-btn" type="button" data-lens="agent">AGENT</button>
      </div>
      <button id="wallet-unlock-btn" class="btn-wallet" type="button">Unlock $0.01 (Wallet) -&gt;</button>
      <a class="d-link" href="/pricing" id="nav-pricing-link">Prepaid Keys</a>
      <button id="wallet-switch-pill" class="btn-w-badge" type="button" title="Switch or disconnect wallet"></button>
      <button id="copy-rpc-btn" class="btn-probe" type="button">Copy RPC URL</button>
      <button id="fire-500-btn" class="btn-probe" type="button">Fire 500-Key 402</button>
    </div>
  </header>

  <section class="hero-strip" id="hero-strip" aria-label="Live Sovereign Status">
    <div class="hero-metrics">
      <span class="hero-rps" id="hero-rps">${heroRpsVal.toFixed(1)} RPS</span>
      <span class="pill" id="hero-sov">${heroSovLabel}</span>
      <span class="pill">22 sBPFv3 + 20 EVM LIVE</span>
      <button type="button" class="pill pill-btn" id="hero-arena-pill" data-lens-jump="arena">${ssrArenaLive} ARENA · ${ssrArenaGames} GAMES · ${ssrArenaPlayable} PLAYABLE</button>
      <a class="pill pill-btn" id="hero-pulse-link" href="/pulse" style="text-decoration:none;">LIVE SSE PULSE</a>
    </div>
    <div class="hero-actions">
      <button type="button" class="pill pill-btn pill-cyan" id="hero-bridge-btn">BRIDGE QUOTE (SOL &lt;-&gt; BASE)</button>
      <button type="button" class="pill pill-btn pill-cyan" id="hero-t22-btn" title="Verify live on-chain HX402 genesis mint CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D via doublemint v2 HKiSnPXa">T22 x402 VERIFY (HX402)</button>
    </div>
  </section>
  <section class="sync-bar" id="sync-loop-bar" aria-label="3-Way On-Chain x402 UI Sync">
    <div class="sync-l">
      <span class="pill" id="sync-3way-pill">3-WAY SYNC: ${runtime.liveFeedback.originsLive}/${runtime.liveFeedback.originsCount} ON-CHAIN &lt;-&gt; x402 &lt;-&gt; UI</span>
      <span class="pill mut-p" id="sync-slot-pill">SLOT #${pmf.maxSlot.toLocaleString()}</span>
      <span class="pill mut-p" id="sync-toro-pill">toroSOL ${runtime.liveFeedback.toroSolNavSol ? `${runtime.liveFeedback.toroSolNavSol.toFixed(4)} SOL` : "LIVE"}</span>
      <span class="pill mut-p" id="sync-402-pill">${fmtCompactRate(pmf.external.challenges402PerHr)} 402/HR · $${p.effectiveCostPer1k.toFixed(2)}/1k</span>
    </div>
    <div class="sync-r">
      <a class="pill pill-btn pill-cyan" href="/api/x402/t22/${X402_GENESIS_MINT}" target="_blank" rel="noopener" style="text-decoration:none;">HX402 TERMS</a>
      <a class="pill pill-btn" href="/pulse" style="text-decoration:none;">PULSE LIVE -&gt;</a>
      <button type="button" class="pill pill-btn" id="share-flex-btn">SHARE FLEX</button>
    </div>
  </section>
  <section class="social-bar" id="social-tape-bar" aria-label="Live Other-Players Play Tape">
    <span class="mut" style="font-weight:800;">LIVE PLAYS:</span>
    <span id="social-plays" style="display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center;min-width:0;max-width:100%;">
      <a class="play-chip hot" href="https://starswar.holosol.xyz" target="_blank" rel="noopener">OUTSIDE #1 SLOT OPEN -&gt; CLAIM</a>
      <a class="play-chip" href="/pulse">SYNCING LIVE FLEET PLAYS...</a>
    </span>
  </section>
  <div id="hero-instant-out" class="hero-out"></div>

  <main id="main-stack" data-lens="live">
  <section class="keys-split sec-keys" id="keys" aria-label="Prepaid USDC API Key and x402 Pay-Per-Call">
    <div class="keys-card${focusKeys ? " focused" : ""}">
      <div class="score-head" style="margin-bottom:0;">
        <span class="hi">PLAIN MONTHLY / PREPAID USDC API KEY</span>
        <span class="pill">${PREPAID_KEY_TTL_DAYS}D TTL (30D+) · 0 SIGN-UP</span>
      </div>
      <div class="key-price-row">
        <span class="key-price" id="key-pack-price">$${defaultPack.usd} USDC</span>
        <span class="key-cr" id="key-pack-cr">${defaultPack.credits.toLocaleString()} cr</span>
        <span class="pill mut-p" id="key-pack-meta">${defaultPack.standardReads.toLocaleString()} reads · ${defaultPack.streamGb} GB</span>
      </div>
      <div class="pack-pills" id="key-pack-pills" role="radiogroup" aria-label="Prepaid USDC Key Packs">
        ${prepaidPacks
          .map(
            (pk) =>
              `<button type="button" class="pack-pill${pk.id === defaultPack.id ? " active" : ""}" data-pack-usd="${pk.usd}" aria-pressed="${pk.id === defaultPack.id ? "true" : "false"}">${escHtml(pk.label)}</button>`
          )
          .join("")}
        <button type="button" id="claim-trial-key-btn" class="pack-pill" style="border-color:rgba(56,189,248,.45);color:var(--cyan);">Claim 50 Free Calls</button>
      </div>
      <div class="key-rails">Drop-in <code>https://holosol.xyz/s/&lt;key&gt;</code>: Solana HTTP, WSS, Yellowstone gRPC + 13 EVM chains. Works unmodified in <code>solana-cli</code>, <code>web3.js</code>, <code>viem</code>, <code>ethers</code>.</div>
      <form id="holosol-key-form" class="key-cta-row" toolname="holosol_buy_api_key" tooldescription="Buy a prepaid 14-chain Holosol RPC API key ($1/$9/$29/$99, 365d TTL) via Stripe Card/Apple Pay/Link or USDC">
        <button id="buy-usdc-key-btn" class="btn-wallet key-cta" type="button">Get API Key with USDC ($${defaultPack.usd})</button>
        <button id="buy-stripe-key-btn" class="btn-wallet key-cta" type="button" style="background:linear-gradient(90deg,#38bdf8,#a78bfa);color:#041014;">Card / Apple Pay / Link ($${defaultPack.usd})</button>
        <div class="key-disc" id="key-disclosure">Treasury SOL <code>${env.TREASURY_SOL.slice(0, 8)}..${env.TREASURY_SOL.slice(-4)}</code> (ATA <code>${TREASURY_USDC_ATA.slice(0, 8)}..</code>) · Base <code>${payToEvm.slice(0, 6)}..${payToEvm.slice(-4)}</code> · Stripe Card/Link/Apple Pay · Exact <b>$${defaultPack.usd}.00</b> · <b>${defaultPack.credits.toLocaleString()} cr</b> · <b>${PREPAID_KEY_TTL_DAYS}d sliding TTL</b> · 0 sign-up</div>
      </form>
      <div id="key-minted-out" class="key-minted" aria-live="polite"></div>
    </div>

    <div class="x402-card">
      <div class="score-head" style="margin-bottom:0;">
        <span style="color:var(--cyan);">x402 PAY-PER-CALL (AUTONOMOUS AGENTS)</span>
        <span class="pill pill-cyan">$${p.effectiveCostPer1k.toFixed(2)} / 1k LIVE</span>
      </div>
      <div class="key-price-row">
        <span class="key-price" style="color:var(--cyan);">$${p.effectiveCostPer1k.toFixed(2)} / 1k</span>
        <span class="pill mut-p">$${p.liveUsdPerCredit.toFixed(5)} / cr</span>
        <span class="pill">5 FREE READS / 10M</span>
      </div>
      <div class="key-rails">HTTP 402 v2 on Solana + Base + X Layer USDt0 + 11 EVM chains. 100x+ limits (<code>10k gMA</code>, <code>500k eth_getLogs</code>, <code>500 batch</code>) + OpenRPC + MCP &amp; A2A.</div>
      <div class="key-cta-row">
        <button id="x402-probe-card-btn" class="btn-probe" type="button">Fire 500-Key 402</button>
        <a class="d-link" href="${escHtml(ideLinks.cursorUrl)}">+ Cursor MCP</a>
        <a class="d-link" href="${escHtml(ideLinks.vscodeUrl)}">+ VS Code MCP</a>
        <a class="d-link" href="/.well-known/x402.json">x402.json</a>
        <a class="d-link" href="/.well-known/ucp">ucp</a>
        <a class="d-link" href="/mcp">/mcp</a>
      </div>
      <div class="key-disc">Unpaid POST <code>/rpc</code> or <code>/evm/{chain}</code> returns HTTP 402 + <code>PAYMENT-REQUIRED</code>. MPP prepaid packs ($0.01 to $99, Base &amp; Tempo first): POST <code>/api/mpp/pack</code>.</div>
    </div>
  </section>

  <section class="pmf-split sec-pmf">
    <div class="score-box">
      <div class="score-head">
        <span class="hi">TRUE EXTERNAL PMF (NON-STACC · /HR)</span>
        <span class="pill" id="ext-cov-pill">${pmf.external.coveragePct.toFixed(1)}% OF $${pmf.liveBurnUsdPerHr.toFixed(2)}/HR BURN</span>
      </div>
      <div class="mini-kpis">
        <div class="mk"><div class="l">Ext Rev / hr</div><div class="v hi" id="ext-rev">$${pmf.external.revUsdPerHr.toFixed(4)}</div><div class="s" id="ext-settled">Proj $${pmf.external.projected24hUsd.toFixed(2)}/24h · ${pmf.external.coveragePct.toFixed(1)}%</div></div>
        <div class="mk"><div class="l">Ext 402s / hr</div><div class="v warn-t" id="ext-402">${fmtCompactRate(pmf.external.challenges402PerHr)}/hr</div><div class="s" id="ext-reqs">${pmf.external.challenges402Rps.toFixed(2)} RPS · ${fnR.windowMinutes}m</div></div>
        <div class="mk"><div class="l">Ext Paid / hr</div><div class="v hi" id="ext-paid">${fmtCompactRate(pmf.external.paidCallsPerHr)}/hr</div><div class="s" id="ext-conv">${pmf.external.convPct.toFixed(1)}% conv · $${p.effectiveCostPer1k.toFixed(2)}/1k</div></div>
        <div class="mk"><div class="l">Active Callers / hr</div><div class="v" id="ext-uniq">${pmf.external.activeCallersPerHr.toLocaleString()}</div><div class="s" id="k-1k">60m distinct · salted</div></div>
      </div>
    </div>

    <div class="score-box dogfood">
      <div class="score-head">
        <span class="warn-t">STACC FLEET (DOGFOOD · /HR)</span>
        <span class="pill warn" id="st-onchain-pill">ON-CHAIN ${pmf.stacc.settledCalls} TX · $${pmf.stacc.paidUsd.toFixed(4)} USDC</span>
      </div>
      <div class="mini-kpis">
        <div class="mk"><div class="l">Fleet Rate / hr</div><div class="v" id="st-reqs">${fmtCompactRate(pmf.stacc.reqsPerHr)}/hr</div><div class="s" id="st-rps">${pmf.stacc.sustainedRps.toFixed(1)} RPS · ${fmtCompactRate(pmf.stacc.projected24hReqs)}/24h</div></div>
        <div class="mk"><div class="l">Burn / Runway</div><div class="v warn-t" id="k-burn">$${pmf.liveBurnUsdPerHr.toFixed(3)}/h</div><div class="s" id="k-burn-sub">€${pmf.cherryBurnEurPerHr.toFixed(3)}/h · ${pmf.cherryRunwayDays ?? 0}d</div></div>
        <div class="mk"><div class="l">Active Apps (1h)</div><div class="v" id="st-apps-cnt">${pmf.stacc.activeApps.length}</div><div class="s" id="st-apps">${escHtml(pmf.stacc.activeApps.slice(0, 3).join(", "))}</div></div>
        <div class="mk"><div class="l">Break-Even / hr</div><div class="v hi" id="st-be-hr">${fmtCompactRate(pmf.stacc.breakEvenPaidPerHr)}/hr</div><div class="s" id="st-be-rps">${pmf.stacc.breakEvenRps.toFixed(2)} RPS for €${pmf.cherryBurnEurPerHr.toFixed(3)}/h</div></div>
      </div>
    </div>
  </section>

  <section class="funnel-card sec-funnel">
    <div class="pmf-head">
      <span><b>x402 CONVERSION FUNNEL &amp; DROP-OFFS</b> (EXTERNAL · ${fnR.windowMinutes}m ROLLING /HR)</span>
      <span id="fn-summary" class="hi">402&rarr;ATT ${fn.external.pct402ToAttempt.toFixed(1)}% · ATT&rarr;200 ${fn.external.pctAttemptTo200.toFixed(1)}% · REPEAT ${fn.external.repeat_callers}</span>
    </div>
    <div class="funnel-stages">
      <div class="f-step"><div class="fl">1. Disc / hr</div><div class="fv" id="fn-disc">${fmtCompactRate(fnR.discoveredPerHr)}/hr</div><div class="fs" id="fn-disc-sub">${fn.external.discovered.toLocaleString()} in ${fnR.windowMinutes}m</div></div>
      <div class="f-step"><div class="fl">2. 402 / hr</div><div class="fv warn-t" id="fn-402">${fmtCompactRate(fnR.challenged402PerHr)}/hr</div><div class="fs" id="fn-402-sub">${fn.external.challenged_402.toLocaleString()} · ${fn.external.no_retry_after_402} no-retry</div></div>
      <div class="f-step"><div class="fl">3. Attempt / hr</div><div class="fv" id="fn-att">${fmtCompactRate(fnR.attemptedPaymentPerHr)}/hr</div><div class="fs" id="fn-att-sub">${fn.external.attempted_payment.toLocaleString()} · ${fn.external.pct402ToAttempt.toFixed(1)}% of 402</div></div>
      <div class="f-step"><div class="fl">4. Verify Fail / hr</div><div class="fv" style="color:var(--bad);" id="fn-vf">${fmtCompactRate(fnR.verifyFailedPerHr + fnR.settleFailedPerHr)}/hr</div><div class="fs" id="fn-vf-sub">${fn.external.verify_failed} ver · ${fn.external.settle_failed} set</div></div>
      <div class="f-step"><div class="fl">5. Paid 200 / hr</div><div class="fv hi" id="fn-200">${fmtCompactRate(fnR.settled200PerHr)}/hr</div><div class="fs" id="fn-200-sub">${fn.external.settled_200.toLocaleString()} · ${fn.external.pct402To200.toFixed(1)}% conv</div></div>
    </div>
    <div class="drop-bar"><span class="mut" style="font-weight:800;">TOP DROP-OFFS:</span><span id="fn-dropoffs" style="display:inline-flex;flex-wrap:wrap;gap:6px;">${initialDropoffsHtml}</span></div>
  </section>

  <section class="pmf-bar-card sec-cov">
    <div class="pmf-head">
      <span><b>EXTERNAL PMF COVERAGE</b> (lt-1 + chi-1 €${pmf.cherryBurnEurPerHr.toFixed(3)}/hr + Edge Upstream · Active BE <b class="hi" id="pmf-be-rps">${pmf.activeBreakEvenRps.toFixed(2)} RPS</b>)</span>
      <span id="pmf-detail" class="hi">$${pmf.external.revUsdPerHr.toFixed(4)} / $${pmf.liveBurnUsdPerHr.toFixed(3)} per hr (${pmf.external.coveragePct.toFixed(1)}%)</span>
    </div>
    <div class="track"><div id="pmf-fill" class="fill" style="width:${Math.max(pmf.external.coveragePct, 1)}%"></div></div>
    <div class="tier-mini" id="tier-mini">
      ${p.tiers.map((t) => `<span><b>${escHtml(t.label)}</b> · ${t.breakEvenRps.toFixed(2)} RPS · ${t.promotionProgressPct.toFixed(0)}%</span>`).join("")}
    </div>
  </section>

  <section class="proof-bar sec-proof">
    <div class="proof-pills">
      <b class="hi">LIVE PROOF: FTL</b>
      <span class="pill" id="ftl-dexs">${ftl.filterPrograms} DEXS</span>
      <span class="pill" id="ftl-ev-hr">${ftl.eventsPerHr > 0 ? fmtCompactRate(ftl.eventsPerHr) + " ev/hr" : "live feed"}</span>
      <span class="pill" id="ftl-mib-hr">${ftlStreamPill}</span>
      <span class="pill" id="ftl-rpc-hr">${ftl.ftlRpcPerHr > 0 ? fmtCompactRate(ftl.ftlRpcPerHr) + " RPC/hr" : "DAS + WSS"}</span>
      <span class="pill warn" id="ftl-vs-pill" title="${escHtml(ftl.incumbentFormula)}">$0 INCR vs $${ftl.incumbentUsdPerMo.toLocaleString()}/mo INCUMBENT (live rate)</span>
    </div>
    <a class="proof-cta" href="https://ftl.holosol.xyz" target="_blank" rel="noopener">Open FTL &#8599;</a>
  </section>

  <section class="split sec-split">
    <div class="panel">
      <div class="p-head">
        <span>Live Activity Tape</span>
        <span id="tape-meta" class="hi">2s poll</span>
      </div>
      <div class="tape" id="activity-tape">${initialEventsHtml || '<div class="tape-row"><span class="mut">live</span><span class="pill">READY</span><span>Streaming fleet deltas</span></div>'}</div>
      <div class="uncap-bar" title="Click any chip to fire a live 402 quote probe">
        <button class="u-chip" type="button" data-probe="gma">gMA 10k</button>
        <button class="u-chip" type="button" data-probe="gss">gSS 10k</button>
        <button class="u-chip" type="button" data-probe="gsfa">gSFA 10k</button>
        <button class="u-chip" type="button" data-probe="blocks">getBlocks 5M</button>
        <button class="u-chip" type="button" data-probe="logs">eth_getLogs 500k</button>
        <button class="u-chip" type="button" data-probe="batch">Batch 500</button>
      </div>
    </div>

    <div class="panel">
      <div class="p-head">
        <span>Per-Method Live Fees &amp; Congestion</span>
        <span>0.85x..3.0x · 1.0x-&gt;0.55x tier</span>
      </div>
      <div style="overflow-x:auto;">
        <table>
          <thead><tr><th>Method</th><th class="num">Rate</th><th class="num">USD/Call</th><th class="num">Mult</th><th class="num">Weight</th></tr></thead>
          <tbody id="methods-tbody">${methodsHtml}</tbody>
        </table>
      </div>
    </div>
  </section>

  <section class="arena-deck sec-arena" id="arena-deck">
    <div class="arena-top">
      <span class="hi" id="ar-hdr">ARENA · ${ssrArenaLive} LIVE · ${ssrArenaGames} GAMES · ${ssrArenaPlayable} PLAYABLE</span>
      <div class="arena-controls">
        <button class="c-pill active" type="button" data-cap="1000">$1k</button>
        <button class="c-pill" type="button" data-cap="10000">$10k</button>
        <button class="c-pill" type="button" data-cap="100000">$100k</button>
        <button type="button" class="pill pill-btn pill-cyan" data-action="bridge-quote">BRIDGE SOL &lt;-&gt; BASE</button>
        <button type="button" class="pill pill-btn pill-cyan" data-action="t22-verify">T22 VERIFY (HKiSnPXa)</button>
      </div>
    </div>
    <div class="arena-spot" id="arena-spotlight">
      <div class="arena-spot-l">
        <span class="dot"></span>
        <span class="arena-spot-ev" id="ar-top-ev">${escHtml(ssrTopGameEv)}</span>
        <div>
          <div style="font-weight:900;font-size:13px;" id="ar-top-id">${escHtml(ssrTopGameId)}</div>
          <div class="mut" style="font-size:10.5px;"><span class="pill mut-p" id="ar-top-chain">${escHtml(ssrTopGameChain)}</span> · <span id="ar-live">${ssrArenaLive}</span> origins · <span id="ar-playable">${ssrArenaPlayable}</span>/<span id="ar-total">${ssrArenaGames}</span> playable</div>
        </div>
      </div>
      <div class="arena-spot-r">
        <button id="arena-alloc-btn" class="btn-primary" type="button">RUN KELLY ($1k)</button>
        <button id="arena-copy-play" class="copy-mini" type="button" data-copy="${escHtml(ssrTopGameCurl)}">COPY 1-LINE PLAY</button>
        <a class="d-link" href="/api/x402/arena">arena</a>
        <a class="d-link" href="/api/x402/wares.json">wares.json</a>
      </div>
      <div class="arena-disc">Half-Kelly default · 0 custody · unsigned tx/calldata only · 5 free allocs/10m then x402 v2</div>
    </div>
    <div style="overflow-x:auto;">
      <table class="arena-tbl">
        <thead><tr><th>Game</th><th class="col-chain">Chain</th><th class="num" style="width:92px;">EV / APR</th><th class="num" style="width:54px;">Action</th></tr></thead>
        <tbody id="arena-tbody">${ssrArenaRowsHtml}</tbody>
      </table>
    </div>
    <div class="combo-bar" id="arena-combos">
      <span class="mut" style="font-weight:800;">COMBOS:</span>
      <span class="pill">toroSOL x Stars War</span>
      <span class="pill">FTL lp-zap x toroSOL CLMM</span>
      <span class="pill">Surebets x toroSOL</span>
      <span class="pill">chi-1 Fastlane x Stars War</span>
    </div>
    <div class="combo-bar" id="arena-infra-bar">
      <span class="mut" style="font-weight:800;">DEV INFRA BENCHMARKS:</span>
      <span class="pill mut-p">holosol:rpc ($${p.effectiveCostPer1k.toFixed(2)}/1k)</span>
      <span class="pill mut-p">wave0:cc-vrf</span>
      <span class="pill mut-p">aichat:pow</span>
    </div>
    <pre id="arena-alloc-out" class="arena-out" style="display:none;"></pre>
  </section>

  <section class="fleet-grid sec-fleet" id="fleet-grid">${nodesHtml}</section>

  <section class="sec-dev" id="dev-deck">
  <div class="chain-bar" id="chain-bar">
    <span class="mut" style="font-size:10.5px;font-weight:800;">14 CHAINS:</span>
    <button class="c-pill active" type="button" data-chain="solana">Solana</button>
    <button class="c-pill" type="button" data-chain="base">Base</button>
    <button class="c-pill" type="button" data-chain="ethereum">Ethereum</button>
    <button class="c-pill" type="button" data-chain="arbitrum">Arbitrum</button>
    <button class="c-pill" type="button" data-chain="optimism">Optimism</button>
    <button class="c-pill" type="button" data-chain="polygon">Polygon</button>
    <button class="c-pill" type="button" data-chain="avalanche">Avalanche</button>
    <button class="c-pill" type="button" data-chain="bnb">BNB</button>
    <button class="c-pill" type="button" data-chain="monad">Monad</button>
    <button class="c-pill" type="button" data-chain="sei">Sei</button>
    <button class="c-pill" type="button" data-chain="xlayer">X Layer</button>
    <button class="c-pill" type="button" data-chain="hyperevm">HyperEVM</button>
    <button class="c-pill" type="button" data-chain="elysium">Elysium</button>
    <button class="c-pill" type="button" data-chain="robinhood">Robinhood 4663</button>
  </div>

  <section class="setup-grid" id="setup-guide">
    <div class="setup-card">
      <div class="setup-top">
        <span id="s1-title">1. Zero-SDK URL · 5 Free Reads</span>
        <button id="s1-btn" class="copy-mini" type="button" data-copy="curl -s -X POST https://holosol.xyz/x402/claim -H 'Content-Type: application/json' -d '{&quot;chain&quot;:&quot;solana&quot;,&quot;txSig&quot;:&quot;&lt;txSig&gt;&quot;}'">Copy</button>
      </div>
      <pre id="s1-code" class="setup-code"># Plain URL (Zero-SDK): send SOL/ETH/native gas or USDC/USDT/USDG -> claim universal /s/&lt;tok&gt;
curl -s -X POST https://holosol.xyz/x402/claim -H 'Content-Type: application/json' -d '{"chain":"solana","txSig":"&lt;sig&gt;"}'
# Drop-in: https://holosol.xyz/s/&lt;tok&gt; (Solana) &amp; /s/&lt;tok&gt;/evm/{chain} (13 EVMs, unmodified web3.js/viem/solana-cli)</pre>
    </div>
    <div class="setup-card">
      <div class="setup-top">
        <span id="s2-title">2. Zero-Install Proxy · ESM Fetch</span>
        <button id="s2-btn" class="copy-mini" type="button" data-copy="curl -fsSL https://holosol.xyz/proxy.mjs | node">Copy</button>
      </div>
      <pre id="s2-code" class="setup-code">curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
// Solana :8899 + 13 EVMs :8545/:chain · or curl -fsSL https://holosol.xyz/fetch.mjs -o holosol-fetch.mjs</pre>
    </div>
    <div class="setup-card">
      <div class="setup-top">
        <span id="s3-title">3. WSS · gRPC · MCP · Claim</span>
        <button id="s3-btn" class="copy-mini" type="button" data-copy="SOL/USDC/USDT/USDG: ${env.TREASURY_SOL} | EVM (13 chains): ${payToEvm} | Claim: https://holosol.xyz/x402/claim | MCP: https://holosol.xyz/mcp">Copy</button>
      </div>
      <pre id="s3-code" class="setup-code">SOL/USDC/USDT/USDG: ${env.TREASURY_SOL} · EVM (13 chains): ${payToEvm}
WSS: wss://rpc.holosol.xyz/ws · gRPC: https://grpc.holosol.xyz · MCP: https://holosol.xyz/mcp
Snapshots (10G x402): https://holosol.xyz/snapshots/latest.json</pre>
    </div>
  </section>
  <div class="sdk-bar" id="sdk-links">
    <span class="mut" style="font-weight:800;">DROP-IN SDKS &amp; FORKS:</span>
    <a class="d-link" href="https://github.com/staccDOTsol/holosol-adapters" target="_blank" rel="noopener">14 Adapters (holosol-adapters) &#8599;</a>
    <a class="d-link" href="https://github.com/staccDOTsol/solana-web3.js/tree/feat/holosol-x402-rpc" target="_blank" rel="noopener">solana-web3.js &#8599;</a>
    <a class="d-link" href="https://github.com/staccDOTsol/kit/tree/feat/holosol-x402-transport" target="_blank" rel="noopener">@solana/kit &#8599;</a>
    <a class="d-link" href="https://github.com/staccDOTsol/viem/tree/feat/holosol-x402-transport" target="_blank" rel="noopener">viem &#8599;</a>
    <a class="d-link" href="https://github.com/staccDOTsol/ethers.js/tree/feat/holosol-x402-provider" target="_blank" rel="noopener">ethers.js &#8599;</a>
  </div>
  </section>

  <section class="agent-deck sec-agent" id="agent-deck">
    <div class="agent-top">
      <span style="color:var(--cyan);">AGENT &amp; MCP DISCOVERY · <code>xyz.holosol/superrpc</code></span>
      <div class="agent-grid">
        <button id="inspect-402-btn" class="btn-probe" type="button" style="padding:4px 10px;font-size:11px;">Inspect 402 Schema</button>
        <button class="copy-mini" type="button" data-copy="https://holosol.xyz/mcp">Copy MCP URL</button>
      </div>
    </div>
    <div class="agent-grid">
      <a class="d-link" href="https://registry.modelcontextprotocol.io/v0.1/servers?search=holosol" target="_blank" rel="noopener">Official MCP: xyz.holosol/superrpc</a>
      <a class="d-link" href="/.well-known/mcp.json">mcp.json</a>
      <a class="d-link" href="/pricing">pricing</a>
      <a class="d-link" href="/.well-known/x402.json">x402.json</a>
      <a class="d-link" href="/.well-known/agent-card.json">agent-card.json</a>
      <a class="d-link" href="/openapi.json">openapi.json</a>
      <a class="d-link" href="/x402/claim">Zero-SDK: /x402/claim &rarr; /s/&lt;tok&gt;</a>
      <a class="d-link" href="/proxy.mjs">proxy.mjs</a>
      <a class="d-link" href="/fetch.mjs">fetch.mjs</a>
      <a class="d-link" href="/llms.txt">llms.txt</a>
      <a class="d-link" href="/llms-full.txt">llms-full.txt</a>
      <a class="d-link" href="https://www.x402scan.com/server/ae55301d-d896-4e4d-a738-12a731d73def" target="_blank" rel="noopener">x402scan (25 routes) &#8599;</a>
      <span class="pill">5 Free Reads / 10m</span>
      <span class="pill">MCP: holosol_claim_session</span>
      <span class="pill">Accept: text/markdown &rarr; /llms.txt</span>
      <span class="pill">Accept: application/json &rarr; live JSON</span>
    </div>
    <pre id="schema-out" class="schema-out"></pre>
  </section>
  </main>

  <footer class="footer-bar">
    <div class="disc-links">
      <a class="d-link" href="/pricing">pricing</a>
      <a class="d-link" href="/.well-known/x402.json">x402.json</a>
      <a class="d-link" href="/.well-known/agent.json">agent.json</a>
      <a class="d-link" href="/.well-known/mcp.json">mcp</a>
      <a class="d-link" href="/llms.txt">llms.txt</a>
      <a class="d-link" href="/openapi.json">openapi</a>
      <a class="d-link" href="/combos">combos</a>
      <a class="d-link" href="/api/x402/combos">combos.json</a>
      <span class="pill">WSS :8900 · gRPC :443/:10000 ($${stats.streamingMetering.liveUsdPerGb.toFixed(2)}/GB &rarr; $0.08/GB · 1cr/64KiB)</span>
    </div>
    <span class="mut">SOL/USDC <code>${env.TREASURY_SOL.slice(0, 6)}..${env.TREASURY_SOL.slice(-4)}</code> · NF <code>${payToEvm.slice(0, 6)}..${payToEvm.slice(-4)}</code> · Free: getHealth/getVersion/eth_chainId</span>
  </footer>
</div>

<script>
(function(){
  function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]; }); }
  function setTxt(id, v){ var el = document.getElementById(id); if (el) el.textContent = v; }
  function fmtRate(n){ n = Number(n || 0); if (n >= 1000000) return (n / 1000000).toFixed(1) + "M"; if (n >= 1000) return (n / 1000).toFixed(1) + "k"; return Math.round(n).toLocaleString(); }

  var tape = [];
  function pushTape(bucket, kind, label, detail){
    var ts = new Date().toISOString().slice(11, 19);
    tape.unshift({ ts: ts, bucket: bucket, kind: kind, label: label, detail: detail, _local: true });
    if (tape.length > 20) tape.length = 20;
    var el = document.getElementById("activity-tape");
    if (el) {
      el.innerHTML = tape.map(function(e){
        var bCls = e.bucket === "ext" ? "" : "warn";
        var bTxt = e.bucket === "ext" ? "EXT" : "STACC";
        var cls = e.kind === "402" ? "warn" : (e.kind === "bad" ? "bad" : "");
        return '<div class="tape-row"><span class="mut">' + esc(e.ts) + '</span> <span class="pill ' + bCls + '">' + bTxt + '</span> <span class="pill ' + cls + '">' + esc(e.label) + '</span> <span>' + esc(e.detail) + '</span></div>';
      }).join("");
    }
  }

  var CHAINS = ${safeChainsJson};
  var PREPAID_PACKS = ${safePacksJson};
  var selectedPackUsd = ${defaultPack.usd};
  var BASE_USDC_CONTRACT = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  var TREASURY_SOL_ADDR = "${env.TREASURY_SOL}";
  var TREASURY_SOL_USDC_ATA = "${TREASURY_USDC_ATA}";
  var TREASURY_EVM_ADDR = "${payToEvm}";

  function getSelectedPack(){
    for (var i = 0; i < PREPAID_PACKS.length; i++) {
      if (Number(PREPAID_PACKS[i].usd) === Number(selectedPackUsd)) return PREPAID_PACKS[i];
    }
    return PREPAID_PACKS[2] || PREPAID_PACKS[0];
  }

  function renderSelectedPack(){
    var pk = getSelectedPack();
    if (!pk) return;
    setTxt("key-pack-price", "$" + pk.usd + " USDC");
    setTxt("key-pack-cr", Number(pk.credits || 0).toLocaleString() + " cr");
    setTxt("key-pack-meta", Number(pk.standardReads || 0).toLocaleString() + " reads · " + pk.streamGb + " GB");
    var cta = document.getElementById("buy-usdc-key-btn");
    if (cta && !cta.disabled) cta.textContent = "Get API Key with USDC ($" + pk.usd + ")";
    var scta = document.getElementById("buy-stripe-key-btn");
    if (scta && !scta.disabled) scta.textContent = "Card / Apple Pay / Link ($" + pk.usd + ")";
    var disc = document.getElementById("key-disclosure");
    if (disc) {
      disc.innerHTML = "Treasury SOL <code>" + esc(TREASURY_SOL_ADDR.slice(0, 8) + ".." + TREASURY_SOL_ADDR.slice(-4)) + "</code> (ATA <code>" + esc(TREASURY_SOL_USDC_ATA.slice(0, 8) + "..") + "</code>) · Base <code>" + esc(TREASURY_EVM_ADDR.slice(0, 6) + ".." + TREASURY_EVM_ADDR.slice(-4)) + "</code> · Exact <b>$" + pk.usd + ".00 USDC</b> · <b>" + Number(pk.credits || 0).toLocaleString() + " cr</b> · <b>" + (pk.ttlDays || 365) + "d sliding TTL</b> · Non-custodial · 0 sign-up";
    }
    document.querySelectorAll("#key-pack-pills .pack-pill[data-pack-usd]").forEach(function(el){
      var on = Number(el.getAttribute("data-pack-usd")) === Number(pk.usd);
      el.classList.toggle("active", on);
      el.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function encodeErc20Transfer(toAddr, amountMicro){
    var cleanTo = String(toAddr || "").replace(/^0x/i, "").toLowerCase();
    while (cleanTo.length < 64) cleanTo = "0" + cleanTo;
    var amtHex = BigInt(Math.round(Number(amountMicro || 0))).toString(16);
    while (amtHex.length < 64) amtHex = "0" + amtHex;
    return "0xa9059cbb" + cleanTo + amtHex;
  }

  async function claimWithRetry(chain, txId, onStatus){
    var body = chain === "solana" ? { chain: "solana", txSig: txId } : { chain: chain, txHash: txId };
    var lastJson = null;
    for (var attempt = 1; attempt <= 12; attempt++) {
      if (onStatus) onStatus("Confirming on " + chain + " & minting /s/<token> (" + attempt + "/12)...");
      var cr = await fetch("/x402/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      var cj = await cr.json();
      lastJson = cj;
      if (cr.ok && cj && cj.ok && cj.rpcUrl) return cj;
      var msg = String((cj && cj.error) || "").toLowerCase();
      var retryable = cr.status === 404 || msg.indexOf("not found") !== -1 || msg.indexOf("not yet confirmed") !== -1 || msg.indexOf("blocktime") !== -1;
      if (!retryable) throw new Error((cj && cj.error) || ("Claim failed HTTP " + cr.status));
      await new Promise(function(res){ setTimeout(res, 1800); });
    }
    throw new Error((lastJson && lastJson.error) || "Transaction still confirming. Paste your tx hash at /x402/claim in a few seconds.");
  }

  function renderMintedKey(cj, chain, txId, walletName){
    var out = document.getElementById("key-minted-out");
    if (!out) return;
    out.className = "key-minted open";
    var rpcUrl = String(cj.rpcUrl || "");
    var baseEvmUrl = (cj.evmUrls && cj.evmUrls.base) ? String(cj.evmUrls.base) : (rpcUrl + "/evm/base");
    var expUrl = chain === "solana"
      ? ("https://solscan.io/tx/" + encodeURIComponent(txId))
      : ("https://basescan.org/tx/" + encodeURIComponent(txId));
    var solSnip = "solana config set -u " + rpcUrl + "\\n# web3.js: new Connection(\\"" + rpcUrl + "\\")";
    var evmSnip = "# Base EVM (or swap /evm/ethereum, /evm/arbitrum, ... 13 chains)\\nexport RPC_URL=" + baseEvmUrl;
    out.innerHTML =
      '<div><b class="hi">API KEY LIVE</b> (' + esc(walletName) + ' · ' + esc(chain.toUpperCase()) + ') · +' + Number(cj.creditsMinted || cj.creditsRemaining || 0).toLocaleString() + ' cr · ' + String(cj.ttlDays || 365) + 'd TTL · <a href="' + expUrl + '" target="_blank" rel="noopener" style="color:#52ffa8;">Explorer Tx -&gt;</a></div>' +
      '<div class="key-url-box"><span>' + esc(rpcUrl) + '</span><button class="copy-mini" type="button" data-copy="' + esc(rpcUrl) + '">Copy URL</button></div>' +
      '<div class="key-snip-row">' +
        '<button class="copy-mini" type="button" data-copy="' + esc(solSnip) + '">Copy Solana Snippet</button>' +
        '<button class="copy-mini" type="button" data-copy="' + esc(evmSnip) + '">Copy EVM Snippet</button>' +
        '<button class="copy-mini" type="button" data-copy="' + esc(baseEvmUrl) + '">Copy Base URL</button>' +
      '</div>' +
      '<pre class="key-snip-pre">' + esc(solSnip + "\\n" + evmSnip) + '</pre>';
  }

  function setLens(lens){
    if (lens !== "live" && lens !== "arena" && lens !== "dev" && lens !== "agent") lens = "live";
    var stack = document.getElementById("main-stack");
    if (stack) stack.setAttribute("data-lens", lens);
    document.querySelectorAll(".lens-btn").forEach(function(el){
      el.classList.toggle("active", el.getAttribute("data-lens") === lens);
    });
    if (lens === "arena") loadArenaLive();
  }
  var arenaCap = 1000, arenaRisk = "kelly", arenaLoaded = false, arenaData = null;
  function computeLocalKellyPreview(snap, capUsd, risk){
    var cfg = risk === "conservative" ? { mult: 0.25, maxP: 0.25, minCash: 0.25 } : (risk === "aggressive" ? { mult: 1.0, maxP: 0.60, minCash: 0 } : { mult: 0.5, maxP: 0.40, minCash: 0.10 });
    var playable = (snap && Array.isArray(snap.capitalPlayableGames)) ? snap.capitalPlayableGames : ((snap && Array.isArray(snap.playableGames)) ? snap.playableGames.filter(function(g){ return g.playClass !== "infra_savings" && g.category !== "infra-edge"; }) : []);
    var eligible = playable.filter(function(g){ return (g.expectedValueBps != null && g.expectedValueBps > 0) || (g.netAprPct != null && g.netAprPct > 0); });
    var scored = [], capRawSum = 0;
    eligible.forEach(function(g){
      var edge = (g.expectedValueBps != null && g.expectedValueBps > 0) ? g.expectedValueBps / 10000 : ((g.netAprPct || 0) / 100 / 365);
      var loss = Math.max(0.01, (g.maxLossBps || 10000) / 10000);
      var kr = Math.max(0.01, Math.min(cfg.maxP, (edge / (loss * loss)) * cfg.mult));
      capRawSum += kr;
      scored.push({ g: g, kr: kr, usd: 0 });
    });
    var remCap = Math.max(0, capUsd * (1 - cfg.minCash));
    if (capRawSum > 0 && remCap > 0) {
      var scale = capRawSum * capUsd > remCap ? remCap / (capRawSum * capUsd) : 1;
      scored.forEach(function(s){
        var u = Math.min(cfg.maxP, s.kr * scale) * capUsd;
        if (s.g.maxCapacityUsd > 0) u = Math.min(u, s.g.maxCapacityUsd);
        s.usd = Number(u.toFixed(2));
      });
    }
    var active = scored.filter(function(s){ return s.usd >= 0.25; });
    var allocUsd = Number(active.reduce(function(a, s){ return a + s.usd; }, 0).toFixed(2));
    var cashUsd = Number(Math.max(0, capUsd - allocUsd).toFixed(2));
    var wEv = 0, wDd = 0;
    var legs = active.map(function(s){
      var wf = s.usd / capUsd;
      if (s.g.expectedValueBps != null) wEv += wf * s.g.expectedValueBps;
      wDd += wf * (s.g.maxLossBps || 0);
      return { gameId: s.g.gameId, usd: s.usd, weightPct: Number((wf * 100).toFixed(2)) };
    });
    return {
      allocatedUsd: allocUsd,
      cashReserveUsd: cashUsd,
      expectedPortfolioEvBps: Number(wEv.toFixed(2)),
      maxDrawdownBoundBps: Math.round(wDd),
      legs: legs,
      topYzPairs: (snap && Array.isArray(snap.yzMatrix) ? snap.yzMatrix.slice(0, 3).map(function(p){ return { pair: p.pairId, compositeEvBps: p.compositeEvBps }; }) : [])
    };
  }
  function renderArenaPreviewOut(j, capUsd, risk, sourceTag){
    var out = document.getElementById("arena-alloc-out");
    if (!out) return;
    out.style.display = "block";
    var legs = (j.legs || []).map(function(l){ return { gameId: l.gameId, usd: l.allocatedUsd != null ? l.allocatedUsd : l.usd, weightPct: l.weightPct }; });
    var yz = (j.yzPairs || j.topYzPairs || []).slice(0, 3).map(function(p){ return { pair: p.pairId || p.pair, compositeEvBps: p.compositeEvBps }; });
    var curlCmd = "curl -s -X POST https://holosol.xyz/api/x402/arena/allocate -H 'Content-Type: application/json' -d '" + JSON.stringify({ capitalUsd: capUsd, riskProfile: risk }) + "'";
    out.textContent = "LIVE PREVIEW (" + sourceTag + ") · $" + capUsd.toLocaleString() + " (" + risk + ") · Allocated $" + Number(j.allocatedUsd || 0).toLocaleString() + " · Reserve $" + Number(j.cashReserveUsd || 0).toLocaleString() + " · Exp EV +" + Number(j.expectedPortfolioEvBps || 0).toFixed(2) + " bps · Max DD " + Number(j.maxDrawdownBoundBps || 0) + " bps\\n" + JSON.stringify({ legs: legs, topYzPairs: yz }, null, 2) + "\\n# Agent x402 API: " + curlCmd;
  }
  async function loadArenaLive(){
    try {
      var r = await fetch("/api/x402/arena", { cache: "no-store" });
      if (!r.ok) return;
      var a = await r.json();
      arenaData = a;
      arenaLoaded = true;
      var liveTag = String(a.productsLive || 0) + "/" + String(a.productsChecked || 10);
      var totalG = String(a.totalVerifiableGames || 0);
      var playG = String(a.playableGamesCount || 0);
      setTxt("ar-live", liveTag);
      setTxt("ar-playable", playG);
      setTxt("ar-total", totalG);
      setTxt("ar-hdr", "ARENA · " + liveTag + " LIVE · " + totalG + " GAMES · " + playG + " PLAYABLE");
      setTxt("hero-arena-pill", liveTag + " ARENA · " + totalG + " GAMES · " + playG + " PLAYABLE");
      var capGames = Array.isArray(a.capitalPlayableGames) ? a.capitalPlayableGames : (a.playableGames || []).filter(function(g){ return g.playClass !== "infra_savings" && g.category !== "infra-edge"; });
      var top = a.topPlayableGame || capGames[0];
      if (top) {
        var evTxt = top.netAprPct != null ? Number(top.netAprPct).toFixed(1) + "% APR" : (top.expectedValueBps != null ? "+" + top.expectedValueBps + " bps" : "LIVE");
        var chTxt = (Array.isArray(top.chains) && top.chains[0] ? String(top.chains[0]) : "solana").toUpperCase();
        setTxt("ar-top-ev", evTxt);
        setTxt("ar-top-id", top.gameId);
        setTxt("ar-top-chain", chTxt);
        var cBtn = document.getElementById("arena-copy-play");
        if (cBtn && top.verifyCurl) cBtn.setAttribute("data-copy", top.verifyCurl);
      }
      var tb = document.getElementById("arena-tbody");
      if (tb && Array.isArray(capGames)) {
        tb.innerHTML = capGames.slice(0, 8).map(function(g){
          var ev = g.netAprPct != null ? Number(g.netAprPct).toFixed(1) + "% APR" : (g.expectedValueBps != null ? (g.expectedValueBps >= 0 ? "+" : "") + g.expectedValueBps + " bps" : "LIVE");
          var ch = (Array.isArray(g.chains) && g.chains[0] ? String(g.chains[0]) : "solana").toUpperCase();
          var cmd = g.verifyCurl || ("curl -s " + (g.endpoint || "https://holosol.xyz/api/x402/arena"));
          return '<tr><td><span class="dot-sm"></span><b>' + esc(g.gameId) + '</b></td><td class="col-chain"><span class="pill mut-p">' + esc(ch) + '</span></td><td class="num hi">' + esc(ev) + '</td><td class="num"><button class="copy-mini" type="button" data-copy="' + esc(cmd) + '">Play</button></td></tr>';
        }).join("");
      }
      var ib = document.getElementById("arena-infra-bar");
      if (ib && Array.isArray(a.infraBenchmarks) && a.infraBenchmarks.length > 0) {
        ib.innerHTML = '<span class="mut" style="font-weight:800;">DEV INFRA BENCHMARKS:</span>' + a.infraBenchmarks.map(function(b){
          var tag = b.expectedValueBps != null && b.expectedValueBps > 0 ? " (-" + (b.expectedValueBps / 100).toFixed(0) + "% cost)" : "";
          return '<span class="pill mut-p">' + esc(b.gameId) + esc(tag) + '</span>';
        }).join("");
      }
      var cb = document.getElementById("arena-combos");
      if (cb && Array.isArray(a.combos)) {
        cb.innerHTML = '<span class="mut" style="font-weight:800;">COMBOS:</span>' + a.combos.map(function(c){
          var cls = c.playableNow ? "" : "warn";
          var evs = c.compositeEvBps != null ? " · +" + c.compositeEvBps + "bps" : "";
          return '<span class="pill ' + cls + '" title="' + esc(c.summary || "") + '">' + esc(c.comboId.replace("combo:", "")) + evs + '</span>';
        }).join("");
      }
      renderArenaPreviewOut(computeLocalKellyPreview(a, arenaCap, arenaRisk), arenaCap, arenaRisk, "0ms instant");
    } catch (e) {}
  }
  async function runBridgeQuoteInstant(){
    var box = document.getElementById("hero-instant-out");
    if (box) { box.classList.add("open"); box.textContent = "BRIDGE PREVIEW · 1 SOL -> Base ETH · querying Relay + deBridge DLN..."; }
    try {
      var t0 = performance.now();
      var r = await fetch("/api/x402/bridge/preview?fromChain=solana&toChain=base&fromToken=SOL&toToken=ETH&amount=1000000000", { cache: "no-store" });
      var ms = Math.round(performance.now() - t0);
      var j = await r.json();
      if (r.status === 200 && j.bestRoute) {
        var b = j.bestRoute;
        var outEth = b.estimatedOut ? (Number(b.estimatedOut) / 1e18).toFixed(5) + " ETH" : "-";
        var usdTag = b.estimatedOutUsd != null ? " ($" + Number(b.estimatedOutUsd).toFixed(2) + ")" : "";
        var feeTag = b.feeBps != null ? Number(b.feeBps).toFixed(1) + " bps" : (b.totalFeeUsd != null ? "$" + Number(b.totalFeeUsd).toFixed(2) : "live");
        var msg = "BRIDGE LIVE (" + ms + "ms) · 1 SOL -> Base " + outEth + usdTag + " · Winner: " + String(j.winner || b.provider) + " · Fee: " + feeTag + " · ETA: " + (b.etaSec || "fast") + "s · Preview only (POST /api/x402/bridge/quote for unsigned tx)";
        if (box) box.textContent = msg;
        pushTape("stacc", "req", "BRIDGE 200", String(j.winner || "dln") + " · " + outEth + " · " + ms + "ms");
        sendPulseBeacon("ui_cta", "", 0);
      } else {
        if (box) box.textContent = "BRIDGE PREVIEW HTTP " + r.status + " (" + ms + "ms) · " + String(j.error || "Upstream quote unavailable");
      }
    } catch (e) {
      if (box) box.textContent = "Bridge quote network error";
    }
  }
  async function runT22VerifyInstant(){
    var box = document.getElementById("hero-instant-out");
    var mint = "${X402_GENESIS_MINT}";
    if (box) { box.classList.add("open"); box.textContent = "T22 x402 VERIFY · reading HX402 " + mint.slice(0, 8) + ".. via bare-metal Solana RPC..."; }
    try {
      var t0 = performance.now();
      var r = await fetch("/api/x402/t22/" + mint, { cache: "no-store" });
      var ms = Math.round(performance.now() - t0);
      var j = await r.json();
      var sym = (j.tokenMetadata && j.tokenMetadata.symbol) ? j.tokenMetadata.symbol : mint.slice(0, 8);
      var accCnt = (j.spec && Array.isArray(j.spec.accepts)) ? j.spec.accepts.length : 0;
      var msg = "T22 VERIFY LIVE (" + ms + "ms) · " + sym + " · Slot #" + Number(j.slot || 0).toLocaleString() + " · Upstream: " + String(j.upstream || "solana") + " · doublemint v2: " + String(j.x402SettlementProgram || "HKiSnPXa..") + " · x402:v=2=" + String(Boolean(j.hasX402Spec)) + " (" + accCnt + " rails: USDC/toroSOL/SOL)";
      if (box) box.textContent = msg;
      pushTape("stacc", "req", "T22 200", sym + " · x402:v=2=" + String(Boolean(j.hasX402Spec)) + " · " + ms + "ms");
      sendPulseBeacon("ui_cta", "", 0);
    } catch (e) {
      if (box) box.textContent = "T22 verify network error";
    }
  }
  async function runArenaPreview(){
    if (arenaData) {
      renderArenaPreviewOut(computeLocalKellyPreview(arenaData, arenaCap, arenaRisk), arenaCap, arenaRisk, "0ms instant");
    }
    try {
      var r = await fetch("/api/x402/arena/preview?capitalUsd=" + encodeURIComponent(String(arenaCap)) + "&riskProfile=" + encodeURIComponent(arenaRisk), { cache: "no-store" });
      if (r.ok) {
        var j = await r.json();
        renderArenaPreviewOut(j, arenaCap, arenaRisk, "verified live");
      }
    } catch (e) {}
  }
  loadArenaLive();
  try {
    var initLens = new URLSearchParams(window.location.search).get("lens");
    if (initLens) setLens(initLens);
  } catch (e) {}

  document.addEventListener("click", function(ev){
    var lb = ev.target && ev.target.closest ? ev.target.closest(".lens-btn[data-lens]") : null;
    if (lb) {
      setLens(lb.getAttribute("data-lens"));
      return;
    }
    var lj = ev.target && ev.target.closest ? ev.target.closest("[data-lens-jump]") : null;
    if (lj) {
      setLens(lj.getAttribute("data-lens-jump"));
      return;
    }
    if (ev.target && ev.target.closest && (ev.target.closest("#hero-bridge-btn") || ev.target.closest('[data-action="bridge-quote"]'))) {
      runBridgeQuoteInstant();
      return;
    }
    if (ev.target && ev.target.closest && (ev.target.closest("#hero-t22-btn") || ev.target.closest('[data-action="t22-verify"]'))) {
      runT22VerifyInstant();
      return;
    }
    var ib = ev.target && ev.target.closest ? ev.target.closest("#inspect-402-btn") : null;
    if (ib) {
      var out = document.getElementById("schema-out");
      if (out) { out.classList.add("open"); out.textContent = "Probing POST /rpc for live 402 PAYMENT-REQUIRED..."; }
      fetch("/rpc", { method: "POST", headers: { "x-holosol-source": "stacc-probe" } })
        .then(function(r){
          var hdr = r.headers.get("payment-required") || "";
          var decoded = hdr ? JSON.parse(atob(hdr)) : {};
          if (out) out.textContent = "HTTP " + r.status + " · PAYMENT-REQUIRED (" + hdr.length + " B base64)\\n" + JSON.stringify({ resource: decoded.resource, bazaar: decoded.extensions && decoded.extensions.bazaar, acceptsCount: (decoded.accepts || []).length, firstAccept: (decoded.accepts || [])[0] }, null, 2);
        })
        .catch(function(){ if (out) out.textContent = "Probe failed"; });
      return;
    }
    var packBtn = ev.target && ev.target.closest ? ev.target.closest("#key-pack-pills .pack-pill[data-pack-usd]") : null;
    if (packBtn) {
      selectedPackUsd = Number(packBtn.getAttribute("data-pack-usd") || 29);
      renderSelectedPack();
      return;
    }
    var cp = ev.target && ev.target.closest ? ev.target.closest(".c-pill[data-chain]") : null;
    if (cp) {
      var slug = cp.getAttribute("data-chain");
      var cfg = CHAINS[slug];
      if (!cfg) return;
      document.querySelectorAll(".c-pill[data-chain]").forEach(function(el){ el.classList.toggle("active", el === cp); });
      var s1 = document.getElementById("s1-code"), b1 = document.getElementById("s1-btn");
      var s2 = document.getElementById("s2-code"), b2 = document.getElementById("s2-btn");
      var s3 = document.getElementById("s3-code"), b3 = document.getElementById("s3-btn");
      if (s1) s1.textContent = cfg.c1; if (b1) b1.setAttribute("data-copy", cfg.c1);
      if (s2) s2.textContent = cfg.c2; if (b2) b2.setAttribute("data-copy", cfg.c2);
      if (s3) s3.textContent = cfg.c3; if (b3) b3.setAttribute("data-copy", cfg.c3);
      return;
    }
    var acap = ev.target && ev.target.closest ? ev.target.closest(".c-pill[data-cap]") : null;
    if (acap) {
      arenaCap = Number(acap.getAttribute("data-cap") || 1000);
      document.querySelectorAll(".c-pill[data-cap]").forEach(function(el){ el.classList.toggle("active", el === acap); });
      var capTag = arenaCap >= 1000 ? "$" + Math.round(arenaCap / 1000) + "k" : "$" + arenaCap;
      setTxt("arena-alloc-btn", "RUN KELLY (" + capTag + ")");
      runArenaPreview();
      return;
    }
    var arisk = ev.target && ev.target.closest ? ev.target.closest(".c-pill[data-risk]") : null;
    if (arisk) {
      arenaRisk = arisk.getAttribute("data-risk") || "kelly";
      document.querySelectorAll(".c-pill[data-risk]").forEach(function(el){ el.classList.toggle("active", el === arisk); });
      runArenaPreview();
      return;
    }
    var abtn = ev.target && ev.target.closest ? ev.target.closest("#arena-alloc-btn") : null;
    if (abtn) {
      runArenaPreview();
      return;
    }
    var b = ev.target && ev.target.closest ? ev.target.closest(".copy-mini") : null;
    if (!b) return;
    var t = b.getAttribute("data-copy") || "";
    var origLbl = b.getAttribute("data-orig-lbl") || b.textContent || "Copy";
    b.setAttribute("data-orig-lbl", origLbl);
    if (navigator.clipboard) navigator.clipboard.writeText(t).catch(function(){});
    b.textContent = "Copied \\u2713";
    setTimeout(function(){ b.textContent = origLbl; }, 1200);
  });

  function sendPulseBeacon(kind, txSig, evBps){
    try {
      fetch("/pulse/api/ingest", {
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "https://holosol.xyz",
          kind: kind || "ui_cta",
          slot: Number((document.getElementById("sync-slot-pill") && document.getElementById("sync-slot-pill").textContent || "").replace(/[^0-9]/g, "")) || 0,
          evBps: evBps || 0,
          txSig: txSig || "",
          source: "outside"
        })
      }).catch(function(){});
    } catch (_) {}
  }

  function b64ToU8(b64){
    var bin = atob(b64), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function u8ToB58(bytes){
    var A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    var d = [0];
    for (var i = 0; i < bytes.length; i++) {
      var c = bytes[i];
      for (var j = 0; j < d.length; j++) { c += d[j] << 8; d[j] = c % 58; c = (c / 58) | 0; }
      while (c > 0) { d.push(c % 58); c = (c / 58) | 0; }
    }
    var out = "";
    for (var k = 0; k < bytes.length && bytes[k] === 0; k++) out += "1";
    for (var m = d.length - 1; m >= 0; m--) out += A[d[m]];
    return out;
  }

  var stdSolWallets = [];
  var eip6963Wallets = [];
  var activeConnectedWallet = null;

  function registerStdWallet(w){
    if (!w || !w.name || !w.features) return;
    if (!w.features["standard:connect"] || !w.features["solana:signAndSendTransaction"]) return;
    var key = String(w.name).toLowerCase();
    for (var i = 0; i < stdSolWallets.length; i++) {
      if (String(stdSolWallets[i].name).toLowerCase() === key) return;
    }
    stdSolWallets.push(w);
  }
  try {
    if (Array.isArray(navigator.wallets)) {
      for (var wi = 0; wi < navigator.wallets.length; wi++) registerStdWallet(navigator.wallets[wi]);
    }
    window.addEventListener("wallet-standard:register-wallet", function(ev){
      if (ev && typeof ev.detail === "function") {
        try { ev.detail({ register: function(){ for (var a = 0; a < arguments.length; a++) registerStdWallet(arguments[a]); } }); } catch (_) {}
      }
    });
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", {
      detail: { register: function(){ for (var a = 0; a < arguments.length; a++) registerStdWallet(arguments[a]); } }
    }));
  } catch (_) {}

  function registerEip6963(detail){
    if (!detail || !detail.info || !detail.provider) return;
    var id = String(detail.info.rdns || detail.info.name || "").toLowerCase();
    if (!id) return;
    for (var i = 0; i < eip6963Wallets.length; i++) {
      if (eip6963Wallets[i].id === id) return;
    }
    eip6963Wallets.push({
      id: id,
      kind: "evm",
      name: String(detail.info.name || id),
      icon: typeof detail.info.icon === "string" ? detail.info.icon : "",
      provider: detail.provider
    });
  }
  try {
    window.addEventListener("eip6963:announceProvider", function(ev){ if (ev && ev.detail) registerEip6963(ev.detail); });
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  } catch (_) {}

  function discoverSolanaWallets(){
    var out = [];
    var seenNames = {};
    var seenRefs = [];
    function addSol(entry){
      var key = String(entry.name || "").trim().toLowerCase();
      if (!key || seenNames[key]) return;
      if (entry.provider && seenRefs.indexOf(entry.provider) !== -1) return;
      seenNames[key] = true;
      if (entry.provider) seenRefs.push(entry.provider);
      out.push(entry);
    }
    for (var i = 0; i < stdSolWallets.length; i++) {
      var sw = stdSolWallets[i];
      addSol({ id: "std:" + String(sw.name).toLowerCase(), kind: "solana", isStandard: true, name: String(sw.name), icon: typeof sw.icon === "string" ? sw.icon : "", wallet: sw, provider: sw });
    }
    var legacy = [
      { name: "Backpack", prov: window.backpack && window.backpack.solana ? window.backpack.solana : (window.xnft && window.xnft.solana ? window.xnft.solana : null) },
      { name: "Brave Wallet", prov: window.braveSolana || null },
      { name: "Coinbase Wallet", prov: window.coinbaseSolana || null },
      { name: "Glow", prov: window.glowSolana || null },
      { name: "OKX Wallet", prov: window.okxwallet && window.okxwallet.solana ? window.okxwallet.solana : null },
      { name: "Phantom", prov: window.phantom && window.phantom.solana ? window.phantom.solana : null },
      { name: "Solflare", prov: window.solflare || null }
    ];
    for (var j = 0; j < legacy.length; j++) {
      if (legacy[j].prov && typeof legacy[j].prov.connect === "function") {
        addSol({ id: "sol:" + legacy[j].name.toLowerCase(), kind: "solana", isStandard: false, name: legacy[j].name, icon: "", provider: legacy[j].prov });
      }
    }
    if (window.solana && typeof window.solana.connect === "function" && seenRefs.indexOf(window.solana) === -1) {
      var gName = window.solana.isBackpack ? "Backpack" : window.solana.isSolflare ? "Solflare" : window.solana.isBraveWallet ? "Brave Wallet" : window.solana.isCoinbaseWallet ? "Coinbase Wallet" : window.solana.isPhantom ? "Phantom" : "Solana Wallet";
      addSol({ id: "sol:" + gName.toLowerCase(), kind: "solana", isStandard: false, name: gName, icon: "", provider: window.solana });
    }
    return out;
  }

  function discoverEvmWallets(){
    var out = eip6963Wallets.slice();
    var seenRefs = out.map(function(x){ return x.provider; });
    var seenNames = {};
    for (var i = 0; i < out.length; i++) seenNames[out[i].name.toLowerCase()] = true;
    var eth = window.ethereum;
    var list = eth && Array.isArray(eth.providers) && eth.providers.length ? eth.providers : (eth ? [eth] : []);
    for (var j = 0; j < list.length; j++) {
      var p = list[j];
      if (!p || typeof p.request !== "function" || seenRefs.indexOf(p) !== -1) continue;
      var nm = p.isRabby ? "Rabby Wallet" : p.isCoinbaseWallet ? "Coinbase Wallet" : p.isBraveWallet ? "Brave Wallet" : p.isBackpack ? "Backpack EVM" : p.isOkxWallet ? "OKX Wallet" : p.isRainbow ? "Rainbow" : p.isPhantom ? "Phantom EVM" : p.isMetaMask ? "MetaMask" : "EVM Wallet";
      if (seenNames[nm.toLowerCase()]) continue;
      seenNames[nm.toLowerCase()] = true;
      seenRefs.push(p);
      out.push({ id: "evm:" + nm.toLowerCase(), kind: "evm", name: nm, icon: "", provider: p });
    }
    return out;
  }

  function ensureWalletModal(){
    var m = document.getElementById("holo-wallet-modal");
    if (m) return m;
    m = document.createElement("div");
    m.id = "holo-wallet-modal";
    m.className = "wm-backdrop";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.setAttribute("aria-label", "Select Wallet");
    m.innerHTML = '<div class="wm-box"><div class="wm-head"><span class="wm-title">Connect Wallet</span><button type="button" class="wm-x" id="wm-close-btn">X</button></div><div class="wm-list" id="wm-list"></div><div class="wm-foot"><span id="wm-foot-note">Wallet Standard + EIP-6963</span><button type="button" class="wm-x" id="wm-disc-btn" style="display:none">Disconnect</button></div></div>';
    document.body.appendChild(m);
    m.addEventListener("click", function(ev){ if (ev.target === m) closeWalletModal(); });
    document.getElementById("wm-close-btn").addEventListener("click", closeWalletModal);
    document.getElementById("wm-disc-btn").addEventListener("click", function(){
      try { localStorage.removeItem("holosol_sol_wallet"); localStorage.removeItem("holosol_evm_wallet"); } catch (_) {}
      activeConnectedWallet = null;
      var pill = document.getElementById("wallet-switch-pill");
      if (pill) { pill.classList.remove("on"); pill.textContent = ""; }
      var btn = document.getElementById("wallet-unlock-btn");
      if (btn) btn.textContent = "Unlock $0.01 (Wallet) ->";
      closeWalletModal();
    });
    document.addEventListener("keydown", function(ev){ if (ev.key === "Escape") closeWalletModal(); });
    return m;
  }

  function closeWalletModal(){
    var m = document.getElementById("holo-wallet-modal");
    if (m) m.classList.remove("open");
  }

  function openWalletModal(wallets, onSelect, modalOpts){
    var m = ensureWalletModal();
    var titleEl = m.querySelector(".wm-title");
    if (titleEl) titleEl.textContent = (modalOpts && modalOpts.title) ? modalOpts.title : "Connect Wallet";
    var listEl = document.getElementById("wm-list");
    var discBtn = document.getElementById("wm-disc-btn");
    if (discBtn) discBtn.style.display = activeConnectedWallet ? "inline-block" : "none";
    listEl.innerHTML = "";
    var blinkUsd = (modalOpts && modalOpts.usd) ? Number(modalOpts.usd) : 0.01;
    var blinkAsset = (modalOpts && modalOpts.asset) ? String(modalOpts.asset) : "sol";
    var blinkAction = "https://holosol.xyz/api/actions/holosol-unlock?asset=" + encodeURIComponent(blinkAsset) + "&usd=" + encodeURIComponent(String(blinkUsd));
    if (wallets.length > 0) {
      for (var i = 0; i < wallets.length; i++) {
        (function(w){
          var b = document.createElement("button");
          b.type = "button";
          b.className = "wm-item";
          b.setAttribute("data-wallet-name", w.name);
          b.setAttribute("data-wallet-kind", w.kind);
          var ico = w.icon ? '<img class="wm-ico" src="' + esc(w.icon) + '" alt=""/>' : '<span class="wm-ico">' + esc(w.name.slice(0, 2).toUpperCase()) + '</span>';
          b.innerHTML = '<span class="wm-item-l">' + ico + '<span>' + esc(w.name) + '</span></span><span class="pill ' + (w.kind === "evm" ? "pill-cyan" : "") + '">' + (w.kind === "evm" ? "BASE USDC" : "SOLANA USDC") + '</span>';
          b.addEventListener("click", function(){ closeWalletModal(); onSelect(w); });
          listEl.appendChild(b);
        })(wallets[i]);
      }
    } else {
      var opts = [
        { name: "Dialect Blink ($" + blinkUsd + " " + blinkAsset.toUpperCase() + ")", tag: "1-TAP", href: "https://dial.to/?action=solana-action:" + encodeURIComponent(blinkAction) },
        { name: "Manual Transfer & Claim (/x402/claim)", tag: "ANY WALLET", href: "/x402/claim" },
        { name: "Backpack Wallet", tag: "SOL+EVM", href: "https://backpack.app/" },
        { name: "Solflare Wallet", tag: "SOLANA", href: "https://solflare.com/" },
        { name: "Rabby Wallet", tag: "EVM", href: "https://rabby.io/" },
        { name: "Coinbase Wallet", tag: "SOL+EVM", href: "https://www.coinbase.com/wallet" },
        { name: "Phantom Wallet", tag: "SOL+EVM", href: "https://phantom.app/" }
      ];
      for (var k = 0; k < opts.length; k++) {
        var a = document.createElement("a");
        a.className = "wm-item";
        a.href = opts[k].href;
        if (opts[k].href.indexOf("http") === 0) { a.target = "_blank"; a.rel = "noopener"; }
        a.innerHTML = '<span class="wm-item-l"><span class="wm-ico">' + esc(opts[k].name.slice(0, 2).toUpperCase()) + '</span><span>' + esc(opts[k].name) + '</span></span><span class="pill">' + esc(opts[k].tag) + '</span>';
        listEl.appendChild(a);
      }
      sendPulseBeacon("ui_cta", "", 0);
    }
    m.classList.add("open");
  }

  async function executeUsdcKeyPurchase(w, usd){
    var out = document.getElementById("key-minted-out");
    var btn = document.getElementById("buy-usdc-key-btn");
    var pill = document.getElementById("wallet-switch-pill");
    var setMsg = function(txt, isErr){
      if (!out) return;
      out.className = "key-minted open" + (isErr ? " err" : "");
      out.textContent = txt;
    };
    if (btn) btn.disabled = true;
    try {
      if (w.kind === "solana") {
        try { localStorage.setItem("holosol_sol_wallet", w.name); } catch (_) {}
        if (btn) btn.textContent = "Connecting " + w.name + "...";
        setMsg("1/3 Connecting " + w.name + " (Solana USDC)...");
        var pk = "";
        var stdAcc = null;
        if (w.isStandard && w.wallet) {
          var cRes = await w.wallet.features["standard:connect"].connect();
          stdAcc = (cRes && cRes.accounts && cRes.accounts[0]) || (w.wallet.accounts && w.wallet.accounts[0]);
          if (!stdAcc || !stdAcc.address) throw new Error("No account returned by " + w.name);
          pk = String(stdAcc.address);
        } else {
          var conn = await w.provider.connect();
          pk = (conn && conn.publicKey ? conn.publicKey : w.provider.publicKey).toString();
        }
        activeConnectedWallet = { kind: "solana", name: w.name, address: pk };
        if (pill) { pill.textContent = w.name + " · " + pk.slice(0, 4) + ".." + pk.slice(-4); pill.classList.add("on"); }
        setMsg("2/3 Building $" + usd + " USDC transfer to " + TREASURY_SOL_ADDR.slice(0, 8) + "..");
        var ar = await fetch("/api/actions/holosol-unlock?asset=usdc&usd=" + encodeURIComponent(String(usd)), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ account: pk })
        });
        var aj = await ar.json();
        if (!ar.ok || !aj.transaction) throw new Error(aj.message || aj.error || "USDC tx build failed");
        var bytes = b64ToU8(aj.transaction);
        if (btn) btn.textContent = "Approve $" + usd + " USDC in " + w.name + "...";
        setMsg("3/3 Approve single $" + usd + " USDC transfer in " + w.name + "...");
        var sig = "";
        if (w.isStandard && w.wallet) {
          var sRes = await w.wallet.features["solana:signAndSendTransaction"].signAndSendTransaction({ transaction: bytes, account: stdAcc, chain: "solana:mainnet" });
          var first = Array.isArray(sRes) ? sRes[0] : sRes;
          sig = first && first.signature ? (typeof first.signature === "string" ? first.signature : u8ToB58(first.signature)) : "";
        } else {
          var txObj = bytes;
          try {
            var w3 = await import("https://esm.sh/@solana/web3.js@1.98.0");
            txObj = w3.VersionedTransaction.deserialize(bytes);
          } catch (_) {}
          var sent = await w.provider.signAndSendTransaction(txObj);
          sig = typeof sent === "string" ? sent : (sent && sent.signature ? sent.signature : "");
        }
        if (!sig) throw new Error("No transaction signature returned");
        if (btn) btn.textContent = "Minting API Key...";
        var cj = await claimWithRetry("solana", sig, function(st){ setMsg(st); });
        sendPulseBeacon("x402_paid", sig, 0);
        renderMintedKey(cj, "solana", sig, w.name);
        pushTape("external", "paid", "KEY $" + usd + " USDC", pk.slice(0, 4) + ".." + pk.slice(-4) + " minted /s/<tok>");
      } else if (w.kind === "evm") {
        try { localStorage.setItem("holosol_evm_wallet", w.id); } catch (_) {}
        if (btn) btn.textContent = "Connecting " + w.name + "...";
        setMsg("1/3 Connecting " + w.name + " (Base USDC)...");
        var accs = await w.provider.request({ method: "eth_requestAccounts" });
        var from = accs && accs[0];
        if (!from) throw new Error("No EVM account returned by " + w.name);
        activeConnectedWallet = { kind: "evm", name: w.name, address: from };
        if (pill) { pill.textContent = w.name + " · " + from.slice(0, 6) + ".." + from.slice(-4); pill.classList.add("on"); }
        try {
          await w.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] });
        } catch (swErr) {
          if (swErr && swErr.code === 4902) {
            await w.provider.request({
              method: "wallet_addEthereumChain",
              params: [{
                chainId: "0x2105",
                chainName: "Base",
                nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
                rpcUrls: ["https://mainnet.base.org"],
                blockExplorerUrls: ["https://basescan.org"]
              }]
            });
          }
        }
        if (btn) btn.textContent = "Approve $" + usd + " Base USDC...";
        setMsg("2/3 Approve single $" + usd + " Base USDC transfer to " + TREASURY_EVM_ADDR.slice(0, 8) + ".. in " + w.name + "...");
        var dataHex = encodeErc20Transfer(TREASURY_EVM_ADDR, Math.round(usd * 1000000));
        var hash = await w.provider.request({
          method: "eth_sendTransaction",
          params: [{ from: from, to: BASE_USDC_CONTRACT, value: "0x0", data: dataHex }]
        });
        if (!hash) throw new Error("No Base transaction hash returned");
        if (btn) btn.textContent = "Minting API Key...";
        var cj2 = await claimWithRetry("base", hash, function(st){ setMsg(st); });
        sendPulseBeacon("x402_paid", hash, 0);
        renderMintedKey(cj2, "base", hash, w.name);
        pushTape("external", "paid", "KEY $" + usd + " BASE USDC", from.slice(0, 6) + ".." + from.slice(-4) + " minted /s/<tok>");
      }
    } catch (err) {
      setMsg(w.name + " USDC key flow: " + String(err && err.message ? err.message : err), true);
    } finally {
      if (btn) btn.disabled = false;
      renderSelectedPack();
    }
  }

  function runBuyUsdcKey(forceModal){
    var b = document.getElementById("buy-usdc-key-btn");
    if (b) { b.classList.add("btn-dopamine"); setTimeout(function(){ b.classList.remove("btn-dopamine"); }, 340); }
    var all = discoverSolanaWallets().concat(discoverEvmWallets());
    var usd = Number(selectedPackUsd || 29);
    if (!forceModal && all.length === 1) {
      executeUsdcKeyPurchase(all[0], usd);
      return;
    }
    openWalletModal(all, function(w){ executeUsdcKeyPurchase(w, usd); }, {
      title: "Pay $" + usd + " USDC (Solana or Base)",
      usd: usd,
      asset: "usdc"
    });
  }

  async function executeWalletUnlock(w){
    var box = document.getElementById("hero-instant-out");
    var btn = document.getElementById("wallet-unlock-btn");
    var pill = document.getElementById("wallet-switch-pill");
    if (box) box.classList.add("open");
    if (w.kind === "solana") {
      try { localStorage.setItem("holosol_sol_wallet", w.name); } catch (_) {}
      if (btn) btn.textContent = "Connecting " + w.name + "...";
      try {
        var pk = "";
        var stdAcc = null;
        if (w.isStandard && w.wallet) {
          var cRes = await w.wallet.features["standard:connect"].connect();
          stdAcc = (cRes && cRes.accounts && cRes.accounts[0]) || (w.wallet.accounts && w.wallet.accounts[0]);
          if (!stdAcc || !stdAcc.address) throw new Error("No account returned by " + w.name);
          pk = String(stdAcc.address);
        } else {
          var conn = await w.provider.connect();
          pk = (conn && conn.publicKey ? conn.publicKey : w.provider.publicKey).toString();
        }
        activeConnectedWallet = { kind: "solana", name: w.name, address: pk };
        if (pill) { pill.textContent = w.name + " · " + pk.slice(0, 4) + ".." + pk.slice(-4); pill.classList.add("on"); }
        if (box) box.textContent = w.name.toUpperCase() + " (" + pk.slice(0, 4) + ".." + pk.slice(-4) + ") · Building pre-simulated $0.01 SOL tx...";
        var ar = await fetch("/api/actions/holosol-unlock?asset=sol&usd=0.01", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ account: pk })
        });
        var aj = await ar.json();
        if (!ar.ok || !aj.transaction) throw new Error(aj.message || aj.error || "Tx build failed");
        var bytes = b64ToU8(aj.transaction);
        if (btn) btn.textContent = "Approve in " + w.name + "...";
        var sig = "";
        if (w.isStandard && w.wallet) {
          var sRes = await w.wallet.features["solana:signAndSendTransaction"].signAndSendTransaction({ transaction: bytes, account: stdAcc, chain: "solana:mainnet" });
          var first = Array.isArray(sRes) ? sRes[0] : sRes;
          sig = first && first.signature ? (typeof first.signature === "string" ? first.signature : u8ToB58(first.signature)) : "";
        } else {
          var txObj = bytes;
          try {
            var w3 = await import("https://esm.sh/@solana/web3.js@1.98.0");
            txObj = w3.VersionedTransaction.deserialize(bytes);
          } catch (_) {}
          var sent = await w.provider.signAndSendTransaction(txObj);
          sig = typeof sent === "string" ? sent : (sent && sent.signature ? sent.signature : "");
        }
        if (box) box.textContent = "CONFIRMED " + sig + " · Minting universal 14-chain /s/<token>...";
        var cr = await fetch("/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "solana", txSig: sig })
        });
        var cj = await cr.json();
        sendPulseBeacon("x402_paid", sig, 0);
        if (box) {
          box.innerHTML = "UNLOCKED LIVE (" + esc(w.name) + ") · " + pk.slice(0, 4) + ".." + pk.slice(-4) + " · <a href=\\"https://solscan.io/tx/" + encodeURIComponent(sig) + "\\" target=\\"_blank\\" rel=\\"noopener\\" style=\\"color:#52ffa8\\">Solscan Tx -&gt;</a> · RPC: " + esc(cj.rpcUrl || "https://holosol.xyz/s/<token>") + " · " + String(cj.creditsRemaining || 200) + " cr";
        }
        if (btn) btn.textContent = "Unlocked " + pk.slice(0, 4) + ".." + pk.slice(-4);
        pushTape("external", "paid", "WALLET 200", pk.slice(0, 4) + ".." + pk.slice(-4) + " unlocked 14-chain RPC");
        return;
      } catch (e) {
        if (box) box.textContent = w.name + " unlock error: " + String(e && e.message ? e.message : e);
        if (btn) btn.textContent = "Unlock $0.01 (Wallet) ->";
        return;
      }
    }
    if (w.kind === "evm") {
      try { localStorage.setItem("holosol_evm_wallet", w.id); } catch (_) {}
      if (btn) btn.textContent = "Connecting " + w.name + "...";
      try {
        var accs = await w.provider.request({ method: "eth_requestAccounts" });
        var from = accs[0];
        activeConnectedWallet = { kind: "evm", name: w.name, address: from };
        if (pill) { pill.textContent = w.name + " · " + from.slice(0, 6) + ".." + from.slice(-4); pill.classList.add("on"); }
        try { await w.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] }); } catch (_) {}
        if (btn) btn.textContent = "Approve Base ETH (" + w.name + ")...";
        var hash = await w.provider.request({ method: "eth_sendTransaction", params: [{ from: from, to: "${payToEvm}", value: "0x6280d617a00" }] });
        sendPulseBeacon("x402_paid", hash, 0);
        var cr2 = await fetch("/x402/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chain: "base", txHash: hash }) });
        var cj2 = await cr2.json();
        if (box) box.innerHTML = "UNLOCKED LIVE (" + esc(w.name) + " · BASE) · <a href=\\"https://basescan.org/tx/" + encodeURIComponent(hash) + "\\" target=\\"_blank\\" rel=\\"noopener\\" style=\\"color:#52ffa8\\">Basescan Tx -&gt;</a> · RPC: " + esc(cj2.rpcUrl || "/s/<token>");
        if (btn) btn.textContent = "Unlocked " + from.slice(0, 6) + ".." + from.slice(-4);
        return;
      } catch (e2) {
        if (box) box.textContent = w.name + " EVM unlock error: " + String(e2 && e2.message ? e2.message : e2);
        if (btn) btn.textContent = "Unlock $0.01 (Wallet) ->";
        return;
      }
    }
  }

  function runWalletUnlock(forceModal){
    var wBtn = document.getElementById("wallet-unlock-btn");
    if (wBtn) { wBtn.classList.add("btn-dopamine"); setTimeout(function(){ wBtn.classList.remove("btn-dopamine"); }, 360); }
    var all = discoverSolanaWallets().concat(discoverEvmWallets());
    if (forceModal === true) {
      openWalletModal(all, executeWalletUnlock);
      return;
    }
    var savedSol = "", savedEvm = "";
    try { savedSol = localStorage.getItem("holosol_sol_wallet") || ""; savedEvm = localStorage.getItem("holosol_evm_wallet") || ""; } catch (_) {}
    if (savedSol) {
      for (var i = 0; i < all.length; i++) {
        if (all[i].kind === "solana" && all[i].name.toLowerCase() === savedSol.toLowerCase()) { executeWalletUnlock(all[i]); return; }
      }
    }
    if (savedEvm) {
      for (var j = 0; j < all.length; j++) {
        if (all[j].kind === "evm" && all[j].id === savedEvm) { executeWalletUnlock(all[j]); return; }
      }
    }
    if (all.length === 1) {
      executeWalletUnlock(all[0]);
      return;
    }
    openWalletModal(all, executeWalletUnlock);
  }

  var walletBtn = document.getElementById("wallet-unlock-btn");
  if (walletBtn) walletBtn.addEventListener("click", function(){ runWalletUnlock(false); });
  var buyKeyBtn = document.getElementById("buy-usdc-key-btn");
  if (buyKeyBtn) buyKeyBtn.addEventListener("click", function(){ runBuyUsdcKey(false); });
  var walletSwitchPill = document.getElementById("wallet-switch-pill");
  if (walletSwitchPill) walletSwitchPill.addEventListener("click", function(){ runWalletUnlock(true); });

  var shareFlexBtn = document.getElementById("share-flex-btn");
  if (shareFlexBtn) {
    shareFlexBtn.addEventListener("click", function(){
      var slotTxt = (document.getElementById("sync-slot-pill") && document.getElementById("sync-slot-pill").textContent) || "LIVE";
      var navTxt = (document.getElementById("sync-toro-pill") && document.getElementById("sync-toro-pill").textContent) || "toroSOL";
      var flex = "Holosol 14-Chain Sovereign SuperRPC (" + slotTxt + " · " + navTxt + " · 13/13 origins · 10k getMultipleAccounts in 1.5s) -> https://holosol.xyz | Live Pulse: https://holosol.xyz/pulse";
      if (navigator.clipboard) navigator.clipboard.writeText(flex).catch(function(){});
      shareFlexBtn.textContent = "COPIED FLEX!";
      sendPulseBeacon("ui_cta", "", 0);
      setTimeout(function(){ shareFlexBtn.textContent = "SHARE FLEX"; }, 1400);
    });
  }

  var odoState = { slot: ${pmf.maxSlot}, nav: ${runtime.liveFeedback.toroSolNavSol || 0}, r402: ${pmf.external.challenges402PerHr || 0}, rps: ${heroRpsVal || 0}, ticks: 0 };
  var odoRaf = {};

  function rollMetric(key, elId, target, fmtFn, durMs){
    var el = document.getElementById(elId);
    if (!el || !isFinite(target) || target <= 0) return;
    var startVal = Number(odoState[key] || 0);
    if (!startVal || Math.abs(target - startVal) < 1e-9) {
      odoState[key] = target;
      el.textContent = fmtFn(target);
      return;
    }
    if (odoRaf[key]) cancelAnimationFrame(odoRaf[key]);
    var t0 = performance.now();
    var dur = durMs || 260;
    function step(now){
      var p = Math.min(1, (now - t0) / dur);
      var eased = 1 - Math.pow(1 - p, 3);
      var cur = startVal + (target - startVal) * eased;
      el.textContent = fmtFn(cur);
      if (p < 1) { odoRaf[key] = requestAnimationFrame(step); }
      else { odoState[key] = target; el.textContent = fmtFn(target); delete odoRaf[key]; }
    }
    odoRaf[key] = requestAnimationFrame(step);
  }

  function pulseEl(elId){
    var el = document.getElementById(elId);
    if (!el) return;
    el.classList.remove("flash-tick");
    void el.offsetWidth;
    el.classList.add("flash-tick");
  }

  var livePlayChips = [];
  function renderSocialChips(flashFirst){
    var sp = document.getElementById("social-plays");
    if (!sp) return;
    var chips = ['<a class="play-chip hot" href="https://starswar.holosol.xyz" target="_blank" rel="noopener">OUTSIDE #1 SLOT OPEN -&gt; CLAIM</a>'];
    livePlayChips.slice(0, 5).forEach(function(ev, idx){
      var who = esc(ev.player || ev.origin || "FLEET");
      var act = esc([ev.game, ev.action || ev.kind, ev.amount].filter(Boolean).join(" · "));
      var href = ev.txSig ? ("https://solscan.io/tx/" + encodeURIComponent(ev.txSig)) : (ev.origin && String(ev.origin).indexOf("https://") === 0 ? ev.origin : "/pulse");
      var cls = (flashFirst && idx === 0) ? "play-chip chip-new" : "play-chip";
      chips.push('<a class="' + cls + '" href="' + esc(href) + '" target="_blank" rel="noopener">' + who + (act ? ' · ' + act : '') + '</a>');
    });
    sp.innerHTML = chips.join("");
  }

  function prependLivePlay(ev){
    if (!ev || typeof ev !== "object") return;
    if (ev.event && typeof ev.event === "object") ev = ev.event;
    if (ev.play && typeof ev.play === "object") ev = ev.play;
    var cleanOrg = ev.origin ? String(ev.origin).replace("https://", "").replace("http://", "").split("/")[0] : "FLEET";
    var item = {
      player: ev.player || ev.badge || cleanOrg,
      game: ev.game || ev.kind || "",
      action: ev.action || (ev.txSig ? String(ev.txSig).slice(0, 8) + ".." : ""),
      amount: ev.amount || (ev.evBps ? "+" + ev.evBps + "bps" : ""),
      origin: ev.origin || "/pulse",
      txSig: ev.txSig || ""
    };
    livePlayChips.unshift(item);
    if (livePlayChips.length > 6) livePlayChips = livePlayChips.slice(0, 6);
    renderSocialChips(true);
    pulseEl("social-tape-bar");
  }

  function applyLoopPayload(d){
    if (!d) return;
    if (d.slot && Number(d.slot) > 0) {
      rollMetric("slot", "sync-slot-pill", Number(d.slot), function(v){ return "SLOT #" + Math.round(v).toLocaleString(); }, 260);
      var tb = document.getElementById("tip-badge");
      if (tb) tb.textContent = "TIP #" + Math.round(Number(d.slot)).toLocaleString();
      pulseEl("sync-slot-pill");
    }
    if (d.toroSolNavSol && Number(d.toroSolNavSol) > 0) {
      rollMetric("nav", "sync-toro-pill", Number(d.toroSolNavSol), function(v){ return "toroSOL " + v.toFixed(4) + " SOL"; }, 260);
    }
    if (d.live402PerHr != null && isFinite(Number(d.live402PerHr))) {
      rollMetric("r402", "sync-402-pill", Number(d.live402PerHr), function(v){ return fmtRate(v) + " 402/HR · $${p.effectiveCostPer1k.toFixed(2)}/1k"; }, 260);
    }
    if (d.rps != null && isFinite(Number(d.rps)) && Number(d.rps) > 0) {
      rollMetric("rps", "hero-rps", Number(d.rps), function(v){ return v.toFixed(1) + " RPS"; }, 260);
    }
    var oCnt = d.originsCount || d.syncCount || 0;
    if (oCnt > 0) {
      var liveN = Array.isArray(d.origins) ? d.origins.filter(function(o){ return o.x402Ok !== false; }).length : (d.originsLive || d.syncCount || oCnt);
      setTxt("sync-3way-pill", "3-WAY SYNC: " + liveN + "/" + oCnt + " ON-CHAIN <-> x402 <-> UI");
    }
    var plays = Array.isArray(d.recentPlays) && d.recentPlays.length > 0 ? d.recentPlays : (Array.isArray(d.recentEvents) ? d.recentEvents : []);
    if (plays.length > 0) {
      livePlayChips = plays.slice(0, 6);
      renderSocialChips(false);
    }
  }

  async function hydrateSocialAndLoop(){
    try {
      var r = await fetch("/pulse/api/loop", { cache: "no-store" });
      var d = r.ok ? await r.json() : null;
      if (!d) {
        var r2 = await fetch("/pulse/api/snapshot", { cache: "no-store" });
        if (r2.ok) {
          var s = await r2.json();
          var oc = s && s.onchain ? s.onchain : {};
          var pl = (s && s.players && Array.isArray(s.players.house)) ? s.players.house : [];
          d = {
            slot: oc.slot || (s.holosol && s.holosol.slot) || 0,
            toroSolNavSol: oc.toroSol ? oc.toroSol.navSol : null,
            originsCount: 14,
            originsLive: 14,
            recentPlays: pl.slice(0, 5).map(function(p){
              return { player: p.id || "P1", badge: "HOUSE", game: "toroSOL", action: Number(p.sol || 0).toFixed(3) + " SOL", origin: "https://holosol.xyz/pulse" };
            })
          };
        }
      }
      applyLoopPayload(d);
    } catch (_) {}
  }
  hydrateSocialAndLoop();

  var pulseEs = null;
  var sseRetryMs = 1500;
  var sseClosed = false;
  function connectPulseSse(){
    if (sseClosed || typeof EventSource === "undefined") return;
    try {
      if (pulseEs) { try { pulseEs.close(); } catch (_) {} }
      pulseEs = new EventSource("/pulse/sse");
      pulseEs.addEventListener("open", function(){
        sseRetryMs = 1500;
        setTxt("live-status", "LIVE SSE · 500ms");
      });
      pulseEs.addEventListener("snapshot", function(ev){
        try {
          var s = JSON.parse(ev.data);
          var oc = s && s.onchain ? s.onchain : {};
          applyLoopPayload({
            slot: s.slot || oc.slot || (s.holosol && s.holosol.slot) || 0,
            toroSolNavSol: s.toroSolNavSol || (oc.toroSol ? oc.toroSol.navSol : 0),
            live402PerHr: s.live402PerHr || (s.x402 ? s.x402.live402PerHr : null),
            rps: s.rps || (s.holosol ? s.holosol.rps : null),
            originsCount: s.originsCount || s.syncCount || 14,
            originsLive: s.syncCount || s.originsLive || 14,
            recentPlays: s.recentPlays || []
          });
        } catch (_) {}
      });
      pulseEs.addEventListener("tick", function(ev){
        try {
          var t = JSON.parse(ev.data);
          odoState.ticks += 1;
          window.__holosolSseTicks = odoState.ticks;
          setTxt("live-status", "LIVE SSE · 500ms");
          applyLoopPayload(t);
          pulseEl("fl-dot");
        } catch (_) {}
      });
      var seenPlayKey = "";
      var onLivePlayEvent = function(ev){
        try {
          var p = JSON.parse(ev.data);
          var rawEv = p && p.latestEvent ? p.latestEvent : (p && Array.isArray(p.newEvents) && p.newEvents.length > 0 ? p.newEvents[0] : (p && Array.isArray(p.recentPlays) && p.recentPlays.length > 0 ? p.recentPlays[0] : p));
          if (!rawEv || typeof rawEv !== "object") return;
          var pk = String(rawEv.id || rawEv.txSig || (rawEv.ts + ":" + (rawEv.origin || "") + ":" + (rawEv.kind || "")));
          if (pk && pk === seenPlayKey) return;
          seenPlayKey = pk;
          window.__holosolSsePlays = (window.__holosolSsePlays || 0) + 1;
          prependLivePlay(rawEv);
          if (p && p.slot) applyLoopPayload({ slot: p.slot, toroSolNavSol: p.toroSolNavSol, live402PerHr: p.live402PerHr });
        } catch (_) {}
      };
      pulseEs.addEventListener("play", onLivePlayEvent);
      pulseEs.addEventListener("loop", onLivePlayEvent);
      pulseEs.onerror = function(){
        try { pulseEs.close(); } catch (_) {}
        pulseEs = null;
        if (!sseClosed) {
          setTimeout(connectPulseSse, sseRetryMs);
          sseRetryMs = Math.min(8000, Math.round(sseRetryMs * 1.5));
        }
      };
    } catch (_) {}
  }
  connectPulseSse();
  window.addEventListener("beforeunload", function(){ sseClosed = true; if (pulseEs) { try { pulseEs.close(); } catch (_) {} } });
  window.addEventListener("pagehide", function(){ sseClosed = true; if (pulseEs) { try { pulseEs.close(); } catch (_) {} } });

  var copyBtn = document.getElementById("copy-rpc-btn");
  if (copyBtn) {
    copyBtn.addEventListener("click", function(){
      if (navigator.clipboard) navigator.clipboard.writeText("https://rpc.holosol.xyz").catch(function(){});
      copyBtn.textContent = "Copied \\u2713";
      pushTape("stacc", "req", "COPIED", "https://rpc.holosol.xyz");
      sendPulseBeacon("ui_cta", "", 0);
      setTimeout(function(){ copyBtn.textContent = "Copy RPC URL"; }, 1300);
    });
  }

  var probeInFlight = false;
  async function runLiveProbe(kind, triggerBtn, resetLabel){
    if (probeInFlight) return;
    probeInFlight = true;
    if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.textContent = "Quoting..."; }
    try {
      var endpoint = "/rpc";
      var label = "402 500-KEY";
      var bodyObj;
      if (kind === "gma") {
        var keys = []; for (var i = 0; i < 500; i++) keys.push("11111111111111111111111111111111");
        bodyObj = { jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [keys] };
      } else if (kind === "gss") {
        var sigs = []; for (var j = 0; j < 1000; j++) sigs.push("5".repeat(64));
        label = "402 gSS 1k";
        bodyObj = { jsonrpc: "2.0", id: 2, method: "getSignatureStatuses", params: [sigs] };
      } else if (kind === "gsfa") {
        label = "402 gSFA 3.5k";
        bodyObj = { jsonrpc: "2.0", id: 3, method: "getSignaturesForAddress", params: ["11111111111111111111111111111111", { limit: 3500 }] };
      } else if (kind === "blocks") {
        label = "402 BLOCKS 1.2M";
        bodyObj = { jsonrpc: "2.0", id: 4, method: "getBlocks", params: [100, 1200099] };
      } else if (kind === "logs") {
        endpoint = "/evm/base";
        label = "402 LOGS 25k";
        bodyObj = { jsonrpc: "2.0", id: 5, method: "eth_getLogs", params: [{ fromBlock: "0x1000000", toBlock: "0x10061a7" }] };
      } else {
        label = "402 BATCH 10";
        bodyObj = []; for (var b = 0; b < 10; b++) bodyObj.push({ jsonrpc: "2.0", id: b + 1, method: "getSlot", params: [] });
      }
      var t0 = performance.now();
      var r = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-holosol-source": "stacc-probe" },
        body: JSON.stringify(bodyObj)
      });
      var ms = Math.round(performance.now() - t0);
      var j = await r.json();
      var d = j && j.error && j.error.data ? j.error.data : {};
      var summary = "402 · " + d.creditsRequired + " cr · $" + Number(d.feePerCallUsd || 0).toFixed(5) + " · " + ms + "ms";
      pushTape("stacc", "402", label, summary + " · " + Number(d.methodUsageMult || 1).toFixed(2) + "x");
      sendPulseBeacon("x402_402", "", 0);
      if (triggerBtn) {
        triggerBtn.textContent = summary;
        triggerBtn.classList.add("flashed");
        setTimeout(function(){
          triggerBtn.textContent = resetLabel;
          triggerBtn.classList.remove("flashed");
          triggerBtn.disabled = false;
          probeInFlight = false;
        }, 2500);
        return;
      }
    } catch (e) {
      pushTape("stacc", "bad", "PROBE ERR", "network error");
    }
    if (triggerBtn) { triggerBtn.textContent = resetLabel; triggerBtn.disabled = false; }
    probeInFlight = false;
  }

  var fireBtn = document.getElementById("fire-500-btn");
  if (fireBtn) {
    fireBtn.addEventListener("click", function(){ runLiveProbe("gma", fireBtn, "Fire 500-Key 402"); });
  }
  var x402CardProbeBtn = document.getElementById("x402-probe-card-btn");
  if (x402CardProbeBtn) {
    x402CardProbeBtn.addEventListener("click", function(){ runLiveProbe("gma", x402CardProbeBtn, "Fire 500-Key 402"); });
  }
  document.addEventListener("click", function(ev){
    var chip = ev.target && ev.target.closest ? ev.target.closest(".u-chip[data-probe]") : null;
    if (!chip) return;
    var orig = chip.getAttribute("data-orig") || chip.textContent;
    chip.setAttribute("data-orig", orig);
    runLiveProbe(chip.getAttribute("data-probe"), chip, orig);
  });

  var prev = null;
  var stopped = false;
  var activeAc = null;
  var pollTimer = null;

  async function pollLoop(){
    if (stopped) return;
    activeAc = new AbortController();
    try {
      var res = await fetch("/api/fleet-stats", { cache: "no-store", signal: activeAc.signal });
      if (!res.ok) return;
      var d = await res.json();
      var p = d.pricing || {}, pmf = d.pmf || {}, ext = pmf.external || {}, st = pmf.stacc || {};
      var now = Date.now();

      var dot = document.getElementById("fl-dot");
      if (dot) dot.className = "dot" + (d.nodesHealthy > 0 ? "" : " bad");
      setTxt("live-status", "LIVE · " + d.nodesHealthy + "/" + d.nodesActive + " ACTIVE");
      setTxt("tip-badge", "TIP #" + Number(pmf.maxSlot || 0).toLocaleString());
      if (Number(pmf.maxSlot || 0) > 0) setTxt("sync-slot-pill", "SLOT #" + Number(pmf.maxSlot || 0).toLocaleString());
      setTxt("sync-402-pill", (Number(ext.challenges402PerHr || 0) >= 1000 ? (Number(ext.challenges402PerHr) / 1000).toFixed(1) + "k" : Math.round(Number(ext.challenges402PerHr || 0)).toLocaleString()) + " 402/HR · $" + Number(p.effectiveCostPer1k || 0).toFixed(2) + "/1k");
      var hRps = Math.max(Number(pmf.liveRps || 0), Number(st.sustainedRps || st.rps || 0) + Number(ext.challenges402Rps || 0));
      setTxt("hero-rps", hRps.toFixed(1) + " RPS");
      if (Array.isArray(d.nodes)) {
        var evmSyncedSum = d.nodes.reduce(function(a, x){ return a + Number(x.evmChainsSynced || 0); }, 0);
        if (evmSyncedSum >= 13) setTxt("hero-sov", "14/14 SOVEREIGN · 100% LOCAL E8");
      }

      if (prev) {
        var dExtPaid = Math.max(0, Number(ext.paidCalls || 0) - prev.extPaid);
        var dExt402 = Math.max(0, Number(ext.challenges402 || 0) - prev.ext402);
        var dStReqs = Math.max(0, Number(st.reqs || 0) - prev.stReqs);
        var dSlot = Math.max(0, Number(pmf.maxSlot || 0) - prev.slot);
        if (dExtPaid > 0) pushTape("ext", "paid", "+" + dExtPaid + " PAID 200", "Ext $" + Number(ext.revUsdPerHr || 0).toFixed(4) + "/hr");
        if (dExt402 > 0) pushTape("ext", "402", "+" + dExt402 + " x402 402", "$" + Number(p.liveUsdPerCredit || 0).toFixed(6) + "/cr");
        if (dStReqs > 0) pushTape("stacc", "req", "+" + dStReqs + " FLEET", Number(st.rps || 0).toFixed(2) + " RPS · dogfood");
        if (dSlot > 0) pushTape("stacc", "slot", "SLOT +" + dSlot, "#" + Number(pmf.maxSlot || 0).toLocaleString());
      }
      if (Array.isArray(d.recentEvents) && d.recentEvents.length > 0) {
        var localProbes = tape.filter(function(e){ return e._local; }).slice(0, 4);
        tape = localProbes.concat(d.recentEvents.slice(0, 14 - localProbes.length));
        var el0 = document.getElementById("activity-tape");
        if (el0) el0.innerHTML = tape.map(function(e){ var bCls = e.bucket === "ext" ? "" : "warn"; var bTxt = e.bucket === "ext" ? "EXT" : "STACC"; return '<div class="tape-row"><span class="mut">' + esc(e.ts) + '</span> <span class="pill ' + bCls + '">' + bTxt + '</span> <span class="pill ' + (e.kind === "402" ? "warn" : "") + '">' + esc(e.label) + '</span> <span>' + esc(e.detail) + '</span></div>'; }).join("");
      }
      prev = { ts: now, extPaid: Number(ext.paidCalls || 0), ext402: Number(ext.challenges402 || 0), stReqs: Number(st.reqs || 0), slot: Number(pmf.maxSlot || 0) };

      var fn = d.funnel || {}, fnE = fn.external || {}, fnR = fn.ratesPerHr || {};
      var wm = Number(fnR.windowMinutes || 15);
      setTxt("ext-cov-pill", Number(ext.coveragePct || 0).toFixed(1) + "% OF $" + Number(pmf.liveBurnUsdPerHr || 0).toFixed(2) + "/HR BURN");
      setTxt("ext-rev", "$" + Number(ext.revUsdPerHr || 0).toFixed(4));
      setTxt("ext-settled", "Proj $" + Number(ext.projected24hUsd || 0).toFixed(2) + "/24h · " + Number(ext.coveragePct || 0).toFixed(1) + "%");
      setTxt("ext-402", fmtRate(ext.challenges402PerHr) + "/hr");
      setTxt("ext-reqs", Number(ext.challenges402Rps || 0).toFixed(2) + " RPS · " + wm + "m");
      setTxt("ext-paid", fmtRate(ext.paidCallsPerHr) + "/hr");
      setTxt("ext-conv", Number(ext.convPct || 0).toFixed(1) + "% conv · $" + Number(p.effectiveCostPer1k || 0).toFixed(2) + "/1k");
      setTxt("ext-uniq", Number(ext.activeCallersPerHr || ext.uniqueCallers || 0).toLocaleString());
      setTxt("k-1k", "60m distinct · salted");

      setTxt("st-reqs", fmtRate(st.reqsPerHr) + "/hr");
      setTxt("st-rps", Number(st.sustainedRps || st.rps || 0).toFixed(1) + " RPS · " + fmtRate(st.projected24hReqs) + "/24h");
      setTxt("st-onchain-pill", "ON-CHAIN " + Number(st.settledCalls || 0) + " TX · $" + Number(st.paidUsd || 0).toFixed(4) + " USDC");
      setTxt("k-burn", "$" + Number(pmf.liveBurnUsdPerHr || 0).toFixed(3) + "/h");
      setTxt("k-burn-sub", "€" + Number(pmf.cherryBurnEurPerHr || 0).toFixed(3) + "/h · " + (pmf.cherryRunwayDays || 0) + "d");
      if (Array.isArray(st.activeApps)) {
        setTxt("st-apps-cnt", String(st.activeApps.length));
        setTxt("st-apps", st.activeApps.slice(0, 3).join(", "));
      }
      setTxt("st-be-hr", fmtRate(st.breakEvenPaidPerHr) + "/hr");
      setTxt("st-be-rps", Number(st.breakEvenRps || pmf.activeBreakEvenRps || 0).toFixed(2) + " RPS for €" + Number(pmf.cherryBurnEurPerHr || 0).toFixed(3) + "/h");

      var fp = d.ftlProof || {};
      setTxt("ftl-dexs", Number(fp.filterPrograms || 37) + " DEXS");
      setTxt("ftl-ev-hr", Number(fp.eventsPerHr || 0) > 0 ? fmtRate(fp.eventsPerHr) + " ev/hr" : "live feed");
      setTxt("ftl-mib-hr", Number(fp.mibPerHr || 0) > 0 ? Number(fp.mibPerHr).toFixed(1) + " MiB/hr" : (Number(fp.msgsPerHr || 0) > 0 ? fmtRate(fp.msgsPerHr) + " msgs/hr" : "live WSS"));
      setTxt("ftl-rpc-hr", Number(fp.ftlRpcPerHr || 0) > 0 ? fmtRate(fp.ftlRpcPerHr) + " RPC/hr" : "DAS + WSS");
      var fvEl = document.getElementById("ftl-vs-pill");
      if (fvEl) {
        fvEl.textContent = "$0 INCR vs $" + Number(fp.incumbentUsdPerMo || 746).toLocaleString() + "/mo INCUMBENT (live rate)";
        if (fp.incumbentFormula) fvEl.setAttribute("title", fp.incumbentFormula);
      }

      setTxt("fn-summary", "402->ATT " + Number(fnE.pct402ToAttempt || 0).toFixed(1) + "% · ATT->200 " + Number(fnE.pctAttemptTo200 || 0).toFixed(1) + "% · REPEAT " + Number(fnE.repeat_callers || 0));
      setTxt("fn-disc", fmtRate(fnR.discoveredPerHr) + "/hr");
      setTxt("fn-disc-sub", Number(fnE.discovered || 0).toLocaleString() + " in " + wm + "m");
      setTxt("fn-402", fmtRate(fnR.challenged402PerHr) + "/hr");
      setTxt("fn-402-sub", Number(fnE.challenged_402 || 0).toLocaleString() + " · " + Number(fnE.no_retry_after_402 || 0) + " no-retry");
      setTxt("fn-att", fmtRate(fnR.attemptedPaymentPerHr) + "/hr");
      setTxt("fn-att-sub", Number(fnE.attempted_payment || 0).toLocaleString() + " · " + Number(fnE.pct402ToAttempt || 0).toFixed(1) + "% of 402");
      setTxt("fn-vf", fmtRate(Number(fnR.verifyFailedPerHr || 0) + Number(fnR.settleFailedPerHr || 0)) + "/hr");
      setTxt("fn-vf-sub", Number(fnE.verify_failed || 0) + " ver · " + Number(fnE.settle_failed || 0) + " set");
      setTxt("fn-200", fmtRate(fnR.settled200PerHr) + "/hr");
      setTxt("fn-200-sub", Number(fnE.settled_200 || 0).toLocaleString() + " · " + Number(fnE.pct402To200 || 0).toFixed(1) + "% conv");
      var dfEl = document.getElementById("fn-dropoffs");
      if (dfEl && Array.isArray(fn.dropoffs)) {
        dfEl.innerHTML = fn.dropoffs.length > 0
          ? fn.dropoffs.slice(0, 5).map(function(x){ var c = (x.stage === "verify_failed" || x.stage === "settle_failed") ? "bad" : "warn"; return '<span class="pill ' + c + '" title="' + esc((x.sampleMethod || "") + " · " + (x.sampleUa || "")) + '">' + esc(x.reason) + ' (' + Number(x.count || 0) + ')</span>'; }).join("")
          : '<span class="pill">0 DROP-OFFS</span>';
      }

      setTxt("pmf-be-rps", Number(pmf.activeBreakEvenRps || 0).toFixed(2) + " RPS");
      setTxt("pmf-detail", "$" + Number(ext.revUsdPerHr || 0).toFixed(4) + " / $" + Number(pmf.liveBurnUsdPerHr || 0).toFixed(3) + " per hr (" + Number(ext.coveragePct || 0).toFixed(1) + "%)");
      var fill = document.getElementById("pmf-fill");
      if (fill) fill.style.width = Math.max(Number(ext.coveragePct || 0), 1) + "%";
      setTxt("tape-meta", "2s poll · " + new Date().toISOString().slice(11, 19) + " UTC");

      var mt = document.getElementById("methods-tbody");
      if (mt && Array.isArray(d.methodFees)) {
        mt.innerHTML = d.methodFees.map(function(m){
          return '<tr><td><b>' + esc(m.label) + '</b></td><td class="num">' + Number(m.callsPerMin || 0).toFixed(1) + '/m</td><td class="num hi">$' + Number(m.feePerCallUsd || 0).toFixed(5) + '</td><td class="num"><span class="pill ' + (Number(m.methodUsageMult || 1) > 1.05 ? 'warn' : '') + '">' + Number(m.methodUsageMult || 1).toFixed(2) + 'x</span></td><td class="num mut">' + Number(m.credits || 0) + ' cr</td></tr>';
        }).join("");
      }

      var fg = document.getElementById("fleet-grid");
      if (fg && Array.isArray(d.nodes)) {
        var allFleetNodes = d.nodes.concat(Array.isArray(d.standbyNodes) ? d.standbyNodes : []);
        fg.innerHTML = allFleetNodes.map(function(n){
          if (n.mode === "standby") {
            return '<div class="node-card"><div class="node-top"><b>' + esc(n.name) + ' <span class="mut">' + esc(n.region) + '</span></b><span class="pill warn">STANDBY</span></div><div class="node-metrics"><span>State <b class="warn-t">READY · COLD</b></span><span>Trigger <b>100% BE</b></span><span>Burn <b>$0.000/hr</b></span></div></div>';
          }
          var cls = n.status === "LIVE" ? "" : (n.status === "DEGRADED" ? "bad" : "warn");
          var rw = n.runwayDays != null ? " · " + n.runwayDays + "d" : "";
          var flt = Number(n.fleetReqs || 0) > 0 ? '<span>Fleet <b class="hi">' + Number(n.fleetRps || 0).toFixed(1) + ' RPS</b></span>' : '';
          var evmT = Number(n.evmChainsSynced || 0) > 0 ? '<span>EVM <b class="hi">' + Number(n.evmChainsSynced) + ' E8 · ' + Math.round(Number(n.evmLocalHitRatePct || 100)) + '%</b></span>' : '';
          var dsk = (n.diskFreeGib != null && Number(n.diskFreeGib) > 0) ? '<span>Disk <b class="' + (n.diskEmergency ? 'warn-t' : 'hi') + '">' + Math.round(Number(n.diskFreeGib)) + 'G free</b></span>' : '';
          return '<div class="node-card"><div class="node-top"><b>' + esc(n.name) + ' <span class="mut">' + esc(n.region) + '</span></b><span class="pill ' + cls + '">' + esc(n.status) + '</span></div><div class="node-metrics"><span>Tip <b class="hi">' + (n.slot > 0 ? '#' + Number(n.slot).toLocaleString() : 'syncing') + '</b></span><span>RTT <b>' + (n.rttMs > 0 ? n.rttMs + 'ms' : 'syncing') + '</b></span><span>Reqs <b>' + Number(n.httpRequests || 0).toLocaleString() + '</b></span><span>402s <b>' + Number(n.x402Challenges || 0).toLocaleString() + '</b></span>' + evmT + flt + dsk + '<span>Rev <b class="hi">$' + Number(n.settledUsd || 0).toFixed(4) + '</b></span><span>Burn <b class="warn-t">$' + Number(n.hourlyBurnUsd || 0).toFixed(3) + '/hr</b>' + rw + '</span></div></div>';
        }).join("");
      }
      if (p && Number(p.liveUsdPerCredit) > 0) {
        for (var pi = 0; pi < PREPAID_PACKS.length; pi++) {
          var crNew = Math.max(1, Math.floor(PREPAID_PACKS[pi].usd / Number(p.liveUsdPerCredit)));
          PREPAID_PACKS[pi].credits = crNew;
          PREPAID_PACKS[pi].standardReads = Math.floor(crNew / 2);
          PREPAID_PACKS[pi].streamGb = Number((crNew / 16000).toFixed(2));
        }
        renderSelectedPack();
      }
    } catch (e) {
    } finally {
      activeAc = null;
      if (!stopped) pollTimer = setTimeout(pollLoop, 15000);
    }
  }

  async function runStripeCheckout(){
    var pk = getSelectedPack() || { id: "pro", usd: 29 };
    var btn = document.getElementById("buy-stripe-key-btn");
    var out = document.getElementById("key-minted-out");
    if (btn) { btn.disabled = true; btn.textContent = "Opening Stripe Checkout ($" + pk.usd + ")..."; }
    if (out) { out.className = "key-minted open"; out.textContent = "Creating live Stripe Checkout session ($" + pk.usd + ")..."; }
    try {
      var r = await fetch("/api/stripe/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ packId: pk.id, usd: pk.usd })
      });
      var j = await r.json();
      if (!r.ok || !j.url) throw new Error(j.error || "Stripe checkout failed");
      window.location.href = j.url;
    } catch (e) {
      if (out) { out.className = "key-minted open err"; out.textContent = "Stripe checkout error: " + String(e && e.message ? e.message : e); }
      if (btn) { btn.disabled = false; renderSelectedPack(); }
    }
  }
  var stripeBtnEl = document.getElementById("buy-stripe-key-btn");
  if (stripeBtnEl) stripeBtnEl.addEventListener("click", runStripeCheckout);
  var trialBtnEl = document.getElementById("claim-trial-key-btn");
  if (trialBtnEl) {
    trialBtnEl.addEventListener("click", async function(){
      var out = document.getElementById("key-minted-out");
      trialBtnEl.disabled = true;
      var origLabel = trialBtnEl.textContent;
      trialBtnEl.textContent = "Minting 50 free calls...";
      if (out) { out.className = "key-minted open"; out.textContent = "Issuing 24h free starter key (100 cr = 50 RPC or aichat calls)..."; }
      try {
        var r = await fetch("/api/trial-key", { method: "POST" });
        var j = await r.json();
        if (!r.ok || !j.ok || !j.sessionUrl) throw new Error(j.error || "Trial key unavailable");
        if (out) {
          out.className = "key-minted open";
          out.innerHTML =
            "<div><b>50 FREE CALLS READY (" + Number(j.creditsRemaining || 0) + " cr · 24h TTL)</b></div>" +
            "<div class=\\"mint-url\\"><code>" + j.sessionUrl + "</code></div>" +
            "<div class=\\"mint-url\\"><code>curl -s -X POST " + j.sessionUrl + " -H 'Content-Type: application/json' -d '{\\"jsonrpc\\":\\"2.0\\",\\"id\\":1,\\"method\\":\\"getSlot\\",\\"params\\":[]}'</code></div>";
        }
      } catch (e) {
        if (out) { out.className = "key-minted open err"; out.textContent = "Free trial key: " + String(e && e.message ? e.message : e); }
      } finally {
        trialBtnEl.disabled = false;
        trialBtnEl.textContent = origLabel;
      }
    });
  }
  var keyFormEl = document.getElementById("holosol-key-form");
  if (keyFormEl) keyFormEl.addEventListener("submit", function(ev){ ev.preventDefault(); runStripeCheckout(); });

  try {
    var qsSid = new URLSearchParams(window.location.search).get("session_id");
    if (qsSid && /^cs_(live|test)_[A-Za-z0-9_]{8,140}$/.test(qsSid)) {
      var outEl = document.getElementById("key-minted-out");
      if (outEl) { outEl.className = "key-minted open"; outEl.textContent = "Verifying Stripe payment and minting universal 14-chain /s/<key>..."; }
      fetch("/api/stripe/claim?session_id=" + encodeURIComponent(qsSid))
        .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
        .then(function(res){
          if (res.ok && res.j && res.j.ok) {
            renderMintedKey(res.j, "stripe", qsSid, "Stripe");
          } else if (outEl) {
            outEl.className = "key-minted open err";
            outEl.textContent = "Stripe claim: " + String((res.j && res.j.error) || "Payment pending");
          }
        })
        .catch(function(err){
          if (outEl) { outEl.className = "key-minted open err"; outEl.textContent = "Stripe claim error: " + String(err); }
        });
    }
  } catch (_) {}

  try {
    var mc = document.modelContext || navigator.modelContext;
    if (mc && typeof mc.registerTool === "function") {
      mc.registerTool({
        name: "holosol_get_pricing",
        description: "Fetch live Holosol 14-chain SuperRPC pricing and $1/$9/$29/$99 prepaid key packs.",
        inputSchema: { type: "object", properties: {} },
        execute: async function(){ var r = await fetch("/pricing", { headers: { accept: "application/json" } }); return r.json(); }
      });
      mc.registerTool({
        name: "holosol_create_stripe_checkout",
        description: "Create a live Stripe Checkout URL for a prepaid Holosol API key pack (try/$1, starter/$9, pro/$29, scale/$99).",
        inputSchema: { type: "object", properties: { packId: { type: "string", enum: ["try", "starter", "pro", "scale"] } } },
        execute: async function(args){ var r = await fetch("/api/stripe/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packId: (args && args.packId) || "pro" }) }); return r.json(); }
      });
    }
  } catch (_) {}

  window.addEventListener("pagehide", function(){
    stopped = true;
    if (pollTimer) clearTimeout(pollTimer);
    if (activeAc) activeAc.abort();
  });

  pollTimer = setTimeout(pollLoop, 15000);
})();
</script>
</body>
</html>`;
}

const arenaCache = createArenaCacheState();

function buildArenaNativeContext(env: Env): HolosolNativeArenaContext {
  const activeBurn = getActiveBurnUsdPerHr(env);
  const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
  const chi1Node = lastFleetSample?.payload.nodes.find((n) => n.name === "holosol-chi-1");
  return {
    pricing,
    chi1Slot: chi1Node?.slot ?? lastFleetSample?.payload.pmf.maxSlot ?? 0,
    chi1Healthy: chi1Node ? chi1Node.status === "LIVE" : true,
    ftlIncumbentSavedUsdPerMo: lastFleetSample?.payload.ftlProof.incumbentUsdPerMo ?? 746,
  };
}

async function getLiveArenaSnapshot(env: Env, forceFresh = false) {
  const nowMs = Date.now();
  const ctxObj = buildArenaNativeContext(env);
  const edgeCache = getWorkerEdgeCache();

  const applyArenaToRuntime = (snap: Awaited<ReturnType<typeof fetchArenaSnapshot>>, tsMs: number) => {
    const wares = buildDynamicWaresPayload(snap, ctxObj, "solana", tsMs, runtime.metrics.x402Challenges);
    arenaCache.snapshot = snap;
    arenaCache.snapshotAtMs = tsMs;
    arenaCache.wares = wares;
    arenaCache.waresAtMs = tsMs;
    runtime.waresSnapshot = wares as unknown as Record<string, unknown>;
    runtime.waresTopEvHeader = wares.topEvHeader;
    runtime.liveFeedback.originsCount = snap.originsCount;
    runtime.liveFeedback.originsLive = snap.productsLive;
    if (snap.toroSolNavSol && snap.toroSolNavSol > 0) {
      runtime.liveFeedback.toroSolNavSol = snap.toroSolNavSol;
    }
    runtime.liveFeedback.updatedAt = snap.updatedAt;
    return { snap, wares, ctxObj };
  };

  if (!forceFresh && arenaCache.snapshot && nowMs - arenaCache.snapshotAtMs < ARENA_CACHE_TTL_MS) {
    return applyArenaToRuntime(arenaCache.snapshot, arenaCache.snapshotAtMs);
  }

  if (env.HOLOSOL_TELEMETRY_KV) {
    if (!forceFresh && edgeCache) {
      try {
        const hit = await edgeCache.match(EDGE_ARENA_CACHE_URL);
        if (hit) {
          const cached = (await hit.json()) as { savedAtMs?: number; snap?: Awaited<ReturnType<typeof fetchArenaSnapshot>> };
          if (cached?.snap && typeof cached.savedAtMs === "number" && nowMs - cached.savedAtMs < ARENA_CACHE_TTL_MS) {
            return applyArenaToRuntime(cached.snap, cached.savedAtMs);
          }
        }
      } catch {
        // ignore edge cache read errors
      }
    }
    try {
      const [rawSnap, rawLock] = await Promise.all([
        env.HOLOSOL_TELEMETRY_KV.get(ARENA_KV_SNAP_KEY),
        env.HOLOSOL_TELEMETRY_KV.get(ARENA_KV_LOCK_KEY),
      ]);
      if (rawSnap) {
        const parsed = JSON.parse(rawSnap) as { savedAtMs?: number; snap?: Awaited<ReturnType<typeof fetchArenaSnapshot>> };
        const ageMs = typeof parsed?.savedAtMs === "number" ? nowMs - parsed.savedAtMs : Number.POSITIVE_INFINITY;
        // Circuit breaker: serve shared KV snapshot when < 60s old OR while another isolate holds the 60s refresh lock
        if (parsed?.snap && ((!forceFresh && ageMs < ARENA_CACHE_TTL_MS) || (Boolean(rawLock) && ageMs < 5 * 60_000))) {
          if (edgeCache) {
            await edgeCache
              .put(
                EDGE_ARENA_CACHE_URL,
                new Response(rawSnap, {
                  headers: { "content-type": "application/json", "cache-control": "public, max-age=30" },
                })
              )
              .catch(() => {});
          }
          return applyArenaToRuntime(parsed.snap, parsed.savedAtMs!);
        }
      }
      await env.HOLOSOL_TELEMETRY_KV.put(ARENA_KV_LOCK_KEY, String(nowMs), { expirationTtl: 60 }).catch(() => {});
    } catch {
      // fall through to single live refresh
    }
  }

  const snap = await fetchArenaSnapshot(arenaCache, ctxObj, { forceFresh });
  const res = applyArenaToRuntime(snap, nowMs);
  if (env.HOLOSOL_TELEMETRY_KV) {
    const serialized = JSON.stringify({ savedAtMs: nowMs, snap });
    await env.HOLOSOL_TELEMETRY_KV.put(ARENA_KV_SNAP_KEY, serialized, { expirationTtl: 3600 }).catch(() => {});
    if (edgeCache) {
      await edgeCache
        .put(
          EDGE_ARENA_CACHE_URL,
          new Response(serialized, {
            headers: { "content-type": "application/json", "cache-control": "public, max-age=30" },
          })
        )
        .catch(() => {});
    }
  }
  return res;
}

const BLINKS_UPSTREAM_ORIGIN = "https://holosol-blinks.jarettrsdunn.workers.dev";

async function routeRequest(
  request: Request,
  env: Env,
  ctx?: { waitUntil?: (p: Promise<unknown>) => void }
): Promise<Response> {
  const url = new URL(request.url);
  const activeBurn = getActiveBurnUsdPerHr(env);
  const waitUntilFn = ctx && typeof ctx.waitUntil === "function" ? ctx.waitUntil.bind(ctx) : undefined;

  // #872 Transparent Solana Actions & Blinks v2.2 reverse proxy (GET/POST/HEAD/OPTIONS verbatim)
  if (
    url.pathname === "/actions.json" ||
    url.pathname === "/.well-known/actions.json" ||
    url.pathname === "/api/actions" ||
    url.pathname.startsWith("/api/actions/")
  ) {
    const targetUrl = `${BLINKS_UPSTREAM_ORIGIN}${url.pathname}${url.search}`;
    const fwdHeaders = new Headers();
    for (const hName of [
      "accept",
      "content-type",
      "user-agent",
      "origin",
      "authorization",
      "x-accept-action-version",
      "x-accept-blockchain-ids",
      "access-control-request-method",
      "access-control-request-headers",
    ]) {
      const val = request.headers.get(hName);
      if (val) fwdHeaders.set(hName, val);
    }
    const cfIp = request.headers.get("cf-connecting-ip");
    if (cfIp) fwdHeaders.set("x-forwarded-for", cfIp);
    if (env.HOLOSOL_FLEET_TOKEN) fwdHeaders.set("x-holosol-fleet-token", env.HOLOSOL_FLEET_TOKEN);
    const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    try {
      const up = await fetch(targetUrl, {
        method: request.method,
        headers: fwdHeaders,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
      });
      const outHdrs = new Headers(up.headers);
      if (!outHdrs.has("access-control-allow-origin")) outHdrs.set("access-control-allow-origin", "*");
      if (!outHdrs.has("x-action-version")) outHdrs.set("x-action-version", "2.2");
      if (!outHdrs.has("x-blockchain-ids")) outHdrs.set("x-blockchain-ids", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
      return new Response(request.method === "HEAD" ? null : up.body, {
        status: up.status,
        statusText: up.statusText,
        headers: outHdrs,
      });
    } catch {
      return Response.json(
        { error: "Holosol Blinks upstream unavailable", upstream: BLINKS_UPSTREAM_ORIGIN },
        {
          status: 502,
          headers: {
            "access-control-allow-origin": "*",
            "x-action-version": "2.2",
            "x-blockchain-ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          },
        }
      );
    }
  }

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers":
          "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE, X-PAYMENT, SIGN-IN-WITH-X, X-Holosol-Session, X-Holosol-Force-402, X-Holosol-Trial, X-Holosol-Source, Mcp-Session-Id, MCP-Protocol-Version, A2A-Version, X-A2A-Extensions, Idempotency-Key, API-Version, Request-Id, Last-Event-ID",
        "access-control-expose-headers":
          "WWW-Authenticate, Payment-Receipt, PAYMENT-REQUIRED, PAYMENT-RESPONSE, MCP-Protocol-Version, A2A-Version, X-A2A-Extensions, Link, X-Holosol-Discovery, X-Holosol-Arena, X-Holosol-Wares, X-Holosol-Top-EV, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Fee-Usd, X-Holosol-Usage-Mult, X-Holosol-Caller-Mult, X-Holosol-Credits-Required, X-Holosol-Credits-Charged, X-Holosol-Credits-Remaining, X-Holosol-Trial-Url, X-Holosol-Trial-Header, X-Holosol-Trial-Credits-Remaining, X-Holosol-Upgrade-Url, X-Holosol-Trial-Remaining, X-Holosol-Trial-Limit, X-Holosol-Cache, X-Holosol-Plane, X-Holosol-Upstream, X-Holosol-Auto-Chunks",
        "access-control-max-age": "86400",
      },
    });
  }

  const schedulePersist = (force: boolean) => {
    if (!env.HOLOSOL_TELEMETRY_KV) return;
    const p = persistTelemetryToKv(env, runtime, force);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(p);
    }
  };

  if (
    url.pathname === "/combos" ||
    url.pathname.startsWith("/combos/") ||
    url.pathname === "/api/x402/combos" ||
    url.pathname === "/api/x402/combo/build" ||
    url.pathname.startsWith("/api/x402/combo/")
  ) {
    const targetUrl = `${COMBOS_UPSTREAM_ORIGIN}${url.pathname}${url.search}`;
    const fwdHeaders = new Headers();
    for (const hName of [
      "accept",
      "content-type",
      "user-agent",
      "origin",
      "authorization",
      "payment-signature",
      "x-payment",
      "sign-in-with-x",
      "x-holosol-force-402",
      "x-holosol-session",
      "x-holosol-trial",
      "x-holosol-source",
      "mcp-session-id",
      "mcp-protocol-version",
      "a2a-version",
      "x-a2a-extensions",
    ]) {
      const val = request.headers.get(hName);
      if (val) fwdHeaders.set(hName, val);
    }
    fwdHeaders.set("x-forwarded-host", "holosol.xyz");
    fwdHeaders.set("x-forwarded-proto", "https");
    const cfIp = request.headers.get("cf-connecting-ip");
    if (cfIp) fwdHeaders.set("x-forwarded-for", cfIp);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    try {
      const up = await fetch(targetUrl, {
        method: request.method,
        headers: fwdHeaders,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
      });
      const outHdrs = new Headers(up.headers);
      if (!outHdrs.has("access-control-allow-origin")) outHdrs.set("access-control-allow-origin", "*");
      return new Response(request.method === "HEAD" ? null : up.body, {
        status: up.status,
        statusText: up.statusText,
        headers: outHdrs,
      });
    } catch {
      return Response.json(
        { error: "Holosol Combos upstream unavailable", upstream: COMBOS_UPSTREAM_ORIGIN },
        { status: 502, headers: { "access-control-allow-origin": "*" } }
      );
    }
  }

  if (url.pathname === "/pulse" || url.pathname.startsWith("/pulse/") || url.pathname === "/sse") {
    const targetUrl = `${PULSE_UPSTREAM_ORIGIN}${url.pathname}${url.search}`;
    const fwdHeaders = new Headers();
    for (const hName of [
      "accept",
      "content-type",
      "user-agent",
      "last-event-id",
      "payment-signature",
      "x-payment",
      "x-holosol-force-402",
      "x-holosol-session",
      "x-holosol-source",
      "origin",
    ]) {
      const val = request.headers.get(hName);
      if (val) fwdHeaders.set(hName, val);
    }
    const cfIp = request.headers.get("cf-connecting-ip");
    if (cfIp) fwdHeaders.set("x-forwarded-for", cfIp);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    try {
      const up = await fetch(targetUrl, {
        method: request.method,
        headers: fwdHeaders,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
      });
      const outHdrs = new Headers(up.headers);
      outHdrs.set("access-control-allow-origin", "*");
      const ct = (outHdrs.get("content-type") ?? "").toLowerCase();
      if (ct.includes("text/event-stream") || url.pathname === "/sse" || url.pathname === "/pulse/sse" || url.pathname === "/pulse/api/sse" || url.pathname === "/pulse/api/stream/sse") {
        outHdrs.set("cache-control", "no-cache, no-transform");
        outHdrs.set("x-accel-buffering", "no");
      }
      // Stream ReadableStream directly with ZERO buffering for SSE
      return new Response(request.method === "HEAD" ? null : up.body, {
        status: up.status,
        statusText: up.statusText,
        headers: outHdrs,
      });
    } catch {
      return Response.json(
        { error: "Holosol Pulse SSE upstream unavailable", upstream: PULSE_UPSTREAM_ORIGIN },
        { status: 502, headers: { "access-control-allow-origin": "*" } }
      );
    }
  }

  if (url.pathname === "/x402/claim") {
    if (request.method === "POST") {
      return handleClaimPost(request, env, runtime, activeBurn, waitUntilFn);
    }
    if (request.method === "GET" || request.method === "HEAD") {
      recordFunnelDiscovery(runtime, request, env, "/x402/claim", request.method);
      const resp = handleClaimInfoGet(env, runtime, activeBurn, request);
      return request.method === "HEAD" ? new Response(null, { status: resp.status, headers: resp.headers }) : resp;
    }
  }

  // #828 Validator Snapshot x402 Edge Routes (GET/HEAD /genesis.tar.bz2, /snapshots/latest.json, /snapshot.tar.bz2, /incremental-snapshot.tar.bz2, /snapshots/<file>)
  if (request.method === "GET" || request.method === "HEAD") {
    if (isValidSnapshotUpstreamPath(url.pathname).valid) {
      return handleSnapshotEdgeRequest(request, env, runtime, activeBurn, {
        upstreamPath: url.pathname,
        waitUntil: waitUntilFn,
      });
    }
    if (url.pathname.startsWith("/s/")) {
      const rawSegs = url.pathname.slice(3).split("/").filter(Boolean);
      const token = rawSegs[0] ?? "";
      const snapSubPath = rawSegs.length >= 2 ? `/${rawSegs.slice(1).join("/")}` : "";
      if (snapSubPath && isValidSnapshotUpstreamPath(snapSubPath).valid) {
        if (!/^hs_[A-Za-z0-9_-]{8,80}$/.test(token)) {
          return Response.json(
            { error: "Invalid session token format", hint: "Mint a valid hs_... session token via POST https://holosol.xyz/x402/claim" },
            { status: 400, headers: { "access-control-allow-origin": "*" } }
          );
        }
        return handleSnapshotEdgeRequest(request, env, runtime, activeBurn, {
          upstreamPath: snapSubPath,
          sessionToken: token,
          waitUntil: waitUntilFn,
        });
      }
    }
  }

  if (request.method === "POST" && url.pathname.startsWith("/s/")) {
    const rawSegs = url.pathname.slice(3).split("/").filter(Boolean);
    const token = rawSegs[0] ?? "";
    // Strict token format guard before handleRpcPost (prevents %2e%2e traversal returning 402 instead of 400)
    if (!/^hs_[A-Za-z0-9_-]{8,80}$/.test(token)) {
      return Response.json(
        { error: "Invalid session token format", hint: "Mint a valid hs_... session token via POST https://holosol.xyz/x402/claim" },
        { status: 400, headers: { "access-control-allow-origin": "*" } }
      );
    }
    if (rawSegs.length === 2 && rawSegs[1] === "mcp") {
      const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
      const mcpHeaders = new Headers(request.headers);
      mcpHeaders.set("x-holosol-session", token);
      const mcpReq = new Request(`${url.origin}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: request.body,
      });
      return handleMcpPost(
        mcpReq,
        env,
        runtime,
        pricing,
        () => computeFleetStats(env, true),
        {
          getArena: async () => (await getLiveArenaSnapshot(env, false)).snap,
          computeAllocation: async (input) => {
            const { snap } = await getLiveArenaSnapshot(env, false);
            return computeArenaAllocation(snap, input) as unknown as Record<string, unknown>;
          },
          computeBridgeQuote: async (input) => {
            const r = await computeCrossChainBridgeQuote(input, fetch, { relayApiKey: env.RELAY_API_KEY });
            return r.ok ? { ok: true, quote: r.quote as unknown as Record<string, unknown> } : r;
          },
          waitUntil: waitUntilFn,
        }
      );
    }
    if (rawSegs.length === 1) {
      const beforeSettled = runtime.metrics.x402Settlements;
      const beforeDrop = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed;
      const beforeTrial = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed;
      const resp = await handleRpcPost(request, env, runtime, activeBurn, {
        sessionTokenOverride: token,
        waitUntil: waitUntilFn,
      });
      const settledNow = runtime.metrics.x402Settlements > beforeSettled;
      const droppedNow = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed > beforeDrop;
      const trialNow = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed > beforeTrial;
      if (settledNow || droppedNow || trialNow) schedulePersist(settledNow || trialNow);
      return resp;
    }
    if (rawSegs.length === 3 && rawSegs[1] === "evm") {
      const chain = rawSegs[2].toLowerCase();
      const safeChain = chain.replace(/[^a-z0-9_-]/gi, "").slice(0, 24);
      const evmUrl =
        chain === "elysium"
          ? env.ELYSIUM_RPC
          : Object.prototype.hasOwnProperty.call(DEFAULT_EVM_UPSTREAMS, chain)
            ? DEFAULT_EVM_UPSTREAMS[chain]
            : undefined;
      if (!evmUrl) {
        return Response.json(
          { error: `unsupported EVM chain '${safeChain}'; supported: ${Object.keys(DEFAULT_EVM_UPSTREAMS).join(", ")}` },
          { status: 404, headers: { "access-control-allow-origin": "*" } }
        );
      }
      const beforeSettled = runtime.metrics.x402Settlements;
      const beforeDrop = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed;
      const beforeTrial = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed;
      const resp = await handleRpcPost(request, env, runtime, activeBurn, {
        url: evmUrl,
        planeLabel: `evm-${chain}`,
        sessionTokenOverride: token,
        waitUntil: waitUntilFn,
      });
      const settledNow = runtime.metrics.x402Settlements > beforeSettled;
      const droppedNow = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed > beforeDrop;
      const trialNow = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed > beforeTrial;
      if (settledNow || droppedNow || trialNow) schedulePersist(settledNow || trialNow);
      return resp;
    }
    return Response.json(
      { error: "Not Found", hint: "Use POST /s/<token> (Solana) or POST /s/<token>/evm/<chain>" },
      { status: 404, headers: { "access-control-allow-origin": "*" } }
    );
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/rpc") {
    recordFunnelDiscovery(runtime, request, env, "/rpc", request.method);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return buildGetRpc402Response({
      env,
      runtime,
      pricing,
      request,
      resourceUrl: "https://holosol.xyz/rpc",
      sampleMethod: "getSlot",
      affinityChainSlug: "solana",
      extraMeta: {
        endpoint: "https://holosol.xyz/rpc",
        chain: "solana",
        name: "Solana Mainnet",
        caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        usage: "POST JSON-RPC 2.0",
        freeProbes: ["getHealth", "getVersion"],
        freeTrialReadsPer10m: 5,
        freeTrialHeader: "X-Holosol-Trial: 1",
        zeroSdkClaim: "https://holosol.xyz/x402/claim",
        x402Manifest: "https://holosol.xyz/.well-known/x402.json",
      },
    });
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith("/evm/")) {
    const segs = url.pathname.slice("/evm/".length).split("/").filter(Boolean);
    if (segs.length !== 1) {
      return Response.json({ error: "Not Found" }, { status: 404, headers: { "access-control-allow-origin": "*" } });
    }
    const slug = segs[0].toLowerCase();
    const canonicalSlug = slug === "4663" ? "robinhood" : slug;
    const entry = ALL_14_CHAINS.find((c) => c.family === "evm" && c.slug === canonicalSlug);
    if (!entry) {
      return Response.json({ error: "unsupported EVM chain" }, { status: 404, headers: { "access-control-allow-origin": "*" } });
    }
    recordFunnelDiscovery(runtime, request, env, `/evm/${canonicalSlug}`, request.method);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const shardInfo = EVM_SHARD_MAP[canonicalSlug];
    return buildGetRpc402Response({
      env,
      runtime,
      pricing,
      request,
      resourceUrl: `https://holosol.xyz/evm/${canonicalSlug}`,
      sampleMethod: "eth_blockNumber",
      affinityChainSlug: canonicalSlug,
      extraMeta: {
        endpoint: `https://holosol.xyz/evm/${canonicalSlug}`,
        chain: entry.slug,
        name: entry.name,
        caip2: entry.caip2,
        chainIdHex: entry.chainIdHex,
        ...(shardInfo
          ? {
              evmShard: shardInfo.shardId,
              evmShardNode: shardInfo.nodeName,
              evmShardPlane: shardInfo.planeLabel,
            }
          : {}),
        usage: "POST JSON-RPC 2.0",
        freeProbes: ["eth_chainId"],
        freeTrialReadsPer10m: 5,
        freeTrialHeader: "X-Holosol-Trial: 1",
        zeroSdkClaim: "https://holosol.xyz/x402/claim",
        x402Manifest: "https://holosol.xyz/.well-known/x402.json",
      },
    });
  }

  if (request.method === "POST" && (url.pathname === "/rpc" || url.pathname === "/")) {
    const beforeSettled = runtime.metrics.x402Settlements;
    const beforeDrop = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed;
    const beforeTrial = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed;
    const resp = await handleRpcPost(request, env, runtime, activeBurn, { waitUntil: waitUntilFn });
    const settledNow = runtime.metrics.x402Settlements > beforeSettled;
    const droppedNow = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed > beforeDrop;
    const trialNow = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed > beforeTrial;
    if (settledNow || droppedNow || trialNow) schedulePersist(settledNow || trialNow);
    return resp;
  }

  if (request.method === "POST" && url.pathname.startsWith("/evm/")) {
    const segs = url.pathname.slice("/evm/".length).split("/").filter(Boolean);
    if (segs.length !== 1) {
      return Response.json(
        { error: "Not Found", hint: "Use POST /evm/<chain>" },
        { status: 404, headers: { "access-control-allow-origin": "*" } }
      );
    }
    const chain = segs[0].toLowerCase();
    const safeChain = chain.replace(/[^a-z0-9_-]/gi, "").slice(0, 24);
    const evmUrl =
      chain === "elysium"
        ? env.ELYSIUM_RPC
        : Object.prototype.hasOwnProperty.call(DEFAULT_EVM_UPSTREAMS, chain)
          ? DEFAULT_EVM_UPSTREAMS[chain]
          : undefined;
    if (!evmUrl) {
      return Response.json(
        { error: `unsupported EVM chain '${safeChain}'; supported: ${Object.keys(DEFAULT_EVM_UPSTREAMS).join(", ")}` },
        { status: 404, headers: { "access-control-allow-origin": "*" } }
      );
    }
    const beforeSettled = runtime.metrics.x402Settlements;
    const beforeDrop = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed;
    const beforeTrial = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed;
    const resp = await handleRpcPost(request, env, runtime, activeBurn, {
      url: evmUrl,
      planeLabel: `evm-${chain}`,
      waitUntil: waitUntilFn,
    });
    const settledNow = runtime.metrics.x402Settlements > beforeSettled;
    const droppedNow = runtime.funnel.external.verifyFailed + runtime.funnel.external.settleFailed > beforeDrop;
    const trialNow = runtime.trialMetrics.trialKeysIssued + runtime.trialMetrics.trialCallsServed > beforeTrial;
    if (settledNow || droppedNow || trialNow) schedulePersist(settledNow || trialNow);
    return resp;
  }

  if (url.pathname === "/api/x402/arena/allocate") {
    if (request.method === "POST") {
      return handleArenaAllocatePost(
        request,
        env,
        runtime,
        activeBurn,
        async (input) => {
          const { snap } = await getLiveArenaSnapshot(env, false);
          return computeArenaAllocation(snap, input) as unknown as Record<string, unknown>;
        },
        waitUntilFn
      );
    }
    if (request.method === "GET" || request.method === "HEAD") {
      recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
      const meta = {
        endpoint: "POST https://holosol.xyz/api/x402/arena/allocate",
        arenaEndpoint: "https://holosol.xyz/api/x402/arena",
        waresEndpoint: "https://holosol.xyz/api/x402/wares.json",
        freeTrialCallsPer10m: 5,
        freeTrialHeader: "X-Holosol-Trial: 1",
        zeroSdkClaim: "https://holosol.xyz/x402/claim",
        requestSchema: {
          capitalUsd: 10000,
          riskProfile: "conservative | kelly | aggressive",
          chains: ["solana", "base"],
          baseAssets: [{ symbol: "toroSOL", floorAprPct: 8.5, swapBps: 200 }],
        },
      };
      return new Response(request.method === "HEAD" ? null : JSON.stringify(meta, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=60",
        },
      });
    }
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/x402/arena/preview") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const capParam = Number(url.searchParams.get("capitalUsd") ?? "1000");
    const riskRaw = (url.searchParams.get("riskProfile") ?? "kelly").trim().toLowerCase();
    const riskProfile: "conservative" | "kelly" | "aggressive" =
      riskRaw === "conservative" || riskRaw === "aggressive" ? riskRaw : "kelly";
    const chainsParam = url.searchParams.get("chains");
    const chains = chainsParam
      ? chainsParam.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean)
      : undefined;
    const forceFresh = url.searchParams.get("fresh") === "1";
    const { snap } = await getLiveArenaSnapshot(env, forceFresh);
    const plan = computeArenaAllocation(snap, {
      capitalUsd: Number.isFinite(capParam) ? capParam : 1000,
      riskProfile,
      chains,
    });
    return new Response(
      request.method === "HEAD"
        ? null
        : JSON.stringify(
            {
              preview: true,
              programmaticEndpoint: "https://holosol.xyz/api/x402/arena/allocate",
              ...plan,
            },
            null,
            2
          ),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
        },
      }
    );
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/x402/arena") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const forceFresh = url.searchParams.get("fresh") === "1";
    const { snap } = await getLiveArenaSnapshot(env, forceFresh);
    return new Response(request.method === "HEAD" ? null : JSON.stringify(snap, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": forceFresh ? "no-store" : `public, max-age=${Math.round(ARENA_CACHE_TTL_MS / 1000)}`,
      },
    });
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/x402/wares.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const forceFresh = url.searchParams.get("fresh") === "1";
    const contextHint = url.searchParams.get("context")?.trim().toLowerCase() || "solana";
    const { snap, ctxObj } = await getLiveArenaSnapshot(env, forceFresh);
    const wares = buildDynamicWaresPayload(
      snap,
      ctxObj,
      contextHint,
      Date.now(),
      runtime.metrics.x402Challenges + runtime.metrics.httpRequests
    );
    return new Response(request.method === "HEAD" ? null : JSON.stringify(wares), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": forceFresh ? "no-store" : `public, max-age=${Math.round(WARES_CACHE_TTL_MS / 1000)}`,
        "x-holosol-top-ev": wares.topEvHeader,
      },
    });
  }

  if (url.pathname === "/api/internal/cherry-credit") {
    if (request.method !== "POST") {
      return Response.json(
        { error: "Method Not Allowed", allow: "POST, OPTIONS" },
        { status: 405, headers: { "access-control-allow-origin": "*", allow: "POST, OPTIONS" } }
      );
    }
    const authHdr = request.headers.get("authorization") ?? "";
    const bearer = authHdr.toLowerCase().startsWith("bearer ") ? authHdr.slice(7).trim() : "";
    const apiKey = request.headers.get("x-api-key")?.trim() || request.headers.get("x-holosol-fleet-token")?.trim() || bearer;
    const validFleet = Boolean(env.HOLOSOL_FLEET_TOKEN?.trim() && apiKey === env.HOLOSOL_FLEET_TOKEN.trim());
    const validInternal = Boolean(env.INTERNAL_API_KEY?.trim() && apiKey === env.INTERNAL_API_KEY.trim());
    if (!validFleet && !validInternal) {
      return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "access-control-allow-origin": "*" } });
    }
    const body = (await request.json().catch(() => ({}))) as { creditEur?: number; source?: string; updatedAtMs?: number };
    const creditEur = Number(body.creditEur);
    if (!Number.isFinite(creditEur) || creditEur < 0 || creditEur > 1_000_000) {
      return Response.json({ error: "Invalid creditEur" }, { status: 400, headers: { "access-control-allow-origin": "*" } });
    }
    const nowMs = Date.now();
    const rec: CherryCreditRecord = {
      creditEur: Number(creditEur.toFixed(2)),
      updatedAtMs: Number.isFinite(Number(body.updatedAtMs)) && Number(body.updatedAtMs) > 0 ? Number(body.updatedAtMs) : nowMs,
      source: body.source === "cherry-api" ? "cherry-api" : "kv-sync",
    };
    cherryCreditCache = { fetchedAtMs: nowMs, record: rec };
    lastFleetSample = null;
    if (env.HOLOSOL_TELEMETRY_KV) {
      await env.HOLOSOL_TELEMETRY_KV.put(CHERRY_CREDIT_KV_KEY, JSON.stringify(rec), {
        expirationTtl: 30 * 24 * 3600,
      });
    }
    const configs = parseFleetNodes(env);
    const activeBurnEur = configs.filter((c) => c.mode === "active").reduce((a, c) => a + c.hourlyBurnEur, 0);
    const runwayDays = activeBurnEur > 0 ? Number((rec.creditEur / (activeBurnEur * 24)).toFixed(1)) : null;
    return Response.json(
      { ok: true, creditEur: rec.creditEur, source: rec.source, updatedAt: new Date(rec.updatedAtMs).toISOString(), runwayDays },
      { status: 200, headers: { "access-control-allow-origin": "*" } }
    );
  }

  if (url.pathname === "/api/x402/bridge/preview") {
    if (request.method === "GET" || request.method === "HEAD") {
      recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
      const fromChain = url.searchParams.get("fromChain") ?? "solana";
      const toChain = url.searchParams.get("toChain") ?? "base";
      const fromToken = url.searchParams.get("fromToken") ?? (fromChain === "solana" ? "SOL" : "ETH");
      const toToken = url.searchParams.get("toToken") ?? (toChain === "solana" ? "SOL" : "ETH");
      const amount = url.searchParams.get("amount") ?? "1000000000";
      const res = await computeCrossChainBridgeQuote(
        { fromChain, toChain, fromToken, toToken, amount },
        fetch,
        { relayApiKey: env.RELAY_API_KEY }
      );
      if (!res.ok) {
        return new Response(
          request.method === "HEAD" ? null : JSON.stringify({ ok: false, preview: true, error: res.error }),
          {
            status: res.status,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "access-control-allow-origin": "*",
              "cache-control": "no-store",
            },
          }
        );
      }
      const stripTx = (rt: (typeof res.quote.routes)[number]) => ({ ...rt, unsignedTx: null });
      const previewPayload = {
        ok: true,
        preview: true,
        ...res.quote,
        bestRoute: res.quote.bestRoute ? stripTx(res.quote.bestRoute) : null,
        routes: res.quote.routes.map(stripTx),
        agentEndpoint: "POST https://holosol.xyz/api/x402/bridge/quote",
        note: "Free read-only rate preview (unsigned tx/calldata omitted). Use POST /api/x402/bridge/quote for unsigned tx/calldata.",
      };
      return new Response(request.method === "HEAD" ? null : JSON.stringify(previewPayload, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=15",
        },
      });
    }
  }

  if (url.pathname === "/api/x402/bridge/quote") {
    if (request.method === "POST") {
      return handleBridgeQuotePost(
        request,
        env,
        runtime,
        activeBurn,
        async (input) => {
          const r = await computeCrossChainBridgeQuote(input, fetch, { relayApiKey: env.RELAY_API_KEY });
          return r.ok
            ? { ok: true, quote: r.quote as unknown as Record<string, unknown> }
            : r;
        },
        waitUntilFn
      );
    }
    if (request.method === "GET" || request.method === "HEAD") {
      recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
      const meta = {
        endpoint: "POST https://holosol.xyz/api/x402/bridge/quote",
        providers: ["relay", "debridge"],
        priceUsd: 0.0005,
        freeTrialCallsPer10m: 3,
        freeTrialHeader: "X-Holosol-Trial: 1",
        supportedChains: Object.keys(BRIDGE_SUPPORTED_CHAINS),
        zeroSdkClaim: "https://holosol.xyz/x402/claim",
        example: {
          fromChain: "solana",
          toChain: "base",
          fromToken: "SOL",
          toToken: "ETH",
          amount: "1000000000",
          sender: "<solana-pubkey>",
          recipient: "0x<evm-address>",
        },
      };
      return new Response(request.method === "HEAD" ? null : JSON.stringify(meta, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=60",
        },
      });
    }
  }

  if (request.method === "POST" && url.pathname === "/a2a") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return handleA2aPost(request, env, runtime, pricing);
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/a2a") {
    recordFunnelDiscovery(runtime, request, env, "/a2a", request.method);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(request.method === "HEAD" ? null : JSON.stringify(buildAgentCard(env, pricing), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=60",
      },
    });
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/ws") {
    recordFunnelDiscovery(runtime, request, env, "/ws", request.method);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(
      request.method === "HEAD"
        ? null
        : JSON.stringify(
            {
              error: "WebSocket Upgrade Required",
              wsEndpoint: "wss://rpc.holosol.xyz/ws",
              metering: "1 credit / 64 KiB ingress+egress",
              liveUsdPerGb: buildStreamingMetering(pricing.liveUsdPerCredit).liveUsdPerGb,
              x402Manifest: "https://holosol.xyz/.well-known/x402.json",
            },
            null,
            2
          ),
      {
        status: 426,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "upgrade": "websocket",
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
        },
      }
    );
  }

  if (request.method === "POST" && url.pathname === "/grpc") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const feeUsd = 2 * pricing.liveUsdPerCredit;
    const grpcQuote = {
      totalCredits: 2,
      feePerCallUsd: feeUsd,
      usdcMicroAmount: Math.max(1, Math.ceil(feeUsd * 1_000_000)),
      solLamportsAmount: Math.max(1, Math.ceil(2 * pricing.lamportsPerCredit)),
      noflowersWeiAmount: BigInt(Math.max(1, Math.ceil(feeUsd * NOFLOWERS_WEI_PER_USD))).toString(),
      methodUsageMult: 1,
      callerTierMult: 1,
      gmaKeyCount: 0,
      items: [],
    };
    return build402Response(
      env,
      runtime,
      pricing,
      grpcQuote,
      null,
      "https://holosol.xyz/grpc",
      "geyser.Geyser/Subscribe",
      0,
      "Yellowstone LaserStream gRPC requires x402 v2 payment or Zero-SDK session; connect gRPC HTTP/2 at https://grpc.holosol.xyz:443"
    );
  }

  if (request.method === "POST" && url.pathname === "/mcp") {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return handleMcpPost(
      request,
      env,
      runtime,
      pricing,
      () => computeFleetStats(env),
      activeBurn,
      {
        getArenaSnapshot: async (forceFresh?: boolean) => {
          const { snap } = await getLiveArenaSnapshot(env, Boolean(forceFresh));
          return snap as unknown as Record<string, unknown>;
        },
        computeAllocation: async (input) => {
          const { snap } = await getLiveArenaSnapshot(env, false);
          return computeArenaAllocation(snap, input) as unknown as Record<string, unknown>;
        },
        computeBridgeQuote: async (input) => {
          const r = await computeCrossChainBridgeQuote(input, fetch, { relayApiKey: env.RELAY_API_KEY });
          return r.ok
            ? { ok: true, quote: r.quote as unknown as Record<string, unknown> }
            : r;
        },
      }
    );
  }

  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/mcp") {
    recordFunnelDiscovery(runtime, request, env, "/mcp", request.method);
    return new Response(request.method === "HEAD" ? null : JSON.stringify(buildMcpManifest(), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/api/trial-key") {
    const resp = await handleTrialKeyRequest(request, env, runtime);
    if (request.method === "POST" && resp.status === 200) schedulePersist(true);
    return resp;
  }
  if ((url.pathname === "/privacy" || url.pathname === "/privacy-policy") && (request.method === "GET" || request.method === "HEAD")) {
    return withDiscoveryHeaders(
      new Response(request.method === "HEAD" ? null : renderPrivacyHtml(), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=300",
        },
      })
    );
  }
  if (url.pathname === "/api/stripe/checkout" && request.method === "POST") {
    return handleStripeCheckoutPost(request, env, runtime);
  }
  if (url.pathname === "/api/stripe/claim" && (request.method === "GET" || request.method === "HEAD")) {
    const resp = await handleStripeClaimGet(request, env, runtime);
    if (resp.status === 200) schedulePersist(true);
    return resp;
  }
  if (url.pathname === "/api/mpp/pack" && (request.method === "GET" || request.method === "POST")) {
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const resp = await handleMppPackRequest(request, env, runtime, pricing);
    if (resp.status === 200) schedulePersist(true);
    return resp;
  }
  if (url.pathname === "/acp/checkout_sessions" || url.pathname.startsWith("/acp/checkout_sessions/")) {
    return handleAcpRequest(request, env, runtime);
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    const isPostOnly =
      url.pathname === "/rpc" ||
      url.pathname === "/grpc" ||
      url.pathname === "/api/stripe/checkout" ||
      url.pathname.startsWith("/evm/") ||
      url.pathname.startsWith("/s/");
    const isReadOrPost =
      url.pathname === "/" ||
      url.pathname === "/a2a" ||
      url.pathname === "/mcp" ||
      url.pathname === "/x402/claim" ||
      url.pathname === "/api/mpp/pack" ||
      url.pathname === "/api/x402/arena/allocate" ||
      url.pathname === "/api/x402/bridge/quote";
    const isGetOnly =
      url.pathname === "/index.html" ||
      url.pathname === "/ws" ||
      url.pathname === "/health" ||
      url.pathname === "/llms.txt" ||
      url.pathname === "/llms-full.txt" ||
      url.pathname === "/openapi.json" ||
      url.pathname === "/openrpc.json" ||
      url.pathname === "/swagger.json" ||
      url.pathname === "/mcp/server-card" ||
      url.pathname === "/robots.txt" ||
      url.pathname === "/sitemap.xml" ||
      url.pathname === "/x402/pricing" ||
      url.pathname === "/pricing" ||
      url.pathname === "/api/stripe/claim" ||
      url.pathname === "/api/fleet-stats" ||
      url.pathname === "/api/funnel" ||
      url.pathname === "/api/stream-info" ||
      url.pathname === "/api/x402/arena" ||
      url.pathname === "/api/x402/arena/preview" ||
      url.pathname === "/api/x402/bridge/preview" ||
      url.pathname === "/api/x402/wares.json" ||
      url.pathname === "/api/x402/t22" ||
      url.pathname.startsWith("/api/x402/t22/") ||
      url.pathname === "/og.png" ||
      url.pathname === "/og.svg" ||
      url.pathname === "/proxy.mjs" ||
      url.pathname === "/fetch.mjs" ||
      url.pathname.startsWith("/.well-known/");
    if (isPostOnly || isReadOrPost || isGetOnly) {
      const allow = isPostOnly
        ? "POST, OPTIONS"
        : isReadOrPost
          ? "GET, HEAD, POST, OPTIONS"
          : "GET, HEAD, OPTIONS";
      return Response.json(
        { error: "Method Not Allowed", allow },
        { status: 405, headers: { "access-control-allow-origin": "*", allow } }
      );
    }
    return Response.json(
      { error: "Not Found", discovery: "https://holosol.xyz/.well-known/x402.json" },
      { status: 404, headers: { "access-control-allow-origin": "*" } }
    );
  }

  if (url.pathname === "/api/x402/t22" || url.pathname.startsWith("/api/x402/t22/")) {
    recordFunnelDiscovery(runtime, request, env, "/api/x402/t22", request.method);
    const mintSeg = url.pathname === "/api/x402/t22" ? "" : decodeURIComponent(url.pathname.slice("/api/x402/t22/".length)).replace(/\/$/, "");
    if (!mintSeg) {
      const meta = {
        schema: "holosol.t22.x402.v1",
        usage: "GET /api/x402/t22/<solana_mint_pubkey>[?verifyHeader=<base64_or_json>]",
        mcpTool: "holosol_read_x402_t22",
        x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
        canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
        onchainRegistry: ONCHAIN_SBFV3_REGISTRY,
      };
      return new Response(request.method === "HEAD" ? null : JSON.stringify(meta, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=30",
        },
      });
    }
    const verifyHeader = url.searchParams.get("verifyHeader") ?? request.headers.get("x-verify-payment-required") ?? undefined;
    const res = await readX402T22Mint(mintSeg, env, runtime, verifyHeader);
    return new Response(request.method === "HEAD" ? null : JSON.stringify(res, null, 2), {
      status: res.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=15",
      },
    });
  }

  if (url.pathname === "/.well-known/x402.json" || url.pathname === "/.well-known/x402") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const facRefreshP = refreshFacilitatorSupported(runtime.facilitators, env).catch(() => {});
    if (waitUntilFn) {
      waitUntilFn(facRefreshP);
    } else {
      await facRefreshP;
    }
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const methodFees = getMethodFeesSnapshot(runtime, pricing);
    return new Response(JSON.stringify(wellKnownX402(env, pricing, methodFees), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=15",
      },
    });
  }

  if (url.pathname === "/.well-known/agent.json" || url.pathname === "/.well-known/agent-card.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    if (request.method === "GET") {
      await recordRailFunnelDelta(env, runtime, { "a2a.cardFetches": 1 }, request);
    }
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(JSON.stringify(buildAgentCard(env, pricing), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=60",
      },
    });
  }

  if (url.pathname === "/.well-known/mcp.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildMcpManifest(), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/mcp/server-card.json" || url.pathname === "/mcp/server-card") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const ct =
      url.pathname === "/mcp/server-card"
        ? "application/mcp-server-card+json; charset=utf-8"
        : "application/json; charset=utf-8";
    return new Response(JSON.stringify(buildMcpServerCard(getHolosolMcpToolsList()), null, 2), {
      headers: {
        "content-type": ct,
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/ai-catalog.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildAiCatalog(), null, 2), {
      headers: {
        "content-type": "application/ai-catalog+json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/ucp") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildUcpProfile(env), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/openrpc.json" || url.pathname === "/openrpc.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const chainParam = url.searchParams.get("chain") ?? undefined;
    return new Response(JSON.stringify(buildOpenRpcDocument(chainParam), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/api-catalog") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildApiCatalog(), null, 2), {
      headers: {
        "content-type": 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/agent-skills/index.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildAgentSkillsIndex(), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/agent-skills/holosol-superrpc/SKILL.md") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const md = buildHolosolSkillMd();
    return new Response(md, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "access-control-allow-origin": "*",
        "x-markdown-tokens": String(Math.ceil(md.length / 4)),
        "content-signal": "ai-train=yes, search=yes, ai-input=yes",
        "content-usage": "train-ai=y, search=y, ai-input=y",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/did.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildDidDocument(), null, 2), {
      headers: {
        "content-type": "application/did+json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/agent-registration.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildErc8004Registration(), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/mcp-registry-auth") {
    return new Response("v=MCPv1; k=ed25519; p=/+bmBvYF1Ll8AfcPd1uW4yZRdajzYYN0uZIv/3s5KMk=\n", {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/llms.txt") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(buildLlmsTxt(pricing), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=60",
      },
    });
  }

  if (url.pathname === "/llms-full.txt") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return new Response(buildLlmsFullTxt(env, pricing), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=60",
      },
    });
  }

  if (url.pathname === "/openapi.json" || url.pathname === "/swagger.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildOpenApiSpec(), null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/.well-known/ai-plugin.json") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(JSON.stringify(buildAiPluginManifest(), null, 2), {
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

  if (url.pathname === "/sitemap.xml") {
    return new Response(buildSitemapXml(), {
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/x402/pricing") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    const methodFees = getMethodFeesSnapshot(runtime, pricing);
    return new Response(
      JSON.stringify(
        {
          x402Version: 2,
          updatedAt: new Date().toISOString(),
          pricingUrl: "https://holosol.xyz/pricing",
          sessionTtlSecs: SESSION_KV_TTL_SECS,
          ttlDays: PREPAID_KEY_TTL_DAYS,
          prepaidPacks: buildPrepaidUsdcPacks(pricing.liveUsdPerCredit),
          pricing,
          streamingMetering: buildStreamingMetering(pricing.liveUsdPerCredit),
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

  if (url.pathname === "/pricing" || url.pathname === "/pricing/") {
    recordFunnelDiscovery(runtime, request, env, "/pricing", request.method);
    const accept = (request.headers.get("accept") ?? "").toLowerCase();
    if (!accept.includes("text/html") && accept.includes("text/markdown")) {
      const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
      const md = buildPricingMarkdown(pricing, env.TREASURY_SOL, env.TREASURY_EVM);
      return new Response(md, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "access-control-allow-origin": "*",
          "vary": "Accept",
          "x-markdown-tokens": String(Math.ceil(md.length / 4)),
          "content-signal": "ai-train=yes, search=yes, ai-input=yes",
          "content-usage": "train-ai=y, search=y, ai-input=y",
          "cache-control": "public, max-age=60",
        },
      });
    }
    if (!accept.includes("text/html") && accept.includes("application/json")) {
      const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
      const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
      const packsWithStripe = buildPrepaidUsdcPacks(pricing.liveUsdPerCredit).map((pk) => {
        const sp = STRIPE_PREPAID_PACKS.find((x) => x.id === pk.id);
        return { ...pk, ...(sp ? { stripePriceId: sp.stripePriceId } : {}) };
      });
      return new Response(
        JSON.stringify(
          {
            ok: true,
            pricingUrl: "https://holosol.xyz/pricing",
            claimEndpoint: "https://holosol.xyz/x402/claim",
            stripeCheckoutEndpoint: "https://holosol.xyz/api/stripe/checkout",
            stripeClaimEndpoint: "https://holosol.xyz/api/stripe/claim",
            mppPackEndpoint: "https://holosol.xyz/api/mpp/pack",
            mppRails: ["base", "tempo", "solana>=5usd", "stripe>=1usd"],
            acpEndpoint: "https://holosol.xyz/acp/checkout_sessions",
            ucpProfile: "https://holosol.xyz/.well-known/ucp",
            sessionUrlTemplate: "https://holosol.xyz/s/<token>",
            evmSessionUrlTemplate: "https://holosol.xyz/s/<token>/evm/<chain>",
            sessionTtlSecs: SESSION_KV_TTL_SECS,
            ttlDays: PREPAID_KEY_TTL_DAYS,
            liveUsdPerCredit: pricing.liveUsdPerCredit,
            effectiveCostPer1k: pricing.effectiveCostPer1k,
            treasurySol: env.TREASURY_SOL,
            treasurySolUsdcAta: TREASURY_USDC_ATA,
            treasuryEvm: payToEvm,
            baseUsdcContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            prepaidPacks: packsWithStripe,
            x402PayPerCall: {
              endpoint: "https://holosol.xyz/rpc",
              wellKnown: "https://holosol.xyz/.well-known/x402.json",
              freeTrialReadsPer10m: 5,
            },
          },
          null,
          2
        ),
        {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "access-control-allow-origin": "*",
            "vary": "Accept",
            "cache-control": "no-store",
          },
        }
      );
    }
    const stats = await computeFleetStats(env);
    return new Response(renderHtml(env, stats, { focusKeys: true }), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "vary": "Accept",
        "cache-control": "no-store",
      },
    });
  }

  if (url.pathname === "/proxy.mjs" || url.pathname === "/proxy.js") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(request.method === "HEAD" ? null : HOSTED_PROXY_MJS, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/fetch.mjs") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    return new Response(request.method === "HEAD" ? null : HOSTED_FETCH_MJS, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  }

  if (url.pathname === "/api/fleet-stats") {
    const isFresh = url.searchParams.get("fresh") === "1";
    const stats = await computeFleetStats(env, !isFresh);
    schedulePersist(isFresh);
    return new Response(JSON.stringify(stats, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": isFresh ? "no-store, max-age=0" : "public, max-age=15, stale-while-revalidate=30",
      },
    });
  }

  if (url.pathname === "/api/funnel") {
    const isFresh = url.searchParams.get("fresh") === "1";
    await hydrateRecentExternalX402FromKv(env, runtime);
    const [stats, cumulative] = await Promise.all([
      computeFleetStats(env, !isFresh),
      readCumulativeRailFunnel(env, runtime),
    ]);
    if (isFresh) schedulePersist(true);
    const mergedRecentExternalX402 = runtime.funnel.recentExternalX402.slice(0, 25);
    const liveTrial = { ...cumulative.trial };
    const liveMpp = { ...cumulative.mpp };
    const liveStripeCheckout = { ...cumulative.stripeCheckout };
    const liveMcp = { ...cumulative.mcp };
    const liveA2a = { ...cumulative.a2a };
    const liveStaccInternal = { ...cumulative.staccInternal };
    return new Response(
      JSON.stringify(
        {
          schema: "holosol.funnel.v1",
          ok: true,
          site: "https://holosol.xyz",
          storage: cumulative.storage,
          cumulativeStorage: cumulative.storage,
          cumulative: true,
          startedAt: cumulative.startedAt,
          updatedAt: stats.updatedAt,
          x402: stats.funnel.externalX402,
          mcp: liveMcp,
          a2a: liveA2a,
          trial: liveTrial,
          mpp: liveMpp,
          stripeCheckout: liveStripeCheckout,
          staccInternal: liveStaccInternal,
          upstreamStatusAudit: stats.funnel.upstreamStatusAudit,
          funnel: {
            ...stats.funnel,
            cumulativeStorage: cumulative.storage,
            trial: liveTrial,
            mpp: liveMpp,
            stripeCheckout: liveStripeCheckout,
            mcp: liveMcp,
            a2a: liveA2a,
            staccInternal: liveStaccInternal,
            recentExternalX402: mergedRecentExternalX402,
          },
          treasuryOnchain: stats.treasuryOnchain,
          pmfRatesPerHr: {
            external: {
              revUsdPerHr: stats.pmf.external.revUsdPerHr,
              projected24hUsd: stats.pmf.external.projected24hUsd,
              challenges402PerHr: stats.pmf.external.challenges402PerHr,
              x402Callers402PerHr: Number(
                ((stats.pmf.external.challenges402PerHr * (stats.funnel.x402SharePct ?? 0)) / 100).toFixed(1)
              ),
              scrapers402PerHr: Number(
                ((stats.pmf.external.challenges402PerHr * (stats.funnel.scraperSharePct ?? 0)) / 100).toFixed(1)
              ),
              challenges402Rps: stats.pmf.external.challenges402Rps,
              paidCallsPerHr: stats.pmf.external.paidCallsPerHr,
              activeCallersPerHr: stats.pmf.external.activeCallersPerHr,
            },
            stacc: {
              reqsPerHr: stats.pmf.stacc.reqsPerHr,
              sustainedRps: stats.pmf.stacc.sustainedRps,
              projected24hReqs: stats.pmf.stacc.projected24hReqs,
              breakEvenPaidPerHr: stats.pmf.stacc.breakEvenPaidPerHr,
              breakEvenRps: stats.pmf.stacc.breakEvenRps,
            },
          },
        },
        null,
        2
      ),
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "no-store, max-age=0",
        },
      }
    );
  }

  if (url.pathname === "/api/stream-info") {
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const info = await fetchStreamInfo(env);
    return new Response(JSON.stringify(info, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store, max-age=0",
      },
    });
  }

  if (url.pathname === "/og.png") {
    const bytes = getOgPngBytes();
    return new Response(bytes, {
      headers: {
        "content-type": "image/png",
        "content-length": String(bytes.byteLength),
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=3600",
      },
    });
  }

  if (url.pathname === "/hx402-logo.png" || url.pathname === "/logo.png" || url.pathname === "/icon.png") {
    const bytes = getHx402LogoBytes();
    return new Response(request.method === "HEAD" ? null : bytes, {
      headers: {
        "content-type": "image/png",
        "content-length": String(bytes.byteLength),
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=3600",
      },
    });
  }

  if (url.pathname === "/hx402.json") {
    const hx402Meta = {
      name: "Holosol x402 Genesis",
      symbol: "HX402",
      description:
        "Holosol x402 v2 on-chain payment specification genesis mint for sovereign 14-chain SuperRPC.",
      image: "https://holosol.xyz/hx402-logo.png",
      external_url: "https://holosol.xyz",
      mint: "CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D",
      extensions: {
        website: "https://holosol.xyz",
        twitter: "https://x.com/STACCart",
        x402: "https://holosol.xyz/.well-known/x402.json",
        pulse: "https://holosol.xyz/pulse",
        t22Verify: "https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D",
      },
    };
    return new Response(request.method === "HEAD" ? null : JSON.stringify(hx402Meta, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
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
    recordFunnelDiscovery(runtime, request, env, url.pathname, request.method);
    const edgeHealth = await probeHeliusEdgeHealth(env, runtime);
    const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
    return Response.json(
      {
        status: edgeHealth.healthy ? "ok" : "degraded",
        service: "holosol-xyz",
        activeBackend: "cherry-chi1+cherry-lt1+helius-edge",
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
    const accept = (request.headers.get("accept") ?? "").toLowerCase();
    const wantsHtml = accept.includes("text/html");
    if (url.pathname === "/" && !wantsHtml && (accept.includes("text/markdown") || accept.includes("text/plain"))) {
      recordFunnelDiscovery(runtime, request, env, "/", "GET:markdown");
      const pricing = getCurrentPricingSnapshot(runtime, activeBurn);
      const md = buildLlmsTxt(pricing);
      const ct = accept.includes("text/markdown")
        ? "text/markdown; charset=utf-8"
        : "text/plain; charset=utf-8";
      return new Response(md, {
        headers: {
          "content-type": ct,
          "access-control-allow-origin": "*",
          "vary": "Accept",
          "x-markdown-tokens": String(Math.ceil(md.length / 4)),
          "content-signal": "ai-train=yes, search=yes, ai-input=yes",
          "content-usage": "train-ai=y, search=y, ai-input=y",
          "cache-control": "public, max-age=60",
        },
      });
    }
    if (url.pathname === "/" && !wantsHtml && accept.includes("application/json")) {
      recordFunnelDiscovery(runtime, request, env, "/", "GET:json");
      const stats = await computeFleetStats(env);
      return new Response(
        JSON.stringify(
          {
            ...stats,
            discovery: {
              x402: "https://holosol.xyz/.well-known/x402.json",
              x402Alias: "https://holosol.xyz/.well-known/x402",
              mcpManifest: "https://holosol.xyz/.well-known/mcp.json",
              mcpEndpoint: "https://holosol.xyz/mcp",
              officialMcpRegistry: "https://registry.modelcontextprotocol.io/v0.1/servers?search=holosol",
              agentCard: "https://holosol.xyz/.well-known/agent-card.json",
              openapi: "https://holosol.xyz/openapi.json",
              llmsTxt: "https://holosol.xyz/llms.txt",
              llmsFullTxt: "https://holosol.xyz/llms-full.txt",
              x402scan: "https://www.x402scan.com/server/ae55301d-d896-4e4d-a738-12a731d73def",
            },
          },
          null,
          2
        ),
        {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "access-control-allow-origin": "*",
            "vary": "Accept",
            "cache-control": "no-store, max-age=0",
          },
        }
      );
    }
    const stats = await computeFleetStats(env);
    return new Response(renderHtml(env, stats), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "vary": "Accept",
        "cache-control": "no-store",
      },
    });
  }

  return Response.json(
    {
      error: "Not Found",
      discovery: "https://holosol.xyz/.well-known/x402.json",
      arena: "https://holosol.xyz/api/x402/arena",
      wares: getCachedWaresFast(arenaCache, buildArenaNativeContext(env)),
    },
    { status: 404, headers: { "access-control-allow-origin": "*" } }
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx?: { waitUntil?: (p: Promise<unknown>) => void }
  ): Promise<Response> {
    try {
      const resp = await routeRequest(request, env, ctx);
      const extRec = recordExternalX402Request(runtime, request, env, resp);
      if (extRec) {
        const kvWrite = persistExternalX402EventToKv(env, extRec);
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(kvWrite);
        } else {
          await kvWrite;
        }
      }
      return withDiscoveryHeaders(resp, getRuntimeTopEvHeader(runtime));
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : "internal error", env.HELIUS_RPC_URL);
      return withDiscoveryHeaders(
        Response.json(
          { error: "Internal Gateway Error", detail: safeMsg },
          { status: 500, headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } }
        ),
        getRuntimeTopEvHeader(runtime)
      );
    }
  },
  async scheduled(_controller: unknown, env: Env, ctx?: { waitUntil?: (p: Promise<unknown>) => void }): Promise<void> {
    const task = (async () => {
      await refreshFacilitatorSupported(runtime.facilitators, env);
      await computeFleetStats(env, false);
      await getLiveArenaSnapshot(env, true).catch(() => {});
      await cancelExpiredUnpaidMppIntents(env).catch(() => {});
      await persistTelemetryToKv(env, runtime, true);
    })();
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
