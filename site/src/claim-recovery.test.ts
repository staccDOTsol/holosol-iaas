// One Stripe payment, one grant. Every provider and store here is in memory.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createEdgeRuntime, type EdgeRuntime, type GatewayEnv } from "./x402";
import { handleStripeClaimGet, resetMppFloodStateForTest } from "./stripe-commerce";

const ID = "cs_live_fixture0000000001";
const CREDITS = 20_000;
const TOP_UP = "hs_existing_fixture_0001";

type Fault = { failGet?: RegExp; failPut?: RegExp };

function store(fault: Fault = {}) {
  const data = new Map<string, string>();
  return {
    data, fault,
    async get(key: string) {
      if (fault.failGet?.test(key)) throw new Error("KV read unavailable");
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      if (fault.failPut?.test(key)) throw new Error("KV write unavailable");
      data.set(key, value);
    },
    async delete(key: string) { data.delete(key); },
    async list() { return { keys: [], list_complete: true }; },
  };
}

function makeEnv(kv: ReturnType<typeof store>): GatewayEnv {
  return {
    RPC_ORIGIN: "https://example.test", REPO_AGAVE: "", REPO_IAAS: "", TREASURY_SOL: "",
    NOFLOWERS_CA: "", ELYSIUM_RPC: "", STRIPE_SECRET_KEY: "fixture", HOLOSOL_TELEMETRY_KV: kv,
  } as unknown as GatewayEnv;
}

const paid = (over: Record<string, unknown> = {}) => ({
  id: ID, object: "checkout.session", livemode: true, status: "complete",
  payment_status: "paid", currency: "usd", amount_total: 100, metadata: {}, ...over,
});

let provider: () => Response;
const original = globalThis.fetch;
beforeEach(() => {
  resetMppFloodStateForTest();
  provider = () => Response.json(paid());
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    if (!String(url).startsWith("https://api.stripe.com/v1/checkout/sessions/")) throw new Error("unexpected upstream");
    return provider();
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = original; });

async function claim(env: GatewayEnv, rt: EdgeRuntime, id = ID) {
  const res = await handleStripeClaimGet(
    new Request("https://holosol.xyz/api/stripe/claim?session_id=" + id), env, rt);
  return { status: res.status, body: await res.json() as Record<string, any> };
}

const sessions = (kv: ReturnType<typeof store>) =>
  [...kv.data].filter(([k]) => k.startsWith("session:")).map(([, v]) => JSON.parse(v));

test("a normal claim replays the same key", async () => {
  const kv = store(), env = makeEnv(kv);
  const first = await claim(env, createEdgeRuntime());
  const again = await claim(env, createEdgeRuntime());
  expect(first).toMatchObject({ status: 200, body: { ok: true, creditsGranted: CREDITS, stripeSessionId: ID } });
  expect(again.body).toMatchObject({ ok: true, idempotent: true, sessionToken: first.body.sessionToken });
  expect(sessions(kv)).toHaveLength(1);
});

test("a lost receipt write never issues a second key for one payment", async () => {
  const kv = store({ failPut: /^stripe_cs:/ }), env = makeEnv(kv);
  const first = await claim(env, createEdgeRuntime());
  kv.fault.failPut = undefined;
  const rt = createEdgeRuntime();
  const again = await claim(env, rt);
  expect(again.body.sessionToken).toBe(first.body.sessionToken);
  expect(sessions(kv)).toHaveLength(1);
  expect(sessions(kv)[0].credits).toBe(CREDITS);
  expect(rt.railFunnel.stripeCheckout.sessionsClaimed).toBe(0);
});

test("a lost receipt does not refill a key that has been spent", async () => {
  const kv = store({ failPut: /^stripe_cs:/ }), env = makeEnv(kv);
  const first = await claim(env, createEdgeRuntime());
  const key = "session:" + first.body.sessionToken;
  kv.data.set(key, JSON.stringify({ ...JSON.parse(kv.data.get(key)!), credits: 40 }));
  const again = await claim(env, createEdgeRuntime());
  expect(again.body).toMatchObject({ ok: true, idempotent: true, creditsGranted: CREDITS, creditsRemaining: 40 });
  expect(sessions(kv)).toHaveLength(1);
});

test("a lost receipt does not top up twice", async () => {
  const kv = store({ failPut: /^stripe_cs:/ }), env = makeEnv(kv);
  kv.data.set("session:" + TOP_UP, JSON.stringify({ token: TOP_UP, payer: "p", credits: 500, createdAtMs: 1, updatedAtMs: 1 }));
  provider = () => Response.json(paid({ metadata: { top_up_token: TOP_UP } }));
  await claim(env, createEdgeRuntime());
  await claim(env, createEdgeRuntime());
  expect(sessions(kv)).toHaveLength(1);
  expect(sessions(kv)[0].credits).toBe(CREDITS + 500);
});

test("concurrent returns converge on one key", async () => {
  const kv = store(), env = makeEnv(kv);
  const all = await Promise.all([createEdgeRuntime(), createEdgeRuntime(), createEdgeRuntime()].map(rt => claim(env, rt)));
  expect(new Set(all.map(r => r.body.sessionToken)).size).toBe(1);
  expect(sessions(kv)).toHaveLength(1);
  expect(sessions(kv)[0].credits).toBe(CREDITS);
});

test("an unreadable claim store pauses instead of issuing again", async () => {
  const kv = store(), env = makeEnv(kv);
  await claim(env, createEdgeRuntime());
  kv.fault.failGet = /^stripe_cs:/;
  const down = await claim(env, createEdgeRuntime());
  expect(down).toMatchObject({ status: 503, body: { ok: false, code: "CLAIM_STORE_UNAVAILABLE" } });
  expect(down.body.sessionToken).toBeUndefined();
  expect(sessions(kv)).toHaveLength(1);
});

test("an unreadable balance never gets overwritten by a top-up", async () => {
  const kv = store({ failGet: /^session:/ }), env = makeEnv(kv);
  kv.data.set("session:" + TOP_UP, JSON.stringify({ token: TOP_UP, payer: "p", credits: 90_000, createdAtMs: 1, updatedAtMs: 1 }));
  provider = () => Response.json(paid({ metadata: { top_up_token: TOP_UP } }));
  expect(await claim(env, createEdgeRuntime())).toMatchObject({ status: 503, body: { ok: false } });
  expect(sessions(kv)[0].credits).toBe(90_000);
});

test("a key that was not saved is not presented as issued, then recovers", async () => {
  const kv = store({ failPut: /^session:/ }), env = makeEnv(kv), rt = createEdgeRuntime();
  const lost = await claim(env, rt);
  expect(lost).toMatchObject({ status: 503, body: { ok: false } });
  expect(lost.body.sessionToken).toBeUndefined();
  expect([...kv.data.keys()].some(k => k.startsWith("stripe_cs:"))).toBe(false);
  kv.fault.failPut = undefined;
  expect(await claim(env, rt)).toMatchObject({ status: 200, body: { creditsRemaining: CREDITS } });
  expect(sessions(kv)[0].credits).toBe(CREDITS);
});

for (const [name, raw] of Object.entries({
  "broken JSON": "{", "an empty object": "{}", "a list": "[]",
  "another checkout": JSON.stringify({ sessionToken: "hs_other_fixture_01", rpcUrl: "https://holosol.xyz/s/hs_other_fixture_01", creditsGranted: 1, creditsRemaining: 1, stripeSessionId: "cs_live_other0000000001" }),
  "a foreign endpoint": JSON.stringify({ sessionToken: "hs_other_fixture_01", rpcUrl: "https://evil.test/s/hs_other_fixture_01", creditsGranted: 1, creditsRemaining: 1, stripeSessionId: ID }),
})) test("stored receipt with " + name + " is refused without reissue", async () => {
  const kv = store(), env = makeEnv(kv);
  kv.data.set("stripe_cs:" + ID, raw);
  expect(await claim(env, createEdgeRuntime())).toMatchObject({ status: 503, body: { ok: false, code: "RECEIPT_UNREADABLE" } });
  expect(sessions(kv)).toHaveLength(0);
});

for (const [name, over] of Object.entries({
  "a different session": { id: "cs_live_other0000000001" },
  "no session ID": { id: undefined },
  "test mode for a live ID": { livemode: false },
  "paid but still open": { status: "open" },
  "paid but expired": { status: "expired" },
})) test("provider reporting " + name + " issues nothing", async () => {
  const kv = store(), env = makeEnv(kv);
  provider = () => Response.json(paid(over as Record<string, unknown>));
  const r = await claim(env, createEdgeRuntime());
  expect(r).toMatchObject({ status: 502, body: { ok: false, code: "PROVIDER_CONTRADICTION" } });
  expect(kv.data.size).toBe(0);
});

test("unpaid, wrong currency, bad amounts and provider faults issue nothing", async () => {
  const kv = store(), env = makeEnv(kv);
  for (const [over, status] of [
    [{ payment_status: "unpaid", status: "open" }, 402], [{ currency: "eur" }, 402],
    [{ amount_total: 0 }, 402], [{ amount_total: "100.5" }, 402],
  ] as const) {
    provider = () => Response.json(paid(over));
    expect((await claim(env, createEdgeRuntime())).status).toBe(status);
  }
  provider = () => Response.json({ error: { message: "No such session" } }, { status: 404 });
  expect((await claim(env, createEdgeRuntime())).status).toBe(404);
  provider = () => { throw new Error("socket closed"); };
  expect(await claim(env, createEdgeRuntime())).toMatchObject({ status: 502, body: { ok: false } });
  expect((await claim(env, createEdgeRuntime(), "cs_bogus")).status).toBe(400);
  expect(kv.data.size).toBe(0);
});
