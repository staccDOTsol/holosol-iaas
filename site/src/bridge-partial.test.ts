import { describe, expect, test } from "bun:test";
import { computeCrossChainBridgeQuote } from "./bridge";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fakeFetch(relayStatus: number): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (u.includes("api.relay.link/quote")) {
      if (relayStatus !== 200) return json({ message: "rate limited" }, relayStatus);
      return json({
        details: {
          currencyIn: { amountUsd: "57.60" },
          currencyOut: { amount: "38765532200648927", amountUsd: "57.21" },
          timeEstimate: 1,
        },
        fees: { gas: { amountUsd: "0.0007" }, relayer: { amountUsd: "0.153" } },
        steps: [{ requestId: "r1", items: [{ data: { instructions: [{ programId: "11111111111111111111111111111111" }], addressLookupTableAddresses: [] } }] }],
      });
    }
    if (u.includes("dln.debridge.finance")) {
      return json({
        estimation: {
          srcChainTokenIn: { approximateUsdValue: 57.57 },
          dstChainTokenOut: { amount: "38370208837639414", approximateUsdValue: 56.64 },
        },
        order: { approximateFulfillmentDelay: 11 },
        tx: { data: "0xdeadbeef" },
      });
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
}

const req = { fromChain: "solana", toChain: "base", amount: "1000000000" };

describe("bridge quote says when the comparison is partial", () => {
  test("both providers answer: complete", async () => {
    const r = await computeCrossChainBridgeQuote(req as any, fakeFetch(200));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.comparisonComplete).toBe(true);
    expect(r.quote.missingProviders).toEqual([]);
    expect(r.quote.note).not.toContain("not a full comparison");
  });

  test("Relay 429: winner kept, comparison marked partial", async () => {
    const r = await computeCrossChainBridgeQuote(req as any, fakeFetch(429));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.winner).toBe("debridge");
    expect(r.quote.comparisonComplete).toBe(false);
    expect(r.quote.missingProviders).toEqual(["relay"]);
    expect(r.quote.note).toContain("No usable quote from relay");
  });
});
