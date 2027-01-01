import { redactSecrets } from "./x402";

export const BRIDGE_QUOTE_SCHEMA = "holosol.bridge.quote.v1";
export const BRIDGE_UPSTREAM_TIMEOUT_MS = 4_000;

export interface BridgeChainMeta {
  slug: string;
  family: "solana" | "evm";
  relayChainId: number;
  dlnChainId: number | null;
  nativeSymbol: string;
  nativeAddress: string;
  usdcAddress: string;
  usdtAddress?: string;
}

export const BRIDGE_SUPPORTED_CHAINS: Record<string, BridgeChainMeta> = {
  solana: {
    slug: "solana",
    family: "solana",
    relayChainId: 792703809,
    dlnChainId: 7565164,
    nativeSymbol: "SOL",
    nativeAddress: "11111111111111111111111111111111",
    usdcAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    usdtAddress: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },
  ethereum: {
    slug: "ethereum",
    family: "evm",
    relayChainId: 1,
    dlnChainId: 1,
    nativeSymbol: "ETH",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    usdtAddress: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  },
  base: {
    slug: "base",
    family: "evm",
    relayChainId: 8453,
    dlnChainId: 8453,
    nativeSymbol: "ETH",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  },
  arbitrum: {
    slug: "arbitrum",
    family: "evm",
    relayChainId: 42161,
    dlnChainId: 42161,
    nativeSymbol: "ETH",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    usdtAddress: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  },
  optimism: {
    slug: "optimism",
    family: "evm",
    relayChainId: 10,
    dlnChainId: 10,
    nativeSymbol: "ETH",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    usdtAddress: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
  },
  polygon: {
    slug: "polygon",
    family: "evm",
    relayChainId: 137,
    dlnChainId: 137,
    nativeSymbol: "POL",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    usdtAddress: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
  },
  bnb: {
    slug: "bnb",
    family: "evm",
    relayChainId: 56,
    dlnChainId: 56,
    nativeSymbol: "BNB",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
    usdtAddress: "0x55d398326f99059fF775485246999027B3197955",
  },
  avalanche: {
    slug: "avalanche",
    family: "evm",
    relayChainId: 43114,
    dlnChainId: 43114,
    nativeSymbol: "AVAX",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0xB97EF9Ef8734C71904D8002F8b6bc66Dd9c48a6E",
    usdtAddress: "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7",
  },
  hyperevm: {
    slug: "hyperevm",
    family: "evm",
    relayChainId: 999,
    dlnChainId: 100000022,
    nativeSymbol: "HYPE",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
  },
  sei: {
    slug: "sei",
    family: "evm",
    relayChainId: 1329,
    dlnChainId: 100000027,
    nativeSymbol: "SEI",
    nativeAddress: "0x0000000000000000000000000000000000000000",
    usdcAddress: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392",
  },
};

export interface BridgeQuoteRequest {
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  amount: string;
  sender?: string;
  recipient?: string;
}

export interface BridgeRouteQuote {
  provider: "relay" | "debridge";
  ok: boolean;
  rttMs: number;
  estimatedOut: string | null;
  estimatedInUsd: number | null;
  estimatedOutUsd: number | null;
  totalFeeUsd: number | null;
  feeBps: number | null;
  etaSec: number | null;
  unsignedTx: Record<string, unknown> | null;
  orderId?: string | null;
  error?: string;
}

export interface BridgeQuoteResponse {
  schema: string;
  generatedAt: string;
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  amount: string;
  sender: string;
  recipient: string;
  quoteOnlyPlaceholders: boolean;
  winner: "relay" | "debridge" | null;
  bestRoute: BridgeRouteQuote | null;
  routes: BridgeRouteQuote[];
  comparisonComplete: boolean;
  missingProviders: Array<BridgeRouteQuote["provider"]>;
  broadcast: false;
  note: string;
}

const DEFAULT_SOL_QUOTE_ADDR = "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth";
const DEFAULT_EVM_QUOTE_ADDR = "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1";

export function normalizeBridgeChain(raw: string | undefined): BridgeChainMeta | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  const alias: Record<string, string> = {
    sol: "solana",
    eth: "ethereum",
    mainnet: "ethereum",
    arb: "arbitrum",
    op: "optimism",
    matic: "polygon",
    bsc: "bnb",
    avax: "avalanche",
  };
  const key = alias[s] ?? s;
  return Object.prototype.hasOwnProperty.call(BRIDGE_SUPPORTED_CHAINS, key)
    ? BRIDGE_SUPPORTED_CHAINS[key]
    : null;
}

export function resolveBridgeToken(chain: BridgeChainMeta, raw: string | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return chain.nativeAddress;
  const up = s.toUpperCase();
  if (up === "NATIVE" || up === chain.nativeSymbol || (chain.family === "evm" && up === "ETH" && chain.nativeSymbol === "ETH")) {
    return chain.nativeAddress;
  }
  if (up === "USDC") return chain.usdcAddress;
  if (up === "USDT" && chain.usdtAddress) return chain.usdtAddress;
  if (chain.family === "solana" && (up === "SOL" || up === "WSOL")) return chain.nativeAddress;
  return s;
}

function toNumOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseBigIntSafe(raw: string | null | undefined): bigint {
  if (!raw || !/^\d+$/.test(raw)) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function computeFeeBps(inUsd: number | null, outUsd: number | null, feeUsd: number | null): number | null {
  if (inUsd !== null && inUsd > 0) {
    if (feeUsd !== null && feeUsd >= 0) {
      return Number(((feeUsd / inUsd) * 10_000).toFixed(2));
    }
    if (outUsd !== null && outUsd >= 0) {
      return Number((Math.max(0, (inUsd - outUsd) / inUsd) * 10_000).toFixed(2));
    }
  }
  return null;
}

async function fetchRelayQuote(
  from: BridgeChainMeta,
  to: BridgeChainMeta,
  fromToken: string,
  toToken: string,
  amount: string,
  sender: string,
  recipient: string,
  fetchFn: typeof fetch,
  relayApiKey?: string
): Promise<BridgeRouteQuote> {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), BRIDGE_UPSTREAM_TIMEOUT_MS);
  try {
    const resp = await fetchFn("https://api.relay.link/quote", {
      method: "POST",
      signal: ac.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "holosol-x402-bridge/1.0",
        ...(relayApiKey ? { "x-api-key": relayApiKey } : {}),
      },
      body: JSON.stringify({
        user: sender,
        recipient,
        originChainId: from.relayChainId,
        destinationChainId: to.relayChainId,
        originCurrency: fromToken,
        destinationCurrency: toToken,
        amount,
        tradeType: "EXACT_INPUT",
      }),
    });
    const rttMs = Date.now() - started;
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      return {
        provider: "relay",
        ok: false,
        rttMs,
        estimatedOut: null,
        estimatedInUsd: null,
        estimatedOutUsd: null,
        totalFeeUsd: null,
        feeBps: null,
        etaSec: null,
        unsignedTx: null,
        error: redactSecrets(String(data.message ?? data.error ?? `Relay HTTP ${resp.status}`)).slice(0, 140),
      };
    }

    const details = (data.details ?? {}) as Record<string, unknown>;
    const curIn = (details.currencyIn ?? {}) as Record<string, unknown>;
    const curOut = (details.currencyOut ?? {}) as Record<string, unknown>;
    const fees = (data.fees ?? {}) as Record<string, { amountUsd?: string | number } | undefined>;

    const estimatedOut = typeof curOut.amount === "string" ? curOut.amount : curOut.amount !== undefined ? String(curOut.amount) : null;
    const estimatedInUsd = toNumOrNull(curIn.amountUsd);
    const estimatedOutUsd = toNumOrNull(curOut.amountUsd);
    const gasUsd = toNumOrNull(fees.gas?.amountUsd) ?? 0;
    const relayerUsd = toNumOrNull(fees.relayer?.amountUsd) ?? 0;
    const appUsd = toNumOrNull(fees.app?.amountUsd) ?? 0;
    const explicitFeeUsd = gasUsd + relayerUsd + appUsd;
    const spreadFeeUsd =
      estimatedInUsd !== null && estimatedOutUsd !== null ? Math.max(0, estimatedInUsd - estimatedOutUsd) : null;
    const totalFeeUsd =
      explicitFeeUsd > 0
        ? Number(explicitFeeUsd.toFixed(6))
        : spreadFeeUsd !== null
          ? Number(spreadFeeUsd.toFixed(6))
          : null;
    const etaSec = toNumOrNull(details.timeEstimate);

    const steps = Array.isArray(data.steps) ? (data.steps as Array<Record<string, unknown>>) : [];
    const firstStep = steps[0] ?? {};
    const items = Array.isArray(firstStep.items) ? (firstStep.items as Array<Record<string, unknown>>) : [];
    const txData = (items[0]?.data ?? null) as Record<string, unknown> | null;
    const requestId = typeof firstStep.requestId === "string" ? firstStep.requestId : null;

    let unsignedTx: Record<string, unknown> | null = null;
    if (txData && typeof txData === "object") {
      if (from.family === "evm") {
        unsignedTx = {
          chainId: from.relayChainId,
          from: txData.from ?? sender,
          to: txData.to ?? null,
          data: txData.data ?? "0x",
          value: txData.value ?? "0",
          ...(txData.gas !== undefined ? { gas: txData.gas } : {}),
          ...(txData.maxFeePerGas !== undefined ? { maxFeePerGas: txData.maxFeePerGas } : {}),
          ...(txData.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: txData.maxPriorityFeePerGas } : {}),
        };
      } else {
        unsignedTx = {
          format: "solana-instructions",
          instructions: Array.isArray(txData.instructions) ? txData.instructions : [],
          addressLookupTableAddresses: Array.isArray(txData.addressLookupTableAddresses)
            ? txData.addressLookupTableAddresses
            : [],
        };
      }
    }

    return {
      provider: "relay",
      ok: Boolean(estimatedOut && parseBigIntSafe(estimatedOut) > 0n),
      rttMs,
      estimatedOut,
      estimatedInUsd: estimatedInUsd !== null ? Number(estimatedInUsd.toFixed(6)) : null,
      estimatedOutUsd: estimatedOutUsd !== null ? Number(estimatedOutUsd.toFixed(6)) : null,
      totalFeeUsd,
      feeBps: computeFeeBps(estimatedInUsd, estimatedOutUsd, totalFeeUsd),
      etaSec,
      unsignedTx,
      orderId: requestId,
    };
  } catch (err) {
    return {
      provider: "relay",
      ok: false,
      rttMs: Date.now() - started,
      estimatedOut: null,
      estimatedInUsd: null,
      estimatedOutUsd: null,
      totalFeeUsd: null,
      feeBps: null,
      etaSec: null,
      unsignedTx: null,
      error: redactSecrets(err instanceof Error ? err.message : "Relay timeout").slice(0, 140),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDebridgeQuote(
  from: BridgeChainMeta,
  to: BridgeChainMeta,
  fromToken: string,
  toToken: string,
  amount: string,
  sender: string,
  recipient: string,
  fetchFn: typeof fetch
): Promise<BridgeRouteQuote> {
  const started = Date.now();
  if (!from.dlnChainId || !to.dlnChainId) {
    return {
      provider: "debridge",
      ok: false,
      rttMs: 0,
      estimatedOut: null,
      estimatedInUsd: null,
      estimatedOutUsd: null,
      totalFeeUsd: null,
      feeBps: null,
      etaSec: null,
      unsignedTx: null,
      error: `deBridge DLN does not map ${from.slug} -> ${to.slug}`,
    };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), BRIDGE_UPSTREAM_TIMEOUT_MS);
  try {
    const params = new URLSearchParams({
      srcChainId: String(from.dlnChainId),
      srcChainTokenIn: fromToken,
      srcChainTokenInAmount: amount,
      dstChainId: String(to.dlnChainId),
      dstChainTokenOut: toToken,
      dstChainTokenOutRecipient: recipient,
      srcChainOrderAuthorityAddress: sender,
      dstChainOrderAuthorityAddress: recipient,
      prependOperatingExpenses: "false",
    });
    const resp = await fetchFn(
      `https://dln.debridge.finance/v1.0/dln/order/create-tx?${params.toString()}`,
      {
        method: "GET",
        signal: ac.signal,
        headers: {
          accept: "application/json",
          "user-agent": "holosol-x402-bridge/1.0",
        },
      }
    );
    const rttMs = Date.now() - started;
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      return {
        provider: "debridge",
        ok: false,
        rttMs,
        estimatedOut: null,
        estimatedInUsd: null,
        estimatedOutUsd: null,
        totalFeeUsd: null,
        feeBps: null,
        etaSec: null,
        unsignedTx: null,
        error: redactSecrets(String(data.errorMessage ?? data.errorCode ?? `deBridge HTTP ${resp.status}`)).slice(0, 140),
      };
    }

    const est = (data.estimation ?? {}) as Record<string, Record<string, unknown> | undefined>;
    const tokenIn = est.srcChainTokenIn ?? {};
    const tokenOut = est.dstChainTokenOut ?? {};
    const order = (data.order ?? {}) as Record<string, unknown>;
    const txObj = (data.tx ?? null) as Record<string, unknown> | null;

    const estimatedOut =
      typeof tokenOut.amount === "string"
        ? tokenOut.amount
        : tokenOut.amount !== undefined
          ? String(tokenOut.amount)
          : null;
    const estimatedInUsd = toNumOrNull(tokenIn.approximateUsdValue);
    const estimatedOutUsd = toNumOrNull(tokenOut.approximateUsdValue);
    const totalFeeUsd =
      estimatedInUsd !== null && estimatedOutUsd !== null
        ? Number(Math.max(0, estimatedInUsd - estimatedOutUsd).toFixed(6))
        : null;
    const etaSec = toNumOrNull(order.approximateFulfillmentDelay);

    let unsignedTx: Record<string, unknown> | null = null;
    if (txObj && typeof txObj === "object") {
      if (from.family === "evm") {
        unsignedTx = {
          chainId: from.relayChainId,
          to: txObj.to ?? null,
          data: txObj.data ?? "0x",
          value: txObj.value ?? "0",
        };
      } else {
        unsignedTx = {
          format: "solana-v0-hex",
          data: typeof txObj.data === "string" ? txObj.data : null,
        };
      }
    }

    return {
      provider: "debridge",
      ok: Boolean(estimatedOut && parseBigIntSafe(estimatedOut) > 0n),
      rttMs,
      estimatedOut,
      estimatedInUsd: estimatedInUsd !== null ? Number(estimatedInUsd.toFixed(6)) : null,
      estimatedOutUsd: estimatedOutUsd !== null ? Number(estimatedOutUsd.toFixed(6)) : null,
      totalFeeUsd,
      feeBps: computeFeeBps(estimatedInUsd, estimatedOutUsd, totalFeeUsd),
      etaSec,
      unsignedTx,
      orderId: typeof data.orderId === "string" ? data.orderId : null,
    };
  } catch (err) {
    return {
      provider: "debridge",
      ok: false,
      rttMs: Date.now() - started,
      estimatedOut: null,
      estimatedInUsd: null,
      estimatedOutUsd: null,
      totalFeeUsd: null,
      feeBps: null,
      etaSec: null,
      unsignedTx: null,
      error: redactSecrets(err instanceof Error ? err.message : "deBridge timeout").slice(0, 140),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function computeCrossChainBridgeQuote(
  req: BridgeQuoteRequest,
  fetchFn: typeof fetch = fetch,
  opts?: { relayApiKey?: string }
): Promise<{ ok: true; quote: BridgeQuoteResponse } | { ok: false; status: number; error: string }> {
  const fromMeta = normalizeBridgeChain(req.fromChain);
  const toMeta = normalizeBridgeChain(req.toChain);
  if (!fromMeta) {
    return {
      ok: false,
      status: 400,
      error: `Unsupported fromChain '${String(req.fromChain ?? "").slice(0, 24)}'. Supported: ${Object.keys(BRIDGE_SUPPORTED_CHAINS).join(", ")}`,
    };
  }
  if (!toMeta) {
    return {
      ok: false,
      status: 400,
      error: `Unsupported toChain '${String(req.toChain ?? "").slice(0, 24)}'. Supported: ${Object.keys(BRIDGE_SUPPORTED_CHAINS).join(", ")}`,
    };
  }
  if (fromMeta.slug === toMeta.slug) {
    return {
      ok: false,
      status: 400,
      error: "fromChain and toChain must be different for cross-chain bridging",
    };
  }
  const cleanAmount = String(req.amount ?? "").trim();
  if (!/^\d+$/.test(cleanAmount) || parseBigIntSafe(cleanAmount) <= 0n) {
    return {
      ok: false,
      status: 400,
      error: "amount must be a positive integer string in atomic units (lamports / wei / 6-dec USDC)",
    };
  }

  const fromToken = resolveBridgeToken(fromMeta, req.fromToken);
  const toToken = resolveBridgeToken(toMeta, req.toToken);
  const quoteOnlyPlaceholders = !req.sender?.trim() || !req.recipient?.trim();
  const sender =
    req.sender?.trim() ||
    (fromMeta.family === "solana" ? DEFAULT_SOL_QUOTE_ADDR : DEFAULT_EVM_QUOTE_ADDR);
  const recipient =
    req.recipient?.trim() ||
    (toMeta.family === "solana" ? DEFAULT_SOL_QUOTE_ADDR : DEFAULT_EVM_QUOTE_ADDR);

  const [relay, debridge] = await Promise.all([
    fetchRelayQuote(fromMeta, toMeta, fromToken, toToken, cleanAmount, sender, recipient, fetchFn, opts?.relayApiKey),
    fetchDebridgeQuote(fromMeta, toMeta, fromToken, toToken, cleanAmount, sender, recipient, fetchFn),
  ]);

  const routes = [relay, debridge];
  const validRoutes = routes.filter((r) => r.ok && parseBigIntSafe(r.estimatedOut) > 0n);
  validRoutes.sort((a, b) => {
    const outA = parseBigIntSafe(a.estimatedOut);
    const outB = parseBigIntSafe(b.estimatedOut);
    if (outB !== outA) return outB > outA ? 1 : -1;
    return (a.etaSec ?? 9999) - (b.etaSec ?? 9999);
  });

  const bestRoute = validRoutes[0] ?? null;
  const missingProviders = routes.filter((r) => !validRoutes.includes(r)).map((r) => r.provider);
  const comparisonComplete = missingProviders.length === 0;

  return {
    ok: true,
    quote: {
      schema: BRIDGE_QUOTE_SCHEMA,
      generatedAt: new Date().toISOString(),
      fromChain: fromMeta.slug,
      toChain: toMeta.slug,
      fromToken,
      toToken,
      amount: cleanAmount,
      sender,
      recipient,
      quoteOnlyPlaceholders,
      winner: bestRoute ? bestRoute.provider : null,
      bestRoute,
      routes,
      comparisonComplete,
      missingProviders,
      broadcast: false,
      note:
        "Unsigned bridge transaction / calldata only (never signed or broadcast by Holosol). Compare Relay.link vs deBridge DLN net output before signing." +
        (comparisonComplete
          ? ""
          : ` No usable quote from ${missingProviders.join(", ")}, so this is not a full comparison. Check that route before signing.`),
    },
  };
}
