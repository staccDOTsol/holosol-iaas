export const HOURS_PER_MONTH = 720;
export const HELIUS_EDGE_MONTHLY_USD = 49.0;
export const HELIUS_EDGE_BURN_USD_PER_HR = HELIUS_EDGE_MONTHLY_USD / HOURS_PER_MONTH;
export const ACTIVE_LT1_MONTHLY_USD = Number((0.2652 * 1.08 * 730).toFixed(2));
export const SCALE_2X_LEAF_MONTHLY_USD = Number((0.5304 * 1.08 * 730).toFixed(2));
export const CHERRY_9900X_MONTHLY_USD = ACTIVE_LT1_MONTHLY_USD;
export const CHERRY_7965WX_MONTHLY_USD = SCALE_2X_LEAF_MONTHLY_USD;

export const DEFAULT_TARGET_MARGIN = 1.35;
/** Covers marginal Helius credit cost ($49 / 10M = $0.0000049/cr) with strictly positive unit margin. */
export const DEFAULT_FLOOR_USD_PER_CREDIT = 0.000005;
/** Cold-start ceiling: 10x floor -> 10x lower break-even RPS at low load, still ~85x cheaper than Helius $8.54/1k. */
export const DEFAULT_CEILING_USD_PER_CREDIT = 0.00005;
/** Cold-start denominator floor so 0 volume anchors cleanly at the ceiling. */
export const DEFAULT_MIN_TARGET_CREDITS_PER_HR = 1800.0;
/** Standard read weight (credits per typical RPC request). */
export const DEFAULT_AVG_CREDITS_PER_REQ = 2.0;
/** Helius Developer low-utilization effective cost ($49 / 5,740 reqs = $8.54 per 1k reqs). */
export const HELIUS_LOW_UTIL_USD_PER_1K = 8.54;
/** Reference SOL price matching holo-gw default 35 lamports/cr at $0.000005/cr. */
export const SOL_USD_REF = (1e9 * DEFAULT_FLOOR_USD_PER_CREDIT) / 35;
/** Matches holo-gw default 100 NOFLOWERS = $1 session. */
export const NOFLOWERS_WEI_PER_USD = 1e20;

export const METHOD_MULT_MIN = 0.85;
export const METHOD_MULT_MAX = 3.0;
export const CALLER_TIER_MIN = 0.55;
export const CALLER_TIER_MAX = 1.35;
export const MAX_GET_MULTIPLE_ACCOUNTS_KEYS = 10_000;
export const UPSTREAM_GMA_CHUNK_SIZE = 100;
export const MAX_GET_SIGNATURE_STATUSES_SIGS = 10_000;
export const UPSTREAM_SIG_STATUS_CHUNK_SIZE = 256;
export const MAX_GET_SIGNATURES_FOR_ADDRESS_LIMIT = 10_000;
export const UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE = 1_000;
export const MAX_GET_BLOCKS_SPAN = 5_000_000;
export const UPSTREAM_GET_BLOCKS_WINDOW = 500_000;
export const MAX_ETH_GET_LOGS_SPAN = 500_000;
export const UPSTREAM_ETH_GET_LOGS_CHUNK = 5_000;
export const MAX_JSONRPC_BATCH_SIZE = 500;
export const STREAM_BYTES_PER_CREDIT = 65_536; // 1 cr / 64 KiB = 16 cr/MB

/**
 * Ingress + egress byte metering for gRPC / LaserStream / WSS streams:
 * `ceil((ingressBytes + egressBytes) / 65536)` credits (`1 cr / 64 KiB` = `16 cr/MB`).
 */
export function computeStreamByteCredits(ingressBytes: number, egressBytes: number): number {
  const total =
    Math.max(0, Math.trunc(Number.isFinite(ingressBytes) ? ingressBytes : 0)) +
    Math.max(0, Math.trunc(Number.isFinite(egressBytes) ? egressBytes : 0));
  if (total === 0) return 0;
  return Math.ceil(total / STREAM_BYTES_PER_CREDIT);
}

/**
 * Live USD per GB (16,000 cr/GB): `$0.80/GB` at cold-start `$0.00005/cr`,
 * scaling smoothly down to `$0.08/GB` floor at `$0.000005/cr`.
 */
export function computeStreamUsdPerGb(liveUsdPerCredit: number): number {
  return Number((16_000 * liveUsdPerCredit).toFixed(4));
}

export function buildStreamingMetering(liveUsdPerCredit: number) {
  return {
    formula: "ceil((ingressBytes + egressBytes) / 65536)",
    bytesPerCredit: STREAM_BYTES_PER_CREDIT,
    creditsPer64KiB: 1,
    creditsPerMb: 16,
    liveUsdPerGb: computeStreamUsdPerGb(liveUsdPerCredit),
    floorUsdPerGb: computeStreamUsdPerGb(DEFAULT_FLOOR_USD_PER_CREDIT),
    ceilingUsdPerGb: computeStreamUsdPerGb(DEFAULT_CEILING_USD_PER_CREDIT),
    heliusLaserStreamUpstreamRef: "2 cr / 0.1 MB (20 cr/MB) uncompressed or $0.08/GB ($400/5TB)",
    cherryFreeEgress: "100 TB/mo included",
  };
}

/**
 * Proportional credit weight for uncapped `getMultipleAccounts` (up to 10,000 keys):
 * `baseRead(1) + ceil(max(1, keyCount) / 10)`.
 */
export function getMultipleAccountsCredits(keyCount: number): number {
  const n = Math.max(1, Math.trunc(Number.isFinite(keyCount) ? keyCount : 1));
  return 1 + Math.ceil(n / 10);
}

/**
 * Proportional credit weight for uncapped `getSignatureStatuses` (up to 10,000 sigs):
 * `1 + ceil(max(1, sigCount) / 32)`.
 */
export function getSignatureStatusesCredits(sigCount: number): number {
  const n = Math.max(1, Math.trunc(Number.isFinite(sigCount) ? sigCount : 1));
  return 1 + Math.ceil(n / 32);
}

/**
 * Proportional credit weight for uncapped `getSignaturesForAddress` (up to limit=10,000):
 * `3 * ceil(max(1, limit) / 1000)` (3 cr per 1,000-sig page).
 */
export function getSignaturesForAddressCredits(limit: number): number {
  const n = Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 1));
  return 3 * Math.ceil(n / UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE);
}

/**
 * Proportional credit weight for uncapped `getBlocks` (auto-split into <= 500,000-slot windows):
 * `5 * ceil(max(1, slotSpan) / 500_000)`.
 */
export function getBlocksCredits(slotSpan: number): number {
  const n = Math.max(1, Math.trunc(Number.isFinite(slotSpan) ? slotSpan : 1));
  return 5 * Math.ceil(n / UPSTREAM_GET_BLOCKS_WINDOW);
}

/**
 * Proportional credit weight for uncapped `eth_getLogs` (auto-split into <= 5,000-block chunks):
 * `3 * ceil(max(1, blockSpan) / 5_000)`.
 */
export function ethGetLogsCredits(blockSpan: number): number {
  const n = Math.max(1, Math.trunc(Number.isFinite(blockSpan) ? blockSpan : 1));
  return 3 * Math.ceil(n / UPSTREAM_ETH_GET_LOGS_CHUNK);
}

export function effectiveMethodCredits(
  method: string,
  cacheHit = false,
  workUnits?: number
): { methodClass: MethodClass; credits: number } {
  if (cacheHit) {
    return { methodClass: "cache_hit", credits: METHOD_CREDIT_WEIGHTS.cache_hit };
  }
  if (typeof workUnits === "number" && Number.isFinite(workUnits)) {
    switch (method) {
      case "getMultipleAccounts":
        return { methodClass: "standard_read", credits: getMultipleAccountsCredits(workUnits) };
      case "getSignatureStatuses":
        return { methodClass: "standard_read", credits: getSignatureStatusesCredits(workUnits) };
      case "getSignaturesForAddress":
        return { methodClass: "standard_read", credits: getSignaturesForAddressCredits(workUnits) };
      case "getBlocks":
        return { methodClass: "standard_read", credits: getBlocksCredits(workUnits) };
      case "eth_getLogs":
        return { methodClass: "standard_read", credits: ethGetLogsCredits(workUnits) };
    }
  }
  return classifyMethodWeight(method, false);
}

export interface MethodUsageStats {
  callsPerMin: number;
  ewmaExecMs: number;
  ewmaRespBytes: number;
  cacheHitRate: number;
  upstream429Rate: number;
}

export interface CallerUsageStats {
  ewmaCreditsPerHr: number;
  ewmaCallsPerMin: number;
  ewmaCacheHitRate: number;
}

export interface CallFeeQuote {
  method: string;
  methodClass: MethodClass;
  effectiveCredits: number;
  liveUsdPerCredit: number;
  methodUsageMult: number;
  callerTierMult: number;
  minPositiveMarginFloorUsd: number;
  feePerCallUsd: number;
  feePer1kCallsUsd: number;
  usdcMicroAmount: number;
  solLamportsAmount: number;
  noflowersWeiAmount: string;
}

export const EMPTY_METHOD_USAGE: MethodUsageStats = {
  callsPerMin: 0,
  ewmaExecMs: 0,
  ewmaRespBytes: 0,
  cacheHitRate: 0,
  upstream429Rate: 0,
};

export const EMPTY_CALLER_USAGE: CallerUsageStats = {
  ewmaCreditsPerHr: 0,
  ewmaCallsPerMin: 0,
  ewmaCacheHitRate: 0,
};

export function isHeavyMethod(method: string): boolean {
  return (
    method === "getProgramAccounts" ||
    method === "getProgramAccountsV2" ||
    method === "getTokenAccountsByOwner" ||
    method === "getTokenAccountsByDelegate" ||
    method === "sendTransaction" ||
    method === "sendBundle"
  );
}

/**
 * Real-time per-method usage & congestion multiplier in `[0.85, 3.0]`.
 * Cool/high-cache methods discount down to `0.85x`; spiking latency, bytes, call rate,
 * or upstream 429 rate surges smoothly up to `3.0x`.
 */
export function computeMethodUsageMult(stats: MethodUsageStats, heavyMethod: boolean): number {
  const cacheRate = Number.isFinite(stats.cacheHitRate) ? clamp(stats.cacheHitRate, 0, 1) : 0;
  const execMs = Number.isFinite(stats.ewmaExecMs) && stats.ewmaExecMs > 0 ? stats.ewmaExecMs : 0;
  const respBytes =
    Number.isFinite(stats.ewmaRespBytes) && stats.ewmaRespBytes > 0 ? stats.ewmaRespBytes : 0;
  const cpm = Number.isFinite(stats.callsPerMin) && stats.callsPerMin > 0 ? stats.callsPerMin : 0;
  const rate429 = Number.isFinite(stats.upstream429Rate) ? clamp(stats.upstream429Rate, 0, 1) : 0;

  const cacheDiscount = 0.15 * cacheRate;
  const latencySurge = 0.35 * clamp((execMs - 150) / 500, 0, 2.0);
  const bytesSurge = 0.30 * clamp((respBytes - 32_768) / 262_144, 0, 2.0);
  const cpmBase = heavyMethod ? 30 : 300;
  const cpmSpan = heavyMethod ? 60 : 600;
  const rateSurge = 0.25 * clamp((cpm - cpmBase) / cpmSpan, 0, 2.5);
  const throttleSurge = 1.80 * rate429;

  return Number(
    clamp(
      1.0 - cacheDiscount + latencySurge + bytesSurge + rateSurge + throttleSurge,
      METHOD_MULT_MIN,
      METHOD_MULT_MAX
    ).toFixed(4)
  );
}

/**
 * Real-time caller volume tier multiplier in `[0.55, 1.35]`.
 * Sustained paying agents step down smoothly `1.0x -> 0.55x`; uncached burst spikes pay live surge.
 */
export function computeCallerTierMult(stats: CallerUsageStats): number {
  const creditsHr =
    Number.isFinite(stats.ewmaCreditsPerHr) && stats.ewmaCreditsPerHr > 0
      ? stats.ewmaCreditsPerHr
      : 0;
  const cpm =
    Number.isFinite(stats.ewmaCallsPerMin) && stats.ewmaCallsPerMin > 0 ? stats.ewmaCallsPerMin : 0;
  const cacheRate = Number.isFinite(stats.ewmaCacheHitRate)
    ? clamp(stats.ewmaCacheHitRate, 0, 1)
    : 0;

  const denom = Math.log10(1 + 50_000 / 250);
  const volFactor = clamp(Math.log10(1 + creditsHr / 250) / denom, 0, 1);
  const baseTier = 1.0 - 0.45 * volFactor;

  const uncachedBurst =
    cpm > 120 && cacheRate < 0.25
      ? clamp((cpm - 120) / 240, 0, 1) * (1 - cacheRate) * 0.35
      : 0;

  return Number(clamp(baseTier + uncachedBurst, CALLER_TIER_MIN, CALLER_TIER_MAX).toFixed(4));
}

/**
 * Computes exact real-time fee-per-call in USD and rail units:
 * `max(minPositiveMarginFloor, effectiveCredits * liveUsdPerCredit * methodUsageMult * callerTierMult)`
 */
export function computeFeePerCall(
  method: string,
  cacheHit: boolean,
  liveUsdPerCredit: number,
  methodStats: MethodUsageStats = EMPTY_METHOD_USAGE,
  callerStats: CallerUsageStats = EMPTY_CALLER_USAGE,
  cfg: DynamicPricingConfig = DEFAULT_PRICING_CONFIG,
  keyCount?: number
): CallFeeQuote {
  const { methodClass, credits: effectiveCredits } = effectiveMethodCredits(
    method,
    cacheHit,
    keyCount
  );
  const methodUsageMult = computeMethodUsageMult(methodStats, isHeavyMethod(method));
  const callerTierMult = computeCallerTierMult(callerStats);
  const minPositiveMarginFloorUsd = effectiveCredits * cfg.floorUsdPerCredit;
  const rawFeeUsd = effectiveCredits * liveUsdPerCredit * methodUsageMult * callerTierMult;
  const feePerCallUsd = Math.max(minPositiveMarginFloorUsd, rawFeeUsd);
  const usdcMicroAmount = Math.max(1, Math.ceil(feePerCallUsd * 1_000_000));
  const solLamportsAmount = Math.max(1, Math.ceil((feePerCallUsd / SOL_USD_REF) * 1e9));
  const noflowersWeiAmount = BigInt(Math.max(1, Math.ceil(feePerCallUsd * NOFLOWERS_WEI_PER_USD))).toString();

  return {
    method,
    methodClass,
    effectiveCredits,
    liveUsdPerCredit: Number(liveUsdPerCredit.toFixed(9)),
    methodUsageMult,
    callerTierMult,
    minPositiveMarginFloorUsd: Number(minPositiveMarginFloorUsd.toFixed(9)),
    feePerCallUsd: Number(feePerCallUsd.toFixed(9)),
    feePer1kCallsUsd: Number((feePerCallUsd * 1000).toFixed(6)),
    usdcMicroAmount,
    solLamportsAmount,
    noflowersWeiAmount,
  };
}

export type MethodClass =
  | "cache_hit"
  | "standard_read"
  | "getTokenAccountsByOwner"
  | "getProgramAccounts"
  | "sendTransaction";

export const METHOD_CREDIT_WEIGHTS: Record<MethodClass, number> = {
  cache_hit: 1,
  standard_read: 2,
  getTokenAccountsByOwner: 5,
  getProgramAccounts: 25,
  sendTransaction: 10,
};

export function classifyMethodWeight(
  method: string,
  cacheHit = false
): { methodClass: MethodClass; credits: number } {
  if (cacheHit) {
    return { methodClass: "cache_hit", credits: METHOD_CREDIT_WEIGHTS.cache_hit };
  }
  switch (method) {
    case "getTokenAccountsByOwner":
    case "getTokenAccountsByDelegate":
    case "getTokenLargestAccounts":
      return {
        methodClass: "getTokenAccountsByOwner",
        credits: METHOD_CREDIT_WEIGHTS.getTokenAccountsByOwner,
      };
    case "getProgramAccounts":
    case "getProgramAccountsV2":
      return {
        methodClass: "getProgramAccounts",
        credits: METHOD_CREDIT_WEIGHTS.getProgramAccounts,
      };
    case "sendTransaction":
    case "sendBundle":
      return {
        methodClass: "sendTransaction",
        credits: METHOD_CREDIT_WEIGHTS.sendTransaction,
      };
    default:
      return {
        methodClass: "standard_read",
        credits: METHOD_CREDIT_WEIGHTS.standard_read,
      };
  }
}

export interface DynamicPricingConfig {
  targetMargin: number;
  floorUsdPerCredit: number;
  ceilingUsdPerCredit: number;
  minTargetCreditsPerHr: number;
  avgCreditsPerReq: number;
}

export const DEFAULT_PRICING_CONFIG: DynamicPricingConfig = {
  targetMargin: DEFAULT_TARGET_MARGIN,
  floorUsdPerCredit: DEFAULT_FLOOR_USD_PER_CREDIT,
  ceilingUsdPerCredit: DEFAULT_CEILING_USD_PER_CREDIT,
  minTargetCreditsPerHr: DEFAULT_MIN_TARGET_CREDITS_PER_HR,
  avgCreditsPerReq: DEFAULT_AVG_CREDITS_PER_REQ,
};

export interface InfraTierProgress {
  id: string;
  label: string;
  monthlyUsd: number;
  hourlyBurnUsd: number;
  status: string;
  breakEvenCreditsPerHr: number;
  breakEvenRps: number;
  staticBreakEvenRps: number;
  speedupVsStatic: number;
  promotionProgressPct: number;
  promoted: boolean;
}

export interface DynamicPricingSnapshot {
  liveUsdPerCredit: number;
  microUsdcPerCredit: number;
  lamportsPerCredit: number;
  effectiveCostPer1k: number;
  effectiveCostPer1kCredits: number;
  vsHeliusLowUtilMultiplier: number;
  liveBurnUsdPerHr: number;
  ewmaCreditsPerHr: number;
  liveRevUsdPerHr: number;
  netRunRateUsdPerHr: number;
  targetMargin: number;
  floorUsdPerCredit: number;
  ceilingUsdPerCredit: number;
  minTargetCreditsPerHr: number;
  sessionCreditsPerUsd: number;
  methodWeights: Record<MethodClass, number>;
  tiers: InfraTierProgress[];
}

export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

/**
 * Pure real-time dynamic break-even credit price formula:
 * `clamp(floor, (burnUsdPerHr * targetMargin) / max(ewmaCreditsPerHr, minTargetCreditsPerHr), ceiling)`
 */
export function computeUsdPerCredit(
  burnUsdPerHr: number,
  ewmaCreditsPerHr: number,
  cfg: DynamicPricingConfig = DEFAULT_PRICING_CONFIG
): number {
  const safeBurn = Number.isFinite(burnUsdPerHr) && burnUsdPerHr > 0 ? burnUsdPerHr : HELIUS_EDGE_BURN_USD_PER_HR;
  const safeEwma = Number.isFinite(ewmaCreditsPerHr) && ewmaCreditsPerHr > 0 ? ewmaCreditsPerHr : 0;
  const denom = Math.max(safeEwma, Math.max(cfg.minTargetCreditsPerHr, 1));
  const raw = (safeBurn * cfg.targetMargin) / denom;
  return clamp(raw, cfg.floorUsdPerCredit, cfg.ceilingUsdPerCredit);
}

/**
 * Time-decayed EWMA credit velocity update (credits/hour) with configurable half-life in seconds.
 */
export function updateEwmaCreditsPerHr(
  prevEwmaCreditsPerHr: number,
  creditsDelta: number,
  dtSecs: number,
  halfLifeSecs = 300
): number {
  const prev = Number.isFinite(prevEwmaCreditsPerHr) && prevEwmaCreditsPerHr > 0 ? prevEwmaCreditsPerHr : 0;
  const delta = Number.isFinite(creditsDelta) && creditsDelta > 0 ? creditsDelta : 0;
  const dt = Number.isFinite(dtSecs) && dtSecs > 0 ? dtSecs : 1;
  const hl = Number.isFinite(halfLifeSecs) && halfLifeSecs > 1 ? halfLifeSecs : 300;
  const decay = Math.pow(0.5, dt / hl);
  const instantRatePerHr = (delta / dt) * 3600;
  const next = prev * decay + instantRatePerHr * (1 - decay);
  return Number.isFinite(next) && next >= 0 ? next : 0;
}

export function buildTierProgress(
  id: string,
  label: string,
  monthlyUsd: number,
  status: string,
  liveUsdPerCredit: number,
  liveRevUsdPerHr: number,
  cfg: DynamicPricingConfig = DEFAULT_PRICING_CONFIG
): InfraTierProgress {
  const hourlyBurnUsd = monthlyUsd / HOURS_PER_MONTH;
  const breakEvenCreditsPerHr = hourlyBurnUsd / liveUsdPerCredit;
  const avgCr = Math.max(cfg.avgCreditsPerReq, 1);
  const breakEvenRps = breakEvenCreditsPerHr / (3600 * avgCr);
  const staticBreakEvenRps = hourlyBurnUsd / cfg.floorUsdPerCredit / (3600 * avgCr);
  const speedupVsStatic = breakEvenRps > 0 ? staticBreakEvenRps / breakEvenRps : 1;
  const rawPct = hourlyBurnUsd > 0 ? (liveRevUsdPerHr / hourlyBurnUsd) * 100 : 100;
  const promotionProgressPct = clamp(rawPct, 0, 100);
  return {
    id,
    label,
    monthlyUsd: Number(monthlyUsd.toFixed(2)),
    hourlyBurnUsd: Number(hourlyBurnUsd.toFixed(6)),
    status,
    breakEvenCreditsPerHr: Number(breakEvenCreditsPerHr.toFixed(2)),
    breakEvenRps: Number(breakEvenRps.toFixed(4)),
    staticBreakEvenRps: Number(staticBreakEvenRps.toFixed(4)),
    speedupVsStatic: Number(speedupVsStatic.toFixed(2)),
    promotionProgressPct: Number(promotionProgressPct.toFixed(2)),
    promoted: liveRevUsdPerHr >= hourlyBurnUsd,
  };
}

export function computePricingSnapshot(
  liveBurnUsdPerHr: number,
  ewmaCreditsPerHr: number,
  extraSettledRevUsdPerHr = 0,
  bareMetalActive = false,
  cfg: DynamicPricingConfig = DEFAULT_PRICING_CONFIG
): DynamicPricingSnapshot {
  const safeBurn = Number.isFinite(liveBurnUsdPerHr) && liveBurnUsdPerHr > 0 ? liveBurnUsdPerHr : HELIUS_EDGE_BURN_USD_PER_HR;
  const safeEwma = Number.isFinite(ewmaCreditsPerHr) && ewmaCreditsPerHr > 0 ? ewmaCreditsPerHr : 0;
  const safeExtra = Number.isFinite(extraSettledRevUsdPerHr) && extraSettledRevUsdPerHr > 0 ? extraSettledRevUsdPerHr : 0;

  const liveUsdPerCredit = computeUsdPerCredit(safeBurn, safeEwma, cfg);
  const microUsdcPerCredit = Math.max(1, Math.round(liveUsdPerCredit * 1_000_000));
  const lamportsPerCredit = Math.max(1, Math.round((liveUsdPerCredit / SOL_USD_REF) * 1e9));
  const effectiveCostPer1kCredits = liveUsdPerCredit * 1000;
  const effectiveCostPer1k = liveUsdPerCredit * Math.max(cfg.avgCreditsPerReq, 1) * 1000;
  const vsHeliusLowUtilMultiplier = effectiveCostPer1k > 0 ? HELIUS_LOW_UTIL_USD_PER_1K / effectiveCostPer1k : 0;

  const liveRevUsdPerHr = safeEwma * liveUsdPerCredit + safeExtra;
  const netRunRateUsdPerHr = liveRevUsdPerHr - safeBurn;
  const sessionCreditsPerUsd = Math.max(1, Math.round(1 / liveUsdPerCredit));
  const bmStatus = bareMetalActive ? "LIVE" : "STANDBY: bare-metal promotes at 100% break-even";

  const tiers: InfraTierProgress[] = [
    buildTierProgress(
      "edge-upstream",
      "Edge Upstream ($49/mo)",
      HELIUS_EDGE_MONTHLY_USD,
      "LIVE",
      liveUsdPerCredit,
      liveRevUsdPerHr,
      cfg
    ),
    buildTierProgress(
      "holosol-lt-1",
      "Active holosol-lt-1 (€0.265/hr · 62 GiB)",
      ACTIVE_LT1_MONTHLY_USD,
      bareMetalActive ? "LIVE" : bmStatus,
      liveUsdPerCredit,
      liveRevUsdPerHr,
      cfg
    ),
    buildTierProgress(
      "scale-2x-leaf",
      "Scale 2x Leaf (€0.53/hr)",
      SCALE_2X_LEAF_MONTHLY_USD,
      "STANDBY: promotes at 100% break-even",
      liveUsdPerCredit,
      liveRevUsdPerHr,
      cfg
    ),
  ];

  return {
    liveUsdPerCredit: Number(liveUsdPerCredit.toFixed(9)),
    microUsdcPerCredit,
    lamportsPerCredit,
    effectiveCostPer1k: Number(effectiveCostPer1k.toFixed(6)),
    effectiveCostPer1kCredits: Number(effectiveCostPer1kCredits.toFixed(6)),
    vsHeliusLowUtilMultiplier: Number(vsHeliusLowUtilMultiplier.toFixed(2)),
    liveBurnUsdPerHr: Number(safeBurn.toFixed(6)),
    ewmaCreditsPerHr: Number(safeEwma.toFixed(2)),
    liveRevUsdPerHr: Number(liveRevUsdPerHr.toFixed(6)),
    netRunRateUsdPerHr: Number(netRunRateUsdPerHr.toFixed(6)),
    targetMargin: cfg.targetMargin,
    floorUsdPerCredit: cfg.floorUsdPerCredit,
    ceilingUsdPerCredit: cfg.ceilingUsdPerCredit,
    minTargetCreditsPerHr: cfg.minTargetCreditsPerHr,
    sessionCreditsPerUsd,
    methodWeights: { ...METHOD_CREDIT_WEIGHTS },
    tiers,
  };
}

export const PREPAID_KEY_TTL_DAYS = 365;
export const PREPAID_KEY_MIN_TTL_DAYS = 30;

export interface PrepaidUsdcPack {
  id: "try" | "starter" | "pro" | "scale";
  label: string;
  shortLabel: string;
  badge: string;
  usd: number;
  usdcMicro: number;
  credits: number;
  standardReads: number;
  streamGb: number;
  ttlDays: number;
  recommended: boolean;
}

export function buildPrepaidUsdcPacks(liveUsdPerCredit: number): PrepaidUsdcPack[] {
  const rate =
    Number.isFinite(liveUsdPerCredit) && liveUsdPerCredit > 0
      ? liveUsdPerCredit
      : DEFAULT_CEILING_USD_PER_CREDIT;
  const defs: Array<{
    id: PrepaidUsdcPack["id"];
    label: string;
    shortLabel: string;
    badge: string;
    usd: number;
    recommended: boolean;
  }> = [
    { id: "try", label: "$1 Try", shortLabel: "$1 Try", badge: "TRY", usd: 1, recommended: false },
    { id: "starter", label: "$9 Starter (30d)", shortLabel: "$9 Starter", badge: "STARTER", usd: 9, recommended: false },
    { id: "pro", label: "$29 Pro (30d)", shortLabel: "$29 Pro", badge: "PRO · DEFAULT", usd: 29, recommended: true },
    { id: "scale", label: "$99 Scale (30d)", shortLabel: "$99 Scale", badge: "SCALE", usd: 99, recommended: false },
  ];
  return defs.map((d) => {
    const credits = Math.max(1, Math.floor(d.usd / rate));
    return {
      ...d,
      usdcMicro: d.usd * 1_000_000,
      credits,
      standardReads: Math.floor(credits / 2),
      streamGb: Number((credits / 16_000).toFixed(2)),
      ttlDays: PREPAID_KEY_TTL_DAYS,
    };
  });
}
