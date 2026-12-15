import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CEILING_USD_PER_CREDIT,
  DEFAULT_FLOOR_USD_PER_CREDIT,
  DEFAULT_PRICING_CONFIG,
  EMPTY_CALLER_USAGE,
  EMPTY_METHOD_USAGE,
  HELIUS_EDGE_BURN_USD_PER_HR,
  HELIUS_EDGE_MONTHLY_USD,
  PREPAID_KEY_TTL_DAYS,
  buildPrepaidUsdcPacks,
  classifyMethodWeight,
  computeCallerTierMult,
  computeFeePerCall,
  computeMethodUsageMult,
  computePricingSnapshot,
  computeStreamByteCredits,
  computeStreamUsdPerGb,
  computeUsdPerCredit,
  updateEwmaCreditsPerHr,
} from "./pricing";
import {
  EVM_SHARD_MAP,
  GatewayEnv,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  SOLANA_MAINNET_CAIP2,
  USDC_MAINNET_MINT,
  buildFunnelSnapshot,
  buildVoucherCanonicalMessage,
  cacheTtlMsForRpc,
  classifyCaller,
  classifyExternalTrafficKind,
  classifyExternalX402CallerKind,
  createEdgeRuntime,
  hydrateRecentExternalX402FromKv,
  persistExternalX402EventToKv,
  selectSolanaReadCandidates,
  decodeHeaderJson,
  encodeHeaderJson,
  executeAutoChunkedGetMultipleAccounts,
  executeAutoChunkedGetSignatureStatuses,
  executeAutoPaginatedGetSignaturesForAddress,
  executeAutoSplitEthGetLogs,
  executeAutoSplitGetBlocks,
  handleRpcPost,
  hydrateTelemetryFromKv,
  ingestUpstreamFunnelDelta,
  persistTelemetryToKv,
  probeTreasuryOnchainSettlements,
  recordFunnelDropoff,
  redactSecrets,
  saveSessionToKv,
  selectEvmReadCandidates,
} from "./x402";
import {
  buildFacilitatorVerifyBody,
  buildMultiChainAccepts,
  createFacilitatorPool,
  pickHealthyFacilitators,
  usdcMicroToChainAmount,
  validatePaymentPayloadLocally,
  verifyWithFacilitatorPool,
} from "./facilitators";
import { cancelExpiredUnpaidMppIntents, resetMppFloodStateForTest } from "./stripe-commerce";
import {
  build402FreeTrialOffer,
  issueOrReuseTrialKey,
  normalizeTrialClientIp,
  resetTrialKeyStateForTest,
} from "./trial-keys";
import {
  HolosolFunnelDO,
  readCumulativeRailFunnel,
  recordRailFunnelDelta,
  resetFunnelDoSeedFlagForTest,
  type DurableObjectNamespaceLike,
} from "./funnel-do";
import worker from "./index";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function encodeBase58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}

const TEST_ENV: GatewayEnv = {
  RPC_ORIGIN: "https://holosol.xyz",
  NOFLOWERS_CA: "0xF761f24d99Df4717DE6ba8d5543b39440a6B726b",
  ELYSIUM_RPC: "https://rpc.montramarkets.xyz",
  TREASURY_SOL: "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv",
  REPO_AGAVE: "https://github.com/staccDOTsol/agave",
  REPO_IAAS: "https://github.com/staccDOTsol/holosol-iaas",
};

describe("real-time dynamic break-even & usage pricing", () => {
  test("cold start anchors at ceiling and reduces break-even RPS by 10x", () => {
    const snap = computePricingSnapshot(HELIUS_EDGE_BURN_USD_PER_HR, 0, 0, false, DEFAULT_PRICING_CONFIG);
    expect(snap.liveUsdPerCredit).toBeCloseTo(DEFAULT_CEILING_USD_PER_CREDIT, 9);
    expect(snap.microUsdcPerCredit).toBe(50);
    expect(snap.lamportsPerCredit).toBe(350);
    expect(snap.effectiveCostPer1k).toBeCloseTo(0.1, 6);
    expect(snap.vsHeliusLowUtilMultiplier).toBeGreaterThan(80);
    expect(snap.tiers[0].speedupVsStatic).toBeCloseTo(10.0, 2);
    expect(snap.tiers[0].breakEvenRps).toBeLessThan(0.2);
    expect(snap.tiers[1].breakEvenRps).toBeLessThan(0.9);
    expect(snap.tiers[2].breakEvenRps).toBeLessThan(4.5);
  });

  test("high volume drops smoothly to positive-margin floor", () => {
    const mid = computeUsdPerCredit(HELIUS_EDGE_BURN_USD_PER_HR, 5_000, DEFAULT_PRICING_CONFIG);
    expect(mid).toBeGreaterThan(DEFAULT_FLOOR_USD_PER_CREDIT);
    expect(mid).toBeLessThan(DEFAULT_CEILING_USD_PER_CREDIT);

    const floor = computeUsdPerCredit(HELIUS_EDGE_BURN_USD_PER_HR, 200_000, DEFAULT_PRICING_CONFIG);
    expect(floor).toBeCloseTo(DEFAULT_FLOOR_USD_PER_CREDIT, 9);
    expect(floor).toBeGreaterThan(HELIUS_EDGE_MONTHLY_USD / 10_000_000);
  });

  test("method class credit weights & EWMA convergence match spec", () => {
    expect(classifyMethodWeight("getSlot", true).credits).toBe(1);
    expect(classifyMethodWeight("getSlot", false).credits).toBe(2);
    expect(classifyMethodWeight("getTokenAccountsByOwner", false).credits).toBe(5);
    expect(classifyMethodWeight("getProgramAccounts", false).credits).toBe(25);
    expect(classifyMethodWeight("sendTransaction", false).credits).toBe(10);

    let ewma = 0;
    for (let i = 0; i < 3000; i++) ewma = updateEwmaCreditsPerHr(ewma, 10, 1, 60);
    expect(Math.abs(ewma - 36_000)).toBeLessThan(1.0);
  });

  test("per-method congestion multiplier (0.85x..3.0x) and caller tier (1.0x..0.55x) clamp above positive margin floor", () => {
    const coolMult = computeMethodUsageMult(
      { callsPerMin: 10, ewmaExecMs: 8, ewmaRespBytes: 512, cacheHitRate: 1, upstream429Rate: 0 },
      false
    );
    expect(coolMult).toBeCloseTo(0.85, 4);

    const surgeMult = computeMethodUsageMult(
      { callsPerMin: 180, ewmaExecMs: 950, ewmaRespBytes: 600_000, cacheHitRate: 0, upstream429Rate: 0.5 },
      true
    );
    expect(surgeMult).toBeCloseTo(3.0, 4);

    const coldTier = computeCallerTierMult(EMPTY_CALLER_USAGE);
    expect(coldTier).toBeCloseTo(1.0, 4);

    const whaleTier = computeCallerTierMult({ ewmaCreditsPerHr: 80_000, ewmaCallsPerMin: 50, ewmaCacheHitRate: 0.5 });
    expect(whaleTier).toBeCloseTo(0.55, 4);

    const quoteFloor = computeFeePerCall(
      "getSlot",
      false,
      DEFAULT_FLOOR_USD_PER_CREDIT,
      { callsPerMin: 10, ewmaExecMs: 5, ewmaRespBytes: 256, cacheHitRate: 1, upstream429Rate: 0 },
      { ewmaCreditsPerHr: 80_000, ewmaCallsPerMin: 50, ewmaCacheHitRate: 0.8 },
      DEFAULT_PRICING_CONFIG
    );
    expect(quoteFloor.feePerCallUsd).toBeCloseTo(2 * DEFAULT_FLOOR_USD_PER_CREDIT, 9);
  });

  test("all 5 uncapped methods scale proportionally by actual work", () => {
    const q1 = computeFeePerCall("getMultipleAccounts", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 1);
    const q100 = computeFeePerCall("getMultipleAccounts", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 100);
    const q500 = computeFeePerCall("getMultipleAccounts", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 500);
    const q2500 = computeFeePerCall("getMultipleAccounts", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 2500);
    expect([q1.effectiveCredits, q100.effectiveCredits, q500.effectiveCredits, q2500.effectiveCredits]).toEqual([2, 11, 51, 251]);
    expect(q500.usdcMicroAmount).toBe(51 * 50);

    const s1000 = computeFeePerCall("getSignatureStatuses", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 1000);
    expect(s1000.effectiveCredits).toBe(33);

    const h3500 = computeFeePerCall("getSignaturesForAddress", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 3500);
    expect(h3500.effectiveCredits).toBe(12);

    const b1200k = computeFeePerCall("getBlocks", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 1_200_000);
    expect(b1200k.effectiveCredits).toBe(15);

    const e25k = computeFeePerCall("eth_getLogs", false, 0.00005, EMPTY_METHOD_USAGE, EMPTY_CALLER_USAGE, DEFAULT_PRICING_CONFIG, 25_000);
    expect(e25k.effectiveCredits).toBe(15);

    expect(computeStreamByteCredits(0, 0)).toBe(0);
    expect(computeStreamByteCredits(1024, 64_512)).toBe(1);
    expect(computeStreamByteCredits(1024, 64_513)).toBe(2);
    expect(computeStreamByteCredits(0, 1_048_576)).toBe(16);
    expect(computeStreamUsdPerGb(0.00005)).toBeCloseTo(0.8, 4);
    expect(computeStreamUsdPerGb(0.000005)).toBeCloseTo(0.08, 4);
  });
});

describe("uncapped auto-chunking / pagination / split execution", () => {
  test("auto-chunks getMultipleAccounts (350 keys -> 4 chunks) in exact key order", async () => {
    const keys = Array.from({ length: 350 }, (_, i) => `key_${i}`);
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { params: [string[]] };
      const chunk = body.params[0];
      expect(chunk.length).toBeLessThanOrEqual(100);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { context: { slot: 500 + calls }, value: chunk.map((k) => ({ key: k })) },
        })
      );
    }) as typeof fetch;

    try {
      const res = await executeAutoChunkedGetMultipleAccounts(
        { jsonrpc: "2.0", id: 9, method: "getMultipleAccounts", params: [keys, { encoding: "base64" }] },
        "https://mock"
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.chunks).toBe(4);
        const vals = (res.responseObj.result as { value: Array<{ key: string }> }).value;
        expect(vals.length).toBe(350);
        expect(vals[0].key).toBe("key_0");
        expect(vals[100].key).toBe("key_100");
        expect(vals[349].key).toBe("key_349");
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("auto-chunks getSignatureStatuses (600 sigs -> 3 chunks) in exact order", async () => {
    const sigs = Array.from({ length: 600 }, (_, i) => `sig_${i}`);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { params: [string[]] };
      const chunk = body.params[0];
      expect(chunk.length).toBeLessThanOrEqual(256);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { context: { slot: 777 }, value: chunk.map((s) => ({ sig: s })) },
        })
      );
    }) as typeof fetch;

    try {
      const res = await executeAutoChunkedGetSignatureStatuses(
        { jsonrpc: "2.0", id: 10, method: "getSignatureStatuses", params: [sigs] },
        "https://mock"
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.chunks).toBe(3);
        const vals = (res.responseObj.result as { value: Array<{ sig: string }> }).value;
        expect(vals.length).toBe(600);
        expect(vals[256].sig).toBe("sig_256");
        expect(vals[599].sig).toBe("sig_599");
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("auto-paginates getSignaturesForAddress (limit=2500 -> 3 cursor pages)", async () => {
    const origFetch = globalThis.fetch;
    let page = 0;
    const seenCursors: Array<string | undefined> = [];
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { params: [string, { limit: number; before?: string }] };
      seenCursors.push(body.params[1].before);
      const lim = body.params[1].limit;
      const start = page * 1000;
      page += 1;
      const items = Array.from({ length: lim }, (_, i) => ({ signature: `s_${start + i}` }));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: items }));
    }) as typeof fetch;

    try {
      const res = await executeAutoPaginatedGetSignaturesForAddress(
        { jsonrpc: "2.0", id: 11, method: "getSignaturesForAddress", params: ["addr1", { limit: 2500 }] },
        "https://mock"
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.chunks).toBe(3);
        expect(seenCursors).toEqual([undefined, "s_999", "s_1999"]);
        const arr = res.responseObj.result as Array<{ signature: string }>;
        expect(arr.length).toBe(2500);
        expect(arr[2499].signature).toBe("s_2499");
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("auto-splits getBlocks (1.2M slots -> 3 windows, sorted unique)", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { params: [number, number] };
      const [s, e] = body.params;
      expect(e - s + 1).toBeLessThanOrEqual(500_000);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [s, e] }));
    }) as typeof fetch;

    try {
      const res = await executeAutoSplitGetBlocks(
        { jsonrpc: "2.0", id: 12, method: "getBlocks", params: [100, 1_200_099] },
        "https://mock"
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.chunks).toBe(3);
        expect(res.responseObj.result).toEqual([100, 500099, 500100, 1000099, 1000100, 1200099]);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("auto-splits eth_getLogs (12,000 blocks -> 3 hex windows in order)", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { params: [{ fromBlock: string; toBlock: string }] };
      const f = Number.parseInt(body.params[0].fromBlock, 16);
      const t = Number.parseInt(body.params[0].toBlock, 16);
      expect(t - f + 1).toBeLessThanOrEqual(5_000);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [{ from: f, to: t }] }));
    }) as typeof fetch;

    try {
      const res = await executeAutoSplitEthGetLogs(
        {
          jsonrpc: "2.0",
          id: 13,
          method: "eth_getLogs",
          params: [{ fromBlock: "0x0", toBlock: "0x2edf" }], // 0..11999 = 12,000 blocks
        },
        "https://mock"
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.chunks).toBe(3);
        expect(res.responseObj.result).toEqual([
          { from: 0, to: 4999 },
          { from: 5000, to: 9999 },
          { from: 10000, to: 11999 },
        ]);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("x402 v2 gateway, free probes, discovery & redaction", () => {
  test("redactSecrets strips Helius URLs and api-key params", () => {
    const fakeUrl = "https://mainnet.helius-rpc.com/?api-key=dummy-test-key";
    const cleaned = redactSecrets(`err ${fakeUrl} ?api-key=second-dummy`, fakeUrl);
    expect(cleaned).not.toContain("dummy-test-key");
    expect(cleaned).not.toContain("second-dummy");
  });

  test("free probes (getVersion, eth_chainId) return HTTP 200 with 0 credits and Link discovery header", async () => {
    const rVer = await worker.fetch(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion", params: [] }),
      }),
      TEST_ENV
    );
    expect(rVer.status).toBe(200);
    expect(rVer.headers.get("link")).toContain("https://holosol.xyz/.well-known/x402.json");
    expect(rVer.headers.get("x-holosol-discovery")).toBe("https://holosol.xyz/.well-known/x402.json");

    const rEvm = await worker.fetch(
      new Request("https://holosol.xyz/evm/base", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_chainId", params: [] }),
      }),
      TEST_ENV
    );
    expect(rEvm.status).toBe(200);
    const jEvm = (await rEvm.json()) as { result: string };
    expect(jEvm.result).toBe("0x2105");
  });

  test("500-key getMultipleAccounts returns HTTP 402 with proportional quote & X-Holosol-Fee-Usd header", async () => {
    const rt = createEdgeRuntime();
    const keys = Array.from({ length: 500 }, () => "11111111111111111111111111111111");
    const resp = await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "getMultipleAccounts", params: [keys] }),
      }),
      TEST_ENV,
      rt
    );
    expect(resp.status).toBe(402);
    expect(Number(resp.headers.get("x-holosol-fee-usd"))).toBeCloseTo(51 * 0.00005, 6);
    expect(resp.headers.get("x-holosol-usage-mult")).toBeTruthy();

    const prHdr = resp.headers.get(HEADER_PAYMENT_REQUIRED)!;
    expect(prHdr.length).toBeLessThanOrEqual(8192);
    const pr = decodeHeaderJson<{
      x402Version: number;
      accepts: Array<{ amount: string }>;
      extensions: {
        bazaar: unknown;
      };
    }>(prHdr);
    expect(pr.x402Version).toBe(2);
    expect(pr.extensions.bazaar).toBeTruthy();
    expect(pr.accepts[0].amount).toBe(String(51 * 50));
    const body = (await resp.json()) as {
      x402ManifestUrl: string;
      error: { data: { creditsRequired: number; getMultipleAccountsKeys: number } };
    };
    expect(body.x402ManifestUrl).toBe("https://holosol.xyz/.well-known/x402.json");
    expect(body.error.data.creditsRequired).toBe(51);
    expect(body.error.data.getMultipleAccountsKeys).toBe(500);
  });

  test("MCP server tools/list and holosol_rpc_quote work cleanly", async () => {
    const listResp = await worker.fetch(
      new Request("https://holosol.xyz/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      TEST_ENV
    );
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain("holosol_chains");
    expect(toolNames).toContain("holosol_quote");
    expect(toolNames).toContain("holosol_funnel");
    expect(toolNames).toContain("holosol_rpc_call");
    expect(toolNames).toContain("holosol_pricing");
    expect(toolNames).toContain("holosol_fleet_stats");
    expect(toolNames).toContain("holosol_rpc_quote");
  });

  test("a signed voucher with no verifiable deposit gets no service and no credits", async () => {
    const rt = createEdgeRuntime();
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
    const payerB58 = encodeBase58(pubRaw);
    const channelB58 = encodeBase58(new Uint8Array(32).fill(7));

    const voucherBase = {
      channelPda: channelB58,
      payer: payerB58,
      payee: TEST_ENV.TREASURY_SOL,
      asset: USDC_MAINNET_MINT,
      seq: 1,
      cumulativeAmount: 500,
      expiryUnix: Math.floor(Date.now() / 1000) + 3600,
    };
    const sigBuf = new Uint8Array(await crypto.subtle.sign("Ed25519", kp.privateKey, buildVoucherCanonicalMessage(voucherBase)));

    const payPayload = {
      x402Version: 2,
      accepted: {
        scheme: "batch-settlement",
        network: SOLANA_MAINNET_CAIP2,
        amount: "100",
        asset: USDC_MAINNET_MINT,
        payTo: TEST_ENV.TREASURY_SOL,
      },
      payload: { ...voucherBase, signature: encodeBase58(sigBuf) },
    };

    const origFetch = globalThis.fetch;
    let upstreamCalls = 0;
    globalThis.fetch = (async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480860000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const envWithUpstream: GatewayEnv = { ...TEST_ENV, HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret" };
      const resp1 = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HEADER_PAYMENT_SIGNATURE]: encodeHeaderJson(payPayload),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        envWithUpstream,
        rt
      );
      expect(resp1.status).toBe(402);
      expect(resp1.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull();
      expect(upstreamCalls).toBe(0);
      expect(rt.sessions.size).toBe(0);

      // Every other paid route takes the same header.
      const body = (method: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [TEST_ENV.TREASURY_SOL] });
      const routes: Array<[path: string, method: string, body?: string]> = [
        ["/rpc", "POST", `[${Array(20).fill(body("getBalance")).join()}]`],
        ["/evm/base", "POST", body("eth_getBalance")],
        ["/mcp", "POST", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "holosol_rpc_call", arguments: { method: "getBalance", params: [TEST_ENV.TREASURY_SOL] } } })],
        ["/snapshot.tar.bz2", "GET"],
        ["/incremental-snapshot.tar.bz2", "GET"],
        ["/api/x402/arena/allocate", "POST", JSON.stringify({ capitalUsd: 500, riskProfile: "kelly" })],
        ["/api/x402/bridge/quote", "POST", JSON.stringify({ fromChain: "base", toChain: "solana", token: "USDC", amount: "1000000" })],
      ];
      for (const header of [HEADER_PAYMENT_SIGNATURE, "x-payment"]) {
        for (const [path, method, routeBody] of routes) {
          const r = await worker.fetch(
            new Request("https://holosol.xyz" + path, {
              method, body: routeBody,
              headers: { "content-type": "application/json", "user-agent": "curl/8", [header]: encodeHeaderJson(payPayload) },
            }),
            { ...envWithUpstream, HOLOSOL_FLEET_TOKEN: "fixture" } as GatewayEnv
          );
          const text = await r.text() + (r.headers.get(HEADER_PAYMENT_RESPONSE) ?? "");
          expect([path, text.includes("hs_"), text.includes("480860000")]).toEqual([path, false, false]);
          if (path !== "/mcp") expect([path, r.status >= 400 && r.status < 500]).toEqual([path, true]);
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("multi-facilitator auto-rotation, 12 mainnet rails & Bazaar discovery", () => {
  test("12 mainnet accepts include 18-dec BNB USDC, 6-dec EVM USDC, chain affinity, zero dEaD, and Bazaar metadata", async () => {
    expect(usdcMicroToChainAmount(2550, 6)).toBe("2550");
    expect(usdcMicroToChainAmount(2550, 18)).toBe("2550000000000000");

    const rt = createEdgeRuntime();
    const rSol = await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
      }),
      TEST_ENV,
      rt
    );
    expect(rSol.status).toBe(402);
    const prSol = decodeHeaderJson<{
      resource: { serviceName?: string; tags?: string[] };
      accepts: Array<{ scheme: string; network: string; asset: string; payTo: string; amount: string; extra?: { decimals?: number } }>;
      extensions: {
        bazaar: {
          info: { input: { type: string; method: string; bodyType: string; body: Record<string, unknown> }; output: { type: string; example: Record<string, unknown> } };
          schema: { $schema: string; required: string[] };
        };
      };
    }>(rSol.headers.get(HEADER_PAYMENT_REQUIRED)!);

    expect(prSol.accepts.length).toBe(14);
    expect(
      prSol.accepts.some(
        (a) => a.network === "eip155:196" && a.asset === "0x779Ded0c9e1022225f8E0630b35a9b54bE713736"
      )
    ).toBe(true);
    // #837: Base (eip155:8453) MUST come BEFORE Ethereum L1 (eip155:1) so default @x402/evm picks Base USDC
    const idxBase = prSol.accepts.findIndex((a) => a.network === "eip155:8453");
    const idxEth = prSol.accepts.findIndex((a) => a.network === "eip155:1");
    expect(idxBase).toBeGreaterThanOrEqual(0);
    expect(idxEth).toBeGreaterThan(idxBase);
    expect(prSol.accepts.some((a) => a.network === "eip155:1")).toBe(true);
    expect(prSol.accepts.some((a) => a.network === "eip155:10")).toBe(true);
    expect(prSol.accepts.some((a) => a.network === "eip155:143")).toBe(true);
    expect(prSol.accepts.some((a) => a.payTo.toLowerCase().includes("dead"))).toBe(false);
    const bnb = prSol.accepts.find((a) => a.network === "eip155:56")!;
    expect(bnb.extra?.decimals).toBe(18);
    expect(bnb.amount).toBe("100000000000000"); // 100 micro-USDC * 1e12
    const base = prSol.accepts.find((a) => a.network === "eip155:8453" && a.scheme === "exact")!;
    expect(base.extra?.decimals).toBe(6);
    expect(base.amount).toBe("100");
    expect(prSol.resource.serviceName).toBe("Holosol x402 SuperRPC");
    expect(prSol.extensions.bazaar.info.input.type).toBe("http");
    expect(prSol.extensions.bazaar.info.input.method).toBe("POST");
    expect(prSol.extensions.bazaar.info.input.bodyType).toBe("json");
    expect(prSol.extensions.bazaar.schema.$schema).toContain("2020-12");
    expect(prSol.extensions.bazaar.schema.required).toContain("input");

    // Chain affinity: /evm/base puts Base (eip155:8453) first!
    const rBase = await handleRpcPost(
      new Request("https://holosol.xyz/evm/base", {
        method: "POST",
        headers: { "content-type": "application/json", "x-holosol-force-402": "1" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      }),
      TEST_ENV,
      rt,
      undefined,
      { url: "https://mainnet.base.org", planeLabel: "evm-base" }
    );
    const prBase = decodeHeaderJson<{ accepts: Array<{ network: string }> }>(
      rBase.headers.get(HEADER_PAYMENT_REQUIRED)!
    );
    expect(prBase.accepts[0].network).toBe("eip155:8453");
  });

  test("facilitator pool rotates, fails over on 429/5xx with cooldown, and runs verify -> RPC -> settle -> 200", async () => {
    const pool = createFacilitatorPool({
      FACILITATOR_URLS: "https://fac-a.test,https://fac-b.test",
    });
    const firstOrder = pickHealthyFacilitators(pool, "eip155:8453", "exact").map((n) => n.url);
    const secondOrder = pickHealthyFacilitators(pool, "eip155:8453", "exact").map((n) => n.url);
    expect(firstOrder[0]).not.toBe(secondOrder[0]);

    const origFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith("https://fac-a.test/verify")) {
        return new Response("rate limited", { status: 429 });
      }
      if (u.startsWith("https://fac-b.test/verify")) {
        return new Response(JSON.stringify({ isValid: true, payer: "0xBasePayer" }), { status: 200 });
      }
      if (u.startsWith("https://fac-b.test/settle")) {
        return new Response(
          JSON.stringify({ success: true, transaction: "0xsettledtx", network: "eip155:8453", payer: "0xBasePayer" }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480870000 }), { status: 200 });
    }) as typeof fetch;

    try {
      const envFac: GatewayEnv = {
        ...TEST_ENV,
        FACILITATOR_URLS: "https://fac-a.test,https://fac-b.test",
        HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret",
      };
      const rt = createEdgeRuntime(Date.now(), envFac);
      const baseAccept = buildMultiChainAccepts({
        pool: rt.facilitators,
        treasurySol: envFac.TREASURY_SOL,
        treasuryEvm: "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1",
        noflowersCa: envFac.NOFLOWERS_CA,
        elysiumRpc: envFac.ELYSIUM_RPC,
        escrowProgram: "HoLoEscrow111111111111111111111111111111111",
        usdcMicroAmount: 100,
        solLamportsAmount: 700,
        noflowersWeiAmount: "10000000000000000",
        credits: 2,
        usdPerCredit: 0.00005,
        methodUsageMult: 1,
        callerTierMult: 1,
        feePerCallUsd: 0.0001,
      }).find((a) => a.network === "eip155:8453" && a.scheme === "exact")!;
      // Pin hint to fac-a so fac-a 429 -> cooldown -> failover to fac-b is exercised deterministically
      baseAccept.extra = { ...(baseAccept.extra ?? {}), facilitator: "https://fac-a.test" };

      const payPayload = {
        x402Version: 2,
        accepted: baseAccept,
        payload: {
          authorization: { from: "0x1111111111111111111111111111111111111111" },
          signature: "0x" + "ab".repeat(65),
        },
      };

      const resp = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HEADER_PAYMENT_SIGNATURE]: encodeHeaderJson(payPayload),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        envFac,
        rt
      );

      expect(resp.status).toBe(200);
      const pr = decodeHeaderJson<{ success: boolean; transaction: string; facilitator: string }>(
        resp.headers.get(HEADER_PAYMENT_RESPONSE)!
      );
      expect(pr.success).toBe(true);
      expect(pr.transaction).toBe("0xsettledtx");
      expect(pr.facilitator).toBe("https://fac-b.test");
      expect(rt.metrics.x402Settlements).toBe(1);
      expect(rt.metrics.settledRevenueUsd).toBeGreaterThan(0);
      // Verify fac-a entered cooldown after 429
      const facA = rt.facilitators.nodes.find((n) => n.url === "https://fac-a.test")!;
      expect(facA.cooldownUntilMs).toBeGreaterThan(Date.now());
      expect(calls.some((c) => c.endsWith("/settle"))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("strict STACC vs EXTERNAL PMF attribution never pollutes pmf.external", async () => {
    const envWithFleet: GatewayEnv = { ...TEST_ENV, HOLOSOL_FLEET_TOKEN: "fleet_tok_test" };
    const rt = createEdgeRuntime();

    // 1. UI self-probe header -> stacc
    expect(
      classifyCaller(
        new Request("https://holosol.xyz/rpc", { headers: { "x-holosol-source": "stacc-probe" } }),
        envWithFleet
      ).bucket
    ).toBe("stacc");
    // 2. Stacc Origin / ?app= -> stacc
    expect(
      classifyCaller(
        new Request("https://holosol.xyz/rpc", { headers: { origin: "https://torosol.fun" } }),
        envWithFleet
      ).bucket
    ).toBe("stacc");
    expect(
      classifyCaller(new Request("https://holosol.xyz/rpc?app=staccgoldmine.fun"), envWithFleet).bucket
    ).toBe("stacc");
    // 3. Cherry fleet IP -> stacc
    expect(
      classifyCaller(
        new Request("https://holosol.xyz/rpc", { headers: { "cf-connecting-ip": "84.32.208.76" } }),
        envWithFleet
      ).bucket
    ).toBe("stacc");
    // 4. Fleet Bearer token -> stacc
    expect(
      classifyCaller(
        new Request("https://holosol.xyz/rpc", { headers: { authorization: "Bearer fleet_tok_test" } }),
        envWithFleet
      ).bucket
    ).toBe("stacc");
    // 5. Stacc operator wallet -> stacc
    expect(
      classifyCaller(new Request("https://holosol.xyz/rpc"), envWithFleet, "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth").bucket
    ).toBe("stacc");
    // 6. Real third-party caller -> external
    expect(
      classifyCaller(
        new Request("https://holosol.xyz/rpc", { headers: { "cf-connecting-ip": "203.0.113.42", origin: "https://random-agent.ai" } }),
        envWithFleet,
        "9xRandomExternalWallet111111111111111111111"
      ).bucket
    ).toBe("external");

    // Fire stacc self-probe -> MUST NOT increment external
    await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", "x-holosol-source": "stacc-probe" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
      }),
      envWithFleet,
      rt
    );
    expect(rt.metrics.stacc.reqs).toBe(1);
    expect(rt.metrics.stacc.challenges402).toBe(1);
    expect(rt.metrics.external.reqs).toBe(0);
    expect(rt.metrics.external.challenges402).toBe(0);

    // Fire third-party external call -> increments external only
    await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.99" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSlot", params: [] }),
      }),
      envWithFleet,
      rt
    );
    expect(rt.metrics.external.reqs).toBe(1);
    expect(rt.metrics.external.challenges402).toBe(1);
    expect(rt.metrics.external.uniqueCallerHashes.size).toBe(1);
    expect(rt.metrics.stacc.reqs).toBe(1);
  });

  test("SSR GET /?lens=live emits exactly 1 valid inline <script> with 0 JS syntax errors and no leaked JS after </footer>", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "ok", result: 480872000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    try {
      const resp = await worker.fetch(new Request("https://holosol.xyz/?lens=live"), {
        ...TEST_ENV,
        HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret",
      });
      expect(resp.status).toBe(200);
      const html = await resp.text();
      expect(html).not.toContain("api-key=");

      const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);
      expect(scripts.length).toBe(1);
      // Verify 0 JS syntax errors by compiling the exact extracted inline script
      expect(() => new Function(scripts[0])).not.toThrow();

      // Ensure no raw JS leaked outside <script> after </footer>
      const afterFooter = html.slice(html.indexOf("</footer>"));
      const strippedAfterFooter = afterFooter.replace(/<script>[\s\S]*?<\/script>/gi, "");
      expect(strippedAfterFooter).not.toContain("document.addEventListener");
      expect(strippedAfterFooter).not.toContain("pollLoop");
      expect(html).toContain('data-chain="robinhood"');
    expect(html).toContain("READY · COLD");
    expect(html).toContain("60m distinct · salted");
    expect(html).toContain("Edge Upstream ($49/mo)");
    expect(html).toContain("Active holosol-lt-1");
    expect(html).toContain("Scale 2x Leaf");
    expect(html).toContain("LIVE PROOF: FTL");
    expect(html).toContain("INCUMBENT (live rate)");
    expect(html).toContain("https://ftl.holosol.xyz");
    expect(html).toContain('data-lens="live"');
    expect(html).toContain('data-lens="dev"');
    expect(html).toContain('data-lens="agent"');
    expect(html).toContain("xyz.holosol/superrpc");
    expect(html).toContain('property="og:title" content="Holosol: 14-Chain x402 v2 SuperRPC"');
    expect(html).toContain('property="og:image" content="https://holosol.xyz/og.png?v=2"');
    expect(html).toContain('name="twitter:image" content="https://holosol.xyz/og.png?v=2"');
    expect(html).not.toContain("1,499.6");
    expect(html).not.toMatch(/85x vs|vs Helius|9900X|7965WX/i);
    expect(html).toContain("holosol-chi-1");
    expect(html).not.toContain("holosol-eu-1");
    // #747 UI/UX supe-up invariants: instant dopamine hero, 0ms Arena spotlight, Bridge/T22 actions, zero em/en dashes, zero dead loaders
    expect(html).toContain("14/14 SOVEREIGN");
    expect(html).toContain("22 sBPFv3 + 20 EVM LIVE");
    expect(html).toContain("BRIDGE QUOTE (SOL &lt;-&gt; BASE)");
    expect(html).toContain("T22 x402 VERIFY (HX402)");
    expect(html).toContain("CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D");
    expect(html).toContain("RUN KELLY ($1k)");
    expect(html).toContain("COPY 1-LINE PLAY");
    expect(html).not.toContain("Fetching live holosol.game.v1 feeds...");
    expect(html).not.toContain(">loading...<");
    expect(html).not.toMatch(/[\u2014\u2013]/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("Robinhood Chain 4663 (/evm/robinhood and /evm/4663) supports free eth_chainId 0x1237 and uncapped eth_getLogs 402", async () => {
    for (const slug of ["robinhood", "4663"]) {
      const r = await worker.fetch(
        new Request(`https://holosol.xyz/evm/${slug}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        }),
        TEST_ENV
      );
      expect(r.status).toBe(200);
      expect(((await r.json()) as { result: string }).result).toBe("0x1237");
    }

    const rLogs = await worker.fetch(
      new Request("https://holosol.xyz/evm/robinhood", {
        method: "POST",
        headers: { "content-type": "application/json", "x-holosol-source": "stacc-probe" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "eth_getLogs",
          params: [{ fromBlock: "0x1000000", toBlock: "0x10061a7" }],
        }),
      }),
      TEST_ENV
    );
    expect(rLogs.status).toBe(402);
    const prHdr = rLogs.headers.get(HEADER_PAYMENT_REQUIRED)!;
    expect(prHdr.length).toBeLessThanOrEqual(8192);
    const bodyLogs = (await rLogs.json()) as { error: { data: { creditsRequired: number } } };
    expect(bodyLogs.error.data.creditsRequired).toBe(15);
  });

  test("Cherry node fleet_reqs/fleet_rps/fleet_recent flow into pmf.stacc without polluting pmf.external", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url) => {
      const u = String(url);
      if (u.endsWith("/health")) {
        return new Response(
          JSON.stringify({ status: "ok", leaves: [{ healthy: true, slot: 480880000, rttMs: 14 }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.endsWith("/metrics")) {
        return new Response(
          JSON.stringify({
            httpRequests: 63,
            x402Challenges: 71,
            x402Settlements: 0,
            nodeHourlyBurnEur: 0.2652,
            fleet_reqs: 4250,
            fleet_ok: 4200,
            fleet_rps: 26.05,
            fleet_apps: { "kash-mac": 1286, "cf-worker": 389, "torosol.fun": 180, ftl: 120 },
            fleet_recent: [{ ts: 1797137057, proto: "rpc", app: "kash-mac", rttMs: 32.4, status: 200 }],
            external_reqs: 133,
            external_402s: 102,
            external_unique_callers: 37,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("ftl.holosol.xyz/api/status")) {
        return new Response(
          JSON.stringify({
            startedTs: Date.now() - 3600_000,
            liveRates: { uptimeSec: 3600, msgsPerHr: 720000, eventsPerHr: 185000, mibPerHr: 512.0, filterPrograms: 37 },
            lanes: [{ lane: "geyser-primary", connected: true, filterPrograms: 37 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480880000 }), { status: 200 });
    }) as typeof fetch;

    try {
      const resp = await worker.fetch(new Request("https://holosol.xyz/api/fleet-stats?fresh=1"), {
        ...TEST_ENV,
        HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret",
        FLEET_NODES: JSON.stringify([
          { name: "holosol-lt-1", region: "LT-Siauliai", url: "https://lt1.mock.test", hourlyBurnEur: 0.2652, mode: "active" },
        ]),
      });
      expect(resp.status).toBe(200);
      const data = (await resp.json()) as {
        pmf: {
          external: { reqs: number; challenges402: number; paidCalls: number; coveragePct: number; uniqueCallers: number };
          stacc: { reqs: number; ok: number; rps: number; activeApps: string[] };
        };
        recentEvents: Array<{ bucket: string; label: string; detail: string }>;
        ftlProof: { filterPrograms: number; eventsPerHr: number; mibPerHr: number; ftlRpcPerHr: number; incumbentUsdPerMo: number; holosolIncrementalUsdPerMo: number };
      };
      expect(data.pmf.stacc.reqs).toBeGreaterThanOrEqual(4250);
      expect(data.ftlProof.filterPrograms).toBe(37);
      expect(data.ftlProof.holosolIncrementalUsdPerMo).toBe(0);
      expect(data.ftlProof.incumbentUsdPerMo).toBeGreaterThanOrEqual(746);
      expect(data.pmf.stacc.ok).toBeGreaterThanOrEqual(4200);
      expect(data.pmf.stacc.rps).toBeGreaterThanOrEqual(26.05);
      expect(data.pmf.stacc.activeApps[0]).toBe("kash-mac");
      expect(data.pmf.stacc.activeApps).toContain("torosol.fun");
      expect(data.pmf.external.uniqueCallers).toBeGreaterThanOrEqual(37);
      expect(data.pmf.external.reqs).toBeGreaterThanOrEqual(133);
      expect(data.pmf.external.challenges402).toBeGreaterThanOrEqual(102);
      expect(data.pmf.external.paidCalls).toBe(0);
      expect(data.pmf.external.coveragePct).toBe(0);
      expect(data.recentEvents.some((e) => e.bucket === "stacc" && e.label.includes("rpc 200") && e.detail.includes("kash-mac"))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("Solana USDC payment pins exact feePayer/facilitator and enforces Dexter 635 vs PayAI 100 floor", async () => {
    const rt = createEdgeRuntime();
    // Advance rotationCursor onto Dexter (index 1) so an unpinned call would rotate onto Dexter (635 floor)
    rt.facilitators.rotationCursor = 1;
    const payaiNode = rt.facilitators.nodes.find((n) => n.name === "PayAI")!;
    const dexterNode = rt.facilitators.nodes.find((n) => n.name === "Dexter")!;
    expect(payaiNode.solanaFeePayer).toBeTruthy();
    expect(dexterNode.solanaFeePayer).toBeTruthy();

    const verifiedUrls: string[] = [];
    const seenFeePayers: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url, init) => {
      const u = String(url);
      if (u.endsWith("/verify")) {
        verifiedUrls.push(u);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          paymentRequirements?: { extra?: { feePayer?: string } };
        };
        seenFeePayers.push(String(body.paymentRequirements?.extra?.feePayer ?? ""));
        return new Response(JSON.stringify({ isValid: true, payer: "331nExternalPayerTest11111111111111111111111" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.endsWith("/settle")) {
        return new Response(
          JSON.stringify({ success: true, transaction: "5TestSigPin111", network: SOLANA_MAINNET_CAIP2, payer: "331nExternalPayerTest11111111111111111111111" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480880111 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const mockSolTxB64 = Buffer.alloc(128, 7).toString("base64");
      const payaiPayload = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: SOLANA_MAINNET_CAIP2,
          amount: "100",
          asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          payTo: TEST_ENV.TREASURY_SOL,
          extra: { feePayer: payaiNode.solanaFeePayer, facilitator: payaiNode.url },
        },
        payload: { transaction: mockSolTxB64 },
      };
      const hdrPayai = Buffer.from(JSON.stringify(payaiPayload)).toString("base64");
      const r1 = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json", [HEADER_PAYMENT_SIGNATURE]: hdrPayai },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        { ...TEST_ENV, HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret" },
        rt,
        0.068
      );
      expect(r1.status).toBe(200);
      expect(verifiedUrls[0]).toBe(`${payaiNode.url}/verify`);
      expect(seenFeePayers[0]).toBe(payaiNode.solanaFeePayer);

      // Dexter with 100 micro-USDC must fail (< 635 floor)
      const dexterLow = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: SOLANA_MAINNET_CAIP2,
          amount: "100",
          asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          payTo: TEST_ENV.TREASURY_SOL,
          extra: { feePayer: dexterNode.solanaFeePayer, facilitator: dexterNode.url },
        },
        payload: { transaction: mockSolTxB64 },
      };
      const rLow = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HEADER_PAYMENT_SIGNATURE]: Buffer.from(JSON.stringify(dexterLow)).toString("base64"),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSlot", params: [] }),
        }),
        { ...TEST_ENV, HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret" },
        rt,
        0.068
      );
      expect(rLow.status).toBe(402);

      // Dexter with 1000 micro-USDC succeeds and routes strictly to Dexter even if cursor is on PayAI (#465 floor)
      rt.facilitators.rotationCursor = 0;
      const dexterOk = {
        ...dexterLow,
        accepted: { ...dexterLow.accepted, amount: "1000" },
      };
      const rOk = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [HEADER_PAYMENT_SIGNATURE]: Buffer.from(JSON.stringify(dexterOk)).toString("base64"),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "getSlot", params: [] }),
        }),
        { ...TEST_ENV, HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret" },
        rt,
        0.068
      );
      expect(rOk.status).toBe(200);
      expect(verifiedUrls[1]).toBe(`${dexterNode.url}/verify`);
      expect(seenFeePayers[1]).toBe(dexterNode.solanaFeePayer);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#291/#306 demotes Daydreams/OpenX402, unlocks Ultravioleta x402-rs v2 envelope, and prioritizes PayAI+Kobaru+Ultravioleta", () => {
    const pool = createFacilitatorPool();
    const names = pool.nodes.map((n) => n.name);
    expect(names).toContain("PayAI");
    expect(names).toContain("Kobaru");
    expect(names).toContain("Ultravioleta");
    expect(names).not.toContain("Daydreams");
    expect(names).not.toContain("OpenX402");
    const uv = pool.nodes.find((n) => n.name === "Ultravioleta")!;
    expect(uv.solanaFeePayer).toBe("F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq");

    // Ultravioleta x402-rs v2 envelope must omit top-level paymentRequirements and include resource + accepted
    const uvBody = buildFacilitatorVerifyBody(
      uv,
      { x402Version: 2, payload: { transaction: "abc" } },
      {
        scheme: "exact",
        network: SOLANA_MAINNET_CAIP2,
        amount: "100",
        asset: USDC_MAINNET_MINT,
        payTo: TEST_ENV.TREASURY_SOL,
        maxTimeoutSeconds: 60,
        extra: { feePayer: uv.solanaFeePayer },
      }
    );
    expect(uvBody.paymentRequirements).toBeUndefined();
    expect(uvBody.resource).toBeTruthy();
    expect(uvBody.accepted).toBeTruthy();

    // Consecutive builds of accepts quote ONLY verified zero-key PayAI, Kobaru, or Ultravioleta at 100 micro-USDC
    for (let i = 0; i < 6; i++) {
      const accepts = buildMultiChainAccepts({
        pool,
        treasurySol: TEST_ENV.TREASURY_SOL,
        treasuryEvm: TEST_ENV.TREASURY_EVM!,
        noflowersCa: TEST_ENV.NOFLOWERS_CA,
        elysiumRpc: TEST_ENV.ELYSIUM_RPC,
        escrowProgram: "Escrow111",
        usdcMicroAmount: 100,
        solLamportsAmount: 500,
        noflowersWeiAmount: "1000",
        credits: 2,
        usdPerCredit: 0.00005,
        methodUsageMult: 1,
        callerTierMult: 1,
        feePerCallUsd: 0.0001,
      });
      const solUsdc = accepts.find((a) => a.network === SOLANA_MAINNET_CAIP2 && a.scheme === "exact" && a.asset === USDC_MAINNET_MINT)!;
      expect([
        "https://facilitator.payai.network",
        "https://facilitator.kobaru.io",
        "https://facilitator.ultravioletadao.xyz",
      ]).toContain(String(solUsdc.extra.facilitator));
      expect(solUsdc.amount).toBe("100");
    }
  });

  test("#290/#295 x402 conversion funnel tracks drop-off reasons and GET /api/funnel merges lt-1 external_funnel with /hr rates", async () => {
    const rt = createEdgeRuntime();
    const env = { ...TEST_ENV, HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret" };

    // 1. Discovery free probe
    await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "bot-a/1", "cf-connecting-ip": "198.51.100.1" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion", params: [] }),
      }),
      env,
      rt,
      0.35
    );

    // 2. Unpaid 402 (caller never retries -> no_retry_after_402)
    await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "bot-a/1",
          "cf-connecting-ip": "198.51.100.1",
          "x-holosol-force-402": "1",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSlot", params: [] }),
      }),
      env,
      rt,
      0.35
    );

    // 3. Bad header parse -> bad_header_parse
    await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "bot-b/1",
          "cf-connecting-ip": "198.51.100.2",
          [HEADER_PAYMENT_SIGNATURE]: "!!!not-base64!!!",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "getSlot", params: [] }),
      }),
      env,
      rt,
      0.35
    );

    // 4. Unsupported rail -> unsupported_rail
    const badRail = Buffer.from(
      JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:999999", amount: "100", asset: "0x0", payTo: "0x0" }, payload: {} })
    ).toString("base64");
    await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "bot-b/1",
          "cf-connecting-ip": "198.51.100.2",
          [HEADER_PAYMENT_SIGNATURE]: badRail,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "getSlot", params: [] }),
      }),
      env,
      rt,
      0.35
    );

    // 5. Unknown Solana feePayer -> fee_payer_mismatch
    const badPayer = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: SOLANA_MAINNET_CAIP2,
          amount: "100",
          asset: USDC_MAINNET_MINT,
          payTo: TEST_ENV.TREASURY_SOL,
          extra: { feePayer: "UnknownFeePayer111111111111111111111111111" },
        },
        payload: { transaction: "abc" },
      })
    ).toString("base64");
    await handleRpcPost(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "bot-c/1",
          "cf-connecting-ip": "198.51.100.3",
          [HEADER_PAYMENT_SIGNATURE]: badPayer,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "getSlot", params: [] }),
      }),
      env,
      rt,
      0.35
    );

    const snap = buildFunnelSnapshot(rt, {
      discovered: 500,
      challenged_402: 120,
      attempted_payment: 5,
      verify_failed: 5,
      settled_200: 0,
      no_retry_after_402: 45,
      top_paths: { "/ (rpc)": 120 },
    });
    expect(snap.external.discovered).toBe(501);
    expect(snap.external.challenged_402).toBe(121);
    expect(snap.external.attempted_payment).toBe(8);
    expect(snap.external.verify_failed).toBe(8);
    expect(snap.external.no_retry_after_402).toBe(46);
    const reasons = snap.dropoffs.map((d) => d.reason);
    expect(reasons).toContain("no_retry_after_402");
    expect(reasons).toContain("bad_header_parse");
    expect(reasons).toContain("unsupported_rail");
    expect(reasons).toContain("fee_payer_mismatch");

    // Verify GET /api/funnel returns time-weighted /hr fields and 0 raw IPs
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (u) => {
      const s = String(u);
      if (s.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok", leaves: [{ healthy: true, slot: 480880000, rttMs: 25 }] }), { status: 200 });
      }
      if (s.endsWith("/metrics")) {
        return new Response(
          JSON.stringify({
            nodeHourlyBurnEur: 0.2652,
            fleet_reqs: 3600,
            fleet_ok: 3550,
            fleet_rps: 20.0,
            fleet_apps: { "kash-mac": 2000, "torosol.fun": 100 },
            external_unique_callers: 48,
            external_funnel: {
              discovered: 600,
              challenged_402: 120,
              attempted_payment: 6,
              verify_failed: 6,
              settled_200: 0,
              no_retry_after_402: 42,
              top_paths: { "/ (rpc)": 120 },
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes("ftl.holosol.xyz/api/status")) {
        return new Response(
          JSON.stringify({
            startedTs: Date.now() - 3600_000,
            liveRates: { uptimeSec: 3600, msgsPerHr: 720000, eventsPerHr: 185000, mibPerHr: 512.0, filterPrograms: 37 },
            lanes: [{ lane: "geyser-primary", connected: true, filterPrograms: 37 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480880000 }), { status: 200 });
    }) as typeof fetch;
    try {
      const rFunnel = await worker.fetch(new Request("https://holosol.xyz/api/funnel?fresh=1"), {
        ...env,
        FLEET_NODES: JSON.stringify([
          { name: "holosol-lt-1", region: "LT-Siauliai", url: "https://lt1.mock.test", hourlyBurnEur: 0.2652, mode: "active" },
        ]),
      });
      expect(rFunnel.status).toBe(200);
      const txt = await rFunnel.text();
      expect(txt).not.toContain("198.51.100.");
      const jf = JSON.parse(txt) as {
        funnel: {
          external: { discovered: number; challenged_402: number; no_retry_after_402: number };
          ratesPerHr: { discoveredPerHr: number; challenged402PerHr: number };
        };
        pmfRatesPerHr: { stacc: { reqsPerHr: number; projected24hReqs: number; breakEvenPaidPerHr: number } };
      };
      expect(jf.funnel.external.discovered).toBeGreaterThanOrEqual(600);
      expect(jf.funnel.external.no_retry_after_402).toBeGreaterThanOrEqual(42);
      expect(jf.funnel.ratesPerHr.discoveredPerHr).toBeGreaterThan(0);
      expect(jf.pmfRatesPerHr.stacc.reqsPerHr).toBe(72000);
      expect(jf.pmfRatesPerHr.stacc.projected24hReqs).toBe(1728000);
      expect(jf.pmfRatesPerHr.stacc.breakEvenPaidPerHr).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#296 KV telemetry persistence + on-chain USDC ATA floor survive cold isolate restarts", async () => {
    const store = new Map<string, string>();
    const mockKv = {
      async get(k: string) {
        return store.get(k) ?? null;
      },
      async put(k: string, v: string) {
        store.set(k, v);
      },
    };
    const env = { ...TEST_ENV, HELIUS_RPC_URL: "https://mock.upstream/?api-key=secret", HOLOSOL_TELEMETRY_KV: mockKv };

    const rt1 = createEdgeRuntime();
    rt1.metrics.stacc.paidCalls = 4;
    rt1.metrics.stacc.settledUsd = 0.0004;
    recordFunnelDropoff(rt1, "external", "verify_failed", "bad_header_parse", {
      method: "getSlot",
      path: "/rpc",
      status: 402,
      ua: "test-bot/1",
    });
    await persistTelemetryToKv(env, rt1, true);
    expect(store.size).toBe(1);

    // Cold isolate hydrates persisted counts + drop-offs
    const rt2 = createEdgeRuntime();
    await hydrateTelemetryFromKv(env, rt2);
    expect(rt2.metrics.stacc.paidCalls).toBe(4);
    expect(rt2.metrics.stacc.settledUsd).toBeCloseTo(0.0004, 6);
    expect(rt2.funnel.external.dropoffs.get("verify_failed:bad_header_parse")?.count).toBe(1);

    // On-chain ATA probe returns ground-truth floor
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_u, init) => {
      const b = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (b.method === "getTokenAccountBalance") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { amount: "300", uiAmount: 0.0003 } } }), { status: 200 });
      }
      if (b.method === "getSignaturesForAddress") {
        const nowSec = Math.floor(Date.now() / 1000);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: [
              { signature: "56EHNehx", err: null, blockTime: nowSec - 60 },
              { signature: "2VnHNVGQ", err: null, blockTime: nowSec - 120 },
              { signature: "2EvzwiqB", err: null, blockTime: nowSec - 180 },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes("ftl.holosol.xyz/api/status")) {
        return new Response(
          JSON.stringify({
            startedTs: Date.now() - 3600_000,
            liveRates: { uptimeSec: 3600, msgsPerHr: 720000, eventsPerHr: 185000, mibPerHr: 512.0, filterPrograms: 37 },
            lanes: [{ lane: "geyser-primary", connected: true, filterPrograms: 37 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480880000 }), { status: 200 });
    }) as typeof fetch;
    try {
      const snap = await probeTreasuryOnchainSettlements(env, rt2);
      expect(snap.healthy).toBe(true);
      expect(snap.usdcMicroBalance).toBe(300);
      expect(snap.usdcUsdBalance).toBe(0.0003);
      expect(snap.confirmedTxCount).toBe(3);
      expect(snap.txCountLast1h).toBe(3);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#306 multi-chain discovery pack (/.well-known/x402, mcp.json, agent-card.json, llms*.txt, openapi.json, sitemap.xml, 404 Link)", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ kinds: [] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      const rX402 = await worker.fetch(new Request("https://holosol.xyz/.well-known/x402"), TEST_ENV);
      expect(rX402.status).toBe(200);
      expect((await rX402.json() as { x402Version: number }).x402Version).toBe(2);

      const rMcp = await worker.fetch(new Request("https://holosol.xyz/.well-known/mcp.json"), TEST_ENV);
      expect(rMcp.status).toBe(200);
      const mcpManifest = (await rMcp.json()) as { tools: Array<{ name: string }> };
      expect(mcpManifest.tools.map((t) => t.name)).toContain("holosol_chains");

      // #390: GET & HEAD /mcp return HTTP 200 MCP manifest for directory link-checkers
      const rMcpGet = await worker.fetch(new Request("https://holosol.xyz/mcp"), TEST_ENV);
      expect(rMcpGet.status).toBe(200);
      expect(rMcpGet.headers.get("content-type")).toContain("application/json");
      const mcpGetJson = (await rMcpGet.json()) as { endpoint: string; transport: string; tools: Array<{ name: string }> };
      expect(mcpGetJson.endpoint).toBe("https://holosol.xyz/mcp");
      expect(mcpGetJson.transport).toBe("streamable-http");
      expect(mcpGetJson.tools.map((t) => t.name)).toContain("holosol_chains");
      const rMcpHead = await worker.fetch(new Request("https://holosol.xyz/mcp", { method: "HEAD" }), TEST_ENV);
      expect(rMcpHead.status).toBe(200);

      const rCard = await worker.fetch(new Request("https://holosol.xyz/.well-known/agent-card.json"), TEST_ENV);
      expect(rCard.status).toBe(200);
      const card = (await rCard.json()) as {
        capabilities: { extensions: Array<{ uri: string; params: Record<string, unknown> }> };
      };
      const chainsExt = card.capabilities.extensions.find((e) => e.uri === "https://holosol.xyz/api/chains");
      const chainsList = (chainsExt?.params?.chains ?? []) as Array<{ slug: string }>;
      expect(chainsList.length).toBe(14);
      expect(chainsList.some((c) => c.slug === "robinhood")).toBe(true);

      const rLlms = await worker.fetch(new Request("https://holosol.xyz/llms.txt"), TEST_ENV);
      expect(rLlms.status).toBe(200);
      const llmsTxt = await rLlms.text();
      expect(llmsTxt).toContain("robinhood");
      expect(llmsTxt).toContain("https://ftl.holosol.xyz");
      expect(llmsTxt).toContain("37 Solana LP DEXs");

      const rLlmsFull = await worker.fetch(new Request("https://holosol.xyz/llms-full.txt"), TEST_ENV);
      expect(rLlmsFull.status).toBe(200);
      const llmsFullTxt = await rLlmsFull.text();
      expect(llmsFullTxt).toContain("PAYMENT-SIGNATURE");
      expect(llmsFullTxt).toContain("https://ftl.holosol.xyz");

      const rOpenApi = await worker.fetch(new Request("https://holosol.xyz/openapi.json"), TEST_ENV);
      expect(rOpenApi.status).toBe(200);
      const oa = (await rOpenApi.json()) as { openapi: string; paths: Record<string, unknown>; info: { "x-x402": unknown } };
      expect(oa.openapi).toBe("3.1.0");
      expect(oa.info["x-x402"]).toBeTruthy();
      expect(oa.paths["/rpc"]).toBeTruthy();
      expect(oa.paths["/evm/{chain}"]).toBeTruthy();

      const rSitemap = await worker.fetch(new Request("https://holosol.xyz/sitemap.xml"), TEST_ENV);
      expect(rSitemap.status).toBe(200);
      const sm = await rSitemap.text();
      expect(sm).toContain("<urlset");
      expect(sm).toContain("https://holosol.xyz/evm/robinhood");

      // MCP tools/call: holosol_chains + holosol_rpc_call (free eth_chainId on robinhood -> 0x1237)
      const rChains = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "holosol_chains", arguments: {} } }),
        }),
        TEST_ENV
      );
      expect(rChains.status).toBe(200);
      const jChains = (await rChains.json()) as { result: { structuredContent: { count: number } } };
      expect(jChains.result.structuredContent.count).toBe(14);

      const rCallRh = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: { name: "holosol_rpc_call", arguments: { chain: "robinhood", method: "eth_chainId" } },
          }),
        }),
        TEST_ENV
      );
      expect(rCallRh.status).toBe(200);
      const jCallRh = (await rCallRh.json()) as { result: { structuredContent: { result: string } } };
      expect(jCallRh.result.structuredContent.result).toBe("0x1237");

      // 404 responses MUST carry full Link header (payment + mcp + llms)
      const r404 = await worker.fetch(new Request("https://holosol.xyz/nonexistent-bot-probe"), TEST_ENV);
      expect(r404.status).toBe(404);
      const linkHdr = r404.headers.get("link") ?? "";
      expect(linkHdr).toContain('rel="payment"');
      expect(linkHdr).toContain('rel="mcp"');
      expect(linkHdr).toContain('rel="llms"');

      // #317: Empty POST /rpc and POST /evm/base return HTTP 402 (not 400) with spec-compliant Bazaar schema <= 12288 B
      const rEmptySol = await worker.fetch(new Request("https://holosol.xyz/rpc", { method: "POST" }), TEST_ENV);
      expect(rEmptySol.status).toBe(402);
      const prEmptySolHdr = rEmptySol.headers.get(HEADER_PAYMENT_REQUIRED)!;
      expect(prEmptySolHdr.length).toBeLessThanOrEqual(12288);
      const prEmptySol = decodeHeaderJson<{
        resource: { serviceName: string; tags: string[] };
        extensions: { bazaar: { info: { input: { body: { method: string } } }; schema: { required: string[] } } };
      }>(prEmptySolHdr);
      expect(prEmptySol.resource.serviceName).toBe("Holosol x402 SuperRPC");
      expect(prEmptySol.extensions.bazaar.info.input.body.method).toBe("getSlot");

      const rEmptyEvm = await worker.fetch(new Request("https://holosol.xyz/evm/base", { method: "POST" }), TEST_ENV);
      expect(rEmptyEvm.status).toBe(402);
      const prEmptyEvmHdr = rEmptyEvm.headers.get(HEADER_PAYMENT_REQUIRED)!;
      expect(prEmptyEvmHdr.length).toBeLessThanOrEqual(12288);
      const prEmptyEvm = decodeHeaderJson<{
        extensions: { bazaar: { info: { input: { body: { method: string } } } } };
      }>(prEmptyEvmHdr);
      expect(prEmptyEvm.extensions.bazaar.info.input.body.method).toBe("eth_blockNumber");

      // #317: /.well-known/x402 includes version:1 and all 14 resources; /openapi.json has concrete paths + x-payment-info + security:[]
      const rWk317 = await worker.fetch(new Request("https://holosol.xyz/.well-known/x402"), TEST_ENV);
      const jWk317 = (await rWk317.json()) as { version: number; resources: string[] };
      expect(jWk317.version).toBe(1);
      expect(jWk317.resources.length).toBe(14);
      expect(jWk317.resources).toContain("https://holosol.xyz/rpc");
      expect(jWk317.resources).toContain("https://holosol.xyz/evm/robinhood");

      const rOa317 = await worker.fetch(new Request("https://holosol.xyz/openapi.json"), TEST_ENV);
      const jOa317 = (await rOa317.json()) as {
        info: { contact?: { url: string }; "x-guidance"?: string };
        paths: Record<string, { post?: { "x-payment-info"?: unknown }; get?: { security?: unknown[] } }>;
      };
      expect(jOa317.info.contact?.url).toBe("https://holosol.xyz");
      expect(jOa317.info["x-guidance"]).toBeTruthy();
      expect(jOa317.paths["/rpc"].post?.["x-payment-info"]).toBeTruthy();
      expect(jOa317.paths["/evm/base"].post?.["x-payment-info"]).toBeTruthy();
      expect(jOa317.paths["/evm/robinhood"].post?.["x-payment-info"]).toBeTruthy();
      expect(jOa317.paths["/health"].get?.security).toEqual([]);

      // #320: multischema (/swagger.json, /.well-known/ai-plugin.json, 402 JSON body dual v1+v2)
      const rSwag = await worker.fetch(new Request("https://holosol.xyz/swagger.json"), TEST_ENV);
      expect(rSwag.status).toBe(200);
      expect(((await rSwag.json()) as { openapi: string }).openapi).toBe("3.1.0");

      const rAi = await worker.fetch(new Request("https://holosol.xyz/.well-known/ai-plugin.json"), TEST_ENV);
      expect(rAi.status).toBe(200);
      const jAi = (await rAi.json()) as { api: { url: string }; x402_discovery_url: string };
      expect(jAi.api.url).toBe("https://holosol.xyz/openapi.json");
      expect(jAi.x402_discovery_url).toBe("https://holosol.xyz/.well-known/x402.json");

      const rMcpAuth = await worker.fetch(new Request("https://holosol.xyz/.well-known/mcp-registry-auth"), TEST_ENV);
      expect(rMcpAuth.status).toBe(200);
      expect((await rMcpAuth.text()).trim()).toBe("v=MCPv1; k=ed25519; p=/+bmBvYF1Ll8AfcPd1uW4yZRdajzYYN0uZIv/3s5KMk=");

      const body402 = (await rEmptySol.json()) as {
        x402Version: number;
        accepts: unknown[];
        extensions: { bazaar: unknown };
        outputSchema: { input: unknown; output: unknown };
        agentGuide: unknown;
        x402ManifestUrl: string;
      };
      expect(body402.x402Version).toBe(2);
      expect(body402.accepts.length).toBe(14);
      expect(body402.extensions.bazaar).toBeTruthy();
      expect(body402.outputSchema.input).toBeTruthy();
      expect(body402.x402ManifestUrl).toBe("https://holosol.xyz/.well-known/x402.json");

      // #347: HTTP Content Negotiation on GET / (markdown, text/plain, application/json, text/html)
      const rMd = await worker.fetch(
        new Request("https://holosol.xyz/", { headers: { accept: "text/markdown" } }),
        TEST_ENV
      );
      expect(rMd.status).toBe(200);
      expect(rMd.headers.get("content-type")).toContain("text/markdown");
      expect(rMd.headers.get("vary")).toContain("Accept");
      expect(await rMd.text()).toContain("# Holosol x402 v2");

      const rTxt = await worker.fetch(
        new Request("https://holosol.xyz/", { headers: { accept: "text/plain" } }),
        TEST_ENV
      );
      expect(rTxt.status).toBe(200);
      expect(rTxt.headers.get("content-type")).toContain("text/plain");

      const rJson = await worker.fetch(
        new Request("https://holosol.xyz/", { headers: { accept: "application/json" } }),
        TEST_ENV
      );
      expect(rJson.status).toBe(200);
      expect(rJson.headers.get("content-type")).toContain("application/json");
      const jRoot = (await rJson.json()) as { discovery?: { x402?: string; mcpEndpoint?: string }; pmf?: unknown };
      expect(jRoot.discovery?.x402).toBe("https://holosol.xyz/.well-known/x402.json");
      expect(jRoot.discovery?.mcpEndpoint).toBe("https://holosol.xyz/mcp");
      expect(jRoot.pmf).toBeTruthy();

      // #368: GET /og.png serves valid 1200x630 PNG > 5KB
      const rPng = await worker.fetch(new Request("https://holosol.xyz/og.png?v=2"), TEST_ENV);
      expect(rPng.status).toBe(200);
      expect(rPng.headers.get("content-type")).toBe("image/png");
      const pngBytes = new Uint8Array(await rPng.arrayBuffer());
      expect(pngBytes.byteLength).toBeGreaterThan(5000);
      expect(Array.from(pngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

      // #381/#563: Rolling 15m external funnel NEVER spikes on cold-start or upstream restart/drop!
      const rtTrunc = createEdgeRuntime();
      const t0 = Date.now();
      // Cold isolate first observation sets baseline ONLY (0 spike!)
      const s1 = ingestUpstreamFunnelDelta(rtTrunc, { discovered: 50, challenged_402: 2738, no_retry_after_402: 30 }, t0);
      expect(s1.challenged_402).toBe(0);
      // Real incremental growth (+12) enters 15m window
      const s2 = ingestUpstreamFunnelDelta(rtTrunc, { discovered: 55, challenged_402: 2750, no_retry_after_402: 34 }, t0 + 10_000);
      expect(s2.challenged_402).toBe(12);
      expect(s2.discovered).toBe(5);
      // Simulate holo-gw restart dropping cumulative counter 2750 -> 40 -> resets baseline cleanly (0 spike, keeps 12!)
      const s3 = ingestUpstreamFunnelDelta(rtTrunc, { discovered: 2, challenged_402: 40, no_retry_after_402: 1 }, t0 + 20_000);
      expect(s3.challenged_402).toBe(12);
      // Post-restart growth (+5) accumulates cleanly (12 + 5 = 17)
      const s4 = ingestUpstreamFunnelDelta(rtTrunc, { discovered: 4, challenged_402: 45, no_retry_after_402: 2 }, t0 + 30_000);
      expect(s4.challenged_402).toBe(17);

      // Verify PMF card & Funnel Strip rate invariant on /api/fleet-stats
      const rFsInv = await worker.fetch(new Request("https://holosol.xyz/api/fleet-stats?fresh=1"), TEST_ENV);
      const jFsInv = (await rFsInv.json()) as {
        pmf: { external: { challenges402PerHr: number } };
        funnel: { external: { challenged402PerHr: number }; ratesPerHr: { challenged402PerHr: number } };
      };
      expect(jFsInv.pmf.external.challenges402PerHr).toBe(jFsInv.funnel.ratesPerHr.challenged402PerHr);
      expect(jFsInv.pmf.external.challenges402PerHr).toBe(jFsInv.funnel.external.challenged402PerHr);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("#392/#395/#396/#397 Zero-SDK 14-chain /x402/claim, /s/:token, 5-call trial & adversarial invariants", () => {
  test("14-chain /x402/claim verifies Solana USDC/USDT/USDG/SOL + EVM USDC/USDG/ETH, blocks replay/spoof/reverts, and works across cold isolate via /s/:token", async () => {
    const kvStore = new Map<string, string>();
    const mockKv = {
      async get(k: string) {
        return kvStore.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kvStore.set(k, v);
      },
    };
    const envWithKv: GatewayEnv = {
      ...TEST_ENV,
      HELIUS_RPC_URL: "https://mock.helius.test/?api-key=secret_claim_key",
      HOLOSOL_TELEMETRY_KV: mockKv,
    };

    const sigUsdc = "5".repeat(88);
    const sigUsdg = "4".repeat(88);
    const sigFail = "3".repeat(88);
    const sigWrongTo = "2".repeat(88);
    const hashBaseUsdc = "0x" + "ab".repeat(32);
    const hashRhUsdgUpper = "0x" + "CD".repeat(32);
    const hashBaseReverted = "0x" + "ef".repeat(32);
    const hashFakeErc20 = "0x" + "12".repeat(32);
    const treasuryPad = "0x" + "0".repeat(24) + "8a193833b5a78db53e70e3a4a4f9bbb5975f3fc1";
    const transferTopic0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

    const nowUnix = Math.floor(Date.now() / 1000);
    const nowHexTs = `0x${nowUnix.toString(16)}`;
    const sigOldHistorical = "9".repeat(88);
    const sigDust = "8".repeat(88);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const parsedBody = bodyStr ? JSON.parse(bodyStr) : {};
      const handleOne = (body: { id?: unknown; method?: string; params?: unknown[] }) => {
        if (body.method === "getTransaction") {
          const sig = String(body.params?.[0] ?? "");
          if (sig === sigUsdc) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                blockTime: nowUnix,
                meta: {
                  err: null,
                  preBalances: [1000000, 500000],
                  postBalances: [995000, 500000],
                  preTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "100000" } }],
                  postTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "1100000" } }],
                },
                transaction: { message: { accountKeys: ["ExternalSolPayer111111111111111111111111111", "GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK"] } },
              },
            };
          }
          if (sig === sigUsdg) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                blockTime: nowUnix,
                meta: {
                  err: null,
                  preBalances: [1000000, 500000],
                  postBalances: [995000, 500000],
                  preTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", uiTokenAmount: { amount: "0" } }],
                  postTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", uiTokenAmount: { amount: "500000" } }],
                },
                transaction: { message: { accountKeys: ["ExternalSolPayer222222222222222222222222222", "Dibtg6GPVibCrDdX3FEs5gBVQksziGeaVTuSNus4TZLC"] } },
              },
            };
          }
          if (sig === sigOldHistorical) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                blockTime: 1700000000, // Pre-launch historical tx MUST be rejected!
                meta: {
                  err: null,
                  preBalances: [1000000, 500000],
                  postBalances: [995000, 500000],
                  preTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "0" } }],
                  postTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "1000000" } }],
                },
                transaction: { message: { accountKeys: ["OldPayer", "GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK"] } },
              },
            };
          }
          if (sig === sigDust) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                blockTime: nowUnix,
                meta: {
                  err: null,
                  preBalances: [1000000, 500000],
                  postBalances: [995000, 500000],
                  preTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "0" } }],
                  postTokenBalances: [{ accountIndex: 1, owner: TEST_ENV.TREASURY_SOL, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "10" } }], // $0.00001 < 1 cr ($0.00005)
                },
                transaction: { message: { accountKeys: ["DustPayer", "GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK"] } },
              },
            };
          }
          if (sig === sigFail) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: { blockTime: nowUnix, meta: { err: { InstructionError: [0, "Custom"] } }, transaction: { message: { accountKeys: ["A"] } } },
            };
          }
          if (sig === sigWrongTo) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                blockTime: nowUnix,
                meta: {
                  err: null,
                  preBalances: [1000000, 500000],
                  postBalances: [900000, 600000],
                  preTokenBalances: [{ accountIndex: 1, owner: "RandomOtherWallet11111111111111111111111111", mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "0" } }],
                  postTokenBalances: [{ accountIndex: 1, owner: "RandomOtherWallet11111111111111111111111111", mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "1000000" } }],
                },
                transaction: { message: { accountKeys: ["Payer", "RandomOtherWallet11111111111111111111111111"] } },
              },
            };
          }
          return { jsonrpc: "2.0", id: body.id ?? 1, result: null };
        }

        if (body.method === "eth_getTransactionReceipt") {
          const h = String(body.params?.[0] ?? "").toLowerCase();
          if (h === hashBaseUsdc.toLowerCase()) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                status: "0x1",
                blockNumber: "0x1234",
                from: "0x1111111111111111111111111111111111111111",
                logs: [
                  {
                    address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
                    topics: [transferTopic0, "0x0000000000000000000000001111111111111111111111111111111111111111", treasuryPad],
                    data: "0x00000000000000000000000000000000000000000000000000000000000f4240",
                  },
                ],
              },
            };
          }
          if (h === hashRhUsdgUpper.toLowerCase()) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                status: "0x1",
                blockNumber: "0x1234",
                from: "0x2222222222222222222222222222222222222222",
                logs: [
                  {
                    address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
                    topics: [transferTopic0, "0x0000000000000000000000002222222222222222222222222222222222222222", treasuryPad],
                    data: "0x00000000000000000000000000000000000000000000000000000000000003e8",
                  },
                ],
              },
            };
          }
          if (h === hashBaseReverted.toLowerCase()) {
            return { jsonrpc: "2.0", id: body.id ?? 1, result: { status: "0x0", blockNumber: "0x1234", from: "0x1111", logs: [] } };
          }
          if (h === hashFakeErc20.toLowerCase()) {
            return {
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                status: "0x1",
                blockNumber: "0x1234",
                from: "0x3333333333333333333333333333333333333333",
                logs: [
                  {
                    address: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
                    topics: [transferTopic0, "0x0000000000000000000000003333333333333333333333333333333333333333", treasuryPad],
                    data: "0x0000000000000000000000000000000000000000000000000000000005f5e100",
                  },
                ],
              },
            };
          }
          return { jsonrpc: "2.0", id: body.id ?? 1, result: null };
        }
        if (body.method === "eth_getTransactionByHash") {
          return { jsonrpc: "2.0", id: body.id ?? 2, result: { from: "0x1111111111111111111111111111111111111111", to: "0x0000", value: "0x0" } };
        }
        if (body.method === "eth_getBlockByNumber") {
          return { jsonrpc: "2.0", id: body.id ?? 3, result: { timestamp: nowHexTs } };
        }
        if (body.method === "getSlot") return { jsonrpc: "2.0", id: body.id ?? 1, result: 480900111 };
        if (body.method === "eth_blockNumber") return { jsonrpc: "2.0", id: body.id ?? 1, result: "0x1a2b3c" };
        return { jsonrpc: "2.0", id: body.id ?? 1, result: "ok" };
      };

      if (url.includes("coingecko.com")) {
        return Response.json({ solana: { usd: 140 }, ethereum: { usd: 2000 } });
      }
      if (Array.isArray(parsedBody)) {
        return Response.json(parsedBody.map((item) => handleOne(item)));
      }
      return Response.json(handleOne(parsedBody));
    }) as typeof fetch;

    try {
      // 1. Solana USDC claim -> mints universal hs_ token
      const c1 = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "solana", txSig: sigUsdc }),
        }),
        envWithKv
      );
      expect(c1.status).toBe(200);
      const j1 = (await c1.json()) as {
        ok: boolean;
        rail: string;
        usdCredited: number;
        creditsMinted: number;
        token: string;
        rpcUrl: string;
        evmUrls: Record<string, string>;
      };
      expect(j1.ok).toBe(true);
      expect(j1.rail).toBe("usdc");
      expect(j1.usdCredited).toBe(1);
      expect(j1.creditsMinted).toBe(20000);
      expect(j1.token.startsWith("hs_")).toBe(true);
      expect(j1.rpcUrl).toBe(`https://holosol.xyz/s/${j1.token}`);
      expect(j1.evmUrls.base).toBe(`https://holosol.xyz/s/${j1.token}/evm/base`);
      expect(j1.evmUrls.robinhood).toBe(`https://holosol.xyz/s/${j1.token}/evm/robinhood`);

      // 2. Replay Solana claim -> 409 REPLAY_REJECTED
      const c1Replay = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "solana", txSig: sigUsdc }),
        }),
        envWithKv
      );
      expect(c1Replay.status).toBe(409);

      // 3. Solana USDG top-up onto existing token
      const cTopUp = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "solana", txSig: sigUsdg, topUpToken: j1.token }),
        }),
        envWithKv
      );
      expect(cTopUp.status).toBe(200);
      const jTop = (await cTopUp.json()) as { rail: string; creditsRemaining: number };
      expect(jTop.rail).toBe("usdg");
      expect(jTop.creditsRemaining).toBe(30000);

      // 4. EVM Base USDC claim -> works on BOTH Solana /s/:token AND EVM /s/:token/evm/base
      const cBase = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "base", txHash: hashBaseUsdc }),
        }),
        envWithKv
      );
      expect(cBase.status).toBe(200);
      const jBase = (await cBase.json()) as { chain: string; assetSymbol: string; token: string; creditsMinted: number };
      expect(jBase.chain).toBe("base");
      expect(jBase.assetSymbol).toBe("USDC");
      expect(jBase.creditsMinted).toBe(20000);

      // 5. Robinhood 4663 USDG claim + cross-alias case-variant replay ("robinhood" 0xCD... -> "4663" 0xcd... -> 409!)
      const cRh = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "robinhood", txHash: hashRhUsdgUpper }),
        }),
        envWithKv
      );
      expect(cRh.status).toBe(200);
      const jRh = (await cRh.json()) as { chain: string; assetSymbol: string; token: string; creditsMinted: number };
      expect(jRh.chain).toBe("robinhood");
      expect(jRh.assetSymbol).toBe("USDG");
      expect(jRh.creditsMinted).toBe(20);

      const cRhReplay = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "4663", txHash: hashRhUsdgUpper.toLowerCase() }),
        }),
        envWithKv
      );
      expect(cRhReplay.status).toBe(409);

      // 6. Use plain URL /s/:token (Solana) & /s/:token/evm/base (EVM) -> HTTP 200 + X-Holosol-Credits-Remaining decrements
      const rPlainSol = await worker.fetch(
        new Request(`https://holosol.xyz/s/${jRh.token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        envWithKv
      );
      expect(rPlainSol.status).toBe(200);
      const rem1 = Number(rPlainSol.headers.get("x-holosol-credits-remaining"));
      expect(rem1).toBe(18); // 20 - 2 cr

      const rPlainEvm = await worker.fetch(
        new Request(`https://holosol.xyz/s/${jRh.token}/evm/base`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] }),
        }),
        envWithKv
      );
      expect(rPlainEvm.status).toBe(200);
      expect(Number(rPlainEvm.headers.get("x-holosol-credits-remaining"))).toBe(16);

      // Exhaust credits with getProgramAccounts (25 cr > 16 cr) -> HTTP 402 instructing /x402/claim
      const rExhaust = await worker.fetch(
        new Request(`https://holosol.xyz/s/${jRh.token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "getProgramAccounts", params: ["11111111111111111111111111111111"] }),
        }),
        envWithKv
      );
      expect(rExhaust.status).toBe(402);
      const jEx = (await rExhaust.json()) as { error: { message: string } };
      expect(jEx.error.message).toContain("https://holosol.xyz/x402/claim");
      // Secret hygiene: token must NEVER appear in 402 body or redactSecrets output
      expect(JSON.stringify(jEx)).not.toContain(jRh.token);
      expect(redactSecrets(`POST https://holosol.xyz/s/${jRh.token}/evm/base`)).toBe("POST https://holosol.xyz/s/[REDACTED]/evm/base");

      // 7. Adversarial claim rejections: historical pre-launch tx, dust < 1 cr, failed Solana tx, wrong recipient, reverted EVM tx, spoofed fake ERC-20, path traversal, bad hex
      for (const badBody of [
        { chain: "solana", txSig: sigOldHistorical },
        { chain: "solana", txSig: sigDust },
        { chain: "solana", txSig: sigFail },
        { chain: "solana", txSig: sigWrongTo },
        { chain: "base", txHash: hashBaseReverted },
        { chain: "base", txHash: hashFakeErc20 },
        { chain: "../etc", txHash: hashBaseUsdc },
        { chain: "base", txHash: "0xzz" },
      ]) {
        const rBad = await worker.fetch(
          new Request("https://holosol.xyz/x402/claim", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(badBody),
          }),
          envWithKv
        );
        expect(rBad.status).toBe(400);
      }

      // #429.7: Path traversal on /s/%2e%2e%2fetc -> 400 (not 402); unknown valid token + getHealth -> 402 (not 200 ok)
      const rPctTrav = await worker.fetch(
        new Request("https://holosol.xyz/s/%2e%2e%2fetc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        envWithKv
      );
      expect(rPctTrav.status).toBe(400);

      const rUnknownHealth = await worker.fetch(
        new Request("https://holosol.xyz/s/hs_unknown_token_1234", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth", params: [] }),
        }),
        envWithKv
      );
      expect(rUnknownHealth.status).toBe(402);

      // #1162: GET & HEAD on /rpc and /evm/<chain> return HTTP 402 with x402 v2 PAYMENT-REQUIRED + matching accepts[] + Link header
      for (const p of ["/rpc", "/evm/base", "/evm/robinhood", "/evm/4663"]) {
        const rGet = await worker.fetch(new Request(`https://holosol.xyz${p}`, { method: "GET" }), envWithKv);
        expect(rGet.status).toBe(402);
        const prHdr = rGet.headers.get(HEADER_PAYMENT_REQUIRED);
        expect(prHdr).toBeTruthy();
        expect(rGet.headers.get("link")).toContain('rel="payment"');
        const decodedHdr = decodeHeaderJson<{ accepts: Array<{ scheme: string; amount: string }> }>(prHdr!);
        const body402 = (await rGet.json()) as {
          x402Version: number;
          accepts: Array<{ scheme: string; amount: string }>;
          usage: string;
          zeroSdkClaim: string;
          pricingUrl: string;
        };
        expect(body402.x402Version).toBe(2);
        expect(body402.accepts).toEqual(decodedHdr?.accepts);
        expect(body402.usage).toBe("POST JSON-RPC 2.0");
        expect(body402.zeroSdkClaim).toBe("https://holosol.xyz/x402/claim");
        expect(body402.pricingUrl).toBe("https://holosol.xyz/pricing");
        const rHead = await worker.fetch(new Request(`https://holosol.xyz${p}`, { method: "HEAD" }), envWithKv);
        expect(rHead.status).toBe(402);
        expect(rHead.headers.get(HEADER_PAYMENT_REQUIRED)).toBeTruthy();
      }
      // #1166: Browser Accept: text/html on GET /rpc renders compact readable HTML card + keeps PAYMENT-REQUIRED & Link
      const rRpcHtml = await worker.fetch(
        new Request("https://holosol.xyz/rpc", { method: "GET", headers: { accept: "text/html,application/xhtml+xml" } }),
        envWithKv
      );
      expect(rRpcHtml.status).toBe(402);
      expect(rRpcHtml.headers.get("content-type")).toContain("text/html");
      expect(rRpcHtml.headers.get(HEADER_PAYMENT_REQUIRED)).toBeTruthy();
      expect(rRpcHtml.headers.get("link")).toContain('rel="payment"');
      const rpcHtml = await rRpcHtml.text();
      expect(rpcHtml).toContain("https://holosol.xyz/rpc");
      expect(rpcHtml).toContain("https://holosol.xyz/pricing");
      expect(rpcHtml).toContain("curl -sX POST https://holosol.xyz/rpc");

      // #429.8: Spoofed Origin containing "holosol.xyz" in query string MUST stay external (not stacc)
      const spoofedClass = classifyCaller(
        new Request("https://holosol.xyz/rpc", { headers: { origin: "https://evil.example/?q=holosol.xyz" } }),
        envWithKv
      );
      expect(spoofedClass.bucket).toBe("external");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("5-call first-contact read trial returns 200 (remaining 4..0), 6th call returns 402, and adversarial/scanner/heavy probes get immediate 402", async () => {
    const kvStore = new Map<string, string>();
    const envTrial: GatewayEnv = {
      ...TEST_ENV,
      HELIUS_RPC_URL: "https://mock.helius.test/?api-key=secret_trial",
      HOLOSOL_TELEMETRY_KV: {
        async get(k) {
          return kvStore.get(k) ?? null;
        },
        async put(k, v) {
          kvStore.set(k, v);
        },
      },
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ jsonrpc: "2.0", id: 1, result: 480900555 })) as typeof fetch;

    try {
      const rt = createEdgeRuntime();
      // Calls 1..5 for fresh external dev IP with explicit X-Holosol-Trial: 1 -> HTTP 200 with ZERO PAYMENT-RESPONSE
      for (let i = 1; i <= 5; i++) {
        const resp = await handleRpcPost(
          new Request("https://holosol.xyz/rpc", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "198.51.100.42",
              "user-agent": "solana-web3.js/1.95.0",
              "x-holosol-trial": "1",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "getSlot", params: [] }),
          }),
          envTrial,
          rt
        );
        expect(resp.status).toBe(200);
        expect(resp.headers.get("payment-response")).toBeNull();
        expect(resp.headers.get("x-holosol-plane")).toBe("dev-trial");
        expect(resp.headers.get("x-holosol-credits-charged")).toBe("0");
        expect(resp.headers.get("x-holosol-trial-remaining")).toBe(String(5 - i));
      }

      // Call #6 -> HTTP 402 with Zero-SDK plain URL instruction in error.message
      const call6 = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.42",
            "user-agent": "solana-web3.js/1.95.0",
            "x-holosol-trial": "1",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "getSlot", params: [] }),
        }),
        envTrial,
        rt
      );
      expect(call6.status).toBe(402);
      const j6 = (await call6.json()) as { error: { message: string } };
      expect(j6.error.message).toContain("https://holosol.xyz/x402/claim");
      expect(j6.error.message).toContain("https://holosol.xyz/s/<token>");

      // Adversarial & scanner exclusions (fresh IP 198.51.100.99 MUST get immediate 402 without using trial!)
      const adversarialCases: Array<{ headers?: Record<string, string>; body: string }> = [
        { body: "" }, // empty x402scan probe
        { headers: { "x-holosol-force-402": "1" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { origin: "https://torosol.fun" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { referer: "https://holosol.xyz/" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { "x-holosol-app": "kash-mac" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { "x-holosol-source": "stacc-probe" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { "x-holosol-caller": "stacc-fleet" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { authorization: "Bearer fake-token" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { "user-agent": "pay/0.30.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { headers: { "user-agent": "x402scan-crawler/1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }) },
        { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: ["11111111111111111111111111111111"] }) },
        { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: ["AAAA"] }) },
        { body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "getSlot" }, { jsonrpc: "2.0", id: 2, method: "getSlot" }]) },
      ];
      for (const tc of adversarialCases) {
        const rAdv = await handleRpcPost(
          new Request("https://holosol.xyz/rpc", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "198.51.100.99",
              ...(tc.headers ?? {}),
            },
            body: tc.body,
          }),
          envTrial,
          rt
        );
        expect(rAdv.status).toBe(402);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#395/#396/#399 discovery surfaces advertise Zero-SDK /x402/claim, 5-call trial, and MCP holosol_claim_session", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ status: "ok", jsonrpc: "2.0", id: 1, result: 480900555 })) as typeof fetch;
    try {
      const rClaimInfo = await worker.fetch(new Request("https://holosol.xyz/x402/claim"), TEST_ENV);
      expect(rClaimInfo.status).toBe(200);
      const jInfo = (await rClaimInfo.json()) as { zeroSdkPlainUrl: { supportedChains: string[]; freeTrialReadsPer10m: number } };
      expect(jInfo.zeroSdkPlainUrl.supportedChains.length).toBe(14);
      expect(jInfo.zeroSdkPlainUrl.freeTrialReadsPer10m).toBe(5);

      const rWk = await worker.fetch(new Request("https://holosol.xyz/.well-known/x402.json"), TEST_ENV);
      const jWk = (await rWk.json()) as { zeroSdkPlainUrl: { claimEndpoint: string; solanaUsdtAta: string; solanaUsdgAta: string } };
      expect(jWk.zeroSdkPlainUrl.claimEndpoint).toBe("https://holosol.xyz/x402/claim");
      expect(jWk.zeroSdkPlainUrl.solanaUsdtAta).toBe("8VM3gbvNYd9LydmCcdtZwMgPuyLSzRzdeaEavK7SHfYn");
      expect(jWk.zeroSdkPlainUrl.solanaUsdgAta).toBe("Dibtg6GPVibCrDdX3FEs5gBVQksziGeaVTuSNus4TZLC");

      const rMcpGet = await worker.fetch(new Request("https://holosol.xyz/mcp"), TEST_ENV);
      expect(rMcpGet.status).toBe(200);
      const jMcpGet = (await rMcpGet.json()) as { tools: Array<{ name: string }> };
      expect(jMcpGet.tools.some((t) => t.name === "holosol_claim_session")).toBe(true);

      const rOa = await worker.fetch(new Request("https://holosol.xyz/openapi.json"), TEST_ENV);
      const jOa = (await rOa.json()) as { servers: Array<{ url: string }>; paths: Record<string, unknown>; info: { "x-guidance": string } };
      expect(jOa.servers).toEqual([{ url: "https://holosol.xyz", description: "Holosol x402 v2 14-Chain Edge SuperRPC Gateway" }]);
      expect(jOa.paths["/x402/claim"]).toBeTruthy();
      expect(jOa.paths["/s/{token}"]).toBeTruthy();
      expect(jOa.paths["/s/{token}/evm/{chain}"]).toBeTruthy();
      expect(jOa.info["x-guidance"]).toContain("/x402/claim");

      const rCard = await worker.fetch(new Request("https://holosol.xyz/.well-known/agent-card.json"), TEST_ENV);
      const jCard = (await rCard.json()) as {
        skills: Array<{ id: string }>;
        capabilities: { extensions: Array<{ uri: string; params: { zeroSdkPlainUrl?: { freeTrialReadsPer10m: number } } }> };
      };
      expect(jCard.skills.some((s) => s.id === "zero-sdk-plain-url")).toBe(true);
      const x402Ext = jCard.capabilities.extensions.find((e) => e.uri === "https://holosol.xyz/.well-known/x402.json");
      expect(x402Ext?.params?.zeroSdkPlainUrl?.freeTrialReadsPer10m).toBe(5);

      const rLlms = await worker.fetch(new Request("https://holosol.xyz/llms.txt"), TEST_ENV);
      const llmsTxt = await rLlms.text();
      expect(llmsTxt).toContain("/x402/claim");
      expect(llmsTxt).toContain("5 Free Read Calls");
      expect(llmsTxt).toContain("https://holosol.xyz/proxy.mjs");
      expect(llmsTxt).toContain("https://holosol.xyz/fetch.mjs");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#410 & #415 fix-backs: MCP null/400, prototype keys 404, PUT/DELETE 405, bad BigInt voucher 402, BNB permit2 & Monad floor & zero Mogami", async () => {
    // 1. #410: POST /mcp with JSON null -> 400 -32600 (never 500); unknown method -> 200 -32601
    const rMcpNull = await worker.fetch(
      new Request("https://holosol.xyz/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "null" }),
      TEST_ENV
    );
    expect(rMcpNull.status).toBe(400);

    const rMcpUnknown = await worker.fetch(
      new Request("https://holosol.xyz/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "prompts/get" }),
      }),
      TEST_ENV
    );
    expect(rMcpUnknown.status).toBe(200);
    const jMcpUnk = (await rMcpUnknown.json()) as { error?: { code?: number } };
    expect(jMcpUnk.error?.code).toBe(-32601);

    // 2. #410: Prototype-key & trailing-path bypasses -> 404
    for (const p of ["/evm/constructor", "/evm/__proto__", "/evm/base/extra"]) {
      const rProto = await worker.fetch(
        new Request(`https://holosol.xyz${p}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId" }),
        }),
        TEST_ENV
      );
      expect(rProto.status).toBe(404);
    }

    // 3. #410: PUT/DELETE on GET-only routes -> 405 Method Not Allowed
    for (const [m, p] of [["PUT", "/health"], ["DELETE", "/"], ["PUT", "/api/fleet-stats"], ["DELETE", "/.well-known/x402.json"]]) {
      const rMeth = await worker.fetch(new Request(`https://holosol.xyz${p}`, { method: m }), TEST_ENV);
      expect(rMeth.status).toBe(405);
      expect(rMeth.headers.get("allow")).toBeTruthy();
    }

    // 4. #410: Malformed BigInt in voucher -> 402 (never 500) & oversized RPC method -> 400
    const badVoucher = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: { scheme: "batch-settlement", network: SOLANA_MAINNET_CAIP2, amount: "100", asset: USDC_MAINNET_MINT, payTo: TEST_ENV.TREASURY_SOL },
        payload: { channelPda: "A", payer: "B", payee: TEST_ENV.TREASURY_SOL, asset: USDC_MAINNET_MINT, seq: "not-a-bigint", cumulativeAmount: "1", expiryUnix: "1", signature: "S" },
      })
    ).toString("base64");
    const rBadVoucher = await worker.fetch(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json", [HEADER_PAYMENT_SIGNATURE]: badVoucher },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
      }),
      TEST_ENV
    );
    expect(rBadVoucher.status).toBe(402);

    const rLongMethod = await worker.fetch(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x".repeat(120), params: [] }),
      }),
      TEST_ENV
    );
    expect(rLongMethod.status).toBe(400);

    // 5. #415: BNB eip155:56 never picks Ultravioleta & sets permit2; Monad eip155:143 at 100 never picks Dexter; Mogami excluded
    const pool = createFacilitatorPool();
    expect(pool.nodes.some((n) => n.name === "Mogami")).toBe(false);
    for (let i = 0; i < 6; i++) {
      const accepts = buildMultiChainAccepts({
        pool,
        treasurySol: TEST_ENV.TREASURY_SOL,
        treasuryEvm: "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1",
        noflowersCa: TEST_ENV.NOFLOWERS_CA,
        elysiumRpc: TEST_ENV.ELYSIUM_RPC,
        escrowProgram: "HoLoEscrow111111111111111111111111111111111",
        usdcMicroAmount: 100,
        solLamportsAmount: 700,
        noflowersWeiAmount: "10000000000000000",
        credits: 2,
        usdPerCredit: 0.00005,
        methodUsageMult: 1,
        callerTierMult: 1,
        feePerCallUsd: 0.0001,
      });
      const bnb = accepts.find((a) => a.network === "eip155:56")!;
      expect(String(bnb.extra.facilitator)).not.toContain("ultravioleta");
      expect(bnb.extra.assetTransferMethod).toBe("permit2");
      expect(bnb.extra.name).toBe("USD Coin");
      const monad = accepts.find((a) => a.network === "eip155:143")!;
      expect(String(monad.extra.facilitator)).not.toContain("dexter");
    }
  });

  test("#527 hosted /proxy.mjs & /fetch.mjs serve runnable zero-dep JS, 405 on PUT, and replace dead npm commands", async () => {
    const rProxy = await worker.fetch(new Request("https://holosol.xyz/proxy.mjs"), TEST_ENV);
    expect(rProxy.status).toBe(200);
    expect(rProxy.headers.get("content-type")).toContain("text/javascript");
    expect(rProxy.headers.get("access-control-allow-origin")).toBe("*");
    const proxySrc = await rProxy.text();
    expect(proxySrc).toContain("127.0.0.1");
    expect(proxySrc).toContain("--session");
    expect(proxySrc).toContain("holosol.xyz");

    const rProxyHead = await worker.fetch(new Request("https://holosol.xyz/proxy.mjs", { method: "HEAD" }), TEST_ENV);
    expect(rProxyHead.status).toBe(200);
    expect(await rProxyHead.text()).toBe("");

    const rFetch = await worker.fetch(new Request("https://holosol.xyz/fetch.mjs"), TEST_ENV);
    expect(rFetch.status).toBe(200);
    expect(rFetch.headers.get("content-type")).toContain("text/javascript");
    expect(rFetch.headers.get("access-control-allow-origin")).toBe("*");
    const fetchSrc = await rFetch.text();
    expect(fetchSrc).toContain("export function createHolosolFetch");
    expect(fetchSrc).toContain("export async function claimHolosolSession");

    const rPut = await worker.fetch(new Request("https://holosol.xyz/proxy.mjs", { method: "PUT" }), TEST_ENV);
    expect(rPut.status).toBe(405);

    const rOa = await worker.fetch(new Request("https://holosol.xyz/openapi.json"), TEST_ENV);
    const oa = (await rOa.json()) as { paths: Record<string, { get?: { summary?: string } }> };
    expect(oa.paths["/proxy.mjs"]?.get?.summary?.length ?? 999).toBeLessThanOrEqual(63);
    expect(oa.paths["/fetch.mjs"]?.get?.summary?.length ?? 999).toBeLessThanOrEqual(63);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "ok", result: 480872000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const html = await (await worker.fetch(new Request("https://holosol.xyz/?lens=dev"), TEST_ENV)).text();
      expect(html).toContain("curl -fsSL https://holosol.xyz/proxy.mjs | node");
      expect(html).toContain("https://holosol.xyz/fetch.mjs");
      expect(html).not.toContain("npx holosol-x402-proxy");
      expect(html).not.toContain("@holosol/fetch");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#527/#717 stale >15m drop-offs are pruned in hydrateTelemetryFromKv, persistTelemetryToKv, and buildFunnelSnapshot while fresh faults stay visible", async () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const staleIso = new Date(now - 35 * 60 * 1000).toISOString();
    const freshIso = new Date(now - 5 * 60 * 1000).toISOString();
    const kvStore = new Map<string, string>();
    kvStore.set(
      "telemetry:v1",
      JSON.stringify({
        updatedAtMs: now - 10_000,
        staccPaidCalls: 1,
        staccSettledUsd: 0.01,
        extPaidCalls: 0,
        extSettledUsd: 0,
        extDropoffs: [
          {
            stage: "verify_failed",
            reason: "facilitator_verify_reject:Dexter:invalid_exact_svm_payload_transaction_instructions_length",
            count: 9,
            lastSeen: staleIso,
            sampleMethod: "getSlot",
            sampleUa: "agentcash/1.0",
            facilitator: "Dexter",
          },
          {
            stage: "verify_failed",
            reason: "insufficient_amount",
            count: 2,
            lastSeen: freshIso,
            sampleMethod: "getBalance",
            sampleUa: "curl/8.7.1",
          },
        ],
        recentAttempts: [],
      })
    );
    const kv = {
      async get(k: string) {
        return kvStore.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kvStore.set(k, v);
      },
    };
    const envWithKv = { ...TEST_ENV, HOLOSOL_TELEMETRY_KV: kv };
    const rt = createEdgeRuntime();

    await hydrateTelemetryFromKv(envWithKv, rt, now);
    expect(rt.funnel.external.dropoffs.size).toBe(1);
    const snap = buildFunnelSnapshot(rt, null, now);
    expect(snap.dropoffs.length).toBe(1);
    expect(snap.dropoffs[0].reason).toBe("insufficient_amount");

    await persistTelemetryToKv(envWithKv, rt, true, now);
    const saved = JSON.parse(kvStore.get("telemetry:v1") ?? "{}") as { extDropoffs: Array<{ reason: string }> };
    expect(saved.extDropoffs.length).toBe(1);
    expect(saved.extDropoffs[0].reason).toBe("insufficient_amount");
  });

  test("#527 chi-1 primary + lt-1 weighted bare-metal read routing with automatic failover and DAS/write Helius isolation", async () => {
    const rt = createEdgeRuntime();
    const envBare = {
      ...TEST_ENV,
      HELIUS_RPC_URL: "https://helius.mock/?api-key=secret_key",
      HOLOSOL_FLEET_TOKEN: "fleet_tok_test_527",
    };
    const seenUrls: Array<{ url: string; auth: string | null }> = [];
    const origFetch = globalThis.fetch;
    let failChi1 = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = new Headers(init?.headers ?? {});
      seenUrls.push({ url, auth: hdrs.get("authorization") });
      if (failChi1 && url.includes("chi1.holosol.xyz")) {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 499000123 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      // 3 distinct uncached standard reads -> weighted 2:1 chi-1, chi-1, lt-1 with Bearer fleet token
      const planes: string[] = [];
      for (const acct of ["Acct111", "Acct222", "Acct333"]) {
        const resp = await handleRpcPost(
          new Request("https://holosol.xyz/rpc", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": "fleet_tok_test_527",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [acct] }),
          }),
          envBare,
          rt
        );
        expect(resp.status).toBe(200);
        planes.push(resp.headers.get("x-holosol-upstream") ?? "");
      }
      expect(planes).toEqual(["cherry-chi1", "cherry-chi1", "cherry-lt1"]);
      expect(seenUrls[0]).toEqual({ url: "https://chi1.holosol.xyz/", auth: "Bearer fleet_tok_test_527" });
      expect(seenUrls[2]).toEqual({ url: "https://lt1.holosol.xyz/", auth: "Bearer fleet_tok_test_527" });

      // chi-1 returns 502 -> fails over automatically to lt-1, puts chi-1 on cooldown
      failChi1 = true;
      const rFailover = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "fleet_tok_test_527",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getAccountInfo", params: ["AcctFailover"] }),
        }),
        envBare,
        rt
      );
      expect(rFailover.status).toBe(200);
      expect(rFailover.headers.get("x-holosol-upstream")).toBe("cherry-lt1");

      // DAS getAsset & sendTransaction MUST stay strictly on Helius edge
      const beforeLen = seenUrls.length;
      const rDas = await handleRpcPost(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "fleet_tok_test_527",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "getAsset", params: { id: "Mint111" } }),
        }),
        envBare,
        rt
      );
      expect(rDas.status).toBe(200);
      expect(rDas.headers.get("x-holosol-upstream")).toBe("helius-edge");
      expect(seenUrls[beforeLen].url).toContain("helius.mock");
      expect(seenUrls[beforeLen].auth).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#527 MCP holosol_rpc_call grants 5-call first-contact free trial and returns Zero-SDK 402 hint on call #6", async () => {
    const envWithUp = { ...TEST_ENV, HELIUS_RPC_URL: "https://helius.mock/?api-key=secret_key" };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 499123456 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    try {
      const mcpIp = "198.51.100.227";
      for (let i = 1; i <= 5; i++) {
        const resp = await worker.fetch(
          new Request("https://holosol.xyz/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": mcpIp,
              "user-agent": "claude-desktop-mcp/1.0",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i,
              method: "tools/call",
              params: {
                name: "holosol_rpc_call",
                arguments: { chain: "solana", method: "getBalance", params: [`McpTrialAcct${i}`] },
              },
            }),
          }),
          envWithUp
        );
        expect(resp.status).toBe(200);
        const body = (await resp.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
        expect(body.result.isError).toBeFalsy();
        const payload = JSON.parse(body.result.content[0].text) as {
          ok: boolean;
          trialRemaining: number;
          result: number;
        };
        expect(payload.ok).toBe(true);
        expect(payload.trialRemaining).toBe(5 - i);
        expect(payload.result).toBe(499123456);
      }

      // Call #6 exhausts trial -> structured paymentRequired with Zero-SDK /x402/claim + holosol_claim_session hint
      const r6 = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": mcpIp,
            "user-agent": "claude-desktop-mcp/1.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: {
              name: "holosol_rpc_call",
              arguments: { chain: "solana", method: "getBalance", params: ["McpTrialAcct6"] },
            },
          }),
        }),
        envWithUp
      );
      expect(r6.status).toBe(200);
      const b6 = (await r6.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      const p6 = JSON.parse(b6.result.content[0].text) as {
        paymentRequired: boolean;
        nextStep: string;
        zeroSdkPlainUrl: { claimEndpoint: string };
      };
      expect(p6.paymentRequired).toBe(true);
      expect(p6.nextStep).toContain("holosol_claim_session");
      expect(p6.zeroSdkPlainUrl.claimEndpoint).toBe("https://holosol.xyz/x402/claim");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#538/#543/#549/#554/#560/#561/#565 Arena aggregator, <=3.5KiB wares.json, 2-slot parlay, (y, z) Kelly allocator, MCP tools & zero dead fomox402", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("ftl.holosol.xyz/api/x402/games")) {
        return new Response(
          JSON.stringify({
            schema: "holosol.game.v1",
            product: "ftl",
            origin: "https://ftl.holosol.xyz",
            chain: "solana",
            slotOrBlock: 481053000,
            games: [
              {
                id: "ftl:fee-sniper",
                name: "37-DEX Fee Sniper",
                endpoint: "https://ftl.holosol.xyz/api/x402/game/fee-sniper",
                method: "POST",
                playableNow: true,
                expectedValueBps: 18,
                maxLossBps: 2500,
                activeGameState: { slot: 481053000, topVenue: "pumpswap" },
                equilibrium: { strategy: "SNIPE_HIGH_FEE_POOL" },
                verifyCurl: "curl -s https://ftl.holosol.xyz/api/x402/games",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("torosol.fun/api/x402/games")) {
        return new Response(
          JSON.stringify({
            schema: "holosol.game.v1",
            product: "torosol",
            origin: "https://torosol.fun",
            chain: "solana",
            slotOrBlock: 481053001,
            games: [
              {
                id: "torosol:floor-arb",
                name: "toroSOL Floor Arb",
                endpoint: "https://torosol.fun/api/x402/game/floor-arb",
                method: "POST",
                playableNow: true,
                expectedValueBps: 24,
                netAprPct: 12.5,
                maxLossBps: 100,
                activeGameState: { navFloorSol: 1.042, burnApyPct: 9.2 },
                equilibrium: { strategy: "MINT_OR_BUY_BELOW_NAV_FLOOR" },
                verifyCurl: "curl -s https://torosol.fun/api/x402/games",
              },
              {
                id: "torosol:legacy-closed",
                name: "Legacy Closed Program",
                endpoint: "https://torosol.fun/api/x402/game/legacy",
                method: "POST",
                playableNow: true,
                expectedValueBps: 999,
                proof: { program: "62c8kgj1DeadClosedProgram" },
                verifyCurl: "curl -s https://torosol.fun/api/x402/games",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("staccgoldmine.fun/api/x402/games")) {
        // Simulate SPA HTML 200 fallback -> must NOT crash or inject fake games
        return new Response("<!doctype html><html><body>SPA</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      // 1. GET /api/x402/arena aggregates live siblings, blocks closed 62c8kgj1, emits zero fomox402/vercel
      const rArena = await worker.fetch(new Request("https://holosol.xyz/api/x402/arena?fresh=1"), TEST_ENV);
      expect(rArena.status).toBe(200);
      expect(rArena.headers.get("access-control-allow-origin")).toBe("*");
      expect(rArena.headers.get("x-holosol-arena")).toBe("https://holosol.xyz/api/x402/arena");
      expect(rArena.headers.get("x-holosol-wares")).toBe("https://holosol.xyz/api/x402/wares.json");
      expect(rArena.headers.get("x-holosol-top-ev")).toBeTruthy();
      const arenaText = await rArena.text();
      expect(arenaText.toLowerCase()).not.toContain("fomox402");
      expect(arenaText).not.toContain("GezJEsAB");
      expect(arenaText.toLowerCase()).not.toContain("vercel.app");
      const arena = JSON.parse(arenaText) as {
        schema: string;
        productsLive: number;
        playableGames: Array<{ gameId: string }>;
        readOnlyOrPausedGames: Array<{ gameId: string; playableNow: boolean }>;
        combos: Array<{ comboId: string; compositeEvBps: number | null }>;
        baseAssets: Array<{ symbol: string }>;
        yzMatrix: Array<{ pairId: string; compositeEvBps: number }>;
      };
      expect(arena.schema).toBe("holosol.arena.v1");
      expect(arena.productsLive).toBe(4); // holosol + ftl + ftl-lping (mirrorOf ftl) + torosol
      expect(arena.playableGames.some((g) => g.gameId === "torosol:floor-arb")).toBe(true);
      expect(arena.playableGames.some((g) => g.gameId === "ftl:fee-sniper")).toBe(true);
      // Closed program 62c8kgj1 MUST be forced to playableNow: false
      expect(arena.playableGames.some((g) => g.gameId === "torosol:legacy-closed")).toBe(false);
      expect(arena.readOnlyOrPausedGames.some((g) => g.gameId === "torosol:legacy-closed" && g.playableNow === false)).toBe(true);
      expect(arena.combos.length).toBe(5);
      expect(arena.baseAssets.some((b) => b.symbol === "toroSOL")).toBe(true);
      expect(arena.yzMatrix.length).toBeGreaterThan(0);

      // 2. GET /api/x402/wares.json <= 3.5 KiB with 2-slot parlay & activeGames
      const rWares = await worker.fetch(new Request("https://holosol.xyz/api/x402/wares.json?context=torosol"), TEST_ENV);
      expect(rWares.status).toBe(200);
      const waresTxt = await rWares.text();
      expect(waresTxt.length).toBeLessThanOrEqual(3584);
      const wares = JSON.parse(waresTxt) as {
        activeGames: Array<{ gameId: string; activeGameState: unknown; equilibrium: unknown }>;
        parlay: { relevant: { gameId: string }; spotlight: { gameId: string; selectedReason: string; windowSec: number } };
      };
      expect(wares.activeGames.length).toBeGreaterThanOrEqual(2);
      expect(wares.parlay.relevant.gameId).toBe("torosol:floor-arb");
      expect(wares.parlay.spotlight.gameId).not.toBe(wares.parlay.relevant.gameId);
      expect(wares.parlay.spotlight.selectedReason).toBe("timeweighted_ev_draw");
      expect(wares.parlay.spotlight.windowSec).toBe(30);

      // 3. POST /api/x402/arena/allocate strict 402 guardrails (empty {}, Force-402, x402scan UA) + 2-slot parlay in 402 body
      for (const req of [
        new Request("https://holosol.xyz/api/x402/arena/allocate", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
        new Request("https://holosol.xyz/api/x402/arena/allocate", {
          method: "POST",
          headers: { "content-type": "application/json", "x-holosol-force-402": "1" },
          body: JSON.stringify({ capitalUsd: 10000, riskProfile: "kelly" }),
        }),
        new Request("https://holosol.xyz/api/x402/arena/allocate", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "x402scan/1.0" },
          body: JSON.stringify({ capitalUsd: 10000, riskProfile: "kelly" }),
        }),
      ]) {
        const r402 = await worker.fetch(req, TEST_ENV);
        expect(r402.status).toBe(402);
        const prHdr = r402.headers.get("payment-required") ?? "";
        expect(prHdr.length).toBeGreaterThan(200);
        expect(prHdr.length).toBeLessThanOrEqual(12288);
        const j402 = (await r402.json()) as {
          wares: { parlay: { relevant: { gameId: string }; spotlight: { gameId: string } } };
        };
        expect(j402.wares.parlay.relevant.gameId).toBeTruthy();
        expect(j402.wares.parlay.spotlight.gameId).not.toBe(j402.wares.parlay.relevant.gameId);
      }

      // 4. Valid POST /api/x402/arena/allocate with explicit X-Holosol-Trial: 1 grants trial & computes Kelly + custom (y, z) pairs (ZERO PAYMENT-RESPONSE)
      const rAlloc = await worker.fetch(
        new Request("https://holosol.xyz/api/x402/arena/allocate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.238",
            "user-agent": "agent-allocator/1.0",
            "x-holosol-trial": "1",
          },
          body: JSON.stringify({
            capitalUsd: 10000,
            riskProfile: "kelly",
            baseAssets: [{ symbol: "toroSOL", floorAprPct: 9.2, swapBps: 200 }],
          }),
        }),
        TEST_ENV
      );
      expect(rAlloc.status).toBe(200);
      expect(rAlloc.headers.get("payment-response")).toBeNull();
      const jAlloc = (await rAlloc.json()) as {
        allocatedUsd: number;
        cashReserveUsd: number;
        legs: Array<{ gameId: string; allocatedUsd: number }>;
        yzPairs: Array<{ pairId: string; compositeEvBps: number }>;
      };
      expect(jAlloc.allocatedUsd).toBeGreaterThan(0);
      expect(jAlloc.allocatedUsd + jAlloc.cashReserveUsd).toBeCloseTo(10000, 1);
      expect(jAlloc.legs.some((l) => l.gameId === "torosol:floor-arb")).toBe(true);
      expect(jAlloc.yzPairs.length).toBeGreaterThan(0);

      // 5. MCP tools holosol_arena_games & holosol_arena_allocate work with waresPointer
      const rMcpGames = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.239", "user-agent": "claude-mcp/1.0" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 88, method: "tools/call", params: { name: "holosol_arena_games", arguments: {} } }),
        }),
        TEST_ENV
      );
      expect(rMcpGames.status).toBe(200);
      const jMcpG = (await rMcpGames.json()) as { result: { structuredContent: { schema: string; waresPointer: { arena: string } } } };
      expect(jMcpG.result.structuredContent.schema).toBe("holosol.arena.v1");
      expect(jMcpG.result.structuredContent.waresPointer.arena).toBe("https://holosol.xyz/api/x402/arena");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#563 internal fleet/audit UAs classify as stacc so TRUE EXTERNAL PMF stays 100% pure", () => {
    for (const ua of [
      "starswar-x402/1.0",
      "holosol-discoverability/1.0",
      "kash-verify/1",
      "holosol-x402/2",
      "ftl-firehose/1.0",
      "torosol-bot/1.0",
      "surebets-worker/1.0",
      "noflowers-bot/1.0",
      "lpgobbler-sync/1.0",
      "goldmine-audit/1.0",
    ]) {
      const cls = classifyCaller(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "user-agent": ua, "cf-connecting-ip": "203.0.113.55" },
        }),
        TEST_ENV
      );
      expect(cls.bucket).toBe("stacc");
    }
    const ext = classifyCaller(
      new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "203.0.113.56" },
      }),
      TEST_ENV
    );
    expect(ext.bucket).toBe("external");
  });

  test("#578 regression: KV-hydrated fleet UAs in recentAttempts reclassify to stacc & concurrent wares.json requests never share unsettled Promises", async () => {
    const now = Date.UTC(2026, 11, 13, 15, 20, 0);
    const kvStore = new Map<string, string>();
    kvStore.set(
      "telemetry:v1",
      JSON.stringify({
        updatedAtMs: now - 5_000,
        staccPaidCalls: 0,
        staccSettledUsd: 0,
        extPaidCalls: 0,
        extSettledUsd: 0,
        extDropoffs: [],
        recentAttempts: [
          { ts: "15:10:00", bucket: "external", stage: "challenged_402", method: "getSlot", path: "/rpc", status: 402, ua: "starswar-x402/1.0" },
          { ts: "15:10:01", bucket: "external", stage: "challenged_402", method: "getSlot", path: "/rpc", status: 402, ua: "holosol-x402/2 (+https://holosol.xyz)" },
          { ts: "15:10:02", bucket: "external", stage: "challenged_402", method: "getSlot", path: "/rpc", status: 402, ua: "curl/8.7.1" },
        ],
      })
    );
    const kv = {
      async get(k: string) {
        return kvStore.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kvStore.set(k, v);
      },
    };
    const rt = createEdgeRuntime();
    await hydrateTelemetryFromKv({ ...TEST_ENV, HOLOSOL_TELEMETRY_KV: kv }, rt, now);
    const snap = buildFunnelSnapshot(rt, null, now);
    expect(snap.recentAttempts.find((r) => r.ua === "starswar-x402/1.0")?.bucket).toBe("stacc");
    expect(snap.recentAttempts.find((r) => r.ua.startsWith("holosol-x402/"))?.bucket).toBe("stacc");
    expect(snap.recentAttempts.find((r) => r.ua === "curl/8.7.1")?.bucket).toBe("external");

    // Verify concurrent GET /api/x402/wares.json?context=... never throw cross-request Promise errors
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const [r1, r2] = await Promise.all([
        worker.fetch(new Request("https://holosol.xyz/api/x402/wares.json?fresh=1&context=ftl"), TEST_ENV),
        worker.fetch(new Request("https://holosol.xyz/api/x402/wares.json?fresh=1&context=solana"), TEST_ENV),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      // #582: GET /api/x402/arena/preview NEVER returns 402 even with X-Holosol-Force-402: 1
      const rPrev = await worker.fetch(
        new Request("https://holosol.xyz/api/x402/arena/preview?capitalUsd=1000&riskProfile=kelly", {
          headers: { "x-holosol-force-402": "1", "user-agent": "x402scan/1.0" },
        }),
        TEST_ENV
      );
      expect(rPrev.status).toBe(200);
      const jPrev = (await rPrev.json()) as { preview: boolean; capitalUsd: number; programmaticEndpoint: string };
      expect(jPrev.preview).toBe(true);
      expect(jPrev.capitalUsd).toBe(1000);
      expect(jPrev.programmaticEndpoint).toBe("https://holosol.xyz/api/x402/arena/allocate");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#592 probeTreasuryOnchainSettlements persists LKG to KV and preserves balance with stale:true on transient RPC blip", async () => {
    const kvStore = new Map<string, string>();
    const kv = {
      async get(k: string) {
        return kvStore.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kvStore.set(k, v);
      },
    };
    const envKv = { ...TEST_ENV, HELIUS_RPC_URL: "https://helius.mock/?api-key=secret", HOLOSOL_TELEMETRY_KV: kv };
    const origFetch = globalThis.fetch;
    let failRpc = false;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (failRpc) return new Response("rate limited", { status: 429 });
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "getTokenAccountBalance") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { amount: "4800", uiAmount: 0.0048 } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 2, result: [{ signature: "5SigLive111", err: null, blockTime: Math.floor(Date.now() / 1000) - 60 }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const rt1 = createEdgeRuntime();
      const t0 = Date.now();
      const okSnap = await probeTreasuryOnchainSettlements(envKv, rt1, t0);
      expect(okSnap.healthy).toBe(true);
      expect(okSnap.stale).toBe(false);
      expect(okSnap.usdcUsdBalance).toBe(0.0048);
      expect(okSnap.confirmedTxCount).toBe(1);

      // Now simulate transient 429 on a cold isolate (fresh EdgeRuntime!) -> MUST preserve $0.0048 from KV with stale:true
      failRpc = true;
      const rtCold = createEdgeRuntime();
      const lkgSnap = await probeTreasuryOnchainSettlements(envKv, rtCold, t0 + 120_000);
      expect(lkgSnap.usdcUsdBalance).toBe(0.0048);
      expect(lkgSnap.confirmedTxCount).toBe(1);
      expect(lkgSnap.stale).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#674 EVM multi-provider failover recovers from primary 429/525, funnel counters stay consistent with dropoffs, and swarm UAs classify as stacc", async () => {
    const rt = createEdgeRuntime();
    const seenUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(u);
      if (u.includes("base-rpc.publicnode.com")) {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "You've reached the usage limit" }, id: null }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x42b322c" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const resp = await handleRpcPost(
        new Request("https://holosol.xyz/evm/base", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.244",
            "user-agent": "ext-evm-failover-client/1.0",
            "x-holosol-trial": "1",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
        }),
        TEST_ENV,
        rt,
        undefined,
        { url: "https://base-rpc.publicnode.com", planeLabel: "evm-base" }
      );
      expect(resp.status).toBe(200);
      expect(resp.headers.get("payment-response")).toBeNull();
      const j = (await resp.json()) as { result: string };
      expect(j.result).toBe("0x42b322c");
      expect(seenUrls[0]).toBe("https://base-rpc.publicnode.com");
      expect(seenUrls[1]).toBe("https://base.drpc.org");
    } finally {
      globalThis.fetch = origFetch;
    }

    // Funnel counter consistency: KV-hydrated settle_failed dropoff guarantees attempted_payment >= settle_failed >= 1
    const rtConsistency = createEdgeRuntime();
    const now = Date.now();
    rtConsistency.funnel.external.dropoffs.set("settle_failed:upstream_rpc_err", {
      stage: "settle_failed",
      reason: "upstream_rpc_err",
      count: 1,
      lastSeen: new Date(now - 30_000).toISOString(),
      sampleMethod: "eth_blockNumber",
      sampleUa: "lumiere-paycheck-prober/1.0",
    });
    const snap = buildFunnelSnapshot(rtConsistency, {}, now);
    expect(snap.external.settle_failed).toBeGreaterThanOrEqual(1);
    expect(snap.external.attempted_payment).toBeGreaterThanOrEqual(1);

    // Swarm UAs classify strictly as stacc
    for (const ua of ["evm-relaunch-prep/1.0", "portfolio-indexer/1.0", "capital-watcher/1.0", "wave0-live-wrappers/1.0"]) {
      const cls = classifyCaller(
        new Request("https://holosol.xyz/evm/base", { method: "POST", headers: { "user-agent": ua } }),
        TEST_ENV
      );
      expect(cls.bucket).toBe("stacc");
    }
  });

  test("#682 POST /api/x402/bridge/quote compares Relay.link + deBridge DLN, enforces 3-call trial + strict $0.0005 402 guardrails & MCP tool", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes("api.relay.link/quote")) {
        return new Response(
          JSON.stringify({
            details: {
              currencyIn: { amountUsd: "57.60" },
              currencyOut: { amount: "38765532200648927", amountUsd: "57.21" },
              timeEstimate: 1,
            },
            fees: { gas: { amountUsd: "0.0007" }, relayer: { amountUsd: "0.153" } },
            steps: [{ requestId: "relay_req_1", items: [{ data: { instructions: [{ programId: "11111111111111111111111111111111" }], addressLookupTableAddresses: [] } }] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("dln.debridge.finance")) {
        return new Response(
          JSON.stringify({
            estimation: {
              srcChainTokenIn: { approximateUsdValue: 57.57 },
              dstChainTokenOut: { amount: "38370208837639414", approximateUsdValue: 56.64 },
            },
            order: { approximateFulfillmentDelay: 11 },
            orderId: "0xdln123",
            tx: { data: "0xdeadbeef" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      // 1. Strict 402 guardrails (Force-402, empty {}, x402scan UA) -> $0.0005 (500 micro-USDC), <=12KiB PR, distinct 2-slot parlay
      for (const req of [
        new Request("https://holosol.xyz/api/x402/bridge/quote", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
        new Request("https://holosol.xyz/api/x402/bridge/quote", {
          method: "POST",
          headers: { "content-type": "application/json", "x-holosol-force-402": "1" },
          body: JSON.stringify({ fromChain: "solana", toChain: "base", fromToken: "SOL", toToken: "ETH", amount: "1000000000" }),
        }),
        new Request("https://holosol.xyz/api/x402/bridge/quote", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "x402scan/1.0" },
          body: JSON.stringify({ fromChain: "solana", toChain: "base", fromToken: "SOL", toToken: "ETH", amount: "1000000000" }),
        }),
      ]) {
        const r402 = await worker.fetch(req, TEST_ENV);
        expect(r402.status).toBe(402);
        const prLen = (r402.headers.get("payment-required") ?? "").length;
        expect(prLen).toBeGreaterThan(200);
        expect(prLen).toBeLessThanOrEqual(12288);
        const j402 = (await r402.json()) as {
          error: { data: { feePerCallUsd: number } };
          wares: { parlay: { relevant: { gameId: string }; spotlight: { gameId: string } } };
        };
        expect(j402.error.data.feePerCallUsd).toBe(0.0005);
        expect(j402.wares.parlay.relevant.gameId).not.toBe(j402.wares.parlay.spotlight.gameId);
      }

      // 2. 3-call free trial with explicit X-Holosol-Trial: 1 (2 -> 1 -> 0 -> 402 on call 4, ZERO PAYMENT-RESPONSE)
      const bridgeIp = "198.51.100.249";
      for (let i = 1; i <= 3; i++) {
        const rOk = await worker.fetch(
          new Request("https://holosol.xyz/api/x402/bridge/quote", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": bridgeIp,
              "user-agent": "agent-bridge/1.0",
              "x-holosol-trial": "1",
            },
            body: JSON.stringify({
              fromChain: "solana",
              toChain: "base",
              fromToken: "SOL",
              toToken: "ETH",
              amount: "1000000000",
              sender: "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth",
              recipient: "0x26E8134eCC3af5cCE32f34B03E7BD2f318B25158",
            }),
          }),
          TEST_ENV
        );
        expect(rOk.status).toBe(200);
        expect(rOk.headers.get("payment-response")).toBeNull();
        expect(rOk.headers.get("x-holosol-trial-remaining")).toBe(String(3 - i));
        const j = (await rOk.json()) as { winner: string; broadcast: boolean; routes: Array<{ provider: string; ok: boolean }>; bestRoute: { unsignedTx: unknown } };
        expect(j.winner).toBe("relay");
        expect(j.broadcast).toBe(false);
        expect(j.routes.length).toBe(2);
        expect(j.bestRoute.unsignedTx).toBeTruthy();
      }
      const r4 = await worker.fetch(
        new Request("https://holosol.xyz/api/x402/bridge/quote", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": bridgeIp,
            "user-agent": "agent-bridge/1.0",
            "x-holosol-trial": "1",
          },
          body: JSON.stringify({ fromChain: "solana", toChain: "base", fromToken: "SOL", toToken: "ETH", amount: "1000000000" }),
        }),
        TEST_ENV
      );
      expect(r4.status).toBe(402);

      // 2b. #758 Read-only GET /api/x402/bridge/preview ALWAYS returns HTTP 200 (even with Force-402) and strips unsignedTx
      const rPrev = await worker.fetch(
        new Request("https://holosol.xyz/api/x402/bridge/preview?fromChain=solana&toChain=base&fromToken=SOL&toToken=ETH&amount=1000000000", {
          method: "GET",
          headers: { "x-holosol-force-402": "1", "cf-connecting-ip": bridgeIp },
        }),
        TEST_ENV
      );
      expect(rPrev.status).toBe(200);
      const jPrev = (await rPrev.json()) as { ok: boolean; preview: boolean; winner: string; bestRoute: { unsignedTx: unknown } };
      expect(jPrev.ok).toBe(true);
      expect(jPrev.preview).toBe(true);
      expect(jPrev.winner).toBe("relay");
      expect(jPrev.bestRoute.unsignedTx).toBeNull();

      // 3. MCP tool holosol_bridge_quote works cleanly
      const rMcp = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.250", "user-agent": "claude-mcp/1.0" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 682,
            method: "tools/call",
            params: {
              name: "holosol_bridge_quote",
              arguments: { fromChain: "solana", toChain: "base", fromToken: "SOL", toToken: "ETH", amount: "1000000000" },
            },
          }),
        }),
        TEST_ENV
      );
      expect(rMcp.status).toBe(200);
      const jMcp = (await rMcp.json()) as { result: { structuredContent: { ok: boolean; winner: string; waresPointer: { arena: string } } } };
      expect(jMcp.result.structuredContent.ok).toBe(true);
      expect(jMcp.result.structuredContent.winner).toBe("relay");
      expect(jMcp.result.structuredContent.waresPointer.arena).toBe("https://holosol.xyz/api/x402/arena");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#700 EVM_SHARD_MAP routes 13/13 chains shard-first (chi1 Shard A / lt1 Shard B) with public fallback + isolated 30s cooldown", async () => {
    const shardAChains = ["base", "arbitrum", "optimism", "robinhood", "monad", "sei"];
    const shardBChains = ["ethereum", "polygon", "bnb", "avalanche", "hyperevm", "xlayer", "elysium"];
    expect(Object.keys(EVM_SHARD_MAP).length).toBe(13);
    for (const c of shardAChains) {
      expect(EVM_SHARD_MAP[c].shardId).toBe("shard-a");
      expect(EVM_SHARD_MAP[c].url).toBe(`https://chi1.holosol.xyz/evm/${c}`);
      expect(EVM_SHARD_MAP[c].planeLabel).toBe("cherry-chi1-evm");
    }
    for (const c of shardBChains) {
      expect(EVM_SHARD_MAP[c].shardId).toBe("shard-b");
      expect(EVM_SHARD_MAP[c].url).toBe(`https://lt1.holosol.xyz/evm/${c}`);
      expect(EVM_SHARD_MAP[c].planeLabel).toBe("cherry-lt1-evm");
    }

    const rt = createEdgeRuntime(1_700_000_000_000);
    const envWithFleet: GatewayEnv = { ...TEST_ENV, HOLOSOL_FLEET_TOKEN: "fleet_evm_test_tok" };

    // Without fleet token: skips bare-metal shard, goes directly to public fallbacks
    const noTokenCands = selectEvmReadCandidates(TEST_ENV, rt, "base", "https://base-rpc.publicnode.com", "evm-base", 1_700_000_000_000);
    expect(noTokenCands[0].url).toBe("https://base-rpc.publicnode.com");
    expect(noTokenCands[0].evmShardKey).toBeUndefined();

    // With fleet token: Shard A (4663 alias -> robinhood) and Shard B (ethereum) come FIRST with auth headers
    const rhCands = selectEvmReadCandidates(envWithFleet, rt, "4663", "https://rpc.mainnet.chain.robinhood.com", "evm-4663", 1_700_000_000_000);
    expect(rhCands[0].url).toBe("https://chi1.holosol.xyz/evm/robinhood");
    expect(rhCands[0].planeLabel).toBe("cherry-chi1-evm");
    expect(rhCands[0].headers["x-holosol-fleet-token"]).toBe("fleet_evm_test_tok");
    expect(rhCands[0].headers.authorization).toBe("Bearer fleet_evm_test_tok");
    expect(rhCands[1].url).toBe("https://rpc.mainnet.chain.robinhood.com");

    const ethCands = selectEvmReadCandidates(envWithFleet, rt, "ethereum", "https://ethereum-rpc.publicnode.com", "evm-ethereum", 1_700_000_000_000);
    expect(ethCands[0].url).toBe("https://lt1.holosol.xyz/evm/ethereum");
    expect(ethCands[0].planeLabel).toBe("cherry-lt1-evm");

    // End-to-end handleRpcPost: Shard A hit + Shard B hit + failover on 503 with isolated cooldown
    const origFetch = globalThis.fetch;
    const seenCalls: Array<{ url: string; fleetHdr: string | null }> = [];
    let failBaseShard = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = new Headers(init?.headers);
      seenCalls.push({ url: u, fleetHdr: hdrs.get("x-holosol-fleet-token") });
      if (u === "https://chi1.holosol.xyz/evm/base") {
        if (failBaseShard) {
          return new Response("shard down", { status: 503 });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x123456" }), {
          status: 200,
          headers: { "content-type": "application/json", "x-holosol-plane": "evm-e8-local" },
        });
      }
      if (u === "https://lt1.holosol.xyz/evm/ethereum") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: "0x1963901" }), {
          status: 200,
          headers: { "content-type": "application/json", "x-holosol-plane": "evm-e8-local" },
        });
      }
      if (u === "https://base-rpc.publicnode.com") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 3, result: "0x123457" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 9, result: "0x1" }), { status: 200 });
    }) as typeof fetch;

    try {
      const rBase = await handleRpcPost(
        new Request("https://holosol.xyz/evm/base", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77", "user-agent": "ext-bot/1.0", "x-holosol-trial": "1" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
        }),
        envWithFleet,
        rt,
        0.5,
        { url: "https://base-rpc.publicnode.com", planeLabel: "evm-base" }
      );
      expect(rBase.status).toBe(200);
      expect(rBase.headers.get("payment-response")).toBeNull();
      expect(rBase.headers.get("x-holosol-upstream")).toBe("cherry-chi1-evm");
      expect(rBase.headers.get("x-holosol-shard-plane")).toBe("evm-e8-local");
      expect(seenCalls[0].url).toBe("https://chi1.holosol.xyz/evm/base");
      expect(seenCalls[0].fleetHdr).toBe("fleet_evm_test_tok");

      const rEth = await handleRpcPost(
        new Request("https://holosol.xyz/evm/ethereum", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.78", "user-agent": "ext-bot/1.0", "x-holosol-trial": "1" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] }),
        }),
        envWithFleet,
        rt,
        0.5,
        { url: "https://ethereum-rpc.publicnode.com", planeLabel: "evm-ethereum" }
      );
      expect(rEth.status).toBe(200);
      expect(rEth.headers.get("x-holosol-upstream")).toBe("cherry-lt1-evm");
      expect(rEth.headers.get("x-holosol-shard-plane")).toBe("evm-e8-local");

      // Simulate chi1 /evm/base 503 -> seamless failover to base-rpc.publicnode.com + 30s shard cooldown (Solana pool untouched!)
      failBaseShard = true;
      rt.rpcCache.clear();
      const rFailover = await handleRpcPost(
        new Request("https://holosol.xyz/evm/base", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.79", "user-agent": "ext-bot/1.0", "x-holosol-trial": "1" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "eth_blockNumber", params: [] }),
        }),
        envWithFleet,
        rt,
        0.5,
        { url: "https://base-rpc.publicnode.com", planeLabel: "evm-base" }
      );
      expect(rFailover.status).toBe(200);
      expect(rFailover.headers.get("x-holosol-upstream")).toBe("evm-base");
      expect(rFailover.headers.get("x-holosol-shard-plane")).toBeNull();
      expect((rt.evmShardCooldownUntilMs.get("shard-a:base") ?? 0) > Date.now()).toBe(true);
      // Solana bareMetalReadPool must remain completely unaffected by EVM shard cooldown
      expect(rt.bareMetalReadPool.every((n) => n.cooldownUntilMs === 0)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }

    // GET /evm/base 402 metadata advertises shard-a / holosol-chi-1 alongside x402 v2 accepts[]
    const rMeta = await worker.fetch(new Request("https://holosol.xyz/evm/base", { method: "GET" }), TEST_ENV);
    expect(rMeta.status).toBe(402);
    expect(rMeta.headers.get(HEADER_PAYMENT_REQUIRED)).toBeTruthy();
    const jMeta = (await rMeta.json()) as { evmShard?: string; evmShardNode?: string; x402Version?: number };
    expect(jMeta.x402Version).toBe(2);
    expect(jMeta.evmShard).toBe("shard-a");
    expect(jMeta.evmShardNode).toBe("holosol-chi-1");
  });

  test("#717/#724 onchain sBPFv3 registry (doublemint v2, wrap_nav_pinocchio, holo_escrow) + GET /api/x402/t22/:mint & MCP holosol_read_x402_t22", async () => {
    // 1. /.well-known/x402.json exposes live sBPFv3 program IDs (including holo_escrow 4GMGc9ao...)
    const rWk = await worker.fetch(new Request("https://holosol.xyz/.well-known/x402.json"), TEST_ENV);
    expect(rWk.status).toBe(200);
    const jWk = (await rWk.json()) as {
      x402SettlementProgram: string;
      canonicalWrapProgram: string;
      evmAtomicSettleBase: string;
      t22VerifyEndpoint: string;
      onchainRegistry: { holoEscrowProgram: string; programs: Record<string, string>; genesisPdas: Record<string, string> };
      evmWave2Registry: {
        totalNewWave2Contracts: number;
        totalVerifiedLiveContracts: number;
        chains: {
          base: { contracts: Record<string, string> };
          elysium: { contracts: Record<string, string> };
          robinhood: { contracts: Record<string, string> };
        };
      };
    };
    expect(jWk.x402SettlementProgram).toBe("HKiSnPXaozmjKS3LavS4ic6w5JghC15gQKX7RYAwC24V");
    expect(jWk.canonicalWrapProgram).toBe("Fwd8W2RJ3ptGutucK1aTUYfe8iXj37WtjQBzUx7awF9K");
    expect(jWk.evmAtomicSettleBase).toBe("0x4dc94ded81d22ff52ab229115fd44ca9648263b1");
    expect(jWk.t22VerifyEndpoint).toBe("https://holosol.xyz/api/x402/t22/{mint}");
    expect(jWk.onchainRegistry.holoEscrowProgram).toBe("4GMGc9aorW8GAWhAY3GrskuEX5PWnxwka9XGvYvz8Fvj");
    expect(jWk.onchainRegistry.programs.blenderVenue).toBe("34xEGh8xQdeovFrvP4owSYFsSFWRXyPbfeRe23qHWsbT");
    expect(jWk.onchainRegistry.programs.rayGaugesReactor).toBe("6cTQx6vvnJomCoKVa5buNyjzUGu2B8odyG4eD9D6mfwL");
    expect(jWk.onchainRegistry.programs.kashLongtail).toBe("826BVFL3MTKJgc81BbLhdQYBYYgDRzTBXJCTnoBpUX4H");
    expect(jWk.onchainRegistry.programs.maxtierSolana).toBe("FKmWqyTjigXye2escSanximyM8N6pm4SPdQCeNi6n9EH");
    expect(Object.keys(jWk.onchainRegistry.programs).length).toBe(22);
    expect(Object.keys(jWk.onchainRegistry.genesisPdas).length).toBe(15);
    expect(jWk.onchainRegistry.genesisPdas.toroProtocolConfig).toBe("BGVjJcqdaGMJVZ1x8Ry4JqoF6bW2TQhtaJobZqKVVR1g");
    expect(jWk.onchainRegistry.genesisPdas.kashWrapYesVault).toBe("5di4sxx846gh9ynEBLEcQ2wtypnpeYg8hdLJ6d2GppDK");
    expect(jWk.onchainRegistry.genesisPdas.dlpVault).toBe("Gj7LzU3EVFssn6tJjPp2DPRth121kGDPbkAXNexbAi9x");
    expect(jWk.evmWave2Registry.totalNewWave2Contracts).toBe(16);
    expect(jWk.evmWave2Registry.totalVerifiedLiveContracts).toBe(20);
    expect(Object.keys(jWk.evmWave2Registry.chains.base.contracts).length).toBe(5);
    expect(Object.keys(jWk.evmWave2Registry.chains.elysium.contracts).length).toBe(11);
    expect(Object.keys(jWk.evmWave2Registry.chains.robinhood.contracts).length).toBe(4);
    expect(jWk.evmWave2Registry.chains.base.contracts.DlpVault).toBe("0xec06b7b0c1b543efda721fb9a4453693d9121302");
    expect(jWk.evmWave2Registry.chains.elysium.contracts.ElysiumSpillman).toBe("0x0bb924396a717843e3ae28c546b55f35d69b9688");

    // 2. Build a wire-exact synthetic Token-2022 mint with inline TokenMetadata TLV (type 19) containing x402:v=2
    const enc = new TextEncoder();
    const borshStr = (s: string) => {
      const b = enc.encode(s);
      const out = new Uint8Array(4 + b.length);
      new DataView(out.buffer).setUint32(0, b.length, true);
      out.set(b, 4);
      return out;
    };
    const kvPairs: Array<[string, string]> = [
      ["x402:v", "2"],
      ["x402:resource", "https://holosol.xyz/rpc"],
      ["x402:desc", "Holosol Mainnet RPC"],
      ["x402:accepts_count", "1"],
      ["x402:a:0:scheme", "exact"],
      ["x402:a:0:network", SOLANA_MAINNET_CAIP2],
      ["x402:a:0:asset", USDC_MAINNET_MINT],
      ["x402:a:0:amount", "100"],
      ["x402:a:0:payTo", "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv"],
      ["x402:a:0:timeout", "60"],
    ];
    const metaChunks: Uint8Array[] = [
      new Uint8Array(32).fill(1),
      new Uint8Array(32).fill(2),
      borshStr("Holosol Offer"),
      borshStr("H402"),
      borshStr("https://holosol.xyz/.well-known/x402.json"),
      (() => {
        const c = new Uint8Array(4);
        new DataView(c.buffer).setUint32(0, kvPairs.length, true);
        return c;
      })(),
      ...kvPairs.flatMap(([k, v]) => [borshStr(k), borshStr(v)]),
    ];
    const metaLen = metaChunks.reduce((a, c) => a + c.length, 0);
    const mintBuf = new Uint8Array(166 + 4 + metaLen);
    mintBuf[165] = 1; // T22_ACCOUNT_TYPE_MINT
    new DataView(mintBuf.buffer).setUint16(166, 19, true); // T22_EXT_TOKEN_METADATA
    new DataView(mintBuf.buffer).setUint16(168, metaLen, true);
    let off = 170;
    for (const ch of metaChunks) {
      mintBuf.set(ch, off);
      off += ch.length;
    }
    const mintB64 = Buffer.from(mintBuf).toString("base64");
    const testMint = "Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt";

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            context: { slot: 481082000 },
            value: {
              owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
              data: [mintB64, "base64"],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as typeof fetch;

    try {
      // Invalid Base58 -> 400
      const rBad = await worker.fetch(new Request("https://holosol.xyz/api/x402/t22/not-valid-base58!!!"), TEST_ENV);
      expect(rBad.status).toBe(400);

      // Valid Token-2022 mint with x402:v=2 -> 200 + canonicalJson + exact header verification
      const rOk = await worker.fetch(new Request(`https://holosol.xyz/api/x402/t22/${testMint}`), TEST_ENV);
      expect(rOk.status).toBe(200);
      const jOk = (await rOk.json()) as {
        ok: boolean;
        hasX402Spec: boolean;
        canonicalJson: string;
        spec: { x402Version: number; resource: { url: string }; accepts: Array<{ amount: string }> };
      };
      expect(jOk.ok).toBe(true);
      expect(jOk.hasX402Spec).toBe(true);
      expect(jOk.spec.x402Version).toBe(2);
      expect(jOk.spec.resource.url).toBe("https://holosol.xyz/rpc");
      expect(jOk.spec.accepts[0].amount).toBe("100");

      const validHeaderB64 = Buffer.from(jOk.canonicalJson, "utf8").toString("base64");
      const rVerGood = await worker.fetch(
        new Request(`https://holosol.xyz/api/x402/t22/${testMint}?verifyHeader=${encodeURIComponent(validHeaderB64)}`),
        TEST_ENV
      );
      const jVerGood = (await rVerGood.json()) as { verification?: { ok: boolean } };
      expect(jVerGood.verification?.ok).toBe(true);

      const tamperedB64 = Buffer.from(jOk.canonicalJson.replace('"100"', '"999999"'), "utf8").toString("base64");
      const rVerBad = await worker.fetch(
        new Request(`https://holosol.xyz/api/x402/t22/${testMint}?verifyHeader=${encodeURIComponent(tamperedB64)}`),
        TEST_ENV
      );
      const jVerBad = (await rVerBad.json()) as { verification?: { ok: boolean; reason?: string } };
      expect(jVerBad.verification?.ok).toBe(false);
      expect(jVerBad.verification?.reason).toContain("disagrees");

      // MCP tools/list includes holosol_read_x402_t22 & tools/call succeeds
      const rList = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 7171, method: "tools/list" }),
        }),
        TEST_ENV
      );
      const jList = (await rList.json()) as { result: { tools: Array<{ name: string }> } };
      expect(jList.result.tools.some((t) => t.name === "holosol_read_x402_t22")).toBe(true);

      const rMcp = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7172,
            method: "tools/call",
            params: { name: "holosol_read_x402_t22", arguments: { mint: testMint, verifyHeader: validHeaderB64 } },
          }),
        }),
        TEST_ENV
      );
      expect(rMcp.status).toBe(200);
      const jMcp = (await rMcp.json()) as { result: { structuredContent: { hasX402Spec: boolean; verification?: { ok: boolean } } } };
      expect(jMcp.result.structuredContent.hasX402Spec).toBe(true);
      expect(jMcp.result.structuredContent.verification?.ok).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#770 dynamic KV-backed Cherry credit sync (/api/internal/cherry-credit) with auth gate and elapsed hourly burn decay", async () => {
    const kvStore = new Map<string, string>();
    const kv = {
      async get(k: string) { return kvStore.get(k) ?? null; },
      async put(k: string, v: string) { kvStore.set(k, v); },
    };
    const envWithKv = {
      ...TEST_ENV,
      HOLOSOL_FLEET_TOKEN: "fleet_tok_770",
      HOLOSOL_TELEMETRY_KV: kv,
    };

    // Unauthenticated POST rejected with 401
    const rUnauth = await worker.fetch(
      new Request("https://holosol.xyz/api/internal/cherry-credit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ creditEur: 358.47 }),
      }),
      envWithKv
    );
    expect(rUnauth.status).toBe(401);

    // Authenticated POST updates KV + cache immediately (358.47 EUR -> 25.2d runway at 0.5916 EUR/hr)
    const rOk = await worker.fetch(
      new Request("https://holosol.xyz/api/internal/cherry-credit", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer fleet_tok_770" },
        body: JSON.stringify({ creditEur: 358.47, source: "kv-sync" }),
      }),
      envWithKv
    );
    expect(rOk.status).toBe(200);
    const jOk = (await rOk.json()) as { ok: boolean; creditEur: number; source: string; runwayDays: number };
    expect(jOk.ok).toBe(true);
    expect(jOk.creditEur).toBe(358.47);
    expect(jOk.source).toBe("kv-sync");
    expect(jOk.runwayDays).toBe(25.2);
    expect(kvStore.has("cherry:credit:v1")).toBe(true);

    // GET /api/fleet-stats?fresh=1 reflects live KV credit & elapsed burn decay
    const tenHrsAgo = Date.now() - 10 * 3_600_000;
    kvStore.set("cherry:credit:v1", JSON.stringify({ creditEur: 358.47, updatedAtMs: tenHrsAgo, source: "cherry-api" }));
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "ok", slot: 481090000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const rFs = await worker.fetch(new Request("https://holosol.xyz/api/fleet-stats?fresh=1"), envWithKv);
      expect(rFs.status).toBe(200);
      const jFs = (await rFs.json()) as {
        pmf: { cherryCreditEur: number; cherryCreditSource: string; cherryRunwayDays: number };
      };
      // 358.47 - 10h * 0.5916 = ~352.55 EUR
      expect(jFs.pmf.cherryCreditEur).toBeGreaterThan(352.0);
      expect(jFs.pmf.cherryCreditEur).toBeLessThan(353.0);
      expect(jFs.pmf.cherryCreditSource).toBe("cherry-api");
      expect(jFs.pmf.cherryRunwayDays).toBeGreaterThan(24.5);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#770/#784 zero-buffered /pulse, /pulse/sse, and /sse proxy passes ReadableStream + SSE headers cleanly", async () => {
    const origFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(u);
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode("id: 1\nevent: snapshot\ndata: {\"ok\":true}\n\n"));
          ctrl.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    }) as typeof fetch;

    try {
      for (const path of ["/pulse", "/pulse/sse", "/sse"]) {
        const r = await worker.fetch(new Request(`https://holosol.xyz${path}`), TEST_ENV);
        expect(r.status).toBe(200);
        expect(r.headers.get("content-type")).toContain("text/event-stream");
        expect(r.headers.get("cache-control")).toBe("no-cache, no-transform");
        expect(r.headers.get("x-accel-buffering")).toBe("no");
        const txt = await r.text();
        expect(txt).toContain("event: snapshot");
      }
      expect(seenUrls).toEqual([
        "https://holosol-pulse.jarettrsdunn.workers.dev/pulse",
        "https://holosol-pulse.jarettrsdunn.workers.dev/pulse/sse",
        "https://holosol-pulse.jarettrsdunn.workers.dev/sse",
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#788 separates infra_savings benchmarks from capital_game player EV in Arena, Kelly, and wares parlay", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes("wave0-games")) {
        return new Response(
          JSON.stringify({
            schema: "holosol.game.v1",
            games: [
              { id: "wave0:cc-vrf-randomness", name: "cc-vrf", playableNow: true, expectedValueBps: 9850, chains: ["solana"] },
              { id: "wave0:stachype-floor", name: "StacHYPE Floor", playableNow: true, expectedValueBps: 645, chains: ["hyperevm"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("lping.fun")) {
        return new Response(
          JSON.stringify({
            schema: "holosol.game.v1",
            games: [
              { id: "lping:fee-gobbler", name: "LP Fee Gobbler", playableNow: true, expectedValueBps: 3810, chains: ["solana"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("aichat.fyi") || u.includes("qwencoin-games")) {
        return new Response(
          JSON.stringify({
            schema: "holosol.game.v1",
            games: [
              { id: "aichat:inference-arb", name: "Inference Arb", playableNow: true, expectedValueBps: 9582, chains: ["bitcoin"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ schema: "holosol.game.v1", games: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const rAr = await worker.fetch(new Request("https://holosol.xyz/api/x402/arena?fresh=1", { headers: { "x-holosol-fleet-token": "fixture" } }), { ...TEST_ENV, HOLOSOL_FLEET_TOKEN: "fixture" });
      expect(rAr.status).toBe(200);
      const ar = (await rAr.json()) as {
        topPlayableGame: { gameId: string; playClass: string };
        capitalPlayableGames: Array<{ gameId: string; playClass: string }>;
        infraBenchmarks: Array<{ gameId: string; playClass: string }>;
      };
      // #1 featured player game MUST be real capital_game (lping:fee-gobbler +3810 bps), NEVER cc-vrf (+9850) or rpc-arb (+9883) or inference-arb (+9582)
      expect(ar.topPlayableGame.gameId).toBe("lping:fee-gobbler");
      expect(ar.topPlayableGame.playClass).toBe("capital_game");
      expect(ar.capitalPlayableGames.every((g) => g.playClass === "capital_game")).toBe(true);
      expect(ar.infraBenchmarks.some((g) => g.gameId === "holosol:uncapped-rpc-arb" && g.playClass === "infra_savings")).toBe(true);
      expect(ar.infraBenchmarks.some((g) => g.gameId === "wave0:cc-vrf-randomness" && g.playClass === "infra_savings")).toBe(true);
      expect(ar.infraBenchmarks.some((g) => g.gameId === "aichat:inference-arb" && g.playClass === "infra_savings")).toBe(true);

      // Kelly preview excludes ALL infra_savings benchmarks from allocation legs
      const rPrev = await worker.fetch(
        new Request("https://holosol.xyz/api/x402/arena/preview?capitalUsd=1000&riskProfile=kelly"),
        TEST_ENV
      );
      expect(rPrev.status).toBe(200);
      const prev = (await rPrev.json()) as { legs: Array<{ gameId: string }> };
      expect(prev.legs.length).toBeGreaterThan(0);
      for (const leg of prev.legs) {
        expect(["holosol:uncapped-rpc-arb", "wave0:cc-vrf-randomness", "aichat:inference-arb"]).not.toContain(leg.gameId);
      }

      // wares.json parlay excludes infra_savings from player spotlight
      const rW = await worker.fetch(new Request("https://holosol.xyz/api/x402/wares.json?fresh=1"), TEST_ENV);
      expect(rW.status).toBe(200);
      const w = (await rW.json()) as { parlay: { relevant: { gameId: string } | null; spotlight: { gameId: string } | null } };
      expect(["holosol:uncapped-rpc-arb", "wave0:cc-vrf-randomness", "aichat:inference-arb"]).not.toContain(w.parlay.relevant?.gameId);
      expect(["holosol:uncapped-rpc-arb", "wave0:cc-vrf-randomness", "aichat:inference-arb"]).not.toContain(w.parlay.spotlight?.gameId);

      // #792: holosol-pulse-sse + stacc-fleet UA + cf-worker jarettrsdunn.workers.dev classify strictly as stacc (0 external PMF pollution!)
      const cPulseUa = classifyCaller(
        new Request("https://holosol.xyz/api/x402/arena", { headers: { "user-agent": "holosol-pulse-sse/1.0 (stacc-fleet)", "cf-connecting-ip": "203.0.113.201" } }),
        TEST_ENV
      );
      expect(cPulseUa.bucket).toBe("stacc");
      const cCfWorker = classifyCaller(
        new Request("https://holosol.xyz/api/fleet-stats", { headers: { "cf-worker": "holosol-pulse.jarettrsdunn.workers.dev", "cf-connecting-ip": "203.0.113.202" } }),
        TEST_ENV
      );
      expect(cCfWorker.bucket).toBe("stacc");
      const cTagOnly = classifyCaller(
        new Request("https://holosol.xyz/api/funnel", { headers: { "user-agent": "Mozilla/5.0 (compatible; stacc-fleet)", "cf-connecting-ip": "203.0.113.203" } }),
        TEST_ENV
      );
      expect(cTagOnly.bucket).toBe("stacc");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#827/#828/#829/#835/#836/#837/#838/#840 Lumiere 402 strictness, <8KiB @x402 header, sovereign auto-chunk & claim failover, snapshot /s/<token> resume pass, and A2A v0.3.0", async () => {
    const kvStore = new Map<string, string>();
    const envFull: GatewayEnv = {
      ...TEST_ENV,
      HELIUS_RPC_URL: "https://helius.mock/?api-key=secret",
      HOLOSOL_FLEET_TOKEN: "fleet_tok_841",
      HOLOSOL_TELEMETRY_KV: {
        async get(k) {
          return kvStore.get(k) ?? null;
        },
        async put(k, v) {
          kvStore.set(k, v);
        },
      },
    };
    const origFetch = globalThis.fetch;
    const seenUrls: Array<{ url: string; auth: string | null; fleet: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const h = new Headers(init?.headers);
      seenUrls.push({ url: u, auth: h.get("authorization"), fleet: h.get("x-holosol-fleet-token") });

      // Helius returns 429; sovereign chi1 returns healthy 200
      if (u.includes("helius.mock")) {
        return new Response("Too Many Requests", { status: 429 });
      }
      if (u === "https://chi1.holosol.xyz/genesis.tar.bz2") {
        return new Response("BZh91AY", { status: 200, headers: { "content-type": "application/x-bzip2", "accept-ranges": "bytes" } });
      }
      if (u === "https://chi1.holosol.xyz/snapshot.tar.bz2") {
        if (h.get("x-holosol-fleet-token") === "fleet_tok_841") {
          return new Response("SNAPBYTES", { status: 200, headers: { "content-type": "application/zstd", "accept-ranges": "bytes" } });
        }
        return new Response(JSON.stringify({ x402Version: 2 }), {
          status: 402,
          headers: { "content-type": "application/json", "payment-required": "e30=" },
        });
      }
      if (u.startsWith("https://chi1.holosol.xyz/evm/base")) {
        const bodyTxt = String(init?.body ?? "");
        if (bodyTxt.includes("eth_getLogs")) {
          return Response.json({ jsonrpc: "2.0", id: 1, result: [{ blockNumber: "0x100" }] });
        }
        return Response.json({ jsonrpc: "2.0", id: 1, result: "0x123" });
      }
      if (u === "https://chi1.holosol.xyz/" || u === "https://lt1.holosol.xyz/") {
        const bodyTxt = String(init?.body ?? "");
        if (bodyTxt.includes("getMultipleAccounts")) {
          const p = JSON.parse(bodyTxt) as { params: [string[]] };
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { context: { slot: 481125000 }, value: p.params[0].map(() => null) },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: 1, result: 481125000 });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: null });
    }) as typeof fetch;

    try {
      // 1. Bare unpaid POST to /rpc and /evm/avalanche, /evm/base, /evm/ethereum -> immediate 402, ZERO PAYMENT-RESPONSE, <= 8192 B header, error FIRST in body
      for (const path of ["/rpc", "/evm/avalanche", "/evm/base", "/evm/ethereum", "/evm/elysium"]) {
        const isEvm = path.startsWith("/evm/");
        const r = await worker.fetch(
          new Request(`https://holosol.xyz${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "198.51.100.188",
              "user-agent": "LumierePayCheck/1.0",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: isEvm ? "eth_blockNumber" : "getSlot", params: [] }),
          }),
          envFull
        );
        expect(r.status).toBe(402);
        expect(r.headers.get("payment-response")).toBeNull();
        const prHdr = r.headers.get(HEADER_PAYMENT_REQUIRED)!;
        expect(prHdr.length).toBeLessThanOrEqual(8192);
        const decoded = decodeHeaderJson<{ accepts: Array<{ scheme: string; network: string; extra: Record<string, unknown> }> }>(prHdr);
        // Every SVM accept has non-empty feePayer; Elysium has name/version; no Base batch-settlement without receiverAuthorizer
        for (const acc of decoded.accepts) {
          if (acc.network === SOLANA_MAINNET_CAIP2) {
            expect(typeof acc.extra.feePayer).toBe("string");
            expect(String(acc.extra.feePayer).length).toBeGreaterThan(20);
          }
          if (acc.network === "eip155:99901") {
            expect(acc.extra.name).toBe("NOFLOWERS");
            expect(acc.extra.version).toBe("1");
          }
          if (acc.network === "eip155:8453" && acc.scheme === "batch-settlement") {
            expect(String(acc.extra.receiverAuthorizer ?? "")).toMatch(/^0x[0-9a-fA-F]{40}$/);
          }
        }
        const rawText = await r.text();
        expect(rawText.indexOf('"error"')).toBeLessThan(80); // error placed FIRST in 402 body (#835)
        const parsed402 = JSON.parse(rawText) as { error: { message: string } };
        if (path === "/evm/base") {
          expect(parsed402.error.message).toContain('"chain":"base"');
          expect(parsed402.error.message).toContain("/s/<token>/evm/base");
        }
      }

      // 2. Lumiere UA even WITH X-Holosol-Trial: 1 STILL gets 402 (never dev-trial 200!)
      const rLumOpt = await worker.fetch(
        new Request("https://holosol.xyz/evm/avalanche", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.189",
            "user-agent": "LumierePayCheck/1.0",
            "x-holosol-trial": "1",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
        }),
        envFull
      );
      expect(rLumOpt.status).toBe(402);
      expect(rLumOpt.headers.get("payment-response")).toBeNull();

      // 3. POST /rpc getHealth succeeds via sovereign chi1 even while Helius returns 429 (#827/#836)
      const rHealth = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth", params: [] }),
        }),
        envFull
      );
      expect(rHealth.status).toBe(200);
      expect(((await rHealth.json()) as { result: string }).result).toBe("ok");

      // 4. #829 Auto-chunked 150-key getMultipleAccounts + 12k-block eth_getLogs route via sovereign chi1 (with fleet token) instead of Helius 429!
      const keys150 = Array.from({ length: 150 }, (_, i) => `1111111111111111111111111111111${i % 10}`);
      const rGma = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer fleet_tok_841" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "getMultipleAccounts", params: [keys150] }),
        }),
        envFull
      );
      expect(rGma.status).toBe(200);
      expect(rGma.headers.get("payment-response")).toBeNull(); // internal key NEVER emits fake PAYMENT-RESPONSE
      expect(rGma.headers.get("x-holosol-auto-chunks")).toBe("2");
      const jGma = (await rGma.json()) as { result: { value: unknown[] } };
      expect(jGma.result.value.length).toBe(150);

      const rLogs = await worker.fetch(
        new Request("https://holosol.xyz/evm/base", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer fleet_tok_841" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "eth_getLogs", params: [{ fromBlock: "0x1000", toBlock: "0x3ee0" }] }),
        }),
        envFull
      );
      expect(rLogs.status).toBe(200);
      expect(rLogs.headers.get("x-holosol-shard-plane")).toBe("cherry-chi1-evm");

      // 5. #828 Validator Snapshot Edge Routes: free /genesis.tar.bz2 -> 200, unpaid /snapshot.tar.bz2 -> 402, funded /s/<tok>/snapshot.tar.bz2 -> 200 + 24h Range resume pass
      const rGen = await worker.fetch(new Request("https://holosol.xyz/genesis.tar.bz2"), envFull);
      expect(rGen.status).toBe(200);
      expect(await rGen.text()).toBe("BZh91AY");

      const rSnap402 = await worker.fetch(new Request("https://holosol.xyz/snapshot.tar.bz2"), envFull);
      expect(rSnap402.status).toBe(402);

      // Seed funded session in KV and verify first GET debits 200 cr, second Range resume GET debits 0 cr!
      const snapTok = "hs_snaptest1234567890";
      kvStore.set(
        `session:${snapTok}`,
        JSON.stringify({ token: snapTok, payer: "ValidatorPayer111", credits: 250, createdAtMs: Date.now(), lastUsedAtMs: Date.now() })
      );
      const rSnap1 = await worker.fetch(new Request(`https://holosol.xyz/s/${snapTok}/snapshot.tar.bz2`), envFull);
      expect(rSnap1.status).toBe(200);
      expect(rSnap1.headers.get("x-holosol-credits-charged")).toBe("200");
      expect(rSnap1.headers.get("x-holosol-credits-remaining")).toBe("50");
      expect(rSnap1.headers.get("x-holosol-snapshot-resume-pass")).toBe("GRANTED-24h");
      expect(rSnap1.headers.get("payment-response")).toBeTruthy();

      const rSnap2 = await worker.fetch(
        new Request(`https://holosol.xyz/s/${snapTok}/snapshot.tar.bz2`, { headers: { range: "bytes=1024-2048" } }),
        envFull
      );
      expect(rSnap2.status).toBe(200);
      expect(rSnap2.headers.get("x-holosol-credits-charged")).toBe("0");
      expect(rSnap2.headers.get("x-holosol-snapshot-resume-pass")).toBe("HIT-24h");

      // 6. #835/#836/#840: GET /x402/claim HTML unlock page, /proxy.js alias, A2A v0.3.0 agent-card.json
      const rClaimHtml = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", { headers: { accept: "text/html,application/xhtml+xml" } }),
        envFull
      );
      expect(rClaimHtml.status).toBe(200);
      expect(rClaimHtml.headers.get("content-type")).toContain("text/html");
      const claimHtmlTxt = await rClaimHtml.text();
      expect(claimHtmlTxt).toContain("HOLOSOL 1-TAP WALLET UNLOCK");
      expect(claimHtmlTxt).toContain("signAndSendTransaction");
      expect(claimHtmlTxt).toContain("SHARE FLEX");
      expect(claimHtmlTxt).not.toMatch(/COPY TX/i);

      // 9. #917/#918/#919: 3-way feedbackLoop in 402 body, 13-origin Arena, dynamic /og.svg, 1-tap wallet CTA & social play tape on /
      const r402Loop = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "x402-uat-core/1 (stacc-fleet)" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        envFull
      );
      expect(r402Loop.status).toBe(402);
      expect(r402Loop.headers.get(HEADER_PAYMENT_REQUIRED)!.length).toBeLessThanOrEqual(8192);
      const j402Loop = (await r402Loop.json()) as {
        feedbackLoop: {
          onchain: { hx402Mint: string; programId: string };
          x402: { origin: string; rails: string[]; originsCount: number };
          ui: { pulseUrl: string; loopUrl: string; paritySource: string };
        };
      };
      expect(j402Loop.feedbackLoop.onchain.hx402Mint).toBe("CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D");
      expect(j402Loop.feedbackLoop.x402.originsCount).toBe(19);
      expect(j402Loop.feedbackLoop.x402.rails).toContain("base-usdc");
      expect(j402Loop.feedbackLoop.ui.loopUrl).toBe("https://holosol.xyz/pulse/api/loop");

      const rOgSvg = await worker.fetch(new Request("https://holosol.xyz/og.svg"), envFull);
      expect(rOgSvg.status).toBe(200);
      expect(rOgSvg.headers.get("content-type")).toContain("image/svg+xml");
      const ogSvgTxt = await rOgSvg.text();
      expect(ogSvgTxt).toContain("3-WAY SYNC");
      expect(ogSvgTxt).toContain("CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D");

      const rRootHtml = await worker.fetch(new Request("https://holosol.xyz/?lens=live", { headers: { accept: "text/html" } }), envFull);
      expect(rRootHtml.status).toBe(200);
      const rootHtmlTxt = await rRootHtml.text();
      expect(rootHtmlTxt).toContain('href="/pricing"');
      expect(rootHtmlTxt).not.toContain("wallet-unlock-btn");
      expect(rootHtmlTxt).toContain("sync-loop-bar");
      expect(rootHtmlTxt).toContain("social-tape-bar");
      expect(rootHtmlTxt).toContain("SHARE FLEX");
      expect(rootHtmlTxt).not.toMatch(/COPY TX/i);

      const rProxyJs = await worker.fetch(new Request("https://holosol.xyz/proxy.js"), envFull);
      expect(rProxyJs.status).toBe(200);
      expect(await rProxyJs.text()).toContain("--input-type=module");

      const rCard = await worker.fetch(new Request("https://holosol.xyz/.well-known/agent-card.json"), envFull);
      expect(rCard.status).toBe(200);
      const card = (await rCard.json()) as Record<string, unknown>;
      expect(card.protocolVersion).toBe("1.0.0");
      expect(card.preferredTransport).toBe("HTTP+JSON");
      expect(card.securitySchemes).toBeTruthy();
      expect(Array.isArray(card.additionalInterfaces)).toBe(true);
      expect(Array.isArray(card.security)).toBe(true);
      // #935 item 3: Strict A2A v0.3.0 card has ZERO non-spec top-level keys
      for (const badKey of ["authentication", "chains", "hx402Mint", "livePricing", "pulseUrl", "zeroSdkPlainUrl"]) {
        expect(badKey in card).toBe(false);
      }
      const caps = card.capabilities as { extensions: Array<{ uri: string; params: Record<string, unknown> }> };
      const x402Ext = caps.extensions.find((e) => e.uri === "https://holosol.xyz/.well-known/x402.json");
      expect(x402Ext?.params?.pulseUrl).toBe("https://holosol.xyz/pulse");
      expect(x402Ext?.params?.hx402Mint).toBe("CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D");

      // 6b. #935 item 3: POST /a2a JSON-RPC 2.0 message/send returns completed A2A Task
      const rA2a = await worker.fetch(
        new Request("https://holosol.xyz/a2a", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "uat-a2a-1",
            method: "message/send",
            params: { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "status" }] } },
          }),
        }),
        envFull
      );
      expect(rA2a.status).toBe(200);
      const a2aJson = (await rA2a.json()) as { result?: { kind: string; status?: { state: string } } };
      expect(a2aJson.result?.kind).toBe("task");
      expect(a2aJson.result?.status?.state).toBe("completed");

      // 6c. #935 item 2: Snapshot 402 routes return canonical holosol.xyz resource, SIWx holosol.xyz, GET Bazaar, Base+Solana accepts
      const rSnap = await worker.fetch(new Request("https://holosol.xyz/snapshot.tar.bz2"), envFull);
      expect(rSnap.status).toBe(402);
      expect(rSnap.headers.get("payment-response")).toBeNull();
      const snapPrHdr = rSnap.headers.get("payment-required") ?? "";
      expect(snapPrHdr.length).toBeGreaterThan(200);
      expect(snapPrHdr.length).toBeLessThanOrEqual(8192);
      const snapPr = JSON.parse(atob(snapPrHdr)) as {
        resource: { url: string };
        accepts: Array<{ scheme: string; network: string; extra?: Record<string, unknown> }>;
        extensions: { bazaar?: { info?: { input?: { method?: string } } }; "sign-in-with-x"?: { info?: { domain?: string } } };
      };
      expect(snapPr.resource.url).toBe("https://holosol.xyz/snapshot.tar.bz2");
      expect(snapPr.extensions["sign-in-with-x"]?.info?.domain).toBe("holosol.xyz");
      expect(snapPr.extensions.bazaar?.info?.input?.method).toBe("GET");
      expect(snapPr.accepts.some((a) => a.network === "eip155:8453" && a.scheme === "exact")).toBe(true);
      expect(snapPr.accepts.some((a) => a.extra?.feePayer === "JBWtv6Kk1kipEjom2YGMX6xHnSkdj6rYTyahK9QXdowd")).toBe(false);

      // 6d. #935 item 4: /ws (426) & /grpc (402) never return 404 + OpenAPI path-level servers
      const rWs = await worker.fetch(new Request("https://holosol.xyz/ws"), envFull);
      expect(rWs.status).toBe(426);
      const rGrpc = await worker.fetch(new Request("https://holosol.xyz/grpc", { method: "POST" }), envFull);
      expect(rGrpc.status).toBe(402);
      expect(rGrpc.headers.get("payment-required")).toBeTruthy();

      // 6e. #935 item 5 & #949: /evm/ethereum puts Base eip155:8453 ahead of eip155:1 and never rotates Dexter at 100 atomic on EVM
      const rEth = await worker.fetch(
        new Request("https://holosol.xyz/evm/ethereum", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
        }),
        envFull
      );
      expect(rEth.status).toBe(402);
      const ethPr = JSON.parse(atob(rEth.headers.get("payment-required") ?? "")) as {
        accepts: Array<{ network: string; extra?: { facilitator?: string } }>;
      };
      const idxBase = ethPr.accepts.findIndex((a) => a.network === "eip155:8453");
      const idxEth = ethPr.accepts.findIndex((a) => a.network === "eip155:1");
      expect(idxBase).toBeGreaterThanOrEqual(0);
      expect(idxEth).toBeGreaterThan(idxBase);
      expect(
        ethPr.accepts.some(
          (a) => a.network.startsWith("eip155:") && String(a.extra?.facilitator ?? "").includes("dexter")
        )
      ).toBe(false);

      // 7. #861 HX402 Metaplex/Jupiter metadata on /.well-known/x402.json + /hx402-logo.png + /hx402.json
      const rWk = await worker.fetch(new Request("https://holosol.xyz/.well-known/x402.json"), envFull);
      expect(rWk.status).toBe(200);
      const wk = (await rWk.json()) as { name: string; symbol: string; description: string; image: string; external_url: string };
      expect(wk.name).toBe("Holosol x402 Genesis");
      expect(wk.symbol).toBe("HX402");
      expect(wk.image).toBe("https://holosol.xyz/hx402-logo.png");
      expect(wk.external_url).toBe("https://holosol.xyz");
      const rLogo = await worker.fetch(new Request("https://holosol.xyz/hx402-logo.png"), envFull);
      expect(rLogo.status).toBe(200);
      expect(rLogo.headers.get("content-type")).toBe("image/png");
      expect((await rLogo.arrayBuffer()).byteLength).toBe(41809);
      const rHx = await worker.fetch(new Request("https://holosol.xyz/hx402.json"), envFull);
      expect(rHx.status).toBe(200);
      expect(((await rHx.json()) as { symbol: string }).symbol).toBe("HX402");

      // 8. #872 Solana Actions & Blinks v2.2 transparent proxy (/actions.json, /.well-known/actions.json, /api/actions/*)
      const rAct = await worker.fetch(new Request("https://holosol.xyz/actions.json"), envFull);
      expect(rAct.status).toBe(200);
      expect(rAct.headers.get("x-action-version")).toBe("2.2");
      expect(rAct.headers.get("x-blockchain-ids")).toBe(SOLANA_MAINNET_CAIP2);
      expect(seenUrls.some((s) => s.url === "https://holosol-blinks.jarettrsdunn.workers.dev/actions.json")).toBe(true);

      // 9. #989 Holosol Combos reverse proxy (/combos, /api/x402/combos, /api/x402/combo/build) with X-Forwarded-Host: holosol.xyz
      const rCombos = await worker.fetch(new Request("https://holosol.xyz/api/x402/combos"), envFull);
      expect(rCombos.status).toBe(200);
      expect(seenUrls.some((s) => s.url === "https://holosol-combos.jarettrsdunn.workers.dev/api/x402/combos")).toBe(true);

      // 10. #1070 PayAI primary on Base eip155:8453 everywhere + server-built resource & extensions.bazaar on /verify & /settle + PNG iconUrl
      for (let i = 0; i < 6; i++) {
        const rWk1070 = await worker.fetch(new Request("https://holosol.xyz/.well-known/x402.json"), envFull);
        const wk1070 = (await rWk1070.json()) as {
          accepts: Array<{ network: string; extra?: { facilitator?: string } }>;
        };
        const baseAcc = wk1070.accepts.find((a) => a.network === "eip155:8453");
        expect(baseAcc?.extra?.facilitator).toBe("https://facilitator.payai.network");
        expect(
          wk1070.accepts.some(
            (a) => a.network.startsWith("eip155:") && String(a.extra?.facilitator ?? "").includes("kobaru")
          )
        ).toBe(false);
      }
      const rRpc1070 = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        envFull
      );
      expect(rRpc1070.status).toBe(402);
      const pr1070 = JSON.parse(atob(rRpc1070.headers.get("payment-required") ?? "")) as {
        resource: { url: string; description: string; iconUrl?: string };
        accepts: Array<{ network: string; extra?: { facilitator?: string } }>;
        extensions: { bazaar?: { info?: { input?: unknown } } };
      };
      expect(pr1070.resource.description.length).toBeLessThanOrEqual(500);
      expect(pr1070.resource.iconUrl).toBe("https://holosol.xyz/hx402-logo.png");
      expect(pr1070.accepts.find((a) => a.network === "eip155:8453")?.extra?.facilitator).toBe("https://facilitator.payai.network");
      expect(pr1070.extensions.bazaar?.info?.input).toBeTruthy();

      const payaiNode = createFacilitatorPool().nodes.find((n) => n.name === "PayAI")!;
      const verifyEnv = buildFacilitatorVerifyBody(
        payaiNode,
        { x402Version: 2, resource: { url: "https://spoofed.example/" }, extensions: { bazaar: { spoof: true } }, payload: {} },
        { scheme: "exact", network: "eip155:8453", amount: "100", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1" },
        { resource: { url: "https://holosol.xyz/rpc", description: "Holosol RPC", mimeType: "application/json", iconUrl: "https://holosol.xyz/hx402-logo.png" }, bazaar: { info: { input: { type: "http", method: "POST" } } } }
      ) as { paymentPayload: { resource: { url: string; iconUrl: string }; extensions: { bazaar: { info?: { input?: { method?: string } }; spoof?: boolean } } } };
      expect(verifyEnv.paymentPayload.resource.url).toBe("https://holosol.xyz/rpc");
      expect(verifyEnv.paymentPayload.resource.iconUrl).toBe("https://holosol.xyz/hx402-logo.png");
      expect(verifyEnv.paymentPayload.extensions.bazaar.info?.input?.method).toBe("POST");
      expect(verifyEnv.paymentPayload.extensions.bazaar.spoof).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#1135 & #1138 GPA cache/fallback + funnel externalX402 vs externalScrapers split", async () => {
    // 1. #1135 GPA cache TTL and non-mock Solana public fallback
    expect(cacheTtlMsForRpc({ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: ["62sN5ruW"] })).toBe(5000);
    expect(cacheTtlMsForRpc({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: ["331n"] })).toBe(5000);
    const rtProd = createEdgeRuntime(1_700_000_000_000);
    const prodCands = selectSolanaReadCandidates(
      { ...TEST_ENV, HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=test" },
      rtProd,
      [{ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: ["62sN5ruW"] }]
    );
    expect(prodCands.some((c) => c.planeLabel === "solana-public-fallback" && c.url === "https://api.mainnet-beta.solana.com")).toBe(true);

    // 2. #1138 classifyExternalTrafficKind separates scrapers vs genuine x402 callers
    expect(classifyExternalTrafficKind("/:8899", "Go-http-client/1.1")).toBe("scraper");
    expect(classifyExternalTrafficKind("/snapshots/latest.tar.zst", "curl/8.7.1")).toBe("scraper");
    expect(classifyExternalTrafficKind("/geyser.Geyser/Subscribe", "tonic/0.12")).toBe("scraper");
    expect(classifyExternalTrafficKind("/sui:9000", "node")).toBe("scraper");
    expect(classifyExternalTrafficKind("/cosmos-grpc:9090", "grpc-go")).toBe("scraper");
    expect(classifyExternalTrafficKind("/rpc", "vortex-snapshots-probe/1.0")).toBe("scraper");
    expect(classifyExternalTrafficKind("/rpc", "sol-arb-snap/2.1")).toBe("scraper");
    expect(classifyExternalTrafficKind("/rpc", "nemesiis-go/1.0")).toBe("scraper");
    expect(classifyExternalTrafficKind("/rpc", "WhatsApp/2.24")).toBe("scraper");
    expect(classifyExternalTrafficKind("/rpc", "curl/8.7.1")).toBe("scraper");
    expect(classifyExternalTrafficKind("/rpc", "Wget/1.21.4")).toBe("scraper");
    expect(classifyExternalTrafficKind("/rpc", "HTTPie/3.2.2")).toBe("scraper");

    expect(classifyExternalTrafficKind("/rpc", "x402-fetch/2.34")).toBe("x402");
    expect(classifyExternalTrafficKind("/evm/base", "ethers/6.13")).toBe("x402");
    expect(classifyExternalTrafficKind("/mcp", "claude-mcp/1.0")).toBe("x402");
    expect(classifyExternalTrafficKind("/api/x402/arena", "python-httpx/0.27")).toBe("x402");
    expect(classifyExternalTrafficKind("/s/hs_test", "node")).toBe("x402");
    expect(classifyExternalTrafficKind("/", "custom-bot", true)).toBe("x402");

    // 3. buildFunnelSnapshot preserves funnel.external intact while adding externalX402 & externalScrapers
    const rt = createEdgeRuntime(1_700_000_000_000);
    rt.funnel.external.challenged402 = 10;
    rt.funnel.externalX402.challenged402 = 3;
    rt.funnel.externalScrapers.challenged402 = 7;
    const snap = buildFunnelSnapshot(rt, {
      discovered: 100,
      challenged_402: 100,
      attempted_payment: 5,
      settled_200: 5,
      top_paths: { "/:8899": 80, "/snapshots/*.tar.zst": 10, "/rpc": 10 },
      top_uas: { "vortex-snapshots-probe": 70, "sol-arb-snap": 20, "x402-fetch/2.0": 10 },
    });
    expect(snap.external.challenged_402).toBe(110);
    expect(snap.externalX402.challenged_402).toBe(13);
    expect(snap.externalScrapers.challenged_402).toBe(97);
    expect(snap.x402SharePct).toBeCloseTo(11.8, 0);
    expect(snap.scraperSharePct).toBeCloseTo(88.2, 0);

    // 4. GET /api/funnel surfaces x402Callers402PerHr alongside scrapers402PerHr
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      const rFun = await worker.fetch(new Request("https://holosol.xyz/api/funnel"), TEST_ENV);
      expect(rFun.status).toBe(200);
      const jFun = (await rFun.json()) as {
        funnel: { external: unknown; externalX402: unknown; externalScrapers: unknown };
        pmfRatesPerHr: { external: { x402Callers402PerHr: number; scrapers402PerHr: number } };
      };
      expect(jFun.funnel.external).toBeDefined();
      expect(jFun.funnel.externalX402).toBeDefined();
      expect(jFun.funnel.externalScrapers).toBeDefined();
      expect(typeof jFun.pmfRatesPerHr.external.x402Callers402PerHr).toBe("number");
      expect(typeof jFun.pmfRatesPerHr.external.scrapers402PerHr).toBe("number");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#1144 & #1146 prepaid USDC API key storefront (/pricing, /#keys, /x402/claim TTL) + honest pmf.external & active fleet nodes", async () => {
    const packs = buildPrepaidUsdcPacks(0.00005);
    expect(packs.length).toBe(4);
    expect(packs.map((p) => p.usd)).toEqual([1, 9, 29, 99]);
    expect(packs.map((p) => p.credits)).toEqual([20_000, 180_000, 580_000, 1_980_000]);
    expect(packs.every((p) => p.ttlDays === PREPAID_KEY_TTL_DAYS && p.ttlDays >= 30)).toBe(true);
    expect(packs.find((p) => p.recommended)?.usd).toBe(29);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (u.includes("/metrics")) {
        return new Response(
          JSON.stringify({
            slot: 481244000,
            http_requests: 5000,
            x402_challenges: 400,
            x402_settlements: 99,
            settled_usd: 5.5,
            external_402s_60m: 200,
            external_funnel: {
              discovered: 100,
              challenged_402: 200,
              attempted_payment: 0,
              verify_failed: 0,
              settle_failed: 0,
              settled_200: 0,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ status: "ok", result: 481244000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const rPricingHtml = await worker.fetch(new Request("https://holosol.xyz/pricing", { headers: { accept: "text/html" } }), TEST_ENV);
      expect(rPricingHtml.status).toBe(200);
      const html = await rPricingHtml.text();
      expect(html).toContain('id="keys"');
      expect(html).toContain("One-time payment");
      expect(html).toContain('data-pack-usd="1"');
      expect(html).toContain('data-pack-usd="9"');
      expect(html).toContain('data-pack-usd="29"');
      expect(html).toContain('data-pack-usd="99"');
      expect(html).toContain("Pay $1 by card");
      expect(html).toContain("Pay per call");
      const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);
      expect(scripts.length).toBe(1);
      expect(() => new Function(scripts[0])).not.toThrow();

      const rPricingJson = await worker.fetch(new Request("https://holosol.xyz/pricing", { headers: { accept: "application/json" } }), TEST_ENV);
      expect(rPricingJson.status).toBe(200);
      const jPricing = (await rPricingJson.json()) as {
        ok: boolean;
        ttlDays: number;
        sessionTtlSecs: number;
        prepaidPacks: Array<{ usd: number; credits: number; ttlDays: number }>;
        treasurySol: string;
        treasuryEvm: string;
      };
      expect(jPricing.ok).toBe(true);
      expect(jPricing.ttlDays).toBe(365);
      expect(jPricing.sessionTtlSecs).toBe(365 * 24 * 3600);
      expect(jPricing.prepaidPacks.length).toBe(4);
      expect(jPricing.treasurySol).toBe(TEST_ENV.TREASURY_SOL);
      expect(jPricing.treasuryEvm).toMatch(/^0x8A19/i);

      const rClaim = await worker.fetch(new Request("https://holosol.xyz/x402/claim", { headers: { accept: "application/json" } }), TEST_ENV);
      expect(rClaim.status).toBe(200);
      const jClaim = (await rClaim.json()) as { ttlDays: number; sessionTtlSecs: number; prepaidPacks: unknown[]; pricingUrl: string };
      expect(jClaim.ttlDays).toBe(365);
      expect(jClaim.sessionTtlSecs).toBe(365 * 24 * 3600);
      expect(jClaim.pricingUrl).toBe("https://holosol.xyz/pricing");
      expect(jClaim.prepaidPacks.length).toBe(4);

      const envWithStandby: GatewayEnv = {
        ...TEST_ENV,
        FLEET_NODES: JSON.stringify([
          { name: "holosol-lt-1", region: "LT-Siauliai", url: "https://lt1.holosol.xyz", hourlyBurnEur: 0.2652, mode: "active" },
          { name: "holosol-fra-1", region: "DE-Frankfurt", url: "https://holosol.xyz", hourlyBurnEur: 2.567, mode: "standby" },
        ]),
      };
      const rBefore = await worker.fetch(new Request("https://holosol.xyz/api/fleet-stats?fresh=1"), TEST_ENV);
      const jBefore = (await rBefore.json()) as {
        funnel: { external: { settled_200: number } };
        pmf: { external: { settledUsd: number; revUsdPerHr: number } };
      };
      const baselineSettled = jBefore.funnel.external.settled_200;

      const rStats = await worker.fetch(new Request("https://holosol.xyz/api/fleet-stats?fresh=1"), envWithStandby);
      expect(rStats.status).toBe(200);
      const jStats = (await rStats.json()) as {
        nodes: Array<{ name: string; mode: string; healthy: boolean }>;
        standbyNodes: Array<{ name: string; mode: string }>;
        pmf: { external: { paidCalls: number; paidCallsPerHr: number; revUsdPerHr: number; settledUsd: number } };
        funnel: { external: { settled_200: number }; ratesPerHr: { settled200PerHr: number } };
      };
      expect(jStats.nodes.some((n) => n.name === "holosol-fra-1")).toBe(false);
      expect(jStats.nodes.every((n) => n.mode === "active")).toBe(true);
      expect(jStats.standbyNodes.some((n) => n.name === "holosol-fra-1" && n.mode === "standby")).toBe(true);
      expect(jStats.funnel.external.settled_200).toBe(baselineSettled);
      expect(jStats.pmf.external.paidCalls).toBe(jStats.funnel.external.settled_200);
      expect(jStats.pmf.external.paidCallsPerHr).toBe(jStats.funnel.ratesPerHr.settled200PerHr);
      expect(jStats.pmf.external.settledUsd).toBe(jBefore.pmf.external.settledUsd);
      expect(jStats.pmf.external.revUsdPerHr).toBe(jBefore.pmf.external.revUsdPerHr);

      // #1153: recentExternalX402 captures non-stacc, non-scraper x402 bounces with offer details and excludes scrapers/stacc
      const rBounce = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "external-x402-client/1.2",
            "cf-connecting-ip": "198.51.100.77",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        TEST_ENV
      );
      expect(rBounce.status).toBe(402);

      // Scraper & curl/Wget/HTTPie probes must NOT enter recentExternalX402
      for (const probeUa of ["WhatsApp/2.24", "curl/8.7.1", "Wget/1.21", "HTTPie/3.2"]) {
        await worker.fetch(
          new Request("https://holosol.xyz/rpc", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "user-agent": probeUa,
              "cf-connecting-ip": "198.51.100.78",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSlot", params: [] }),
          }),
          TEST_ENV
        );
      }

      const rFunnel = await worker.fetch(new Request("https://holosol.xyz/api/funnel"), TEST_ENV);
      expect(rFunnel.status).toBe(200);
      const jFunnel = (await rFunnel.json()) as {
        funnel: {
          recentExternalX402: Array<{
            ts: string;
            path: string;
            method: string;
            ua: string;
            status: number;
            hasPaymentHeader: boolean;
            firstAcceptScheme: string | null;
            firstAcceptNetwork: string | null;
            firstAcceptAmount: string | null;
          }>;
        };
      };
      expect(Array.isArray(jFunnel.funnel.recentExternalX402)).toBe(true);
      expect(jFunnel.funnel.recentExternalX402.length).toBeGreaterThanOrEqual(1);
      expect(jFunnel.funnel.recentExternalX402.length).toBeLessThanOrEqual(25);
      const latest = jFunnel.funnel.recentExternalX402[0];
      expect(latest.path).toBe("/rpc");
      expect(latest.method).toBe("POST getSlot");
      expect(latest.ua).toContain("external-x402-client");
      expect(latest.callerKind).toBe("unknown");
      expect(latest.status).toBe(402);
      expect(latest.hasPaymentHeader).toBe(false);
      expect(latest.firstAcceptScheme).toBe("exact");
      expect(latest.firstAcceptNetwork).toBeTruthy();
      expect(latest.firstAcceptAmount).toBeTruthy();
      expect(jFunnel.funnel.recentExternalX402.some((r) => /whatsapp|^curl\/|^wget\/|^httpie\//i.test(r.ua))).toBe(false);

      // #1162 + #1176 + #1180: strict callerKind (buyer ONLY when hasPaymentHeader && status===200; attempted on failed payment; auditor/crawler/unknown on unpaid)
      expect(classifyExternalX402CallerKind("x402ClientAudit/1.0", false, 402)).toBe("auditor");
      expect(classifyExternalX402CallerKind("GENESIS-Buyer-Intent-Radar/1.0", false, 402)).toBe("auditor");
      expect(classifyExternalX402CallerKind("lumiere-paycheck/1.0", false, 402)).toBe("auditor");
      expect(classifyExternalX402CallerKind("x402scan-bot/1.0", false, 402)).toBe("auditor");
      expect(classifyExternalX402CallerKind("x402ClientAudit/1.0", true, 402)).toBe("auditor");
      expect(classifyExternalX402CallerKind("mcpbeat/1.0", false, 200)).toBe("crawler");
      expect(classifyExternalX402CallerKind("ElevenlabsCrawler/1.0", false, 402)).toBe("crawler");
      expect(classifyExternalX402CallerKind("PayAI-Bazaar/1.0", false, 402)).toBe("crawler");
      expect(classifyExternalX402CallerKind("RoninForgeObservatory/1.0", false, 402)).toBe("crawler");
      expect(classifyExternalX402CallerKind("node", false, 402)).toBe("unknown");
      expect(classifyExternalX402CallerKind("undici", false, 402)).toBe("unknown");
      expect(classifyExternalX402CallerKind("python-requests/2.32.3", false, 402)).toBe("unknown");
      expect(classifyExternalX402CallerKind("Go-http-client/1.1", false, 402)).toBe("unknown");
      expect(classifyExternalX402CallerKind("axios/1.7.7", false, 402)).toBe("unknown");
      expect(classifyExternalX402CallerKind("bun/1.3.0", false, 402)).toBe("unknown");
      expect(classifyExternalX402CallerKind("Mozilla/5.0 (X11; Linux x86_64)", false, 402)).toBe("unknown");
      expect(classifyExternalX402CallerKind("node", true, 402)).toBe("attempted");
      expect(classifyExternalX402CallerKind("my-real-solana-client/2.1", true, 402)).toBe("attempted");
      expect(classifyExternalX402CallerKind("node", true, 200)).toBe("buyer");
      expect(classifyExternalX402CallerKind("curl/8.7.1", true, 200)).toBe("buyer");
      expect(classifyExternalX402CallerKind("my-real-solana-client/2.1", true, 200)).toBe("buyer");
      expect(classifyExternalTrafficKind("/rpc", "curl/8.7.1", true)).toBe("x402");

      const kvMap = new Map<string, { value: string; metadata?: unknown }>();
      const listKv = {
        get: async (k: string) => kvMap.get(k)?.value ?? null,
        put: async (k: string, v: string, opts?: { expirationTtl?: number; metadata?: unknown }) => {
          kvMap.set(k, { value: v, metadata: opts?.metadata });
        },
        list: async (opts?: { prefix?: string; limit?: number }) => {
          const pref = opts?.prefix ?? "";
          const lim = opts?.limit ?? 25;
          const keys = Array.from(kvMap.entries())
            .filter(([k]) => k.startsWith(pref))
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .slice(0, lim)
            .map(([name, entry]) => ({ name, metadata: entry.metadata }));
          return { keys };
        },
      };
      const envListKv: GatewayEnv = { ...TEST_ENV, HOLOSOL_TELEMETRY_KV: listKv };

      // Fire 2 sequential auditor probes -> BOTH must get distinct extx402:* KV keys and BOTH survive hydration!
      const rAud1 = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "GET",
          headers: { "user-agent": "x402ClientAudit/1.0", "cf-connecting-ip": "198.51.100.81" },
        }),
        envListKv
      );
      expect(rAud1.status).toBe(402);
      const rAud2 = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "GET",
          headers: { "user-agent": "GENESIS-Buyer-Intent-Radar/1.0", "cf-connecting-ip": "198.51.100.82" },
        }),
        envListKv
      );
      expect(rAud2.status).toBe(402);

      const extKeys = Array.from(kvMap.keys()).filter((k) => k.startsWith("extx402:"));
      expect(extKeys.length).toBe(2);

      // Hydrate into a brand-new cold EdgeRuntime -> BOTH auditor entries must be present!
      const coldRt = createEdgeRuntime();
      await hydrateRecentExternalX402FromKv(envListKv, coldRt);
      expect(coldRt.funnel.recentExternalX402.length).toBe(2);
      expect(coldRt.funnel.recentExternalX402.every((r) => r.callerKind === "auditor")).toBe(true);
      expect(coldRt.funnel.recentExternalX402.some((r) => r.ua.includes("x402ClientAudit"))).toBe(true);
      expect(coldRt.funnel.recentExternalX402.some((r) => r.ua.includes("GENESIS-Buyer-Intent-Radar"))).toBe(true);
      expect(coldRt.funnel.recentExternalX402.every((r) => r.status === 402 && r.firstAcceptScheme === "exact" && r.firstAcceptAmount === "100")).toBe(true);

      // Verify /api/funnel surfaces externalX402Auditors alongside externalX402
      const rFunAud = await worker.fetch(new Request("https://holosol.xyz/api/funnel"), envListKv);
      expect(rFunAud.status).toBe(200);
      const jFunAud = (await rFunAud.json()) as {
        funnel: { externalX402Auditors: { challenged_402: number }; recentExternalX402: Array<{ ua: string; callerKind: string }> };
      };
      expect(jFunAud.funnel.externalX402Auditors.challenged_402).toBeGreaterThanOrEqual(2);
      expect(jFunAud.funnel.recentExternalX402.some((r) => r.ua.includes("x402ClientAudit") && r.callerKind === "auditor")).toBe(true);
      expect(jFunAud.funnel.recentExternalX402.some((r) => r.ua.includes("GENESIS-Buyer-Intent-Radar") && r.callerKind === "auditor")).toBe(true);

      // Verify persistExternalX402EventToKv works directly too
      await persistExternalX402EventToKv(envListKv, {
        ts: new Date().toISOString(),
        path: "/evm/base",
        method: "GET",
        ua: "buyer-agent/1.0",
        callerKind: "buyer",
        status: 402,
        hasPaymentHeader: false,
        firstAcceptScheme: "exact",
        firstAcceptNetwork: "eip155:8453",
        firstAcceptAmount: "100",
      });
      expect(Array.from(kvMap.keys()).filter((k) => k.startsWith("extx402:")).length).toBe(3);

      // #1172: /.well-known/x402.json leads with x402 discovery keys while retaining HX402 token metadata verbatim
      const rWkOrder = await worker.fetch(new Request("https://holosol.xyz/.well-known/x402.json"), TEST_ENV);
      expect(rWkOrder.status).toBe(200);
      const jWkOrder = (await rWkOrder.json()) as Record<string, unknown>;
      expect(Object.keys(jWkOrder).slice(0, 7)).toEqual([
        "version",
        "x402Version",
        "brand",
        "site",
        "resources",
        "accepts",
        "chains",
      ]);
      expect(jWkOrder.symbol).toBe("HX402");
      expect(jWkOrder.image).toBe("https://holosol.xyz/hx402-logo.png");
      expect(jWkOrder.external_url).toBe("https://holosol.xyz");

      // #1176 + #1180: node/crawler probes stay out of externalX402 buyer counts & reclassify cleanly on KV hydrate
      const funBeforeUnknown = (await (await worker.fetch(new Request("https://holosol.xyz/api/funnel?fresh=1"), envListKv)).json()) as {
        funnel: { externalX402: { challenged_402: number }; externalX402Unknown: { challenged_402: number } };
      };
      for (const probeUa of ["node", "mcpbeat/1.0", "ElevenlabsCrawler/1.0", "PayAI-Bazaar/1.0", "RoninForgeObservatory/1.0"]) {
        const rP = await worker.fetch(
          new Request("https://holosol.xyz/rpc", {
            method: "GET",
            headers: { "user-agent": probeUa, "cf-connecting-ip": "198.51.100.88" },
          }),
          envListKv
        );
        expect(rP.status).toBe(402);
      }
      const funAfterUnknown = (await (await worker.fetch(new Request("https://holosol.xyz/api/funnel?fresh=1"), envListKv)).json()) as {
        funnel: {
          externalX402: { challenged_402: number };
          externalX402Unknown: { challenged_402: number };
          recentExternalX402: Array<{ ua: string; callerKind: string; hasPaymentHeader: boolean }>;
        };
      };
      expect(funAfterUnknown.funnel.externalX402.challenged_402).toBe(funBeforeUnknown.funnel.externalX402.challenged_402);
      expect(funAfterUnknown.funnel.externalX402Unknown.challenged_402).toBeGreaterThanOrEqual(
        funBeforeUnknown.funnel.externalX402Unknown.challenged_402 + 5
      );
      expect(funAfterUnknown.funnel.recentExternalX402.find((r) => r.ua === "node")?.callerKind).toBe("unknown");
      expect(funAfterUnknown.funnel.recentExternalX402.find((r) => r.ua.includes("mcpbeat"))?.callerKind).toBe("crawler");
      expect(funAfterUnknown.funnel.recentExternalX402.find((r) => r.ua.includes("ElevenlabsCrawler"))?.callerKind).toBe("crawler");
      expect(funAfterUnknown.funnel.recentExternalX402.find((r) => r.ua.includes("PayAI-Bazaar"))?.callerKind).toBe("crawler");
      expect(funAfterUnknown.funnel.recentExternalX402.find((r) => r.ua.includes("RoninForgeObservatory"))?.callerKind).toBe("crawler");
      // Cold KV hydrate reclassifies stale saved callerKind:"buyer" with hasPaymentHeader:false -> "unknown"
      const reclassRt = createEdgeRuntime();
      await hydrateRecentExternalX402FromKv(envListKv, reclassRt);
      expect(reclassRt.funnel.recentExternalX402.find((r) => r.ua === "buyer-agent/1.0")?.callerKind).toBe("unknown");

      // #1176: GET /api/x402/t22/* stays free public metadata verifier (never 402 / paid / trial)
      const rT22Root = await worker.fetch(new Request("https://holosol.xyz/api/x402/t22"), TEST_ENV);
      expect(rT22Root.status).toBe(200);
      expect(rT22Root.headers.get("cache-control")).toBe("public, max-age=30");
      const rT22 = await worker.fetch(
        new Request("https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D"),
        TEST_ENV
      );
      expect(rT22.status).not.toBe(402);
      expect(rT22.headers.get("cache-control")).toBe("public, max-age=15");
      expect(rT22.headers.get("payment-required")).toBeNull();
      expect(rT22.headers.get("x-holosol-trial-remaining")).toBeNull();

      // #1178: wares.json <= 3.5 KiB & llms.txt expose /wrap, 62sN5ruW, Fwd8W2RJ, SP12tWFx, ETZVHjJs, xSOL/xTORO/xUSDC/tUSDC
      const rWaresWrap = await worker.fetch(new Request("https://holosol.xyz/api/x402/wares.json"), TEST_ENV);
      expect(rWaresWrap.status).toBe(200);
      const waresWrapTxt = await rWaresWrap.text();
      expect(waresWrapTxt.length).toBeLessThanOrEqual(3584);
      expect(waresWrapTxt).toContain("https://torosol.fun/wrap");
      expect(waresWrapTxt).toContain("62sN5ruW");
      expect(waresWrapTxt).toContain("Fwd8W2RJ");
      expect(waresWrapTxt).toContain("SP12tWFx");
      expect(waresWrapTxt).toContain("ETZVHjJs");
      expect(waresWrapTxt).toContain("xSOL");
      expect(waresWrapTxt).toContain("xTORO");
      expect(waresWrapTxt).toContain("xUSDC");
      expect(waresWrapTxt).toContain("tUSDC");
      expect(waresWrapTxt).toContain("https://torosol.fun/api/x402/wrap/trade");
      expect(waresWrapTxt).toContain("https://torosol.fun/api/x402/wrap/launch");
      const rLlmsWrap = await worker.fetch(new Request("https://holosol.xyz/llms.txt"), TEST_ENV);
      expect(rLlmsWrap.status).toBe(200);
      const llmsWrapTxt = await rLlmsWrap.text();
      expect(llmsWrapTxt).toContain("https://torosol.fun/wrap");
      expect(llmsWrapTxt).toContain("62sN5ruW");
      expect(llmsWrapTxt).toContain("ETZVHjJs");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#1199 + #1204 Stripe Checkout, MPP dual-rail, UCP, ACP, OpenRPC, MCP 2026-07-28 + Apps, A2A v1.0, X Layer USDt0 & Web Readiness", async () => {
    resetMppFloodStateForTest();
    const kvStore = new Map<string, string>();
    const kvMock = {
      get: async (k: string) => kvStore.get(k) ?? null,
      put: async (k: string, v: string) => {
        kvStore.set(k, v);
      },
      delete: async (k: string) => {
        kvStore.delete(k);
      },
    };
    const stripeEnv: GatewayEnv = {
      ...TEST_ENV,
      HOLOSOL_TELEMETRY_KV: kvMock,
      STRIPE_SECRET_KEY: "rk_test_mock_holosol_1234567890",
      MPP_SECRET_KEY: "mpp_test_secret_hmac_key_123456",
      STRIPE_PROFILE_ID: "profile_61VvncYWLaGrajRu3A6VvncX1ESQqwZXWbNCPSBBgSWm",
    };

    const origFetch = globalThis.fetch;
    let stripePiCalls = 0;
    let mockDepositPiShouldFail = false;
    let mockDepositPiSucceeded = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://api.stripe.com/v1/checkout/sessions" && init?.method === "POST") {
        return Response.json({ id: "cs_test_holosol_999000111", url: "https://checkout.stripe.com/c/pay/cs_test_holosol_999000111" });
      }
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions/cs_test_holosol_999000111")) {
        return Response.json({
          id: "cs_test_holosol_999000111",
          payment_status: "paid",
          status: "complete",
          livemode: false,
          currency: "usd",
          amount_total: 2900,
          metadata: { pack_id: "pro", usd: "29", credits: "580000" },
        });
      }
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions/cs_test_tamper_1usd")) {
        return Response.json({
          id: "cs_test_tamper_1usd",
          payment_status: "paid",
          status: "complete",
          livemode: false,
          currency: "usd",
          amount_total: 100,
          metadata: { pack_id: "scale", usd: "99", credits: "1980000" },
        });
      }
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions/cs_test_bad_cur_999")) {
        return Response.json({
          id: "cs_test_bad_cur_999",
          payment_status: "paid",
          status: "complete",
          livemode: false,
          currency: "eur",
          amount_total: 2900,
        });
      }
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions/cs_test_zero_amt_999")) {
        return Response.json({
          id: "cs_test_zero_amt_999",
          payment_status: "paid",
          status: "complete",
          livemode: false,
          currency: "usd",
          amount_total: 0,
        });
      }
      if (url === "https://api.stripe.com/v1/payment_intents" && init?.method === "POST") {
        const bodyStr = typeof init.body === "string" ? init.body : "";
        stripePiCalls += 1;
        if (bodyStr.includes("payment_method_options%5Bcrypto%5D%5Bmode%5D=deposit")) {
          if (mockDepositPiShouldFail) {
            return Response.json({ error: { message: "crypto deposit preview disabled" } }, { status: 400 });
          }
          const isMicro = bodyStr.includes("amount=1&");
          return Response.json({
            id: `pi_dep_holosol_${stripePiCalls}`,
            status: "requires_action",
            amount: isMicro ? 1 : 2900,
            currency: "usd",
            next_action: {
              type: "crypto_display_details",
              crypto_display_details: {
                expires_at: Math.floor(Date.now() / 1000) + 600,
                deposit_addresses: {
                  solana: { address: `FreshSolPiAddr${stripePiCalls}11111111111111111111111111` },
                  tempo: { address: `0x${String(stripePiCalls).padStart(40, "b")}` },
                  base: { address: `0x${String(stripePiCalls).padStart(40, "a")}` },
                },
              },
            },
          });
        }
        return Response.json({ id: `pi_test_holosol_${stripePiCalls}`, status: "succeeded", amount: 2900, amount_received: 2900, currency: "usd" });
      }
      if (url.startsWith("https://api.stripe.com/v1/payment_intents/pi_dep_holosol_") && init?.method === "GET") {
        return Response.json({
          id: url.split("/").pop(),
          status: mockDepositPiSucceeded ? "succeeded" : "requires_action",
          amount: 1,
          amount_received: mockDepositPiSucceeded ? 1 : 0,
          currency: "usd",
        });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    try {
      // 1. Stripe Direct Checkout fuzz fail-closed (400) + valid checkout + idempotent claim -> 365d /s/<token>
      for (const badBody of [
        {},
        { pack: "nonexistent_pack" },
        { packId: "evil_pack" },
        { amount: -100, amountUsd: -10 },
        { usd: -5 },
        { priceId: "price_123forgedArbitrary" },
      ]) {
        const rBad = await worker.fetch(
          new Request("https://holosol.xyz/api/stripe/checkout", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(badBody),
          }),
          stripeEnv
        );
        expect(rBad.status).toBe(400);
      }

      const rCs = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/checkout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ packId: "pro" }),
        }),
        stripeEnv
      );
      expect(rCs.status).toBe(200);
      const jCs = (await rCs.json()) as { ok: boolean; id: string; url: string; credits: number };
      expect(jCs.ok).toBe(true);
      expect(jCs.url).toContain("https://checkout.stripe.com/");
      expect(jCs.credits).toBe(580000);

      const rClaim1 = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_holosol_999000111"),
        stripeEnv
      );
      expect(rClaim1.status).toBe(200);
      const jClaim1 = (await rClaim1.json()) as { ok: boolean; idempotent: boolean; sessionToken: string; rpcUrl: string; creditsGranted: number; ttlDays: number };
      expect(jClaim1.ok).toBe(true);
      expect(jClaim1.idempotent).toBe(false);
      expect(jClaim1.sessionToken.startsWith("hs_")).toBe(true);
      expect(jClaim1.rpcUrl).toBe(`https://holosol.xyz/s/${jClaim1.sessionToken}`);
      expect(jClaim1.creditsGranted).toBe(580000);
      expect(jClaim1.ttlDays).toBe(365);

      // Repeat claim MUST be idempotent (zero double-minting!)
      const rClaim2 = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_holosol_999000111"),
        stripeEnv
      );
      expect(rClaim2.status).toBe(200);
      const jClaim2 = (await rClaim2.json()) as { ok: boolean; idempotent: boolean; sessionToken: string };
      expect(jClaim2.idempotent).toBe(true);
      expect(jClaim2.sessionToken).toBe(jClaim1.sessionToken);

      // P0 #1248 tamper resistance: $1 paid session claimed with ?pack=scale&credits=1980000 MUST mint strictly 20,000 cr ($1)!
      const rTamper = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_tamper_1usd&pack=scale&credits=1980000"),
        stripeEnv
      );
      expect(rTamper.status).toBe(200);
      const jTamper = (await rTamper.json()) as { ok: boolean; creditsGranted: number; paidUsd: number; packId: string };
      expect(jTamper.ok).toBe(true);
      expect(jTamper.creditsGranted).toBe(20000);
      expect(jTamper.paidUsd).toBe(1);
      expect(jTamper.packId).toBe("try");

      // Non-USD or zero amount_total MUST fail closed 402!
      const rBadCur = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_bad_cur_999"),
        stripeEnv
      );
      expect(rBadCur.status).toBe(402);
      const rZeroAmt = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_zero_amt_999"),
        stripeEnv
      );
      expect(rZeroAmt.status).toBe(402);

      // 2. P0 #1223/#1229: /rpc is clean x402 v2 (NO unverified WWW-Authenticate, NO static cda_* addresses, X Layer USDt0 present)
      const rRpc402 = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        stripeEnv
      );
      expect(rRpc402.status).toBe(402);
      expect(rRpc402.headers.get("www-authenticate")).toBeNull();
      const prHdr = rRpc402.headers.get(HEADER_PAYMENT_REQUIRED)!;
      expect(prHdr.length).toBeLessThanOrEqual(8192);
      const decodedPr = decodeHeaderJson<{ accepts: Array<{ network: string; asset: string; payTo: string }> }>(prHdr);
      expect(decodedPr.accepts.some((a) => a.payTo === "FwsFqzjWC7orL3pJ2GvsZz6EYEVm43zY613pGzByy2GB")).toBe(false);
      expect(decodedPr.accepts.some((a) => a.payTo === "0x496bbc96b4859ad9824849f0de8a23a28ff73a3c")).toBe(false);
      expect(
        decodedPr.accepts.some((a) => a.network === "eip155:196" && a.asset === "0x779Ded0c9e1022225f8E0630b35a9b54bE713736")
      ).toBe(true);

      // 2b. Fresh PaymentIntent (mode: "deposit") on /api/mpp/pack ($0.01 micro + $29 pro) & fail-closed on Stripe error
      mockDepositPiShouldFail = true;
      const rMicroFailClosed = await worker.fetch(new Request("https://holosol.xyz/api/mpp/pack?pack=micro"), stripeEnv);
      expect(rMicroFailClosed.status).toBe(503);
      expect(rMicroFailClosed.headers.get("www-authenticate")).toBeNull();
      const failBody = await rMicroFailClosed.text();
      expect(failBody).not.toContain("FwsFqzjW");
      expect(failBody).not.toContain("0x496bbc96");

      mockDepositPiShouldFail = false;
      const rMicro402 = await worker.fetch(new Request("https://holosol.xyz/api/mpp/pack?pack=micro"), stripeEnv);
      expect(rMicro402.status).toBe(402);
      const microWww = rMicro402.headers.get("www-authenticate") ?? "";
      // #1260: Small packs (< $5) MUST order Base FIRST, Tempo SECOND, and OMIT Solana (no ~0.00204 SOL ATA rent surprise!)
      expect(microWww).toContain('method="base"');
      expect(microWww).toContain('method="tempo"');
      expect(microWww.indexOf('method="base"')).toBeLessThan(microWww.indexOf('method="tempo"'));
      expect(microWww).not.toContain('method="solana"');
      expect(microWww).not.toContain("FwsFqzjW");
      const mMicro = microWww.match(/Payment id="([^"]+)", realm="([^"]+)", method="base", intent="([^"]+)", expires="([^"]+)", description="[^"]*", request="([^"]+)"/);
      expect(mMicro).toBeTruthy();
      const microCred = btoa(
        JSON.stringify({
          challenge: { id: mMicro![1], realm: mMicro![2], method: "base", intent: mMicro![3], expires: mMicro![4], request: mMicro![5] },
          payload: { txHash: "0xpending" },
        })
      ).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      // Before PaymentIntent succeeds -> MUST fail closed 402!
      mockDepositPiSucceeded = false;
      const rMicroPending = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Payment ${microCred}` },
          body: JSON.stringify({ packId: "micro" }),
        }),
        stripeEnv
      );
      expect(rMicroPending.status).toBe(402);
      // After PaymentIntent succeeds -> even with tampered ?pack=scale&credits=1980000, MUST mint strictly 200 cr ($0.01)!
      mockDepositPiSucceeded = true;
      const rMicroPaid = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack?pack=scale&credits=1980000", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Payment ${microCred}` },
          body: JSON.stringify({ packId: "scale", credits: 1980000 }),
        }),
        stripeEnv
      );
      expect(rMicroPaid.status).toBe(200);
      expect(rMicroPaid.headers.get("payment-receipt")).toBeTruthy();
      const jMicroPaid = (await rMicroPaid.json()) as { ok: boolean; sessionToken: string; creditsGranted: number; packId: string };
      expect(jMicroPaid.ok).toBe(true);
      expect(jMicroPaid.creditsGranted).toBe(200);
      expect(jMicroPaid.packId).toBe("micro");

      // Forged Authorization: Payment MUST fail closed 402!
      const rForgedMpp = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Payment garbage_not_valid" },
          body: JSON.stringify({ packId: "pro" }),
        }),
        stripeEnv
      );
      expect(rForgedMpp.status).toBe(402);

      // Pro pack SPT flow
      const rMppPack402 = await worker.fetch(new Request("https://holosol.xyz/api/mpp/pack?pack=pro"), stripeEnv);
      expect(rMppPack402.status).toBe(402);
      const mppWww = rMppPack402.headers.get("www-authenticate") ?? "";
      expect(mppWww).toContain('method="stripe"');
      expect(mppWww).toContain('method="solana"');

      // Extract stripe challenge & pay via Authorization: Payment <b64url>
      const mStripe = mppWww.match(/Payment id="([^"]+)", realm="([^"]+)", method="stripe", intent="([^"]+)", expires="([^"]+)", description="[^"]*", request="([^"]+)"/);
      expect(mStripe).toBeTruthy();
      const mppCred = btoa(
        JSON.stringify({
          challenge: { id: mStripe![1], realm: mStripe![2], method: "stripe", intent: mStripe![3], expires: mStripe![4], request: mStripe![5] },
          payload: { spt: "spt_test_1234567890abcdef" },
        })
      ).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const rMppPaid = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Payment ${mppCred}` },
          body: JSON.stringify({ packId: "pro" }),
        }),
        stripeEnv
      );
      expect(rMppPaid.status).toBe(200);
      expect(rMppPaid.headers.get("payment-receipt")).toBeTruthy();
      const jMppPaid = (await rMppPaid.json()) as { ok: boolean; sessionToken: string; creditsGranted: number };
      expect(jMppPaid.ok).toBe(true);
      expect(jMppPaid.sessionToken.startsWith("hs_")).toBe(true);
      expect(jMppPaid.creditsGranted).toBe(580000);

      // 3. UCP /.well-known/ucp + Self-Hosted ACP 2026-04-17 lifecycle
      const rUcp = await worker.fetch(new Request("https://holosol.xyz/.well-known/ucp"), stripeEnv);
      expect(rUcp.status).toBe(200);
      const jUcp = (await rUcp.json()) as { ucp: { version: string }; payment: { handlers: Array<{ name: string; config: { business_profile: string; environment: string } }> } };
      expect(jUcp.ucp.version).toBe("2026-08-25");
      expect(jUcp.payment.handlers[0].name).toBe("com.stripe.payments");
      expect(jUcp.payment.handlers[0].config.business_profile).toBe("profile_61VvncYWLaGrajRu3A6VvncX1ESQqwZXWbNCPSBBgSWm");
      expect(jUcp.payment.handlers[0].config.environment).toBe("livemode");

      const rAcpBad = await worker.fetch(
        new Request("https://holosol.xyz/acp/checkout_sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ items: [{ id: "nonexistent_acp_pack", quantity: 1 }] }),
        }),
        stripeEnv
      );
      expect(rAcpBad.status).toBe(400);

      const rAcpCreate = await worker.fetch(
        new Request("https://holosol.xyz/acp/checkout_sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ items: [{ id: "pro", quantity: 1 }] }),
        }),
        stripeEnv
      );
      expect(rAcpCreate.status).toBe(201);
      expect(rAcpCreate.headers.get("api-version")).toBe("2026-04-17");
      const jAcp = (await rAcpCreate.json()) as { id: string; status: string };
      expect(jAcp.status).toBe("ready_for_payment");
      const rAcpComplete = await worker.fetch(
        new Request(`https://holosol.xyz/acp/checkout_sessions/${jAcp.id}/complete`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ payment_data: { token: "spt_test_acp_999999999" } }),
        }),
        stripeEnv
      );
      expect(rAcpComplete.status).toBe(200);
      const jAcpDone = (await rAcpComplete.json()) as { status: string; order: { fulfillment: { sessionToken: string; rpcUrl: string } } };
      expect(jAcpDone.status).toBe("completed");
      expect(jAcpDone.order.fulfillment.sessionToken.startsWith("hs_")).toBe(true);

      // 4. OpenRPC v1.4.1 free rpc.discover on /rpc & /evm/base + /.well-known/openrpc.json
      const rDiscSol = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "rpc.discover", params: [] }),
        }),
        stripeEnv
      );
      expect(rDiscSol.status).toBe(200);
      const jDiscSol = (await rDiscSol.json()) as { result: { openrpc: string; methods: unknown[] } };
      expect(jDiscSol.result.openrpc).toBe("1.4.1");
      expect(jDiscSol.result.methods.length).toBeGreaterThanOrEqual(10);

      const rDiscEvm = await worker.fetch(
        new Request("https://holosol.xyz/evm/base", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "rpc.discover", params: [] }),
        }),
        stripeEnv
      );
      expect(rDiscEvm.status).toBe(200);
      const jDiscEvm = (await rDiscEvm.json()) as { result: { openrpc: string } };
      expect(jDiscEvm.result.openrpc).toBe("1.4.1");

      const rOpenRpc = await worker.fetch(new Request("https://holosol.xyz/.well-known/openrpc.json"), stripeEnv);
      expect(rOpenRpc.status).toBe(200);
      expect(((await rOpenRpc.json()) as { openrpc: string }).openrpc).toBe("1.4.1");

      // 5. MCP 2026-07-28 + 12/12 tool titles + SEP-1865 MCP Apps + Server Cards
      const rMcpInit = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "mcp-protocol-version": "2026-07-28" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28" } }),
        }),
        stripeEnv
      );
      expect(rMcpInit.status).toBe(200);
      expect(rMcpInit.headers.get("mcp-protocol-version")).toBe("2026-07-28");
      const jMcpInit = (await rMcpInit.json()) as { result: { protocolVersion: string } };
      expect(jMcpInit.result.protocolVersion).toBe("2026-07-28");

      const rMcpList = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
        stripeEnv
      );
      const jMcpList = (await rMcpList.json()) as { result: { tools: Array<{ name: string; title?: string; _meta?: { ui?: { resourceUri?: string }; "openai/outputTemplate"?: string } }> } };
      expect(jMcpList.result.tools.length).toBe(12);
      expect(jMcpList.result.tools.every((t) => typeof t.title === "string" && t.title.trim().length > 0)).toBe(true);
      const pricingTool = jMcpList.result.tools.find((t) => t.name === "holosol_pricing")!;
      expect(pricingTool._meta?.ui?.resourceUri).toBe("ui://holosol/pricing-checkout");
      expect(pricingTool._meta?.["openai/outputTemplate"]).toBe("ui://holosol/pricing-checkout");

      const rResRead = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://holosol/pricing-checkout" } }),
        }),
        stripeEnv
      );
      expect(rResRead.status).toBe(200);
      const jResRead = (await rResRead.json()) as { result: { contents: Array<{ mimeType: string; text: string }> } };
      expect(jResRead.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
      expect(jResRead.result.contents[0].text).toContain("/api/stripe/checkout");

      const rSc = await worker.fetch(new Request("https://holosol.xyz/mcp/server-card"), stripeEnv);
      expect(rSc.status).toBe(200);
      expect(rSc.headers.get("content-type")).toContain("application/mcp-server-card+json");
      const rAiCat = await worker.fetch(new Request("https://holosol.xyz/.well-known/ai-catalog.json"), stripeEnv);
      expect(rAiCat.status).toBe(200);
      expect(rAiCat.headers.get("content-type")).toContain("application/ai-catalog+json");

      // 6. A2A v1.0.1 + v0.3.0 dual compat & canonical a2a-x402 URIs
      const rCard = await worker.fetch(new Request("https://holosol.xyz/.well-known/agent-card.json"), stripeEnv);
      const jCard = (await rCard.json()) as { supportedInterfaces: Array<{ protocolVersion: string }>; capabilities: { extensions: Array<{ uri: string }> } };
      expect(jCard.supportedInterfaces.some((i) => i.protocolVersion === "1.0")).toBe(true);
      expect(jCard.capabilities.extensions.some((e) => e.uri === "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2")).toBe(true);
      expect(jCard.capabilities.extensions.some((e) => e.uri === "https://github.com/google-a2a/a2a-x402/v0.1")).toBe(true);

      const rA2aV1 = await worker.fetch(
        new Request("https://holosol.xyz/a2a", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "a2a-version": "1.0",
            "x-a2a-extensions": "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { parts: [{ kind: "text", text: "pricing" }] } } }),
        }),
        stripeEnv
      );
      expect(rA2aV1.status).toBe(200);
      expect(rA2aV1.headers.get("a2a-version")).toBe("1.0");
      expect(rA2aV1.headers.get("x-a2a-extensions")).toBe("https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2");
      const jA2aV1 = (await rA2aV1.json()) as { result: { task: { id: string; status: { state: string } } } };
      expect(jA2aV1.result.task.status.state).toBe("TASK_STATE_COMPLETED");

      // 7. Web Readiness: api-catalog, agent-skills + sha256, did.json, agent-registration.json, pricing markdown, robots Content-Signal, WebMCP + JSON-LD + Cursor/VS Code
      const rCat = await worker.fetch(new Request("https://holosol.xyz/.well-known/api-catalog"), stripeEnv);
      expect(rCat.status).toBe(200);
      expect(rCat.headers.get("content-type")).toContain("application/linkset+json");

      const rSkillsIdx = await worker.fetch(new Request("https://holosol.xyz/.well-known/agent-skills/index.json"), stripeEnv);
      expect(rSkillsIdx.status).toBe(200);
      const jSkills = (await rSkillsIdx.json()) as { $schema: string; skills: Array<{ url: string; digest: string }> };
      expect(jSkills.$schema).toContain("0.2.0");
      const rSkillMd = await worker.fetch(new Request(jSkills.skills[0].url), stripeEnv);
      expect(rSkillMd.status).toBe(200);
      expect(jSkills.skills[0].digest).toMatch(/^sha256:[0-9a-f]{64}$/);

      const rDid = await worker.fetch(new Request("https://holosol.xyz/.well-known/did.json"), stripeEnv);
      expect(rDid.status).toBe(200);
      expect(rDid.headers.get("content-type")).toContain("application/did+json");
      expect(((await rDid.json()) as { id: string }).id).toBe("did:web:holosol.xyz");

      const rReg = await worker.fetch(new Request("https://holosol.xyz/.well-known/agent-registration.json"), stripeEnv);
      expect(rReg.status).toBe(200);
      expect(((await rReg.json()) as { type: string; x402Support: boolean }).type).toContain("eip-8004#registration-v1");

      const rPricingMd = await worker.fetch(
        new Request("https://holosol.xyz/pricing", { headers: { accept: "text/markdown" } }),
        stripeEnv
      );
      expect(rPricingMd.status).toBe(200);
      expect(rPricingMd.headers.get("content-type")).toContain("text/markdown");
      expect(rPricingMd.headers.get("x-markdown-tokens")).toBeTruthy();
      expect(rPricingMd.headers.get("content-signal")).toContain("ai-input=yes");
      expect(rPricingMd.headers.get("content-usage")).toContain("ai-input=y");

      const rRobots = await worker.fetch(new Request("https://holosol.xyz/robots.txt"), stripeEnv);
      expect(await rRobots.text()).toContain("Content-Signal: search=yes, ai-input=yes, ai-train=yes");

      const rHtml = await worker.fetch(new Request("https://holosol.xyz/pricing", { headers: { accept: "text/html" } }), stripeEnv);
      const htmlTxt = await rHtml.text();
      expect(htmlTxt).toContain('id="buy-stripe-key-btn"');
      expect(htmlTxt).toContain('toolname="holosol_buy_api_key"');
      expect(htmlTxt).toContain("application/ld+json");
      expect(htmlTxt).toContain("cursor://anysphere.cursor-deeplink/mcp/install");
      expect(htmlTxt).toContain("vscode:mcp/install");
      expect(htmlTxt).toContain("registerTool");
      expect(htmlTxt).toContain("/api/mpp/pack");

      // #1273 MPP discovery unlock verified across all 6 surfaces (0 static cda_*)
      const [rLlms, rLlmsFull, rOapi, rPricingJson] = await Promise.all([
        worker.fetch(new Request("https://holosol.xyz/llms.txt"), stripeEnv),
        worker.fetch(new Request("https://holosol.xyz/llms-full.txt"), stripeEnv),
        worker.fetch(new Request("https://holosol.xyz/openapi.json"), stripeEnv),
        worker.fetch(new Request("https://holosol.xyz/pricing", { headers: { accept: "application/json" } }), stripeEnv),
      ]);
      const llmsTxt = await rLlms.text();
      const llmsFullTxt = await rLlmsFull.text();
      const oapiTxt = await rOapi.text();
      const pJsonTxt = await rPricingJson.text();
      for (const doc of [llmsTxt, llmsFullTxt, oapiTxt, pJsonTxt, htmlTxt]) {
        expect(doc).toContain("/api/mpp/pack");
        expect(doc).not.toContain("0x496bbc96");
        expect(doc).not.toContain("FwsFqzjW");
        expect(doc).not.toContain("0xe0cbfe");
      }
      expect(JSON.parse(oapiTxt).paths["/api/mpp/pack"].post["x-payment-info"].protocols).toContain("mpp");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("#1255 + #1256 Stripe flood guards (open-intent reuse, delete-on-settle, 429 limits, session bypass, cron cancel) & local PAYMENT-SIGNATURE pre-flight (0 PayAI calls)", async () => {
    resetMppFloodStateForTest();
    const kvStore = new Map<string, string>();
    const kvMock = {
      get: async (k: string) => kvStore.get(k) ?? null,
      put: async (k: string, v: string) => {
        kvStore.set(k, v);
      },
      delete: async (k: string) => {
        kvStore.delete(k);
      },
    };
    const envHard: GatewayEnv = {
      ...TEST_ENV,
      HOLOSOL_TELEMETRY_KV: kvMock,
      STRIPE_SECRET_KEY: "rk_test_mock_flood_guard_123456",
      MPP_SECRET_KEY: "mpp_test_secret_hmac_key_flood_123",
      STRIPE_PROFILE_ID: "profile_61VvncYWLaGrajRu3A6VvncX1ESQqwZXWbNCPSBBgSWm",
    };

    const origFetch = globalThis.fetch;
    const createdPis: string[] = [];
    const canceledPis: string[] = [];
    const createdCheckoutBodies: string[] = [];
    let outboundVerifyCalls = 0;
    const settledSet = new Set<string>();
    const processingSet = new Set<string>();

    const piAmounts = new Map<string, number>();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/verify")) {
        outboundVerifyCalls += 1;
        return Response.json({ isValid: false, invalidReason: "should_not_have_been_called" }, { status: 200 });
      }
      if (url === "https://api.stripe.com/v1/checkout/sessions" && init?.method === "POST") {
        createdCheckoutBodies.push(String(init.body ?? ""));
        return Response.json({
          id: `cs_test_rl_${createdCheckoutBodies.length}`,
          url: `https://checkout.stripe.com/c/pay/cs_test_rl_${createdCheckoutBodies.length}`,
        });
      }
      if (url === "https://api.stripe.com/v1/payment_intents" && init?.method === "POST") {
        const piId = `pi_flood_${createdPis.length + 1}`;
        createdPis.push(piId);
        const bodyStr = String(init.body ?? "");
        const mAmt = bodyStr.match(/(?:^|&)amount=(\d+)/);
        const amtCents = mAmt ? Number(mAmt[1]) : 1;
        piAmounts.set(piId, amtCents);
        return Response.json({
          id: piId,
          status: "requires_action",
          amount: amtCents,
          currency: "usd",
          next_action: {
            type: "crypto_display_details",
            crypto_display_details: {
              expires_at: Math.floor(Date.now() / 1000) + 900,
              deposit_addresses: {
                base: { address: `0x${String(createdPis.length).padStart(40, "a")}` },
                tempo: { address: `0x${String(createdPis.length).padStart(40, "b")}` },
                solana: { address: `FreshSolAddr${createdPis.length}111111111111111111111111111` },
              },
            },
          },
        });
      }
      const getMatch = url.match(/^https:\/\/api\.stripe\.com\/v1\/payment_intents\/(pi_flood_\d+)$/);
      if (getMatch && (!init?.method || init.method === "GET")) {
        const piId = getMatch[1];
        const isPaid = settledSet.has(piId);
        const isProc = processingSet.has(piId);
        const amtCents = piAmounts.get(piId) ?? 1;
        return Response.json({
          id: piId,
          status: isPaid ? "succeeded" : isProc ? "processing" : "requires_action",
          amount: amtCents,
          amount_received: isPaid ? amtCents : 0,
          currency: "usd",
        });
      }
      const cancelMatch = url.match(/^https:\/\/api\.stripe\.com\/v1\/payment_intents\/(pi_flood_\d+)\/cancel$/);
      if (cancelMatch && init?.method === "POST") {
        canceledPis.push(cancelMatch[1]);
        return Response.json({ id: cancelMatch[1], status: "canceled" });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    try {
      // 1. Open-intent reuse per (ip, pack): 2nd unpaid call reuses pi_flood_1 with 0 new Stripe PI calls!
      const rOpen1 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envHard
      );
      expect(rOpen1.status).toBe(402);
      const jOpen1 = (await rOpen1.json()) as { paymentIntentId: string };
      expect(jOpen1.paymentIntentId).toBe("pi_flood_1");
      expect(createdPis.length).toBe(1);

      const rOpen2 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envHard
      );
      expect(rOpen2.status).toBe(402);
      expect(rOpen2.headers.get("x-mpp-intent-reused")).toBe("1");
      const jOpen2 = (await rOpen2.json()) as { paymentIntentId: string };
      expect(jOpen2.paymentIntentId).toBe("pi_flood_1");
      expect(createdPis.length).toBe(1);

      // 2. Delete-on-settle: paying pi_flood_1 clears mpp_open so payment #2 gets a fresh pi_flood_2 immediately!
      const www1 = rOpen1.headers.get("www-authenticate") ?? "";
      const m1 = www1.match(/Payment id="([^"]+)", realm="([^"]+)", method="base", intent="([^"]+)", expires="([^"]+)", description="[^"]*", request="([^"]+)"/);
      expect(m1).toBeTruthy();
      const cred1 = btoa(
        JSON.stringify({
          challenge: { id: m1![1], realm: m1![2], method: "base", intent: m1![3], expires: m1![4], request: m1![5] },
          payload: { txHash: "0xpaid1" },
        })
      ).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      settledSet.add("pi_flood_1");
      const rSettle1 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.10",
            authorization: `Payment ${cred1}`,
          },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envHard
      );
      expect(rSettle1.status).toBe(200);
      const jSettle1 = (await rSettle1.json()) as {
        ok: boolean;
        sessionToken: string;
        creditsGranted: number;
        receipt: { method: string; currency: string };
      };
      expect(jSettle1.ok).toBe(true);
      expect(jSettle1.creditsGranted).toBe(200);
      // #1264: Base MPP receipt MUST emit Base USDC contract address (NOT Solana USDC mint!)
      expect(jSettle1.receipt.method).toBe("base");
      expect(jSettle1.receipt.currency).toBe("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
      const liveSessionTok = jSettle1.sessionToken;

      const rFresh2 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envHard
      );
      expect(rFresh2.status).toBe(402);
      expect(rFresh2.headers.get("x-mpp-intent-reused")).toBeNull();
      const jFresh2 = (await rFresh2.json()) as { paymentIntentId: string; deposits: Array<{ address: string }> };
      expect(jFresh2.paymentIntentId).toBe("pi_flood_2");
      expect(createdPis.length).toBe(2);

      // 2b. P0 #1268: Simulate Cloudflare KV eventual-consistency delete lag (~60s)!
      // Keep stale mpp_open_v2 entry in KV for pi_flood_2 while Stripe LIVE reports status="processing",
      // then again with status="succeeded": MUST refuse reuse and create BRAND-NEW PIs with distinct deposit addresses!
      processingSet.add("pi_flood_2");
      const rStaleProc = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envHard
      );
      expect(rStaleProc.status).toBe(402);
      expect(rStaleProc.headers.get("x-mpp-intent-reused")).toBeNull();
      const jStaleProc = (await rStaleProc.json()) as { paymentIntentId: string; deposits: Array<{ address: string }> };
      expect(jStaleProc.paymentIntentId).toBe("pi_flood_3");
      expect(jStaleProc.deposits[0].address).not.toBe(jFresh2.deposits[0].address);

      // Now simulate pi_flood_3 transitioning to status="succeeded" on Stripe while KV open cache is still stale!
      settledSet.add("pi_flood_3");
      const rStaleSucc = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envHard
      );
      expect(rStaleSucc.status).toBe(402);
      expect(rStaleSucc.headers.get("x-mpp-intent-reused")).toBeNull();
      const jStaleSucc = (await rStaleSucc.json()) as { paymentIntentId: string; deposits: Array<{ address: string }> };
      expect(jStaleSucc.paymentIntentId).toBe("pi_flood_4");
      expect(jStaleSucc.deposits[0].address).not.toBe(jStaleProc.deposits[0].address);

      // 3. Per-IP MPP rate limit (3 / 15m): 3 packs from same IP succeed, 4th distinct pack returns 429 + Retry-After!
      let lastRlWww = "";
      let lastRlPi = "";
      for (const pk of ["try", "starter", "pro"]) {
        const r = await worker.fetch(
          new Request("https://holosol.xyz/api/mpp/pack", {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.99" },
            body: JSON.stringify({ pack: pk }),
          }),
          envHard
        );
        expect(r.status).toBe(402);
        lastRlWww = r.headers.get("www-authenticate") ?? "";
        lastRlPi = ((await r.json()) as { paymentIntentId: string }).paymentIntentId;
      }
      const rMpp429 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.99" },
          body: JSON.stringify({ pack: "scale" }),
        }),
        envHard
      );
      expect(rMpp429.status).toBe(429);
      expect(Number(rMpp429.headers.get("retry-after"))).toBeGreaterThan(0);

      // 3b. #1264: Settling an intent on a rate-limited IP resets its unpaid RL counter so consecutive payment works!
      const mRl = lastRlWww.match(/Payment id="([^"]+)", realm="([^"]+)", method="base", intent="([^"]+)", expires="([^"]+)", description="[^"]*", request="([^"]+)"/);
      expect(mRl).toBeTruthy();
      const credRl = btoa(
        JSON.stringify({
          challenge: { id: mRl![1], realm: mRl![2], method: "base", intent: mRl![3], expires: mRl![4], request: mRl![5] },
          payload: { txHash: "0xpaid_rl_reset" },
        })
      ).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      settledSet.add(lastRlPi);
      const rRlSettled = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.99",
            authorization: `Payment ${credRl}`,
          },
          body: JSON.stringify({ pack: "pro" }),
        }),
        envHard
      );
      expect(rRlSettled.status).toBe(200);
      // Immediately after settling 1 PI, IP unpaid count decrements by ONLY 1 (3 -> 2, NOT 0!):
      // 1 new unpaid PI succeeds (count: 2 -> 3), and a 2nd unpaid PI MUST hit 429 (#1270)!
      const rAfterSettle1 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.99" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envHard
      );
      expect(rAfterSettle1.status).toBe(402);
      const rAfterSettle2 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.99" },
          body: JSON.stringify({ pack: "scale" }),
        }),
        envHard
      );
      expect(rAfterSettle2.status).toBe(429);

      // 4. Valid existing Holosol session key cleanly bypasses anonymous MPP rate limit (#1256)!
      for (const pk of ["try", "starter", "pro"]) {
        await worker.fetch(
          new Request("https://holosol.xyz/api/mpp/pack", {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.88" },
            body: JSON.stringify({ pack: pk }),
          }),
          envHard
        );
      }
      const rMppBypass = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.88",
            "x-holosol-session": liveSessionTok,
          },
          body: JSON.stringify({ pack: "scale" }),
        }),
        envHard
      );
      expect(rMppBypass.status).toBe(402);

      // 5. Stripe Checkout per-IP rate limit (6 / 15m, expires_at = now + 1815, ZERO global lockout, session bypass)
      for (let i = 0; i < 6; i++) {
        const r = await worker.fetch(
          new Request("https://holosol.xyz/api/stripe/checkout", {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.5" },
            body: JSON.stringify({ packId: "try" }),
          }),
          envHard
        );
        expect(r.status).toBe(200);
      }
      expect(createdCheckoutBodies[0]).toContain("expires_at=");
      const expMatch = createdCheckoutBodies[0].match(/expires_at=(\d+)/);
      const expUnix = Number(expMatch?.[1] ?? 0);
      const nowUnix = Math.floor(Date.now() / 1000);
      expect(expUnix - nowUnix).toBeGreaterThanOrEqual(1800);
      expect(expUnix - nowUnix).toBeLessThanOrEqual(1820);

      const rCs429 = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/checkout", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.5" },
          body: JSON.stringify({ packId: "try" }),
        }),
        envHard
      );
      expect(rCs429.status).toBe(429);
      expect(Number(rCs429.headers.get("retry-after"))).toBeGreaterThan(0);

      const rCsOtherIp = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/checkout", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.6" },
          body: JSON.stringify({ packId: "try" }),
        }),
        envHard
      );
      expect(rCsOtherIp.status).toBe(200);

      const rCsBypass = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/checkout", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.5",
            "x-holosol-session": liveSessionTok,
          },
          body: JSON.stringify({ packId: "try" }),
        }),
        envHard
      );
      expect(rCsBypass.status).toBe(200);

      // 6. Cron cancelExpiredUnpaidMppIntents cancels expired (>30m) unpaid PIs and skips settled pi_flood_1!
      const cronRes = await cancelExpiredUnpaidMppIntents(envHard, Date.now() + 31 * 60_000);
      expect(cronRes.canceled).toBeGreaterThanOrEqual(4);
      expect(canceledPis).not.toContain("pi_flood_1");
      expect(canceledPis).toContain("pi_flood_2");

      // 7. Local PAYMENT-SIGNATURE pre-flight rejects ALL malformed/mismatched payloads with 0 outbound PayAI /verify calls!
      const baseReq = {
        scheme: "exact",
        network: "eip155:8453",
        amount: "100",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: TEST_ENV.TREASURY_EVM!,
      };
      const solReq = {
        scheme: "exact",
        network: SOLANA_MAINNET_CAIP2,
        amount: "100",
        asset: USDC_MAINNET_MINT,
        payTo: TEST_ENV.TREASURY_SOL,
      };
      expect(validatePaymentPayloadLocally({ x402Version: 2, accepted: baseReq, payload: {} }, baseReq).ok).toBe(false);
      expect(
        validatePaymentPayloadLocally(
          { x402Version: 2, accepted: { ...baseReq, payTo: "0x000000000000000000000000000000000000dEaD" }, payload: { authorization: { from: "0x1111111111111111111111111111111111111111" }, signature: "0x" + "ab".repeat(65) } },
          baseReq
        ).ok
      ).toBe(false);
      expect(
        validatePaymentPayloadLocally(
          { x402Version: 2, accepted: baseReq, payload: { authorization: { from: "0x1111111111111111111111111111111111111111" }, signature: "not-hex-sig" } },
          baseReq
        ).ok
      ).toBe(false);
      expect(
        validatePaymentPayloadLocally(
          { x402Version: 2, accepted: solReq, payload: { transaction: "!!!not-base64-or-base58!!!" } },
          solReq
        ).ok
      ).toBe(false);

      outboundVerifyCalls = 0;
      const forgedHeaders = [
        "!!!not-base64!!!",
        btoa("{broken json"),
        btoa(JSON.stringify({ x402Version: 2, accepted: baseReq, payload: {} })),
        btoa(JSON.stringify({ x402Version: 2, accepted: { ...baseReq, payTo: "0x000000000000000000000000000000000000dEaD" }, payload: { authorization: { from: "0x1111111111111111111111111111111111111111" }, signature: "0x" + "ab".repeat(65) } })),
        btoa(JSON.stringify({ x402Version: 2, accepted: baseReq, payload: { authorization: { from: "0x1111111111111111111111111111111111111111" }, signature: "0xshort" } })),
        btoa(JSON.stringify({ x402Version: 2, accepted: solReq, payload: { transaction: "too_short" } })),
      ];
      for (const badSig of forgedHeaders) {
        const rBad = await worker.fetch(
          new Request("https://holosol.xyz/rpc", {
            method: "POST",
            headers: { "content-type": "application/json", [HEADER_PAYMENT_SIGNATURE]: badSig },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
          }),
          envHard
        );
        expect(rBad.status).toBe(402);
        expect(rBad.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull();
      }
      expect(outboundVerifyCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      resetMppFloodStateForTest();
    }
  });

  test("#1283 + #1284 + #1306 Free starter trial keys (/api/trial-key + 402 auto-mint + strict funnel/PAYMENT-RESPONSE hygiene), /privacy & 12/12 MCP tool annotations", async () => {
    resetTrialKeyStateForTest();
    const kvStore = new Map<string, string>();
    const kvTtls = new Map<string, number>();
    const kv = {
      async get(key: string) {
        return kvStore.get(key) ?? null;
      },
      async put(key: string, value: string, opts?: { expirationTtl?: number }) {
        kvStore.set(key, value);
        if (opts?.expirationTtl) kvTtls.set(key, opts.expirationTtl);
      },
      async delete(key: string) {
        kvStore.delete(key);
      },
    };
    const envTrial: GatewayEnv = {
      ...TEST_ENV,
      STRIPE_SECRET_KEY: "sk_test_trial_conv_mock",
      HOLOSOL_TELEMETRY_KV: kv,
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.stripe.com/v1/checkout/sessions/cs_test_trialconv1")) {
        return Response.json({
          id: "cs_test_trialconv1",
          payment_status: "paid",
          status: "complete",
          livemode: false,
          amount_total: 100,
          currency: "usd",
          metadata: { packId: "try" },
          customer_details: { email: "buyer@example.test" },
        });
      }
      if (url.includes("helius.test") || url.includes("chi1.holosol.xyz") || url.includes("lt1.holosol.xyz")) {
        return Response.json({ jsonrpc: "2.0", id: 1, result: 333444555 });
      }
      if (url.includes("base-rpc") || url.includes("/evm/base")) {
        return Response.json({ jsonrpc: "2.0", id: 1, result: "0x123456" });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    try {
      // 1. GET /api/trial-key docs
      const rDocs = await worker.fetch(new Request("https://holosol.xyz/api/trial-key"), envTrial);
      expect(rDocs.status).toBe(200);
      const jDocs = (await rDocs.json()) as { ok: boolean; credits: number; standardCalls: number; ttlSecs: number; globalHourlyCap: number };
      expect(jDocs.ok).toBe(true);
      expect(jDocs.credits).toBe(100);
      expect(jDocs.standardCalls).toBe(50);
      expect(jDocs.ttlSecs).toBe(86_400);
      expect(jDocs.globalHourlyCap).toBe(100);

      // 2. Crawler, link-preview, and scanner UAs rejected with 403 on POST /api/trial-key
      for (const badUa of [
        "WhatsApp/2.23.20.0",
        "Googlebot/2.1",
        "Discordbot/2.0",
        "Twitterbot/1.0",
        "FacebookExternalHit/1.1",
        "x402scan-crawler/1.0",
        "holosol-combos/1 (stacc-fleet)",
      ]) {
        const rBot = await worker.fetch(
          new Request("https://holosol.xyz/api/trial-key", {
            method: "POST",
            headers: { "user-agent": badUa, "cf-connecting-ip": "198.51.100.200" },
          }),
          envTrial
        );
        expect(rBot.status).toBe(403);
      }

      // 3. Mint once per IP per 24h (idempotent reuse, zero amplification)
      const rMint1 = await worker.fetch(
        new Request("https://holosol.xyz/api/trial-key", {
          method: "POST",
          headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.201" },
        }),
        envTrial
      );
      expect(rMint1.status).toBe(200);
      const jMint1 = (await rMint1.json()) as {
        ok: boolean;
        idempotent: boolean;
        trialKey: string;
        sessionUrl: string;
        rpcUrl: string;
        evmUrls: Record<string, string>;
        credits: number;
        creditsRemaining: number;
        standardCalls: number;
        upgradeUrl: string;
        mppUrl: string;
      };
      expect(jMint1.ok).toBe(true);
      expect(jMint1.idempotent).toBe(false);
      expect(jMint1.trialKey).toMatch(/^hs_trial_[0-9a-f]{24}$/);
      expect(jMint1.credits).toBe(100);
      expect(jMint1.creditsRemaining).toBe(100);
      expect(jMint1.standardCalls).toBe(50);
      expect(jMint1.sessionUrl).toBe(`https://holosol.xyz/s/${jMint1.trialKey}`);
      expect(jMint1.evmUrls.base).toBe(`https://holosol.xyz/s/${jMint1.trialKey}/evm/base`);
      expect(jMint1.upgradeUrl).toBe("https://holosol.xyz/pricing");
      expect(jMint1.mppUrl).toBe("https://holosol.xyz/api/mpp/pack");
      // Trial session KV TTL must be <= 24h (86400s), never 365d
      expect(kvTtls.get(`session:${jMint1.trialKey}`)).toBeLessThanOrEqual(86_400);

      const rMint2 = await worker.fetch(
        new Request("https://holosol.xyz/api/trial-key", {
          method: "POST",
          headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.201" },
        }),
        envTrial
      );
      expect(rMint2.status).toBe(200);
      const jMint2 = (await rMint2.json()) as { idempotent: boolean; trialKey: string; creditsRemaining: number };
      expect(jMint2.idempotent).toBe(true);
      expect(jMint2.trialKey).toBe(jMint1.trialKey);
      expect(jMint2.creditsRemaining).toBe(100);

      // 4. Unpaid POST /rpc & /evm/base stay STRICTLY HTTP 402 with @x402 header==body accepts.
      // Passive 402s NEVER auto-mint a new trial key (zero KV burn / zero sybil metric inflation);
      // they return static claimUrl for fresh IPs and only surface sessionUrl if that IP already opted in via POST /api/trial-key.
      const r402Fresh = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.202" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
        }),
        envTrial
      );
      expect(r402Fresh.status).toBe(402);
      expect(r402Fresh.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull();
      const prHdrRaw = r402Fresh.headers.get(HEADER_PAYMENT_REQUIRED) ?? "";
      expect(prHdrRaw.length).toBeGreaterThan(100);
      expect(prHdrRaw.length).toBeLessThanOrEqual(8192);
      const prHdr = decodeHeaderJson(prHdrRaw) as { accepts: unknown[] };
      const j402Fresh = (await r402Fresh.json()) as {
        accepts: unknown[];
        freeTrialHeader: string;
        freeTrial: { credits: number; standardCalls: number; trialKey?: string; sessionUrl?: string; claimUrl: string; upgradeUrl: string; mppUrl: string };
      };
      expect(j402Fresh.accepts).toEqual(prHdr.accepts);
      expect(j402Fresh.freeTrialHeader).toBe("X-Holosol-Trial: 1");
      expect(j402Fresh.freeTrial.credits).toBe(100);
      expect(j402Fresh.freeTrial.standardCalls).toBe(50);
      expect(j402Fresh.freeTrial.trialKey).toBeUndefined();
      expect(j402Fresh.freeTrial.sessionUrl).toBeUndefined();
      expect(j402Fresh.freeTrial.claimUrl).toBe("https://holosol.xyz/api/trial-key");
      expect(r402Fresh.headers.get("x-holosol-trial-url")).toBe("https://holosol.xyz/api/trial-key");
      expect(r402Fresh.headers.get("x-holosol-trial-header")).toBe("X-Holosol-Trial: 1");

      // After explicit opt-in from IP 198.51.100.201 (minted above), subsequent 402s (including /evm/base) surface their existing trial key
      const r402Base = await worker.fetch(
        new Request("https://holosol.xyz/evm/base", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.201" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
        }),
        envTrial
      );
      expect(r402Base.status).toBe(402);
      const j402Base = (await r402Base.json()) as { freeTrial: { trialKey?: string; sessionUrl?: string } };
      expect(j402Base.freeTrial.trialKey).toBe(jMint1.trialKey);
      expect(j402Base.freeTrial.sessionUrl).toBe(`https://holosol.xyz/s/${jMint1.trialKey}/evm/base`);

      // Scanner / crawler 402 returns static claimUrl ONLY (does NOT auto-mint a trial key!)
      for (const scanUa of ["x402scan-crawler/1.0", "WhatsApp/2.23", "holosol-combos/1 (stacc-fleet)"]) {
        const r402Scan = await worker.fetch(
          new Request("https://holosol.xyz/rpc", {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": scanUa, "cf-connecting-ip": "198.51.100.203" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
          }),
          envTrial
        );
        expect(r402Scan.status).toBe(402);
        const jScan = (await r402Scan.json()) as { freeTrial: { sessionUrl?: string; claimUrl: string } };
        expect(jScan.freeTrial.sessionUrl).toBeUndefined();
        expect(jScan.freeTrial.claimUrl).toBe("https://holosol.xyz/api/trial-key");
        expect(r402Scan.headers.get("x-holosol-trial-url")).toBe("https://holosol.xyz/api/trial-key");
      }

      // 5. Execute real RPC call using hs_trial_* key: HTTP 200, debits 2 cr (98 remaining),
      // PAYMENT-RESPONSE=null, increments trial.trialCallsServed, NEVER increments settled_200!
      const rFunnelBefore = await worker.fetch(new Request("https://holosol.xyz/api/funnel"), envTrial);
      const jFunnelBefore = (await rFunnelBefore.json()) as {
        trial: { trialKeysIssued: number; trialCallsServed: number; trialConvertedToPaid: number };
        funnel: { external: { settled_200: number } };
      };
      const settledBefore = jFunnelBefore.funnel.external.settled_200;
      const trialCallsBefore = jFunnelBefore.trial.trialCallsServed;

      const rTrialRpc = await worker.fetch(
        new Request(jMint1.sessionUrl, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.201" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: ["11111111111111111111111111111111"] }),
        }),
        envTrial
      );
      expect(rTrialRpc.status).toBe(200);
      expect(rTrialRpc.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull();
      expect(rTrialRpc.headers.get("x-holosol-plane")).toBe("free-trial");
      expect(rTrialRpc.headers.get("x-holosol-trial-credits-remaining")).toBe("98");
      expect(rTrialRpc.headers.get("x-holosol-upgrade-url")).toBe("https://holosol.xyz/pricing");

      const rFunnelAfter = await worker.fetch(new Request("https://holosol.xyz/api/funnel"), envTrial);
      const jFunnelAfter = (await rFunnelAfter.json()) as {
        trial: { trialKeysIssued: number; trialCallsServed: number; trialConvertedToPaid: number };
        funnel: { external: { settled_200: number }; trial: { trialKeysIssued: number; trialCallsServed: number; trialConvertedToPaid: number } };
      };
      expect(jFunnelAfter.funnel.external.settled_200).toBe(settledBefore);
      // Only the 1 explicit POST /api/trial-key minted a key (passive 402s minted 0!)
      expect(jFunnelAfter.trial.trialKeysIssued).toBe(1);
      expect(jFunnelAfter.trial.trialCallsServed).toBe(trialCallsBefore + 1);
      expect(jFunnelAfter.funnel.trial).toEqual(jFunnelAfter.trial);

      // 6. Trial conversion tracking: Stripe claim from same IP records trialConvertedToPaid
      const rStripeConv = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_trialconv1", {
          headers: { "cf-connecting-ip": "198.51.100.201" },
        }),
        envTrial
      );
      expect(rStripeConv.status).toBe(200);
      const rFunnelConv = await worker.fetch(new Request("https://holosol.xyz/api/funnel"), envTrial);
      const jFunnelConv = (await rFunnelConv.json()) as { trial: { trialConvertedToPaid: number } };
      expect(jFunnelConv.trial.trialConvertedToPaid).toBeGreaterThanOrEqual(1);

      // 7. Global hourly circuit breaker
      const rtCap = createEdgeRuntime();
      resetTrialKeyStateForTest();
      const cap1 = await issueOrReuseTrialKey({
        request: new Request("https://holosol.xyz/api/trial-key", { headers: { "cf-connecting-ip": "198.51.100.1" } }),
        env: TEST_ENV,
        runtime: rtCap,
        globalHourlyCap: 2,
      });
      const cap2 = await issueOrReuseTrialKey({
        request: new Request("https://holosol.xyz/api/trial-key", { headers: { "cf-connecting-ip": "198.51.100.2" } }),
        env: TEST_ENV,
        runtime: rtCap,
        globalHourlyCap: 2,
      });
      const cap3 = await issueOrReuseTrialKey({
        request: new Request("https://holosol.xyz/api/trial-key", { headers: { "cf-connecting-ip": "198.51.100.3" } }),
        env: TEST_ENV,
        runtime: rtCap,
        globalHourlyCap: 2,
      });
      expect(cap1.ok).toBe(true);
      expect(cap2.ok).toBe(true);
      expect(cap3.ok).toBe(false);
      if (!cap3.ok) {
        expect(cap3.rateLimited).toBe(true);
        expect(cap3.retryAfterSecs).toBeGreaterThan(0);
      }

      // 7b. Anti-sybil: IPv6 /48 normalization collapses distinct /64 addresses into ONE key
      expect(normalizeTrialClientIp("2001:db8:abcd:0001::1")).toBe("2001:0db8:abcd::/48");
      expect(normalizeTrialClientIp("2001:db8:abcd:ffff::99")).toBe("2001:0db8:abcd::/48");
      expect(normalizeTrialClientIp("::ffff:198.51.100.7")).toBe("198.51.100.7");
      const rtSybil = createEdgeRuntime();
      resetTrialKeyStateForTest();
      const v6a = await issueOrReuseTrialKey({
        request: new Request("https://holosol.xyz/api/trial-key", { headers: { "cf-connecting-ip": "2001:db8:abcd:1::1" } }),
        env: TEST_ENV,
        runtime: rtSybil,
      });
      const v6b = await issueOrReuseTrialKey({
        request: new Request("https://holosol.xyz/api/trial-key", { headers: { "cf-connecting-ip": "2001:db8:abcd:ffff::42" } }),
        env: TEST_ENV,
        runtime: rtSybil,
      });
      expect(v6a.ok && v6b.ok && v6b.idempotent && v6b.trialKey === v6a.trialKey).toBe(true);

      // 7c. Anti-sybil: per-ASN hourly cap blocks multi-IP datacenter farms
      const reqWithAsn = (ip: string, asn: number) => {
        const r = new Request("https://holosol.xyz/api/trial-key", { headers: { "cf-connecting-ip": ip } });
        Object.defineProperty(r, "cf", { value: { asn } });
        return r;
      };
      const asn1 = await issueOrReuseTrialKey({ request: reqWithAsn("203.0.113.1", 14061), env: TEST_ENV, runtime: rtSybil, asnHourlyCap: 2 });
      const asn2 = await issueOrReuseTrialKey({ request: reqWithAsn("203.0.113.2", 14061), env: TEST_ENV, runtime: rtSybil, asnHourlyCap: 2 });
      const asn3 = await issueOrReuseTrialKey({ request: reqWithAsn("203.0.113.3", 14061), env: TEST_ENV, runtime: rtSybil, asnHourlyCap: 2 });
      expect(asn1.ok).toBe(true);
      expect(asn2.ok).toBe(true);
      expect(asn3.ok).toBe(false);

      // 7d. Anti-sybil: concurrent parallel burst through HolosolFunnelDO returns ONE single token (0 race double-mint)
      const doInst = new HolosolFunnelDO({ storage: {} });
      const envDoTrial: GatewayEnv = {
        ...TEST_ENV,
        FUNNEL_DO: {
          idFromName: () => "global",
          get: () => ({ fetch: (inp, init) => doInst.fetch(new Request(inp, init)) }),
        },
      };
      resetTrialKeyStateForTest();
      const rtRace = createEdgeRuntime();
      const burst = await Promise.all(
        Array.from({ length: 5 }, () =>
          issueOrReuseTrialKey({
            request: new Request("https://holosol.xyz/api/trial-key", { headers: { "cf-connecting-ip": "198.51.100.77" } }),
            env: envDoTrial,
            runtime: rtRace,
          })
        )
      );
      const tokens = new Set(burst.map((b) => (b.ok ? b.trialKey : "ERR")));
      expect(tokens.size).toBe(1);
      expect(burst.filter((b) => b.ok && !b.idempotent).length).toBe(1);

      // 8. GET /privacy (200 text/html, Link header, zero dashes, listed in /sitemap.xml)
      const rPriv = await worker.fetch(new Request("https://holosol.xyz/privacy"), envTrial);
      expect(rPriv.status).toBe(200);
      expect(rPriv.headers.get("content-type")).toContain("text/html");
      expect(rPriv.headers.get("link")).toContain("api-catalog");
      const privHtml = await rPriv.text();
      expect(privHtml).toContain("Holosol Privacy");
      expect(privHtml).not.toMatch(/[\u2014\u2013]|--/);

      const rSitemap = await worker.fetch(new Request("https://holosol.xyz/sitemap.xml"), envTrial);
      expect(await rSitemap.text()).toContain("https://holosol.xyz/privacy");

      // 9. /pricing links to a working opt-in trial on the start page.
      const rPricing = await worker.fetch(new Request("https://holosol.xyz/pricing"), envTrial);
      expect(rPricing.status).toBe(200);
      const pricingHtml = await rPricing.text();
      expect(pricingHtml).toContain('href="/"');
      const landing = await worker.fetch(new Request("https://holosol.xyz/"), envTrial);
      expect(await landing.text()).toContain('id="claim-trial-key-btn"');

      // 10. #1306: All 12/12 MCP tools carry standard annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint)
      const rMcpTools = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
        }),
        envTrial
      );
      expect(rMcpTools.status).toBe(200);
      const jMcp = (await rMcpTools.json()) as {
        result: { tools: Array<{ name: string; title: string; annotations?: Record<string, unknown> }> };
      };
      expect(jMcp.result.tools.length).toBe(12);
      for (const tool of jMcp.result.tools) {
        expect(tool.annotations).toBeDefined();
        expect(tool.annotations?.title).toBe(tool.title);
        expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
        expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
        expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
        expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
      }
    } finally {
      globalThis.fetch = origFetch;
      resetTrialKeyStateForTest();
    }
  });

  test("#1324 Cumulative multi-rail funnel (HolosolFunnelDO monotonic across isolates, MPP/Stripe/MCP/A2A/trial handlers, status-0 separation)", async () => {
    resetTrialKeyStateForTest();
    resetMppFloodStateForTest();
    resetFunnelDoSeedFlagForTest();

    // 1. Real HolosolFunnelDO with in-memory KV storage proving linearizable multi-isolate monotonicity
    const doStore = new Map<string, unknown>();
    const doInstance = new HolosolFunnelDO({
      storage: {
        async get<T = unknown>(k: string) {
          return doStore.get(k) as T | undefined;
        },
        async put(k: string, v: unknown) {
          doStore.set(k, v);
        },
      },
    });
    const mockDoNs: DurableObjectNamespaceLike = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          doInstance.fetch(input instanceof Request ? input : new Request(String(input), init)),
      }),
    };

    const kvStore = new Map<string, string>();
    // Pre-v2 legacy telemetry:v1 counts must NOT pollute clean global-v2 DO baseline (#1334)!
    kvStore.set(
      "telemetry:v1",
      JSON.stringify({
        updatedAtMs: Date.now(),
        trialKeysIssued: 3,
        trialCallsServed: 5,
        trialConvertedToPaid: 1,
      })
    );
    const kv = {
      async get(key: string) {
        return kvStore.get(key) ?? null;
      },
      async put(key: string, value: string) {
        kvStore.set(key, value);
      },
      async delete(key: string) {
        kvStore.delete(key);
      },
    };
    const envDo: GatewayEnv = {
      ...TEST_ENV,
      STRIPE_SECRET_KEY: "sk_test_funnel_do_mock",
      MPP_SECRET_KEY: "mpp_secret_funnel_do_mock",
      HOLOSOL_TELEMETRY_KV: kv,
      FUNNEL_DO: mockDoNs,
    };

    // Simulate two independent isolates writing external deltas + internal self-test calls
    const isoA = createEdgeRuntime();
    const isoB = createEdgeRuntime();
    const snapInit = await readCumulativeRailFunnel(envDo, isoA);
    expect(snapInit.trial.trialCallsServed).toBe(0); // clean v2 baseline!
    await recordRailFunnelDelta(
      envDo,
      isoA,
      { "trial.trialCallsServed": 2 },
      new Request("https://holosol.xyz/s/hs_trial_x", { headers: { "user-agent": "curl/8.7.1" } })
    );
    await recordRailFunnelDelta(
      envDo,
      isoB,
      { "trial.trialCallsServed": 3 },
      new Request("https://holosol.xyz/s/hs_trial_x", { headers: { "user-agent": "curl/8.7.1" } })
    );
    // Internal fleet/self-test requests route strictly into staccInternal, NEVER external trial/mcp/a2a!
    await recordRailFunnelDelta(
      envDo,
      isoA,
      { "trial.trialCallsServed": 1 },
      new Request("https://holosol.xyz/s/hs_trial_x", { headers: { "user-agent": "holosol-combos/1 (stacc-fleet)" } })
    );
    await recordRailFunnelDelta(
      envDo,
      isoB,
      { "mcp.toolsListCalls": 1 },
      new Request("https://holosol.xyz/mcp", { headers: { "x-holosol-caller": "stacc-fleet" } })
    );
    await recordRailFunnelDelta(
      envDo,
      isoB,
      { "a2a.cardFetches": 1 },
      new Request("https://holosol.xyz/.well-known/agent-card.json", { headers: { "x-holosol-probe": "1" } })
    );
    const snapA = await readCumulativeRailFunnel(envDo, isoA);
    const snapB = await readCumulativeRailFunnel(envDo, isoB);
    expect(snapA.storage).toBe("durable-object");
    expect(snapA.trial.trialCallsServed).toBe(5); // 2 (isoA) + 3 (isoB); internal self-test excluded!
    expect(snapB.trial.trialCallsServed).toBe(5); // NEVER drops across isolates!
    expect(snapB.mcp.toolsListCalls).toBe(0);
    expect(snapB.a2a.cardFetches).toBe(0);
    expect(snapB.staccInternal.totalCalls).toBe(3);
    expect(snapB.staccInternal.trialCalls).toBe(1);
    expect(snapB.staccInternal.mcpCalls).toBe(1);
    expect(snapB.staccInternal.a2aCalls).toBe(1);

    // 2. Wire all live handlers (MPP, Stripe Checkout, MCP, A2A) through worker.fetch against FUNNEL_DO
    const origFetch = globalThis.fetch;
    let piCounter = 0;
    let settledPi = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("api.stripe.com/v1/payment_intents") && method === "POST") {
        piCounter += 1;
        return Response.json({
          id: `pi_funnel_${piCounter}`,
          status: "requires_action",
          currency: "usd",
          amount: 1,
          amount_received: 0,
          next_action: {
            crypto_collect_deposit_details: {
              deposit_addresses: {
                base: { address: "0x1111111111111111111111111111111111111111" },
                tempo: { address: "0x2222222222222222222222222222222222222222" },
              },
              expires_at: Math.floor(Date.now() / 1000) + 600,
            },
          },
        });
      }
      if (url.includes("api.stripe.com/v1/payment_intents/pi_funnel_1") && method === "GET") {
        return Response.json(
          settledPi
            ? { id: "pi_funnel_1", status: "succeeded", currency: "usd", amount: 1, amount_received: 1 }
            : { id: "pi_funnel_1", status: "requires_action", currency: "usd", amount: 1, amount_received: 0 }
        );
      }
      if (url.includes("api.stripe.com/v1/checkout/sessions") && method === "POST") {
        return Response.json({ id: "cs_test_funnel01", url: "https://checkout.stripe.com/c/pay/cs_test_funnel01" });
      }
      if (url.includes("api.stripe.com/v1/checkout/sessions/cs_test_funnel01") && method === "GET") {
        return Response.json({
          id: "cs_test_funnel01",
          payment_status: "paid",
          status: "complete",
          livemode: false,
          amount_total: 100,
          currency: "usd",
          metadata: { packId: "try" },
        });
      }
      if (url.includes("helius.test") || url.includes("chi1.holosol.xyz") || url.includes("lt1.holosol.xyz")) {
        return Response.json({ jsonrpc: "2.0", id: 1, result: 481275000 });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    try {
      const rBeforeF = await worker.fetch(new Request("https://holosol.xyz/api/funnel?fresh=1"), envDo);
      const jBeforeF = (await rBeforeF.json()) as {
        mpp: { challengesIssued: number; intentsCreated: number; intentsReused: number; settlementsSucceeded: number; usdSettled: number; creditsMinted: number };
        stripeCheckout: { sessionsCreated: number; sessionsClaimed: number; usdSettled: number; creditsMinted: number };
        mcp: { initializeCalls: number; toolsListCalls: number; toolsCallFree: number; toolsCall402: number; toolsCallPaid: number };
        a2a: { cardFetches: number; sendMessageCalls: number; sendMessage402: number; sendMessagePaid: number };
      };

      // MPP: create fresh intent -> reuse open intent -> settle -> idempotent replay
      const rMpp1 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envDo
      );
      expect(rMpp1.status).toBe(402);
      const www1 = rMpp1.headers.get("www-authenticate") ?? "";

      const rMpp2 = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envDo
      );
      expect(rMpp2.status).toBe(402);
      expect(rMpp2.headers.get("x-mpp-intent-reused")).toBe("1");

      const m = www1.match(/Payment id="([^"]+)", realm="([^"]+)", method="base", intent="([^"]+)", expires="([^"]+)", description="[^"]*", request="([^"]+)"/);
      expect(m).toBeTruthy();
      const cred = btoa(
        JSON.stringify({
          challenge: { id: m![1], realm: m![2], method: "base", intent: m![3], expires: m![4], request: m![5] },
          payload: { txHash: "0xfunnel_paid" },
        })
      ).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      settledPi = true;
      const rMppSettle = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77", authorization: `Payment ${cred}` },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envDo
      );
      expect(rMppSettle.status).toBe(200);
      // Idempotent replay must NOT double-count settlementsSucceeded / usdSettled!
      const rMppReplay = await worker.fetch(
        new Request("https://holosol.xyz/api/mpp/pack", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77", authorization: `Payment ${cred}` },
          body: JSON.stringify({ pack: "micro" }),
        }),
        envDo
      );
      expect(rMppReplay.status).toBe(200);

      // Stripe Checkout: create -> claim -> idempotent replay
      const rScCreate = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/checkout", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.78" },
          body: JSON.stringify({ packId: "try" }),
        }),
        envDo
      );
      expect(rScCreate.status).toBe(200);
      const rScClaim1 = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_funnel01"),
        envDo
      );
      expect(rScClaim1.status).toBe(200);
      const rScClaim2 = await worker.fetch(
        new Request("https://holosol.xyz/api/stripe/claim?session_id=cs_test_funnel01"),
        envDo
      );
      expect(rScClaim2.status).toBe(200);

      // MCP: initialize, tools/list, free tool call, 402 tool call
      await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
        }),
        envDo
      );
      await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
        envDo
      );
      await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "holosol_chains", arguments: {} } }),
        }),
        envDo
      );
      await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "x-holosol-force-402": "1" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "holosol_rpc_call", arguments: { chain: "solana", method: "getSlot", params: [] } } }),
        }),
        envDo
      );

      // A2A: card fetch + SendMessage
      const rCard = await worker.fetch(new Request("https://holosol.xyz/.well-known/agent-card.json"), envDo);
      expect(rCard.status).toBe(200);
      const rA2a = await worker.fetch(
        new Request("https://holosol.xyz/a2a", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "SendMessage", params: { message: { parts: [{ kind: "text", text: "status" }] } } }),
        }),
        envDo
      );
      expect(rA2a.status).toBe(200);

      // Verify stacc-fleet self-test calls via worker.fetch increment staccInternal ONLY (0 external inflation!)
      const rIntMcp = await worker.fetch(
        new Request("https://holosol.xyz/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "adv-proto-verify/1 (stacc-fleet)" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
        }),
        envDo
      );
      expect(rIntMcp.status).toBe(200);
      const rIntA2a = await worker.fetch(
        new Request("https://holosol.xyz/.well-known/agent-card.json", {
          headers: { "user-agent": "holosol-combos/1 (stacc-fleet)" },
        }),
        envDo
      );
      expect(rIntA2a.status).toBe(200);

      // Verify GET /api/funnel returns uniform holosol.funnel.v1 envelope with ALL cumulative rails + staccInternal
      const rFunnel = await worker.fetch(new Request("https://holosol.xyz/api/funnel?fresh=1"), envDo);
      expect(rFunnel.status).toBe(200);
      const jFunnel = (await rFunnel.json()) as {
        schema: string;
        ok: boolean;
        site: string;
        storage: string;
        cumulativeStorage: string;
        cumulative: boolean;
        startedAt: string;
        updatedAt: string;
        x402: { challenged_402: number; settled_200: number };
        trial: { trialKeysIssued: number; trialCallsServed: number; trialConvertedToPaid: number };
        mpp: { challengesIssued: number; intentsCreated: number; intentsReused: number; settlementsSucceeded: number; usdSettled: number; creditsMinted: number };
        stripeCheckout: { sessionsCreated: number; sessionsClaimed: number; usdSettled: number; creditsMinted: number };
        mcp: { initializeCalls: number; toolsListCalls: number; toolsCallFree: number; toolsCall402: number; toolsCallPaid: number };
        a2a: { cardFetches: number; sendMessageCalls: number; sendMessage402: number; sendMessagePaid: number };
        staccInternal: { totalCalls: number; trialCalls: number; mppCalls: number; stripeCheckoutCalls: number; mcpCalls: number; a2aCalls: number };
        funnel: { mpp: unknown; stripeCheckout: unknown; mcp: unknown; a2a: unknown; trial: unknown; staccInternal: unknown };
      };
      expect(jFunnel.schema).toBe("holosol.funnel.v1");
      expect(jFunnel.ok).toBe(true);
      expect(jFunnel.site).toBe("https://holosol.xyz");
      expect(jFunnel.storage).toBe("durable-object");
      expect(jFunnel.cumulativeStorage).toBe("durable-object");
      expect(jFunnel.cumulative).toBe(true);
      expect(typeof jFunnel.startedAt).toBe("string");
      expect(typeof jFunnel.x402.challenged_402).toBe("number");
      expect(jFunnel.trial.trialCallsServed).toBe(5);
      expect(jFunnel.mpp.challengesIssued - jBeforeF.mpp.challengesIssued).toBe(2);
      expect(jFunnel.mpp.intentsCreated - jBeforeF.mpp.intentsCreated).toBe(1);
      expect(jFunnel.mpp.intentsReused - jBeforeF.mpp.intentsReused).toBe(1);
      expect(jFunnel.mpp.settlementsSucceeded - jBeforeF.mpp.settlementsSucceeded).toBe(1);
      expect(Number((jFunnel.mpp.usdSettled - jBeforeF.mpp.usdSettled).toFixed(2))).toBe(0.01);
      expect(jFunnel.mpp.creditsMinted - jBeforeF.mpp.creditsMinted).toBe(200);
      expect(jFunnel.stripeCheckout.sessionsCreated - jBeforeF.stripeCheckout.sessionsCreated).toBe(1);
      expect(jFunnel.stripeCheckout.sessionsClaimed - jBeforeF.stripeCheckout.sessionsClaimed).toBe(1);
      expect(Number((jFunnel.stripeCheckout.usdSettled - jBeforeF.stripeCheckout.usdSettled).toFixed(2))).toBe(1);
      expect(jFunnel.stripeCheckout.creditsMinted - jBeforeF.stripeCheckout.creditsMinted).toBe(20_000);
      // Internal adv-proto-verify MCP initialize + holosol-combos A2A cardFetch did NOT inflate external mcp/a2a!
      expect(jFunnel.mcp.initializeCalls - jBeforeF.mcp.initializeCalls).toBe(1);
      expect(jFunnel.mcp.toolsListCalls - jBeforeF.mcp.toolsListCalls).toBe(1);
      expect(jFunnel.mcp.toolsCallFree - jBeforeF.mcp.toolsCallFree).toBe(1);
      expect(jFunnel.mcp.toolsCall402 - jBeforeF.mcp.toolsCall402).toBe(1);
      expect(jFunnel.a2a.cardFetches - jBeforeF.a2a.cardFetches).toBe(1);
      expect(jFunnel.a2a.sendMessageCalls - jBeforeF.a2a.sendMessageCalls).toBe(1);
      expect(jFunnel.staccInternal.totalCalls).toBe(5); // 3 direct + 1 MCP internal + 1 A2A internal
      expect(jFunnel.staccInternal.mcpCalls).toBe(2);
      expect(jFunnel.staccInternal.a2aCalls).toBe(2);
      expect(jFunnel.funnel.mpp).toEqual(jFunnel.mpp);
      expect(jFunnel.funnel.stripeCheckout).toEqual(jFunnel.stripeCheckout);
      expect(jFunnel.funnel.mcp).toEqual(jFunnel.mcp);
      expect(jFunnel.funnel.a2a).toEqual(jFunnel.a2a);
      expect(jFunnel.funnel.staccInternal).toEqual(jFunnel.staccInternal);

      // 3. Upstream status 0 separated cleanly into clientAbortedStatus0 (not polluting HTTP topStatuses)
      const rtStatus = createEdgeRuntime();
      const snapStatus = buildFunnelSnapshot(rtStatus, {
        top_statuses: { "0": 208725, "200": 11938, "402": 13529, "502": 21800 },
      });
      expect(snapStatus.topStatuses["0"]).toBeUndefined();
      expect(snapStatus.clientAbortedStatus0).toBe(208725);
      expect(snapStatus.topStatuses["200"]).toBe(11938);
      expect(snapStatus.topStatuses["502"]).toBe(21800);
    } finally {
      globalThis.fetch = origFetch;
      resetTrialKeyStateForTest();
      resetMppFloodStateForTest();
      resetFunnelDoSeedFlagForTest();
    }
  });

  test("Codex audit P0/P1: upgraded hs_trial_* never leaks on shared IP/IPv6 /48, snapshots reject trial keys, Arena suppresses PAYMENT-RESPONSE, DO->KV self-heals, X-Holosol-Trial normalizes IPv6 /48", async () => {
    resetTrialKeyStateForTest();
    resetFunnelDoSeedFlagForTest();
    const kvStore = new Map<string, string>();
    const kvMock = {
      get: async (k: string) => kvStore.get(k) ?? null,
      put: async (k: string, v: string) => {
        kvStore.set(k, v);
      },
      delete: async (k: string) => {
        kvStore.delete(k);
      },
    };
    const doMem = new Map<string, unknown>();
    const doInstance = new HolosolFunnelDO({
      storage: {
        get: async <T,>(k: string) => doMem.get(k) as T | undefined,
        put: async (k: string, v: unknown) => {
          doMem.set(k, v);
        },
      },
    });
    const doNs: DurableObjectNamespaceLike = {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          doInstance.fetch(input instanceof Request ? input : new Request(String(input), init)),
      }),
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes("helius") || u.includes("rpc.holosol.xyz")) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 481337999 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    try {
      const envSec: GatewayEnv = {
        ...TEST_ENV,
        HELIUS_RPC_URL: "https://helius.mock.local",
        HOLOSOL_TELEMETRY_KV: kvMock,
        FUNNEL_DO: doNs,
      };
      const rt = createEdgeRuntime();

      // 1. P0-1: Claim hs_trial_* on IPv6 /48 address A, upgrade in-place to paid (isTrial=false, 200000 cr),
      //    then confirm address B in the same /48 gets NEITHER token NOR balance on POST /api/trial-key or passive 402!
      const reqA = new Request("https://holosol.xyz/api/trial-key", {
        method: "POST",
        headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "2001:db8:cafe:1111::1" },
      });
      const issued = await issueOrReuseTrialKey({ request: reqA, env: envSec, runtime: rt, nowMs: 1_700_000_000_000 });
      expect(issued.ok).toBe(true);
      if (!issued.ok) throw new Error("expected ok");
      const trialTok = issued.trialKey;

      // Simulate in-place upgrade to a $99 paid session keeping the same token string
      const sessObj = rt.sessions.get(trialTok)!;
      sessObj.isTrial = false;
      sessObj.credits = 200_000;
      delete sessObj.expiresAtMs;
      await saveSessionToKv(envSec, sessObj);

      const reqB = new Request("https://holosol.xyz/api/trial-key", {
        method: "POST",
        headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "2001:db8:cafe:9999::2" },
      });
      const leakTry = await issueOrReuseTrialKey({ request: reqB, env: envSec, runtime: rt, nowMs: 1_700_000_005_000 });
      expect(leakTry.ok).toBe(false);
      expect(JSON.stringify(leakTry)).not.toContain(trialTok);
      expect(JSON.stringify(leakTry)).not.toContain("200000");

      const offerB = await build402FreeTrialOffer({ request: reqB, env: envSec, runtime: rt, nowMs: 1_700_000_005_000 });
      expect(offerB.trialKey).toBeUndefined();
      expect(offerB.sessionUrl).toBeUndefined();
      expect(offerB.creditsRemaining).toBeUndefined();

      // 2. P0-2: Free hs_trial_* key is rejected (402) on snapshot route & suppresses PAYMENT-RESPONSE on Arena
      const reqFresh = new Request("https://holosol.xyz/api/trial-key", {
        method: "POST",
        headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.77" },
      });
      const rFresh = await worker.fetch(reqFresh, envSec);
      expect(rFresh.status).toBe(200);
      const jFresh = (await rFresh.json()) as { trialKey: string };
      expect(jFresh.trialKey).toMatch(/^hs_trial_/);

      // Snapshot proxy must return 402 for a free trial key (never debit or call recordPaidCredits!)
      const rSnap = await worker.fetch(
        new Request(`https://holosol.xyz/s/${jFresh.trialKey}/incremental-snapshot-100-200-abc.tar.zst`, {
          method: "GET",
          headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.77" },
        }),
        envSec
      );
      expect(rSnap.status).toBe(402);

      // Arena allocate with free trial key must NOT emit PAYMENT-RESPONSE and must tag x-holosol-plane: free-trial
      const rArena = await worker.fetch(
        new Request("https://holosol.xyz/api/x402/arena/allocate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "curl/8.7.1",
            "cf-connecting-ip": "198.51.100.77",
            "x-holosol-session": jFresh.trialKey,
          },
          body: JSON.stringify({ capitalUsd: 500, riskProfile: "kelly" }),
        }),
        envSec
      );
      expect(rArena.status).toBe(200);
      expect(rArena.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull();
      expect(rArena.headers.get("x-holosol-plane")).toBe("free-trial");

      // 3. P1-3: DO->KV partial-write self-heal recovers missing KV session within 30s of DO claim
      const rtHeal = createEdgeRuntime();
      const reqHeal = new Request("https://holosol.xyz/api/trial-key", {
        method: "POST",
        headers: { "user-agent": "curl/8.7.1", "cf-connecting-ip": "198.51.100.88" },
      });
      const firstHeal = await issueOrReuseTrialKey({ request: reqHeal, env: envSec, runtime: rtHeal, nowMs: 1_700_000_010_000 });
      expect(firstHeal.ok).toBe(true);
      if (!firstHeal.ok) throw new Error("expected ok");
      // Simulate failed KV write + fresh isolate memory (clear both session & IP KV records so DO idempotent path executes)
      kvStore.delete(`session:${firstHeal.trialKey}`);
      for (const k of Array.from(kvStore.keys())) {
        if (k.startsWith("trial_key_ip:")) kvStore.delete(k);
      }
      resetTrialKeyStateForTest();
      const rtHeal2 = createEdgeRuntime();
      const secondHeal = await issueOrReuseTrialKey({ request: reqHeal, env: envSec, runtime: rtHeal2, nowMs: 1_700_000_015_000 });
      expect(secondHeal.ok).toBe(true);
      if (!secondHeal.ok) throw new Error("expected ok");
      expect(secondHeal.idempotent).toBe(true);
      expect(secondHeal.trialKey).toBe(firstHeal.trialKey);
      expect(secondHeal.creditsRemaining).toBe(100);
      expect(kvStore.has(`session:${firstHeal.trialKey}`)).toBe(true);

      // 4. P1-4: X-Holosol-Trial: 1 enforces 5-call limit across distinct /128s inside the same IPv6 /48
      for (let i = 1; i <= 5; i++) {
        const r = await worker.fetch(
          new Request("https://holosol.xyz/rpc", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "user-agent": "curl/8.7.1",
              "cf-connecting-ip": `2001:db8:beef:${i.toString(16)}::${i}`,
              "x-holosol-trial": "1",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "getSlot", params: [] }),
          }),
          envSec
        );
        expect(r.status).toBe(200);
      }
      const r6 = await worker.fetch(
        new Request("https://holosol.xyz/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "curl/8.7.1",
            "cf-connecting-ip": "2001:db8:beef:ffff::99",
            "x-holosol-trial": "1",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "getSlot", params: [] }),
        }),
        envSec
      );
      expect(r6.status).toBe(402);
    } finally {
      globalThis.fetch = origFetch;
      resetTrialKeyStateForTest();
      resetFunnelDoSeedFlagForTest();
    }
  });

  test("POST /x402/claim handles txHash explorer URLs, chain aliases, and query params", async () => {
    const origFetch = globalThis.fetch;
    const solSig = "5k8N2mP9qR3tV7wX1yZ4aB6cD8eF2gH4jK6mN8pQ1rS3tU5vW7xY9zA2bC4dE6fG8hJ1kL3mN5pQ7rS9tU1vW3xY";
    const evmHash = "0x14dd140b7135abf1fa3b88446ea2885a3dc62f41a7560e0efc33d216c762adb1";
    const seenSolSigs: string[] = [];
    const seenEvmHashes: string[] = [];
    const kvMap = new Map<string, string>();
    const kvStub = {
      async get(k: string, type?: string) { const v = kvMap.get(k) ?? null; return type === "json" && v ? JSON.parse(v) : v; },
      async put(k: string, v: string) { kvMap.set(k, v); },
      async delete(k: string) { kvMap.delete(k); },
      async list() { return { keys: [...kvMap.keys()].map((name) => ({ name })), list_complete: true, cacheStatus: null }; },
    };
    const env = { ...TEST_ENV, HOLOSOL_TELEMETRY_KV: kvStub as unknown as KVNamespace };
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const bodyText = typeof init?.body === "string" ? init.body : "";
        let rpc: any = null;
        try { rpc = bodyText ? JSON.parse(bodyText) : null; } catch {}
        if (rpc?.method === "getTransaction") {
          seenSolSigs.push(String(rpc.params?.[0] ?? ""));
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: {
              slot: 481350000,
              blockTime: Math.floor(Date.now() / 1000) - 10,
              meta: {
                err: null,
                preBalances: [5_000_000_000, 100_000_000],
                postBalances: [4_995_000_000, 105_000_000],
                preTokenBalances: [],
                postTokenBalances: [],
              },
              transaction: {
                message: {
                  accountKeys: [
                    { pubkey: "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth", signer: true, writable: true },
                    { pubkey: "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv", signer: false, writable: true },
                  ],
                  instructions: [],
                },
              },
            },
          });
        }
        if (rpc?.method === "eth_getTransactionReceipt") {
          seenEvmHashes.push(String(rpc.params?.[0] ?? ""));
          return Response.json({ jsonrpc: "2.0", id: rpc.id ?? 1, result: null });
        }
        if (url.includes("coingecko") || url.includes("jup.ag") || url.includes("binance")) {
          return Response.json({ solana: { usd: 150 }, ethereum: { usd: 3000 } });
        }
        return Response.json({ ok: true });
      }) as typeof fetch;

      // 1) Explorer URL passed in txHash + alias chain "solana-mainnet" must extract base58 sig and mint 200 session!
      const rSol = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chain: "solana-mainnet", txHash: `https://solscan.io/tx/${solSig}?cluster=mainnet` }),
        }),
        env
      );
      expect(rSol.status).toBe(200);
      const jSol = await rSol.json() as any;
      expect(jSol.ok).toBe(true);
      expect(jSol.chain).toBe("solana");
      expect(jSol.txId).toBe(solSig);
      expect(seenSolSigs).toContain(solSig);

      // 2) Robinhood Blockscout explorer URL infers chain="robinhood" (404 when tx not found, NOT 400 invalid chain!)
      const rRh = await worker.fetch(
        new Request("https://holosol.xyz/x402/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tx: `https://robinhoodchain.blockscout.com/tx/${evmHash}` }),
        }),
        env
      );
      expect(rRh.status).toBe(404);
      expect(seenEvmHashes).toContain(evmHash);

      // 3) Query-param fallback (?chain=4663&txHash=...) resolves chain="robinhood"
      const rQuery = await worker.fetch(
        new Request(`https://holosol.xyz/x402/claim?chain=4663&txHash=${evmHash}`, { method: "POST" }),
        env
      );
      expect(rQuery.status).toBe(404);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
