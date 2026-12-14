import {
  buildSessionUrls,
  EdgeRuntime,
  GatewayEnv,
  loadSessionByToken,
  saveSessionToKv,
  SessionLedgerEntry,
} from "./x402";
import { sha256HexSync } from "./stripe-commerce";
import { recordRailFunnelDelta } from "./funnel-do";

export const TRIAL_KEY_CREDITS = 100; // $0.005 value = 50 standard Solana/EVM RPC or aichat.fyi calls
export const TRIAL_KEY_STANDARD_CALLS = 50;
export const TRIAL_KEY_TTL_SECS = 86_400; // 24h TTL
export const TRIAL_KEY_GLOBAL_HOURLY_CAP = 500;

const TRIAL_KEY_IP_KV_PREFIX = "trial_key_ip:";
const TRIAL_KEY_GLOBAL_HR_PREFIX = "trial_key_global_hr:";

const PREVIEW_CRAWLER_UA_RE =
  /whatsapp|facebookexternalhit|facebot|twitterbot|discordbot|slackbot|telegrambot|linkedinbot|googlebot|bingbot|baiduspider|yandexbot|duckduckbot|applebot|bytespider|gptbot|claudebot|ccbot|semrushbot|ahrefsbot|mj12bot|pinterestbot|embedly|vkshare|outbrain|quora link preview/i;

const SCANNER_PROBE_UA_RE =
  /x402scan|lumiere|paycheck|uptime|statuscake|pingdom|datadog|prometheus|betterstack|headless|phantomjs|stacc-fleet|holosol-adv-verify|adv-proto-verify|holosol-combos/i;

interface TrialIpRecord {
  token: string;
  createdAtMs: number;
  expiresAtMs: number;
  converted?: boolean;
}

const memTrialByIp = new Map<string, TrialIpRecord>();
const memGlobalHourly = new Map<number, number>();

export function resetTrialKeyStateForTest(): void {
  memTrialByIp.clear();
  memGlobalHourly.clear();
}

export function isBlockedCrawlerOrPreviewUa(ua: string): boolean {
  return PREVIEW_CRAWLER_UA_RE.test(ua || "");
}

export function isScannerOrProbeUa(ua: string): boolean {
  return SCANNER_PROBE_UA_RE.test(ua || "");
}

function getTrialClientIp(request: Request): string {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf && cf.trim()) return cf.trim().slice(0, 80);
  const xff = request.headers.get("x-forwarded-for");
  if (xff && xff.trim()) return xff.split(",")[0].trim().slice(0, 80);
  return "anon";
}

export interface TrialKeyIssueResult {
  ok: true;
  idempotent: boolean;
  trialKey: string;
  sessionToken: string;
  sessionUrl: string;
  rpcUrl: string;
  evmSessionUrl?: string;
  evmUrls: Record<string, string>;
  credits: number;
  creditsRemaining: number;
  standardCalls: number;
  ttlSecs: number;
  expiresAt: string;
  upgradeUrl: string;
  mppUrl: string;
}

export interface TrialKeyRateLimitedResult {
  ok: false;
  rateLimited: true;
  retryAfterSecs: number;
  error: string;
}

export interface FreeTrial402Offer {
  credits: number;
  creditsRemaining?: number;
  standardCalls: number;
  trialKey?: string;
  sessionUrl?: string;
  evmSessionUrl?: string;
  expiresAt?: string;
  claimUrl: string;
  upgradeUrl: string;
  mppUrl: string;
  note: string;
}

async function loadTrialIpRecord(env: GatewayEnv, ipHash: string): Promise<TrialIpRecord | null> {
  const key = TRIAL_KEY_IP_KV_PREFIX + ipHash;
  const mem = memTrialByIp.get(ipHash) ?? null;
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(key);
      if (raw) {
        const parsed = JSON.parse(raw) as TrialIpRecord;
        if (parsed && typeof parsed.token === "string" && typeof parsed.expiresAtMs === "number") {
          if (!mem || parsed.createdAtMs >= mem.createdAtMs) {
            memTrialByIp.set(ipHash, parsed);
            return parsed;
          }
        }
      }
    } catch {
      // ignore KV parse errors
    }
  }
  return mem;
}

async function saveTrialIpRecord(env: GatewayEnv, ipHash: string, rec: TrialIpRecord): Promise<void> {
  memTrialByIp.set(ipHash, rec);
  if (env.HOLOSOL_TELEMETRY_KV) {
    const ttl = Math.max(60, Math.ceil((rec.expiresAtMs - Date.now()) / 1000));
    await env.HOLOSOL_TELEMETRY_KV
      .put(TRIAL_KEY_IP_KV_PREFIX + ipHash, JSON.stringify(rec), { expirationTtl: ttl })
      .catch(() => {});
  }
}

async function checkAndBumpGlobalHourlyTrialCap(
  env: GatewayEnv,
  nowMs: number,
  cap = TRIAL_KEY_GLOBAL_HOURLY_CAP
): Promise<{ allowed: boolean; retryAfterSecs: number; count: number }> {
  const hourBucket = Math.floor(nowMs / 3_600_000);
  const key = TRIAL_KEY_GLOBAL_HR_PREFIX + String(hourBucket);
  let count = memGlobalHourly.get(hourBucket) ?? 0;
  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(key);
      if (raw) {
        const kvVal = Number(raw);
        if (Number.isFinite(kvVal) && kvVal > count) count = kvVal;
      }
    } catch {
      // ignore
    }
  }
  const secsLeft = Math.max(1, Math.ceil(((hourBucket + 1) * 3_600_000 - nowMs) / 1000));
  if (count >= cap) {
    return { allowed: false, retryAfterSecs: secsLeft, count };
  }
  const next = count + 1;
  memGlobalHourly.set(hourBucket, next);
  // Prune old hour keys from memory
  for (const h of memGlobalHourly.keys()) {
    if (h < hourBucket - 1) memGlobalHourly.delete(h);
  }
  if (env.HOLOSOL_TELEMETRY_KV) {
    await env.HOLOSOL_TELEMETRY_KV
      .put(key, String(next), { expirationTtl: Math.max(60, secsLeft + 120) })
      .catch(() => {});
  }
  return { allowed: true, retryAfterSecs: 0, count: next };
}

export async function issueOrReuseTrialKey(params: {
  request: Request;
  env: GatewayEnv;
  runtime: EdgeRuntime;
  affinityChainSlug?: string;
  nowMs?: number;
  globalHourlyCap?: number;
}): Promise<TrialKeyIssueResult | TrialKeyRateLimitedResult> {
  const { request, env, runtime, affinityChainSlug } = params;
  const nowMs = params.nowMs ?? Date.now();
  const ip = getTrialClientIp(request);
  const ipHash = sha256HexSync(ip).slice(0, 24);

  const existingRec = await loadTrialIpRecord(env, ipHash);
  if (existingRec && existingRec.expiresAtMs > nowMs) {
    const sess = await loadSessionByToken(env, runtime, existingRec.token);
    const urls = buildSessionUrls(existingRec.token, "https://holosol.xyz");
    const isEvm = Boolean(affinityChainSlug && affinityChainSlug !== "solana" && affinityChainSlug !== "arena");
    const evmSessionUrl = isEvm && affinityChainSlug ? urls.evmUrls[affinityChainSlug] : undefined;
    return {
      ok: true,
      idempotent: true,
      trialKey: existingRec.token,
      sessionToken: existingRec.token,
      sessionUrl: evmSessionUrl ?? urls.rpcUrl,
      rpcUrl: urls.rpcUrl,
      ...(evmSessionUrl ? { evmSessionUrl } : {}),
      evmUrls: urls.evmUrls,
      credits: TRIAL_KEY_CREDITS,
      creditsRemaining: sess ? sess.credits : 0,
      standardCalls: TRIAL_KEY_STANDARD_CALLS,
      ttlSecs: Math.max(0, Math.ceil((existingRec.expiresAtMs - nowMs) / 1000)),
      expiresAt: new Date(existingRec.expiresAtMs).toISOString(),
      upgradeUrl: "https://holosol.xyz/pricing",
      mppUrl: "https://holosol.xyz/api/mpp/pack",
    };
  }

  const capRes = await checkAndBumpGlobalHourlyTrialCap(
    env,
    nowMs,
    params.globalHourlyCap ?? TRIAL_KEY_GLOBAL_HOURLY_CAP
  );
  if (!capRes.allowed) {
    return {
      ok: false,
      rateLimited: true,
      retryAfterSecs: capRes.retryAfterSecs,
      error: "Hourly free trial key cap reached; upgrade at https://holosol.xyz/pricing ($1+ card/USDC) or pay per call via x402.",
    };
  }

  const token = `hs_trial_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const expiresAtMs = nowMs + TRIAL_KEY_TTL_SECS * 1000;
  const session: SessionLedgerEntry = {
    token,
    payer: `free-trial:${ipHash.slice(0, 12)}`,
    credits: TRIAL_KEY_CREDITS,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    rail: "free-trial",
    sourceChain: "free-trial",
    isTrial: true,
    expiresAtMs,
  };
  runtime.sessions.set(token, session);
  await saveSessionToKv(env, session);
  await saveTrialIpRecord(env, ipHash, { token, createdAtMs: nowMs, expiresAtMs });
  await recordRailFunnelDelta(env, runtime, { "trial.trialKeysIssued": 1 }, request);

  const urls = buildSessionUrls(token, "https://holosol.xyz");
  const isEvm = Boolean(affinityChainSlug && affinityChainSlug !== "solana" && affinityChainSlug !== "arena");
  const evmSessionUrl = isEvm && affinityChainSlug ? urls.evmUrls[affinityChainSlug] : undefined;

  return {
    ok: true,
    idempotent: false,
    trialKey: token,
    sessionToken: token,
    sessionUrl: evmSessionUrl ?? urls.rpcUrl,
    rpcUrl: urls.rpcUrl,
    ...(evmSessionUrl ? { evmSessionUrl } : {}),
    evmUrls: urls.evmUrls,
    credits: TRIAL_KEY_CREDITS,
    creditsRemaining: TRIAL_KEY_CREDITS,
    standardCalls: TRIAL_KEY_STANDARD_CALLS,
    ttlSecs: TRIAL_KEY_TTL_SECS,
    expiresAt: new Date(expiresAtMs).toISOString(),
    upgradeUrl: "https://holosol.xyz/pricing",
    mppUrl: "https://holosol.xyz/api/mpp/pack",
  };
}

export async function build402FreeTrialOffer(params: {
  request: Request;
  env: GatewayEnv;
  runtime: EdgeRuntime;
  affinityChainSlug?: string;
  nowMs?: number;
}): Promise<FreeTrial402Offer> {
  const ua = params.request.headers.get("user-agent") ?? "";
  const staticOffer: FreeTrial402Offer = {
    credits: TRIAL_KEY_CREDITS,
    standardCalls: TRIAL_KEY_STANDARD_CALLS,
    claimUrl: "https://holosol.xyz/api/trial-key",
    upgradeUrl: "https://holosol.xyz/pricing",
    mppUrl: "https://holosol.xyz/api/mpp/pack",
    note: "POST https://holosol.xyz/api/trial-key for 50 free calls (100 cr, 24h TTL); upgrade at /pricing ($1+ card/USDC) or pay per call via x402",
  };
  // Never burn free trial quota on link-preview bots, crawlers, or automated x402/uptime scanners
  if (isBlockedCrawlerOrPreviewUa(ua) || isScannerOrProbeUa(ua)) {
    return staticOffer;
  }
  const issued = await issueOrReuseTrialKey(params);
  if (!issued.ok) {
    return staticOffer;
  }
  if (issued.creditsRemaining <= 0) {
    return {
      credits: TRIAL_KEY_CREDITS,
      creditsRemaining: 0,
      standardCalls: TRIAL_KEY_STANDARD_CALLS,
      trialKey: issued.trialKey,
      claimUrl: "https://holosol.xyz/api/trial-key",
      upgradeUrl: "https://holosol.xyz/pricing",
      mppUrl: "https://holosol.xyz/api/mpp/pack",
      note: "Free 50-call trial credits used; upgrade at /pricing ($1+ card/USDC), POST /api/mpp/pack, or pay per call via x402",
    };
  }
  return {
    credits: TRIAL_KEY_CREDITS,
    creditsRemaining: issued.creditsRemaining,
    standardCalls: TRIAL_KEY_STANDARD_CALLS,
    trialKey: issued.trialKey,
    sessionUrl: issued.sessionUrl,
    ...(issued.evmSessionUrl ? { evmSessionUrl: issued.evmSessionUrl } : {}),
    expiresAt: issued.expiresAt,
    claimUrl: "https://holosol.xyz/api/trial-key",
    upgradeUrl: "https://holosol.xyz/pricing",
    mppUrl: "https://holosol.xyz/api/mpp/pack",
    note: "50 free calls included; upgrade at /pricing ($1+ card/USDC) or pay per call via x402",
  };
}

export async function recordTrialConversionIfApplicable(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  opts: { topUpToken?: string; request?: Request }
): Promise<boolean> {
  if (opts.topUpToken && opts.topUpToken.startsWith("hs_trial_")) {
    await recordRailFunnelDelta(env, runtime, { "trial.trialConvertedToPaid": 1 }, opts.request);
    return true;
  }
  if (opts.request) {
    const ip = getTrialClientIp(opts.request);
    if (ip && ip !== "anon") {
      const ipHash = sha256HexSync(ip).slice(0, 24);
      const rec = await loadTrialIpRecord(env, ipHash);
      if (rec && !rec.converted) {
        rec.converted = true;
        await saveTrialIpRecord(env, ipHash, rec);
        await recordRailFunnelDelta(env, runtime, { "trial.trialConvertedToPaid": 1 }, opts.request);
        return true;
      }
    }
  }
  return false;
}

export async function handleTrialKeyRequest(
  request: Request,
  env: GatewayEnv,
  runtime: EdgeRuntime
): Promise<Response> {
  const cors: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, User-Agent",
    "cache-control": "no-store",
  };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method === "GET") {
    return new Response(
      JSON.stringify(
        {
          ok: true,
          endpoint: "https://holosol.xyz/api/trial-key",
          method: "POST",
          description:
            "Mint one free starter credit key (100 credits = 50 standard Solana/EVM RPC or aichat.fyi calls, 24h TTL, 1 per IP per 24h).",
          credits: TRIAL_KEY_CREDITS,
          standardCalls: TRIAL_KEY_STANDARD_CALLS,
          ttlSecs: TRIAL_KEY_TTL_SECS,
          globalHourlyCap: TRIAL_KEY_GLOBAL_HOURLY_CAP,
          usage: {
            mint: "curl -s -X POST https://holosol.xyz/api/trial-key",
            solanaRpc: "https://holosol.xyz/s/<trialKey>",
            evmRpc: "https://holosol.xyz/s/<trialKey>/evm/base",
            aichat: "Authorization: Bearer <trialKey> on https://aichat.fyi/v1/chat/completions",
          },
          upgradeUrl: "https://holosol.xyz/pricing",
          mppUrl: "https://holosol.xyz/api/mpp/pack",
        },
        null,
        2
      ),
      { status: 200, headers: cors }
    );
  }
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "Method Not Allowed (use GET or POST)" }), {
      status: 405,
      headers: cors,
    });
  }

  const ua = request.headers.get("user-agent") ?? "";
  if (isBlockedCrawlerOrPreviewUa(ua)) {
    return new Response(
      JSON.stringify({ ok: false, error: "Automated link-preview and crawler user-agents cannot claim free trial keys." }),
      { status: 403, headers: cors }
    );
  }

  const res = await issueOrReuseTrialKey({ request, env, runtime });
  if (!res.ok) {
    return new Response(JSON.stringify({ ok: false, error: res.error, retryAfterSecs: res.retryAfterSecs }), {
      status: 429,
      headers: { ...cors, "retry-after": String(res.retryAfterSecs) },
    });
  }
  return new Response(JSON.stringify(res, null, 2), { status: 200, headers: cors });
}

export function renderPrivacyHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Holosol Privacy &amp; Data Handling Policy</title>
<meta name="description" content="Concise privacy and data-handling policy for Holosol SuperRPC, MCP, A2A, Stripe Checkout, MPP, and x402 services.">
<style>
  body{margin:0;background:#070a10;color:#e5eef7;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;line-height:1.55;}
  main{max-width:760px;margin:0 auto;padding:36px 20px 64px;}
  h1{font-size:28px;margin:0 0 8px;letter-spacing:-0.02em;color:#f8fafc;}
  h2{font-size:17px;margin:26px 0 8px;color:#38bdf8;}
  p,li{color:#cbd5e1;font-size:15px;}
  ul{padding-left:20px;}
  code{background:#111827;padding:2px 6px;border-radius:4px;font-size:13px;color:#93c5fd;}
  a{color:#38bdf8;text-decoration:none;}
  a:hover{text-decoration:underline;}
  .meta{font-size:13px;color:#94a3b8;margin-bottom:24px;}
  .card{background:#0d1320;border:1px solid #1e293b;border-radius:10px;padding:16px 18px;margin-top:20px;}
</style>
</head>
<body>
<main>
  <h1>Holosol Privacy &amp; Data Handling Policy</h1>
  <div class="meta">Effective 2026 · Applies to <code>holosol.xyz</code>, <code>rpc.holosol.xyz</code>, <code>ftl.holosol.xyz</code>, <code>holosol.xyz/mcp</code>, <code>holosol.xyz/a2a</code>, and <code>holosol.xyz/combos</code></div>

  <div class="card">
    <strong>Zero Sign-Up Architecture:</strong> Holosol does not require accounts, passwords, OAuth profiles, or personal identity records to use JSON-RPC, MCP, A2A, free trial keys, or x402/MPP payments.
  </div>

  <h2>1. Information We Process</h2>
  <ul>
    <li><strong>RPC, MCP, and A2A Requests:</strong> Public blockchain queries and tool arguments are forwarded to Solana and EVM nodes solely to compute and return your response. We never request or accept private keys or seed phrases.</li>
    <li><strong>Ephemeral Rate-Limit &amp; Trial Hashes:</strong> To prevent abuse on free trials (<code>/api/trial-key</code>) and payment challenge creation (<code>/api/mpp/pack</code>, <code>/api/stripe/checkout</code>), we store one-way SHA-256 hashes of caller IP addresses in Cloudflare KV with automatic expiration (15 minutes to 24 hours).</li>
    <li><strong>Prepaid Session Keys:</strong> Issued session tokens (<code>hs_*</code>) store only credit balance, source rail, and timestamps in Cloudflare KV (24-hour TTL for free trial keys; 365-day sliding TTL for paid packs).</li>
    <li><strong>Operational Telemetry:</strong> Aggregate request counts, HTTP status codes, chain routing metrics, and user-agent categories are logged to monitor uptime and dynamic break-even pricing.</li>
  </ul>

  <h2>2. Payment Processing (Stripe, x402, MPP)</h2>
  <ul>
    <li><strong>Card, Apple Pay, and Link Checkout:</strong> Billing details are collected and processed directly by Stripe under Stripe's privacy policy. Holosol receives only the Checkout Session ID, verified USD amount paid, and payment status to mint your prepaid API key.</li>
    <li><strong>Crypto Rails (x402 v2, MPP, Zero-SDK Claim):</strong> On-chain transaction signatures and public wallet addresses on Solana, Base, Tempo, and supported EVM chains are public ledger data verified solely to prevent replay and credit your session.</li>
  </ul>

  <h2>3. Data Retention &amp; Third-Party Sharing</h2>
  <p>We do not sell personal data or run third-party advertising trackers. Cloudflare processes edge HTTP traffic and KV storage as our infrastructure provider; Stripe processes card/Link/deposit-mode payments; PayAI, Kobaru, and Ultravioleta verify x402 payment payloads when selected by the caller.</p>

  <h2>4. Contact &amp; Security</h2>
  <p>Questions, security disclosures, or data deletion requests for any session token may be submitted via our public repositories at <a href="https://github.com/staccDOTsol">github.com/staccDOTsol</a> or the service homepage at <a href="https://holosol.xyz">holosol.xyz</a>.</p>
</main>
</body>
</html>`;
}
