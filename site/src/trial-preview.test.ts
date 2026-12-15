import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readCumulativeRailFunnel } from "./funnel-do";
import { fakeObjects } from "./durable-objects.test-helper";
import { buildFunnelSnapshot, createEdgeRuntime, handleRpcPost, type GatewayEnv } from "./x402";

const origin = "https://holosol.xyz";
const token = "hs_trial_000000000000000000000001";
const slotRequest = { jsonrpc: "2.0", id: 1, method: "getSlot", params: [] };
const slotResponse = { jsonrpc: "2.0", id: 1, result: 481454900 };
const originalFetch = globalThis.fetch;
let upstreamCalls = 0;
let reply: () => Response;

function setup() {
  const objects = fakeObjects();
  const env: GatewayEnv = {
    RPC_ORIGIN: origin, REPO_AGAVE: "", REPO_IAAS: "", NOFLOWERS_CA: "", TREASURY_SOL: "",
    ELYSIUM_RPC: "", HELIUS_RPC_URL: "https://mock.rpc.test",
    FUNNEL_DO: objects,
  };
  const runtime = createEdgeRuntime();
  const seed = {
    token, isTrial: true, credits: 100, payer: "free-trial:test",
    createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
  };
  runtime.sessions.set(token, seed);
  // Reads and edits the stored balance once the ledger holds it.
  const session = new Proxy(seed, {
    get: (t, k) => Reflect.get(objects.key(token) ?? t, k),
    set: (t, k, v) => Reflect.set(objects.key(token) ?? t, k, v),
  });
  const post = (headers: Record<string, string>, body: unknown = slotRequest, path = "/rpc") =>
    handleRpcPost(new Request(origin + path, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    }), env, runtime);
  return { env, runtime, session, post, snapshot: () => readCumulativeRailFunnel(env, createEdgeRuntime()) };
}

const preview = { origin, "x-holosol-session": token, "x-holosol-preview": "1" };

describe("Trial getSlot preview", () => {
  beforeEach(() => {
    upstreamCalls = 0;
    reply = () => Response.json(slotResponse);
    globalThis.fetch = (async () => {
      upstreamCalls++;
      return reply();
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = originalFetch; });

  test("a preview debits free credits but only independent use counts as a trial-key call", async () => {
    const { runtime, session, post, snapshot } = setup();
    const res = await post(preview);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(slotResponse);
    expect(res.headers.get("x-holosol-trial-credits-remaining")).toBe("98");
    expect(res.headers.get("payment-response")).toBeNull();
    expect(session.credits).toBe(98);
    expect((await snapshot()).trial).toMatchObject({
      webPreviewSuccess: 1, webPreviewError: 0, trialCallsServed: 0, keyCallsServed: 0,
    });
    const use = await post({ "x-holosol-session": token });
    expect(use.status).toBe(200);
    expect(use.headers.get("payment-response")).toBeNull();
    expect((await snapshot()).trial).toMatchObject({
      webPreviewSuccess: 1, webPreviewError: 0, trialCallsServed: 1, keyCallsServed: 1,
    });
    const funnel = buildFunnelSnapshot(runtime);
    expect(funnel.trial).toEqual((await snapshot()).trial);
    for (const bucket of [funnel.stacc, funnel.external, funnel.externalX402]) {
      expect(bucket.attempted_payment).toBe(0);
      expect(bucket.settled_200).toBe(0);
    }
  });

  test("a marked call cannot touch a paid, upgraded, unknown or expired session or submit a payment", async () => {
    const { runtime, session, post, snapshot } = setup();
    for (const headers of [
      { "x-holosol-preview": "1" },
      { ...preview, "x-holosol-session": "hs_unknown_session" },
      { ...preview, "payment-signature": "invalid" },
      { ...preview, authorization: "Bearer mock" },
      { ...preview, "x-holosol-preview": "other" },
    ]) expect((await post(headers)).ok).toBe(false);
    expect((await post(preview, [slotRequest])).status).toBe(400);
    expect((await post(preview, { ...slotRequest, method: "getHealth" })).status).toBe(400);
    expect((await post(preview, { ...slotRequest, method: "sendTransaction" })).status).toBe(400);
    expect((await post(preview, slotRequest, "/evm/base")).status).toBe(400);
    session.isTrial = false;
    expect((await post(preview)).status).toBe(403);
    session.isTrial = true;
    session.expiresAtMs = Date.now() - 100;
    expect((await post(preview)).status).toBe(403);
    expect(session.credits).toBe(100);
    expect(upstreamCalls).toBe(0);
    expect((await snapshot()).trial.webPreviewSuccess).toBe(0);
    expect(runtime.funnel.external.attemptedPayment).toBe(0);
  });

  test("only a valid slot counts, and failed previews refund credits and stay out of failed settlements", async () => {
    const { runtime, session, post, snapshot } = setup();
    const errors = [
      () => new Response("unavailable", { status: 503 }),
      () => Response.json({ error: { message: "failed" } }),
      () => new Response("not JSON"),
      () => Response.json({ result: "unusable" }),
    ];
    for (const error of errors) {
      reply = error;
      expect((await post(preview)).status).toBe(502);
      expect(session.credits).toBe(100);
    }
    session.credits = 0;
    expect((await post(preview)).status).toBe(409);
    expect((await snapshot()).trial).toMatchObject({
      webPreviewSuccess: 0, webPreviewError: errors.length + 1, trialCallsServed: 0, keyCallsServed: 0,
    });
    expect(buildFunnelSnapshot(runtime).stacc.attempted_payment).toBe(0);
  });

  test("header-only trials, failed RPC results and tagged internal checks stay out of key activation", async () => {
    const { runtime, post, snapshot } = setup();
    expect((await post({ ...preview, "x-holosol-probe": "1" })).status).toBe(200);
    expect((await snapshot()).staccInternal.trialCalls).toBe(1);
    expect((await post({ "x-holosol-trial": "1" })).status).toBe(200);
    runtime.rpcCache.clear();
    reply = () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005 } });
    expect((await post({ "x-holosol-session": token })).status).toBe(200);
    expect((await snapshot()).trial).toMatchObject({
      webPreviewSuccess: 0, webPreviewError: 0, trialCallsServed: 2, keyCallsServed: 0,
    });
  });

  test("preview telemetry runs in waitUntil and a direct session URL counts as independent use", async () => {
    const { env, runtime, snapshot } = setup();
    const updates: Promise<unknown>[] = [];
    const request = (path: string, headers?: Record<string, string>) =>
      new Request(origin + path, { method: "POST", headers, body: JSON.stringify(slotRequest) });
    const res = await handleRpcPost(request("/rpc", preview), env, runtime, undefined, {
      waitUntil: (update) => { updates.push(update); },
    });
    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    await Promise.all(updates);
    const use = await handleRpcPost(request("/s/" + token), env, runtime, undefined, { sessionTokenOverride: token });
    expect(use.status).toBe(200);
    expect((await snapshot()).trial).toMatchObject({
      webPreviewSuccess: 1, webPreviewError: 0, trialCallsServed: 1, keyCallsServed: 1,
    });
    expect(buildFunnelSnapshot(runtime).external.attempted_payment).toBe(0);
  });

  test("an exhausted trial and an upstream failure are not evidence of an attempted payment", async () => {
    const { runtime, post, session } = setup();
    reply = () => new Response(null, { status: 503 });
    const headers = { "x-holosol-session": token };
    expect((await post(headers)).status).toBe(502);
    expect(session.credits).toBe(100);
    session.credits = 0;
    expect((await post(headers)).status).toBe(402);
    expect(buildFunnelSnapshot(runtime).external).toMatchObject({
      attempted_payment: 0, settle_failed: 0, verify_failed: 0, settled_200: 0,
    });
  });
});
