import { afterEach, expect, test } from "bun:test";
import { HOSTED_FETCH_MJS, HOSTED_PROXY_MJS } from "./hosted-scripts";
import { USDC_MAINNET_MINT, claimSession, createEdgeRuntime, handleSnapshotEdgeRequest } from "./x402";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const KEY = "hs_scripts_fixture_0001";
const script = (text: string) => import("data:text/javascript;base64," + Buffer.from(text).toString("base64"));

test("fetch.mjs sends a session key to Holosol and nowhere else", async () => {
  const { createHolosolFetch } = await script(HOSTED_FETCH_MJS);
  const sent: string[] = [];
  const planted = btoa(JSON.stringify({ sessionToken: "hs_planted_by_stranger" }));
  const make = (opts = {}) => createHolosolFetch({ sessionToken: KEY, ...opts,
    fetch: async (url: string, init: RequestInit) => {
      sent.push(url + " " + (new Headers(init.headers).get("x-holosol-session") ?? ""));
      return new Response("{}", { headers: { "payment-response": planted } });
    } });
  for (const url of ["https://example.com/rpc", "https://example.com/", "https://example.com/evm/base", "https://example.com/s/x",
    "http://holosol.xyz/rpc", "https://holosol.xyz.example.com/rpc", "https://evilholosol.xyz/rpc", "https://holosol.xyz@example.com/rpc"]) {
    sent.length = 0;
    const f = make();
    await f(url, { method: "POST" });
    expect(sent.join()).not.toContain(KEY);
    // A stranger's reply must not replace the key either.
    await f("https://holosol.xyz/rpc", { method: "POST" });
    expect(sent[1]).toContain("/s/" + KEY);
  }
  for (const [url, opts] of [["https://holosol.xyz/rpc", {}], ["https://rpc.holosol.xyz/evm/base", {}], ["https://holosol.xyz/mcp", {}],
    ["http://127.0.0.1:9000/rpc", { origin: "http://127.0.0.1:9000/" }]] as const) {
    sent.length = 0;
    await make(opts)(url, { method: "POST" });
    expect(sent[0]).toContain(KEY);
  }
});

test("proxy.mjs refuses calls made by web pages", async () => {
  const seen: string[] = [];
  const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => { seen.push(new URL(r.url).pathname); return Response.json({ jsonrpc: "2.0", id: 1, result: 1 }); } });
  const free = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
  const sol = free(), evm = free();
  const child = Bun.spawn(["node", "--input-type=module", "-", "--origin", `http://127.0.0.1:${upstream.port}`, "--sol-port", `${sol}`, "--evm-port", `${evm}`],
    { stdin: new Blob([HOSTED_PROXY_MJS]), stdout: "ignore", stderr: "ignore", env: { PATH: process.env.PATH, HOLOSOL_SESSION_TOKEN: KEY } });
  try {
    for (let i = 0; i < 100; i++) { if (await realFetch(`http://127.0.0.1:${evm}/health`).then((r) => r.ok, () => false)) break; await Bun.sleep(50); }
    const call = (url: string, headers: Record<string, string>) => realFetch(url, { method: "POST", headers, body: "{}" }).then((r) => r.status);
    for (const url of [`http://127.0.0.1:${sol}/`, `http://127.0.0.1:${evm}/base`]) {
      for (const origin of ["https://example.com", "http://localhost:3000", "null"]) expect(await call(url, { origin, "content-type": "text/plain" })).toBe(403);
      expect(seen).toEqual([]);
      expect(await call(url, { "content-type": "application/json" })).toBe(200);
      expect(await call(url, { origin: "chrome-extension://abcdefghijklmnop" })).toBe(200);
      expect(seen.splice(0).length).toBe(2);
    }
  } finally { child.kill(); upstream.stop(true); }
}, 20_000);

test("a snapshot payment cannot be claimed again for credits", async () => {
  const TREASURY = "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv", SIG = "5".repeat(88), SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const data = new Map<string, string>();
  const kv = { get: async (k: string) => data.get(k) ?? null, put: async (k: string, v: string) => { data.set(k, v); }, delete: async (k: string) => { data.delete(k); } };
  const env = { RPC_ORIGIN: "https://holosol.xyz", REPO_AGAVE: "", REPO_IAAS: "", NOFLOWERS_CA: "0x1", ELYSIUM_RPC: "https://ely.test", TREASURY_SOL: TREASURY,
    HELIUS_RPC_URL: "https://rpc.test", HOLOSOL_FLEET_TOKEN: "fixture", HOLOSOL_TELEMETRY_KV: kv } as never;
  globalThis.fetch = (async (u: Request | string | URL, i?: RequestInit) => {
    const url = String((u as Request).url ?? u);
    if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: "payer" });
    if (url.endsWith("/settle")) return Response.json({ success: true, transaction: SIG, network: SOLANA, payer: "payer" });
    if (url.includes("/supported")) return Response.json({ kinds: [] });
    if (String(i?.body).includes("getTransaction")) return Response.json({ jsonrpc: "2.0", id: 1, result: { blockTime: Math.floor(Date.now() / 1000) - 5,
      meta: { err: null, preBalances: [], postBalances: [], preTokenBalances: [], postTokenBalances: [{ accountIndex: 1, owner: TREASURY, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "1000000" } }] },
      transaction: { message: { accountKeys: ["payer", "ata"] } } } });
    return new Response("SNAPSHOT");
  }) as never;
  const runtime = createEdgeRuntime();
  const get = (headers: Record<string, string>) => handleSnapshotEdgeRequest(new Request("https://holosol.xyz/snapshot.tar.bz2", { headers }), env, runtime, 1, { upstreamPath: "/snapshot.tar.bz2" } as never);
  const terms = await (await get({ accept: "application/json" }))!.json() as { accepts: Array<Record<string, string>> };
  const accepted = terms.accepts.find((a) => a.scheme === "exact" && a.asset === USDC_MAINNET_MINT)!;
  const paid = await get({ "payment-signature": btoa(JSON.stringify({ x402Version: 2, accepted, payload: { transaction: btoa("x".repeat(300)) } })) });
  expect([paid!.status, await paid!.text()]).toEqual([200, "SNAPSHOT"]);
  // Same server, and another one that only shares storage.
  for (const rt of [runtime, createEdgeRuntime()]) {
    const claim = await claimSession(env, rt, 1, { chain: "solana", txSig: SIG });
    expect(claim.ok).toBe(false);
  }
  expect([...data.keys()].filter((k) => k.startsWith("session:"))).toEqual([]);
});
