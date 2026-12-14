import { describe, expect, test } from "bun:test";
import { buildLlmsTxt, buildLlmsFullTxt, buildOpenApiSpec, handleA2aPost, handleMcpPost } from "./discovery";
import { buildPricingMarkdown, buildPricingMcpAppHtml } from "./protocols-2026";
import { createEdgeRuntime, decodeHeaderJson, getCurrentPricingSnapshot, type GatewayEnv } from "./x402";

const env: GatewayEnv = {
  RPC_ORIGIN: "https://holosol.xyz",
  HELIUS_RPC_URL: "https://rpc.invalid",
  ELYSIUM_RPC: "https://elysium.invalid",
  NOFLOWERS_CA: "0x" + "11".repeat(20),
  TREASURY_SOL: "11111111111111111111111111111111",
  REPO_AGAVE: "",
  REPO_IAAS: "",
};

function fixture() {
  const runtime = createEdgeRuntime();
  const pricing = getCurrentPricingSnapshot(runtime);
  // A cache hit is billed at one credit. Rebuilding a fresh quote would bill two.
  runtime.rpcCache.set("getSlot:[]", {
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: 123 }),
    expiresAtMs: Date.now() + 60_000,
  });

  async function call(args = { method: "getSlot", chain: "solana" }, headers = {}, name = "holosol_rpc_call") {
    const request = new Request("https://holosol.xyz/mcp", {
      method: "POST",
      headers: { "cf-connecting-ip": "192.0.2.45", "user-agent": "claude-desktop-mcp/1.0", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const response = await handleMcpPost(request, env, runtime, pricing, async () => ({}));
    expect(response.status).toBe(200);
    const { result } = await response.json() as { result: { isError?: boolean; content: {text: string}[]; structuredContent: Record<string, any> } };
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    return { headers: response.headers, isError: result.isError, data: result.structuredContent };
  }

  return { call, pricing, runtime };
}

describe("MCP payment handoff", () => {
  test("the sixth read carries the original signable challenge and cache price", async () => {
    const { call, runtime } = fixture();
    for (let i = 4; i >= 0; i--) {
      const { headers, data } = await call();
      expect(data).toMatchObject({ result: 123, trialRemaining: i, upgradeUrl: "https://holosol.xyz/pricing" });
      expect(headers.has("payment-response")).toBe(false);
      expect(headers.has("payment-required")).toBe(false);
    }
    const { data, headers } = await call();
    const challenge = decodeHeaderJson<Record<string, unknown>>(headers.get("payment-required")!);
    expect(data).toMatchObject(challenge);
    expect(data).toMatchObject({
      paymentRequired: true, httpStatus: 402, x402Version: 2,
      resource: { url: "https://holosol.xyz/rpc" },
      quote: { totalCredits: 1 },
      freeTrial: { claimUrl: "https://holosol.xyz/api/trial-key", upgradeUrl: "https://holosol.xyz/pricing" },
    });
    expect(data.accepts.length).toBeGreaterThan(0);
    expect(data.accepts[0].amount).toBe(String(Math.ceil(data.quote.feePerCallUsd * 1e6)));
    expect(headers.has("payment-response")).toBe(false);
    expect(runtime.railFunnel.mcp).toMatchObject({ toolsCallFree: 5, toolsCall402: 1, toolsCallPaid: 0 });
  });

  test("EVM challenge names the requested resource and a matching network", async () => {
    const { data } = await fixture().call({ chain: "base", method: "eth_blockNumber" }, { "x-holosol-force-402": "1" });
    expect(data.resource.url).toBe("https://holosol.xyz/evm/base");
    expect(data.accepts[0].network).toBe("eip155:8453");
  });

  test("prepaid credentials stay out of tool output, only real debits carry receipts", async () => {
    const { call, runtime } = fixture();
    for (const isTrial of [true, false]) {
      const token = isTrial ? "hs_trial_localfixture" : "hs_localfixture";
      runtime.sessions.set(token, { token, isTrial, payer: "mock", credits: 1, createdAtMs: Date.now() });
      const { data, headers } = await call(undefined, { "x-holosol-session": token });
      expect(data.creditsRemaining).toBe(0);
      expect(JSON.stringify(data)).not.toContain(token);
      expect(headers.has("payment-response")).toBe(!isTrial);
      if (isTrial) {
        expect(data).toMatchObject({ trialCreditsRemaining: 0, upgradeUrl: "https://holosol.xyz/pricing" });
      } else {
        expect(decodeHeaderJson(headers.get("payment-response")!)).toMatchObject({ creditsCharged: 1 });
      }
      const exhausted = await call(undefined, { "x-holosol-session": token });
      expect(exhausted.data).toMatchObject({ paymentRequired: true, creditsRemaining: 0, upgradeUrl: "https://holosol.xyz/pricing" });
      expect(exhausted.headers.has("payment-response")).toBe(false);
      expect(JSON.stringify(exhausted.data)).not.toContain(token);
    }
  });

  test("bad requests and upstream failures are tool errors, never payment prompts", async () => {
    const { call, runtime } = fixture();
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    try {
      for (const [method, httpStatus] of [["bad\nmethod", 400], ["getBalance", 502]] as const) {
        const { isError, data, headers } = await call({ method, chain: "solana" });
        expect(isError).toBe(true);
        expect(data).toMatchObject({ paymentRequired: false, httpStatus });
        expect(data.rpcError.message.length).toBeGreaterThan(0);
        expect(headers.has("payment-required")).toBe(false);
        expect(headers.has("payment-response")).toBe(false);
      }
      expect(runtime.railFunnel.mcp).toMatchObject({ toolsCallFree: 0, toolsCall402: 0, toolsCallPaid: 0 });
    } finally {
      globalThis.fetch = original;
    }
  });

  test("pricing exposes the prepaid options to clients without an HTML widget", async () => {
    const { data } = await fixture().call(undefined, {}, "holosol_pricing");
    expect(data.pricingUrl).toBe("https://holosol.xyz/pricing");
    expect(data.cardPacks[0]).toMatchObject({ usd: 1, credits: 20000 });
    expect(data.usdcPacks[0].credits).toBe(Math.floor(1 / data.pricing.liveUsdPerCredit));
    expect(data.mpp).toMatchObject({ body: { pack: "micro" }, usd: 0.01, credits: 200 });
  });
});

test("discovery exposes trial opt-in and keeps MPP distinct from x402 RPC", async () => {
  const spec = buildOpenApiSpec();
  const mpp = spec.paths["/api/mpp/pack"].post;
  expect(mpp["x-payment-info"].protocols).toEqual(["mpp"]);
  expect(Object.keys(mpp.responses[402].headers)).toEqual(["WWW-Authenticate"]);
  const rpcPaths = Object.entries(spec.paths).filter(([path]) => path === "/rpc" || path.startsWith("/evm/"));
  expect(rpcPaths.length).toBe(15);
  for (const [, entry] of rpcPaths) {
    expect(entry).toMatchObject({ post: { "x-x402": { freeTrialHeader: "X-Holosol-Trial: 1" } } });
  }
  const { runtime, pricing } = fixture();
  expect(buildLlmsFullTxt(env, pricing)).toContain("X-Holosol-Trial: 1");
  const res = await handleA2aPost(new Request("https://holosol.xyz/a2a", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { parts: [{ text: "private query" }] } } }),
  }), env, runtime, pricing);
  const text = await res.text();
  expect(text).not.toContain("private query");
  expect(JSON.parse(text).result.task.status.message.parts[1].data.trialRequest).toMatchObject({
    headers: { "X-Holosol-Trial": "1" }, body: { method: "getSlot" },
  });
});

test("agent docs show one shared balance and a usable hosted Qwen request", () => {
  const { pricing } = fixture();
  for (const doc of [buildLlmsTxt(pricing), buildLlmsFullTxt(env, pricing), buildPricingMarkdown(pricing, env.TREASURY_SOL)]) {
    expect(doc).toContain("$1 by card buys 20,000 credits for 10,000 standard calls total");
    expect(doc).toContain("Third-party provider credits are excluded");
    expect(doc).toContain("Heavier RPC methods cost more");
    const example = doc.match(/curl -fsS https:\/\/aichat\.fyi\/v1\/chat\/completions[^]+? -d '([^']+)'/);
    expect(example?.[0]).toContain('"X-Holosol-Session: $HOLOSOL_KEY"');
    expect(JSON.parse(example![1])).toMatchObject({ model: "staccs/Qwen3.5-9B-Ablit-Qwencoin-GGUF", max_tokens: 128 });
  }
  const html = buildPricingMcpAppHtml();
  expect(html).toContain('aria-pressed="true" data-id="try"');
  expect(html).toContain("20,000 shared credits · $1 once");
  expect(html).toContain("No third-party provider credits");
  expect(() => new Function(html.match(/<script>([^]+?)<\/script>/)![1])).not.toThrow();
});
