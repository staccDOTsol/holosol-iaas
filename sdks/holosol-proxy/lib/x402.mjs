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

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
export const HEADER_HOLOSOL_SESSION = "X-Holosol-Session";

export const HOLOSOL_DEFAULT_UPSTREAM = "https://holosol.xyz";
export const HOLOSOL_SOLANA_RPC_URL = "https://rpc.holosol.xyz";
export const HOLOSOL_FALLBACK_SOLANA_RPC = "https://api.mainnet-beta.solana.com";
export const HOLOSOL_TRIAL_KEY_URL = "https://holosol.xyz/api/trial-key";
export const HOLOSOL_PRICING_URL = "https://holosol.xyz/pricing";
export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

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
      "user-agent": opts.userAgent ?? "holosol-proxy/0.1.1",
    },
    body: "{}",
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const trialKey = data?.trialKey || extractTokenFromSessionUrl(data?.sessionUrl);
  if (!trialKey) return null;
  return { ...data, trialKey };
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
      amountAtomic: BigInt(baseRail.amount),
      decimals: Number(baseRail.extra?.decimals ?? 9),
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
  const quotedMicro = BigInt(baseRail.amount);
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
  maxPaymentUsd = 0.05,
  memoText = HOLOSOL_DISCOVERY_MEMO,
}) {
  const selection = selectSolanaRail(required, { asset, facilitator });

  if (selection.decimals === 6 && Number(selection.amountAtomic) / 1e6 > maxPaymentUsd) {
    throw new Error(
      `Quoted payment $${(Number(selection.amountAtomic) / 1e6).toFixed(6)} exceeds maxPaymentUsd $${maxPaymentUsd}`
    );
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
    this.sessionToken = opts.sessionToken ?? opts.apiKey ?? null;
    this.payerKeypair = opts.payerKeypair ?? null;
    this.payHandler = opts.payHandler ?? null;
    this.facilitator = opts.facilitator ?? "auto";
    this.asset = opts.asset ?? "usdc";
    this.simulateOnly = Boolean(opts.simulateOnly);
    this.autoTrial = opts.autoTrial !== false;
    this.trialKeyUrl = opts.trialKeyUrl ?? HOLOSOL_TRIAL_KEY_URL;
    this.fallbackRpcUrl = opts.fallbackRpcUrl === undefined ? HOLOSOL_FALLBACK_SOLANA_RPC : opts.fallbackRpcUrl;
    this.maxPaymentUsd = opts.maxPaymentUsd ?? 0.05;
    this.blockhashRpcUrls = opts.blockhashRpcUrls ?? DEFAULT_BLOCKHASH_RPCS;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.onPaymentResponse = opts.onPaymentResponse ?? null;
    this.onQuote = opts.onQuote ?? null;
    this._inflightSessionMint = null;
    this._trialAttempted = false;
  }

  getSessionStatus() {
    return {
      hasSessionToken: Boolean(this.sessionToken),
      hasSigner: Boolean(this.payerKeypair || this.payHandler),
      payer: this.payerKeypair?.publicKey ?? null,
      facilitator: this.facilitator,
      asset: this.asset,
      simulateOnly: this.simulateOnly,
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

  async fetch(url, init = {}) {
    let resp = await this.fetchFn(url, {
      ...init,
      headers: this._buildHeaders(init.headers),
    });

    const initialSession = extractSessionToken(resp);
    if (initialSession) this.sessionToken = initialSession;

    if (resp.status === 402) {
      // Clear stale session if we had one
      const hadSession = Boolean(this.sessionToken);
      if (hadSession) this.sessionToken = null;

      const bodyText = await resp.text();
      const required = await parsePaymentRequired(resp, bodyText);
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

      if (!this.payerKeypair && !this.payHandler && this.autoTrial && !this._trialAttempted) {
        this._trialAttempted = true;
        let trialToken = extractTokenFromSessionUrl(resp.headers?.get?.("x-holosol-trial-url"));
        if (!trialToken && bodyText) {
          try {
            const parsedBody = JSON.parse(bodyText);
            trialToken = parsedBody?.freeTrial?.trialKey || extractTokenFromSessionUrl(parsedBody?.freeTrial?.sessionUrl);
          } catch {
            // ignore non-JSON body
          }
        }
        if (!trialToken) {
          try {
            const claimed = await claimHolosolTrialKey({ trialKeyUrl: this.trialKeyUrl, fetchFn: this.fetchFn });
            trialToken = claimed?.trialKey ?? null;
          } catch {
            trialToken = null;
          }
        }
        if (trialToken) {
          this.sessionToken = trialToken;
          resp = await this.fetchFn(url, {
            ...init,
            headers: this._buildHeaders(init.headers),
          });
          const refreshedSession = extractSessionToken(resp);
          if (refreshedSession) this.sessionToken = refreshedSession;
          if (resp.status !== 402) return resp;
        }
      }

      if (!this.payerKeypair && !this.payHandler && this.fallbackRpcUrl && !String(url).includes("/evm/")) {
        const fbHeaders = new Headers(init.headers ?? {});
        fbHeaders.delete(HEADER_HOLOSOL_SESSION);
        fbHeaders.delete("authorization");
        fbHeaders.delete("x-api-key");
        return this.fetchFn(this.fallbackRpcUrl, {
          ...init,
          headers: fbHeaders,
        });
      }

      const signed = await this._signRequired(required);
      resp = await this.fetchFn(url, {
        ...init,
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
