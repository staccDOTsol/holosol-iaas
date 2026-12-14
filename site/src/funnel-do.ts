import type { EdgeRuntime, GatewayEnv } from "./x402";

export interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

interface SqlCursorLike {
  toArray(): Array<Record<string, unknown>>;
}

interface DurableObjectStorageLike {
  sql?: {
    exec(query: string, ...bindings: unknown[]): SqlCursorLike;
  };
  get?<T = unknown>(key: string): Promise<T | undefined>;
  put?(key: string, value: unknown): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
}

export interface CumulativeRailFunnelCounters {
  trial: {
    trialKeysIssued: number;
    trialCallsServed: number;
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
}

export interface CumulativeRailFunnelSnapshot extends CumulativeRailFunnelCounters {
  updatedAt: string;
  storage: "durable-object" | "kv" | "memory";
}

export type RailCounterKey =
  | "trial.trialKeysIssued"
  | "trial.trialCallsServed"
  | "trial.trialConvertedToPaid"
  | "mpp.challengesIssued"
  | "mpp.intentsCreated"
  | "mpp.intentsReused"
  | "mpp.settlementsSucceeded"
  | "mpp.usdSettled"
  | "mpp.creditsMinted"
  | "stripeCheckout.sessionsCreated"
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
  | "a2a.sendMessagePaid";

export const ALL_RAIL_COUNTER_KEYS: readonly RailCounterKey[] = [
  "trial.trialKeysIssued",
  "trial.trialCallsServed",
  "trial.trialConvertedToPaid",
  "mpp.challengesIssued",
  "mpp.intentsCreated",
  "mpp.intentsReused",
  "mpp.settlementsSucceeded",
  "mpp.usdSettled",
  "mpp.creditsMinted",
  "stripeCheckout.sessionsCreated",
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
] as const;

const ALLOWED_KEYS_SET = new Set<string>(ALL_RAIL_COUNTER_KEYS);
const FLOAT_KEYS_SET = new Set<string>(["mpp.usdSettled", "stripeCheckout.usdSettled"]);

const FUNNEL_CUMULATIVE_KV_KEY = "funnel:cumulative:v1";
const LEGACY_TELEMETRY_KV_KEY = "telemetry:v1";
const FUNNEL_DO_GLOBAL_NAME = "global-v1";
const FUNNEL_KV_TTL_SECS = 365 * 24 * 3600;

export function createEmptyRailFunnelCounters(): CumulativeRailFunnelCounters {
  return {
    trial: {
      trialKeysIssued: 0,
      trialCallsServed: 0,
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
  };
}

function countersToFlatMap(c: CumulativeRailFunnelCounters): Record<RailCounterKey, number> {
  return {
    "trial.trialKeysIssued": c.trial.trialKeysIssued,
    "trial.trialCallsServed": c.trial.trialCallsServed,
    "trial.trialConvertedToPaid": c.trial.trialConvertedToPaid,
    "mpp.challengesIssued": c.mpp.challengesIssued,
    "mpp.intentsCreated": c.mpp.intentsCreated,
    "mpp.intentsReused": c.mpp.intentsReused,
    "mpp.settlementsSucceeded": c.mpp.settlementsSucceeded,
    "mpp.usdSettled": c.mpp.usdSettled,
    "mpp.creditsMinted": c.mpp.creditsMinted,
    "stripeCheckout.sessionsCreated": c.stripeCheckout.sessionsCreated,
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

export class HolosolFunnelDO {
  private readonly state: DurableObjectStateLike;
  private initializedSql = false;
  private memFallback: Record<string, number> = {};

  constructor(state: DurableObjectStateLike) {
    this.state = state;
  }

  private ensureSqlTable(): boolean {
    const sql = this.state.storage?.sql;
    if (!sql) return false;
    if (!this.initializedSql) {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS rail_counters (key TEXT PRIMARY KEY, val REAL NOT NULL DEFAULT 0)"
      );
      this.initializedSql = true;
    }
    return true;
  }

  private async readAllFlat(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    if (this.ensureSqlTable()) {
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
      const stored = await this.state.storage.get<Record<string, number>>("rail_counters_v1");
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
    if (this.ensureSqlTable()) {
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
      await this.state.storage.put("rail_counters_v1", flat);
    } else {
      this.memFallback = { ...flat };
    }
    return {
      ...flatMapToCounters(flat),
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
    if (request.method === "GET" && url.pathname === "/snapshot") {
      const flat = await this.readAllFlat();
      const snap: CumulativeRailFunnelSnapshot = {
        ...flatMapToCounters(flat),
        updatedAt: new Date().toISOString(),
        storage: "durable-object",
      };
      return Response.json(snap, { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  }
}

let legacyKvSeededToDo = false;

export function resetFunnelDoSeedFlagForTest(): void {
  legacyKvSeededToDo = false;
}

async function seedLegacyKvFloorsIntoDo(env: GatewayEnv, runtime: EdgeRuntime): Promise<void> {
  if (legacyKvSeededToDo || !env.FUNNEL_DO) return;
  legacyKvSeededToDo = true;
  const floors: Record<string, number> = {};
  if (runtime.trialMetrics.trialKeysIssued > 0) floors["trial.trialKeysIssued"] = runtime.trialMetrics.trialKeysIssued;
  if (runtime.trialMetrics.trialCallsServed > 0) floors["trial.trialCallsServed"] = runtime.trialMetrics.trialCallsServed;
  if (runtime.trialMetrics.trialConvertedToPaid > 0) floors["trial.trialConvertedToPaid"] = runtime.trialMetrics.trialConvertedToPaid;

  if (env.HOLOSOL_TELEMETRY_KV) {
    try {
      const [legacyRaw, cumRaw] = await Promise.all([
        env.HOLOSOL_TELEMETRY_KV.get(LEGACY_TELEMETRY_KV_KEY),
        env.HOLOSOL_TELEMETRY_KV.get(FUNNEL_CUMULATIVE_KV_KEY),
      ]);
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw) as {
          trialKeysIssued?: number;
          trialCallsServed?: number;
          trialConvertedToPaid?: number;
        };
        if (Number(legacy.trialKeysIssued) > 0) {
          floors["trial.trialKeysIssued"] = Math.max(floors["trial.trialKeysIssued"] ?? 0, Number(legacy.trialKeysIssued));
        }
        if (Number(legacy.trialCallsServed) > 0) {
          floors["trial.trialCallsServed"] = Math.max(floors["trial.trialCallsServed"] ?? 0, Number(legacy.trialCallsServed));
        }
        if (Number(legacy.trialConvertedToPaid) > 0) {
          floors["trial.trialConvertedToPaid"] = Math.max(
            floors["trial.trialConvertedToPaid"] ?? 0,
            Number(legacy.trialConvertedToPaid)
          );
        }
      }
      if (cumRaw) {
        const cum = JSON.parse(cumRaw) as Record<string, number>;
        for (const k of ALL_RAIL_COUNTER_KEYS) {
          const v = Number(cum[k] ?? 0);
          if (Number.isFinite(v) && v > 0) {
            floors[k] = Math.max(floors[k] ?? 0, v);
          }
        }
      }
    } catch {
      // ignore KV seed error
    }
  }
  if (Object.keys(floors).length === 0) return;
  try {
    const stub = env.FUNNEL_DO.get(env.FUNNEL_DO.idFromName(FUNNEL_DO_GLOBAL_NAME));
    await stub.fetch("https://funnel-do/inc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ floors }),
    });
  } catch {
    // fail open
  }
}

export async function recordRailFunnelDelta(
  env: GatewayEnv,
  runtime: EdgeRuntime,
  deltas: Partial<Record<RailCounterKey, number>>
): Promise<void> {
  const cleanDeltas: Partial<Record<RailCounterKey, number>> = {};
  for (const [k, raw] of Object.entries(deltas)) {
    if (!ALLOWED_KEYS_SET.has(k)) continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) cleanDeltas[k as RailCounterKey] = v;
  }
  if (Object.keys(cleanDeltas).length === 0) return;

  applyDeltasInPlace(runtime.railFunnel, cleanDeltas);
  syncTrialMetricsFromRailFunnel(runtime);

  if (env.FUNNEL_DO) {
    try {
      await seedLegacyKvFloorsIntoDo(env, runtime);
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

  if (env.FUNNEL_DO) {
    try {
      await seedLegacyKvFloorsIntoDo(env, runtime);
      const stub = env.FUNNEL_DO.get(env.FUNNEL_DO.idFromName(FUNNEL_DO_GLOBAL_NAME));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1200);
      try {
        const res = await stub.fetch("https://funnel-do/snapshot", { method: "GET", signal: ac.signal });
        if (res.ok) {
          const snap = (await res.json()) as CumulativeRailFunnelSnapshot;
          mergeMonotonicMaxInPlace(runtime.railFunnel, snap);
          syncTrialMetricsFromRailFunnel(runtime);
          return {
            ...runtime.railFunnel,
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
      const [cumRaw, legacyRaw] = await Promise.all([
        env.HOLOSOL_TELEMETRY_KV.get(FUNNEL_CUMULATIVE_KV_KEY),
        env.HOLOSOL_TELEMETRY_KV.get(LEGACY_TELEMETRY_KV_KEY),
      ]);
      const flat: Record<string, number> = cumRaw ? (JSON.parse(cumRaw) as Record<string, number>) : {};
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw) as {
          trialKeysIssued?: number;
          trialCallsServed?: number;
          trialConvertedToPaid?: number;
        };
        if (Number(legacy.trialKeysIssued) > 0) {
          flat["trial.trialKeysIssued"] = Math.max(Number(flat["trial.trialKeysIssued"] ?? 0), Number(legacy.trialKeysIssued));
        }
        if (Number(legacy.trialCallsServed) > 0) {
          flat["trial.trialCallsServed"] = Math.max(Number(flat["trial.trialCallsServed"] ?? 0), Number(legacy.trialCallsServed));
        }
        if (Number(legacy.trialConvertedToPaid) > 0) {
          flat["trial.trialConvertedToPaid"] = Math.max(
            Number(flat["trial.trialConvertedToPaid"] ?? 0),
            Number(legacy.trialConvertedToPaid)
          );
        }
      }
      mergeMonotonicMaxInPlace(runtime.railFunnel, flatMapToCounters(flat));
      syncTrialMetricsFromRailFunnel(runtime);
      return {
        ...runtime.railFunnel,
        updatedAt: new Date().toISOString(),
        storage: "kv",
      };
    } catch {
      // fall through to memory
    }
  }

  return {
    ...runtime.railFunnel,
    updatedAt: new Date().toISOString(),
    storage: "memory",
  };
}
