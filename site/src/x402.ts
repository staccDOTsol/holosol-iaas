import {
  DEFAULT_PRICING_CONFIG,
  DynamicPricingSnapshot,
  HELIUS_EDGE_BURN_USD_PER_HR,
  METHOD_CREDIT_WEIGHTS,
  NOFLOWERS_WEI_PER_USD,
  classifyMethodWeight,
  computePricingSnapshot,
  updateEwmaCreditsPerHr,
} from "./pricing";

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
export const JSONRPC_ERR_PAYMENT_REQUIRED = -32042;

export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const USDC_MAINNET_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const NATIVE_SOL_ASSET = "So11111111111111111111111111111111111111112";
export const ELYSIUM_CAIP2 = "eip155:99901";
export const ESCROW_PROGRAM_ID = "HoLoEscrow111111111111111111111111111111111";
export const TREASURY_EVM_DEFAULT = "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1";
export const ERC20_TRANSFER_TOPIC0 =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const VOUCHER_DOMAIN_PREFIX = new TextEncoder().encode("holosol-x402-voucher-v1");
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = (() => {
  const m = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE58_ALPHABET.length; i++) {
    m[BASE58_ALPHABET.charCodeAt(i)] = i;
  }
  return m;
})();

export interface GatewayEnv {
  RPC_ORIGIN: string;
  NOFLOWERS_CA: string;
  ELYSIUM_RPC: string;
  TREASURY_SOL: string;
  TREASURY_EVM?: string;
  REPO_AGAVE: string;
  REPO_IAAS: string;
  HELIUS_RPC_URL?: string;
  INTERNAL_API_KEY?: string;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method: string;
  params?: unknown;
}

export interface EdgeMetricsState {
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
  heliusHealthCache: {
    checkedAtMs: number;
    healthy: boolean;
    slot: number;
    rttMs: number;
    error?: string;
  } | null;
}

interface SessionLedgerEntry {
  token: string;
  payer: string;
  credits: number;
  createdAtMs: number;
}

interface CacheEntry {
  body: string;
  expiresAtMs: number;
}

export interface EdgeRuntime {
  metrics: EdgeMetricsState;
  sessions: Map<string, SessionLedgerEntry>;
  voucherSeqByChannel: Map<string, { seq: bigint; cumulative: bigint }>;
  settledTxs: Set<string>;
  rpcCache: Map<string, CacheEntry>;
}

export function createEdgeRuntime(nowMs = Date.now()): EdgeRuntime {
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
      heliusHealthCache: null,
    },
    sessions: new Map(),
    voucherSeqByChannel: new Map(),
    settledTxs: new Set(),
    rpcCache: new Map(),
  };
}

export function redactSecrets(input: string, secretUrl?: string): string {
  let out = input;
  if (secretUrl && secretUrl.length > 0) {
    out = out.split(secretUrl).join("[REDACTED_UPSTREAM]");
  }
  out = out.replace(/([?&](?:api[-_]?key|key|token|secret)=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  out = out.replace(/https?:\/\/[^\s"'<>]*helius[^\s"'<>]*/gi, "https://helius-edge[REDACTED]");
  return out;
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
    case "getHealth":
      return 250;
    case "getLatestBlockhash":
    case "getRecentPrioritizationFees":
      return 400;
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

export function getLiveEwmaCreditsPerHr(runtime: EdgeRuntime, nowMs = Date.now()): number {
  const dtSecs = Math.max(0, (nowMs - runtime.metrics.lastEwmaUpdateMs) / 1000);
  if (dtSecs <= 0) return runtime.metrics.ewmaCreditsPerHr;
  return updateEwmaCreditsPerHr(runtime.metrics.ewmaCreditsPerHr, 0, dtSecs, 300);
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

export function buildAgentGuide(env: GatewayEnv, pricing: DynamicPricingSnapshot, publicBase = "https://holosol.xyz") {
  const base = publicBase.replace(/\/$/, "");
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  return {
    summary:
      "Holosol x402 v2 Real-Time Break-Even Solana JSON-RPC Edge Gateway (Helius-backed; bare-metal promotes at 100% break-even). Zero signup required.",
    discoveryUrls: {
      manifest: `${base}/.well-known/x402.json`,
      pricing: `${base}/x402/pricing`,
      rpcEndpoint: `${base}/rpc`,
      rpcPostRoot: `${base}/`,
      fleetStats: `${base}/api/fleet-stats`,
      streamInfo: `${base}/api/stream-info`,
    },
    dynamicPricingFormula:
      "usdPerCredit = clamp(floorUsdPerCredit, (burnUsdPerHr * targetMargin) / max(ewmaCreditsPerHr, minTargetCreditsPerHr), ceilingUsdPerCredit)",
    livePricing: {
      liveUsdPerCredit: pricing.liveUsdPerCredit,
      microUsdcPerCredit: pricing.microUsdcPerCredit,
      lamportsPerCredit: pricing.lamportsPerCredit,
      effectiveCostPer1k: pricing.effectiveCostPer1k,
      vsHeliusLowUtilMultiplier: pricing.vsHeliusLowUtilMultiplier,
      sessionCreditsPerUsd: pricing.sessionCreditsPerUsd,
      methodWeights: METHOD_CREDIT_WEIGHTS,
    },
    quickstartHttp: [
      `1. POST JSON-RPC 2.0 to ${base}/rpc (or ${base}/) to read live dynamic PAYMENT-REQUIRED pricing.`,
      "2. Pick any rail in accepts[] (Solana USDC/SOL batch-settlement voucher, Solana USDC/SOL exact tx, or Elysium 99901 NOFLOWERS ERC-20 transfer).",
      '3. Base64-encode PaymentPayload JSON { "x402Version": 2, "accepted": <entry>, "payload": <railPayload> } into header PAYMENT-SIGNATURE.',
      "4. Retry your request; read PAYMENT-RESPONSE header for sessionToken and send Authorization: Bearer <sessionToken> on subsequent calls.",
    ],
    railPayloadFormats: {
      solana_batch_settlement_voucher: {
        payloadShape: {
          channelPda: "<base58 32B pubkey>",
          payer: "<base58 32B Ed25519 pubkey>",
          payee: env.TREASURY_SOL,
          asset: `${USDC_MAINNET_MINT} | ${NATIVE_SOL_ASSET}`,
          seq: "monotonic u64 > previous seq",
          cumulativeAmount: "previous + >= accepted.amount",
          expiryUnix: "unix seconds > now",
          signature: "<base58 64B Ed25519 signature>",
        },
        canonicalSigningBytes:
          '175 bytes: b"holosol-x402-voucher-v1" (23B) || channel_pda(32B) || payer(32B) || payee(32B) || asset(32B) || seq(u64le) || cumulative_amount(u64le) || expiry_unix(i64le)',
      },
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
  pricing: DynamicPricingSnapshot,
  resourceUrl: string,
  methodsSummary: string,
  creditsRequired: number,
  errorMsg?: string
) {
  const payToEvm = env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT;
  const usdcCallAmount = Math.max(1, creditsRequired * pricing.microUsdcPerCredit);
  const solCallAmount = Math.max(1, creditsRequired * pricing.lamportsPerCredit);

  const sessionCredits = Math.max(creditsRequired, pricing.sessionCreditsPerUsd);
  const usdcSessionAmount = Math.max(1_000_000, sessionCredits * pricing.microUsdcPerCredit);
  const solSessionAmount = Math.max(solCallAmount, sessionCredits * pricing.lamportsPerCredit);
  const noflowersSessionWei = BigInt(Math.round(NOFLOWERS_WEI_PER_USD)).toString();

  const nonce = crypto.randomUUID().replace(/-/g, "");
  const issuedAt = new Date().toISOString();

  return {
    x402Version: X402_VERSION,
    ...(errorMsg ? { error: errorMsg } : {}),
    resource: {
      url: resourceUrl,
      description: `Solana JSON-RPC (${methodsSummary}; ${creditsRequired} cr @ $${pricing.liveUsdPerCredit.toFixed(6)}/cr live dynamic)`,
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "batch-settlement",
        network: SOLANA_MAINNET_CAIP2,
        amount: String(usdcCallAmount),
        asset: USDC_MAINNET_MINT,
        payTo: env.TREASURY_SOL,
        maxTimeoutSeconds: 30,
        extra: {
          escrowProgram: ESCROW_PROGRAM_ID,
          credits: creditsRequired,
          usdPerCredit: pricing.liveUsdPerCredit,
          symbol: "USDC",
          decimals: 6,
        },
      },
      {
        scheme: "batch-settlement",
        network: SOLANA_MAINNET_CAIP2,
        amount: String(solCallAmount),
        asset: NATIVE_SOL_ASSET,
        payTo: env.TREASURY_SOL,
        maxTimeoutSeconds: 30,
        extra: {
          escrowProgram: ESCROW_PROGRAM_ID,
          credits: creditsRequired,
          usdPerCredit: pricing.liveUsdPerCredit,
          symbol: "SOL",
          decimals: 9,
        },
      },
      {
        scheme: "exact",
        network: SOLANA_MAINNET_CAIP2,
        amount: String(usdcSessionAmount),
        asset: USDC_MAINNET_MINT,
        payTo: env.TREASURY_SOL,
        maxTimeoutSeconds: 60,
        extra: {
          mintSessionCredits: sessionCredits,
          usdPerCredit: pricing.liveUsdPerCredit,
          symbol: "USDC",
          decimals: 6,
        },
      },
      {
        scheme: "exact",
        network: SOLANA_MAINNET_CAIP2,
        amount: String(solSessionAmount),
        asset: NATIVE_SOL_ASSET,
        payTo: env.TREASURY_SOL,
        maxTimeoutSeconds: 60,
        extra: {
          mintSessionCredits: sessionCredits,
          usdPerCredit: pricing.liveUsdPerCredit,
          symbol: "SOL",
          decimals: 9,
        },
      },
      {
        scheme: "exact",
        network: ELYSIUM_CAIP2,
        amount: noflowersSessionWei,
        asset: env.NOFLOWERS_CA,
        payTo: payToEvm,
        maxTimeoutSeconds: 120,
        extra: {
          rpcUrl: env.ELYSIUM_RPC,
          mintSessionCredits: sessionCredits,
          usdPerCredit: pricing.liveUsdPerCredit,
          symbol: "NOFLOWERS",
          decimals: 18,
          settlementMode: "erc20_transfer_receipt",
        },
      },
    ],
    extensions: {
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
          { chainId: ELYSIUM_CAIP2, type: "eip191" },
        ],
      },
      dynamicPricing: {
        ...pricing,
        creditsRequired,
        estimatedCallUsd: Number((creditsRequired * pricing.liveUsdPerCredit).toFixed(9)),
      },
      agentGuide: buildAgentGuide(env, pricing),
    },
  };
}

export function build402Response(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  rpcId: unknown,
  resourceUrl: string,
  methodsSummary: string,
  creditsRequired: number,
  creditsRemaining: number,
  errorMsg?: string
): Response {
  runtime.metrics.x402Challenges += 1;
  const pr = buildPaymentRequired(env, pricing, resourceUrl, methodsSummary, creditsRequired, errorMsg);
  const encoded = encodeHeaderJson(pr);
  const body = {
    jsonrpc: "2.0",
    id: rpcId ?? null,
    error: {
      code: JSONRPC_ERR_PAYMENT_REQUIRED,
      message: "Payment Required",
      data: {
        creditsRequired,
        creditsRemaining,
        liveUsdPerCredit: pricing.liveUsdPerCredit,
        effectiveCostPer1k: pricing.effectiveCostPer1k,
        x402Version: X402_VERSION,
        paymentRequired: pr,
      },
    },
  };
  return new Response(JSON.stringify(body, null, 2), {
    status: 402,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-expose-headers":
        "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Credits-Required, X-Holosol-Credits-Charged, X-Holosol-Cache, X-Holosol-Plane",
      [HEADER_PAYMENT_REQUIRED]: encoded,
      "x-holosol-price-usd-per-credit": pricing.liveUsdPerCredit.toFixed(9),
      "x-holosol-credits-required": String(creditsRequired),
      "cache-control": "no-store",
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

async function verifyAndSettlePayment(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot,
  payPayload: PaymentPayloadInput,
  creditsRequired: number
): Promise<{ ok: true; settlement: VerifiedSettlement } | { ok: false; error: string }> {
  if (payPayload.x402Version !== X402_VERSION || !payPayload.accepted || !payPayload.payload) {
    return { ok: false, error: "invalid x402 v2 PaymentPayload shape" };
  }
  const { scheme, network, asset, payTo } = payPayload.accepted;
  const p = payPayload.payload;
  const payToEvm = (env.TREASURY_EVM ?? TREASURY_EVM_DEFAULT).toLowerCase();

  if (scheme === "batch-settlement" && network === SOLANA_MAINNET_CAIP2) {
    const channelPda = String(p.channelPda ?? "");
    const payer = String(p.payer ?? "");
    const payee = String(p.payee ?? "");
    const vAsset = String(p.asset ?? "");
    const signature = String(p.signature ?? "");
    if (!channelPda || !payer || !payee || !vAsset || !signature) {
      return { ok: false, error: "missing voucher fields" };
    }
    if (payee !== env.TREASURY_SOL) {
      return { ok: false, error: "voucher payee does not match treasury" };
    }
    if (vAsset !== USDC_MAINNET_MINT && vAsset !== NATIVE_SOL_ASSET) {
      return { ok: false, error: "unsupported voucher asset" };
    }
    const seq = BigInt(String(p.seq ?? "0"));
    const cumulative = BigInt(String(p.cumulativeAmount ?? "0"));
    const expiryUnix = BigInt(String(p.expiryUnix ?? "0"));
    const prev = runtime.voucherSeqByChannel.get(channelPda);
    if (prev && seq <= prev.seq) {
      return { ok: false, error: "voucher seq must be strictly monotonic" };
    }
    const delta = prev ? cumulative - prev.cumulative : cumulative;
    const unitPrice = vAsset === USDC_MAINNET_MINT ? BigInt(pricing.microUsdcPerCredit) : BigInt(pricing.lamportsPerCredit);
    const minNeeded = BigInt(creditsRequired) * unitPrice;
    if (delta < minNeeded) {
      return { ok: false, error: "voucher delta below required live dynamic amount" };
    }
    let validSig = false;
    try {
      validSig = await verifyEd25519Voucher({
        channelPda,
        payer,
        payee,
        asset: vAsset,
        seq,
        cumulativeAmount: cumulative,
        expiryUnix,
        signature,
      });
    } catch {
      return { ok: false, error: "malformed voucher encoding" };
    }
    if (!validSig) {
      return { ok: false, error: "invalid or expired Ed25519 voucher signature" };
    }

    runtime.voucherSeqByChannel.set(channelPda, { seq, cumulative });
    const creditsMinted = Number(delta / unitPrice);
    const usdSettled = creditsMinted * pricing.liveUsdPerCredit;
    if (vAsset === USDC_MAINNET_MINT) {
      runtime.metrics.usdcMicroSettled += Number(delta);
    } else {
      runtime.metrics.solLamportsSettled += Number(delta);
    }
    const token = `hs_${crypto.randomUUID().replace(/-/g, "")}`;
    runtime.sessions.set(token, { token, payer, credits: creditsMinted, createdAtMs: Date.now() });
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.settledRevenueUsd += usdSettled;
    return {
      ok: true,
      settlement: {
        sessionToken: token,
        payer,
        transaction: `voucher:${channelPda}:${seq.toString()}`,
        network: SOLANA_MAINNET_CAIP2,
        creditsMinted,
        usdSettled,
      },
    };
  }

  if (scheme === "exact" && network === ELYSIUM_CAIP2) {
    const txHash = String(p.txHash ?? "").trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return { ok: false, error: "invalid Elysium txHash" };
    }
    if (runtime.settledTxs.has(txHash.toLowerCase())) {
      return { ok: false, error: "Elysium txHash already settled" };
    }
    const receiptResp = await fetch(env.ELYSIUM_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getTransactionReceipt",
        params: [txHash],
      }),
    });
    if (!receiptResp.ok) {
      return { ok: false, error: "failed to verify Elysium receipt" };
    }
    const receiptJson = (await receiptResp.json()) as {
      result?: {
        status?: string;
        from?: string;
        logs?: Array<{ address?: string; topics?: string[]; data?: string }>;
      };
    };
    const r = receiptJson.result;
    if (!r || r.status !== "0x1" || !Array.isArray(r.logs)) {
      return { ok: false, error: "Elysium transaction not confirmed" };
    }
    const targetCa = env.NOFLOWERS_CA.toLowerCase();
    const minWei = BigInt(Math.round(creditsRequired * pricing.liveUsdPerCredit * NOFLOWERS_WEI_PER_USD));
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
    runtime.settledTxs.add(txHash.toLowerCase());
    const usdSettled = Number(matchedWei) / NOFLOWERS_WEI_PER_USD;
    const creditsMinted = Math.max(creditsRequired, Math.floor(usdSettled / pricing.liveUsdPerCredit));
    runtime.metrics.noflowersWeiSettled += matchedWei;
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.settledRevenueUsd += usdSettled;
    const token = `hs_${crypto.randomUUID().replace(/-/g, "")}`;
    const payer = r.from ?? "elysium-payer";
    runtime.sessions.set(token, { token, payer, credits: creditsMinted, createdAtMs: Date.now() });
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
    const txSig = String(p.signature ?? "").trim();
    if (!txSig || txSig.length < 64) {
      return { ok: false, error: "provide confirmed Solana tx signature in payload.signature" };
    }
    if (runtime.settledTxs.has(txSig)) {
      return { ok: false, error: "Solana tx signature already settled" };
    }
    if (!env.HELIUS_RPC_URL) {
      return { ok: false, error: "upstream Solana RPC unavailable for exact verification" };
    }
    if (payTo && payTo !== env.TREASURY_SOL) {
      return { ok: false, error: "payTo mismatch" };
    }
    const txResp = await fetch(env.HELIUS_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransaction",
        params: [txSig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }],
      }),
    });
    if (!txResp.ok) {
      return { ok: false, error: "upstream verification request failed" };
    }
    const txData = (await txResp.json()) as {
      result?: {
        meta?: {
          err?: unknown;
          preBalances?: number[];
          postBalances?: number[];
          preTokenBalances?: Array<{ owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
          postTokenBalances?: Array<{ owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
        };
        transaction?: { message?: { accountKeys?: Array<string | { pubkey?: string }> } };
      };
    };
    const meta = txData.result?.meta;
    if (!meta || meta.err !== null) {
      return { ok: false, error: "Solana transaction not confirmed or failed" };
    }
    const keys = (txData.result?.transaction?.message?.accountKeys ?? []).map((k) =>
      typeof k === "string" ? k : String(k.pubkey ?? "")
    );
    const payer = keys[0] || "solana-payer";

    let creditsMinted = 0;
    let usdSettled = 0;

    if (asset === USDC_MAINNET_MINT) {
      const pre = (meta.preTokenBalances ?? [])
        .filter((b) => b.owner === env.TREASURY_SOL && b.mint === USDC_MAINNET_MINT)
        .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
      const post = (meta.postTokenBalances ?? [])
        .filter((b) => b.owner === env.TREASURY_SOL && b.mint === USDC_MAINNET_MINT)
        .reduce((acc, b) => acc + BigInt(b.uiTokenAmount?.amount ?? "0"), 0n);
      const deltaMicro = post - pre;
      const minMicro = BigInt(creditsRequired * pricing.microUsdcPerCredit);
      if (deltaMicro < minMicro) {
        return { ok: false, error: "USDC transfer delta below required live price" };
      }
      runtime.metrics.usdcMicroSettled += Number(deltaMicro);
      creditsMinted = Math.floor(Number(deltaMicro) / pricing.microUsdcPerCredit);
      usdSettled = Number(deltaMicro) / 1_000_000;
    } else if (asset === NATIVE_SOL_ASSET) {
      const idx = keys.indexOf(env.TREASURY_SOL);
      if (idx < 0) return { ok: false, error: "treasury not found in transaction accounts" };
      const deltaLamports = (meta.postBalances?.[idx] ?? 0) - (meta.preBalances?.[idx] ?? 0);
      const minLamports = creditsRequired * pricing.lamportsPerCredit;
      if (deltaLamports < minLamports) {
        return { ok: false, error: "SOL transfer delta below required live price" };
      }
      runtime.metrics.solLamportsSettled += deltaLamports;
      creditsMinted = Math.floor(deltaLamports / pricing.lamportsPerCredit);
      usdSettled = creditsMinted * pricing.liveUsdPerCredit;
    } else {
      return { ok: false, error: "unsupported Solana exact asset" };
    }

    runtime.settledTxs.add(txSig);
    runtime.metrics.x402Settlements += 1;
    runtime.metrics.settledRevenueUsd += usdSettled;
    const token = `hs_${crypto.randomUUID().replace(/-/g, "")}`;
    runtime.sessions.set(token, { token, payer, credits: creditsMinted, createdAtMs: Date.now() });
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
  if (!env.HELIUS_RPC_URL) {
    return { healthy: false, slot: 0, rttMs: 0, configured: false, error: "HELIUS_RPC_URL secret not configured" };
  }
  const cached = runtime.metrics.heliusHealthCache;
  if (cached && nowMs - cached.checkedAtMs < 5000) {
    return {
      healthy: cached.healthy,
      slot: cached.slot,
      rttMs: cached.rttMs,
      configured: true,
      ...(cached.error ? { error: cached.error } : {}),
    };
  }
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  try {
    const resp = await fetch(env.HELIUS_RPC_URL, {
      method: "POST",
      signal: ac.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
    });
    const rttMs = Date.now() - started;
    if (!resp.ok) {
      const err = `upstream HTTP ${resp.status}`;
      runtime.metrics.heliusHealthCache = { checkedAtMs: nowMs, healthy: false, slot: 0, rttMs, error: err };
      return { healthy: false, slot: 0, rttMs, configured: true, error: err };
    }
    const data = (await resp.json()) as { result?: number };
    const slot = Number.isFinite(Number(data.result)) ? Number(data.result) : 0;
    const healthy = slot > 0;
    runtime.metrics.heliusHealthCache = { checkedAtMs: nowMs, healthy, slot, rttMs };
    return { healthy, slot, rttMs, configured: true };
  } catch (err) {
    const rttMs = Date.now() - started;
    const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), env.HELIUS_RPC_URL);
    runtime.metrics.heliusHealthCache = { checkedAtMs: nowMs, healthy: false, slot: 0, rttMs, error: safeErr };
    return { healthy: false, slot: 0, rttMs, configured: true, error: safeErr };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleRpcPost(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  activeBurnUsdPerHr = HELIUS_EDGE_BURN_USD_PER_HR
): Promise<Response> {
  runtime.metrics.httpRequests += 1;
  const url = new URL(request.url);
  const resourceUrl = `${url.origin}${url.pathname === "/" ? "/rpc" : url.pathname}`;

  let rawBody: string;
  let parsed: unknown;
  try {
    rawBody = await request.text();
    parsed = JSON.parse(rawBody);
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON" } },
      { status: 400, headers: { "access-control-allow-origin": "*" } }
    );
  }

  const reqs: JsonRpcRequest[] = Array.isArray(parsed)
    ? parsed.filter((x): x is JsonRpcRequest => Boolean(x && typeof x === "object" && typeof (x as JsonRpcRequest).method === "string"))
    : parsed && typeof parsed === "object" && typeof (parsed as JsonRpcRequest).method === "string"
      ? [parsed as JsonRpcRequest]
      : [];

  if (reqs.length === 0) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } },
      { status: 400, headers: { "access-control-allow-origin": "*" } }
    );
  }

  const firstId = reqs[0].id ?? null;
  const methodsSummary = Array.from(new Set(reqs.map((r) => r.method))).sort().join(",");
  const pricing = getCurrentPricingSnapshot(runtime, activeBurnUsdPerHr);

  // Check cache eligibility for single read-only request
  const singleReq = reqs.length === 1 ? reqs[0] : null;
  const cacheTtl = singleReq ? cacheTtlMsForRpc(singleReq) : null;
  const cacheKey = singleReq && cacheTtl ? `${singleReq.method}:${JSON.stringify(singleReq.params ?? [])}` : null;
  const nowMs = Date.now();
  let cachedBody: string | null = null;
  if (cacheKey) {
    const hit = runtime.rpcCache.get(cacheKey);
    if (hit && hit.expiresAtMs > nowMs) {
      cachedBody = hit.body;
    } else if (hit) {
      runtime.rpcCache.delete(cacheKey);
    }
  }

  const creditsRequired = cachedBody
    ? METHOD_CREDIT_WEIGHTS.cache_hit
    : reqs.reduce((sum, r) => sum + classifyMethodWeight(r.method, false).credits, 0);

  let activeSession: SessionLedgerEntry | null = null;
  let paymentResponseObj: Record<string, unknown> | null = null;
  let authorizedByInternalKey = false;

  const apiKey = extractApiKey(request, url);
  if (apiKey && env.INTERNAL_API_KEY && apiKey === env.INTERNAL_API_KEY) {
    authorizedByInternalKey = true;
  } else if (apiKey) {
    const sess = runtime.sessions.get(apiKey);
    if (sess) {
      if (sess.credits < creditsRequired) {
        return build402Response(
          env,
          runtime,
          pricing,
          firstId,
          resourceUrl,
          methodsSummary,
          creditsRequired,
          sess.credits,
          `insufficient credits (${sess.credits} < ${creditsRequired})`
        );
      }
      activeSession = sess;
    }
  }

  const sigHdr = request.headers.get(HEADER_PAYMENT_SIGNATURE);
  if (!authorizedByInternalKey && !activeSession && sigHdr) {
    let payPayload: PaymentPayloadInput;
    try {
      payPayload = decodeHeaderJson<PaymentPayloadInput>(sigHdr);
    } catch {
      return build402Response(
        env,
        runtime,
        pricing,
        firstId,
        resourceUrl,
        methodsSummary,
        creditsRequired,
        0,
        "invalid base64 JSON in PAYMENT-SIGNATURE"
      );
    }
    const res = await verifyAndSettlePayment(env, runtime, pricing, payPayload, creditsRequired);
    if (!res.ok) {
      return build402Response(
        env,
        runtime,
        pricing,
        firstId,
        resourceUrl,
        methodsSummary,
        creditsRequired,
        0,
        res.error
      );
    }
    activeSession = runtime.sessions.get(res.settlement.sessionToken) ?? null;
    paymentResponseObj = {
      success: true,
      transaction: res.settlement.transaction,
      network: res.settlement.network,
      payer: res.settlement.payer,
      sessionToken: res.settlement.sessionToken,
    };
  }

  if (!authorizedByInternalKey && !activeSession) {
    return build402Response(
      env,
      runtime,
      pricing,
      firstId,
      resourceUrl,
      methodsSummary,
      creditsRequired,
      0,
      "PAYMENT-SIGNATURE header or funded session token required"
    );
  }

  // Forward or serve from short-TTL edge cache
  let responseBody: string;
  let cacheHit = false;
  if (cachedBody !== null) {
    cacheHit = true;
    runtime.metrics.cacheHits += 1;
    // Rewrite JSON-RPC id to match caller id
    try {
      const parsedHit = JSON.parse(cachedBody) as Record<string, unknown>;
      parsedHit.id = firstId;
      responseBody = JSON.stringify(parsedHit);
    } catch {
      responseBody = cachedBody;
    }
  } else {
    if (!env.HELIUS_RPC_URL) {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: firstId,
          error: { code: -32005, message: "Upstream helius-edge RPC not configured" },
        },
        { status: 503, headers: { "access-control-allow-origin": "*" } }
      );
    }
    try {
      const upstream = await fetch(env.HELIUS_RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      responseBody = await upstream.text();
      if (!upstream.ok) {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: firstId,
            error: {
              code: -32005,
              message: `Upstream helius-edge HTTP ${upstream.status}`,
            },
          },
          { status: 502, headers: { "access-control-allow-origin": "*" } }
        );
      }
      if (cacheKey && cacheTtl) {
        // Only cache non-error JSON-RPC responses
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
            });
          }
        } catch {
          // skip caching unparseable upstream response
        }
      }
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), env.HELIUS_RPC_URL);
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

  const creditsCharged = cacheHit ? METHOD_CREDIT_WEIGHTS.cache_hit : creditsRequired;
  let creditsRemaining = 0;
  if (activeSession) {
    activeSession.credits = Math.max(0, activeSession.credits - creditsCharged);
    creditsRemaining = activeSession.credits;
    recordPaidCredits(runtime, creditsCharged, 0, Date.now());
  }

  const payResp = paymentResponseObj
    ? {
        ...paymentResponseObj,
        creditsCharged,
        creditsRemaining,
        usdPerCredit: pricing.liveUsdPerCredit,
      }
    : {
        success: true,
        transaction: authorizedByInternalKey ? "internal-key" : "session-debit",
        network: SOLANA_MAINNET_CAIP2,
        payer: activeSession?.payer ?? "internal",
        creditsCharged,
        creditsRemaining,
        usdPerCredit: pricing.liveUsdPerCredit,
        ...(activeSession ? { sessionToken: activeSession.token } : {}),
      };

  return new Response(responseBody, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-expose-headers":
        "PAYMENT-RESPONSE, X-Holosol-Price-Usd-Per-Credit, X-Holosol-Credits-Charged, X-Holosol-Cache, X-Holosol-Plane",
      [HEADER_PAYMENT_RESPONSE]: encodeHeaderJson(payResp),
      "x-holosol-plane": cacheHit ? "edge-cache" : "helius-edge",
      "x-holosol-cache": cacheHit ? "HIT" : "MISS",
      "x-holosol-credits-charged": String(creditsCharged),
      "x-holosol-price-usd-per-credit": pricing.liveUsdPerCredit.toFixed(9),
      "cache-control": "no-store",
    },
  });
}
