import {
  buildPaymentRequired,
  buildSessionUrls,
  EdgeRuntime,
  encodeHeaderJson,
  GatewayEnv,
  HEADER_PAYMENT_REQUIRED,
  loadSessionByToken,
  quoteRpcPayload,
  redactSecrets,
  saveSessionToKv,
  SESSION_KV_TTL_SECS,
  SessionLedgerEntry,
  TREASURY_EVM_DEFAULT,
  USDC_MAINNET_MINT,
} from "./x402";
import { PREPAID_KEY_TTL_DAYS, type DynamicPricingSnapshot } from "./pricing";

export const DEFAULT_STRIPE_PROFILE_ID = "profile_61VvncYWLaGrajRu3A6VvncX1ESQqwZXWbNCPSBBgSWm";
export const DEFAULT_TEMPO_DEPOSIT_ADDRESS = "0x496bbc96b4859ad9824849f0de8a23a28ff73a3c";
export const DEFAULT_STRIPE_SOLANA_DEPOSIT_ADDRESS = "FwsFqzjWC7orL3pJ2GvsZz6EYEVm43zY613pGzByy2GB";
export const DEFAULT_STRIPE_BASE_DEPOSIT_ADDRESS = "0xe0cbfebb17e1749476055a74a2d54c6d998b062b";
export const TEMPO_USDCE_ADDRESS = "0x20c000000000000000000000b9537d11c60e8b50";
export const TEMPO_CHAIN_ID = 4217;
export const ACP_API_VERSION = "2026-04-17";
export const UCP_SPEC_VERSION = "2026-08-25";

export interface StripePackSpec {
  id: "try" | "starter" | "pro" | "scale";
  label: string;
  name: string;
  usd: number;
  cents: number;
  credits: number;
  standardReads: number;
  stripePriceId: string;
  popular?: boolean;
}

export const STRIPE_PREPAID_PACKS: readonly StripePackSpec[] = [
  {
    id: "try",
    label: "$1 Try",
    name: "Holosol SuperRPC Try Pack (20k credits)",
    usd: 1,
    cents: 100,
    credits: 20_000,
    standardReads: 10_000,
    stripePriceId: "price_1UmPkhPTPh4NF6wtYIcPGHet",
  },
  {
    id: "starter",
    label: "$9 Starter",
    name: "Holosol SuperRPC Starter Pack (180k credits)",
    usd: 9,
    cents: 900,
    credits: 180_000,
    standardReads: 90_000,
    stripePriceId: "price_1UmPkiPTPh4NF6wtd75OlzBx",
  },
  {
    id: "pro",
    label: "$29 Pro",
    name: "Holosol SuperRPC Pro Pack (580k credits)",
    usd: 29,
    cents: 2900,
    credits: 580_000,
    standardReads: 290_000,
    stripePriceId: "price_1UmPkiPTPh4NF6wtUmgyZwyX",
    popular: true,
  },
  {
    id: "scale",
    label: "$99 Scale",
    name: "Holosol SuperRPC Scale Pack (1.98M credits)",
    usd: 99,
    cents: 9900,
    credits: 1_980_000,
    standardReads: 990_000,
    stripePriceId: "price_1UmPkjPTPh4NF6wtGHJ47s4S",
  },
] as const;

export function resolveStripePack(input?: {
  packId?: unknown;
  usd?: unknown;
  priceId?: unknown;
}): StripePackSpec {
  const pid = String(input?.packId ?? "").trim().toLowerCase();
  const priceId = String(input?.priceId ?? "").trim();
  const usd = Number(input?.usd);
  if (priceId) {
    const byPrice = STRIPE_PREPAID_PACKS.find((p) => p.stripePriceId === priceId);
    if (byPrice) return byPrice;
  }
  if (pid) {
    const byId = STRIPE_PREPAID_PACKS.find((p) => p.id === pid || `holosol_${p.id}` === pid || `pack_${p.id}` === pid);
    if (byId) return byId;
  }
  if (Number.isFinite(usd) && usd > 0) {
    const byUsd = STRIPE_PREPAID_PACKS.find((p) => p.usd === usd);
    if (byUsd) return byUsd;
  }
  return STRIPE_PREPAID_PACKS[2]; // default $29 Pro
}

// ============================================================================
// Pure synchronous SHA-256 + RFC 2104 HMAC-SHA256 (0 deps, Workers-safe)
// Used for synchronous MPP WWW-Authenticate: Payment challenge signing
// and static Agent Skills sha256 digest computation.
// ============================================================================
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256BytesSync(data: Uint8Array): Uint8Array {
  const len = data.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0, false);
  ov.setUint32(4, h1, false);
  ov.setUint32(8, h2, false);
  ov.setUint32(12, h3, false);
  ov.setUint32(16, h4, false);
  ov.setUint32(20, h5, false);
  ov.setUint32(24, h6, false);
  ov.setUint32(28, h7, false);
  return out;
}

export function sha256HexSync(text: string): string {
  const bytes = sha256BytesSync(new TextEncoder().encode(text));
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function encodeB64UrlJson(obj: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

export function decodeB64UrlJson<T = Record<string, unknown>>(b64url: string): T | null {
  try {
    const norm = b64url.trim().replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const bin = atob(norm + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

export function hmacSha256B64UrlSync(secret: string, message: string): string {
  const enc = new TextEncoder();
  let keyBytes = enc.encode(secret);
  if (keyBytes.length > 64) keyBytes = sha256BytesSync(keyBytes);
  const blockKey = new Uint8Array(64);
  blockKey.set(keyBytes);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    ipad[i] = blockKey[i] ^ 0x36;
    opad[i] = blockKey[i] ^ 0x5c;
  }
  const msgBytes = enc.encode(message);
  const inner = new Uint8Array(64 + msgBytes.length);
  inner.set(ipad, 0);
  inner.set(msgBytes, 64);
  const innerHash = sha256BytesSync(inner);
  const outer = new Uint8Array(64 + 32);
  outer.set(opad, 0);
  outer.set(innerHash, 64);
  return toBase64Url(sha256BytesSync(outer));
}

// ============================================================================
// MPP (Machine Payments Protocol, draft-ryan-httpauth-payment-01)
// Stripe cda_* deposit addresses are ONLY advertised inside MPP >= $0.01 challenges!
// ============================================================================
export interface MppChallengeOptions {
  env: GatewayEnv;
  realm?: string;
  pack?: StripePackSpec | null;
  includeStripeSpt?: boolean;
  description?: string;
  nowMs?: number;
}

export function buildMppWwwAuthenticateHeader(opts: MppChallengeOptions): string {
  const realm = opts.realm || "holosol.xyz";
  const nowMs = opts.nowMs ?? Date.now();
  const expires = new Date(nowMs + 10 * 60_000).toISOString();
  const profileId = opts.env.STRIPE_PROFILE_ID || DEFAULT_STRIPE_PROFILE_ID;
  const tempoRecipient = opts.env.TEMPO_DEPOSIT_ADDRESS || DEFAULT_TEMPO_DEPOSIT_ADDRESS;
  const solRecipient = opts.env.STRIPE_SOLANA_DEPOSIT_ADDRESS || DEFAULT_STRIPE_SOLANA_DEPOSIT_ADDRESS;
  const secret = opts.env.MPP_SECRET_KEY || "holosol-mpp-public-stateless-v1";

  const makeEntry = (method: string, intent: string, reqObj: Record<string, unknown>, desc: string): string => {
    const reqB64 = encodeB64UrlJson(reqObj);
    const id = hmacSha256B64UrlSync(secret, [realm, method, intent, reqB64, expires].join("|"));
    const safeDesc = desc.replace(/"/g, "'").slice(0, 120);
    return `Payment id="${id}", realm="${realm}", method="${method}", intent="${intent}", expires="${expires}", description="${safeDesc}", request="${reqB64}"`;
  };

  const parts: string[] = [];
  if (opts.pack && opts.includeStripeSpt && opts.pack.cents >= 50) {
    parts.push(
      makeEntry(
        "stripe",
        "charge",
        {
          amount: String(opts.pack.cents),
          currency: "usd",
          methodDetails: {
            networkId: "stripe",
            businessProfile: profileId,
            paymentMethodTypes: ["card", "link", "crypto"],
            packId: opts.pack.id,
            credits: opts.pack.credits,
          },
        },
        opts.description || `${opts.pack.name} (${opts.pack.credits.toLocaleString()} cr)`
      )
    );
  }

  const atomicUsdc = opts.pack ? String(opts.pack.usd * 1_000_000) : "10000"; // >= $0.01 floor
  const tempoIntent = opts.pack ? "charge" : "session";
  parts.push(
    makeEntry(
      "tempo",
      tempoIntent,
      {
        amount: atomicUsdc,
        currency: TEMPO_USDCE_ADDRESS,
        recipient: tempoRecipient,
        ...(tempoIntent === "session" ? { unitType: "credit", suggestedDeposit: "100000" } : {}),
        methodDetails: {
          chainId: TEMPO_CHAIN_ID,
          feePayer: true,
          hostedFeePayer: true,
          stripeProfileId: profileId,
          ...(opts.pack ? { packId: opts.pack.id, credits: opts.pack.credits } : {}),
        },
      },
      opts.description ||
        (opts.pack
          ? `${opts.pack.name} via Tempo USDC.e`
          : "Holosol 14-chain SuperRPC MPP Session ($0.01 min batch settle)")
    )
  );

  parts.push(
    makeEntry(
      "solana",
      "charge",
      {
        amount: atomicUsdc,
        currency: USDC_MAINNET_MINT,
        recipient: solRecipient,
        methodDetails: {
          network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          minUsd: opts.pack ? opts.pack.usd : 0.01,
          creditsGranted: opts.pack ? opts.pack.credits : 200,
          stripeProfileId: profileId,
        },
      },
      opts.description ||
        (opts.pack
          ? `${opts.pack.name} via Solana USDC`
          : "Holosol SuperRPC Solana USDC charge ($0.01 min = 200 cr)")
    )
  );

  return parts.join(", ");
}

// ============================================================================
// Universal 14-Chain Prepaid Session Mint Helper (365d sliding TTL)
// ============================================================================
export async function mintPrepaidSessionKey(params: {
  env: GatewayEnv;
  runtime: EdgeRuntime;
  credits: number;
  usd: number;
  sourceChain: string;
  payerLabel: string;
  topUpToken?: string;
  nowMs?: number;
}): Promise<{
  sessionToken: string;
  rpcUrl: string;
  evmUrls: Record<string, string>;
  creditsGranted: number;
  creditsRemaining: number;
  ttlDays: number;
  sessionTtlSecs: number;
}> {
  const { env, runtime, credits, usd, sourceChain, payerLabel, topUpToken } = params;
  const nowMs = params.nowMs ?? Date.now();
  const cleanTopUp = typeof topUpToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(topUpToken.trim())
    ? topUpToken.trim()
    : "";

  let session: SessionLedgerEntry | null = null;
  if (cleanTopUp) {
    session = await loadSessionByToken(env, runtime, cleanTopUp);
  }
  if (session) {
    session.credits += credits;
    session.totalDepositedUsd = Number((session.totalDepositedUsd + usd).toFixed(6));
    session.updatedAtMs = nowMs;
  } else {
    const token = cleanTopUp || `hs_${crypto.randomUUID().replace(/-/g, "")}`;
    session = {
      token,
      credits,
      totalDepositedUsd: Number(usd.toFixed(6)),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      sourceChain,
      payer: payerLabel,
    };
  }
  runtime.sessions.set(session.token, session);
  await saveSessionToKv(env, session);
  const urls = buildSessionUrls(session.token, "https://holosol.xyz");
  return {
    sessionToken: session.token,
    rpcUrl: urls.rpcUrl,
    evmUrls: urls.evmUrls,
    creditsGranted: credits,
    creditsRemaining: session.credits,
    ttlDays: PREPAID_KEY_TTL_DAYS,
    sessionTtlSecs: SESSION_KV_TTL_SECS,
  };
}

// ============================================================================
// Stripe REST API helper (never logs or echoes STRIPE_SECRET_KEY)
// ============================================================================
async function stripeApiRequest(
  env: GatewayEnv,
  method: "GET" | "POST",
  path: string,
  formParams?: Record<string, string>
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!key) {
    return {
      ok: false,
      status: 503,
      data: { error: { message: "Stripe checkout temporarily unavailable (missing key binding)" } },
    };
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    "stripe-version": "2025-02-24.acacia",
  };
  let body: string | undefined;
  if (method === "POST" && formParams) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(formParams).toString();
  }
  const resp = await fetch(`https://api.stripe.com${path}`, {
    method,
    headers,
    ...(body ? { body } : {}),
  });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: resp.ok, status: resp.status, data };
}

function safeStripeErrMsg(data: Record<string, unknown>, fallback: string): string {
  const errObj = data?.error as { message?: unknown } | undefined;
  const raw = typeof errObj?.message === "string" ? errObj.message : fallback;
  return redactSecrets(raw).replace(/sk_live_[A-Za-z0-9]+|rk_live_[A-Za-z0-9]+/g, "[REDACTED]").slice(0, 200);
}

// ============================================================================
// 1. POST /api/stripe/checkout & GET /api/stripe/claim
// ============================================================================
export async function handleStripeCheckoutPost(
  request: Request,
  env: GatewayEnv
): Promise<Response> {
  const cors = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  };
  let body: Record<string, unknown> = {};
  try {
    const raw = await request.json();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) body = raw as Record<string, unknown>;
  } catch {
    body = {};
  }
  const pack = resolveStripePack({ packId: body.packId ?? body.pack, usd: body.usd, priceId: body.priceId });
  const topUpToken =
    typeof body.topUpToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(body.topUpToken.trim())
      ? body.topUpToken.trim()
      : "";
  const customerEmail =
    typeof body.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())
      ? body.email.trim().slice(0, 120)
      : "";

  const form: Record<string, string> = {
    mode: "payment",
    "line_items[0][price]": pack.stripePriceId,
    "line_items[0][quantity]": "1",
    success_url: "https://holosol.xyz/pricing?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: "https://holosol.xyz/pricing?canceled=1",
    "metadata[pack_id]": pack.id,
    "metadata[usd]": String(pack.usd),
    "metadata[credits]": String(pack.credits),
    ...(topUpToken ? { "metadata[top_up_token]": topUpToken } : {}),
    ...(customerEmail ? { customer_email: customerEmail } : {}),
  };

  const res = await stripeApiRequest(env, "POST", "/v1/checkout/sessions", form);
  if (!res.ok || typeof res.data.url !== "string") {
    return new Response(
      JSON.stringify({ ok: false, error: safeStripeErrMsg(res.data, "Stripe checkout session failed") }),
      { status: res.status >= 400 && res.status < 600 ? res.status : 502, headers: cors }
    );
  }
  return new Response(
    JSON.stringify({
      ok: true,
      id: res.data.id,
      url: res.data.url,
      packId: pack.id,
      usd: pack.usd,
      credits: pack.credits,
      ttlDays: PREPAID_KEY_TTL_DAYS,
    }),
    { status: 200, headers: cors }
  );
}

const STRIPE_CLAIM_KV_PREFIX = "stripe_cs:";

export async function handleStripeClaimGet(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime
): Promise<Response> {
  const cors = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  };
  const url = new URL(request.url);
  const sessionId = (url.searchParams.get("session_id") ?? "").trim();
  if (!/^cs_(live|test)_[A-Za-z0-9_]{8,140}$/.test(sessionId)) {
    return new Response(
      JSON.stringify({ ok: false, error: "Invalid Stripe checkout session_id" }),
      { status: 400, headers: cors }
    );
  }

  const kvKey = STRIPE_CLAIM_KV_PREFIX + sessionId;
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const existingRaw = await env.HOLOSOL_TELEMETRY_KV.get(kvKey);
      if (existingRaw) {
        const saved = JSON.parse(existingRaw) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ ok: true, idempotent: true, ...saved }),
          { status: 200, headers: cors }
        );
      }
    } catch {
      // fall through to Stripe verify
    }
  }

  const res = await stripeApiRequest(env, "GET", `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
  if (!res.ok) {
    return new Response(
      JSON.stringify({ ok: false, error: safeStripeErrMsg(res.data, "Unable to retrieve Stripe session") }),
      { status: res.status === 404 ? 404 : 502, headers: cors }
    );
  }

  const payStatus = String(res.data.payment_status ?? "");
  if (payStatus !== "paid") {
    return new Response(
      JSON.stringify({ ok: false, error: "Stripe checkout session not paid", paymentStatus: payStatus }),
      { status: 402, headers: cors }
    );
  }

  const meta = (res.data.metadata && typeof res.data.metadata === "object"
    ? (res.data.metadata as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const amountCents = Number(res.data.amount_total ?? 0);
  const paidUsd = Number.isFinite(amountCents) && amountCents > 0 ? amountCents / 100 : Number(meta.usd ?? 1);
  const pack = resolveStripePack({ packId: meta.pack_id, usd: paidUsd });
  const metaCredits = Number(meta.credits ?? 0);
  const credits =
    Number.isFinite(metaCredits) && metaCredits > 0
      ? Math.round(metaCredits)
      : amountCents === pack.cents
        ? pack.credits
        : Math.max(1000, Math.round(paidUsd * 20_000));

  const minted = await mintPrepaidSessionKey({
    env,
    runtime,
    credits,
    usd: paidUsd,
    sourceChain: "stripe",
    payerLabel: `stripe:${sessionId.slice(0, 18)}`,
    topUpToken: typeof meta.top_up_token === "string" ? meta.top_up_token : undefined,
  });

  const receipt = {
    ...minted,
    paidUsd: Number(paidUsd.toFixed(2)),
    packId: pack.id,
    stripeSessionId: sessionId,
  };

  if (env.HOLOSOL_TELEMETRY_KV) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(kvKey, JSON.stringify(receipt), { expirationTtl: SESSION_KV_TTL_SECS })
      .catch(() => {});
  }

  return new Response(
    JSON.stringify({ ok: true, idempotent: false, ...receipt }),
    { status: 200, headers: cors }
  );
}

// ============================================================================
// 2. GET / POST /api/mpp/pack (Dual-Rail MPP + x402 Prepaid Pack Purchase)
// ============================================================================
export async function handleMppPackRequest(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  pricing: DynamicPricingSnapshot
): Promise<Response> {
  const url = new URL(request.url);
  let body: Record<string, unknown> = {};
  if (request.method === "POST") {
    try {
      const raw = await request.json();
      if (raw && typeof raw === "object" && !Array.isArray(raw)) body = raw as Record<string, unknown>;
    } catch {
      body = {};
    }
  }
  const pack = resolveStripePack({
    packId: body.packId ?? body.pack ?? url.searchParams.get("pack") ?? url.searchParams.get("packId"),
    usd: body.usd ?? url.searchParams.get("usd"),
    priceId: body.priceId,
  });

  const exposeHdr =
    "WWW-Authenticate, Payment-Receipt, PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Holosol-Arena, X-Holosol-Wares";
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": exposeHdr,
    "cache-control": "no-store",
  };

  const authHdr = request.headers.get("authorization") ?? "";
  const mppMatch = authHdr.match(/^Payment\s+([A-Za-z0-9\-_]+=*)$/i);
  if (request.method === "POST" && mppMatch) {
    const cred = decodeB64UrlJson<{
      challenge?: { id?: string; method?: string; intent?: string; realm?: string; request?: string; expires?: string };
      payload?: { spt?: string; shared_payment_granted_token?: string; token?: string; txHash?: string; txSig?: string };
    }>(mppMatch[1]);
    if (!cred || !cred.challenge || !cred.payload) {
      return new Response(
        JSON.stringify({ ok: false, error: "Malformed MPP Payment credential" }),
        { status: 400, headers: baseHeaders }
      );
    }
    const ch = cred.challenge;
    const method = String(ch.method ?? "").toLowerCase();
    const secret = env.MPP_SECRET_KEY || "holosol-mpp-public-stateless-v1";
    if (ch.id && ch.request && ch.expires) {
      const expectedId = hmacSha256B64UrlSync(
        secret,
        [ch.realm || "holosol.xyz", method, ch.intent || "charge", ch.request, ch.expires].join("|")
      );
      if (ch.id !== expectedId) {
        return new Response(
          JSON.stringify({ ok: false, error: "Invalid MPP challenge HMAC" }),
          { status: 402, headers: { ...baseHeaders, "www-authenticate": buildMppWwwAuthenticateHeader({ env, pack, includeStripeSpt: true }) } }
        );
      }
      if (Date.parse(ch.expires) < Date.now()) {
        return new Response(
          JSON.stringify({ ok: false, error: "Expired MPP challenge" }),
          { status: 402, headers: { ...baseHeaders, "www-authenticate": buildMppWwwAuthenticateHeader({ env, pack, includeStripeSpt: true }) } }
        );
      }
    }

    if (method === "stripe") {
      const spt = String(cred.payload.spt ?? cred.payload.shared_payment_granted_token ?? cred.payload.token ?? "").trim();
      if (!spt || spt.length < 8) {
        return new Response(
          JSON.stringify({ ok: false, error: "Missing Stripe shared_payment_granted_token (spt)" }),
          { status: 400, headers: baseHeaders }
        );
      }
      const idempKey = `mpp_spt:${sha256HexSync(`${pack.id}:${spt}`).slice(0, 24)}`;
      if (env.HOLOSOL_TELEMETRY_KV) {
        const cached = await env.HOLOSOL_TELEMETRY_KV.get(idempKey).catch(() => null);
        if (cached) {
          const parsed = JSON.parse(cached) as { receiptHeader: string; body: Record<string, unknown> };
          return new Response(JSON.stringify(parsed.body), {
            status: 200,
            headers: { ...baseHeaders, "payment-receipt": parsed.receiptHeader },
          });
        }
      }
      const piRes = await stripeApiRequest(env, "POST", "/v1/payment_intents", {
        amount: String(pack.cents),
        currency: "usd",
        confirm: "true",
        "automatic_payment_methods[enabled]": "true",
        "automatic_payment_methods[allow_redirects]": "never",
        "payment_method_data[type]": "card",
        "payment_method_data[shared_payment_granted_token]": spt,
        "metadata[mpp_pack_id]": pack.id,
        "metadata[credits]": String(pack.credits),
      });
      if (!piRes.ok || piRes.data.status !== "succeeded") {
        return new Response(
          JSON.stringify({ ok: false, error: safeStripeErrMsg(piRes.data, "Stripe SPT charge failed") }),
          { status: 402, headers: { ...baseHeaders, "www-authenticate": buildMppWwwAuthenticateHeader({ env, pack, includeStripeSpt: true }) } }
        );
      }
      const piId = String(piRes.data.id ?? `pi_${crypto.randomUUID().slice(0, 12)}`);
      const minted = await mintPrepaidSessionKey({
        env,
        runtime,
        credits: pack.credits,
        usd: pack.usd,
        sourceChain: "mpp-stripe",
        payerLabel: `mpp:${piId}`,
        topUpToken: typeof body.topUpToken === "string" ? body.topUpToken : undefined,
      });
      const receiptObj = {
        status: "success",
        method: "stripe",
        reference: piId,
        timestamp: new Date().toISOString(),
        amount: String(pack.cents),
        currency: "usd",
      };
      const receiptHeader = encodeB64UrlJson(receiptObj);
      const outBody = { ok: true, protocol: "mpp", packId: pack.id, receipt: receiptObj, ...minted };
      if (env.HOLOSOL_TELEMETRY_KV) {
        await env.HOLOSOL_TELEMETRY_KV
          .put(idempKey, JSON.stringify({ receiptHeader, body: outBody }), { expirationTtl: SESSION_KV_TTL_SECS })
          .catch(() => {});
      }
      return new Response(JSON.stringify(outBody), {
        status: 200,
        headers: { ...baseHeaders, "payment-receipt": receiptHeader },
      });
    }

    return new Response(
      JSON.stringify({
        ok: false,
        error: `MPP method '${method}' settlement requires on-chain tx proof via /x402/claim or Stripe SPT on /api/mpp/pack`,
      }),
      {
        status: 402,
        headers: {
          ...baseHeaders,
          "www-authenticate": buildMppWwwAuthenticateHeader({ env, pack, includeStripeSpt: true }),
        },
      }
    );
  }

  // Unpaid GET/POST /api/mpp/pack -> emit BOTH WWW-Authenticate: Payment (MPP) AND PAYMENT-REQUIRED (x402)
  const wwwAuth = buildMppWwwAuthenticateHeader({
    env,
    realm: "holosol.xyz",
    pack,
    includeStripeSpt: true,
    description: `${pack.name} (365d sliding TTL, 14 chains)`,
  });
  const quote = quoteRpcPayload(
    [{ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }],
    false,
    runtime,
    pricing
  );
  const pr = buildPaymentRequired(
    env,
    runtime,
    pricing,
    {
      ...quote,
      totalCredits: pack.credits,
      feePerCallUsd: pack.usd,
      usdcMicroAmount: pack.usd * 1_000_000,
    },
    `https://holosol.xyz/api/mpp/pack?pack=${pack.id}`,
    `mpp_pack_${pack.id}`,
    undefined,
    undefined,
    request.method === "GET" ? "GET" : "POST"
  );
  const compactAccepts = pr.accepts
    .filter((a) => !(a.scheme === "batch-settlement" && a.extra?.facilitator === "holosol-native"))
    .slice(0, 6);
  const encodedPr = encodeHeaderJson({
    x402Version: 2,
    resource: pr.resource,
    accepts: compactAccepts,
    extensions: { bazaar: pr.extensions.bazaar },
  });

  return new Response(
    JSON.stringify(
      {
        ok: false,
        protocol: "mpp+x402",
        error: `Payment Required: ${pack.label} ($${pack.usd} = ${pack.credits.toLocaleString()} credits, 365d TTL)`,
        selectedPack: pack,
        packs: STRIPE_PREPAID_PACKS,
        mpp: {
          spec: "draft-ryan-httpauth-payment-01",
          methods: ["stripe", "tempo", "solana"],
          businessProfile: env.STRIPE_PROFILE_ID || DEFAULT_STRIPE_PROFILE_ID,
          tempoDepositAddress: env.TEMPO_DEPOSIT_ADDRESS || DEFAULT_TEMPO_DEPOSIT_ADDRESS,
          solanaDepositAddress: env.STRIPE_SOLANA_DEPOSIT_ADDRESS || DEFAULT_STRIPE_SOLANA_DEPOSIT_ADDRESS,
        },
        stripeCheckoutEndpoint: "https://holosol.xyz/api/stripe/checkout",
        acpEndpoint: "https://holosol.xyz/acp/checkout_sessions",
        x402Version: 2,
        accepts: compactAccepts,
      },
      null,
      2
    ),
    {
      status: 402,
      headers: {
        ...baseHeaders,
        "www-authenticate": wwwAuth,
        [HEADER_PAYMENT_REQUIRED]: encodedPr,
      },
    }
  );
}

// ============================================================================
// 3. GET /.well-known/ucp (Google/Shopify Universal Commerce Protocol 2026-08-25)
// ============================================================================
export function buildUcpProfile(env: GatewayEnv) {
  const profileId = env.STRIPE_PROFILE_ID || DEFAULT_STRIPE_PROFILE_ID;
  return {
    ucp: {
      version: UCP_SPEC_VERSION,
      services: {
        "dev.ucp.shopping": {
          version: UCP_SPEC_VERSION,
          spec: "https://ucp.dev/specification/overview",
          rest: {
            schema: "https://holosol.xyz/openapi.json",
            endpoint: "https://holosol.xyz/acp",
          },
          mcp: {
            schema: "https://holosol.xyz/.well-known/mcp/server-card.json",
            endpoint: "https://holosol.xyz/mcp",
          },
        },
      },
      capabilities: [
        {
          name: "dev.ucp.shopping.checkout",
          version: UCP_SPEC_VERSION,
          spec: "https://ucp.dev/specification/checkout",
        },
        {
          name: "dev.ucp.shopping.order",
          version: UCP_SPEC_VERSION,
          spec: "https://ucp.dev/specification/order",
        },
      ],
    },
    payment: {
      handlers: [
        {
          id: "stripe_payments",
          name: "com.stripe.payments",
          version: UCP_SPEC_VERSION,
          spec: "https://docs.stripe.com/agentic-commerce/protocols/ucp",
          config: {
            business_profile: profileId,
            environment: "livemode",
            currencies: ["USD"],
            payment_methods: ["card", "apple_pay", "google_pay", "link", "crypto"],
          },
        },
      ],
    },
    merchant: {
      name: "Holosol SuperRPC",
      url: "https://holosol.xyz",
      pricing_url: "https://holosol.xyz/pricing",
      support_url: "https://holosol.xyz/llms.txt",
    },
    catalog: STRIPE_PREPAID_PACKS.map((p) => ({
      id: p.id,
      sku: `holosol-rpc-${p.id}`,
      title: p.name,
      price_cents: p.cents,
      currency: "usd",
      credits: p.credits,
      ttl_days: PREPAID_KEY_TTL_DAYS,
      stripe_price_id: p.stripePriceId,
    })),
  };
}

// ============================================================================
// 4. Self-Hosted ACP (OpenAI/Stripe Agentic Commerce Protocol 2026-04-17)
// Routes:
//   POST /acp/checkout_sessions
//   GET  /acp/checkout_sessions/:id
//   POST /acp/checkout_sessions/:id
//   POST /acp/checkout_sessions/:id/complete
//   POST /acp/checkout_sessions/:id/cancel
// ============================================================================
interface AcpStoredSession {
  id: string;
  status: "ready_for_payment" | "completed" | "canceled";
  currency: "usd";
  packId: StripePackSpec["id"];
  quantity: number;
  amountCents: number;
  credits: number;
  buyerEmail?: string;
  createdAt: string;
  updatedAt: string;
  paymentIntentId?: string;
  order?: Record<string, unknown>;
}

const ACP_KV_PREFIX = "acp_cs:";
const ACP_MEM_FALLBACK = new Map<string, AcpStoredSession>();

async function loadAcpSession(env: GatewayEnv, id: string): Promise<AcpStoredSession | null> {
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(ACP_KV_PREFIX + id);
      if (raw) return JSON.parse(raw) as AcpStoredSession;
    } catch {
      // fall through
    }
  }
  return ACP_MEM_FALLBACK.get(id) ?? null;
}

async function saveAcpSession(env: GatewayEnv, sess: AcpStoredSession): Promise<void> {
  ACP_MEM_FALLBACK.set(sess.id, sess);
  if (ACP_MEM_FALLBACK.size > 200) {
    const first = ACP_MEM_FALLBACK.keys().next().value;
    if (first) ACP_MEM_FALLBACK.delete(first);
  }
  if (env.HOLOSOL_TELEMETRY_KV) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(ACP_KV_PREFIX + sess.id, JSON.stringify(sess), { expirationTtl: 86_400 })
      .catch(() => {});
  }
}

function renderAcpSessionJson(env: GatewayEnv, sess: AcpStoredSession) {
  const pack = resolveStripePack({ packId: sess.packId });
  const profileId = env.STRIPE_PROFILE_ID || DEFAULT_STRIPE_PROFILE_ID;
  const totalCents = pack.cents * sess.quantity;
  return {
    id: sess.id,
    api_version: ACP_API_VERSION,
    status: sess.status,
    currency: sess.currency,
    payment_provider: {
      provider: "stripe",
      supported_payment_methods: ["card"],
      business_profile: profileId,
    },
    line_items: [
      {
        id: `li_${pack.id}`,
        item: {
          id: pack.id,
          sku: `holosol-rpc-${pack.id}`,
          title: pack.name,
          quantity: sess.quantity,
        },
        base_amount: pack.cents * sess.quantity,
        discount: 0,
        subtotal: totalCents,
        tax: 0,
        total: totalCents,
      },
    ],
    fulfillment_options: [
      {
        type: "digital",
        id: "instant_rpc_key",
        title: "Instant Universal 14-Chain RPC URL (/s/<token>, 365d TTL)",
        subtotal: 0,
        tax: 0,
        total: 0,
      },
    ],
    fulfillment_option_id: "instant_rpc_key",
    totals: [
      { type: "items_base_amount", display_text: "Items", amount: totalCents },
      { type: "subtotal", display_text: "Subtotal", amount: totalCents },
      { type: "tax", display_text: "Tax", amount: 0 },
      { type: "total", display_text: "Total", amount: totalCents },
    ],
    messages: [],
    links: [
      { type: "terms_of_use", url: "https://holosol.xyz/llms.txt" },
      { type: "privacy_policy", url: "https://holosol.xyz/pricing" },
    ],
    ...(sess.buyerEmail ? { buyer: { email: sess.buyerEmail } } : {}),
    ...(sess.order ? { order: sess.order } : {}),
  };
}

export async function handleAcpRequest(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization, Idempotency-Key, API-Version, Request-Id",
    "api-version": ACP_API_VERSION,
    "cache-control": "no-store",
  };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");

  // POST /acp/checkout_sessions
  if (path === "/acp/checkout_sessions" && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      const raw = await request.json();
      if (raw && typeof raw === "object" && !Array.isArray(raw)) body = raw as Record<string, unknown>;
    } catch {
      body = {};
    }
    const items = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
    const firstItem = items[0] ?? {};
    const pack = resolveStripePack({
      packId: firstItem.id ?? body.packId ?? body.pack,
      usd: body.usd,
      priceId: firstItem.price_id ?? body.priceId,
    });
    const rawQty = Number(firstItem.quantity ?? body.quantity ?? 1);
    const quantity = Number.isFinite(rawQty) && rawQty >= 1 && rawQty <= 10 ? Math.trunc(rawQty) : 1;
    const buyer = (body.buyer && typeof body.buyer === "object" ? body.buyer : {}) as Record<string, unknown>;
    const buyerEmail =
      typeof buyer.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer.email.trim())
        ? buyer.email.trim().slice(0, 120)
        : undefined;
    const nowIso = new Date().toISOString();
    const sess: AcpStoredSession = {
      id: `acp_cs_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
      status: "ready_for_payment",
      currency: "usd",
      packId: pack.id,
      quantity,
      amountCents: pack.cents * quantity,
      credits: pack.credits * quantity,
      ...(buyerEmail ? { buyerEmail } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await saveAcpSession(env, sess);
    return new Response(JSON.stringify(renderAcpSessionJson(env, sess), null, 2), { status: 201, headers });
  }

  const match = path.match(/^\/acp\/checkout_sessions\/([A-Za-z0-9_-]{6,64})(?:\/(complete|cancel))?$/);
  if (!match) {
    return new Response(
      JSON.stringify({ type: "invalid_request", code: "not_found", message: "ACP checkout route not found" }),
      { status: 404, headers }
    );
  }
  const sessId = match[1];
  const action = match[2] ?? "";
  const sess = await loadAcpSession(env, sessId);
  if (!sess) {
    return new Response(
      JSON.stringify({ type: "invalid_request", code: "checkout_session_not_found", message: "Checkout session not found" }),
      { status: 404, headers }
    );
  }

  // GET /acp/checkout_sessions/:id
  if (!action && request.method === "GET") {
    return new Response(JSON.stringify(renderAcpSessionJson(env, sess), null, 2), { status: 200, headers });
  }

  // POST /acp/checkout_sessions/:id (update)
  if (!action && request.method === "POST") {
    if (sess.status !== "ready_for_payment") {
      return new Response(
        JSON.stringify({ type: "invalid_request", code: "invalid_state", message: `Session already ${sess.status}` }),
        { status: 409, headers }
      );
    }
    let body: Record<string, unknown> = {};
    try {
      const raw = await request.json();
      if (raw && typeof raw === "object" && !Array.isArray(raw)) body = raw as Record<string, unknown>;
    } catch {
      body = {};
    }
    const items = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
    if (items[0]) {
      const pack = resolveStripePack({ packId: items[0].id, priceId: items[0].price_id });
      const rawQty = Number(items[0].quantity ?? sess.quantity);
      sess.packId = pack.id;
      sess.quantity = Number.isFinite(rawQty) && rawQty >= 1 && rawQty <= 10 ? Math.trunc(rawQty) : 1;
      sess.amountCents = pack.cents * sess.quantity;
      sess.credits = pack.credits * sess.quantity;
    }
    const buyer = (body.buyer && typeof body.buyer === "object" ? body.buyer : {}) as Record<string, unknown>;
    if (typeof buyer.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer.email.trim())) {
      sess.buyerEmail = buyer.email.trim().slice(0, 120);
    }
    sess.updatedAt = new Date().toISOString();
    await saveAcpSession(env, sess);
    return new Response(JSON.stringify(renderAcpSessionJson(env, sess), null, 2), { status: 200, headers });
  }

  // POST /acp/checkout_sessions/:id/cancel
  if (action === "cancel" && request.method === "POST") {
    if (sess.status === "completed") {
      return new Response(
        JSON.stringify({ type: "invalid_request", code: "already_completed", message: "Completed session cannot be canceled" }),
        { status: 409, headers }
      );
    }
    sess.status = "canceled";
    sess.updatedAt = new Date().toISOString();
    await saveAcpSession(env, sess);
    return new Response(JSON.stringify(renderAcpSessionJson(env, sess), null, 2), { status: 200, headers });
  }

  // POST /acp/checkout_sessions/:id/complete
  if (action === "complete" && request.method === "POST") {
    if (sess.status === "completed") {
      return new Response(JSON.stringify(renderAcpSessionJson(env, sess), null, 2), { status: 200, headers });
    }
    if (sess.status === "canceled") {
      return new Response(
        JSON.stringify({ type: "invalid_request", code: "session_canceled", message: "Canceled session cannot be completed" }),
        { status: 409, headers }
      );
    }
    let body: Record<string, unknown> = {};
    try {
      const raw = await request.json();
      if (raw && typeof raw === "object" && !Array.isArray(raw)) body = raw as Record<string, unknown>;
    } catch {
      body = {};
    }
    const paymentData = (body.payment_data && typeof body.payment_data === "object"
      ? body.payment_data
      : {}) as Record<string, unknown>;
    const spt = String(
      paymentData.token ?? paymentData.shared_payment_granted_token ?? body.shared_payment_granted_token ?? ""
    ).trim();
    if (!spt || spt.length < 8) {
      return new Response(
        JSON.stringify({
          type: "invalid_request",
          code: "missing_payment_token",
          message: "payment_data.token (Stripe shared_payment_granted_token) is required",
        }),
        { status: 400, headers }
      );
    }

    const piRes = await stripeApiRequest(env, "POST", "/v1/payment_intents", {
      amount: String(sess.amountCents),
      currency: "usd",
      confirm: "true",
      "automatic_payment_methods[enabled]": "true",
      "automatic_payment_methods[allow_redirects]": "never",
      "payment_method_data[type]": "card",
      "payment_method_data[shared_payment_granted_token]": spt,
      "metadata[acp_session_id]": sess.id,
      "metadata[pack_id]": sess.packId,
      "metadata[credits]": String(sess.credits),
    });
    if (!piRes.ok || piRes.data.status !== "succeeded") {
      return new Response(
        JSON.stringify({
          type: "payment_error",
          code: "stripe_payment_failed",
          message: safeStripeErrMsg(piRes.data, "Stripe SPT PaymentIntent failed"),
        }),
        { status: 402, headers }
      );
    }

    const piId = String(piRes.data.id ?? `pi_${crypto.randomUUID().slice(0, 12)}`);
    const minted = await mintPrepaidSessionKey({
      env,
      runtime,
      credits: sess.credits,
      usd: sess.amountCents / 100,
      sourceChain: "acp-stripe",
      payerLabel: `acp:${piId}`,
    });
    sess.status = "completed";
    sess.paymentIntentId = piId;
    sess.updatedAt = new Date().toISOString();
    sess.order = {
      id: `ord_${sess.id}`,
      checkout_session_id: sess.id,
      permalink_url: `https://holosol.xyz/pricing`,
      payment_intent_id: piId,
      fulfillment: {
        type: "digital_api_key",
        sessionToken: minted.sessionToken,
        rpcUrl: minted.rpcUrl,
        evmRpcBase: `https://holosol.xyz/s/${minted.sessionToken}/evm/{chain}`,
        creditsGranted: minted.creditsGranted,
        ttlDays: minted.ttlDays,
      },
    };
    await saveAcpSession(env, sess);
    return new Response(JSON.stringify(renderAcpSessionJson(env, sess), null, 2), { status: 200, headers });
  }

  return new Response(
    JSON.stringify({ type: "invalid_request", code: "method_not_allowed", message: "Unsupported method" }),
    { status: 405, headers }
  );
}
