/**
 * Holosol x402 v2 negotiation, facilitator pinning (PayAI / Kobaru / Ultravioleta),
 * Bazaar echo, SPL Memo policy, session caching, and secret redaction.
 */

import {
  HOLOSOL_DISCOVERY_MEMO,
  USDC_SOLANA_MINT,
  WSOL_MINT,
  buildSignedX402SolanaTransaction,
} from "./solana-tx.mjs";
import {
  DEFAULT_MAX_PAYMENT_SOL,
  DEFAULT_MAX_PAYMENT_USD,
  assertWithinLimit,
  createSpendBudget,
  isTrustedUrl,
  parseAtomicAmount,
  parseLimit,
  parseTrustedOrigins,
} from "./policy.mjs";

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
export const HEADER_HOLOSOL_SESSION = "X-Holosol-Session";

export const HOLOSOL_DEFAULT_UPSTREAM = "https://holosol.xyz";
export const HOLOSOL_SOLANA_RPC_URL = "https://rpc.holosol.xyz";
export const HOLOSOL_FALLBACK_SOLANA_RPC = "https://api.mainnet-beta.solana.com";
export const HOLOSOL_TRIAL_KEY_URL = "https://holosol.xyz/api/trial-key";
/** Opt-in header for Holosol's built-in free reads (5 eligible single reads per 10m on /rpc and /evm/{chain}). */
export const HEADER_HOLOSOL_TRIAL = "X-Holosol-Trial";
export const HOLOSOL_PRICING_URL = "https://holosol.xyz/pricing";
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

function buildTrialSessionUrl(dataOrUrl, baseUrl = HOLOSOL_DEFAULT_UPSTREAM) {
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

export const HOLOSOL_EVM_CHAIN_ALIASES = Object.freeze({
  "1": "ethereum",
  eth: "ethereum",
  mainnet: "ethereum",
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

export function resolveEvmChain(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  if (!key) return null;
  if (key in HOLOSOL_EVM_CHAINS) return HOLOSOL_EVM_CHAINS[key];
  const alias = HOLOSOL_EVM_CHAIN_ALIASES[key];
  return alias ? HOLOSOL_EVM_CHAINS[alias] : null;
}

export function encodeBase64Json(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

export function decodeBase64Json(b64) {
  if (!b64 || typeof b64 !== "string") return null;
  const norm = b64.trim().replace(/-/g, "+").replace(/_/g, "/");
  const json = Buffer.from(norm, "base64").toString("utf8");
  return JSON.parse(json);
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
  const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": opts.userAgent ?? "holosol-proxy/0.1.2",
    },
    body: "{}",
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const trialKey = data?.trialKey || extractTokenFromSessionUrl(data?.rpcUrl || data?.sessionUrl);
  if (!trialKey) return null;
  const sessionUrl = buildTrialSessionUrl(data) || `${HOLOSOL_DEFAULT_UPSTREAM}/s/${encodeURIComponent(trialKey)}`;
  return { ...data, trialKey, sessionUrl, rpcUrl: data?.rpcUrl || sessionUrl };
}

/**
 * Extracts and parses x402 v2 PaymentRequired from a Response, header string, or JSON body.
 */
export async function parsePaymentRequired(responseOrHeader, fallbackBodyText = null) {
  if (typeof responseOrHeader === "string") {
    return decodeBase64Json(responseOrHeader);
  }
  const hdr = responseOrHeader?.headers?.get?.(HEADER_PAYMENT_REQUIRED)
    ?? responseOrHeader?.headers?.[HEADER_PAYMENT_REQUIRED.toLowerCase()]
    ?? null;
  if (hdr) {
    return decodeBase64Json(hdr);
  }
  const text = fallbackBodyText ?? (typeof responseOrHeader?.text === "function" ? await responseOrHeader.text() : null);
  if (text) {
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.accepts)) {
      return parsed;
    }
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

/**
 * Selects the Solana x402 rail from `accepts[]` and optionally pins a facilitator
 * (`payai` | `kobaru` | `ultravioleta` | `auto`), computing SPL Memo eligibility.
 */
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

  const normalizedFac = String(facilitator ?? "auto").trim().toLowerCase();
  if (wantSol) {
    return {
      accepted: { ...baseRail },
      facilitatorId: "holosol-native",
      feePayer: baseRail.extra?.feePayer ?? null,
      includeMemo: false,
      amountAtomic: parseAtomicAmount(baseRail.amount),
      decimals: 9, // fixed by the mint, not by the quote
      isZeroSolGas: Boolean(baseRail.extra?.feePayer),
    };
  }

  let pinned = null;
  if (normalizedFac !== "auto") {
    pinned = HOLOSOL_FACILITATORS[normalizedFac] ?? null;
    if (!pinned) {
      throw new Error(`Unsupported facilitator '${facilitator}'. Choose auto, payai, kobaru, or ultravioleta.`);
    }
  }

  const detectedId = pinned ? pinned.id : detectFacilitatorId(baseRail);
  const facSpec = pinned ?? HOLOSOL_FACILITATORS[detectedId] ?? null;
  const feePayer = pinned?.feePayer ?? baseRail.extra?.feePayer ?? facSpec?.feePayer ?? null;
  const facilitatorUrl = pinned?.url ?? baseRail.extra?.facilitator ?? facSpec?.url ?? undefined;
  const minMicro = BigInt(facSpec?.minMicroUsdc ?? 100);
  const quotedMicro = parseAtomicAmount(baseRail.amount);
  const amountAtomic = quotedMicro >= minMicro ? quotedMicro : minMicro;
  const includeMemo = Boolean(facSpec?.supportsMemo);

  const accepted = {
    ...baseRail,
    amount: amountAtomic.toString(),
    extra: {
      ...(baseRail.extra ?? {}),
      ...(feePayer ? { feePayer } : {}),
      ...(facilitatorUrl ? { facilitator: facilitatorUrl } : {}),
      symbol: "USDC",
      decimals: 6,
    },
  };

  return {
    accepted,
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
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getLatestBlockhash",
          params: [{ commitment: "confirmed" }],
        }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} fetching blockhash`);
        continue;
      }
      const data = await res.json();
      const bh = data?.result?.value?.blockhash;
      if (typeof bh === "string" && bh.length >= 32) return bh;
      lastErr = new Error("Malformed getLatestBlockhash response");
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("Failed to fetch recent Solana blockhash");
}

/**
 * Builds an x402 v2 PaymentPayload with Solana v0 tx, facilitator pinning, SPL Memo (PayAI/Ultravioleta),
 * and automatic Bazaar extension echo.
 */
export async function buildSolanaPaymentPayload({
  required,
  payerKeypair,
  asset = "usdc",
  facilitator = "auto",
  recentBlockhash = null,
  blockhashRpcUrls = DEFAULT_BLOCKHASH_RPCS,
  fetchFn = globalThis.fetch,
  maxPaymentUsd,
  maxPaymentSol,
  budget = null,
  memoText = HOLOSOL_DISCOVERY_MEMO,
}) {
  const selection = selectSolanaRail(required, { asset, facilitator });

  const usdLimit = parseLimit("maxPaymentUsd", maxPaymentUsd, DEFAULT_MAX_PAYMENT_USD);
  const solLimit = parseLimit("maxPaymentSol", maxPaymentSol, DEFAULT_MAX_PAYMENT_SOL);
  if (selection.accepted.asset === WSOL_MINT) {
    assertWithinLimit(selection.amountAtomic, 9, solLimit, "maxPaymentSol", "SOL");
  } else {
    assertWithinLimit(selection.amountAtomic, 6, usdLimit, "maxPaymentUsd", "USDC");
  }

  const blockhash = recentBlockhash ?? (await fetchRecentBlockhash(blockhashRpcUrls, fetchFn));
  // No await between here and the signature, so calls made at once cannot share the same room.
  const release = budget?.reserve(selection.accepted.asset === WSOL_MINT ? "sol" : "usdc", selection.amountAtomic);
  let signed;
  try {
    signed = buildSignedX402SolanaTransaction({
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
  } catch (err) {
    release?.();
    throw err;
  }

  const bazaarExt = required?.extensions?.bazaar;
  const paymentPayload = {
    x402Version: X402_VERSION,
    ...(required.resource ? { resource: required.resource } : {}),
    accepted: selection.accepted,
    payload: {
      transaction: signed.txBase64,
    },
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

export function extractSessionToken(response) {
  const direct = response?.headers?.get?.(HEADER_HOLOSOL_SESSION)
    ?? response?.headers?.[HEADER_HOLOSOL_SESSION.toLowerCase()]
    ?? null;
  if (direct && String(direct).trim()) return String(direct).trim();

  const payRespHdr = response?.headers?.get?.(HEADER_PAYMENT_RESPONSE)
    ?? response?.headers?.[HEADER_PAYMENT_RESPONSE.toLowerCase()]
    ?? null;
  if (payRespHdr) {
    try {
      const decoded = decodeBase64Json(payRespHdr);
      if (decoded && typeof decoded.sessionToken === "string" && decoded.sessionToken.trim()) {
        return decoded.sessionToken.trim();
      }
    } catch {
      // ignore malformed response header
    }
  }
  return null;
}

export function summarizeQuote(required, opts = {}) {
  const sel = selectSolanaRail(required, opts);
  const priceUsd = sel.decimals === 6 ? Number(sel.amountAtomic) / 1e6 : null;
  return {
    x402Version: required.x402Version,
    resourceUrl: required.resource?.url ?? null,
    description: required.resource?.description ?? null,
    facilitator: sel.facilitatorId,
    facilitatorUrl: sel.accepted.extra?.facilitator ?? null,
    feePayer: sel.feePayer,
    zeroSolGas: sel.isZeroSolGas,
    memoIncluded: sel.includeMemo,
    bazaarPresent: Boolean(required?.extensions?.bazaar),
    asset: sel.accepted.asset,
    symbol: sel.accepted.extra?.symbol ?? (sel.decimals === 6 ? "USDC" : "SOL"),
    amountAtomic: sel.amountAtomic.toString(),
    amountUsd: priceUsd,
    payTo: sel.accepted.payTo,
    acceptsCount: required.accepts.length,
  };
}

/**
 * Stateful x402 v2 session manager + request executor used by both `holosol-proxy` and `holosol-x402`.
 */
export class HolosolX402Client {
  constructor(opts = {}) {
    this._explicitSessionToken = opts.sessionToken ?? opts.apiKey ?? null;
    this.sessionToken = this._explicitSessionToken ?? resolveEnvApiKey();
    this.payerKeypair = opts.payerKeypair ?? null;
    this.payHandler = opts.payHandler ?? null;
    this.facilitator = opts.facilitator ?? "auto";
    this.asset = opts.asset ?? "usdc";
    this.simulateOnly = Boolean(opts.simulateOnly);
    this.autoTrial = opts.autoTrial !== false;
    this.trialKeyUrl = opts.trialKeyUrl ?? HOLOSOL_TRIAL_KEY_URL;
    // Send X-Holosol-Trial: 1 on unauthenticated calls so the built-in free reads work out of the box.
    this.serverTrial = opts.serverTrial !== false;
    // Public-RPC fallback is off unless asked for: it serves non-Holosol data, so it must never be silent.
    this.fallbackRpcUrl = opts.fallbackRpcUrl ?? null;
    this.warn = typeof opts.warn === "function" ? opts.warn : (msg) => console.error(msg);
    this.stickyFallbackTtlMs = opts.stickyFallbackTtlMs ?? STICKY_PUBLIC_FALLBACK_TTL_MS;
    this.maxPaymentUsd = parseLimit("maxPaymentUsd", opts.maxPaymentUsd, DEFAULT_MAX_PAYMENT_USD);
    this.maxPaymentSol = parseLimit("maxPaymentSol", opts.maxPaymentSol, DEFAULT_MAX_PAYMENT_SOL);
    this._budget = createSpendBudget({
      maxPaymentUsd: this.maxPaymentUsd,
      maxPaymentSol: this.maxPaymentSol,
      maxTotalUsd: opts.maxTotalUsd,
      maxTotalSol: opts.maxTotalSol,
    });
    this.trustedOrigins = parseTrustedOrigins(opts.trustedOrigins ?? []);
    this.blockhashRpcUrls = opts.blockhashRpcUrls ?? DEFAULT_BLOCKHASH_RPCS;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.onPaymentResponse = opts.onPaymentResponse ?? null;
    this.onQuote = opts.onQuote ?? null;
    this._inflightSessionMint = null;
  }

  getSessionStatus() {
    return {
      hasSessionToken: Boolean(this.sessionToken || _processFallbackState.trialKey),
      hasSigner: Boolean(this.payerKeypair || this.payHandler),
      payer: this.payerKeypair?.publicKey ?? null,
      facilitator: this.facilitator,
      asset: this.asset,
      simulateOnly: this.simulateOnly,
      stickyPublicFallback: Date.now() < _processFallbackState.stickyPublicFallbackUntil,
    };
  }

  async _signRequired(required) {
    if (this.payHandler) {
      const payload = await this.payHandler(required);
      return {
        paymentPayload: payload,
        headerValue: encodeBase64Json(payload),
        bazaarEchoed: Boolean(payload?.extensions?.bazaar),
        memoIncluded: false,
      };
    }
    if (!this.payerKeypair) {
      throw new Error(
        "HTTP 402 Payment Required received, but no Solana payer keypair or payHandler is configured (use --key <path>, HOLOSOL_KEYPAIR, or --simulate-only)"
      );
    }
    return buildSolanaPaymentPayload({
      required,
      payerKeypair: this.payerKeypair,
      asset: this.asset,
      facilitator: this.facilitator,
      blockhashRpcUrls: this.blockhashRpcUrls,
      fetchFn: this.fetchFn,
      maxPaymentUsd: this.maxPaymentUsd,
      maxPaymentSol: this.maxPaymentSol,
      budget: this._budget,
    });
  }

  _buildHeaders(baseHeaders, extra = {}) {
    const h = new Headers(baseHeaders ?? {});
    if (this.sessionToken) {
      if (!h.has(HEADER_HOLOSOL_SESSION)) {
        h.set(HEADER_HOLOSOL_SESSION, this.sessionToken);
      }
      if (!h.has("authorization") && !h.has("x-api-key")) {
        h.set("authorization", `Bearer ${this.sessionToken}`);
      }
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== null) h.set(k, String(v));
    }
    return h;
  }

  async _fallbackToPublic(init) {
    const fbHeaders = new Headers(init.headers ?? {});
    fbHeaders.delete(HEADER_HOLOSOL_SESSION);
    fbHeaders.delete(HEADER_HOLOSOL_TRIAL);
    fbHeaders.delete("authorization");
    fbHeaders.delete("x-api-key");
    const now = Date.now();
    if (!this._lastFallbackWarnAt || now - this._lastFallbackWarnAt > 60_000) {
      this._lastFallbackWarnAt = now;
      this.warn(
        `[holosol-proxy] WARNING: serving from public fallback ${this.fallbackRpcUrl}, NOT Holosol (trial used up or unpaid). Responses carry x-holosol-fallback.`
      );
    }
    const resp = await this.fetchFn(this.fallbackRpcUrl, {
      ...init,
      headers: fbHeaders,
    });
    const headers = new Headers(resp.headers);
    headers.set("x-holosol-fallback", this.fallbackRpcUrl);
    return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
  }

  async fetch(url, init = {}) {
    const urlStr = url instanceof Request ? url.url : String(url);
    // Other sites get a plain fetch: no session token, no trial, no payment.
    if (!isTrustedUrl(urlStr, this.trustedOrigins)) return this.fetchFn(url, init);
    const explicitKey = this._explicitSessionToken || resolveEnvApiKey();
    const callerHasExplicitAuth = Boolean(
      explicitKey ||
      this.payerKeypair ||
      this.payHandler ||
      this.simulateOnly ||
      hasExplicitPaymentOrKeyHeaders(init.headers)
    );

    if (explicitKey) {
      _processFallbackState.stickyPublicFallbackUntil = 0;
      if (!this.sessionToken) this.sessionToken = explicitKey;
    }

    const canAutoTrial = !callerHasExplicitAuth && !urlStr.includes("/evm/");
    const canUsePublicFallback = canAutoTrial && Boolean(this.fallbackRpcUrl);

    // Fast path 1: sticky public-RPC fallback latch active -> 0 requests to rpc.holosol.xyz or /api/trial-key
    if (canUsePublicFallback && Date.now() < _processFallbackState.stickyPublicFallbackUntil) {
      return this._fallbackToPublic(init);
    }

    // Fast path 2: active trial session URL -> Calls 2..50 go straight to https://holosol.xyz/s/hs_trial_* (0 extra round trips)
    let targetUrl = url;
    let usingTrialUrl = false;
    if (canAutoTrial && this.autoTrial && _processFallbackState.trialSessionUrl) {
      targetUrl = _processFallbackState.trialSessionUrl;
      usingTrialUrl = true;
    }

    const firstHeaders = usingTrialUrl ? new Headers(init.headers ?? {}) : this._buildHeaders(init.headers);
    if (!usingTrialUrl && this.serverTrial && !callerHasExplicitAuth && !this.sessionToken && !firstHeaders.has(HEADER_HOLOSOL_TRIAL)) {
      firstHeaders.set(HEADER_HOLOSOL_TRIAL, "1");
    }
    let resp = await this.fetchFn(targetUrl, {
      ...init,
      redirect: "error", // credentials must not follow a redirect to another site
      headers: firstHeaders,
    });

    const firstResp = resp;
    const initialSession = extractSessionToken(resp);
    if (initialSession) this.sessionToken = initialSession;

    if (resp.status === 402) {
      // If active trial session returned 402 (exhausted), clear trial cache and trip sticky public fallback immediately
      if (usingTrialUrl) {
        _processFallbackState.trialKey = null;
        _processFallbackState.trialSessionUrl = null;
        if (this.sessionToken && this.sessionToken.startsWith("hs_trial_")) {
          this.sessionToken = null;
        }
        if (canUsePublicFallback) {
          _processFallbackState.stickyPublicFallbackUntil = Date.now() + this.stickyFallbackTtlMs;
          return this._fallbackToPublic(init);
        }
      }

      // Clear stale session if we had one
      const hadSession = Boolean(this.sessionToken);
      if (hadSession) this.sessionToken = null;

      const bodyText = await resp.text();
      let required = null;
      let parseErr = null;
      try {
        required = await parsePaymentRequired(resp, bodyText);
        const quote = summarizeQuote(required, {
          asset: this.asset,
          facilitator: this.facilitator,
        });
        if (this.onQuote) this.onQuote(quote, required);
        if (this.simulateOnly) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              error: {
                code: -32002,
                message: "Holosol proxy simulate-only mode: 402 quote parsed without signing",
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

      if (canAutoTrial && this.autoTrial && !_processFallbackState.trialAttempted) {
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
                trialKeyUrl: this.trialKeyUrl,
                fetchFn: this.fetchFn,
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
        if (trialUrl && !isTrustedUrl(trialUrl, this.trustedOrigins)) {
          trialUrl = null;
          trialToken = null;
        }
        if (trialUrl) {
          _processFallbackState.trialKey = trialToken;
          _processFallbackState.trialSessionUrl = trialUrl;
          this.sessionToken = trialToken;
          resp = await this.fetchFn(trialUrl, {
            ...init,
            headers: new Headers(init.headers ?? {}),
          });
          const refreshedSession = extractSessionToken(resp);
          if (refreshedSession) this.sessionToken = refreshedSession;
          if (resp.status !== 402) return resp;
          // Trial immediately exhausted -> clear trial and fall through to sticky fallback
          _processFallbackState.trialKey = null;
          _processFallbackState.trialSessionUrl = null;
          this.sessionToken = null;
        }
      }

      if (canUsePublicFallback) {
        _processFallbackState.stickyPublicFallbackUntil = Date.now() + this.stickyFallbackTtlMs;
        return this._fallbackToPublic(init);
      }

      // No wallet and no fallback: hand the 402 back as-is instead of failing inside the proxy.
      if (!this.payerKeypair && !this.payHandler) {
        return new Response(bodyText, { status: 402, statusText: "Payment Required", headers: firstResp.headers });
      }

      if (!required) {
        throw parseErr ?? new Error("HTTP 402 response missing PAYMENT-REQUIRED header and accepts[] body");
      }

      const signed = await this._signRequired(required);
      resp = await this.fetchFn(url, {
        ...init,
        redirect: "error",
        headers: this._buildHeaders(init.headers, {
          [HEADER_PAYMENT_SIGNATURE]: signed.headerValue,
        }),
      });

      const newSession = extractSessionToken(resp);
      if (newSession) this.sessionToken = newSession;

      const payRespHdr = resp.headers.get(HEADER_PAYMENT_RESPONSE);
      if (payRespHdr && this.onPaymentResponse) {
        try {
          this.onPaymentResponse(decodeBase64Json(payRespHdr), resp);
        } catch {
          // ignore
        }
      }
    }

    return resp;
  }
}
