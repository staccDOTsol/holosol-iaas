// Regional Durable Object that keeps origin connections warm across 120s
// probe gaps and refreshes a tiny hot cache (getSlot / eth_blockNumber) every
// second. The Worker sends only zero-SDK /s/ traffic here; all live values are
// fetched from the nearest real Holosol node, never fabricated.
import type { DurableObjectStateLike } from "./funnel-do";

const PROXY_STATE_KEY = "__proxy_state";
const PROXY_IDLE_MS = 30 * 60_000;
const PROXY_REFRESH_MS = 500;
const PROXY_MAX_CACHE_AGE_MS = 4000;
const ALLOWED_HOSTS = new Set(["chi1.holosol.xyz", "lt1.holosol.xyz"]);
const EVM_CHAINS = [
  "arbitrum",
  "avalanche",
  "base",
  "bnb",
  "elysium",
  "ethereum",
  "hyperevm",
  "monad",
  "optimism",
  "polygon",
  "robinhood",
  "sei",
  "xlayer",
];

interface ProxyPersisted {
  region?: string;
  lastUsedMs?: number;
}

interface CacheEntry {
  body: ArrayBuffer;
  status: number;
  contentType: string;
  plane: string | null;
  shardPlane: string | null;
  archiveSource: string | null;
  fetchedAt: number;
}

interface ProxyReq {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  region?: string;
}

interface ProxyEnv {
  HOLOSOL_FLEET_TOKEN?: string;
}

export class EdgeProxy {
  private cache = new Map<string, CacheEntry>();
  private region: string | null = null;
  private lastUsedMs = 0;
  private lastPersistMs = 0;

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env?: ProxyEnv
  ) {}

  private async loadMeta(): Promise<ProxyPersisted> {
    const storage = this.state.storage;
    const raw = storage?.get ? await storage.get<ProxyPersisted>(PROXY_STATE_KEY) : undefined;
    if (raw?.region) this.region = raw.region;
    if (typeof raw?.lastUsedMs === "number") this.lastUsedMs = Math.max(this.lastUsedMs, raw.lastUsedMs);
    return raw ?? {};
  }

  private async touch(region?: string): Promise<void> {
    const now = Date.now();
    this.lastUsedMs = now;
    if (region) this.region = region;
    if (now - this.lastPersistMs < 30_000) {
      // still make sure an alarm is scheduled
      await this.ensureAlarm(now + PROXY_REFRESH_MS);
      return;
    }
    this.lastPersistMs = now;
    const storage = this.state.storage;
    if (storage?.put) {
      await storage.put({
        [PROXY_STATE_KEY]: { region: this.region ?? undefined, lastUsedMs: now } satisfies ProxyPersisted,
      });
    }
    await this.ensureAlarm(now + PROXY_REFRESH_MS);
  }

  private async ensureAlarm(atMs: number): Promise<void> {
    const storage = this.state.storage;
    if (!storage?.setAlarm) return;
    const existing = await storage.getAlarm?.();
    if (existing == null || existing > atMs + PROXY_REFRESH_MS) {
      await storage.setAlarm(atMs);
    }
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const fleet = (this.env?.HOLOSOL_FLEET_TOKEN || "").trim();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "accept": "application/json",
    };
    if (fleet) {
      headers.authorization = `Bearer ${fleet}`;
      headers["x-holosol-fleet-token"] = fleet;
      headers["x-holosol-app"] = "holosol-edge";
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
    }
    return headers;
  }

  private cacheKeyFor(url: string, body: string | undefined): string | null {
    if (!body) return null;
    try {
      const parsed = JSON.parse(body) as { method?: unknown; params?: unknown };
      if (typeof parsed.method !== "string") return null;
      const params = Array.isArray(parsed.params) ? parsed.params : [];
      let hot = false;
      if (parsed.method === "getSlot" || parsed.method === "getBlockHeight") {
        hot = true;
      } else if (parsed.method === "eth_blockNumber") {
        hot = params.length === 0;
      } else if (parsed.method === "eth_getBlockByNumber") {
        hot =
          (params[0] === "latest" || params[0] === undefined) &&
          (params[1] === false || params[1] === undefined);
      } else if (parsed.method === "eth_call" && params[0] && typeof params[0] === "object" && !Array.isArray(params[0])) {
        const call = params[0] as Record<string, unknown>;
        const tag = params[1];
        hot =
          String(call.to ?? "").toLowerCase() === "0xca11bde05977b3631167028862be2a173976ca11" &&
          String(call.data ?? "").toLowerCase().startsWith("0x82ad56cb") &&
          (tag === undefined || tag === "latest");
      }
      if (!hot) return null;
      return `${url}|${parsed.method}|${JSON.stringify(params)}`;
    } catch {
      return null;
    }
  }

  private selectHeaders(resp: Response): {
    contentType: string;
    plane: string | null;
    shardPlane: string | null;
    archiveSource: string | null;
  } {
    return {
      contentType: resp.headers.get("content-type") || "application/json",
      plane: resp.headers.get("x-holosol-plane"),
      shardPlane: resp.headers.get("x-holosol-shard-plane"),
      archiveSource: resp.headers.get("x-holo-archive-source"),
    };
  }

  private responseFromEntry(entry: CacheEntry, requestBody?: string): Response {
    let body = entry.body.slice(0);
    if (requestBody) {
      try {
        const reqObj = JSON.parse(requestBody) as { id?: unknown };
        if (reqObj && "id" in reqObj) {
          const cached = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
          if (cached && typeof cached === "object") {
            cached.id = reqObj.id;
            body = new TextEncoder().encode(JSON.stringify(cached)).buffer;
          }
        }
      } catch {
        // serve the raw cached body if it is not patchable JSON
      }
    }
    const headers: Record<string, string> = {
      "content-type": entry.contentType,
    };
    if (entry.plane) headers["x-holosol-plane"] = entry.plane;
    if (entry.shardPlane) headers["x-holosol-shard-plane"] = entry.shardPlane;
    if (entry.archiveSource) headers["x-holo-archive-source"] = entry.archiveSource;
    return new Response(body, { status: entry.status, headers });
  }

  private async fetchOrigin(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
    forceStore = false
  ): Promise<Response> {
    const cacheKey = forceStore ? null : this.cacheKeyFor(url, body);
    if (cacheKey) {
      const hit = this.cache.get(cacheKey);
      if (hit && Date.now() - hit.fetchedAt <= PROXY_MAX_CACHE_AGE_MS) {
        return this.responseFromEntry(hit, body);
      }
    }
    const resp = await fetch(url, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : body,
      signal: AbortSignal.timeout(12_000),
    });
    const buf = await resp.arrayBuffer();
    const selected = this.selectHeaders(resp);
    const storeKey = this.cacheKeyFor(url, body);
    if (storeKey && resp.status === 200) {
      try {
        const text = new TextDecoder().decode(buf);
        const obj = JSON.parse(text) as { error?: unknown; result?: unknown };
        if (!obj.error && obj.result !== undefined && obj.result !== null) {
          this.cache.set(storeKey, {
            body: buf.slice(0),
            status: resp.status,
            contentType: selected.contentType,
            plane: selected.plane,
            shardPlane: selected.shardPlane,
            archiveSource: selected.archiveSource,
            fetchedAt: Date.now(),
          });
        }
      } catch {
        // not JSON, don't cache
      }
    }
    const outHeaders: Record<string, string> = {
      "content-type": selected.contentType,
    };
    if (selected.plane) outHeaders["x-holosol-plane"] = selected.plane;
    if (selected.shardPlane) outHeaders["x-holosol-shard-plane"] = selected.shardPlane;
    if (selected.archiveSource) outHeaders["x-holo-archive-source"] = selected.archiveSource;
    return new Response(buf, { status: resp.status, headers: outHeaders });
  }

  async handle(request: Request): Promise<Response> {
    let req: ProxyReq | null = null;
    try {
      req = (await request.json()) as ProxyReq;
    } catch {
      return Response.json({ error: "invalid proxy request" }, { status: 400, headers: { "x-holo-proxy-error": "1" } });
    }
    if (!req || typeof req.url !== "string") {
      return Response.json({ error: "missing url" }, { status: 400, headers: { "x-holo-proxy-error": "1" } });
    }
    let target: URL;
    try {
      target = new URL(req.url);
    } catch {
      return Response.json({ error: "bad url" }, { status: 400, headers: { "x-holo-proxy-error": "1" } });
    }
    if (target.protocol !== "https:" || !ALLOWED_HOSTS.has(target.hostname)) {
      return Response.json({ error: "target not allowed" }, { status: 403, headers: { "x-holo-proxy-error": "1" } });
    }
    await this.touch(req.region);
    const method = (req.method || "POST").toUpperCase();
    const headers = this.buildHeaders(req.headers);
    try {
      return await this.fetchOrigin(req.url, method, headers, req.body, false);
    } catch {
      return Response.json({ error: "proxy fetch failed" }, { status: 502, headers: { "x-holo-proxy-error": "1" } });
    }
  }

  private async refreshHot(region: string): Promise<void> {
    const evmHost = region === "enam" ? "https://chi1.holosol.xyz" : "https://lt1.holosol.xyz";
    const headers = this.buildHeaders();
    const tasks: Array<Promise<unknown>> = [];
    // Solana leaf is always chi-1
    for (const solParams of [[], [{ commitment: "processed" }]]) {
      const solBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: solParams });
      tasks.push(
        this.fetchOrigin("https://chi1.holosol.xyz/", "POST", headers, solBody, true).catch(() => {})
      );
    }
    for (const chain of EVM_CHAINS) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
      tasks.push(
        this.fetchOrigin(`${evmHost}/evm/${chain}`, "POST", headers, body, true).catch(() => {})
      );
    }
    await Promise.all(tasks);
  }

  async alarm(): Promise<void> {
    const meta = await this.loadMeta();
    const now = Date.now();
    const lastUsed = Math.max(this.lastUsedMs, meta.lastUsedMs ?? 0);
    if (!lastUsed || now - lastUsed > PROXY_IDLE_MS) {
      return;
    }
    const region = this.region || meta.region || "enam";
    const refresh = this.refreshHot(region).catch(() => {});
    // Do not hold the Durable Object input gate open for the upstream RTT;
    // queue refresh work outside the gate when the runtime supports waitUntil.
    if (typeof this.state.waitUntil === "function") {
      this.state.waitUntil(refresh);
    } else {
      await refresh;
    }
    const storage = this.state.storage;
    if (storage?.setAlarm) await storage.setAlarm(Date.now() + PROXY_REFRESH_MS);
  }
}
