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
  return {
    x402Version: 2,
    brand: "Holosol",
    site: "https://holosol.xyz",
    rpcEndpoint: `${env.RPC_ORIGIN}/`,
    wsEndpoint: `${env.RPC_ORIGIN.replace("https://", "wss://")}/ws`,
    grpcEndpoint: "grpc.holosol.xyz:443",
    evmEndpoints: {
      base: `${env.RPC_ORIGIN}/evm/base`,
      ethereum: `${env.RPC_ORIGIN}/evm/ethereum`,
      arbitrum: `${env.RPC_ORIGIN}/evm/arbitrum`,
      hyperevm: `${env.RPC_ORIGIN}/evm/hyperevm`,
      elysium: `${env.RPC_ORIGIN}/evm/elysium`,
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
    browserDropInScript: `${env.RPC_ORIGIN}/x402.js`,
    dedicatedNodeDeployEndpoint: `${env.RPC_ORIGIN}/x402/nodes`,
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
  <rect x="72" y="78" width="520" height="36" rx="18" fill="#0b1a14" stroke="#52ffa8" stroke-width="1.5"/>
  <text x="94" y="102" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16" font-weight="700">HOLOSOL · x402 v2 · SOLANA + 5 EVM CHAINS + E8 ARCHIVE</text>
  <text x="72" y="198" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="60" font-weight="800">holosol.xyz</text>
  <text x="72" y="254" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="24">1,499.6 RPS live mainnet (0.46ms p50 · 0 err · +6 slots ahead) + 1-click bare metal</text>
  <rect x="72" y="294" width="330" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="96" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">HELIUS $49/MO (5.74K REQS)</text>
  <text x="96" y="378" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="38" font-weight="800">$0.14 x402</text>
  <text x="96" y="406" fill="#ffd166" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">341x cheaper · zero subscription</text>
  <rect x="424" y="294" width="340" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="448" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">MULTI-CHAIN EVM + E8 ARCHIVE</text>
  <text x="448" y="374" fill="#e8edf7" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="26" font-weight="700">base · eth · arb · hyper · elysium</text>
  <text x="448" y="406" fill="#6ea8fe" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">exec_us + resp_bytes · 16.48x E8</text>
  <rect x="786" y="294" width="342" height="128" rx="14" fill="#0b0d13" stroke="#222836" stroke-width="1.5"/>
  <text x="810" y="330" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15">3 NATIVE x402 v2 RAILS</text>
  <text x="810" y="374" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="26" font-weight="700">NOFLOWERS · USDC · SOL</text>
  <text x="810" y="406" fill="#9fb0ca" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14">CA: ${env.NOFLOWERS_CA.slice(0, 14)}...${env.NOFLOWERS_CA.slice(-6)}</text>
  <rect x="72" y="458" width="1056" height="96" rx="14" fill="#091314" stroke="#1f3b36" stroke-width="1.5"/>
  <text x="98" y="498" fill="#52ffa8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="20" font-weight="700">ECOSYSTEM: holosol.xyz  &lt;-&gt;  noflowers.fyi  &lt;-&gt;  torosol.fun</text>
  <text x="98" y="532" fill="#8b95ab" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16">POST https://rpc.holosol.xyz/ · /.well-known/x402.json · github.com/staccDOTsol/holosol-iaas</text>
</svg>`;
}

function renderHtml(env: Env): string {
  const ogTitle = "Holosol — Zero-Signup Solana & 5-Chain EVM Bare-Metal x402 RPC + E8 Archive";
  const ogDesc =
    "Live Solana Mainnet x402 RPC (1,499.6 RPS, 0.46ms p50, 0 errors, +6 slots ahead of public RPC) + 5 EVM chains (Base, Ethereum, Arbitrum, HyperEVM, Elysium), 16.48x Reth E8 archive, and 1-click Cherry bare metal. Pay in NOFLOWERS (noflowers.fyi), USDC, or SOL.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Holosol — x402 v2 Solana &amp; Multi-Chain EVM RPC + Reth E8 Archive</title>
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
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:14px; margin:18px 0; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; min-width:0; overflow-wrap:anywhere; }
  .card b { color:var(--fg); display:block; margin-bottom:6px; }
  .card code, p code { font-size:11.5px; overflow-wrap:anywhere; word-break:break-word; }
  .addr-code { font-size:11px; overflow-wrap:anywhere; word-break:break-all; background:#0b0d13; padding:1px 5px; border-radius:4px; border:1px solid var(--line); color:#d8e6ff; }
  pre { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:14px; overflow-x:auto; color:#d8e6ff; font-size:13px; }
  table { width:100%; border-collapse:collapse; margin:12px 0; font-size:13px; }
  th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--line); }
  th { color:var(--mut); font-weight:600; }
  .fleet-table { font-size:12px; margin:8px 0 4px; }
  .fleet-table th, .fleet-table td { padding:8px 6px; white-space:nowrap; }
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
  .bar-meta { display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px; }
  .track { height:24px; background:#090b10; border:1px solid var(--line); border-radius:6px; overflow:hidden; position:relative; }
  .fill-bad { height:100%; background:linear-gradient(90deg,#e05353,#ff8a4c); }
  .fill-ok { height:100%; background:var(--acc); min-width:3px; }
  .fill-util { height:100%; background:#0066b3; min-width:3px; }
  .slider-box { margin-top:16px; padding-top:14px; border-top:1px solid var(--line); }
  input[type=range] { width:100%; accent-color:var(--acc); }
  .eco-banner { background:linear-gradient(135deg,#0c1614 0%,#101522 100%); border:1px solid #1e3f35; border-radius:12px; padding:14px 16px; margin:18px 0 6px; display:flex; flex-wrap:wrap; gap:12px; justify-content:space-between; align-items:center; }
  .eco-banner-copy { flex:1 1 420px; font-size:13px; color:#c8d3e6; }
  .eco-banner-copy b { color:var(--acc); }
  .eco-links { display:flex; flex-wrap:wrap; gap:8px; }
  .eco-pill { display:inline-block; padding:6px 10px; border-radius:7px; border:1px solid var(--line); background:#090c12; color:var(--fg); font-size:12px; font-weight:600; }
  .eco-pill:hover { border-color:var(--acc); color:var(--acc); text-decoration:none; }
  .eco-pill.hi-pill { border-color:#265f4b; color:var(--acc); background:#091813; }
  .eco-footer-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; margin:14px 0 18px; }
  .eco-foot-card { display:block; background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:10px 12px; color:var(--fg); }
  .eco-foot-card:hover { border-color:var(--acc); text-decoration:none; }
  .eco-foot-card .t { color:var(--acc); font-weight:700; font-size:12.5px; display:block; margin-bottom:3px; }
  .eco-foot-card .d { color:var(--mut); font-size:11.5px; line-height:1.4; }
  footer { margin-top:48px; padding-top:20px; border-top:1px solid var(--line); color:var(--mut); font-size:12px; }
</style>
</head>
<body>
<div class="wrap">
  <span class="badge">HOLOSOL · x402 v2 · SOLANA MAINNET + MULTI-CHAIN EVM + E8 ARCHIVE</span>
  <h1>holosol.xyz — zero-signup Solana &amp; EVM RPC + 1-click bare metal</h1>
  <p>Built on <a href="${env.REPO_AGAVE}">staccDOTsol/agave</a> (live on Solana Mainnet at <b>1,499.6 RPS</b> sustained, <b>0.46 ms p50 / 1.09 ms p95 / 3.44 ms p99</b>, 0 errors across 11,456 reqs, <b>+6 slots ahead</b> of public RPC, 0.53 ms <code>getSlot</code>, 4.09 ms Plane-2 <code>getTokenAccountsByOwner</code>) and <code>holo-evm-archive</code> (Reth ExEx E8 archive: <b>16.48&times;</b> vs raw, <b>-67.04%</b> vs plain LZ4). No accounts. No API dashboards. No forgotten Helius or Alchemy invoices.</p>
  <div>
    <a class="btn" href="/.well-known/x402.json">/.well-known/x402.json</a>
    <a class="btn sec" href="/api/fleet-stats">/api/fleet-stats</a>
    <a class="btn sec" href="${env.REPO_IAAS}" target="_blank" rel="noopener noreferrer">GitHub: holosol-iaas &#8599;</a>
  </div>

  <div class="eco-banner">
    <div class="eco-banner-copy">
      <b>LIVE ECOSYSTEM UTILITY:</b> Get <code>NOFLOWERS</code> (<code>${env.NOFLOWERS_CA.slice(0, 10)}...${env.NOFLOWERS_CA.slice(-6)}</code> on Elysium 99901 / Montra Markets) at <a href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">noflowers.fyi</a> to pay directly for zero-subscription Solana + 5-chain EVM RPC &amp; 1-click bare metal. Live production dApp rescued from Helius $49/mo outage: <a href="https://torosol.fun" target="_blank" rel="noopener noreferrer">torosol.fun</a>.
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
      <div id="fl-meta" style="font-size:12px;color:var(--mut);">Hydrating live from <code>/api/fleet-stats</code> (auto-refresh 10s)…</div>
    </div>

    <div class="kpi-row">
      <div class="kpi">
        <div class="lbl">Aggregate Requests</div>
        <div class="val" id="fl-reqs">&mdash;</div>
        <div class="sub" id="fl-reqs-sub">WS: &mdash; · EVM: &mdash;</div>
      </div>
      <div class="kpi">
        <div class="lbl">x402 Challenges / Paid</div>
        <div class="val" id="fl-x402">&mdash;</div>
        <div class="sub" id="fl-x402-sub">Tenants: &mdash; · Vouchers: &mdash;</div>
      </div>
      <div class="kpi">
        <div class="lbl">Cache Hit Rate</div>
        <div class="val hi" id="fl-cache">&mdash;</div>
        <div class="sub" id="fl-cache-sub">&mdash; cache hits</div>
      </div>
      <div class="kpi">
        <div class="lbl">Credits Spent</div>
        <div class="val" id="fl-credits">&mdash;</div>
        <div class="sub" id="fl-credits-sub">&mdash; rem · &mdash; metered</div>
      </div>
    </div>

    <div class="kpi-row" style="margin-top:0;">
      <div class="kpi">
        <div class="lbl">Settled Revenue (Live)</div>
        <div class="val hi" id="fl-rev">&mdash;</div>
        <div class="sub" id="fl-rev-sub">USDC &mdash; · SOL &mdash; · NF &mdash;</div>
      </div>
      <div class="kpi">
        <div class="lbl">Cherry Hardware Burn</div>
        <div class="val" style="color:var(--warn);" id="fl-burn">&mdash;</div>
        <div class="sub" id="fl-burn-sub">&mdash;/hr · &mdash;/day</div>
      </div>
      <div class="kpi">
        <div class="lbl">Net Run Rate</div>
        <div class="val" id="fl-net">&mdash;</div>
        <div class="sub" id="fl-net-sub">Rev rate: &mdash; /hr</div>
      </div>
      <div class="kpi">
        <div class="lbl">Break-Even Volume</div>
        <div class="val" id="fl-be">&mdash;</div>
        <div class="sub" id="fl-be-sub">Pending vouchers: &mdash;</div>
      </div>
    </div>

    <div class="plane-strip" id="fl-planes">
      <span class="plane-chip">Plane 1 Leaf: <b id="fl-p1">&mdash;</b></span>
      <span class="plane-chip">Plane 2 Indexer: <b id="fl-p2">&mdash;</b></span>
      <span class="plane-chip">Plane 3 Archive: <b id="fl-p3">&mdash;</b></span>
      <span class="plane-chip">Plane 4 SendTx: <b id="fl-p4">&mdash;</b></span>
      <span class="plane-chip">EVM RPC: <b id="fl-evm">&mdash;</b></span>
      <span class="plane-chip">Dedicated Nodes: <b id="fl-ded">&mdash;</b></span>
    </div>

    <div style="overflow-x:auto;">
    <table class="fleet-table">
      <thead>
        <tr><th>Node</th><th>Region</th><th>GW</th><th>Leaf / Slot</th><th>Reqs / 402s</th><th>Paid</th><th>Latency</th><th>Burn</th></tr>
      </thead>
      <tbody id="fl-nodes">
        <tr><td colspan="8" style="color:var(--mut);">Querying live bare-metal nodes…</td></tr>
      </tbody>
    </table>
    </div>
  </div>
  <script>
    (function(){
      function fmtInt(n){ return Number(n || 0).toLocaleString(); }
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
          setTxt("fl-meta", "Telemetry fetch failed (" + (err && err.message ? err.message : "network error") + ") — retrying in 10s");
        }
      }
      loadFleetStats();
      setInterval(loadFleetStats, 10000);
    })();
  </script>

  <h2>2. Drop-in dApp Delegation (Zero Helius Bill)</h2>
  <pre>&lt;!-- 1. Point any Solana SDK at https://rpc.holosol.xyz/?app=yourapp.xyz --&gt;
&lt;script src="https://rpc.holosol.xyz/x402.js" data-app="yourapp.xyz"&gt;&lt;/script&gt;</pre>
  <p>Or append a <b>50,000-lamport (~$0.007) piggyback tip</b> on user swaps to <code class="addr-code">${env.TREASURY_SOL}</code>: <b>80%</b> auto-credits the signer's portable wallet session (0 extra popups) and <b>20%</b> funds your <code>?app=</code> anonymous visitor pool.</p>

  <h2>3. Three Native x402 v2 Rails (Zero New Solana Coin)</h2>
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
      <p>Plain immutable ERC-20 <code class="addr-code">${env.NOFLOWERS_CA}</code> on Montra Markets (<code class="addr-code">${env.ELYSIUM_RPC}</code>). Direct transfer receipt &rarr; Solana &amp; EVM RPC credits or dedicated metal.</p>
    </div>
  </div>

  <h2>4. Real Receipt: 1 Month on $49 Helius Dev vs Holosol x402</h2>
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

  <h2>5. Multi-Chain EVM + Reth E8 Holographic Archive</h2>
  <p>The exact same x402 v2 rails (Solana USDC, SOL, or Elysium <code>NOFLOWERS</code>) now meter multi-chain EVM JSON-RPC by real execution cost (<code>exec_us + resp_bytes</code>) instead of Alchemy/QuickNode flat Compute Unit (CU) markups and monthly seat tiers.</p>

  <div class="viz">
    <div class="viz-top">
      <div><b style="color:var(--fg);font-size:16px;">Multi-Chain EVM x402 Endpoints</b></div>
      <div style="font-size:12px;color:var(--acc);">1 cr ($0.000005) on hot/finalized cache hits · zero flat CU multipliers</div>
    </div>
    <table>
      <thead><tr><th>Chain</th><th>CAIP-2</th><th>x402 JSON-RPC Endpoint</th><th>Health</th></tr></thead>
      <tbody>
        <tr><td class="hi">Base</td><td><code>eip155:8453</code></td><td><code>POST ${env.RPC_ORIGIN}/evm/base</code></td><td><code>/evm/base/health</code></td></tr>
        <tr><td class="hi">Ethereum</td><td><code>eip155:1</code></td><td><code>POST ${env.RPC_ORIGIN}/evm/ethereum</code></td><td><code>/evm/ethereum/health</code></td></tr>
        <tr><td class="hi">Arbitrum</td><td><code>eip155:42161</code></td><td><code>POST ${env.RPC_ORIGIN}/evm/arbitrum</code></td><td><code>/evm/arbitrum/health</code></td></tr>
        <tr><td class="hi">HyperEVM</td><td><code>eip155:999</code></td><td><code>POST ${env.RPC_ORIGIN}/evm/hyperevm</code></td><td><code>/evm/hyperevm/health</code></td></tr>
        <tr><td class="hi">Elysium</td><td><code>eip155:99901</code></td><td><code>POST ${env.RPC_ORIGIN}/evm/elysium</code></td><td><code>/evm/elysium/health</code></td></tr>
      </tbody>
    </table>

    <div class="grid" style="margin-bottom:0;">
      <div class="card" style="background:#0b0d13;">
        <b>Kill Flat CU Pricing (<code>exec_us + resp_bytes</code>)</b>
        <p style="margin-bottom:6px;">Alchemy &amp; QuickNode charge rigid CU multipliers (<code>eth_getLogs</code> 75+ CU, <code>debug_trace*</code> 300–1,000+ CU) plus $49–$499/mo unused quotas.</p>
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

// Drop-in fetchFn for viem / ethers targeting https://rpc.holosol.xyz/evm/base
const baseFetch = createEvmX402Fetch("base", {
  payHandler: async (req) =&gt; buildElysiumNoFlowersPayload(req, confirmedElysiumTxHash),
});
// Or deploy a dedicated Reth/EVM Cherry leaf via POST /x402/nodes { chain: "base", ... }</pre>

  <h2>6. Side-by-Side Plans (Honest Numbers)</h2>
  <table>
    <thead><tr><th>Tier / Stack</th><th>Cost</th><th>Throughput / Quota</th><th>Agave v5 Scans + EVM + Archive</th></tr></thead>
    <tbody>
      <tr><td>Helius Developer</td><td>$49/mo flat (breaks if unpaid)</td><td>50 RPS / 10M cr (5.74k real reqs/mo still costs $49)</td><td>No mainnet gRPC; 10x flat GPA/DAS credits; 67ms avg WS connect</td></tr>
      <tr><td>Helius Business / Pro</td><td>$499 / $999 mo</td><td>200 / 500 RPS (100M / 200M cr)</td><td>Shared multi-tenant, 10x flat GPA/DAS credits</td></tr>
      <tr><td>Alchemy / QuickNode EVM</td><td>$49–$499+/mo flat CU tiers</td><td>Static CU multipliers (75–1,000+ CU on logs/traces)</td><td>Monthly quota burn even when idle; extra archive add-ons</td></tr>
      <tr><td>Helius Dedicated</td><td>~$2,900+ mo</td><td>Single-tenant node</td><td>Custom enterprise contract</td></tr>
      <tr><td>Triton One PAYG / Ded</td><td>$0.08/GB + $10/M / $3k+</td><td>Flexible burst / Dedicated</td><td>Yellowstone gRPC, high-4-fig dedicated</td></tr>
      <tr><td class="hi">Holosol Shared x402</td><td class="hi">Dynamic exec_us + bytes (~$0.03–$0.15 for 5.74k reqs, or $0 w/ 80/20 swap tips)</td><td class="hi">Cherry bare-metal 10G fleet (zero monthly subscription)</td><td class="hi">Solana Fjall LSM + 5 EVM chains + Reth E8-LZ4 Archive + SWQoS</td></tr>
      <tr><td class="hi">Holosol 1-Click Dedicated</td><td class="hi">~$299/mo via POST /x402/nodes</td><td class="hi">Isolated 64GB Cherry leaf (<code>chain</code>: solana / base / ethereum / hyperevm / elysium)</td><td class="hi">Public domain or private WireGuard + shared Planes 2–4</td></tr>
    </tbody>
  </table>

  <h2>7. AI Agent Cold-Start (Self-Describing 402)</h2>
  <pre># Solana Mainnet
curl -i https://rpc.holosol.xyz/ \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[]}'

# Multi-Chain EVM (base | ethereum | arbitrum | hyperevm | elysium)
curl -i https://rpc.holosol.xyz/evm/base \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
# -&gt; HTTP 402 + PAYMENT-REQUIRED (base64) + extensions.agentGuide (full E2E instructions)</pre>

  <footer>
    <div style="color:var(--fg);font-weight:700;text-transform:uppercase;letter-spacing:0.06em;font-size:11.5px;">Bidirectional Ecosystem &amp; Open-Source Stack (to &harr; from)</div>
    <div class="eco-footer-grid">
      <a class="eco-foot-card" href="https://holosol.xyz">
        <span class="t">holosol.xyz</span>
        <span class="d">Zero-signup bare-metal Solana + 5-chain EVM x402 RPC, E8 archive &amp; 1-click Cherry servers.</span>
      </a>
      <a class="eco-foot-card" href="https://noflowers.fyi" target="_blank" rel="noopener noreferrer">
        <span class="t">noflowers.fyi &#8599;</span>
        <span class="d">Get NOFLOWERS on Elysium 99901 / Montra Markets — Day-1 x402 payment rail for Holosol RPC &amp; metal.</span>
      </a>
      <a class="eco-foot-card" href="https://torosol.fun" target="_blank" rel="noopener noreferrer">
        <span class="t">torosol.fun &#8599;</span>
        <span class="d">Live Solana dApp rescued from $49/mo Helius Dev outage via Holosol x402 + 80/20 swap tip piggybacks.</span>
      </a>
      <a class="eco-foot-card" href="${env.REPO_IAAS}" target="_blank" rel="noopener noreferrer">
        <span class="t">staccDOTsol/holosol-iaas &#8599;</span>
        <span class="d">Open-source x402 gateway, Fjall scan indexer, Reth ExEx E8 archive &amp; TypeScript SDK.</span>
      </a>
      <a class="eco-foot-card" href="${env.REPO_AGAVE}" target="_blank" rel="noopener noreferrer">
        <span class="t">staccDOTsol/agave &#8599;</span>
        <span class="d">Holosol Agave validator fork (32–64 GiB RAM, -81.4% gossip TX, E8-LZ4 archive).</span>
      </a>
    </div>
    <div>
      Holosol IaaS · <a href="${env.REPO_AGAVE}">staccDOTsol/agave</a> · <a href="${env.REPO_IAAS}">staccDOTsol/holosol-iaas</a> · <a href="https://noflowers.fyi">noflowers.fyi</a> · <a href="https://torosol.fun">torosol.fun</a> · NOFLOWERS CA: <code>${env.NOFLOWERS_CA}</code> (Elysium 99901 — experimental ERC-20, no financial or yield guarantees).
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
