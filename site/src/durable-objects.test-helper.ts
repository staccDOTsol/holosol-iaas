// Test double for the Durable Object binding: one object per name, storage that
// returns copies, real SQLite, and alarms that fire only when a test asks. A
// stopped object can no longer reach its storage, as on Cloudflare.
import { Database } from "bun:sqlite";
import { HolosolFunnelDO } from "./funnel-do";
import type { GatewayEnv, SessionLedgerEntry } from "./x402";

type Slot = { object: HolosolFunnelDO; data: Map<string, unknown>; db: Database; alarmAt: number | null; stopped: boolean };

export function fakeObjects(kv?: unknown) {
  const objects = new Map<string, Slot>();
  const ns = {
    kv,
    fault: {} as { down?: boolean; outdated?: RegExp; match?: (name: string, path: string, body: string) => "before" | "after" | undefined },
    objects,
    idFromName: (name: string) => name,
    get: (id: unknown) => ({
      fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
        const name = String(id);
        const path = new URL(String(url)).pathname;
        // An object that Cloudflare has not updated yet knows only the old paths.
        if (ns.fault.outdated?.test(name) && /^\/(ledger|tx-grant|card-charge)$/.test(path)) return new Response("Not Found", { status: 404 });
        const kind = ns.fault.down ? "before" : ns.fault.match?.(name, path, String(init?.body ?? ""));
        if (kind === "before") throw new Error("object unavailable");
        if (!objects.has(name)) objects.set(name, ns.start(new Map(), new Database(":memory:"), null));
        const res = await objects.get(name)!.object.fetch(new Request(url, init));
        // The change was made but the caller never hears about it.
        if (kind === "after") throw new Error("reply lost");
        return res;
      },
    }),
    start(data: Map<string, unknown>, db: Database, alarmAt: number | null) {
      const slot = { data, db, alarmAt, stopped: false } as Slot;
      const live = () => { if (slot.stopped) throw new Error("object was stopped"); };
      slot.object = new HolosolFunnelDO({
        storage: {
          get: async <T>(k: string) => { live(); return structuredClone(data.get(k)) as T | undefined; },
          sql: { exec: (query: string, ...args: never[]) => {
            live();
            const rows = db.query(query).all(...args) as Record<string, unknown>[];
            return { toArray: () => rows };
          } },
          put: async (k: string | Record<string, unknown>, v?: unknown) => {
            live();
            for (const [key, val] of typeof k === "string" ? [[k, v] as const] : Object.entries(k)) data.set(key, structuredClone(val));
          },
          deleteAll: async () => { live(); data.clear(); slot.alarmAt = null; },
          getAlarm: async () => slot.alarmAt,
          setAlarm: async (at: number) => { live(); slot.alarmAt = at; },
        },
      }, { HOLOSOL_TELEMETRY_KV: ns.kv } as Pick<GatewayEnv, "HOLOSOL_TELEMETRY_KV">);
      return slot;
    },
    /** Cloudflare may stop any object. Only storage and the alarm survive. */
    restart() {
      for (const [name, slot] of objects) {
        slot.stopped = true;
        objects.set(name, ns.start(slot.data, slot.db, slot.alarmAt));
      }
    },
    async alarms() {
      for (const slot of objects.values()) {
        if (slot.alarmAt === null) continue;
        slot.alarmAt = null;
        await slot.object.alarm();
      }
    },
    key: (token: string) =>
      (objects.get("session:" + token)?.data.get("ledger") as { session: SessionLedgerEntry } | undefined)?.session,
  };
  return ns;
}
