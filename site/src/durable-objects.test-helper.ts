// Test double for the Durable Object binding: one object per name, storage that
// returns copies, and alarms that fire only when a test asks.
import { HolosolFunnelDO } from "./funnel-do";
import type { GatewayEnv, SessionLedgerEntry } from "./x402";

export function fakeObjects(kv?: unknown) {
  const objects = new Map<string, { object: HolosolFunnelDO; data: Map<string, unknown>; alarmAt: number | null }>();
  const ns = {
    kv,
    fault: {} as { down?: boolean; match?: (name: string, path: string, body: string) => "before" | "after" | undefined },
    objects,
    idFromName: (name: string) => name,
    get: (id: unknown) => ({
      fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
        const name = String(id);
        const kind = ns.fault.down ? "before" : ns.fault.match?.(name, new URL(String(url)).pathname, String(init?.body ?? ""));
        if (kind === "before") throw new Error("object unavailable");
        if (!objects.has(name)) objects.set(name, ns.start(new Map(), null));
        const res = await objects.get(name)!.object.fetch(new Request(url, init));
        // The change was made but the caller never hears about it.
        if (kind === "after") throw new Error("reply lost");
        return res;
      },
    }),
    start(data: Map<string, unknown>, alarmAt: number | null) {
      const slot = { data, alarmAt } as { object: HolosolFunnelDO; data: Map<string, unknown>; alarmAt: number | null };
      slot.object = new HolosolFunnelDO({
        storage: {
          get: async <T>(k: string) => structuredClone(data.get(k)) as T | undefined,
          put: async (k: string | Record<string, unknown>, v?: unknown) => {
            for (const [key, val] of typeof k === "string" ? [[k, v] as const] : Object.entries(k)) data.set(key, structuredClone(val));
          },
          getAlarm: async () => slot.alarmAt,
          setAlarm: async (at: number) => { slot.alarmAt = at; },
        },
      }, { HOLOSOL_TELEMETRY_KV: ns.kv } as Pick<GatewayEnv, "HOLOSOL_TELEMETRY_KV">);
      return slot;
    },
    /** Cloudflare may stop any object. Only storage and the alarm survive. */
    restart() {
      for (const [name, slot] of objects) objects.set(name, ns.start(slot.data, slot.alarmAt));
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
