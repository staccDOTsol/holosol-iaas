import {
  buildSessionUrls,
  EdgeRuntime,
  GatewayEnv,
  HEADER_PAYMENT_SIGNATURE,
  loadSessionByToken,
  parseSessionEntry,
  redactSecrets,
  saveSessionToKv,
  SESSION_KV_PREFIX,
  SESSION_KV_TTL_SECS,
  SessionLedgerEntry,
  USDC_MAINNET_MINT,
} from "./x402";
import { cardCharge } from "./card-charge";
import { PREPAID_KEY_TTL_DAYS } from "./pricing";
import { normalizeTrialClientIp, recordTrialConversionIfApplicable } from "./trial-keys";
import { paymentGrant, recordRailFunnelDelta } from "./funnel-do";
import { ledgerPay } from "./session-ledger";

export const DEFAULT_STRIPE_PROFILE_ID = "profile_61VvncYWLaGrajRu3A6VvncX1ESQqwZXWbNCPSBBgSWm";
export const BASE_USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const TEMPO_USDCE_ADDRESS = "0x20c000000000000000000000b9537d11c60e8b50";
export const TEMPO_CHAIN_ID = 4217;
export const STRIPE_CRYPTO_PREVIEW_VERSION = "2026-05-27.preview";
export const VERIFIED_CREDITS_PER_USD_CENT = 200; // $0.01=200cr, $1=20k, $9=180k, $29=580k, $99=1.98M
export const ACP_API_VERSION = "2026-04-17";
export const UCP_SPEC_VERSION = "2026-08-25";

export function creditsFromVerifiedUsdCents(cents: number): number {
  return Math.trunc(cents) * VERIFIED_CREDITS_PER_USD_CENT;
}

export interface StripePackSpec {
  id: "micro" | "try" | "starter" | "pro" | "scale";
  label: string;
  name: string;
  usd: number;
  cents: number;
  credits: number;
  standardReads: number;
  stripePriceId: string;
  popular?: boolean;
}

export const MPP_MICRO_PACK: StripePackSpec = {
  id: "micro",
  label: "$0.01 Micro",
  name: "Holosol SuperRPC Micro Pack (200 credits)",
  usd: 0.01,
  cents: 1,
  credits: 200,
  standardReads: 100,
  stripePriceId: "",
};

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

export const MPP_ALL_PACKS: readonly StripePackSpec[] = [MPP_MICRO_PACK, ...STRIPE_PREPAID_PACKS] as const;

export function resolveStripePackStrict(
  input?: {
    packId?: unknown;
    usd?: unknown;
    amount?: unknown;
    amountUsd?: unknown;
    priceId?: unknown;
    price?: unknown;
    quantity?: unknown;
  },
  opts?: { allowMicro?: boolean; requireExplicit?: boolean }
): { ok: true; pack: StripePackSpec } | { ok: false; error: string } {
  const pool = opts?.allowMicro ? MPP_ALL_PACKS : STRIPE_PREPAID_PACKS;
  const hasVal = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== "";

  // Reject any negative/invalid numeric overrides immediately (fail-closed)
  if (hasVal(input?.quantity)) {
    const q = Number(input!.quantity);
    if (!Number.isInteger(q) || q < 1 || q > 10) {
      return { ok: false, error: "Invalid quantity (must be integer 1..10)" };
    }
  }
  for (const [label, raw] of [
    ["amount", input?.amount],
    ["amountUsd", input?.amountUsd],
    ["usd", input?.usd],
  ] as const) {
    if (hasVal(raw)) {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        return { ok: false, error: `Invalid ${label} (must be positive)` };
      }
    }
  }

  const hasPackId = hasVal(input?.packId);
  const rawPrice = hasVal(input?.priceId) ? input!.priceId : input?.price;
  const hasPriceId = hasVal(rawPrice);
  const rawUsd = hasVal(input?.usd) ? input!.usd : hasVal(input?.amountUsd) ? input!.amountUsd : input?.amount;
  const hasUsd = hasVal(rawUsd);

  if (!hasPackId && !hasPriceId && !hasUsd) {
    if (opts?.requireExplicit) {
      return {
        ok: false,
        error: `packId (${pool.map((p) => p.id).join("|")}) is required`,
      };
    }
    return { ok: true, pack: STRIPE_PREPAID_PACKS[2] };
  }
  if (hasPriceId) {
    const priceId = String(rawPrice).trim();
    const byPrice = pool.find((p) => p.stripePriceId && p.stripePriceId === priceId);
    if (!byPrice) return { ok: false, error: "Invalid Stripe priceId" };
    return { ok: true, pack: byPrice };
  }
  if (hasPackId) {
    const pid = String(input!.packId).trim().toLowerCase();
    const normalized = opts?.allowMicro && (pid === "test" || pid === "0.01" || pid === "micro_test") ? "micro" : pid;
    const byId = pool.find((p) => p.id === normalized || `holosol_${p.id}` === normalized || `pack_${p.id}` === normalized);
    if (!byId) return { ok: false, error: `Invalid packId '${pid.slice(0, 32)}'` };
    return { ok: true, pack: byId };
  }
  const usd = Number(rawUsd);
  const byUsd = pool.find((p) => Math.abs(p.usd - usd) < 1e-6);
  if (!byUsd) {
    return { ok: false, error: `Unsupported pack amount (${usd})` };
  }
  return { ok: true, pack: byUsd };
}

export function resolveStripePack(input?: {
  packId?: unknown;
  usd?: unknown;
  priceId?: unknown;
}): StripePackSpec {
  const res = resolveStripePackStrict(input, { allowMicro: false });
  return res.ok ? res.pack : STRIPE_PREPAID_PACKS[2];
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
  let keyBytes: Uint8Array = enc.encode(secret);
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
// STRICT P0 SAFETY (#1223 / #1229):
// - NEVER emit static cda_* deposit addresses.
// - Every crypto deposit challenge MUST originate from a fresh confirmed Stripe
//   PaymentIntent (mode: "deposit", amount >= 1 cent / 10000 atomic USDC).
// ============================================================================
export interface FreshDepositAddress {
  method: "solana" | "tempo" | "base" | "crypto";
  network: string;
  address: string;
  currency: string;
  amountAtomic: string;
  expiresIso: string;
}

export interface MppChallengeRecord {
  challengeId: string;
  paymentIntentId: string;
  packId: StripePackSpec["id"];
  credits: number;
  usd: number;
  cents: number;
  method: string;
  depositAddress: string;
  expiresAt: string;
  openKey?: string;
}

interface MppOpenIntentCache {
  paymentIntentId: string;
  wwwAuth: string;
  bodyText: string;
  expiresAtMs: number;
  createdAtMs: number;
}

interface MppUnpaidEntry {
  piId: string;
  createdAtMs: number;
  openKey?: string;
}

interface RateLimitBucket {
  count: number;
  resetAtMs: number;
}

const MPP_OPEN_TTL_SECS = 900; // 15 min reuse window
const MPP_RL_IP_LIMIT = 3;
const MPP_RL_IP_WINDOW_SECS = 900; // 3 fresh PIs / IP / 15 min
const MPP_RL_GLOBAL_LIMIT = 30;
const MPP_RL_GLOBAL_WINDOW_SECS = 300; // 30 anon fresh PIs / 5 min
const STRIPE_CS_RL_IP_LIMIT = 6;
const STRIPE_CS_RL_IP_WINDOW_SECS = 900; // 6 checkout sessions / IP / 15 min
const STRIPE_CHECKOUT_EXPIRES_SECS = 1800 + 15; // Stripe measures its 30 min minimum at creation, after transit.
const MPP_UNPAID_CANCEL_AGE_MS = 30 * 60_000; // 30 min auto-cancel threshold

const MPP_OPEN_KV_PREFIX = "mpp_open_v2:";
const MPP_UNPAID_KV_PREFIX = "mpp_unpaid:";
const MPP_UNPAID_INDEX_KV_KEY = "mpp_unpaid_index";
const MPP_RL_IP_PREFIX = "mpp_rl_ip_v2:";
const MPP_RL_GLOBAL_KEY = "mpp_rl_global";
const STRIPE_CS_RL_IP_PREFIX = "stripe_cs_rl_ip:";

const mppMemoryChallenges = new Map<string, MppChallengeRecord>();
const mppMemorySettled = new Map<string, { receiptHeader: string; body: Record<string, unknown> }>();
const mppMemoryOpen = new Map<string, MppOpenIntentCache>();
const mppMemoryUnpaid = new Map<string, MppUnpaidEntry>();
const CARD_RL_IP_PREFIX = "card_rl_ip:";
const CARD_RL_IP_LIMIT = 60;
const CARD_RL_IP_WINDOW_SECS = 15 * 60;
const stripeMemoryRateLimits = new Map<string, RateLimitBucket>();

export function resetMppFloodStateForTest(): void {
  mppMemoryChallenges.clear();
  mppMemorySettled.clear();
  mppMemoryOpen.clear();
  mppMemoryUnpaid.clear();
  stripeMemoryRateLimits.clear();
}

function getStripeClientIp(request: Request): string {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf && cf.trim()) return cf.trim().slice(0, 80);
  const xff = request.headers.get("x-forwarded-for");
  if (xff && xff.trim()) return xff.split(",")[0].trim().slice(0, 80);
  return "anon";
}

async function hasValidHolosolSession(
  request: Request,
  body: Record<string, unknown>,
  env: GatewayEnv,
  runtime?: EdgeRuntime
): Promise<boolean> {
  if (!runtime) return false;
  const url = new URL(request.url);
  const auth = request.headers.get("authorization") ?? "";
  const bearerMatch = auth.match(/^Bearer\s+(hs_[A-Za-z0-9_-]{8,80})$/i);
  const candidates = [
    request.headers.get("x-holosol-session")?.trim() ?? "",
    bearerMatch?.[1] ?? "",
    url.searchParams.get("session")?.trim() ?? "",
    typeof body.topUpToken === "string" ? body.topUpToken.trim() : "",
  ].filter((t) => /^hs_[A-Za-z0-9_-]{8,80}$/.test(t));
  for (const tok of candidates) {
    const sess = await loadSessionByToken(env, runtime, tok).catch(() => null);
    if (sess) return true;
  }
  return false;
}

async function kvDeleteOrTombstone(env: GatewayEnv, key: string): Promise<void> {
  if (!env.HOLOSOL_TELEMETRY_KV) return;
  try {
    if (typeof env.HOLOSOL_TELEMETRY_KV.delete === "function") {
      await env.HOLOSOL_TELEMETRY_KV.delete(key);
    } else {
      await env.HOLOSOL_TELEMETRY_KV.put(key, "", { expirationTtl: 60 });
    }
  } catch {
    // best-effort clear
  }
}

async function decrementRateLimitByOne(env: GatewayEnv, key: string, nowMs = Date.now()): Promise<number> {
  let bucket: RateLimitBucket | null = stripeMemoryRateLimits.get(key) ?? null;
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(key);
      if (raw) {
        const parsed = JSON.parse(raw) as RateLimitBucket;
        if (parsed && typeof parsed.count === "number" && typeof parsed.resetAtMs === "number") {
          if (!bucket || parsed.resetAtMs > bucket.resetAtMs || (parsed.resetAtMs === bucket.resetAtMs && parsed.count > bucket.count)) {
            bucket = parsed;
          }
        }
      }
    } catch {
      // ignore parse errors
    }
  }
  if (!bucket || nowMs >= bucket.resetAtMs) return 0;
  const nextCount = Math.max(0, bucket.count - 1);
  const nextBucket: RateLimitBucket = { count: nextCount, resetAtMs: bucket.resetAtMs };
  stripeMemoryRateLimits.set(key, nextBucket);
  if (env.HOLOSOL_TELEMETRY_KV) {
    const ttl = Math.max(60, Math.ceil((bucket.resetAtMs - nowMs) / 1000));
    await env.HOLOSOL_TELEMETRY_KV.put(key, JSON.stringify(nextBucket), { expirationTtl: ttl }).catch(() => {});
  }
  return nextCount;
}

async function checkAndConsumeRateLimit(
  env: GatewayEnv,
  key: string,
  limit: number,
  windowSecs: number,
  nowMs = Date.now()
): Promise<{ allowed: boolean; retryAfterSecs: number; count: number }> {
  let bucket: RateLimitBucket | null = stripeMemoryRateLimits.get(key) ?? null;
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(key);
      if (raw) {
        const parsed = JSON.parse(raw) as RateLimitBucket;
        if (parsed && typeof parsed.count === "number" && typeof parsed.resetAtMs === "number") {
          if (!bucket || parsed.resetAtMs > bucket.resetAtMs || (parsed.resetAtMs === bucket.resetAtMs && parsed.count > bucket.count)) {
            bucket = parsed;
          }
        }
      }
    } catch {
      // ignore parse errors
    }
  }
  if (!bucket || nowMs >= bucket.resetAtMs) {
    bucket = { count: 0, resetAtMs: nowMs + windowSecs * 1000 };
  }
  if (bucket.count >= limit) {
    stripeMemoryRateLimits.set(key, bucket);
    return {
      allowed: false,
      retryAfterSecs: Math.max(1, Math.ceil((bucket.resetAtMs - nowMs) / 1000)),
      count: bucket.count,
    };
  }
  bucket = { count: bucket.count + 1, resetAtMs: bucket.resetAtMs };
  stripeMemoryRateLimits.set(key, bucket);
  if (env.HOLOSOL_TELEMETRY_KV) {
    const ttl = Math.max(60, Math.ceil((bucket.resetAtMs - nowMs) / 1000));
    await env.HOLOSOL_TELEMETRY_KV.put(key, JSON.stringify(bucket), { expirationTtl: ttl }).catch(() => {});
  }
  return { allowed: true, retryAfterSecs: 0, count: bucket.count };
}

async function loadOpenMppIntent(env: GatewayEnv, openKey: string): Promise<MppOpenIntentCache | null> {
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(openKey);
      if (raw === "") return null;
      if (raw) {
        const cached = JSON.parse(raw) as MppOpenIntentCache;
        // Keep in-flight deposits usable across rollout without replaying legacy x402 offers.
        const body = JSON.parse(cached.bodyText);
        delete body.x402Version;
        delete body.accepts;
        body.protocol = "mpp";
        cached.bodyText = JSON.stringify(body, null, 2);
        return cached;
      }
    } catch {
      // fall through
    }
  }
  return mppMemoryOpen.get(openKey) ?? null;
}

async function saveOpenMppIntent(env: GatewayEnv, openKey: string, rec: MppOpenIntentCache): Promise<void> {
  mppMemoryOpen.set(openKey, rec);
  if (env.HOLOSOL_TELEMETRY_KV) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(openKey, JSON.stringify(rec), { expirationTtl: MPP_OPEN_TTL_SECS })
      .catch(() => {});
  }
}

async function clearOpenMppIntent(env: GatewayEnv, openKey: string): Promise<void> {
  mppMemoryOpen.delete(openKey);
  await kvDeleteOrTombstone(env, openKey);
}

async function recordUnpaidMppIntent(env: GatewayEnv, entry: MppUnpaidEntry): Promise<void> {
  mppMemoryUnpaid.set(entry.piId, entry);
  if (!env.HOLOSOL_TELEMETRY_KV) return;
  await env.HOLOSOL_TELEMETRY_KV
    .put(MPP_UNPAID_KV_PREFIX + entry.piId, JSON.stringify(entry), { expirationTtl: 86_400 })
    .catch(() => {});
  try {
    const raw = await env.HOLOSOL_TELEMETRY_KV.get(MPP_UNPAID_INDEX_KV_KEY);
    const list: MppUnpaidEntry[] = raw ? (JSON.parse(raw) as MppUnpaidEntry[]) : [];
    const filtered = Array.isArray(list) ? list.filter((e) => e && e.piId !== entry.piId) : [];
    filtered.push(entry);
    const trimmed = filtered.slice(-200);
    await env.HOLOSOL_TELEMETRY_KV.put(MPP_UNPAID_INDEX_KV_KEY, JSON.stringify(trimmed), { expirationTtl: 86_400 });
  } catch {
    // best-effort index update
  }
}

async function clearUnpaidMppIntent(env: GatewayEnv, piId: string): Promise<void> {
  mppMemoryUnpaid.delete(piId);
  if (!env.HOLOSOL_TELEMETRY_KV) return;
  await kvDeleteOrTombstone(env, MPP_UNPAID_KV_PREFIX + piId);
  try {
    const raw = await env.HOLOSOL_TELEMETRY_KV.get(MPP_UNPAID_INDEX_KV_KEY);
    if (raw) {
      const list = JSON.parse(raw) as MppUnpaidEntry[];
      if (Array.isArray(list)) {
        const next = list.filter((e) => e && e.piId !== piId);
        await env.HOLOSOL_TELEMETRY_KV.put(MPP_UNPAID_INDEX_KV_KEY, JSON.stringify(next), { expirationTtl: 86_400 });
      }
    }
  } catch {
    // best-effort index cleanup
  }
}

export async function cancelExpiredUnpaidMppIntents(
  env: GatewayEnv,
  nowMs = Date.now()
): Promise<{ checked: number; canceled: number; skippedSettled: number; failed: number }> {
  const byId = new Map<string, MppUnpaidEntry>();
  for (const [id, e] of mppMemoryUnpaid.entries()) byId.set(id, e);
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(MPP_UNPAID_INDEX_KV_KEY);
      if (raw) {
        const arr = JSON.parse(raw) as MppUnpaidEntry[];
        if (Array.isArray(arr)) {
          for (const e of arr) {
            if (e && typeof e.piId === "string" && !byId.has(e.piId)) byId.set(e.piId, e);
          }
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  let checked = 0;
  let canceled = 0;
  let skippedSettled = 0;
  let failed = 0;
  const remaining: MppUnpaidEntry[] = [];

  for (const entry of byId.values()) {
    if (nowMs - entry.createdAtMs < MPP_UNPAID_CANCEL_AGE_MS) {
      remaining.push(entry);
      continue;
    }
    checked += 1;
    const alreadySettled = await loadSettledStripePi(env, entry.piId);
    if (alreadySettled) {
      skippedSettled += 1;
      mppMemoryUnpaid.delete(entry.piId);
      await kvDeleteOrTombstone(env, MPP_UNPAID_KV_PREFIX + entry.piId);
      continue;
    }
    const piCheck = await stripeApiRequest(
      env,
      "GET",
      `/v1/payment_intents/${encodeURIComponent(entry.piId)}`,
      undefined,
      STRIPE_CRYPTO_PREVIEW_VERSION
    );
    const status = String(piCheck.data.status ?? "");
    if (piCheck.ok && (status === "succeeded" || status === "canceled")) {
      if (status === "succeeded") skippedSettled += 1;
      mppMemoryUnpaid.delete(entry.piId);
      await kvDeleteOrTombstone(env, MPP_UNPAID_KV_PREFIX + entry.piId);
      continue;
    }
    const cancelRes = await stripeApiRequest(
      env,
      "POST",
      `/v1/payment_intents/${encodeURIComponent(entry.piId)}/cancel`,
      { cancellation_reason: "abandoned" },
      STRIPE_CRYPTO_PREVIEW_VERSION
    );
    if (cancelRes.ok || cancelRes.status === 400 || cancelRes.status === 404) {
      if (cancelRes.ok) canceled += 1;
      mppMemoryUnpaid.delete(entry.piId);
      await kvDeleteOrTombstone(env, MPP_UNPAID_KV_PREFIX + entry.piId);
      if (entry.openKey) await clearOpenMppIntent(env, entry.openKey);
    } else {
      failed += 1;
      remaining.push(entry);
    }
  }

  if (env.HOLOSOL_TELEMETRY_KV && byId.size > 0) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(MPP_UNPAID_INDEX_KV_KEY, JSON.stringify(remaining.slice(-200)), { expirationTtl: 86_400 })
      .catch(() => {});
  }
  return { checked, canceled, skippedSettled, failed };
}

export function buildMppChallengeEntry(opts: {
  secret: string;
  realm: string;
  method: string;
  intent: string;
  expires: string;
  description: string;
  requestObj: Record<string, unknown>;
}): { header: string; id: string; reqB64: string } {
  const reqB64 = encodeB64UrlJson(opts.requestObj);
  const id = hmacSha256B64UrlSync(
    opts.secret,
    [opts.realm, opts.method, opts.intent, reqB64, opts.expires].join("|")
  );
  const safeDesc = opts.description.replace(/"/g, "'").slice(0, 120);
  const header = `Payment id="${id}", realm="${opts.realm}", method="${opts.method}", intent="${opts.intent}", expires="${opts.expires}", description="${safeDesc}", request="${reqB64}"`;
  return { header, id, reqB64 };
}

function extractFreshStripeDeposits(
  piData: Record<string, unknown>,
  pack: StripePackSpec
): FreshDepositAddress[] {
  const nextAction =
    piData.next_action && typeof piData.next_action === "object"
      ? (piData.next_action as Record<string, unknown>)
      : null;
  if (!nextAction) return [];
  const details = (
    nextAction.crypto_display_details ??
    nextAction.crypto_collect_deposit_details ??
    nextAction.deposit_details ??
    nextAction
  ) as Record<string, unknown>;
  const rawExp = Number(details.expires_at ?? nextAction.expires_at ?? 0);
  const expiresIso =
    Number.isFinite(rawExp) && rawExp > 1_700_000_000
      ? new Date(rawExp * 1000).toISOString()
      : new Date(Date.now() + 10 * 60_000).toISOString();
  const minAtomic = String(Math.max(10_000, Math.round(pack.usd * 1_000_000)));
  const out: FreshDepositAddress[] = [];
  const addrMap =
    details.deposit_addresses && typeof details.deposit_addresses === "object"
      ? (details.deposit_addresses as Record<string, unknown>)
      : details.networks && typeof details.networks === "object"
        ? (details.networks as Record<string, unknown>)
        : null;

  const pushChain = (chainKey: string, entry: unknown) => {
    const obj = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    const addr =
      typeof entry === "string"
        ? entry.trim()
        : typeof obj?.address === "string"
          ? obj.address.trim()
          : typeof obj?.deposit_address === "string"
            ? obj.deposit_address.trim()
            : "";
    if (!addr || addr.length < 20) return;
    const k = chainKey.toLowerCase();
    const rawAmt = typeof obj?.amount === "string" ? obj.amount : typeof obj?.amount === "number" ? String(obj.amount) : "";
    const parsedAmt = rawAmt && /^\d+$/.test(rawAmt) && Number(rawAmt) >= 10_000 ? rawAmt : minAtomic;
    if (k.includes("solana")) {
      out.push({
        method: "solana",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        address: addr,
        currency: USDC_MAINNET_MINT,
        amountAtomic: parsedAmt,
        expiresIso,
      });
    } else if (k.includes("tempo")) {
      out.push({
        method: "tempo",
        network: "eip155:4217",
        address: addr,
        currency: TEMPO_USDCE_ADDRESS,
        amountAtomic: parsedAmt,
        expiresIso,
      });
    } else if (k.includes("base")) {
      out.push({
        method: "base",
        network: "eip155:8453",
        address: addr,
        currency: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        amountAtomic: parsedAmt,
        expiresIso,
      });
    }
  };

  if (addrMap && !Array.isArray(addrMap)) {
    for (const [k, v] of Object.entries(addrMap)) pushChain(k, v);
  } else if (Array.isArray(details.deposit_addresses)) {
    for (const item of details.deposit_addresses as Array<Record<string, unknown>>) {
      if (item && typeof item === "object") pushChain(String(item.network ?? item.chain ?? ""), item);
    }
  }
  if (out.length === 0 && typeof details.address === "string" && details.address.trim().length >= 20) {
    const net = String(details.network ?? "base").toLowerCase();
    pushChain(net, details);
  }
  const order: Record<string, number> = { base: 0, tempo: 1, solana: 2, crypto: 3 };
  out.sort((a, b) => (order[a.method] ?? 9) - (order[b.method] ?? 9));
  return out;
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
  /** Verified payment ID. Makes the grant repeatable: same key, credited once. */
  grantId?: string;
}): Promise<{
  sessionToken: string;
  rpcUrl: string;
  evmUrls: Record<string, string>;
  creditsGranted: number;
  creditsRemaining: number;
  ttlDays: number;
  sessionTtlSecs: number;
  alreadyGranted?: true;
}> {
  const { env, runtime, credits, usd, sourceChain, payerLabel, topUpToken, grantId } = params;
  const nowMs = params.nowMs ?? Date.now();
  const cleanTopUp = typeof topUpToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(topUpToken.trim())
    ? topUpToken.trim()
    : "";

  const grantRef = grantId ? sha256HexSync("grant:" + grantId).slice(0, 32) : "";
  // Derived from the payment, so a lost receipt or a concurrent return finds
  // the same key. The server secret keeps it unguessable from the payment ID.
  const grantToken = grantId
    ? "hs_" + sha256HexSync(`holosol-grant:v1:${env.STRIPE_SECRET_KEY ?? ""}:${grantId}`).slice(0, 32)
    : "";
  let target = cleanTopUp || grantToken;
  const result = (token: string, remaining: number, alreadyGranted: boolean) => ({
    sessionToken: token,
    ...buildSessionUrls(token, "https://holosol.xyz"),
    creditsGranted: credits,
    creditsRemaining: remaining,
    ttlDays: PREPAID_KEY_TTL_DAYS,
    sessionTtlSecs: SESSION_KV_TTL_SECS,
    ...(alreadyGranted ? { alreadyGranted: true as const } : {}),
  });

  // KV cannot decide which of two simultaneous claims is first. The payment's
  // own Durable Object does: one caller credits, the rest wait for its result.
  const lease = crypto.randomUUID();
  let atomic = grantId ? await paymentGrant(env, grantRef, { token: target, lease }) : null;
  for (let i = 0; atomic?.state === "busy" && i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    atomic = await paymentGrant(env, grantRef, { token: target, lease });
  }
  if (atomic) {
    if (atomic.state !== "done" && atomic.state !== "grant") throw new Error("Payment is being credited");
    target = atomic.token;
    if (atomic.state === "done") {
      const current = await loadSessionByToken(env, runtime, target);
      return result(target, current?.credits ?? atomic.remaining, true);
    }
  }

  if (env.FUNNEL_DO) {
    const key = target || `hs_${crypto.randomUUID().replace(/-/g, "")}`;
    const create: SessionLedgerEntry = {
      token: key, credits: 0, createdAtMs: nowMs, updatedAtMs: nowMs, sourceChain, payer: payerLabel,
      ...(key.startsWith("hs_trial_") ? { isTrial: false } : {}),
    };
    try {
      const paid = await ledgerPay(env, runtime, key, {
        ref: grantRef || crypto.randomUUID(), credits, usd, usdField: "totalDepositedUsd", create,
        derived: Boolean(grantToken) && key === grantToken,
      });
      runtime.sessions.set(key, paid.session);
      // If this fails the credit is still marked on the key, so a retry is safe.
      if (atomic) await paymentGrant(env, grantRef, { token: key, lease, remaining: paid.session.credits }).catch(() => null);
      return result(key, paid.session.credits, !paid.applied);
    } catch (error) {
      if (atomic) await paymentGrant(env, grantRef, { token: target, lease, release: true }).catch(() => null);
      throw error;
    }
  }

  try {
    let session: SessionLedgerEntry | null = null;
    let stored: SessionLedgerEntry | null = null;
    if (target) {
      if (grantId && env.HOLOSOL_TELEMETRY_KV) {
        // loadSessionByToken treats an unreadable or damaged record as "no
        // session", which here would replace an existing balance.
        const raw = await env.HOLOSOL_TELEMETRY_KV.get(SESSION_KV_PREFIX + target);
        stored = parseSessionEntry(raw);
        if (raw !== null && stored?.token !== target) throw new Error("Session record unreadable");
      }
      session = await loadSessionByToken(env, runtime, target);
      const live = stored && !(typeof stored.expiresAtMs === "number" && stored.expiresAtMs <= nowMs) ? stored : null;
      if (live && (!session || (live.updatedAtMs ?? 0) > (session.updatedAtMs ?? 0))) session = live;
    }
    // A key derived from this payment exists only because it was credited.
    const credited = (s: SessionLedgerEntry | null) =>
      Boolean(grantRef && s && (s.grantRefs?.includes(grantRef) || s.token === grantToken));
    const alreadyGranted = credited(session);
    const alreadySaved = credited(stored);
    if (session && !alreadyGranted) {
      session.credits += credits;
      session.totalDepositedUsd = Number(((session.totalDepositedUsd ?? 0) + usd).toFixed(6));
      session.updatedAtMs = nowMs;
      if (session.isTrial || session.token.startsWith("hs_trial_") || session.expiresAtMs) {
        session.isTrial = false;
        delete session.expiresAtMs;
      }
      if (grantRef) session.grantRefs = [...(session.grantRefs ?? []), grantRef].slice(-50);
    } else if (!session) {
      const token = target || `hs_${crypto.randomUUID().replace(/-/g, "")}`;
      session = {
        token,
        credits,
        totalDepositedUsd: Number(usd.toFixed(6)),
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        sourceChain,
        payer: payerLabel,
        // An expired trial key that is paid for is no longer a trial.
        ...(token.startsWith("hs_trial_") ? { isTrial: false } : {}),
        ...(grantRef ? { grantRefs: [grantRef] } : {}),
      };
    }
    // Saving a saved grant again would stamp an old balance as the newest one.
    if (!alreadySaved) {
      runtime.sessions.set(session.token, session);
      const saved = await saveSessionToKv(env, session);
      if (grantId && !saved) throw new Error("Session store unavailable");
    }
    // If this fails the credit is still marked by grantRefs, so a retry is safe.
    if (atomic) await paymentGrant(env, grantRef, { token: target, lease, remaining: session.credits }).catch(() => null);
    return result(session.token, session.credits, alreadySaved);
  } catch (error) {
    if (atomic) await paymentGrant(env, grantRef, { token: target, lease, release: true }).catch(() => null);
    throw error;
  }
}

// ============================================================================
// Stripe REST API helper (never logs or echoes STRIPE_SECRET_KEY)
// ============================================================================
async function stripeApiRequest(
  env: GatewayEnv,
  method: "GET" | "POST",
  path: string,
  formParams?: Record<string, string>,
  stripeVersion = "2025-02-24.acacia",
  idempotencyKey = ""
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
    "stripe-version": stripeVersion,
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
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
  env: GatewayEnv,
  runtime: EdgeRuntime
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
  const resolved = resolveStripePackStrict(
    {
      packId: body.packId ?? body.pack,
      usd: body.usd,
      amount: body.amount,
      amountUsd: body.amountUsd,
      priceId: body.priceId,
      price: body.price,
      quantity: body.quantity,
    },
    { allowMicro: false, requireExplicit: true }
  );
  if (!resolved.ok) {
    return new Response(
      JSON.stringify({ ok: false, error: resolved.error, allowedPacks: STRIPE_PREPAID_PACKS.map((p) => p.id) }),
      { status: 400, headers: cors }
    );
  }

  // P0 #1255/#1256: Strictly per-IP rate limit (6 / 15 min, ZERO global lockout).
  // Existing valid Holosol session holders bypass anonymous rate limit cleanly.
  const hasSession = await hasValidHolosolSession(request, body, env, runtime);
  if (!hasSession) {
    const ip = getStripeClientIp(request);
    const rl = await checkAndConsumeRateLimit(
      env,
      STRIPE_CS_RL_IP_PREFIX + sha256HexSync(ip).slice(0, 20),
      STRIPE_CS_RL_IP_LIMIT,
      STRIPE_CS_RL_IP_WINDOW_SECS
    );
    if (!rl.allowed) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Too many checkout sessions created from this IP; please retry shortly.",
          retryAfterSecs: rl.retryAfterSecs,
        }),
        { status: 429, headers: { ...cors, "retry-after": String(rl.retryAfterSecs) } }
      );
    }
  }

  const pack = resolved.pack;
  const rawQty = body.quantity;
  const qtyNum = rawQty === undefined || rawQty === null || String(rawQty).trim() === "" ? 1 : Number(rawQty);
  const quantity = Number.isInteger(qtyNum) && qtyNum >= 1 && qtyNum <= 10 ? qtyNum : 1;
  const totalUsd = Number((pack.usd * quantity).toFixed(2));
  const totalCredits = pack.credits * quantity;
  const topUpToken =
    typeof body.topUpToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(body.topUpToken.trim())
      ? body.topUpToken.trim()
      : "";
  const customerEmail =
    typeof body.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())
      ? body.email.trim().slice(0, 120)
      : "";

  const expiresAtUnix = Math.floor(Date.now() / 1000) + STRIPE_CHECKOUT_EXPIRES_SECS;
  const form: Record<string, string> = {
    mode: "payment",
    "line_items[0][price]": pack.stripePriceId,
    "line_items[0][quantity]": String(quantity),
    expires_at: String(expiresAtUnix),
    success_url: "https://holosol.xyz/pricing?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: "https://holosol.xyz/pricing?canceled=1",
    "metadata[pack_id]": pack.id,
    "metadata[usd]": String(totalUsd),
    "metadata[credits]": String(totalCredits),
    "metadata[quantity]": String(quantity),
    ...(topUpToken ? { "metadata[top_up_token]": topUpToken } : {}),
    ...(customerEmail ? { customer_email: customerEmail } : {}),
  };

  const res = await stripeApiRequest(env, "POST", "/v1/checkout/sessions", form)
    .catch(() => ({ ok: false, status: 502, data: {} as Record<string, unknown> }));
  if (!res.ok || typeof res.data?.url !== "string" || !res.data.url.trim()) {
    await recordRailFunnelDelta(env, runtime, { "stripeCheckout.sessionsFailed": 1 }, request);
    return new Response(
      JSON.stringify({ ok: false, error: safeStripeErrMsg(res.data, "Stripe checkout session failed") }),
      { status: res.status >= 400 && res.status < 600 ? res.status : 502, headers: cors }
    );
  }
  await recordRailFunnelDelta(env, runtime, { "stripeCheckout.sessionsCreated": 1 }, request);
  return new Response(
    JSON.stringify({
      ok: true,
      id: res.data.id,
      url: res.data.url,
      packId: pack.id,
      quantity,
      usd: totalUsd,
      credits: totalCredits,
      unitUsd: pack.usd,
      unitCredits: pack.credits,
      ttlDays: PREPAID_KEY_TTL_DAYS,
    }),
    { status: 200, headers: cors }
  );
}

const STRIPE_CLAIM_KV_PREFIX = "stripe_cs:";

function isStoredClaim(value: unknown, sessionId: string): value is Record<string, unknown> {
  const r = value as Record<string, unknown> | null;
  return Boolean(
    r && typeof r === "object" &&
    r.stripeSessionId === sessionId &&
    typeof r.sessionToken === "string" && /^hs_[A-Za-z0-9_-]{8,80}$/.test(r.sessionToken) &&
    r.rpcUrl === buildSessionUrls(r.sessionToken, "https://holosol.xyz").rpcUrl &&
    Number.isSafeInteger(r.creditsGranted) && Number(r.creditsGranted) > 0 &&
    Number.isSafeInteger(r.creditsRemaining) && Number(r.creditsRemaining) >= 0
  );
}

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

  const refuse = (status: number, code: string, error: string) =>
    new Response(JSON.stringify({ ok: false, code, error }), { status, headers: cors });
  const paused = () =>
    refuse(503, "CLAIM_STORE_UNAVAILABLE", "Payment records are unavailable. Check again shortly. Do not pay again.");

  const kvKey = STRIPE_CLAIM_KV_PREFIX + sessionId;
  if (env.HOLOSOL_TELEMETRY_KV) {
    let existingRaw: string | null;
    try {
      existingRaw = await env.HOLOSOL_TELEMETRY_KV.get(kvKey);
    } catch {
      // Unknown is not unclaimed. Issuing here would pay out twice.
      return paused();
    }
    if (existingRaw) {
      let saved: unknown = null;
      try { saved = JSON.parse(existingRaw); } catch { /* refused below */ }
      if (!isStoredClaim(saved, sessionId)) {
        return refuse(503, "RECEIPT_UNREADABLE", "This payment was already claimed but its receipt needs support. Do not pay again.");
      }
      return new Response(
        JSON.stringify({ ...saved, ok: true, idempotent: true }),
        { status: 200, headers: cors }
      );
    }
  }

  const res = await stripeApiRequest(env, "GET", `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`)
    .catch(() => null);
  if (!res) return refuse(502, "PROVIDER_UNAVAILABLE", "Stripe did not respond. Check again. Do not pay again.");
  if (!res.ok) {
    return new Response(
      JSON.stringify({ ok: false, error: safeStripeErrMsg(res.data, "Unable to retrieve Stripe session") }),
      { status: res.status === 404 ? 404 : 502, headers: cors }
    );
  }

  const payStatus = String(res.data.payment_status ?? "");
  if (
    res.data.id !== sessionId ||
    res.data.livemode !== sessionId.startsWith("cs_live_") ||
    (payStatus === "paid" && res.data.status !== "complete")
  ) {
    return refuse(502, "PROVIDER_CONTRADICTION", "Stripe returned conflicting payment details. Check again. Do not pay again.");
  }
  if (payStatus !== "paid") {
    return new Response(
      JSON.stringify({ ok: false, error: "Stripe checkout session not paid", paymentStatus: payStatus }),
      { status: 402, headers: cors }
    );
  }
  const currency = String(res.data.currency ?? "").trim().toLowerCase();
  if (currency !== "usd") {
    return new Response(
      JSON.stringify({ ok: false, error: `Unsupported Stripe session currency (${currency || "missing"})` }),
      { status: 402, headers: cors }
    );
  }
  const amountCents = Number(res.data.amount_total);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return new Response(
      JSON.stringify({ ok: false, error: "Invalid Stripe session amount_total" }),
      { status: 402, headers: cors }
    );
  }

  // P0 #1248: Derive credits STRICTLY from Stripe's server-side verified amount_total (USD cents).
  // NEVER trust query params, request body, or metadata.credits/metadata.usd!
  const paidUsd = Number((amountCents / 100).toFixed(2));
  const credits = creditsFromVerifiedUsdCents(amountCents);
  const matchedPack = MPP_ALL_PACKS.find((p) => p.cents === amountCents);
  const meta = (res.data.metadata && typeof res.data.metadata === "object"
    ? (res.data.metadata as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  const grant = await mintPrepaidSessionKey({
    env,
    runtime,
    credits,
    usd: paidUsd,
    sourceChain: "stripe",
    payerLabel: `stripe:${sessionId.slice(0, 18)}`,
    topUpToken: typeof meta.top_up_token === "string" ? meta.top_up_token : undefined,
    grantId: "stripe:" + sessionId,
  }).catch(() => null);
  if (!grant) return paused();
  const { alreadyGranted, ...minted } = grant;
  if (!alreadyGranted) {
    await recordTrialConversionIfApplicable(env, runtime, {
      topUpToken: typeof meta.top_up_token === "string" ? meta.top_up_token : undefined,
      request,
    });
    await recordRailFunnelDelta(
      env,
      runtime,
      {
        "stripeCheckout.sessionsClaimed": 1,
        "stripeCheckout.usdSettled": paidUsd,
        "stripeCheckout.creditsMinted": credits,
      },
      request
    );
  }

  const receipt = {
    ...minted,
    paidUsd,
    amountCents,
    currency: "usd",
    packId: matchedPack?.id ?? "custom",
    stripeSessionId: sessionId,
  };

  if (env.HOLOSOL_TELEMETRY_KV) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(kvKey, JSON.stringify(receipt), { expirationTtl: SESSION_KV_TTL_SECS })
      .catch(() => {});
  }

  return new Response(
    JSON.stringify({ ok: true, idempotent: Boolean(alreadyGranted), ...receipt }),
    { status: 200, headers: cors }
  );
}

// ============================================================================
// 2. GET / POST /api/mpp/pack (Fresh per-challenge Stripe PaymentIntent deposit + SPT)
// STRICT P0 (#1223 / #1229):
// - Creates a fresh Stripe PaymentIntent (mode: "deposit") BEFORE returning 402.
// - NEVER emits static cda_* addresses.
// - Verifies GET /v1/payment_intents/<pi_id> status === "succeeded" + idempotent KV lock.
// ============================================================================
const MPP_CHALLENGE_KV_PREFIX = "mpp_ch:";
const STRIPE_PI_KV_PREFIX = "stripe_pi:";

async function saveMppChallenge(env: GatewayEnv, rec: MppChallengeRecord): Promise<void> {
  mppMemoryChallenges.set(rec.challengeId, rec);
  if (env.HOLOSOL_TELEMETRY_KV) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(MPP_CHALLENGE_KV_PREFIX + rec.challengeId, JSON.stringify(rec), { expirationTtl: 3600 })
      .catch(() => {});
  }
}

async function loadMppChallenge(env: GatewayEnv, challengeId: string): Promise<MppChallengeRecord | null> {
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(MPP_CHALLENGE_KV_PREFIX + challengeId);
      if (raw) return JSON.parse(raw) as MppChallengeRecord;
    } catch {
      // fall through
    }
  }
  return mppMemoryChallenges.get(challengeId) ?? null;
}

async function loadSettledStripePi(
  env: GatewayEnv,
  piId: string
): Promise<{ receiptHeader: string; body: Record<string, unknown> } | null> {
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(STRIPE_PI_KV_PREFIX + piId);
      if (raw) return JSON.parse(raw) as { receiptHeader: string; body: Record<string, unknown> };
    } catch {
      // fall through
    }
  }
  return mppMemorySettled.get(piId) ?? null;
}

async function saveSettledStripePi(
  env: GatewayEnv,
  piId: string,
  payload: { receiptHeader: string; body: Record<string, unknown> }
): Promise<void> {
  mppMemorySettled.set(piId, payload);
  if (env.HOLOSOL_TELEMETRY_KV) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(STRIPE_PI_KV_PREFIX + piId, JSON.stringify(payload), { expirationTtl: SESSION_KV_TTL_SECS })
      .catch(() => {});
  }
}

type CardResult =
  | { ok: true; piId: string; cents: number }
  | { ok: false; status: number; code: string; error: string; piId?: string };

/**
 * Each new purchase stores a record, so one address may only start so many.
 * Following up a purchase that already started is never limited.
 */
async function mayStartCard(request: Request, env: GatewayEnv, purchaseId: string): Promise<{ allowed: boolean; retryAfterSecs: number }> {
  let known;
  try {
    known = await cardCharge(env, purchaseId, { op: "peek" });
  } catch {
    // It may have started, so do not say that nothing was charged. The next step
    // needs the same record, and refuses without charging.
    return { allowed: true, retryAfterSecs: 0 };
  }
  if (known && known.state !== "none") return { allowed: true, retryAfterSecs: 0 };
  // One IPv6 customer has many addresses, so count the whole network.
  return checkAndConsumeRateLimit(
    env, CARD_RL_IP_PREFIX + sha256HexSync(normalizeTrialClientIp(getStripeClientIp(request))).slice(0, 20), CARD_RL_IP_LIMIT, CARD_RL_IP_WINDOW_SECS
  );
}

/**
 * Charges one purchase to one card token, once. The purchase is recorded before
 * the card is charged, so a lost reply is followed up and never charged again.
 */
async function chargeCard(
  env: GatewayEnv, purchaseId: string, by: string, cents: number, form: Record<string, string>
): Promise<CardResult> {
  if (!env.STRIPE_SECRET_KEY?.trim()) {
    return { ok: false, status: 503, code: "stripe_unavailable", error: "Card payments are unavailable. Nothing was charged." };
  }
  let known;
  try {
    known = await cardCharge(env, purchaseId, { op: "begin", by });
  } catch {
    return { ok: false, status: 503, code: "payment_records_unavailable", error: "Payment records are unavailable. This attempt did not charge your card. Send the same request again." };
  }
  if (known?.state === "other") {
    return { ok: false, status: 409, code: "payment_in_progress", error: "A payment for this purchase already started with another card token. Send that same request again." };
  }
  if (known?.state === "cancelled") {
    return { ok: false, status: 409, code: "session_canceled", error: "Canceled session cannot be completed" };
  }
  if (known?.state === "stale") {
    return { ok: false, status: 409, code: "payment_unconfirmed", error: "An earlier payment for this purchase was never confirmed. Contact support before paying again." };
  }
  const note = (op: Parameters<typeof cardCharge>[2]) => cardCharge(env, purchaseId, op).catch(() => null);
  const res = await (known?.piId
    ? stripeApiRequest(env, "GET", `/v1/payment_intents/${encodeURIComponent(known.piId)}`)
    : stripeApiRequest(env, "POST", "/v1/payment_intents", {
        amount: String(cents),
        currency: "usd",
        confirm: "true",
        "automatic_payment_methods[enabled]": "true",
        "automatic_payment_methods[allow_redirects]": "never",
        "payment_method_data[type]": "card",
        // Lets support find a charge whose reply was lost.
        "metadata[holosol_purchase]": purchaseId,
        ...form,
      }, undefined, `holosol:${purchaseId}:${by}`)
  ).catch(() => null);
  const pi = res?.data ?? {};
  const piId = known?.piId ?? (typeof pi.id === "string" ? pi.id : "");
  const got = Number(pi.amount_received);
  if (res?.ok && piId && pi.status === "succeeded") {
    await note({ op: "result", by, piId, paid: true });
    if (String(pi.currency ?? "").toLowerCase() === "usd" && Number.isInteger(got) && got >= cents) return { ok: true, piId, cents: got };
    return { ok: false, status: 402, code: "stripe_payment_failed", error: "The payment does not match this purchase. Contact support.", piId };
  }
  const refusal = (pi.error as { type?: unknown } | undefined)?.type;
  // 401 and 403 are about our account, so they say nothing about an earlier charge.
  const declined = res?.ok
    ? ["requires_payment_method", "requires_action", "requires_confirmation", "canceled"].includes(String(pi.status))
    : Boolean(res && !known?.piId && res.status >= 400 && res.status < 500 && ![401, 403, 408, 409, 429].includes(res.status) && refusal !== "idempotency_error");
  if (declined) {
    await note({ op: "declined", by });
    return { ok: false, status: 402, code: "stripe_payment_failed", error: safeStripeErrMsg(pi, "Stripe card payment failed") };
  }
  if (piId && !known?.piId) await note({ op: "result", by, piId, paid: false });
  return {
    ok: false, status: 503, code: "payment_unconfirmed", ...(piId ? { piId } : {}),
    error: "We could not confirm whether the card was charged. Send this same request again. It will not charge you twice.",
  };
}

export async function handleMppPackRequest(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime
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
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "WWW-Authenticate, Payment-Receipt, X-Mpp-Intent-Reused, Retry-After",
    "cache-control": "no-store",
  };

  const secret = env.MPP_SECRET_KEY?.trim() || "holosol-mpp-public-stateless-v1";
  const profileId = env.STRIPE_PROFILE_ID || DEFAULT_STRIPE_PROFILE_ID;

  // Retry path: Authorization: Payment <b64url>
  // P0 #1248: NEVER trust client-supplied pack/credits/query params on claim!
  // Handle Authorization: Payment FIRST and derive credits strictly from Stripe's verified amount_received!
  const authHdr = request.headers.get("authorization") ?? "";
  if (/^Payment\b/i.test(authHdr)) {
    const mppMatch = authHdr.match(/^Payment\s+([A-Za-z0-9\-_]+=*)$/i);
    if (!mppMatch) {
      return new Response(
        JSON.stringify({ ok: false, error: "Malformed Authorization: Payment credential" }),
        { status: 402, headers: baseHeaders }
      );
    }
    const cred = decodeB64UrlJson<{
      challenge?: { id?: string; method?: string; intent?: string; realm?: string; request?: string; expires?: string };
      payload?: { spt?: string; shared_payment_granted_token?: string; token?: string; txHash?: string; txSig?: string };
    }>(mppMatch[1]);
    if (!cred || !cred.challenge || !cred.payload) {
      return new Response(
        JSON.stringify({ ok: false, error: "Malformed MPP Payment credential payload" }),
        { status: 402, headers: baseHeaders }
      );
    }
    const ch = cred.challenge;
    const method = String(ch.method ?? "").toLowerCase();
    if (!ch.id || !ch.request || !ch.expires) {
      return new Response(
        JSON.stringify({ ok: false, error: "Incomplete MPP challenge fields" }),
        { status: 402, headers: baseHeaders }
      );
    }
    const expectedId = hmacSha256B64UrlSync(
      secret,
      [ch.realm || "holosol.xyz", method, ch.intent || "charge", ch.request, ch.expires].join("|")
    );
    if (ch.id !== expectedId) {
      return new Response(
        JSON.stringify({ ok: false, error: "Invalid MPP challenge HMAC" }),
        { status: 402, headers: baseHeaders }
      );
    }
    const cardToken = String(cred.payload.spt ?? cred.payload.shared_payment_granted_token ?? cred.payload.token ?? "").trim();
    const cardChargeId = (cents: number) => `spt_${sha256HexSync(`${cents}:${cardToken}`).slice(0, 24)}`;
    // A payment started under this offer is still honoured after it ends.
    const started = async () => {
      if (method !== "stripe" || !cardToken) return false;
      const id = cardChargeId(Number(decodeB64UrlJson<{ amount?: string }>(ch.request ?? "")?.amount ?? 0));
      const card = await cardCharge(env, id, { op: "peek" });
      return card?.state === "charging" || card?.state === "paid" || Boolean(await loadSettledStripePi(env, id));
    };
    const endsAt = Date.parse(ch.expires);
    let usable = endsAt >= Date.now();
    if (!usable && Number.isFinite(endsAt)) {
      try {
        usable = await started();
      } catch {
        return new Response(
          JSON.stringify({ ok: false, code: "payment_records_unavailable", error: "Payment records are unavailable. Send this same request again." }),
          { status: 503, headers: { ...baseHeaders, "retry-after": "5" } }
        );
      }
    }
    if (!usable) {
      return new Response(
        JSON.stringify({ ok: false, error: "Expired MPP challenge" }),
        { status: 402, headers: baseHeaders }
      );
    }

    // Path A: Stripe SPT (>= $0.50 packs; amount strictly from HMAC-signed challenge.request & verified PI!)
    if (method === "stripe") {
      const signedReq = decodeB64UrlJson<{ amount?: string; currency?: string }>(ch.request);
      const signedCents = Number(signedReq?.amount ?? 0);
      const signedCur = String(signedReq?.currency ?? "").trim().toLowerCase();
      if (signedCur !== "usd" || !Number.isInteger(signedCents) || signedCents < 50) {
        return new Response(
          JSON.stringify({ ok: false, error: "Invalid signed Stripe SPT challenge amount/currency" }),
          { status: 402, headers: baseHeaders }
        );
      }
      const spt = cardToken;
      if (!spt || spt.length < 8) {
        return new Response(
          JSON.stringify({ ok: false, error: "Missing Stripe shared_payment_granted_token (spt)" }),
          { status: 402, headers: baseHeaders }
        );
      }
      const idempKey = cardChargeId(signedCents);
      const existing = await loadSettledStripePi(env, idempKey);
      if (existing) {
        return new Response(JSON.stringify({ ...existing.body, idempotent: true }), {
          status: 200,
          headers: { ...baseHeaders, "payment-receipt": existing.receiptHeader },
        });
      }
      const start = await mayStartCard(request, env, idempKey);
      if (!start.allowed) {
        return new Response(
          JSON.stringify({ ok: false, code: "rate_limited", error: "Too many card payments from this address. Nothing was charged. Retry shortly.", retryAfterSecs: start.retryAfterSecs }),
          { status: 429, headers: { ...baseHeaders, "retry-after": String(start.retryAfterSecs) } }
        );
      }
      const charge = await chargeCard(env, idempKey, "spt", signedCents, {
        "payment_method_data[shared_payment_granted_token]": spt,
      });
      if (!charge.ok) {
        return new Response(
          JSON.stringify({ ok: false, code: charge.code, error: charge.error, ...(charge.piId ? { paymentIntentId: charge.piId } : {}) }),
          { status: charge.status, headers: { ...baseHeaders, ...(charge.status === 503 ? { "retry-after": "5" } : {}) } }
        );
      }
      const { piId, cents: verifiedCents } = charge;
      const verifiedUsd = Number((verifiedCents / 100).toFixed(2));
      const verifiedCredits = creditsFromVerifiedUsdCents(verifiedCents);
      const matchedPack = MPP_ALL_PACKS.find((p) => p.cents === verifiedCents);
      const grant = await mintPrepaidSessionKey({
        env,
        runtime,
        credits: verifiedCredits,
        usd: verifiedUsd,
        sourceChain: "mpp-stripe",
        payerLabel: `mpp:${piId}`,
        topUpToken: typeof body.topUpToken === "string" ? body.topUpToken : undefined,
        grantId: "mpp:" + piId,
      }).catch(() => null);
      if (!grant) {
        return new Response(
          JSON.stringify({ ok: false, code: "CLAIM_STORE_UNAVAILABLE", error: "Your card was charged, but the credits could not be saved. Send this same request again. It will not charge you twice.", paymentIntentId: piId }),
          { status: 503, headers: { ...baseHeaders, "retry-after": "5" } }
        );
      }
      const { alreadyGranted, ...minted } = grant;
      const receiptObj = {
        status: "success",
        method: "stripe",
        reference: piId,
        timestamp: new Date().toISOString(),
        amount: String(verifiedCents),
        currency: "usd",
      };
      const receiptHeader = encodeB64UrlJson(receiptObj);
      const outBody = {
        ok: true,
        protocol: "mpp",
        packId: matchedPack?.id ?? "custom",
        amountCents: verifiedCents,
        paymentIntentId: piId,
        receipt: receiptObj,
        ...minted,
      };
      await saveSettledStripePi(env, idempKey, { receiptHeader, body: outBody });
      await saveSettledStripePi(env, piId, { receiptHeader, body: outBody });
      if (!alreadyGranted) await recordRailFunnelDelta(
        env,
        runtime,
        {
          "mpp.settlementsSucceeded": 1,
          "mpp.usdSettled": verifiedUsd,
          "mpp.creditsMinted": verifiedCredits,
        },
        request
      );
      return new Response(JSON.stringify(outBody), {
        status: 200,
        headers: { ...baseHeaders, "payment-receipt": receiptHeader },
      });
    }

    // Path B: Fresh Stripe Deposit-Mode PaymentIntent verification (solana / tempo / base)
    if (method === "solana" || method === "tempo" || method === "base" || method === "crypto") {
      const rec = await loadMppChallenge(env, ch.id);
      if (!rec) {
        return new Response(
          JSON.stringify({ ok: false, error: "Unknown or expired MPP deposit challenge" }),
          { status: 402, headers: baseHeaders }
        );
      }
      const existing = await loadSettledStripePi(env, rec.paymentIntentId);
      if (existing) {
        return new Response(JSON.stringify({ ...existing.body, idempotent: true }), {
          status: 200,
          headers: { ...baseHeaders, "payment-receipt": existing.receiptHeader },
        });
      }
      const piCheck = await stripeApiRequest(
        env,
        "GET",
        `/v1/payment_intents/${encodeURIComponent(rec.paymentIntentId)}`,
        undefined,
        STRIPE_CRYPTO_PREVIEW_VERSION
      );
      if (!piCheck.ok) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: safeStripeErrMsg(piCheck.data, "Unable to verify Stripe PaymentIntent"),
            paymentIntentId: rec.paymentIntentId,
          }),
          { status: 402, headers: baseHeaders }
        );
      }
      const piStatus = String(piCheck.data.status ?? "");
      const piCur = String(piCheck.data.currency ?? "").trim().toLowerCase();
      // STRICT P0 #1248: MUST read amount_received directly (no fallback to expected amount or client params!)
      const amtReceived = Number(piCheck.data.amount_received);
      if (
        piStatus !== "succeeded" ||
        piCur !== "usd" ||
        !Number.isInteger(amtReceived) ||
        amtReceived <= 0 ||
        amtReceived < rec.cents
      ) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: `Stripe PaymentIntent not verified paid (status=${piStatus}, currency=${piCur || "missing"}, amount_received=${Number.isFinite(amtReceived) ? amtReceived : 0})`,
            paymentIntentId: rec.paymentIntentId,
            status: piStatus,
          }),
          { status: 402, headers: baseHeaders }
        );
      }
      const verifiedCents = Math.trunc(amtReceived);
      const verifiedUsd = Number((verifiedCents / 100).toFixed(2));
      const verifiedCredits = creditsFromVerifiedUsdCents(verifiedCents);
      const matchedPack = MPP_ALL_PACKS.find((p) => p.cents === verifiedCents);
      const grant = await mintPrepaidSessionKey({
        env,
        runtime,
        credits: verifiedCredits,
        usd: verifiedUsd,
        sourceChain: `mpp-${method}`,
        payerLabel: `mpp:${rec.paymentIntentId}`,
        topUpToken: typeof body.topUpToken === "string" ? body.topUpToken : undefined,
        grantId: "mpp:" + rec.paymentIntentId,
      }).catch(() => null);
      if (!grant) {
        return new Response(
          JSON.stringify({ ok: false, code: "CLAIM_STORE_UNAVAILABLE", error: "Payment records are unavailable. Retry this credential. Do not pay again.", paymentIntentId: rec.paymentIntentId }),
          { status: 503, headers: { ...baseHeaders, "retry-after": "5" } }
        );
      }
      const { alreadyGranted, ...minted } = grant;
      if (!alreadyGranted) {
        await recordTrialConversionIfApplicable(env, runtime, {
          topUpToken: typeof body.topUpToken === "string" ? body.topUpToken : undefined,
          request,
        });
        await recordRailFunnelDelta(
          env,
          runtime,
          {
            "mpp.settlementsSucceeded": 1,
            "mpp.usdSettled": verifiedUsd,
            "mpp.creditsMinted": verifiedCredits,
          },
          request
        );
      }
      const receiptObj = {
        status: "success",
        method,
        reference: rec.paymentIntentId,
        timestamp: new Date().toISOString(),
        amount: String(Math.round(verifiedUsd * 1_000_000)),
        currency:
          method === "base"
            ? BASE_USDC_ADDRESS
            : method === "tempo"
              ? TEMPO_USDCE_ADDRESS
              : USDC_MAINNET_MINT,
      };
      const receiptHeader = encodeB64UrlJson(receiptObj);
      const outBody = {
        ok: true,
        protocol: "mpp",
        packId: matchedPack?.id ?? "custom",
        amountCents: verifiedCents,
        paymentIntentId: rec.paymentIntentId,
        receipt: receiptObj,
        ...minted,
      };
      await saveSettledStripePi(env, rec.paymentIntentId, { receiptHeader, body: outBody });
      // P0 #1255/#1264/#1270: Delete open-intent reuse key + unpaid tracking and decrement caller IP's
      // unpaid count by ONLY 1 (Math.max(0, count - 1), NEVER reset to 0!) so legitimate consecutive
      // payers proceed seamlessly while unpaid flooders stay strictly bounded!
      const curIp = getStripeClientIp(request);
      const curOpenKey = MPP_OPEN_KV_PREFIX + sha256HexSync(`${curIp}|${rec.packId}`).slice(0, 24);
      if (rec.openKey) await clearOpenMppIntent(env, rec.openKey);
      if (curOpenKey !== rec.openKey) await clearOpenMppIntent(env, curOpenKey);
      await clearUnpaidMppIntent(env, rec.paymentIntentId);
      await decrementRateLimitByOne(env, MPP_RL_IP_PREFIX + sha256HexSync(curIp).slice(0, 20));
      return new Response(JSON.stringify(outBody), {
        status: 200,
        headers: { ...baseHeaders, "payment-receipt": receiptHeader },
      });
    }

    return new Response(
      JSON.stringify({ ok: false, error: `Unsupported MPP method '${method}'` }),
      { status: 402, headers: baseHeaders }
    );
  }

  // Legacy x402 clients may retry an old offer. Never start a new Stripe
  // deposit or consume a rate-limit slot for an unsupported credential.
  if (request.headers.has(HEADER_PAYMENT_SIGNATURE) || request.headers.has("x-payment")) {
    return Response.json({
      ok: false,
      protocol: "mpp",
      error: "This endpoint accepts only MPP Authorization: Payment. Use /rpc or /evm/{chain} for x402 calls. For an existing direct treasury transfer, use /x402/claim.",
      code: "unsupported_payment_protocol",
    }, { status: 400, headers: baseHeaders });
  }

  const resolved = resolveStripePackStrict(
    {
      packId: body.packId ?? body.pack ?? url.searchParams.get("pack") ?? url.searchParams.get("packId"),
      usd: body.usd ?? url.searchParams.get("usd"),
      amount: body.amount ?? url.searchParams.get("amount"),
      amountUsd: body.amountUsd ?? url.searchParams.get("amountUsd"),
      priceId: body.priceId,
      price: body.price,
      quantity: body.quantity,
    },
    { allowMicro: true, requireExplicit: true }
  );
  if (!resolved.ok) {
    return new Response(
      JSON.stringify({ ok: false, error: resolved.error, allowedPacks: MPP_ALL_PACKS.map((p) => p.id) }),
      { status: 400, headers: baseHeaders }
    );
  }
  const pack = resolved.pack;
  const nowMs = Date.now();
  const clientIp = getStripeClientIp(request);
  const openKey = MPP_OPEN_KV_PREFIX + sha256HexSync(`${clientIp}|${pack.id}`).slice(0, 24);

  // P0 #1255/#1268: Strongly-consistent Stripe source-of-truth check BEFORE reusing ANY cached open intent!
  // Cloudflare KV deletes are eventually consistent (~60s), so NEVER reuse a cached deposit address
  // without confirming live via Stripe GET /v1/payment_intents/:id that status === "requires_action" && amount_received === 0.
  let justPaidPriorIntent = false;
  const openCached = await loadOpenMppIntent(env, openKey);
  if (openCached && openCached.expiresAtMs > nowMs + 30_000) {
    const alreadySettled = await loadSettledStripePi(env, openCached.paymentIntentId);
    if (alreadySettled) {
      justPaidPriorIntent = true;
      await clearOpenMppIntent(env, openKey);
    } else {
      const piLive = await stripeApiRequest(
        env,
        "GET",
        `/v1/payment_intents/${encodeURIComponent(openCached.paymentIntentId)}`,
        undefined,
        STRIPE_CRYPTO_PREVIEW_VERSION
      );
      const liveStatus = String(piLive.data.status ?? "");
      const liveAmtReceived = Number(piLive.data.amount_received ?? 0);
      if (piLive.ok && liveStatus === "requires_action" && Number.isFinite(liveAmtReceived) && liveAmtReceived === 0) {
        await recordRailFunnelDelta(
          env,
          runtime,
          {
            "mpp.challengesIssued": 1,
            "mpp.intentsReused": 1,
          },
          request
        );
        return new Response(openCached.bodyText, {
          status: 402,
          headers: {
            ...baseHeaders,
            "www-authenticate": openCached.wwwAuth,
            "x-mpp-intent-reused": "1",
          },
        });
      }
      if (
        piLive.ok &&
        (liveStatus === "succeeded" || liveStatus === "processing" || (Number.isFinite(liveAmtReceived) && liveAmtReceived > 0))
      ) {
        justPaidPriorIntent = true;
      }
      await clearOpenMppIntent(env, openKey);
    }
  }

  // P0 #1255/#1256/#1268: Per-IP (3 / 15m) + anonymous global (30 / 5m) rate limits on fresh PI creation.
  // Callers presenting a valid existing Holosol session key OR whose prior intent was just verified paid
  // bypass anonymous rate limits cleanly (eliminating any KV-delete propagation lag on consecutive payments!).
  const hasSession = justPaidPriorIntent || (await hasValidHolosolSession(request, body, env, runtime));
  if (!hasSession) {
    const ipRl = await checkAndConsumeRateLimit(
      env,
      MPP_RL_IP_PREFIX + sha256HexSync(clientIp).slice(0, 20),
      MPP_RL_IP_LIMIT,
      MPP_RL_IP_WINDOW_SECS,
      nowMs
    );
    if (!ipRl.allowed) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Too many MPP deposit intents requested from this IP; reuse your open challenge or retry later.",
          retryAfterSecs: ipRl.retryAfterSecs,
        }),
        { status: 429, headers: { ...baseHeaders, "retry-after": String(ipRl.retryAfterSecs) } }
      );
    }
    const globalRl = await checkAndConsumeRateLimit(
      env,
      MPP_RL_GLOBAL_KEY,
      MPP_RL_GLOBAL_LIMIT,
      MPP_RL_GLOBAL_WINDOW_SECS,
      nowMs
    );
    if (!globalRl.allowed) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Anonymous MPP deposit creation temporarily rate-limited; use /api/stripe/checkout or an existing /s/<token> session.",
          retryAfterSecs: globalRl.retryAfterSecs,
        }),
        { status: 429, headers: { ...baseHeaders, "retry-after": String(globalRl.retryAfterSecs) } }
      );
    }
  }

  // Unpaid GET/POST /api/mpp/pack -> Create & confirm fresh Stripe PaymentIntent (mode: "deposit") FIRST!
  // #1260 Solana ATA rent economics: Stripe fresh Solana deposit addresses do NOT pre-create a USDC ATA
  // (~0.00204 SOL rent on top of payment). Order Base & Tempo FIRST, and only include Solana on >= $5 packs!
  const includeSolanaDeposit = pack.cents >= 500;
  const depositForm: Record<string, string> = {
    amount: String(pack.cents),
    currency: "usd",
    confirm: "true",
    "payment_method_types[0]": "crypto",
    "payment_method_data[type]": "crypto",
    "payment_method_options[crypto][mode]": "deposit",
    "payment_method_options[crypto][deposit_options][networks][0]": "base",
    "payment_method_options[crypto][deposit_options][networks][1]": "tempo",
    ...(includeSolanaDeposit
      ? { "payment_method_options[crypto][deposit_options][networks][2]": "solana" }
      : {}),
    "metadata[mpp_pack_id]": pack.id,
    "metadata[credits]": String(pack.credits),
  };
  const depositPiRes = await stripeApiRequest(
    env,
    "POST",
    "/v1/payment_intents",
    depositForm,
    STRIPE_CRYPTO_PREVIEW_VERSION
  );

  const challengeParts: string[] = [];
  const issuedDeposits: Array<{ method: string; network: string; address: string; amountAtomic: string; expires: string; challengeId: string; ataRentNotice?: string }> = [];
  let stripeDepositError: string | null = null;
  let paymentIntentId: string | null = null;
  let minDepositExpMs = nowMs + 10 * 60_000;

  if (depositPiRes.ok && typeof depositPiRes.data.id === "string") {
    paymentIntentId = depositPiRes.data.id;
    const rawDeposits = extractFreshStripeDeposits(depositPiRes.data, pack);
    const deposits = includeSolanaDeposit ? rawDeposits : rawDeposits.filter((d) => d.method !== "solana");
    for (const dep of deposits) {
      const depExpMs = Date.parse(dep.expiresIso);
      if (Number.isFinite(depExpMs) && depExpMs < minDepositExpMs) minDepositExpMs = depExpMs;
      const solRentNote =
        dep.method === "solana"
          ? "Fresh Stripe Solana deposit address requires ~0.00204 SOL one-time USDC ATA rent; Base/Tempo have $0 rent."
          : undefined;
      const built = buildMppChallengeEntry({
        secret,
        realm: "holosol.xyz",
        method: dep.method,
        intent: "charge",
        expires: dep.expiresIso,
        description:
          dep.method === "solana"
            ? `${pack.name} via solana deposit (buyer pays ~0.00204 SOL ATA rent; Base/Tempo $0 rent)`
            : `${pack.name} via ${dep.method} deposit`,
        requestObj: {
          amount: dep.amountAtomic,
          currency: dep.currency,
          recipient: dep.address,
          methodDetails: {
            network: dep.network,
            paymentIntentId,
            stripeProfileId: profileId,
            packId: pack.id,
            credits: pack.credits,
            ...(solRentNote ? { ataRentLamportsApprox: 2039280, ataRentNotice: solRentNote } : {}),
          },
        },
      });
      await saveMppChallenge(env, {
        challengeId: built.id,
        paymentIntentId,
        packId: pack.id,
        credits: pack.credits,
        usd: pack.usd,
        cents: pack.cents,
        method: dep.method,
        depositAddress: dep.address,
        expiresAt: dep.expiresIso,
        openKey,
      });
      challengeParts.push(built.header);
      issuedDeposits.push({
        method: dep.method,
        network: dep.network,
        address: dep.address,
        amountAtomic: dep.amountAtomic,
        expires: dep.expiresIso,
        challengeId: built.id,
        ...(solRentNote ? { ataRentNotice: solRentNote } : {}),
      });
    }
    if (deposits.length > 0) {
      await recordUnpaidMppIntent(env, { piId: paymentIntentId, createdAtMs: nowMs, openKey });
    } else {
      const naKeys =
        depositPiRes.data.next_action && typeof depositPiRes.data.next_action === "object"
          ? Object.keys(depositPiRes.data.next_action as Record<string, unknown>).join(",")
          : "none";
      stripeDepositError = `Stripe PaymentIntent created without next_action deposit addresses (keys=${naKeys}, fail-closed)`;
    }
  } else {
    stripeDepositError = safeStripeErrMsg(
      depositPiRes.data,
      `Stripe crypto deposit PaymentIntent failed (HTTP ${depositPiRes.status})`
    );
  }

  // Also include Stripe SPT challenge when pack >= $0.50 (appended after Base/Tempo deposit rails)
  if (pack.cents >= 50) {
    const sptExp = new Date(Date.now() + 10 * 60_000).toISOString();
    const sptChallenge = buildMppChallengeEntry({
      secret,
      realm: "holosol.xyz",
      method: "stripe",
      intent: "charge",
      expires: sptExp,
      description: `${pack.name} via Stripe SPT`,
      requestObj: {
        amount: String(pack.cents),
        currency: "usd",
        methodDetails: {
          networkId: "stripe",
          businessProfile: profileId,
          paymentMethodTypes: ["card", "link", "crypto"],
          packId: pack.id,
          credits: pack.credits,
        },
      },
    });
    challengeParts.push(sptChallenge.header);
  }

  // FAIL-CLOSED: if neither a fresh Stripe deposit address nor SPT is available, return 503 cleanly!
  if (challengeParts.length === 0) {
    return new Response(
      JSON.stringify(
        {
          ok: false,
          protocol: "mpp",
          error: stripeDepositError || "Fresh Stripe deposit PaymentIntent unavailable (fail-closed)",
          selectedPack: pack,
          paymentIntentId,
          stripeCheckoutEndpoint: "https://holosol.xyz/api/stripe/checkout",
        },
        null,
        2
      ),
      { status: 503, headers: baseHeaders }
    );
  }

  const wwwAuth = challengeParts.join(", ");

  const bodyText = JSON.stringify(
    {
      ok: false,
      protocol: "mpp",
      error: `Payment Required: ${pack.label} ($${pack.usd} = ${pack.credits.toLocaleString()} credits, 365d TTL)`,
      selectedPack: pack,
      paymentIntentId,
      deposits: issuedDeposits,
      ...(stripeDepositError ? { stripeDepositError } : {}),
      mpp: {
        spec: "draft-ryan-httpauth-payment-01",
        mode: "fresh-payment-intent-deposit",
        businessProfile: profileId,
      },
      stripeCheckoutEndpoint: "https://holosol.xyz/api/stripe/checkout",
      acpEndpoint: "https://holosol.xyz/acp/checkout_sessions",
    },
    null,
    2
  );

  // Cache open deposit intent per (ip, pack) for up to 15 min so repeat anonymous probes reuse it
  if (paymentIntentId && issuedDeposits.length > 0) {
    await saveOpenMppIntent(env, openKey, {
      paymentIntentId,
      wwwAuth,
      bodyText,
      expiresAtMs: Math.min(minDepositExpMs, nowMs + MPP_OPEN_TTL_SECS * 1000),
      createdAtMs: nowMs,
    });
  }

  await recordRailFunnelDelta(
    env,
    runtime,
    {
      "mpp.challengesIssued": 1,
      ...(paymentIntentId ? { "mpp.intentsCreated": 1 } : {}),
    },
    request
  );

  return new Response(bodyText, {
    status: 402,
    headers: {
      ...baseHeaders,
      "www-authenticate": wwwAuth,
    },
  });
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
    const rawItemId = firstItem.id ?? body.packId ?? body.pack;
    const normalizedItemId =
      typeof rawItemId === "string" ? rawItemId.trim().replace(/^holosol-rpc-/i, "") : rawItemId;
    const resolvedAcp = resolveStripePackStrict(
      {
        packId: normalizedItemId,
        usd: body.usd,
        amount: body.amount,
        amountUsd: body.amountUsd,
        priceId: firstItem.price_id ?? body.priceId,
        quantity: firstItem.quantity ?? body.quantity,
      },
      { allowMicro: false, requireExplicit: true }
    );
    if (!resolvedAcp.ok) {
      return new Response(
        JSON.stringify({ type: "invalid_request", code: "invalid_item", message: resolvedAcp.error }),
        { status: 400, headers }
      );
    }
    const pack = resolvedAcp.pack;
    const rawQty = Number(firstItem.quantity ?? body.quantity ?? 1);
    const quantity = Number.isInteger(rawQty) && rawQty >= 1 && rawQty <= 10 ? rawQty : 1;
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

  if ((action === "complete" || action === "cancel") && request.method === "POST" && sess.status === "ready_for_payment") {
    const start = await mayStartCard(request, env, sess.id);
    if (!start.allowed) {
      return new Response(
        JSON.stringify({ type: "rate_limit_exceeded", code: "rate_limited", message: "Too many checkouts from this address. Nothing was charged. Retry shortly." }),
        { status: 429, headers: { ...headers, "retry-after": String(start.retryAfterSecs) } }
      );
    }
  }

  // Once a payment has started, only completing with the same card token may follow.
  if (action !== "complete" && request.method === "POST" && sess.status === "ready_for_payment") {
    let card;
    try {
      card = await cardCharge(env, sess.id, { op: action === "cancel" ? "cancel" : "peek" });
    } catch {
      return new Response(
        JSON.stringify({ type: "processing_error", code: "payment_records_unavailable", message: "Payment records are unavailable. Send this same request again." }),
        { status: 503, headers: { ...headers, "retry-after": "5" } }
      );
    }
    if (card?.state === "charging" || card?.state === "paid") {
      return new Response(
        JSON.stringify({ type: "invalid_request", code: "payment_started", message: "A payment has started. Complete this checkout again with the same card token." }),
        { status: 409, headers }
      );
    }
    if (card?.state === "cancelled" && action !== "cancel") sess.status = "canceled";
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

    const charge = await chargeCard(env, sess.id, sha256HexSync(`${sess.amountCents}:${spt}`).slice(0, 24), sess.amountCents, {
      "payment_method_data[shared_payment_granted_token]": spt,
      "metadata[acp_session_id]": sess.id,
      "metadata[pack_id]": sess.packId,
      "metadata[credits]": String(sess.credits),
    });
    if (!charge.ok) {
      return new Response(
        JSON.stringify({ type: charge.status === 402 ? "payment_error" : charge.status === 409 ? "invalid_request" : "processing_error", code: charge.code, message: charge.error }),
        { status: charge.status, headers: { ...headers, ...(charge.status === 503 ? { "retry-after": "5" } : {}) } }
      );
    }
    const { piId, cents: verifiedCents } = charge;
    const verifiedCredits = creditsFromVerifiedUsdCents(verifiedCents);
    const minted = await mintPrepaidSessionKey({
      env,
      runtime,
      credits: verifiedCredits,
      usd: Number((verifiedCents / 100).toFixed(2)),
      sourceChain: "acp-stripe",
      payerLabel: `acp:${piId}`,
      grantId: "acp:" + piId,
    }).catch(() => null);
    if (!minted) {
      return new Response(
        JSON.stringify({ type: "processing_error", code: "credits_not_saved", message: "The card was charged, but the key could not be saved. Complete this checkout again. It will not charge twice." }),
        { status: 503, headers: { ...headers, "retry-after": "5" } }
      );
    }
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
