import type { EdgeRuntime, GatewayEnv } from "./x402";
import { CardCharge } from "./card-charge";
import { EdgeProxy } from "./edge-proxy";
import { SessionLease, SessionLedger } from "./session-ledger";

export interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown, options?: { locationHint?: string }): DurableObjectStubLike;
}

interface SqlCursorLike {
  toArray(): Array<Record<string, unknown>>;
}

interface DurableObjectStorageLike {
  sql?: {
    exec(query: string, ...bindings: unknown[]): SqlCursorLike;
  };
  get?<T = unknown>(key: string): Promise<T | undefined>;
  put?(entries: Record<string, unknown>): Promise<void>;
  put?(key: string, value: unknown): Promise<void>;
  deleteAll?(): Promise<void>;
  getAlarm?(): Promise<number | null>;
  setAlarm?(atMs: number): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  waitUntil?(promise: Promise<unknown>): void;
}

export interface CumulativeRailFunnelCounters {
  trial: {
    trialKeysIssued: number;
    trialCallsServed: number;
    // Unmarked, successful trial-key requests are a subset of trialCallsServed.
    // The built-in getSlot preview is recorded separately from both.
    keyCallsServed: number;
    webPreviewSuccess: number;
    webPreviewError: number;
    trialConvertedToPaid: number;
  };
  mpp: {
    challengesIssued: number;
    intentsCreated: number;
    intentsReused: number;
    settlementsSucceeded: number;
    usdSettled: number;
    creditsMinted: number;
  };
  stripeCheckout: {
    sessionsCreated: number;
    sessionsFailed: number;
    sessionsClaimed: number;
    usdSettled: number;
    creditsMinted: number;
  };
  mcp: {
    initializeCalls: number;
    toolsListCalls: number;
    toolsCallFree: number;
    toolsCall402: number;
    toolsCallPaid: number;
  };
  a2a: {
    cardFetches: number;
    sendMessageCalls: number;
    sendMessage402: number;
    sendMessagePaid: number;
  };
  staccInternal: {
    totalCalls: number;
    trialCalls: number;
    mppCalls: number;
    stripeCheckoutCalls: number;
    mcpCalls: number;
    a2aCalls: number;
  };
}

export interface CumulativeRailFunnelSnapshot extends CumulativeRailFunnelCounters {
  startedAt: string;
  updatedAt: string;
  storage: "durable-object" | "kv" | "memory";
}

export type RailCounterKey =
  | "trial.trialKeysIssued"
  | "trial.trialCallsServed"
  | "trial.keyCallsServed"
  | "trial.webPreviewSuccess"
  | "trial.webPreviewError"
  | "trial.trialConvertedToPaid"
  | "mpp.challengesIssued"
  | "mpp.intentsCreated"
  | "mpp.intentsReused"
  | "mpp.settlementsSucceeded"
  | "mpp.usdSettled"
  | "mpp.creditsMinted"
  | "stripeCheckout.sessionsCreated"
  | "stripeCheckout.sessionsFailed"
  | "stripeCheckout.sessionsClaimed"
  | "stripeCheckout.usdSettled"
  | "stripeCheckout.creditsMinted"
  | "mcp.initializeCalls"
  | "mcp.toolsListCalls"
  | "mcp.toolsCallFree"
  | "mcp.toolsCall402"
  | "mcp.toolsCallPaid"
  | "a2a.cardFetches"
  | "a2a.sendMessageCalls"
  | "a2a.sendMessage402"
  | "a2a.sendMessagePaid"
  | "staccInternal.totalCalls"
  | "staccInternal.trialCalls"
  | "staccInternal.mppCalls"
  | "staccInternal.stripeCheckoutCalls"
  | "staccInternal.mcpCalls"
  | "staccInternal.a2aCalls";

export const ALL_RAIL_COUNTER_KEYS: readonly RailCounterKey[] = [
  "trial.trialKeysIssued",
  "trial.trialCallsServed",
  "trial.keyCallsServed",
  "trial.webPreviewSuccess",
  "trial.webPreviewError",
  "trial.trialConvertedToPaid",
  "mpp.challengesIssued",
  "mpp.intentsCreated",
  "mpp.intentsReused",
  "mpp.settlementsSucceeded",
  "mpp.usdSettled",
  "mpp.creditsMinted",
  "stripeCheckout.sessionsCreated",
  "stripeCheckout.sessionsFailed",
  "stripeCheckout.sessionsClaimed",
  "stripeCheckout.usdSettled",
  "stripeCheckout.creditsMinted",
  "mcp.initializeCalls",
  "mcp.toolsListCalls",
  "mcp.toolsCallFree",
  "mcp.toolsCall402",
  "mcp.toolsCallPaid",
  "a2a.cardFetches",
  "a2a.sendMessageCalls",
  "a2a.sendMessage402",
  "a2a.sendMessagePaid",
  "staccInternal.totalCalls",
  "staccInternal.trialCalls",
  "staccInternal.mppCalls",
  "staccInternal.stripeCheckoutCalls",
  "staccInternal.mcpCalls",
  "staccInternal.a2aCalls",
] as const;

const ALLOWED_KEYS_SET = new Set<string>(ALL_RAIL_COUNTER_KEYS);
const FLOAT_KEYS_SET = new Set<string>(["mpp.usdSettled", "stripeCheckout.usdSettled"]);

const FUNNEL_CUMULATIVE_KV_KEY = "funnel:cumulative:v2";
const FUNNEL_DO_GLOBAL_NAME = "global-v2";
const FUNNEL_KV_TTL_SECS = 365 * 24 * 3600;

const INTERNAL_FLEET_UA_RE =
  /stacc-fleet|adv-proto-verify|adv-ui-e2e|holosol-|surebets-x402|torosol-worker/i;

export function isInternalFleetRequest(request?: Request): boolean {
  if (!request) return false;
  const ua = request.headers.get("user-agent") ?? "";
  if (INTERNAL_FLEET_UA_RE.test(ua)) return true;
  const caller = (request.headers.get("x-holosol-caller") ?? "").trim().toLowerCase();
  if (caller === "stacc-fleet" || caller === "stacc" || caller.startsWith("stacc-")) return true;
  const probe = (request.headers.get("x-holosol-probe") ?? "").trim().toLowerCase();
  if (probe === "1" || probe === "true" || probe === "yes") return true;
  const src = (request.headers.get("x-holosol-source") ?? "").trim().toLowerCase();
  if (src === "stacc" || src.startsWith("stacc-") || src.startsWith("holosol-")) return true;
  return false;
}

function mapDeltasToStaccInternal(
  deltas: Partial<Record<RailCounterKey, number>>
): Partial<Record<RailCounterKey, number>> {
  const out: Partial<Record<RailCounterKey, number>> = { "staccInternal.totalCalls": 1 };
  const keys = Object.keys(deltas);
  if (keys.some((k) => k.startsWith("trial."))) out["staccInternal.trialCalls"] = 1;
  if (keys.some((k) => k.startsWith("mpp."))) out["staccInternal.mppCalls"] = 1;
  if (keys.some((k) => k.startsWith("stripeCheckout."))) out["staccInternal.stripeCheckoutCalls"] = 1;
  if (keys.some((k) => k.startsWith("mcp."))) out["staccInternal.mcpCalls"] = 1;
  if (keys.some((k) => k.startsWith("a2a."))) out["staccInternal.a2aCalls"] = 1;
  return out;
}

export function createEmptyRailFunnelCounters(): CumulativeRailFunnelCounters {
  return {
    trial: {
      trialKeysIssued: 0,
      trialCallsServed: 0,
      keyCallsServed: 0,
      webPreviewSuccess: 0,
      webPreviewError: 0,
      trialConvertedToPaid: 0,
    },
    mpp: {
      challengesIssued: 0,
      intentsCreated: 0,
      intentsReused: 0,
      settlementsSucceeded: 0,
      usdSettled: 0,
      creditsMinted: 0,
    },
    stripeCheckout: {
      sessionsCreated: 0,
      sessionsFailed: 0,
      sessionsClaimed: 0,
      usdSettled: 0,
      creditsMinted: 0,
    },
    mcp: {
      initializeCalls: 0,
      toolsListCalls: 0,
      toolsCallFree: 0,
      toolsCall402: 0,
      toolsCallPaid: 0,
    },
    a2a: {
      cardFetches: 0,
      sendMessageCalls: 0,
      sendMessage402: 0,
      sendMessagePaid: 0,
    },
    staccInternal: {
      totalCalls: 0,
      trialCalls: 0,
      mppCalls: 0,
      stripeCheckoutCalls: 0,
      mcpCalls: 0,
      a2aCalls: 0,
    },
  };
}

function normalizeCounterValue(key: string, raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (FLOAT_KEYS_SET.has(key)) return Number(raw.toFixed(6));
  return Math.round(raw);
}

function flatMapToCounters(map: Record<string, number>): CumulativeRailFunnelCounters {
  const g = (k: RailCounterKey) => normalizeCounterValue(k, Number(map[k] ?? 0));
  return {
    trial: {
      trialKeysIssued: g("trial.trialKeysIssued"),
      trialCallsServed: g("trial.trialCallsServed"),
      keyCallsServed: g("trial.keyCallsServed"),
      webPreviewSuccess: g("trial.webPreviewSuccess"),
      webPreviewError: g("trial.webPreviewError"),
      trialConvertedToPaid: g("trial.trialConvertedToPaid"),
    },
    mpp: {
      challengesIssued: g("mpp.challengesIssued"),
      intentsCreated: g("mpp.intentsCreated"),
      intentsReused: g("mpp.intentsReused"),
      settlementsSucceeded: g("mpp.settlementsSucceeded"),
      usdSettled: g("mpp.usdSettled"),
      creditsMinted: g("mpp.creditsMinted"),
    },
    stripeCheckout: {
      sessionsCreated: g("stripeCheckout.sessionsCreated"),
      sessionsFailed: g("stripeCheckout.sessionsFailed"),
      sessionsClaimed: g("stripeCheckout.sessionsClaimed"),
      usdSettled: g("stripeCheckout.usdSettled"),
      creditsMinted: g("stripeCheckout.creditsMinted"),
    },
    mcp: {
      initializeCalls: g("mcp.initializeCalls"),
      toolsListCalls: g("mcp.toolsListCalls"),
      toolsCallFree: g("mcp.toolsCallFree"),
      toolsCall402: g("mcp.toolsCall402"),
      toolsCallPaid: g("mcp.toolsCallPaid"),
    },
    a2a: {
      cardFetches: g("a2a.cardFetches"),
      sendMessageCalls: g("a2a.sendMessageCalls"),
      sendMessage402: g("a2a.sendMessage402"),
      sendMessagePaid: g("a2a.sendMessagePaid"),
    },
    staccInternal: {
      totalCalls: g("staccInternal.totalCalls"),
      trialCalls: g("staccInternal.trialCalls"),
      mppCalls: g("staccInternal.mppCalls"),
      stripeCheckoutCalls: g("staccInternal.stripeCheckoutCalls"),
      mcpCalls: g("staccInternal.mcpCalls"),
      a2aCalls: g("staccInternal.a2aCalls"),
    },
  };
}

function countersToFlatMap(c: CumulativeRailFunnelCounters): Record<RailCounterKey, number> {
  return {
    "trial.trialKeysIssued": c.trial.trialKeysIssued,
    "trial.trialCallsServed": c.trial.trialCallsServed,
    "trial.keyCallsServed": c.trial.keyCallsServed ?? 0,
    "trial.webPreviewSuccess": c.trial.webPreviewSuccess ?? 0,
    "trial.webPreviewError": c.trial.webPreviewError ?? 0,
    "trial.trialConvertedToPaid": c.trial.trialConvertedToPaid,
    "mpp.challengesIssued": c.mpp.challengesIssued,
    "mpp.intentsCreated": c.mpp.intentsCreated,
    "mpp.intentsReused": c.mpp.intentsReused,
    "mpp.settlementsSucceeded": c.mpp.settlementsSucceeded,
    "mpp.usdSettled": c.mpp.usdSettled,
    "mpp.creditsMinted": c.mpp.creditsMinted,
    "stripeCheckout.sessionsCreated": c.stripeCheckout.sessionsCreated,
    "stripeCheckout.sessionsFailed": c.stripeCheckout.sessionsFailed ?? 0,
    "stripeCheckout.sessionsClaimed": c.stripeCheckout.sessionsClaimed,
    "stripeCheckout.usdSettled": c.stripeCheckout.usdSettled,
    "stripeCheckout.creditsMinted": c.stripeCheckout.creditsMinted,
    "mcp.initializeCalls": c.mcp.initializeCalls,
    "mcp.toolsListCalls": c.mcp.toolsListCalls,
    "mcp.toolsCallFree": c.mcp.toolsCallFree,
    "mcp.toolsCall402": c.mcp.toolsCall402,
    "mcp.toolsCallPaid": c.mcp.toolsCallPaid,
    "a2a.cardFetches": c.a2a.cardFetches,
    "a2a.sendMessageCalls": c.a2a.sendMessageCalls,
    "a2a.sendMessage402": c.a2a.sendMessage402,
    "a2a.sendMessagePaid": c.a2a.sendMessagePaid,
    "staccInternal.totalCalls": c.staccInternal.totalCalls,
    "staccInternal.trialCalls": c.staccInternal.trialCalls,
    "staccInternal.mppCalls": c.staccInternal.mppCalls,
    "staccInternal.stripeCheckoutCalls": c.staccInternal.stripeCheckoutCalls,
    "staccInternal.mcpCalls": c.staccInternal.mcpCalls,
    "staccInternal.a2aCalls": c.staccInternal.a2aCalls,
  };
}

function applyDeltasInPlace(
  target: CumulativeRailFunnelCounters,
  deltas: Partial<Record<RailCounterKey, number>>
): void {
  const flat = countersToFlatMap(target);
  for (const [k, rawDelta] of Object.entries(deltas)) {
    if (!ALLOWED_KEYS_SET.has(k)) continue;
    const d = Number(rawDelta);
    if (!Number.isFinite(d) || d <= 0) continue;
    const rk = k as RailCounterKey;
    flat[rk] = normalizeCounterValue(rk, flat[rk] + d);
  }
  const merged = flatMapToCounters(flat);
  target.trial = merged.trial;
  target.mpp = merged.mpp;
  target.stripeCheckout = merged.stripeCheckout;
  target.mcp = merged.mcp;
  target.a2a = merged.a2a;
  target.staccInternal = merged.staccInternal;
}

function mergeMonotonicMaxInPlace(
  target: CumulativeRailFunnelCounters,
  incoming: CumulativeRailFunnelCounters
): void {
  const a = countersToFlatMap(target);
  const b = countersToFlatMap(incoming);
  for (const k of ALL_RAIL_COUNTER_KEYS) {
    a[k] = normalizeCounterValue(k, Math.max(a[k], b[k]));
  }
  const merged = flatMapToCounters(a);
  target.trial = merged.trial;
  target.mpp = merged.mpp;
  target.stripeCheckout = merged.stripeCheckout;
  target.mcp = merged.mcp;
  target.a2a = merged.a2a;
  target.staccInternal = merged.staccInternal;
}

function syncTrialMetricsFromRailFunnel(runtime: EdgeRuntime): void {
  runtime.trialMetrics.trialKeysIssued = Math.max(
    runtime.trialMetrics.trialKeysIssued,
    runtime.railFunnel.trial.trialKeysIssued
  );
  runtime.trialMetrics.trialCallsServed = Math.max(
    runtime.trialMetrics.trialCallsServed,
    runtime.railFunnel.trial.trialCallsServed
  );
  runtime.trialMetrics.trialConvertedToPaid = Math.max(
    runtime.trialMetrics.trialConvertedToPaid,
    runtime.railFunnel.trial.trialConvertedToPaid
  );
  runtime.railFunnel.trial.trialKeysIssued = runtime.trialMetrics.trialKeysIssued;
  runtime.railFunnel.trial.trialCallsServed = runtime.trialMetrics.trialCallsServed;
  runtime.railFunnel.trial.trialConvertedToPaid = runtime.trialMetrics.trialConvertedToPaid;
}

export interface TrialClaimDoRequest {
  ipHash: string;
  asn?: string;
  proposedToken: string;
  nowMs: number;
  ttlSecs: number;
  globalCap: number;
  asnCap: number;
}

export type TrialClaimDoResult =
  | { ok: true; idempotent: boolean; token: string; createdAtMs: number; expiresAtMs: number }
  | { ok: false; rateLimited: true; reason: "global_hourly_cap" | "asn_hourly_cap"; retryAfterSecs: number };

const PAYMENT_GRANT_LEASE_MS = 15_000;
interface PaymentGrantRequest { ref: string; token: string; lease: string; nowMs: number; remaining?: number; release?: boolean;
  /** Public transaction IDs: only the holder of the named key may be told it. */
  strict?: boolean;
  /** The caller proved it can name the key: it derived or already holds it. */
  proven?: boolean;
  /** Look without taking the lease. */
  peek?: boolean;
  /** The lease holder moves an unproven payment to its own key. */
  replace?: boolean;
  receipt?: Record<string, unknown>;
}
interface PaymentGrantRecord { token: string; lease: string; leaseUntilMs: number; remaining: number | null; proven?: boolean; receipt?: Record<string, unknown> }
export type PaymentGrantResult =
  | { state: "grant" | "busy"; token: string }
  | { state: "none" | "open" | "denied" }
  | { state: "done"; token: string; remaining: number; receipt?: Record<string, unknown> };

export class HolosolFunnelDO {
  private readonly state: DurableObjectStateLike;
  private initializedSql = false;
  private memFallback: Record<string, number> = {};
  private memTrialClaims = new Map<string, { token: string; createdAtMs: number; expiresAtMs: number }>();
  private memTrialBuckets = new Map<string, { count: number; expiresAtMs: number }>();
  private startedAtIso: string | null = null;
  private memGrants = new Map<string, string>();

  private readonly ledger: SessionLedger;
  private readonly card: CardCharge;
  private readonly lease: SessionLease;
  private readonly edgeProxy: EdgeProxy;
  private edgeMode: "lease" | "proxy" | null = null;

  constructor(
    state: DurableObjectStateLike,
    env?: Pick<GatewayEnv, "HOLOSOL_TELEMETRY_KV" | "FUNNEL_DO" | "HOLOSOL_FLEET_TOKEN">
  ) {
    this.state = state;
    this.ledger = new SessionLedger(state, env);
    this.card = new CardCharge(state);
    this.lease = new SessionLease(state, env as Pick<GatewayEnv, "HOLOSOL_TELEMETRY_KV" | "FUNNEL_DO">);
    this.edgeProxy = new EdgeProxy(state, env);
  }

  private async markEdgeMode(mode: "lease" | "proxy"): Promise<void> {
    if (this.edgeMode === mode) return;
    this.edgeMode = mode;
    const storage = this.state.storage;
    if (storage?.get && storage?.put) {
      const existing = await storage.get<string>("__edge_mode");
      if (existing !== mode) await storage.put({ __edge_mode: mode });
    }
  }

  /** Only key ledgers / edge caches set alarms. */
  async alarm(): Promise<void> {
    const mode =
      this.edgeMode ??
      ((await this.state.storage?.get?.<string>("__edge_mode")) as "lease" | "proxy" | undefined);
    if (mode === "lease") return this.lease.alarm();
    if (mode === "proxy") return this.edgeProxy.alarm();
    if (!(await this.card.alarm())) await this.ledger.alarm();
  }

  private ensureSqlTables(): boolean {
    const sql = this.state.storage?.sql;
    if (!sql) return false;
    if (!this.initializedSql) {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS rail_counters (key TEXT PRIMARY KEY, val REAL NOT NULL DEFAULT 0)"
      );
      sql.exec(
        "CREATE TABLE IF NOT EXISTS rail_meta (key TEXT PRIMARY KEY, val TEXT NOT NULL)"
      );
      sql.exec(
        "CREATE TABLE IF NOT EXISTS trial_ip_claims (ip_hash TEXT PRIMARY KEY, token TEXT NOT NULL, created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL)"
      );
      sql.exec(
        "CREATE TABLE IF NOT EXISTS trial_rate_buckets (bucket_key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL)"
      );
      this.initializedSql = true;
    }
    return true;
  }

  /** One object per payment. The first caller fixes the key and holds the lease. */
  private paymentGrantAtomic(req: PaymentGrantRequest): PaymentGrantResult {
    const key = "payment_grant:" + req.ref;
    if (req.peek && this.state.storage?.sql && !this.initializedSql) {
      // Anyone can ask about a made-up payment. Answering must not create tables.
      try {
        if (!this.state.storage.sql.exec("SELECT val FROM rail_meta WHERE key = ?", key).toArray().length) return { state: "none" };
      } catch (error) {
        if (/no such table/i.test(String(error))) return { state: "none" };
        throw error;
      }
    }
    const sql = this.ensureSqlTables() ? this.state.storage.sql! : null;
    const raw = sql
      ? sql.exec("SELECT val FROM rail_meta WHERE key = ?", key).toArray()[0]?.val
      : this.memGrants.get(key);
    const save = (r: PaymentGrantRecord) => {
      const text = JSON.stringify(r);
      if (sql) sql.exec("INSERT INTO rail_meta (key, val) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val", key, text);
      else this.memGrants.set(key, text);
    };
    const rec: PaymentGrantRecord = raw
      ? (JSON.parse(String(raw)) as PaymentGrantRecord)
      : { token: req.token, lease: "", leaseUntilMs: 0, remaining: null, ...(req.proven ? { proven: true } : {}) };
    if (req.peek && !raw) return { state: "none" };
    if (req.strict && rec.lease !== req.lease) {
      const named = rec.proven && req.proven && rec.token === req.token;
      if (!named && (rec.proven || rec.remaining !== null)) return { state: "denied" };
    }
    if (rec.remaining !== null) {
      return { state: "done", token: rec.token, remaining: rec.remaining, ...(rec.receipt ? { receipt: rec.receipt } : {}) };
    }
    if (req.peek) return { state: "open" };
    if (typeof req.remaining === "number") {
      // Credits are already saved, so this is recorded whoever holds the lease.
      rec.remaining = req.remaining;
      if (req.receipt) rec.receipt = req.receipt;
      save(rec);
      return { state: "done", token: rec.token, remaining: req.remaining };
    }
    if (rec.leaseUntilMs > req.nowMs && rec.lease !== req.lease) return { state: "busy", token: rec.token };
    if (req.replace && rec.lease === req.lease && !rec.proven) {
      rec.token = req.token;
      if (req.proven) rec.proven = true;
    }
    rec.lease = req.lease;
    rec.leaseUntilMs = req.release ? 0 : req.nowMs + PAYMENT_GRANT_LEASE_MS;
    save(rec);
    return { state: "grant", token: rec.token };
  }

  private claimTrialKeyAtomic(req: TrialClaimDoRequest): TrialClaimDoResult {
    const { ipHash, proposedToken, nowMs, ttlSecs, globalCap, asnCap } = req;
    const asn = (req.asn ?? "").trim();
    const hourBucket = Math.floor(nowMs / 3_600_000);
    const bucketExpiresMs = (hourBucket + 1) * 3_600_000 + 120_000;
    const secsLeft = Math.max(1, Math.ceil(((hourBucket + 1) * 3_600_000 - nowMs) / 1000));
    const globalKey = `global:${hourBucket}`;
    const asnKey = asn ? `asn:${asn}:${hourBucket}` : "";
    const expiresAtMs = nowMs + ttlSecs * 1000;

    if (this.ensureSqlTables()) {
      const sql = this.state.storage.sql!;
      const existing = sql
        .exec("SELECT token, created_at_ms, expires_at_ms FROM trial_ip_claims WHERE ip_hash = ?", ipHash)
        .toArray();
      if (existing.length > 0 && Number(existing[0].expires_at_ms ?? 0) > nowMs) {
        return {
          ok: true,
          idempotent: true,
          token: String(existing[0].token),
          createdAtMs: Number(existing[0].created_at_ms),
          expiresAtMs: Number(existing[0].expires_at_ms),
        };
      }
      const gRows = sql.exec("SELECT count FROM trial_rate_buckets WHERE bucket_key = ?", globalKey).toArray();
      const gCount = gRows.length > 0 ? Number(gRows[0].count ?? 0) : 0;
      if (gCount >= globalCap) {
        return { ok: false, rateLimited: true, reason: "global_hourly_cap", retryAfterSecs: secsLeft };
      }
      if (asnKey) {
        const aRows = sql.exec("SELECT count FROM trial_rate_buckets WHERE bucket_key = ?", asnKey).toArray();
        const aCount = aRows.length > 0 ? Number(aRows[0].count ?? 0) : 0;
        if (aCount >= asnCap) {
          return { ok: false, rateLimited: true, reason: "asn_hourly_cap", retryAfterSecs: secsLeft };
        }
      }
      sql.exec(
        "INSERT INTO trial_ip_claims (ip_hash, token, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET token = excluded.token, created_at_ms = excluded.created_at_ms, expires_at_ms = excluded.expires_at_ms",
        ipHash,
        proposedToken,
        nowMs,
        expiresAtMs
      );
      sql.exec(
        "INSERT INTO trial_rate_buckets (bucket_key, count, expires_at_ms) VALUES (?, 1, ?) ON CONFLICT(bucket_key) DO UPDATE SET count = count + 1, expires_at_ms = excluded.expires_at_ms",
        globalKey,
        bucketExpiresMs
      );
      if (asnKey) {
        sql.exec(
          "INSERT INTO trial_rate_buckets (bucket_key, count, expires_at_ms) VALUES (?, 1, ?) ON CONFLICT(bucket_key) DO UPDATE SET count = count + 1, expires_at_ms = excluded.expires_at_ms",
          asnKey,
          bucketExpiresMs
        );
      }
      sql.exec("DELETE FROM trial_ip_claims WHERE expires_at_ms <= ?", nowMs);
      sql.exec("DELETE FROM trial_rate_buckets WHERE expires_at_ms <= ?", nowMs);
      return { ok: true, idempotent: false, token: proposedToken, createdAtMs: nowMs, expiresAtMs };
    }

    const existing = this.memTrialClaims.get(ipHash);
    if (existing && existing.expiresAtMs > nowMs) {
      return { ok: true, idempotent: true, ...existing };
    }
    const gRec = this.memTrialBuckets.get(globalKey);
    const gCount = gRec && gRec.expiresAtMs > nowMs ? gRec.count : 0;
    if (gCount >= globalCap) {
      return { ok: false, rateLimited: true, reason: "global_hourly_cap", retryAfterSecs: secsLeft };
    }
    if (asnKey) {
      const aRec = this.memTrialBuckets.get(asnKey);
      const aCount = aRec && aRec.expiresAtMs > nowMs ? aRec.count : 0;
      if (aCount >= asnCap) {
        return { ok: false, rateLimited: true, reason: "asn_hourly_cap", retryAfterSecs: secsLeft };
      }
    }
    this.memTrialClaims.set(ipHash, { token: proposedToken, createdAtMs: nowMs, expiresAtMs });
    this.memTrialBuckets.set(globalKey, { count: gCount + 1, expiresAtMs: bucketExpiresMs });
    if (asnKey) {
      const aRec = this.memTrialBuckets.get(asnKey);
      const aCount = aRec && aRec.expiresAtMs > nowMs ? aRec.count : 0;
      this.memTrialBuckets.set(asnKey, { count: aCount + 1, expiresAtMs: bucketExpiresMs });
    }
    for (const [k, v] of this.memTrialClaims) {
      if (v.expiresAtMs <= nowMs) this.memTrialClaims.delete(k);
    }
    for (const [k, v] of this.memTrialBuckets) {
      if (v.expiresAtMs <= nowMs) this.memTrialBuckets.delete(k);
    }
    return { ok: true, idempotent: false, token: proposedToken, createdAtMs: nowMs, expiresAtMs };
  }

  private async ensureStartedAt(): Promise<string> {
    if (this.startedAtIso) return this.startedAtIso;
    const nowIso = new Date().toISOString();
    if (this.ensureSqlTables()) {
      const sql = this.state.storage.sql!;
      const rows = sql.exec("SELECT val FROM rail_meta WHERE key = ?", "startedAt").toArray();
      if (rows.length > 0 && typeof rows[0].val === "string" && rows[0].val) {
        this.startedAtIso = rows[0].val;
        return this.startedAtIso;
      }
      sql.exec("INSERT OR IGNORE INTO rail_meta (key, val) VALUES (?, ?)", "startedAt", nowIso);
      this.startedAtIso = nowIso;
      return nowIso;
    }
    if (typeof this.state.storage?.get === "function") {
      const existing = await this.state.storage.get<string>("rail_started_at_v2");
      if (typeof existing === "string" && existing) {
        this.startedAtIso = existing;
        return existing;
      }
      if (typeof this.state.storage?.put === "function") {
        await this.state.storage.put("rail_started_at_v2", nowIso);
      }
    }
    this.startedAtIso = nowIso;
    return nowIso;
  }

  private async readAllFlat(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    if (this.ensureSqlTables()) {
      const rows = this.state.storage.sql!.exec("SELECT key, val FROM rail_counters").toArray();
      for (const row of rows) {
        const k = String(row.key ?? "");
        const v = Number(row.val ?? 0);
        if (ALLOWED_KEYS_SET.has(k) && Number.isFinite(v) && v > 0) {
          out[k] = v;
        }
      }
      return out;
    }
    if (typeof this.state.storage?.get === "function") {
      const stored = await this.state.storage.get<Record<string, number>>("rail_counters_v2");
      if (stored && typeof stored === "object") {
        for (const [k, v] of Object.entries(stored)) {
          if (ALLOWED_KEYS_SET.has(k) && Number.isFinite(Number(v)) && Number(v) > 0) {
            out[k] = Number(v);
          }
        }
      }
      return out;
    }
    return { ...this.memFallback };
  }

  private async applyOps(
    deltas?: Record<string, number>,
    floors?: Record<string, number>
  ): Promise<CumulativeRailFunnelSnapshot> {
    const startedAt = await this.ensureStartedAt();
    if (this.ensureSqlTables()) {
      const sql = this.state.storage.sql!;
      if (floors && typeof floors === "object") {
        for (const [k, rawF] of Object.entries(floors)) {
          if (!ALLOWED_KEYS_SET.has(k)) continue;
          const f = Number(rawF);
          if (!Number.isFinite(f) || f <= 0) continue;
          sql.exec(
            "INSERT INTO rail_counters (key, val) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET val = MAX(val, excluded.val)",
            k,
            f
          );
        }
      }
      if (deltas && typeof deltas === "object") {
        for (const [k, rawD] of Object.entries(deltas)) {
          if (!ALLOWED_KEYS_SET.has(k)) continue;
          const d = Number(rawD);
          if (!Number.isFinite(d) || d <= 0) continue;
          sql.exec(
            "INSERT INTO rail_counters (key, val) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET val = val + excluded.val",
            k,
            d
          );
        }
      }
      const flat = await this.readAllFlat();
      return {
        ...flatMapToCounters(flat),
        startedAt,
        updatedAt: new Date().toISOString(),
        storage: "durable-object",
      };
    }

    const flat = await this.readAllFlat();
    if (floors && typeof floors === "object") {
      for (const [k, rawF] of Object.entries(floors)) {
        if (!ALLOWED_KEYS_SET.has(k)) continue;
        const f = Number(rawF);
        if (Number.isFinite(f) && f > 0) flat[k] = Math.max(flat[k] ?? 0, f);
      }
    }
    if (deltas && typeof deltas === "object") {
      for (const [k, rawD] of Object.entries(deltas)) {
        if (!ALLOWED_KEYS_SET.has(k)) continue;
        const d = Number(rawD);
        if (Number.isFinite(d) && d > 0) flat[k] = (flat[k] ?? 0) + d;
      }
    }
    if (typeof this.state.storage?.put === "function") {
      await this.state.storage.put("rail_counters_v2", flat);
    } else {
      this.memFallback = { ...flat };
    }
    return {
      ...flatMapToCounters(flat),
      startedAt,
      updatedAt: new Date().toISOString(),
      storage: "durable-object",
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/inc") {
      let body: { deltas?: Record<string, number>; floors?: Record<string, number> } = {};
      try {
        body = (await request.json()) as { deltas?: Record<string, number>; floors?: Record<string, number> };
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 });
      }
      const snap = await this.applyOps(body.deltas, body.floors);
      return Response.json(snap, { status: 200 });
    }
    if (request.method === "POST" && url.pathname === "/trial-claim") {
      let body: TrialClaimDoRequest | null = null;
      try {
        body = (await request.json()) as TrialClaimDoRequest;
      } catch {
        return Response.json({ ok: false, error: "invalid json" }, { status: 400 });
      }
      if (!body || typeof body.ipHash !== "string" || typeof body.proposedToken !== "string") {
        return Response.json({ ok: false, error: "missing ipHash/proposedToken" }, { status: 400 });
      }
      const res = this.claimTrialKeyAtomic(body);
      return Response.json(res, { status: 200 });
    }
    if (request.method === "POST" && url.pathname === "/ledger") return this.ledger.handle(request);
    if (request.method === "POST" && url.pathname === "/lease") {
      await this.markEdgeMode("lease");
      return this.lease.handle(request);
    }
    if (request.method === "POST" && url.pathname === "/edge-proxy") {
      await this.markEdgeMode("proxy");
      return this.edgeProxy.handle(request);
    }
    if (request.method === "POST" && url.pathname === "/card-charge") return this.card.handle(request);
    if (request.method === "POST" && (url.pathname === "/payment-grant" || url.pathname === "/tx-grant")) {
      const body = (await request.json().catch(() => null)) as PaymentGrantRequest | null;
      if (!body || typeof body.ref !== "string" || !body.ref || typeof body.token !== "string" || typeof body.lease !== "string" || !body.lease || typeof body.nowMs !== "number") {
        return Response.json({ ok: false, error: "invalid grant" }, { status: 400 });
      }
      return Response.json(this.paymentGrantAtomic(body), { status: 200 });
    }
    if (request.method === "GET" && url.pathname === "/snapshot") {
      const [startedAt, flat] = await Promise.all([this.ensureStartedAt(), this.readAllFlat()]);
      const snap: CumulativeRailFunnelSnapshot = {
        ...flatMapToCounters(flat),
        startedAt,
        updatedAt: new Date().toISOString(),
        storage: "durable-object",
      };
      return Response.json(snap, { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  }
}

export function resetFunnelDoSeedFlagForTest(): void {
  // Clean v2 DO baseline does not seed pre-v2 smoke-test KV counts
}

/** Null when no Durable Object is bound. Throws when one is bound but cannot answer. */
export async function paymentGrant(
  env: GatewayEnv,
  grantRef: string,
  req: Omit<PaymentGrantRequest, "nowMs" | "ref">
): Promise<PaymentGrantResult | null> {
  if (!env.FUNNEL_DO) return null;
  // The lease makes every request repeatable.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 150 * attempt));
    try {
      const stub = env.FUNNEL_DO.get(env.FUNNEL_DO.idFromName("payment-grant:" + grantRef));
      // An object still running the older release would ignore `strict` and name
      // the key. It does not know this path, so it refuses instead.
      const res = await stub.fetch(`https://funnel-do/${req.strict ? "tx-grant" : "payment-grant"}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...req, ref: grantRef, nowMs: Date.now() }),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) return (await res.json()) as PaymentGrantResult;
    } catch {
      // try again
    }
  }
  throw new Error("Payment record unavailable");
}

export async function claimTrialKeyInDo(
  env: GatewayEnv,
  req: TrialClaimDoRequest
): Promise<TrialClaimDoResult | null> {
  if (!env.FUNNEL_DO) return null;
  try {
    const stub = env.FUNNEL_DO.get(env.FUNNEL_DO.idFromName(FUNNEL_DO_GLOBAL_NAME));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 800);
    try {
      const res = await stub.fetch("https://funnel-do/trial-claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        signal: ac.signal,
      });
      if (res.ok) {
        return (await res.json()) as TrialClaimDoResult;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Fall back to KV/memory gate if DO transiently unavailable
  }
  return null;
}

export async function recordRailFunnelDelta(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  deltas: Partial<Record<RailCounterKey, number>>,
  request?: Request
): Promise<void> {
  const effectiveDeltas = isInternalFleetRequest(request) ? mapDeltasToStaccInternal(deltas) : deltas;
  const cleanDeltas: Partial<Record<RailCounterKey, number>> = {};
  for (const [k, raw] of Object.entries(effectiveDeltas)) {
    if (!ALLOWED_KEYS_SET.has(k)) continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) cleanDeltas[k as RailCounterKey] = v;
  }
  if (Object.keys(cleanDeltas).length === 0) return;

  applyDeltasInPlace(runtime.railFunnel, cleanDeltas);
  syncTrialMetricsFromRailFunnel(runtime);

  if (env.FUNNEL_DO) {
    try {
      const stub = env.FUNNEL_DO.get(env.FUNNEL_DO.idFromName(FUNNEL_DO_GLOBAL_NAME));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 800);
      try {
        const res = await stub.fetch("https://funnel-do/inc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deltas: cleanDeltas }),
          signal: ac.signal,
        });
        if (res.ok) {
          const snap = (await res.json()) as CumulativeRailFunnelSnapshot;
          mergeMonotonicMaxInPlace(runtime.railFunnel, snap);
          syncTrialMetricsFromRailFunnel(runtime);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // fail open so DO glitches never impact RPC, Stripe, MPP, MCP, or A2A
    }
    return;
  }

  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const existingRaw = await env.HOLOSOL_TELEMETRY_KV.get(FUNNEL_CUMULATIVE_KV_KEY);
      const flat: Record<string, number> = existingRaw ? (JSON.parse(existingRaw) as Record<string, number>) : {};
      for (const [k, d] of Object.entries(cleanDeltas)) {
        flat[k] = normalizeCounterValue(k, (Number(flat[k] ?? 0) || 0) + Number(d));
      }
      const memFlat = countersToFlatMap(runtime.railFunnel);
      for (const k of ALL_RAIL_COUNTER_KEYS) {
        flat[k] = normalizeCounterValue(k, Math.max(Number(flat[k] ?? 0) || 0, memFlat[k]));
      }
      mergeMonotonicMaxInPlace(runtime.railFunnel, flatMapToCounters(flat));
      syncTrialMetricsFromRailFunnel(runtime);
      await env.HOLOSOL_TELEMETRY_KV.put(FUNNEL_CUMULATIVE_KV_KEY, JSON.stringify(flat), {
        expirationTtl: FUNNEL_KV_TTL_SECS,
      });
    } catch {
      // best effort KV persistence
    }
  }
}

export async function readCumulativeRailFunnel(
  env: GatewayEnv,
  runtime: EdgeRuntime
): Promise<CumulativeRailFunnelSnapshot> {
  syncTrialMetricsFromRailFunnel(runtime);
  const fallbackStartedAt = new Date(runtime.metrics.startedAtUnix * 1000).toISOString();

  if (env.FUNNEL_DO) {
    try {
      const stub = env.FUNNEL_DO.get(env.FUNNEL_DO.idFromName(FUNNEL_DO_GLOBAL_NAME));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1200);
      try {
        const res = await stub.fetch("https://funnel-do/snapshot", { method: "GET", signal: ac.signal });
        if (res.ok) {
          const snap = (await res.json()) as CumulativeRailFunnelSnapshot;
          // Return authoritative DO state directly (avoiding stale isolate contamination on clean baseline!)
          runtime.railFunnel.trial = { ...snap.trial };
          runtime.railFunnel.mpp = { ...snap.mpp };
          runtime.railFunnel.stripeCheckout = { ...snap.stripeCheckout };
          runtime.railFunnel.mcp = { ...snap.mcp };
          runtime.railFunnel.a2a = { ...snap.a2a };
          runtime.railFunnel.staccInternal = { ...snap.staccInternal };
          runtime.trialMetrics.trialKeysIssued = snap.trial.trialKeysIssued;
          runtime.trialMetrics.trialCallsServed = snap.trial.trialCallsServed;
          runtime.trialMetrics.trialConvertedToPaid = snap.trial.trialConvertedToPaid;
          return {
            ...snap,
            startedAt: snap.startedAt || fallbackStartedAt,
            updatedAt: snap.updatedAt || new Date().toISOString(),
            storage: "durable-object",
          };
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // fall through to KV/memory
    }
  }

  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const cumRaw = await env.HOLOSOL_TELEMETRY_KV.get(FUNNEL_CUMULATIVE_KV_KEY);
      const flat: Record<string, number> = cumRaw ? (JSON.parse(cumRaw) as Record<string, number>) : {};
      mergeMonotonicMaxInPlace(runtime.railFunnel, flatMapToCounters(flat));
      syncTrialMetricsFromRailFunnel(runtime);
      return {
        ...runtime.railFunnel,
        startedAt: fallbackStartedAt,
        updatedAt: new Date().toISOString(),
        storage: "kv",
      };
    } catch {
      // fall through to memory
    }
  }

  return {
    ...runtime.railFunnel,
    startedAt: fallbackStartedAt,
    updatedAt: new Date().toISOString(),
    storage: "memory",
  };
}
