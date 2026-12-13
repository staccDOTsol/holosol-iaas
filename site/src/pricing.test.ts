import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CEILING_USD_PER_CREDIT,
  DEFAULT_FLOOR_USD_PER_CREDIT,
  DEFAULT_PRICING_CONFIG,
  HELIUS_EDGE_BURN_USD_PER_HR,
  HELIUS_EDGE_MONTHLY_USD,
  classifyMethodWeight,
  computePricingSnapshot,
  computeUsdPerCredit,
  updateEwmaCreditsPerHr,
} from "./pricing";
import {
  GatewayEnv,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  SOLANA_MAINNET_CAIP2,
  USDC_MAINNET_MINT,
  buildVoucherCanonicalMessage,
  createEdgeRuntime,
  decodeHeaderJson,
  encodeHeaderJson,
  handleRpcPost,
  redactSecrets,
} from "./x402";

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

describe("real-time dynamic break-even pricing", () => {
  test("cold start anchors at ceiling and reduces break-even RPS by 10x", () => {
    const snap = computePricingSnapshot(HELIUS_EDGE_BURN_USD_PER_HR, 0, 0, false, DEFAULT_PRICING_CONFIG);
    expect(snap.liveUsdPerCredit).toBeCloseTo(DEFAULT_CEILING_USD_PER_CREDIT, 9);
    expect(snap.microUsdcPerCredit).toBe(50);
    expect(snap.lamportsPerCredit).toBe(350);
    expect(snap.effectiveCostPer1k).toBeCloseTo(0.1, 6);
    expect(snap.vsHeliusLowUtilMultiplier).toBeGreaterThan(80);

    const helius = snap.tiers[0];
    expect(helius.id).toBe("helius-edge");
    expect(helius.speedupVsStatic).toBeCloseTo(10.0, 2);
    expect(helius.breakEvenRps).toBeLessThan(0.2);

    const cherry9900x = snap.tiers[1];
    expect(cherry9900x.id).toBe("cherry-9900x");
    expect(cherry9900x.breakEvenRps).toBeLessThan(0.9);
    expect(cherry9900x.promotionProgressPct).toBe(0);

    const cherry7965wx = snap.tiers[2];
    expect(cherry7965wx.id).toBe("cherry-7965wx");
    expect(cherry7965wx.breakEvenRps).toBeLessThan(4.5);
  });

  test("high volume drops smoothly to positive-margin floor", () => {
    const mid = computeUsdPerCredit(HELIUS_EDGE_BURN_USD_PER_HR, 5_000, DEFAULT_PRICING_CONFIG);
    expect(mid).toBeGreaterThan(DEFAULT_FLOOR_USD_PER_CREDIT);
    expect(mid).toBeLessThan(DEFAULT_CEILING_USD_PER_CREDIT);

    const floor = computeUsdPerCredit(HELIUS_EDGE_BURN_USD_PER_HR, 200_000, DEFAULT_PRICING_CONFIG);
    expect(floor).toBeCloseTo(DEFAULT_FLOOR_USD_PER_CREDIT, 9);
    expect(floor).toBeGreaterThan(HELIUS_EDGE_MONTHLY_USD / 10_000_000);
  });

  test("method class credit weights match spec", () => {
    expect(classifyMethodWeight("getSlot", true).credits).toBe(1);
    expect(classifyMethodWeight("getSlot", false).credits).toBe(2);
    expect(classifyMethodWeight("getTokenAccountsByOwner", false).credits).toBe(5);
    expect(classifyMethodWeight("getProgramAccounts", false).credits).toBe(25);
    expect(classifyMethodWeight("sendTransaction", false).credits).toBe(10);
  });

  test("EWMA converges to constant paid credit rate", () => {
    let ewma = 0;
    for (let i = 0; i < 3000; i++) {
      ewma = updateEwmaCreditsPerHr(ewma, 10, 1, 60);
    }
    expect(Math.abs(ewma - 36_000)).toBeLessThan(1.0);
  });
});

describe("secret redaction & x402 v2 gateway", () => {
  test("redactSecrets strips Helius URLs and api-key params", () => {
    const fakeUrl = "https://mainnet.helius-rpc.com/?api-key=super-secret-12345";
    const err = `fetch failed for ${fakeUrl} and ?api-key=other-secret-999`;
    const cleaned = redactSecrets(err, fakeUrl);
    expect(cleaned).not.toContain("super-secret-12345");
    expect(cleaned).not.toContain("other-secret-999");
    expect(cleaned).toContain("[REDACTED");
  });

  test("unpaid POST /rpc returns HTTP 402 with dynamicPricing + agentGuide + PAYMENT-REQUIRED header", async () => {
    const rt = createEdgeRuntime();
    const req = new Request("https://holosol.xyz/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "getProgramAccounts", params: [] }),
    });
    const resp = await handleRpcPost(req, TEST_ENV, rt);
    expect(resp.status).toBe(402);

    const hdr = resp.headers.get(HEADER_PAYMENT_REQUIRED);
    expect(hdr).toBeTruthy();
    const decoded = decodeHeaderJson<{
      x402Version: number;
      accepts: Array<{ scheme: string; amount: string; extra?: { credits?: number } }>;
      extensions: { dynamicPricing: { liveUsdPerCredit: number; creditsRequired: number }; agentGuide: { summary: string } };
    }>(hdr!);

    expect(decoded.x402Version).toBe(2);
    expect(decoded.extensions.dynamicPricing.creditsRequired).toBe(25);
    expect(decoded.extensions.dynamicPricing.liveUsdPerCredit).toBeCloseTo(0.00005, 9);
    expect(decoded.extensions.agentGuide.summary).toContain("Holosol x402 v2");
    expect(decoded.accepts[0].scheme).toBe("batch-settlement");
    expect(decoded.accepts[0].amount).toBe(String(25 * 50));
  });

  test("verified Ed25519 batch-settlement voucher forwards to upstream and caches subsequent call at 1 cr", async () => {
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
      cumulativeAmount: 500, // 10 credits at 50 micro-USDC/cr
      expiryUnix: Math.floor(Date.now() / 1000) + 3600,
    };
    const canonical = buildVoucherCanonicalMessage(voucherBase);
    expect(canonical.length).toBe(175);
    const sigBuf = new Uint8Array(await crypto.subtle.sign("Ed25519", kp.privateKey, canonical));
    const sigB58 = encodeBase58(sigBuf);

    const payPayload = {
      x402Version: 2,
      accepted: {
        scheme: "batch-settlement",
        network: SOLANA_MAINNET_CAIP2,
        amount: "100",
        asset: USDC_MAINNET_MINT,
        payTo: TEST_ENV.TREASURY_SOL,
      },
      payload: { ...voucherBase, signature: sigB58 },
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

      const req1 = new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [HEADER_PAYMENT_SIGNATURE]: encodeHeaderJson(payPayload),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
      });
      const resp1 = await handleRpcPost(req1, envWithUpstream, rt);
      expect(resp1.status).toBe(200);
      expect(resp1.headers.get("x-holosol-cache")).toBe("MISS");
      expect(resp1.headers.get("x-holosol-credits-charged")).toBe("2");
      expect(upstreamCalls).toBe(1);

      const pr1 = decodeHeaderJson<{ sessionToken: string; creditsRemaining: number }>(
        resp1.headers.get(HEADER_PAYMENT_RESPONSE)!
      );
      expect(pr1.sessionToken).toStartWith("hs_");
      expect(pr1.creditsRemaining).toBe(8);

      // Second call within 250ms TTL uses session token -> edge cache HIT at 1 credit & 0 extra upstream calls
      const req2 = new Request("https://holosol.xyz/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${pr1.sessionToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSlot", params: [] }),
      });
      const resp2 = await handleRpcPost(req2, envWithUpstream, rt);
      expect(resp2.status).toBe(200);
      expect(resp2.headers.get("x-holosol-cache")).toBe("HIT");
      expect(resp2.headers.get("x-holosol-credits-charged")).toBe("1");
      expect(upstreamCalls).toBe(1);
      const body2 = (await resp2.json()) as { id: number; result: number };
      expect(body2.id).toBe(2);
      expect(body2.result).toBe(480860000);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
