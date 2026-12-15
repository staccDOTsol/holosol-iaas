// The total limit, checked on loopback with a fake gateway and throwaway keys. No payments.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { createKeypairFromSecretBytes, USDC_SOLANA_MINT } from "../lib/solana-tx.mjs";
import { encodeBase64Json, SOLANA_MAINNET_CAIP2 } from "../lib/x402.mjs";
import { createHolosolProxyServers } from "../lib/server.mjs";

const key = () => createKeypairFromSecretBytes(new Uint8Array(randomBytes(32)));
const quote = { accepts: [{ scheme: "exact", network: SOLANA_MAINNET_CAIP2, asset: USDC_SOLANA_MINT, amount: "50000", payTo: key().publicKey, extra: { feePayer: key().publicKey } }] };
async function run(opts, n) {
  let paid = 0;
  const fetchFn = async (url, init = {}) => {
    if (!String(url).includes("holosol")) return Response.json({ result: { value: { blockhash: key().publicKey } } });
    if (new Headers(init.headers).get("payment-signature")) { paid++; return new Response("{}"); }
    return new Response(JSON.stringify(quote), { status: 402, headers: { "PAYMENT-REQUIRED": encodeBase64Json(quote) } });
  };
  const s = createHolosolProxyServers({ fetchFn, payerKeypair: key(), solanaPort: 0, evmPort: 0, ...opts }), at = await s.start();
  try {
    // Both ports share one total.
    const r = await Promise.all(Array.from({ length: n }, (_, i) => fetch(i % 2 ? at.solanaUrl : `${at.evmBaseUrl}/base`, { method: "POST", body: "{}" }).then(async (x) => [x.status, await x.text()])));
    return { paid, refused: r.filter(([c, t]) => c === 502 && /total limit maxTotalUsd/.test(t)).length };
  } finally { await s.close(); }
}

test("the proxy stops at its total across both ports", async () => {
  assert.deepEqual(await run({}, 30), { paid: 20, refused: 10 });
  assert.deepEqual(await run({ maxTotalUsd: "0.10" }, 5), { paid: 2, refused: 3 });
});
test("a bad total on the command line stops startup", async () => {
  for (const args of [["--max-total-usd", "abc"], ["--max-total-sol", "-1"], ["--max-total-usd"]]) {
    const code = await new Promise((done) => execFile(process.execPath, [new URL("../bin/holosol-proxy.mjs", import.meta.url).pathname, "--solana-port", "0", "--evm-port", "0", ...args], { timeout: 5000, env: { PATH: process.env.PATH } }, (e) => done(e?.killed ? "started" : e?.code ?? 0)));
    assert.equal(code, 1, args.join(" "));
  }
});
