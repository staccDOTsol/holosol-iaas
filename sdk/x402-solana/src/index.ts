/**
 * @holosol/x402-solana
 *
 * Drop-in x402 v2 client for Solana JSON-RPC HTTP (`@solana/web3.js` / `@solana/kit`),
 * multi-chain EVM JSON-RPC HTTP (`base`, `ethereum`, `arbitrum`, `hyperevm`, `elysium` via `viem` / `ethers` / `fetch`),
 * x402 WebSockets (with seamless mid-stream `x402PaymentSubmit` top-up & close-code 4402 handling),
 * off-chain `batch-settlement` Ed25519 vouchers (175-byte canonical message matching `holo-escrow`),
 * Elysium 99901 `NOFLOWERS` ERC-20 settlement, and 1-click dedicated Cherry bare-metal deployment.
 */

import * as ed from "@noble/ed25519";
import bs58 from "bs58";

export const X402_VERSION = 2;
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
export const WS_SUBPROTOCOL_V2 = "solana-x402-v2";
export const WS_CLOSE_PAYMENT_REQUIRED = 4402;
export const VOUCHER_DOMAIN_PREFIX = new TextEncoder().encode("holosol-x402-voucher-v1");

export const SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const ELYSIUM_CAIP2 = "eip155:99901";
export const NOFLOWERS_TOKEN_ADDRESS = "0xF761f24d99Df4717DE6ba8d5543b39440a6B726b";
export const HOLOSOL_DEFAULT_RPC_ORIGIN = "https://rpc.holosol.xyz";

export const HOLOSOL_EVM_CHAINS = [
  "base",
  "ethereum",
  "arbitrum",
  "hyperevm",
  "elysium",
] as const;

export type HolosolEvmChain = (typeof HOLOSOL_EVM_CHAINS)[number] | (string & {});
export type HolosolNodeChain = "solana" | HolosolEvmChain;

export interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource: { url: string; description: string; mimeType: string };
  accepts: PaymentRequirements[];
  extensions?: Record<string, unknown>;
}

export interface PaymentPayload {
  x402Version: number;
  resource?: { url: string; description: string; mimeType: string };
  accepted: PaymentRequirements;
  payload: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

export interface PaymentResponse {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
  creditsCharged?: number;
  creditsRemaining?: number;
  sessionToken?: string;
  errorReason?: string;
}

export interface BatchVoucher {
  channelPda: string;
  payer: string;
  payee: string;
  asset: string;
  seq: number;
  cumulativeAmount: number;
  expiryUnix: number;
  signature: string;
}

export function encodeBase64Json(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  return Buffer.from(bytes).toString("base64");
}

export function encodeBase64UrlJson(obj: unknown): string {
  return encodeBase64Json(obj).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64Json<T>(b64: string): T {
  const norm = b64.trim().replace(/-/g, "+").replace(/_/g, "/");
  const json = Buffer.from(norm, "base64").toString("utf8");
  return JSON.parse(json) as T;
}

/**
 * Builds the exact 175-byte canonical message shared byte-for-byte with
 * `holo-common` (Rust gateway) and `holo-escrow` (on-chain Solana SBF program).
 */
export function buildVoucherCanonicalMessage(
  v: Omit<BatchVoucher, "signature">
): Uint8Array {
  const channel = bs58.decode(v.channelPda);
  const payer = bs58.decode(v.payer);
  const payee = bs58.decode(v.payee);
  const asset = bs58.decode(v.asset);
  if (channel.length !== 32 || payer.length !== 32 || payee.length !== 32 || asset.length !== 32) {
    throw new Error("channelPda, payer, payee, and asset must each decode to 32 bytes");
  }
  const buf = new Uint8Array(175);
  buf.set(VOUCHER_DOMAIN_PREFIX, 0);
  buf.set(channel, 23);
  buf.set(payer, 55);
  buf.set(payee, 87);
  buf.set(asset, 119);
  const dv = new DataView(buf.buffer);
  dv.setBigUint64(151, BigInt(v.seq), true);
  dv.setBigUint64(159, BigInt(v.cumulativeAmount), true);
  dv.setBigInt64(167, BigInt(v.expiryUnix), true);
  return buf;
}

/**
 * Monotonic off-chain Ed25519 voucher signer for zero-gas sub-millisecond `batch-settlement` x402 calls.
 */
export class VoucherSigner {
  private seq: number;
  private cumulative: number;
  public readonly payerPubkey: string;

  constructor(
    private readonly privateKey32: Uint8Array,
    public readonly channelPda: string,
    public readonly payee: string,
    public readonly asset: string,
    initialSeq = 0,
    initialCumulative = 0
  ) {
    this.seq = initialSeq;
    this.cumulative = initialCumulative;
    this.payerPubkey = ""; // populated lazily via getPublicKeyAsync
  }

  async init(): Promise<string> {
    const pub = await ed.getPublicKeyAsync(this.privateKey32);
    (this as { payerPubkey: string }).payerPubkey = bs58.encode(pub);
    return this.payerPubkey;
  }

  async nextPaymentPayload(
    accepted: PaymentRequirements,
    deltaAmount: number,
    ttlSeconds = 3600
  ): Promise<PaymentPayload> {
    if (!this.payerPubkey) {
      await this.init();
    }
    this.seq += 1;
    this.cumulative += deltaAmount;
    const expiryUnix = Math.floor(Date.now() / 1000) + ttlSeconds;
    const unsigned: Omit<BatchVoucher, "signature"> = {
      channelPda: this.channelPda,
      payer: this.payerPubkey,
      payee: this.payee,
      asset: this.asset,
      seq: this.seq,
      cumulativeAmount: this.cumulative,
      expiryUnix,
    };
    const msg = buildVoucherCanonicalMessage(unsigned);
    const sig = await ed.signAsync(msg, this.privateKey32);
    const voucher: BatchVoucher = {
      ...unsigned,
      signature: bs58.encode(sig),
    };
    return {
      x402Version: X402_VERSION,
      accepted,
      payload: voucher as unknown as Record<string, unknown>,
    };
  }
}

export interface X402FetchOptions {
  /** Initial session token or API key if already funded */
  sessionToken?: string;
  /** Async handler that produces a signed `PaymentPayload` when `402 Payment Required` arrives */
  payHandler: (required: PaymentRequired) => Promise<PaymentPayload>;
  /** Optional callback fired on every paid/metered response */
  onPaymentResponse?: (resp: PaymentResponse, execUs: number, actualCredits: number) => void;
  /** Underlying fetch implementation (defaults to global fetch) */
  baseFetch?: typeof fetch;
}

/**
 * Drop-in `fetch` wrapper for `@solana/web3.js` (`new Connection(url, { fetch: createX402Fetch(...) })`)
 * and `@solana/kit`. Automatically caches `sessionToken`, intercepts HTTP 402, pays via `payHandler`,
 * and retries seamlessly with zero application changes.
 */
export function createX402Fetch(opts: X402FetchOptions): typeof fetch {
  let sessionToken = opts.sessionToken;
  const rawFetch = opts.baseFetch ?? globalThis.fetch.bind(globalThis);

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const buildHeaders = (extra?: Record<string, string>) => {
      const h = new Headers(init?.headers);
      if (sessionToken && !h.has("authorization") && !h.has("x-api-key")) {
        h.set("authorization", `Bearer ${sessionToken}`);
      }
      if (extra) {
        for (const [k, v] of Object.entries(extra)) h.set(k, v);
      }
      return h;
    };

    let resp = await rawFetch(input, { ...init, headers: buildHeaders() });

    if (resp.status === 402) {
      const prHdr = resp.headers.get(HEADER_PAYMENT_REQUIRED);
      if (!prHdr) return resp;
      const required = decodeBase64Json<PaymentRequired>(prHdr);
      const paymentPayload = await opts.payHandler(required);
      const sigHdr = encodeBase64Json(paymentPayload);
      resp = await rawFetch(input, {
        ...init,
        headers: buildHeaders({ [HEADER_PAYMENT_SIGNATURE]: sigHdr }),
      });
    }

    const payRespHdr = resp.headers.get(HEADER_PAYMENT_RESPONSE);
    if (payRespHdr) {
      const decoded = decodeBase64Json<PaymentResponse>(payRespHdr);
      if (decoded.sessionToken) {
        sessionToken = decoded.sessionToken;
      }
      if (opts.onPaymentResponse) {
        const execUs = Number(resp.headers.get("x-holosol-exec-us") ?? "0");
        const actualCr = Number(resp.headers.get("x-holosol-actual-credits") ?? "0");
        opts.onPaymentResponse(decoded, execUs, actualCr);
      }
    }

    return resp;
  };
}

export interface EvmX402FetchOptions extends X402FetchOptions {
  /** Override Holosol gateway origin (defaults to `https://rpc.holosol.xyz`) */
  baseUrl?: string;
  /** Optional dApp identifier attached as `?app=<appId>` when not already present */
  appId?: string;
}

/**
 * Resolves the Holosol x402 multi-chain EVM JSON-RPC endpoint for `chain`
 * (e.g. `base`, `ethereum`, `arbitrum`, `hyperevm`, `elysium`).
 */
export function getEvmRpcUrl(
  chain: HolosolEvmChain,
  baseUrl = HOLOSOL_DEFAULT_RPC_ORIGIN
): string {
  const normalized = chain.trim().toLowerCase();
  if (!normalized) {
    throw new Error("EVM chain name must not be empty");
  }
  return `${baseUrl.replace(/\/$/, "")}/evm/${encodeURIComponent(normalized)}`;
}

/**
 * Drop-in x402 v2 `fetch` wrapper for multi-chain EVM JSON-RPC (`viem`, `ethers`, or direct `fetch`).
 * Targets `https://rpc.holosol.xyz/evm/${chain}` (overridable via `opts.baseUrl`) using the exact
 * same x402 v2 flow, session token caching, dynamic metering headers, and NOFLOWERS / USDC / SOL rails.
 */
export function createEvmX402Fetch(
  chain: HolosolEvmChain,
  opts: EvmX402FetchOptions
): typeof fetch {
  const inner = createX402Fetch(opts);
  const targetBase = getEvmRpcUrl(chain, opts.baseUrl);

  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let parsedInput: URL | null = null;
    let mergedInit = init;

    if (input instanceof Request) {
      try {
        parsedInput = new URL(input.url);
      } catch {
        parsedInput = null;
      }
      const headers = new Headers(input.headers);
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => headers.set(k, v));
      }
      mergedInit = {
        method: init?.method ?? input.method,
        body: init?.body ?? input.body,
        signal: init?.signal ?? input.signal,
        ...init,
        headers,
      };
    } else if (typeof input === "string" || input instanceof URL) {
      const raw = input instanceof URL ? input.toString() : input.trim();
      if (raw) {
        try {
          parsedInput = new URL(raw, targetBase);
        } catch {
          parsedInput = null;
        }
      }
    }

    const suffix = parsedInput?.pathname.endsWith("/health") ? "/health" : "";
    const targetUrl = new URL(`${targetBase}${suffix}`);
    if (parsedInput) {
      parsedInput.searchParams.forEach((v, k) => targetUrl.searchParams.set(k, v));
    }
    if (opts.appId && !targetUrl.searchParams.has("app")) {
      targetUrl.searchParams.set("app", opts.appId);
    }

    return inner(targetUrl.toString(), mergedInit);
  };
}

/**
 * Helper for Elysium 99901 `NOFLOWERS` ERC-20 payment payload construction.
 */
export function buildElysiumNoFlowersPayload(
  required: PaymentRequired,
  confirmedTxHash: string
): PaymentPayload {
  const accepted = required.accepts.find(
    (a) =>
      a.scheme === "exact" &&
      a.network === ELYSIUM_CAIP2 &&
      a.asset.toLowerCase() === NOFLOWERS_TOKEN_ADDRESS.toLowerCase()
  );
  if (!accepted) {
    throw new Error("Server did not advertise Elysium 99901 NOFLOWERS rail in accepts[]");
  }
  return {
    x402Version: X402_VERSION,
    resource: required.resource,
    accepted,
    payload: { txHash: confirmedTxHash },
  };
}

/**
 * Browser & Node x402 WebSocket wrapper:
 * - Obtains a short-lived ticket via `POST /x402/ws-ticket` (handling 402 automatically), OR
 * - Uses `Sec-WebSocket-Protocol: solana-x402-v2, x402.<b64url>` directly.
 * - Listens for in-band `x402PaymentRequired` warnings and replies with `x402PaymentSubmit`
 *   so active `logsSubscribe` / `accountSubscribe` / `slotSubscribe` streams NEVER drop!
 */
export async function connectX402WebSocket(
  httpBaseUrl: string,
  opts: X402FetchOptions
): Promise<WebSocket> {
  const xFetch = createX402Fetch(opts);
  const base = httpBaseUrl.replace(/\/$/, "");
  const ticketUrl = `${base}/x402/ws-ticket`;
  const res = await xFetch(ticketUrl, { method: "POST" });
  if (!res.ok) {
    throw new Error(`Failed to mint WS ticket: HTTP ${res.status}`);
  }
  const { ticket, wsPath } = (await res.json()) as { ticket: string; wsPath?: string };
  const wsBase = base.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
  const ws = new WebSocket(`${wsBase}${wsPath ?? `/ws?ticket=${ticket}`}`);

  ws.addEventListener("message", async (evt) => {
    try {
      const msg = JSON.parse(String(evt.data));
      if (msg?.method === "x402PaymentRequired" && msg?.params?.paymentRequired) {
        const paymentPayload = await opts.payHandler(msg.params.paymentRequired as PaymentRequired);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: `x402-reup-${Date.now()}`,
            method: "x402PaymentSubmit",
            params: { paymentPayload },
          })
        );
      }
    } catch {
      // ignore non-JSON frames
    }
  });

  return ws;
}

/**
 * 1-Click Dedicated/Private Cherry Servers bare-metal deployment over x402 v2.
 */
export async function deployDedicatedCherryNode(
  httpBaseUrl: string,
  req: {
    chain?: HolosolNodeChain;
    region?: "eu_fra_1" | "us_chi_1" | string;
    plan?: string;
    networkingMode?: "public_domain" | "private_wireguard" | "hybrid";
    wireguardClientPubkey?: string;
    hostnamePrefix?: string;
  },
  opts: X402FetchOptions
) {
  const xFetch = createX402Fetch(opts);
  const res = await xFetch(`${httpBaseUrl.replace(/\/$/, "")}/x402/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    throw new Error(`Dedicated node deploy failed: HTTP ${res.status} ${await res.text()}`);
  }
  return res.json();
}

export const HOLOSOL_DEFAULT_TREASURY = "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv";
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

/**
 * Returns the 12-byte SystemProgram::Transfer instruction data (`opcode=2, lamports:u64le`)
 * so any dApp can append a zero-extra-popup 50,000-lamport (~$0.007) tip onto its existing
 * swap/buy/mint transaction. `holo-gw` auto-credits 80% to the signer + 20% to `?app=<dapp>`.
 */
export function buildHolosolRpcTipIxData(lamports = 50_000n): Uint8Array {
  const buf = new Uint8Array(12);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, lamports, true);
  return buf;
}

/**
 * Builds & signs a minimal legacy Solana SystemProgram::Transfer wire tx (useful for bots,
 * tests, and `exact` SOL / piggyback tip payments without pulling heavy `@solana/web3.js`).
 */
export async function buildSignedSolTransferTxBase64(
  payerPrivateKey32: Uint8Array,
  destPubkeyB58: string,
  lamports: bigint,
  recentBlockhash32: Uint8Array = new Uint8Array(32).fill(7)
): Promise<string> {
  const payerPub = await ed.getPublicKeyAsync(payerPrivateKey32);
  const destPub = bs58.decode(destPubkeyB58);
  const sysPub = bs58.decode(SYSTEM_PROGRAM_ID);
  const ixData = buildHolosolRpcTipIxData(lamports);

  const msgParts = [
    new Uint8Array([1, 0, 1, 3]), // header + 3 static keys
    payerPub,
    destPub,
    sysPub,
    recentBlockhash32,
    new Uint8Array([1, 2, 2, 0, 1, ixData.length]), // 1 ix: prog=2, 2 accts [0,1], len=12
    ixData,
  ];
  const msgLen = msgParts.reduce((a, b) => a + b.length, 0);
  const msg = new Uint8Array(msgLen);
  let off = 0;
  for (const p of msgParts) {
    msg.set(p, off);
    off += p.length;
  }

  const sig = await ed.signAsync(msg, payerPrivateKey32);
  const wire = new Uint8Array(1 + 64 + msg.length);
  wire[0] = 1;
  wire.set(sig, 1);
  wire.set(msg, 65);
  return Buffer.from(wire).toString("base64");
}

/**
 * 5-line dApp wrapper: attaches `?app=<name>` so swap tips kick back 20% to the dApp's
 * anonymous read pool while connected wallets pay their own heavy calls via `createX402Fetch`.
 */
export function createWalletDelegatedX402Fetch(
  appId: string,
  opts: X402FetchOptions
): typeof fetch {
  const inner = createX402Fetch(opts);
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(raw);
    if (!u.searchParams.has("app")) u.searchParams.set("app", appId);
    return inner(u.toString(), init);
  };
}
