import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as ed from "@noble/ed25519";
import bs58 from "bs58";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildElysiumNoFlowersPayload,
  buildSignedSolTransferTxBase64,
  buildYellowstoneSubscribeRequest,
  connectHoloStream,
  connectX402WebSocket,
  createX402Fetch,
  decodeBase64Json,
  deployDedicatedCherryNode,
  ELYSIUM_CAIP2,
  encodeBase64Json,
  fetchStreamInfo,
  getYellowstoneGrpcConfig,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  HOLOSOL_DEFAULT_GRPC_ENDPOINT,
  HOLOSOL_DEFAULT_TREASURY,
  type HoloStreamAccountEvent,
  type HoloStreamEntryEvent,
  type HoloStreamInfo,
  type HoloStreamReconnectEvent,
  type HoloStreamReplayCompleteEvent,
  type HoloStreamSlotEvent,
  type HoloStreamTransactionEvent,
  NOFLOWERS_TOKEN_ADDRESS,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentResponse,
  serializeHoloStreamRequest,
  SOLANA_MAINNET_CAIP2,
  VoucherSigner,
  YELLOWSTONE_COMMITMENT_LEVEL,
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
        if (server.upgrade(req, { data: undefined })) return undefined;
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

describe("Holosol LaserStream-Parity Streaming SDK", () => {
  test("9. serializeHoloStreamRequest normalizes single and named filters cleanly", () => {
    const rawBytes = new Uint8Array([1, 2, 3, 4]);
    const serialized = serializeHoloStreamRequest({
      fromSlot: 477131900,
      commitment: "confirmed",
      accounts: {
        pubkey: "So11111111111111111111111111111111111111112",
        owner: [SPL_TOKEN_PROGRAM, SPL_TOKEN_PROGRAM],
        memcmp: [
          { offset: 32, base58: "11111111111111111111111111111111" },
          { offset: 64, base64: "AQIDBA==" },
          { offset: 96, bytes: rawBytes },
        ],
        datasize: 165,
        dataSlice: { offset: 0, length: 72 },
        nonemptyTxnSignature: true,
      },
      transactions: {
        vote: false,
        failed: false,
        accountInclude: ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"],
        accountExclude: ["Vote111111111111111111111111111111111111111"],
        accountRequired: [SPL_TOKEN_PROGRAM],
      },
      slots: { filterByCommitment: true },
      entries: true,
    });

    expect(serialized).toEqual({
      fromSlot: 477131900,
      commitment: "confirmed",
      accounts: {
        pubkey: ["So11111111111111111111111111111111111111112"],
        owner: [SPL_TOKEN_PROGRAM],
        memcmp: [
          { offset: 32, base58: "11111111111111111111111111111111" },
          { offset: 64, base64: "AQIDBA==" },
          { offset: 96, base58: bs58.encode(rawBytes) },
        ],
        datasize: 165,
        dataSlice: { offset: 0, length: 72 },
        nonemptyTxnSignature: true,
      },
      transactions: {
        vote: false,
        failed: false,
        accountInclude: ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"],
        accountExclude: ["Vote111111111111111111111111111111111111111"],
        accountRequired: [SPL_TOKEN_PROGRAM],
      },
      slots: { filterByCommitment: true },
      entries: true,
    });

    // Cursor override replaces fromSlot on reconnect
    const resumed = serializeHoloStreamRequest({ fromSlot: 477131900, slots: true }, 477131942);
    expect(resumed.fromSlot).toBe(477131942);

    // Named filter maps preserve map keys
    const named = serializeHoloStreamRequest({
      accounts: {
        vaults: { owner: SPL_TOKEN_PROGRAM, datasize: 165 },
        mints: { pubkey: ["MintA", "MintB"] },
      },
      transactions: {
        swaps: { vote: false, accountInclude: ["OrcaWhirlpool"] },
      },
    });
    expect(named.accounts).toEqual({
      vaults: { owner: [SPL_TOKEN_PROGRAM], datasize: 165 },
      mints: { pubkey: ["MintA", "MintB"] },
    });
    expect(named.transactions).toEqual({
      swaps: { vote: false, accountInclude: ["OrcaWhirlpool"] },
    });

    expect(() => serializeHoloStreamRequest({ fromSlot: -1 })).toThrow("Invalid fromSlot");
  });

  test("10. getYellowstoneGrpcConfig and buildYellowstoneSubscribeRequest match Dragon's Mouth", () => {
    const rawFilterBytes = new Uint8Array([9, 8, 7]);
    const cfg = getYellowstoneGrpcConfig({
      sessionToken: "hk_x402_grpc_token",
      grpcOptions: { "grpc.keepalive_time_ms": 15_000 },
      filter: {
        fromSlot: 477132000n,
        commitment: "finalized",
        accounts: {
          vaults: {
            pubkey: ["Vault1", "Vault2"],
            owner: SPL_TOKEN_PROGRAM,
            memcmp: [
              { offset: 0, base58: "MintPubkey58" },
              { offset: 32, bytes: rawFilterBytes },
            ],
            datasize: 165,
            dataSlice: [
              { offset: 0, length: 72 },
              { offset: 0, length: 72 },
            ],
          },
        },
        transactions: {
          vote: false,
          failed: false,
          accountInclude: ["ProgramA"],
          accountExclude: ["ProgramB"],
          accountRequired: ["ProgramC"],
        },
        slots: true,
        entries: true,
      },
    });

    expect(cfg.endpoint).toBe(HOLOSOL_DEFAULT_GRPC_ENDPOINT);
    expect(cfg.endpoint).toBe("https://grpc.holosol.xyz");
    expect(cfg.xToken).toBe("hk_x402_grpc_token");
    expect(cfg.grpcOptions["grpc.max_receive_message_length"]).toBe(64 * 1024 * 1024);
    expect(cfg.grpcOptions["grpc.keepalive_time_ms"]).toBe(15_000);
    expect(cfg.grpcOptions["grpc.keepalive_permit_without_calls"]).toBe(1);

    const sub = cfg.subscribeRequest!;
    expect(sub.fromSlot).toBe("477132000");
    expect(sub.commitment).toBe(YELLOWSTONE_COMMITMENT_LEVEL.finalized);
    expect(sub.commitment).toBe(2);
    expect(sub.accounts.vaults).toEqual({
      account: ["Vault1", "Vault2"],
      owner: [SPL_TOKEN_PROGRAM],
      filters: [
        { memcmp: { offset: "0", base58: "MintPubkey58" } },
        { memcmp: { offset: "32", bytes: rawFilterBytes } },
        { datasize: "165" },
      ],
    });
    // Duplicate dataSlice entries are deduplicated into accountsDataSlice
    expect(sub.accountsDataSlice).toEqual([{ offset: "0", length: "72" }]);
    expect(sub.transactions.transactions).toEqual({
      vote: false,
      failed: false,
      accountInclude: ["ProgramA"],
      accountExclude: ["ProgramB"],
      accountRequired: ["ProgramC"],
    });
    expect(sub.slots).toEqual({ slots: {} });
    expect(sub.entry).toEqual({ entry: {} });
    expect(sub.blocks).toEqual({});
    expect(sub.blocksMeta).toEqual({});

    // Direct helper matches cfg.buildSubscribeRequest
    const direct = buildYellowstoneSubscribeRequest({
      commitment: "processed",
      slots: { filterByCommitment: true },
    });
    expect(direct.commitment).toBe(0);
    expect(direct.slots).toEqual({ slots: { filterByCommitment: true } });
    expect(cfg.buildSubscribeRequest({ commitment: "confirmed" }).commitment).toBe(1);
  });

  test("11. fetchStreamInfo fetches GET /stream/info telemetry cleanly", async () => {
    const sampleInfo: HoloStreamInfo = {
      grpcEndpoint: "https://grpc.holosol.xyz",
      wsEndpoint: "wss://rpc.holosol.xyz/ws",
      streamEndpoint: "https://rpc.holosol.xyz/x402/stream",
      ramRingCapacitySlots: 4096,
      ramRingBufferedSlots: 4096,
      firstAvailableReplaySlot: 477100000,
      headSlot: 477132100,
      e8ArchiveSlots: 24750,
      peerRegions: ["fra-1", "eu-1"],
      activeGrpcStreams: 7,
      activeSseStreams: 3,
      activeWsConnections: 19,
      firstSeenDedupedCount: 12840,
      replayedEventsTotal: 95120,
      nodeRegion: "fra-1",
    };

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/stream/info") {
          return Response.json(sampleInfo);
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const base = `http://127.0.0.1:${server.port}`;
      const info = await fetchStreamInfo(base);
      expect(info.grpcEndpoint).toBe("https://grpc.holosol.xyz");
      expect(info.ramRingCapacitySlots).toBe(4096);
      expect(info.e8ArchiveSlots).toBe(24750);
      expect(info.peerRegions).toEqual(["fra-1", "eu-1"]);

      // Also works when full /stream/info path is passed directly
      const infoDirect = await fetchStreamInfo(`${base}/stream/info`);
      expect(infoDirect.headSlot).toBe(477132100);

      await expect(fetchStreamInfo(`${base}/missing`)).rejects.toThrow("HTTP 404");
    } finally {
      server.stop(true);
    }
  });

  test("12. connectHoloStream replays fromSlot NDJSON + emits typed slot/account/tx/entry/replayComplete events", async () => {
    const seenAuths: Array<{
      xToken: string | null;
      bearer: string | null;
      accept: string | null;
    }> = [];
    let seenBody: any = null;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/x402/stream") {
          return new Response("not found", { status: 404 });
        }
        seenAuths.push({
          xToken: req.headers.get("x-token"),
          bearer: req.headers.get("authorization"),
          accept: req.headers.get("accept"),
        });
        seenBody = await req.json();

        const lines = [
          JSON.stringify({
            type: "slot",
            slot: 477131900,
            parent: 477131899,
            status: "confirmed",
            isReplay: true,
            region: "fra-1",
          }),
          JSON.stringify({
            type: "account",
            slot: 477131900,
            pubkey: "VaultPubkey11111111111111111111111111111111",
            owner: SPL_TOKEN_PROGRAM,
            lamports: 2039280,
            executable: false,
            rentEpoch: 0,
            dataBase64: "AQIDBA==",
            isReplay: true,
          }),
          JSON.stringify({
            type: "transaction",
            slot: 477131901,
            signature: "5ReplayTxSig1111111111111111111111111111111",
            isVote: false,
            err: null,
            fee: 5000,
            accountKeys: ["Payer111", "VaultPubkey11111111111111111111111111111111"],
            isReplay: true,
          }),
          JSON.stringify({
            type: "replayComplete",
            fromSlot: 477131900,
            toSlot: 477131901,
            headSlot: 477131901,
            replayedCount: 3,
            tier: "ram",
          }),
          JSON.stringify({ type: "ping", id: 1, slot: 477131901 }),
          JSON.stringify({
            type: "entry",
            slot: 477131902,
            index: 0,
            numHashes: 16,
            hash: "EntryHash1111111111111111111111111111111111",
            executedTransactionCount: 4,
            isReplay: false,
          }),
          JSON.stringify({
            type: "slot",
            slot: 477131902,
            parent: 477131901,
            status: "processed",
            isReplay: false,
            region: "eu-1",
          }),
        ];

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const line of lines) {
              controller.enqueue(encoder.encode(`${line}\n`));
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      },
    });

    const slots: HoloStreamSlotEvent[] = [];
    const accounts: HoloStreamAccountEvent[] = [];
    const txs: HoloStreamTransactionEvent[] = [];
    const entries: HoloStreamEntryEvent[] = [];
    const replays: HoloStreamReplayCompleteEvent[] = [];
    const errors: Error[] = [];

    let resolveDone!: () => void;
    const allReceived = new Promise<void>((r) => {
      resolveDone = r;
    });

    const handle = connectHoloStream({
      rpcUrl: `http://127.0.0.1:${server.port}`,
      sessionToken: "hk_stream_live_token",
      fromSlot: 477131900,
      commitment: "confirmed",
      accounts: { owner: SPL_TOKEN_PROGRAM, datasize: 165, dataSlice: { offset: 0, length: 72 } },
      transactions: { vote: false, failed: false },
      slots: true,
      entries: true,
      reconnect: false,
      onSlot: (e) => {
        slots.push(e);
        if (e.slot === 477131902) resolveDone();
      },
      onAccount: (e) => {
        accounts.push(e);
      },
      onTransaction: (e) => {
        txs.push(e);
      },
      onEntry: (e) => {
        entries.push(e);
      },
      onReplayComplete: (e) => {
        replays.push(e);
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    try {
      await allReceived;
      // Let advanceCursor run right after onSlot resolves
      await Bun.sleep(10);

      expect(errors).toEqual([]);
      expect(seenAuths).toEqual([
        {
          xToken: "hk_stream_live_token",
          bearer: "Bearer hk_stream_live_token",
          accept: "application/x-ndjson",
        },
      ]);
      expect(seenBody.fromSlot).toBe(477131900);
      expect(seenBody.commitment).toBe("confirmed");
      expect(seenBody.accounts.owner).toEqual([SPL_TOKEN_PROGRAM]);
      expect(seenBody.transactions).toEqual({ vote: false, failed: false });

      expect(slots.map((s) => s.slot)).toEqual([477131900, 477131902]);
      expect(accounts.length).toBe(1);
      expect(accounts[0].dataBase64).toBe("AQIDBA==");
      expect(txs.length).toBe(1);
      expect(txs[0].signature).toBe("5ReplayTxSig1111111111111111111111111111111");
      expect(entries.length).toBe(1);
      expect(entries[0].executedTransactionCount).toBe(4);
      expect(replays).toEqual([
        {
          type: "replayComplete",
          fromSlot: 477131900,
          toSlot: 477131901,
          headSlot: 477131901,
          replayedCount: 3,
          tier: "ram",
        },
      ]);

      expect(handle.getLastSlot()).toBe(477131902);
      const st = handle.getStats();
      expect(st.eventsReceived).toBe(5);
      expect(st.replayedEventsReceived).toBe(3);
      expect(st.pingsReceived).toBe(1);
      expect(st.errorsCount).toBe(0);
      expect(st.bytesReceived).toBeGreaterThan(0);

      handle.close();
      await handle.closed;
      expect(handle.getStats().closed).toBe(true);
      expect(handle.getStats().connected).toBe(false);
    } finally {
      handle.close();
      await handle.closed;
      server.stop(true);
    }
  });

  test("13. connectHoloStream auto-reconnects on drop with fromSlot = lastProcessedSlot + 1 (zero missed slots)", async () => {
    const requestedFromSlots: Array<number | undefined> = [];
    let callCount = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        callCount += 1;
        const body = (await req.json()) as { fromSlot?: number };
        requestedFromSlots.push(body.fromSlot);

        // Attempt 2 simulates a transient 503 outage to prove backoff retry preserves exact cursor!
        if (callCount === 2) {
          return new Response("upstream leaf failover", { status: 503 });
        }

        const start = body.fromSlot ?? 477131900;
        const encoder = new TextEncoder();

        // Attempt 1 delivers slots 477131900..477131902 then abruptly closes EOF
        if (callCount === 1) {
          const chunk = [start, start + 1, start + 2]
            .map((slot) => JSON.stringify({ type: "slot", slot, parent: slot - 1 }))
            .join("\n");
          return new Response(`${chunk}\n`, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          });
        }

        // Attempt 3 resumes cleanly at 477131903..477131905 and stays open until client closes
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const slot of [start, start + 1, start + 2]) {
              controller.enqueue(
                encoder.encode(`${JSON.stringify({ type: "slot", slot, parent: slot - 1 })}\n`)
              );
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      },
    });

    const receivedSlots: number[] = [];
    const reconnects: HoloStreamReconnectEvent[] = [];
    const errors: Error[] = [];
    let resolveDone!: () => void;
    const reachedTarget = new Promise<void>((r) => {
      resolveDone = r;
    });

    const handle = connectHoloStream({
      rpcUrl: `http://127.0.0.1:${server.port}`,
      sessionToken: "hk_reconnect_test",
      fromSlot: 477131900,
      slots: true,
      reconnect: {
        enabled: true,
        initialDelayMs: 15,
        maxDelayMs: 100,
        multiplier: 2,
        jitter: 0,
      },
      onSlot: (evt) => {
        receivedSlots.push(evt.slot);
        if (evt.slot === 477131905) resolveDone();
      },
      onReconnect: (evt) => {
        reconnects.push(evt);
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    try {
      await reachedTarget;
      await Bun.sleep(10);
      handle.close();
      await handle.closed;

      // Continuous contiguous sequence 477131900..477131905 with ZERO missed slots and ZERO dupes!
      expect(receivedSlots).toEqual([
        477131900, 477131901, 477131902, 477131903, 477131904, 477131905,
      ]);
      // Request 1: initial 477131900; Request 2 (503): 477131903; Request 3: 477131903
      expect(requestedFromSlots).toEqual([477131900, 477131903, 477131903]);
      expect(reconnects.length).toBe(2);
      expect(reconnects[0].attempt).toBe(1);
      expect(reconnects[0].fromSlot).toBe(477131903);
      expect(reconnects[0].delayMs).toBe(15);
      // After 503 failure with 0 frames, consecutive backoff doubled to 30ms
      expect(reconnects[1].attempt).toBe(2);
      expect(reconnects[1].fromSlot).toBe(477131903);
      expect(reconnects[1].delayMs).toBe(30);
      expect(errors.length).toBe(1);
      expect(errors[0].message).toContain("HTTP 503");
      expect(handle.getLastSlot()).toBe(477131905);
      expect(handle.getStats().reconnects).toBe(2);
    } finally {
      handle.close();
      await handle.closed;
      server.stop(true);
    }
  });

  test("14. connectHoloStream handles HTTP 402 auto-retry and caches minted sessionToken across reconnects", async () => {
    const mintedToken = "hk_x402_stream_minted_999";
    let http402Count = 0;
    let paidAttempts = 0;
    const reconnectAuthSeen: Array<{ xToken: string | null; bearer: string | null }> = [];
    let openCount = 0;

    const paymentRequired: PaymentRequired = {
      x402Version: 2,
      error: "Stream requires 10 credits to open",
      resource: {
        url: "https://rpc.holosol.xyz/x402/stream",
        description: "Holosol continuous stream",
        mimeType: "application/x-ndjson",
      },
      accepts: [
        {
          scheme: "exact",
          network: ELYSIUM_CAIP2,
          amount: "1000000000000000000",
          asset: NOFLOWERS_TOKEN_ADDRESS,
          payTo: "0x1111111111111111111111111111111111111111",
          maxTimeoutSeconds: 300,
        },
      ],
    };

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const xToken = req.headers.get("x-token");
        const bearer = req.headers.get("authorization");
        const paySig = req.headers.get(HEADER_PAYMENT_SIGNATURE);

        const body = (await req.json()) as { fromSlot?: number };

        if (xToken === mintedToken && bearer === `Bearer ${mintedToken}`) {
          openCount += 1;
          reconnectAuthSeen.push({ xToken, bearer });
          const slot = body.fromSlot ?? 500001;
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(`${JSON.stringify({ type: "slot", slot, parent: slot - 1 })}\n`)
              );
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          });
        }

        if (!paySig) {
          http402Count += 1;
          return new Response(JSON.stringify({ error: "payment required" }), {
            status: 402,
            headers: {
              "content-type": "application/json",
              [HEADER_PAYMENT_REQUIRED]: encodeBase64Json(paymentRequired),
            },
          });
        }

        const decodedPayload = decodeBase64Json<PaymentPayload>(paySig);
        expect(decodedPayload.accepted.network).toBe(ELYSIUM_CAIP2);
        expect(decodedPayload.payload.txHash).toBe("0x" + "ef".repeat(32));
        paidAttempts += 1;
        openCount += 1;

        const payResp: PaymentResponse = {
          success: true,
          transaction: "0x" + "ef".repeat(32),
          network: ELYSIUM_CAIP2,
          creditsCharged: 10,
          creditsRemaining: 9990,
          sessionToken: mintedToken,
        };

        // First paid stream emits slot 500000 then closes EOF to verify reconnect reuses mintedToken without 402!
        return new Response(`${JSON.stringify({ type: "slot", slot: 500000, parent: 499999 })}\n`, {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson",
            [HEADER_PAYMENT_RESPONSE]: encodeBase64Json(payResp),
            "x-holosol-exec-us": "320",
            "x-holosol-actual-credits": "10",
          },
        });
      },
    });

    const slots: number[] = [];
    const paymentResps: PaymentResponse[] = [];
    let resolveDone!: () => void;
    const gotBoth = new Promise<void>((r) => {
      resolveDone = r;
    });

    const handle = connectHoloStream({
      rpcUrl: `http://127.0.0.1:${server.port}`,
      fromSlot: 500000,
      slots: true,
      reconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 50, jitter: 0 },
      payHandler: async (required) =>
        buildElysiumNoFlowersPayload(required, "0x" + "ef".repeat(32)),
      onPaymentResponse: (resp) => {
        paymentResps.push(resp);
      },
      onSlot: (evt) => {
        slots.push(evt.slot);
        if (evt.slot === 500001) resolveDone();
      },
    });

    try {
      await gotBoth;
      await Bun.sleep(10);
      handle.close();
      await handle.closed;

      expect(http402Count).toBe(1);
      expect(paidAttempts).toBe(1);
      expect(openCount).toBe(2);
      expect(slots).toEqual([500000, 500001]);
      expect(paymentResps.length).toBe(1);
      expect(paymentResps[0].sessionToken).toBe(mintedToken);
      expect(reconnectAuthSeen).toEqual([
        {
          xToken: mintedToken,
          bearer: `Bearer ${mintedToken}`,
        },
      ]);
      expect(handle.getStats().payments402).toBe(1);
      expect(handle.getLastSlot()).toBe(500001);
    } finally {
      handle.close();
      await handle.closed;
      server.stop(true);
    }
  });

  test("15. connectHoloStream parses chunked SSE streams, snake_case aliases, and error frames cleanly", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        expect(req.headers.get("accept")).toBe("text/event-stream");
        const encoder = new TextEncoder();
        const rawSse = [
          ": keepalive comment",
          "",
          "event: slot",
          'data: {"slot":600001,"parent_slot":600000,"is_replay":true}',
          "",
          "event: replay_complete",
          'data: {"from_slot":600001,"to_slot":600001,"replayed_count":1,"tier":"archive"}',
          "",
          "event: error",
          'data: {"code":429,"message":"slow consumer warning"}',
          "",
          "event: account",
          'data: {"slot":600002,"pubkey":"AcctSse111","owner":"11111111111111111111111111111111","lamports":999,"executable":false,"rent_epoch":0,"data_base64":"AAAA"}',
          "",
          'data: {"type":"account","slot":600003,"account":{"pubkey":"AcctNested222","owner":"11111111111111111111111111111111","lamports":7,"executable":false,"rent_epoch":0,"data":["BBBB","base64"]}}',
          "",
          "",
        ].join("\n");

        // Slice SSE payload into tiny 17-byte chunks to verify arbitrary chunk boundary reassembly
        const bytes = encoder.encode(rawSse);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 17) {
              controller.enqueue(bytes.slice(i, i + 17));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const slots: HoloStreamSlotEvent[] = [];
    const accounts: HoloStreamAccountEvent[] = [];
    const replays: HoloStreamReplayCompleteEvent[] = [];
    const errors: Error[] = [];

    let resolveDone!: () => void;
    const gotAccount = new Promise<void>((r) => {
      resolveDone = r;
    });

    const handle = connectHoloStream({
      rpcUrl: `http://127.0.0.1:${server.port}`,
      format: "sse",
      sessionToken: "hk_sse_token",
      fromSlot: 600001,
      slots: true,
      accounts: { pubkey: "AcctSse111" },
      reconnect: false,
      onSlot: (e) => {
        slots.push(e);
      },
      onReplayComplete: (e) => {
        replays.push(e);
      },
      onError: (e) => {
        errors.push(e);
      },
      onAccount: (e) => {
        accounts.push(e);
        if (accounts.length === 2) resolveDone();
      },
    });

    try {
      await gotAccount;
      await Bun.sleep(10);
      handle.close();
      await handle.closed;

      expect(slots).toEqual([{ type: "slot", slot: 600001, parent: 600000, isReplay: true }]);
      expect(replays).toEqual([
        { type: "replayComplete", fromSlot: 600001, toSlot: 600001, replayedCount: 1, tier: "archive" },
      ]);
      expect(errors.length).toBe(1);
      expect(errors[0].message).toContain("slow consumer warning");
      expect(accounts.length).toBe(2);
      expect(accounts[0].pubkey).toBe("AcctSse111");
      expect(accounts[0].dataBase64).toBe("AAAA");
      expect(accounts[1].pubkey).toBe("AcctNested222");
      expect(accounts[1].dataBase64).toBe("BBBB");
      expect(accounts[1].slot).toBe(600003);
      expect(handle.getLastSlot()).toBe(600003);
    } finally {
      handle.close();
      await handle.closed;
      server.stop(true);
    }
  });
});
