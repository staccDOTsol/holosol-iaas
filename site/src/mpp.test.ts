import { expect, test } from "bun:test";
import { createEdgeRuntime, type GatewayEnv } from "./x402";
import { encodeB64UrlJson, handleMppPackRequest, resetMppFloodStateForTest } from "./stripe-commerce";

test("MPP supports only MPP credentials, including when reusing a pre-deploy deposit", async () => {
  resetMppFloodStateForTest();
  const kv = new Map<string, string>();
  const env: GatewayEnv = {
    RPC_ORIGIN: "https://example.test",
    REPO_AGAVE: "",
    REPO_IAAS: "",
    TREASURY_SOL: "",
    NOFLOWERS_CA: "",
    ELYSIUM_RPC: "",
    STRIPE_SECRET_KEY: "test",
    MPP_SECRET_KEY: "test",
    HOLOSOL_TELEMETRY_KV: {
      get: async (key) => kv.get(key) ?? null,
      put: async (key, value) => { kv.set(key, value); },
      delete: async (key) => { kv.delete(key); },
    },
  };
  const runtime = createEdgeRuntime();
  const request = (headers: Record<string, string> = {}) => handleMppPackRequest(
    new Request("https://example.test/api/mpp/pack?pack=micro", { headers }),
    env,
    runtime
  );
  const originalFetch = globalThis.fetch;
  let created = 0;
  let paid = false;
  const api = "https://api.stripe.com/v1/payment_intents";
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url === api && init?.method === "POST") {
      created++;
      return Response.json({
        id: "pi_test",
        status: "requires_action",
        next_action: {
          crypto_display_details: { deposit_addresses: { base: { address: "0x" + "a".repeat(40) } } },
        },
      });
    }
    if (url === api + "/pi_test" && init?.method === "GET") {
      return Response.json({
        id: "pi_test",
        currency: "usd",
        amount_received: paid ? 1 : 0,
        status: paid ? "succeeded" : "requires_action",
      });
    }
    throw new Error("Unexpected outbound request");
  }) as typeof fetch;
  try {
    for (const header of ["PAYMENT-SIGNATURE", "X-Payment"]) {
      const rejected = await request({ [header]: "legacy" });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ code: "unsupported_payment_protocol" });
    }
    expect(kv.size).toBe(0);
    expect(created).toBe(0);

    const fresh = await request();
    expect(fresh.status).toBe(402);
    expect(fresh.headers.has("payment-required")).toBe(false);
    expect(fresh.headers.get("access-control-expose-headers")?.toLowerCase()).not.toContain("payment-required");
    const offer = await fresh.json() as Record<string, unknown>;
    expect(offer.protocol).toBe("mpp");
    expect(offer).not.toHaveProperty("x402Version");
    expect(offer).not.toHaveProperty("accepts");

    const key = [...kv.keys()].find((k) => k.startsWith("mpp_open_v2:"))!;
    const cached = JSON.parse(kv.get(key)!);
    cached.encodedPr = "legacy";
    cached.bodyText = JSON.stringify({ ...offer, protocol: "mpp+x402", x402Version: 2, accepts: [{}] });
    kv.set(key, JSON.stringify(cached));
    resetMppFloodStateForTest(); // Cold isolate, reading the previous release's KV record.
    const reused = await request();
    expect(reused.status).toBe(402);
    expect(reused.headers.get("x-mpp-intent-reused")).toBe("1");
    expect(reused.headers.has("payment-required")).toBe(false);
    expect(await reused.json()).toEqual(offer);
    const auth = reused.headers.get("www-authenticate")!;
    expect(auth).toBe(fresh.headers.get("www-authenticate")!);
    const challenge = Object.fromEntries([...auth.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const authorization = "Payment " + encodeB64UrlJson({ challenge, payload: { txHash: "test" } });
    expect((await request({ authorization })).status).toBe(402);
    paid = true;
    const receipt = await request({ authorization });
    expect(receipt.status).toBe(200);
    expect(receipt.headers.get("payment-receipt")).toBeTruthy();
    expect(await receipt.json()).toMatchObject({ creditsGranted: 200, paymentIntentId: "pi_test" });
    expect(created).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    resetMppFloodStateForTest();
  }
});
