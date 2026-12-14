/**
 * holosol-x402 — Zero-dependency drop-in x402 v2 fetch & transport wrappers for:
 *   - `@solana/web3.js` (`new Connection(HOLOSOL_RPC_URL, createHolosolSolanaConnectionOptions(opts))`)
 *   - `@solana/kit` (`createHolosolKitTransport(opts)`)
 *   - `viem` (`createHolosolViemTransport("base", opts)` or `http(url, { fetchFn: createHolosolFetch(opts) })`)
 *   - `ethers` v6 (`createHolosolEthersGetUrl(opts)` / `FetchRequest`)
 *   - Stock `fetch()` (`createHolosolFetch(opts)`)
 */

import {
  HOLOSOL_DISCOVERY_MEMO,
  USDC_SOLANA_MINT,
  WSOL_MINT,
  buildSignedX402SolanaTransaction,
  createKeypairFromSecretBytes,
  deriveAssociatedTokenAddress,
  loadSolanaKeypairFile,
  loadSolanaKeypairFromString,
} from "./solana-tx.mjs";

export {
  HOLOSOL_DISCOVERY_MEMO,
  USDC_SOLANA_MINT,
  WSOL_MINT,
  buildSignedX402SolanaTransaction,
  createKeypairFromSecretBytes,
  deriveAssociatedTokenAddress,
  loadSolanaKeypairFile,
  loadSolanaKeypairFromString,
};

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
export const HEADER_HOLOSOL_SESSION = "X-Holosol-Session";

export const HOLOSOL_UPSTREAM_URL = "https://holosol.xyz";
export const HOLOSOL_RPC_URL = "https://rpc.holosol.xyz";
export const HOLOSOL_LEGACY_RPC_URL = "https://holosol.xyz/rpc";
export const HOLOSOL_TRIAL_KEY_URL = "https://holosol.xyz/api/trial-key";
export const HOLOSOL_PRICING_URL = "https://holosol.xyz/pricing";
export const HOLOSOL_FALLBACK_SOLANA_RPC = "https://api.mainnet-beta.solana.com";
export const STICKY_PUBLIC_FALLBACK_TTL_MS = 15 * 60 * 1000;
export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

const _processFallbackState = {
  trialKey: null,
  trialSessionUrl: null,
  trialAttempted: false,
  inflightTrial: null,
  stickyPublicFallbackUntil: 0,
};

export function resetHolosolStickyState() {
  _processFallbackState.trialKey = null;
  _processFallbackState.trialSessionUrl = null;
  _processFallbackState.trialAttempted = false;
  _processFallbackState.inflightTrial = null;
  _processFallbackState.stickyPublicFallbackUntil = 0;
}

export function getHolosolStickyState() {
  const now = Date.now();
  return {
    hasTrialSession: Boolean(_processFallbackState.trialSessionUrl),
    trialAttempted: _processFallbackState.trialAttempted,
    stickyPublicFallback: now < _processFallbackState.stickyPublicFallbackUntil,
    stickyPublicFallbackUntil: _processFallbackState.stickyPublicFallbackUntil,
  };
}

function hasExplicitPaymentOrKeyHeaders(headers) {
  const h = new Headers(headers ?? {});
  return Boolean(
    h.has("x-payment") ||
    h.has("payment-signature") ||
    h.has("x-holosol-session") ||
    h.has("x-api-key") ||
    h.has("authorization")
  );
}

function resolveEnvApiKey() {
  return typeof process !== "undefined"
    ? (process.env?.HOLOSOL_API_KEY || process.env?.HOLOSOL_SESSION_TOKEN || null)
    : null;
}

function buildTrialSessionUrl(dataOrUrl, baseUrl = HOLOSOL_UPSTREAM_URL) {
  if (!dataOrUrl) return null;
  if (typeof dataOrUrl === "object") {
    const direct = dataOrUrl.rpcUrl || dataOrUrl.sessionUrl;
    if (typeof direct === "string" && /^https?:\/\//i.test(direct)) return direct;
    if (typeof dataOrUrl.trialKey === "string" && dataOrUrl.trialKey.trim()) {
      return `${baseUrl.replace(/\/$/, "")}/s/${encodeURIComponent(dataOrUrl.trialKey.trim())}`;
    }
    return null;
  }
  const s = String(dataOrUrl).trim();
  if (/^https?:\/\/.+\/s\/[A-Za-z0-9_-]{8,}/.test(s)) return s;
  if (s.startsWith("hs_")) return `${baseUrl.replace(/\/$/, "")}/s/${encodeURIComponent(s)}`;
  return null;
}

export const HOLOSOL_EVM_CHAINS = Object.freeze({
  ethereum: { slug: "ethereum", chainId: 1, chainIdHex: "0x1", caip2: "eip155:1", name: "Ethereum" },
  base: { slug: "base", chainId: 8453, chainIdHex: "0x2105", caip2: "eip155:8453", name: "Base" },
  arbitrum: { slug: "arbitrum", chainId: 42161, chainIdHex: "0xa4b1", caip2: "eip155:42161", name: "Arbitrum One" },
  optimism: { slug: "optimism", chainId: 10, chainIdHex: "0xa", caip2: "eip155:10", name: "OP Mainnet" },
  polygon: { slug: "polygon", chainId: 137, chainIdHex: "0x89", caip2: "eip155:137", name: "Polygon PoS" },
  avalanche: { slug: "avalanche", chainId: 43114, chainIdHex: "0xa86a", caip2: "eip155:43114", name: "Avalanche C-Chain" },
  bnb: { slug: "bnb", chainId: 56, chainIdHex: "0x38", caip2: "eip155:56", name: "BNB Chain" },
  monad: { slug: "monad", chainId: 143, chainIdHex: "0x8f", caip2: "eip155:143", name: "Monad" },
  sei: { slug: "sei", chainId: 1329, chainIdHex: "0x531", caip2: "eip155:1329", name: "Sei EVM" },
  xlayer: { slug: "xlayer", chainId: 196, chainIdHex: "0xc4", caip2: "eip155:196", name: "X Layer" },
  hyperevm: { slug: "hyperevm", chainId: 999, chainIdHex: "0x3e7", caip2: "eip155:999", name: "HyperEVM" },
  elysium: { slug: "elysium", chainId: 99901, chainIdHex: "0x1863d", caip2: "eip155:99901", name: "Elysium" },
  robinhood: { slug: "robinhood", chainId: 4663, chainIdHex: "0x1237", caip2: "eip155:4663", name: "Robinhood Chain" },
});

const EVM_ALIASES = Object.freeze({
  "1": "ethereum",
  eth: "ethereum",
  "8453": "base",
  "42161": "arbitrum",
  arb: "arbitrum",
  "10": "optimism",
  op: "optimism",
  "137": "polygon",
  matic: "polygon",
  "43114": "avalanche",
  avax: "avalanche",
  "56": "bnb",
  bsc: "bnb",
  "143": "monad",
  "1329": "sei",
  "196": "xlayer",
  "999": "hyperevm",
  "99901": "elysium",
  "4663": "robinhood",
});

export const HOLOSOL_FACILITATORS = Object.freeze({
  payai: Object.freeze({
    id: "payai",
    url: "https://facilitator.payai.network",
    feePayer: "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww",
    supportsMemo: true,
    minMicroUsdc: 100,
  }),
  kobaru: Object.freeze({
    id: "kobaru",
    url: "https://facilitator.kobaru.io",
    feePayer: "DGPxUsg8CXEAaniz7Qo5jXJpn5oGGBtWKQGcF2Z9XjKi",
    supportsMemo: false,
    minMicroUsdc: 100,
  }),
  ultravioleta: Object.freeze({
    id: "ultravioleta",
    url: "https://facilitator.ultravioletadao.xyz",
    feePayer: "F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq",
    supportsMemo: true,
    minMicroUsdc: 100,
  }),
});

export const DEFAULT_BLOCKHASH_RPCS = Object.freeze([
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
]);

export function resolveEvmChain(chain) {
  const key = String(chain ?? "").trim().toLowerCase();
  if (!key) return null;
  if (key in HOLOSOL_EVM_CHAINS) return HOLOSOL_EVM_CHAINS[key];
  const alias = EVM_ALIASES[key];
  return alias ? HOLOSOL_EVM_CHAINS[alias] : null;
}

export function getHolosolEvmUrl(chain, baseUrl = HOLOSOL_UPSTREAM_URL) {
  const resolved = resolveEvmChain(chain);
  if (!resolved) {
    throw new Error(`Unknown Holosol EVM chain '${chain}'. Supported: ${Object.keys(HOLOSOL_EVM_CHAINS).join(", ")}`);
  }
  return `${baseUrl.replace(/\/$/, "")}/evm/${resolved.slug}`;
}

export function encodeBase64Json(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

export function decodeBase64Json(b64) {
  if (!b64 || typeof b64 !== "string") return null;
  const norm = b64.trim().replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(norm, "base64").toString("utf8"));
}

export function redactSecrets(input) {
  return String(input ?? "")
    .replace(/\b(?:hs|hk|wst)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_SESSION]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, "Bearer [REDACTED]")
    .replace(/(api[-_]?key=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(x-holosol-session:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/([1-9A-HJ-NP-Za-km-z]{80,96})/g, "[REDACTED_KEY_OR_SIG]");
}

function extractTokenFromSessionUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return null;
  const m = urlStr.match(/\/s\/([A-Za-z0-9_-]{8,})(?:\/|$|\?)/);
  return m ? m[1] : null;
}

export async function claimHolosolTrialKey(opts = {}) {
  const endpoint = opts.trialKeyUrl ?? HOLOSOL_TRIAL_KEY_URL;
  const fetchFn = opts.baseFetch ?? opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": opts.userAgent ?? "holosol-x402/0.1.1",
    },
    body: "{}",
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const trialKey = data?.trialKey || extractTokenFromSessionUrl(data?.rpcUrl || data?.sessionUrl);
  if (!trialKey) return null;
  const sessionUrl = buildTrialSessionUrl(data) || `${HOLOSOL_UPSTREAM_URL}/s/${encodeURIComponent(trialKey)}`;
  return { ...data, trialKey, sessionUrl, rpcUrl: data?.rpcUrl || sessionUrl };
}

export async function resolveHolosolRpcUrl(opts = {}) {
  const explicit = opts.rpcUrl || process.env?.SOLANA_RPC_URL;
  if (explicit) return explicit;
  const apiKey = opts.apiKey || opts.sessionToken || process.env?.HOLOSOL_API_KEY || process.env?.HOLOSOL_SESSION_TOKEN;
  if (apiKey) {
    return `${HOLOSOL_UPSTREAM_URL}/s/${encodeURIComponent(apiKey)}`;
  }
  if (opts.autoTrial !== false) {
    try {
      const claimed = await claimHolosolTrialKey(opts);
      if (claimed?.sessionUrl) return claimed.sessionUrl;
      if (claimed?.trialKey) return `${HOLOSOL_UPSTREAM_URL}/s/${encodeURIComponent(claimed.trialKey)}`;
    } catch {
      // fall through
    }
  }
  return opts.fallbackOnUnauthed ? HOLOSOL_FALLBACK_SOLANA_RPC : HOLOSOL_RPC_URL;
}

export async function parsePaymentRequired(responseOrHeader, fallbackBodyText = null) {
  if (typeof responseOrHeader === "string") return decodeBase64Json(responseOrHeader);
  const hdr =
    responseOrHeader?.headers?.get?.(HEADER_PAYMENT_REQUIRED) ??
    responseOrHeader?.headers?.[HEADER_PAYMENT_REQUIRED.toLowerCase()] ??
    null;
  if (hdr) return decodeBase64Json(hdr);
  const text = fallbackBodyText ?? (typeof responseOrHeader?.text === "function" ? await responseOrHeader.text() : null);
  if (text) {
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.accepts)) return parsed;
  }
  throw new Error("HTTP 402 response missing PAYMENT-REQUIRED header and accepts[] body");
}

export function detectFacilitatorId(rail) {
  const hint = `${rail?.extra?.facilitator ?? ""} ${rail?.extra?.feePayer ?? ""}`.toLowerCase();
  if (hint.includes("payai") || hint.includes(HOLOSOL_FACILITATORS.payai.feePayer.toLowerCase())) return "payai";
  if (hint.includes("kobaru") || hint.includes(HOLOSOL_FACILITATORS.kobaru.feePayer.toLowerCase())) return "kobaru";
  if (hint.includes("ultravioleta") || hint.includes(HOLOSOL_FACILITATORS.ultravioleta.feePayer.toLowerCase())) return "ultravioleta";
  return "custom";
}

export function selectSolanaRail(required, { asset = "usdc", facilitator = "auto" } = {}) {
  if (!required || !Array.isArray(required.accepts) || required.accepts.length === 0) {
    throw new Error("x402 PaymentRequired payload has no accepts[] rails");
  }
  const wantSol = String(asset).toLowerCase() === "sol";
  const wantMint = wantSol ? WSOL_MINT : USDC_SOLANA_MINT;
  const baseRail = required.accepts.find(
    (a) => a.scheme === "exact" && a.network === SOLANA_MAINNET_CAIP2 && a.asset === wantMint
  );
  if (!baseRail) {
    throw new Error(`No Solana exact ${wantSol ? "SOL" : "USDC"} rail advertised in 402 accepts[]`);
  }
  if (wantSol) {
    return {
      accepted: { ...baseRail },
      facilitatorId: "holosol-native",
      feePayer: baseRail.extra?.feePayer ?? null,
      includeMemo: false,
      amountAtomic: BigInt(baseRail.amount),
      decimals: Number(baseRail.extra?.decimals ?? 9),
      isZeroSolGas: Boolean(baseRail.extra?.feePayer),
    };
  }
  const normalizedFac = String(facilitator ?? "auto").trim().toLowerCase();
  let pinned = null;
  if (normalizedFac !== "auto") {
    pinned = HOLOSOL_FACILITATORS[normalizedFac] ?? null;
    if (!pinned) throw new Error(`Unsupported facilitator '${facilitator}'`);
  }
  const detectedId = pinned ? pinned.id : detectFacilitatorId(baseRail);
  const facSpec = pinned ?? HOLOSOL_FACILITATORS[detectedId] ?? null;
  const feePayer = pinned?.feePayer ?? baseRail.extra?.feePayer ?? facSpec?.feePayer ?? null;
  const facilitatorUrl = pinned?.url ?? baseRail.extra?.facilitator ?? facSpec?.url ?? undefined;
  const minMicro = BigInt(facSpec?.minMicroUsdc ?? 100);
  const quotedMicro = BigInt(baseRail.amount);
  const amountAtomic = quotedMicro >= minMicro ? quotedMicro : minMicro;
  const includeMemo = Boolean(facSpec?.supportsMemo);

  return {
    accepted: {
      ...baseRail,
      amount: amountAtomic.toString(),
      extra: {
        ...(baseRail.extra ?? {}),
        ...(feePayer ? { feePayer } : {}),
        ...(facilitatorUrl ? { facilitator: facilitatorUrl } : {}),
        symbol: "USDC",
        decimals: 6,
      },
    },
    facilitatorId: detectedId,
    feePayer,
    includeMemo,
    amountAtomic,
    decimals: 6,
    isZeroSolGas: Boolean(feePayer),
  };
}

export async function fetchRecentBlockhash(rpcUrls = DEFAULT_BLOCKHASH_RPCS, fetchFn = globalThis.fetch) {
  let lastErr;
  for (const url of rpcUrls) {
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const bh = data?.result?.value?.blockhash;
      if (typeof bh === "string" && bh.length >= 32) return bh;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error("Failed to fetch recent Solana blockhash");
}

export async function buildSolanaPaymentPayload({
  required,
  payerKeypair,
  asset = "usdc",
  facilitator = "auto",
  recentBlockhash = null,
  blockhashRpcUrls = DEFAULT_BLOCKHASH_RPCS,
  fetchFn = globalThis.fetch,
  maxPaymentUsd = 0.05,
  memoText = HOLOSOL_DISCOVERY_MEMO,
}) {
  const selection = selectSolanaRail(required, { asset, facilitator });
  if (selection.decimals === 6 && Number(selection.amountAtomic) / 1e6 > maxPaymentUsd) {
    throw new Error(`Quoted payment $${(Number(selection.amountAtomic) / 1e6).toFixed(6)} exceeds maxPaymentUsd $${maxPaymentUsd}`);
  }
  const blockhash = recentBlockhash ?? (await fetchRecentBlockhash(blockhashRpcUrls, fetchFn));
  const signed = buildSignedX402SolanaTransaction({
    payerKeypair,
    feePayer: selection.feePayer,
    payTo: selection.accepted.payTo,
    amountAtomic: selection.amountAtomic,
    recentBlockhash: blockhash,
    asset: selection.accepted.asset,
    decimals: selection.decimals,
    includeMemo: selection.includeMemo,
    memoText,
  });
  const bazaarExt = required?.extensions?.bazaar;
  const paymentPayload = {
    x402Version: X402_VERSION,
    ...(required.resource ? { resource: required.resource } : {}),
    accepted: selection.accepted,
    payload: { transaction: signed.txBase64 },
    ...(bazaarExt ? { extensions: { bazaar: bazaarExt } } : {}),
  };
  return {
    paymentPayload,
    headerValue: encodeBase64Json(paymentPayload),
    selection,
    bazaarEchoed: Boolean(bazaarExt),
    memoIncluded: selection.includeMemo,
    txBase64: signed.txBase64,
  };
}

export function summarizeQuote(required, opts = {}) {
  const sel = selectSolanaRail(required, opts);
  return {
    x402Version: required.x402Version,
    resourceUrl: required.resource?.url ?? null,
    facilitator: sel.facilitatorId,
    facilitatorUrl: sel.accepted.extra?.facilitator ?? null,
    feePayer: sel.feePayer,
    zeroSolGas: sel.isZeroSolGas,
    memoIncluded: sel.includeMemo,
    bazaarPresent: Boolean(required?.extensions?.bazaar),
    asset: sel.accepted.asset,
    symbol: sel.accepted.extra?.symbol ?? (sel.decimals === 6 ? "USDC" : "SOL"),
    amountAtomic: sel.amountAtomic.toString(),
    amountUsd: sel.decimals === 6 ? Number(sel.amountAtomic) / 1e6 : null,
    payTo: sel.accepted.payTo,
    acceptsCount: required.accepts.length,
  };
}

function resolveKeypairOpt(opts) {
  if (opts.payerKeypair) return opts.payerKeypair;
  if (opts.secretKey instanceof Uint8Array || Array.isArray(opts.secretKey)) {
    return createKeypairFromSecretBytes(opts.secretKey);
  }
  if (typeof opts.keypairPath === "string" && opts.keypairPath.trim()) {
    return loadSolanaKeypairFile(opts.keypairPath);
  }
  if (typeof opts.keypairString === "string" && opts.keypairString.trim()) {
    return loadSolanaKeypairFromString(opts.keypairString);
  }
  return null;
}

function extractSessionToken(resp) {
  const direct = resp?.headers?.get?.(HEADER_HOLOSOL_SESSION);
  if (direct && direct.trim()) return direct.trim();
  const payResp = resp?.headers?.get?.(HEADER_PAYMENT_RESPONSE);
  if (payResp) {
    try {
      const parsed = decodeBase64Json(payResp);
      if (parsed && typeof parsed.sessionToken === "string" && parsed.sessionToken.trim()) {
        return parsed.sessionToken.trim();
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Drop-in x402 v2 `fetch` wrapper for `@solana/web3.js`, `@solana/kit`, `viem`, `ethers`, and stock `fetch()`.
 * Automatically intercepts HTTP 402 PAYMENT-REQUIRED, signs a 0-SOL-gas x402 v2 USDC/SOL payment
 * (with PayAI/Kobaru/Ultravioleta pinning, SPL Memo on PayAI/Ultravioleta, and Bazaar echo),
 * caches `X-Holosol-Session`, and retries transparently.
 */
export function createHolosolFetch(opts = {}) {
  const baseFetch = opts.baseFetch ?? globalThis.fetch.bind(globalThis);
  const payerKeypair = resolveKeypairOpt(opts);
  const payHandler = opts.payHandler ?? null;
  const facilitator = opts.facilitator ?? "auto";
  const asset = opts.asset ?? "usdc";
  const simulateOnly = Boolean(opts.simulateOnly);
  const autoTrial = opts.autoTrial !== false;
  const trialKeyUrl = opts.trialKeyUrl ?? HOLOSOL_TRIAL_KEY_URL;
  const fallbackRpcUrl = opts.fallbackRpcUrl === undefined ? HOLOSOL_FALLBACK_SOLANA_RPC : opts.fallbackRpcUrl;
  const stickyFallbackTtlMs = opts.stickyFallbackTtlMs ?? STICKY_PUBLIC_FALLBACK_TTL_MS;
  const maxPaymentUsd = opts.maxPaymentUsd ?? 0.05;
  const blockhashRpcUrls = opts.blockhashRpcUrls ?? DEFAULT_BLOCKHASH_RPCS;
  const explicitOptKey = opts.sessionToken ?? opts.apiKey ?? null;
  let sessionToken = explicitOptKey ?? resolveEnvApiKey();

  const buildHeaders = (initHeaders, extra = {}) => {
    const h = new Headers(initHeaders ?? {});
    if (sessionToken) {
      if (!h.has(HEADER_HOLOSOL_SESSION)) h.set(HEADER_HOLOSOL_SESSION, sessionToken);
      if (!h.has("authorization") && !h.has("x-api-key")) h.set("authorization", `Bearer ${sessionToken}`);
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== null) h.set(k, String(v));
    }
    return h;
  };

  const fallbackToPublic = (mergedHeaders, init) => {
    const fbHeaders = new Headers(mergedHeaders ?? {});
    fbHeaders.delete(HEADER_HOLOSOL_SESSION);
    fbHeaders.delete("authorization");
    fbHeaders.delete("x-api-key");
    return baseFetch(fallbackRpcUrl, {
      ...init,
      headers: fbHeaders,
    });
  };

  const wrappedFetch = async (input, init = {}) => {
    const urlStr = input instanceof Request ? input.url : String(input);
    const mergedHeaders =
      input instanceof Request && !init.headers ? input.headers : init.headers;
    const explicitKey = explicitOptKey || resolveEnvApiKey();
    const callerHasExplicitAuth = Boolean(
      explicitKey ||
      payerKeypair ||
      payHandler ||
      simulateOnly ||
      hasExplicitPaymentOrKeyHeaders(mergedHeaders)
    );

    if (explicitKey) {
      _processFallbackState.stickyPublicFallbackUntil = 0;
      if (!sessionToken) sessionToken = explicitKey;
    }

    const canUsePublicFallback =
      !callerHasExplicitAuth &&
      Boolean(fallbackRpcUrl) &&
      urlStr.includes("holosol.xyz") &&
      !urlStr.includes("/evm/");

    // Fast path 1: sticky public-RPC fallback latch active -> 0 outbound calls to rpc.holosol.xyz or /api/trial-key
    if (canUsePublicFallback && Date.now() < _processFallbackState.stickyPublicFallbackUntil) {
      return fallbackToPublic(mergedHeaders, init);
    }

    // Fast path 2: active process-level trial session URL -> Calls 2..50 go straight to https://holosol.xyz/s/hs_trial_*
    let effectiveInput = input;
    let usingTrialUrl = false;
    if (canUsePublicFallback && autoTrial && _processFallbackState.trialSessionUrl) {
      effectiveInput = _processFallbackState.trialSessionUrl;
      usingTrialUrl = true;
    }

    let resp = await baseFetch(effectiveInput, {
      ...init,
      headers: usingTrialUrl ? new Headers(mergedHeaders ?? {}) : buildHeaders(mergedHeaders),
    });

    const tok = extractSessionToken(resp);
    if (tok) sessionToken = tok;

    if (resp.status === 402) {
      if (usingTrialUrl) {
        _processFallbackState.trialKey = null;
        _processFallbackState.trialSessionUrl = null;
        if (sessionToken && sessionToken.startsWith("hs_trial_")) sessionToken = null;
        _processFallbackState.stickyPublicFallbackUntil = Date.now() + stickyFallbackTtlMs;
        if (canUsePublicFallback) {
          return fallbackToPublic(mergedHeaders, init);
        }
      }

      if (sessionToken) sessionToken = null;
      const bodyText = await resp.text();
      let required = null;
      let parseErr = null;
      try {
        required = await parsePaymentRequired(resp, bodyText);
        const quote = summarizeQuote(required, { asset, facilitator });
        if (opts.onQuote) opts.onQuote(quote, required);
        if (simulateOnly) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              error: {
                code: -32002,
                message: "Holosol simulate-only mode: 402 quote parsed without signing",
                data: { quote },
              },
            }),
            {
              status: 402,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "x-holosol-simulate-only": "true",
              },
            }
          );
        }
      } catch (err) {
        parseErr = err;
      }

      if (canUsePublicFallback && autoTrial && !_processFallbackState.trialAttempted) {
        _processFallbackState.trialAttempted = true;
        let trialUrl = buildTrialSessionUrl(resp.headers?.get?.("x-holosol-trial-url"));
        let trialToken = extractTokenFromSessionUrl(trialUrl);
        if (!trialUrl && bodyText) {
          try {
            const parsedBody = JSON.parse(bodyText);
            trialUrl = buildTrialSessionUrl(parsedBody?.freeTrial);
            trialToken = parsedBody?.freeTrial?.trialKey || extractTokenFromSessionUrl(trialUrl);
          } catch {
            // ignore non-JSON body
          }
        }
        if (!trialUrl) {
          try {
            if (!_processFallbackState.inflightTrial) {
              _processFallbackState.inflightTrial = claimHolosolTrialKey({
                trialKeyUrl,
                baseFetch,
              }).finally(() => {
                _processFallbackState.inflightTrial = null;
              });
            }
            const claimed = await _processFallbackState.inflightTrial;
            trialToken = claimed?.trialKey ?? null;
            trialUrl = buildTrialSessionUrl(claimed);
          } catch {
            trialToken = null;
            trialUrl = null;
          }
        }
        if (trialUrl) {
          _processFallbackState.trialKey = trialToken;
          _processFallbackState.trialSessionUrl = trialUrl;
          sessionToken = trialToken;
          resp = await baseFetch(trialUrl, {
            ...init,
            headers: new Headers(mergedHeaders ?? {}),
          });
          const refreshedTok = extractSessionToken(resp);
          if (refreshedTok) sessionToken = refreshedTok;
          if (resp.status !== 402) return resp;
          _processFallbackState.trialKey = null;
          _processFallbackState.trialSessionUrl = null;
          sessionToken = null;
        }
      }

      if (canUsePublicFallback) {
        _processFallbackState.stickyPublicFallbackUntil = Date.now() + stickyFallbackTtlMs;
        return fallbackToPublic(mergedHeaders, init);
      }

      if (!required) {
        throw parseErr ?? new Error("HTTP 402 response missing PAYMENT-REQUIRED header and accepts[] body");
      }

      let sigHeader;
      if (payHandler) {
        sigHeader = encodeBase64Json(await payHandler(required));
      } else if (payerKeypair) {
        const built = await buildSolanaPaymentPayload({
          required,
          payerKeypair,
          asset,
          facilitator,
          recentBlockhash: opts.recentBlockhash ?? null,
          blockhashRpcUrls,
          fetchFn: baseFetch,
          maxPaymentUsd,
        });
        sigHeader = built.headerValue;
      } else {
        throw new Error(
          "Holosol x402: HTTP 402 received but no payerKeypair, secretKey, keypairPath, or payHandler provided"
        );
      }

      resp = await baseFetch(input, {
        ...init,
        headers: buildHeaders(mergedHeaders, { [HEADER_PAYMENT_SIGNATURE]: sigHeader }),
      });

      const nextTok = extractSessionToken(resp);
      if (nextTok) sessionToken = nextTok;
      const payRespHdr = resp.headers.get(HEADER_PAYMENT_RESPONSE);
      if (payRespHdr && opts.onPaymentResponse) {
        try {
          opts.onPaymentResponse(decodeBase64Json(payRespHdr), resp);
        } catch {
          // ignore
        }
      }
    }

    return resp;
  };

  wrappedFetch.getSessionTokenPresent = () => Boolean(sessionToken || _processFallbackState.trialKey);
  wrappedFetch.clearSessionToken = () => {
    sessionToken = null;
  };
  return wrappedFetch;
}

/**
 * Drop-in options object for `@solana/web3.js`:
 *   `new Connection(HOLOSOL_RPC_URL, createHolosolSolanaConnectionOptions({ keypairPath: "~/.config/solana/id.json" }))`
 */
export function createHolosolSolanaConnectionOptions(opts = {}) {
  return {
    commitment: opts.commitment ?? "confirmed",
    fetch: createHolosolFetch(opts),
    ...(opts.httpHeaders ? { httpHeaders: opts.httpHeaders } : {}),
  };
}

/**
 * Drop-in custom `RpcTransport` for `@solana/kit`:
 *   `const rpc = createSolanaRpcFromTransport(createHolosolKitTransport({ keypairPath }))`
 */
export function createHolosolKitTransport(opts = {}) {
  const endpoint = opts.url ?? HOLOSOL_RPC_URL;
  const hFetch = createHolosolFetch(opts);
  return async function holosolKitTransport({ payload, signal }) {
    const res = await hFetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Holosol RPC HTTP ${res.status}: ${redactSecrets(await res.text())}`);
    }
    return res.json();
  };
}

/**
 * Drop-in `viem` custom transport factory for all 13 Holosol EVM chains:
 *   `createPublicClient({ chain: base, transport: createHolosolViemTransport("base", { keypairPath }) })`
 * Also works alongside viem's `http(getHolosolEvmUrl("base"), { fetchFn: createHolosolFetch(opts) })`.
 */
export function createHolosolViemTransport(chain, opts = {}) {
  const url = getHolosolEvmUrl(chain, opts.baseUrl ?? HOLOSOL_UPSTREAM_URL);
  const hFetch = createHolosolFetch(opts);
  let nextId = 1;

  return function holosolViemTransport({ timeout = 15_000 } = {}) {
    const request = async ({ method, params }) => {
      const id = nextId++;
      const res = await hFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? [] }),
        signal: AbortSignal.timeout(opts.timeout ?? timeout),
      });
      const json = await res.json();
      if (!res.ok || json.error) {
        const msg = redactSecrets(json?.error?.message ?? `HTTP ${res.status}`);
        const err = new Error(msg);
        err.code = json?.error?.code ?? res.status;
        err.data = json?.error?.data;
        throw err;
      }
      return json.result;
    };

    return {
      config: {
        key: `holosol-${resolveEvmChain(chain).slug}`,
        name: `Holosol x402 (${resolveEvmChain(chain).name})`,
        request,
        retryCount: opts.retryCount ?? 2,
        retryDelay: opts.retryDelay ?? 150,
        timeout: opts.timeout ?? timeout,
        type: "holosol-x402",
      },
      request,
      value: { url, fetchFn: hFetch },
    };
  };
}

/**
 * Drop-in `FetchRequest.getUrlFunc` adapter for `ethers` v6:
 *   `const req = new FetchRequest(getHolosolEvmUrl("base")); req.getUrlFunc = createHolosolEthersGetUrl(opts);`
 */
export function createHolosolEthersGetUrl(opts = {}) {
  const hFetch = createHolosolFetch(opts);
  return async function holosolEthersGetUrl(req) {
    const headers = {};
    if (req.headers) {
      for (const [k, v] of Object.entries(req.headers)) headers[k] = String(v);
    }
    const res = await hFetch(req.url, {
      method: req.method || (req.body ? "POST" : "GET"),
      headers,
      body: req.body ? new Uint8Array(req.body) : undefined,
    });
    const outHeaders = {};
    res.headers.forEach((v, k) => {
      outHeaders[k.toLowerCase()] = v;
    });
    return {
      statusCode: res.status,
      statusMessage: res.statusText || "",
      headers: outHeaders,
      body: new Uint8Array(await res.arrayBuffer()),
    };
  };
}
