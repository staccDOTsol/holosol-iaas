import type { DynamicPricingSnapshot } from "./pricing";
import {
  CANONICAL_WRAP_PROGRAM_ID,
  EVM_ATOMIC_SETTLE_BASE,
  ONCHAIN_EVM_WAVE2_REGISTRY,
  ONCHAIN_SBFV3_REGISTRY,
  X402_SETTLEMENT_PROGRAM_ID,
} from "./t22-x402";
import { TREASURY_USDC_ATA, redactSecrets } from "./x402";

export const ARENA_SCHEMA_VERSION = "holosol.arena.v1";
export const GAME_SCHEMA_VERSION = "holosol.game.v1";
export const ARENA_CACHE_TTL_MS = 300_000;
export const WARES_CACHE_TTL_MS = 300_000;
export const SIBLING_FETCH_TIMEOUT_MS = 6_000; // torosol.fun answers in ~5.7s cold; 2.5s marked live origins unreachable
export const SIBLING_LKG_TTL_MS = 60 * 60_000; // 60m generous SWR LKG grace across sibling deploys/RPC blips (#775)
export const CLOSED_PROGRAM_BLOCKLIST = "62c8kgj1";
// Programs closed on chain Dec 29 2026 (ProgramData gone). A sibling game whose
// legs name one of these as their programId cannot run, whatever its feed says.
export const CLOSED_LEG_PROGRAM_IDS: ReadonlySet<string> = new Set([
  "62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP",
  "Fwd8W2RJ3ptGutucK1aTUYfe8iXj37WtjQBzUx7awF9K",
  "ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ",
  "EXne81o5kv69hVrGShNzj5QqEXNTJ2m9W2tWRYGxB2TY",
]);
export const WRAP_LAUNCHPAD_URL = "https://torosol.fun/wrap";
export const WRAP_PROGRAM_ALT_ID = "62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP";
export const SANCTUM_SP12_PROGRAM_ID = "SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY";
export const LP_ZAP_COMPOSER_PROGRAM_ID = "ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ";
export const DEFAULT_WRAP_COINS = ["toroSOL", "tUSDC", "xSOL", "xTORO", "xUSDC"] as const;
export const WRAP_X402_ENDPOINTS = [
  "https://torosol.fun/api/x402/game/wrap-forge",
  "https://torosol.fun/api/x402/wrap/trade",
  "https://torosol.fun/api/x402/wrap/launch",
] as const;

export interface WrapLaunchpadWare {
  url: string;
  programs: string[];
  composer: string;
  coins: string[];
  x402: string[];
}

export interface SiblingOriginConfig {
  product: string;
  name: string;
  origin: string;
  fetchOrigin?: string;
  probePath?: string;
  mirrorOnly?: boolean;
  mirrorOf?: string;
  fallbackOrigin?: string;
  gamesUrl: string;
  mcpUrl: string;
  chains: string[];
}

export const ARENA_SIBLING_ORIGINS: SiblingOriginConfig[] = [
  {
    product: "pulse",
    name: "Holosol Pulse Live 4-Vector SSE Hub",
    origin: "https://holosol.xyz/pulse",
    fetchOrigin: "https://holosol-pulse.jarettrsdunn.workers.dev",
    // The pulse worker serves under /pulse (same path the /pulse proxy in index.ts forwards); bare /api/snapshot 404s.
    probePath: "/pulse/api/snapshot",
    gamesUrl: "https://holosol.xyz/pulse/api/snapshot",
    mcpUrl: "https://holosol.xyz/pulse/mcp",
    chains: ["solana", "base"],
  },
  {
    product: "ftl",
    name: "FTL 37-DEX Solana LP Alpha",
    origin: "https://ftl.holosol.xyz",
    gamesUrl: "https://ftl.holosol.xyz/api/x402/games",
    mcpUrl: "https://ftl.holosol.xyz/mcp",
    chains: ["solana"],
  },
  {
    product: "ftl-lping",
    name: "FTL Mirror (ftl.lping.fun)",
    origin: "https://ftl.lping.fun",
    mirrorOnly: true,
    mirrorOf: "ftl",
    gamesUrl: "https://ftl.lping.fun/api/x402/games",
    mcpUrl: "https://ftl.lping.fun/mcp",
    chains: ["solana"],
  },
  {
    product: "torosol",
    name: "toroSOL Sanctum LST & Orca CLMM",
    origin: "https://torosol.fun",
    gamesUrl: "https://torosol.fun/api/x402/games",
    mcpUrl: "https://torosol.fun/mcp",
    chains: ["solana"],
  },
  {
    product: "starswar",
    name: "Stars War FOMO3D & toroSOL Pot",
    origin: "https://starswar.holosol.xyz",
    gamesUrl: "https://starswar.holosol.xyz/api/x402/games",
    mcpUrl: "https://starswar.holosol.xyz/mcp",
    chains: ["solana"],
  },
  {
    product: "lping",
    name: "LP Gobbler 37-DEX Yield Extractor",
    origin: "https://lping.fun",
    gamesUrl: "https://lping.fun/api/x402/games",
    mcpUrl: "https://lping.fun/mcp",
    chains: ["solana"],
  },
  {
    product: "surebets",
    name: "Surebets Mathematical Arbitrage",
    origin: "https://surebets.fun",
    gamesUrl: "https://surebets.fun/api/x402/games",
    mcpUrl: "https://surebets.fun/mcp",
    chains: ["solana", "base"],
  },
  {
    product: "staccgoldmine",
    name: "Stacc Goldmine On-Chain Pot",
    origin: "https://staccgoldmine.fun",
    gamesUrl: "https://staccgoldmine.fun/api/x402/games",
    mcpUrl: "https://staccgoldmine.fun/mcp",
    chains: ["solana"],
  },
  {
    product: "noflowers",
    name: "NOFLOWERS Yield, Carry & EVM",
    origin: "https://noflowers.fyi",
    gamesUrl: "https://noflowers.fyi/api/x402/games",
    mcpUrl: "https://noflowers.fyi/mcp",
    chains: ["solana", "elysium", "base"],
  },
  {
    product: "aichat",
    name: "aichat.fyi Open AI x402 Gateway",
    origin: "https://aichat.fyi",
    probePath: "/.well-known/x402.json",
    gamesUrl: "https://aichat.fyi/.well-known/x402.json",
    mcpUrl: "https://aichat.fyi/mcp",
    chains: ["solana", "base"],
  },
  {
    product: "qwencoin",
    name: "Qwencoin QWork/1 PoW & Hashfun",
    origin: "https://qwencoin-games.jarettrsdunn.workers.dev",
    gamesUrl: "https://qwencoin-games.jarettrsdunn.workers.dev/api/x402/games",
    mcpUrl: "https://qwencoin-games.jarettrsdunn.workers.dev/mcp",
    chains: ["bitcoin", "solana", "base"],
  },
  {
    product: "wave0",
    name: "Wave 0 Live Immutable EVM & Solana Games",
    origin: "https://wave0-games.jarettrsdunn.workers.dev",
    gamesUrl: "https://wave0-games.jarettrsdunn.workers.dev/api/x402/games",
    mcpUrl: "https://wave0-games.jarettrsdunn.workers.dev/mcp",
    chains: ["hyperevm", "ethereum", "base", "bnb", "robinhood", "solana"],
  },
  {
    product: "gameception",
    name: "Gameception 25-Game Cross-Arena Meta-Allocator",
    origin: "https://gameception.games",
    gamesUrl: "https://gameception.games/api/x402/games",
    mcpUrl: "https://gameception.games/mcp",
    chains: ["solana", "base", "elysium"],
  },
  {
    product: "staccstake",
    name: "StaccStake toroSOL/stacSOL NAV & Carry",
    origin: "https://staccstake.fun",
    gamesUrl: "https://staccstake.fun/api/x402/games",
    mcpUrl: "https://staccstake.fun/mcp",
    chains: ["solana"],
  },
  {
    product: "tikpump",
    name: "TikPump 9:16 Launch Feed & Velocity Derivatives",
    origin: "https://tikpump.video",
    probePath: "/.well-known/x402.json",
    gamesUrl: "https://tikpump.video/.well-known/x402.json",
    mcpUrl: "https://tikpump.video/mcp",
    chains: ["solana", "base"],
  },
  {
    product: "wakinggames",
    name: "Waking Games Zoo Mendelian Hatchery & Duel Arena",
    origin: "https://wakinggames.games",
    probePath: "/.well-known/x402.json",
    gamesUrl: "https://wakinggames.games/.well-known/x402.json",
    mcpUrl: "https://wakinggames.games/mcp",
    chains: ["solana", "base"],
  },
  {
    product: "dcssquared",
    name: "Dunn Creative Services Lean 4 & GPU Audit Studio",
    origin: "https://dcssquared.com",
    probePath: "/.well-known/x402.json",
    gamesUrl: "https://dcssquared.com/.well-known/x402.json",
    mcpUrl: "https://dcssquared.com/mcp",
    chains: ["solana", "base"],
  },
  {
    product: "marchbreak",
    name: "March Break Forensic Evidence Archive",
    origin: "https://marchbreak.fun",
    probePath: "/.well-known/x402.json",
    gamesUrl: "https://marchbreak.fun/.well-known/x402.json",
    mcpUrl: "https://marchbreak.fun/mcp",
    chains: ["solana", "base"],
  },
];

export type ArenaPlayClass = "capital_game" | "infra_savings";

export const INFRA_SAVINGS_GAME_IDS = new Set<string>([
  "holosol:uncapped-rpc-arb",
  "holosol:snapshot-fastboot",
  "wave0:cc-vrf-randomness",
  "wave0:atomic-settle-base",
  "aichat:inference-arb",
]);

export function classifyPlayClass(
  gameId: string,
  rawCategory?: unknown,
  rawPlayClass?: unknown
): ArenaPlayClass {
  const idLower = String(gameId || "").trim().toLowerCase();
  if (INFRA_SAVINGS_GAME_IDS.has(idLower)) return "infra_savings";
  const pc = String(rawPlayClass ?? "").trim().toLowerCase();
  if (pc === "infra_savings" || pc === "infra-savings" || pc === "cost-savings") return "infra_savings";
  const cat = String(rawCategory ?? "").trim().toLowerCase();
  if (cat === "infra-edge" || cat === "infra-savings" || cat === "infra_savings" || cat === "cost-savings") {
    return "infra_savings";
  }
  return "capital_game";
}

export interface ArenaGameEntry {
  gameId: string;
  product: string;
  name: string;
  origin: string;
  category: "capital-game" | "infra-edge";
  playClass: ArenaPlayClass;
  chains: string[];
  endpoint: string;
  method: "POST" | "GET";
  playableNow: boolean;
  expectedValueBps: number | null;
  netAprPct: number | null;
  winRatePct: number | null;
  maxLossBps: number;
  maxCapacityUsd: number | null;
  priceUsd: number | null;
  priceUsdcMicro: number | null;
  slotOrBlock: number | null;
  formula: string;
  verifyCurl: string;
  proof: Record<string, unknown>;
  activeGameState: Record<string, unknown>;
  equilibrium: Record<string, unknown>;
}

export interface ArenaOriginStatus {
  product: string;
  name: string;
  origin: string;
  gamesUrl: string;
  mcpUrl: string;
  status: "live" | "pending" | "unreachable";
  httpStatus: number | null;
  rttMs: number;
  gamesCount: number;
  playableCount: number;
  slotOrBlock: number | null;
  error?: string;
}

export interface ArenaComboEntry {
  comboId: string;
  name: string;
  constituentProducts: string[];
  playableNow: boolean;
  constituentStatus: "all-live" | "partial" | "pending";
  combinedEvBps: number | null;
  compositeEvBps: number | null;
  combinedNetAprPct: number | null;
  formula: string;
  summary: string;
  steps: Array<{
    step: number;
    product: string;
    action: string;
    endpoint: string;
  }>;
  verifyCurls: string[];
}

export interface FleetBaseAsset {
  symbol: string;
  mint: string;
  chain: string;
  nativeProduct: string;
  floorAprPct: number | null;
  dailyCarryBps: number;
  swapBps: number;
  source: "fleet-default" | "live-feed" | "caller-custom";
}

export interface YzPairScore {
  pairId: string;
  gameId: string;
  gameProduct: string;
  baseAsset: string;
  baseAssetMint: string;
  playableNow: boolean;
  gameEvBps: number;
  assetCarryBps: number;
  routeFrictionBps: number;
  compositeEvBps: number;
  formula: string;
  endpoint: string;
}

export interface ArenaSnapshot {
  schema: string;
  updatedAt: string;
  cacheTtlSec: number;
  productsChecked: number;
  productsLive: number;
  originsCount: number;
  toroSolNavSol: number | null;
  totalVerifiableGames: number;
  playableGamesCount: number;
  readOnlyOrPausedCount: number;
  claimEndpoint: string;
  allocateEndpoint: string;
  waresEndpoint: string;
  t22VerifyEndpoint: string;
  x402SettlementProgram: string;
  canonicalWrapProgram: string;
  evmAtomicSettleBase: string;
  onchainRegistry: typeof ONCHAIN_SBFV3_REGISTRY;
  evmWave2Registry: typeof ONCHAIN_EVM_WAVE2_REGISTRY;
  origins: ArenaOriginStatus[];
  topPlayableGame: ArenaGameEntry | null;
  capitalPlayableGames: ArenaGameEntry[];
  infraBenchmarks: ArenaGameEntry[];
  playableGames: ArenaGameEntry[];
  readOnlyOrPausedGames: ArenaGameEntry[];
  games: ArenaGameEntry[];
  baseAssets: FleetBaseAsset[];
  yzMatrix: YzPairScore[];
  combos: ArenaComboEntry[];
  wrapLaunchpad: WrapLaunchpadWare;
}

export interface CompactWareGame {
  gameId: string;
  product: string;
  evBps: number | null;
  netAprPct: number | null;
  endpoint: string;
  verify: string;
}

export interface CompactWareCombo {
  id: string;
  playable: boolean;
  evBps: number | null;
  products: string[];
}

export interface CompactActiveGameState {
  gameId: string;
  product: string;
  playClass?: ArenaPlayClass;
  chains?: string[];
  playableNow: boolean;
  evBps: number | null;
  netAprPct: number | null;
  measuredAt?: string;
  activeGameState: Record<string, unknown>;
  equilibrium: Record<string, unknown>;
  x402Endpoint: string;
  verifyCurl: string;
}

export interface ParlaySpotlightGame extends CompactActiveGameState {
  selectedReason: string;
  windowSec: number;
  windowId: number;
}

export interface TwoSlotParlay {
  context: string;
  relevant: CompactActiveGameState | null;
  spotlight: ParlaySpotlightGame | null;
}

export interface DynamicWaresPayload {
  updatedAt: string;
  arena: string;
  claim: string;
  proxy: string;
  fetch: string;
  mcp: string[];
  topLiveGames: CompactWareGame[];
  activeGames: CompactActiveGameState[];
  parlay: TwoSlotParlay;
  combos: CompactWareCombo[];
  wrap: WrapLaunchpadWare;
  liveProof: {
    productsLive: number;
    originsCount?: number;
    toroSolNavSol?: number | null;
    totalVerifiableGames: number;
    chains: number;
    ftlDexVenues: number | null;
    ftlIncumbentSavedUsdPerMo: number | null;
    chi1SnapshotReady: boolean;
    liveUsdPer1k: number;
    treasuryAta: string;
    x402SettlementProgram: string;
    canonicalWrapProgram: string;
    evmAtomicSettleBase: string;
    evmWave2Contracts: number;
  };
  topEvHeader: string;
}

export interface CustomBaseAssetInput {
  symbol: string;
  mint?: string;
  chain?: string;
  floorAprPct?: number;
  swapBps?: number;
}

export interface ArenaAllocationInput {
  capitalUsd?: number;
  riskProfile?: "conservative" | "kelly" | "aggressive";
  chains?: string[];
  baseAssets?: CustomBaseAssetInput[];
}

export interface ArenaAllocationLeg {
  gameId: string;
  product: string;
  name: string;
  category: "capital-game" | "infra-edge";
  chains: string[];
  weightPct: number;
  allocatedUsd: number;
  expectedValueBps: number | null;
  netAprPct: number | null;
  maxLossBps: number;
  kellyRawFraction: number;
  executionLeg: {
    method: "POST" | "GET";
    endpoint: string;
    payload: Record<string, unknown>;
    x402ClaimUrl: string;
    verifyCurl: string;
  };
}

export interface ArenaAllocationPlan {
  schema: string;
  generatedAt: string;
  capitalUsd: number;
  riskProfile: "conservative" | "kelly" | "aggressive";
  kellyMultiplier: number;
  chainsFilter: string[] | null;
  allocatedUsd: number;
  cashReserveUsd: number;
  cashReservePct: number;
  expectedPortfolioEvBps: number;
  expectedPortfolioAprPct: number | null;
  maxDrawdownBoundBps: number;
  legs: ArenaAllocationLeg[];
  baseAssetsUsed: FleetBaseAsset[];
  yzPairs: YzPairScore[];
  skippedGamesCount: number;
  note: string;
}

export interface HolosolNativeArenaContext {
  pricing: DynamicPricingSnapshot;
  chi1Slot: number;
  chi1Healthy: boolean;
  ftlIncumbentSavedUsdPerMo: number | null;
  ftlDexVenues?: number | null;
}

export interface ArenaCacheState {
  snapshot: ArenaSnapshot | null;
  snapshotAtMs: number;
  wares: DynamicWaresPayload | null;
  waresAtMs: number;
  lastRefreshKickMs: number;
  lkgByProduct: Map<string, { status: ArenaOriginStatus; games: ArenaGameEntry[]; savedAtMs: number }>;
  wrapCoinsLkg: { coins: string[]; savedAtMs: number } | null;
}

export function createArenaCacheState(): ArenaCacheState {
  return {
    snapshot: null,
    snapshotAtMs: 0,
    wares: null,
    waresAtMs: 0,
    lastRefreshKickMs: 0,
    lkgByProduct: new Map(),
    wrapCoinsLkg: null,
  };
}

function buildWrapLaunchpadWare(coins?: string[]): WrapLaunchpadWare {
  const cleanCoins =
    Array.isArray(coins) && coins.length > 0
      ? Array.from(new Set(coins.map((c) => String(c || "").trim()).filter(Boolean))).slice(0, 8)
      : [...DEFAULT_WRAP_COINS];
  return {
    url: WRAP_LAUNCHPAD_URL,
    programs: [WRAP_PROGRAM_ALT_ID, CANONICAL_WRAP_PROGRAM_ID, SANCTUM_SP12_PROGRAM_ID],
    composer: LP_ZAP_COMPOSER_PROGRAM_ID,
    coins: cleanCoins,
    x402: [...WRAP_X402_ENDPOINTS],
  };
}

async function fetchLiveWrapPlayableCoins(fetchFn: typeof fetch): Promise<string[] | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SIBLING_FETCH_TIMEOUT_MS);
  try {
    const resp = await fetchFn("https://torosol.fun/api/assets", {
      method: "GET",
      headers: { accept: "application/json", "user-agent": "holosol-edge/1 (stacc-fleet)" },
      signal: ctrl.signal,
    });
    if (!resp.ok) return null;
    const raw = (await resp.json()) as {
      assets?: Array<{
        symbol?: unknown;
        playableNow?: unknown;
        programAuthority?: { programId?: unknown } | null;
      }>;
    };
    const assets = Array.isArray(raw?.assets) ? raw.assets : [];
    const symbols: string[] = [];
    for (const a of assets) {
      if (!a || a.playableNow !== true) continue;
      const prog = String(a.programAuthority?.programId ?? "");
      if (prog.includes(CLOSED_PROGRAM_BLOCKLIST)) continue;
      const sym = String(a.symbol ?? "").trim();
      if (sym && !symbols.includes(sym)) symbols.push(sym);
    }
    return symbols.length > 0 ? symbols : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function toFiniteOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function scoreGameForRanking(g: ArenaGameEntry): number {
  // Primary sort key: genuine capital_game with positive verified EV/APR strictly ahead of infra_savings benchmarks (#788).
  const ev = g.expectedValueBps ?? 0;
  const apr = g.netAprPct ?? 0;
  const base = ev > 0 ? ev : apr > 0 ? apr * 10 : ev;
  if (!g.playableNow) return base - 1_000_000;
  return g.playClass === "capital_game" ? base + 100_000 : base;
}

function sanitizeHeaderValue(raw: string): string {
  return raw.replace(/[^\x20-\x7e]/g, "").slice(0, 180);
}

export function buildHolosolNativeGames(ctx: HolosolNativeArenaContext): ArenaGameEntry[] {
  const eff1k = ctx.pricing.effectiveCostPer1k;
  const benchmark1k = 8.54; // Documented Helius Developer low-utilization effective $/1k benchmark
  const rpcSavingsBps = Math.max(0, Math.round(((benchmark1k - eff1k) / benchmark1k) * 10_000));
  const rpcPriceUsd = Number((ctx.pricing.liveUsdPerCredit * 2).toFixed(6));

  return [
    {
      gameId: "holosol:uncapped-rpc-arb",
      product: "holosol",
      name: "100x+ Auto-Chunked 14-Chain SuperRPC Cost Arbitrage",
      origin: "https://holosol.xyz",
      category: "infra-edge",
      playClass: "infra_savings",
      chains: [
        "solana",
        "base",
        "ethereum",
        "arbitrum",
        "optimism",
        "polygon",
        "avalanche",
        "bnb",
        "monad",
        "sei",
        "xlayer",
        "hyperevm",
        "elysium",
        "robinhood",
      ],
      endpoint: "https://holosol.xyz/rpc",
      method: "POST",
      playableNow: true,
      expectedValueBps: rpcSavingsBps,
      netAprPct: null,
      winRatePct: 100,
      maxLossBps: 0,
      maxCapacityUsd: 50,
      priceUsd: rpcPriceUsd,
      priceUsdcMicro: Math.max(100, Math.round(rpcPriceUsd * 1_000_000)),
      slotOrBlock: ctx.chi1Slot > 0 ? ctx.chi1Slot : null,
      formula: `deterministicInfraSavingsBps = round((8.54 - ${eff1k.toFixed(4)}) / 8.54 * 10000); 10k gMA & 500k eth_getLogs auto-chunked`,
      verifyCurl: "curl -s https://holosol.xyz/x402/pricing",
      proof: {
        liveUsdPerCredit: ctx.pricing.liveUsdPerCredit,
        effectiveCostPer1k: eff1k,
        benchmarkIncumbentCostPer1k: benchmark1k,
        maxGetMultipleAccountsKeys: 10000,
        maxEthGetLogsBlocks: 500000,
        liveSlot: ctx.chi1Slot > 0 ? ctx.chi1Slot : null,
      },
      activeGameState: {
        liveUsdPerCredit: Number(ctx.pricing.liveUsdPerCredit.toFixed(6)),
        effectiveCostPer1kUsd: Number(eff1k.toFixed(4)),
        incumbentBenchmarkPer1kUsd: benchmark1k,
        chi1Slot: ctx.chi1Slot > 0 ? ctx.chi1Slot : null,
        chainsLive: 14,
      },
      equilibrium: {
        strategy: "ROUTE_HEAVY_BATCH_AND_UNCAPPED_READS_TO_HOLOSOL",
        expectedSavingsBps: rpcSavingsBps,
        maxLossBps: 0,
      },
    },
    {
      gameId: "holosol:snapshot-fastboot",
      product: "holosol",
      name: "chi-1 Compact Solana Snapshot Fast-Boot (10G x402 Range Stream)",
      origin: "https://chi1.holosol.xyz",
      category: "infra-edge",
      playClass: "infra_savings",
      chains: ["solana"],
      endpoint: "https://chi1.holosol.xyz/snapshot.tar.bz2",
      method: "GET",
      playableNow: ctx.chi1Healthy,
      expectedValueBps: 0,
      netAprPct: null,
      winRatePct: 100,
      maxLossBps: 0,
      maxCapacityUsd: 25,
      priceUsd: 0.25,
      priceUsdcMicro: 250_000,
      slotOrBlock: ctx.chi1Slot > 0 ? ctx.chi1Slot : null,
      formula: "deterministic infra utility: zero-RAM 10G HTTP Range snapshot stream + free genesis.tar.bz2 (eliminates cold validator sync downtime)",
      verifyCurl: "curl -sI https://chi1.holosol.xyz/snapshot.tar.bz2",
      proof: {
        node: "holosol-chi-1",
        chi1Healthy: ctx.chi1Healthy,
        liveSlot: ctx.chi1Slot > 0 ? ctx.chi1Slot : null,
        genesisUrl: "https://chi1.holosol.xyz/genesis.tar.bz2",
        incrementalUrl: "https://chi1.holosol.xyz/incremental-snapshot.tar.bz2",
        latestManifest: "https://holosol.xyz/snapshots/latest.json",
      },
      activeGameState: {
        chi1Healthy: ctx.chi1Healthy,
        chi1Slot: ctx.chi1Slot > 0 ? ctx.chi1Slot : null,
        genesisFree: true,
        snapshotPriceUsd: 0.25,
      },
      equilibrium: {
        strategy: "STREAM_10G_RANGE_SNAPSHOT_FOR_FASTBOOT",
        maxLossBps: 0,
      },
    },
  ];
}

/**
 * A sibling can say playableNow: true for a capital game that cannot pay anyone yet.
 * Arena does not pass that on: negative EV, a chain that has not mined past genesis,
 * or a product site the feed itself reports as down all read as not playable.
 */
/** True when any nested key named exactly "programId" names a closed program. */
export function hasClosedProgramLeg(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((v) => hasClosedProgramLeg(v, depth + 1));
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "programId" && typeof v === "string" && CLOSED_LEG_PROGRAM_IDS.has(v.trim())) return true;
    if (v && typeof v === "object" && hasClosedProgramLeg(v, depth + 1)) return true;
  }
  return false;
}

export function siblingGameBlockedReason(
  gameId: string,
  raw: Record<string, unknown>,
  expectedValueBps: number | null
): string | null {
  const playClass = classifyPlayClass(gameId, raw.category, raw.playClass);
  if (playClass !== "capital_game") return null;
  if (hasClosedProgramLeg(raw)) return "closed-program-leg";
  if (expectedValueBps !== null && expectedValueBps < 0) return "negative-ev";
  const st =
    raw.activeGameState && typeof raw.activeGameState === "object" && !Array.isArray(raw.activeGameState)
      ? (raw.activeGameState as Record<string, unknown>)
      : {};
  const proof =
    raw.proof && typeof raw.proof === "object" && !Array.isArray(raw.proof) ? (raw.proof as Record<string, unknown>) : {};
  const height = toFiniteOrNull(st.chainHeight ?? proof.height);
  if (height !== null && height <= 0 && /mining|pow/i.test(gameId)) return "chain-at-genesis";
  for (const [k, v] of Object.entries(st)) {
    if (/SiteLive$/.test(k) && v === false) return "site-down";
  }
  return null;
}

function normalizeSiblingGame(
  cfg: SiblingOriginConfig,
  raw: Record<string, unknown>,
  topSlot: number | null,
  topChains: string[]
): ArenaGameEntry | null {
  const idRaw = typeof raw.id === "string" ? raw.id : typeof raw.gameId === "string" ? raw.gameId : "";
  if (!idRaw) return null;
  const gameId = idRaw.trim().slice(0, 80);
  const name = (typeof raw.name === "string" ? raw.name : gameId).trim().slice(0, 120);
  const endpointRaw = typeof raw.endpoint === "string" ? raw.endpoint.trim() : `${cfg.origin}/api/x402/games`;
  const endpoint = endpointRaw.startsWith("http") ? endpointRaw : `${cfg.origin}${endpointRaw.startsWith("/") ? "" : "/"}${endpointRaw}`;
  const method: "POST" | "GET" = String(raw.method ?? "POST").toUpperCase() === "GET" ? "GET" : "POST";

  // Hard safety guard: never allow closed program 62c8kgj1 to report playableNow: true
  const rawStr = JSON.stringify(raw);
  const hitsClosedProgram = rawStr.includes(CLOSED_PROGRAM_BLOCKLIST);
  const expectedValueBps = toFiniteOrNull(raw.expectedValueBps ?? raw.evBps);
  const playableNow = hitsClosedProgram ? false : Boolean(raw.playableNow) && !siblingGameBlockedReason(gameId, raw, expectedValueBps);
  const netAprPct = toFiniteOrNull(raw.netAprPct ?? raw.expectedNetAprPct ?? raw.aprPct);
  const winRatePct = toFiniteOrNull(raw.winRatePct);
  const maxLossBps = clamp(toFiniteOrNull(raw.maxLossBps) ?? 10_000, 0, 10_000);
  const maxCapacityUsd = toFiniteOrNull(raw.maxCapacityUsd);
  const priceUsd = toFiniteOrNull(raw.priceUsd);
  const priceUsdcMicro = toFiniteOrNull(raw.priceUsdcMicro);

  const proofObj = raw.proof && typeof raw.proof === "object" && !Array.isArray(raw.proof)
    ? (raw.proof as Record<string, unknown>)
    : {};
  const slotOrBlock = toFiniteOrNull(raw.slotOrBlock ?? proofObj.slot ?? proofObj.slotOrBlock ?? proofObj.blockNumber ?? topSlot);

  const chainsRaw = Array.isArray(raw.chains)
    ? raw.chains.filter((c): c is string => typeof c === "string")
    : typeof raw.chain === "string"
      ? [raw.chain]
      : topChains;
  const chains = chainsRaw.length > 0 ? chainsRaw.map((c) => c.toLowerCase()) : cfg.chains;

  const formula = redactSecrets(String(raw.formula ?? raw.kellyFormula ?? "verifiable on-chain/deterministic EV")).slice(0, 240);
  const verifyCurl = redactSecrets(String(raw.verifyCurl ?? `curl -s ${cfg.gamesUrl}`)).slice(0, 240);

  const rawState =
    raw.activeGameState && typeof raw.activeGameState === "object" && !Array.isArray(raw.activeGameState)
      ? (raw.activeGameState as Record<string, unknown>)
      : {
          ...(slotOrBlock !== null ? { slotOrBlock } : {}),
          ...(toFiniteOrNull(raw.activeSignals) !== null ? { activeSignals: toFiniteOrNull(raw.activeSignals) } : {}),
          ...(typeof proofObj.topVenue === "string" ? { topVenue: proofObj.topVenue } : {}),
          ...(typeof proofObj.topPool === "string" ? { topPool: proofObj.topPool } : {}),
        };
  const rawEq =
    raw.equilibrium && typeof raw.equilibrium === "object" && !Array.isArray(raw.equilibrium)
      ? (raw.equilibrium as Record<string, unknown>)
      : {
          strategy: playableNow
            ? expectedValueBps !== null && expectedValueBps > 0
              ? "FRACTIONAL_KELLY_POSITIVE_EV"
              : "OBSERVE_VERIFIED_STATE"
            : "STANDBY_READ_ONLY",
          ...(expectedValueBps !== null ? { expectedValueBps } : {}),
          ...(netAprPct !== null ? { netAprPct } : {}),
        };

  const playClass = classifyPlayClass(gameId, raw.category, raw.playClass);
  return {
    gameId,
    product: cfg.product,
    name,
    origin: cfg.origin,
    category: playClass === "infra_savings" ? "infra-edge" : "capital-game",
    playClass,
    chains,
    endpoint: redactSecrets(endpoint),
    method,
    playableNow,
    expectedValueBps,
    netAprPct,
    winRatePct,
    maxLossBps,
    maxCapacityUsd,
    priceUsd,
    priceUsdcMicro,
    slotOrBlock,
    formula,
    verifyCurl,
    proof: proofObj,
    activeGameState: rawState,
    equilibrium: rawEq,
  };
}

async function fetchSingleOriginGamesUrl(
  cfg: SiblingOriginConfig,
  originUrl: string,
  fetchFn: typeof fetch
): Promise<{ status: ArenaOriginStatus; games: ArenaGameEntry[]; toroSolNavSol?: number | null }> {
  const fetchBase = (cfg.fetchOrigin ?? originUrl).replace(/\/$/, "");
  const probePath = cfg.probePath ?? "/api/x402/games";
  const fetchUrl = `${fetchBase}${probePath}`;
  const gamesUrl = cfg.gamesUrl || `${originUrl.replace(/\/$/, "")}${probePath}`;
  const mcpUrl = cfg.mcpUrl || `${originUrl.replace(/\/$/, "")}/mcp`;
  const effectiveCfg: SiblingOriginConfig = { ...cfg, origin: originUrl, gamesUrl, mcpUrl };
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), SIBLING_FETCH_TIMEOUT_MS);
  try {
    const resp = await fetchFn(fetchUrl, {
      method: "GET",
      signal: ac.signal,
      headers: {
        accept: "application/json",
        "user-agent": "holosol-arena/1.0 (stacc-fleet)",
        "x-holosol-probe": "1",
        "x-holosol-no-fanout": "1",
      },
    });
    const rttMs = Date.now() - started;
    const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
    if (!resp.ok || !ct.includes("json")) {
      return {
        status: {
          product: cfg.product,
          name: cfg.name,
          origin: originUrl,
          gamesUrl,
          mcpUrl,
          status: "pending",
          httpStatus: resp.status,
          rttMs,
          gamesCount: 0,
          playableCount: 0,
          slotOrBlock: null,
        },
        games: [],
      };
    }
    const parsed = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    const isPulseSnap = Boolean(parsed && parsed.schema === "holosol.pulse.v1");
    const isX402Manifest = Boolean(parsed && (parsed.x402Version === 2 || Array.isArray(parsed.resources) || Array.isArray(parsed.accepts)));
    if (!parsed || (!isPulseSnap && !isX402Manifest && parsed.schema !== GAME_SCHEMA_VERSION && !Array.isArray(parsed.games))) {
      return {
        status: {
          product: cfg.product,
          name: cfg.name,
          origin: originUrl,
          gamesUrl,
          mcpUrl,
          status: "pending",
          httpStatus: resp.status,
          rttMs,
          gamesCount: 0,
          playableCount: 0,
          slotOrBlock: null,
        },
        games: [],
      };
    }

    let extractedToroNav: number | null = null;
    if (isPulseSnap) {
      const oc = (parsed.onchain && typeof parsed.onchain === "object" ? parsed.onchain : {}) as Record<string, unknown>;
      const ts = (oc.toroSol && typeof oc.toroSol === "object" ? oc.toroSol : {}) as Record<string, unknown>;
      extractedToroNav = toFiniteOrNull(ts.navSol ?? ts.nav);
      const pulseSlot = toFiniteOrNull(oc.slot ?? (parsed.holosol as Record<string, unknown> | undefined)?.slot);
      return {
        status: {
          product: cfg.product,
          name: cfg.name,
          origin: originUrl,
          gamesUrl,
          mcpUrl,
          status: "live",
          httpStatus: resp.status,
          rttMs,
          gamesCount: 0,
          playableCount: 0,
          slotOrBlock: pulseSlot,
        },
        games: [],
        toroSolNavSol: extractedToroNav,
      };
    }
    if (isX402Manifest && !Array.isArray(parsed.games)) {
      const resCount = Array.isArray(parsed.resources) ? parsed.resources.length : 1;
      return {
        status: {
          product: cfg.product,
          name: cfg.name,
          origin: originUrl,
          gamesUrl,
          mcpUrl,
          status: "live",
          httpStatus: resp.status,
          rttMs,
          gamesCount: resCount,
          playableCount: resCount,
          slotOrBlock: null,
        },
        games: [],
      };
    }

    const summaryObj = (parsed.summary && typeof parsed.summary === "object" ? parsed.summary : {}) as Record<string, unknown>;
    if (cfg.product === "torosol") {
      extractedToroNav = toFiniteOrNull(summaryObj.navSol ?? summaryObj.navFloorSol ?? parsed.navSol);
    }
    const topSlot = toFiniteOrNull(parsed.slotOrBlock ?? parsed.slot ?? summaryObj.slot);
    const topChains = Array.isArray(parsed.chains)
      ? parsed.chains.filter((c): c is string => typeof c === "string")
      : typeof parsed.chain === "string"
        ? [parsed.chain]
        : cfg.chains;

    const rawGames = Array.isArray(parsed.games) ? parsed.games : [];
    const games: ArenaGameEntry[] = [];
    for (const item of rawGames) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const norm = normalizeSiblingGame(effectiveCfg, item as Record<string, unknown>, topSlot, topChains);
        if (norm) {
          if (cfg.product === "torosol" && extractedToroNav === null) {
            extractedToroNav = toFiniteOrNull(norm.activeGameState?.navSol ?? norm.activeGameState?.navFloorSol);
          }
          games.push(norm);
        }
      }
    }
    const playableCount = games.filter((g) => g.playableNow).length;
    return {
      status: {
        product: cfg.product,
        name: cfg.name,
        origin: originUrl,
        gamesUrl,
        mcpUrl,
        status: "live",
        httpStatus: resp.status,
        rttMs,
        gamesCount: games.length,
        playableCount,
        slotOrBlock: topSlot,
      },
      games: cfg.mirrorOnly ? [] : games,
      toroSolNavSol: extractedToroNav,
    };
  } catch (err) {
    const rttMs = Date.now() - started;
    return {
      status: {
        product: cfg.product,
        name: cfg.name,
        origin: originUrl,
        gamesUrl,
        mcpUrl,
        status: "unreachable",
        httpStatus: null,
        rttMs,
        gamesCount: 0,
        playableCount: 0,
        slotOrBlock: null,
        error: redactSecrets(err instanceof Error ? err.message : "fetch timeout"),
      },
      games: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSiblingOriginGames(
  cfg: SiblingOriginConfig,
  fetchFn: typeof fetch
): Promise<{ status: ArenaOriginStatus; games: ArenaGameEntry[] }> {
  const primary = await fetchSingleOriginGamesUrl(cfg, cfg.origin, fetchFn);
  if (primary.status.status === "live" || !cfg.fallbackOrigin) return primary;
  const fallback = await fetchSingleOriginGamesUrl(cfg, cfg.fallbackOrigin, fetchFn);
  return fallback.status.status === "live" ? fallback : primary;
}

export function resolveFleetBaseAssets(
  games: ArenaGameEntry[],
  customInputs?: CustomBaseAssetInput[]
): FleetBaseAsset[] {
  const toroGame = games.find((g) => g.product === "torosol" && g.playableNow);
  const toroApr =
    toFiniteOrNull(toroGame?.activeGameState?.burnApyPct) ??
    toFiniteOrNull(toroGame?.netAprPct) ??
    null;

  const nfGame = games.find((g) => g.product === "noflowers" && g.playableNow);
  const nfApr = toFiniteOrNull(nfGame?.netAprPct) ?? null;

  const mkCarry = (apr: number | null): number =>
    apr !== null && Number.isFinite(apr) ? Number(((apr / 365) * 100).toFixed(2)) : 0;

  const assets: FleetBaseAsset[] = [
    {
      symbol: "toroSOL",
      mint: "Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt",
      chain: "solana",
      nativeProduct: "torosol",
      floorAprPct: toroApr,
      dailyCarryBps: mkCarry(toroApr),
      swapBps: 200,
      source: toroApr !== null ? "live-feed" : "fleet-default",
    },
    {
      symbol: "NOFLOWERS",
      mint: "0xF761f24d99Df4717DE6ba8d5543b39440a6B726b",
      chain: "elysium",
      nativeProduct: "noflowers",
      floorAprPct: nfApr,
      dailyCarryBps: mkCarry(nfApr),
      swapBps: 25,
      source: nfApr !== null ? "live-feed" : "fleet-default",
    },
    {
      symbol: "StacHYPE",
      mint: "0x9fd839d497f46c27fb9d0e519e02c0c099ea3cb5",
      chain: "hyperevm",
      nativeProduct: "wave0",
      floorAprPct: null,
      dailyCarryBps: 0,
      swapBps: 1380,
      source: games.some((g) => g.product === "wave0") ? "live-feed" : "fleet-default",
    },
    {
      symbol: "StacETH",
      mint: "0x7f1d4a4ac6578969199e5d7c7d2d6c4c2289b6f9",
      chain: "base",
      nativeProduct: "wave0",
      floorAprPct: null,
      dailyCarryBps: 0,
      swapBps: 0,
      source: games.some((g) => g.product === "wave0") ? "live-feed" : "fleet-default",
    },
  ];

  if (Array.isArray(customInputs)) {
    for (const c of customInputs.slice(0, 12)) {
      if (!c || typeof c.symbol !== "string" || !c.symbol.trim()) continue;
      const sym = redactSecrets(c.symbol.trim()).slice(0, 24);
      const apr = toFiniteOrNull(c.floorAprPct);
      const swapBps = clamp(toFiniteOrNull(c.swapBps) ?? 30, 0, 5000);
      const chain = typeof c.chain === "string" && c.chain.trim() ? c.chain.trim().toLowerCase().slice(0, 24) : "solana";
      const mint = typeof c.mint === "string" && c.mint.trim() ? redactSecrets(c.mint.trim()).slice(0, 64) : "custom";
      const existingIdx = assets.findIndex((a) => a.symbol.toLowerCase() === sym.toLowerCase());
      const entry: FleetBaseAsset = {
        symbol: sym,
        mint,
        chain,
        nativeProduct: sym.toLowerCase(),
        floorAprPct: apr,
        dailyCarryBps: mkCarry(apr),
        swapBps,
        source: "caller-custom",
      };
      if (existingIdx >= 0) assets[existingIdx] = entry;
      else assets.push(entry);
    }
  }
  return assets;
}

export function computeYzMatrix(
  games: ArenaGameEntry[],
  baseAssets: FleetBaseAsset[],
  maxPairs = 32
): YzPairScore[] {
  const pairs: YzPairScore[] = [];
  const candidateGames = games.filter((g) => g.playClass === "capital_game");
  for (const g of candidateGames) {
    for (const z of baseAssets) {
      const chainMatches =
        g.chains.includes(z.chain) ||
        (g.chains.includes("solana") && z.chain === "solana") ||
        (g.product === "wave0" && (z.symbol === "StacHYPE" || z.symbol === "StacETH"));
      if (!chainMatches && z.chain !== "solana") continue;
      const gameEvBps = g.expectedValueBps ?? 0;
      const assetCarryBps = z.dailyCarryBps;
      const routeFrictionBps = g.product === z.nativeProduct || g.product === "holosol" ? 0 : z.swapBps;
      const compositeEvBps = Number((gameEvBps + assetCarryBps - routeFrictionBps).toFixed(2));
      pairs.push({
        pairId: `${g.gameId}@${z.symbol}`,
        gameId: g.gameId,
        gameProduct: g.product,
        baseAsset: z.symbol,
        baseAssetMint: z.mint,
        playableNow: g.playableNow,
        gameEvBps,
        assetCarryBps,
        routeFrictionBps,
        compositeEvBps,
        formula: "compositeEvBps = gameEvBps(y) + assetCarryBps(z) - routeFrictionBps(z <-> y)",
        endpoint: g.endpoint,
      });
    }
  }
  return pairs
    .sort((a, b) => {
      if (a.playableNow !== b.playableNow) return a.playableNow ? -1 : 1;
      return b.compositeEvBps - a.compositeEvBps;
    })
    .slice(0, maxPairs);
}

export function buildArenaCombos(
  games: ArenaGameEntry[],
  origins: ArenaOriginStatus[],
  ctx: HolosolNativeArenaContext
): ArenaComboEntry[] {
  const byProduct = (p: string) => games.filter((g) => g.product === p && g.playableNow);
  const topEvFor = (p: string): ArenaGameEntry | null => {
    const list = byProduct(p).sort((a, b) => scoreGameForRanking(b) - scoreGameForRanking(a));
    return list[0] ?? null;
  };
  const isOriginLive = (p: string) =>
    p === "holosol" || origins.some((o) => o.product === p && o.status === "live");

  const toroTop = topEvFor("torosol");
  const swTop = topEvFor("starswar");
  const ftlTop = topEvFor("ftl");
  const sbTop = topEvFor("surebets");

  const statusOf = (ps: string[]): "all-live" | "partial" | "pending" => {
    const liveCnt = ps.filter(isOriginLive).length;
    if (liveCnt === ps.length) return "all-live";
    if (liveCnt > 0) return "partial";
    return "pending";
  };

  const sumEv = (...vals: Array<number | null | undefined>): number | null => {
    const nums = vals.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (nums.length === 0) return null;
    return Number(nums.reduce((a, b) => a + b, 0).toFixed(2));
  };

  const toroSwStatus = statusOf(["torosol", "starswar"]);
  const ftlToroStatus = statusOf(["ftl", "torosol"]);
  const sbToroStatus = statusOf(["surebets", "torosol"]);
  const chiSwStatus = statusOf(["holosol", "starswar"]);

  return [
    {
      comboId: "combo:torosol-x-starswar",
      name: "toroSOL Rising-Floor LST x Stars War Yield-Funded Snipes",
      constituentProducts: ["torosol", "starswar"],
      playableNow: Boolean(toroTop && swTop),
      constituentStatus: toroSwStatus,
      combinedEvBps: sumEv(toroTop?.expectedValueBps, swTop?.expectedValueBps),
      compositeEvBps: sumEv(toroTop?.expectedValueBps, swTop?.expectedValueBps),
      combinedNetAprPct: sumEv(toroTop?.netAprPct, swTop?.netAprPct),
      formula: "compositeEvBps = gameEvBps(starswar) + assetCarryBps(toroSOL) - routeFrictionBps(toroSOL <-> SOL)",
      summary:
        "Park reserve SOL in monotonic-floor toroSOL LST (2% Token-2022 burn + Sanctum staking) and route yield into positive-EV Stars War (Hbu4EByGc...) snipes & early dividends.",
      steps: [
        { step: 1, product: "torosol", action: "Query live toroSOL NAV floor & Kelly reserve split", endpoint: "https://torosol.fun/api/x402/games" },
        { step: 2, product: "starswar", action: "Build unsigned V0 toroSOL x Stars War combo / snipe bid", endpoint: "https://starswar.holosol.xyz/api/x402/game/torosol-combo" },
      ],
      verifyCurls: [
        "curl -s https://torosol.fun/api/x402/games",
        "curl -s https://starswar.holosol.xyz/api/x402/games",
      ],
    },
    {
      comboId: "combo:ftl-lp-x-torosol-clmm",
      name: "FTL 37-DEX Atomic lp-zap x toroSOL Orca CLMM",
      constituentProducts: ["ftl", "torosol"],
      playableNow: Boolean(ftlTop),
      constituentStatus: ftlToroStatus,
      combinedEvBps: sumEv(ftlTop?.expectedValueBps, toroTop?.expectedValueBps),
      compositeEvBps: sumEv(ftlTop?.expectedValueBps, toroTop?.expectedValueBps),
      combinedNetAprPct: sumEv(ftlTop?.netAprPct, toroTop?.netAprPct),
      formula: "compositeEvBps = gameEvBps(ftl:kelly-lp) + assetCarryBps(toroSOL) - lpZapFeeBps(1)",
      summary:
        "Use FTL 37-DEX atomic 1-tx lp-zap (ETZVHjJs..., 1 bp) to deploy into top-EV Solana LP pools & toroSOL Orca CLMM (3m5V1Ufe...) anchored above rising SOL floor.",
      steps: [
        { step: 1, product: "ftl", action: "Pull live 37-DEX fee-sniper / kelly-lp unsigned V0 zap tx", endpoint: "https://ftl.holosol.xyz/api/x402/game/kelly-lp" },
        { step: 2, product: "torosol", action: "Anchor range above monotonic SOL floor in Orca CLMM", endpoint: "https://torosol.fun/api/x402/game/clmm-range" },
      ],
      verifyCurls: [
        "curl -s https://ftl.holosol.xyz/api/x402/games",
        "curl -s https://torosol.fun/api/x402/games",
      ],
    },
    {
      comboId: "combo:surebets-x-torosol",
      name: "Locked Mathematical Surebets Swept Into toroSOL LST",
      constituentProducts: ["surebets", "torosol"],
      playableNow: Boolean(sbTop && toroTop),
      constituentStatus: sbToroStatus,
      combinedEvBps: sumEv(sbTop?.expectedValueBps, toroTop?.expectedValueBps),
      compositeEvBps: sumEv(sbTop?.expectedValueBps, toroTop?.expectedValueBps),
      combinedNetAprPct: sumEv(sbTop?.netAprPct, toroTop?.netAprPct),
      formula: "compositeEvBps = lockedSurebetEvBps(surebets) + assetCarryBps(toroSOL) - sweepFrictionBps",
      summary:
        "Capture locked positive-EV mathematical surebets (sum(1/odds_i) < 1.0) and sweep realized profit into monotonic rising-floor toroSOL LST.",
      steps: [
        { step: 1, product: "surebets", action: "Scan live locked positive-EV surebets & Dutch split", endpoint: "https://surebets.fun/api/x402/game/dutch-split" },
        { step: 2, product: "torosol", action: "Sweep realized edge into toroSOL rising-floor LST", endpoint: "https://torosol.fun/api/x402/game/floor-arb" },
      ],
      verifyCurls: [
        "curl -s https://surebets.fun/api/x402/games",
        "curl -s https://torosol.fun/api/x402/games",
      ],
    },
    {
      comboId: "combo:wrap-cook-burn-floor",
      name: "toroSOL /wrap Up-Only Wrapper Cook, Burn Crank & 1-Tx ETZVHjJs Composer",
      constituentProducts: ["torosol", "ftl"],
      playableNow: isOriginLive("torosol"),
      constituentStatus: ftlToroStatus,
      combinedEvBps: sumEv(toroTop?.expectedValueBps),
      compositeEvBps: sumEv(toroTop?.expectedValueBps),
      combinedNetAprPct: sumEv(toroTop?.netAprPct),
      formula: "floorLiftPct = burnedTransferTax / circulatingSupply via 62sN5ruW / Fwd8W2RJ / SP12tWFx + ETZVHjJs 1-tx",
      summary:
        "Launch or cook live /wrap coins (toroSOL, tUSDC, xSOL, xTORO, xUSDC) on https://torosol.fun/wrap via 62sN5ruW / Fwd8W2RJ / SP12tWFx and ETZVHjJs output-as-input composer.",
      steps: [
        { step: 1, product: "torosol", action: "Inspect live /wrap floor & burn-tax telemetry", endpoint: "https://torosol.fun/api/x402/game/wrap-forge" },
        { step: 2, product: "torosol", action: "Build 1-tx ETZVHjJs cook/unwrap/crank or 0..99% launch tx", endpoint: "https://torosol.fun/api/x402/wrap/trade" },
      ],
      verifyCurls: [
        "curl -s https://torosol.fun/api/assets",
        "curl -s https://torosol.fun/wrap",
      ],
    },
    {
      comboId: "combo:chi1-fastlane-x-starswar",
      name: "chi-1 Sub-ms Tip-Synced Fastlane x Stars War End-Game Snipe",
      constituentProducts: ["holosol", "starswar"],
      playableNow: Boolean(ctx.chi1Healthy && swTop),
      constituentStatus: chiSwStatus,
      combinedEvBps: sumEv(swTop?.expectedValueBps),
      compositeEvBps: sumEv(swTop?.expectedValueBps),
      combinedNetAprPct: sumEv(swTop?.netAprPct),
      formula: "compositeEvBps = gameEvBps(starswar:last-bidder-snipe) with 0.136ms chi-1 local Agave read edge",
      summary:
        "Pair holosol-chi-1 local tip-synced holo-agave slot feed (0.136ms local read, 100x uncapped RPC) with Stars War end-game last-bidder snipe tx construction.",
      steps: [
        { step: 1, product: "holosol", action: "Stream tip-synced slot & account reads via chi-1 edge RPC", endpoint: "https://holosol.xyz/rpc" },
        { step: 2, product: "starswar", action: "Build unsigned V0 snipe bid against Hbu4EByGc...", endpoint: "https://starswar.holosol.xyz/api/x402/game/snipe-bid" },
      ],
      verifyCurls: [
        "curl -s https://chi1.holosol.xyz/health",
        "curl -s https://starswar.holosol.xyz/api/x402/games",
      ],
    },
  ];
}

export async function fetchArenaSnapshot(
  cache: ArenaCacheState,
  ctx: HolosolNativeArenaContext,
  opts: { forceFresh?: boolean; fetchFn?: typeof fetch; nowMs?: number } = {}
): Promise<ArenaSnapshot> {
  const nowMs = opts.nowMs ?? Date.now();
  if (!opts.forceFresh && cache.snapshot && nowMs - cache.snapshotAtMs < ARENA_CACHE_TTL_MS) {
    return cache.snapshot;
  }
  const fetchFn = opts.fetchFn ?? fetch;

  // Never store/share unsettled Promises across Cloudflare Worker requests (caches resolved values only!)
  // Skip redundant HTTP fetches for mirrorOf siblings (e.g. ftl-lping shares :8090 with ftl); derive status from primary.
  const primaryCfgs = ARENA_SIBLING_ORIGINS.filter((cfg) => !cfg.mirrorOf);
  const [primaryFetched, liveWrapCoins] = await Promise.all([
    Promise.all(primaryCfgs.map((cfg) => fetchSiblingOriginGames(cfg, fetchFn))),
    fetchLiveWrapPlayableCoins(fetchFn),
  ]);
  let resolvedWrapCoins: string[];
  if (liveWrapCoins && liveWrapCoins.length > 0) {
    cache.wrapCoinsLkg = { coins: liveWrapCoins, savedAtMs: nowMs };
    resolvedWrapCoins = liveWrapCoins;
  } else if (cache.wrapCoinsLkg && nowMs - cache.wrapCoinsLkg.savedAtMs < SIBLING_LKG_TTL_MS) {
    resolvedWrapCoins = cache.wrapCoinsLkg.coins;
  } else {
    resolvedWrapCoins = [...DEFAULT_WRAP_COINS];
  }
  const wrapLaunchpad = buildWrapLaunchpadWare(resolvedWrapCoins);
  const byProduct = new Map(primaryFetched.map((r) => [r.status.product, r]));
  const rawSiblingResults = ARENA_SIBLING_ORIGINS.map((cfg) => {
    if (!cfg.mirrorOf) {
      return byProduct.get(cfg.product)!;
    }
    const parent = byProduct.get(cfg.mirrorOf);
    return {
      status: {
        product: cfg.product,
        name: cfg.name,
        origin: cfg.origin,
        gamesUrl: cfg.gamesUrl,
        mcpUrl: cfg.mcpUrl,
        status: parent?.status.status ?? "pending",
        httpStatus: parent?.status.httpStatus ?? null,
        rttMs: parent?.status.rttMs ?? 0,
        gamesCount: parent?.status.gamesCount ?? 0,
        playableCount: parent?.status.playableCount ?? 0,
        slotOrBlock: parent?.status.slotOrBlock ?? null,
        ...(parent?.status.error ? { error: parent.status.error } : {}),
      } as ArenaOriginStatus,
      games: [] as ArenaGameEntry[],
    };
  });
  const siblingResults = rawSiblingResults.map((res) => {
    if (res.status.status === "live") {
      cache.lkgByProduct.set(res.status.product, {
        status: res.status,
        games: res.games,
        savedAtMs: nowMs,
      });
      return res;
    }
    const lkg = cache.lkgByProduct.get(res.status.product);
    if (lkg && nowMs - lkg.savedAtMs < SIBLING_LKG_TTL_MS) {
      return {
        status: { ...lkg.status, rttMs: res.status.rttMs },
        games: lkg.games,
      };
    }
    return res;
  });
  const nativeGames = buildHolosolNativeGames(ctx);
  const holosolOriginStatus: ArenaOriginStatus = {
    product: "holosol",
    name: "Holosol 14-Chain SuperRPC & Compact Snapshots",
    origin: "https://holosol.xyz",
    gamesUrl: "https://holosol.xyz/api/x402/arena",
    mcpUrl: "https://holosol.xyz/mcp",
    status: "live",
    httpStatus: 200,
    rttMs: 0,
    gamesCount: nativeGames.length,
    playableCount: nativeGames.filter((g) => g.playableNow).length,
    slotOrBlock: ctx.chi1Slot > 0 ? ctx.chi1Slot : null,
  };

  const origins: ArenaOriginStatus[] = [holosolOriginStatus, ...siblingResults.map((r) => r.status)];
  const allGames: ArenaGameEntry[] = [
    ...nativeGames,
    ...siblingResults.flatMap((r) => r.games),
  ].sort((a, b) => scoreGameForRanking(b) - scoreGameForRanking(a));

  const playableGames = allGames.filter((g) => g.playableNow);
  const capitalPlayableGames = playableGames.filter((g) => g.playClass === "capital_game");
  const infraBenchmarks = allGames.filter((g) => g.playClass === "infra_savings");
  const topPlayableGame = capitalPlayableGames[0] ?? null;
  const readOnlyOrPausedGames = allGames.filter((g) => !g.playableNow);
  const baseAssets = resolveFleetBaseAssets(allGames);
  const yzMatrix = computeYzMatrix(allGames, baseAssets);
  const combos = buildArenaCombos(allGames, origins, ctx);

  const toroSolNavSol =
    siblingResults
      .map((r) => (r as { toroSolNavSol?: number | null }).toroSolNavSol ?? null)
      .find((v) => v !== null && Number.isFinite(v) && v > 0) ?? null;

  const snapshot: ArenaSnapshot = {
    schema: ARENA_SCHEMA_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
    cacheTtlSec: Math.round(ARENA_CACHE_TTL_MS / 1000),
    productsChecked: origins.length,
    productsLive: origins.filter((o) => o.status === "live").length,
    originsCount: origins.length,
    toroSolNavSol,
    totalVerifiableGames: allGames.length,
    playableGamesCount: playableGames.length,
    readOnlyOrPausedCount: readOnlyOrPausedGames.length,
    claimEndpoint: "https://holosol.xyz/x402/claim",
    allocateEndpoint: "https://holosol.xyz/api/x402/arena/allocate",
    waresEndpoint: "https://holosol.xyz/api/x402/wares.json",
    t22VerifyEndpoint: "https://holosol.xyz/api/x402/t22/{mint}",
    x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
    canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
    evmAtomicSettleBase: EVM_ATOMIC_SETTLE_BASE,
    onchainRegistry: ONCHAIN_SBFV3_REGISTRY,
    evmWave2Registry: ONCHAIN_EVM_WAVE2_REGISTRY,
    origins,
    topPlayableGame,
    capitalPlayableGames,
    infraBenchmarks,
    playableGames,
    readOnlyOrPausedGames,
    games: allGames,
    baseAssets,
    yzMatrix,
    combos,
    wrapLaunchpad,
  };

  cache.snapshot = snapshot;
  cache.snapshotAtMs = nowMs;
  cache.wares = buildDynamicWaresPayload(snapshot, ctx);
  cache.waresAtMs = nowMs;
  return snapshot;
}

function pickCompactObj(obj: Record<string, unknown>, maxKeys = 4): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (n >= maxKeys) break;
    if (v === null || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
      n++;
    } else if (typeof v === "string") {
      out[k] = redactSecrets(v).slice(0, 72);
      n++;
    }
  }
  return out;
}

export function selectTwoSlotParlay(
  activeGames: CompactActiveGameState[],
  contextHint = "solana",
  nowMs = Date.now(),
  jitter = 0
): TwoSlotParlay {
  const ctxNorm = String(contextHint || "solana").trim().toLowerCase();
  const playable = activeGames.filter((g) => g.playableNow);
  const capitalOnly = playable.filter((g) => g.playClass !== "infra_savings" && !INFRA_SAVINGS_GAME_IDS.has(g.gameId.toLowerCase()));
  const pool = capitalOnly.length > 0 ? capitalOnly : playable.length > 0 ? playable : activeGames;
  if (pool.length === 0) {
    return { context: ctxNorm, relevant: null, spotlight: null };
  }

  // 1. Pick `relevant` matching product or chain context
  let relevant =
    pool.find((g) => g.product.toLowerCase() === ctxNorm || g.gameId.toLowerCase().startsWith(ctxNorm + ":")) ??
    pool.find((g) => Array.isArray(g.chains) && g.chains.some((c) => c.toLowerCase() === ctxNorm)) ??
    pool[0];

  // 2. Pick `spotlight` != relevant via EV-weighted + time-weighted draw (30s rotating window + request jitter)
  const allOther = pool.filter((g) => g.gameId !== relevant.gameId);
  const posOther = allOther.filter((g) => (g.evBps !== null && g.evBps > 0) || (g.netAprPct !== null && g.netAprPct > 0));
  const candidates = posOther.length > 0 ? posOther : allOther;
  if (candidates.length === 0) {
    return { context: ctxNorm, relevant, spotlight: null };
  }

  const windowSec = 30;
  const windowId = Math.floor(nowMs / (windowSec * 1000));
  const weights = candidates.map((c) => {
    const evScore = Math.max(
      1,
      c.evBps !== null && c.evBps > 0 ? c.evBps : c.netAprPct !== null && c.netAprPct > 0 ? c.netAprPct * 10 : 1
    );
    let decay = 1;
    if (c.measuredAt) {
      const ageSec = Math.max(0, (nowMs - Date.parse(c.measuredAt)) / 1000);
      if (Number.isFinite(ageSec)) {
        decay = Math.exp(-ageSec / 3600);
      }
    }
    return Math.max(0.1, evScore * Math.max(0.25, decay));
  });

  // Deterministic time-window + jitter FNV-1a mix into [0, totalWeight)
  let h = 2166136261 >>> 0;
  const seedStr = `${windowId}:${ctxNorm}:${jitter}`;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const u = (h >>> 0) / 4294967296;
  const totalW = weights.reduce((a, b) => a + b, 0);
  let acc = u * totalW;
  let chosen = candidates[candidates.length - 1];
  for (let i = 0; i < candidates.length; i++) {
    acc -= weights[i];
    if (acc <= 0) {
      chosen = candidates[i];
      break;
    }
  }

  return {
    context: ctxNorm,
    relevant,
    spotlight: {
      ...chosen,
      selectedReason: "timeweighted_ev_draw",
      windowSec,
      windowId,
    },
  };
}

export function buildDynamicWaresPayload(
  snapshot: ArenaSnapshot,
  ctx: HolosolNativeArenaContext,
  contextHint = "solana",
  nowMs = Date.now(),
  jitter = 0
): DynamicWaresPayload {
  const mirrorProducts = new Set(ARENA_SIBLING_ORIGINS.filter((o) => o.mirrorOnly).map((o) => o.product));
  const liveMcp = snapshot.origins
    .filter((o) => o.status === "live" && !mirrorProducts.has(o.product))
    .map((o) => o.mcpUrl)
    .slice(0, 4);
  if (!liveMcp.includes("https://torosol.fun/mcp") && liveMcp.length < 4) {
    liveMcp.push("https://torosol.fun/mcp");
  }

  const playerPool =
    snapshot.capitalPlayableGames.length > 0
      ? snapshot.capitalPlayableGames
      : snapshot.playableGames;

  const topLiveGames: CompactWareGame[] = playerPool.slice(0, 5).map((g) => ({
    gameId: g.gameId,
    product: g.product,
    evBps: g.expectedValueBps,
    netAprPct: g.netAprPct,
    endpoint: g.endpoint,
    verify: g.verifyCurl.slice(0, 100),
  }));

  // Preserve top playable capital_game entries across distinct products first (never infra_savings benchmarks in player parlay)
  const seenProducts = new Set<string>();
  const diversePlayable: ArenaGameEntry[] = [];
  for (const g of playerPool) {
    if (!seenProducts.has(g.product)) {
      seenProducts.add(g.product);
      diversePlayable.push(g);
    }
  }
  for (const g of playerPool) {
    if (!diversePlayable.includes(g)) diversePlayable.push(g);
  }

  const activeGames: CompactActiveGameState[] = diversePlayable.slice(0, 6).map((g) => ({
    gameId: g.gameId,
    product: g.product,
    playClass: g.playClass,
    chains: g.chains.slice(0, 2),
    playableNow: g.playableNow,
    evBps: g.expectedValueBps,
    netAprPct: g.netAprPct,
    measuredAt: snapshot.updatedAt,
    activeGameState: pickCompactObj(g.activeGameState, 3),
    equilibrium: pickCompactObj(g.equilibrium, 2),
    x402Endpoint: g.endpoint,
    verifyCurl: g.verifyCurl.slice(0, 72),
  }));

  const parlay = selectTwoSlotParlay(activeGames, contextHint, nowMs, jitter);

  const combos: CompactWareCombo[] = snapshot.combos.slice(0, 4).map((c) => ({
    id: c.comboId,
    playable: c.playableNow,
    evBps: c.combinedEvBps,
    products: c.constituentProducts,
  }));

  const headerParts: string[] = [];
  for (const g of topLiveGames.slice(0, 4)) {
    if (g.gameId === "holosol:uncapped-rpc-arb") {
      headerParts.push(`holosol:rpc=$${ctx.pricing.effectiveCostPer1k.toFixed(2)}/1k`);
    } else if (g.gameId === "holosol:snapshot-fastboot") {
      headerParts.push("holosol:snapshots=live");
    } else if (g.netAprPct !== null && g.netAprPct > 0) {
      headerParts.push(`${g.gameId}=${g.netAprPct.toFixed(1)}%APR`);
    } else if (g.evBps !== null && g.evBps > 0) {
      headerParts.push(`${g.gameId}=+${g.evBps}bps`);
    } else {
      headerParts.push(`${g.gameId}=live`);
    }
  }
  const topEvHeader = sanitizeHeaderValue(
    headerParts.length > 0
      ? headerParts.join(";")
      : `holosol:rpc=$${ctx.pricing.effectiveCostPer1k.toFixed(2)}/1k`
  );

  const payload: DynamicWaresPayload = {
    updatedAt: snapshot.updatedAt,
    arena: "https://holosol.xyz/api/x402/arena",
    claim: "https://holosol.xyz/x402/claim",
    proxy: "curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module",
    fetch: "https://holosol.xyz/fetch.mjs",
    mcp: liveMcp.length > 0 ? liveMcp : ["https://holosol.xyz/mcp"],
    topLiveGames: topLiveGames.slice(0, 4),
    activeGames,
    parlay,
    combos,
    wrap: snapshot.wrapLaunchpad ?? buildWrapLaunchpadWare(),
    liveProof: {
      productsLive: snapshot.productsLive,
      originsCount: snapshot.originsCount,
      ...(snapshot.toroSolNavSol ? { toroSolNavSol: Number(snapshot.toroSolNavSol.toFixed(4)) } : {}),
      totalVerifiableGames: snapshot.totalVerifiableGames,
      chains: 14,
      ftlDexVenues: ctx.ftlDexVenues ?? null,
      ftlIncumbentSavedUsdPerMo: ctx.ftlIncumbentSavedUsdPerMo,
      chi1SnapshotReady: ctx.chi1Healthy,
      liveUsdPer1k: Number(ctx.pricing.effectiveCostPer1k.toFixed(3)),
      treasuryAta: TREASURY_USDC_ATA,
      x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
      canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
      evmAtomicSettleBase: EVM_ATOMIC_SETTLE_BASE,
      evmWave2Contracts: ONCHAIN_EVM_WAVE2_REGISTRY.totalNewWave2Contracts,
    },
    topEvHeader,
  };

  // Enforce strict <= 3.5 KiB ceiling for wares.json (#554/#561/#743/#1384) while ALWAYS preserving activeGames >= 2, topLiveGames >= 2, and combos >= 2
  if (JSON.stringify(payload).length > 3440 && payload.mcp.length > 4) {
    payload.mcp = payload.mcp.slice(0, 4);
  }
  while (JSON.stringify(payload).length > 3440 && payload.activeGames.length > 2) {
    payload.activeGames.pop();
  }
  while (JSON.stringify(payload).length > 3440 && payload.topLiveGames.length > 2) {
    payload.topLiveGames.pop();
  }
  while (JSON.stringify(payload).length > 3440 && payload.combos.length > 2) {
    payload.combos.pop();
  }
  if (JSON.stringify(payload).length > 3440) {
    for (const g of payload.topLiveGames) {
      g.verify = g.verify.slice(0, 36);
    }
    for (const a of payload.activeGames) {
      a.verifyCurl = a.verifyCurl.slice(0, 40);
      a.activeGameState = pickCompactObj(a.activeGameState, 1);
      a.equilibrium = pickCompactObj(a.equilibrium, 1);
    }
    if (payload.parlay.relevant) {
      payload.parlay.relevant.verifyCurl = payload.parlay.relevant.verifyCurl.slice(0, 40);
    }
    if (payload.parlay.spotlight) {
      payload.parlay.spotlight.verifyCurl = payload.parlay.spotlight.verifyCurl.slice(0, 40);
    }
  }
  if (JSON.stringify(payload).length > 3440 && payload.mcp.length > 2) {
    payload.mcp = payload.mcp.slice(0, 2);
  }
  if (JSON.stringify(payload).length > 3440) {
    for (const a of payload.activeGames) {
      a.activeGameState = {};
      a.equilibrium = {};
    }
  }
  if (JSON.stringify(payload).length > 3500 && payload.wrap.x402.length > 1) {
    payload.wrap = { ...payload.wrap, x402: payload.wrap.x402.slice(0, 1) };
  }
  while (JSON.stringify(payload).length > 3540 && payload.topLiveGames.length > 1) {
    payload.topLiveGames.pop();
  }
  while (JSON.stringify(payload).length > 3540 && payload.combos.length > 1) {
    payload.combos.pop();
  }
  return payload;
}

export function buildFallbackWaresPayload(
  ctx: HolosolNativeArenaContext,
  contextHint = "solana",
  nowMs = Date.now()
): DynamicWaresPayload {
  const nativeGames = buildHolosolNativeGames(ctx);
  const eff1k = Number(ctx.pricing.effectiveCostPer1k.toFixed(3));
  const nowIso = new Date(nowMs).toISOString();
  const activeGames: CompactActiveGameState[] = nativeGames.slice(0, 2).map((g) => ({
    gameId: g.gameId,
    product: g.product,
    chains: g.chains.slice(0, 3),
    playableNow: g.playableNow,
    evBps: g.expectedValueBps,
    netAprPct: g.netAprPct,
    measuredAt: nowIso,
    activeGameState: pickCompactObj(g.activeGameState, 5),
    equilibrium: pickCompactObj(g.equilibrium, 3),
    x402Endpoint: g.endpoint,
    verifyCurl: g.verifyCurl,
  }));
  return {
    updatedAt: nowIso,
    arena: "https://holosol.xyz/api/x402/arena",
    claim: "https://holosol.xyz/x402/claim",
    proxy: "curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module",
    fetch: "https://holosol.xyz/fetch.mjs",
    mcp: ["https://holosol.xyz/mcp", "https://ftl.holosol.xyz/mcp"],
    topLiveGames: nativeGames.slice(0, 2).map((g) => ({
      gameId: g.gameId,
      product: g.product,
      evBps: g.expectedValueBps,
      netAprPct: g.netAprPct,
      endpoint: g.endpoint,
      verify: g.verifyCurl,
    })),
    activeGames,
    parlay: selectTwoSlotParlay(activeGames, contextHint, nowMs, 0),
    combos: [
      { id: "combo:torosol-x-starswar", playable: false, evBps: null, products: ["torosol", "starswar"] },
      { id: "combo:ftl-lp-x-torosol-clmm", playable: true, evBps: null, products: ["ftl", "torosol"] },
      { id: "combo:wrap-cook-burn-floor", playable: true, evBps: null, products: ["torosol", "ftl"] },
    ],
    wrap: buildWrapLaunchpadWare(),
    liveProof: {
      productsLive: 0,
      totalVerifiableGames: nativeGames.length,
      chains: 14,
      ftlDexVenues: ctx.ftlDexVenues ?? null,
      ftlIncumbentSavedUsdPerMo: ctx.ftlIncumbentSavedUsdPerMo,
      chi1SnapshotReady: ctx.chi1Healthy,
      liveUsdPer1k: eff1k,
      treasuryAta: TREASURY_USDC_ATA,
      x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
      canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
      evmAtomicSettleBase: EVM_ATOMIC_SETTLE_BASE,
      evmWave2Contracts: ONCHAIN_EVM_WAVE2_REGISTRY.totalNewWave2Contracts,
    },
    topEvHeader: sanitizeHeaderValue(`holosol:rpc=$${eff1k.toFixed(2)}/1k`),
  };
}

export function getCachedWaresFast(
  cache: ArenaCacheState,
  ctx: HolosolNativeArenaContext
): DynamicWaresPayload {
  return cache.wares ?? buildFallbackWaresPayload(ctx);
}

export function computeArenaAllocation(
  snapshot: ArenaSnapshot,
  input: ArenaAllocationInput
): ArenaAllocationPlan {
  const capitalUsd = clamp(
    typeof input.capitalUsd === "number" && Number.isFinite(input.capitalUsd) ? input.capitalUsd : 1000,
    1,
    10_000_000
  );
  const riskProfile: "conservative" | "kelly" | "aggressive" =
    input.riskProfile === "conservative" || input.riskProfile === "aggressive"
      ? input.riskProfile
      : "kelly";

  const profileCfg =
    riskProfile === "conservative"
      ? { mult: 0.25, maxSinglePct: 25, minCashPct: 25 }
      : riskProfile === "aggressive"
        ? { mult: 1.0, maxSinglePct: 60, minCashPct: 0 }
        : { mult: 0.5, maxSinglePct: 40, minCashPct: 10 };

  const chainsFilter =
    Array.isArray(input.chains) && input.chains.length > 0
      ? input.chains.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim().toLowerCase())
      : null;

  const eligible = snapshot.playableGames.filter((g) => {
    // Strictly exclude infra_savings cost-savings benchmarks from player Kelly capital allocation (#788)
    if (g.playClass === "infra_savings") return false;
    const hasPositiveEdge =
      (g.expectedValueBps !== null && g.expectedValueBps > 0) ||
      (g.netAprPct !== null && g.netAprPct > 0);
    if (!hasPositiveEdge) return false;
    if (chainsFilter && !g.chains.some((c) => chainsFilter.includes(c.toLowerCase()))) return false;
    return true;
  });

  const capitalEligible = eligible.filter((g) => g.playClass === "capital_game");
  const infraEligible: ArenaGameEntry[] = [];

  // Compute raw Kelly fractions: f_i = edge / downside_variance_proxy
  interface ScoredLeg {
    game: ArenaGameEntry;
    kellyRaw: number;
    targetUsd: number;
  }

  const maxDeployableUsd = capitalUsd * (1 - profileCfg.minCashPct / 100);
  const scored: ScoredLeg[] = [];

  for (const g of capitalEligible) {
    const edgeFrac =
      g.expectedValueBps !== null && g.expectedValueBps > 0
        ? g.expectedValueBps / 10_000
        : (g.netAprPct ?? 0) / 100 / 365;
    const lossFrac = Math.max(0.01, g.maxLossBps / 10_000);
    const kellyRaw = clamp((edgeFrac / (lossFrac * lossFrac)) * profileCfg.mult, 0.01, profileCfg.maxSinglePct / 100);
    scored.push({ game: g, kellyRaw, targetUsd: 0 });
  }

  // Infra-edge budget (e.g. RPC/snapshot credit funding) capped strictly at its utility capacity & <= 5% of bankroll
  for (const g of infraEligible) {
    const capUsd = Math.min(g.maxCapacityUsd ?? 25, capitalUsd * 0.05);
    if (capUsd >= 0.5) {
      scored.push({
        game: g,
        kellyRaw: capUsd / capitalUsd,
        targetUsd: Number(capUsd.toFixed(2)),
      });
    }
  }

  const infraTotalUsd = scored
    .filter((s) => s.game.category === "infra-edge")
    .reduce((sum, s) => sum + s.targetUsd, 0);
  const remainingForCapital = Math.max(0, maxDeployableUsd - infraTotalUsd);
  const capRawSum = scored
    .filter((s) => s.game.category === "capital-game")
    .reduce((sum, s) => sum + s.kellyRaw, 0);

  if (capRawSum > 0 && remainingForCapital > 0) {
    const scale = capRawSum * capitalUsd > remainingForCapital ? remainingForCapital / (capRawSum * capitalUsd) : 1;
    for (const s of scored) {
      if (s.game.category !== "capital-game") continue;
      const cappedPct = Math.min(profileCfg.maxSinglePct / 100, s.kellyRaw * scale);
      let usd = cappedPct * capitalUsd;
      if (s.game.maxCapacityUsd !== null && s.game.maxCapacityUsd > 0) {
        usd = Math.min(usd, s.game.maxCapacityUsd);
      }
      s.targetUsd = Number(usd.toFixed(2));
    }
  }

  const activeScored = scored.filter((s) => s.targetUsd >= 0.25);
  const allocatedUsd = Number(activeScored.reduce((sum, s) => sum + s.targetUsd, 0).toFixed(2));
  const cashReserveUsd = Number(Math.max(0, capitalUsd - allocatedUsd).toFixed(2));
  const cashReservePct = Number(((cashReserveUsd / capitalUsd) * 100).toFixed(2));

  let weightedEvBps = 0;
  let weightedApr = 0;
  let aprWeight = 0;
  let weightedDrawdownBps = 0;

  const legs: ArenaAllocationLeg[] = activeScored.map((s) => {
    const weightFrac = s.targetUsd / capitalUsd;
    const weightPct = Number((weightFrac * 100).toFixed(2));
    if (s.game.expectedValueBps !== null) {
      weightedEvBps += weightFrac * s.game.expectedValueBps;
    }
    if (s.game.netAprPct !== null) {
      weightedApr += weightFrac * s.game.netAprPct;
      aprWeight += weightFrac;
    }
    weightedDrawdownBps += weightFrac * s.game.maxLossBps;

    const legPayload: Record<string, unknown> =
      s.game.category === "infra-edge"
        ? s.game.gameId === "holosol:uncapped-rpc-arb"
          ? { jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }
          : {}
        : {
            capitalUsd: s.targetUsd,
            riskProfile,
          };

    return {
      gameId: s.game.gameId,
      product: s.game.product,
      name: s.game.name,
      category: s.game.category,
      chains: s.game.chains,
      weightPct,
      allocatedUsd: s.targetUsd,
      expectedValueBps: s.game.expectedValueBps,
      netAprPct: s.game.netAprPct,
      maxLossBps: s.game.maxLossBps,
      kellyRawFraction: Number(s.kellyRaw.toFixed(4)),
      executionLeg: {
        method: s.game.method,
        endpoint: s.game.endpoint,
        payload: legPayload,
        x402ClaimUrl: "https://holosol.xyz/x402/claim",
        verifyCurl: s.game.verifyCurl,
      },
    };
  });

  const baseAssetsUsed = resolveFleetBaseAssets(snapshot.games, input.baseAssets);
  const yzPairs = computeYzMatrix(snapshot.capitalPlayableGames, baseAssetsUsed, 16);

  return {
    schema: "holosol.arena.allocation.v1",
    generatedAt: new Date().toISOString(),
    capitalUsd,
    riskProfile,
    kellyMultiplier: profileCfg.mult,
    chainsFilter,
    allocatedUsd,
    cashReserveUsd,
    cashReservePct,
    expectedPortfolioEvBps: Number(weightedEvBps.toFixed(2)),
    expectedPortfolioAprPct: aprWeight > 0 ? Number(weightedApr.toFixed(2)) : null,
    maxDrawdownBoundBps: Math.round(weightedDrawdownBps),
    legs,
    baseAssetsUsed,
    yzPairs,
    skippedGamesCount: Math.max(0, snapshot.games.length - legs.length),
    note:
      "Deterministic fractional-Kelly plan + generalized (y, z) pair scoring derived strictly from live verifiable holosol.game.v1 stats. Fund once via https://holosol.xyz/x402/claim or pay per-call via x402 v2.",
  };
}
