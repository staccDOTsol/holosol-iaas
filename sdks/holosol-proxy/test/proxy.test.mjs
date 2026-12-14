import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import {
  HOLOSOL_DISCOVERY_MEMO,
  SPL_MEMO_PROGRAM_ID,
  USDC_SOLANA_MINT,
  base58Decode,
  base58Encode,
  buildSignedX402SolanaTransaction,
  deriveAssociatedTokenAddress,
  generateEphemeralKeypair,
} from "../lib/solana-tx.mjs";
import {
  HEADER_HOLOSOL_SESSION,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  HOLOSOL_EVM_CHAINS,
  HOLOSOL_FACILITATORS,
  SOLANA_MAINNET_CAIP2,
  buildSolanaPaymentPayload,
  decodeBase64Json,
  encodeBase64Json,
  parsePaymentRequired,
  redactSecrets,
  selectSolanaRail,
} from "../lib/x402.mjs";
import { createHolosolProxyServers } from "../lib/server.mjs";

const TREASURY_PUBKEY = "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv";
const TREASURY_USDC_ATA = "GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK";
const DUMMY_BLOCKHASH = "11111111111111111111111111111111";

function makeSample402(facilitator = HOLOSOL_FACILITATORS.kobaru) {
  return {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header or funded session token required",
    resource: {
      url: "https://holosol.xyz/rpc",
      description: "Solana JSON-RPC (getSlot)",
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network: SOLANA_MAINNET_CAIP2,
        amount: "100",
        asset: USDC_SOLANA_MINT,
        payTo: TREASURY_PUBKEY,
        maxTimeoutSeconds: 60,
        extra: {
          feePayer: facilitator.feePayer,
          facilitator: facilitator.url,
          symbol: "USDC",
          decimals: 6,
        },
      },
    ],
    extensions: {
      bazaar: {
        info: {
          input: { type: "http", method: "POST", bodyType: "json", body: { jsonrpc: "2.0", id: 1, method: "getSlot" } },
        },
      },
    },
  };
}

test("zero-dep base58, ATA PDA derivation, and Ed25519 v0 tx signature verification", () => {
  assert.equal(deriveAssociatedTokenAddress(TREASURY_PUBKEY, USDC_SOLANA_MINT), TREASURY_USDC_ATA);

  const raw = new Uint8Array(crypto.randomBytes(32));
  assert.deepEqual(base58Decode(base58Encode(raw)), raw);
  assert.equal(base58Decode(DUMMY_BLOCKHASH).length, 32);

  const kp = generateEphemeralKeypair();
  const built = buildSignedX402SolanaTransaction({
    payerKeypair: kp,
    feePayer: HOLOSOL_FACILITATORS.payai.feePayer,
    payTo: TREASURY_PUBKEY,
    amountAtomic: 100n,
    recentBlockhash: DUMMY_BLOCKHASH,
    includeMemo: true,
  });

  assert.equal(built.numRequiredSignatures, 2);
  assert.equal(built.accountKeys[0], HOLOSOL_FACILITATORS.payai.feePayer);
  assert.equal(built.accountKeys[1], kp.publicKey);
  assert.ok(built.accountKeys.includes(SPL_MEMO_PROGRAM_ID));

  // Verify wire layout: [0x02][64 zero bytes][64 payer sig][0x80 MessageV0...]
  assert.equal(built.txBytes[0], 2);
  const feePayerSig = built.txBytes.subarray(1, 65);
  const payerSig = built.txBytes.subarray(65, 129);
  const msgBytes = built.txBytes.subarray(129);
  assert.ok(feePayerSig.every((b) => b === 0), "feePayer signature slot must be 64 zero bytes");
  assert.equal(msgBytes[0], 0x80, "message must have v0 prefix 0x80");
  assert.ok(Buffer.from(msgBytes).includes(Buffer.from(HOLOSOL_DISCOVERY_MEMO, "utf8")));

  // Verify Ed25519 signature cryptographically with Node's crypto.verify
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const pubKeyObj = crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, Buffer.from(kp.publicKeyBytes)]),
    format: "der",
    type: "spki",
  });
  assert.equal(crypto.verify(null, Buffer.from(msgBytes), pubKeyObj, Buffer.from(payerSig)), true);
});

test("402 header parsing, PayAI/Kobaru/Ultravioleta pinning, SPL Memo policy, and Bazaar echo", async () => {
  const sample = makeSample402(HOLOSOL_FACILITATORS.kobaru);
  const b64 = encodeBase64Json(sample);
  const parsed = await parsePaymentRequired(b64);
  assert.equal(parsed.x402Version, 2);

  const kp = generateEphemeralKeypair();

  // Auto detects Kobaru (no SPL Memo)
  const autoSel = selectSolanaRail(parsed, { facilitator: "auto" });
  assert.equal(autoSel.facilitatorId, "kobaru");
  assert.equal(autoSel.includeMemo, false);
  assert.equal(autoSel.isZeroSolGas, true);

  // Pin PayAI -> includes SPL Memo + PayAI feePayer + Bazaar echo
  const payaiBuilt = await buildSolanaPaymentPayload({
    required: parsed,
    payerKeypair: kp,
    facilitator: "payai",
    recentBlockhash: DUMMY_BLOCKHASH,
  });
  assert.equal(payaiBuilt.selection.facilitatorId, "payai");
  assert.equal(payaiBuilt.selection.feePayer, HOLOSOL_FACILITATORS.payai.feePayer);
  assert.equal(payaiBuilt.memoIncluded, true);
  assert.equal(payaiBuilt.bazaarEchoed, true);
  assert.deepEqual(payaiBuilt.paymentPayload.extensions.bazaar, sample.extensions.bazaar);

  // Pin Ultravioleta -> includes SPL Memo + Ultravioleta feePayer + Bazaar echo
  const uvBuilt = await buildSolanaPaymentPayload({
    required: parsed,
    payerKeypair: kp,
    facilitator: "ultravioleta",
    recentBlockhash: DUMMY_BLOCKHASH,
  });
  assert.equal(uvBuilt.selection.facilitatorId, "ultravioleta");
  assert.equal(uvBuilt.selection.feePayer, HOLOSOL_FACILITATORS.ultravioleta.feePayer);
  assert.equal(uvBuilt.memoIncluded, true);
  assert.equal(uvBuilt.bazaarEchoed, true);

  // Pin Kobaru -> omits SPL Memo
  const kobaruBuilt = await buildSolanaPaymentPayload({
    required: parsed,
    payerKeypair: kp,
    facilitator: "kobaru",
    recentBlockhash: DUMMY_BLOCKHASH,
  });
  assert.equal(kobaruBuilt.memoIncluded, false);
  assert.ok(!Buffer.from(kobaruBuilt.txBase64, "base64").includes(Buffer.from(HOLOSOL_DISCOVERY_MEMO, "utf8")));
});

test("secret redactor strips session tokens, bearer tokens, api keys, and base58 secrets", () => {
  const dirty = "Authorization: Bearer hk_live_secret_token_99999 X-Holosol-Session: hk_sess_1234567890 api-key=superSecretKey123";
  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes("hk_live_secret_token_99999"));
  assert.ok(!clean.includes("hk_sess_1234567890"));
  assert.ok(!clean.includes("superSecretKey123"));
});

test("holosol-proxy end-to-end 402 -> sign -> cache X-Holosol-Session -> reuse on mock upstream", async () => {
  const sample402 = makeSample402(HOLOSOL_FACILITATORS.kobaru);
  let upstream402Count = 0;
  let upstreamPaidCount = 0;
  let upstreamSessionHitCount = 0;

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.headers["x-holosol-session"] === "hk_mock_session_xyz123") {
        upstreamSessionHitCount++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: req.url === "/evm/base" ? "0x2105" : 480999002 }));
        return;
      }
      const sigHdr = req.headers["payment-signature"];
      if (sigHdr) {
        const payload = decodeBase64Json(String(sigHdr));
        assert.equal(payload.x402Version, 2);
        assert.equal(payload.accepted.extra.feePayer, HOLOSOL_FACILITATORS.payai.feePayer);
        assert.ok(payload.extensions?.bazaar, "Bazaar extension must be echoed");
        upstreamPaidCount++;
        res.writeHead(200, {
          "content-type": "application/json",
          [HEADER_PAYMENT_RESPONSE]: encodeBase64Json({
            success: true,
            transaction: "5mockTxSig",
            sessionToken: "hk_mock_session_xyz123",
          }),
        });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 480999001 }));
        return;
      }
      upstream402Count++;
      res.writeHead(402, {
        "content-type": "application/json",
        [HEADER_PAYMENT_REQUIRED]: encodeBase64Json(sample402),
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Payment Required" } }));
    });
  });

  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upPort = mockUpstream.address().port;

  // Mock blockhash RPC so test is offline & deterministic
  const mockBhServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { blockhash: DUMMY_BLOCKHASH } } }));
  });
  await new Promise((r) => mockBhServer.listen(0, "127.0.0.1", r));
  const bhPort = mockBhServer.address().port;

  const kp = generateEphemeralKeypair();
  const proxy = createHolosolProxyServers({
    solanaPort: 0,
    evmPort: 0,
    upstream: `http://127.0.0.1:${upPort}`,
    payerKeypair: kp,
    facilitator: "payai",
    blockhashRpcUrls: [`http://127.0.0.1:${bhPort}`],
  });

  const info = await proxy.start();
  try {
    // Call 1 (Solana): triggers 402 -> signs PayAI tx -> returns 200 & caches session
    const r1 = await fetch(info.solanaUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
    });
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).result, 480999001);

    // Call 2 (EVM /base): reuses cached session -> straight 200 with zero new 402!
    const r2 = await fetch(`${info.evmBaseUrl}/base`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" }),
    });
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).result, "0x2105");

    assert.equal(upstream402Count, 1);
    assert.equal(upstreamPaidCount, 1);
    assert.equal(upstreamSessionHitCount, 1);

    // Health endpoint never leaks session token
    const healthText = await (await fetch(`${info.solanaUrl}/health`)).text();
    assert.ok(!healthText.includes("hk_mock_session_xyz123"));
    assert.equal(JSON.parse(healthText).hasSessionToken, true);
  } finally {
    await proxy.close();
    await new Promise((r) => mockUpstream.close(r));
    await new Promise((r) => mockBhServer.close(r));
  }
});

test("LIVE E2E against https://holosol.xyz: getHealth, all 13 EVM eth_chainId, and --simulate-only 402 quote", async () => {
  const quotes = [];
  const proxy = createHolosolProxyServers({
    solanaPort: 0,
    evmPort: 0,
    upstream: "https://holosol.xyz",
    simulateOnly: true,
    onQuote: (q) => quotes.push(q),
  });
  const info = await proxy.start();

  try {
    // 1. Free Solana getHealth via local proxy
    const healthRes = await fetch(info.solanaUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.result, "ok");

    // 2. Free eth_chainId across ALL 13 EVM chains + /4663 alias via local proxy
    const entries = Object.values(HOLOSOL_EVM_CHAINS);
    assert.equal(entries.length, 13);
    const chainResults = await Promise.all(
      entries.map(async (c) => {
        const res = await fetch(`${info.evmBaseUrl}/${c.slug}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        });
        assert.equal(res.status, 200, `${c.slug} eth_chainId expected HTTP 200, got ${res.status}`);
        const json = await res.json();
        assert.equal(
          String(json.result).toLowerCase(),
          c.chainIdHex.toLowerCase(),
          `${c.slug}: expected ${c.chainIdHex}, got ${json.result}`
        );
        return { slug: c.slug, chainId: json.result };
      })
    );
    assert.equal(chainResults.length, 13);

    // Alias check: /4663 -> robinhood (0x1237)
    const aliasRes = await fetch(`${info.evmBaseUrl}/4663`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    assert.equal(aliasRes.status, 200);
    assert.equal((await aliasRes.json()).result.toLowerCase(), "0x1237");

    // 3. Live --simulate-only 402 quote parsing against https://holosol.xyz/rpc
    //    Send empty/forced 402 probe or paid getSlot (empty body or X-Holosol-Force-402 guarantees 402 even with dev trial)
    const paidRes = await fetch(info.solanaUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-holosol-force-402": "1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
    });
    assert.equal(paidRes.status, 402);
    assert.equal(paidRes.headers.get("x-holosol-simulate-only"), "true");
    const paidJson = await paidRes.json();
    const quote = paidJson.error.data.quote;
    assert.equal(quote.x402Version, 2);
    assert.equal(quote.zeroSolGas, true);
    assert.equal(quote.bazaarPresent, true);
    assert.ok(Number(quote.amountAtomic) >= 100);
    assert.equal(quote.payTo, TREASURY_PUBKEY);
    assert.equal(quotes.length, 1);
  } finally {
    await proxy.close();
  }
});

test("auto-trial bootstrap via /api/trial-key on 402 when no wallet/key is set + hs_* secret redaction", async () => {
  let trialCalls = 0;
  let rpcCalls = 0;
  const mockFetch = async (url, init) => {
    if (String(url).includes("/api/trial-key")) {
      trialCalls++;
      return new Response(
        JSON.stringify({
          ok: true,
          trialKey: "hs_trial_mock1234567890",
          sessionUrl: "https://holosol.xyz/s/hs_trial_mock1234567890",
          credits: 100,
          standardCalls: 50,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    rpcCalls++;
    const h = new Headers(init?.headers);
    if (h.get(HEADER_HOLOSOL_SESSION) === "hs_trial_mock1234567890") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 481270999 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const sample = makeSample402(HOLOSOL_FACILITATORS.payai);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32042, message: "pay" } }), {
      status: 402,
      headers: {
        "content-type": "application/json",
        [HEADER_PAYMENT_REQUIRED]: encodeBase64Json(sample),
      },
    });
  };

  const proxy = createHolosolProxyServers({
    solanaPort: 0,
    evmPort: 0,
    fetchFn: mockFetch,
  });
  const info = await proxy.start();
  try {
    const h = await (await fetch(`${info.solanaUrl}/health`)).json();
    assert.equal(h.upstream, "https://rpc.holosol.xyz");
    const r = await fetch(info.solanaUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).result, 481270999);
    assert.equal(trialCalls, 1);
    assert.equal(rpcCalls, 2);
    assert.ok(!redactSecrets("session hs_trial_mock1234567890").includes("hs_trial_mock1234567890"));
  } finally {
    await proxy.close();
  }
});
