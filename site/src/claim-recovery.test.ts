// One Stripe payment, one grant. Every provider and store here is in memory.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createEdgeRuntime, type EdgeRuntime, type GatewayEnv } from "./x402";
import { handleStripeClaimGet, mintPrepaidSessionKey, resetMppFloodStateForTest } from "./stripe-commerce";
import { fakeObjects } from "./durable-objects.test-helper";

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
const realNow = Date.now;
afterEach(() => { globalThis.fetch = original; Date.now = realNow; });
// KV can show an old value for a minute, so a key that moved over is copied back after that.
const settle = async (objects: { alarms(): Promise<void> }) => { Date.now = () => realNow() + 200_000; await objects.alarms(); };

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

// Findings from the independent review, each reproduced before it was fixed.
function grantObjects(fault: { down?: boolean; failDone?: boolean } = {}) {
  const ns = fakeObjects();
  ns.fault = Object.assign(fault, {
    match: (_: string, path: string, body: string) =>
      fault.failDone && path === "/payment-grant" && body.includes('"remaining"') ? "before" as const : undefined,
  });
  return ns as typeof ns & { fault: typeof fault };
}
const withObjects = (kv: ReturnType<typeof store>, objects = grantObjects()) => (objects.kv = kv,
  { ...makeEnv(kv), FUNNEL_DO: objects }) as unknown as GatewayEnv;
const balance = (kv: ReturnType<typeof store>, token: string) => JSON.parse(kv.data.get("session:" + token)!).credits;
const held = (token: string, credits: number, over = {}) =>
  JSON.stringify({ token, payer: "p", credits, createdAtMs: 1, updatedAtMs: 1, ...over });

test("40 claims across separate servers credit one key once", async () => {
  const kv = store(); const env = withObjects(kv);
  const all = await Promise.all(Array.from({ length: 40 }, () => claim(env, createEdgeRuntime())));
  expect(new Set(all.map((r) => r.status))).toEqual(new Set([200]));
  expect(new Set(all.map((r) => r.body.sessionToken)).size).toBe(1);
  expect(all.filter((r) => r.body.idempotent === false)).toHaveLength(1);
  expect(sessions(kv).map((s) => s.credits)).toEqual([CREDITS]);
});

test("one payment aimed at many keys credits only the first", async () => {
  const kv = store(); const env = withObjects(kv);
  const grants = await Promise.all(Array.from({ length: 12 }, (_, i) => mintPrepaidSessionKey({
    env, runtime: createEdgeRuntime(), credits: CREDITS, usd: 1, sourceChain: "mpp-base", payerLabel: "mpp:x",
    topUpToken: "hs_target_fixture_" + String(i).padStart(4, "0"), grantId: "mpp:pi_fixture",
  })));
  expect(new Set(grants.map((g) => g.sessionToken)).size).toBe(1);
  expect(grants.filter((g) => !g.alreadyGranted)).toHaveLength(1);
  expect(sessions(kv).reduce((n, s) => n + s.credits, 0)).toBe(CREDITS);
});

test("a second read failure cannot erase a balance being topped up", async () => {
  for (const objects of [undefined, grantObjects()]) {
    const kv = store(); kv.data.set("session:" + TOP_UP, held(TOP_UP, 90_000));
    provider = () => Response.json(paid({ metadata: { top_up_token: TOP_UP } }));
    let reads = 0; const get = kv.get;
    kv.get = async (key) => { if (key === "session:" + TOP_UP && ++reads === 2) throw new Error("KV read unavailable"); return get(key); };
    const env = objects ? withObjects(kv, objects) : makeEnv(kv);
    const r = await claim(env, createEdgeRuntime());
    expect(r.status).toBe(200);
    // The first copy meets the failure and is tried again.
    if (objects) { await settle(objects); await settle(objects); }
    expect(balance(kv, TOP_UP)).toBe(90_000 + CREDITS);
  }
});

test("a damaged balance record is left alone", async () => {
  const kv = store(); kv.data.set("session:" + TOP_UP, "{broken");
  provider = () => Response.json(paid({ metadata: { top_up_token: TOP_UP } }));
  expect((await claim(withObjects(kv), createEdgeRuntime())).status).toBe(503);
  expect(kv.data.get("session:" + TOP_UP)).toBe("{broken");
});

test("a spent key whose marker an older release dropped is not refilled", async () => {
  for (const atomic of [false, true]) {
    const kv = store(); const env = atomic ? withObjects(kv) : makeEnv(kv);
    const { body } = await claim(env, createEdgeRuntime());
    kv.data.set("session:" + body.sessionToken, held(body.sessionToken, 19_998, { updatedAtMs: Date.now() + 1 }));
    kv.data.delete("stripe_cs:" + ID);
    const again = await claim(env, createEdgeRuntime());
    expect(again.body.sessionToken).toBe(body.sessionToken);
    expect(balance(kv, body.sessionToken)).toBe(19_998);
  }
});

test("a repeat claim that sees an old balance does not write it back", async () => {
  for (const atomic of [false, true]) {
    const kv = store(); const env = atomic ? withObjects(kv) : makeEnv(kv);
    const { body } = await claim(env, createEdgeRuntime());
    const key = "session:" + body.sessionToken, old = kv.data.get(key)!;
    kv.data.delete("stripe_cs:" + ID);
    kv.data.set(key, held(body.sessionToken, 40, { updatedAtMs: Date.now() + 5 }));
    const get = kv.get; kv.get = async (k) => (k === key ? old : get(k));
    expect((await claim(env, createEdgeRuntime())).status).toBe(200);
    expect(balance(kv, body.sessionToken)).toBe(40);
  }
});

test("changing the provider secret does not issue a second key", async () => {
  const kv = store(); const env = withObjects(kv);
  const first = await claim(env, createEdgeRuntime());
  kv.data.delete("stripe_cs:" + ID);
  const second = await claim({ ...env, STRIPE_SECRET_KEY: "rotated" } as GatewayEnv, createEdgeRuntime());
  expect(second.body.sessionToken).toBe(first.body.sessionToken);
  expect(sessions(kv)).toHaveLength(1);
});

test("an unavailable payment record pauses the claim, then recovers", async () => {
  const kv = store(); const objects = grantObjects({ down: true }); const env = withObjects(kv, objects);
  expect((await claim(env, createEdgeRuntime())).status).toBe(503);
  expect(sessions(kv)).toHaveLength(0);
  objects.fault.down = false;
  expect((await claim(env, createEdgeRuntime())).body.creditsRemaining).toBe(CREDITS);
});

test("a failed KV copy does not lose or repeat a credit", async () => {
  const kv = store({ failPut: /^session:/ }); const objects = grantObjects(); const env = withObjects(kv, objects); const rt = createEdgeRuntime();
  kv.data.set("session:" + TOP_UP, held(TOP_UP, 500));
  provider = () => Response.json(paid({ metadata: { top_up_token: TOP_UP } }));
  for (let i = 0; i < 2; i++) expect((await claim(env, rt)).body.creditsRemaining).toBe(500 + CREDITS);
  expect(balance(kv, TOP_UP)).toBe(500);
  kv.fault.failPut = undefined;
  await settle(objects);
  expect(balance(kv, TOP_UP)).toBe(500 + CREDITS);
});

test("a credit whose completion was not recorded is not repeated", async () => {
  const kv = store(); const objects = grantObjects({ failDone: true }); const env = withObjects(kv, objects);
  kv.data.set("session:" + TOP_UP, held(TOP_UP, 500));
  provider = () => Response.json(paid({ metadata: { top_up_token: TOP_UP } }));
  await claim(env, createEdgeRuntime());
  kv.data.delete("stripe_cs:" + ID); objects.fault.failDone = false;
  const now = Date.now; Date.now = () => now() + 20_000;
  try { await claim(env, createEdgeRuntime()); } finally { Date.now = now; }
  await settle(objects);
  expect(balance(kv, TOP_UP)).toBe(500 + CREDITS);
});

test("paying for an expired trial key gives a full paid key", async () => {
  const kv = store(), objects = grantObjects(), token = "hs_trial_fixture_expired_01"; const env = withObjects(kv, objects);
  kv.data.set("session:" + token, held(token, 3, { isTrial: true, expiresAtMs: 5 }));
  provider = () => Response.json(paid({ metadata: { top_up_token: token } }));
  expect((await claim(env, createEdgeRuntime())).status).toBe(200);
  await settle(objects);
  expect(JSON.parse(kv.data.get("session:" + token)!)).toMatchObject({ credits: CREDITS, isTrial: false });
});
