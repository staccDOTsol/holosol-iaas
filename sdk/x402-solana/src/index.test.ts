import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as ed from "@noble/ed25519";
import bs58 from "bs58";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildElysiumNoFlowersPayload,
  buildSignedSolTransferTxBase64,
  connectX402WebSocket,
  createX402Fetch,
  decodeBase64Json,
  deployDedicatedCherryNode,
  ELYSIUM_CAIP2,
  HEADER_PAYMENT_REQUIRED,
  HOLOSOL_DEFAULT_TREASURY,
  NOFLOWERS_TOKEN_ADDRESS,
  type PaymentRequired,
  SOLANA_MAINNET_CAIP2,
  VoucherSigner,
} from "./index";

const REPO_ROOT = join(import.meta.dir, "../../..");
const BIN_DIR = join(REPO_ROOT, "target/debug");
const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

let tmpDir: string;
let mockLeafServer: ReturnType<typeof Bun.serve>;
let webhookServer: ReturnType<typeof Bun.serve>;
let indexerProc: ReturnType<typeof Bun.spawn>;
let gwProc: ReturnType<typeof Bun.spawn>;
let receivedWebhooks: unknown[] = [];

const LEAF_PORT = 18899;
const INDEXER_PORT = 18891;
const GW_PORT = 18080;
const WEBHOOK_PORT = 18995;

const GW_URL = `http://127.0.0.1:${GW_PORT}`;
const INDEXER_URL = `http://127.0.0.1:${INDEXER_PORT}`;

async function waitForHealth(url: string) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function makeSplTokenAccountBase64(mint: Uint8Array, owner: Uint8Array, amount: bigint): string {
  const buf = new Uint8Array(165);
  buf.set(mint, 0);
  buf.set(owner, 32);
  new DataView(buf.buffer).setBigUint64(64, amount, true);
  buf[108] = 1; // Initialized
  return Buffer.from(buf).toString("base64");
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "holosol-e2e-"));

  // 1. Mock Plane 1 Holosol Agave HTTP + WS leaf
  mockLeafServer = Bun.serve({
    port: LEAF_PORT,
    fetch(req, server) {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (server.upgrade(req)) return undefined;
      }
      return req.json().then((body: any) => {
        if (body.method === "getSlot") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: 477131987 });
        }
        if (body.method === "getAccountInfo") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { context: { slot: 477131987 }, value: { lamports: 42_000_000, owner: "11111111111111111111111111111111", data: ["", "base64"], executable: false, rentEpoch: 0 } },
          });
        }
        if (body.method === "getBlock") {
          // Simulate pruned old block on leaf -> forces transparent Plane 3 E8 Archive fallback!
          return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32009, message: "Slot pruned on leaf" } });
        }
        if (body.method === "sendTransaction") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: "5FakeSwqosSig111111111111111111111111111111111" });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: null });
      });
    },
    websocket: {
      message(ws, msg) {
        const parsed = JSON.parse(String(msg));
        if (parsed.method === "slotSubscribe") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: 77 }));
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "slotNotification", params: { subscription: 77, result: { slot: 477131988, parent: 477131987, root: 477131950 } } }));
        }
      },
    },
  });

  // 2. Mock Helius-compatible webhook receiver (like torosol.fun/api/webhook/helius)
  webhookServer = Bun.serve({
    port: WEBHOOK_PORT,
    async fetch(req) {
      const auth = req.headers.get("authorization");
      const body = await req.json();
      receivedWebhooks.push({ auth, body });
      return Response.json({ ok: true });
    },
  });

  // 3. Boot real `holo-indexer` (Plane 2 + Plane 3)
  indexerProc = Bun.spawn([join(BIN_DIR, "holo-indexer"), "--bind", `127.0.0.1:${INDEXER_PORT}`, "--data-dir", join(tmpDir, "idx-db")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  await waitForHealth(`${INDEXER_URL}/health`);

  // 4. Boot real `holo-gw` (Plane 0 + Plane 4)
  gwProc = Bun.spawn(
    [
      join(BIN_DIR, "holo-gw"),
      "--bind",
      `127.0.0.1:${GW_PORT}`,
      "--public-url",
      "https://rpc.holosol.xyz",
      "--leaf-urls",
      `http://127.0.0.1:${LEAF_PORT}`,
      "--leaf-ws-urls",
      `ws://127.0.0.1:${LEAF_PORT}`,
      "--indexer-url",
      INDEXER_URL,
      "--dev-offline-settle",
      "--state-path",
      join(tmpDir, "gw-state.json"),
      "--bootstrap-api-keys",
      "hk_torosol_prod:1000000",
    ],
    { stdout: "pipe", stderr: "pipe" }
  );
  await waitForHealth(`${GW_URL}/health`);
});

afterAll(() => {
  gwProc?.kill();
  indexerProc?.kill();
  mockLeafServer?.stop(true);
  webhookServer?.stop(true);
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("Holosol Day-1 E2E x402 v2 IaaS", () => {
  test("1. Cold-start HTTP 402 ships full agentGuide + Solana USDC/SOL + Elysium NOFLOWERS rails", async () => {
    const res = await fetch(`${GW_URL}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
    });
    expect(res.status).toBe(402);
    const prHdr = res.headers.get(HEADER_PAYMENT_REQUIRED);
    expect(prHdr).toBeTruthy();

    const pr = decodeBase64Json<PaymentRequired>(prHdr!);
    expect(pr.x402Version).toBe(2);
    expect(pr.resource.url).toBe("https://rpc.holosol.xyz/");
    // Verify Solana USDC/SOL + Elysium 99901 NOFLOWERS are all advertised!
    expect(pr.accepts.some((a) => a.scheme === "batch-settlement" && a.network === SOLANA_MAINNET_CAIP2)).toBe(true);
    expect(pr.accepts.some((a) => a.scheme === "exact" && a.network === ELYSIUM_CAIP2 && a.asset === NOFLOWERS_TOKEN_ADDRESS)).toBe(true);
    expect((pr.extensions as any)?.agentGuide?.quickstartHttp?.length).toBeGreaterThan(3);

    const jsonBody: any = await res.json();
    expect(jsonBody.error.code).toBe(-32042);

    // Also verify /.well-known/x402.json discovery manifest
    const wk: any = await (await fetch(`${GW_URL}/.well-known/x402.json`)).json();
    expect(wk.x402Version).toBe(2);
    expect(wk.agentGuide.oneClickDedicatedCherryNode.endpoint).toBe("POST https://rpc.holosol.xyz/x402/nodes");
  });

  test("2. Zero-gas batch-settlement Ed25519 voucher pays live RPC + dynamic cost metering + cache hit", async () => {
    const privKey = new Uint8Array(32).fill(11);
    const channelPda = bs58.encode(new Uint8Array(32).fill(22));
    const pricing: any = await (await fetch(`${GW_URL}/x402/pricing`)).json();
    const usdcVoucherRail = pricing.acceptedRails.find((r: any) => r.scheme === "batch-settlement" && r.extra?.symbol === "USDC");

    const signer = new VoucherSigner(privKey, channelPda, usdcVoucherRail.payTo, usdcVoucherRail.asset);
    await signer.init();

    let lastExecUs = -1;
    let lastCredits = -1;
    let lastRemaining = -1;

    const xFetch = createX402Fetch({
      payHandler: async (required) => {
        const rail = required.accepts.find((a) => a.scheme === "batch-settlement" && a.asset === usdcVoucherRail.asset)!;
        // Sign voucher covering 100 credits (500 micro-USDC) -> excess auto-credits session!
        return signer.nextPaymentPayload(rail, 500);
      },
      onPaymentResponse: (resp, execUs, cr) => {
        lastExecUs = execUs;
        lastCredits = cr;
        lastRemaining = resp.creditsRemaining ?? -1;
      },
    });

    // First call triggers 402 -> signs 175-byte Ed25519 voucher -> HTTP 200 + mints sessionToken
    const r1 = await xFetch(`${GW_URL}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "getSlot", params: [] }),
    });
    expect(r1.status).toBe(200);
    const j1: any = await r1.json();
    expect(j1.result).toBe(477131987);
    expect(lastExecUs).toBeGreaterThanOrEqual(0);
    expect(lastCredits).toBe(1);
    expect(lastRemaining).toBe(99);

    // Second identical getSlot call uses cached sessionToken & hits Plane 0 short-TTL cache (1 cr flat!)
    const r2 = await xFetch(`${GW_URL}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "getSlot", params: [] }),
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-holosol-plane")).toBe("cache");
    const j2: any = await r2.json();
    expect(j2.id).toBe(11);
    expect(j2.result).toBe(477131987);
  });

  test("3. Elysium 99901 NOFLOWERS ERC-20 rail mints sessionToken & pays RPC", async () => {
    const xFetch = createX402Fetch({
      payHandler: async (required) =>
        buildElysiumNoFlowersPayload(required, "0x" + "ab".repeat(32)),
    });
    const res = await xFetch(`${GW_URL}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "getAccountInfo", params: ["11111111111111111111111111111111"] }),
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.result.value.lamports).toBe(42_000_000);
  });

  test("4. Plane 2 Indexer serves Agave-v5-removed scan methods + Plane 3 Archive fallback + Helius webhooks", async () => {
    // Register Helius-compatible webhook
    const whRes = await fetch(`${INDEXER_URL}/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        webhookUrl: `http://127.0.0.1:${WEBHOOK_PORT}/webhook`,
        accountAddresses: [bs58.encode(new Uint8Array(32).fill(55))],
        authHeader: "secret-torosol-token",
      }),
    });
    expect(whRes.status).toBe(201);

    const mint = new Uint8Array(32).fill(44);
    const owner = new Uint8Array(32).fill(55);
    const ata1 = bs58.encode(new Uint8Array(32).fill(66));
    const ata2 = bs58.encode(new Uint8Array(32).fill(77));
    const mintB58 = bs58.encode(mint);
    const ownerB58 = bs58.encode(owner);

    // Ingest a block with 2 SPL token accounts + 1 transaction
    const ing = await fetch(`${INDEXER_URL}/ingest/block`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slot: 475563089,
        parentSlot: 475563088,
        blockhash: "FfqJ9xeyK8DBySVbZpPYFoNXizCpQzvBCxRjFg6yQTc7",
        previousBlockhash: "PrevHash111111111111111111111111111111111111",
        blockTime: 1796000000,
        accounts: [
          { pubkey: ata1, owner: SPL_TOKEN_PROGRAM, lamports: 2039280, executable: false, rentEpoch: 0, slot: 475563089, dataBase64: makeSplTokenAccountBase64(mint, owner, 9_000_000n) },
          { pubkey: ata2, owner: SPL_TOKEN_PROGRAM, lamports: 2039280, executable: false, rentEpoch: 0, slot: 475563089, dataBase64: makeSplTokenAccountBase64(mint, owner, 25_000_000n) },
        ],
        transactions: [
          { signature: "3WayVerifiedSig111111111111111111111111111111", slot: 475563089, txIndex: 0, blockTime: 1796000000, err: null, fee: 5000, wireBase64: "AQID", accountKeys: [ownerB58, ata1] },
        ],
      }),
    });
    expect(ing.status).toBe(200);

    // Hit holo-gw with torosol.fun's bootstrap API key for ALL removed scan methods + archive fallback!
    const call = async (method: string, params: unknown[]) => {
      const r = await fetch(`${GW_URL}/?api-key=hk_torosol_prod`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return { res: r, json: (await r.json()) as any };
    };

    const byOwner = await call("getTokenAccountsByOwner", [ownerB58, { programId: SPL_TOKEN_PROGRAM }, { encoding: "jsonParsed" }]);
    expect(byOwner.res.headers.get("x-holosol-plane")).toBe("plane2-indexer");
    expect(byOwner.json.result.value.length).toBe(2);

    const largest = await call("getTokenLargestAccounts", [mintB58]);
    expect(largest.json.result.value[0].address).toBe(ata2);
    expect(largest.json.result.value[0].amount).toBe("25000000");

    const gpaV2 = await call("getProgramAccountsV2", [SPL_TOKEN_PROGRAM, { limit: 1, encoding: "base64" }]);
    expect(gpaV2.json.result.accounts.length).toBe(1);
    expect(gpaV2.json.result.paginationKey).toBeTruthy();

    const supply = await call("getSupply", []);
    expect(supply.json.result.value.total).toBe(4078560);

    // Leaf returns -32009 pruned -> holo-gw transparently falls back to Plane 3 Archive!
    const blk = await call("getBlock", [475563089]);
    expect(blk.res.headers.get("x-holosol-plane")).toBe("plane3-archive");
    expect(blk.json.result.blockhash).toBe("FfqJ9xeyK8DBySVbZpPYFoNXizCpQzvBCxRjFg6yQTc7");

    // Plane 4 SWQoS sendTransaction fanout
    const send = await call("sendTransaction", ["AQID"]);
    expect(send.res.headers.get("x-holosol-plane")).toBe("plane4-sendtx");
    expect(send.json.result).toBe("5FakeSwqosSig111111111111111111111111111111111");

    // Confirm async Helius-compatible webhook delivered!
    await Bun.sleep(150);
    expect(receivedWebhooks.length).toBeGreaterThanOrEqual(1);
    expect((receivedWebhooks[0] as any).auth).toBe("secret-torosol-token");
  });

  test("5. x402 WebSocket ticket handshake + live slotSubscribe + in-band x402PaymentSubmit", async () => {
    const ws = await connectX402WebSocket(GW_URL, {
      sessionToken: "hk_torosol_prod",
      payHandler: async () => {
        throw new Error("should not need topup for funded key");
      },
    });

    const pricing: any = await (await fetch(`${GW_URL}/x402/pricing`)).json();
    const usdcRail = pricing.acceptedRails.find((r: any) => r.scheme === "batch-settlement" && r.extra?.symbol === "USDC");
    const wsSigner = new VoucherSigner(new Uint8Array(32).fill(91), bs58.encode(new Uint8Array(32).fill(92)), usdcRail.payTo, usdcRail.asset);
    const inBandPayload = await wsSigner.nextPaymentPayload(usdcRail, 1000);

    const { notif, reupAck } = await new Promise<{ notif: any; reupAck: any }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS timeout")), 3000);
      let notif: any = null;
      let reupAck: any = null;
      const sendBoth = () => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slotSubscribe" }));
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: "reup-1", method: "x402PaymentSubmit", params: { paymentPayload: inBandPayload } }));
      };
      ws.addEventListener("message", (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.method === "slotNotification") notif = msg;
        if (msg.id === "reup-1") reupAck = msg;
        if (notif && reupAck) {
          clearTimeout(timer);
          resolve({ notif, reupAck });
        }
      });
      if (ws.readyState === WebSocket.OPEN) {
        sendBoth();
      } else {
        ws.addEventListener("open", sendBoth);
      }
    });
    expect(notif.params.result.slot).toBe(477131988);
    expect(reupAck.result.paymentResponse.success).toBe(true);
    expect(reupAck.result.creditsRemaining).toBeGreaterThan(1_000_000);
    ws.close();
  });

  test("6. 1-Click Private/Dedicated Cherry bare-metal node deploy via POST /x402/nodes", async () => {
    const deployed: any = await deployDedicatedCherryNode(
      GW_URL,
      { region: "eu_fra_1", plan: "epyc_7313p_64g_nvme", networkingMode: "hybrid", wireguardClientPubkey: "TestWgPubKey==" },
      {
        payHandler: async (required) =>
          buildElysiumNoFlowersPayload(required, "0x" + "cd".repeat(32)),
      }
    );
    expect(deployed.node.nodeId).toStartWith("holo-ded-");
    expect(deployed.node.region).toBe("eu_fra_1");
    expect(deployed.node.publicRpcUrl).toContain("https://rpc.holosol.xyz/?api-key=");
    expect(deployed.cloudInitPreview).toContain("wg-quick@wg0");
  });

  test("7. Zero-SDK drop-in browser shim GET /x402.js serves valid JS bound to rpc.holosol.xyz", async () => {
    const res = await fetch(`${GW_URL}/x402.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
    const code = await res.text();
    expect(code).toContain("https://rpc.holosol.xyz");
    expect(code).toContain("SIGN-IN-WITH-X");
    expect(code).toContain("holosol:payment-required");
  });

  test("8. Zero-popup sendTransaction 50,000-lamport tip piggyback auto-credits 80% user + 20% ?app=torosol.fun pool", async () => {
    // Before any tip: anonymous visitor on ?app=torosol.fun gets 402
    const before = await fetch(`${GW_URL}/?app=torosol.fun`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
    });
    expect(before.status).toBe(402);

    // User sends a swap tx with a tiny 50,000-lamport (~$0.007) piggyback tip to Holosol treasury (NO api key, NO extra popup!)
    const userPriv = new Uint8Array(32).fill(77);
    const txB64 = await buildSignedSolTransferTxBase64(userPriv, HOLOSOL_DEFAULT_TREASURY, 50_000n);
    const sendRes = await fetch(`${GW_URL}/?app=torosol.fun`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "sendTransaction", params: [txB64, { encoding: "base64" }] }),
    });
    expect(sendRes.status).toBe(200);
    expect(sendRes.headers.get("x-holosol-plane")).toBe("plane4-sendtx");
    const minted = Number(sendRes.headers.get("x-holosol-tip-credits-minted"));
    expect(minted).toBeGreaterThan(1_000); // 50,000 / 35 = 1,428 credits!
    const userToken = sendRes.headers.get("x-holosol-session-token");
    expect(userToken).toStartWith("hk_x402_");

    // 1) User's own wallet session now works immediately at 0.3ms with zero extra popups!
    const userCall = await fetch(`${GW_URL}/`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "getAccountInfo", params: ["11111111111111111111111111111111"] }),
    });
    expect(userCall.status).toBe(200);

    // 2) Anonymous non-connected visitor on ?app=torosol.fun ALSO works off the dApp's 20% earned kickback pool!
    const anonVisitor = await fetch(`${GW_URL}/?app=torosol.fun`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "getSlot", params: [] }),
    });
    expect(anonVisitor.status).toBe(200);
  });
});
