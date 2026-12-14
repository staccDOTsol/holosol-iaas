import { expect, test } from "bun:test";
import { createEdgeRuntime, type GatewayEnv } from "./x402";
import { handleStripeCheckoutPost, resetMppFloodStateForTest } from "./stripe-commerce";

test("Checkout includes transit time and counts upstream failures separately from invalid input and probes", async () => {
  resetMppFloodStateForTest();
  const env: GatewayEnv = {
    RPC_ORIGIN: "https://example.test",
    REPO_AGAVE: "",
    REPO_IAAS: "",
    TREASURY_SOL: "",
    NOFLOWERS_CA: "",
    ELYSIUM_RPC: "",
    STRIPE_SECRET_KEY: "test",
  };
  const runtime = createEdgeRuntime();
  const checkout = (packId = "try", probe = false) => handleStripeCheckoutPost(
    new Request("https://example.test/api/stripe/checkout", {
      method: "POST",
      headers: { "content-type": "application/json", ...(probe ? { "x-holosol-probe": "1" } : {}) },
      body: JSON.stringify({ packId }),
    }),
    env,
    runtime
  );
  const originalFetch = globalThis.fetch;
  let expiration = 0;
  let calls = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    if (calls === 1) {
      expiration = Number(new URLSearchParams(String(init?.body)).get("expires_at"));
      return Response.json({ id: "cs_test_123", url: "https://checkout.stripe.com/test" });
    }
    if (calls === 2) return Response.json({ error: { message: "Rejected" } }, { status: 400 });
    if (calls === 3) return Response.json({ url: "" });
    throw new Error("network failure");
  }) as typeof fetch;
  try {
    expect((await checkout("unknown")).status).toBe(400);
    expect(calls).toBe(0);
    const before = Math.floor(Date.now() / 1000);
    expect((await checkout()).status).toBe(200);
    expect(expiration).toBeGreaterThanOrEqual(before + 1815);
    expect(expiration).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1815);
    expect(runtime.railFunnel.stripeCheckout.sessionsFailed).toBe(0);
    expect((await checkout()).status).toBe(400);
    expect((await checkout()).status).toBe(502);
    expect((await checkout()).status).toBe(502);
    expect((await checkout("try", true)).status).toBe(502);
    expect(runtime.railFunnel.stripeCheckout).toMatchObject({
      sessionsCreated: 1,
      sessionsFailed: 3,
      sessionsClaimed: 0,
      usdSettled: 0,
    });
    expect(runtime.railFunnel.staccInternal.stripeCheckoutCalls).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    resetMppFloodStateForTest();
  }
});
