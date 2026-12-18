export const PAYAI_FACILITATOR_URL = "https://facilitator.payai.network";
export const DEXTER_FACILITATOR_URL = "https://x402.dexter.cash";
export const DAYDREAMS_FACILITATOR_URL = "https://facilitator.daydreams.systems";
export const ULTRAVIOLETA_FACILITATOR_URL = "https://facilitator.ultravioletadao.xyz";
export const OPENX402_FACILITATOR_URL = "https://facilitator.openx402.ai";
export const KOBARU_FACILITATOR_URL = "https://facilitator.kobaru.io";
export const MOGAMI_FACILITATOR_URL = "https://facilitator.mogami.tech";
export const COINBASE_CDP_FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402";
export const DEFAULT_PAYAI_SOLANA_FEE_PAYER = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
export const DEFAULT_KOBARU_SOLANA_FEE_PAYER = "DGPxUsg8CXEAaniz7Qo5jXJpn5oGGBtWKQGcF2Z9XjKi";
export const DEFAULT_ULTRAVIOLETA_SOLANA_FEE_PAYER = "F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq";
export const DEFAULT_DEXTER_SOLANA_FEE_PAYER = "DeXterR2kQm8AvRHnNPatWkE46TfAcMeBDjb6FySoAb8";
export const DEFAULT_DAYDREAMS_SOLANA_FEE_PAYER = "DuQ4jFMmVABWGxabYHFkGzdyeJgS1hp4wrRuCtsJgT9a";
export const FACILITATOR_USER_AGENT = "holosol-x402/2 (+https://holosol.xyz)";
// Proven zero-key mainnet facilitators first (PayAI + Kobaru + Ultravioleta x402-rs v2 envelope);
// Daydreams (requires DAYDREAMS_API_KEY on /verify) and OpenX402 (requires address registration)
// are opt-in via env so zero external callers ever hit a broken /verify rail.
export const DEFAULT_FACILITATOR_URLS = [
  PAYAI_FACILITATOR_URL,
  KOBARU_FACILITATOR_URL,
  ULTRAVIOLETA_FACILITATOR_URL,
  DEXTER_FACILITATOR_URL,
];
export const VERIFIED_SOLANA_FACILITATOR_NAMES = new Set(["PayAI", "Kobaru", "Ultravioleta"]);

export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const USDC_SOLANA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const NATIVE_SOL_ASSET = "So11111111111111111111111111111111111111112";
export const ELYSIUM_CAIP2 = "eip155:99901";

export interface FacilitatorEnv {
  FACILITATOR_URLS?: string;
  DAYDREAMS_API_KEY?: string;
  OPENX402_REGISTERED?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  CDP_AUTH_TOKEN?: string;
  TREASURY_SOL: string;
  TREASURY_EVM?: string;
  NOFLOWERS_CA: string;
  ELYSIUM_RPC: string;
}

export interface SupportedKind {
  x402Version: number;
  scheme: string;
  network: string;
  extra?: Record<string, unknown>;
}

export interface FacilitatorNodeState {
  url: string;
  name: string;
  requiresAuth: boolean;
  supportedFetchedAtMs: number;
  kinds: SupportedKind[];
  solanaFeePayer: string | null;
  ewmaRttMs: number;
  failCount: number;
  cooldownUntilMs: number;
  lastError?: string;
}

export interface FacilitatorPool {
  nodes: FacilitatorNodeState[];
  rotationCursor: number;
}

export interface ChainUsdcRail {
  slug: string;
  network: string;
  name: string;
  asset: string;
  decimals: number;
  symbol?: string;
  eip3009Name?: string;
  eip3009Version?: string;
  assetTransferMethod?: string;
  supportsBatchSettlement?: boolean;
}

export const MULTI_CHAIN_USDC_RAILS: ChainUsdcRail[] = [
  {
    slug: "base",
    network: "eip155:8453",
    name: "Base",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6,
    eip3009Name: "USD Coin",
    eip3009Version: "2",
    supportsBatchSettlement: true,
  },
  {
    slug: "ethereum",
    network: "eip155:1",
    name: "Ethereum",
    asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    decimals: 6,
    eip3009Name: "USD Coin",
    eip3009Version: "2",
  },
  {
    slug: "optimism",
    network: "eip155:10",
    name: "Optimism",
    asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    decimals: 6,
    eip3009Name: "USD Coin",
    eip3009Version: "2",
  },
  {
    slug: "arbitrum",
    network: "eip155:42161",
    name: "Arbitrum",
    asset: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    decimals: 6,
    eip3009Name: "USD Coin",
    eip3009Version: "2",
  },
  {
    slug: "polygon",
    network: "eip155:137",
    name: "Polygon",
    asset: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    decimals: 6,
    eip3009Name: "USD Coin",
    eip3009Version: "2",
  },
  {
    slug: "avalanche",
    network: "eip155:43114",
    name: "Avalanche",
    asset: "0xB97EF9Ef8734C71904D8002F8b6bc66Dd9c48a6E",
    decimals: 6,
    eip3009Name: "USD Coin",
    eip3009Version: "2",
  },
  {
    slug: "bnb",
    network: "eip155:56",
    name: "BNB Chain",
    asset: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
    decimals: 18,
    eip3009Name: "USD Coin",
    eip3009Version: "2",
    assetTransferMethod: "permit2",
  },
  {
    slug: "monad",
    network: "eip155:143",
    name: "Monad",
    asset: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603",
    decimals: 6,
    eip3009Name: "USDC",
    eip3009Version: "2",
  },
  {
    slug: "sei",
    network: "eip155:1329",
    name: "Sei",
    asset: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392",
    decimals: 6,
    eip3009Name: "USDC",
    eip3009Version: "2",
  },
  {
    slug: "xlayer",
    network: "eip155:196",
    name: "X Layer",
    asset: "0x74b7F16337b8972027F6196A17a631aC6dE26d22",
    decimals: 6,
    symbol: "USDC",
    eip3009Name: "USD Coin",
    eip3009Version: "2",
  },
  {
    slug: "xlayer-usdt0",
    network: "eip155:196",
    name: "X Layer USDt0",
    asset: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
    decimals: 6,
    symbol: "USDt0",
    eip3009Name: "USDt0",
    eip3009Version: "1",
  },
];

const SUPPORTED_TTL_MS = 5 * 60 * 1000;

export function resolveFacilitatorUrls(env: FacilitatorEnv): string[] {
  const urls: string[] = [];
  if (env.FACILITATOR_URLS && env.FACILITATOR_URLS.trim().length > 0) {
    for (const part of env.FACILITATOR_URLS.split(",")) {
      const clean = part.trim().replace(/\/$/, "");
      if (clean && !urls.includes(clean)) urls.push(clean);
    }
  } else {
    urls.push(...DEFAULT_FACILITATOR_URLS);
    if (env.DAYDREAMS_API_KEY && !urls.includes(DAYDREAMS_FACILITATOR_URL)) {
      urls.push(DAYDREAMS_FACILITATOR_URL);
    }
    if (env.OPENX402_REGISTERED === "true" && !urls.includes(OPENX402_FACILITATOR_URL)) {
      urls.push(OPENX402_FACILITATOR_URL);
    }
  }
  const hasCdpAuth = Boolean(
    (env.CDP_API_KEY_ID && env.CDP_API_KEY_SECRET) || env.CDP_AUTH_TOKEN
  );
  if (hasCdpAuth && !urls.includes(COINBASE_CDP_FACILITATOR_URL)) {
    urls.push(COINBASE_CDP_FACILITATOR_URL);
  }
  return urls;
}

function makeFacilitatorNode(url: string): FacilitatorNodeState {
  const isPayai = url.includes("payai");
  const isDexter = url.includes("dexter");
  const isDaydreams = url.includes("daydreams");
  const isUltravioleta = url.includes("ultravioleta");
  const isOpenx402 = url.includes("openx402");
  const isKobaru = url.includes("kobaru");
  const isMogami = url.includes("mogami");
  const isCdp = url.includes("coinbase");
  const name = isPayai
    ? "PayAI"
    : isDexter
      ? "Dexter"
      : isDaydreams
        ? "Daydreams"
        : isUltravioleta
          ? "Ultravioleta"
          : isOpenx402
            ? "OpenX402"
            : isKobaru
              ? "Kobaru"
              : isMogami
                ? "Mogami"
                : isCdp
                  ? "Coinbase-CDP"
                  : url;
  const defaultKinds: SupportedKind[] = isPayai
    ? [
        { x402Version: 2, scheme: "exact", network: SOLANA_MAINNET_CAIP2, extra: { feePayer: DEFAULT_PAYAI_SOLANA_FEE_PAYER } },
        { x402Version: 2, scheme: "exact", network: "eip155:8453" },
        { x402Version: 2, scheme: "batch-settlement", network: "eip155:8453" },
        { x402Version: 2, scheme: "exact", network: "eip155:42161" },
        { x402Version: 2, scheme: "exact", network: "eip155:137" },
        { x402Version: 2, scheme: "exact", network: "eip155:43114" },
        { x402Version: 2, scheme: "exact", network: "eip155:56" },
        { x402Version: 2, scheme: "exact", network: "eip155:1329" },
        { x402Version: 2, scheme: "exact", network: "eip155:196" },
      ]
    : isDexter
      ? [
          { x402Version: 2, scheme: "exact", network: SOLANA_MAINNET_CAIP2, extra: { feePayer: DEFAULT_DEXTER_SOLANA_FEE_PAYER, minPaymentAmountAtomic: 635 } },
          { x402Version: 2, scheme: "exact", network: "eip155:8453" },
          { x402Version: 2, scheme: "exact", network: "eip155:137" },
          { x402Version: 2, scheme: "exact", network: "eip155:42161" },
          { x402Version: 2, scheme: "exact", network: "eip155:10" },
          { x402Version: 2, scheme: "exact", network: "eip155:143" },
        ]
      : isDaydreams
        ? [
            { x402Version: 2, scheme: "exact", network: "eip155:1" },
            { x402Version: 2, scheme: "exact", network: "eip155:8453" },
            { x402Version: 2, scheme: "exact", network: SOLANA_MAINNET_CAIP2, extra: { feePayer: DEFAULT_DAYDREAMS_SOLANA_FEE_PAYER } },
          ]
        : isUltravioleta
          ? [
              { x402Version: 2, scheme: "exact", network: SOLANA_MAINNET_CAIP2, extra: { feePayer: DEFAULT_ULTRAVIOLETA_SOLANA_FEE_PAYER } },
              { x402Version: 2, scheme: "exact", network: "eip155:1" },
              { x402Version: 2, scheme: "exact", network: "eip155:8453" },
              { x402Version: 2, scheme: "exact", network: "eip155:10" },
              { x402Version: 2, scheme: "exact", network: "eip155:42161" },
              { x402Version: 2, scheme: "exact", network: "eip155:137" },
              { x402Version: 2, scheme: "exact", network: "eip155:43114" },
              { x402Version: 2, scheme: "exact", network: "eip155:143" },
            ]
          : isOpenx402
            ? [
                { x402Version: 2, scheme: "exact", network: "eip155:8453" },
                { x402Version: 2, scheme: "exact", network: SOLANA_MAINNET_CAIP2 },
              ]
            : isKobaru
              ? [
                  { x402Version: 2, scheme: "exact", network: SOLANA_MAINNET_CAIP2, extra: { feePayer: DEFAULT_KOBARU_SOLANA_FEE_PAYER } },
                  { x402Version: 2, scheme: "exact", network: "eip155:8453" },
                ]
              : [];
  return {
    url,
    name,
    requiresAuth: isCdp || isDaydreams,
    supportedFetchedAtMs: 0,
    kinds: defaultKinds,
    solanaFeePayer: isPayai
      ? DEFAULT_PAYAI_SOLANA_FEE_PAYER
      : isKobaru
        ? DEFAULT_KOBARU_SOLANA_FEE_PAYER
        : isUltravioleta
          ? DEFAULT_ULTRAVIOLETA_SOLANA_FEE_PAYER
          : isDexter
            ? DEFAULT_DEXTER_SOLANA_FEE_PAYER
            : isDaydreams
              ? DEFAULT_DAYDREAMS_SOLANA_FEE_PAYER
              : null,
    ewmaRttMs: 120,
    failCount: 0,
    cooldownUntilMs: 0,
  };
}

export function createFacilitatorPool(env?: Partial<FacilitatorEnv>): FacilitatorPool {
  const urls = env
    ? resolveFacilitatorUrls(env as FacilitatorEnv)
    : [...DEFAULT_FACILITATOR_URLS];
  return {
    nodes: urls.map(makeFacilitatorNode),
    rotationCursor: 0,
  };
}

export function syncPoolWithEnv(pool: FacilitatorPool, env: FacilitatorEnv): void {
  const desired = resolveFacilitatorUrls(env);
  const byUrl = new Map(pool.nodes.map((n) => [n.url, n]));
  pool.nodes = desired.map((url) => byUrl.get(url) ?? makeFacilitatorNode(url));
}

export function getFacilitatorStatusSummary(pool: FacilitatorPool, nowMs = Date.now()) {
  return pool.nodes.map((n) => ({
    name: n.name,
    url: n.url,
    healthy: n.cooldownUntilMs <= nowMs,
    ewmaRttMs: Math.round(n.ewmaRttMs),
    solanaFeePayer: n.solanaFeePayer,
    kindsCount: n.kinds.length,
    failCount: n.failCount,
    ...(n.cooldownUntilMs > nowMs ? { cooldownRemainingSec: Math.ceil((n.cooldownUntilMs - nowMs) / 1000) } : {}),
  }));
}

function authHeadersForFacilitator(node: FacilitatorNodeState, env: FacilitatorEnv): Record<string, string> {
  const h: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": FACILITATOR_USER_AGENT,
  };
  if (node.name === "Coinbase-CDP" && env.CDP_AUTH_TOKEN) {
    h.authorization = `Bearer ${env.CDP_AUTH_TOKEN}`;
  } else if (node.name === "Daydreams" && env.DAYDREAMS_API_KEY) {
    h.authorization = `Bearer ${env.DAYDREAMS_API_KEY}`;
  }
  return h;
}

export function markFacilitatorFailure(node: FacilitatorNodeState, reason: string, nowMs = Date.now()): void {
  node.failCount += 1;
  const backoffMs = Math.min(120_000, 30_000 * Math.pow(2, Math.min(node.failCount - 1, 2)));
  node.cooldownUntilMs = nowMs + backoffMs;
  node.lastError = reason;
}

export function markFacilitatorSuccess(node: FacilitatorNodeState, rttMs: number): void {
  node.failCount = 0;
  node.cooldownUntilMs = 0;
  node.lastError = undefined;
  node.ewmaRttMs = node.ewmaRttMs * 0.7 + rttMs * 0.3;
}

export function pickHealthyFacilitators(
  pool: FacilitatorPool,
  network?: string,
  scheme?: string,
  nowMs = Date.now()
): FacilitatorNodeState[] {
  const healthy = pool.nodes.filter((n) => n.cooldownUntilMs <= nowMs);
  const candidates = healthy.length > 0 ? healthy : [...pool.nodes];
  const matching =
    network && scheme
      ? candidates.filter(
          (n) =>
            n.kinds.length === 0 ||
            n.kinds.some((k) => k.network === network && k.scheme === scheme)
        )
      : candidates;
  const list = matching.length > 0 ? matching : candidates;
  if (list.length <= 1) return list;

  // Sort by latency, then rotate among similar-latency peers for load spreading
  const sorted = [...list].sort((a, b) => a.ewmaRttMs - b.ewmaRttMs);
  const offset = pool.rotationCursor % sorted.length;
  pool.rotationCursor = (pool.rotationCursor + 1) % 1_000_000;
  return [...sorted.slice(offset), ...sorted.slice(0, offset)];
}

export async function refreshFacilitatorSupported(
  pool: FacilitatorPool,
  env: FacilitatorEnv,
  nowMs = Date.now()
): Promise<void> {
  syncPoolWithEnv(pool, env);
  const stale = pool.nodes.filter(
    (n) => n.cooldownUntilMs <= nowMs && (n.supportedFetchedAtMs === 0 || nowMs - n.supportedFetchedAtMs > SUPPORTED_TTL_MS)
  );
  if (stale.length === 0) return;

  await Promise.all(
    stale.map(async (node) => {
      const started = Date.now();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1800);
      try {
        const resp = await fetch(`${node.url}/supported`, {
          signal: ac.signal,
          headers: authHeadersForFacilitator(node, env),
        });
        const rttMs = Date.now() - started;
        if (!resp.ok) {
          markFacilitatorFailure(node, `HTTP ${resp.status}`, nowMs);
          return;
        }
        const data = (await resp.json()) as { kinds?: SupportedKind[] };
        if (Array.isArray(data.kinds)) {
          const v2Kinds = data.kinds.filter((k) => k && k.x402Version === 2);
          if (v2Kinds.length > 0) {
            node.kinds = v2Kinds;
          }
          const solKind = v2Kinds.find(
            (k) =>
              k.network === SOLANA_MAINNET_CAIP2 &&
              k.extra &&
              typeof k.extra.feePayer === "string"
          );
          if (solKind?.extra?.feePayer) {
            node.solanaFeePayer = String(solKind.extra.feePayer);
          }
        }
        node.supportedFetchedAtMs = nowMs;
        markFacilitatorSuccess(node, rttMs);
      } catch (err) {
        markFacilitatorFailure(node, err instanceof Error ? err.message : "network error", nowMs);
      } finally {
        clearTimeout(timer);
      }
    })
  );
}

export function getActiveSolanaFeePayer(pool: FacilitatorPool, nowMs = Date.now()): string {
  // Keep the advertised Solana feePayer deterministic (PayAI first) so client PAYMENT-SIGNATURE
  // headers built from one 402/x402.json challenge keep matching the next challenge.
  const order = ["PayAI", "Kobaru", "Ultravioleta", "Dexter"];
  for (const name of order) {
    const n = pool.nodes.find((x) => x.name === name && x.cooldownUntilMs <= nowMs && x.solanaFeePayer);
    if (n?.solanaFeePayer) return n.solanaFeePayer;
  }
  const ordered = pickHealthyFacilitators(pool, SOLANA_MAINNET_CAIP2, "exact", nowMs);
  for (const n of ordered) {
    if (n.solanaFeePayer) return n.solanaFeePayer;
  }
  return DEFAULT_PAYAI_SOLANA_FEE_PAYER;
}

export function usdcMicroToChainAmount(usdcMicro: number, decimals: number): string {
  const micro = BigInt(Math.max(1, Math.trunc(usdcMicro)));
  if (decimals === 6) return micro.toString();
  if (decimals > 6) return (micro * 10n ** BigInt(decimals - 6)).toString();
  const divisor = 10n ** BigInt(6 - decimals);
  const q = micro / divisor;
  return (q > 0n ? q : 1n).toString();
}

export interface MultiChainAcceptEntry {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

/**
 * Builds all 12 mainnet x402 v2 payment rails (Solana USDC/SOL + 7 EVM USDC chains incl. Base batch-settlement
 * & 18-dec BNB Chain + Elysium NOFLOWERS), ordered with chain affinity and facilitator rotation.
 */
export function buildMultiChainAccepts(opts: {
  pool: FacilitatorPool;
  treasurySol: string;
  treasuryEvm: string;
  noflowersCa: string;
  elysiumRpc: string;
  escrowProgram: string;
  usdcMicroAmount: number;
  solLamportsAmount: number;
  noflowersWeiAmount: string;
  credits: number;
  usdPerCredit: number;
  methodUsageMult: number;
  callerTierMult: number;
  feePerCallUsd: number;
  affinityChainSlug?: string;
  nowMs?: number;
}): MultiChainAcceptEntry[] {
  const nowMs = opts.nowMs ?? Date.now();
  // Deterministic Solana rail facilitator order: PayAI first, then Kobaru/Ultravioleta/Dexter.
  // `pickHealthyFacilitators` rotates for load spreading, which made 402 accepts alternate feePayers
  // between requests and broke agents that cached one challenge's PayAI feePayer.
  const solPreference = ["PayAI", "Kobaru", "Ultravioleta", "Dexter"];
  const seenSolUrls = new Set<string>();
  const orderedSolNodes: FacilitatorNodeState[] = [];
  for (const name of solPreference) {
    const n = opts.pool.nodes.find(
      (f) => f.name === name && f.cooldownUntilMs <= nowMs && Boolean(f.solanaFeePayer)
    );
    if (n && !seenSolUrls.has(n.url)) {
      seenSolUrls.add(n.url);
      orderedSolNodes.push(n);
    }
  }
  for (const n of pickHealthyFacilitators(opts.pool, SOLANA_MAINNET_CAIP2, "exact", nowMs)) {
    if (!seenSolUrls.has(n.url)) {
      seenSolUrls.add(n.url);
      orderedSolNodes.push(n);
    }
  }
  const solFacs = orderedSolNodes.filter((f) => {
    if (f.kinds.length > 0 && !f.kinds.some((k) => k.network === SOLANA_MAINNET_CAIP2 && k.scheme === "exact")) {
      return false;
    }
    if (f.name === "Dexter") {
      const solKind = f.kinds.find((k) => k.network === SOLANA_MAINNET_CAIP2 && k.scheme === "exact");
      const liveFloor = Number(solKind?.extra?.minPaymentAmountAtomic ?? 1000);
      const minAtomic = Math.max(1000, Number.isFinite(liveFloor) ? liveFloor : 1000);
      if (opts.usdcMicroAmount < minAtomic) return false;
    }
    return true;
  });
  const verifiedSolFacs = solFacs.filter(
    (f) => VERIFIED_SOLANA_FACILITATOR_NAMES.has(f.name) && Boolean(f.solanaFeePayer)
  );
  const primarySolFac =
    verifiedSolFacs[0] ?? solFacs.find((f) => Boolean(f.solanaFeePayer)) ?? solFacs[0];
  const feePayer = primarySolFac?.solanaFeePayer ?? DEFAULT_PAYAI_SOLANA_FEE_PAYER;
  const primarySolFacUrl = primarySolFac?.url ?? PAYAI_FACILITATOR_URL;
  const solExactAmount =
    primarySolFac?.name === "Dexter" ? Math.max(635, opts.usdcMicroAmount) : opts.usdcMicroAmount;

  const baseFacs = pickHealthyFacilitators(opts.pool, "eip155:8453", "exact", nowMs);
  const primaryBaseFacUrl = baseFacs[0]?.url ?? PAYAI_FACILITATOR_URL;
  const primaryEvmFacUrl =
    pickHealthyFacilitators(opts.pool, "eip155:42161", "exact", nowMs)[0]?.url ?? PAYAI_FACILITATOR_URL;

  const commonExtra = {
    credits: opts.credits,
    usdPerCredit: opts.usdPerCredit,
    methodUsageMult: opts.methodUsageMult,
    callerTierMult: opts.callerTierMult,
    feePerCallUsd: opts.feePerCallUsd,
  };

  const solanaRails: MultiChainAcceptEntry[] = [
    {
      scheme: "exact",
      network: SOLANA_MAINNET_CAIP2,
      amount: String(solExactAmount),
      asset: USDC_SOLANA_MINT,
      payTo: opts.treasurySol,
      maxTimeoutSeconds: 60,
      extra: {
        ...commonExtra,
        feePayer,
        facilitator: primarySolFacUrl,
        symbol: "USDC",
        decimals: 6,
      },
    },
    {
      scheme: "exact",
      network: SOLANA_MAINNET_CAIP2,
      amount: String(opts.solLamportsAmount),
      asset: NATIVE_SOL_ASSET,
      payTo: opts.treasurySol,
      maxTimeoutSeconds: 60,
      extra: {
        ...commonExtra,
        feePayer,
        facilitator: "holosol-native",
        symbol: "SOL",
        decimals: 9,
      },
    },
  ];

  const evmRails: Array<{ slug: string; entry: MultiChainAcceptEntry }> = [];
  for (const chain of MULTI_CHAIN_USDC_RAILS) {
    const chainFacs = pickHealthyFacilitators(opts.pool, chain.network, "exact", nowMs).filter((f) => {
      // #415: Ultravioleta only supports ausd (6 dec) on eip155:56, not 18-dec Binance-Peg USDC
      if (chain.network === "eip155:56" && f.name === "Ultravioleta") return false;
      // #949: Dexter Base requires permit2 (not EIP-3009) and Dexter EVM settlementCostUsd is $0.00092..$0.00393 (9x..39x above 100 atomic)
      if (f.name === "Dexter") {
        if (chain.network === "eip155:8453") return false;
        if (opts.usdcMicroAmount < 5000) return false;
      }
      return true;
    });
    // #1070: Pin catalog-indexed facilitators first on Base & EVM (PayAI primary on eip155:8453; never Kobaru on Base/EVM)
    const exactMatch = (f: FacilitatorNodeState) =>
      f.kinds.some((k) => k.network === chain.network && k.scheme === "exact");
    const allPoolBasePayai =
      chain.network === "eip155:8453"
        ? opts.pool.nodes.find((f) => f.name === "PayAI" && exactMatch(f))
        : undefined;
    const backingFac =
      (chain.network === "eip155:8453"
        ? chainFacs.find((f) => f.name === "PayAI" && exactMatch(f)) ??
          allPoolBasePayai ??
          chainFacs.find((f) => f.name === "Coinbase-CDP" && exactMatch(f)) ??
          chainFacs.find((f) => f.name === "Ultravioleta" && exactMatch(f))
        : chainFacs.find((f) => f.name === "PayAI" && exactMatch(f)) ??
          chainFacs.find((f) => f.name === "Ultravioleta" && exactMatch(f)) ??
          opts.pool.nodes.find((f) => f.name === "PayAI" && exactMatch(f)) ??
          opts.pool.nodes.find((f) => f.name === "Ultravioleta" && exactMatch(f))) ??
      chainFacs.find((f) => f.name !== "Kobaru" && exactMatch(f)) ??
      chainFacs.find((f) => exactMatch(f)) ??
      chainFacs.find((f) => f.kinds.length === 0 && !f.url.includes("mogami"));
    if (!backingFac) continue;
    const amount = usdcMicroToChainAmount(opts.usdcMicroAmount, chain.decimals);
    const chainFacUrl = backingFac.url;
    evmRails.push({
      slug: chain.slug,
      entry: {
        scheme: "exact",
        network: chain.network,
        amount,
        asset: chain.asset,
        payTo: opts.treasuryEvm,
        maxTimeoutSeconds: 60,
        extra: {
          ...commonExtra,
          ...(chain.eip3009Name ? { name: chain.eip3009Name, version: chain.eip3009Version } : {}),
          ...(chain.assetTransferMethod ? { assetTransferMethod: chain.assetTransferMethod } : {}),
          chainName: chain.name,
          facilitator: chainFacUrl,
          symbol: chain.symbol ?? "USDC",
          decimals: chain.decimals,
        },
      },
    });
  }

  const elysiumRail: MultiChainAcceptEntry = {
    scheme: "exact",
    network: ELYSIUM_CAIP2,
    amount: opts.noflowersWeiAmount,
    asset: opts.noflowersCa,
    payTo: opts.treasuryEvm,
    maxTimeoutSeconds: 120,
    extra: {
      ...commonExtra,
      name: "NOFLOWERS",
      version: "1",
      rpcUrl: opts.elysiumRpc,
      chainName: "Elysium",
      facilitator: "holosol-native",
      symbol: "NOFLOWERS",
      decimals: 18,
      settlementMode: "erc20_transfer_receipt",
    },
  };

  // Apply chain affinity if caller targeted `/evm/{chain}`
  if (opts.affinityChainSlug) {
    const slug = opts.affinityChainSlug.toLowerCase();
    if (slug === "elysium") {
      return [elysiumRail, ...evmRails.map((r) => r.entry), ...solanaRails];
    }
    // #935 item 5: Keep Base eip155:8453 ahead of Ethereum L1 eip155:1 on /evm/ethereum so wildcard @x402/evm Base wallets pick L2 USDC first
    if (slug === "ethereum") {
      const base = evmRails.filter((r) => r.slug === "base").map((r) => r.entry);
      const eth = evmRails.filter((r) => r.slug === "ethereum").map((r) => r.entry);
      const rest = evmRails.filter((r) => r.slug !== "base" && r.slug !== "ethereum").map((r) => r.entry);
      return [...base, ...eth, ...solanaRails, ...rest, elysiumRail];
    }
    const matching = evmRails.filter((r) => r.slug === slug).map((r) => r.entry);
    const rest = evmRails.filter((r) => r.slug !== slug).map((r) => r.entry);
    if (matching.length > 0) {
      return [...matching, ...solanaRails, ...rest, elysiumRail];
    }
  }

  return [...solanaRails, ...evmRails.map((r) => r.entry), elysiumRail];
}

export function buildBazaarExtension(
  _pool: FacilitatorPool,
  resourceUrl: string,
  methodSummary: string,
  isEvm = false,
  httpMethod: "POST" | "GET" = "POST"
) {
  if (httpMethod === "GET") {
    return {
      info: {
        input: {
          type: "http",
          method: "GET",
          queryParams: {},
        },
        output: {
          type: "json",
          example: {
            resource: methodSummary || "snapshot",
            status: "ok",
          },
        },
      },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { type: "string", const: "http" },
              method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
              queryParams: { type: "object", properties: {} },
            },
            required: ["type", "method"],
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: {
              type: { type: "string" },
              example: { type: "object" },
            },
            required: ["type"],
          },
        },
        required: ["input"],
      },
    };
  }
  const defaultMethod =
    methodSummary && !methodSummary.includes(",")
      ? methodSummary
      : isEvm
        ? "eth_blockNumber"
        : "getSlot";
  const exampleResult = isEvm ? "0x1" : 480880000;
  return {
    info: {
      input: {
        type: "http",
        method: "POST",
        bodyType: "json",
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: defaultMethod,
          params: [],
        },
      },
      output: {
        type: "json",
        example: {
          jsonrpc: "2.0",
          id: 1,
          result: exampleResult,
        },
      },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["POST"] },
            bodyType: { type: "string", enum: ["json"] },
            body: {
              type: "object",
              properties: {
                jsonrpc: { type: "string" },
                id: { type: "number" },
                method: { type: "string" },
                params: { type: "array" },
              },
              required: ["jsonrpc", "method"],
            },
          },
          required: ["type", "method", "bodyType", "body"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            type: { type: "string" },
            example: { type: "object" },
          },
          required: ["type"],
        },
      },
      required: ["input"],
    },
  };
}

export interface FacilitatorVerifyResult {
  ok: true;
  facilitatorUrl: string;
  facilitatorName: string;
  payer: string;
  settle: () => Promise<{
    ok: boolean;
    transaction?: string;
    network?: string;
    payer?: string;
    facilitatorName?: string;
    error?: string;
  }>;
}

export interface FacilitatorVerifyFailure {
  ok: false;
  error: string;
  retriable: boolean;
  facilitatorName?: string;
  httpStatus?: number;
  reasonKind?: "verify_reject" | "http_err";
  rawReason?: string;
}

export function findFacilitatorByHint(
  pool: FacilitatorPool,
  feePayer?: string,
  facilitatorUrl?: string
): FacilitatorNodeState | undefined {
  const cleanFeePayer = typeof feePayer === "string" ? feePayer.trim() : "";
  if (cleanFeePayer) {
    const byPayer = pool.nodes.find((n) => n.solanaFeePayer === cleanFeePayer);
    if (byPayer) return byPayer;
  }
  const cleanUrl = typeof facilitatorUrl === "string" ? facilitatorUrl.trim().replace(/\/$/, "").toLowerCase() : "";
  if (cleanUrl) {
    const byUrl = pool.nodes.find((n) => n.url.replace(/\/$/, "").toLowerCase() === cleanUrl);
    if (byUrl) return byUrl;
  }
  return undefined;
}

/**
 * Verifies an x402 v2 PaymentPayload against the auto-rotating third-party facilitator pool
 * (`POST /verify`), automatically failing over on 429/5xx/network errors with cooldowns.
 * When `accepted.extra.feePayer` or `accepted.extra.facilitator` pins a specific facilitator,
 * routes FIRST to that matching node (for Solana feePayer-signed txs, strictly to that node).
 * Returns a `settle()` closure to call `POST /settle` after RPC execution succeeds.
 */
export interface FacilitatorDiscoveryContext {
  resource: {
    url: string;
    description: string;
    mimeType: string;
    iconUrl?: string;
  };
  bazaar: Record<string, unknown>;
}

/**
 * Formats the /verify & /settle request envelope per facilitator implementation:
 * - Always injects server-built `resource` (description <= 500 chars, PNG iconUrl) and
 *   server-built `extensions.bazaar` onto `paymentPayload` so PayAI discovery, x402scan,
 *   AgentCash, and CDP Bazaar index every settled resource cleanly (never trusting client copy).
 * - Ultravioleta (`x402-rs`) strictly requires v2 top-level `{ x402Version: 2, paymentPayload, resource, accepted }`
 *   with NO `paymentRequirements` key.
 * - Standard x402 v2 facilitators (PayAI, Kobaru, Dexter, CDP) take `{ x402Version: 2, paymentPayload, paymentRequirements }`.
 */
export function buildFacilitatorVerifyBody(
  node: FacilitatorNodeState,
  paymentPayload: Record<string, unknown>,
  paymentRequirements: Record<string, unknown>,
  discoveryCtx?: FacilitatorDiscoveryContext
): Record<string, unknown> {
  const rawRes =
    paymentPayload.resource && typeof paymentPayload.resource === "object"
      ? (paymentPayload.resource as Record<string, unknown>)
      : {};
  const serverRes = discoveryCtx?.resource;
  const rawDesc =
    (typeof serverRes?.description === "string" && serverRes.description) ||
    (typeof rawRes.description === "string" && rawRes.description) ||
    "Holosol x402 v2 SuperRPC";
  const rawIcon =
    (typeof serverRes?.iconUrl === "string" && serverRes.iconUrl) ||
    (typeof rawRes.iconUrl === "string" && rawRes.iconUrl) ||
    "https://holosol.xyz/hx402-logo.png";
  const safeIcon = /\.svg(\?|$)/i.test(rawIcon) ? "https://holosol.xyz/hx402-logo.png" : rawIcon;
  const canonicalResource = {
    url:
      (typeof serverRes?.url === "string" && serverRes.url) ||
      (typeof rawRes.url === "string" && rawRes.url) ||
      "https://holosol.xyz/rpc",
    description: rawDesc.length > 500 ? `${rawDesc.slice(0, 497)}...` : rawDesc,
    mimeType:
      (typeof serverRes?.mimeType === "string" && serverRes.mimeType) ||
      (typeof rawRes.mimeType === "string" && rawRes.mimeType) ||
      "application/json",
    iconUrl: safeIcon,
  };
  const clientExt =
    paymentPayload.extensions && typeof paymentPayload.extensions === "object"
      ? (paymentPayload.extensions as Record<string, unknown>)
      : {};
  const canonicalExtensions = discoveryCtx?.bazaar
    ? { ...clientExt, bazaar: discoveryCtx.bazaar }
    : clientExt;
  const hasExt = Object.keys(canonicalExtensions).length > 0;

  if (node.name === "Ultravioleta") {
    const accepted = {
      scheme: String(paymentRequirements.scheme ?? "exact"),
      network: String(paymentRequirements.network ?? SOLANA_MAINNET_CAIP2),
      asset: String(paymentRequirements.asset ?? USDC_SOLANA_MINT),
      amount: String(paymentRequirements.amount ?? "100"),
      payTo: String(paymentRequirements.payTo ?? ""),
      maxTimeoutSeconds: Number(paymentRequirements.maxTimeoutSeconds ?? 60),
      ...(paymentRequirements.extra && typeof paymentRequirements.extra === "object"
        ? { extra: paymentRequirements.extra }
        : {}),
    };
    return {
      x402Version: 2,
      paymentPayload: {
        ...paymentPayload,
        x402Version: 2,
        resource: canonicalResource,
        accepted,
        ...(hasExt ? { extensions: canonicalExtensions } : {}),
      },
      resource: canonicalResource,
      accepted,
    };
  }
  return {
    x402Version: 2,
    paymentPayload: {
      ...paymentPayload,
      x402Version: 2,
      resource: canonicalResource,
      ...(hasExt ? { extensions: canonicalExtensions } : {}),
    },
    paymentRequirements,
  };
}

export function validatePaymentPayloadLocally(
  paymentPayload: Record<string, unknown>,
  paymentRequirements: Record<string, unknown>
): { ok: true } | { ok: false; reason: string } {
  if (!paymentPayload || typeof paymentPayload !== "object" || Array.isArray(paymentPayload)) {
    return { ok: false, reason: "invalid_payload_object" };
  }
  if (paymentPayload.x402Version !== 2) {
    return { ok: false, reason: "unsupported_x402_version" };
  }
  const accepted = paymentPayload.accepted;
  if (!accepted || typeof accepted !== "object" || Array.isArray(accepted)) {
    return { ok: false, reason: "missing_accepted" };
  }
  const acc = accepted as Record<string, unknown>;
  const reqNet = String(paymentRequirements.network ?? "");
  const reqScheme = String(paymentRequirements.scheme ?? "");
  const reqPayTo = String(paymentRequirements.payTo ?? "");
  const reqAsset = String(paymentRequirements.asset ?? "");
  const isEvm = reqNet.startsWith("eip155:");

  if (String(acc.scheme ?? "") !== reqScheme) {
    return { ok: false, reason: "scheme_mismatch" };
  }
  if (String(acc.network ?? "") !== reqNet) {
    return { ok: false, reason: "network_mismatch" };
  }
  const accPayTo = String(acc.payTo ?? "");
  if (!accPayTo || (isEvm ? accPayTo.toLowerCase() !== reqPayTo.toLowerCase() : accPayTo !== reqPayTo)) {
    return { ok: false, reason: "payTo_mismatch" };
  }
  const accAsset = String(acc.asset ?? "");
  if (!accAsset || (isEvm ? accAsset.toLowerCase() !== reqAsset.toLowerCase() : accAsset !== reqAsset)) {
    return { ok: false, reason: "asset_mismatch" };
  }
  let accAmt: bigint;
  let reqAmt: bigint;
  try {
    const accAmtStr = String(acc.amount ?? "").trim();
    const reqAmtStr = String(paymentRequirements.amount ?? "").trim();
    if (!/^\d+$/.test(accAmtStr) || !/^\d+$/.test(reqAmtStr)) {
      return { ok: false, reason: "invalid_amount_format" };
    }
    accAmt = BigInt(accAmtStr);
    reqAmt = BigInt(reqAmtStr);
  } catch {
    return { ok: false, reason: "invalid_amount_format" };
  }
  if (accAmt <= 0n || accAmt < reqAmt) {
    return { ok: false, reason: "amount_below_requirement" };
  }

  const inner = paymentPayload.payload;
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) {
    return { ok: false, reason: "missing_inner_payload" };
  }
  const innerObj = inner as Record<string, unknown>;

  if (reqNet.startsWith("solana:")) {
    const tx = typeof innerObj.transaction === "string" ? innerObj.transaction.trim() : "";
    if (!tx || tx.length < 80) {
      return { ok: false, reason: "missing_or_short_solana_transaction" };
    }
    const isB64 = tx.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(tx);
    const isB58 = /^[1-9A-HJ-NP-Za-km-z]{88,}$/.test(tx);
    if (!isB64 && !isB58) {
      return { ok: false, reason: "invalid_solana_transaction_encoding" };
    }
    if (isB64) {
      try {
        const decoded = atob(tx);
        if (decoded.length < 64) {
          return { ok: false, reason: "solana_transaction_too_short" };
        }
      } catch {
        return { ok: false, reason: "invalid_solana_transaction_base64" };
      }
    }
    return { ok: true };
  }

  if (isEvm) {
    const auth = innerObj.authorization;
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
      return { ok: false, reason: "missing_evm_authorization" };
    }
    const authObj = auth as Record<string, unknown>;
    const from = typeof authObj.from === "string" ? authObj.from.trim() : "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(from)) {
      return { ok: false, reason: "invalid_evm_authorization_from" };
    }
    if (authObj.to !== undefined) {
      const to = String(authObj.to).trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(to) || to.toLowerCase() !== reqPayTo.toLowerCase()) {
        return { ok: false, reason: "evm_authorization_to_mismatch" };
      }
    }
    if (authObj.value !== undefined) {
      const valStr = String(authObj.value).trim();
      if (!/^\d+$/.test(valStr) || BigInt(valStr) < reqAmt) {
        return { ok: false, reason: "evm_authorization_value_below_requirement" };
      }
    }
    const sig = typeof innerObj.signature === "string" ? innerObj.signature.trim() : "";
    if (!/^0x[0-9a-fA-F]{128,1024}$/.test(sig)) {
      return { ok: false, reason: "invalid_evm_hex_signature" };
    }
    return { ok: true };
  }

  return { ok: true };
}

export async function verifyWithFacilitatorPool(
  pool: FacilitatorPool,
  env: FacilitatorEnv,
  paymentPayload: Record<string, unknown>,
  paymentRequirements: Record<string, unknown>,
  nowMs = Date.now(),
  discoveryCtx?: FacilitatorDiscoveryContext
): Promise<FacilitatorVerifyResult | FacilitatorVerifyFailure> {
  // P0 #1255: Reject malformed/mismatched PAYMENT-SIGNATURE locally BEFORE calling live PayAI /verify!
  const localCheck = validatePaymentPayloadLocally(paymentPayload, paymentRequirements);
  if (!localCheck.ok) {
    return {
      ok: false,
      error: `local_preflight_reject: ${localCheck.reason}`,
      retriable: false,
      reasonKind: "verify_reject",
      rawReason: localCheck.reason,
    };
  }
  syncPoolWithEnv(pool, env);
  const network = String(paymentRequirements.network ?? "");
  const scheme = String(paymentRequirements.scheme ?? "");
  const acceptedObj =
    paymentPayload.accepted && typeof paymentPayload.accepted === "object"
      ? (paymentPayload.accepted as Record<string, unknown>)
      : undefined;
  const acceptedExtra =
    acceptedObj?.extra && typeof acceptedObj.extra === "object"
      ? (acceptedObj.extra as Record<string, unknown>)
      : undefined;
  const reqExtra =
    paymentRequirements.extra && typeof paymentRequirements.extra === "object"
      ? (paymentRequirements.extra as Record<string, unknown>)
      : undefined;
  const hintFeePayer =
    typeof acceptedExtra?.feePayer === "string"
      ? acceptedExtra.feePayer
      : typeof reqExtra?.feePayer === "string"
        ? reqExtra.feePayer
        : undefined;
  const hintFacUrl =
    typeof acceptedExtra?.facilitator === "string"
      ? acceptedExtra.facilitator
      : typeof reqExtra?.facilitator === "string"
        ? reqExtra.facilitator
        : undefined;
  const pinnedNode = findFacilitatorByHint(pool, hintFeePayer, hintFacUrl);
  let candidates: FacilitatorNodeState[];
  if (pinnedNode && hintFeePayer && network.startsWith("solana:")) {
    // Solana exact transactions are signed with a specific facilitator's feePayer keypair.
    candidates = [pinnedNode];
  } else {
    const reqAmt = (() => {
      try {
        return BigInt(String(paymentRequirements.amount ?? "0"));
      } catch {
        return 0n;
      }
    })();
    const healthy = pickHealthyFacilitators(pool, network, scheme, nowMs).filter((n) => {
      if (n.name === "Dexter" && network === SOLANA_MAINNET_CAIP2 && reqAmt < 1000n) return false;
      if (n.name === "Dexter" && network === "eip155:143" && reqAmt < 2200n) return false;
      return true;
    });
    candidates = pinnedNode
      ? [pinnedNode, ...healthy.filter((n) => n.url !== pinnedNode.url)]
      : healthy;
  }

  let lastErr = "no healthy facilitator available";
  let lastFacName: string | undefined;
  let lastHttpStatus: number | undefined;
  let anyRetriable = false;

  for (const node of candidates) {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4500);
    try {
      const verifyBody = buildFacilitatorVerifyBody(node, paymentPayload, paymentRequirements, discoveryCtx);
      const resp = await fetch(`${node.url}/verify`, {
        method: "POST",
        signal: ac.signal,
        headers: authHeadersForFacilitator(node, env),
        body: JSON.stringify(verifyBody),
      });
      const rttMs = Date.now() - started;
      if (resp.status === 429 || resp.status >= 500) {
        markFacilitatorFailure(node, `verify HTTP ${resp.status}`, nowMs);
        lastErr = `facilitator ${node.name} HTTP ${resp.status}`;
        lastFacName = node.name;
        lastHttpStatus = resp.status;
        anyRetriable = true;
        continue;
      }
      const data = (await resp.json()) as {
        isValid?: boolean;
        valid?: boolean;
        payer?: string;
        invalidReason?: string;
        error?: string;
      };
      if (!resp.ok || (data.isValid === false || data.valid === false)) {
        markFacilitatorSuccess(node, rttMs);
        const rawReason = data.invalidReason ?? data.error ?? `HTTP ${resp.status}`;
        return {
          ok: false,
          error: rawReason,
          retriable: false,
          facilitatorName: node.name,
          httpStatus: resp.status,
          reasonKind: resp.ok ? "verify_reject" : "http_err",
          rawReason,
        };
      }
      markFacilitatorSuccess(node, rttMs);
      const verifiedPayer = data.payer ?? "x402-facilitated-payer";
      return {
        ok: true,
        facilitatorUrl: node.url,
        facilitatorName: node.name,
        payer: verifiedPayer,
        settle: async () => {
          const sStarted = Date.now();
          const sAc = new AbortController();
          const sTimer = setTimeout(() => sAc.abort(), 8000);
          try {
            const sResp = await fetch(`${node.url}/settle`, {
              method: "POST",
              signal: sAc.signal,
              headers: authHeadersForFacilitator(node, env),
              body: JSON.stringify(verifyBody),
            });
            const sRtt = Date.now() - sStarted;
            if (sResp.status === 429 || sResp.status >= 500) {
              markFacilitatorFailure(node, `settle HTTP ${sResp.status}`);
              return { ok: false, facilitatorName: node.name, error: `HTTP ${sResp.status}` };
            }
            const sData = (await sResp.json()) as {
              success?: boolean;
              transaction?: string;
              txHash?: string;
              network?: string;
              payer?: string;
              errorReason?: string;
              error?: string;
            };
            if (!sResp.ok || sData.success === false) {
              return {
                ok: false,
                facilitatorName: node.name,
                error: sData.errorReason ?? sData.error ?? `HTTP ${sResp.status}`,
              };
            }
            markFacilitatorSuccess(node, sRtt);
            return {
              ok: true,
              facilitatorName: node.name,
              transaction: sData.transaction ?? sData.txHash ?? `facilitated:${node.name}:${Date.now()}`,
              network: sData.network ?? network,
              payer: sData.payer ?? verifiedPayer,
            };
          } catch (err) {
            markFacilitatorFailure(node, err instanceof Error ? err.message : "settle network error");
            return { ok: false, facilitatorName: node.name, error: "timeout" };
          } finally {
            clearTimeout(sTimer);
          }
        },
      };
    } catch (err) {
      markFacilitatorFailure(node, err instanceof Error ? err.message : "verify network error", nowMs);
      lastErr = `facilitator ${node.name} unreachable`;
      lastFacName = node.name;
      lastHttpStatus = 0;
      anyRetriable = true;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    error: lastErr,
    retriable: anyRetriable,
    facilitatorName: lastFacName,
    httpStatus: lastHttpStatus,
    reasonKind: "http_err",
    rawReason: lastHttpStatus ? String(lastHttpStatus) : "timeout",
  };
}
