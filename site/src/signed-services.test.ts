import { afterEach, describe, expect, test } from "bun:test";
import {
  createEdgeRuntime, decodeHeaderJson, encodeHeaderJson, handleArenaAllocatePost, handleBridgeQuotePost,
  type GatewayEnv,
} from "./x402";

// Both paid services decoded the payment header with a function that did not
// exist, so any signed request crashed. The payment provider here is fake.
const FAC = "https://fac.test";
const origFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = origFetch; });

type Accept = { scheme: string; network: string; asset: string; amount: string; payTo: string; extra?: Record<string, unknown> };
const services = {
  arena: { path: "/api/x402/arena/allocate", body: { capitalUsd: 1000 }, call: handleArenaAllocatePost },
  bridge: { path: "/api/x402/bridge/quote", body: { fromChain: "solana", toChain: "base", amountUsd: 10 }, call: handleBridgeQuotePost },
} as const;

for (const [name, svc] of Object.entries(services)) describe("signed " + name, () => {
  function setup(opts: { verify?: unknown; settle?: unknown; work?: () => Promise<Record<string, unknown>> } = {}) {
    const steps: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u === FAC + "/verify") { steps.push("verify"); return Response.json(opts.verify ?? { isValid: true, payer: "0xpayer" }); }
      if (u === FAC + "/settle") { steps.push("settle"); return Response.json(opts.settle ?? { success: true, transaction: "0xtx", network: "eip155:8453", payer: "0xpayer" }); }
      return new Response("{}", { status: 503 });
    }) as typeof fetch;
    const env = {
      RPC_ORIGIN: "https://holosol.xyz", TREASURY_SOL: "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv",
      TREASURY_EVM: "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1", FACILITATOR_URLS: FAC,
    } as unknown as GatewayEnv;
    const rt = createEdgeRuntime(Date.now(), env);
    const work = async () => { steps.push("work"); return opts.work ? opts.work() : (name === "bridge" ? { ok: true, quote: { answer: 42 } } : { answer: 42 }); };
    const send = (signature?: string) => (svc.call as any)(
      new Request("https://holosol.xyz" + svc.path, {
        method: "POST",
        headers: { "content-type": "application/json", ...(signature ? { "payment-signature": signature } : {}) },
        body: JSON.stringify(svc.body),
      }), env, rt, 0, work) as Promise<Response>;
    const pay = async (change: (a: Accept) => void = () => {}) => {
      const challenge = await send();
      expect(challenge.status).toBe(402);
      const offer = decodeHeaderJson<{ accepts: Accept[] }>(challenge.headers.get("payment-required")!)
        .accepts.find((a) => a.network === "eip155:8453" && a.scheme === "exact")!;
      const accepted = structuredClone(offer);
      accepted.extra = { ...accepted.extra, facilitator: FAC };
      change(accepted);
      steps.length = 0;
      return send(encodeHeaderJson({
        x402Version: 2, accepted,
        payload: { authorization: { from: "0x" + "11".repeat(20), to: accepted.payTo, value: accepted.amount }, signature: "0x" + "ab".repeat(65) },
      }));
    };
    return { steps, send, pay };
  }

  test("a valid payment is verified, served, then settled once", async () => {
    const s = setup();
    const r = await s.pay();
    expect(r.status).toBe(200);
    expect(await r.clone().text()).toMatch(/"answer":\s*42/);
    expect(s.steps).toEqual(["verify", "work", "settle"]);
    expect(decodeHeaderJson<{ transaction: string }>(r.headers.get("payment-response")!).transaction).toBe("0xtx");
  });
  test("unreadable payments get a new offer and reach nothing", async () => {
    const s = setup();
    for (const bad of ["%%%", "e30", btoa("null"), btoa("[]"), btoa('"x"'), btoa("{"), encodeHeaderJson({ x402Version: 1 }), encodeHeaderJson({ x402Version: 2 }), encodeHeaderJson({ x402Version: 2, accepted: null })]) {
      const r = await s.send(bad);
      expect(r.status).toBe(402);
      expect(r.headers.has("payment-response")).toBe(false);
    }
    expect(s.steps).toEqual([]);
  });
  test("a changed network or asset is refused before the provider", async () => {
    const s = setup();
    expect((await s.pay((a) => { a.network = "eip155:1337"; })).status).toBe(402);
    expect((await s.pay((a) => { a.asset = "0x" + "00".repeat(20); })).status).toBe(402);
    expect(s.steps).toEqual([]);
  });
  test("a lowered price or changed recipient never buys the service", async () => {
    for (const change of [(a: Accept) => { a.amount = "1"; }, (a: Accept) => { a.payTo = "0x" + "22".repeat(20); }]) {
      const s = setup();
      const r = await s.pay(change);
      expect(r.status).toBe(402);
      expect(s.steps).not.toContain("settle");
    }
  });
  test("a rejected payment is not served or settled", async () => {
    const s = setup({ verify: { isValid: false, invalidReason: "insufficient_funds" } });
    expect((await s.pay()).status).toBe(402);
    expect(s.steps).not.toContain("work");
    expect(s.steps).not.toContain("settle");
  });
  test("a failed settlement returns no result and no receipt", async () => {
    const s = setup({ settle: { success: false, errorReason: "expired" } });
    const r = await s.pay();
    expect(r.status).toBe(402);
    expect(r.headers.has("payment-response")).toBe(false);
    expect(await r.text()).not.toMatch(/"answer":\s*42/);
  });
  if (name === "bridge") test("an unavailable route is never charged", async () => {
    const s = setup({ work: async () => ({ ok: false, error: "no route", status: 502 }) });
    expect((await s.pay()).status).toBe(502);
    expect(s.steps).not.toContain("settle");
  });
  test("a service failure is never charged", async () => {
    const s = setup({ work: async () => { throw new Error("down"); } });
    await s.pay().catch(() => null);
    expect(s.steps).not.toContain("settle");
  });
});
