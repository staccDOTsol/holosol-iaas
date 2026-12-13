export const HOURS_PER_MONTH = 720;
export const HELIUS_EDGE_MONTHLY_USD = 49.0;
export const HELIUS_EDGE_BURN_USD_PER_HR = HELIUS_EDGE_MONTHLY_USD / HOURS_PER_MONTH;
export const CHERRY_9900X_MONTHLY_USD = 229.32;
export const CHERRY_7965WX_MONTHLY_USD = 1145.0;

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
      "helius-edge",
      "Helius Edge ($49/mo)",
      HELIUS_EDGE_MONTHLY_USD,
      "LIVE",
      liveUsdPerCredit,
      liveRevUsdPerHr,
      cfg
    ),
    buildTierProgress(
      "cherry-9900x",
      "Cherry Ryzen 9 9900X ($229.32/mo)",
      CHERRY_9900X_MONTHLY_USD,
      bmStatus,
      liveUsdPerCredit,
      liveRevUsdPerHr,
      cfg
    ),
    buildTierProgress(
      "cherry-7965wx",
      "Cherry 7965WX ($1,145/mo)",
      CHERRY_7965WX_MONTHLY_USD,
      bmStatus,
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
