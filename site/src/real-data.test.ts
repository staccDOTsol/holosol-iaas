import { expect, test } from "bun:test";
import worker from "./index";
import type { GatewayEnv } from "./x402";

const ENV = {
  TREASURY_SOL: "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth",
  TREASURY_USDC_ATA: "BgfAes9oQmYS6sa2LefzNwdkAA1mwTq9iDZxVDhaxKDZ",
  FLEET_NODES: JSON.stringify([
    { name: "holosol-lt-1", region: "LT-Siauliai", url: "https://lt1.mock.test", hourlyBurnEur: 0.2652, mode: "active" },
  ]),
} as unknown as GatewayEnv;

test("with every source down, the public stats show nothing rather than stand-in numbers", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
  const get = (path: string) => worker.fetch(new Request(`https://holosol.xyz${path}`), ENV as never);
  try {
    const stats = (await (await get("/api/fleet-stats?fresh=1")).json()) as Record<string, any>;
    expect(stats.pmf.cherryCreditEur).toBeNull();
    expect(stats.pmf.cherryCreditSource).toBe("unavailable");
    expect(stats.pmf.cherryRunwayDays).toBeNull();
    expect(stats.ftlProof.live).toBe(false);
    expect(stats.ftlProof.filterPrograms).toBeNull();
    expect(stats.pmf.stacc.activeApps).not.toContain("kash-mac");

    const stream = (await (await get("/api/stream-info")).json()) as Record<string, any>;
    expect(stream.ramRingCapacitySlots).toBeNull();

    const html = await (await get("/?lens=live")).text();
    expect(html).toContain("n/a DEXS");
    expect(html).toContain("credit not synced");
    for (const madeUp of ["37 DEXS", "INCUMBENT (live rate)", "14/14 SOVEREIGN", "100% LOCAL E8"]) {
      expect(html).not.toContain(madeUp);
    }

    const pricing = await (await get("/x402/pricing")).text();
    expect(pricing).not.toContain("Helius LaserStream Yellowstone gRPC via x402");
  } finally {
    globalThis.fetch = origFetch;
  }
});
