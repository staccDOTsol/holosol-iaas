import { afterEach, expect, test } from "bun:test";
import { fakeObjects } from "./durable-objects.test-helper";
import worker from "./index";
import { DEFAULT_EVM_UPSTREAMS, type GatewayEnv } from "./x402";

const KEY = "hs_draw_fixture_01";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function setup(over: Record<string, unknown> = {}, session: Record<string, unknown> = {}) {
  const data = new Map([["session:" + KEY, JSON.stringify({ token: KEY, payer: "p", credits: 1_500, createdAtMs: 1, updatedAtMs: 1, ...session })]]);
  const kv = {
    get: async (k: string) => data.get(k) ?? null,
    put: async (k: string, v: string) => { data.set(k, v); },
    delete: async (k: string) => { data.delete(k); },
  };
  const objects = fakeObjects(kv);
  const env = {
    RPC_ORIGIN: "https://holosol.xyz", REPO_AGAVE: "", REPO_IAAS: "", NOFLOWERS_CA: "0x1", ELYSIUM_RPC: "https://outside.test",
    TREASURY_SOL: "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth", HELIUS_RPC_URL: "https://helius.test",
    HOLOSOL_TELEMETRY_KV: kv, FUNNEL_DO: objects, HOLOSOL_FLEET_TOKEN: "fleet", ...over,
  } as unknown as GatewayEnv;
  const call = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(new Request("https://holosol.xyz" + path, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), env as never);
  const draw = async (drawId: string, credits: number, headers: Record<string, string> = { "x-holosol-fleet-token": "fleet" }, sessionToken = KEY) => {
    const r = await call("/api/internal/session-draw", { sessionToken, credits, drawId }, headers);
    return [r.status, ((await r.json()) as { credits?: number }).credits];
  };
  const balance = () => [...objects.objects].map(([, o]) => o.data.get("ledger") as { session: { credits: number } } | undefined).find(Boolean)?.session.credits;
  return { env, objects, call, draw, balance };
}

test("a server draws what the key has, and a repeated draw takes nothing more", async () => {
  const t = setup();
  expect(await t.draw("lt1:0", 1_000)).toEqual([200, 1_000]);
  expect(await t.draw("lt1:0", 1_000)).toEqual([200, 1_000]);
  expect(t.balance()).toBe(500);
  expect(await t.draw("chi1:0", 1_000)).toEqual([200, 500]);
  expect(await t.draw("chi1:1", 1_000)).toEqual([200, 0]);
  expect(await t.draw("lt1:0", 1_000)).toEqual([200, 1_000]);
  expect(t.balance()).toBe(0);
});

test("draws at the same moment never exceed the balance", async () => {
  const t = setup();
  const got = await Promise.all(Array.from({ length: 12 }, (_, i) => t.draw("n:" + i, 400)));
  expect(got.reduce((sum, [, c]) => sum + Number(c), 0)).toBe(1_500);
  expect(t.balance()).toBe(0);
});

test("only our servers can draw, and never from a trial or unknown key", async () => {
  const t = setup();
  for (const h of [{}, { "x-holosol-fleet-token": "wrong" }, { authorization: "Bearer " + KEY }] as Record<string, string>[]) {
    expect((await t.draw("a:0", 10, h))[0]).toBe(401);
  }
  const own = { "x-holosol-fleet-token": "fleet" };
  expect((await t.draw("a:0", -5))[0]).toBe(400);
  expect((await t.draw("a:0", 50_000))[0]).toBe(400);
  expect((await t.draw("a b", 10))[0]).toBe(400);
  expect((await t.draw("a:0", 10, own, "fleet"))[0]).toBe(400);
  expect(await t.draw("a:0", 10, own, "hs_never_sold_01")).toEqual([200, 0]);
  expect(await setup({}, { isTrial: true }).draw("a:0", 10)).toEqual([200, 0]);
  t.objects.fault.down = true;
  expect((await t.draw("a:1", 10))[0]).toBe(503);
}, 20_000);

test("with own machines only, no call leaves our servers even when they all fail", async () => {
  const run = async (ownedOnlyLanes: string | undefined) => {
    const t = setup({ OWNED_ONLY: ownedOnlyLanes }, { credits: 1_000_000 });
    const hosts = new Set<string>();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      hosts.add(new URL(input instanceof Request ? input.url : String(input)).hostname);
      return new Response("down", { status: 503 });
    }) as unknown as typeof fetch;
    const key = { "x-holosol-session": KEY };
    const rpc = (method: string, params: unknown[] = []) => ({ jsonrpc: "2.0", id: 1, method, params });
    await t.call("/rpc", rpc("getSlot"), key);
    await t.call("/rpc", rpc("sendTransaction", ["AA=="]), key);
    await t.call("/rpc", rpc("getProgramAccounts", ["11111111111111111111111111111111"]), key);
    for (const chain of Object.keys(DEFAULT_EVM_UPSTREAMS)) await t.call("/evm/" + chain, rpc("eth_blockNumber"), key);
    await t.call("/x402/claim", { chain: "solana", txHash: "5".repeat(88) });
    await t.call("/x402/claim", { chain: "base", txHash: "0x" + "a".repeat(64) });
    await worker.fetch(new Request("https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D"), t.env as never);
    return [...hosts].filter((h) => !/(^|\.)holosol\.xyz$/.test(h));
  };
  expect((await run(undefined)).length).toBeGreaterThan(5);
  expect(await run("solana,evm")).toEqual([]);
}, 60_000);
