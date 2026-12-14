import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  HEADER_HOLOSOL_SESSION,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  HOLOSOL_EVM_CHAINS,
  HOLOSOL_FACILITATORS,
  HOLOSOL_LEGACY_RPC_URL,
  HOLOSOL_RPC_URL,
  HOLOSOL_TRIAL_KEY_URL,
  SOLANA_MAINNET_CAIP2,
  USDC_SOLANA_MINT,
  claimHolosolTrialKey,
  createHolosolEthersGetUrl,
  createHolosolFetch,
  createHolosolKitTransport,
  createHolosolSolanaConnectionOptions,
  createHolosolViemTransport,
  createKeypairFromSecretBytes,
  decodeBase64Json,
  encodeBase64Json,
  getHolosolEvmUrl,
  getHolosolStickyState,
  redactSecrets,
  resetHolosolStickyState,
  resolveHolosolRpcUrl,
} from "../src/index.mjs";

const TREASURY = "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv";
const DUMMY_BH = "11111111111111111111111111111111";

function mock402Response() {
  const pr = {
    x402Version: 2,
    resource: { url: HOLOSOL_RPC_URL, mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: SOLANA_MAINNET_CAIP2,
        amount: "100",
        asset: USDC_SOLANA_MINT,
        payTo: TREASURY,
        extra: {
          feePayer: HOLOSOL_FACILITATORS.kobaru.feePayer,
          facilitator: HOLOSOL_FACILITATORS.kobaru.url,
          symbol: "USDC",
          decimals: 6,
        },
      },
    ],
    extensions: {
      bazaar: { info: { input: { type: "http", method: "POST" } } },
    },
  };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "pay" } }), {
    status: 402,
    headers: {
      "content-type": "application/json",
      [HEADER_PAYMENT_REQUIRED]: encodeBase64Json(pr),
    },
  });
}

test("createHolosolFetch + Solana ConnectionOptions + KitTransport + ViemTransport + EthersGetUrl", async () => {
  const kp = createKeypairFromSecretBytes(crypto.randomBytes(32));
  let calls = 0;

  const mockFetch = async (_url, init) => {
    calls++;
    const h = new Headers(init?.headers);
    if (h.get(HEADER_HOLOSOL_SESSION) === "hk_js_session_777") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480888222 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const sig = h.get(HEADER_PAYMENT_SIGNATURE);
    if (sig) {
      const payload = decodeBase64Json(sig);
      assert.equal(payload.x402Version, 2);
      assert.equal(payload.accepted.extra.feePayer, HOLOSOL_FACILITATORS.ultravioleta.feePayer);
      assert.ok(payload.extensions?.bazaar);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480888111 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          [HEADER_PAYMENT_RESPONSE]: encodeBase64Json({
            success: true,
            transaction: "5mockUvSig",
            sessionToken: "hk_js_session_777",
          }),
        },
      });
    }
    return mock402Response();
  };

  // 1. Solana ConnectionOptions
  const connOpts = createHolosolSolanaConnectionOptions({
    payerKeypair: kp,
    facilitator: "ultravioleta",
    recentBlockhash: DUMMY_BH,
    baseFetch: mockFetch,
  });
  assert.equal(connOpts.commitment, "confirmed");
  const r1 = await connOpts.fetch(HOLOSOL_RPC_URL, { method: "POST", body: "{}" });
  assert.equal((await r1.json()).result, 480888111);
  assert.equal(connOpts.fetch.getSessionTokenPresent(), true);
  const r2 = await connOpts.fetch(HOLOSOL_RPC_URL, { method: "POST", body: "{}" });
  assert.equal((await r2.json()).result, 480888222);
  assert.equal(calls, 3); // 402 + paid retry + cached session hit

  // 2. @solana/kit transport
  const kit = createHolosolKitTransport({
    payerKeypair: kp,
    facilitator: "ultravioleta",
    recentBlockhash: DUMMY_BH,
    baseFetch: mockFetch,
  });
  const kitRes = await kit({ payload: { jsonrpc: "2.0", id: 1, method: "getSlot" } });
  assert.equal(kitRes.result, 480888111);

  // 3. viem transport
  const viemFactory = createHolosolViemTransport("robinhood", {
    payerKeypair: kp,
    facilitator: "ultravioleta",
    recentBlockhash: DUMMY_BH,
    baseFetch: mockFetch,
  });
  const viemInst = viemFactory();
  assert.equal(viemInst.value.url, "https://holosol.xyz/evm/robinhood");
  assert.equal(await viemInst.request({ method: "eth_blockNumber" }), 480888111);

  // 4. ethers v6 FetchRequest.getUrlFunc
  const ethersGetUrl = createHolosolEthersGetUrl({
    payerKeypair: kp,
    facilitator: "ultravioleta",
    recentBlockhash: DUMMY_BH,
    baseFetch: mockFetch,
  });
  const eResp = await ethersGetUrl({
    url: getHolosolEvmUrl("4663"),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode("{}"),
  });
  assert.equal(eResp.statusCode, 200);
  assert.equal(JSON.parse(new TextDecoder().decode(eResp.body)).result, 480888111);

  assert.equal(Object.keys(HOLOSOL_EVM_CHAINS).length, 13);
  assert.ok(!redactSecrets("Bearer hk_test_secret_123456").includes("hk_test_secret_123456"));
});

test("LIVE E2E sdks/js against https://holosol.xyz + https://rpc.holosol.xyz (defaults, getHealth, viem Base & Robinhood eth_chainId, simulateOnly 402)", async () => {
  assert.equal(HOLOSOL_RPC_URL, "https://rpc.holosol.xyz");
  assert.equal(HOLOSOL_TRIAL_KEY_URL, "https://holosol.xyz/api/trial-key");

  // Auto-trial bootstrap -> direct /s/hs_trial_* calls -> sticky public fallback on exhaustion (0 repeat 402s)
  resetHolosolStickyState();
  let trialClaims = 0;
  let rpcHolosolHits = 0;
  let trialUrlHits = 0;
  let publicFallbackHits = 0;
  let exhaustTrial = false;
  const trialMockFetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/api/trial-key")) {
      trialClaims++;
      return new Response(
        JSON.stringify({
          ok: true,
          trialKey: "hs_trial_sdk987654321",
          sessionUrl: "https://holosol.xyz/s/hs_trial_sdk987654321",
          rpcUrl: "https://holosol.xyz/s/hs_trial_sdk987654321",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("api.mainnet-beta.solana.com")) {
      publicFallbackHits++;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 481270111 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("/s/hs_trial_sdk987654321")) {
      trialUrlHits++;
      if (exhaustTrial) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32042, message: "exhausted" } }), {
          status: 402,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 481270555 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    rpcHolosolHits++;
    const h = new Headers(init?.headers);
    if (h.has("x-payment") || h.get("x-api-key") === "hs_paid_sdk_123456") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 481279000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return mock402Response();
  };
  const autoFetch = createHolosolFetch({ baseFetch: trialMockFetch });
  // Call 1: rpc.holosol.xyz (402) -> /api/trial-key -> https://holosol.xyz/s/hs_trial_* (200)
  const autoRes = await autoFetch(HOLOSOL_RPC_URL, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }) });
  assert.equal(autoRes.status, 200);
  assert.equal((await autoRes.json()).result, 481270555);
  assert.equal(rpcHolosolHits, 1);
  assert.equal(trialClaims, 1);
  assert.equal(trialUrlHits, 1);
  assert.equal(autoFetch.getSessionTokenPresent(), true);

  // Call 2 (even from a new fetch wrapper in same process): straight to https://holosol.xyz/s/hs_trial_*
  const autoFetch2 = createHolosolFetch({ baseFetch: trialMockFetch });
  const autoRes2 = await autoFetch2(HOLOSOL_RPC_URL, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSlot" }) });
  assert.equal(autoRes2.status, 200);
  assert.equal((await autoRes2.json()).result, 481270555);
  assert.equal(rpcHolosolHits, 1);
  assert.equal(trialClaims, 1);
  assert.equal(trialUrlHits, 2);

  // Call 3: trial exhausted -> trips sticky latch -> falls back to public RPC
  exhaustTrial = true;
  const exRes1 = await autoFetch2(HOLOSOL_RPC_URL, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "getSlot" }) });
  assert.equal(exRes1.status, 200);
  assert.equal((await exRes1.json()).result, 481270111);
  assert.equal(getHolosolStickyState().stickyPublicFallback, true);
  assert.equal(publicFallbackHits, 1);

  // Call 4 & Call 5: sticky latch active -> ZERO fetches to rpc.holosol.xyz, /s/hs_trial_*, or /api/trial-key!
  for (const id of [4, 5]) {
    const r = await autoFetch2(HOLOSOL_RPC_URL, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method: "getSlot" }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).result, 481270111);
  }
  assert.equal(rpcHolosolHits, 1, "Calls after exhaustion must make 0 fetches to rpc.holosol.xyz");
  assert.equal(trialClaims, 1, "Calls after exhaustion must make 0 fetches to /api/trial-key");
  assert.equal(trialUrlHits, 3, "Calls after exhaustion must make 0 fetches to exhausted trial URL");
  assert.equal(publicFallbackHits, 3);

  // Explicit payment header bypasses sticky latch
  const paidRes = await autoFetch2(HOLOSOL_RPC_URL, {
    method: "POST",
    headers: { "x-payment": "signed_payload" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "getSlot" }),
  });
  assert.equal(paidRes.status, 200);
  assert.equal((await paidRes.json()).result, 481279000);
  assert.equal(rpcHolosolHits, 2);

  assert.ok(!redactSecrets("Bearer hs_trial_sdk987654321").includes("hs_trial_sdk987654321"));
  const resolved = await resolveHolosolRpcUrl({ baseFetch: trialMockFetch });
  assert.equal(resolved, "https://holosol.xyz/s/hs_trial_sdk987654321");

  // Sticky fallback when /api/trial-key fails: Call 2 & Call 3 make 0 fetches to rpc.holosol.xyz or /api/trial-key
  resetHolosolStickyState();
  let failRpcHits = 0;
  let failTrialHits = 0;
  let failPublicHits = 0;
  const exhaustedFetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/trial-key")) {
      failTrialHits++;
      return new Response(JSON.stringify({ error: "quota" }), { status: 429 });
    }
    if (u.includes("api.mainnet-beta.solana.com")) {
      failPublicHits++;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 481270111 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    failRpcHits++;
    return mock402Response();
  };
  const fbFetch = createHolosolFetch({ baseFetch: exhaustedFetch });
  for (const id of [1, 2, 3]) {
    const fbRes = await fbFetch(HOLOSOL_RPC_URL, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method: "getSlot" }) });
    assert.equal(fbRes.status, 200);
    assert.equal((await fbRes.json()).result, 481270111);
  }
  assert.equal(failRpcHits, 1, "Only Call 1 may hit rpc.holosol.xyz");
  assert.equal(failTrialHits, 1, "Only Call 1 may hit /api/trial-key");
  assert.equal(failPublicHits, 3, "Call 1, Call 2, Call 3 must all be served by public RPC");
  resetHolosolStickyState();

  const hFetch = createHolosolFetch({ simulateOnly: true });

  // Free Solana getHealth via holosol.xyz/rpc
  const solRes = await hFetch(HOLOSOL_LEGACY_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "npm-refresh-t3/1 (stacc-fleet)" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
  });
  assert.equal(solRes.status, 200);
  assert.equal((await solRes.json()).result, "ok");

  // viem transport live free eth_chainId on Base + Robinhood
  const baseClient = createHolosolViemTransport("base")();
  assert.equal(String(await baseClient.request({ method: "eth_chainId" })).toLowerCase(), "0x2105");
  const rhClient = createHolosolViemTransport("robinhood")();
  assert.equal(String(await rhClient.request({ method: "eth_chainId" })).toLowerCase(), "0x1237");

  // Live simulateOnly 402 quote parsing against https://rpc.holosol.xyz
  const quotes = [];
  const qFetch = createHolosolFetch({ simulateOnly: true, facilitator: "payai", onQuote: (q) => quotes.push(q) });
  const r402 = await qFetch(HOLOSOL_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-holosol-force-402": "1", "user-agent": "npm-refresh-t3/1 (stacc-fleet)" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
  });
  assert.equal(r402.status, 402);
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].facilitator, "payai");
  assert.equal(quotes[0].memoIncluded, true);
  assert.equal(quotes[0].zeroSolGas, true);
  assert.equal(quotes[0].bazaarPresent, true);
});
