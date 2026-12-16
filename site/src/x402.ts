import {
  FacilitatorEnv,
  FacilitatorPool,
  buildBazaarExtension,
  buildMultiChainAccepts,
  createFacilitatorPool,
  findFacilitatorByHint,
  refreshFacilitatorSupported,
  verifyWithFacilitatorPool,
} from "./facilitators";
import { ledgerCreate, ledgerDebit, ledgerDebitRegion, ledgerPay, ledgerRead, ledgerReadFast, ledgerRefund, ledgerRefundRegion, ledgerReadRegion, ledgerVoid, SessionStoreUnavailable, usesLedger, type LedgerRegion } from "./session-ledger";
import { sha256HexSync } from "./stripe-commerce";
import { buildOpenRpcDocument } from "./protocols-2026";
import {
  build402FreeTrialOffer,
  getTrialClientIpHash,
  recordTrialConversionIfApplicable,
  type FreeTrial402Offer,
} from "./trial-keys";
import {
  paymentGrant,
  type PaymentGrantResult,
  createEmptyRailFunnelCounters,
  recordRailFunnelDelta,
  type CumulativeRailFunnelCounters,
  type DurableObjectNamespaceLike,
  type DurableObjectStubLike,
} from "./funnel-do";
import {
  CallFeeQuote,
  CallerUsageStats,
  DEFAULT_PRICING_CONFIG,
  DynamicPricingSnapshot,
  EMPTY_CALLER_USAGE,
  EMPTY_METHOD_USAGE,
  HELIUS_EDGE_BURN_USD_PER_HR,
  MAX_ETH_GET_LOGS_SPAN,
  MAX_GET_BLOCKS_SPAN,
  MAX_GET_MULTIPLE_ACCOUNTS_KEYS,
  MAX_GET_SIGNATURES_FOR_ADDRESS_LIMIT,
  MAX_GET_SIGNATURE_STATUSES_SIGS,
  MAX_JSONRPC_BATCH_SIZE,
  METHOD_CREDIT_WEIGHTS,
  MethodUsageStats,
  NOFLOWERS_WEI_PER_USD,
  PREPAID_KEY_TTL_DAYS,
  SOL_USD_REF,
  UPSTREAM_ETH_GET_LOGS_CHUNK,
  UPSTREAM_GET_BLOCKS_WINDOW,
  UPSTREAM_GMA_CHUNK_SIZE,
  UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE,
  UPSTREAM_SIG_STATUS_CHUNK_SIZE,
  buildPrepaidUsdcPacks,
  computeFeePerCall,
  computePricingSnapshot,
  updateEwmaCreditsPerHr,
} from "./pricing";

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
export const HEADER_TRIAL_OPT_IN = "X-Holosol-Trial";

function hasExplicitTrialOptIn(request: Request): boolean {
  const raw = (request.headers.get("x-holosol-trial") ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isScannerOrProberUa(rawUa: string): boolean {
  return /x402|agentcash|bazaar|lumiere|paycheck|holosol-session|holosol-probe|pay\/|solana-pay|prober|uptime|checkly|statuscake|pingdom|datadog/i.test(
    rawUa
  );
}
export const JSONRPC_ERR_PAYMENT_REQUIRED = -32042;

export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const USDC_MAINNET_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const NATIVE_SOL_ASSET = "So11111111111111111111111111111111111111112";
export const ELYSIUM_CAIP2 = "eip155:99901";
export const ESCROW_PROGRAM_ID = "4GMGc9aorW8GAWhAY3GrskuEX5PWnxwka9XGvYvz8Fvj";
export const TREASURY_EVM_DEFAULT = "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1";
export const ERC20_TRANSFER_TOPIC0 =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const UNCAPPED_GMA_DISCOVERY = {
  maxKeys: MAX_GET_MULTIPLE_ACCOUNTS_KEYS,
  upstreamChunkSize: UPSTREAM_GMA_CHUNK_SIZE,
  autoChunked: true,
  pricingModel: "proportional-by-key-count",
  creditFormula: "1 + ceil(keyCount / 10)",
  maxJsonRpcBatchSize: MAX_JSONRPC_BATCH_SIZE,
};

export const UNCAPPED_METHODS_DISCOVERY = {
  noArtificialPaidRpsCap: true,
  congestionPricing: "methodUsageMult [0.85x..3.0x] replaces hard RPS walls for paying callers",
  getMultipleAccounts: {
    maxKeys: MAX_GET_MULTIPLE_ACCOUNTS_KEYS,
    upstreamChunkSize: UPSTREAM_GMA_CHUNK_SIZE,
    autoChunked: true,
    pricingModel: "proportional-by-key-count",
    creditFormula: "1 + ceil(keyCount / 10)",
  },
  getSignatureStatuses: {
    maxSignatures: MAX_GET_SIGNATURE_STATUSES_SIGS,
    upstreamChunkSize: UPSTREAM_SIG_STATUS_CHUNK_SIZE,
    autoChunked: true,
    pricingModel: "proportional-by-signature-count",
    creditFormula: "1 + ceil(sigCount / 32)",
  },
  getSignaturesForAddress: {
    maxLimit: MAX_GET_SIGNATURES_FOR_ADDRESS_LIMIT,
    upstreamPageSize: UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE,
    autoPaginated: true,
    pricingModel: "proportional-by-page",
    creditFormula: "3 * ceil(limit / 1000)",
  },
  getBlocks: {
    maxSlotSpan: MAX_GET_BLOCKS_SPAN,
    upstreamWindowSlots: UPSTREAM_GET_BLOCKS_WINDOW,
    autoSplit: true,
    pricingModel: "proportional-by-slot-window",
    creditFormula: "5 * ceil(slotSpan / 500000)",
  },
  eth_getLogs: {
    endpointTemplate: "https://holosol.xyz/evm/{chain}",
    supportedChains: [
      "ethereum",
      "base",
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
    maxBlockSpan: MAX_ETH_GET_LOGS_SPAN,
    upstreamChunkBlocks: UPSTREAM_ETH_GET_LOGS_CHUNK,
    autoSplit: true,
    pricingModel: "proportional-by-block-chunk",
    creditFormula: "3 * ceil(blockSpan / 5000)",
  },
  jsonRpcBatch: {
    maxItems: MAX_JSONRPC_BATCH_SIZE,
    pricingModel: "sum-of-uncapped-item-credits",
  },
};

export const DEFAULT_EVM_UPSTREAMS: Record<string, string> = {
  ethereum: "https://ethereum-rpc.publicnode.com",
  base: "https://base-rpc.publicnode.com",
  arbitrum: "https://arb1.arbitrum.io/rpc",
  optimism: "https://optimism-rpc.publicnode.com",
  polygon: "https://polygon-bor-rpc.publicnode.com",
  avalanche: "https://avalanche-c-chain-rpc.publicnode.com",
  bnb: "https://bsc-rpc.publicnode.com",
  monad: "https://rpc3.monad.xyz",
  sei: "https://evm-rpc.sei-apis.com",
  xlayer: "https://xlayer.drpc.org",
  hyperevm: "https://hyperliquid.drpc.org",
  elysium: "https://rpc.montramarkets.xyz",
  robinhood: "https://rpc.mainnet.chain.robinhood.com",
  "4663": "https://rpc.mainnet.chain.robinhood.com",
};

export interface EvmShardTarget {
  shardId: "shard-a" | "shard-b";
  nodeName: "holosol-chi-1" | "holosol-lt-1";
  planeLabel: "cherry-chi1-evm" | "cherry-lt1-evm";
  url: string;
}

export const EVM_SHARD_MAP: Record<string, EvmShardTarget> = {
  // Shard A (holosol-chi-1, US): 6 chains
  base: { shardId: "shard-a", nodeName: "holosol-chi-1", planeLabel: "cherry-chi1-evm", url: "https://chi1.holosol.xyz/evm/base" },
  arbitrum: { shardId: "shard-a", nodeName: "holosol-chi-1", planeLabel: "cherry-chi1-evm", url: "https://chi1.holosol.xyz/evm/arbitrum" },
  optimism: { shardId: "shard-a", nodeName: "holosol-chi-1", planeLabel: "cherry-chi1-evm", url: "https://chi1.holosol.xyz/evm/optimism" },
  robinhood: { shardId: "shard-a", nodeName: "holosol-chi-1", planeLabel: "cherry-chi1-evm", url: "https://chi1.holosol.xyz/evm/robinhood" },
  monad: { shardId: "shard-a", nodeName: "holosol-chi-1", planeLabel: "cherry-chi1-evm", url: "https://chi1.holosol.xyz/evm/monad" },
  sei: { shardId: "shard-a", nodeName: "holosol-chi-1", planeLabel: "cherry-chi1-evm", url: "https://chi1.holosol.xyz/evm/sei" },
  // Shard B (holosol-lt-1, EU): 7 chains
  ethereum: { shardId: "shard-b", nodeName: "holosol-lt-1", planeLabel: "cherry-lt1-evm", url: "https://lt1.holosol.xyz/evm/ethereum" },
  polygon: { shardId: "shard-b", nodeName: "holosol-lt-1", planeLabel: "cherry-lt1-evm", url: "https://lt1.holosol.xyz/evm/polygon" },
  bnb: { shardId: "shard-b", nodeName: "holosol-lt-1", planeLabel: "cherry-lt1-evm", url: "https://lt1.holosol.xyz/evm/bnb" },
  avalanche: { shardId: "shard-b", nodeName: "holosol-lt-1", planeLabel: "cherry-lt1-evm", url: "https://lt1.holosol.xyz/evm/avalanche" },
  hyperevm: { shardId: "shard-b", nodeName: "holosol-lt-1", planeLabel: "cherry-lt1-evm", url: "https://lt1.holosol.xyz/evm/hyperevm" },
  xlayer: { shardId: "shard-b", nodeName: "holosol-lt-1", planeLabel: "cherry-lt1-evm", url: "https://lt1.holosol.xyz/evm/xlayer" },
  elysium: { shardId: "shard-b", nodeName: "holosol-lt-1", planeLabel: "cherry-lt1-evm", url: "https://lt1.holosol.xyz/evm/elysium" },
};

export const EVM_FALLBACK_UPSTREAMS: Record<string, string[]> = {
  ethereum: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org", "https://1rpc.io/eth"],
  base: ["https://base-rpc.publicnode.com", "https://base.drpc.org", "https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com", "https://arbitrum.drpc.org"],
  optimism: ["https://optimism-rpc.publicnode.com", "https://optimism.drpc.org", "https://mainnet.optimism.io"],
  polygon: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"],
  avalanche: ["https://avalanche-c-chain-rpc.publicnode.com", "https://api.avax.network/ext/bc/C/rpc", "https://avalanche.drpc.org"],
  bnb: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.binance.org", "https://bsc-dataseed1.defibit.io"],
  monad: ["https://rpc3.monad.xyz", "https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://monad-mainnet.drpc.org"],
  sei: ["https://evm-rpc.sei-apis.com", "https://sei-evm-rpc.publicnode.com", "https://sei.drpc.org"],
  xlayer: ["https://xlayer.drpc.org", "https://xlayerrpc.okx.com", "https://rpc.xlayer.tech"],
  hyperevm: ["https://hyperliquid.drpc.org", "https://rpc.hyperlend.finance", "https://rpc.hyperliquid.xyz/evm"],
  elysium: ["https://rpc.montramarkets.xyz"],
  robinhood: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood-rpc.publicnode.com"],
  "4663": ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood-rpc.publicnode.com"],
};

export const EVM_CHAIN_IDS_HEX: Record<string, string> = {
  ethereum: "0x1",
  base: "0x2105",
  arbitrum: "0xa4b1",
  optimism: "0xa",
  polygon: "0x89",
  avalanche: "0xa86a",
  bnb: "0x38",
  monad: "0x8f",
  sei: "0x531",
  xlayer: "0xc4",
  hyperevm: "0x3e7",
  elysium: "0x1863d",
  robinhood: "0x1237",
  "4663": "0x1237",
};

const MAX_CHUNK_CONCURRENCY = 6;
const VOUCHER_DOMAIN_PREFIX = new TextEncoder().encode("holosol-x402-voucher-v1");
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = (() => {
  const m = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE58_ALPHABET.length; i++) {
    m[BASE58_ALPHABET.charCodeAt(i)] = i;
  }
  return m;
})();

export interface TelemetryKvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number; metadata?: unknown }): Promise<void>;
  delete?(key: string): Promise<void>;
  list?(options?: { prefix?: string; limit?: number }): Promise<{ keys: Array<{ name: string; metadata?: unknown }> }>;
}

export interface GatewayEnv extends FacilitatorEnv {
  RPC_ORIGIN: string;
  REPO_AGAVE: string;
  REPO_IAAS: string;
  HELIUS_RPC_URL?: string;
  /** Lanes that may only use our own servers: "solana", "evm" or both, comma separated. */
  OWNED_ONLY?: string;
  INTERNAL_API_KEY?: string;
  HOLOSOL_FLEET_TOKEN?: string;
  RELAY_API_KEY?: string;
  STRIPE_SECRET_KEY?: string;
  MPP_SECRET_KEY?: string;
  TREASURY_SOL_PREVIOUS?: string;
  /** Unix time from which TREASURY_SOL takes payments. */
  TREASURY_SOL_SINCE?: string;
  STRIPE_PROFILE_ID?: string;
  HOLOSOL_TELEMETRY_KV?: TelemetryKvLike;
  FUNNEL_DO?: DurableObjectNamespaceLike;
}

export const TREASURY_USDC_ATA = "BgfAes9oQmYS6sa2LefzNwdkAA1mwTq9iDZxVDhaxKDZ";
export const TREASURY_USDT_ATA = "8b9z6sBryaZBSiSV8zrXkKoWdvhYMcksaZemjTXdkaz3";
export const TREASURY_USDG_ATA = "2LjX6kHhQ6ohhrxLioZqN94jXCS1TeVTRPXseZj3QcRk";
/**
 * The treasury is also a wallet in everyday use, so money can reach it that nobody paid for calls.
 * Only these transfers buy credit:
 * - to the current treasury, made after it became the treasury
 * - to the previous one, made up to a day after the switch, for anyone who saved the old address
 */
const PREVIOUS_TREASURY_GRACE_SECS = 86_400;
type TreasuryEnv = Pick<GatewayEnv, "TREASURY_SOL" | "TREASURY_SOL_PREVIOUS" | "TREASURY_SOL_SINCE">;
export function acceptedSolTreasuries(env: TreasuryEnv, blockTime: number | null | undefined): string[] {
  const since = Number(env.TREASURY_SOL_SINCE) || 0;
  const previous = env.TREASURY_SOL_PREVIOUS?.trim();
  if (since <= 0) return previous ? [] : [env.TREASURY_SOL];
  if (typeof blockTime !== "number" || !Number.isFinite(blockTime)) return [];
  const out: string[] = [];
  if (blockTime >= since) out.push(env.TREASURY_SOL);
  if (previous && blockTime < since + PREVIOUS_TREASURY_GRACE_SECS) out.push(previous);
  return out;
}
/** A transfer the treasury's own wallet signed is the owner moving money, not a customer paying. */
export function signedByTreasury(
  env: TreasuryEnv,
  keys: Array<string | { pubkey?: string; signer?: boolean }> | undefined
): boolean {
  const own = [env.TREASURY_SOL, env.TREASURY_SOL_PREVIOUS?.trim()].filter(Boolean);
  return (keys ?? []).some((k, i) =>
    typeof k === "string" ? i === 0 && own.includes(k) : (i === 0 || k.signer === true) && own.includes(k.pubkey ?? ""));
}
const OWN_TRANSFER = "This transfer was sent by the treasury's own wallet, so it does not buy credit. Pay from another wallet.";

export const USDT_SOLANA_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const USDG_SOLANA_MINT = "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH";

export interface ClaimTokenSpec {
  symbol: "USDC" | "USDbC" | "USDC.e" | "USDT" | "USDG" | "NOFLOWERS";
  address: string;
  decimals: number;
  usdPerUnit?: number; // default 1.0 for stables; NOFLOWERS uses NOFLOWERS_WEI_PER_USD
}

export interface EvmClaimChainConfig {
  slug: string;
  caip2: string;
  nativeSymbol: "ETH" | "POL" | "AVAX" | "BNB" | "MON" | "SEI" | "OKB" | "HYPE" | "ELS";
  tokens: ClaimTokenSpec[];
}

export const EVM_CLAIM_CHAINS: Record<string, EvmClaimChainConfig> = {
  ethereum: {
    slug: "ethereum",
    caip2: "eip155:1",
    nativeSymbol: "ETH",
    tokens: [
      { symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
      { symbol: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
      { symbol: "USDG", address: "0xe343167631d89B6Ffc58B88d6b7fB0228795491D", decimals: 6 },
    ],
  },
  base: {
    slug: "base",
    caip2: "eip155:8453",
    nativeSymbol: "ETH",
    tokens: [
      { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
      { symbol: "USDbC", address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", decimals: 6 },
      { symbol: "USDT", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6 },
    ],
  },
  arbitrum: {
    slug: "arbitrum",
    caip2: "eip155:42161",
    nativeSymbol: "ETH",
    tokens: [
      { symbol: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6 },
      { symbol: "USDC.e", address: "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", decimals: 6 },
      { symbol: "USDT", address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6 },
    ],
  },
  optimism: {
    slug: "optimism",
    caip2: "eip155:10",
    nativeSymbol: "ETH",
    tokens: [
      { symbol: "USDC", address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6 },
      { symbol: "USDC.e", address: "0x7F5c764cBc14f9669B88837ca1490cCa17c31607", decimals: 6 },
      { symbol: "USDT", address: "0x01bFF41798a0BcF287b996046Ca68b395DbC1071", decimals: 6 },
      { symbol: "USDT", address: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", decimals: 6 },
    ],
  },
  polygon: {
    slug: "polygon",
    caip2: "eip155:137",
    nativeSymbol: "POL",
    tokens: [
      { symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6 },
      { symbol: "USDC.e", address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", decimals: 6 },
      { symbol: "USDT", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6 },
    ],
  },
  avalanche: {
    slug: "avalanche",
    caip2: "eip155:43114",
    nativeSymbol: "AVAX",
    tokens: [
      { symbol: "USDC", address: "0xB97EF9Ef8734C71904D8002F8b6bc66Dd9c48a6E", decimals: 6 },
      { symbol: "USDT", address: "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", decimals: 6 },
    ],
  },
  bnb: {
    slug: "bnb",
    caip2: "eip155:56",
    nativeSymbol: "BNB",
    tokens: [
      { symbol: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18 },
      { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 },
    ],
  },
  monad: {
    slug: "monad",
    caip2: "eip155:143",
    nativeSymbol: "MON",
    tokens: [
      { symbol: "USDC", address: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", decimals: 6 },
      { symbol: "USDT", address: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", decimals: 6 },
    ],
  },
  sei: {
    slug: "sei",
    caip2: "eip155:1329",
    nativeSymbol: "SEI",
    tokens: [
      { symbol: "USDC", address: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392", decimals: 6 },
      { symbol: "USDT", address: "0x9151434b16b9763660705744891fA906F660EcC5", decimals: 6 },
    ],
  },
  xlayer: {
    slug: "xlayer",
    caip2: "eip155:196",
    nativeSymbol: "OKB",
    tokens: [
      { symbol: "USDC", address: "0x74b7F16337b8972027F6196A17a631aC6dE26d22", decimals: 6 },
      { symbol: "USDT", address: "0x1E4a5963aBFD975d8c9021ce480b42188849D41d", decimals: 6 },
      { symbol: "USDG", address: "0x4ae46a509F6b1D9056937BA4500cb143933AD2dc", decimals: 6 },
    ],
  },
  hyperevm: {
    slug: "hyperevm",
    caip2: "eip155:999",
    nativeSymbol: "HYPE",
    tokens: [
      { symbol: "USDC", address: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", decimals: 6 },
      { symbol: "USDT", address: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", decimals: 6 },
    ],
  },
  elysium: {
    slug: "elysium",
    caip2: "eip155:99901",
    nativeSymbol: "ELS",
    tokens: [],
  },
  robinhood: {
    slug: "robinhood",
    caip2: "eip155:4663",
    nativeSymbol: "ETH",
    tokens: [
      { symbol: "USDG", address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6 },
    ],
  },
};

export const TOROSOL_MINT = "Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt";

export const NATIVE_GAS_USD_FALLBACK: Record<string, number> = {
  SOL: 58,
  ETH: 1474,
  POL: 0.06,
  AVAX: 5.8,
  BNB: 449,
  MON: 0.5,
  SEI: 0.2,
  OKB: 50,
  HYPE: 61,
  ELS: 0.05,
};

let spotPriceCache: { checkedAtMs: number; prices: Record<string, number> } | null = null;
const SPOT_PRICE_TTL_MS = 5 * 60 * 1000;

export async function getNativeSpotUsdPrice(symbol: string, nowMs = Date.now()): Promise<number> {
  const sym = symbol.toUpperCase();
  const fallback = NATIVE_GAS_USD_FALLBACK[sym] ?? 0;
  if (spotPriceCache && nowMs - spotPriceCache.checkedAtMs < SPOT_PRICE_TTL_MS) {
    return spotPriceCache.prices[sym] ?? fallback;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    const resp = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana,ethereum,polygon-ecosystem-token,avalanche-2,binancecoin,sei-network,okb,hyperliquid&vs_currencies=usd",
      { signal: ac.signal, headers: { accept: "application/json", "user-agent": "holosol-x402/2" } }
    );
    if (resp.ok) {
      const j = (await resp.json()) as Record<string, { usd?: number }>;
      const prices: Record<string, number> = { ...NATIVE_GAS_USD_FALLBACK };
      if (j.solana?.usd && j.solana.usd > 0) prices.SOL = j.solana.usd;
      if (j.ethereum?.usd && j.ethereum.usd > 0) prices.ETH = j.ethereum.usd;
      if (j["polygon-ecosystem-token"]?.usd && j["polygon-ecosystem-token"].usd > 0) prices.POL = j["polygon-ecosystem-token"].usd;
      if (j["avalanche-2"]?.usd && j["avalanche-2"].usd > 0) prices.AVAX = j["avalanche-2"].usd;
      if (j.binancecoin?.usd && j.binancecoin.usd > 0) prices.BNB = j.binancecoin.usd;
      if (j["sei-network"]?.usd && j["sei-network"].usd > 0) prices.SEI = j["sei-network"].usd;
      if (j.okb?.usd && j.okb.usd > 0) prices.OKB = j.okb.usd;
      if (j.hyperliquid?.usd && j.hyperliquid.usd > 0) prices.HYPE = j.hyperliquid.usd;
      spotPriceCache = { checkedAtMs: nowMs, prices };
      return prices[sym] ?? fallback;
    }
  } catch {
    // Use fallback spot prices cleanly without failing claims
  } finally {
    clearTimeout(timer);
  }
  return fallback;
}

export const FREE_TRIAL_LIMIT = 5;
export const FREE_TRIAL_WINDOW_MS = 10 * 60 * 1000;
export const DROPOFF_ACTIVE_WINDOW_MS = 15 * 60 * 1000; // 15m active rolling window for funnel dropoffs
export const BARE_METAL_SOLANA_READ_METHODS = new Set<string>([
  "getSlot",
  "getBlockHeight",
  "getAccountInfo",
  "getMultipleAccounts",
  "getBalance",
  "getLatestBlockhash",
  "getSignaturesForAddress",
  "getSignatureStatuses",
  "getBlocks",
  "getTransaction",
  "getTokenAccountsByOwner",
]);
export const CLAIM_LAUNCH_EPOCH_UNIX = 1797141600; // 2026-12-13 06:00 UTC cutoff: blocks historical tx scraping
export const MAX_CLAIM_AGE_SECS = 7 * 24 * 3600; // 7 days (strictly < 90d KV TTL so expired locks can never replay)
export const SOLANA_TRIAL_READ_METHODS = new Set<string>([
  "getSlot",
  "getBlockHeight",
  "getLatestBlockhash",
  "getBalance",
  "getAccountInfo",
]);
export const EVM_TRIAL_READ_METHODS = new Set<string>([
  "eth_blockNumber",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_call",
]);
export const FREE_TRIAL_READ_METHODS = new Set<string>([
  ...SOLANA_TRIAL_READ_METHODS,
  ...EVM_TRIAL_READ_METHODS,
]);
export const SESSION_KV_PREFIX = "session:";
export const CLAIMED_TX_KV_PREFIX = "claimed:";
export const TRIAL_KV_PREFIX = "trial:";
export const SESSION_KV_TTL_SECS = 365 * 24 * 3600; // 365d sliding TTL for funded /s/<token> sessions (#775)
export const CLAIMED_TX_KV_TTL_SECS = 90 * 24 * 3600;
export const TRIAL_KV_TTL_SECS = 660;
export const ZERO_SDK_EVM_SLUGS = [
  "ethereum",
  "base",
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
] as const;

export const STACC_DOMAINS = [
  "holosol.xyz",
  "torosol.fun",
  "staccgoldmine.fun",
  "noflowers.fyi",
  "surebets.fun",
  "lping.fun",
  "liquidityxyz.fun",
  "jarettrsdunn.workers.dev",
  "kash-dash.jarettrsdunn.workers.dev",
  "lp-gobbler",
];

export const STACC_WALLET_PREFIXES = [
  "331nEBz4",
  "12Nqk2jy",
  "EimgziyP",
  "0x8A1938",
  "Fy61NWq",
];

export const CHERRY_FLEET_IPS = new Set(["84.32.208.76", "84.32.151.122", "185.8.107.229"]);

export type CallerBucket = "stacc" | "external";

export interface CallerClassification {
  bucket: CallerBucket;
  appLabel: string;
  callerHash: string;
}

function shortFnvHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function matchStaccDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  let host = trimmed;
  if (trimmed.includes("://")) {
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    host = trimmed.split("/")[0].split(":")[0];
  }
  for (const d of STACC_DOMAINS) {
    if (host === d || host.endsWith(`.${d}`)) return d;
  }
  return null;
}

function matchStaccWallet(payer: string | null | undefined): boolean {
  if (!payer) return false;
  const lower = payer.toLowerCase();
  return STACC_WALLET_PREFIXES.some((p) => lower.startsWith(p.toLowerCase()));
}

const STACC_FLEET_UA_RE =
  /(?:^(holosol-|kash-|starswar-|torosol-|ftl-|surebets-|noflowers-|lpgobbler-|goldmine-|evm-relaunch-prep|portfolio-indexer|capital-watcher|wave0-live-wrappers|wave0-games|qwencoin-games|sbfv3-|doublemint-x402|x402-spawner|x402-growth|adv-proto-verify|adv-ui-e2e)|\bstacc-fleet\b|\bholosol-pulse(?:-sse)?\b|\badv-proto-verify\b|\badv-ui-e2e\b|\bsurebets-x402\b|\btorosol-worker\b)/i;

/**
 * Strictly separates STACC / adjacent internal dogfood from TRUE EXTERNAL non-stacc PMF.
 * Stores only salted/hashed caller identifiers (zero raw IPs or PII).
 */
export function classifyCaller(
  request: Request,
  env: GatewayEnv,
  payer?: string | null
): CallerClassification {
  const url = new URL(request.url);
  const ip = request.headers.get("cf-connecting-ip")?.trim() ?? "";
  const ua = request.headers.get("user-agent")?.trim() ?? "";
  const sourceHdr = request.headers.get("x-holosol-source")?.trim().toLowerCase() ?? "";
  const callerHdr = request.headers.get("x-holosol-caller")?.trim().toLowerCase() ?? "";
  const probeHdr = request.headers.get("x-holosol-probe")?.trim().toLowerCase() ?? "";
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  const cfWorker = request.headers.get("cf-worker");
  const holosolApp = request.headers.get("x-holosol-app");
  const appParam = url.searchParams.get("app") ?? holosolApp;
  const apiKey = extractApiKey(request, url);
  const callerHash = shortFnvHash(`holosol-pmf-salt:${payer || ip || ua || "anon"}`);

  if (
    apiKey &&
    ((env.HOLOSOL_FLEET_TOKEN && apiKey === env.HOLOSOL_FLEET_TOKEN) ||
      (env.INTERNAL_API_KEY && apiKey === env.INTERNAL_API_KEY))
  ) {
    return { bucket: "stacc", appLabel: appParam || cfWorker || "fleet-token", callerHash };
  }
  if (
    sourceHdr === "stacc-probe" ||
    sourceHdr.startsWith("stacc") ||
    callerHdr === "stacc-fleet" ||
    callerHdr === "stacc" ||
    callerHdr.startsWith("stacc-") ||
    probeHdr === "1" ||
    probeHdr === "true" ||
    probeHdr === "yes"
  ) {
    return { bucket: "stacc", appLabel: "holosol.xyz-probe", callerHash };
  }
  if (ua && STACC_FLEET_UA_RE.test(ua)) {
    return { bucket: "stacc", appLabel: ua.split("/")[0].toLowerCase().slice(0, 32), callerHash };
  }
  const dom =
    matchStaccDomain(cfWorker) ??
    matchStaccDomain(appParam) ??
    matchStaccDomain(origin) ??
    matchStaccDomain(referer);
  if (dom) {
    return { bucket: "stacc", appLabel: dom, callerHash };
  }
  if (matchStaccWallet(payer)) {
    return { bucket: "stacc", appLabel: "stacc-wallet", callerHash };
  }
  if (ip && CHERRY_FLEET_IPS.has(ip)) {
    return { bucket: "stacc", appLabel: "cherry-fleet", callerHash };
  }
  return { bucket: "external", appLabel: appParam || "external", callerHash };
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method: string;
  params?: unknown;
}

export interface MethodUsageEntry extends MethodUsageStats {
  lastUpdatedMs: number;
  totalCalls: number;
}

export interface CallerUsageEntry extends CallerUsageStats {
  lastUpdatedMs: number;
  totalCalls: number;
}

export interface BucketMetricsState {
  reqs: number;
  challenges402: number;
  paidCalls: number;
  settledUsd: number;
  ewmaCreditsPerHr: number;
  lastEwmaMs: number;
}

export interface TreasuryOnchainSnapshot {
  checkedAtMs: number;
  ata: string;
  usdcMicroBalance: number;
  usdcUsdBalance: number;
  confirmedTxCount: number;
  txCountLast1h: number;
  txCountLast24h: number;
  lastTxSig: string | null;
  lastBlockTime: number | null;
  healthy: boolean;
  stale?: boolean;
}

interface EdgeMetricsState {
  startedAtUnix: number;
  httpRequests: number;
  x402Challenges: number;
  x402Settlements: number;
  cacheHits: number;
  totalCreditsSpent: number;
  ewmaCreditsPerHr: number;
  lastEwmaUpdateMs: number;
  usdcMicroSettled: number;
  solLamportsSettled: number;
  noflowersWeiSettled: bigint;
  settledRevenueUsd: number;
  stacc: BucketMetricsState & { activeApps: Set<string> };
  external: BucketMetricsState & { uniqueCallerHashes: Set<string> };
  heliusHealthCache: {
    checkedAtMs: number;
    healthy: boolean;
    slot: number;
    rttMs: number;
    error?: string;
  } | null;
  treasuryOnchainCache: TreasuryOnchainSnapshot | null;
  kvHydratedAtMs: number;
  kvLastPersistAtMs: number;
}

export interface SessionLedgerEntry {
  token: string;
  payer: string;
  credits: number;
  createdAtMs: number;
  updatedAtMs?: number;
  rail?: string;
  sourceChain?: string;
  usdDeposited?: number;
  totalDepositedUsd?: number;
  isTrial?: boolean;
  expiresAtMs?: number;
  /** Payments already credited here. Saved with the credits so a retry cannot apply one twice. */
  grantRefs?: string[];
  /** Set on KV copies written by the key ledger. Absent on anything an older release wrote. */
  ledgerRev?: number;
}

interface CacheEntry {
  body: string;
  expiresAtMs: number;
  staleUntilMs?: number;
}

export interface FunnelDropoffRecord {
  stage: "challenged_402" | "attempted_payment" | "verify_failed" | "settle_failed";
  reason: string;
  count: number;
  /** null when only a count is known, as for totals reported by a server. */
  lastSeen: string | null;
  sampleMethod: string | null;
  sampleUa: string | null;
  facilitator?: string;
}

export interface FunnelAttemptRecord {
  ts: string;
  bucket: CallerBucket;
  stage: "discovered" | "challenged_402" | "attempted_payment" | "verify_failed" | "settle_failed" | "settled_200";
  reason?: string;
  method: string;
  path: string;
  status: number;
  ua: string;
  facilitator?: string;
}

export interface FunnelCallerProgress {
  discovered: boolean;
  challenged402: boolean;
  attemptedPayment: boolean;
  settledCount: number;
  lastSeenMs: number;
  lastMethod: string;
  lastUa: string;
}

export interface FunnelBucketState {
  discovered: number;
  challenged402: number;
  attemptedPayment: number;
  verifyFailed: number;
  settleFailed: number;
  settled200: number;
  callerStages: Map<string, FunnelCallerProgress>;
  dropoffs: Map<string, FunnelDropoffRecord>;
}

export interface UpstreamExternalFunnel {
  discovered?: number;
  challenged_402?: number;
  challenged402?: number;
  attempted_payment?: number;
  attemptedPayment?: number;
  verify_failed?: number;
  verifyFailed?: number;
  settle_failed?: number;
  settleFailed?: number;
  settled_200?: number;
  settled200?: number;
  repeat_callers?: number;
  repeatCallers?: number;
  no_retry_after_402?: number;
  noRetryAfter402?: number;
  top_paths?: Record<string, number>;
  topPaths?: Record<string, number>;
  top_uas?: Record<string, number>;
  topUas?: Record<string, number>;
  top_statuses?: Record<string, number>;
  topStatuses?: Record<string, number>;
}

export interface FunnelStageSummary {
  discovered: number;
  challenged_402: number;
  challenged402PerHr?: number;
  attempted_payment: number;
  verify_failed: number;
  settle_failed: number;
  settled_200: number;
  repeat_callers: number;
  no_retry_after_402: number;
  pct402ToAttempt: number;
  pctAttemptTo200: number;
  pct402To200: number;
}

export interface FunnelCountersVector {
  discovered: number;
  challenged_402: number;
  attempted_payment: number;
  verify_failed: number;
  settle_failed: number;
  settled_200: number;
  no_retry_after_402: number;
}

export interface RollingFunnelMinuteBucket extends FunnelCountersVector {
  minute: number;
}

export type ExternalTrafficKind = "x402" | "scraper";

const SCRAPER_PATH_RE =
  /^\/:(?:8899|8900)\b|^\/(?:snapshots|snapshot\.tar|incremental-snapshot|geyser\.Geyser|sui:9000|cosmos-grpc:9090|cosmos:26657|cosmos-rest:1317|btc:8332|zcash:8232|evm:8545|evm-ws:8546)/i;
const SCRAPER_UA_RE = /vortex-snapshots-probe|sol-arb-snap|nemesiis-go|whatsapp\/|^curl\/|^wget\/|^httpie\//i;
const X402_PATH_RE =
  /^\/(?:rpc\b|evm\/|mcp\b|a2a\b|api\/x402\/|s\/|x402\/|\.well-known\/|openapi\.json|llms(?:-full)?\.txt)/i;
const X402_SDK_UA_RE =
  /x402|agentcash|coinbase|payai|mcp|a2a|lumiere|fiderail|holosol-proxy|holosol-seed/i;
const AUDITOR_UA_RE =
  /audit|radar|paycheck|lumiere|x402scan|scanner|spec.?check|genesis-buyer-intent/i;
const CRAWLER_UA_RE =
  /bot|crawler|spider|observatory|observer|bazaar|liveness|mcpbeat|elevenlabs|monitor|uptime/i;
const GENERIC_RUNTIME_UA_RE =
  /^(node|undici|python-requests|python-urllib|go-http-client|axios|got|okhttp|deno|bun|fetch)(\/|$)/i;

export type ExternalX402CallerKind = "buyer" | "attempted" | "auditor" | "crawler" | "unknown";

export function classifyExternalX402CallerKind(
  ua: string,
  hasPaymentHeader = false,
  status = 0
): ExternalX402CallerKind {
  const cleanUa = String(ua || "").trim();
  if (hasPaymentHeader && status === 200) return "buyer";
  if (hasPaymentHeader) {
    return AUDITOR_UA_RE.test(cleanUa) ? "auditor" : "attempted";
  }
  if (AUDITOR_UA_RE.test(cleanUa)) return "auditor";
  if (CRAWLER_UA_RE.test(cleanUa)) return "crawler";
  if (!cleanUa || cleanUa.toLowerCase() === "unknown" || GENERIC_RUNTIME_UA_RE.test(cleanUa)) {
    return "unknown";
  }
  return "unknown";
}

export function classifyExternalTrafficKind(
  path: string,
  ua: string,
  hasPaymentOrSdkHeader = false
): ExternalTrafficKind {
  const cleanPath = String(path || "").trim();
  const cleanUa = String(ua || "").trim();
  if (hasPaymentOrSdkHeader) return "x402";
  if (SCRAPER_UA_RE.test(cleanUa)) return "scraper";
  if (SCRAPER_PATH_RE.test(cleanPath)) return "scraper";
  if (X402_SDK_UA_RE.test(cleanUa)) return "x402";
  if (X402_PATH_RE.test(cleanPath)) return "x402";
  return "scraper";
}

function selectExternalFunnelSubBucket(
  runtime: EdgeRuntime,
  path: string,
  ua: string,
  hasPaymentHeader: boolean,
  hasSdkOrSessionHeader = false,
  settled = false
): FunnelBucketState {
  if (settled) return runtime.funnel.externalX402;
  const kind = classifyExternalTrafficKind(path, ua, hasPaymentHeader || hasSdkOrSessionHeader);
  if (kind !== "x402") return runtime.funnel.externalScrapers;
  const cleanUa = String(ua || "").trim();
  if (AUDITOR_UA_RE.test(cleanUa)) return runtime.funnel.externalX402Auditors;
  if (
    !hasPaymentHeader &&
    (CRAWLER_UA_RE.test(cleanUa) ||
      !cleanUa ||
      cleanUa.toLowerCase() === "unknown" ||
      GENERIC_RUNTIME_UA_RE.test(cleanUa))
  ) {
    return runtime.funnel.externalX402Unknown;
  }
  return runtime.funnel.externalX402;
}

export interface ExternalX402RequestRecord {
  ts: string;
  path: string;
  method: string;
  ua: string;
  callerKind: ExternalX402CallerKind;
  status: number;
  hasPaymentHeader: boolean;
  firstAcceptScheme: string | null;
  firstAcceptNetwork: string | null;
  firstAcceptAmount: string | null;
}

export interface TrialFunnelMetrics {
  trialKeysIssued: number;
  trialCallsServed: number;
  trialConvertedToPaid: number;
}

export interface FunnelSnapshot {
  external: FunnelStageSummary;
  externalX402: FunnelStageSummary;
  externalX402Auditors: FunnelStageSummary;
  externalX402Unknown: FunnelStageSummary;
  externalScrapers: FunnelStageSummary;
  x402SharePct: number;
  scraperSharePct: number;
  stacc: FunnelStageSummary;
  trial: CumulativeRailFunnelCounters["trial"];
  mpp: CumulativeRailFunnelCounters["mpp"];
  stripeCheckout: CumulativeRailFunnelCounters["stripeCheckout"];
  mcp: CumulativeRailFunnelCounters["mcp"];
  a2a: CumulativeRailFunnelCounters["a2a"];
  staccInternal: CumulativeRailFunnelCounters["staccInternal"];
  dropoffs: FunnelDropoffRecord[];
  recentAttempts: FunnelAttemptRecord[];
  recentExternalX402: ExternalX402RequestRecord[];
  topPaths: Record<string, number>;
  topUas: Record<string, number>;
  topStatuses: Record<string, number>;
  clientAbortedStatus0?: number;
}

export interface BareMetalReadNodeState {
  name: string;
  planeLabel: string;
  url: string;
  weight: number;
  cooldownUntilMs: number;
  failCount: number;
}

export interface EdgeRuntime {
  metrics: EdgeMetricsState;
  trialMetrics: TrialFunnelMetrics;
  railFunnel: CumulativeRailFunnelCounters;
  sessions: Map<string, SessionLedgerEntry>;
  trialUsage: Map<string, { windowId: number; count: number }>;
  mcpSessionUsage: Map<string, { count: number; updatedAtMs: number }>;
  mcpFreeIps: Set<string>;
  inflightClaims: Set<string>;
  voucherSeqByChannel: Map<string, { seq: bigint; cumulative: bigint }>;
  settledTxs: Set<string>;
  rpcCache: Map<string, CacheEntry>;
  inflightGpaScans: Map<string, Promise<string | null>>;
  methodUsage: Map<string, MethodUsageEntry>;
  callerUsage: Map<string, CallerUsageEntry>;
  facilitators: FacilitatorPool;
  bareMetalReadPool: BareMetalReadNodeState[];
  bareMetalReadCursor: number;
  evmShardCooldownUntilMs: Map<string, number>;
  waresSnapshot: Record<string, unknown> | null;
  waresTopEvHeader: string;
  liveFeedback: {
    slot: number;
    toroSolNavSol: number | null;
    originsCount: number;
    originsLive: number;
    live402PerHr: number;
    updatedAt: string;
  };
  funnel: {
    external: FunnelBucketState;
    externalX402: FunnelBucketState;
    externalX402Auditors: FunnelBucketState;
    externalX402Unknown: FunnelBucketState;
    externalScrapers: FunnelBucketState;
    stacc: FunnelBucketState;
    recentAttempts: FunnelAttemptRecord[];
    recentExternalX402: ExternalX402RequestRecord[];
    rollingExtBuckets: RollingFunnelMinuteBucket[];
    lastUpstreamRaw: FunnelCountersVector | null;
  };
}

function createFunnelBucketState(): FunnelBucketState {
  return {
    discovered: 0,
    challenged402: 0,
    attemptedPayment: 0,
    verifyFailed: 0,
    settleFailed: 0,
    settled200: 0,
    callerStages: new Map(),
    dropoffs: new Map(),
  };
}

export function createEdgeRuntime(nowMs = Date.now(), env?: Partial<GatewayEnv>): EdgeRuntime {
  return {
    metrics: {
      startedAtUnix: Math.floor(nowMs / 1000),
      httpRequests: 0,
      x402Challenges: 0,
      x402Settlements: 0,
      cacheHits: 0,
      totalCreditsSpent: 0,
      ewmaCreditsPerHr: 0,
      lastEwmaUpdateMs: nowMs,
      usdcMicroSettled: 0,
      solLamportsSettled: 0,
      noflowersWeiSettled: 0n,
      settledRevenueUsd: 0,
      stacc: {
        reqs: 0,
        challenges402: 0,
        paidCalls: 0,
        settledUsd: 0,
        ewmaCreditsPerHr: 0,
        lastEwmaMs: nowMs,
        activeApps: new Set<string>(),
      },
      external: {
        reqs: 0,
        challenges402: 0,
        paidCalls: 0,
        settledUsd: 0,
        ewmaCreditsPerHr: 0,
        lastEwmaMs: nowMs,
        uniqueCallerHashes: new Set<string>(),
      },
      heliusHealthCache: null,
      treasuryOnchainCache: null,
      kvHydratedAtMs: 0,
      kvLastPersistAtMs: 0,
    },
    trialMetrics: {
      trialKeysIssued: 0,
      trialCallsServed: 0,
      trialConvertedToPaid: 0,
    },
    railFunnel: createEmptyRailFunnelCounters(),
    sessions: new Map(),
    trialUsage: new Map(),
    mcpSessionUsage: new Map(),
    mcpFreeIps: new Set(),
    inflightClaims: new Set(),
    voucherSeqByChannel: new Map(),
    settledTxs: new Set(),
    rpcCache: new Map(),
    inflightGpaScans: new Map(),
    methodUsage: new Map(),
    callerUsage: new Map(),
    facilitators: createFacilitatorPool(env),
    bareMetalReadPool: [
      { name: "holosol-chi-1", planeLabel: "cherry-chi1", url: "https://chi1.holosol.xyz/", weight: 2, cooldownUntilMs: 0, failCount: 0 },
      { name: "holosol-lt-1", planeLabel: "cherry-lt1", url: "https://lt1.holosol.xyz/", weight: 1, cooldownUntilMs: 0, failCount: 0 },
    ],
    bareMetalReadCursor: 0,
    evmShardCooldownUntilMs: new Map(),
    waresSnapshot: null,
    waresTopEvHeader: "holosol:rpc=$0.10/1k;holosol:snapshots=live;ftl:dex-venues=37",
    liveFeedback: {
      slot: 0,
      toroSolNavSol: null,
      originsCount: 19,
      originsLive: 1,
      live402PerHr: 0,
      updatedAt: new Date(nowMs).toISOString(),
    },
    funnel: {
      external: createFunnelBucketState(),
      externalX402: createFunnelBucketState(),
      externalX402Auditors: createFunnelBucketState(),
      externalX402Unknown: createFunnelBucketState(),
      externalScrapers: createFunnelBucketState(),
      stacc: createFunnelBucketState(),
      recentAttempts: [],
      recentExternalX402: [],
      rollingExtBuckets: [],
      lastUpstreamRaw: null,
    },
  };
}

function sanitizeUa(raw: string | null | undefined): string {
  const clean = redactSecrets(String(raw ?? "").trim()).replace(/\s+/g, " ");
  if (!clean) return "unknown";
  return clean.slice(0, 48);
}

function sanitizeReasonToken(raw: string): string {
  return redactSecrets(raw)
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9_.:/-]/g, "")
    .slice(0, 64);
}

function getOrCreateCallerStage(
  bucketState: FunnelBucketState,
  callerHash: string,
  method: string,
  ua: string,
  nowMs: number
): FunnelCallerProgress {
  let c = bucketState.callerStages.get(callerHash);
  if (!c) {
    if (bucketState.callerStages.size >= 500) {
      const oldest = bucketState.callerStages.keys().next().value;
      if (oldest) bucketState.callerStages.delete(oldest);
    }
    c = {
      discovered: false,
      challenged402: false,
      attemptedPayment: false,
      settledCount: 0,
      lastSeenMs: nowMs,
      lastMethod: method,
      lastUa: ua,
    };
    bucketState.callerStages.set(callerHash, c);
  }
  c.lastSeenMs = nowMs;
  c.lastMethod = method;
  c.lastUa = ua;
  return c;
}

function normalizeFunnelAttempt(rec: FunnelAttemptRecord): FunnelAttemptRecord {
  const cleanUa = redactSecrets(rec.ua ?? "");
  const bucket: CallerBucket =
    cleanUa && STACC_FLEET_UA_RE.test(cleanUa) ? "stacc" : rec.bucket;
  return {
    ...rec,
    bucket,
    path: redactSecrets(rec.path ?? ""),
    ua: cleanUa,
    ...(rec.reason ? { reason: redactSecrets(rec.reason) } : {}),
  };
}

function pushFunnelAttempt(
  runtime: EdgeRuntime,
  rec: FunnelAttemptRecord
): void {
  const safeRec = normalizeFunnelAttempt(rec);
  runtime.funnel.recentAttempts.unshift(safeRec);
  if (runtime.funnel.recentAttempts.length > 25) {
    runtime.funnel.recentAttempts.length = 25;
  }
}

export function recordFunnelDropoff(
  runtime: EdgeRuntime,
  bucket: CallerBucket,
  stage: FunnelDropoffRecord["stage"],
  reason: string,
  opts: {
    method: string;
    path: string;
    status: number;
    ua: string;
    facilitator?: string;
    nowMs?: number;
  }
): void {
  const nowMs = opts.nowMs ?? Date.now();
  const state = runtime.funnel[bucket];
  const safeReason = redactSecrets(reason).slice(0, 96);
  const safePath = redactSecrets(opts.path);
  const safeUa = redactSecrets(opts.ua);
  const key = `${stage}:${safeReason}`;
  const existing = state.dropoffs.get(key);
  const tsIso = new Date(nowMs).toISOString();
  if (existing) {
    existing.count += 1;
    existing.lastSeen = tsIso;
    existing.sampleMethod = opts.method;
    existing.sampleUa = safeUa;
    if (opts.facilitator) existing.facilitator = opts.facilitator;
  } else {
    if (state.dropoffs.size >= 64) {
      const firstKey = state.dropoffs.keys().next().value;
      if (firstKey) state.dropoffs.delete(firstKey);
    }
    state.dropoffs.set(key, {
      stage,
      reason: safeReason,
      count: 1,
      lastSeen: tsIso,
      sampleMethod: opts.method,
      sampleUa: safeUa,
      ...(opts.facilitator ? { facilitator: opts.facilitator } : {}),
    });
  }
  pushFunnelAttempt(runtime, {
    ts: tsIso.slice(11, 19),
    bucket,
    stage,
    reason: safeReason,
    method: opts.method,
    path: safePath,
    status: opts.status,
    ua: safeUa,
    ...(opts.facilitator ? { facilitator: opts.facilitator } : {}),
  });
}

export function recordFunnelDiscovery(
  runtime: EdgeRuntime,
  request: Request,
  env: GatewayEnv,
  path: string,
  method = "GET",
  nowMs = Date.now()
): void {
  const cls = classifyCaller(request, env, null);
  const state = runtime.funnel[cls.bucket];
  const ua = sanitizeUa(request.headers.get("user-agent"));
  state.discovered += 1;
  const c = getOrCreateCallerStage(state, cls.callerHash, method, ua, nowMs);
  c.discovered = true;
  if (cls.bucket === "external") {
    const hasPayHdr = Boolean(
      request.headers.get("payment-signature") || request.headers.get("x-payment")
    );
    const hasSdkOrSession = Boolean(
      request.headers.get("sign-in-with-x") || request.headers.get("x-holosol-session")
    );
    const sub = selectExternalFunnelSubBucket(runtime, path, ua, hasPayHdr, hasSdkOrSession, false);
    sub.discovered += 1;
    const sc = getOrCreateCallerStage(sub, cls.callerHash, method, ua, nowMs);
    sc.discovered = true;
  }
}

const responseRpcMethodMap = new WeakMap<Response, string>();

const EXT_X402_KV_PREFIX = "extx402:";
const EXT_X402_KV_TTL_SECS = 24 * 3600;
const EXT_X402_MAX_TS = 9_999_999_999_999;

function normalizeExtX402Record(raw: unknown): ExternalX402RequestRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ts !== "string" || typeof r.path !== "string" || typeof r.method !== "string") return null;
  const ua = typeof r.ua === "string" ? r.ua : "unknown";
  const status = Number.isFinite(Number(r.status)) ? Number(r.status) : 0;
  const hasPaymentHeader = Boolean(r.hasPaymentHeader);
  const callerKind = classifyExternalX402CallerKind(ua, hasPaymentHeader, status);
  return {
    ts: r.ts,
    path: r.path,
    method: r.method,
    ua,
    callerKind,
    status,
    hasPaymentHeader,
    firstAcceptScheme: typeof r.firstAcceptScheme === "string" ? r.firstAcceptScheme : null,
    firstAcceptNetwork: typeof r.firstAcceptNetwork === "string" ? r.firstAcceptNetwork : null,
    firstAcceptAmount: typeof r.firstAcceptAmount === "string" ? r.firstAcceptAmount : null,
  };
}

function mergeExtX402Records(
  a: ExternalX402RequestRecord[],
  b: ExternalX402RequestRecord[]
): ExternalX402RequestRecord[] {
  const seen = new Set<string>();
  const out: ExternalX402RequestRecord[] = [];
  for (const item of [...a, ...b]) {
    const norm = normalizeExtX402Record(item);
    if (!norm) continue;
    const dedupeKey = `${norm.ts}|${norm.path}|${norm.method}|${norm.ua}|${norm.status}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(norm);
  }
  out.sort((x, y) => (y.ts > x.ts ? 1 : y.ts < x.ts ? -1 : 0));
  return out.slice(0, 25);
}

export async function persistExternalX402EventToKv(
  env: GatewayEnv,
  rec: ExternalX402RequestRecord,
  nowMs = Date.now()
): Promise<void> {
  if (!env.HOLOSOL_TELEMETRY_KV) return;
  try {
    const inv = String(Math.max(0, EXT_X402_MAX_TS - Math.trunc(nowMs))).padStart(13, "0");
    const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 6);
    const key = `${EXT_X402_KV_PREFIX}${inv}:${rand}`;
    await env.HOLOSOL_TELEMETRY_KV.put(key, JSON.stringify(rec), {
      expirationTtl: EXT_X402_KV_TTL_SECS,
      metadata: rec,
    });
  } catch {
    // Best-effort collision-free per-event KV write
  }
}

export async function hydrateRecentExternalX402FromKv(
  env: GatewayEnv,
  runtime: EdgeRuntime
): Promise<void> {
  const kv = env.HOLOSOL_TELEMETRY_KV;
  if (!kv || typeof kv.list !== "function") return;
  try {
    const listed = await kv.list({ prefix: EXT_X402_KV_PREFIX, limit: 25 });
    const keys = Array.isArray(listed?.keys) ? listed.keys : [];
    if (keys.length === 0) return;
    const fetched: ExternalX402RequestRecord[] = [];
    const needGet: string[] = [];
    for (const k of keys) {
      const fromMeta = normalizeExtX402Record(k.metadata);
      if (fromMeta) {
        fetched.push(fromMeta);
      } else {
        needGet.push(k.name);
      }
    }
    if (needGet.length > 0) {
      const vals = await Promise.all(needGet.map((name) => kv.get(name).catch(() => null)));
      for (const raw of vals) {
        if (!raw) continue;
        try {
          const parsed = normalizeExtX402Record(JSON.parse(raw));
          if (parsed) fetched.push(parsed);
        } catch {
          // ignore malformed entry
        }
      }
    }
    if (fetched.length > 0) {
      runtime.funnel.recentExternalX402 = mergeExtX402Records(runtime.funnel.recentExternalX402, fetched);
    }
  } catch {
    // Best-effort KV list merge
  }
}

export function recordExternalX402Request(
  runtime: EdgeRuntime,
  request: Request,
  env: GatewayEnv,
  response: Response,
  nowMs = Date.now()
): ExternalX402RequestRecord | null {
  const cls = classifyCaller(request, env, null);
  if (cls.bucket !== "external") return null;
  let safePath = "/";
  try {
    safePath = redactSecrets(new URL(request.url).pathname).slice(0, 96) || "/";
  } catch {
    safePath = "/";
  }
  const ua = sanitizeUa(request.headers.get("user-agent"));
  const hasPaymentHeader = Boolean(
    request.headers.get(HEADER_PAYMENT_SIGNATURE) || request.headers.get("x-payment")
  );
  const hasSdkOrSession =
    hasPaymentHeader ||
    Boolean(request.headers.get("sign-in-with-x") || request.headers.get("x-holosol-session"));
  if (classifyExternalTrafficKind(safePath, ua, hasSdkOrSession) !== "x402") return null;

  let firstAcceptScheme: string | null = null;
  let firstAcceptNetwork: string | null = null;
  let firstAcceptAmount: string | null = null;
  const prHdr = response.headers.get(HEADER_PAYMENT_REQUIRED);
  if (prHdr) {
    const decoded = decodeHeaderJson<{
      accepts?: Array<{ scheme?: unknown; network?: unknown; amount?: unknown }>;
    }>(prHdr);
    const first = decoded && Array.isArray(decoded.accepts) ? decoded.accepts[0] : null;
    if (first && typeof first === "object") {
      firstAcceptScheme = typeof first.scheme === "string" ? first.scheme : null;
      firstAcceptNetwork = typeof first.network === "string" ? first.network : null;
      firstAcceptAmount =
        typeof first.amount === "string" || typeof first.amount === "number" ? String(first.amount) : null;
    }
  }

  const rpcTag = responseRpcMethodMap.get(response);
  const callerKind = classifyExternalX402CallerKind(ua, hasPaymentHeader, response.status);
  const rec: ExternalX402RequestRecord = {
    ts: new Date(nowMs).toISOString(),
    path: safePath,
    method: rpcTag ? `${request.method} ${rpcTag}`.slice(0, 64) : request.method,
    ua,
    callerKind,
    status: response.status,
    hasPaymentHeader,
    firstAcceptScheme,
    firstAcceptNetwork,
    firstAcceptAmount,
  };
  runtime.funnel.recentExternalX402 = mergeExtX402Records([rec], runtime.funnel.recentExternalX402);
  return rec;
}

export function isDropoffFresh(
  d: FunnelDropoffRecord | null | undefined,
  nowMs = Date.now(),
  maxAgeMs = DROPOFF_ACTIVE_WINDOW_MS
): boolean {
  if (!d || typeof d.lastSeen !== "string") return false;
  const ts = Date.parse(d.lastSeen);
  return Number.isFinite(ts) && nowMs - ts <= maxAgeMs;
}

export function buildFunnelSnapshot(
  runtime: EdgeRuntime,
  upstreamExt?: UpstreamExternalFunnel | null,
  nowMs = Date.now()
): FunnelSnapshot {
  const summarize = (
    state: FunnelBucketState,
    up?: UpstreamExternalFunnel | null
  ): { summary: FunnelStageSummary; localNoRetry: number; sampleNoRetry?: { method: string; ua: string; ts: string } } => {
    let localNoRetry = 0;
    let localRepeat = 0;
    let sampleNoRetry: { method: string; ua: string; ts: string } | undefined;
    for (const c of state.callerStages.values()) {
      if (c.challenged402 && !c.attemptedPayment) {
        localNoRetry += 1;
        sampleNoRetry = {
          method: c.lastMethod,
          ua: c.lastUa,
          ts: new Date(c.lastSeenMs).toISOString(),
        };
      }
      if (c.settledCount >= 2) {
        localRepeat += 1;
      }
    }
    const upDisc = Number(up?.discovered ?? 0) || 0;
    const up402 = Number(up?.challenged_402 ?? up?.challenged402 ?? 0) || 0;
    const upAtt = Number(up?.attempted_payment ?? up?.attemptedPayment ?? 0) || 0;
    const upVf = Number(up?.verify_failed ?? up?.verifyFailed ?? 0) || 0;
    const upSf = Number(up?.settle_failed ?? up?.settleFailed ?? 0) || 0;
    const up200 = Number(up?.settled_200 ?? up?.settled200 ?? 0) || 0;
    const upRep = Number(up?.repeat_callers ?? up?.repeatCallers ?? 0) || 0;
    const upNoRetry = Number(up?.no_retry_after_402 ?? up?.noRetryAfter402 ?? 0) || 0;

    const discovered = state.discovered + upDisc;
    const challenged_402 = state.challenged402 + up402;
    let verify_failed = state.verifyFailed + upVf;
    let settle_failed = state.settleFailed + upSf;
    const settled_200 = state.settled200 + up200;
    let attempted_payment = state.attemptedPayment + upAtt;
    if (up !== undefined) {
      let dropVf = 0;
      let dropSf = 0;
      for (const d of state.dropoffs.values()) {
        if (!isDropoffFresh(d, nowMs)) continue;
        if (d.stage === "verify_failed") dropVf += d.count;
        if (d.stage === "settle_failed") dropSf += d.count;
      }
      verify_failed = Math.max(verify_failed, dropVf);
      settle_failed = Math.max(settle_failed, dropSf);
    }
    attempted_payment = Math.max(attempted_payment, verify_failed + settle_failed + settled_200);
    const repeat_callers = localRepeat + upRep;
    const no_retry_after_402 = localNoRetry + upNoRetry;

    const pct402ToAttempt =
      challenged_402 > 0 ? Number(Math.min(100, (attempted_payment / challenged_402) * 100).toFixed(1)) : 0;
    const pctAttemptTo200 =
      attempted_payment > 0 ? Number(Math.min(100, (settled_200 / attempted_payment) * 100).toFixed(1)) : 0;
    const pct402To200 =
      challenged_402 > 0 ? Number(Math.min(100, (settled_200 / challenged_402) * 100).toFixed(1)) : 0;

    return {
      summary: {
        discovered,
        challenged_402,
        attempted_payment,
        verify_failed,
        settle_failed,
        settled_200,
        repeat_callers,
        no_retry_after_402,
        pct402ToAttempt,
        pctAttemptTo200,
        pct402To200,
      },
      localNoRetry,
      sampleNoRetry,
    };
  };

  const extRes = summarize(runtime.funnel.external, upstreamExt);
  const staccRes = summarize(runtime.funnel.stacc, null);

  // Split upstream external traffic transparently into x402 vs validator/gossip scrapers
  const topPathsClean = (() => {
    const out: Record<string, number> = {};
    const raw = upstreamExt?.top_paths ?? upstreamExt?.topPaths;
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw)) {
      const cleanK = redactSecrets(String(k)).slice(0, 64);
      const num = Number(v);
      if (cleanK && Number.isFinite(num) && num > 0) out[cleanK] = num;
    }
    return out;
  })();
  const topUasClean = (() => {
    const out: Record<string, number> = {};
    const raw = upstreamExt?.top_uas ?? upstreamExt?.topUas;
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw)) {
      const cleanK = redactSecrets(String(k)).slice(0, 64);
      const num = Number(v);
      if (cleanK && Number.isFinite(num) && num > 0) out[cleanK] = num;
    }
    return out;
  })();

  let pathScraperHits = 0;
  let pathX402Hits = 0;
  for (const [pKey, cnt] of Object.entries(topPathsClean)) {
    const normP = pKey.split(" ")[0] || pKey;
    if (classifyExternalTrafficKind(normP, "", false) === "scraper") pathScraperHits += cnt;
    else pathX402Hits += cnt;
  }
  let uaScraperHits = 0;
  let uaAuditorHits = 0;
  let uaUnknownHits = 0;
  let uaTotalHits = 0;
  for (const [uKey, cnt] of Object.entries(topUasClean)) {
    uaTotalHits += cnt;
    const cleanU = uKey.trim();
    if (SCRAPER_UA_RE.test(cleanU)) uaScraperHits += cnt;
    else if (AUDITOR_UA_RE.test(cleanU)) uaAuditorHits += cnt;
    else if (
      CRAWLER_UA_RE.test(cleanU) ||
      !cleanU ||
      cleanU.toLowerCase() === "unknown" ||
      GENERIC_RUNTIME_UA_RE.test(cleanU)
    ) {
      uaUnknownHits += cnt;
    }
  }
  const pathTotalHits = pathScraperHits + pathX402Hits;
  const upScraperRatio =
    pathTotalHits > 0
      ? Math.max(pathScraperHits / pathTotalHits, uaTotalHits > 0 ? uaScraperHits / uaTotalHits : 0)
      : uaTotalHits > 0
        ? uaScraperHits / uaTotalHits
        : 0;
  const upScraperFrac = Math.min(1, Math.max(0, upScraperRatio));
  const upNonScraperFrac = 1 - upScraperFrac;
  const upAuditorFrac =
    uaTotalHits > 0 ? Math.min(upNonScraperFrac, uaAuditorHits / uaTotalHits) : 0;
  const upUnknownFrac =
    uaTotalHits > 0 ? Math.min(Math.max(0, upNonScraperFrac - upAuditorFrac), uaUnknownHits / uaTotalHits) : 0;
  const upX402Frac = Math.max(0, upNonScraperFrac - upAuditorFrac - upUnknownFrac);

  const scaleUpstream = (frac: number): UpstreamExternalFunnel | null => {
    if (!upstreamExt) return null;
    const s = (v: unknown) => Math.round((Number(v ?? 0) || 0) * frac);
    return {
      discovered: s(upstreamExt.discovered),
      challenged_402: s(upstreamExt.challenged_402 ?? upstreamExt.challenged402),
      attempted_payment: s(upstreamExt.attempted_payment ?? upstreamExt.attemptedPayment),
      verify_failed: s(upstreamExt.verify_failed ?? upstreamExt.verifyFailed),
      settle_failed: s(upstreamExt.settle_failed ?? upstreamExt.settleFailed),
      settled_200: s(upstreamExt.settled_200 ?? upstreamExt.settled200),
      repeat_callers: s(upstreamExt.repeat_callers ?? upstreamExt.repeatCallers),
      no_retry_after_402: s(upstreamExt.no_retry_after_402 ?? upstreamExt.noRetryAfter402),
    };
  };
  const extX402Res = summarize(runtime.funnel.externalX402, scaleUpstream(upX402Frac));
  const extAuditorsRes = summarize(runtime.funnel.externalX402Auditors, scaleUpstream(upAuditorFrac));
  const extUnknownRes = summarize(runtime.funnel.externalX402Unknown, scaleUpstream(upUnknownFrac));
  const extScraperRes = summarize(runtime.funnel.externalScrapers, scaleUpstream(upScraperFrac));
  const combined402 = extX402Res.summary.challenged_402 + extScraperRes.summary.challenged_402;
  const combinedDisc = extX402Res.summary.discovered + extScraperRes.summary.discovered;
  const x402SharePct =
    combined402 > 0
      ? Number(((extX402Res.summary.challenged_402 / combined402) * 100).toFixed(1))
      : combinedDisc > 0
        ? Number(((extX402Res.summary.discovered / combinedDisc) * 100).toFixed(1))
        : Number((upX402Frac * 100).toFixed(1));
  const scraperSharePct = Number(Math.max(0, 100 - x402SharePct).toFixed(1));

  const dropMap = new Map<string, FunnelDropoffRecord>();
  for (const [k, v] of runtime.funnel.external.dropoffs.entries()) {
    if (!isDropoffFresh(v, nowMs)) {
      runtime.funnel.external.dropoffs.delete(k);
      continue;
    }
    dropMap.set(k, { ...v });
  }
  if (extRes.summary.no_retry_after_402 > 0) {
    dropMap.set("challenged_402:no_retry_after_402", {
      stage: "challenged_402",
      reason: "no_retry_after_402",
      count: extRes.summary.no_retry_after_402,
      lastSeen: extRes.sampleNoRetry?.ts ?? null,
      sampleMethod: extRes.sampleNoRetry?.method ?? null,
      sampleUa: extRes.sampleNoRetry?.ua ?? null,
    });
  }
  const upVerifyFailed = Number(upstreamExt?.verify_failed ?? upstreamExt?.verifyFailed ?? 0) || 0;
  if (upVerifyFailed > 0) {
    const k = "verify_failed:lt1_verify_failed";
    const cur = dropMap.get(k);
    dropMap.set(k, {
      stage: "verify_failed",
      reason: "lt1_verify_failed",
      count: (cur?.count ?? 0) + upVerifyFailed,
      lastSeen: null,
      sampleMethod: null,
      sampleUa: null,
    });
  }

  const dropoffs = Array.from(dropMap.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 16);

  const redactCountMap = (raw?: Record<string, number>): Record<string, number> => {
    const out: Record<string, number> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw)) {
      const cleanK = redactSecrets(String(k)).slice(0, 64);
      const num = Number(v);
      if (cleanK && Number.isFinite(num) && num > 0) out[cleanK] = num;
    }
    return out;
  };

  const rawTopStatuses = redactCountMap(upstreamExt?.top_statuses ?? upstreamExt?.topStatuses);
  const clientAbortedStatus0 = rawTopStatuses["0"] ?? 0;
  const httpTopStatuses: Record<string, number> = {};
  for (const [code, cnt] of Object.entries(rawTopStatuses)) {
    if (code === "0") continue;
    httpTopStatuses[code] = cnt;
  }

  return {
    external: extRes.summary,
    externalX402: extX402Res.summary,
    externalX402Auditors: extAuditorsRes.summary,
    externalX402Unknown: extUnknownRes.summary,
    externalScrapers: extScraperRes.summary,
    x402SharePct,
    scraperSharePct,
    stacc: staccRes.summary,
    trial: {
      ...runtime.railFunnel.trial,
      trialKeysIssued: Math.max(runtime.trialMetrics.trialKeysIssued, runtime.railFunnel.trial.trialKeysIssued),
      trialCallsServed: Math.max(runtime.trialMetrics.trialCallsServed, runtime.railFunnel.trial.trialCallsServed),
      trialConvertedToPaid: Math.max(runtime.trialMetrics.trialConvertedToPaid, runtime.railFunnel.trial.trialConvertedToPaid),
    },
    mpp: { ...runtime.railFunnel.mpp },
    stripeCheckout: { ...runtime.railFunnel.stripeCheckout },
    mcp: { ...runtime.railFunnel.mcp },
    a2a: { ...runtime.railFunnel.a2a },
    staccInternal: { ...runtime.railFunnel.staccInternal },
    dropoffs,
    recentAttempts: runtime.funnel.recentAttempts.slice(0, 20).map(normalizeFunnelAttempt),
    recentExternalX402: runtime.funnel.recentExternalX402.slice(0, 25),
    topPaths: topPathsClean,
    topUas: topUasClean,
    topStatuses: httpTopStatuses,
    ...(clientAbortedStatus0 > 0 ? { clientAbortedStatus0 } : {}),
  };
}

const TELEMETRY_KV_KEY = "telemetry:v1";
const TELEMETRY_KV_HYDRATE_TTL_MS = 30_000;
const TREASURY_ONCHAIN_TTL_MS = 60_000;

export function ingestUpstreamFunnelDelta(
  runtime: EdgeRuntime,
  raw: UpstreamExternalFunnel,
  nowMs = Date.now()
): FunnelCountersVector {
  const cur: FunnelCountersVector = {
    discovered: Math.max(0, Number(raw.discovered ?? 0) || 0),
    challenged_402: Math.max(0, Number(raw.challenged_402 ?? raw.challenged402 ?? 0) || 0),
    attempted_payment: Math.max(0, Number(raw.attempted_payment ?? raw.attemptedPayment ?? 0) || 0),
    verify_failed: Math.max(0, Number(raw.verify_failed ?? raw.verifyFailed ?? 0) || 0),
    settle_failed: Math.max(0, Number(raw.settle_failed ?? raw.settleFailed ?? 0) || 0),
    settled_200: Math.max(0, Number(raw.settled_200 ?? raw.settled200 ?? 0) || 0),
    no_retry_after_402: Math.max(0, Number(raw.no_retry_after_402 ?? raw.noRetryAfter402 ?? 0) || 0),
  };

  const nowMin = Math.floor(nowMs / 60_000);
  const cutoff60 = nowMin - 59;
  runtime.funnel.rollingExtBuckets = runtime.funnel.rollingExtBuckets.filter((b) => b.minute >= cutoff60);

  const prev = runtime.funnel.lastUpstreamRaw;
  const sumExisting15 = sumRollingFunnelWindow(runtime, 15, nowMs);
  const keys: Array<keyof FunnelCountersVector> = [
    "discovered",
    "challenged_402",
    "attempted_payment",
    "verify_failed",
    "settle_failed",
    "settled_200",
    "no_retry_after_402",
  ];

  const delta: FunnelCountersVector = {
    discovered: 0,
    challenged_402: 0,
    attempted_payment: 0,
    verify_failed: 0,
    settle_failed: 0,
    settled_200: 0,
    no_retry_after_402: 0,
  };
  let anyDelta = false;
  for (const k of keys) {
    if (prev) {
      // #563: On upstream restart/drop (cur[k] < prev[k]), reset baseline cleanly with delta=0
      // so a holo-gw restart or node drop NEVER injects cumulative totals into the 15m rolling window!
      delta[k] = cur[k] < prev[k] ? 0 : Math.max(0, cur[k] - prev[k]);
    } else {
      // #563: On cold isolate first observation, establish baseline ONLY (delta=0)
      // so Worker deploys NEVER dump lifetime cumulative counters into the 15m rolling window!
      delta[k] = 0;
    }
    if (delta[k] > 0) anyDelta = true;
  }

  runtime.funnel.lastUpstreamRaw = cur;
  if (anyDelta) {
    let bucket = runtime.funnel.rollingExtBuckets.find((b) => b.minute === nowMin);
    if (!bucket) {
      bucket = {
        minute: nowMin,
        discovered: 0,
        challenged_402: 0,
        attempted_payment: 0,
        verify_failed: 0,
        settle_failed: 0,
        settled_200: 0,
        no_retry_after_402: 0,
      };
      runtime.funnel.rollingExtBuckets.push(bucket);
    }
    for (const k of keys) {
      bucket[k] += delta[k];
    }
  }

  return sumRollingFunnelWindow(runtime, 15, nowMs);
}

export function sumRollingFunnelWindow(
  runtime: EdgeRuntime,
  windowMinutes = 15,
  nowMs = Date.now()
): FunnelCountersVector {
  const cutoff = Math.floor(nowMs / 60_000) - Math.max(1, windowMinutes) + 1;
  const out: FunnelCountersVector = {
    discovered: 0,
    challenged_402: 0,
    attempted_payment: 0,
    verify_failed: 0,
    settle_failed: 0,
    settled_200: 0,
    no_retry_after_402: 0,
  };
  for (const b of runtime.funnel.rollingExtBuckets) {
    if (b.minute < cutoff) continue;
    out.discovered += b.discovered;
    out.challenged_402 += b.challenged_402;
    out.attempted_payment += b.attempted_payment;
    out.verify_failed += b.verify_failed;
    out.settle_failed += b.settle_failed;
    out.settled_200 += b.settled_200;
    out.no_retry_after_402 += b.no_retry_after_402;
  }
  return out;
}

interface PersistedTelemetryBlob {
  updatedAtMs: number;
  staccPaidCalls: number;
  staccSettledUsd: number;
  extPaidCalls: number;
  extSettledUsd: number;
  trialKeysIssued?: number;
  trialCallsServed?: number;
  trialConvertedToPaid?: number;
  extDropoffs: FunnelDropoffRecord[];
  recentAttempts: FunnelAttemptRecord[];
  recentExternalX402?: ExternalX402RequestRecord[];
  rollingExtBuckets?: RollingFunnelMinuteBucket[];
  lastUpstreamRaw?: FunnelCountersVector | null;
}

/**
 * Hydrates persisted settlement counters and funnel drop-offs from HOLOSOL_TELEMETRY_KV
 * (bounded 30s TTL per isolate; caches resolved values only, never a shared Promise).
 */
export async function hydrateTelemetryFromKv(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  nowMs = Date.now()
): Promise<void> {
  if (!env.HOLOSOL_TELEMETRY_KV) return;
  if (nowMs - runtime.metrics.kvHydratedAtMs < TELEMETRY_KV_HYDRATE_TTL_MS) return;
  runtime.metrics.kvHydratedAtMs = nowMs;
  try {
    const raw = await env.HOLOSOL_TELEMETRY_KV.get(TELEMETRY_KV_KEY);
    if (!raw) return;
    const blob = JSON.parse(raw) as Partial<PersistedTelemetryBlob>;
    if (Number.isFinite(blob.staccPaidCalls)) {
      runtime.metrics.stacc.paidCalls = Math.max(runtime.metrics.stacc.paidCalls, Number(blob.staccPaidCalls));
    }
    if (Number.isFinite(blob.staccSettledUsd)) {
      runtime.metrics.stacc.settledUsd = Math.max(runtime.metrics.stacc.settledUsd, Number(blob.staccSettledUsd));
    }
    if (Number.isFinite(blob.extPaidCalls)) {
      runtime.metrics.external.paidCalls = Math.max(runtime.metrics.external.paidCalls, Number(blob.extPaidCalls));
    }
    if (Number.isFinite(blob.extSettledUsd)) {
      runtime.metrics.external.settledUsd = Math.max(runtime.metrics.external.settledUsd, Number(blob.extSettledUsd));
    }
    if (Number.isFinite(blob.trialKeysIssued)) {
      runtime.trialMetrics.trialKeysIssued = Math.max(runtime.trialMetrics.trialKeysIssued, Number(blob.trialKeysIssued));
    }
    if (Number.isFinite(blob.trialCallsServed)) {
      runtime.trialMetrics.trialCallsServed = Math.max(runtime.trialMetrics.trialCallsServed, Number(blob.trialCallsServed));
    }
    if (Number.isFinite(blob.trialConvertedToPaid)) {
      runtime.trialMetrics.trialConvertedToPaid = Math.max(runtime.trialMetrics.trialConvertedToPaid, Number(blob.trialConvertedToPaid));
    }
    for (const [k, cur] of runtime.funnel.external.dropoffs.entries()) {
      if (!isDropoffFresh(cur, nowMs)) runtime.funnel.external.dropoffs.delete(k);
    }
    if (Array.isArray(blob.extDropoffs)) {
      for (const d of blob.extDropoffs.slice(0, 32)) {
        if (!d || typeof d.reason !== "string" || typeof d.stage !== "string") continue;
        if (!isDropoffFresh(d, nowMs)) continue;
        const key = `${d.stage}:${d.reason}`;
        const cur = runtime.funnel.external.dropoffs.get(key);
        if (!cur) {
          runtime.funnel.external.dropoffs.set(key, { ...d });
        } else if (d.count > cur.count) {
          cur.count = d.count;
          cur.lastSeen = d.lastSeen;
        }
      }
    }
    if (Array.isArray(blob.recentAttempts) && runtime.funnel.recentAttempts.length === 0) {
      runtime.funnel.recentAttempts.push(
        ...blob.recentAttempts.slice(0, 20).map(normalizeFunnelAttempt)
      );
    }
    if (Array.isArray(blob.recentExternalX402)) {
      runtime.funnel.recentExternalX402 = mergeExtX402Records(
        runtime.funnel.recentExternalX402,
        blob.recentExternalX402
      );
    }
    await hydrateRecentExternalX402FromKv(env, runtime);
    if (Array.isArray(blob.rollingExtBuckets)) {
      const cutoff60 = Math.floor(nowMs / 60_000) - 59;
      const byMin = new Map<number, RollingFunnelMinuteBucket>();
      for (const b of runtime.funnel.rollingExtBuckets) {
        if (b.minute >= cutoff60) byMin.set(b.minute, { ...b });
      }
      for (const b of blob.rollingExtBuckets) {
        if (!b || !Number.isFinite(b.minute) || b.minute < cutoff60) continue;
        const cur = byMin.get(b.minute);
        if (!cur) {
          byMin.set(b.minute, { ...b });
        } else {
          cur.discovered = Math.max(cur.discovered, Number(b.discovered) || 0);
          cur.challenged_402 = Math.max(cur.challenged_402, Number(b.challenged_402) || 0);
          cur.attempted_payment = Math.max(cur.attempted_payment, Number(b.attempted_payment) || 0);
          cur.verify_failed = Math.max(cur.verify_failed, Number(b.verify_failed) || 0);
          cur.settle_failed = Math.max(cur.settle_failed, Number(b.settle_failed) || 0);
          cur.settled_200 = Math.max(cur.settled_200, Number(b.settled_200) || 0);
          cur.no_retry_after_402 = Math.max(cur.no_retry_after_402, Number(b.no_retry_after_402) || 0);
        }
      }
      runtime.funnel.rollingExtBuckets = Array.from(byMin.values()).sort((a, b) => a.minute - b.minute);
    }
    if (!runtime.funnel.lastUpstreamRaw && blob.lastUpstreamRaw && typeof blob.lastUpstreamRaw === "object") {
      runtime.funnel.lastUpstreamRaw = { ...blob.lastUpstreamRaw };
    }
  } catch {
    // Non-fatal: isolate continues with in-memory + on-chain floor
  }
}

export async function persistTelemetryToKv(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  force = false,
  nowMs = Date.now()
): Promise<void> {
  if (!env.HOLOSOL_TELEMETRY_KV) return;
  if (!force && nowMs - runtime.metrics.kvLastPersistAtMs < 5_000) return;
  runtime.metrics.kvLastPersistAtMs = nowMs;
  try {
    const existingRaw = await env.HOLOSOL_TELEMETRY_KV.get(TELEMETRY_KV_KEY);
    const prev: Partial<PersistedTelemetryBlob> = existingRaw ? JSON.parse(existingRaw) : {};
    const mergedDropoffs = new Map<string, FunnelDropoffRecord>();
    if (Array.isArray(prev.extDropoffs)) {
      for (const d of prev.extDropoffs) {
        if (d?.stage && d?.reason && isDropoffFresh(d, nowMs)) {
          mergedDropoffs.set(`${d.stage}:${d.reason}`, { ...d });
        }
      }
    }
    for (const [k, d] of runtime.funnel.external.dropoffs.entries()) {
      if (!isDropoffFresh(d, nowMs)) {
        runtime.funnel.external.dropoffs.delete(k);
        continue;
      }
      const cur = mergedDropoffs.get(k);
      if (!cur || d.count >= cur.count) mergedDropoffs.set(k, { ...d });
    }
    const cutoff60 = Math.floor(nowMs / 60_000) - 59;
    const mergedByMin = new Map<number, RollingFunnelMinuteBucket>();
    if (Array.isArray(prev.rollingExtBuckets)) {
      for (const b of prev.rollingExtBuckets) {
        if (b && Number.isFinite(b.minute) && b.minute >= cutoff60) mergedByMin.set(b.minute, { ...b });
      }
    }
    for (const b of runtime.funnel.rollingExtBuckets) {
      if (b.minute < cutoff60) continue;
      const cur = mergedByMin.get(b.minute);
      if (!cur) {
        mergedByMin.set(b.minute, { ...b });
      } else {
        cur.discovered = Math.max(cur.discovered, b.discovered);
        cur.challenged_402 = Math.max(cur.challenged_402, b.challenged_402);
        cur.attempted_payment = Math.max(cur.attempted_payment, b.attempted_payment);
        cur.verify_failed = Math.max(cur.verify_failed, b.verify_failed);
        cur.settle_failed = Math.max(cur.settle_failed, b.settle_failed);
        cur.settled_200 = Math.max(cur.settled_200, b.settled_200);
        cur.no_retry_after_402 = Math.max(cur.no_retry_after_402, b.no_retry_after_402);
      }
    }
    const blob: PersistedTelemetryBlob = {
      updatedAtMs: nowMs,
      staccPaidCalls: Math.max(Number(prev.staccPaidCalls ?? 0), runtime.metrics.stacc.paidCalls),
      staccSettledUsd: Math.max(Number(prev.staccSettledUsd ?? 0), runtime.metrics.stacc.settledUsd),
      extPaidCalls: Math.max(Number(prev.extPaidCalls ?? 0), runtime.metrics.external.paidCalls),
      extSettledUsd: Math.max(Number(prev.extSettledUsd ?? 0), runtime.metrics.external.settledUsd),
      trialKeysIssued: Math.max(Number(prev.trialKeysIssued ?? 0), runtime.trialMetrics.trialKeysIssued),
      trialCallsServed: Math.max(Number(prev.trialCallsServed ?? 0), runtime.trialMetrics.trialCallsServed),
      trialConvertedToPaid: Math.max(Number(prev.trialConvertedToPaid ?? 0), runtime.trialMetrics.trialConvertedToPaid),
      extDropoffs: Array.from(mergedDropoffs.values())
        .sort((a, b) => b.count - a.count)
        .slice(0, 32),
      recentAttempts: runtime.funnel.recentAttempts.slice(0, 20).map(normalizeFunnelAttempt),
      recentExternalX402: mergeExtX402Records(
        runtime.funnel.recentExternalX402,
        Array.isArray(prev.recentExternalX402) ? prev.recentExternalX402 : []
      ),
      rollingExtBuckets: Array.from(mergedByMin.values()).sort((a, b) => a.minute - b.minute),
      lastUpstreamRaw: runtime.funnel.lastUpstreamRaw ?? prev.lastUpstreamRaw ?? null,
    };
    await env.HOLOSOL_TELEMETRY_KV.put(TELEMETRY_KV_KEY, JSON.stringify(blob), {
      expirationTtl: 30 * 24 * 3600,
    });
  } catch {
    // Best-effort KV persistence
  }
}

const TREASURY_LKG_KV_KEY = "treasury:onchain:lkg:v2";

async function loadTreasuryLkgFromKv(env: GatewayEnv): Promise<TreasuryOnchainSnapshot | null> {
  if (!env.HOLOSOL_TELEMETRY_KV) return null;
  try {
    const raw = await env.HOLOSOL_TELEMETRY_KV.get(TREASURY_LKG_KV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TreasuryOnchainSnapshot>;
    if (
      parsed &&
      typeof parsed.usdcMicroBalance === "number" &&
      Number.isFinite(parsed.usdcMicroBalance) &&
      typeof parsed.confirmedTxCount === "number"
    ) {
      return {
        checkedAtMs: Number(parsed.checkedAtMs) || 0,
        ata: typeof parsed.ata === "string" ? parsed.ata : TREASURY_USDC_ATA,
        usdcMicroBalance: parsed.usdcMicroBalance,
        usdcUsdBalance: Number(parsed.usdcUsdBalance) || Number((parsed.usdcMicroBalance / 1_000_000).toFixed(6)),
        confirmedTxCount: parsed.confirmedTxCount,
        txCountLast1h: Number(parsed.txCountLast1h) || 0,
        txCountLast24h: Number(parsed.txCountLast24h) || 0,
        lastTxSig: typeof parsed.lastTxSig === "string" ? parsed.lastTxSig : null,
        lastBlockTime: typeof parsed.lastBlockTime === "number" ? parsed.lastBlockTime : null,
        healthy: true,
        stale: true,
      };
    }
  } catch {
    // ignore KV read errors
  }
  return null;
}

/**
 * Ground-truth on-chain treasury settlement probe (60s TTL cache, resolved value ONLY):
 * queries the treasury's live mainnet USDC account balance and confirmed tx count,
 * persisting last-known-good (LKG) snapshot in KV so transient RPC blips NEVER flash $0.0000 / 0 TX.
 */
export async function probeTreasuryOnchainSettlements(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  nowMs = Date.now()
): Promise<TreasuryOnchainSnapshot> {
  const cached = runtime.metrics.treasuryOnchainCache;
  if (cached && !cached.stale && nowMs - cached.checkedAtMs < TREASURY_ONCHAIN_TTL_MS) {
    return cached;
  }

  const returnLkgOrEmpty = async (): Promise<TreasuryOnchainSnapshot> => {
    if (cached && (cached.healthy || cached.usdcMicroBalance > 0 || cached.confirmedTxCount > 0)) {
      const staleSnap: TreasuryOnchainSnapshot = { ...cached, checkedAtMs: nowMs, stale: true };
      runtime.metrics.treasuryOnchainCache = staleSnap;
      return staleSnap;
    }
    const kvLkg = await loadTreasuryLkgFromKv(env);
    if (kvLkg) {
      const staleSnap: TreasuryOnchainSnapshot = { ...kvLkg, checkedAtMs: nowMs, stale: true };
      runtime.metrics.treasuryOnchainCache = staleSnap;
      return staleSnap;
    }
    return {
      checkedAtMs: nowMs,
      ata: TREASURY_USDC_ATA,
      usdcMicroBalance: 0,
      usdcUsdBalance: 0,
      confirmedTxCount: 0,
      txCountLast1h: 0,
      txCountLast24h: 0,
      lastTxSig: null,
      lastBlockTime: null,
      healthy: false,
      stale: true,
    };
  };

  const candidates: Array<{ url: string; headers: Record<string, string> }> = [];
  const rpcUrl = env.HELIUS_RPC_URL?.trim();
  if (rpcUrl) {
    candidates.push({ url: rpcUrl, headers: { "content-type": "application/json" } });
  }
  if (env.HOLOSOL_FLEET_TOKEN?.trim()) {
    candidates.push({
      url: "https://chi1.holosol.xyz/",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.HOLOSOL_FLEET_TOKEN.trim()}`,
      },
    });
  }
  if (candidates.length === 0) {
    return returnLkgOrEmpty();
  }

  for (const cand of candidates) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2500);
    try {
      const [balResp, sigsResp] = await Promise.all([
        fetch(cand.url, {
          method: "POST",
          signal: ac.signal,
          headers: cand.headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "getTokenAccountBalance",
            params: [TREASURY_USDC_ATA, { commitment: "confirmed" }],
          }),
        }),
        fetch(cand.url, {
          method: "POST",
          signal: ac.signal,
          headers: cand.headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "getSignaturesForAddress",
            params: [TREASURY_USDC_ATA, { limit: 20, commitment: "confirmed" }],
          }),
        }),
      ]);

      if (!balResp.ok || !sigsResp.ok) {
        continue;
      }
      const balJson = (await balResp.json()) as { result?: { value?: { amount?: string; uiAmount?: number } }; error?: unknown };
      const sigsJson = (await sigsResp.json()) as {
        result?: Array<{ signature?: string; err?: unknown; blockTime?: number | null }>;
        error?: unknown;
      };
      if (balJson?.error || sigsJson?.error || !balJson?.result?.value || !Array.isArray(sigsJson?.result)) {
        continue;
      }

      const usdcMicroBalance = Number(balJson.result.value.amount ?? 0) || 0;
      const usdcUsdBalance = Number((usdcMicroBalance / 1_000_000).toFixed(6));
      const okSigs = sigsJson.result.filter((s) => s && s.err === null && typeof s.signature === "string");
      const nowSec = Math.floor(nowMs / 1000);
      const txCountLast1h = okSigs.filter((s) => typeof s.blockTime === "number" && nowSec - s.blockTime <= 3600).length;
      const txCountLast24h = okSigs.filter((s) => typeof s.blockTime === "number" && nowSec - s.blockTime <= 86400).length;
      const snap: TreasuryOnchainSnapshot = {
        checkedAtMs: nowMs,
        ata: TREASURY_USDC_ATA,
        usdcMicroBalance,
        usdcUsdBalance,
        confirmedTxCount: okSigs.length,
        txCountLast1h,
        txCountLast24h,
        lastTxSig: okSigs[0]?.signature ?? null,
        lastBlockTime: typeof okSigs[0]?.blockTime === "number" ? okSigs[0].blockTime : null,
        healthy: true,
        stale: false,
      };
      runtime.metrics.treasuryOnchainCache = snap;
      if (env.HOLOSOL_TELEMETRY_KV) {
        await env.HOLOSOL_TELEMETRY_KV.put(TREASURY_LKG_KV_KEY, JSON.stringify(snap), {
          expirationTtl: 30 * 24 * 3600,
        }).catch(() => {});
      }
      return snap;
    } catch {
      // try next candidate
    } finally {
      clearTimeout(timer);
    }
  }

  return returnLkgOrEmpty();
}

export function redactSecrets(input: string, secretUrl?: string): string {
  let out = input;
  if (secretUrl && secretUrl.length > 0) {
    out = out.split(secretUrl).join("[REDACTED_UPSTREAM]");
  }
  out = out.replace(/([?&](?:api[-_]?key|key|token|secret)=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  out = out.replace(/https?:\/\/[^\s"'<>]*helius[^\s"'<>]*/gi, "https://helius-edge[REDACTED]");
  out = out.replace(/\/s\/hs_[A-Za-z0-9_-]+/g, "/s/[REDACTED]");
  out = out.replace(/\bhs_[A-Za-z0-9_-]{8,}\b/g, "hs_[REDACTED]");
  return out;
}

function getColoEdgeCache(): Cache | null {
  try {
    const c = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
    return c && typeof c.match === "function" && typeof c.put === "function" ? c : null;
  } catch {
    return null;
  }
}

export function isFreeTrialSession(sess: SessionLedgerEntry | null | undefined): boolean {
  return Boolean(
    sess &&
      (sess.isTrial === true ||
        (sess.isTrial !== false && sess.token.startsWith("hs_trial_")))
  );
}

export function parseSessionEntry(raw: string | null): SessionLedgerEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SessionLedgerEntry>;
    if (!parsed || typeof parsed.token !== "string" || typeof parsed.credits !== "number") return null;
    return {
      token: parsed.token,
      payer: typeof parsed.payer === "string" ? parsed.payer : "solana-payer",
      credits: Math.max(0, Math.floor(parsed.credits)),
      createdAtMs: typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : Date.now(),
      updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : (parsed.createdAtMs ?? 0),
      ...(parsed.rail ? { rail: parsed.rail } : {}),
      ...(parsed.sourceChain ? { sourceChain: parsed.sourceChain } : {}),
      ...(typeof parsed.usdDeposited === "number" ? { usdDeposited: parsed.usdDeposited } : {}),
      ...(typeof parsed.totalDepositedUsd === "number" ? { totalDepositedUsd: parsed.totalDepositedUsd } : {}),
      ...(typeof parsed.isTrial === "boolean" ? { isTrial: parsed.isTrial } : {}),
      ...(typeof parsed.expiresAtMs === "number" ? { expiresAtMs: parsed.expiresAtMs } : {}),
      ...(Array.isArray(parsed.grantRefs) ? { grantRefs: parsed.grantRefs.filter((r) => typeof r === "string") } : {}),
      ...(typeof parsed.ledgerRev === "number" ? { ledgerRev: parsed.ledgerRev } : {}),
    };
  } catch {
    return null;
  }
}

export async function loadSessionByToken(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  token: string,
  waitUntil?: (p: Promise<unknown>) => void,
  fastLedgerRead = false,
  ledgerRegion?: LedgerRegion
): Promise<SessionLedgerEntry | null> {
  const clean = token.trim();
  if (!clean) return null;
  if (usesLedger(env, clean)) {
    const nowMs = Date.now();
    // The ledger DO is authoritative for balance/debit. For paid keys we can
    // still skip the read round trip by using the isolate/colo snapshot; the
    // debit below is always authoritative, so a stale snapshot can never
    // overdraw or grant credits. Trial keys always go to the DO because they
    // can be upgraded to paid keys at any time.
    const cachedMem = runtime.sessions.get(clean);
    if (
      cachedMem &&
      !isFreeTrialSession(cachedMem) &&
      !(typeof cachedMem.expiresAtMs === "number" && cachedMem.expiresAtMs <= nowMs)
    ) {
      return cachedMem;
    }
    const edgeCache = clean.startsWith("hs_") ? getColoEdgeCache() : null;
    if (edgeCache) {
      try {
        const hit = await edgeCache.match(
          new Request(`https://holosol.xyz/__edge_sess/${encodeURIComponent(clean)}`)
        );
        if (hit) {
          const parsed = parseSessionEntry(await hit.text());
          if (
            parsed &&
            !isFreeTrialSession(parsed) &&
            !(typeof parsed.expiresAtMs === "number" && parsed.expiresAtMs <= nowMs)
          ) {
            return rememberSession(runtime, clean, parsed);
          }
        }
      } catch {
        // ignore edge cache read error
      }
    }
    const fresh = ledgerRegion && !clean.startsWith("hs_trial_")
      ? await ledgerReadRegion(env, runtime, clean, ledgerRegion)
      : fastLedgerRead
        ? await ledgerReadFast(env, runtime, clean)
        : await ledgerRead(env, runtime, clean);
    if (fresh && !isFreeTrialSession(fresh) && edgeCache) {
      const maxAge = Math.max(
        1,
        Math.min(
          10,
          Math.floor(((fresh.expiresAtMs ?? nowMs + 3600_000) - nowMs) / 1000) || 3600
        )
      );
      const putP = edgeCache
        .put(
          new Request(`https://holosol.xyz/__edge_sess/${encodeURIComponent(clean)}`),
          new Response(JSON.stringify(fresh), {
            headers: {
              "content-type": "application/json",
              "cache-control": `public, max-age=${maxAge}`,
            },
          })
        )
        .catch(() => {});
      if (waitUntil) waitUntil(putP);
      else await putP;
    }
    return rememberSession(runtime, clean, fresh);
  }
  const candidates: SessionLedgerEntry[] = [];
  const mem = runtime.sessions.get(clean);
  if (mem) candidates.push(mem);

  if (clean.startsWith("hs_")) {
    const edgeCache = getColoEdgeCache();
    if (edgeCache) {
      try {
        const hit = await edgeCache.match(new Request(`https://holosol.xyz/__edge_sess/${encodeURIComponent(clean)}`));
        if (hit) {
          const parsed = parseSessionEntry(await hit.text());
          if (parsed) candidates.push(parsed);
        }
      } catch {
        // ignore edge cache read error
      }
    }
    if (env.HOLOSOL_TELEMETRY_KV) {
      try {
        const raw = await env.HOLOSOL_TELEMETRY_KV.get(SESSION_KV_PREFIX + clean);
        const parsed = parseSessionEntry(raw);
        if (parsed) candidates.push(parsed);
      } catch {
        // ignore KV read error
      }
    }
  }

  const nowMs = Date.now();
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const dt = (b.updatedAtMs ?? b.createdAtMs) - (a.updatedAtMs ?? a.createdAtMs);
    if (dt !== 0) return dt;
    return a.credits - b.credits; // conservative lower credits on timestamp tie
  });
  const best = candidates[0];
  if (typeof best.expiresAtMs === "number" && best.expiresAtMs <= nowMs) {
    runtime.sessions.delete(best.token);
    return null;
  }
  if (runtime.sessions.size >= 2000 && !runtime.sessions.has(best.token)) {
    const oldest = runtime.sessions.keys().next().value;
    if (oldest) runtime.sessions.delete(oldest);
  }
  runtime.sessions.set(best.token, best);
  return best;
}

function rememberSession(runtime: EdgeRuntime, token: string, session: SessionLedgerEntry | null) {
  runtime.sessions.delete(token);
  if (!session) return null;
  if (runtime.sessions.size >= 2000) {
    const oldest = runtime.sessions.keys().next().value;
    if (oldest) runtime.sessions.delete(oldest);
  }
  runtime.sessions.set(token, session);
  return session;
}

/** Takes credits, or returns false and leaves the real balance in `session`. */
export async function debitSession(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  session: SessionLedgerEntry,
  credits: number,
  clamp = false,
  ledgerRegion?: LedgerRegion
): Promise<boolean> {
  if (usesLedger(env, session.token)) {
    if (ledgerRegion && !isFreeTrialSession(session)) {
      return ledgerDebitRegion(env, runtime, session, credits, clamp, ledgerRegion);
    }
    return ledgerDebit(env, runtime, session, credits, clamp);
  }
  if (!clamp && session.credits < credits) return false;
  session.credits = Math.max(0, session.credits - credits);
  await saveSessionToKv(env, session);
  return true;
}

export async function refundSession(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  session: SessionLedgerEntry,
  credits: number,
  ledgerRegion?: LedgerRegion
): Promise<void> {
  if (usesLedger(env, session.token)) {
    if (ledgerRegion && !isFreeTrialSession(session)) {
      return ledgerRefundRegion(env, runtime, session, credits, ledgerRegion);
    }
    return ledgerRefund(env, runtime, session, credits);
  }
  session.credits += credits;
  await saveSessionToKv(env, session);
}

/** Stores a new key. With the ledger, an existing key is returned untouched. */
export async function createSession(
  env: GatewayEnv, runtime: EdgeRuntime, session: SessionLedgerEntry
): Promise<SessionLedgerEntry | null> {
  if (usesLedger(env, session.token)) {
    return rememberSession(runtime, session.token, await ledgerCreate(env, runtime, session));
  }
  runtime.sessions.set(session.token, session);
  await saveSessionToKv(env, session);
  return session;
}

export function sessionKvTtlSecs(session: SessionLedgerEntry, nowMs: number): number {
  return session.isTrial || typeof session.expiresAtMs === "number"
    ? Math.max(60, Math.min(86_400, Math.ceil(((session.expiresAtMs ?? nowMs + 86_400_000) - nowMs) / 1000)))
    : SESSION_KV_TTL_SECS;
}

/** Resolves false when the durable copy was not written. */
export async function saveSessionToKv(
  env: GatewayEnv,
  session: SessionLedgerEntry
): Promise<boolean> {
  const nowMs = Date.now();
  session.updatedAtMs = nowMs;
  // This write does not come from the ledger, so it must not claim to.
  delete session.ledgerRev;
  const body = JSON.stringify(session);
  const ops: Promise<unknown>[] = [];
  let saved = true;
  const kvTtlSecs = sessionKvTtlSecs(session, nowMs);
  const edgeMaxAge = Math.min(300, kvTtlSecs);
  const edgeCache = getColoEdgeCache();
  if (edgeCache) {
    ops.push(
      edgeCache
        .put(
          new Request(`https://holosol.xyz/__edge_sess/${encodeURIComponent(session.token)}`),
          new Response(body, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${edgeMaxAge}` } })
        )
        .catch(() => {})
    );
  }
  if (env.HOLOSOL_TELEMETRY_KV) {
    ops.push(
      env.HOLOSOL_TELEMETRY_KV
        .put(SESSION_KV_PREFIX + session.token, body, { expirationTtl: kvTtlSecs })
        .catch(() => { saved = false; })
    );
  }
  if (ops.length > 0) await Promise.all(ops);
  return saved;
}

export function buildSessionUrls(token: string, origin = "https://holosol.xyz") {
  const base = origin.replace(/\/$/, "");
  const evmUrls: Record<string, string> = {};
  for (const slug of ZERO_SDK_EVM_SLUGS) {
    evmUrls[slug] = `${base}/s/${token}/evm/${slug}`;
  }
  return {
    rpcUrl: `${base}/s/${token}`,
    evmUrls,
  };
}

export interface ClaimSessionInput {
  chain?: string;
  txSig?: string;
  txHash?: string;
  signature?: string;
  topUpToken?: string;
  /** Random value the payer keeps. Repeating it returns the same key. */
  claimSecret?: string;
  origin?: string;
  request?: Request;
}

export interface ClaimSessionResult {
  ok: true;
  txId: string;
  txSig: string;
  txHash: string;
  chain: string;
  rail: string;
  assetSymbol: string;
  payer: string;
  usdCredited: number;
  liveUsdPerCredit: number;
  creditsMinted: number;
  creditsRemaining: number;
  token: string;
  rpcUrl: string;
  evmUrls: Record<string, string>;
  sessionTtlSecs: number;
  ttlDays: number;
  topUpEndpoint: string;
  note: string;
  idempotent?: true;
}

type TokenBalance = { accountIndex?: number; owner?: string; uiTokenAmount?: { amount?: string } };
/** True when tokens left an account whose owner did not submit the transaction. */
function sentForPayer(meta: { preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[] }, submitter: string | undefined): boolean {
  const after = new Map((meta.postTokenBalances ?? []).map((b) => [b.accountIndex, BigInt(b.uiTokenAmount?.amount ?? "0")]));
  return (meta.preTokenBalances ?? []).some((b) =>
    b.owner && b.owner !== submitter && BigInt(b.uiTokenAmount?.amount ?? "0") > (after.get(b.accountIndex) ?? 0n));
}
const PAYMENT_SETTLING = "This payment was sent through a payment service and may still be buying a call.";

/** Longer than a facilitator may take to settle (8 s) and the lock to be saved. */
const FACILITATED_CLAIM_WAIT_SECS = 120;

export interface ClaimSessionError {
  ok: false;
  status: number;
  error: string;
  code?: string;
  /** Key of an attempt whose result is unknown. Only the caller who made it sees this. */
  pendingToken?: string;
  treasurySol?: string;
  treasuryUsdcAta?: string;
  treasuryUsdtAta?: string;
  treasuryUsdgAta?: string;
  treasuryEvm?: string;
}

const CLAIM_CHAIN_ALIASES: Record<string, string> = {
  sol: "solana",
  "solana-mainnet": "solana",
  "solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp": "solana",
  eth: "ethereum",
  mainnet: "ethereum",
  "1": "ethereum",
  "eip155:1": "ethereum",
  "8453": "base",
  "eip155:8453": "base",
  arb: "arbitrum",
  "arbitrum-one": "arbitrum",
  "42161": "arbitrum",
  "eip155:42161": "arbitrum",
  op: "optimism",
  "10": "optimism",
  "eip155:10": "optimism",
  matic: "polygon",
  pol: "polygon",
  "137": "polygon",
  "eip155:137": "polygon",
  avax: "avalanche",
  "43114": "avalanche",
  "eip155:43114": "avalanche",
  bsc: "bnb",
  "56": "bnb",
  "eip155:56": "bnb",
  "143": "monad",
  "eip155:143": "monad",
  "1329": "sei",
  "eip155:1329": "sei",
  "196": "xlayer",
  "eip155:196": "xlayer",
  "999": "hyperevm",
  "eip155:999": "hyperevm",
  "99901": "elysium",
  "eip155:99901": "elysium",
  rh: "robinhood",
  "4663": "robinhood",
  "eip155:4663": "robinhood",
};

const EXTRA_CLAIM_CHAIN_ALIASES: Record<string, string> = {
  "solana-mainnet": "solana",
  "solana-mainnet-beta": "solana",
  "mainnet-beta": "solana",
  "sol-mainnet": "solana",
  "eth-mainnet": "ethereum",
  "ethereum-mainnet": "ethereum",
  "base-mainnet": "base",
  "arb-one": "arbitrum",
  "arbitrum-one": "arbitrum",
  "op-mainnet": "optimism",
  "optimism-mainnet": "optimism",
  "polygon-pos": "polygon",
  "polygon-mainnet": "polygon",
  "robinhood-chain": "robinhood",
  "rh": "robinhood",
  "4663": "robinhood",
  "99901": "elysium",
};

export function normalizeClaimChain(raw: string | number | undefined): string | null {
  const clean = String(raw ?? "solana").trim().toLowerCase();
  if (clean === "solana" || clean.startsWith("solana:")) return "solana";
  if (Object.prototype.hasOwnProperty.call(EXTRA_CLAIM_CHAIN_ALIASES, clean)) return EXTRA_CLAIM_CHAIN_ALIASES[clean];
  if (Object.prototype.hasOwnProperty.call(CLAIM_CHAIN_ALIASES, clean)) return CLAIM_CHAIN_ALIASES[clean];
  if (Object.prototype.hasOwnProperty.call(EVM_CLAIM_CHAINS, clean)) return clean;
  return null;
}

function extractTxAndChainFromInput(rawTx: string | undefined): { txId?: string; inferredChain?: string } {
  if (!rawTx || typeof rawTx !== "string") return {};
  const trimmed = rawTx.trim().replace(/^[<"'`]+|[>"'`]+$/g, "").trim();
  if (!trimmed) return {};
  // Support pasting full explorer URLs across all 14 chains
  const urlMatch = trimmed.match(/^https?:\/\/([^/]+)\/(?:.*\/)?tx\/([^/?#]+)/i);
  if (urlMatch) {
    const host = urlMatch[1].toLowerCase();
    const id = urlMatch[2].trim();
    let inferredChain: string | undefined;
    if (host.includes("solscan") || host.includes("solana.fm") || host.includes("explorer.solana") || host.includes("orb.helius") || host.includes("solanabeach")) inferredChain = "solana";
    else if (host.includes("robinhood")) inferredChain = "robinhood";
    else if (host.includes("basescan") || host.includes("base.blockscout")) inferredChain = "base";
    else if (host.includes("arbiscan") || host.includes("arbitrum.blockscout")) inferredChain = "arbitrum";
    else if (host.includes("optimistic.etherscan") || host.includes("optimism.blockscout")) inferredChain = "optimism";
    else if (host.includes("polygonscan")) inferredChain = "polygon";
    else if (host.includes("snowtrace") || host.includes("snowscan")) inferredChain = "avalanche";
    else if (host.includes("bscscan")) inferredChain = "bnb";
    else if (host.includes("monad")) inferredChain = "monad";
    else if (host.includes("seitrace") || host.includes("seiscan")) inferredChain = "sei";
    else if (host.includes("oklink") || host.includes("xlayer")) inferredChain = "xlayer";
    else if (host.includes("hyperevm") || host.includes("purrsec")) inferredChain = "hyperevm";
    else if (host.includes("montramarkets") || host.includes("elysium")) inferredChain = "elysium";
    else if (host.includes("etherscan")) inferredChain = "ethereum";
    const normalizedId = /^[0-9a-fA-F]{64}$/.test(id) ? `0x${id}` : id;
    return { txId: normalizedId, inferredChain };
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return { txId: `0x${trimmed}` };
  }
  return { txId: trimmed };
}

export function buildZeroSdkDiscoveryInfo(env: GatewayEnv, origin = "https://holosol.xyz") {
  const base = origin.replace(/\/$/, "");
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  return {
    claimEndpoint: `${base}/x402/claim`,
    sessionUrlTemplate: `${base}/s/{token}`,
    evmSessionUrlTemplate: `${base}/s/{token}/evm/{chain}`,
    hostedProxyScript: `${base}/proxy.mjs`,
    hostedFetchModule: `${base}/fetch.mjs`,
    proxyOneLiner: `curl -fsSL ${base}/proxy.mjs | node --input-type=module`,
    freeTrialReadsPer10m: FREE_TRIAL_LIMIT,
    freeTrialHeader: "X-Holosol-Trial: 1",
    freeTrialMethods: Array.from(FREE_TRIAL_READ_METHODS),
    supportedChains: ["solana", ...ZERO_SDK_EVM_SLUGS],
    acceptedAssets: ["native gas (SOL, ETH, POL, AVAX, BNB, MON, SEI, OKB, HYPE, ELS)", "USDC", "USDT", "USDG", "NOFLOWERS (Elysium)"],
    solanaSolTreasury: env.TREASURY_SOL,
    solanaUsdcAta: TREASURY_USDC_ATA,
    solanaUsdtAta: TREASURY_USDT_ATA,
    solanaUsdgAta: TREASURY_USDG_ATA,
    evmTreasury: payToEvm,
    exampleBodies: {
      solana: { chain: "solana", txSig: "<confirmed-solana-tx-sig>" },
      evm: { chain: "base", txHash: "0x<confirmed-evm-tx-hash>" },
    },
  };
}

function parseHexBigIntStrict(raw: unknown): bigint {
  if (typeof raw !== "string") return 0n;
  const s = raw.trim();
  if (!/^0x[0-9a-fA-F]+$/.test(s)) return 0n;
  try {
    return BigInt(s);
  } catch {
    return 0n;
  }
}

function bigIntToDecimalNumber(amount: bigint, decimals: number): number {
  if (amount <= 0n) return 0;
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const frac = amount % scale;
  return Number(whole) + Number(frac) / Number(scale);
}

function caip2ToCanonicalChain(network: string | undefined): string {
  if (!network) return "solana";
  if (network.startsWith("solana:")) return "solana";
  for (const [slug, cfg] of Object.entries(EVM_CLAIM_CHAINS)) {
    if (cfg.caip2 === network) return slug;
  }
  return network.replace(/[^a-z0-9_-]/gi, "_").toLowerCase();
}

async function lockClaimedTxInKv(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  canonicalChain: string,
  txId: string,
  meta: Record<string, unknown>,
  failClosed = false
): Promise<boolean> {
  const canonicalTxId = canonicalChain === "solana" ? txId.trim() : txId.trim().toLowerCase();
  if (!canonicalTxId) return true;
  const replayKey = `${canonicalChain}:${canonicalTxId}`;
  runtime.settledTxs.add(replayKey);
  if (canonicalChain === "solana") runtime.settledTxs.add(canonicalTxId);
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      await env.HOLOSOL_TELEMETRY_KV.put(
        `${CLAIMED_TX_KV_PREFIX}${replayKey}`,
        JSON.stringify(meta),
        { expirationTtl: CLAIMED_TX_KV_TTL_SECS }
      );
    } catch {
      if (failClosed) {
        // Nothing was recorded, so the same transaction must stay usable.
        runtime.settledTxs.delete(replayKey);
        runtime.settledTxs.delete(canonicalTxId);
        return false;
      }
    }
  }
  return true;
}

/**
 * A facilitator payment bought one call, so it must never buy credits too. KV
 * can be a minute behind on other servers, so the payment's own record is closed as well.
 */
async function lockFacilitatedTx(
  env: GatewayEnv, runtime: EdgeRuntime, chain: string, txId: string, meta: Record<string, unknown>
): Promise<void> {
  const id = chain === "solana" ? txId.trim() : txId.trim().toLowerCase();
  if (!id) return;
  await Promise.all([
    lockClaimedTxInKv(env, runtime, chain, id, meta),
    paymentGrant(env, txGrantRef(chain, id), { token: "", lease: crypto.randomUUID(), strict: true, remaining: 0 }).catch(() => null),
  ]);
}

/** A lock that no ledger claim wrote means the payment was used without its record. */
async function lockedElsewhere(env: GatewayEnv, chain: string, txId: string): Promise<boolean> {
  const kv = env.HOLOSOL_TELEMETRY_KV;
  if (!kv) return false;
  const raw = (await kv.get(`${CLAIMED_TX_KV_PREFIX}${chain}:${txId}`)) ??
    (chain === "solana" ? await kv.get(`${CLAIMED_TX_KV_PREFIX}${txId}`) : null);
  return raw !== null && !raw.includes('"ledger":1');
}

const txGrantRef = (chain: string, txId: string) => sha256HexSync(`grant:tx:${chain}:${txId}`).slice(0, 32);

/**
 * Asks the transaction's own record first. A started but uncredited claim stays
 * open, even though its KV lock exists. Transactions from before these records
 * existed have only the KV lock.
 */
async function txReplayState(
  env: GatewayEnv, runtime: EdgeRuntime, chain: string, txId: string, token = "", proven = false
): Promise<{ claimed: boolean; kvError?: boolean; done?: Extract<PaymentGrantResult, { state: "done" }> }> {
  let grant: PaymentGrantResult | null;
  try {
    grant = await paymentGrant(env, txGrantRef(chain, txId), { token, lease: "peek", proven, strict: true, peek: true });
  } catch {
    return { claimed: false, kvError: true };
  }
  if (grant?.state === "open") {
    return lockedElsewhere(env, chain, txId).then((claimed) => ({ claimed }), () => ({ claimed: false, kvError: true }));
  }
  // Only the caller who named this key may be told it.
  if (grant?.state === "done") return proven && grant.token === token ? { claimed: true, done: grant } : { claimed: true };
  if (grant?.state === "denied") return { claimed: true };
  return isTxAlreadyClaimed(env, runtime, chain, txId);
}

type TxCredit =
  | { ok: true; session: SessionLedgerEntry; credited: number; applied: boolean }
  | { ok: false; reason: "claimed" | "busy" | "unavailable"; /** May hold the credits. */ pendingToken?: string };

/**
 * Credits one verified transaction to one key, once, on every server. Any
 * failure before the credit leaves the transaction claimable.
 */
async function creditTransaction(
  env: GatewayEnv, runtime: EdgeRuntime, chain: string, txId: string,
  p: {
    token: string; proven: boolean; create: SessionLedgerEntry; credits: number; usd: number;
    lock: Record<string, unknown>; receipt: Record<string, unknown>;
  }
): Promise<TxCredit> {
  const ref = txGrantRef(chain, txId);
  const lease = crypto.randomUUID();
  const ask = { token: p.token, lease, strict: true, proven: p.proven };
  let grant: PaymentGrantResult | null;
  try {
    grant = await paymentGrant(env, ref, ask);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (grant?.state === "busy") return { ok: false, reason: "busy" };
  if (!grant || grant.state !== "grant") return { ok: false, reason: "claimed" };
  const release = () => paymentGrant(env, ref, { ...ask, release: true }).catch(() => null);
  const elsewhere = await lockedElsewhere(env, chain, txId).catch(() => null);
  if (elsewhere !== false || !(await lockClaimedTxInKv(env, runtime, chain, txId, { ...p.lock, ledger: 1 }, true))) {
    await release();
    return { ok: false, reason: elsewhere ? "claimed" : "unavailable" };
  }
  let asked = false;
  try {
    if (grant.token !== p.token) {
      // An earlier attempt that proved nothing stopped before recording its
      // result. If its key was credited, this caller must not learn the key. If
      // not, close it to this payment and use the caller's own.
      const earlier = grant.token ? await ledgerVoid(env, runtime, grant.token, ref) : null;
      if (earlier) {
        await paymentGrant(env, ref, { ...ask, remaining: earlier.credits }).catch(() => null);
        return { ok: false, reason: "claimed" };
      }
      const moved = await paymentGrant(env, ref, { ...ask, replace: true });
      if (moved?.state !== "grant" || moved.token !== p.token) return { ok: false, reason: "busy" };
    }
    asked = true;
    const paid = await ledgerPay(env, runtime, p.token, {
      ref, credits: p.credits, usd: p.usd, usdField: "usdDeposited", create: p.create,
    });
    // The credit landed earlier but nobody was told which key has it. A public
    // transaction ID alone must not reveal that key.
    if (!paid.applied && !p.proven) return { ok: false, reason: "claimed" };
    await paymentGrant(env, ref, {
      ...ask, remaining: paid.session.credits, receipt: { ...p.receipt, creditsMinted: paid.credited },
    }).catch(() => null);
    rememberSession(runtime, p.token, paid.session);
    return { ok: true, session: paid.session, credited: paid.credited, applied: paid.applied };
  } catch {
    await release();
    // The credit may have landed on a key this caller was never told.
    return { ok: false, reason: "unavailable", ...(asked && !p.proven ? { pendingToken: p.token } : {}) };
  }
}

async function isTxAlreadyClaimed(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  canonicalChain: string,
  txId: string
): Promise<{ claimed: boolean; kvError?: boolean }> {
  const canonicalTxId = canonicalChain === "solana" ? txId.trim() : txId.trim().toLowerCase();
  const replayKey = `${canonicalChain}:${canonicalTxId}`;
  if (runtime.settledTxs.has(replayKey) || (canonicalChain === "solana" && runtime.settledTxs.has(canonicalTxId))) {
    return { claimed: true };
  }
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const prev =
        (await env.HOLOSOL_TELEMETRY_KV.get(`${CLAIMED_TX_KV_PREFIX}${replayKey}`)) ??
        (canonicalChain === "solana" ? await env.HOLOSOL_TELEMETRY_KV.get(`${CLAIMED_TX_KV_PREFIX}${canonicalTxId}`) : null);
      if (prev) {
        runtime.settledTxs.add(replayKey);
        return { claimed: true };
      }
    } catch {
      return { claimed: false, kvError: true };
    }
  }
  return { claimed: false };
}

export async function claimSession(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr: number,
  input: ClaimSessionInput,
  nowMs = Date.now()
): Promise<ClaimSessionResult | ClaimSessionError> {
  const canonicalChain = normalizeClaimChain(input.chain);
  if (!canonicalChain) {
    return {
      ok: false,
      status: 400,
      error: `unsupported chain; supported: solana, ${ZERO_SDK_EVM_SLUGS.join(", ")}`,
    };
  }

  const rawTxId =
    (typeof input.txHash === "string" && input.txHash.trim()) ||
    (typeof input.txSig === "string" && input.txSig.trim()) ||
    (typeof input.signature === "string" && input.signature.trim()) ||
    "";
  const isSolana = canonicalChain === "solana";
  if (isSolana) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(rawTxId)) {
      return {
        ok: false,
        status: 400,
        error: "invalid Solana txSig (expected base58 confirmed transaction signature)",
      };
    }
  } else {
    if (!/^0x[0-9a-fA-F]{64}$/.test(rawTxId)) {
      return {
        ok: false,
        status: 400,
        error: "invalid EVM txHash (expected 0x + 64 hex chars)",
      };
    }
  }

  // Validate topUpToken BEFORE checking/setting replay lock so a typo never burns a transaction
  const topUpTokenRaw = typeof input.topUpToken === "string" ? input.topUpToken.trim() : "";
  let existingSession: SessionLedgerEntry | null = null;
  if (topUpTokenRaw) {
    if (!/^hs_[A-Za-z0-9_-]{8,80}$/.test(topUpTokenRaw)) {
      return {
        ok: false,
        status: 400,
        error: "invalid topUpToken format",
        code: "INVALID_SESSION_TOKEN",
      };
    }
    existingSession = await loadSessionByToken(env, runtime, topUpTokenRaw);
    if (!existingSession) {
      return {
        ok: false,
        status: 404,
        error: "topUpToken not found or expired",
        code: "SESSION_NOT_FOUND",
      };
    }
  }

  const canonicalTxId = isSolana ? rawTxId : rawTxId.toLowerCase();
  const replayKey = `${canonicalChain}:${canonicalTxId}`;
  const claimSecret = typeof input.claimSecret === "string" ? input.claimSecret.trim().toLowerCase() : "";
  if (input.claimSecret !== undefined && !/^[0-9a-f]{32,128}$/.test(claimSecret)) {
    return { ok: false, status: 400, error: "claimSecret must be 32 to 128 hex characters", code: "INVALID_CLAIM_SECRET" };
  }
  // The secret is never stored. Only its holder can work out this key again.
  const derivedToken = claimSecret
    ? "hs_" + sha256HexSync(`holosol-claim:v1:${replayKey}:${claimSecret}`).slice(0, 32)
    : "";
  const claimToken = topUpTokenRaw || derivedToken;
  const proven = Boolean(claimToken);

  // Synchronous in-flight mutex prevents concurrent duplicate claim races within the isolate
  if (runtime.inflightClaims.has(replayKey)) {
    return { ok: false, status: 409, error: "tx claim already in progress", code: "REPLAY_IN_FLIGHT" };
  }
  runtime.inflightClaims.add(replayKey);

  try {
    // Fail-closed replay guard across isolate memory + KV
    const replayCheck = await txReplayState(env, runtime, canonicalChain, canonicalTxId, claimToken, proven);
    if (replayCheck.done) {
      const session = await loadSessionByToken(env, runtime, replayCheck.done.token);
      const origin = (input.origin ?? "https://holosol.xyz").replace(/\/$/, "");
      return {
        ...(replayCheck.done.receipt as unknown as ClaimSessionResult),
        ok: true,
        idempotent: true,
        creditsRemaining: session?.credits ?? 0,
        token: replayCheck.done.token,
        ...buildSessionUrls(replayCheck.done.token, origin),
      };
    }
    if (replayCheck.kvError) {
      return { ok: false, status: 503, error: "replay lock store unavailable; retry shortly", code: "REPLAY_STORE_UNAVAILABLE" };
    }
    if (replayCheck.claimed) {
      return { ok: false, status: 409, error: "tx already claimed; only the claimSecret or topUpToken it was claimed with returns the key", code: "REPLAY_REJECTED" };
    }

    const nowUnix = Math.floor(nowMs / 1000);
    let rail = "";
    let assetSymbol = "";
    let payer = isSolana ? "solana-payer" : "evm-payer";
    let usdCredited = 0;
    /** Set when someone other than the token's owner submitted the payment. */
    let submittedForPayerAt = 0;
    let deltaMicroUsdcToMetric = 0;
    let deltaLamportsToMetric = 0;
    let deltaNoflowersWeiToMetric = 0n;

    if (isSolana) {
      const solCandidates = selectSolanaReadCandidates(
        env,
        runtime,
        [{ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [canonicalTxId] }],
        nowMs
      );
      // Add final public mainnet fallback only when sovereign + Helius fail (never when neither is configured in tests)
      if (!ownedOnly(env, "solana") && solCandidates.length > 0 && !solCandidates.some((c) => c.url.includes("api.mainnet-beta.solana.com"))) {
        const hasRealOrigin = solCandidates.some((c) => !c.url.includes(".test") && !c.url.includes(".mock"));
        if (hasRealOrigin) {
          solCandidates.push({
            url: "https://api.mainnet-beta.solana.com",
            planeLabel: "solana-public-fallback",
            headers: { "content-type": "application/json", "user-agent": "holosol-x402/2" },
          });
        }
      }
      if (solCandidates.length === 0) {
        return { ok: false, status: 503, error: "Solana verification RPC unavailable" };
      }

      type SolanaTxReply = {
        result?: {
          blockTime?: number | null;
          meta?: {
            err?: unknown;
            preBalances?: number[];
            postBalances?: number[];
            loadedAddresses?: { writable?: string[]; readonly?: string[] };
            preTokenBalances?: Array<{ accountIndex?: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
            postTokenBalances?: Array<{ accountIndex?: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
          };
          transaction?: { message?: { accountKeys?: Array<string | { pubkey?: string; signer?: boolean }> } };
        } | null;
      };
      let txData: SolanaTxReply | null = null as SolanaTxReply | null;
      let lastSolErr = "Solana verification RPC error";
      for (const cand of solCandidates) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 5000);
        try {
          const txResp = await fetch(cand.url, {
            method: "POST",
            signal: ac.signal,
            headers: cand.headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "getTransaction",
              params: [canonicalTxId, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }],
            }),
          });
          if (!txResp.ok) {
            lastSolErr = `Solana verification RPC HTTP ${txResp.status}`;
            continue;
          }
          const parsed = (await txResp.json()) as SolanaTxReply & { error?: { code?: number; message?: string } };
          if (parsed?.error && !parsed.result) {
            lastSolErr = `Solana verification RPC error: ${redactSecrets(String(parsed.error.message ?? "rpc error"), cand.url)}`;
            continue;
          }
          txData = parsed;
          if (parsed?.result) break;
          // Result is null on this node; keep trying remaining candidates to avoid 1-slot lag false 404 (#838)
        } catch (err) {
          lastSolErr = `Solana verification RPC error: ${redactSecrets(err instanceof Error ? err.message : String(err), cand.url)}`;
        } finally {
          clearTimeout(timer);
        }
      }

      if (!txData) {
        return { ok: false, status: 502, error: lastSolErr };
      }

      if (!txData.result) {
        return { ok: false, status: 404, error: "Solana transaction not found or not yet confirmed" };
      }
      const meta = txData.result.meta;
      if (!meta || meta.err !== null) {
        return { ok: false, status: 400, error: "Solana transaction failed on-chain" };
      }
      const blockTime = txData.result.blockTime;
      if (typeof blockTime !== "number" || !Number.isFinite(blockTime)) {
        return { ok: false, status: 400, error: "Solana transaction missing blockTime; wait for confirmation" };
      }
      if (blockTime < CLAIM_LAUNCH_EPOCH_UNIX || nowUnix - blockTime > MAX_CLAIM_AGE_SECS) {
        return {
          ok: false,
          status: 400,
          error: "Solana transaction is outside the 7-day / post-launch claim window",
          code: "TX_TOO_OLD",
        };
      }

      if (signedByTreasury(env, txData.result.transaction?.message?.accountKeys)) {
        return { ok: false, status: 400, error: OWN_TRANSFER, code: "OWN_TRANSFER" };
      }
      const treasuries = acceptedSolTreasuries(env, blockTime);
      const staticKeys = (txData.result.transaction?.message?.accountKeys ?? []).map((k) =>
        typeof k === "string" ? k : String(k.pubkey ?? "")
      );
      const allKeys = [
        ...staticKeys,
        ...(meta.loadedAddresses?.writable ?? []),
        ...(meta.loadedAddresses?.readonly ?? []),
      ];
      payer = staticKeys[0] || "solana-payer";
      if (sentForPayer(meta, staticKeys[0])) submittedForPayerAt = blockTime;

      const solStables: Array<{ symbol: "USDC" | "USDT" | "USDG"; mint: string; ata: string; decimals: number }> = [
        { symbol: "USDC", mint: USDC_MAINNET_MINT, ata: TREASURY_USDC_ATA, decimals: 6 },
        { symbol: "USDT", mint: USDT_SOLANA_MINT, ata: TREASURY_USDT_ATA, decimals: 6 },
        { symbol: "USDG", mint: USDG_SOLANA_MINT, ata: TREASURY_USDG_ATA, decimals: 6 },
      ];

      const matchedParts: string[] = [];
      for (const st of solStables) {
        const matchBal = (b: { accountIndex?: number; owner?: string; mint?: string }) =>
          b.mint === st.mint &&
          (b.owner
            ? treasuries.includes(b.owner)
            : treasuries.includes(env.TREASURY_SOL) && typeof b.accountIndex === "number" && allKeys[b.accountIndex] === st.ata);
        const pre = (meta.preTokenBalances ?? [])
          .filter(matchBal)
          .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
        const post = (meta.postTokenBalances ?? [])
          .filter(matchBal)
          .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
        const delta = post - pre;
        if (delta > 0n) {
          const usd = bigIntToDecimalNumber(delta, st.decimals);
          usdCredited += usd;
          matchedParts.push(st.symbol);
          if (st.symbol === "USDC") deltaMicroUsdcToMetric += Number(delta);
        }
      }

      // Also accept toroSOL (Token-2022, 9 dec; post - pre handles 5% T22 transfer fee accurately)
      const matchToroSol = (b: { owner?: string; mint?: string }) =>
        b.mint === TOROSOL_MINT && treasuries.includes(b.owner ?? "");
      const preToro = (meta.preTokenBalances ?? [])
        .filter(matchToroSol)
        .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
      const postToro = (meta.postTokenBalances ?? [])
        .filter(matchToroSol)
        .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
      const deltaToro = postToro - preToro;
      if (deltaToro > 0n) {
        const solUsd = await getNativeSpotUsdPrice("SOL", nowMs);
        const toroSolNavInSol = 3.285;
        usdCredited += bigIntToDecimalNumber(deltaToro, 9) * toroSolNavInSol * solUsd;
        matchedParts.push("toroSOL");
      }

      const deltaLamports = treasuries.reduce((sum, owner) => {
        const i = allKeys.indexOf(owner);
        return i < 0 ? sum : sum + (meta.postBalances?.[i] ?? 0) - (meta.preBalances?.[i] ?? 0);
      }, 0);
      if (deltaLamports > 0) {
        const solUsd = await getNativeSpotUsdPrice("SOL", nowMs);
        usdCredited += (deltaLamports / 1e9) * solUsd;
        deltaLamportsToMetric += deltaLamports;
        matchedParts.push("SOL");
      }

      if (matchedParts.length === 0 || usdCredited <= 0) {
        return {
          ok: false,
          status: 400,
          error: "no verified USDC, USDT, USDG, or native SOL transfer to Holosol treasury found in txSig",
          treasurySol: env.TREASURY_SOL,
          treasuryUsdcAta: TREASURY_USDC_ATA,
          treasuryUsdtAta: TREASURY_USDT_ATA,
          treasuryUsdgAta: TREASURY_USDG_ATA,
        };
      }
      assetSymbol = matchedParts.join("+");
      rail = matchedParts.map((s) => s.toLowerCase()).join("+");
    } else {
      const cfg = EVM_CLAIM_CHAINS[canonicalChain];
      const primaryUrl = canonicalChain === "elysium" ? env.ELYSIUM_RPC : DEFAULT_EVM_UPSTREAMS[canonicalChain];
      const evmCandidates = selectEvmReadCandidates(
        env,
        runtime,
        canonicalChain,
        primaryUrl,
        `evm-${canonicalChain}`,
        nowMs
      );
      if (!cfg || evmCandidates.length === 0) {
        return { ok: false, status: 503, error: `EVM RPC unavailable for chain '${canonicalChain}'` };
      }
      const payToEvm = (env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT).toLowerCase();

      type EvmReceipt = {
        status?: string;
        blockNumber?: string;
        from?: string;
        to?: string | null;
        logs?: Array<{ address?: string; topics?: string[]; data?: string }>;
      };
      type EvmTxObj = { from?: string; to?: string | null; value?: string };

      let workingCand = evmCandidates[0];
      let receipt: EvmReceipt | null | undefined = undefined;
      let txObj: EvmTxObj | null | undefined = undefined;
      let lastRpcErr = "EVM verification RPC error";

      for (const cand of evmCandidates) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), cand.evmShardKey ? 3500 : 5000);
        try {
          // Single JSON-RPC batch cuts RPC pressure in half and avoids 429s on public EVM nodes
          const batchResp = await fetch(cand.url, {
            method: "POST",
            signal: ac.signal,
            headers: { ...cand.headers, accept: "application/json" },
            body: JSON.stringify([
              { jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [canonicalTxId] },
              { jsonrpc: "2.0", id: 2, method: "eth_getTransactionByHash", params: [canonicalTxId] },
            ]),
          });
          if (!batchResp.ok) {
            lastRpcErr = `EVM verification RPC HTTP ${batchResp.status}`;
            continue;
          }
          const batchJson = (await batchResp.json()) as unknown;
          if (Array.isArray(batchJson)) {
            const rItem = batchJson.find((x) => x && typeof x === "object" && (x as { id?: number }).id === 1) as { result?: EvmReceipt | null; error?: unknown } | undefined;
            const tItem = batchJson.find((x) => x && typeof x === "object" && (x as { id?: number }).id === 2) as { result?: EvmTxObj | null; error?: unknown } | undefined;
            if (rItem?.error && !rItem.result) {
              lastRpcErr = "EVM RPC returned error on receipt lookup";
              continue;
            }
            workingCand = cand;
            receipt = rItem?.result ?? null;
            txObj = tItem?.result ?? null;
            if (receipt) break;
            // Receipt is null on this node; try remaining candidates before returning 404 (prevents 1-block lag race #838)
            continue;
          }
          // Fallback if a single-call mock or node doesn't support JSON-RPC batch arrays
          const [rResp, tResp] = await Promise.all([
            fetch(cand.url, {
              method: "POST",
              signal: ac.signal,
              headers: cand.headers,
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [canonicalTxId] }),
            }),
            fetch(cand.url, {
              method: "POST",
              signal: ac.signal,
              headers: cand.headers,
              body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_getTransactionByHash", params: [canonicalTxId] }),
            }),
          ]);
          if (!rResp.ok || !tResp.ok) {
            lastRpcErr = `EVM verification RPC HTTP ${!rResp.ok ? rResp.status : tResp.status}`;
            continue;
          }
          receipt = ((await rResp.json()) as { result?: EvmReceipt | null }).result ?? null;
          txObj = ((await tResp.json()) as { result?: EvmTxObj | null }).result ?? null;
          workingCand = cand;
          if (receipt) break;
        } catch (err) {
          lastRpcErr = `EVM verification RPC error: ${redactSecrets(err instanceof Error ? err.message : String(err), cand.url)}`;
        } finally {
          clearTimeout(timer);
        }
      }

      if (receipt === undefined) {
        return { ok: false, status: 502, error: lastRpcErr };
      }
      if (!receipt) {
        return { ok: false, status: 404, error: `EVM transaction not found or not yet confirmed on ${canonicalChain}` };
      }
      if (String(receipt.status ?? "").toLowerCase() !== "0x1") {
        return { ok: false, status: 400, error: "EVM transaction reverted or failed on-chain (status != 0x1)" };
      }

      // Enforce post-launch + max-age block timestamp cutoff (prevents historical tx scraping & >90d replay)
      if (!receipt.blockNumber || !/^0x[0-9a-fA-F]+$/.test(receipt.blockNumber)) {
        return { ok: false, status: 400, error: "EVM transaction receipt missing blockNumber" };
      }
      let blockTsUnix = -1;
      let blockLookupSucceeded = false;
      const blkCands = [workingCand, ...evmCandidates.filter((c) => c.url !== workingCand.url)];
      for (const blkCand of blkCands) {
        const acBlk = new AbortController();
        const blkTimer = setTimeout(() => acBlk.abort(), 4500);
        try {
          const blkResp = await fetch(blkCand.url, {
            method: "POST",
            signal: acBlk.signal,
            headers: blkCand.headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "eth_getBlockByNumber", params: [receipt.blockNumber, false] }),
          });
          if (blkResp.ok) {
            const blkJson = (await blkResp.json()) as { result?: { timestamp?: string } | null };
            const tsHex = blkJson.result?.timestamp;
            if (typeof tsHex === "string" && /^0x[0-9a-fA-F]+$/.test(tsHex)) {
              blockTsUnix = Number(BigInt(tsHex));
              blockLookupSucceeded = true;
              break;
            }
          }
        } catch {
          // try next candidate
        } finally {
          clearTimeout(blkTimer);
        }
      }
      if (!blockLookupSucceeded) {
        return { ok: false, status: 502, error: `EVM verification RPC failed fetching block timestamp for ${receipt.blockNumber}` };
      }
      if (!Number.isFinite(blockTsUnix) || blockTsUnix < CLAIM_LAUNCH_EPOCH_UNIX || nowUnix - blockTsUnix > MAX_CLAIM_AGE_SECS) {
        return {
          ok: false,
          status: 400,
          error: "EVM transaction block timestamp is missing or outside the 7-day / post-launch claim window",
          code: "TX_TOO_OLD",
        };
      }

      payer = String(txObj?.from ?? receipt.from ?? "evm-payer");

      const allowedTokens = new Map<string, ClaimTokenSpec>();
      for (const t of cfg.tokens) {
        allowedTokens.set(t.address.toLowerCase(), t);
      }
      if (canonicalChain === "elysium" && env.NOFLOWERS_CA) {
        allowedTokens.set(env.NOFLOWERS_CA.toLowerCase(), {
          symbol: "NOFLOWERS",
          address: env.NOFLOWERS_CA,
          decimals: 18,
        });
      }

      const matchedParts: string[] = [];
      const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
      for (const log of logs) {
        const addr = String(log.address ?? "").toLowerCase();
        const spec = allowedTokens.get(addr);
        if (!spec) continue;
        if (
          !Array.isArray(log.topics) ||
          log.topics.length !== 3 ||
          String(log.topics[0] ?? "").toLowerCase() !== ERC20_TRANSFER_TOPIC0
        ) {
          continue;
        }
        const topicFrom = String(log.topics[1] ?? "").toLowerCase();
        const topicTo = String(log.topics[2] ?? "").toLowerCase();
        if (!/^0x0{24}[0-9a-f]{40}$/.test(topicFrom) || !/^0x0{24}[0-9a-f]{40}$/.test(topicTo)) continue;
        const fromAddr = `0x${topicFrom.slice(-40)}`;
        const toAddr = `0x${topicTo.slice(-40)}`;
        if (toAddr !== payToEvm || fromAddr === payToEvm) continue;

        const amt = parseHexBigIntStrict(log.data);
        if (amt <= 0n) continue;
        if (fromAddr !== String(receipt.from ?? txObj?.from ?? "").toLowerCase()) submittedForPayerAt = blockTsUnix;

        if (spec.symbol === "NOFLOWERS") {
          usdCredited += Number(amt) / NOFLOWERS_WEI_PER_USD;
          deltaNoflowersWeiToMetric += amt;
        } else {
          const usd = bigIntToDecimalNumber(amt, spec.decimals);
          usdCredited += usd;
          if (spec.symbol === "USDC") deltaMicroUsdcToMetric += Math.round(usd * 1_000_000);
        }
        if (!matchedParts.includes(spec.symbol)) matchedParts.push(spec.symbol);
      }

      if (txObj && typeof txObj.to === "string" && txObj.to.toLowerCase() === payToEvm && String(txObj.from ?? "").toLowerCase() !== payToEvm) {
        const valWei = parseHexBigIntStrict(txObj.value);
        if (valWei > 0n) {
          const nativeSpot = await getNativeSpotUsdPrice(cfg.nativeSymbol, nowMs);
          const nativeUnits = bigIntToDecimalNumber(valWei, 18);
          const nativeUsd = nativeUnits * nativeSpot;
          if (nativeUsd > 0) {
            usdCredited += nativeUsd;
            if (!matchedParts.includes(cfg.nativeSymbol)) matchedParts.push(cfg.nativeSymbol);
          }
        }
      }

      if (matchedParts.length === 0 || usdCredited <= 0) {
        return {
          ok: false,
          status: 400,
          error: `no verified native ${cfg.nativeSymbol} or allowlisted ERC-20 (USDC/USDT/USDG${canonicalChain === "elysium" ? "/NOFLOWERS" : ""}) transfer to Holosol EVM treasury found on ${canonicalChain}`,
          treasuryEvm: env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT,
        };
      }
      assetSymbol = matchedParts.join("+");
      rail = `${canonicalChain}:${matchedParts.map((s) => s.toLowerCase()).join("+")}`;
    }

    // A payment service submits the transaction, then tells us. Until then the
    // payment may be buying a call, and must not buy credits as well. After that
    // a payer whose call never arrived can still claim it.
    if (submittedForPayerAt && nowUnix - submittedForPayerAt < FACILITATED_CLAIM_WAIT_SECS) {
      return {
        ok: false, status: 503, code: "PAYMENT_SETTLING",
        error: `${PAYMENT_SETTLING} Claim it again in two minutes. Do not pay again.`,
      };
    }

    const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr, 0, false, nowMs);
    const creditsMinted = Math.floor(usdCredited / pricing.liveUsdPerCredit);
    if (creditsMinted < 1) {
      return {
        ok: false,
        status: 400,
        error: `deposit $${usdCredited.toFixed(6)} is below 1-credit minimum ($${pricing.liveUsdPerCredit.toFixed(6)})`,
        code: "BELOW_ONE_CREDIT",
      };
    }

    let session: SessionLedgerEntry;
    let wasTrialSession = false;
    let creditsGranted = creditsMinted;
    const receipt = {
      txId: canonicalTxId, txSig: canonicalTxId, txHash: canonicalTxId, chain: canonicalChain, rail, assetSymbol, payer,
      usdCredited: Number(usdCredited.toFixed(6)), liveUsdPerCredit: pricing.liveUsdPerCredit,
      sessionTtlSecs: SESSION_KV_TTL_SECS, ttlDays: PREPAID_KEY_TTL_DAYS,
    };
    if (env.FUNNEL_DO) {
      wasTrialSession = isFreeTrialSession(existingSession);
      const token = claimToken || `hs_${crypto.randomUUID().replace(/-/g, "")}`;
      const credit = await creditTransaction(env, runtime, canonicalChain, canonicalTxId, {
        token, proven, credits: creditsMinted, usd: usdCredited, receipt,
        create: { token, payer, credits: 0, createdAtMs: nowMs, updatedAtMs: nowMs, rail, sourceChain: canonicalChain },
        lock: { claimedAtMs: nowMs, chain: canonicalChain, rail, usdCredited, creditsMinted },
      });
      if (!credit.ok) {
        return credit.reason === "unavailable"
          ? { ok: false, status: 503, code: "CLAIM_STORE_UNAVAILABLE", ...(credit.pendingToken
              ? { error: "Payment records are unavailable. Save pendingToken, then retry the same transaction. Do not pay again. If the retry says it was already claimed, pendingToken holds your credits.", pendingToken: credit.pendingToken }
              : { error: "Payment records are unavailable. Retry the same transaction. Do not pay again." }) }
          : credit.reason === "busy"
            ? { ok: false, status: 409, error: "tx claim already in progress", code: "REPLAY_IN_FLIGHT" }
            : { ok: false, status: 409, error: "tx already claimed; only the claimSecret or topUpToken it was claimed with returns the key", code: "REPLAY_REJECTED" };
      }
      session = credit.session;
      creditsGranted = credit.credited;
      if (!credit.applied) {
        return {
          ok: true, ...receipt, idempotent: true, creditsMinted: creditsGranted, creditsRemaining: session.credits,
          token: session.token, ...buildSessionUrls(session.token, (input.origin ?? "https://holosol.xyz").replace(/\/$/, "")),
          topUpEndpoint: "https://holosol.xyz/x402/claim", note: "Already credited to this key.",
        };
      }
    } else {
      // Fail-closed replay lock in KV BEFORE minting session credits
      const locked = await lockClaimedTxInKv(
        env,
        runtime,
        canonicalChain,
        canonicalTxId,
        { claimedAtMs: nowMs, chain: canonicalChain, rail, usdCredited, creditsMinted },
        true
      );
      if (!locked) {
        return { ok: false, status: 503, error: "failed to persist replay lock; retry shortly", code: "REPLAY_LOCK_FAILED" };
      }

      if (existingSession) {
        wasTrialSession = Boolean(
          existingSession.isTrial === true ||
            (existingSession.isTrial !== false && existingSession.token.startsWith("hs_trial_"))
        );
        existingSession.credits += creditsMinted;
        existingSession.usdDeposited = Number(((existingSession.usdDeposited ?? 0) + usdCredited).toFixed(6));
        if (wasTrialSession) {
          existingSession.isTrial = false;
          delete existingSession.expiresAtMs;
          existingSession.rail = rail;
          existingSession.sourceChain = canonicalChain;
        }
        session = existingSession;
      } else {
        const token = `hs_${crypto.randomUUID().replace(/-/g, "")}`;
        session = {
          token,
          payer,
          credits: creditsMinted,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          rail,
          usdDeposited: Number(usdCredited.toFixed(6)),
        };
        if (runtime.sessions.size >= 2000) {
          const oldest = runtime.sessions.keys().next().value;
          if (oldest) runtime.sessions.delete(oldest);
        }
        runtime.sessions.set(token, session);
      }
      await saveSessionToKv(env, session);

    }
    await recordTrialConversionIfApplicable(env, runtime, {
      topUpToken: wasTrialSession ? session.token : undefined,
      request: input.request,
    });

    if (deltaMicroUsdcToMetric > 0) runtime.metrics.usdcMicroSettled += deltaMicroUsdcToMetric;
    if (deltaLamportsToMetric > 0) runtime.metrics.solLamportsSettled += deltaLamportsToMetric;
    if (deltaNoflowersWeiToMetric > 0n) runtime.metrics.noflowersWeiSettled += deltaNoflowersWeiToMetric;
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.settledRevenueUsd += usdCredited;
    const bucket = input.request ? classifyCaller(input.request, env, payer).bucket : "external";
    recordBucketPaid(runtime, bucket, 0, usdCredited, nowMs);

    const origin = (input.origin ?? "https://holosol.xyz").replace(/\/$/, "");
    const { rpcUrl, evmUrls } = buildSessionUrls(session.token, origin);

    return {
      ok: true,
      txId: canonicalTxId,
      txSig: canonicalTxId,
      txHash: canonicalTxId,
      chain: canonicalChain,
      rail,
      assetSymbol,
      payer,
      usdCredited: Number(usdCredited.toFixed(6)),
      liveUsdPerCredit: pricing.liveUsdPerCredit,
      creditsMinted: creditsGranted,
      creditsRemaining: session.credits,
      token: session.token,
      rpcUrl,
      evmUrls,
      sessionTtlSecs: SESSION_KV_TTL_SECS,
      ttlDays: PREPAID_KEY_TTL_DAYS,
      topUpEndpoint: `${origin}/x402/claim`,
      note: "One universal session token works across Solana (rpcUrl) AND all 13 EVM chains (evmUrls[chain]) in unmodified web3.js, viem, ethers, MetaMask, Rabby, solana-cli, or cast. Zero x402 SDK required.",
    };
  } finally {
    runtime.inflightClaims.delete(replayKey);
  }
}

export const claimSolanaSession = claimSession;

export async function handleClaimPost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr = HELIUS_EDGE_BURN_USD_PER_HR,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<Response> {
  const cors = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  };
  const reqUrl = new URL(request.url);
  let body: Record<string, unknown> = {};
  if (request.body !== null || !(reqUrl.searchParams.has("txSig") || reqUrl.searchParams.has("txHash"))) {
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return new Response(JSON.stringify({ ok: false, error: "JSON object body required" }), { status: 400, headers: cors });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return new Response(JSON.stringify({ ok: false, error: "invalid JSON body" }), { status: 400, headers: cors });
    }
  }

  const rawChainField = body.chain ?? body.network ?? body.chainId ?? reqUrl.searchParams.get("chain") ?? undefined;
  const rawTxField = [
    body.txSignature, body.tx_signature, body.sig, body.txId, body.txHash, body.txSig, body.signature,
    body.tx, body.hash, body.tx_hash, body.tx_sig, body.txid, body.transaction,
    reqUrl.searchParams.get("txSig"), reqUrl.searchParams.get("txHash"),
  ].find((value): value is string => typeof value === "string");
  const extracted = extractTxAndChainFromInput(rawTxField);
  const explicitChain = rawChainField !== undefined && rawChainField !== null && String(rawChainField).trim() !== ""
    ? String(rawChainField)
    : undefined;
  // Clear error when caller sends a 0x EVM txHash without specifying which EVM chain
  if (!explicitChain && !extracted.inferredChain && extracted.txId && /^0x[0-9a-fA-F]{64}$/.test(extracted.txId)) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "EVM txHash requires 'chain' (e.g. \"base\", \"ethereum\", \"arbitrum\", \"optimism\", \"polygon\", \"avalanche\", \"bnb\", \"monad\", \"sei\", \"xlayer\", \"hyperevm\", \"elysium\", \"robinhood\")",
      }),
      { status: 400, headers: cors }
    );
  }
  const resolvedChain = explicitChain ?? extracted.inferredChain ?? "solana";

  const origin = new URL(request.url).origin;
  const isHexTx = Boolean(extracted.txId && /^0x[0-9a-fA-F]{64}$/.test(extracted.txId));
  const res = await claimSession(env, runtime, activeBurnUsdPerHr, {
    chain: resolvedChain,
    txHash: isHexTx ? extracted.txId : undefined,
    txSig: extracted.txId,
    topUpToken: typeof body.topUpToken === "string" ? body.topUpToken : undefined,
    claimSecret: body.claimSecret === undefined ? undefined : String(body.claimSecret),
    origin,
    request,
  });

  if (!res.ok) {
    return new Response(JSON.stringify(res), { status: res.status, headers: cors });
  }
  const persistP = persistTelemetryToKv(env, runtime, true);
  if (waitUntil) waitUntil(persistP);
  const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr);
  return new Response(
    JSON.stringify({ ...res, wares: getRuntimeWaresFor402(runtime, pricing) }, null, 2),
    {
      status: 200,
      headers: {
        ...cors,
        "x-holosol-arena": "https://holosol.xyz/api/x402/arena",
        "x-holosol-wares": "https://holosol.xyz/api/x402/wares.json",
        "x-holosol-top-ev": getRuntimeTopEvHeader(runtime, pricing),
      },
    }
  );
}

export function handleClaimInfoGet(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr = HELIUS_EDGE_BURN_USD_PER_HR,
  request?: Request
): Response {
  const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr);
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const accept = (request?.headers.get("accept") ?? "").toLowerCase();
  if (accept.includes("text/html") && !accept.includes("application/json")) {
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Holosol 1-Tap Wallet Unlock (/x402/claim)</title>
<meta property="og:title" content="Holosol 1-Tap 14-Chain RPC Unlock"/>
<meta property="og:image" content="https://holosol.xyz/og.svg"/>
<meta name="twitter:card" content="summary_large_image"/>
<style>
:root{--bg:#06090f;--card:#0e1522;--b:#1f2e48;--g:#45f59c;--c:#38bdf8;--y:#ffd166;--t:#edf3fc;--m:#8ca1bf}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--t);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.w{max-width:740px;margin:0 auto}.h{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.pill{background:#0b261c;border:1px solid #1e6b4a;color:var(--g);padding:4px 10px;border-radius:99px;font-size:11.5px;font-weight:700;text-decoration:none}
.sync{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:12px;font-size:11px}
.card{background:var(--card);border:1px solid var(--b);border-radius:12px;padding:14px;margin-bottom:12px}
.k{font-size:11px;color:var(--m);text-transform:uppercase;letter-spacing:.06em}.v{font-size:12.5px;word-break:break-all;margin:4px 0 8px;color:var(--t)}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
input,select{background:#070c14;border:1px solid var(--b);color:var(--t);padding:10px;border-radius:8px;font-family:inherit;font-size:13px}
input{flex:1;min-width:200px}
.btn{background:linear-gradient(90deg,#1fd97d,#25b8f5);color:#041219;border:0;padding:12px 18px;border-radius:9px;font-weight:900;font-size:14px;cursor:pointer;font-family:inherit}
.btn2{background:#102238;color:var(--c);border:1px solid #1e4b5a;padding:10px 14px;border-radius:9px;font-weight:800;font-size:12.5px;cursor:pointer;font-family:inherit}
.mini{background:#122036;color:var(--c);border:1px solid var(--b);padding:5px 9px;border-radius:6px;cursor:pointer;font-size:11px;font-family:inherit}
.out{background:#05080e;border:1px solid #1e6b4a;border-radius:8px;padding:10px;font-size:12px;white-space:pre-wrap;word-break:break-all;margin-top:10px;display:none}
.note{font-size:11px;color:var(--m);margin-top:6px}
details summary{cursor:pointer;color:var(--m);font-size:11.5px;font-weight:700}
.wm-bg{display:none;position:fixed;inset:0;background:rgba(4,7,14,.84);z-index:9999;align-items:center;justify-content:center;padding:12px}
.wm-bg.open{display:flex}
.wm-box{background:#0e1522;border:1px solid #253857;border-radius:12px;width:100%;max-width:360px;padding:14px}
.wm-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-weight:900;font-size:13px;text-transform:uppercase}
.wm-list{display:flex;flex-direction:column;gap:7px;max-height:60vh;overflow-y:auto}
.wm-btn{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;background:#08101c;border:1px solid #1f2e48;border-radius:8px;padding:9px 11px;color:var(--t);font:800 12px inherit;cursor:pointer;text-decoration:none;text-align:left}
.wm-btn:hover{border-color:var(--g);background:#0c1e1a}
.wm-l{display:flex;align-items:center;gap:8px}
.wm-ico{width:20px;height:20px;border-radius:5px;object-fit:contain;background:#132238;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:900;color:var(--g)}
.wm-ft{margin-top:10px;display:flex;justify-content:space-between;align-items:center;font-size:10.5px;color:var(--m)}
@keyframes ssePulse{0%{box-shadow:0 0 0 0 rgba(69,245,156,.65);border-color:#45f59c}100%{box-shadow:0 0 0 8px rgba(69,245,156,0)}}
@keyframes chipIn{0%{opacity:0;transform:translateX(-8px) scale(.95);border-color:#45f59c}100%{opacity:1;transform:translateX(0) scale(1)}}
.flash{animation:ssePulse 420ms ease-out}
.tape{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;font-size:11px}
.tape:empty{display:none}
.chip{background:#0b1929;border:1px solid #1e3b5c;color:#c7e5ff;padding:3px 8px;border-radius:99px;text-decoration:none;font-weight:700}
.chip.new{animation:chipIn 500ms cubic-bezier(.22,1,.36,1);border-color:#45f59c;color:#c2ffe1}
.btn,.btn2{transition:transform 80ms ease,box-shadow 180ms ease}
.btn:active,.btn2:active{transform:scale(.96)}
</style>
</head>
<body>
<div class="w">
  <div class="h">
    <div><strong style="font-size:19px;color:var(--g)">HOLOSOL 1-TAP WALLET UNLOCK</strong><div class="note">14 chains · $0.01 = 200 cr (100 reads) · 0 signup · 0 custody</div></div>
    <span class="pill">$${pricing.effectiveCostPer1k.toFixed(2)} / 1k LIVE</span>
  </div>
  <div class="sync" id="sync-strip">
    <span class="pill" id="sync-slot">SLOT #${runtime.liveFeedback.slot.toLocaleString()}</span>
    <span class="pill" id="sync-3w">3-WAY SYNC: ${runtime.liveFeedback.originsLive}/${runtime.liveFeedback.originsCount}</span>
    <a class="pill" href="/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D" target="_blank" rel="noopener">HX402 TERMS</a>
    <a class="pill" href="/pricing">PREPAID USDC KEYS</a>
    <a class="pill" href="/pulse">PULSE LIVE -&gt;</a>
    <button class="mini" id="share-btn" type="button">SHARE FLEX</button>
  </div>
  <div class="tape" id="claim-play-tape"></div>
  <div class="card">
    <div class="k">1-Tap Browser Wallet Connect + Sign + Auto-Claim (Solana or Base)</div>
    <div class="row" style="margin-top:10px">
      <button class="btn" id="sol-unlock-btn" type="button">UNLOCK $0.01 SOL (WALLET) -&gt;</button>
      <button class="btn2" id="evm-unlock-btn" type="button">UNLOCK $0.01 BASE ETH</button>
      <button class="pill" id="w-status" type="button" style="display:none;cursor:pointer" title="Switch or disconnect wallet"></button>
    </div>
    <div class="note">Solana treasury ${env.TREASURY_SOL.slice(0, 8)}.. · EVM ${payToEvm.slice(0, 10)}.. · Pre-simulated · Non-custodial · Auto-mints universal /s/&lt;token&gt;</div>
    <div id="w-out" class="out"></div>
  </div>
  <div class="card">
    <details>
      <summary>Already sent on-chain? Paste tx hash or explorer URL</summary>
      <div class="v" style="margin-top:8px">Solana: <strong>${env.TREASURY_SOL}</strong> <button class="mini" type="button" onclick="cp('${env.TREASURY_SOL}',this)">COPY</button></div>
      <div class="v">EVM (13 chains): <strong>${payToEvm}</strong> <button class="mini" type="button" onclick="cp('${payToEvm}',this)">COPY</button></div>
      <div class="row" style="margin-top:8px">
        <select id="ch">
          <option value="solana">solana</option><option value="base">base</option><option value="ethereum">ethereum</option>
          <option value="arbitrum">arbitrum</option><option value="optimism">optimism</option><option value="polygon">polygon</option>
          <option value="avalanche">avalanche</option><option value="bnb">bnb</option><option value="monad">monad</option>
          <option value="sei">sei</option><option value="xlayer">xlayer</option><option value="hyperevm">hyperevm</option>
          <option value="elysium">elysium</option><option value="robinhood">robinhood</option>
        </select>
        <input id="tx" placeholder="Paste tx signature, 0x hash, or explorer URL"/>
        <button class="btn2" id="go" type="button">CLAIM -&gt;</button>
      </div>
      <div id="out" class="out"></div>
    </details>
  </div>
</div>
<script>
function cp(t,b){if(navigator.clipboard)navigator.clipboard.writeText(t);b.textContent='COPIED';setTimeout(function(){b.textContent='COPY'},1200);}
function beacon(kind,txSig){var src=(typeof navigator!=='undefined'&&navigator.webdriver)?'house':'outside';fetch('/pulse/api/ingest',{method:'POST',keepalive:true,headers:{'content-type':'application/json'},body:JSON.stringify({origin:'https://holosol.xyz',kind:kind,txSig:txSig||'',source:src})}).catch(function(){});}
document.getElementById('share-btn').onclick=function(){
  var txt='Just unlocked 14-chain SuperRPC on https://holosol.xyz ($${pricing.effectiveCostPer1k.toFixed(2)}/1k, 0 signup, live pulse: https://holosol.xyz/pulse)';
  if(navigator.clipboard)navigator.clipboard.writeText(txt);
  this.textContent='COPIED FLEX!';var el=this;setTimeout(function(){el.textContent='SHARE FLEX'},1500);
  beacon('ui_cta','');
};
function b64ToBytes(b64){var bin=atob(b64),out=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out;}
function u8ToB58(bytes){var A='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',d=[0];for(var i=0;i<bytes.length;i++){var c=bytes[i];for(var j=0;j<d.length;j++){c+=d[j]<<8;d[j]=c%58;c=(c/58)|0;}while(c>0){d.push(c%58);c=(c/58)|0;}}var s='';for(var k=0;k<bytes.length&&bytes[k]===0;k++)s+='1';for(var m=d.length-1;m>=0;m--)s+=A[d[m]];return s;}
function escHtml(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
var stdSol=[],eip6963=[],connectedKind='';
function regStd(w){if(!w||!w.name||!w.features||!w.features['standard:connect']||!w.features['solana:signAndSendTransaction'])return;var k=String(w.name).toLowerCase();for(var i=0;i<stdSol.length;i++)if(String(stdSol[i].name).toLowerCase()===k)return;stdSol.push(w);}
try{if(Array.isArray(navigator.wallets))for(var i=0;i<navigator.wallets.length;i++)regStd(navigator.wallets[i]);window.addEventListener('wallet-standard:register-wallet',function(ev){if(ev&&typeof ev.detail==='function'){try{ev.detail({register:function(){for(var a=0;a<arguments.length;a++)regStd(arguments[a]);}});}catch(_){}}});window.dispatchEvent(new CustomEvent('wallet-standard:app-ready',{detail:{register:function(){for(var a=0;a<arguments.length;a++)regStd(arguments[a]);}}}));}catch(_){}
function regEip(d){if(!d||!d.info||!d.provider)return;var id=String(d.info.rdns||d.info.name||'').toLowerCase();if(!id)return;for(var i=0;i<eip6963.length;i++)if(eip6963[i].id===id)return;eip6963.push({id:id,kind:'evm',name:String(d.info.name||id),icon:typeof d.info.icon==='string'?d.info.icon:'',provider:d.provider});}
try{window.addEventListener('eip6963:announceProvider',function(ev){if(ev&&ev.detail)regEip(ev.detail);});window.dispatchEvent(new Event('eip6963:requestProvider'));}catch(_){}
function getSolWallets(){
  var out=[],sn={},sr=[];
  function add(x){var k=String(x.name||'').toLowerCase();if(!k||sn[k])return;if(x.provider&&sr.indexOf(x.provider)!==-1)return;sn[k]=true;if(x.provider)sr.push(x.provider);out.push(x);}
  for(var i=0;i<stdSol.length;i++){var w=stdSol[i];add({id:'std:'+String(w.name).toLowerCase(),kind:'solana',isStd:true,name:String(w.name),icon:typeof w.icon==='string'?w.icon:'',wallet:w,provider:w});}
  var leg=[
    {name:'Backpack',p:window.backpack&&window.backpack.solana?window.backpack.solana:(window.xnft&&window.xnft.solana?window.xnft.solana:null)},
    {name:'Brave Wallet',p:window.braveSolana||null},
    {name:'Coinbase Wallet',p:window.coinbaseSolana||null},
    {name:'Glow',p:window.glowSolana||null},
    {name:'OKX Wallet',p:window.okxwallet&&window.okxwallet.solana?window.okxwallet.solana:null},
    {name:'Phantom',p:window.phantom&&window.phantom.solana?window.phantom.solana:null},
    {name:'Solflare',p:window.solflare||null}
  ];
  for(var j=0;j<leg.length;j++)if(leg[j].p&&typeof leg[j].p.connect==='function')add({id:'sol:'+leg[j].name.toLowerCase(),kind:'solana',isStd:false,name:leg[j].name,icon:'',provider:leg[j].p});
  if(window.solana&&typeof window.solana.connect==='function'&&sr.indexOf(window.solana)===-1){var gn=window.solana.isBackpack?'Backpack':window.solana.isSolflare?'Solflare':window.solana.isBraveWallet?'Brave Wallet':window.solana.isCoinbaseWallet?'Coinbase Wallet':window.solana.isPhantom?'Phantom':'Solana Wallet';add({id:'sol:'+gn.toLowerCase(),kind:'solana',isStd:false,name:gn,icon:'',provider:window.solana});}
  return out;
}
function getEvmWallets(){
  var out=eip6963.slice(),sr=out.map(function(x){return x.provider;}),sn={};
  for(var i=0;i<out.length;i++)sn[out[i].name.toLowerCase()]=true;
  var eth=window.ethereum,list=eth&&Array.isArray(eth.providers)&&eth.providers.length?eth.providers:(eth?[eth]:[]);
  for(var j=0;j<list.length;j++){var p=list[j];if(!p||typeof p.request!=='function'||sr.indexOf(p)!==-1)continue;var nm=p.isRabby?'Rabby Wallet':p.isCoinbaseWallet?'Coinbase Wallet':p.isBraveWallet?'Brave Wallet':p.isBackpack?'Backpack EVM':p.isOkxWallet?'OKX Wallet':p.isRainbow?'Rainbow':p.isPhantom?'Phantom EVM':p.isMetaMask?'MetaMask':'EVM Wallet';if(sn[nm.toLowerCase()])continue;sn[nm.toLowerCase()]=true;sr.push(p);out.push({id:'evm:'+nm.toLowerCase(),kind:'evm',name:nm,icon:'',provider:p});}
  return out;
}
function closeWm(){var m=document.getElementById('holo-wallet-modal');if(m)m.classList.remove('open');}
function openWm(title,wallets,kind,onPick){
  var m=document.getElementById('holo-wallet-modal');
  if(!m){
    m=document.createElement('div');m.id='holo-wallet-modal';m.className='wm-bg';m.setAttribute('role','dialog');m.setAttribute('aria-modal','true');
    m.innerHTML='<div class="wm-box"><div class="wm-top"><span id="wm-t"></span><button class="mini" id="wm-x" type="button">X</button></div><div class="wm-list" id="wm-l"></div><div class="wm-ft"><span>Wallet Standard + EIP-6963</span><button class="mini" id="wm-d" type="button" style="display:none">Disconnect</button></div></div>';
    document.body.appendChild(m);
    m.onclick=function(ev){if(ev.target===m)closeWm();};
    document.getElementById('wm-x').onclick=closeWm;
    document.getElementById('wm-d').onclick=function(){try{localStorage.removeItem('holosol_sol_wallet');localStorage.removeItem('holosol_evm_wallet');}catch(_){}connectedKind='';var ws=document.getElementById('w-status');ws.style.display='none';ws.textContent='';closeWm();};
    document.addEventListener('keydown',function(ev){if(ev.key==='Escape')closeWm();});
  }
  document.getElementById('wm-t').textContent=title;
  document.getElementById('wm-d').style.display=connectedKind?'inline-block':'none';
  var l=document.getElementById('wm-l');l.innerHTML='';
  if(wallets.length>0){
    for(var i=0;i<wallets.length;i++)(function(w){
      var b=document.createElement('button');b.type='button';b.className='wm-btn';b.setAttribute('data-wallet-name',w.name);b.setAttribute('data-wallet-kind',w.kind);
      var ic=w.icon?'<img class="wm-ico" src="'+escHtml(w.icon)+'" alt=""/>':'<span class="wm-ico">'+escHtml(w.name.slice(0,2).toUpperCase())+'</span>';
      b.innerHTML='<span class="wm-l">'+ic+'<span>'+escHtml(w.name)+'</span></span><span class="pill">'+(w.kind==='evm'?'EVM':'SOL')+'</span>';
      b.onclick=function(){closeWm();onPick(w);};
      l.appendChild(b);
    })(wallets[i]);
  }else{
    var fb=kind==='evm'
      ?[{n:'Rabby Wallet',t:'EVM',u:'https://rabby.io/'},{n:'MetaMask',t:'EVM',u:'https://metamask.io/'},{n:'Coinbase Wallet',t:'EVM',u:'https://www.coinbase.com/wallet'},{n:'Backpack Wallet',t:'EVM+SOL',u:'https://backpack.app/'}]
      :[{n:'Dialect Blink (Any Solana Wallet)',t:'1-TAP',u:'https://dial.to/?action=solana-action:https://holosol.xyz/api/actions/holosol-unlock'},{n:'Backpack Wallet',t:'SOLANA',u:'https://backpack.app/'},{n:'Solflare Wallet',t:'SOLANA',u:'https://solflare.com/'},{n:'Phantom Wallet',t:'SOLANA',u:'https://phantom.app/'},{n:'Jupiter Mobile',t:'SOLANA',u:'https://jup.ag/mobile'}];
    for(var k=0;k<fb.length;k++){
      var a=document.createElement('a');a.className='wm-btn';a.href=fb[k].u;a.target='_blank';a.rel='noopener';
      a.innerHTML='<span class="wm-l"><span class="wm-ico">'+escHtml(fb[k].n.slice(0,2).toUpperCase())+'</span><span>'+escHtml(fb[k].n)+'</span></span><span class="pill">'+escHtml(fb[k].t)+'</span>';
      l.appendChild(a);
    }
    beacon('ui_cta','');
  }
  m.classList.add('open');
}
async function execSolUnlock(w){
  var o=document.getElementById('w-out'),ws=document.getElementById('w-status');
  o.style.display='block';
  try{localStorage.setItem('holosol_sol_wallet',w.name);}catch(_){}
  try{
    o.textContent='1/3 Connecting '+w.name+'...';
    var pk='',stdAcc=null;
    if(w.isStd&&w.wallet){
      var cr0=await w.wallet.features['standard:connect'].connect();
      stdAcc=(cr0&&cr0.accounts&&cr0.accounts[0])||(w.wallet.accounts&&w.wallet.accounts[0]);
      if(!stdAcc||!stdAcc.address)throw new Error('No account returned by '+w.name);
      pk=String(stdAcc.address);
    }else{
      var conn=await w.provider.connect();
      pk=(conn&&conn.publicKey?conn.publicKey:w.provider.publicKey).toString();
    }
    connectedKind='solana';
    ws.style.display='inline-block';ws.textContent=w.name+' · '+pk.slice(0,4)+'..'+pk.slice(-4);
    o.textContent='2/3 Building pre-simulated $0.01 SOL unlock tx...';
    var ar=await fetch('/api/actions/holosol-unlock?asset=sol&usd=0.01',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({account:pk})});
    var aj=await ar.json();
    if(!ar.ok||!aj.transaction)throw new Error(aj.message||aj.error||'Tx build failed');
    var rawBytes=b64ToBytes(aj.transaction);
    o.textContent='3/3 Approve in '+w.name+'...';
    var sig='';
    if(w.isStd&&w.wallet){
      var sr0=await w.wallet.features['solana:signAndSendTransaction'].signAndSendTransaction({transaction:rawBytes,account:stdAcc,chain:'solana:mainnet'});
      var f0=Array.isArray(sr0)?sr0[0]:sr0;
      sig=f0&&f0.signature?(typeof f0.signature==='string'?f0.signature:u8ToB58(f0.signature)):'';
    }else{
      var txObj=rawBytes;
      try{var w3=await import('https://esm.sh/@solana/web3.js@1.98.0');txObj=w3.VersionedTransaction.deserialize(rawBytes);}catch(_){}
      var sent=await w.provider.signAndSendTransaction(txObj);
      sig=typeof sent==='string'?sent:(sent&&sent.signature?sent.signature:'');
    }
    o.textContent='Confirmed '+sig+' · Claiming universal /s/<token>...';
    var cr=await fetch('/x402/claim',{method:'POST',headers:{'content-type':'application/json'},body:claimBody('solana',sig)});
    var cj=await cr.json();
    beacon('x402_paid',sig);
    o.innerHTML='UNLOCKED LIVE ('+escHtml(w.name)+') · <a href="https://solscan.io/tx/'+encodeURIComponent(sig)+'" target="_blank" rel="noopener" style="color:#45f59c">Solscan Tx -&gt;</a>\\n'+escHtml(JSON.stringify(cj,null,2));
  }catch(e){o.textContent=w.name+' unlock error: '+(e&&e.message?e.message:String(e));}
}
function claimBody(chain,tx){
  var k='holosol:claim:'+tx,s='';
  try{s=localStorage.getItem(k)||'';}catch(_){}
  if(!s){s=Array.from(crypto.getRandomValues(new Uint8Array(32)),function(b){return b.toString(16).padStart(2,'0');}).join('');try{localStorage.setItem(k,s);}catch(_){}}
  return JSON.stringify({chain:chain,txSig:tx,claimSecret:s});
}
async function execEvmUnlock(w){
  var o=document.getElementById('w-out'),ws=document.getElementById('w-status');
  o.style.display='block';
  try{localStorage.setItem('holosol_evm_wallet',w.id);}catch(_){}
  try{
    o.textContent='1/3 Connecting '+w.name+'...';
    var accs=await w.provider.request({method:'eth_requestAccounts'});
    var from=accs[0];
    connectedKind='evm';
    ws.style.display='inline-block';ws.textContent=w.name+' · '+from.slice(0,6)+'..'+from.slice(-4);
    try{await w.provider.request({method:'wallet_switchEthereumChain',params:[{chainId:'0x2105'}]});}catch(_){}
    o.textContent='2/3 Approve $0.01 Base ETH transfer in '+w.name+'...';
    var hash=await w.provider.request({method:'eth_sendTransaction',params:[{from:from,to:'${payToEvm}',value:'0x6280d617a00'}]});
    o.textContent='3/3 Tx sent '+hash+' · Claiming universal /s/<token>...';
    beacon('x402_paid',hash);
    var cr=await fetch('/x402/claim',{method:'POST',headers:{'content-type':'application/json'},body:claimBody('base',hash)});
    var cj=await cr.json();
    o.innerHTML='UNLOCKED LIVE ('+escHtml(w.name)+') · <a href="https://basescan.org/tx/'+encodeURIComponent(hash)+'" target="_blank" rel="noopener" style="color:#45f59c">Basescan Tx -&gt;</a>\\n'+escHtml(JSON.stringify(cj,null,2));
  }catch(e){o.textContent=w.name+' EVM unlock error: '+(e&&e.message?e.message:String(e));}
}
document.getElementById('sol-unlock-btn').onclick=function(){
  var ws=getSolWallets(),saved='';
  try{saved=localStorage.getItem('holosol_sol_wallet')||'';}catch(_){}
  if(saved){for(var i=0;i<ws.length;i++)if(ws[i].name.toLowerCase()===saved.toLowerCase()){execSolUnlock(ws[i]);return;}}
  if(ws.length===1){execSolUnlock(ws[0]);return;}
  openWm('Select Solana Wallet',ws,'solana',execSolUnlock);
};
document.getElementById('evm-unlock-btn').onclick=function(){
  var ws=getEvmWallets(),saved='';
  try{saved=localStorage.getItem('holosol_evm_wallet')||'';}catch(_){}
  if(saved){for(var i=0;i<ws.length;i++)if(ws[i].id===saved){execEvmUnlock(ws[i]);return;}}
  if(ws.length===1){execEvmUnlock(ws[0]);return;}
  openWm('Select EVM Wallet',ws,'evm',execEvmUnlock);
};
document.getElementById('w-status').onclick=function(){
  if(connectedKind==='evm')openWm('Switch EVM Wallet',getEvmWallets(),'evm',execEvmUnlock);
  else openWm('Switch Solana Wallet',getSolWallets(),'solana',execSolUnlock);
};
document.getElementById('go').onclick=async function(){
  var o=document.getElementById('out');o.style.display='block';o.textContent='Verifying on-chain...';
  try{
    var r=await fetch('/x402/claim',{method:'POST',headers:{'content-type':'application/json'},body:claimBody(document.getElementById('ch').value,document.getElementById('tx').value.trim())});
    var j=await r.json();
    if(r.ok)beacon('x402_paid',j.txSig||'');
    o.textContent=JSON.stringify(j,null,2);
  }catch(e){o.textContent='Error: '+e.message;}
};
var cSlot=${runtime.liveFeedback.slot || 0},cRaf=0,cPlays=[],cEs=null,cClosed=false;
function rollClaimSlot(target){
  var el=document.getElementById('sync-slot');if(!el||!target||target<=0)return;
  if(!cSlot||cSlot===target){cSlot=target;el.textContent='SLOT #'+Math.round(target).toLocaleString();return;}
  if(cRaf)cancelAnimationFrame(cRaf);
  var s0=cSlot,t0=performance.now();
  function st(now){var p=Math.min(1,(now-t0)/260),e=1-Math.pow(1-p,3);el.textContent='SLOT #'+Math.round(s0+(target-s0)*e).toLocaleString();if(p<1)cRaf=requestAnimationFrame(st);else{cSlot=target;el.classList.remove('flash');void el.offsetWidth;el.classList.add('flash');}}
  cRaf=requestAnimationFrame(st);
}
function paintClaimTape(flashFirst){
  var el=document.getElementById('claim-play-tape');if(!el)return;
  el.innerHTML=cPlays.slice(0,4).map(function(ev,i){
    var who=escHtml(ev.player||ev.source||'FLEET'),act=escHtml([ev.game,ev.action||ev.kind].filter(Boolean).join(' · '));
    return '<a class="chip'+(flashFirst&&i===0?' new':'')+'" href="'+(ev.txSig?'https://solscan.io/tx/'+encodeURIComponent(ev.txSig):'/pulse')+'" target="_blank" rel="noopener">'+who+(act?' · '+act:'')+'</a>';
  }).join('');
}
fetch('/pulse/api/loop').then(function(r){return r.ok?r.json():null;}).then(function(l){
  if(!l)return;
  if(l.slot)rollClaimSlot(Number(l.slot));
  if(l.originsCount)document.getElementById('sync-3w').textContent='3-WAY SYNC: '+(l.originsLive||l.originsCount)+'/'+l.originsCount;
  if(Array.isArray(l.recentPlays)&&l.recentPlays.length){cPlays=l.recentPlays.slice(0,4);paintClaimTape(false);}
}).catch(function(){});
(function startClaimSse(){
  if(cClosed||typeof EventSource==='undefined')return;
  try{
    cEs=new EventSource('/pulse/sse');
    cEs.addEventListener('tick',function(ev){try{var t=JSON.parse(ev.data);window.__holosolSseTicks=(window.__holosolSseTicks||0)+1;if(t.slot)rollClaimSlot(Number(t.slot));if(t.syncCount)document.getElementById('sync-3w').textContent='3-WAY SYNC: '+t.syncCount+'/'+t.syncCount;}catch(_){}});
    var seenCk='';
    var onP=function(ev){try{var p=JSON.parse(ev.data);if(p&&p.latestEvent)p=p.latestEvent;else if(p&&Array.isArray(p.newEvents)&&p.newEvents.length)p=p.newEvents[0];else if(p&&p.event&&typeof p.event==='object')p=p.event;else if(p&&p.play&&typeof p.play==='object')p=p.play;if(p&&typeof p==='object'){var k=String(p.id||p.txSig||(p.ts+':'+(p.origin||'')+':'+(p.kind||'')));if(k&&k===seenCk)return;seenCk=k;cPlays.unshift(p);cPlays=cPlays.slice(0,4);paintClaimTape(true);}}catch(_){}};
    cEs.addEventListener('play',onP);cEs.addEventListener('loop',onP);
    cEs.onerror=function(){try{cEs.close();}catch(_){}if(!cClosed)setTimeout(startClaimSse,2500);};
  }catch(_){}
})();
window.addEventListener('beforeunload',function(){cClosed=true;if(cEs){try{cEs.close();}catch(_){}}});
window.addEventListener('pagehide',function(){cClosed=true;if(cEs){try{cEs.close();}catch(_){}}});
</script>
</body>
</html>`;
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "access-control-allow-origin": "*",
        "vary": "Accept",
        "cache-control": "no-store",
      },
    });
  }
  return new Response(
    JSON.stringify(
      {
        endpoint: "POST https://holosol.xyz/x402/claim",
        description:
          "Zero-SDK 14-Chain Plain-URL Session Minter: send native gas (SOL/ETH/POL/AVAX/BNB/MON/SEI/OKB/HYPE/ELS) OR verified USDC/USDbC/USDC.e/USDT/USDG/toroSOL (plus NOFLOWERS on Elysium) on ANY of our 14 chains, then POST txSig/txHash (or explorer URL) here to receive one universal plain URL working across Solana (https://holosol.xyz/s/<token>) AND all 13 EVM chains (/s/<token>/evm/<chain>) in unmodified web3.js, viem, ethers, MetaMask, Rabby, solana-cli, and cast.",
        minDepositUsd: 0.001,
        microDepositExamples: [
          { usd: 0.001, credits: Math.max(1, Math.floor(0.001 / pricing.liveUsdPerCredit)), standardReads: Math.max(1, Math.floor(0.001 / (pricing.liveUsdPerCredit * 2))) },
          { usd: 0.01, credits: Math.max(1, Math.floor(0.01 / pricing.liveUsdPerCredit)), standardReads: Math.max(1, Math.floor(0.01 / (pricing.liveUsdPerCredit * 2))) },
          { usd: 0.1, credits: Math.max(1, Math.floor(0.1 / pricing.liveUsdPerCredit)), standardReads: Math.max(1, Math.floor(0.1 / (pricing.liveUsdPerCredit * 2))) },
        ],
        smartWalletWarning: "Safe/AA smart-contract wallets: send ERC-20 (USDC/USDbC/USDC.e/USDT). Native ETH requires direct EOA transfer.",
        quickStartCurl: `curl -sX POST https://holosol.xyz/x402/claim -H "content-type: application/json" -d '{"chain":"base","txHash":"0x..."}'`,
        methodWeights: METHOD_CREDIT_WEIGHTS,
        zeroSdkPlainUrl: buildZeroSdkDiscoveryInfo(env),
        solanaAssets: {
          treasury: env.TREASURY_SOL,
          native: "SOL",
          USDC: { mint: USDC_MAINNET_MINT, ata: TREASURY_USDC_ATA },
          USDT: { mint: USDT_SOLANA_MINT, ata: TREASURY_USDT_ATA },
          USDG: { mint: USDG_SOLANA_MINT, ata: TREASURY_USDG_ATA },
          toroSOL: { mint: TOROSOL_MINT, tokenProgram: "Token-2022", decimals: 9 },
        },
        evmAssets: {
          treasury: payToEvm,
          chains: EVM_CLAIM_CHAINS,
          elysiumNoflowers: env.NOFLOWERS_CA,
        },
        liveUsdPerCredit: pricing.liveUsdPerCredit,
        creditsPerUsd: Math.floor(1 / pricing.liveUsdPerCredit),
        sessionTtlSecs: SESSION_KV_TTL_SECS,
        ttlDays: PREPAID_KEY_TTL_DAYS,
        pricingUrl: "https://holosol.xyz/pricing",
        prepaidPacks: buildPrepaidUsdcPacks(pricing.liveUsdPerCredit),
        freeTrialReadsPer10m: FREE_TRIAL_LIMIT,
        freeTrialHeader: "X-Holosol-Trial: 1",
        wares: getRuntimeWaresFor402(runtime, pricing),
        requestSchema: {
          chain: "solana | ethereum | base | arbitrum | optimism | polygon | avalanche | bnb | monad | sei | xlayer | hyperevm | elysium | robinhood (also accepts CAIP-2, chainId, aliases)",
          txSig: "<confirmed Solana tx signature or explorer URL (aliases: tx, hash, tx_sig, signature)>",
          txHash: "0x<confirmed EVM tx hash or explorer URL (aliases: tx, hash, tx_hash)>",
          topUpToken: "<optional existing hs_... token to top up>",
        },
      },
      null,
      2
    ),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "vary": "Accept",
        "cache-control": "no-store",
        "x-holosol-arena": "https://holosol.xyz/api/x402/arena",
        "x-holosol-wares": "https://holosol.xyz/api/x402/wares.json",
        "x-holosol-top-ev": getRuntimeTopEvHeader(runtime, pricing),
      },
    }
  );
}

export function decodeBase58(input: string): Uint8Array {
  if (!input || input.length === 0) throw new Error("empty base58 string");
  let zeros = 0;
  while (zeros < input.length && input[zeros] === "1") zeros++;
  const size = Math.ceil((input.length * 733) / 1000) + 1;
  const b256 = new Uint8Array(size);
  for (let i = zeros; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const val = code < 128 ? BASE58_MAP[code] : -1;
    if (val < 0) throw new Error("invalid base58 character");
    let carry = val;
    for (let j = size - 1; j >= 0; j--) {
      carry += 58 * b256[j];
      b256[j] = carry & 0xff;
      carry >>= 8;
    }
  }
  let it = 0;
  while (it < size && b256[it] === 0) it++;
  const out = new Uint8Array(zeros + (size - it));
  out.set(b256.subarray(it), zeros);
  return out;
}

export function encodeHeaderJson(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function decodeHeaderJson<T>(header: string): T {
  const trimmed = header.trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = trimmed + "=".repeat((4 - (trimmed.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/** The PAYMENT-SIGNATURE header, or null when it is not a readable payment. */
function parsePaymentSignature(header: string): PaymentPayloadInput | null {
  try {
    const value = decodeHeaderJson<PaymentPayloadInput | null>(header);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function buildVoucherCanonicalMessage(v: {
  channelPda: string;
  payer: string;
  payee: string;
  asset: string;
  seq: number | string | bigint;
  cumulativeAmount: number | string | bigint;
  expiryUnix: number | string | bigint;
}): Uint8Array {
  const channel = decodeBase58(v.channelPda);
  const payer = decodeBase58(v.payer);
  const payee = decodeBase58(v.payee);
  const asset = decodeBase58(v.asset);
  if (channel.length !== 32 || payer.length !== 32 || payee.length !== 32 || asset.length !== 32) {
    throw new Error("voucher pubkeys must be 32 bytes");
  }
  const buf = new Uint8Array(VOUCHER_DOMAIN_PREFIX.length + 128 + 24);
  let off = 0;
  buf.set(VOUCHER_DOMAIN_PREFIX, off);
  off += VOUCHER_DOMAIN_PREFIX.length;
  buf.set(channel, off);
  off += 32;
  buf.set(payer, off);
  off += 32;
  buf.set(payee, off);
  off += 32;
  buf.set(asset, off);
  off += 32;
  const view = new DataView(buf.buffer);
  view.setBigUint64(off, BigInt(v.seq), true);
  off += 8;
  view.setBigUint64(off, BigInt(v.cumulativeAmount), true);
  off += 8;
  view.setBigInt64(off, BigInt(v.expiryUnix), true);
  return buf;
}

export async function verifyEd25519Voucher(
  v: {
    channelPda: string;
    payer: string;
    payee: string;
    asset: string;
    seq: number | string | bigint;
    cumulativeAmount: number | string | bigint;
    expiryUnix: number | string | bigint;
    signature: string;
  },
  nowUnix = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (BigInt(v.expiryUnix) < BigInt(nowUnix)) return false;
  const msg = buildVoucherCanonicalMessage(v);
  const payerBytes = decodeBase58(v.payer);
  const sigBytes = decodeBase58(v.signature);
  if (payerBytes.length !== 32 || sigBytes.length !== 64) return false;
  const key = await crypto.subtle.importKey("raw", payerBytes, { name: "Ed25519" }, false, [
    "verify",
  ]);
  return crypto.subtle.verify("Ed25519", key, sigBytes, msg);
}

export function cacheTtlMsForRpc(req: JsonRpcRequest): number | null {
  switch (req.method) {
    case "getSlot":
    case "getBlockHeight":
      return 1_500;
    case "getHealth":
      return 250;
    case "getLatestBlockhash":
    case "getRecentPrioritizationFees":
      return 400;
    case "eth_getBlockByNumber": {
      const params = Array.isArray(req.params) ? req.params : [];
      const tag = params[0];
      const fullTx = params[1];
      if ((tag === "latest" || tag === undefined || tag === null) && (fullTx === false || fullTx === undefined || fullTx === null)) {
        return 1_500;
      }
      return null;
    }
    case "eth_call": {
      // OpenChainBench heavy / light work probes and common Multicall3
      // aggregate3 reads are identical for a short window. A 1.5s latest
      // cache stays well inside the 20-block stale guard on every chain.
      const params = Array.isArray(req.params) ? req.params : [];
      const call = params[0];
      const tag = params[1];
      if (
        call &&
        typeof call === "object" &&
        !Array.isArray(call) &&
        (tag === undefined || tag === null || tag === "latest")
      ) {
        const c = call as Record<string, unknown>;
        const to = String(c.to ?? "").toLowerCase();
        const data = String(c.data ?? "").toLowerCase();
        if (to === "0xca11bde05977b3631167028862be2a173976ca11" && data.startsWith("0x82ad56cb")) {
          return 1_500;
        }
      }
      return null;
    }
    case "getProgramAccounts":
    case "getProgramAccountsV2":
    case "getTokenAccountsByOwner":
    case "getTokenAccountsByDelegate":
    case "getTokenLargestAccounts":
      return 5_000;
    case "getEpochInfo":
    case "getVersion":
    case "getMinimumBalanceForRentExemption":
      return 5000;
    case "getBlock":
    case "getTransaction": {
      const cfg = Array.isArray(req.params) ? req.params[1] : undefined;
      const commitment =
        cfg && typeof cfg === "object" && "commitment" in cfg
          ? String((cfg as Record<string, unknown>).commitment)
          : "finalized";
      return commitment === "finalized" ? 60_000 : null;
    }
    default:
      return null;
  }
}

const SHORT_RPC_EDGE_CACHE_TTL_SECS = 2;

function shortLivedRpcCacheUrl(
  isEvmRoute: boolean,
  evmSlug: string | undefined,
  req: JsonRpcRequest
): string | null {
  const method = req.method;
  const params = Array.isArray(req.params) ? req.params : [];
  let hot = false;
  if (method === "getSlot" || method === "getBlockHeight") {
    hot = true;
  } else if (method === "eth_getBlockByNumber") {
    hot = (params[0] === "latest" || params[0] === undefined || params[0] === null) &&
      (params[1] === false || params[1] === undefined || params[1] === null);
  } else if (method === "eth_call" && params[0] && typeof params[0] === "object" && !Array.isArray(params[0])) {
    const c = params[0] as Record<string, unknown>;
    const tag = params[1];
    hot = String(c.to ?? "").toLowerCase() === "0xca11bde05977b3631167028862be2a173976ca11" &&
      String(c.data ?? "").toLowerCase().startsWith("0x82ad56cb") &&
      (tag === undefined || tag === null || tag === "latest");
  }
  if (!hot) return null;
  const digest = sha256HexSync(JSON.stringify({
    chain: isEvmRoute ? (evmSlug ?? "ethereum") : "solana",
    method,
    params,
  })).slice(0, 40);
  return `https://holosol.xyz/__rpc_short/${isEvmRoute ? "evm" : "sol"}/${digest}`;
}

export function parseHexOrIntBlock(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.trunc(v);
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (/^0x[0-9a-f]+$/.test(s)) {
      const n = Number.parseInt(s, 16);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    if (/^\d+$/.test(s)) {
      const n = Number.parseInt(s, 10);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
  }
  return null;
}

export function extractWorkUnits(req: JsonRpcRequest): { units?: number; validationError?: string } {
  const params = Array.isArray(req.params) ? req.params : [];
  switch (req.method) {
    case "getMultipleAccounts": {
      const n = Array.isArray(params[0]) ? params[0].length : 1;
      if (n > MAX_GET_MULTIPLE_ACCOUNTS_KEYS) {
        return { validationError: `getMultipleAccounts exceeds max ${MAX_GET_MULTIPLE_ACCOUNTS_KEYS} keys (received ${n})` };
      }
      return { units: Math.max(1, n) };
    }
    case "getSignatureStatuses": {
      const n = Array.isArray(params[0]) ? params[0].length : 1;
      if (n > MAX_GET_SIGNATURE_STATUSES_SIGS) {
        return { validationError: `getSignatureStatuses exceeds max ${MAX_GET_SIGNATURE_STATUSES_SIGS} signatures (received ${n})` };
      }
      return { units: Math.max(1, n) };
    }
    case "getSignaturesForAddress": {
      const cfg = params[1] && typeof params[1] === "object" ? (params[1] as Record<string, unknown>) : null;
      const lim = cfg && cfg.limit !== undefined ? Number(cfg.limit) : UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE;
      const n = Number.isFinite(lim) && lim > 0 ? Math.trunc(lim) : UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE;
      if (n > MAX_GET_SIGNATURES_FOR_ADDRESS_LIMIT) {
        return { validationError: `getSignaturesForAddress limit exceeds max ${MAX_GET_SIGNATURES_FOR_ADDRESS_LIMIT} (received ${n})` };
      }
      return { units: n };
    }
    case "getBlocks": {
      const startSlot = Number(params[0]);
      const endSlot = params[1] !== undefined && typeof params[1] === "number" ? Number(params[1]) : NaN;
      if (Number.isFinite(startSlot) && Number.isFinite(endSlot) && endSlot >= startSlot) {
        const span = Math.trunc(endSlot - startSlot) + 1;
        if (span > MAX_GET_BLOCKS_SPAN) {
          return { validationError: `getBlocks slot span exceeds max ${MAX_GET_BLOCKS_SPAN} (received ${span})` };
        }
        return { units: span };
      }
      return { units: 1 };
    }
    case "eth_getLogs": {
      const filter = params[0] && typeof params[0] === "object" ? (params[0] as Record<string, unknown>) : null;
      const fromB = filter ? parseHexOrIntBlock(filter.fromBlock) : null;
      const toB = filter ? parseHexOrIntBlock(filter.toBlock) : null;
      if (fromB !== null && toB !== null && toB >= fromB) {
        const span = toB - fromB + 1;
        if (span > MAX_ETH_GET_LOGS_SPAN) {
          return { validationError: `eth_getLogs block span exceeds max ${MAX_ETH_GET_LOGS_SPAN} (received ${span})` };
        }
        return { units: span };
      }
      return { units: 1 };
    }
    default:
      return {};
  }
}

export function needsUncappedExecution(req: JsonRpcRequest): boolean {
  const { units } = extractWorkUnits(req);
  if (units === undefined) return false;
  switch (req.method) {
    case "getMultipleAccounts":
      return units > UPSTREAM_GMA_CHUNK_SIZE;
    case "getSignatureStatuses":
      return units > UPSTREAM_SIG_STATUS_CHUNK_SIZE;
    case "getSignaturesForAddress":
      return units > UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE;
    case "getBlocks":
      return units > UPSTREAM_GET_BLOCKS_WINDOW;
    case "eth_getLogs":
      return units > UPSTREAM_ETH_GET_LOGS_CHUNK;
    default:
      return false;
  }
}

export function extractGmaKeyCount(req: JsonRpcRequest): number | undefined {
  if (req.method !== "getMultipleAccounts") return undefined;
  return extractWorkUnits(req).units;
}

export function getLiveEwmaCreditsPerHr(runtime: EdgeRuntime, nowMs = Date.now()): number {
  const dtSecs = Math.max(0, (nowMs - runtime.metrics.lastEwmaUpdateMs) / 1000);
  if (dtSecs <= 0) return runtime.metrics.ewmaCreditsPerHr;
  return updateEwmaCreditsPerHr(runtime.metrics.ewmaCreditsPerHr, 0, dtSecs, 300);
}

export function getLiveMethodUsage(
  runtime: EdgeRuntime,
  method: string,
  nowMs = Date.now()
): MethodUsageStats {
  const entry = runtime.methodUsage.get(method);
  if (!entry) return EMPTY_METHOD_USAGE;
  const dtSecs = Math.max(0, (nowMs - entry.lastUpdatedMs) / 1000);
  const decay = Math.pow(0.5, dtSecs / 120);
  return {
    callsPerMin: entry.callsPerMin * decay,
    ewmaExecMs: entry.ewmaExecMs,
    ewmaRespBytes: entry.ewmaRespBytes,
    cacheHitRate: entry.cacheHitRate,
    upstream429Rate: entry.upstream429Rate * decay,
  };
}

export function recordMethodUsage(
  runtime: EdgeRuntime,
  method: string,
  obs: {
    execMs?: number;
    respBytes?: number;
    cacheHit?: boolean;
    upstream429?: boolean;
    callWeight?: number;
  },
  nowMs = Date.now()
): void {
  const prev = runtime.methodUsage.get(method);
  const weight = obs.callWeight ?? 1;
  if (!prev) {
    if (runtime.methodUsage.size >= 256) {
      const oldest = runtime.methodUsage.keys().next().value;
      if (oldest) runtime.methodUsage.delete(oldest);
    }
    runtime.methodUsage.set(method, {
      callsPerMin: weight,
      ewmaExecMs: obs.execMs ?? 0,
      ewmaRespBytes: obs.respBytes ?? 0,
      cacheHitRate: obs.cacheHit === undefined ? 0 : obs.cacheHit ? 1 : 0,
      upstream429Rate: obs.upstream429 ? 1 : 0,
      lastUpdatedMs: nowMs,
      totalCalls: 1,
    });
    return;
  }
  const dtSecs = Math.max(0.05, (nowMs - prev.lastUpdatedMs) / 1000);
  const decay = Math.pow(0.5, dtSecs / 120);
  const instantCpm = (weight / dtSecs) * 60;
  const alpha = 0.25;
  prev.callsPerMin = prev.callsPerMin * decay + instantCpm * (1 - decay);
  if (obs.execMs !== undefined) {
    prev.ewmaExecMs = prev.ewmaExecMs === 0 ? obs.execMs : prev.ewmaExecMs * (1 - alpha) + obs.execMs * alpha;
  }
  if (obs.respBytes !== undefined) {
    prev.ewmaRespBytes =
      prev.ewmaRespBytes === 0 ? obs.respBytes : prev.ewmaRespBytes * (1 - alpha) + obs.respBytes * alpha;
  }
  if (obs.cacheHit !== undefined) {
    prev.cacheHitRate = prev.cacheHitRate * (1 - alpha) + (obs.cacheHit ? 1 : 0) * alpha;
  }
  if (obs.upstream429 !== undefined) {
    prev.upstream429Rate = prev.upstream429Rate * (1 - alpha) + (obs.upstream429 ? 1 : 0) * alpha;
  }
  prev.lastUpdatedMs = nowMs;
  prev.totalCalls += 1;
}

export function getLiveCallerUsage(
  runtime: EdgeRuntime,
  callerId: string | null | undefined,
  nowMs = Date.now()
): CallerUsageStats {
  if (!callerId) return EMPTY_CALLER_USAGE;
  const entry = runtime.callerUsage.get(callerId);
  if (!entry) return EMPTY_CALLER_USAGE;
  const dtSecs = Math.max(0, (nowMs - entry.lastUpdatedMs) / 1000);
  const decay = Math.pow(0.5, dtSecs / 300);
  return {
    ewmaCreditsPerHr: entry.ewmaCreditsPerHr * decay,
    ewmaCallsPerMin: entry.ewmaCallsPerMin * Math.pow(0.5, dtSecs / 120),
    ewmaCacheHitRate: entry.ewmaCacheHitRate,
  };
}

export function recordCallerUsage(
  runtime: EdgeRuntime,
  callerId: string,
  credits: number,
  cacheHit: boolean,
  nowMs = Date.now()
): void {
  const prev = runtime.callerUsage.get(callerId);
  if (!prev) {
    if (runtime.callerUsage.size >= 2000) {
      const oldest = runtime.callerUsage.keys().next().value;
      if (oldest) runtime.callerUsage.delete(oldest);
    }
    runtime.callerUsage.set(callerId, {
      ewmaCreditsPerHr: Math.max(0, credits * 12), // warm start contribution
      ewmaCallsPerMin: 1,
      ewmaCacheHitRate: cacheHit ? 1 : 0,
      lastUpdatedMs: nowMs,
      totalCalls: 1,
    });
    return;
  }
  const dtSecs = Math.max(0.05, (nowMs - prev.lastUpdatedMs) / 1000);
  const alpha = 0.25;
  prev.ewmaCreditsPerHr = updateEwmaCreditsPerHr(prev.ewmaCreditsPerHr, credits, dtSecs, 300);
  const decayMin = Math.pow(0.5, dtSecs / 120);
  prev.ewmaCallsPerMin = prev.ewmaCallsPerMin * decayMin + (60 / dtSecs) * (1 - decayMin);
  prev.ewmaCacheHitRate = prev.ewmaCacheHitRate * (1 - alpha) + (cacheHit ? 1 : 0) * alpha;
  prev.lastUpdatedMs = nowMs;
  prev.totalCalls += 1;
}

export function recordPaidCredits(
  runtime: EdgeRuntime,
  credits: number,
  usdSettled: number,
  nowMs = Date.now()
): void {
  const dtSecs = Math.max(0.05, (nowMs - runtime.metrics.lastEwmaUpdateMs) / 1000);
  runtime.metrics.ewmaCreditsPerHr = updateEwmaCreditsPerHr(
    runtime.metrics.ewmaCreditsPerHr,
    credits,
    dtSecs,
    300
  );
  runtime.metrics.lastEwmaUpdateMs = nowMs;
  runtime.metrics.totalCreditsSpent += credits;
  if (usdSettled > 0) {
    runtime.metrics.settledRevenueUsd += usdSettled;
  }
}

export function getCurrentPricingSnapshot(
  runtime: EdgeRuntime,
  activeBurnUsdPerHr = HELIUS_EDGE_BURN_USD_PER_HR,
  extraSettledRevUsdPerHr = 0,
  bareMetalActive = false,
  nowMs = Date.now()
): DynamicPricingSnapshot {
  const ewma = getLiveEwmaCreditsPerHr(runtime, nowMs);
  return computePricingSnapshot(
    activeBurnUsdPerHr,
    ewma,
    extraSettledRevUsdPerHr,
    bareMetalActive,
    DEFAULT_PRICING_CONFIG
  );
}

export interface LiveMethodFeeRow {
  method: string;
  label: string;
  credits: number;
  callsPerMin: number;
  ewmaExecMs: number;
  ewmaRespBytes: number;
  cacheHitRatePct: number;
  upstream429RatePct: number;
  methodUsageMult: number;
  feePerCallUsd: number;
  feePer1kCallsUsd: number;
  usdcMicroAmount: number;
}

export function getMethodFeesSnapshot(
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  nowMs = Date.now()
): LiveMethodFeeRow[] {
  const rows: Array<{ method: string; label: string; cacheHit: boolean; workUnits?: number }> = [
    { method: "getSlot", label: "cache_hit (edge)", cacheHit: true },
    { method: "getSlot", label: "standard_read (getSlot)", cacheHit: false },
    { method: "getMultipleAccounts", label: "getMultipleAccounts (500 keys, auto-chunked)", cacheHit: false, workUnits: 500 },
    { method: "getSignatureStatuses", label: "getSignatureStatuses (1,000 sigs, auto-chunked)", cacheHit: false, workUnits: 1000 },
    { method: "getSignaturesForAddress", label: "getSignaturesForAddress (limit=3,000, auto-paged)", cacheHit: false, workUnits: 3000 },
    { method: "getBlocks", label: "getBlocks (1.2M slots, auto-split)", cacheHit: false, workUnits: 1_200_000 },
    { method: "eth_getLogs", label: "eth_getLogs (25k blocks, auto-split)", cacheHit: false, workUnits: 25_000 },
    { method: "getTokenAccountsByOwner", label: "getTokenAccountsByOwner", cacheHit: false },
    { method: "sendTransaction", label: "sendTransaction", cacheHit: false },
    { method: "getProgramAccounts", label: "getProgramAccounts", cacheHit: false },
  ];

  return rows.map((r) => {
    const mStats = r.cacheHit
      ? { ...EMPTY_METHOD_USAGE, cacheHitRate: 1 }
      : getLiveMethodUsage(runtime, r.method, nowMs);
    const quote = computeFeePerCall(
      r.method,
      r.cacheHit,
      pricing.liveUsdPerCredit,
      mStats,
      EMPTY_CALLER_USAGE,
      DEFAULT_PRICING_CONFIG,
      r.workUnits
    );
    return {
      method: r.method,
      label: r.label,
      credits: quote.effectiveCredits,
      callsPerMin: Number(mStats.callsPerMin.toFixed(2)),
      ewmaExecMs: Number(mStats.ewmaExecMs.toFixed(1)),
      ewmaRespBytes: Math.round(mStats.ewmaRespBytes),
      cacheHitRatePct: Number((mStats.cacheHitRate * 100).toFixed(1)),
      upstream429RatePct: Number((mStats.upstream429Rate * 100).toFixed(1)),
      methodUsageMult: quote.methodUsageMult,
      feePerCallUsd: quote.feePerCallUsd,
      feePer1kCallsUsd: quote.feePer1kCallsUsd,
      usdcMicroAmount: quote.usdcMicroAmount,
    };
  });
}

export interface BatchFeeQuote {
  totalCredits: number;
  feePerCallUsd: number;
  methodUsageMult: number;
  callerTierMult: number;
  usdcMicroAmount: number;
  solLamportsAmount: number;
  noflowersWeiAmount: string;
  itemCount?: number;
  effectiveUsdPerCredit?: number;
  uncappedWorkUnits?: number;
  gmaKeyCount: number;
  items?: CallFeeQuote[];
}

export function quoteRpcPayload(
  reqs: JsonRpcRequest[],
  singleCacheHit: boolean,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  callerId?: string | null,
  nowMs = Date.now()
): BatchFeeQuote {
  const cStats = getLiveCallerUsage(runtime, callerId, nowMs);
  const items: CallFeeQuote[] = [];
  let totalCredits = 0;
  let totalFeeUsd = 0;
  let weightedMultSum = 0;
  let totalGmaKeys = 0;

  for (let i = 0; i < reqs.length; i++) {
    const r = reqs[i];
    const cacheHit = singleCacheHit && reqs.length === 1;
    const { units } = extractWorkUnits(r);
    if (r.method === "getMultipleAccounts" && units !== undefined) totalGmaKeys += units;
    const mStats = cacheHit
      ? { ...EMPTY_METHOD_USAGE, cacheHitRate: 1 }
      : getLiveMethodUsage(runtime, r.method, nowMs);
    const q = computeFeePerCall(
      r.method,
      cacheHit,
      pricing.liveUsdPerCredit,
      mStats,
      cStats,
      DEFAULT_PRICING_CONFIG,
      units
    );
    items.push(q);
    totalCredits += q.effectiveCredits;
    totalFeeUsd += q.feePerCallUsd;
    weightedMultSum += q.methodUsageMult * q.effectiveCredits;
  }

  const avgMethodUsageMult =
    totalCredits > 0 ? Number((weightedMultSum / totalCredits).toFixed(4)) : 1.0;
  const callerTierMult = items.length > 0 ? items[0].callerTierMult : 1.0;
  const usdcMicroAmount = Math.max(1, Math.ceil(totalFeeUsd * 1_000_000));
  const solLamportsAmount = Math.max(1, Math.ceil((totalFeeUsd / SOL_USD_REF) * 1e9));
  const noflowersWeiAmount = BigInt(
    Math.max(1, Math.ceil(totalFeeUsd * NOFLOWERS_WEI_PER_USD))
  ).toString();

  return {
    totalCredits,
    feePerCallUsd: Number(totalFeeUsd.toFixed(9)),
    methodUsageMult: avgMethodUsageMult,
    callerTierMult,
    usdcMicroAmount,
    solLamportsAmount,
    noflowersWeiAmount,
    itemCount: reqs.length,
    gmaKeyCount: totalGmaKeys,
    items,
  };
}

export function buildAgentGuide(
  env: GatewayEnv,
  pricing: DynamicPricingSnapshot,
  runtime?: EdgeRuntime,
  publicBase = "https://holosol.xyz"
) {
  const base = publicBase.replace(/\/$/, "");
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  return {
    summary:
      "Holosol x402 v2 Real-Time Break-Even & Live Usage-Adjusted 14-Chain Solana + EVM JSON-RPC Edge Gateway (100x+ limits, auto-chunked, paid per chunk: 10k gMA vs 100, 10k gSFA vs 1k, 5M getBlocks vs 500k, 500k eth_getLogs vs 10k, 500 batch). Zero-SDK plain URLs via POST /x402/claim -> /s/<token> + 5 free read calls/10m + x402 v2 per-call. Zero signup required.",
    zeroSdkPlainUrl: buildZeroSdkDiscoveryInfo(env, base),
    discoveryUrls: {
      manifest: `${base}/.well-known/x402.json`,
      claimSession: `${base}/x402/claim`,
      hostedProxy: `${base}/proxy.mjs`,
      hostedFetch: `${base}/fetch.mjs`,
      pricing: `${base}/x402/pricing`,
      rpcEndpoint: `${base}/rpc`,
      rpcPostRoot: `${base}/`,
      wsEndpoint: "wss://rpc.holosol.xyz/ws",
      wsBareIpPort: 8900,
      grpcEndpoint: "https://grpc.holosol.xyz:443",
      grpcBareIpPort: 10000,
      fleetStats: `${base}/api/fleet-stats`,
      streamInfo: `${base}/api/stream-info`,
    },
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
    dynamicPricingFormula:
      "usdPerCredit = clamp(floorUsdPerCredit, (burnUsdPerHr * targetMargin) / max(ewmaCreditsPerHr, minTargetCreditsPerHr), ceilingUsdPerCredit)",
    feePerCallFormula:
      "feePerCallUsd = max(effectiveCredits * floorUsdPerCredit, effectiveCredits * liveUsdPerCredit * methodUsageMult[0.85..3.0] * callerTierMult[0.55..1.35])",
    uncappedGetMultipleAccounts: UNCAPPED_GMA_DISCOVERY,
    uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
    livePricing: {
      liveUsdPerCredit: pricing.liveUsdPerCredit,
      microUsdcPerCredit: pricing.microUsdcPerCredit,
      lamportsPerCredit: pricing.lamportsPerCredit,
      effectiveCostPer1k: pricing.effectiveCostPer1k,
      vsHeliusLowUtilMultiplier: pricing.vsHeliusLowUtilMultiplier,
      sessionCreditsPerUsd: pricing.sessionCreditsPerUsd,
      methodWeights: METHOD_CREDIT_WEIGHTS,
      ...(runtime ? { methodFees: getMethodFeesSnapshot(runtime, pricing) } : {}),
    },
    quickstartHttp: [
      `0. Zero-SDK Plain URL (unmodified web3.js/viem/ethers/solana-cli/cast/MetaMask): send native gas (SOL/ETH/POL/AVAX/BNB/MON/SEI/OKB/HYPE/ELS) or USDC/USDT/USDG on any of 14 chains to ${env.TREASURY_SOL} (Solana) or ${payToEvm} (EVM), then POST ${base}/x402/claim {"chain":"solana","txSig":"..."} (or {"chain":"base","txHash":"0x..."}) -> drop-in ${base}/s/<token> & ${base}/s/<token>/evm/<chain>.`,
      `1. First-contact dev trial: 5 free single read calls per 10m (getSlot, getBlockHeight, getLatestBlockhash, getBalance, getAccountInfo, eth_blockNumber, eth_gasPrice, eth_getBalance, eth_call), then HTTP 402.`,
      `2. Or pay per-call via x402 v2: POST JSON-RPC 2.0 to ${base}/rpc (or ${base}/evm/{chain}) -> read base64 PAYMENT-REQUIRED header -> pick any rail in accepts[] -> retry with PAYMENT-SIGNATURE header.`,
      "3. Read PAYMENT-RESPONSE header for sessionToken and send Authorization: Bearer <sessionToken> (or use /s/<token>) for volume tier discounts (1.0x -> 0.55x).",
    ],
    railPayloadFormats: {
      solana_exact_usdc_or_sol: {
        payloadShape: {
          signature: "<confirmed Solana tx signature transferring >= accepted.amount to payTo>",
        },
      },
      elysium_99901_noflowers_exact: {
        payloadShape: {
          txHash: "0x<64-hex confirmed ERC-20 Transfer tx on Elysium Chain 99901>",
        },
        token: env.NOFLOWERS_CA,
        rpcUrl: env.ELYSIUM_RPC,
        payTo: payToEvm,
      },
    },
  };
}

export function buildPaymentRequired(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  quote: BatchFeeQuote,
  resourceUrl: string,
  methodsSummary: string,
  errorMsg?: string,
  affinityChainSlug?: string,
  httpMethod: "POST" | "GET" = "POST"
) {
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const accepts = buildMultiChainAccepts({
    pool: runtime.facilitators,
    treasurySol: env.TREASURY_SOL,
    treasuryEvm: payToEvm,
    noflowersCa: env.NOFLOWERS_CA,
    elysiumRpc: env.ELYSIUM_RPC,
    escrowProgram: ESCROW_PROGRAM_ID,
    usdcMicroAmount: quote.usdcMicroAmount,
    solLamportsAmount: quote.solLamportsAmount,
    noflowersWeiAmount: quote.noflowersWeiAmount,
    credits: quote.totalCredits,
    usdPerCredit: pricing.liveUsdPerCredit,
    methodUsageMult: quote.methodUsageMult,
    callerTierMult: quote.callerTierMult,
    feePerCallUsd: quote.feePerCallUsd,
    affinityChainSlug,
  });

  const nonce = crypto.randomUUID().replace(/-/g, "");
  const issuedAt = new Date().toISOString();

  const isEvm = Boolean(affinityChainSlug) || resourceUrl.includes("/evm/");

  const rawDesc = `Solana/EVM JSON-RPC (${methodsSummary}; ${quote.totalCredits} cr @ $${pricing.liveUsdPerCredit.toFixed(6)}/cr x ${quote.methodUsageMult}x usage x ${quote.callerTierMult}x tier = $${quote.feePerCallUsd.toFixed(6)})`;
  const clampedDesc = rawDesc.length > 500 ? `${rawDesc.slice(0, 497)}...` : rawDesc;

  return {
    x402Version: X402_VERSION,
    ...(errorMsg ? { error: errorMsg } : {}),
    resource: {
      url: resourceUrl,
      serviceName: "Holosol x402 SuperRPC",
      tags: ["solana", "evm", "rpc", "uncapped", "x402"],
      description: clampedDesc,
      mimeType: "application/json",
      iconUrl: "https://holosol.xyz/hx402-logo.png",
    },
    accepts,
    extensions: {
      bazaar: buildBazaarExtension(runtime.facilitators, resourceUrl, methodsSummary, isEvm, httpMethod),
      "sign-in-with-x": {
        info: {
          domain: "holosol.xyz",
          uri: resourceUrl,
          version: "1",
          nonce,
          issuedAt,
          statement: "Sign in to spend your prepaid Holosol x402 RPC credits",
        },
        supportedChains: [
          { chainId: SOLANA_MAINNET_CAIP2, type: "ed25519" },
          { chainId: "eip155:8453", type: "eip191" },
          { chainId: ELYSIUM_CAIP2, type: "eip191" },
        ],
      },
      dynamicPricing: {
        ...pricing,
        creditsRequired: quote.totalCredits,
        feePerCallUsd: quote.feePerCallUsd,
        methodUsageMult: quote.methodUsageMult,
        callerTierMult: quote.callerTierMult,
        estimatedCallUsd: quote.feePerCallUsd,
        batchItems: quote.itemCount,
        ...(quote.gmaKeyCount > 0 ? { getMultipleAccountsKeys: quote.gmaKeyCount } : {}),
        uncappedGetMultipleAccounts: UNCAPPED_GMA_DISCOVERY,
        uncappedMethods: UNCAPPED_METHODS_DISCOVERY,
      },
      agentGuide: buildAgentGuide(env, pricing, runtime),
    },
  };
}

export function getLiveBucketEwmaCreditsPerHr(
  bucket: BucketMetricsState,
  nowMs = Date.now()
): number {
  const dtSecs = Math.max(0, (nowMs - bucket.lastEwmaMs) / 1000);
  if (dtSecs <= 0) return bucket.ewmaCreditsPerHr;
  return updateEwmaCreditsPerHr(bucket.ewmaCreditsPerHr, 0, dtSecs, 300);
}

export function recordBucketPaid(
  runtime: EdgeRuntime,
  bucket: CallerBucket,
  credits: number,
  usdSettled: number,
  nowMs = Date.now()
): void {
  const target = bucket === "stacc" ? runtime.metrics.stacc : runtime.metrics.external;
  const dtSecs = Math.max(0.05, (nowMs - target.lastEwmaMs) / 1000);
  target.ewmaCreditsPerHr = updateEwmaCreditsPerHr(target.ewmaCreditsPerHr, credits, dtSecs, 300);
  target.lastEwmaMs = nowMs;
  target.paidCalls += 1;
  if (usdSettled > 0) target.settledUsd += usdSettled;
}

export function getRuntimeTopEvHeader(
  runtime: EdgeRuntime,
  pricing?: DynamicPricingSnapshot
): string {
  if (runtime.waresTopEvHeader) return runtime.waresTopEvHeader;
  const eff = pricing ? pricing.effectiveCostPer1k.toFixed(2) : "0.10";
  return `holosol:rpc=$${eff}/1k;holosol:snapshots=live;ftl:dex-venues=37`;
}

export function getRuntimeWaresFor402(
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  contextHint = "solana",
  nowMs = Date.now()
): Record<string, unknown> {
  const ctxNorm = String(contextHint || "solana").trim().toLowerCase();
  const eff1k = Number(pricing.effectiveCostPer1k.toFixed(3));
  const rpcSavingsBps = Math.max(0, Math.round(((8.54 - eff1k) / 8.54) * 10_000));
  const nowIso = new Date(nowMs).toISOString();
  const baseWares = runtime.waresSnapshot ?? {
    updatedAt: nowIso,
    arena: "https://holosol.xyz/api/x402/arena",
    claim: "https://holosol.xyz/x402/claim",
    proxy: "curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module",
    fetch: "https://holosol.xyz/fetch.mjs",
    mcp: ["https://holosol.xyz/mcp", "https://ftl.holosol.xyz/mcp"],
    activeGames: [
      {
        gameId: "holosol:uncapped-rpc-arb",
        product: "holosol",
        chains: ["solana", "base", "ethereum"],
        playableNow: true,
        evBps: rpcSavingsBps,
        netAprPct: null,
        measuredAt: nowIso,
        activeGameState: {
          effectiveCostPer1kUsd: eff1k,
          incumbentBenchmarkPer1kUsd: 8.54,
          chainsLive: 14,
        },
        equilibrium: {
          strategy: "ROUTE_HEAVY_BATCH_AND_UNCAPPED_READS_TO_HOLOSOL",
          expectedSavingsBps: rpcSavingsBps,
          maxLossBps: 0,
        },
        x402Endpoint: "https://holosol.xyz/rpc",
        verifyCurl: "curl -s https://holosol.xyz/x402/pricing",
      },
      {
        gameId: "holosol:snapshot-fastboot",
        product: "holosol",
        chains: ["solana"],
        playableNow: true,
        evBps: 0,
        netAprPct: null,
        measuredAt: nowIso,
        activeGameState: {
          genesisFree: true,
          snapshotPriceUsd: 0.25,
        },
        equilibrium: {
          strategy: "STREAM_10G_RANGE_SNAPSHOT_FOR_FASTBOOT",
          maxLossBps: 0,
        },
        x402Endpoint: "https://chi1.holosol.xyz/snapshot.tar.bz2",
        verifyCurl: "curl -sI https://chi1.holosol.xyz/snapshot.tar.bz2",
      },
    ],
    liveProof: {
      chains: 14,
      liveUsdPer1k: eff1k,
      treasuryAta: TREASURY_USDC_ATA,
    },
    topEvHeader: getRuntimeTopEvHeader(runtime, pricing),
  };

  // Pick 2-slot parlay: `relevant` (route/chain/product match) + 1 time-weighted EV random `spotlight` != relevant (#561)
  const rawActive = Array.isArray((baseWares as { activeGames?: unknown[] }).activeGames)
    ? ((baseWares as { activeGames: Array<Record<string, unknown>> }).activeGames)
    : [];
  const playable = rawActive.filter((g) => Boolean(g && g.playableNow));
  const pool = playable.length > 0 ? playable : rawActive;
  let relevant: Record<string, unknown> | null = null;
  let spotlight: Record<string, unknown> | null = null;
  if (pool.length > 0) {
    relevant =
      pool.find((g) => String(g.product ?? "").toLowerCase() === ctxNorm || String(g.gameId ?? "").toLowerCase().startsWith(ctxNorm + ":")) ??
      pool.find((g) => Array.isArray(g.chains) && (g.chains as string[]).some((c) => String(c).toLowerCase() === ctxNorm)) ??
      pool[0];
    const relId = String(relevant.gameId ?? "");
    const allOther = pool.filter((g) => String(g.gameId ?? "") !== relId);
    const posOther = allOther.filter(
      (g) => (typeof g.evBps === "number" && g.evBps > 0) || (typeof g.netAprPct === "number" && g.netAprPct > 0)
    );
    const cands = posOther.length > 0 ? posOther : allOther;
    if (cands.length > 0) {
      const windowSec = 30;
      const windowId = Math.floor(nowMs / (windowSec * 1000));
      const jitter = runtime.metrics.x402Challenges;
      const weights = cands.map((c) => {
        const ev = typeof c.evBps === "number" && c.evBps > 0 ? c.evBps : 0;
        const apr = typeof c.netAprPct === "number" && c.netAprPct > 0 ? c.netAprPct * 10 : 0;
        const evScore = Math.max(1, ev || apr || 1);
        let decay = 1;
        if (typeof c.measuredAt === "string") {
          const ageSec = Math.max(0, (nowMs - Date.parse(c.measuredAt)) / 1000);
          if (Number.isFinite(ageSec)) decay = Math.exp(-ageSec / 3600);
        }
        return Math.max(0.1, evScore * Math.max(0.25, decay));
      });
      let h = 2166136261 >>> 0;
      const seedStr = `${windowId}:${ctxNorm}:${jitter}`;
      for (let i = 0; i < seedStr.length; i++) {
        h ^= seedStr.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      const totalW = weights.reduce((a, b) => a + b, 0);
      let acc = ((h >>> 0) / 4294967296) * totalW;
      let chosen = cands[cands.length - 1];
      for (let i = 0; i < cands.length; i++) {
        acc -= weights[i];
        if (acc <= 0) {
          chosen = cands[i];
          break;
        }
      }
      spotlight = {
        ...chosen,
        selectedReason: "timeweighted_ev_draw",
        windowSec,
        windowId,
      };
    }
  }

  return {
    ...baseWares,
    parlay: {
      context: ctxNorm,
      relevant,
      spotlight,
    },
  };
}

export function build402Response(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  quote: BatchFeeQuote,
  rpcId: unknown,
  resourceUrl: string,
  methodsSummary: string,
  creditsRemaining: number,
  errorMsg?: string,
  affinityChainSlug?: string,
  callerBucket: CallerBucket = "external",
  httpMethod: "POST" | "GET" = "POST",
  freeTrialOffer?: FreeTrial402Offer
): Response {
  runtime.metrics.x402Challenges += 1;
  if (callerBucket === "stacc") {
    runtime.metrics.stacc.challenges402 += 1;
  } else {
    runtime.metrics.external.challenges402 += 1;
  }
  const pr = buildPaymentRequired(
    env,
    runtime,
    pricing,
    quote,
    resourceUrl,
    methodsSummary,
    errorMsg,
    affinityChainSlug,
    httpMethod
  );
  // Keep PAYMENT-REQUIRED HTTP header strictly under 8 KiB (nginx/Apache/undici default header cap)
  // and 100% signable by official @x402/svm & @x402/evm v2.34+ schemes (holosol-native voucher rail stays in JSON body).
  const compactAccepts = pr.accepts
    .filter((a) => !(a.scheme === "batch-settlement" && a.extra?.facilitator === "holosol-native"))
    .map((a) => {
    const ex = a.extra ?? {};
    const leanExtra: Record<string, unknown> = {};
    for (const k of ["feePayer", "facilitator", "decimals", "name", "version", "assetTransferMethod", "receiverAuthorizer", "escrowProgram"]) {
      if (ex[k] !== undefined) leanExtra[k] = ex[k];
    }
    return {
      scheme: a.scheme,
      network: a.network,
      amount: a.amount,
      asset: a.asset,
      payTo: a.payTo,
      maxTimeoutSeconds: a.maxTimeoutSeconds,
      extra: leanExtra,
    };
  });
  const compactHeaderResource = {
    url: pr.resource.url,
    description: pr.resource.description.length > 64 ? `${pr.resource.description.slice(0, 61)}...` : pr.resource.description,
    mimeType: pr.resource.mimeType,
    serviceName: pr.resource.serviceName,
    iconUrl: "https://holosol.xyz/hx402-logo.png",
  };
  const headerPr = {
    x402Version: pr.x402Version,
    resource: compactHeaderResource,
    accepts: compactAccepts,
    extensions: {
      bazaar: pr.extensions.bazaar,
      "sign-in-with-x": pr.extensions["sign-in-with-x"],
    },
  };
  const encoded = encodeHeaderJson(headerPr);
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const isEvmAffinity = Boolean(affinityChainSlug && affinityChainSlug !== "solana" && affinityChainSlug !== "arena");
  const zeroSdkHint =
    errorMsg && /top up at|session unknown|session credits exhausted/i.test(errorMsg)
      ? `${errorMsg}`
      : isEvmAffinity
        ? `Payment Required ($0.001 = 20 cr / 10 reads, $0.01 = 200 cr / 100 reads). Zero-SDK plain URL for viem/ethers/cast: send native gas or USDC/USDT on ${affinityChainSlug} to ${payToEvm} & POST https://holosol.xyz/x402/claim {"chain":"${affinityChainSlug}","txHash":"0x..."} -> https://holosol.xyz/s/<token>/evm/${affinityChainSlug}; or pay per-call via x402 v2 (opt-in 5 free reads: -H "X-Holosol-Trial: 1").`
        : `Payment Required ($0.001 = 20 cr / 10 reads, $0.01 = 200 cr / 100 reads). Zero-SDK plain URL for unmodified web3.js/solana-cli: send SOL or USDC/USDT/USDG to ${env.TREASURY_SOL} & POST https://holosol.xyz/x402/claim {"chain":"solana","txSig":"..."} -> https://holosol.xyz/s/<token>; or pay per-call via x402 v2 (opt-in 5 free reads: -H "X-Holosol-Trial: 1").`;
  const resolvedFreeTrial: FreeTrial402Offer = freeTrialOffer ?? {
    credits: 100,
    standardCalls: 50,
    claimUrl: "https://holosol.xyz/api/trial-key",
    upgradeUrl: "https://holosol.xyz/pricing",
    mppUrl: "https://holosol.xyz/api/mpp/pack",
    note: "POST https://holosol.xyz/api/trial-key for 50 free calls (100 cr, 24h TTL); upgrade at /pricing ($1+ card/USDC) or pay per call via x402",
  };
  const leanExtensions = {
    bazaar: pr.extensions.bazaar,
    "sign-in-with-x": pr.extensions["sign-in-with-x"],
    dynamicPricing: pr.extensions.dynamicPricing,
    agentGuide: {
      summary: pr.extensions.agentGuide.summary,
      manifestUrl: "https://holosol.xyz/.well-known/x402.json",
      claimUrl: "https://holosol.xyz/x402/claim",
      trialKeyUrl: "https://holosol.xyz/api/trial-key",
      freeTrialHeader: "X-Holosol-Trial: 1",
    },
  };
  // Place jsonrpc, id, error FIRST so web3.js/viem/cast/curl print the exact unlock hint on line 4
  // and eliminate 3x duplicated agentGuide / 2x duplicated accepts bloat (~84 KB -> ~15 KB).
  const body = {
    jsonrpc: "2.0",
    id: rpcId ?? null,
    error: {
      code: JSONRPC_ERR_PAYMENT_REQUIRED,
      message: zeroSdkHint,
      data: {
        creditsRequired: quote.totalCredits,
        creditsRemaining,
        liveUsdPerCredit: pricing.liveUsdPerCredit,
        feePerCallUsd: quote.feePerCallUsd,
        methodUsageMult: quote.methodUsageMult,
        callerTierMult: quote.callerTierMult,
        effectiveCostPer1k: pricing.effectiveCostPer1k,
        ...(quote.gmaKeyCount > 0 ? { getMultipleAccountsKeys: quote.gmaKeyCount } : {}),
        x402Version: X402_VERSION,
        zeroSdkClaimEndpoint: "https://holosol.xyz/x402/claim",
        freeTrialHeader: "X-Holosol-Trial: 1",
        freeTrial: resolvedFreeTrial,
      },
    },
    x402Version: X402_VERSION,
    resource: pr.resource,
    accepts: compactAccepts,
    extensions: leanExtensions,
    freeTrialHeader: "X-Holosol-Trial: 1",
    freeTrial: resolvedFreeTrial,
    outputSchema: {
      input: pr.extensions.bazaar.info.input,
      output: pr.extensions.bazaar.info.output,
    },
    x402ManifestUrl: "https://holosol.xyz/.well-known/x402.json",
    feedbackLoop: {
      onchain: {
        slot: runtime.liveFeedback.slot,
        toroSolNavSol: runtime.liveFeedback.toroSolNavSol,
        hx402Mint: "CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D",
        programId: ESCROW_PROGRAM_ID,
      },
      x402: {
        origin: "https://holosol.xyz",
        priceUsd: quote.feePerCallUsd,
        rails: ["solana-usdc", "base-usdc"],
        live402PerHr: runtime.liveFeedback.live402PerHr,
        originsCount: runtime.liveFeedback.originsCount,
        originsLive: runtime.liveFeedback.originsLive,
      },
      ui: {
        url: "https://holosol.xyz",
        pulseUrl: "https://holosol.xyz/pulse",
        loopUrl: "https://holosol.xyz/pulse/api/loop",
        paritySource: "live",
      },
    },
    wares: getRuntimeWaresFor402(runtime, pricing, affinityChainSlug ?? (methodsSummary === "arena_allocate" ? "arena" : "solana")),
  };
  const resp = new Response(JSON.stringify(body, null, 2), {
    status: 402,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-expose-headers":
        "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Holosol-Arena, X-Holosol-Wares, X-Holosol-Top-EV, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Fee-Usd, X-Holosol-Usage-Mult, X-Holosol-Caller-Mult, X-Holosol-Credits-Required, X-Holosol-Credits-Charged, X-Holosol-Credits-Remaining, X-Holosol-Trial-Url, X-Holosol-Trial-Header, X-Holosol-Trial-Credits-Remaining, X-Holosol-Upgrade-Url, X-Holosol-Trial-Remaining, X-Holosol-Trial-Limit, X-Holosol-Cache, X-Holosol-Plane, X-Holosol-Upstream, X-Holosol-Auto-Chunks",
      [HEADER_PAYMENT_REQUIRED]: encoded,
      "x-holosol-trial-url": resolvedFreeTrial.sessionUrl ?? resolvedFreeTrial.claimUrl,
      "x-holosol-trial-header": "X-Holosol-Trial: 1",
      "x-holosol-arena": "https://holosol.xyz/api/x402/arena",
      "x-holosol-wares": "https://holosol.xyz/api/x402/wares.json",
      "x-holosol-top-ev": getRuntimeTopEvHeader(runtime, pricing),
      "x-holosol-price-usd-per-credit": pricing.liveUsdPerCredit.toFixed(9),
      "x-holosol-fee-usd": quote.feePerCallUsd.toFixed(9),
      "x-holosol-usage-mult": quote.methodUsageMult.toFixed(4),
      "x-holosol-caller-mult": quote.callerTierMult.toFixed(4),
      "x-holosol-credits-required": String(quote.totalCredits),
      "x-holosol-credits-remaining": String(creditsRemaining),
      "cache-control": "no-store",
    },
  });
  if (methodsSummary) responseRpcMethodMap.set(resp, methodsSummary);
  return resp;
}

export function buildGetRpc402Response(params: {
  env: GatewayEnv;
  runtime: EdgeRuntime;
  pricing: DynamicPricingSnapshot;
  request: Request;
  resourceUrl: string;
  sampleMethod: string;
  affinityChainSlug?: string;
  extraMeta: Record<string, unknown>;
  nowMs?: number;
}): Response {
  const { env, runtime, pricing, request, resourceUrl, sampleMethod, affinityChainSlug, extraMeta } = params;
  const nowMs = params.nowMs ?? Date.now();
  const cls = classifyCaller(request, env, null);
  const ua = sanitizeUa(request.headers.get("user-agent"));
  const quote = quoteRpcPayload(
    [{ jsonrpc: "2.0", id: 1, method: sampleMethod, params: [] }],
    false,
    runtime,
    pricing,
    undefined,
    nowMs
  );
  runtime.metrics.x402Challenges += 1;
  if (cls.bucket === "stacc") {
    runtime.metrics.stacc.challenges402 += 1;
  } else {
    runtime.metrics.external.challenges402 += 1;
    const fState = runtime.funnel.external;
    fState.challenged402 += 1;
    getOrCreateCallerStage(fState, cls.callerHash, sampleMethod, ua, nowMs).challenged402 = true;
    const safePath = (() => {
      try {
        return new URL(request.url).pathname;
      } catch {
        return "/rpc";
      }
    })();
    const hasPayHdr = Boolean(
      request.headers.get(HEADER_PAYMENT_SIGNATURE) || request.headers.get("x-payment")
    );
    const sub = selectExternalFunnelSubBucket(runtime, safePath, ua, hasPayHdr, false, false);
    sub.challenged402 += 1;
    getOrCreateCallerStage(sub, cls.callerHash, sampleMethod, ua, nowMs).challenged402 = true;
  }

  const pr = buildPaymentRequired(
    env,
    runtime,
    pricing,
    quote,
    resourceUrl,
    sampleMethod,
    undefined,
    affinityChainSlug,
    "GET"
  );
  const compactAccepts = pr.accepts
    .filter((a) => !(a.scheme === "batch-settlement" && a.extra?.facilitator === "holosol-native"))
    .map((a) => {
      const ex = a.extra ?? {};
      const leanExtra: Record<string, unknown> = {};
      for (const k of [
        "feePayer",
        "facilitator",
        "decimals",
        "name",
        "version",
        "assetTransferMethod",
        "receiverAuthorizer",
        "escrowProgram",
      ]) {
        if (ex[k] !== undefined) leanExtra[k] = ex[k];
      }
      return {
        scheme: a.scheme,
        network: a.network,
        amount: a.amount,
        asset: a.asset,
        payTo: a.payTo,
        maxTimeoutSeconds: a.maxTimeoutSeconds,
        extra: leanExtra,
      };
    });
  const compactHeaderResource = {
    url: pr.resource.url,
    description:
      pr.resource.description.length > 64 ? `${pr.resource.description.slice(0, 61)}...` : pr.resource.description,
    mimeType: pr.resource.mimeType,
    serviceName: pr.resource.serviceName,
    iconUrl: "https://holosol.xyz/hx402-logo.png",
  };
  const headerPr = {
    x402Version: pr.x402Version,
    resource: compactHeaderResource,
    accepts: compactAccepts,
    extensions: {
      bazaar: pr.extensions.bazaar,
      "sign-in-with-x": pr.extensions["sign-in-with-x"],
    },
  };
  const encoded = encodeHeaderJson(headerPr);
  const body = {
    x402Version: pr.x402Version,
    error: `Payment Required: POST JSON-RPC 2.0 to ${resourceUrl} with PAYMENT-SIGNATURE (x402 v2), or get a 365d prepaid USDC API key at https://holosol.xyz/pricing`,
    resource: headerPr.resource,
    accepts: compactAccepts,
    extensions: headerPr.extensions,
    ...extraMeta,
    pricingUrl: "https://holosol.xyz/pricing",
  };
  const commonHeaders: Record<string, string> = {
    "access-control-allow-origin": "*",
    "access-control-expose-headers":
      "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Holosol-Arena, X-Holosol-Wares, X-Holosol-Top-EV, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Fee-Usd, X-Holosol-Credits-Required",
    [HEADER_PAYMENT_REQUIRED]: encoded,
    "x-holosol-price-usd-per-credit": pricing.liveUsdPerCredit.toFixed(9),
    "x-holosol-fee-usd": quote.feePerCallUsd.toFixed(9),
    "x-holosol-credits-required": String(quote.totalCredits),
    vary: "Accept",
    "cache-control": "no-store",
  };
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  const wantsHtml = request.method === "GET" && accept.includes("text/html") && !accept.includes("application/json");
  if (wantsHtml) {
    const chainName = String(extraMeta.name || extraMeta.chain || "Solana Mainnet");
    const curlSample = `curl -sX POST ${resourceUrl} -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"${sampleMethod}","params":[]}'`;
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Holosol ${esc(chainName)} RPC · x402 v2</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:24px 14px;background:#05070b;color:#edf2fc;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
.card{max-width:680px;margin:0 auto;background:#0d121d;border:1px solid #245745;border-radius:14px;padding:18px;display:grid;gap:12px}
.top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px}
.pill{padding:3px 9px;border-radius:999px;background:#0a221a;border:1px solid #266b51;color:#52ffa8;font-size:11px;font-weight:800}
.url{font-size:16px;font-weight:900;color:#52ffa8;word-break:break-all}
.meta{color:#8fa2bf;font-size:12px}
.cta{display:inline-block;text-align:center;text-decoration:none;background:linear-gradient(90deg,#52ffa8,#22d3ee);color:#04120b;font-weight:900;font-size:13px;padding:11px 16px;border-radius:9px}
pre{margin:0;background:#060910;border:1px solid #1b283f;border-radius:8px;padding:10px;color:#cde4ff;white-space:pre-wrap;word-break:break-all;font-size:11.5px}
.links{display:flex;flex-wrap:wrap;gap:8px}
.lnk{color:#c5d4ec;text-decoration:none;background:#0a111d;border:1px solid #1f2e48;border-radius:6px;padding:5px 9px;font-size:11.5px;font-weight:700}
.lnk:hover{border-color:#52ffa8;color:#52ffa8}
</style>
</head>
<body>
<div class="card">
  <div class="top">
    <span class="pill">HOLOSOL ${esc(chainName.toUpperCase())} RPC</span>
    <span class="pill">$${quote.feePerCallUsd.toFixed(4)} USDC / CALL · x402 v2</span>
  </div>
  <div class="url">${esc(resourceUrl)}</div>
  <div class="meta">POST JSON-RPC 2.0 with x402 v2 <code>PAYMENT-SIGNATURE</code> (Solana &amp; Base USDC, PayAI) or use a drop-in 365d prepaid USDC API key (<code>/s/&lt;token&gt;</code>, 0 sign-up, unmodified web3.js / viem / solana-cli).</div>
  <div><a class="cta" href="https://holosol.xyz/pricing">Get Monthly / Prepaid USDC API Key ($1 / $9 / $29 / $99) -&gt;</a></div>
  <pre>${esc(curlSample)}</pre>
  <div class="links">
    <a class="lnk" href="https://holosol.xyz/#keys">Prepaid Keys (#keys)</a>
    <a class="lnk" href="https://holosol.xyz/x402/claim">Zero-SDK Claim</a>
    <a class="lnk" href="https://holosol.xyz/.well-known/x402.json">x402.json</a>
    <a class="lnk" href="https://holosol.xyz/x402/pricing">/x402/pricing</a>
  </div>
</div>
</body>
</html>`;
    return new Response(html, {
      status: 402,
      headers: {
        ...commonHeaders,
        "content-type": "text/html; charset=utf-8",
      },
    });
  }
  return new Response(request.method === "HEAD" ? null : JSON.stringify(body, null, 2), {
    status: 402,
    headers: {
      ...commonHeaders,
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function extractApiKey(request: Request, url: URL): string | null {
  const qk = url.searchParams.get("api-key") ?? url.searchParams.get("key");
  if (qk && qk.trim().length > 0) return qk.trim();
  const hk = request.headers.get("x-api-key");
  if (hk && hk.trim().length > 0) return hk.trim();
  const auth = request.headers.get("authorization");
  if (auth) {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m && m[1].trim().length > 0) return m[1].trim();
  }
  return null;
}

interface PaymentPayloadInput {
  x402Version?: number;
  accepted?: {
    scheme?: string;
    network?: string;
    amount?: string;
    asset?: string;
    payTo?: string;
    extra?: unknown;
  };
  payload?: Record<string, unknown>;
}

interface VerifiedSettlement {
  sessionToken: string;
  payer: string;
  transaction: string;
  network: string;
  creditsMinted: number;
  usdSettled: number;
}

function safeScalarStr(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return String(v);
  return "";
}

/**
 * With `retry`, the payer has paid or may have, so they must not be asked for
 * another payment. Without `afterSecs`, repeating this one will not help either.
 */
interface PaymentRefusal { ok: false; error: string; retry?: { code: string; afterSecs?: number; pendingToken?: string } }

/** A 402 would show a new price and invite a second payment. */
function retryPaymentResponse(error: string, retry: NonNullable<PaymentRefusal["retry"]>, id: unknown = null): Response {
  const pending = retry.pendingToken ? { pendingToken: retry.pendingToken } : {};
  return Response.json(
    { jsonrpc: "2.0", id, error: { code: -32003, message: error, data: { code: retry.code, ...pending } }, code: retry.code, ...pending },
    {
      status: retry.afterSecs ? 503 : 409,
      headers: {
        "access-control-allow-origin": "*", "access-control-expose-headers": "Retry-After", "cache-control": "no-store",
        ...(retry.afterSecs ? { "retry-after": String(retry.afterSecs) } : {}),
      },
    }
  );
}

const RECORDS_DOWN: PaymentRefusal = {
  ok: false, error: "Payment records are unavailable. Send this same payment again. Do not pay again.",
  retry: { code: "CLAIM_STORE_UNAVAILABLE", afterSecs: 5 },
};

const PAYMENT_USED: PaymentRefusal = {
  ok: false,
  error: "This payment was already used or is reserved by a claim. Do not pay again for the same purchase. If you claimed it, repeat that claim with the same claimSecret or topUpToken. If a reply gave you a sessionToken or pendingToken, use the newest one. Otherwise contact support with the transaction ID.",
  retry: { code: "PAYMENT_ALREADY_USED" },
};
const CREDITING: PaymentRefusal = {
  ok: false, error: "This payment is being credited. Send it again shortly. Do not pay again.",
  retry: { code: "REPLAY_IN_FLIGHT", afterSecs: 5 },
};
const UNCONFIRMED: PaymentRefusal = {
  ok: false, error: "We could not confirm this payment yet. Send this same payment again. Do not pay again unless your wallet shows that it failed.",
  retry: { code: "PAYMENT_UNCONFIRMED", afterSecs: 5 },
};

async function mintNativeSession(
  env: GatewayEnv, runtime: EdgeRuntime, chain: string, txId: string, payer: string, credits: number, usd: number
): Promise<{ ok: true; token: string } | PaymentRefusal> {
  const token = `hs_${crypto.randomUUID().replace(/-/g, "")}`;
  const lock = { settledAtMs: Date.now(), source: `x402-native-${chain}` };
  const create = { token, payer, credits, createdAtMs: Date.now() };
  if (!env.FUNNEL_DO) {
    if (!(await lockClaimedTxInKv(env, runtime, chain, txId, lock, true))) {
      return { ok: false, error: "failed to persist replay lock" };
    }
    runtime.sessions.set(token, create);
    return { ok: true, token };
  }
  const canonical = chain === "solana" ? txId : txId.toLowerCase();
  const paid = await creditTransaction(env, runtime, chain, canonical, {
    token, proven: false, create, credits, usd, lock, receipt: { chain, txId: canonical, payer },
  });
  if (paid.ok) return { ok: true, token: paid.session.token };
  if (paid.reason === "busy") return CREDITING;
  if (paid.reason !== "unavailable") return PAYMENT_USED;
  return paid.pendingToken
    ? { ok: false, retry: { ...RECORDS_DOWN.retry!, pendingToken: paid.pendingToken },
        error: "Payment records are unavailable. Save pendingToken, then send this same payment again. Do not pay again. If it is refused as already used, pendingToken holds your credits." }
    : RECORDS_DOWN;
}

export async function verifyAndSettlePayment(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  quote: BatchFeeQuote,
  payPayload: PaymentPayloadInput
): Promise<{ ok: true; settlement: VerifiedSettlement } | PaymentRefusal> {
  if (
    payPayload.x402Version !== X402_VERSION ||
    !payPayload.accepted ||
    typeof payPayload.accepted !== "object" ||
    !payPayload.payload ||
    typeof payPayload.payload !== "object"
  ) {
    return { ok: false, error: "invalid x402 v2 PaymentPayload shape" };
  }
  const { scheme, network, asset, payTo } = payPayload.accepted;
  const p = payPayload.payload;
  const payToEvm = (env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT).toLowerCase();

  if (scheme === "batch-settlement" && network === SOLANA_MAINNET_CAIP2) {
    // A voucher proves who signed it, not that its channel holds any money.
    // Nothing here can check the deposit, so crediting one gives credits away.
    return { ok: false, error: "voucher deposit cannot be verified; use an exact payment" };
  }

  if (scheme === "exact" && network === ELYSIUM_CAIP2) {
    const txHash = safeScalarStr(p.txHash).trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return { ok: false, error: "invalid Elysium txHash" };
    }
    const replayChk = await txReplayState(env, runtime, "elysium", txHash.toLowerCase());
    if (replayChk.kvError) {
      return RECORDS_DOWN;
    }
    if (replayChk.claimed) {
      return PAYMENT_USED;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    let receiptJson: {
      result?: {
        status?: string;
        from?: string;
        logs?: Array<{ address?: string; topics?: string[]; data?: string }>;
      };
    };
    try {
      const own = ownedOnly(env, "evm")
        ? selectEvmReadCandidates(env, runtime, "elysium", undefined, "evm-elysium")[0]
        : { url: env.ELYSIUM_RPC, headers: { "content-type": "application/json" } };
      if (!own) return UNCONFIRMED;
      const receiptResp = await fetch(own.url, {
        method: "POST",
        signal: ac.signal,
        headers: own.headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getTransactionReceipt",
          params: [txHash],
        }),
      });
      if (!receiptResp.ok) {
        return UNCONFIRMED;
      }
      receiptJson = (await receiptResp.json()) as typeof receiptJson;
    } catch {
      return UNCONFIRMED;
    } finally {
      clearTimeout(timer);
    }
    const r = receiptJson.result;
    if (!r) return UNCONFIRMED;
    if (r.status !== "0x1" || !Array.isArray(r.logs)) {
      return { ok: false, error: "Elysium transaction not confirmed" };
    }
    const targetCa = env.NOFLOWERS_CA.toLowerCase();
    const minWei = BigInt(quote.noflowersWeiAmount);
    let matchedWei = 0n;
    for (const log of r.logs) {
      if (
        String(log.address ?? "").toLowerCase() === targetCa &&
        Array.isArray(log.topics) &&
        log.topics.length >= 3 &&
        log.topics[0].toLowerCase() === ERC20_TRANSFER_TOPIC0
      ) {
        const toAddr = "0x" + log.topics[2].slice(-40).toLowerCase();
        if (toAddr === payToEvm && typeof log.data === "string" && /^0x[0-9a-fA-F]+$/.test(log.data)) {
          matchedWei += BigInt(log.data);
        }
      }
    }
    if (matchedWei < minWei || matchedWei <= 0n) {
      return { ok: false, error: "NOFLOWERS transfer amount below required live price" };
    }
    const usdSettled = Number(matchedWei) / NOFLOWERS_WEI_PER_USD;
    const creditsMinted = Math.max(quote.totalCredits, Math.floor(usdSettled / pricing.liveUsdPerCredit));
    const payer = r.from ?? "elysium-payer";
    const minted = await mintNativeSession(env, runtime, "elysium", txHash, payer, creditsMinted, usdSettled);
    if (!minted.ok) return minted;
    const token = minted.token;
    runtime.metrics.noflowersWeiSettled += matchedWei;
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.settledRevenueUsd += usdSettled;
    return {
      ok: true,
      settlement: {
        sessionToken: token,
        payer,
        transaction: txHash,
        network: ELYSIUM_CAIP2,
        creditsMinted,
        usdSettled,
      },
    };
  }

  if (scheme === "exact" && network === SOLANA_MAINNET_CAIP2) {
    const txSig = safeScalarStr(p.signature).trim();
    if (!txSig || txSig.length < 64) {
      return { ok: false, error: "provide confirmed Solana tx signature in payload.signature" };
    }
    const replayChk = await txReplayState(env, runtime, "solana", txSig);
    if (replayChk.kvError) {
      return RECORDS_DOWN;
    }
    if (replayChk.claimed) {
      return PAYMENT_USED;
    }
    const solCandidates = selectSolanaReadCandidates(
      env,
      runtime,
      [{ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [txSig] }],
      Date.now()
    );
    if (!ownedOnly(env, "solana") && solCandidates.length > 0 && !solCandidates.some((c) => c.url.includes("api.mainnet-beta.solana.com"))) {
      const hasRealOrigin = solCandidates.some((c) => !c.url.includes(".test") && !c.url.includes(".mock"));
      if (hasRealOrigin) {
        solCandidates.push({
          url: "https://api.mainnet-beta.solana.com",
          planeLabel: "solana-public-fallback",
          headers: { "content-type": "application/json", "user-agent": "holosol-x402/2" },
        });
      }
    }
    if (solCandidates.length === 0) {
      return UNCONFIRMED;
    }
    if (payTo && payTo !== env.TREASURY_SOL && payTo !== env.TREASURY_SOL_PREVIOUS?.trim()) {
      return { ok: false, error: "payTo mismatch" };
    }
    type SolanaTxReply = {
      error?: { code?: number };
      result?: {
        blockTime?: number | null;
        meta?: {
          err?: unknown;
          preBalances?: number[];
          postBalances?: number[];
          preTokenBalances?: Array<{ accountIndex?: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
          postTokenBalances?: Array<{ accountIndex?: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
        };
        transaction?: { message?: { accountKeys?: Array<string | { pubkey?: string; signer?: boolean }> } };
      };
    };
    let txData: SolanaTxReply | null = null as SolanaTxReply | null;
    for (const cand of solCandidates) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        const txResp = await fetch(cand.url, {
          method: "POST",
          signal: ac.signal,
          headers: cand.headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "getTransaction",
            params: [txSig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }],
          }),
        });
        if (!txResp.ok) continue;
        txData = (await txResp.json()) as SolanaTxReply;
        if (txData?.result) break;
      } catch {
        // try next candidate
      } finally {
        clearTimeout(timer);
      }
    }
    const meta = txData?.result?.meta;
    if (!meta && (txData as { error?: { code?: number } } | null)?.error?.code === -32602) {
      return { ok: false, error: "provide a valid Solana transaction signature" };
    }
    if (!txData || !meta) return UNCONFIRMED;
    if (meta.err !== null) {
      return { ok: false, error: "Solana transaction not confirmed or failed" };
    }
    if (signedByTreasury(env, txData.result?.transaction?.message?.accountKeys)) {
      return { ok: false, error: OWN_TRANSFER };
    }
    const treasuries = acceptedSolTreasuries(env, txData.result?.blockTime).filter((t) => !payTo || t === payTo);
    if (treasuries.length === 0) {
      return { ok: false, error: "This transfer does not count as a payment: it went to the wrong wallet or was made before that wallet took payments." };
    }
    const keys = (txData.result?.transaction?.message?.accountKeys ?? []).map((k) =>
      typeof k === "string" ? k : String(k.pubkey ?? "")
    );
    const payer = keys[0] || "solana-payer";
    if (sentForPayer(meta, keys[0]) && Date.now() / 1000 - (txData.result?.blockTime ?? Infinity) < FACILITATED_CLAIM_WAIT_SECS) {
      return {
        ok: false, error: `${PAYMENT_SETTLING} Send it again in two minutes. Do not pay again.`,
        retry: { code: "PAYMENT_SETTLING", afterSecs: FACILITATED_CLAIM_WAIT_SECS },
      };
    }

    let creditsMinted = 0;
    let usdSettled = 0;

    if (asset === USDC_MAINNET_MINT) {
      const pre = (meta.preTokenBalances ?? [])
        .filter((b) => treasuries.includes(b.owner ?? "") && b.mint === USDC_MAINNET_MINT)
        .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
      const post = (meta.postTokenBalances ?? [])
        .filter((b) => treasuries.includes(b.owner ?? "") && b.mint === USDC_MAINNET_MINT)
        .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
      const deltaMicro = post - pre;
      if (deltaMicro < BigInt(quote.usdcMicroAmount)) {
        return { ok: false, error: "USDC transfer delta below required live price" };
      }
      runtime.metrics.usdcMicroSettled += Number(deltaMicro);
      creditsMinted = Math.max(quote.totalCredits, Math.floor(Number(deltaMicro) / pricing.microUsdcPerCredit));
      usdSettled = Number(deltaMicro) / 1_000_000;
    } else if (asset === NATIVE_SOL_ASSET) {
      const paid = treasuries.map((t) => keys.indexOf(t)).filter((i) => i >= 0);
      if (paid.length === 0) return { ok: false, error: "treasury not found in transaction accounts" };
      const deltaLamports = paid.reduce((sum, i) => sum + (meta.postBalances?.[i] ?? 0) - (meta.preBalances?.[i] ?? 0), 0);
      if (deltaLamports < quote.solLamportsAmount) {
        return { ok: false, error: "SOL transfer delta below required live price" };
      }
      runtime.metrics.solLamportsSettled += deltaLamports;
      creditsMinted = Math.max(quote.totalCredits, Math.floor(deltaLamports / pricing.lamportsPerCredit));
      usdSettled = (deltaLamports / 1e9) * SOL_USD_REF;
    } else {
      return { ok: false, error: "unsupported Solana exact asset" };
    }

    const minted = await mintNativeSession(env, runtime, "solana", txSig, payer, creditsMinted, usdSettled);
    if (!minted.ok) return minted;
    const token = minted.token;
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.settledRevenueUsd += usdSettled;
    return {
      ok: true,
      settlement: {
        sessionToken: token,
        payer,
        transaction: txSig,
        network: SOLANA_MAINNET_CAIP2,
        creditsMinted,
        usdSettled,
      },
    };
  }

  return { ok: false, error: `unsupported rail: ${String(scheme)} on ${String(network)}` };
}

export async function probeHeliusEdgeHealth(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  nowMs = Date.now()
): Promise<{ healthy: boolean; slot: number; rttMs: number; configured: boolean; error?: string }> {
  const candidates = selectSolanaReadCandidates(
    env,
    runtime,
    [{ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }],
    nowMs
  );
  if (candidates.length === 0) {
    return { healthy: false, slot: 0, rttMs: 0, configured: false, error: "HELIUS_RPC_URL secret not configured" };
  }
  const cached = runtime.metrics.heliusHealthCache;
  const cacheTtlMs = cached?.healthy ? 15_000 : 5_000;
  if (cached && nowMs - cached.checkedAtMs < cacheTtlMs) {
    return {
      healthy: cached.healthy,
      slot: cached.slot,
      rttMs: cached.rttMs,
      configured: true,
      ...(cached.error ? { error: cached.error } : {}),
    };
  }
  let lastRttMs = 0;
  let lastErr = "upstream unavailable";
  for (const cand of candidates) {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2500);
    try {
      const resp = await fetch(cand.url, {
        method: "POST",
        signal: ac.signal,
        headers: cand.headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
      });
      const rttMs = Date.now() - started;
      lastRttMs = rttMs;
      if (!resp.ok) {
        lastErr = `upstream HTTP ${resp.status}`;
        continue;
      }
      const data = (await resp.json()) as { result?: number };
      const slot = Number.isFinite(Number(data.result)) ? Number(data.result) : 0;
      if (slot > 0) {
        runtime.metrics.heliusHealthCache = { checkedAtMs: nowMs, healthy: true, slot, rttMs };
        return { healthy: true, slot, rttMs, configured: true };
      }
      lastErr = "invalid slot response";
    } catch (err) {
      lastRttMs = Date.now() - started;
      lastErr = redactSecrets(err instanceof Error ? err.message : String(err), env.HELIUS_RPC_URL);
    } finally {
      clearTimeout(timer);
    }
  }
  runtime.metrics.heliusHealthCache = { checkedAtMs: nowMs, healthy: false, slot: 0, rttMs: lastRttMs, error: lastErr };
  return { healthy: false, slot: 0, rttMs: lastRttMs, configured: true, error: lastErr };
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, idx: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Transparently auto-chunks `getMultipleAccounts` (>100 keys up to 10,000) into
 * `<= 100`-key Helius RPC chunks with bounded concurrency and exact key-order reassembly.
 */
export async function executeAutoChunkedGetMultipleAccounts(
  req: JsonRpcRequest,
  upstreamUrl: string,
  upstreamHeaders: Record<string, string> = { "content-type": "application/json" },
  proxy?: DurableObjectStubLike,
  region?: LedgerRegion
): Promise<{
  ok: true;
  responseObj: Record<string, unknown>;
  chunks: number;
  upstream429: boolean;
} | { ok: false; status: number; message: string; upstream429: boolean }> {
  const params = Array.isArray(req.params) ? req.params : [];
  const allKeys = Array.isArray(params[0]) ? params[0] : [];
  const configParam = params.length > 1 ? params[1] : undefined;

  const chunks: unknown[][] = [];
  for (let i = 0; i < allKeys.length; i += UPSTREAM_GMA_CHUNK_SIZE) {
    chunks.push(allKeys.slice(i, i + UPSTREAM_GMA_CHUNK_SIZE));
  }
  if (chunks.length === 0) chunks.push([]);

  let saw429 = false;
  const chunkResults = await runWithConcurrency(chunks, MAX_CHUNK_CONCURRENCY, async (chunkKeys, idx) => {
    const chunkParams = configParam !== undefined ? [chunkKeys, configParam] : [chunkKeys];
    const resp = await candidateFetch(proxy, upstreamUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({
        jsonrpc: req.jsonrpc ?? "2.0",
        id: `${String(req.id ?? 1)}-chunk-${idx}`,
        method: "getMultipleAccounts",
        params: chunkParams,
      }),
    }, region);
    if (resp.status === 429) saw429 = true;
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false as const, status: resp.status, error: `Upstream helius-edge HTTP ${resp.status}` };
    }
    const parsed = JSON.parse(text) as {
      result?: { context?: { slot?: number; apiVersion?: string }; value?: unknown[] };
      error?: { code?: number; message?: string };
    };
    if (parsed.error) {
      return {
        ok: false as const,
        status: 502,
        error: redactSecrets(parsed.error.message ?? "Upstream JSON-RPC error", upstreamUrl),
      };
    }
    const vals = Array.isArray(parsed.result?.value) ? parsed.result!.value! : [];
    return {
      ok: true as const,
      slot: Number(parsed.result?.context?.slot ?? 0),
      apiVersion: parsed.result?.context?.apiVersion,
      values: vals,
    };
  });

  const failed = chunkResults.find((r) => !r.ok);
  if (failed && !failed.ok) {
    return { ok: false, status: failed.status, message: failed.error, upstream429: saw429 };
  }

  let maxSlot = 0;
  let apiVersion: string | undefined;
  const mergedValues: unknown[] = [];
  for (const r of chunkResults) {
    if (r.ok) {
      if (r.slot > maxSlot) maxSlot = r.slot;
      if (!apiVersion && r.apiVersion) apiVersion = r.apiVersion;
      for (const v of r.values) mergedValues.push(v);
    }
  }

  return {
    ok: true,
    chunks: chunks.length,
    upstream429: saw429,
    responseObj: {
      jsonrpc: req.jsonrpc ?? "2.0",
      id: req.id ?? null,
      result: {
        context: {
          slot: maxSlot,
          ...(apiVersion ? { apiVersion } : {}),
        },
        value: mergedValues,
      },
    },
  };
}

export async function executeAutoChunkedGetSignatureStatuses(
  req: JsonRpcRequest,
  upstreamUrl: string,
  upstreamHeaders: Record<string, string> = { "content-type": "application/json" },
  proxy?: DurableObjectStubLike,
  region?: LedgerRegion
): Promise<{
  ok: true;
  responseObj: Record<string, unknown>;
  chunks: number;
  upstream429: boolean;
} | { ok: false; status: number; message: string; upstream429: boolean }> {
  const params = Array.isArray(req.params) ? req.params : [];
  const allSigs = Array.isArray(params[0]) ? params[0] : [];
  const configParam = params.length > 1 ? params[1] : undefined;

  const chunks: unknown[][] = [];
  for (let i = 0; i < allSigs.length; i += UPSTREAM_SIG_STATUS_CHUNK_SIZE) {
    chunks.push(allSigs.slice(i, i + UPSTREAM_SIG_STATUS_CHUNK_SIZE));
  }
  if (chunks.length === 0) chunks.push([]);

  let saw429 = false;
  const chunkResults = await runWithConcurrency(chunks, MAX_CHUNK_CONCURRENCY, async (chunkSigs, idx) => {
    const chunkParams = configParam !== undefined ? [chunkSigs, configParam] : [chunkSigs];
    const resp = await candidateFetch(proxy, upstreamUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({
        jsonrpc: req.jsonrpc ?? "2.0",
        id: `${String(req.id ?? 1)}-sigchunk-${idx}`,
        method: "getSignatureStatuses",
        params: chunkParams,
      }),
    }, region);
    if (resp.status === 429) saw429 = true;
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false as const, status: resp.status, error: `Upstream HTTP ${resp.status}` };
    }
    const parsed = JSON.parse(text) as {
      result?: { context?: { slot?: number; apiVersion?: string }; value?: unknown[] };
      error?: { message?: string };
    };
    if (parsed.error) {
      return { ok: false as const, status: 502, error: redactSecrets(parsed.error.message ?? "Upstream RPC error", upstreamUrl) };
    }
    return {
      ok: true as const,
      slot: Number(parsed.result?.context?.slot ?? 0),
      apiVersion: parsed.result?.context?.apiVersion,
      values: Array.isArray(parsed.result?.value) ? parsed.result!.value! : [],
    };
  });

  const failed = chunkResults.find((r) => !r.ok);
  if (failed && !failed.ok) {
    return { ok: false, status: failed.status, message: failed.error, upstream429: saw429 };
  }
  let maxSlot = 0;
  let apiVersion: string | undefined;
  const mergedValues: unknown[] = [];
  for (const r of chunkResults) {
    if (r.ok) {
      if (r.slot > maxSlot) maxSlot = r.slot;
      if (!apiVersion && r.apiVersion) apiVersion = r.apiVersion;
      for (const v of r.values) mergedValues.push(v);
    }
  }
  return {
    ok: true,
    chunks: chunks.length,
    upstream429: saw429,
    responseObj: {
      jsonrpc: req.jsonrpc ?? "2.0",
      id: req.id ?? null,
      result: {
        context: { slot: maxSlot, ...(apiVersion ? { apiVersion } : {}) },
        value: mergedValues,
      },
    },
  };
}

export async function executeAutoPaginatedGetSignaturesForAddress(
  req: JsonRpcRequest,
  upstreamUrl: string,
  upstreamHeaders: Record<string, string> = { "content-type": "application/json" },
  proxy?: DurableObjectStubLike,
  region?: LedgerRegion
): Promise<{
  ok: true;
  responseObj: Record<string, unknown>;
  chunks: number;
  upstream429: boolean;
} | { ok: false; status: number; message: string; upstream429: boolean }> {
  const params = Array.isArray(req.params) ? req.params : [];
  const address = params[0];
  const baseCfg =
    params[1] && typeof params[1] === "object"
      ? { ...(params[1] as Record<string, unknown>) }
      : {};
  const targetLimit = Math.min(
    MAX_GET_SIGNATURES_FOR_ADDRESS_LIMIT,
    Math.max(1, Number(baseCfg.limit ?? UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE))
  );

  const merged: Array<Record<string, unknown>> = [];
  let cursorBefore: string | undefined =
    typeof baseCfg.before === "string" && baseCfg.before.length > 0 ? baseCfg.before : undefined;
  let pages = 0;
  let saw429 = false;
  const maxPages = Math.ceil(targetLimit / UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE);

  while (merged.length < targetLimit && pages < maxPages) {
    const remaining = targetLimit - merged.length;
    const pageLimit = Math.min(UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE, remaining);
    const pageCfg: Record<string, unknown> = { ...baseCfg, limit: pageLimit };
    if (cursorBefore) pageCfg.before = cursorBefore;

    pages += 1;
    const resp = await candidateFetch(proxy, upstreamUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({
        jsonrpc: req.jsonrpc ?? "2.0",
        id: `${String(req.id ?? 1)}-page-${pages}`,
        method: "getSignaturesForAddress",
        params: [address, pageCfg],
      }),
    }, region);
    if (resp.status === 429) saw429 = true;
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false, status: resp.status, message: `Upstream HTTP ${resp.status}`, upstream429: saw429 };
    }
    const parsed = JSON.parse(text) as {
      result?: Array<Record<string, unknown>>;
      error?: { message?: string };
    };
    if (parsed.error) {
      return { ok: false, status: 502, message: redactSecrets(parsed.error.message ?? "Upstream RPC error", upstreamUrl), upstream429: saw429 };
    }
    const items = Array.isArray(parsed.result) ? parsed.result : [];
    for (const item of items) {
      if (merged.length < targetLimit) merged.push(item);
    }
    if (items.length < pageLimit) break;
    const lastSig = items[items.length - 1]?.signature;
    if (typeof lastSig !== "string" || lastSig.length === 0) break;
    cursorBefore = lastSig;
  }

  return {
    ok: true,
    chunks: pages,
    upstream429: saw429,
    responseObj: {
      jsonrpc: req.jsonrpc ?? "2.0",
      id: req.id ?? null,
      result: merged,
    },
  };
}

export async function executeAutoSplitGetBlocks(
  req: JsonRpcRequest,
  upstreamUrl: string,
  upstreamHeaders: Record<string, string> = { "content-type": "application/json" },
  proxy?: DurableObjectStubLike,
  region?: LedgerRegion
): Promise<{
  ok: true;
  responseObj: Record<string, unknown>;
  chunks: number;
  upstream429: boolean;
} | { ok: false; status: number; message: string; upstream429: boolean }> {
  const params = Array.isArray(req.params) ? req.params : [];
  const startSlot = Math.trunc(Number(params[0]));
  const endSlot = Math.trunc(Number(params[1]));
  const configParam = params.length > 2 ? params[2] : undefined;

  const windows: Array<[number, number]> = [];
  for (let s = startSlot; s <= endSlot; s += UPSTREAM_GET_BLOCKS_WINDOW) {
    windows.push([s, Math.min(s + UPSTREAM_GET_BLOCKS_WINDOW - 1, endSlot)]);
  }

  let saw429 = false;
  const winResults = await runWithConcurrency(windows, MAX_CHUNK_CONCURRENCY, async ([s, e], idx) => {
    const winParams = configParam !== undefined ? [s, e, configParam] : [s, e];
    const resp = await candidateFetch(proxy, upstreamUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({
        jsonrpc: req.jsonrpc ?? "2.0",
        id: `${String(req.id ?? 1)}-blkwin-${idx}`,
        method: "getBlocks",
        params: winParams,
      }),
    }, region);
    if (resp.status === 429) saw429 = true;
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false as const, status: resp.status, error: `Upstream HTTP ${resp.status}` };
    }
    const parsed = JSON.parse(text) as { result?: number[]; error?: { message?: string } };
    if (parsed.error) {
      return { ok: false as const, status: 502, error: redactSecrets(parsed.error.message ?? "Upstream RPC error", upstreamUrl) };
    }
    return { ok: true as const, slots: Array.isArray(parsed.result) ? parsed.result : [] };
  });

  const failed = winResults.find((r) => !r.ok);
  if (failed && !failed.ok) {
    return { ok: false, status: failed.status, message: failed.error, upstream429: saw429 };
  }
  const slotSet = new Set<number>();
  for (const r of winResults) {
    if (r.ok) {
      for (const sl of r.slots) slotSet.add(Number(sl));
    }
  }
  const sorted = Array.from(slotSet).sort((a, b) => a - b);
  return {
    ok: true,
    chunks: windows.length,
    upstream429: saw429,
    responseObj: {
      jsonrpc: req.jsonrpc ?? "2.0",
      id: req.id ?? null,
      result: sorted,
    },
  };
}

export async function executeAutoSplitEthGetLogs(
  req: JsonRpcRequest,
  upstreamUrl: string,
  upstreamHeaders: Record<string, string> = { "content-type": "application/json" },
  proxy?: DurableObjectStubLike,
  region?: LedgerRegion
): Promise<{
  ok: true;
  responseObj: Record<string, unknown>;
  chunks: number;
  upstream429: boolean;
} | { ok: false; status: number; message: string; upstream429: boolean }> {
  const params = Array.isArray(req.params) ? req.params : [];
  const filter =
    params[0] && typeof params[0] === "object" ? (params[0] as Record<string, unknown>) : {};
  const fromB = parseHexOrIntBlock(filter.fromBlock);
  const toB = parseHexOrIntBlock(filter.toBlock);
  if (fromB === null || toB === null || toB < fromB) {
    return { ok: false, status: 400, message: "invalid eth_getLogs block range", upstream429: false };
  }

  const windows: Array<[number, number]> = [];
  for (let b = fromB; b <= toB; b += UPSTREAM_ETH_GET_LOGS_CHUNK) {
    windows.push([b, Math.min(b + UPSTREAM_ETH_GET_LOGS_CHUNK - 1, toB)]);
  }

  let saw429 = false;
  const winResults = await runWithConcurrency(windows, MAX_CHUNK_CONCURRENCY, async ([s, e], idx) => {
    const chunkFilter = {
      ...filter,
      fromBlock: `0x${s.toString(16)}`,
      toBlock: `0x${e.toString(16)}`,
    };
    const resp = await candidateFetch(proxy, upstreamUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({
        jsonrpc: req.jsonrpc ?? "2.0",
        id: `${String(req.id ?? 1)}-logwin-${idx}`,
        method: "eth_getLogs",
        params: [chunkFilter],
      }),
    }, region);
    if (resp.status === 429) saw429 = true;
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false as const, status: resp.status, error: `Upstream HTTP ${resp.status}` };
    }
    const parsed = JSON.parse(text) as { result?: unknown[]; error?: { message?: string } };
    if (parsed.error) {
      return { ok: false as const, status: 502, error: redactSecrets(parsed.error.message ?? "Upstream RPC error", upstreamUrl) };
    }
    return { ok: true as const, logs: Array.isArray(parsed.result) ? parsed.result : [] };
  });

  const failed = winResults.find((r) => !r.ok);
  if (failed && !failed.ok) {
    return { ok: false, status: failed.status, message: failed.error, upstream429: saw429 };
  }
  const mergedLogs: unknown[] = [];
  for (const r of winResults) {
    if (r.ok) {
      for (const l of r.logs) mergedLogs.push(l);
    }
  }
  return {
    ok: true,
    chunks: windows.length,
    upstream429: saw429,
    responseObj: {
      jsonrpc: req.jsonrpc ?? "2.0",
      id: req.id ?? null,
      result: mergedLogs,
    },
  };
}

export async function executeUncappedItem(
  req: JsonRpcRequest,
  upstreamUrl: string,
  upstreamHeaders: Record<string, string> = { "content-type": "application/json" },
  proxy?: DurableObjectStubLike,
  region?: LedgerRegion
): Promise<{
  ok: true;
  responseObj: Record<string, unknown>;
  chunks: number;
  upstream429: boolean;
} | { ok: false; status: number; message: string; upstream429: boolean }> {
  switch (req.method) {
    case "getMultipleAccounts":
      return executeAutoChunkedGetMultipleAccounts(req, upstreamUrl, upstreamHeaders, proxy, region);
    case "getSignatureStatuses":
      return executeAutoChunkedGetSignatureStatuses(req, upstreamUrl, upstreamHeaders, proxy, region);
    case "getSignaturesForAddress":
      return executeAutoPaginatedGetSignaturesForAddress(req, upstreamUrl, upstreamHeaders, proxy, region);
    case "getBlocks":
      return executeAutoSplitGetBlocks(req, upstreamUrl, upstreamHeaders, proxy, region);
    case "eth_getLogs":
      return executeAutoSplitEthGetLogs(req, upstreamUrl, upstreamHeaders, proxy, region);
    default:
      return { ok: false, status: 400, message: `method ${req.method} is not auto-chunked`, upstream429: false };
  }
}

async function executeUncappedWithCandidates(
  req: JsonRpcRequest,
  candidates: SolanaReadUpstreamCandidate[]
): Promise<
  | {
      ok: true;
      responseObj: Record<string, unknown>;
      chunks: number;
      upstream429: boolean;
      planeLabel: string;
      shardPlane?: string;
    }
  | { ok: false; status: number; message: string; upstream429: boolean }
> {
  let saw429 = false;
  let lastFail: { status: number; message: string } = { status: 502, message: "Upstream RPC unavailable" };
  for (const cand of candidates) {
    try {
      const res = await executeUncappedItem(req, cand.url, cand.headers, cand.proxyStub, cand.region);
      if (res.upstream429) saw429 = true;
      if (res.ok) {
        return {
          ...res,
          upstream429: saw429,
          planeLabel: cand.planeLabel,
          shardPlane: cand.evmShardKey ? cand.planeLabel : undefined,
        };
      }
      lastFail = { status: res.status, message: res.message };
    } catch (err) {
      lastFail = { status: 502, message: redactSecrets(err instanceof Error ? err.message : String(err), cand.url) };
    }
  }
  return { ok: false, status: lastFail.status, message: lastFail.message, upstream429: saw429 };
}

/** True when this lane must fail rather than ask a server we do not run. */
export const ownedOnly = (env: Pick<GatewayEnv, "OWNED_ONLY">, lane: "solana" | "evm") =>
  (env.OWNED_ONLY ?? "").split(",").some((l) => l.trim().toLowerCase() === lane);

export interface SolanaReadUpstreamCandidate {
  url: string;
  planeLabel: string;
  headers: Record<string, string>;
  bareMetalNode?: BareMetalReadNodeState;
  evmShardKey?: string;
  proxyStub?: DurableObjectStubLike;
  region?: LedgerRegion;
}

export interface RequestGeo {
  continent?: string;
  country?: string;
  latitude?: number | string;
  longitude?: number | string;
  colo?: string;
}

function readRequestGeo(request: Request): RequestGeo | undefined {
  const cf = (request as Request & { cf?: Record<string, unknown> }).cf;
  if (!cf || typeof cf !== "object") return undefined;
  const continent = typeof cf.continent === "string" ? cf.continent : undefined;
  const country = typeof cf.country === "string" ? cf.country : undefined;
  const latitude =
    typeof cf.latitude === "string" || typeof cf.latitude === "number" ? cf.latitude : undefined;
  const longitude =
    typeof cf.longitude === "string" || typeof cf.longitude === "number" ? cf.longitude : undefined;
  const colo = typeof cf.colo === "string" ? cf.colo : undefined;
  if (!continent && !country && latitude === undefined && longitude === undefined && !colo) {
    return undefined;
  }
  return { continent, country, latitude, longitude, colo };
}

function isAmericasGeo(geo: RequestGeo): boolean {
  const continent = (geo.continent ?? "").toUpperCase();
  if (continent === "NA" || continent === "SA") return true;
  if (continent) return false;
  const lon = Number(geo.longitude);
  return Number.isFinite(lon) && lon < -30;
}

function regionForGeo(geo?: RequestGeo): LedgerRegion | undefined {
  if (!geo) return undefined;
  const continent = (geo.continent ?? "").toUpperCase();
  if (continent === "NA" || continent === "SA") return "enam";
  if (continent === "EU" || continent === "AF") return "weur";
  if (continent === "AS" || continent === "OC") return "apac";
  const lon = Number(geo.longitude);
  if (Number.isFinite(lon)) {
    if (lon < -30) return "enam";
    if (lon < 60) return "weur";
    return "apac";
  }
  return "enam";
}

function edgeProxyStub(env: GatewayEnv, region: LedgerRegion): DurableObjectStubLike | undefined {
  if (!env.FUNNEL_DO) return undefined;
  try {
    return env.FUNNEL_DO.get(
      env.FUNNEL_DO.idFromName(`edge-proxy:${region}`),
      { locationHint: region }
    );
  } catch {
    return undefined;
  }
}

export async function candidateFetch(
  proxy: DurableObjectStubLike | undefined,
  url: string,
  init?: RequestInit,
  region?: LedgerRegion
): Promise<Response> {
  if (!proxy) return fetch(url, init);
  try {
    const hdrs: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { hdrs[k] = v; });
    const body =
      typeof init?.body === "string"
        ? init.body
        : init?.body == null
          ? undefined
          : String(init.body);
    const resp = await proxy.fetch("https://funnel-do/edge-proxy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url,
        method: init?.method ?? "POST",
        headers: hdrs,
        body,
        region,
      }),
      signal: init?.signal,
    });
    if (resp.headers.get("x-holo-proxy-error") === "1") {
      return fetch(url, init);
    }
    return resp;
  } catch {
    return fetch(url, init);
  }
}

export function selectSolanaReadCandidates(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  reqs: JsonRpcRequest[],
  nowMs = Date.now(),
  geo?: RequestGeo
): SolanaReadUpstreamCandidate[] {
  const candidates: SolanaReadUpstreamCandidate[] = [];
  const fleetToken = env.HOLOSOL_FLEET_TOKEN?.trim() || "";
  const allStandardReads =
    reqs.length > 0 && reqs.every((r) => BARE_METAL_SOLANA_READ_METHODS.has(r.method));

  if (fleetToken && (allStandardReads || ownedOnly(env, "solana")) && runtime.bareMetalReadPool.length > 0) {
    if (geo) {
      // lt-1 currently relays Solana reads to chi-1, so chi-1 is the fastest
      // real leaf from every region (even Europe/Asia). Keep others as failover.
      const chi = runtime.bareMetalReadPool.find((n) => n.name === "holosol-chi-1");
      const orderedUnique = [
        ...(chi ? [chi] : []),
        ...runtime.bareMetalReadPool.filter((n) => n !== chi),
      ].filter((n) => n.cooldownUntilMs <= nowMs);
      for (const n of orderedUnique) {
        candidates.push({
          url: n.url,
          planeLabel: n.planeLabel,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${fleetToken}`,
            "x-holosol-app": "holosol-edge",
          },
          bareMetalNode: n,
        });
      }
    } else {
      // Preserve deterministic weighted schedule for callers without cf geo
      // (tests / local dev): chi-1 (weight 2) alongside lt-1 (weight 1).
      const weightedOrder: BareMetalReadNodeState[] = [];
      for (const node of runtime.bareMetalReadPool) {
        if (node.cooldownUntilMs <= nowMs) {
          const w = Math.max(1, Math.min(4, Math.round(node.weight)));
          for (let i = 0; i < w; i++) weightedOrder.push(node);
        }
      }
      if (weightedOrder.length > 0) {
        const idx = runtime.bareMetalReadCursor % weightedOrder.length;
        runtime.bareMetalReadCursor = (runtime.bareMetalReadCursor + 1) % 1_000_000;
        const primary = weightedOrder[idx];
        const orderedUnique = [
          primary,
          ...runtime.bareMetalReadPool.filter((n) => n !== primary && n.cooldownUntilMs <= nowMs),
        ];
        for (const n of orderedUnique) {
          candidates.push({
            url: n.url,
            planeLabel: n.planeLabel,
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${fleetToken}`,
              "x-holosol-app": "holosol-edge",
            },
            bareMetalNode: n,
          });
        }
      }
    }
  }
  if (ownedOnly(env, "solana")) return candidates;
  if (env.HELIUS_RPC_URL) {
    candidates.push({
      url: env.HELIUS_RPC_URL,
      planeLabel: "helius-edge",
      headers: { "content-type": "application/json" },
    });
  }
  const isMockTest = Boolean(env.HELIUS_RPC_URL && env.HELIUS_RPC_URL.includes("mock."));
  if (!isMockTest) {
    candidates.push({
      url: "https://api.mainnet-beta.solana.com",
      planeLabel: "solana-public-fallback",
      headers: { "content-type": "application/json", "user-agent": "holosol-edge/1 (stacc-fleet)" },
    });
  }
  return candidates;
}

export function selectEvmReadCandidates(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  chainSlug: string | undefined,
  primaryUrl: string | undefined,
  planeLabel: string,
  nowMs = Date.now(),
  geo?: RequestGeo
): SolanaReadUpstreamCandidate[] {
  const candidates: SolanaReadUpstreamCandidate[] = [];
  const key = chainSlug === "4663" ? "robinhood" : (chainSlug ?? "").toLowerCase();
  const fleetToken = env.HOLOSOL_FLEET_TOKEN?.trim() || "";
  const shard = Object.prototype.hasOwnProperty.call(EVM_SHARD_MAP, key)
    ? EVM_SHARD_MAP[key]
    : undefined;

  if (fleetToken && shard) {
    if (geo) {
      // Both nodes can serve every chain (local E8 archive + public upstream
      // fallback), so send each request to the closest live node first and
      // keep the other node as the first failover before public providers.
      const chiShard: EvmShardTarget = {
        shardId: "shard-a",
        nodeName: "holosol-chi-1",
        planeLabel: "cherry-chi1-evm",
        url: `https://chi1.holosol.xyz/evm/${key}`,
      };
      const ltShard: EvmShardTarget = {
        shardId: "shard-b",
        nodeName: "holosol-lt-1",
        planeLabel: "cherry-lt1-evm",
        url: `https://lt1.holosol.xyz/evm/${key}`,
      };
      const orderedShards = isAmericasGeo(geo) ? [chiShard, ltShard] : [ltShard, chiShard];
      for (const target of orderedShards) {
        const shardKey = `${target.shardId}:${key}`;
        const cooldownUntil = runtime.evmShardCooldownUntilMs.get(shardKey) ?? 0;
        if (cooldownUntil > nowMs) continue;
        candidates.push({
          url: target.url,
          planeLabel: target.planeLabel,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${fleetToken}`,
            "x-holosol-fleet-token": fleetToken,
            "x-holosol-app": "holosol-edge",
          },
          evmShardKey: shardKey,
        });
      }
    } else {
      const shardKey = `${shard.shardId}:${key}`;
      const cooldownUntil = runtime.evmShardCooldownUntilMs.get(shardKey) ?? 0;
      if (cooldownUntil <= nowMs) {
        candidates.push({
          url: shard.url,
          planeLabel: shard.planeLabel,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${fleetToken}`,
            "x-holosol-fleet-token": fleetToken,
            "x-holosol-app": "holosol-edge",
          },
          evmShardKey: shardKey,
        });
      }
    }
  }

  if (ownedOnly(env, "evm")) return candidates;

  const urls: string[] = [];
  const pushUnique = (u: string | undefined) => {
    const clean = u?.trim();
    if (clean && !urls.includes(clean)) urls.push(clean);
  };
  pushUnique(primaryUrl);
  const fallbacks = Object.prototype.hasOwnProperty.call(EVM_FALLBACK_UPSTREAMS, key)
    ? EVM_FALLBACK_UPSTREAMS[key]
    : [];
  for (const fb of fallbacks) pushUnique(fb);
  // Single-provider chains when no shard is active: allow 1 clean retry on transient blip
  if (candidates.length === 0 && urls.length === 1) {
    urls.push(urls[0]);
  }
  for (const u of urls) {
    candidates.push({
      url: u,
      planeLabel,
      headers: { "content-type": "application/json", "user-agent": "curl/8.7.1" },
    });
  }
  return candidates;
}

function isRpcBodyTransientFailure(bodyTxt: string): boolean {
  try {
    const parsedCheck = JSON.parse(bodyTxt) as { error?: { code?: number; message?: string } };
    if (
      parsedCheck?.error &&
      (parsedCheck.error.code === -32005 ||
        parsedCheck.error.code === -32001 ||
        parsedCheck.error.code === 429 ||
        /unhealthy|behind|unavailable|timeout|usage limit|upgrade here|quota|rate.?limit|too many requests|limit exceeded|unauthorized|forbidden|blocked|cannot fulfill/i.test(
          String(parsedCheck.error.message ?? "")
        ))
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

// An HTTP 200 can contain a JSON-RPC error. Count a successful request once,
// including a batch that returned at least one usable result.
function trialRpcSucceeded(body: string, preview: boolean): boolean {
  try {
    const rpc = JSON.parse(body);
    if (preview) return !rpc?.error && Number.isSafeInteger(rpc?.result) && rpc.result > 0;
    const results = Array.isArray(rpc) ? rpc : [rpc];
    return results.some((r) => r && typeof r === "object" && !r.error && "result" in r);
  } catch {
    return false;
  }
}

const nativePaymentReceipt = (runtime: EdgeRuntime, s: VerifiedSettlement) => ({
  success: true,
  transaction: s.transaction,
  network: s.network,
  payer: s.payer,
  sessionToken: s.sessionToken,
  creditsCharged: 0,
  creditsRemaining: runtime.sessions.get(s.sessionToken)?.credits ?? s.creditsMinted,
});

/** A payment made on chain is already spent. If its call fails, the payer needs the key that holds the credits. */
function withFailedCallReceipt(response: Response, receipt: Record<string, unknown> | null): Response {
  if (!receipt) return response;
  const exposed = response.headers.get("access-control-expose-headers");
  response.headers.set(HEADER_PAYMENT_RESPONSE, encodeHeaderJson(receipt));
  response.headers.set("x-holosol-credits-charged", "0");
  if (!/payment-response/i.test(exposed ?? "")) {
    response.headers.set("access-control-expose-headers", [exposed, HEADER_PAYMENT_RESPONSE].filter(Boolean).join(", "));
  }
  response.headers.set("cache-control", "no-store");
  return response;
}

type RpcUpstreamOverride = {
  url?: string;
  planeLabel?: string;
  sessionTokenOverride?: string;
  trialOverrideRemaining?: number;
  waitUntil?: (p: Promise<unknown>) => void;
};

export async function handleRpcPost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr = HELIUS_EDGE_BURN_USD_PER_HR,
  upstreamOverride?: RpcUpstreamOverride
): Promise<Response> {
  const native: { settled?: VerifiedSettlement } = {};
  const receipt = () => native.settled ? nativePaymentReceipt(runtime, native.settled) : null;
  try {
    const response = await serveRpcPost(request, env, runtime, activeBurnUsdPerHr, upstreamOverride, native);
    return response.ok ? response : withFailedCallReceipt(response, receipt());
  } catch (err) {
    if (!native.settled) throw err;
    const message = err instanceof SessionStoreUnavailable ? err.message : "The call failed after its payment. Use the returned key.";
    return withFailedCallReceipt(
      Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32005, message } },
        { status: 503, headers: { "access-control-allow-origin": "*", "retry-after": "5" } }
      ),
      receipt()
    );
  }
}

async function serveRpcPost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr: number,
  upstreamOverride: RpcUpstreamOverride | undefined,
  native: { settled?: VerifiedSettlement }
): Promise<Response> {
  runtime.metrics.httpRequests += 1;
  const url = new URL(request.url);
  const geo = readRequestGeo(request);
  const isEvmRoute = Boolean(upstreamOverride?.planeLabel?.startsWith("evm-"));
  const evmSlug = isEvmRoute ? upstreamOverride?.planeLabel?.slice(4) : undefined;
  const safePath = redactSecrets(url.pathname);
  const resourceUrl = upstreamOverride?.sessionTokenOverride
    ? `${url.origin}${isEvmRoute && evmSlug ? `/evm/${evmSlug}` : "/rpc"}`
    : `${url.origin}${url.pathname === "/" ? "/rpc" : safePath}`;

  const defaultProbeMethod = isEvmRoute ? "eth_blockNumber" : "getSlot";
  const hasAnyPaymentOrAuth = Boolean(
    upstreamOverride?.sessionTokenOverride ||
      request.headers.get(HEADER_PAYMENT_SIGNATURE) ||
      request.headers.get("x-payment") ||
      request.headers.get("x-holosol-session") ||
      extractApiKey(request, url)
  );

  const MAX_RPC_BODY_BYTES = 4 * 1024 * 1024;
  const contentLenHdr = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLenHdr) && contentLenHdr > MAX_RPC_BODY_BYTES) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body exceeds 4 MiB limit" } },
      { status: 413, headers: { "access-control-allow-origin": "*" } }
    );
  }

  let rawBody: string;
  let parsed: unknown;
  let wasSynthesizedEmptyProbe = false;
  try {
    rawBody = await request.text();
    if (rawBody.length > MAX_RPC_BODY_BYTES) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body exceeds 4 MiB limit" } },
        { status: 413, headers: { "access-control-allow-origin": "*" } }
      );
    }
    if (!rawBody.trim() && !hasAnyPaymentOrAuth) {
      // Unauthenticated empty probe (e.g. x402scan / Bazaar crawler): return standard HTTP 402 challenge instead of 400
      wasSynthesizedEmptyProbe = true;
      parsed = { jsonrpc: "2.0", id: 1, method: defaultProbeMethod, params: [] };
      rawBody = JSON.stringify(parsed);
    } else {
      parsed = JSON.parse(rawBody);
    }
  } catch {
    if (!hasAnyPaymentOrAuth) {
      wasSynthesizedEmptyProbe = true;
      parsed = { jsonrpc: "2.0", id: 1, method: defaultProbeMethod, params: [] };
      rawBody = JSON.stringify(parsed);
    } else {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON" } },
        { status: 400, headers: { "access-control-allow-origin": "*" } }
      );
    }
  }

  const isBatch = Array.isArray(parsed);
  let reqs: JsonRpcRequest[] = isBatch
    ? (parsed as unknown[]).filter((x): x is JsonRpcRequest => Boolean(x && typeof x === "object" && typeof (x as JsonRpcRequest).method === "string"))
    : parsed && typeof parsed === "object" && typeof (parsed as JsonRpcRequest).method === "string"
      ? [parsed as JsonRpcRequest]
      : [];

  if (reqs.length === 0 && !hasAnyPaymentOrAuth) {
    wasSynthesizedEmptyProbe = true;
    reqs = [{ jsonrpc: "2.0", id: 1, method: defaultProbeMethod, params: [] }];
  }

  if (reqs.length === 0) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } },
      { status: 400, headers: { "access-control-allow-origin": "*" } }
    );
  }

  if (reqs.length > MAX_JSONRPC_BATCH_SIZE) {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: reqs[0].id ?? null,
        error: {
          code: -32602,
          message: `JSON-RPC batch exceeds max ${MAX_JSONRPC_BATCH_SIZE} items`,
        },
      },
      { status: 400, headers: { "access-control-allow-origin": "*" } }
    );
  }

  for (const r of reqs) {
    if (typeof r.method !== "string" || r.method.length === 0 || r.method.length > 64 || !/^[\x20-\x7e]+$/.test(r.method)) {
      return Response.json(
        { jsonrpc: "2.0", id: r.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC method name" } },
        { status: 400, headers: { "access-control-allow-origin": "*" } }
      );
    }
    const { validationError } = extractWorkUnits(r);
    if (validationError) {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: r.id ?? null,
          error: {
            code: -32602,
            message: validationError,
          },
        },
        { status: 400, headers: { "access-control-allow-origin": "*" } }
      );
    }
  }

  const nowMs = Date.now();
  const firstId = reqs[0].id ?? null;
  // The homepage demo must never spend paid credit or present a payment.
  // Reject mixed credentials and alternate routes before the free-probe shortcuts.
  const preview = request.headers.has("x-holosol-preview");
  if (preview && (
    request.headers.get("x-holosol-preview") !== "1" || request.method !== "POST" ||
    url.pathname !== "/rpc" || isEvmRoute || upstreamOverride?.sessionTokenOverride ||
    !request.headers.get("x-holosol-session") || extractApiKey(request, url) ||
    request.headers.has("authorization") || request.headers.has(HEADER_PAYMENT_SIGNATURE) ||
    request.headers.has("x-payment") || request.headers.has(HEADER_TRIAL_OPT_IN) ||
    isBatch || reqs[0].jsonrpc !== "2.0" || reqs[0].method !== "getSlot" ||
    (reqs[0].params !== undefined && (!Array.isArray(reqs[0].params) || reqs[0].params.length !== 0))
  )) {
    return Response.json(
      { jsonrpc: "2.0", id: firstId, error: { code: -32600, message: "Preview requires one getSlot call and a free trial key." } },
      { status: 400, headers: { "cache-control": "no-store" } }
    );
  }

  // Free healthcheck / Chainlist / x402scan probes (getHealth, getVersion, eth_chainId).
  // Skip on plain-URL /s/:token routes so unknown/expired session tokens are NEVER masked as 200 ok.
  if (!isBatch && reqs.length === 1 && !upstreamOverride?.sessionTokenOverride) {
    const m = reqs[0].method;
    const freeHeaders = {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "x-holosol-plane": "free-probe",
      "x-holosol-credits-charged": "0",
      "x-holosol-fee-usd": "0.000000000",
      "cache-control": "no-store",
    };
    if (m === "rpc.discover") {
      recordFunnelDiscovery(runtime, request, env, url.pathname, m, nowMs);
      const chainSlug = isEvmRoute ? (evmSlug || "ethereum") : "solana";
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: firstId,
          result: buildOpenRpcDocument(chainSlug),
        }),
        { status: 200, headers: freeHeaders }
      );
    }
    if (m === "getHealth") {
      recordFunnelDiscovery(runtime, request, env, url.pathname, m, nowMs);
      const h = await probeHeliusEdgeHealth(env, runtime, nowMs);
      return new Response(
        JSON.stringify(
          h.healthy
            ? { jsonrpc: "2.0", id: firstId, result: "ok" }
            : { jsonrpc: "2.0", id: firstId, error: { code: -32005, message: "Node is unhealthy" } }
        ),
        { status: 200, headers: freeHeaders }
      );
    }
    if (m === "getVersion") {
      recordFunnelDiscovery(runtime, request, env, url.pathname, m, nowMs);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: firstId,
          result: { "solana-core": "2.2.0-holosol-x402", "feature-set": 3241752014 },
        }),
        { status: 200, headers: freeHeaders }
      );
    }
    if (m === "eth_chainId") {
      recordFunnelDiscovery(runtime, request, env, url.pathname, m, nowMs);
      const chainSlug = upstreamOverride?.planeLabel?.replace(/^evm-/, "") ?? "ethereum";
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: firstId,
          result: Object.prototype.hasOwnProperty.call(EVM_CHAIN_IDS_HEX, chainSlug)
            ? EVM_CHAIN_IDS_HEX[chainSlug]
            : "0x1",
        }),
        { status: 200, headers: freeHeaders }
      );
    }
  }

  const rawMethodsSummary = Array.from(new Set(reqs.map((r) => r.method))).sort().join(",");
  const methodsSummary = rawMethodsSummary.length > 96 ? `${rawMethodsSummary.slice(0, 93)}...` : rawMethodsSummary;
  const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr, 0, false, nowMs);

  // Check cache eligibility for single read-only request
  const singleReq = !isBatch && reqs.length === 1 ? reqs[0] : null;
  const isGpaScan = Boolean(
    singleReq &&
      (singleReq.method === "getProgramAccounts" ||
        singleReq.method === "getProgramAccountsV2" ||
        singleReq.method === "getTokenAccountsByOwner" ||
        singleReq.method === "getTokenAccountsByDelegate" ||
        singleReq.method === "getTokenLargestAccounts")
  );
  const cacheTtl = singleReq ? cacheTtlMsForRpc(singleReq) : null;
  const cacheKey = singleReq && cacheTtl ? `${singleReq.method}:${JSON.stringify(singleReq.params ?? [])}` : null;
  const shortCacheUrl = singleReq && cacheTtl ? shortLivedRpcCacheUrl(isEvmRoute, evmSlug, singleReq) : null;
  let cachedBody: string | null = null;
  let staleCachedBody: string | null = null;
  if (cacheKey) {
    const hit = runtime.rpcCache.get(cacheKey);
    if (hit && hit.expiresAtMs > nowMs) {
      cachedBody = hit.body;
    } else if (hit && (hit.staleUntilMs ?? hit.expiresAtMs) > nowMs) {
      staleCachedBody = hit.body;
    } else if (hit) {
      runtime.rpcCache.delete(cacheKey);
    }
  }
  if (!cachedBody && shortCacheUrl) {
    const edgeCache = getColoEdgeCache();
    if (edgeCache) {
      try {
        const hit = await edgeCache.match(new Request(shortCacheUrl));
        if (hit) {
          const txt = await hit.text();
          const obj = JSON.parse(txt) as { error?: unknown; result?: unknown };
          if (!obj.error && obj.result !== undefined && obj.result !== null) {
            cachedBody = txt;
          }
        }
      } catch {
        // edge cache is an optimization only
      }
    }
  }

  // Resolve caller identity early so caller volume tier applies to both 402 quotes and paid calls
  let activeSession: SessionLedgerEntry | null = null;
  let paymentResponseObj: Record<string, unknown> | null = null;
  let authorizedByInternalKey = false;
  let callerId: string | null = null;
  const plainUrlToken = upstreamOverride?.sessionTokenOverride?.trim() || "";
  const sessionHeaderToken = request.headers.get("x-holosol-session")?.trim() || "";
  const ledgerRegion =
    plainUrlToken && !plainUrlToken.startsWith("hs_trial_") ? regionForGeo(geo) : undefined;

  const apiKey = extractApiKey(request, url);
  if (
    !plainUrlToken &&
    apiKey &&
    ((env.INTERNAL_API_KEY && apiKey === env.INTERNAL_API_KEY) ||
      (env.HOLOSOL_FLEET_TOKEN && apiKey === env.HOLOSOL_FLEET_TOKEN))
  ) {
    authorizedByInternalKey = true;
    callerId = "internal";
  } else if (plainUrlToken) {
    if (/^hs_[A-Za-z0-9_-]{8,80}$/.test(plainUrlToken)) {
      const sess = await loadSessionByToken(env, runtime, plainUrlToken, upstreamOverride?.waitUntil, true, ledgerRegion);
      if (sess) {
        activeSession = sess;
        callerId = sess.payer;
      }
    }
  } else {
    const candidateTok = sessionHeaderToken || apiKey || "";
    if (candidateTok) {
      const sess = await loadSessionByToken(env, runtime, candidateTok, upstreamOverride?.waitUntil, true, ledgerRegion);
      if (sess) {
        activeSession = sess;
        callerId = sess.payer;
      }
    }
  }

  let usingTrialKey = isFreeTrialSession(activeSession);
  if (preview && !usingTrialKey) {
    return Response.json(
      { jsonrpc: "2.0", id: firstId, error: { code: -32001, message: "Preview requires an active free trial key." } },
      { status: 403, headers: { "cache-control": "no-store" } }
    );
  }
  // Only authenticated free-key previews reach this point. Keep the aggregate
  // counter write off the response path when the Worker supplies waitUntil.
  const recordPreview = (succeeded: boolean) => {
    const update = recordRailFunnelDelta(
      env, runtime, succeeded ? { "trial.webPreviewSuccess": 1 } : { "trial.webPreviewError": 1 }, request
    );
    if (upstreamOverride?.waitUntil) upstreamOverride.waitUntil(update);
    else return update;
  };

  let classification = classifyCaller(request, env, callerId);
  if (classification.bucket === "stacc") {
    runtime.metrics.stacc.reqs += 1;
    runtime.metrics.stacc.activeApps.add(classification.appLabel);
  } else {
    runtime.metrics.external.reqs += 1;
    if (runtime.metrics.external.uniqueCallerHashes.size < 10_000) {
      runtime.metrics.external.uniqueCallerHashes.add(classification.callerHash);
    }
  }

  const quote = quoteRpcPayload(reqs, cachedBody !== null, runtime, pricing, callerId, nowMs);
  const affinityChainSlug = upstreamOverride?.planeLabel?.startsWith("evm-")
    ? upstreamOverride.planeLabel.slice(4)
    : undefined;

  const reqUa = sanitizeUa(request.headers.get("user-agent"));
  const sigHdr =
    request.headers.get(HEADER_PAYMENT_SIGNATURE) ??
    request.headers.get("x-payment");
  const hasExternalPaymentAttempt =
    !authorizedByInternalKey &&
    !usingTrialKey &&
    Boolean(sigHdr || sessionHeaderToken || plainUrlToken || activeSession);
  const extSubBucket = selectExternalFunnelSubBucket(
    runtime,
    safePath,
    reqUa,
    Boolean(sigHdr),
    Boolean(sessionHeaderToken || plainUrlToken),
    false
  );

  if (hasExternalPaymentAttempt) {
    const fState = runtime.funnel[classification.bucket];
    fState.attemptedPayment += 1;
    const cs = getOrCreateCallerStage(fState, classification.callerHash, methodsSummary, reqUa, nowMs);
    cs.attemptedPayment = true;
    if (classification.bucket === "external") {
      extSubBucket.attemptedPayment += 1;
      getOrCreateCallerStage(extSubBucket, classification.callerHash, methodsSummary, reqUa, nowMs).attemptedPayment = true;
    }
  }

  // Explicit plain-URL /s/:token unknown or exhausted -> immediate HTTP 402 with top-up guidance (never falls back to free trial)
  if (plainUrlToken && !activeSession) {
    const fState = runtime.funnel[classification.bucket];
    fState.verifyFailed += 1;
    recordFunnelDropoff(runtime, classification.bucket, "verify_failed", "session_not_found", {
      method: methodsSummary,
      path: safePath,
      status: 402,
      ua: reqUa,
      nowMs,
    });
    return build402Response(
      env,
      runtime,
      pricing,
      quote,
      firstId,
      resourceUrl,
      methodsSummary,
      0,
      "Session unknown or expired. Top up at https://holosol.xyz/x402/claim or pay per-call via x402 v2",
      affinityChainSlug,
      classification.bucket
    );
  }

  if (
    activeSession &&
    activeSession.credits < quote.totalCredits &&
    !usingTrialKey &&
    usesLedger(env, activeSession.token)
  ) {
    // A per-colo snapshot can be behind a recent top-up. Refresh from the
    // authoritative ledger only when the snapshot says the key is short.
    const fresh = ledgerRegion
      ? await ledgerReadRegion(env, runtime, activeSession.token, ledgerRegion)
      : await ledgerRead(env, runtime, activeSession.token);
    if (fresh) {
      activeSession = rememberSession(runtime, activeSession.token, fresh);
      callerId = activeSession.payer;
      usingTrialKey = isFreeTrialSession(activeSession);
    }
  }

  if (activeSession && activeSession.credits < quote.totalCredits) {
    if (preview) {
      await recordPreview(false);
      return Response.json(
        { jsonrpc: "2.0", id: firstId, error: { code: -32002, message: "Not enough free credits for the preview." } },
        { status: 409, headers: { "cache-control": "no-store", "x-holosol-trial-credits-remaining": String(activeSession.credits) } }
      );
    }
    if (!usingTrialKey) {
      runtime.funnel[classification.bucket].verifyFailed += 1;
      recordFunnelDropoff(runtime, classification.bucket, "verify_failed", "insufficient_amount", {
        method: methodsSummary,
        path: safePath,
        status: 402,
        ua: reqUa,
        nowMs,
      });
    }
    return build402Response(
      env,
      runtime,
      pricing,
      quote,
      firstId,
      resourceUrl,
      methodsSummary,
      activeSession.credits,
      usingTrialKey
        ? "Free trial credits exhausted. Upgrade at https://holosol.xyz/pricing or pay per call via x402."
        : `Session credits exhausted (${activeSession.credits} < ${quote.totalCredits}). Top up at https://holosol.xyz/x402/claim or pay per-call via x402 v2`,
      affinityChainSlug,
      classification.bucket
    );
  }

  let pendingFacilitatorSettle:
    | (() => Promise<{
        ok: boolean;
        transaction?: string;
        network?: string;
        payer?: string;
        facilitatorName?: string;
        error?: string;
      }>)
    | null = null;
  let facilitatedNetwork: string | null = null;
  let facilitatedPayer: string | null = null;
  let facilitatedUrl: string | null = null;
  let facilitatedName: string | null = null;
  let nativeUsdSettled = 0;

  if (!authorizedByInternalKey && !activeSession && sigHdr) {
    let payPayload: PaymentPayloadInput;
    try {
      payPayload = decodeHeaderJson<PaymentPayloadInput>(sigHdr);
      if (payPayload.x402Version !== undefined && payPayload.x402Version !== 2) {
        throw new Error("unsupported x402Version");
      }
    } catch {
      const fState = runtime.funnel[classification.bucket];
      fState.verifyFailed += 1;
      recordFunnelDropoff(runtime, classification.bucket, "verify_failed", "bad_header_parse", {
        method: methodsSummary,
        path: url.pathname,
        status: 402,
        ua: reqUa,
        nowMs,
      });
      return build402Response(
        env,
        runtime,
        pricing,
        quote,
        firstId,
        resourceUrl,
        methodsSummary,
        0,
        "invalid base64 JSON in PAYMENT-SIGNATURE",
        affinityChainSlug,
        classification.bucket
      );
    }

    const acc = payPayload.accepted;
    const isNativeVoucher =
      acc?.scheme === "batch-settlement" &&
      acc?.network === SOLANA_MAINNET_CAIP2 &&
      Boolean(payPayload.payload?.channelPda);
    const isNativeElysium = acc?.network === ELYSIUM_CAIP2 && Boolean(payPayload.payload?.txHash);
    const isNativeSolSig =
      acc?.scheme === "exact" &&
      acc?.network === SOLANA_MAINNET_CAIP2 &&
      Boolean(payPayload.payload?.signature) &&
      !payPayload.payload?.transaction;

    if (isNativeVoucher || isNativeElysium || isNativeSolSig) {
      const res = await verifyAndSettlePayment(env, runtime, pricing, quote, payPayload);
      if (!res.ok && res.retry) return retryPaymentResponse(res.error, res.retry, firstId);
      if (!res.ok) {
        const fState = runtime.funnel[classification.bucket];
        fState.verifyFailed += 1;
        recordFunnelDropoff(
          runtime,
          classification.bucket,
          "verify_failed",
          `facilitator_verify_reject:holosol-native:${sanitizeReasonToken(res.error)}`,
          {
            method: methodsSummary,
            path: url.pathname,
            status: 402,
            ua: reqUa,
            facilitator: "holosol-native",
            nowMs,
          }
        );
        return build402Response(
          env,
          runtime,
          pricing,
          quote,
          firstId,
          resourceUrl,
          methodsSummary,
          0,
          res.error,
          affinityChainSlug,
          classification.bucket
        );
      }
      native.settled = res.settlement;
      activeSession = runtime.sessions.get(res.settlement.sessionToken) ?? null;
      callerId = res.settlement.payer;
      nativeUsdSettled = res.settlement.usdSettled;
      // Re-classify once payer pubkey is known (catches stacc operator wallets even without headers)
      const reclass = classifyCaller(request, env, callerId);
      if (classification.bucket === "external" && reclass.bucket === "stacc") {
        runtime.metrics.external.reqs = Math.max(0, runtime.metrics.external.reqs - 1);
        runtime.metrics.stacc.reqs += 1;
        runtime.metrics.stacc.activeApps.add(reclass.appLabel);
        runtime.funnel.external.attemptedPayment = Math.max(0, runtime.funnel.external.attemptedPayment - 1);
        runtime.funnel.stacc.attemptedPayment += 1;
        classification = reclass;
      }
      paymentResponseObj = {
        success: true,
        transaction: res.settlement.transaction,
        network: res.settlement.network,
        payer: res.settlement.payer,
        sessionToken: res.settlement.sessionToken,
      };
    } else {
      // Standard third-party x402 facilitator flow: verify via auto-rotating pool -> execute RPC -> settle!
      const validAccepts = buildMultiChainAccepts({
        pool: runtime.facilitators,
        treasurySol: env.TREASURY_SOL,
        treasuryEvm: env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT,
        noflowersCa: env.NOFLOWERS_CA,
        elysiumRpc: env.ELYSIUM_RPC,
        escrowProgram: ESCROW_PROGRAM_ID,
        usdcMicroAmount: quote.usdcMicroAmount,
        solLamportsAmount: quote.solLamportsAmount,
        noflowersWeiAmount: quote.noflowersWeiAmount,
        credits: quote.totalCredits,
        usdPerCredit: pricing.liveUsdPerCredit,
        methodUsageMult: quote.methodUsageMult,
        callerTierMult: quote.callerTierMult,
        feePerCallUsd: quote.feePerCallUsd,
        affinityChainSlug,
        nowMs,
      });
      const matched = validAccepts.find(
        (a) =>
          a.scheme === acc?.scheme &&
          a.network === acc?.network &&
          a.asset.toLowerCase() === String(acc?.asset ?? "").toLowerCase() &&
          a.payTo.toLowerCase() === String(acc?.payTo ?? "").toLowerCase()
      );
      if (!matched) {
        const fState = runtime.funnel[classification.bucket];
        fState.verifyFailed += 1;
        recordFunnelDropoff(runtime, classification.bucket, "verify_failed", "unsupported_rail", {
          method: methodsSummary,
          path: url.pathname,
          status: 402,
          ua: reqUa,
          nowMs,
        });
        return build402Response(
          env,
          runtime,
          pricing,
          quote,
          firstId,
          resourceUrl,
          methodsSummary,
          0,
          `unsupported or mismatched accepted rail (${String(acc?.scheme)} on ${String(acc?.network)})`,
          affinityChainSlug,
          classification.bucket
        );
      }
      const accExtra =
        acc?.extra && typeof acc.extra === "object"
          ? (acc.extra as Record<string, unknown>)
          : undefined;
      const hintFeePayer = typeof accExtra?.feePayer === "string" ? accExtra.feePayer : undefined;
      const hintFacUrl = typeof accExtra?.facilitator === "string" ? accExtra.facilitator : undefined;
      const pinnedNode = findFacilitatorByHint(runtime.facilitators, hintFeePayer, hintFacUrl);
      const isSolanaUsdcExact =
        matched.network === SOLANA_MAINNET_CAIP2 &&
        matched.scheme === "exact" &&
        matched.asset.toLowerCase() === USDC_MAINNET_MINT.toLowerCase();
      if (isSolanaUsdcExact && hintFeePayer && !pinnedNode) {
        const fState = runtime.funnel[classification.bucket];
        fState.verifyFailed += 1;
        recordFunnelDropoff(runtime, classification.bucket, "verify_failed", "fee_payer_mismatch", {
          method: methodsSummary,
          path: url.pathname,
          status: 402,
          ua: reqUa,
          nowMs,
        });
        return build402Response(
          env,
          runtime,
          pricing,
          quote,
          firstId,
          resourceUrl,
          methodsSummary,
          0,
          "feePayer does not match any active Solana facilitator",
          affinityChainSlug,
          classification.bucket
        );
      }
      const requiredAmount = isSolanaUsdcExact
        ? BigInt(
            pinnedNode?.name === "Dexter"
              ? Math.max(1000, quote.usdcMicroAmount)
              : quote.usdcMicroAmount
          )
        : BigInt(matched.amount);
      let acceptedAmount = 0n;
      try {
        acceptedAmount = BigInt(String(acc?.amount ?? "0"));
      } catch {
        acceptedAmount = 0n;
      }
      if (acceptedAmount < requiredAmount) {
        const fState = runtime.funnel[classification.bucket];
        fState.verifyFailed += 1;
        recordFunnelDropoff(runtime, classification.bucket, "verify_failed", "insufficient_amount", {
          method: methodsSummary,
          path: url.pathname,
          status: 402,
          ua: reqUa,
          facilitator: pinnedNode?.name,
          nowMs,
        });
        return build402Response(
          env,
          runtime,
          pricing,
          quote,
          firstId,
          resourceUrl,
          methodsSummary,
          0,
          "accepted amount below live dynamic requirement",
          affinityChainSlug,
          classification.bucket
        );
      }
      const effectiveRequirements = {
        ...matched,
        amount: acceptedAmount.toString(),
        extra: {
          ...matched.extra,
          ...(pinnedNode ? { facilitator: pinnedNode.url } : {}),
          ...(isSolanaUsdcExact && pinnedNode?.solanaFeePayer
            ? { feePayer: pinnedNode.solanaFeePayer }
            : {}),
        },
      };
      const isEvmDiscovery = Boolean(affinityChainSlug) || resourceUrl.includes("/evm/");
      const rpcDiscoveryCtx = {
        resource: {
          url: resourceUrl,
          description: `Solana/EVM JSON-RPC (${methodsSummary}; ${quote.totalCredits} cr @ $${pricing.liveUsdPerCredit.toFixed(6)}/cr)`.slice(0, 500),
          mimeType: "application/json",
          iconUrl: "https://holosol.xyz/hx402-logo.png",
        },
        bazaar: buildBazaarExtension(runtime.facilitators, resourceUrl, methodsSummary, isEvmDiscovery, "POST"),
      };
      const vRes = await verifyWithFacilitatorPool(
        runtime.facilitators,
        env,
        payPayload as unknown as Record<string, unknown>,
        effectiveRequirements as unknown as Record<string, unknown>,
        nowMs,
        rpcDiscoveryCtx
      );
      if (!vRes.ok) {
        const fState = runtime.funnel[classification.bucket];
        fState.verifyFailed += 1;
        const facLabel = sanitizeReasonToken(vRes.facilitatorName ?? pinnedNode?.name ?? "pool");
        const rawR = sanitizeReasonToken(vRes.rawReason ?? vRes.error);
        const dropReason =
          /fee.?payer/i.test(vRes.error)
            ? "fee_payer_mismatch"
            : vRes.reasonKind === "verify_reject"
              ? `facilitator_verify_reject:${facLabel}:${rawR}`
              : `facilitator_http_err:${facLabel}:${vRes.httpStatus || rawR || "err"}`;
        recordFunnelDropoff(runtime, classification.bucket, "verify_failed", dropReason, {
          method: methodsSummary,
          path: url.pathname,
          status: 402,
          ua: reqUa,
          facilitator: vRes.facilitatorName ?? pinnedNode?.name,
          nowMs,
        });
        return build402Response(
          env,
          runtime,
          pricing,
          quote,
          firstId,
          resourceUrl,
          methodsSummary,
          0,
          vRes.error,
          affinityChainSlug,
          classification.bucket
        );
      }
      pendingFacilitatorSettle = vRes.settle;
      facilitatedNetwork = matched.network;
      facilitatedPayer = vRes.payer;
      facilitatedUrl = vRes.facilitatorUrl;
      facilitatedName = vRes.facilitatorName;
      callerId = vRes.payer;
      const reclass = classifyCaller(request, env, callerId);
      if (classification.bucket === "external" && reclass.bucket === "stacc") {
        runtime.metrics.external.reqs = Math.max(0, runtime.metrics.external.reqs - 1);
        runtime.metrics.stacc.reqs += 1;
        runtime.metrics.stacc.activeApps.add(reclass.appLabel);
        runtime.funnel.external.attemptedPayment = Math.max(0, runtime.funnel.external.attemptedPayment - 1);
        runtime.funnel.stacc.attemptedPayment += 1;
        classification = reclass;
      }
    }
  }

  const upstreamUrl = upstreamOverride?.url ?? env.HELIUS_RPC_URL;
  const planeLabel = upstreamOverride?.planeLabel ?? "helius-edge";

  // Free 5-call first-contact dev trial (single lightweight read method, per salted caller hash / 10m).
  // Requires explicit opt-in header X-Holosol-Trial: 1 so bare unpaid x402 probes/SDKs/directories
  // (Lumiere PayCheck, x402scan, @x402/fetch, Bazaar) deterministically receive instant HTTP 402.
  let isDevTrial = false;
  let trialRemaining = 0;

  if (!authorizedByInternalKey && !activeSession && !pendingFacilitatorSettle) {
    const force402Raw = (request.headers.get("x-holosol-force-402") ?? "").trim().toLowerCase();
    const force402 = force402Raw === "1" || force402Raw === "true" || force402Raw === "yes";
    const hasHolosolControlHdr = Boolean(
      request.headers.get("x-holosol-source") ||
        request.headers.get("x-holosol-caller") ||
        request.headers.get("x-holosol-app")
    );
    const rawUa = request.headers.get("user-agent") ?? "";
    const isScannerOrX402Ua = isScannerOrProberUa(rawUa);
    const allowedTrialMethods = isEvmRoute ? EVM_TRIAL_READ_METHODS : SOLANA_TRIAL_READ_METHODS;
    const isOversizedEthCall = reqs.length === 1 && reqs[0].method === "eth_call" && rawBody.length > 2048;
    const trialOverrideRaw = upstreamOverride?.trialOverrideRemaining;
    const hasTrialOverride =
      typeof trialOverrideRaw === "number" && Number.isFinite(trialOverrideRaw) && trialOverrideRaw >= 0;
    const isWriteRpc = reqs.some((r) => /^(send|stake|requestAirdrop|eth_send)/i.test(r.method));
    const trialMethodEligible = hasTrialOverride
      ? !wasSynthesizedEmptyProbe && !isBatch && reqs.length === 1 && !isWriteRpc
      : !wasSynthesizedEmptyProbe &&
        !isBatch &&
        reqs.length === 1 &&
        !isOversizedEthCall &&
        allowedTrialMethods.has(reqs[0].method);

    const eligibleForTrial = hasTrialOverride
      ? !authorizedByInternalKey &&
        !activeSession &&
        !pendingFacilitatorSettle &&
        !hasAnyPaymentOrAuth &&
        !plainUrlToken &&
        !force402 &&
        trialMethodEligible &&
        classification.bucket === "external"
      : hasExplicitTrialOptIn(request) &&
        trialMethodEligible &&
        !hasAnyPaymentOrAuth &&
        !plainUrlToken &&
        !force402 &&
        !hasHolosolControlHdr &&
        classification.bucket === "external" &&
        !isScannerOrX402Ua &&
        (Boolean(upstreamUrl) || ownedOnly(env, "solana"));

    if (eligibleForTrial && hasTrialOverride) {
      isDevTrial = true;
      trialRemaining = Math.max(0, Math.floor(trialOverrideRaw));
    } else if (eligibleForTrial) {
      const windowId = Math.floor(nowMs / FREE_TRIAL_WINDOW_MS);
      const trialMemKey = getTrialClientIpHash(request);
      const trialKvKey = `${TRIAL_KV_PREFIX}${trialMemKey}:${windowId}`;
      const trialCacheReq = new Request(`https://holosol.xyz/__edge_trial/${trialMemKey}/${windowId}`);
      const edgeCache = getColoEdgeCache();

      let usedCount = 0;
      const memRec = runtime.trialUsage.get(trialMemKey);
      if (memRec && memRec.windowId === windowId) {
        usedCount = Math.max(usedCount, memRec.count);
      }
      if (edgeCache) {
        try {
          const hit = await edgeCache.match(trialCacheReq);
          if (hit) {
            const parsedCnt = Number.parseInt(await hit.text(), 10);
            if (Number.isFinite(parsedCnt) && parsedCnt > usedCount) usedCount = parsedCnt;
          }
        } catch {
          // ignore edge cache read error
        }
      }
      if (usedCount === 0 && env.HOLOSOL_TELEMETRY_KV) {
        try {
          const kvRaw = await env.HOLOSOL_TELEMETRY_KV.get(trialKvKey);
          if (kvRaw) {
            const parsedCnt = Number.parseInt(kvRaw, 10);
            if (Number.isFinite(parsedCnt) && parsedCnt > usedCount) usedCount = parsedCnt;
          }
        } catch {
          // fall back to in-memory counter
        }
      }
      if (usedCount < FREE_TRIAL_LIMIT) {
        const nextCount = usedCount + 1;
        if (runtime.trialUsage.size >= 2000 && !runtime.trialUsage.has(trialMemKey)) {
          const oldest = runtime.trialUsage.keys().next().value;
          if (oldest) runtime.trialUsage.delete(oldest);
        }
        runtime.trialUsage.set(trialMemKey, { windowId, count: nextCount });
        // Strongly consistent per-colo write via CF edge cache (awaited before response!) + KV backup
        if (edgeCache) {
          await edgeCache
            .put(
              trialCacheReq,
              new Response(String(nextCount), {
                headers: { "content-type": "text/plain", "cache-control": `public, max-age=${TRIAL_KV_TTL_SECS}` },
              })
            )
            .catch(() => {});
        }
        if (env.HOLOSOL_TELEMETRY_KV) {
          const putP = env.HOLOSOL_TELEMETRY_KV
            .put(trialKvKey, String(nextCount), { expirationTtl: TRIAL_KV_TTL_SECS })
            .catch(() => {});
          if (upstreamOverride?.waitUntil) {
            upstreamOverride.waitUntil(putP);
          } else {
            await putP;
          }
        }
        isDevTrial = true;
        trialRemaining = Math.max(0, FREE_TRIAL_LIMIT - nextCount);
      }
    }
  }

  if (!authorizedByInternalKey && !activeSession && !pendingFacilitatorSettle && !isDevTrial) {
    const fState = runtime.funnel[classification.bucket];
    fState.challenged402 += 1;
    const cs = getOrCreateCallerStage(fState, classification.callerHash, methodsSummary, reqUa, nowMs);
    cs.challenged402 = true;
    if (classification.bucket === "external") {
      extSubBucket.challenged402 += 1;
      getOrCreateCallerStage(extSubBucket, classification.callerHash, methodsSummary, reqUa, nowMs).challenged402 = true;
    }
    pushFunnelAttempt(runtime, {
      ts: new Date(nowMs).toISOString().slice(11, 19),
      bucket: classification.bucket,
      stage: "challenged_402",
      method: methodsSummary,
      path: safePath,
      status: 402,
      ua: reqUa,
    });
    const freeTrialOffer = await build402FreeTrialOffer({
      request,
      env,
      runtime,
      affinityChainSlug,
      nowMs,
    });
    return build402Response(
      env,
      runtime,
      pricing,
      quote,
      firstId,
      resourceUrl,
      methodsSummary,
      0,
      "PAYMENT-SIGNATURE header or funded session token required",
      affinityChainSlug,
      classification.bucket,
      "POST",
      freeTrialOffer
    );
  }

  // Record executed method demand in per-method EWMA (never on unpaid 402 probes so 402 quotes stay price-stable)
  for (const r of reqs) {
    recordMethodUsage(runtime, r.method, { callWeight: 1 }, nowMs);
  }

  const isTrialSession = isFreeTrialSession(activeSession);

  // Pre-upstream credit reservation prevents concurrent TOCTOU amplification.
  // Paid read calls with a healthy balance run the authoritative DO debit in
  // parallel with the upstream RPC so the two network RTTs overlap instead of
  // adding. Low-balance, trial and write calls still wait for the debit first.
  let reservedSessionCredits = 0;
  let reservationApplied = false;
  let pendingReservation: Promise<boolean> | null = null;
  if (activeSession && !authorizedByInternalKey && !pendingFacilitatorSettle && !isDevTrial) {
    reservedSessionCredits = cachedBody !== null ? METHOD_CREDIT_WEIGHTS.cache_hit : quote.totalCredits;
    const writeish = reqs.some(
      (r) => /^send/i.test(r.method) || /^eth_send/i.test(r.method) || /^stake/i.test(r.method)
    );
    const canOverlap =
      !isTrialSession &&
      !writeish &&
      usesLedger(env, activeSession.token) &&
      activeSession.credits >= Math.max(reservedSessionCredits * 4, 1_000);
    if (canOverlap) {
      pendingReservation = debitSession(env, runtime, activeSession, reservedSessionCredits, false, ledgerRegion).then(
        (ok) => {
          reservationApplied = ok;
          return ok;
        }
      );
    } else if (!(await debitSession(env, runtime, activeSession, reservedSessionCredits, false, ledgerRegion))) {
      return build402Response(
        env,
        runtime,
        pricing,
        quote,
        firstId,
        resourceUrl,
        methodsSummary,
        activeSession.credits,
        isTrialSession
          ? `Free trial credits exhausted (${activeSession.credits} < ${reservedSessionCredits}). Upgrade at https://holosol.xyz/pricing ($1+ card/USDC), POST https://holosol.xyz/api/mpp/pack, or pay per-call via x402 v2`
          : `Session credits exhausted (${activeSession.credits} < ${reservedSessionCredits}). Top up at https://holosol.xyz/x402/claim or pay per-call via x402 v2`,
        affinityChainSlug,
        classification.bucket
      );
    } else {
      reservationApplied = true;
    }
  }

  const refundReservedCredits = async () => {
    if (pendingReservation) {
      try {
        reservationApplied = await pendingReservation;
      } catch {
        reservationApplied = false;
      }
      pendingReservation = null;
    }
    if (activeSession && reservedSessionCredits > 0) {
      const credits = reservedSessionCredits;
      reservedSessionCredits = 0;
      if (reservationApplied) await refundSession(env, runtime, activeSession, credits, ledgerRegion);
      reservationApplied = false;
    }
    if (preview) await recordPreview(false);
  };

  // Execute: cache hit, auto-chunked getMultipleAccounts, batch with auto-chunking, or direct upstream forward
  const execStarted = Date.now();
  let responseBody: string;
  let cacheHit = false;
  let autoChunks = 0;
  let upstream429 = false;
  let resolvedPlaneLabel = planeLabel;
  let resolvedShardPlane: string | undefined = undefined;

  if (cachedBody !== null) {
    cacheHit = true;
    runtime.metrics.cacheHits += 1;
    try {
      const parsedHit = JSON.parse(cachedBody) as Record<string, unknown>;
      parsedHit.id = firstId;
      responseBody = JSON.stringify(parsedHit);
    } catch {
      responseBody = cachedBody;
    }
  } else {
    const readCandidates: SolanaReadUpstreamCandidate[] =
      !isEvmRoute && !upstreamOverride?.url
        ? selectSolanaReadCandidates(env, runtime, reqs, nowMs, geo)
        : isEvmRoute
          ? selectEvmReadCandidates(env, runtime, affinityChainSlug, upstreamUrl, planeLabel, nowMs, geo)
          : upstreamUrl
            ? [{ url: upstreamUrl, planeLabel, headers: { "content-type": "application/json" } }]
            : [];

    if (plainUrlToken && ledgerRegion) {
      const proxyStub = edgeProxyStub(env, ledgerRegion);
      if (proxyStub) {
        for (const cand of readCandidates) {
          if (cand.bareMetalNode || cand.evmShardKey) {
            cand.proxyStub = proxyStub;
            cand.region = ledgerRegion;
          }
        }
      }
    }

    if (readCandidates.length === 0) {
      await refundReservedCredits();
      return Response.json(
        {
          jsonrpc: "2.0",
          id: firstId,
          error: { code: -32005, message: "Upstream RPC not configured" },
        },
        { status: 503, headers: { "access-control-allow-origin": "*" } }
      );
    }

    const needsBatchDecomposition = isBatch && reqs.some((r) => needsUncappedExecution(r));
    const singleNeedsAutoChunk = !isBatch && reqs.length === 1 && needsUncappedExecution(reqs[0]);

    try {
      if (singleNeedsAutoChunk) {
        const res = await executeUncappedWithCandidates(reqs[0], readCandidates);
        upstream429 = res.upstream429;
        if (!res.ok) {
          await refundReservedCredits();
          recordMethodUsage(runtime, reqs[0].method, {
            execMs: Date.now() - execStarted,
            cacheHit: false,
            upstream429,
          });
          if (!authorizedByInternalKey && !isTrialSession && !isDevTrial) {
            runtime.funnel[classification.bucket].settleFailed += 1;
            recordFunnelDropoff(runtime, classification.bucket, "settle_failed", "upstream_rpc_err", {
              method: methodsSummary,
              path: safePath,
              status: res.status === 429 ? 429 : 502,
              ua: reqUa,
              facilitator: facilitatedName ?? undefined,
            });
          }
          return Response.json(
            { jsonrpc: "2.0", id: firstId, error: { code: -32005, message: res.message } },
            { status: res.status === 429 ? 429 : 502, headers: { "access-control-allow-origin": "*" } }
          );
        }
        autoChunks = res.chunks;
        resolvedPlaneLabel = res.planeLabel;
        if (res.shardPlane) resolvedShardPlane = res.shardPlane;
        responseBody = JSON.stringify(res.responseObj);
      } else if (needsBatchDecomposition) {
        const batchOut = await runWithConcurrency(reqs, MAX_CHUNK_CONCURRENCY, async (item) => {
          if (needsUncappedExecution(item)) {
            const res = await executeUncappedWithCandidates(item, readCandidates);
            if (res.upstream429) upstream429 = true;
            if (!res.ok) {
              return { jsonrpc: "2.0", id: item.id ?? null, error: { code: -32005, message: res.message } };
            }
            autoChunks += res.chunks;
            resolvedPlaneLabel = res.planeLabel;
            if (res.shardPlane) resolvedShardPlane = res.shardPlane;
            return res.responseObj;
          }
          let lastStatus = 502;
          for (const cand of readCandidates) {
            try {
              const resp = await candidateFetch(cand.proxyStub, cand.url, {
                method: "POST",
                headers: cand.headers,
                body: JSON.stringify(item),
              }, cand.region);
              if (resp.status === 429) upstream429 = true;
              if (resp.ok) {
                resolvedPlaneLabel = cand.planeLabel;
                if (cand.evmShardKey) resolvedShardPlane = cand.planeLabel;
                return (await resp.json()) as Record<string, unknown>;
              }
              lastStatus = resp.status;
            } catch {
              lastStatus = 502;
            }
          }
          return {
            jsonrpc: "2.0",
            id: item.id ?? null,
            error: { code: -32005, message: `Upstream HTTP ${lastStatus}` },
          };
        });
        responseBody = JSON.stringify(batchOut);
      } else {
        let finalUpstreamOk = false;
        let finalStatus = 502;
        let lastErrText = "";
        let lastBody = "";
        // In-isolate singleflight coalescing for identical concurrent GPA/GTA scans
        if (isGpaScan && cacheKey && runtime.inflightGpaScans.has(cacheKey)) {
          const shared = await runtime.inflightGpaScans.get(cacheKey);
          if (shared) {
            try {
              const parsedShared = JSON.parse(shared) as Record<string, unknown>;
              parsedShared.id = firstId;
              lastBody = JSON.stringify(parsedShared);
            } catch {
              lastBody = shared;
            }
            cacheHit = true;
            resolvedPlaneLabel = "plane2-coalesced";
            finalUpstreamOk = true;
          }
        }
        let resolveCoalesce: ((v: string | null) => void) | null = null;
        if (!finalUpstreamOk && isGpaScan && cacheKey) {
          const p = new Promise<string | null>((r) => {
            resolveCoalesce = r;
          });
          runtime.inflightGpaScans.set(cacheKey, p);
        }
        try {
          for (let ci = 0; !finalUpstreamOk && ci < readCandidates.length; ci++) {
            const cand = readCandidates[ci];
            const isLast = ci === readCandidates.length - 1;
            const acUp = new AbortController();
            const isBareMetal = Boolean(cand.bareMetalNode || cand.evmShardKey);
            const upTimer = setTimeout(() => acUp.abort(), isBareMetal ? 2500 : isLast ? 8000 : 3500);
            try {
              const upstream = await candidateFetch(cand.proxyStub, cand.url, {
                method: "POST",
                signal: acUp.signal,
                headers: cand.headers,
                body: rawBody,
              }, cand.region);
              const bodyTxt = await upstream.text();
              finalStatus = upstream.status;
              if (upstream.status === 429) upstream429 = true;
              let candidateFailed = !upstream.ok;
              if (!candidateFailed && !isLast && (isBareMetal || isEvmRoute || isGpaScan)) {
                candidateFailed = isRpcBodyTransientFailure(bodyTxt);
              }
              if (!candidateFailed) {
                if (cand.bareMetalNode) {
                  cand.bareMetalNode.failCount = 0;
                  cand.bareMetalNode.cooldownUntilMs = 0;
                }
                if (cand.evmShardKey) {
                  runtime.evmShardCooldownUntilMs.delete(cand.evmShardKey);
                  const shardPlaneHdr = upstream.headers.get("x-holosol-plane")?.trim();
                  if (shardPlaneHdr) resolvedShardPlane = shardPlaneHdr;
                }
                resolvedPlaneLabel = cand.planeLabel;
                lastBody = bodyTxt;
                finalUpstreamOk = true;
                break;
              }
              if (cand.bareMetalNode) {
                cand.bareMetalNode.failCount += 1;
                cand.bareMetalNode.cooldownUntilMs = Date.now() + 30_000;
              }
              if (cand.evmShardKey) {
                runtime.evmShardCooldownUntilMs.set(cand.evmShardKey, Date.now() + 30_000);
              }
              lastBody = bodyTxt;
              lastErrText = `Upstream HTTP ${upstream.status}`;
            } catch (err) {
              if (cand.bareMetalNode) {
                cand.bareMetalNode.failCount += 1;
                cand.bareMetalNode.cooldownUntilMs = Date.now() + 30_000;
              }
              if (cand.evmShardKey) {
                runtime.evmShardCooldownUntilMs.set(cand.evmShardKey, Date.now() + 30_000);
              }
              lastErrText = redactSecrets(err instanceof Error ? err.message : String(err), cand.url);
              if (isLast && !staleCachedBody) throw err;
            } finally {
              clearTimeout(upTimer);
            }
          }
          // Stale-while-revalidate fallback if all GPA upstreams failed/429'd
          if (!finalUpstreamOk && staleCachedBody) {
            try {
              const parsedStale = JSON.parse(staleCachedBody) as Record<string, unknown>;
              parsedStale.id = firstId;
              lastBody = JSON.stringify(parsedStale);
            } catch {
              lastBody = staleCachedBody;
            }
            cacheHit = true;
            resolvedPlaneLabel = "cache-stale";
            finalUpstreamOk = true;
          }
        } finally {
          if (resolveCoalesce) {
            (resolveCoalesce as (v: string | null) => void)(finalUpstreamOk ? lastBody : null);
            if (cacheKey) runtime.inflightGpaScans.delete(cacheKey);
          }
        }
        responseBody = lastBody;
        if (!finalUpstreamOk) {
          await refundReservedCredits();
          for (const r of reqs) {
            recordMethodUsage(runtime, r.method, {
              execMs: Date.now() - execStarted,
              cacheHit: false,
              upstream429,
            });
          }
          if (!authorizedByInternalKey && !isTrialSession && !isDevTrial) {
            runtime.funnel[classification.bucket].settleFailed += 1;
            recordFunnelDropoff(runtime, classification.bucket, "settle_failed", "upstream_rpc_err", {
              method: methodsSummary,
              path: safePath,
              status: finalStatus === 429 ? 429 : 502,
              ua: reqUa,
              facilitator: facilitatedName ?? undefined,
            });
          }
          return Response.json(
            {
              jsonrpc: "2.0",
              id: firstId,
              error: {
                code: -32005,
                message: lastErrText || `Upstream HTTP ${finalStatus}`,
              },
            },
            { status: finalStatus === 429 ? 429 : 502, headers: { "access-control-allow-origin": "*" } }
          );
        }
        if (cacheKey && cacheTtl) {
          try {
            const obj = JSON.parse(responseBody) as { error?: unknown; result?: unknown };
            if (!obj.error && obj.result !== null && obj.result !== undefined) {
              if (runtime.rpcCache.size > 512) {
                const firstKey = runtime.rpcCache.keys().next().value;
                if (firstKey) runtime.rpcCache.delete(firstKey);
              }
              runtime.rpcCache.set(cacheKey, {
                body: responseBody,
                expiresAtMs: Date.now() + cacheTtl,
                staleUntilMs: Date.now() + (isGpaScan ? 60_000 : cacheTtl),
              });
              if (shortCacheUrl) {
                const edgeCache = getColoEdgeCache();
                if (edgeCache) {
                  const putP = edgeCache
                    .put(
                      new Request(shortCacheUrl),
                      new Response(responseBody, {
                        status: 200,
                        headers: {
                          "content-type": "application/json; charset=utf-8",
                          "cache-control": `public, max-age=${SHORT_RPC_EDGE_CACHE_TTL_SECS}`,
                        },
                      })
                    )
                    .catch(() => {});
                  if (upstreamOverride?.waitUntil) upstreamOverride.waitUntil(putP);
                  else await putP;
                }
              }
            }
          } catch {
            // skip caching unparseable upstream response
          }
        }
      }
    } catch (err) {
      await refundReservedCredits();
      const safeMsg = redactSecrets(
        (err instanceof Error ? err.message : String(err)).split(env.HOLOSOL_FLEET_TOKEN || "\0").join("[redacted]"),
        upstreamUrl
      );
      if (!authorizedByInternalKey && !isTrialSession && !isDevTrial) {
        runtime.funnel[classification.bucket].settleFailed += 1;
        recordFunnelDropoff(runtime, classification.bucket, "settle_failed", "upstream_rpc_err", {
          method: methodsSummary,
          path: safePath,
          status: 502,
          ua: reqUa,
          facilitator: facilitatedName ?? undefined,
        });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: firstId,
          error: { code: -32005, message: `Upstream error: ${safeMsg}` },
        },
        { status: 502, headers: { "access-control-allow-origin": "*" } }
      );
    }
  }

  if (
    pendingReservation &&
    cachedBody !== null &&
    upstreamOverride?.waitUntil &&
    activeSession &&
    !isTrialSession &&
    !isDevTrial &&
    !pendingFacilitatorSettle &&
    usesLedger(env, activeSession.token) &&
    activeSession.credits >= Math.max(reservedSessionCredits * 100, 20_000)
  ) {
    // Hot cache hits for a healthy balance can be answered as soon as the
    // regional lease snapshot is decremented; the authoritative DO debit is
    // still sent, just outside the response path. If it fails, drop the local
    // snapshot so the next request reads the ledger again.
    const inFlight = pendingReservation;
    pendingReservation = null;
    const token = activeSession.token;
    activeSession.credits = Math.max(0, activeSession.credits - reservedSessionCredits);
    activeSession.updatedAtMs = Date.now();
    reservationApplied = true;
    upstreamOverride.waitUntil(
      inFlight
        .then((ok) => {
          if (!ok) runtime.sessions.delete(token);
        })
        .catch(() => {
          runtime.sessions.delete(token);
        })
    );
  }

  if (pendingReservation) {
    const ok = await pendingReservation;
    pendingReservation = null;
    if (!ok) {
      reservedSessionCredits = 0;
      reservationApplied = false;
      return build402Response(
        env,
        runtime,
        pricing,
        quote,
        firstId,
        resourceUrl,
        methodsSummary,
        activeSession?.credits ?? 0,
        isTrialSession
          ? `Free trial credits exhausted (${activeSession?.credits ?? 0} < ${quote.totalCredits}). Upgrade at https://holosol.xyz/pricing ($1+ card/USDC), POST https://holosol.xyz/api/mpp/pack, or pay per-call via x402 v2`
          : `Session credits exhausted (${activeSession?.credits ?? 0} < ${quote.totalCredits}). Top up at https://holosol.xyz/x402/claim or pay per-call via x402 v2`,
        affinityChainSlug,
        classification.bucket
      );
    }
    reservationApplied = true;
  }

  const execMs = Date.now() - execStarted;
  const respBytes = responseBody.length;
  const finishMs = Date.now();
  for (const r of reqs) {
    recordMethodUsage(
      runtime,
      r.method,
      {
        execMs,
        respBytes: Math.round(respBytes / reqs.length),
        cacheHit,
        upstream429,
        callWeight: 0, // already counted arrival
      },
      finishMs
    );
  }

  const creditsCharged = isDevTrial ? 0 : cacheHit ? METHOD_CREDIT_WEIGHTS.cache_hit : quote.totalCredits;
  let creditsRemaining = 0;

  if (pendingFacilitatorSettle) {
    const settleRes = await pendingFacilitatorSettle();
    if (!settleRes.ok) {
      const fState = runtime.funnel[classification.bucket];
      fState.settleFailed += 1;
      const facLabel = sanitizeReasonToken(settleRes.facilitatorName ?? facilitatedName ?? "pool");
      const rawR = sanitizeReasonToken(settleRes.error ?? "failed");
      recordFunnelDropoff(
        runtime,
        classification.bucket,
        "settle_failed",
        `facilitator_settle_fail:${facLabel}:${rawR}`,
        {
          method: methodsSummary,
          path: safePath,
          status: 402,
          ua: reqUa,
          facilitator: settleRes.facilitatorName ?? facilitatedName ?? undefined,
          nowMs: finishMs,
        }
      );
      return build402Response(
        env,
        runtime,
        pricing,
        quote,
        firstId,
        resourceUrl,
        methodsSummary,
        0,
        settleRes.error ?? "facilitator settlement failed",
        affinityChainSlug,
        classification.bucket
      );
    }
    // Lock settled facilitator tx in KV + memory so observers can NEVER double-claim it via /x402/claim!
    if (settleRes.transaction) {
      const settledChain = caip2ToCanonicalChain(settleRes.network ?? facilitatedNetwork ?? SOLANA_MAINNET_CAIP2);
      const lockP = lockFacilitatedTx(
        env,
        runtime,
        settledChain,
        settleRes.transaction,
        { settledAtMs: finishMs, source: "x402-facilitator", facilitator: settleRes.facilitatorName ?? facilitatedName ?? "pool" }
      );
      if (upstreamOverride?.waitUntil) {
        upstreamOverride.waitUntil(lockP);
      } else {
        await lockP;
      }
    }
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.usdcMicroSettled += quote.usdcMicroAmount;
    recordPaidCredits(runtime, creditsCharged, quote.feePerCallUsd, finishMs);
    recordBucketPaid(runtime, classification.bucket, creditsCharged, quote.feePerCallUsd, finishMs);
    recordCallerUsage(runtime, settleRes.payer ?? facilitatedPayer ?? "facilitated", creditsCharged, cacheHit, finishMs);
    {
      const fState = runtime.funnel[classification.bucket];
      fState.settled200 += 1;
      const cs = getOrCreateCallerStage(fState, classification.callerHash, methodsSummary, reqUa, finishMs);
      cs.attemptedPayment = true;
      cs.settledCount += 1;
      if (classification.bucket === "external") {
        const settledBucket = runtime.funnel.externalX402;
        settledBucket.settled200 += 1;
        const sc = getOrCreateCallerStage(settledBucket, classification.callerHash, methodsSummary, reqUa, finishMs);
        sc.attemptedPayment = true;
        sc.settledCount += 1;
      }
      pushFunnelAttempt(runtime, {
        ts: new Date(finishMs).toISOString().slice(11, 19),
        bucket: classification.bucket,
        stage: "settled_200",
        method: methodsSummary,
        path: safePath,
        status: 200,
        ua: reqUa,
        facilitator: settleRes.facilitatorName ?? facilitatedName ?? undefined,
      });
    }
    const convP = recordTrialConversionIfApplicable(env, runtime, { request });
    if (upstreamOverride?.waitUntil) {
      upstreamOverride.waitUntil(convP);
    } else {
      await convP;
    }
    paymentResponseObj = {
      success: true,
      transaction: settleRes.transaction ?? "",
      network: settleRes.network ?? facilitatedNetwork ?? SOLANA_MAINNET_CAIP2,
      payer: settleRes.payer ?? facilitatedPayer ?? "facilitated",
      facilitator: facilitatedUrl,
    };
  } else if (activeSession && isTrialSession) {
    // Free starter trial key (hs_trial_*): debit trial credits cleanly and track strictly in trial metrics.
    // NEVER count inside settled_200 / paidCalls and NEVER emit PAYMENT-RESPONSE!
    const succeeded = trialRpcSucceeded(responseBody, preview);
    if (preview && !succeeded) {
      await refundReservedCredits();
      return Response.json(
        { jsonrpc: "2.0", id: firstId, error: { code: -32005, message: "Could not load a live Solana slot. Try again." } },
        { status: 502, headers: { "cache-control": "no-store", "x-holosol-trial-credits-remaining": String(activeSession.credits) } }
      );
    }
    if (reservedSessionCredits === 0) {
      await debitSession(env, runtime, activeSession, creditsCharged, true, ledgerRegion);
    }
    creditsRemaining = activeSession.credits;
    if (preview) {
      await recordPreview(true);
    } else {
      await recordRailFunnelDelta(
        env, runtime, { "trial.trialCallsServed": 1, ...(succeeded ? { "trial.keyCallsServed": 1 } : {}) }, request
      );
    }
  } else if (activeSession) {
    // Already synchronously reserved before upstream; only adjust if reservedSessionCredits wasn't taken (e.g. newly minted voucher)
    if (reservedSessionCredits === 0) {
      await debitSession(env, runtime, activeSession, creditsCharged, true, ledgerRegion);
    }
    creditsRemaining = activeSession.credits;
    recordPaidCredits(runtime, creditsCharged, 0, finishMs);
    recordBucketPaid(runtime, classification.bucket, creditsCharged, nativeUsdSettled, finishMs);
    recordCallerUsage(runtime, activeSession.payer, creditsCharged, cacheHit, finishMs);
    {
      const fState = runtime.funnel[classification.bucket];
      fState.settled200 += 1;
      const cs = getOrCreateCallerStage(fState, classification.callerHash, methodsSummary, reqUa, finishMs);
      cs.attemptedPayment = true;
      cs.settledCount += 1;
      pushFunnelAttempt(runtime, {
        ts: new Date(finishMs).toISOString().slice(11, 19),
        bucket: classification.bucket,
        stage: "settled_200",
        method: methodsSummary,
        path: safePath,
        status: 200,
        ua: reqUa,
        facilitator: plainUrlToken ? "holosol-plain-url" : "holosol-native",
      });
    }
  } else if (isDevTrial) {
    await recordRailFunnelDelta(env, runtime, { "trial.trialCallsServed": 1 }, request);
    recordFunnelDiscovery(runtime, request, env, safePath, `trial:${methodsSummary}`, finishMs);
  }

  // STRICT x402 INVARIANT: NEVER emit PAYMENT-RESPONSE on unpaid (dev-trial, free trial key, or internal-key) responses.
  // Emit PAYMENT-RESPONSE ONLY when a genuine x402 payment or funded paid session debit actually settled.
  const hasRealSettlement = Boolean(
    !isDevTrial && !authorizedByInternalKey && !isTrialSession && (paymentResponseObj || activeSession)
  );
  const payResp = hasRealSettlement
    ? paymentResponseObj
      ? {
          ...paymentResponseObj,
          creditsCharged,
          creditsRemaining,
          usdPerCredit: pricing.liveUsdPerCredit,
          feePerCallUsd: quote.feePerCallUsd,
          methodUsageMult: quote.methodUsageMult,
          callerTierMult: quote.callerTierMult,
        }
      : {
          success: true,
          transaction: "session-debit",
          network: SOLANA_MAINNET_CAIP2,
          payer: activeSession!.payer,
          creditsCharged,
          creditsRemaining,
          usdPerCredit: pricing.liveUsdPerCredit,
          feePerCallUsd: quote.feePerCallUsd,
          methodUsageMult: quote.methodUsageMult,
          callerTierMult: quote.callerTierMult,
          ...(!plainUrlToken ? { sessionToken: activeSession!.token } : {}),
        }
    : null;

  const outHeaders: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-expose-headers":
      "PAYMENT-RESPONSE, X-Holosol-Arena, X-Holosol-Wares, X-Holosol-Top-EV, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Fee-Usd, X-Holosol-Usage-Mult, X-Holosol-Caller-Mult, X-Holosol-Credits-Charged, X-Holosol-Credits-Remaining, X-Holosol-Trial-Credits-Remaining, X-Holosol-Upgrade-Url, X-Holosol-Trial-Remaining, X-Holosol-Trial-Limit, X-Holosol-Cache, X-Holosol-Plane, X-Holosol-Upstream, X-Holosol-Shard-Plane, X-Holosol-Auto-Chunks",
    ...(payResp ? { [HEADER_PAYMENT_RESPONSE]: encodeHeaderJson(payResp) } : {}),
    "x-holosol-arena": "https://holosol.xyz/api/x402/arena",
    "x-holosol-wares": "https://holosol.xyz/api/x402/wares.json",
    "x-holosol-top-ev": getRuntimeTopEvHeader(runtime, pricing),
    "x-holosol-plane": isDevTrial ? "dev-trial" : isTrialSession ? "free-trial" : cacheHit ? "edge-cache" : resolvedPlaneLabel,
    "x-holosol-upstream": cacheHit ? "edge-cache" : resolvedPlaneLabel,
    "x-holosol-cache": cacheHit ? "HIT" : "MISS",
    "x-holosol-credits-charged": String(creditsCharged),
    "x-holosol-price-usd-per-credit": pricing.liveUsdPerCredit.toFixed(9),
    "x-holosol-fee-usd": (isDevTrial || isTrialSession ? 0 : quote.feePerCallUsd).toFixed(9),
    "x-holosol-usage-mult": quote.methodUsageMult.toFixed(4),
    "x-holosol-caller-mult": quote.callerTierMult.toFixed(4),
    "cache-control": "no-store",
  };
  if (activeSession) {
    outHeaders["x-holosol-credits-remaining"] = String(creditsRemaining);
  }
  if (isTrialSession) {
    outHeaders["x-holosol-trial-credits-remaining"] = String(creditsRemaining);
    outHeaders["x-holosol-upgrade-url"] = "https://holosol.xyz/pricing";
  }
  if (isDevTrial) {
    outHeaders["x-holosol-trial-remaining"] = String(trialRemaining);
    outHeaders["x-holosol-trial-limit"] = String(FREE_TRIAL_LIMIT);
  }
  if (resolvedShardPlane) {
    outHeaders["x-holosol-shard-plane"] = resolvedShardPlane;
  }
  if (autoChunks > 0) {
    outHeaders["x-holosol-auto-chunks"] = String(autoChunks);
  }

  return new Response(responseBody, { status: 200, headers: outHeaders });
}

export async function handleArenaAllocatePost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr: number,
  computePlan: (input: { capitalUsd?: number; riskProfile?: "conservative" | "kelly" | "aggressive"; chains?: string[] }) => Promise<Record<string, unknown>>,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<Response> {
  const nowMs = Date.now();
  const url = new URL(request.url);
  const resourceUrl = "https://holosol.xyz/api/x402/arena/allocate";
  const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr, 0, false, nowMs);
  const syntheticReq: JsonRpcRequest = { jsonrpc: "2.0", id: 1, method: "getBalance", params: [] };
  const quote = quoteRpcPayload([syntheticReq], false, runtime, pricing, null, nowMs);

  const rawText = await request.text();
  let parsedObj: Record<string, unknown> | null = null;
  let isEmptyDiscoveryProbe = false;
  if (!rawText || !rawText.trim()) {
    isEmptyDiscoveryProbe = true;
  } else {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json(
          { error: "Expected JSON object: { capitalUsd, riskProfile?, chains? }" },
          { status: 400, headers: { "access-control-allow-origin": "*" } }
        );
      }
      parsedObj = parsed as Record<string, unknown>;
      if (Object.keys(parsedObj).length === 0) {
        isEmptyDiscoveryProbe = true;
      }
    } catch {
      return Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers: { "access-control-allow-origin": "*" } }
      );
    }
  }

  let activeSession: SessionLedgerEntry | null = null;
  let authorizedByInternalKey = false;
  let callerId: string | null = null;
  const sessionHeaderToken = request.headers.get("x-holosol-session")?.trim() || "";
  const apiKey = extractApiKey(request, url);
  if (
    apiKey &&
    ((env.INTERNAL_API_KEY && apiKey === env.INTERNAL_API_KEY) ||
      (env.HOLOSOL_FLEET_TOKEN && apiKey === env.HOLOSOL_FLEET_TOKEN))
  ) {
    authorizedByInternalKey = true;
    callerId = "internal";
  } else {
    const candidateTok = sessionHeaderToken || apiKey || "";
    if (candidateTok) {
      const sess = await loadSessionByToken(env, runtime, candidateTok);
      if (sess) {
        activeSession = sess;
        callerId = sess.payer;
      }
    }
  }

  const classification = classifyCaller(request, env, callerId);
  const sigHdr = request.headers.get(HEADER_PAYMENT_SIGNATURE) ?? request.headers.get("x-payment");
  const hasAnyPaymentOrAuth = Boolean(sigHdr || sessionHeaderToken || apiKey || request.headers.get("authorization"));

  let pendingFacilitatorSettle: Extract<Awaited<ReturnType<typeof verifyWithFacilitatorPool>>, { ok: true }>["settle"] | null = null;
  let facilitatedNetwork: string | undefined;
  let facilitatedPayer: string | undefined;
  let facilitatedUrl: string | undefined;

  if (!authorizedByInternalKey && !activeSession && sigHdr) {
    const payPayload = parsePaymentSignature(sigHdr);
    if (!payPayload || payPayload.x402Version !== X402_VERSION) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "arena_allocate", 0, "invalid PAYMENT-SIGNATURE", undefined, classification.bucket);
    }
    const pr = buildPaymentRequired(env, runtime, pricing, quote, resourceUrl, "arena_allocate");
    const acc = payPayload.accepted;
    const matched = pr.accepts.find(
      (a) =>
        a.scheme === acc?.scheme &&
        a.network === acc?.network &&
        a.asset.toLowerCase() === String(acc?.asset ?? "").toLowerCase()
    );
    if (!matched) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "arena_allocate", 0, "accepted rail mismatch", undefined, classification.bucket);
    }
    const vRes = await verifyWithFacilitatorPool(
      runtime.facilitators,
      env,
      payPayload as unknown as Record<string, unknown>,
      matched as unknown as Record<string, unknown>,
      nowMs,
      { resource: pr.resource, bazaar: pr.extensions.bazaar }
    );
    if (!vRes.ok) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "arena_allocate", 0, vRes.error, undefined, classification.bucket);
    }
    pendingFacilitatorSettle = vRes.settle;
    facilitatedNetwork = matched.network;
    facilitatedPayer = vRes.payer;
    facilitatedUrl = vRes.facilitatorUrl;
  }

  if (activeSession && activeSession.credits < quote.totalCredits) {
    return build402Response(
      env,
      runtime,
      pricing,
      quote,
      1,
      resourceUrl,
      "arena_allocate",
      activeSession.credits,
      "Session credits exhausted. Top up at https://holosol.xyz/x402/claim",
      undefined,
      classification.bucket
    );
  }

  let isDevTrial = false;
  let trialRemaining = 0;

  if (!authorizedByInternalKey && !activeSession && !pendingFacilitatorSettle) {
    const force402Raw = (request.headers.get("x-holosol-force-402") ?? "").trim().toLowerCase();
    const force402 = force402Raw === "1" || force402Raw === "true" || force402Raw === "yes";
    const rawUa = request.headers.get("user-agent") ?? "";
    const isScannerOrX402Ua = isScannerOrProberUa(rawUa);
    const eligibleForTrial =
      hasExplicitTrialOptIn(request) &&
      !isEmptyDiscoveryProbe &&
      !hasAnyPaymentOrAuth &&
      !force402 &&
      !isScannerOrX402Ua &&
      classification.bucket === "external";

    if (eligibleForTrial) {
      const windowId = Math.floor(nowMs / FREE_TRIAL_WINDOW_MS);
      const trialMemKey = getTrialClientIpHash(request);
      const trialKvKey = `${TRIAL_KV_PREFIX}${trialMemKey}:${windowId}`;
      const trialCacheReq = new Request(`https://holosol.xyz/__edge_trial/${trialMemKey}/${windowId}`);
      const edgeCache = getColoEdgeCache();
      let usedCount = 0;
      const memRec = runtime.trialUsage.get(trialMemKey);
      if (memRec && memRec.windowId === windowId) usedCount = Math.max(usedCount, memRec.count);
      if (edgeCache) {
        try {
          const hit = await edgeCache.match(trialCacheReq);
          if (hit) {
            const parsedCnt = Number.parseInt(await hit.text(), 10);
            if (Number.isFinite(parsedCnt) && parsedCnt > usedCount) usedCount = parsedCnt;
          }
        } catch {
          // ignore
        }
      }
      if (usedCount === 0 && env.HOLOSOL_TELEMETRY_KV) {
        try {
          const kvRaw = await env.HOLOSOL_TELEMETRY_KV.get(trialKvKey);
          if (kvRaw) {
            const parsedCnt = Number.parseInt(kvRaw, 10);
            if (Number.isFinite(parsedCnt) && parsedCnt > usedCount) usedCount = parsedCnt;
          }
        } catch {
          // ignore
        }
      }
      if (usedCount < FREE_TRIAL_LIMIT) {
        const nextCount = usedCount + 1;
        runtime.trialUsage.set(trialMemKey, { windowId, count: nextCount });
        isDevTrial = true;
        trialRemaining = FREE_TRIAL_LIMIT - nextCount;
        const writes: Promise<unknown>[] = [];
        if (edgeCache) {
          writes.push(
            edgeCache
              .put(
                trialCacheReq,
                new Response(String(nextCount), {
                  headers: { "content-type": "text/plain", "cache-control": `public, max-age=${Math.ceil(FREE_TRIAL_WINDOW_MS / 1000)}` },
                })
              )
              .catch(() => {})
          );
        }
        if (env.HOLOSOL_TELEMETRY_KV) {
          writes.push(
            env.HOLOSOL_TELEMETRY_KV
              .put(trialKvKey, String(nextCount), { expirationTtl: Math.ceil(FREE_TRIAL_WINDOW_MS / 1000) + 60 })
              .catch(() => {})
          );
        }
        if (writes.length > 0) {
          const allW = Promise.all(writes);
          if (waitUntil) waitUntil(allW);
          else await allW;
        }
      }
    }

    if (!isDevTrial) {
      return build402Response(
        env,
        runtime,
        pricing,
        quote,
        1,
        resourceUrl,
        "arena_allocate",
        0,
        undefined,
        undefined,
        classification.bucket
      );
    }
  }

  const input: { capitalUsd?: number; riskProfile?: "conservative" | "kelly" | "aggressive"; chains?: string[] } = {
    capitalUsd: typeof parsedObj?.capitalUsd === "number" ? parsedObj.capitalUsd : Number(parsedObj?.capitalUsd ?? 1000),
    riskProfile:
      parsedObj?.riskProfile === "conservative" || parsedObj?.riskProfile === "aggressive"
        ? parsedObj.riskProfile
        : "kelly",
    chains: Array.isArray(parsedObj?.chains)
      ? parsedObj.chains.filter((c): c is string => typeof c === "string")
      : undefined,
  };

  const plan = await computePlan(input);

  const isArenaTrialSession = isFreeTrialSession(activeSession);
  let settledPaymentResp: Record<string, unknown> | null = null;
  if (pendingFacilitatorSettle) {
    const settleRes = await pendingFacilitatorSettle();
    if (!settleRes.ok) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "arena_allocate", 0, settleRes.error ?? "settlement failed", undefined, classification.bucket);
    }
    if (settleRes.transaction) {
      const lockP = lockFacilitatedTx(
        env,
        runtime,
        caip2ToCanonicalChain(settleRes.network ?? facilitatedNetwork ?? SOLANA_MAINNET_CAIP2),
        settleRes.transaction,
        { settledAtMs: Date.now(), source: "arena-allocate" }
      );
      if (waitUntil) waitUntil(lockP);
      else await lockP;
    }
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.usdcMicroSettled += quote.usdcMicroAmount;
    recordPaidCredits(runtime, quote.totalCredits, quote.feePerCallUsd, Date.now());
    settledPaymentResp = {
      success: true,
      transaction: settleRes.transaction ?? "settled",
      network: settleRes.network ?? facilitatedNetwork ?? SOLANA_MAINNET_CAIP2,
      payer: settleRes.payer ?? facilitatedPayer ?? "payer",
      facilitator: facilitatedUrl ?? undefined,
      creditsCharged: quote.totalCredits,
      feePerCallUsd: quote.feePerCallUsd,
    };
  } else if (activeSession && !(await debitSession(env, runtime, activeSession, quote.totalCredits))) {
    return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "arena_allocate", activeSession.credits, "Session credits exhausted. Top up at https://holosol.xyz/x402/claim", undefined, classification.bucket);
  } else if (activeSession && isArenaTrialSession) {
    const trP = recordRailFunnelDelta(env, runtime, { "trial.trialCallsServed": 1, "trial.keyCallsServed": 1 }, request);
    if (waitUntil) waitUntil(trP);
    else await trP;
  } else if (activeSession) {
    settledPaymentResp = {
      success: true,
      transaction: "session-debit",
      network: SOLANA_MAINNET_CAIP2,
      payer: activeSession.payer,
      creditsCharged: quote.totalCredits,
      creditsRemaining: activeSession.credits,
      feePerCallUsd: quote.feePerCallUsd,
    };
  }

  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-expose-headers":
      "PAYMENT-RESPONSE, X-Holosol-Arena, X-Holosol-Wares, X-Holosol-Top-EV, X-Holosol-Trial-Remaining, X-Holosol-Trial-Limit, X-Holosol-Trial-Credits-Remaining, X-Holosol-Upgrade-Url, X-Holosol-Credits-Remaining",
    ...(settledPaymentResp ? { [HEADER_PAYMENT_RESPONSE]: encodeHeaderJson(settledPaymentResp) } : {}),
    "cache-control": "no-store",
    "x-holosol-arena": "https://holosol.xyz/api/x402/arena",
    "x-holosol-wares": "https://holosol.xyz/api/x402/wares.json",
    "x-holosol-top-ev": getRuntimeTopEvHeader(runtime, pricing),
    "x-holosol-plane": isDevTrial
      ? "dev-trial"
      : isArenaTrialSession
        ? "free-trial"
        : activeSession
          ? "session"
          : facilitatedUrl
            ? "x402"
            : "internal",
  };
  if (isDevTrial) {
    headers["x-holosol-trial-remaining"] = String(trialRemaining);
    headers["x-holosol-trial-limit"] = String(FREE_TRIAL_LIMIT);
  }
  if (activeSession) {
    headers["x-holosol-credits-remaining"] = String(activeSession.credits);
    if (isArenaTrialSession) {
      headers["x-holosol-trial-credits-remaining"] = String(activeSession.credits);
      headers["x-holosol-upgrade-url"] = "https://holosol.xyz/pricing";
    }
  }

  return new Response(
    JSON.stringify(
      {
        ...plan,
        ...(isDevTrial ? { trialRemaining, trialLimit: FREE_TRIAL_LIMIT } : {}),
        ...(facilitatedPayer ? { payer: facilitatedPayer } : {}),
        wares: getRuntimeWaresFor402(runtime, pricing),
      },
      null,
      2
    ),
    { status: 200, headers }
  );
}

export const BRIDGE_TRIAL_LIMIT = 3;
const BRIDGE_TRIAL_KV_PREFIX = "bridge_trial:v1:";
const BRIDGE_FIXED_FEE_USD = 0.0005;
const BRIDGE_FIXED_USDC_MICRO = 500;

export async function handleBridgeQuotePost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr: number,
  computeBridge: (input: {
    fromChain: string;
    toChain: string;
    fromToken: string;
    toToken: string;
    amount: string;
    sender?: string;
    recipient?: string;
  }) => Promise<{ ok: true; quote: Record<string, unknown> } | { ok: false; status: number; error: string }>,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<Response> {
  const nowMs = Date.now();
  const url = new URL(request.url);
  const resourceUrl = "https://holosol.xyz/api/x402/bridge/quote";
  const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr, 0, false, nowMs);
  const baseCredits = Math.max(2, Math.ceil(BRIDGE_FIXED_FEE_USD / Math.max(pricing.liveUsdPerCredit, 1e-9)));
  const quote: BatchFeeQuote = {
    totalCredits: baseCredits,
    methodUsageMult: 1,
    callerTierMult: 1,
    effectiveUsdPerCredit: Number((BRIDGE_FIXED_FEE_USD / baseCredits).toFixed(9)),
    feePerCallUsd: BRIDGE_FIXED_FEE_USD,
    usdcMicroAmount: BRIDGE_FIXED_USDC_MICRO,
    solLamportsAmount: Math.max(100, Math.ceil(baseCredits * pricing.lamportsPerCredit)),
    noflowersWeiAmount: BigInt(Math.max(1, Math.ceil(BRIDGE_FIXED_FEE_USD * NOFLOWERS_WEI_PER_USD))).toString(),
    itemCount: 1,
    gmaKeyCount: 0,
    uncappedWorkUnits: 0,
  };

  const rawText = await request.text();
  let parsedObj: Record<string, unknown> | null = null;
  let isEmptyDiscoveryProbe = false;
  if (!rawText || !rawText.trim()) {
    isEmptyDiscoveryProbe = true;
  } else {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json(
          { error: "Expected JSON object: { fromChain, toChain, fromToken, toToken, amount, sender?, recipient? }" },
          { status: 400, headers: { "access-control-allow-origin": "*" } }
        );
      }
      parsedObj = parsed as Record<string, unknown>;
      if (Object.keys(parsedObj).length === 0) {
        isEmptyDiscoveryProbe = true;
      }
    } catch {
      return Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers: { "access-control-allow-origin": "*" } }
      );
    }
  }

  let activeSession: SessionLedgerEntry | null = null;
  let authorizedByInternalKey = false;
  let callerId: string | null = null;
  const sessionHeaderToken = request.headers.get("x-holosol-session")?.trim() || "";
  const apiKey = extractApiKey(request, url);
  if (
    apiKey &&
    ((env.INTERNAL_API_KEY && apiKey === env.INTERNAL_API_KEY) ||
      (env.HOLOSOL_FLEET_TOKEN && apiKey === env.HOLOSOL_FLEET_TOKEN))
  ) {
    authorizedByInternalKey = true;
    callerId = "internal";
  } else {
    const candidateTok = sessionHeaderToken || apiKey || "";
    if (candidateTok) {
      const sess = await loadSessionByToken(env, runtime, candidateTok);
      if (sess) {
        activeSession = sess;
        callerId = sess.payer;
      }
    }
  }

  const classification = classifyCaller(request, env, callerId);
  const sigHdr = request.headers.get(HEADER_PAYMENT_SIGNATURE) ?? request.headers.get("x-payment");
  const hasAnyPaymentOrAuth = Boolean(sigHdr || sessionHeaderToken || apiKey || request.headers.get("authorization"));
  const bridgeContext =
    typeof parsedObj?.fromChain === "string" && parsedObj.fromChain.trim()
      ? parsedObj.fromChain.trim().toLowerCase()
      : "solana";

  let pendingFacilitatorSettle: Extract<Awaited<ReturnType<typeof verifyWithFacilitatorPool>>, { ok: true }>["settle"] | null = null;
  let facilitatedNetwork: string | undefined;
  let facilitatedPayer: string | undefined;
  let facilitatedUrl: string | undefined;

  if (!authorizedByInternalKey && !activeSession && sigHdr) {
    const payPayload = parsePaymentSignature(sigHdr);
    if (!payPayload || payPayload.x402Version !== X402_VERSION) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "bridge_quote", 0, "invalid PAYMENT-SIGNATURE", bridgeContext, classification.bucket);
    }
    const pr = buildPaymentRequired(env, runtime, pricing, quote, resourceUrl, "bridge_quote", undefined, bridgeContext);
    const acc = payPayload.accepted;
    const matched = pr.accepts.find(
      (a) =>
        a.scheme === acc?.scheme &&
        a.network === acc?.network &&
        a.asset.toLowerCase() === String(acc?.asset ?? "").toLowerCase()
    );
    if (!matched) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "bridge_quote", 0, "accepted rail mismatch", bridgeContext, classification.bucket);
    }
    const vRes = await verifyWithFacilitatorPool(
      runtime.facilitators,
      env,
      payPayload as unknown as Record<string, unknown>,
      matched as unknown as Record<string, unknown>,
      nowMs,
      { resource: pr.resource, bazaar: pr.extensions.bazaar }
    );
    if (!vRes.ok) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "bridge_quote", 0, vRes.error, bridgeContext, classification.bucket);
    }
    pendingFacilitatorSettle = vRes.settle;
    facilitatedNetwork = matched.network;
    facilitatedPayer = vRes.payer;
    facilitatedUrl = vRes.facilitatorUrl;
  }

  if (activeSession && activeSession.credits < quote.totalCredits) {
    return build402Response(
      env,
      runtime,
      pricing,
      quote,
      1,
      resourceUrl,
      "bridge_quote",
      activeSession.credits,
      "Session credits exhausted. Top up at https://holosol.xyz/x402/claim",
      bridgeContext,
      classification.bucket
    );
  }

  let isDevTrial = false;
  let trialRemaining = 0;

  if (!authorizedByInternalKey && !activeSession && !pendingFacilitatorSettle) {
    const force402Raw = (request.headers.get("x-holosol-force-402") ?? "").trim().toLowerCase();
    const force402 = force402Raw === "1" || force402Raw === "true" || force402Raw === "yes";
    const rawUa = request.headers.get("user-agent") ?? "";
    const isScannerOrX402Ua = isScannerOrProberUa(rawUa);
    const eligibleForTrial =
      hasExplicitTrialOptIn(request) &&
      !isEmptyDiscoveryProbe &&
      !hasAnyPaymentOrAuth &&
      !force402 &&
      !isScannerOrX402Ua &&
      classification.bucket === "external";

    if (eligibleForTrial) {
      const windowId = Math.floor(nowMs / FREE_TRIAL_WINDOW_MS);
      const normalizedHash = getTrialClientIpHash(request);
      const trialMemKey = `bridge:${normalizedHash}`;
      const trialKvKey = `${BRIDGE_TRIAL_KV_PREFIX}${normalizedHash}:${windowId}`;
      const trialCacheReq = new Request(`https://holosol.xyz/__edge_bridge_trial/${normalizedHash}/${windowId}`);
      const edgeCache = getColoEdgeCache();
      let usedCount = 0;
      const memRec = runtime.trialUsage.get(trialMemKey);
      if (memRec && memRec.windowId === windowId) usedCount = Math.max(usedCount, memRec.count);
      if (edgeCache) {
        try {
          const hit = await edgeCache.match(trialCacheReq);
          if (hit) {
            const parsedCnt = Number.parseInt(await hit.text(), 10);
            if (Number.isFinite(parsedCnt) && parsedCnt > usedCount) usedCount = parsedCnt;
          }
        } catch {
          // ignore
        }
      }
      if (usedCount === 0 && env.HOLOSOL_TELEMETRY_KV) {
        try {
          const kvRaw = await env.HOLOSOL_TELEMETRY_KV.get(trialKvKey);
          if (kvRaw) {
            const parsedCnt = Number.parseInt(kvRaw, 10);
            if (Number.isFinite(parsedCnt) && parsedCnt > usedCount) usedCount = parsedCnt;
          }
        } catch {
          // ignore
        }
      }
      if (usedCount < BRIDGE_TRIAL_LIMIT) {
        const nextCount = usedCount + 1;
        runtime.trialUsage.set(trialMemKey, { windowId, count: nextCount });
        isDevTrial = true;
        trialRemaining = BRIDGE_TRIAL_LIMIT - nextCount;
        const writes: Promise<unknown>[] = [];
        if (edgeCache) {
          writes.push(
            edgeCache
              .put(
                trialCacheReq,
                new Response(String(nextCount), {
                  headers: { "content-type": "text/plain", "cache-control": `public, max-age=${Math.ceil(FREE_TRIAL_WINDOW_MS / 1000)}` },
                })
              )
              .catch(() => {})
          );
        }
        if (env.HOLOSOL_TELEMETRY_KV) {
          writes.push(
            env.HOLOSOL_TELEMETRY_KV
              .put(trialKvKey, String(nextCount), { expirationTtl: Math.ceil(FREE_TRIAL_WINDOW_MS / 1000) + 60 })
              .catch(() => {})
          );
        }
        if (writes.length > 0) {
          const allW = Promise.all(writes);
          if (waitUntil) waitUntil(allW);
          else await allW;
        }
      }
    }

    if (!isDevTrial) {
      return build402Response(
        env,
        runtime,
        pricing,
        quote,
        1,
        resourceUrl,
        "bridge_quote",
        0,
        undefined,
        bridgeContext,
        classification.bucket
      );
    }
  }

  const bridgeRes = await computeBridge({
    fromChain: String(parsedObj?.fromChain ?? ""),
    toChain: String(parsedObj?.toChain ?? ""),
    fromToken: String(parsedObj?.fromToken ?? ""),
    toToken: String(parsedObj?.toToken ?? ""),
    amount: String(parsedObj?.amount ?? ""),
    sender: typeof parsedObj?.sender === "string" ? parsedObj.sender : undefined,
    recipient: typeof parsedObj?.recipient === "string" ? parsedObj.recipient : undefined,
  });

  if (!bridgeRes.ok) {
    return Response.json(
      { error: bridgeRes.error, wares: getRuntimeWaresFor402(runtime, pricing, bridgeContext) },
      { status: bridgeRes.status, headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } }
    );
  }

  const isBridgeTrialSession = isFreeTrialSession(activeSession);
  let settledPaymentResp: Record<string, unknown> | null = null;
  if (pendingFacilitatorSettle) {
    const settleRes = await pendingFacilitatorSettle();
    if (!settleRes.ok) {
      return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "bridge_quote", 0, settleRes.error ?? "settlement failed", bridgeContext, classification.bucket);
    }
    if (settleRes.transaction) {
      const lockP = lockFacilitatedTx(
        env,
        runtime,
        caip2ToCanonicalChain(settleRes.network ?? facilitatedNetwork ?? SOLANA_MAINNET_CAIP2),
        settleRes.transaction,
        { settledAtMs: Date.now(), source: "bridge-quote" }
      );
      if (waitUntil) waitUntil(lockP);
      else await lockP;
    }
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.usdcMicroSettled += quote.usdcMicroAmount;
    recordPaidCredits(runtime, quote.totalCredits, quote.feePerCallUsd, Date.now());
    settledPaymentResp = {
      success: true,
      transaction: settleRes.transaction ?? "settled",
      network: settleRes.network ?? facilitatedNetwork ?? SOLANA_MAINNET_CAIP2,
      payer: settleRes.payer ?? facilitatedPayer ?? "payer",
      facilitator: facilitatedUrl ?? undefined,
      creditsCharged: quote.totalCredits,
      feePerCallUsd: quote.feePerCallUsd,
    };
  } else if (activeSession && !(await debitSession(env, runtime, activeSession, quote.totalCredits))) {
    return build402Response(env, runtime, pricing, quote, 1, resourceUrl, "bridge_quote", activeSession.credits, "Session credits exhausted. Top up at https://holosol.xyz/x402/claim", bridgeContext, classification.bucket);
  } else if (activeSession && isBridgeTrialSession) {
    const trP = recordRailFunnelDelta(env, runtime, { "trial.trialCallsServed": 1, "trial.keyCallsServed": 1 }, request);
    if (waitUntil) waitUntil(trP);
    else await trP;
  } else if (activeSession) {
    settledPaymentResp = {
      success: true,
      transaction: "session-debit",
      network: SOLANA_MAINNET_CAIP2,
      payer: activeSession.payer,
      creditsCharged: quote.totalCredits,
      creditsRemaining: activeSession.credits,
      feePerCallUsd: quote.feePerCallUsd,
    };
  }

  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-expose-headers":
      "PAYMENT-RESPONSE, X-Holosol-Arena, X-Holosol-Wares, X-Holosol-Top-EV, X-Holosol-Trial-Remaining, X-Holosol-Trial-Limit, X-Holosol-Trial-Credits-Remaining, X-Holosol-Upgrade-Url, X-Holosol-Credits-Remaining",
    ...(settledPaymentResp ? { [HEADER_PAYMENT_RESPONSE]: encodeHeaderJson(settledPaymentResp) } : {}),
    "cache-control": "no-store",
    "x-holosol-arena": "https://holosol.xyz/api/x402/arena",
    "x-holosol-wares": "https://holosol.xyz/api/x402/wares.json",
    "x-holosol-top-ev": getRuntimeTopEvHeader(runtime, pricing),
    "x-holosol-plane": isDevTrial
      ? "dev-trial"
      : isBridgeTrialSession
        ? "free-trial"
        : activeSession
          ? "session"
          : facilitatedUrl
            ? "x402"
            : "internal",
  };
  if (isDevTrial) {
    headers["x-holosol-trial-remaining"] = String(trialRemaining);
    headers["x-holosol-trial-limit"] = String(BRIDGE_TRIAL_LIMIT);
  }
  if (activeSession) {
    headers["x-holosol-credits-remaining"] = String(activeSession.credits);
    if (isBridgeTrialSession) {
      headers["x-holosol-trial-credits-remaining"] = String(activeSession.credits);
      headers["x-holosol-upgrade-url"] = "https://holosol.xyz/pricing";
    }
  }

  return new Response(
    JSON.stringify(
      {
        ...bridgeRes.quote,
        ...(isDevTrial ? { trialRemaining, trialLimit: BRIDGE_TRIAL_LIMIT } : {}),
        ...(facilitatedPayer ? { payer: facilitatedPayer } : {}),
        wares: getRuntimeWaresFor402(runtime, pricing, bridgeContext),
      },
      null,
      2
    ),
    { status: 200, headers }
  );
}

const SNAPSHOT_UPSTREAM_ORIGIN = "https://chi1.holosol.xyz";
const SNAPSHOT_RESUME_PASS_KV_PREFIX = "snap_pass:v1:";
const SNAPSHOT_RESUME_PASS_TTL_SECS = 24 * 3600;
const SNAPSHOT_FULL_CREDITS = 200;
const SNAPSHOT_INC_CREDITS = 20;

export function isValidSnapshotUpstreamPath(path: string): { valid: boolean; isFreePublic: boolean; isIncremental: boolean; passKey: string } {
  if (path === "/genesis.tar.bz2" || path === "/snapshots/latest.json") {
    return { valid: true, isFreePublic: true, isIncremental: false, passKey: path };
  }
  if (path === "/snapshot.tar.bz2") {
    return { valid: true, isFreePublic: false, isIncremental: false, passKey: "snapshot.tar.bz2" };
  }
  if (path === "/incremental-snapshot.tar.bz2") {
    return { valid: true, isFreePublic: false, isIncremental: true, passKey: "incremental-snapshot.tar.bz2" };
  }
  const mSub = path.match(/^\/snapshots\/([A-Za-z0-9._-]+\.(?:tar\.zst|tar\.bz2))$/);
  if (mSub) {
    const file = mSub[1];
    if (file.includes("..")) return { valid: false, isFreePublic: false, isIncremental: false, passKey: "" };
    return { valid: true, isFreePublic: false, isIncremental: file.startsWith("incremental-"), passKey: file };
  }
  const mRoot = path.match(/^\/((?:incremental-)?snapshot-[A-Za-z0-9._-]+\.(?:tar\.zst|tar\.bz2))$/);
  if (mRoot) {
    const file = mRoot[1];
    if (file.includes("..")) return { valid: false, isFreePublic: false, isIncremental: false, passKey: "" };
    return { valid: true, isFreePublic: false, isIncremental: file.startsWith("incremental-"), passKey: file };
  }
  return { valid: false, isFreePublic: false, isIncremental: false, passKey: "" };
}

/**
 * #828 Validator Snapshot x402 Edge Proxy (chi1.holosol.xyz):
 * - Free public GET/HEAD /genesis.tar.bz2 & /snapshots/latest.json
 * - Paid GET/HEAD /snapshot.tar.bz2, /incremental-snapshot.tar.bz2, /snapshots/<file>, /(incremental-)?snapshot-*.tar.(zst|bz2)
 * - Zero-SDK session unlock via /s/<token>/... or X-Holosol-Session / Authorization: Bearer hs_...
 *   with KV credit debit (200 cr full / 20 cr inc) + 24h per-filename HTTP Range resume pass,
 *   streaming chi1.holosol.xyz zero-buffered using env.HOLOSOL_FLEET_TOKEN.
 */
export async function handleSnapshotEdgeRequest(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr: number,
  opts: {
    upstreamPath: string;
    sessionToken?: string;
    waitUntil?: (p: Promise<unknown>) => void;
  }
): Promise<Response> {
  const check = isValidSnapshotUpstreamPath(opts.upstreamPath);
  if (!check.valid) {
    return Response.json(
      { error: "Not Found", hint: "Use GET /genesis.tar.bz2, /snapshots/latest.json, /snapshot.tar.bz2, or /incremental-snapshot.tar.bz2" },
      { status: 404, headers: { "access-control-allow-origin": "*" } }
    );
  }

  const method = request.method === "HEAD" ? "HEAD" : "GET";
  const url = new URL(request.url);
  const fwdHeaders = new Headers();
  for (const hName of ["range", "if-none-match", "if-modified-since", "accept", "user-agent"]) {
    const val = request.headers.get(hName);
    if (val) fwdHeaders.set(hName, val);
  }
  if (!fwdHeaders.has("user-agent")) {
    fwdHeaders.set("user-agent", "holosol-edge-snapshot/2");
  }

  const streamUpstream = async (extraOutHeaders?: Record<string, string>): Promise<Response> => {
    const targetUrl = `${SNAPSHOT_UPSTREAM_ORIGIN}${opts.upstreamPath}`;
    try {
      const up = await fetch(targetUrl, {
        method,
        headers: fwdHeaders,
        redirect: "manual",
      });
      const outHdrs = new Headers(up.headers);
      outHdrs.set("access-control-allow-origin", "*");
      outHdrs.set(
        "access-control-expose-headers",
        "PAYMENT-REQUIRED, PAYMENT-RESPONSE, Accept-Ranges, Content-Range, Content-Length, Content-Disposition, X-Holosol-Snapshot-Node, X-Holosol-Snapshot-Resume-Pass, X-Holosol-Credits-Charged, X-Holosol-Credits-Remaining"
      );
      outHdrs.set("x-holosol-snapshot-node", "holosol-chi-1");
      if (extraOutHeaders) {
        for (const [k, v] of Object.entries(extraOutHeaders)) {
          outHdrs.set(k, v);
        }
      }
      return new Response(method === "HEAD" ? null : up.body, {
        status: up.status,
        statusText: up.statusText,
        headers: outHdrs,
      });
    } catch {
      return Response.json(
        { error: "Snapshot upstream unavailable", upstream: SNAPSHOT_UPSTREAM_ORIGIN },
        { status: 502, headers: { "access-control-allow-origin": "*" } }
      );
    }
  };

  if (check.isFreePublic) {
    recordFunnelDiscovery(runtime, request, env, opts.upstreamPath, method);
    return streamUpstream();
  }

  const fleetToken = env.HOLOSOL_FLEET_TOKEN?.trim() || "";
  const rawApiKey = extractApiKey(request, url);
  const fleetHdr = request.headers.get("x-holosol-fleet-token")?.trim() || "";
  const authorizedByInternal = Boolean(
    !opts.sessionToken &&
      ((env.INTERNAL_API_KEY && rawApiKey === env.INTERNAL_API_KEY) ||
        (fleetToken && (rawApiKey === fleetToken || fleetHdr === fleetToken)))
  );

  if (authorizedByInternal) {
    if (fleetToken) {
      fwdHeaders.set("x-holosol-fleet-token", fleetToken);
      fwdHeaders.set("authorization", `Bearer ${fleetToken}`);
    }
    return streamUpstream();
  }

  const sessionTok =
    opts.sessionToken?.trim() ||
    request.headers.get("x-holosol-session")?.trim() ||
    (rawApiKey && /^hs_[A-Za-z0-9_-]{8,80}$/.test(rawApiKey) ? rawApiKey : "");

  if (sessionTok) {
    const nowMs = Date.now();
    const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr, 0, false, nowMs);
    const snapCredits = check.isIncremental ? SNAPSHOT_INC_CREDITS : SNAPSHOT_FULL_CREDITS;
    const feeUsd = snapCredits * pricing.liveUsdPerCredit;
    const snapQuote: BatchFeeQuote = {
      totalCredits: snapCredits,
      feePerCallUsd: feeUsd,
      usdcMicroAmount: Math.max(1, Math.ceil(feeUsd * 1_000_000)),
      solLamportsAmount: Math.max(1, Math.ceil(snapCredits * pricing.lamportsPerCredit)),
      noflowersWeiAmount: BigInt(Math.max(1, Math.ceil(feeUsd * NOFLOWERS_WEI_PER_USD))).toString(),
      methodUsageMult: 1,
      callerTierMult: 1,
      gmaKeyCount: 0,
      items: [],
    };
    const resourceUrl = `${url.origin}${opts.upstreamPath}`;

    if (!/^hs_[A-Za-z0-9_-]{8,80}$/.test(sessionTok)) {
      return Response.json(
        { error: "Invalid session token format", hint: "Mint a valid hs_... session token via POST https://holosol.xyz/x402/claim" },
        { status: 400, headers: { "access-control-allow-origin": "*" } }
      );
    }

    const activeSession = await loadSessionByToken(env, runtime, sessionTok);
    if (!activeSession) {
      return build402Response(
        env,
        runtime,
        pricing,
        snapQuote,
        null,
        resourceUrl,
        check.isIncremental ? "incremental_snapshot" : "full_snapshot",
        0,
        "Session unknown or expired. Top up at https://holosol.xyz/x402/claim or pay per-snapshot via x402 v2",
        undefined,
        classifyCaller(request, env).bucket,
        "GET"
      );
    }
    if (isFreeTrialSession(activeSession)) {
      return build402Response(
        env,
        runtime,
        pricing,
        snapQuote,
        null,
        resourceUrl,
        check.isIncremental ? "incremental_snapshot" : "full_snapshot",
        activeSession.credits,
        "Free trial keys cover RPC reads only; snapshots require a paid session (https://holosol.xyz/pricing) or x402 payment",
        undefined,
        classifyCaller(request, env).bucket,
        "GET"
      );
    }

    const passKvKey = `${SNAPSHOT_RESUME_PASS_KV_PREFIX}${sessionTok}:${check.passKey}`;
    let hasResumePass = false;
    if (env.HOLOSOL_TELEMETRY_KV) {
      try {
        hasResumePass = Boolean(await env.HOLOSOL_TELEMETRY_KV.get(passKvKey));
      } catch {
        hasResumePass = false;
      }
    }

    let creditsCharged = 0;
    if (!hasResumePass && method !== "HEAD") {
      if (!(await debitSession(env, runtime, activeSession, snapCredits))) {
        return build402Response(
          env,
          runtime,
          pricing,
          snapQuote,
          null,
          resourceUrl,
          check.isIncremental ? "incremental_snapshot" : "full_snapshot",
          activeSession.credits,
          `Session credits exhausted (${activeSession.credits} < ${snapCredits}). Top up at https://holosol.xyz/x402/claim`,
          undefined,
          classifyCaller(request, env).bucket,
          "GET"
        );
      }
      creditsCharged = snapCredits;
      recordPaidCredits(runtime, snapCredits, feeUsd, nowMs);
      if (env.HOLOSOL_TELEMETRY_KV) {
        const putPassP = env.HOLOSOL_TELEMETRY_KV
          .put(passKvKey, String(nowMs), { expirationTtl: SNAPSHOT_RESUME_PASS_TTL_SECS })
          .catch(() => {});
        if (opts.waitUntil) opts.waitUntil(putPassP);
        else await putPassP;
      }
    } else if (!hasResumePass && method === "HEAD" && activeSession.credits < snapCredits) {
      return build402Response(
        env,
        runtime,
        pricing,
        snapQuote,
        null,
        resourceUrl,
        check.isIncremental ? "incremental_snapshot" : "full_snapshot",
        activeSession.credits,
        `Session credits exhausted (${activeSession.credits} < ${snapCredits}). Top up at https://holosol.xyz/x402/claim`,
        undefined,
        classifyCaller(request, env).bucket,
        "GET"
      );
    }

    if (!fleetToken) {
      return Response.json(
        { error: "Snapshot upstream auth not configured" },
        { status: 503, headers: { "access-control-allow-origin": "*" } }
      );
    }
    fwdHeaders.set("x-holosol-fleet-token", fleetToken);
    fwdHeaders.set("authorization", `Bearer ${fleetToken}`);

    const payResp = {
      success: true,
      transaction: hasResumePass ? "snapshot-resume-pass" : "session-debit",
      network: SOLANA_MAINNET_CAIP2,
      payer: activeSession.payer,
      creditsCharged,
      creditsRemaining: activeSession.credits,
      resumePassTtlSec: SNAPSHOT_RESUME_PASS_TTL_SECS,
    };
    return streamUpstream({
      [HEADER_PAYMENT_RESPONSE]: encodeHeaderJson(payResp),
      "x-holosol-credits-charged": String(creditsCharged),
      "x-holosol-credits-remaining": String(activeSession.credits),
      "x-holosol-snapshot-resume-pass": hasResumePass ? "HIT-24h" : method === "HEAD" ? "HEAD-CHECK" : "GRANTED-24h",
    });
  }

  // #935 item 2: Unauthenticated snapshot requests return canonical holosol.xyz x402 v2 402 directly
  // (canonical resource.url, holosol.xyz SIWx domain, GET Bazaar schema, live PayAI/Kobaru/UVD Solana + Base USDC accepts)
  const nowMs = Date.now();
  const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr, 0, false, nowMs);
  const snapCredits = check.isIncremental ? SNAPSHOT_INC_CREDITS : SNAPSHOT_FULL_CREDITS;
  const feeUsd = snapCredits * pricing.liveUsdPerCredit;
  const snapQuote: BatchFeeQuote = {
    totalCredits: snapCredits,
    feePerCallUsd: feeUsd,
    usdcMicroAmount: Math.max(1, Math.ceil(feeUsd * 1_000_000)),
    solLamportsAmount: Math.max(1, Math.ceil(snapCredits * pricing.lamportsPerCredit)),
    noflowersWeiAmount: BigInt(Math.max(1, Math.ceil(feeUsd * NOFLOWERS_WEI_PER_USD))).toString(),
    methodUsageMult: 1,
    callerTierMult: 1,
    gmaKeyCount: 0,
    items: [],
  };
  const canonicalOrigin = url.origin === "https://www.holosol.xyz" ? "https://holosol.xyz" : url.origin;
  const resourceUrl = `${canonicalOrigin}${opts.upstreamPath}`;
  const snapMethodLabel = check.isIncremental ? "incremental_snapshot" : "full_snapshot";
  const callerBucket = classifyCaller(request, env).bucket;

  const sig = request.headers.get(HEADER_PAYMENT_SIGNATURE) ?? request.headers.get("x-payment");
  if (!sig) {
    const resp402 = build402Response(
      env,
      runtime,
      pricing,
      snapQuote,
      null,
      resourceUrl,
      snapMethodLabel,
      0,
      undefined,
      undefined,
      callerBucket,
      "GET"
    );
    if (method === "HEAD") {
      return new Response(null, { status: resp402.status, headers: resp402.headers });
    }
    return resp402;
  }

  // Paid x402 v2 PAYMENT-SIGNATURE: decode + verify + settle via Holosol native or facilitator pool, then stream from chi1
  const failSnap402 = (msg: string): Response => {
    const f402 = build402Response(
      env,
      runtime,
      pricing,
      snapQuote,
      null,
      resourceUrl,
      snapMethodLabel,
      0,
      msg,
      undefined,
      callerBucket,
      "GET"
    );
    return method === "HEAD" ? new Response(null, { status: f402.status, headers: f402.headers }) : f402;
  };
  // A HEAD reply has no body, so it could deliver neither the snapshot nor a key.
  if (method === "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET", "access-control-allow-origin": "*", "cache-control": "no-store", "x-holosol-credits-charged": "0" } });
  }

  let payPayload: PaymentPayloadInput | null = null;
  try {
    payPayload = decodeHeaderJson<PaymentPayloadInput>(sig);
  } catch {
    payPayload = null;
  }
  if (!payPayload || typeof payPayload !== "object") {
    return failSnap402("invalid base64 JSON in PAYMENT-SIGNATURE");
  }

  const acc = payPayload.accepted;
  const isNativeVoucher =
    acc?.scheme === "batch-settlement" &&
    acc?.network === SOLANA_MAINNET_CAIP2 &&
    Boolean(payPayload.payload?.channelPda);
  const isNativeElysium = acc?.network === ELYSIUM_CAIP2 && Boolean(payPayload.payload?.txHash);
  const isNativeSolSig =
    acc?.scheme === "exact" &&
    acc?.network === SOLANA_MAINNET_CAIP2 &&
    Boolean(payPayload.payload?.signature) &&
    !payPayload.payload?.transaction;

  let settleTx = "";
  let settleNet = String(acc?.network ?? SOLANA_MAINNET_CAIP2);
  let settlePayer = "x402-payer";
  let settleCreditsRem = 0;
  let nativeReceipt: Record<string, unknown> | null = null;

  if (isNativeVoucher || isNativeElysium || isNativeSolSig) {
    const res = await verifyAndSettlePayment(env, runtime, pricing, snapQuote, payPayload);
    if (!res.ok) {
      return res.retry ? retryPaymentResponse(res.error, res.retry) : failSnap402(res.error);
    }
    settleTx = res.settlement.transaction;
    settleNet = res.settlement.network;
    settlePayer = res.settlement.payer;
    settleCreditsRem = runtime.sessions.get(res.settlement.sessionToken)?.credits ?? 0;
    nativeReceipt = nativePaymentReceipt(runtime, res.settlement);
  } else {
    const validAccepts = buildMultiChainAccepts({
      pool: runtime.facilitators,
      treasurySol: env.TREASURY_SOL,
      treasuryEvm: env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT,
      noflowersCa: env.NOFLOWERS_CA,
      elysiumRpc: env.ELYSIUM_RPC,
      escrowProgram: ESCROW_PROGRAM_ID,
      usdcMicroAmount: snapQuote.usdcMicroAmount,
      solLamportsAmount: snapQuote.solLamportsAmount,
      noflowersWeiAmount: snapQuote.noflowersWeiAmount,
      credits: snapQuote.totalCredits,
      usdPerCredit: pricing.liveUsdPerCredit,
      methodUsageMult: 1,
      callerTierMult: 1,
      feePerCallUsd: snapQuote.feePerCallUsd,
      nowMs,
    });
    const matched = validAccepts.find(
      (a) =>
        a.scheme === acc?.scheme &&
        a.network === acc?.network &&
        a.asset.toLowerCase() === String(acc?.asset ?? "").toLowerCase() &&
        a.payTo.toLowerCase() === String(acc?.payTo ?? "").toLowerCase()
    );
    if (!matched) {
      return failSnap402(`unsupported or mismatched accepted rail (${String(acc?.scheme)} on ${String(acc?.network)})`);
    }
    let acceptedAmount = 0n;
    try {
      acceptedAmount = BigInt(String(acc?.amount ?? "0"));
    } catch {
      acceptedAmount = 0n;
    }
    if (acceptedAmount < BigInt(matched.amount)) {
      return failSnap402("accepted amount below live dynamic snapshot requirement");
    }
    const snapDiscoveryCtx = {
      resource: {
        url: resourceUrl,
        description: `Holosol 10G Solana Compact Snapshot (${snapMethodLabel}; ${snapCredits} cr)`.slice(0, 500),
        mimeType: "application/octet-stream",
        iconUrl: "https://holosol.xyz/hx402-logo.png",
      },
      bazaar: buildBazaarExtension(runtime.facilitators, resourceUrl, snapMethodLabel, false, "GET"),
    };
    const vRes = await verifyWithFacilitatorPool(
      runtime.facilitators,
      env,
      payPayload as unknown as Record<string, unknown>,
      { ...matched, amount: acceptedAmount.toString() } as unknown as Record<string, unknown>,
      nowMs,
      snapDiscoveryCtx
    );
    if (!vRes.ok) {
      return failSnap402(vRes.error);
    }
    const sRes = await vRes.settle();
    if (!sRes.ok) {
      return failSnap402(sRes.error ?? "facilitator settlement failed");
    }
    settleTx = sRes.transaction ?? "settled";
    settleNet = sRes.network ?? matched.network;
    settlePayer = sRes.payer ?? vRes.payer;
    recordPaidCredits(runtime, snapCredits, feeUsd, nowMs);
    if (sRes.transaction) {
      const lockP = lockFacilitatedTx(env, runtime, caip2ToCanonicalChain(settleNet), sRes.transaction, {
        settledAtMs: Date.now(), source: "snapshot",
      });
      if (opts.waitUntil) opts.waitUntil(lockP);
      else await lockP;
    }
  }

  if (!fleetToken) {
    return withFailedCallReceipt(
      Response.json(
        { error: "Snapshot upstream auth not configured" },
        { status: 503, headers: { "access-control-allow-origin": "*" } }
      ),
      nativeReceipt
    );
  }
  let paidSession: SessionLedgerEntry | null = null;
  if (nativeReceipt) {
    // The payment went onto a new key, so the snapshot is charged to that key.
    try {
      paidSession = await loadSessionByToken(env, runtime, String(nativeReceipt.sessionToken));
      if (!paidSession || !(await debitSession(env, runtime, paidSession, snapCredits, true))) throw new SessionStoreUnavailable();
    } catch {
      return withFailedCallReceipt(
        Response.json({ error: "Balance service unavailable. Your credits are on the key in PAYMENT-RESPONSE." },
          { status: 503, headers: { "access-control-allow-origin": "*", "retry-after": "5" } }),
        nativeReceipt
      );
    }
    settleCreditsRem = paidSession.credits;
  }
  fwdHeaders.set("x-holosol-fleet-token", fleetToken);
  fwdHeaders.set("authorization", `Bearer ${fleetToken}`);
  const payResp = {
    ...(nativeReceipt ? { sessionToken: nativeReceipt.sessionToken } : {}),
    success: true,
    transaction: settleTx,
    network: settleNet,
    payer: settlePayer,
    creditsCharged: snapCredits,
    creditsRemaining: settleCreditsRem,
  };
  const sent = await streamUpstream({
    [HEADER_PAYMENT_RESPONSE]: encodeHeaderJson(payResp),
    "x-holosol-credits-charged": String(snapCredits),
    "x-holosol-credits-remaining": String(settleCreditsRem),
  });
  if (sent.status < 400 || !paidSession || !nativeReceipt) return sent;
  const refunded = await refundSession(env, runtime, paidSession, snapCredits).then(() => true, () => false);
  return withFailedCallReceipt(sent, {
    ...nativeReceipt, creditsRemaining: paidSession.credits, ...(refunded ? {} : { creditsCharged: snapCredits }),
  });
}
