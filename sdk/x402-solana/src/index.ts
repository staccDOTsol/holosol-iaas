/**
 * @holosol/x402-solana
 *
 * Drop-in x402 v2 client for Solana JSON-RPC HTTP (`@solana/web3.js` / `@solana/kit`),
 * multi-chain EVM JSON-RPC HTTP (`base`, `ethereum`, `arbitrum`, `hyperevm`, `elysium` via `viem` / `ethers` / `fetch`),
 * x402 WebSockets (with seamless mid-stream `x402PaymentSubmit` top-up & close-code 4402 handling),
 * LaserStream-parity continuous HTTP streaming (`POST /x402/stream` NDJSON/SSE with `fromSlot` auto-resume),
 * Yellowstone Dragon's Mouth gRPC config & `SubscribeRequest` helpers (`https://grpc.holosol.xyz`),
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
export const HOLOSOL_DEFAULT_GRPC_ENDPOINT = "https://grpc.holosol.xyz";
export const HOLOSOL_DEFAULT_STREAM_PATH = "/x402/stream";
export const HOLOSOL_DEFAULT_STREAM_INFO_PATH = "/stream/info";

export const YELLOWSTONE_COMMITMENT_LEVEL = {
  processed: 0,
  confirmed: 1,
  finalized: 2,
} as const;

export const HOLOSOL_EVM_CHAINS = [
  "base",
  "ethereum",
  "arbitrum",
  "hyperevm",
  "elysium",
] as const;

export type HolosolEvmChain = (typeof HOLOSOL_EVM_CHAINS)[number] | (string & {});
export type HolosolNodeChain = "solana" | HolosolEvmChain;

function asFetch(
  fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  base?: typeof fetch
): typeof fetch {
  const src = (base ?? globalThis.fetch) as unknown as {
    preconnect?: (...args: unknown[]) => unknown;
  };
  const preconnect =
    typeof src?.preconnect === "function" ? src.preconnect.bind(src) : () => {};
  return Object.assign(fn, { preconnect }) as unknown as typeof fetch;
}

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

  return asFetch(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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
  }, rawFetch);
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

  return asFetch((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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
  }, inner);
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
  return asFetch((input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(raw);
    if (!u.searchParams.has("app")) u.searchParams.set("app", appId);
    return inner(u.toString(), init);
  }, inner);
}

/* ========================================================================== */
/* LaserStream-Parity Continuous Streaming (`POST /x402/stream` & Yellowstone) */
/* ========================================================================== */

export type HoloStreamCommitment = "processed" | "confirmed" | "finalized";
export type HoloStreamFormat = "ndjson" | "sse";

export interface HoloStreamMemcmpFilter {
  offset: number;
  /** Base58 encoded comparison bytes */
  base58?: string;
  /** Base64 encoded comparison bytes */
  base64?: string;
  /** Raw byte sequence or base58 string */
  bytes?: string | Uint8Array;
}

export interface HoloStreamDataSlice {
  offset: number;
  length: number;
}

export interface HoloStreamAccountFilter {
  /** Single pubkey or list of pubkeys to watch */
  pubkey?: string | string[];
  /** Alias for `pubkey` matching Yellowstone naming */
  account?: string[];
  /** Single owner program pubkey or list of owner pubkeys */
  owner?: string | string[];
  /** Byte-level memcmp filter or list of filters */
  memcmp?: HoloStreamMemcmpFilter | HoloStreamMemcmpFilter[];
  /** Exact account data length in bytes */
  datasize?: number;
  /** Byte slice or list of slices to project from account data */
  dataSlice?: HoloStreamDataSlice | HoloStreamDataSlice[];
  /** Only deliver account updates carrying a non-empty transaction signature */
  nonemptyTxnSignature?: boolean;
}

export type HoloStreamAccountsSpec =
  | HoloStreamAccountFilter
  | Record<string, HoloStreamAccountFilter>;

export interface HoloStreamTransactionFilter {
  vote?: boolean;
  failed?: boolean;
  signature?: string;
  accountInclude?: string[];
  accountExclude?: string[];
  accountRequired?: string[];
}

export type HoloStreamTransactionsSpec =
  | HoloStreamTransactionFilter
  | Record<string, HoloStreamTransactionFilter>;

export interface HoloStreamSlotFilter {
  filterByCommitment?: boolean;
  interslotUpdates?: boolean;
}

export type HoloStreamSlotsSpec =
  | boolean
  | HoloStreamSlotFilter
  | Record<string, HoloStreamSlotFilter>;

export type HoloStreamEntriesSpec = boolean | Record<string, Record<string, never>>;

export interface HoloStreamFilterOptions {
  /** Historical starting slot for two-tier RAM ring + E8 archive replay */
  fromSlot?: number | bigint;
  /** Commitment level (`processed` | `confirmed` | `finalized`) */
  commitment?: HoloStreamCommitment;
  /** Account subscription filter (single filter or named map) */
  accounts?: HoloStreamAccountsSpec;
  /** Transaction subscription filter (single filter or named map) */
  transactions?: HoloStreamTransactionsSpec;
  /** Slot update subscription toggle or filter */
  slots?: HoloStreamSlotsSpec;
  /** PoH entry subscription toggle or named map */
  entries?: HoloStreamEntriesSpec;
}

export interface SerializedHoloStreamMemcmp {
  offset: number;
  base58?: string;
  base64?: string;
}

export interface SerializedHoloStreamAccountFilter {
  pubkey?: string[];
  owner?: string[];
  memcmp?: SerializedHoloStreamMemcmp[];
  datasize?: number;
  dataSlice?: HoloStreamDataSlice | HoloStreamDataSlice[];
  nonemptyTxnSignature?: boolean;
}

export interface SerializedHoloStreamTransactionFilter {
  vote?: boolean;
  failed?: boolean;
  signature?: string;
  accountInclude?: string[];
  accountExclude?: string[];
  accountRequired?: string[];
}

export interface SerializedHoloStreamRequest {
  fromSlot?: number;
  commitment?: HoloStreamCommitment;
  accounts?:
    | SerializedHoloStreamAccountFilter
    | Record<string, SerializedHoloStreamAccountFilter>;
  transactions?:
    | SerializedHoloStreamTransactionFilter
    | Record<string, SerializedHoloStreamTransactionFilter>;
  slots?: boolean | HoloStreamSlotFilter | Record<string, HoloStreamSlotFilter>;
  entries?: boolean | Record<string, Record<string, never>>;
}

export interface HoloStreamSlotEvent {
  type: "slot";
  slot: number;
  parent?: number;
  status?: string;
  isReplay?: boolean;
  region?: string;
}

export interface HoloStreamAccountEvent {
  type: "account";
  slot: number;
  pubkey: string;
  owner: string;
  lamports: number;
  executable: boolean;
  rentEpoch: number;
  dataBase64?: string;
  writeVersion?: number;
  txnSignature?: string;
  isStartup?: boolean;
  isReplay?: boolean;
  region?: string;
}

export interface HoloStreamTransactionEvent {
  type: "transaction";
  slot: number;
  signature: string;
  isVote?: boolean;
  err?: unknown;
  fee?: number;
  index?: number;
  accountKeys?: string[];
  wireBase64?: string;
  logs?: string[];
  isReplay?: boolean;
  region?: string;
}

export interface HoloStreamEntryEvent {
  type: "entry";
  slot: number;
  index: number;
  numHashes: number;
  hash: string;
  executedTransactionCount: number;
  startingTransactionIndex?: number;
  isReplay?: boolean;
  region?: string;
}

export interface HoloStreamReplayCompleteEvent {
  type: "replayComplete";
  fromSlot?: number;
  toSlot?: number;
  headSlot?: number;
  replayedCount?: number;
  tier?: string;
}

export interface HoloStreamReconnectEvent {
  attempt: number;
  fromSlot: number | undefined;
  delayMs: number;
  reason: string;
}

export interface HoloStreamOpenEvent {
  attempt: number;
  fromSlot: number | undefined;
  contentType: string;
}

export interface HoloStreamReconnectOptions {
  /** Enable automatic reconnection on drop or transient error (default: true) */
  enabled?: boolean;
  /** Initial backoff delay in milliseconds (default: 250) */
  initialDelayMs?: number;
  /** Maximum backoff delay in milliseconds (default: 15000) */
  maxDelayMs?: number;
  /** Exponential backoff multiplier per consecutive failure (default: 2) */
  multiplier?: number;
  /** Symmetric jitter ratio in [0, 1] applied around computed backoff (default: 0.25) */
  jitter?: number;
  /** Maximum consecutive failed reconnect attempts before stopping (default: Infinity) */
  maxAttempts?: number;
}

export interface HoloStreamOptions extends HoloStreamFilterOptions {
  /** Holosol gateway origin (defaults to `https://rpc.holosol.xyz`) */
  rpcUrl?: string;
  /** Alias for `rpcUrl` */
  baseUrl?: string;
  /** Explicit full URL override for `POST /x402/stream` */
  streamUrl?: string;
  /** Wire framing format (`ndjson` default, or `sse` for `text/event-stream`) */
  format?: HoloStreamFormat;
  /** Funded Holosol session token or API key sent via `x-token` and `Authorization: Bearer` */
  sessionToken?: string;
  /** Alias for `sessionToken` */
  xToken?: string;
  /** Alias for `sessionToken` */
  apiKey?: string;
  /** Async x402 payment callback invoked automatically if `POST /x402/stream` returns HTTP 402 */
  payHandler?: (required: PaymentRequired) => Promise<PaymentPayload>;
  /** Optional callback fired when `PAYMENT-RESPONSE` is returned on stream open */
  onPaymentResponse?: (resp: PaymentResponse, execUs: number, actualCredits: number) => void;
  /** Optional nested x402 options object (alternative to top-level `sessionToken`/`payHandler`) */
  x402?: Partial<X402FetchOptions>;
  /** Extra HTTP headers merged onto stream open requests */
  headers?: HeadersInit;
  /** Underlying fetch implementation (defaults to global fetch) */
  baseFetch?: typeof fetch;
  /** Optional AbortSignal to stop the stream externally */
  signal?: AbortSignal;
  /** Reconnection and backoff policy (defaults to enabled exponential backoff with jitter) */
  reconnect?: boolean | HoloStreamReconnectOptions;
  /** Fired whenever a stream connection opens with HTTP 200 */
  onOpen?: (event: HoloStreamOpenEvent) => void | Promise<void>;
  /** Fired for each slot update */
  onSlot?: (event: HoloStreamSlotEvent) => void | Promise<void>;
  /** Fired for each matching account update */
  onAccount?: (event: HoloStreamAccountEvent) => void | Promise<void>;
  /** Fired for each matching transaction update */
  onTransaction?: (event: HoloStreamTransactionEvent) => void | Promise<void>;
  /** Fired for each PoH entry update */
  onEntry?: (event: HoloStreamEntryEvent) => void | Promise<void>;
  /** Fired when historical `fromSlot` replay finishes and live streaming begins */
  onReplayComplete?: (event: HoloStreamReplayCompleteEvent) => void | Promise<void>;
  /** Fired before each automatic reconnection attempt with the exact resume `fromSlot` */
  onReconnect?: (event: HoloStreamReconnectEvent) => void | Promise<void>;
  /** Fired on transport, auth, parse, or server-reported stream errors */
  onError?: (error: Error) => void | Promise<void>;
}

export interface HoloStreamStats {
  connected: boolean;
  closed: boolean;
  connectAttempts: number;
  reconnects: number;
  payments402: number;
  eventsReceived: number;
  slotsReceived: number;
  accountsReceived: number;
  transactionsReceived: number;
  entriesReceived: number;
  replayedEventsReceived: number;
  pingsReceived: number;
  errorsCount: number;
  bytesReceived: number;
  lastProcessedSlot: number | null;
  startedAtMs: number;
  lastEventAtMs: number | null;
}

export interface HoloStreamHandle {
  /** Close the stream immediately, abort active HTTP reads/timers, and stop reconnecting */
  close: () => void;
  /** Return the highest slot processed so far, or `null` before the first slotted event */
  getLastSlot: () => number | null;
  /** Return a point-in-time snapshot of live stream counters and cursor state */
  getStats: () => HoloStreamStats;
  /** Resolves once the internal streaming loop exits cleanly */
  readonly closed: Promise<void>;
}

export interface HoloStreamInfo {
  grpcEndpoint: string;
  wsEndpoint: string;
  streamEndpoint: string;
  ramRingCapacitySlots: number;
  ramRingBufferedSlots: number;
  firstAvailableReplaySlot: number | null;
  headSlot: number;
  e8ArchiveSlots: number;
  peerRegions: string[];
  activeGrpcStreams: number;
  activeSseStreams: number;
  activeWsConnections: number;
  firstSeenDedupedCount: number;
  replayedEventsTotal: number;
  nodeRegion: string;
  [key: string]: unknown;
}

export interface FetchStreamInfoOptions {
  baseFetch?: typeof fetch;
  signal?: AbortSignal;
  headers?: HeadersInit;
}

export interface YellowstoneSubscribeRequestFilterAccountsFilterMemcmp {
  offset: string;
  bytes?: Uint8Array;
  base58?: string;
  base64?: string;
}

export interface YellowstoneSubscribeRequestFilterAccountsFilter {
  memcmp?: YellowstoneSubscribeRequestFilterAccountsFilterMemcmp;
  datasize?: string;
  tokenAccountState?: boolean;
}

export interface YellowstoneSubscribeRequestFilterAccounts {
  account: string[];
  owner: string[];
  filters: YellowstoneSubscribeRequestFilterAccountsFilter[];
  nonemptyTxnSignature?: boolean;
}

export interface YellowstoneSubscribeRequestFilterSlots {
  filterByCommitment?: boolean;
  interslotUpdates?: boolean;
}

export interface YellowstoneSubscribeRequestFilterTransactions {
  vote?: boolean;
  failed?: boolean;
  signature?: string;
  accountInclude: string[];
  accountExclude: string[];
  accountRequired: string[];
}

export interface YellowstoneSubscribeRequestFilterEntry {}

export interface YellowstoneSubscribeRequestAccountsDataSlice {
  offset: string;
  length: string;
}

export interface YellowstoneSubscribeRequest {
  accounts: Record<string, YellowstoneSubscribeRequestFilterAccounts>;
  slots: Record<string, YellowstoneSubscribeRequestFilterSlots>;
  transactions: Record<string, YellowstoneSubscribeRequestFilterTransactions>;
  transactionsStatus: Record<string, YellowstoneSubscribeRequestFilterTransactions>;
  blocks: Record<string, Record<string, unknown>>;
  blocksMeta: Record<string, Record<string, unknown>>;
  entry: Record<string, YellowstoneSubscribeRequestFilterEntry>;
  commitment?: 0 | 1 | 2;
  accountsDataSlice: YellowstoneSubscribeRequestAccountsDataSlice[];
  fromSlot?: string;
  ping?: { id: number };
}

export interface YellowstoneGrpcConfigOptions {
  /** Override Yellowstone gRPC endpoint (defaults to `https://grpc.holosol.xyz`) */
  endpoint?: string;
  /** Yellowstone `x-token` credential (also accepts `sessionToken` or `apiKey`) */
  xToken?: string;
  /** Alias for `xToken` (Holosol x402 session token) */
  sessionToken?: string;
  /** Alias for `xToken` (Holosol API key) */
  apiKey?: string;
  /** Max gRPC message length in bytes (default: 64 MiB) */
  maxMessageBytes?: number;
  /** HTTP/2 keepalive ping interval in ms (default: 30000) */
  keepaliveTimeMs?: number;
  /** HTTP/2 keepalive timeout in ms (default: 10000) */
  keepaliveTimeoutMs?: number;
  /** Additional `@grpc/grpc-js` channel options merged on top of Holosol defaults */
  grpcOptions?: Record<string, string | number>;
  /** Optional filter spec used to pre-build `subscribeRequest` */
  filter?: HoloStreamFilterOptions;
}

export interface YellowstoneGrpcConfig {
  endpoint: string;
  xToken: string | undefined;
  grpcOptions: Record<string, string | number>;
  /** Pre-built Yellowstone `SubscribeRequest` when `options.filter` is supplied */
  subscribeRequest?: YellowstoneSubscribeRequest;
  /** Helper to build a Yellowstone `SubscribeRequest` from the shared filter spec */
  buildSubscribeRequest: (filter?: HoloStreamFilterOptions) => YellowstoneSubscribeRequest;
}

const SINGLE_ACCOUNT_FILTER_KEYS = new Set([
  "pubkey",
  "account",
  "owner",
  "memcmp",
  "datasize",
  "dataSlice",
  "nonemptyTxnSignature",
]);

const SINGLE_TRANSACTION_FILTER_KEYS = new Set([
  "vote",
  "failed",
  "signature",
  "accountInclude",
  "accountExclude",
  "accountRequired",
]);

const SINGLE_SLOT_FILTER_KEYS = new Set(["filterByCommitment", "interslotUpdates"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isSingleAccountFilter(spec: HoloStreamAccountsSpec): spec is HoloStreamAccountFilter {
  const keys = Object.keys(spec);
  if (keys.length === 0) return true;
  return keys.every((k) => SINGLE_ACCOUNT_FILTER_KEYS.has(k));
}

function isSingleTransactionFilter(
  spec: HoloStreamTransactionsSpec
): spec is HoloStreamTransactionFilter {
  const keys = Object.keys(spec);
  if (keys.length === 0) return true;
  return keys.every((k) => SINGLE_TRANSACTION_FILTER_KEYS.has(k));
}

function isSingleSlotFilter(
  spec: HoloStreamSlotFilter | Record<string, HoloStreamSlotFilter>
): spec is HoloStreamSlotFilter {
  const keys = Object.keys(spec);
  if (keys.length === 0) return true;
  return keys.every((k) => SINGLE_SLOT_FILTER_KEYS.has(k));
}

function toSafeSlotNumber(slot: number | bigint | undefined): number | undefined {
  if (slot === undefined) return undefined;
  const num = typeof slot === "bigint" ? Number(slot) : slot;
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`Invalid fromSlot value: ${String(slot)}`);
  }
  return num;
}

function normalizeStringList(
  primary?: string | string[],
  secondary?: string[]
): string[] {
  const out: string[] = [];
  const push = (val: string) => {
    const trimmed = val.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  if (typeof primary === "string") {
    push(primary);
  } else if (Array.isArray(primary)) {
    for (const item of primary) push(item);
  }
  if (Array.isArray(secondary)) {
    for (const item of secondary) push(item);
  }
  return out;
}

function serializeMemcmp(m: HoloStreamMemcmpFilter): SerializedHoloStreamMemcmp {
  const out: SerializedHoloStreamMemcmp = { offset: m.offset };
  if (m.base58 !== undefined) {
    out.base58 = m.base58;
  } else if (m.base64 !== undefined) {
    out.base64 = m.base64;
  } else if (m.bytes instanceof Uint8Array) {
    out.base58 = bs58.encode(m.bytes);
  } else if (typeof m.bytes === "string") {
    out.base58 = m.bytes;
  }
  return out;
}

function serializeAccountFilter(
  f: HoloStreamAccountFilter
): SerializedHoloStreamAccountFilter {
  const out: SerializedHoloStreamAccountFilter = {};
  const pubkeys = normalizeStringList(f.pubkey, f.account);
  if (pubkeys.length > 0) out.pubkey = pubkeys;

  const owners = normalizeStringList(f.owner);
  if (owners.length > 0) out.owner = owners;

  if (f.memcmp !== undefined) {
    const list = Array.isArray(f.memcmp) ? f.memcmp : [f.memcmp];
    if (list.length > 0) {
      out.memcmp = list.map(serializeMemcmp);
    }
  }
  if (typeof f.datasize === "number") {
    out.datasize = f.datasize;
  }
  if (f.dataSlice !== undefined) {
    out.dataSlice = Array.isArray(f.dataSlice)
      ? f.dataSlice.map((s) => ({ offset: s.offset, length: s.length }))
      : { offset: f.dataSlice.offset, length: f.dataSlice.length };
  }
  if (typeof f.nonemptyTxnSignature === "boolean") {
    out.nonemptyTxnSignature = f.nonemptyTxnSignature;
  }
  return out;
}

function serializeTransactionFilter(
  f: HoloStreamTransactionFilter
): SerializedHoloStreamTransactionFilter {
  const out: SerializedHoloStreamTransactionFilter = {};
  if (typeof f.vote === "boolean") out.vote = f.vote;
  if (typeof f.failed === "boolean") out.failed = f.failed;
  if (typeof f.signature === "string" && f.signature.trim()) out.signature = f.signature.trim();
  if (f.accountInclude && f.accountInclude.length > 0) {
    out.accountInclude = normalizeStringList(f.accountInclude);
  }
  if (f.accountExclude && f.accountExclude.length > 0) {
    out.accountExclude = normalizeStringList(f.accountExclude);
  }
  if (f.accountRequired && f.accountRequired.length > 0) {
    out.accountRequired = normalizeStringList(f.accountRequired);
  }
  return out;
}

/**
 * Serializes a `HoloStreamFilterOptions` spec into the canonical JSON request body
 * accepted by `POST /x402/stream`.
 */
export function serializeHoloStreamRequest(
  filter: HoloStreamFilterOptions,
  overrideFromSlot?: number
): SerializedHoloStreamRequest {
  const out: SerializedHoloStreamRequest = {};
  const fromSlot =
    overrideFromSlot !== undefined
      ? toSafeSlotNumber(overrideFromSlot)
      : toSafeSlotNumber(filter.fromSlot);

  if (fromSlot !== undefined) {
    out.fromSlot = fromSlot;
  }
  if (filter.commitment !== undefined) {
    out.commitment = filter.commitment;
  }
  if (filter.accounts !== undefined) {
    if (isSingleAccountFilter(filter.accounts)) {
      out.accounts = serializeAccountFilter(filter.accounts);
    } else {
      const mapped: Record<string, SerializedHoloStreamAccountFilter> = {};
      for (const [name, entry] of Object.entries(filter.accounts)) {
        mapped[name] = serializeAccountFilter(entry);
      }
      out.accounts = mapped;
    }
  }
  if (filter.transactions !== undefined) {
    if (isSingleTransactionFilter(filter.transactions)) {
      out.transactions = serializeTransactionFilter(filter.transactions);
    } else {
      const mapped: Record<string, SerializedHoloStreamTransactionFilter> = {};
      for (const [name, entry] of Object.entries(filter.transactions)) {
        mapped[name] = serializeTransactionFilter(entry);
      }
      out.transactions = mapped;
    }
  }
  if (filter.slots !== undefined) {
    out.slots = filter.slots;
  }
  if (filter.entries !== undefined) {
    out.entries = filter.entries;
  }
  return out;
}

/**
 * Converts a `HoloStreamFilterOptions` spec into a wire-compatible Yellowstone Dragon's Mouth
 * (`@triton-one/yellowstone-grpc` / LaserStream) `SubscribeRequest`.
 */
export function buildYellowstoneSubscribeRequest(
  filter: HoloStreamFilterOptions = {}
): YellowstoneSubscribeRequest {
  const req: YellowstoneSubscribeRequest = {
    accounts: {},
    slots: {},
    transactions: {},
    transactionsStatus: {},
    blocks: {},
    blocksMeta: {},
    entry: {},
    accountsDataSlice: [],
  };

  const fromSlot = toSafeSlotNumber(filter.fromSlot);
  if (fromSlot !== undefined) {
    req.fromSlot = String(fromSlot);
  }
  if (filter.commitment !== undefined) {
    req.commitment = YELLOWSTONE_COMMITMENT_LEVEL[filter.commitment];
  }

  const seenSlices = new Set<string>();
  const addSlice = (slice: HoloStreamDataSlice) => {
    const key = `${slice.offset}:${slice.length}`;
    if (!seenSlices.has(key)) {
      seenSlices.add(key);
      req.accountsDataSlice.push({
        offset: String(slice.offset),
        length: String(slice.length),
      });
    }
  };

  const toYellowstoneAccount = (
    f: HoloStreamAccountFilter
  ): YellowstoneSubscribeRequestFilterAccounts => {
    const filters: YellowstoneSubscribeRequestFilterAccountsFilter[] = [];
    if (f.memcmp !== undefined) {
      const list = Array.isArray(f.memcmp) ? f.memcmp : [f.memcmp];
      for (const m of list) {
        const memcmp: YellowstoneSubscribeRequestFilterAccountsFilterMemcmp = {
          offset: String(m.offset),
        };
        if (m.bytes instanceof Uint8Array) {
          memcmp.bytes = m.bytes;
        } else if (m.base58 !== undefined) {
          memcmp.base58 = m.base58;
        } else if (m.base64 !== undefined) {
          memcmp.base64 = m.base64;
        } else if (typeof m.bytes === "string") {
          memcmp.base58 = m.bytes;
        }
        filters.push({ memcmp });
      }
    }
    if (typeof f.datasize === "number") {
      filters.push({ datasize: String(f.datasize) });
    }
    if (f.dataSlice !== undefined) {
      const slices = Array.isArray(f.dataSlice) ? f.dataSlice : [f.dataSlice];
      for (const s of slices) addSlice(s);
    }
    const out: YellowstoneSubscribeRequestFilterAccounts = {
      account: normalizeStringList(f.pubkey, f.account),
      owner: normalizeStringList(f.owner),
      filters,
    };
    if (typeof f.nonemptyTxnSignature === "boolean") {
      out.nonemptyTxnSignature = f.nonemptyTxnSignature;
    }
    return out;
  };

  if (filter.accounts !== undefined) {
    if (isSingleAccountFilter(filter.accounts)) {
      req.accounts.accounts = toYellowstoneAccount(filter.accounts);
    } else {
      for (const [name, entry] of Object.entries(filter.accounts)) {
        req.accounts[name] = toYellowstoneAccount(entry);
      }
    }
  }

  const toYellowstoneTx = (
    f: HoloStreamTransactionFilter
  ): YellowstoneSubscribeRequestFilterTransactions => {
    const out: YellowstoneSubscribeRequestFilterTransactions = {
      accountInclude: normalizeStringList(f.accountInclude),
      accountExclude: normalizeStringList(f.accountExclude),
      accountRequired: normalizeStringList(f.accountRequired),
    };
    if (typeof f.vote === "boolean") out.vote = f.vote;
    if (typeof f.failed === "boolean") out.failed = f.failed;
    if (typeof f.signature === "string" && f.signature.trim()) {
      out.signature = f.signature.trim();
    }
    return out;
  };

  if (filter.transactions !== undefined) {
    if (isSingleTransactionFilter(filter.transactions)) {
      req.transactions.transactions = toYellowstoneTx(filter.transactions);
    } else {
      for (const [name, entry] of Object.entries(filter.transactions)) {
        req.transactions[name] = toYellowstoneTx(entry);
      }
    }
  }

  if (filter.slots === true) {
    req.slots.slots = {};
  } else if (isPlainObject(filter.slots)) {
    const slotSpec = filter.slots as
      | HoloStreamSlotFilter
      | Record<string, HoloStreamSlotFilter>;
    if (isSingleSlotFilter(slotSpec)) {
      req.slots.slots = { ...slotSpec };
    } else {
      for (const [name, entry] of Object.entries(slotSpec)) {
        if (isPlainObject(entry)) {
          req.slots[name] = { ...(entry as HoloStreamSlotFilter) };
        }
      }
    }
  }

  if (filter.entries === true) {
    req.entry.entry = {};
  } else if (isPlainObject(filter.entries)) {
    for (const name of Object.keys(filter.entries)) {
      req.entry[name] = {};
    }
  }

  return req;
}

/**
 * Returns a drop-in `@triton-one/yellowstone-grpc` / LaserStream client configuration
 * bound to `https://grpc.holosol.xyz` with tuned HTTP/2 keepalive and message-size limits,
 * plus `buildSubscribeRequest` to compile the shared filter spec into a Yellowstone `SubscribeRequest`.
 */
export function getYellowstoneGrpcConfig(
  options: YellowstoneGrpcConfigOptions = {}
): YellowstoneGrpcConfig {
  const endpoint = (options.endpoint ?? HOLOSOL_DEFAULT_GRPC_ENDPOINT).replace(/\/$/, "");
  const xToken = options.xToken ?? options.sessionToken ?? options.apiKey;
  const maxMsg = options.maxMessageBytes ?? 64 * 1024 * 1024;
  const grpcOptions: Record<string, string | number> = {
    "grpc.max_receive_message_length": maxMsg,
    "grpc.max_send_message_length": maxMsg,
    "grpc.keepalive_time_ms": options.keepaliveTimeMs ?? 30_000,
    "grpc.keepalive_timeout_ms": options.keepaliveTimeoutMs ?? 10_000,
    "grpc.keepalive_permit_without_calls": 1,
    "grpc.http2.max_pings_without_data": 0,
    "grpc.initial_reconnect_backoff_ms": 1_000,
    "grpc.max_reconnect_backoff_ms": 10_000,
    ...options.grpcOptions,
  };

  const config: YellowstoneGrpcConfig = {
    endpoint,
    xToken,
    grpcOptions,
    buildSubscribeRequest: (filter?: HoloStreamFilterOptions) =>
      buildYellowstoneSubscribeRequest(filter ?? options.filter ?? {}),
  };

  if (options.filter) {
    config.subscribeRequest = buildYellowstoneSubscribeRequest(options.filter);
  }

  return config;
}

/**
 * Fetches public streaming telemetry and replay capabilities from `GET /stream/info`.
 */
export async function fetchStreamInfo(
  rpcUrl: string = HOLOSOL_DEFAULT_RPC_ORIGIN,
  options: FetchStreamInfoOptions = {}
): Promise<HoloStreamInfo> {
  const rawFetch = options.baseFetch ?? globalThis.fetch.bind(globalThis);
  const trimmed = rpcUrl.replace(/\/$/, "");
  const url = trimmed.endsWith(HOLOSOL_DEFAULT_STREAM_INFO_PATH)
    ? trimmed
    : `${trimmed}${HOLOSOL_DEFAULT_STREAM_INFO_PATH}`;
  const res = await rawFetch(url, {
    method: "GET",
    headers: options.headers,
    signal: options.signal,
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(
      `Failed to fetch stream info (${url}): HTTP ${res.status}${bodyText ? ` ${bodyText}` : ""}`
    );
  }
  return (await res.json()) as HoloStreamInfo;
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && val.trim() !== "") {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readOptionalString(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") return val;
  }
  return undefined;
}

function readOptionalBoolean(
  obj: Record<string, unknown>,
  ...keys: string[]
): boolean | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "boolean") return val;
  }
  return undefined;
}

type NormalizedStreamFrame =
  | HoloStreamSlotEvent
  | HoloStreamAccountEvent
  | HoloStreamTransactionEvent
  | HoloStreamEntryEvent
  | HoloStreamReplayCompleteEvent
  | { type: "ping"; id?: number; slot?: number }
  | { type: "error"; message: string; code?: string | number };

function normalizeStreamFrame(
  raw: unknown,
  sseEventName?: string
): NormalizedStreamFrame | null {
  if (!isPlainObject(raw)) return null;

  const rawType = (
    readOptionalString(raw, "type", "kind", "event") ??
    sseEventName ??
    ""
  )
    .trim()
    .toLowerCase();

  let kind = rawType;
  let body: Record<string, unknown> = raw;

  if (!kind) {
    if (isPlainObject(raw.slot)) {
      kind = "slot";
      body = raw.slot;
    } else if (isPlainObject(raw.account)) {
      kind = "account";
      body = raw.account;
    } else if (isPlainObject(raw.transaction)) {
      kind = "transaction";
      body = raw.transaction;
    } else if (isPlainObject(raw.entry)) {
      kind = "entry";
      body = raw.entry;
    } else if (isPlainObject(raw.replayComplete) || isPlainObject(raw.replay_complete)) {
      kind = "replaycomplete";
      body = (raw.replayComplete ?? raw.replay_complete) as Record<string, unknown>;
    } else if (isPlainObject(raw.ping) || isPlainObject(raw.pong)) {
      kind = "ping";
      body = (raw.ping ?? raw.pong) as Record<string, unknown>;
    }
  } else {
    if (kind === "slot" && isPlainObject(raw.slot)) {
      body = raw.slot;
    } else if (kind === "account" && isPlainObject(raw.account)) {
      body = raw.account;
    } else if ((kind === "transaction" || kind === "tx") && isPlainObject(raw.transaction)) {
      body = raw.transaction;
    } else if (kind === "entry" && isPlainObject(raw.entry)) {
      body = raw.entry;
    } else if (
      (kind === "replaycomplete" || kind === "replay_complete" || kind === "replay-complete") &&
      (isPlainObject(raw.replayComplete) || isPlainObject(raw.replay_complete))
    ) {
      body = (raw.replayComplete ?? raw.replay_complete) as Record<string, unknown>;
    } else if (isPlainObject(raw.data)) {
      body = raw.data;
    }
  }

  const outerSlot = readOptionalNumber(raw, "slot");
  const outerReplay = readOptionalBoolean(raw, "isReplay", "is_replay");
  const outerRegion = readOptionalString(raw, "region", "nodeRegion", "node_region");

  if (kind === "slot") {
    const slot = readOptionalNumber(body, "slot") ?? outerSlot;
    if (slot === undefined) return null;
    const evt: HoloStreamSlotEvent = { type: "slot", slot };
    const parent = readOptionalNumber(body, "parent", "parentSlot", "parent_slot");
    if (parent !== undefined) evt.parent = parent;
    const status = readOptionalString(body, "status", "commitment");
    if (status !== undefined) evt.status = status;
    const isReplay = readOptionalBoolean(body, "isReplay", "is_replay") ?? outerReplay;
    if (isReplay !== undefined) evt.isReplay = isReplay;
    const region = readOptionalString(body, "region", "nodeRegion", "node_region") ?? outerRegion;
    if (region !== undefined) evt.region = region;
    return evt;
  }

  if (kind === "account") {
    const slot = readOptionalNumber(body, "slot") ?? outerSlot ?? 0;
    const pubkey = readOptionalString(body, "pubkey", "account") ?? "";
    const owner = readOptionalString(body, "owner") ?? "";
    const lamports = readOptionalNumber(body, "lamports") ?? 0;
    const executable = readOptionalBoolean(body, "executable") ?? false;
    const rentEpoch = readOptionalNumber(body, "rentEpoch", "rent_epoch") ?? 0;
    const evt: HoloStreamAccountEvent = {
      type: "account",
      slot,
      pubkey,
      owner,
      lamports,
      executable,
      rentEpoch,
    };
    let dataBase64 = readOptionalString(body, "dataBase64", "data_base64", "data");
    if (dataBase64 === undefined && Array.isArray(body.data) && typeof body.data[0] === "string") {
      dataBase64 = body.data[0];
    }
    if (dataBase64 !== undefined) evt.dataBase64 = dataBase64;
    const writeVersion = readOptionalNumber(body, "writeVersion", "write_version");
    if (writeVersion !== undefined) evt.writeVersion = writeVersion;
    const txnSignature = readOptionalString(body, "txnSignature", "txn_signature", "signature");
    if (txnSignature !== undefined) evt.txnSignature = txnSignature;
    const isStartup = readOptionalBoolean(body, "isStartup", "is_startup");
    if (isStartup !== undefined) evt.isStartup = isStartup;
    const isReplay = readOptionalBoolean(body, "isReplay", "is_replay") ?? outerReplay;
    if (isReplay !== undefined) evt.isReplay = isReplay;
    const region = readOptionalString(body, "region", "nodeRegion", "node_region") ?? outerRegion;
    if (region !== undefined) evt.region = region;
    return evt;
  }

  if (kind === "transaction" || kind === "tx") {
    const slot = readOptionalNumber(body, "slot") ?? outerSlot ?? 0;
    const signature = readOptionalString(body, "signature", "sig") ?? "";
    const evt: HoloStreamTransactionEvent = {
      type: "transaction",
      slot,
      signature,
    };
    const isVote = readOptionalBoolean(body, "isVote", "is_vote", "vote");
    if (isVote !== undefined) evt.isVote = isVote;
    if ("err" in body) evt.err = body.err;
    const fee = readOptionalNumber(body, "fee");
    if (fee !== undefined) evt.fee = fee;
    const index = readOptionalNumber(body, "index", "txIndex", "tx_index");
    if (index !== undefined) evt.index = index;
    const rawKeys = body.accountKeys ?? body.account_keys;
    if (Array.isArray(rawKeys)) {
      evt.accountKeys = rawKeys.filter((k): k is string => typeof k === "string");
    }
    const wireBase64 = readOptionalString(body, "wireBase64", "wire_base64");
    if (wireBase64 !== undefined) evt.wireBase64 = wireBase64;
    if (Array.isArray(body.logs)) {
      evt.logs = body.logs.filter((l): l is string => typeof l === "string");
    }
    const isReplay = readOptionalBoolean(body, "isReplay", "is_replay") ?? outerReplay;
    if (isReplay !== undefined) evt.isReplay = isReplay;
    const region = readOptionalString(body, "region", "nodeRegion", "node_region") ?? outerRegion;
    if (region !== undefined) evt.region = region;
    return evt;
  }

  if (kind === "entry") {
    const slot = readOptionalNumber(body, "slot") ?? outerSlot ?? 0;
    const index = readOptionalNumber(body, "index") ?? 0;
    const numHashes = readOptionalNumber(body, "numHashes", "num_hashes") ?? 0;
    const hash = readOptionalString(body, "hash") ?? "";
    const executedTransactionCount =
      readOptionalNumber(body, "executedTransactionCount", "executed_transaction_count") ?? 0;
    const evt: HoloStreamEntryEvent = {
      type: "entry",
      slot,
      index,
      numHashes,
      hash,
      executedTransactionCount,
    };
    const startingTransactionIndex = readOptionalNumber(
      body,
      "startingTransactionIndex",
      "starting_transaction_index"
    );
    if (startingTransactionIndex !== undefined) {
      evt.startingTransactionIndex = startingTransactionIndex;
    }
    const isReplay = readOptionalBoolean(body, "isReplay", "is_replay") ?? outerReplay;
    if (isReplay !== undefined) evt.isReplay = isReplay;
    const region = readOptionalString(body, "region", "nodeRegion", "node_region") ?? outerRegion;
    if (region !== undefined) evt.region = region;
    return evt;
  }

  if (kind === "replaycomplete" || kind === "replay_complete" || kind === "replay-complete") {
    const evt: HoloStreamReplayCompleteEvent = { type: "replayComplete" };
    const fromSlot = readOptionalNumber(body, "fromSlot", "from_slot");
    if (fromSlot !== undefined) evt.fromSlot = fromSlot;
    const toSlot = readOptionalNumber(body, "toSlot", "to_slot");
    if (toSlot !== undefined) evt.toSlot = toSlot;
    const headSlot = readOptionalNumber(body, "headSlot", "head_slot");
    if (headSlot !== undefined) evt.headSlot = headSlot;
    const replayedCount = readOptionalNumber(
      body,
      "replayedCount",
      "replayed_count",
      "count"
    );
    if (replayedCount !== undefined) evt.replayedCount = replayedCount;
    const tier = readOptionalString(body, "tier", "source");
    if (tier !== undefined) evt.tier = tier;
    return evt;
  }

  if (kind === "ping" || kind === "pong" || kind === "heartbeat") {
    return {
      type: "ping",
      id: readOptionalNumber(body, "id"),
      slot: readOptionalNumber(body, "slot") ?? outerSlot,
    };
  }

  if (kind === "error") {
    const message = readOptionalString(body, "message", "error") ?? "Stream error frame";
    const code =
      typeof body.code === "number" || typeof body.code === "string"
        ? body.code
        : undefined;
    return { type: "error", message, code };
  }

  return null;
}

function computeBackoffMs(
  attempt: number,
  cfg: Required<HoloStreamReconnectOptions>
): number {
  const exp = cfg.initialDelayMs * Math.pow(cfg.multiplier, Math.max(0, attempt - 1));
  const clamped = Math.min(cfg.maxDelayMs, Math.max(0, exp));
  if (cfg.jitter <= 0 || clamped === 0) return Math.round(clamped);
  const spread = clamped * Math.min(1, cfg.jitter);
  const jittered = clamped - spread + Math.random() * 2 * spread;
  return Math.max(0, Math.round(jittered));
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveStreamEndpoint(options: HoloStreamOptions): string {
  if (options.streamUrl) return options.streamUrl;
  const origin = (options.rpcUrl ?? options.baseUrl ?? HOLOSOL_DEFAULT_RPC_ORIGIN).replace(
    /\/$/,
    ""
  );
  return origin.endsWith(HOLOSOL_DEFAULT_STREAM_PATH)
    ? origin
    : `${origin}${HOLOSOL_DEFAULT_STREAM_PATH}`;
}

/**
 * LaserStream-parity continuous streaming client over `POST /x402/stream` (NDJSON or SSE).
 *
 * Features:
 * - Historical `fromSlot` replay backed by Holosol's hot RAM ring + E8 archive.
 * - Automatic `lastProcessedSlot` cursor tracking and zero-missed-slot auto-reconnect
 *   (`fromSlot = lastProcessedSlot + 1`) with exponential backoff and jitter.
 * - Automatic `x-token` + `Authorization: Bearer` auth and transparent HTTP 402 x402 payment retry.
 * - Clean `close()` teardown that aborts in-flight reads and pending reconnect timers with zero leaks.
 */
export function connectHoloStream(options: HoloStreamOptions = {}): HoloStreamHandle {
  const endpoint = resolveStreamEndpoint(options);
  const rawFetch = options.baseFetch ?? options.x402?.baseFetch ?? globalThis.fetch.bind(globalThis);
  const payHandler = options.payHandler ?? options.x402?.payHandler;
  const onPaymentResponse = options.onPaymentResponse ?? options.x402?.onPaymentResponse;
  const format: HoloStreamFormat = options.format ?? "ndjson";
  const initialFromSlot = toSafeSlotNumber(options.fromSlot);

  const reconnectCfg: Required<HoloStreamReconnectOptions> =
    options.reconnect === false
      ? {
          enabled: false,
          initialDelayMs: 250,
          maxDelayMs: 15_000,
          multiplier: 2,
          jitter: 0.25,
          maxAttempts: 0,
        }
      : {
          enabled: options.reconnect === true ? true : (options.reconnect?.enabled ?? true),
          initialDelayMs:
            typeof options.reconnect === "object"
              ? (options.reconnect.initialDelayMs ?? 250)
              : 250,
          maxDelayMs:
            typeof options.reconnect === "object"
              ? (options.reconnect.maxDelayMs ?? 15_000)
              : 15_000,
          multiplier:
            typeof options.reconnect === "object"
              ? (options.reconnect.multiplier ?? 2)
              : 2,
          jitter:
            typeof options.reconnect === "object" ? (options.reconnect.jitter ?? 0.25) : 0.25,
          maxAttempts:
            typeof options.reconnect === "object"
              ? (options.reconnect.maxAttempts ?? Number.POSITIVE_INFINITY)
              : Number.POSITIVE_INFINITY,
        };

  let currentToken =
    options.sessionToken ?? options.xToken ?? options.apiKey ?? options.x402?.sessionToken;
  let lastProcessedSlot: number | null = null;
  let isClosed = false;
  let activeController: AbortController | null = null;

  const stats: HoloStreamStats = {
    connected: false,
    closed: false,
    connectAttempts: 0,
    reconnects: 0,
    payments402: 0,
    eventsReceived: 0,
    slotsReceived: 0,
    accountsReceived: 0,
    transactionsReceived: 0,
    entriesReceived: 0,
    replayedEventsReceived: 0,
    pingsReceived: 0,
    errorsCount: 0,
    bytesReceived: 0,
    lastProcessedSlot: null,
    startedAtMs: Date.now(),
    lastEventAtMs: null,
  };

  const masterController = new AbortController();

  const close = () => {
    if (isClosed) return;
    isClosed = true;
    stats.closed = true;
    stats.connected = false;
    activeController?.abort();
    masterController.abort();
  };

  const onExternalAbort = () => close();
  if (options.signal) {
    if (options.signal.aborted) {
      close();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const reportError = async (err: unknown) => {
    if (isClosed) return;
    stats.errorsCount += 1;
    const error = err instanceof Error ? err : new Error(String(err));
    if (options.onError) {
      try {
        await options.onError(error);
      } catch {
        // isolate user error handler exceptions
      }
    }
  };

  const advanceCursor = (slot: number) => {
    if (Number.isSafeInteger(slot) && slot >= 0) {
      if (lastProcessedSlot === null || slot > lastProcessedSlot) {
        lastProcessedSlot = slot;
        stats.lastProcessedSlot = slot;
      }
    }
  };

  const dispatchFrame = async (frame: NormalizedStreamFrame) => {
    if (isClosed) return;
    stats.lastEventAtMs = Date.now();

    switch (frame.type) {
      case "slot": {
        stats.eventsReceived += 1;
        stats.slotsReceived += 1;
        if (frame.isReplay) stats.replayedEventsReceived += 1;
        try {
          await options.onSlot?.(frame);
          advanceCursor(frame.slot);
        } catch (err) {
          await reportError(err);
        }
        break;
      }
      case "account": {
        stats.eventsReceived += 1;
        stats.accountsReceived += 1;
        if (frame.isReplay) stats.replayedEventsReceived += 1;
        try {
          await options.onAccount?.(frame);
          advanceCursor(frame.slot);
        } catch (err) {
          await reportError(err);
        }
        break;
      }
      case "transaction": {
        stats.eventsReceived += 1;
        stats.transactionsReceived += 1;
        if (frame.isReplay) stats.replayedEventsReceived += 1;
        try {
          await options.onTransaction?.(frame);
          advanceCursor(frame.slot);
        } catch (err) {
          await reportError(err);
        }
        break;
      }
      case "entry": {
        stats.eventsReceived += 1;
        stats.entriesReceived += 1;
        if (frame.isReplay) stats.replayedEventsReceived += 1;
        try {
          await options.onEntry?.(frame);
          advanceCursor(frame.slot);
        } catch (err) {
          await reportError(err);
        }
        break;
      }
      case "replayComplete": {
        try {
          await options.onReplayComplete?.(frame);
          if (frame.toSlot !== undefined) {
            advanceCursor(frame.toSlot);
          }
        } catch (err) {
          await reportError(err);
        }
        break;
      }
      case "ping": {
        stats.pingsReceived += 1;
        break;
      }
      case "error": {
        await reportError(
          new Error(
            frame.code !== undefined
              ? `Stream error (${String(frame.code)}): ${frame.message}`
              : frame.message
          )
        );
        break;
      }
    }
  };

  const handleParsedJson = async (jsonStr: string, sseEventName?: string) => {
    const trimmed = jsonStr.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      await reportError(
        new Error(`Failed to parse stream frame JSON: ${(err as Error).message}`)
      );
      return;
    }
    const frame = normalizeStreamFrame(parsed, sseEventName);
    if (frame) {
      await dispatchFrame(frame);
    }
  };

  const buildHeaders = (extra?: Record<string, string>) => {
    const h = new Headers(options.headers);
    if (!h.has("content-type")) {
      h.set("content-type", "application/json");
    }
    if (!h.has("accept")) {
      h.set("accept", format === "sse" ? "text/event-stream" : "application/x-ndjson");
    }
    if (currentToken) {
      if (!h.has("x-token")) h.set("x-token", currentToken);
      if (!h.has("authorization")) h.set("authorization", `Bearer ${currentToken}`);
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) h.set(k, v);
    }
    return h;
  };

  const extractPaymentRequired = async (resp: Response): Promise<PaymentRequired | null> => {
    const prHdr = resp.headers.get(HEADER_PAYMENT_REQUIRED);
    if (prHdr) {
      await resp.body?.cancel().catch(() => {});
      return decodeBase64Json<PaymentRequired>(prHdr);
    }
    try {
      const body = (await resp.json()) as {
        paymentRequired?: PaymentRequired;
        accepts?: PaymentRequirements[];
      };
      if (body?.paymentRequired) return body.paymentRequired;
      if (Array.isArray(body?.accepts)) return body as unknown as PaymentRequired;
    } catch {
      // ignore non-JSON 402 body
    }
    return null;
  };

  const processPaymentResponseHeader = (resp: Response) => {
    let tokenUpdated = false;
    const payRespHdr = resp.headers.get(HEADER_PAYMENT_RESPONSE);
    if (payRespHdr) {
      try {
        const decoded = decodeBase64Json<PaymentResponse>(payRespHdr);
        if (decoded.sessionToken) {
          currentToken = decoded.sessionToken;
          tokenUpdated = true;
        }
        if (onPaymentResponse) {
          const execUs = Number(resp.headers.get("x-holosol-exec-us") ?? "0");
          const actualCr = Number(resp.headers.get("x-holosol-actual-credits") ?? "0");
          onPaymentResponse(decoded, execUs, actualCr);
        }
      } catch {
        // ignore malformed payment response header
      }
    }
    const hdrToken = resp.headers.get("x-holosol-session-token");
    if (hdrToken && !tokenUpdated) {
      currentToken = hdrToken;
    }
  };

  const consumeStream = async (resp: Response): Promise<number> => {
    if (!resp.body) return 0;
    const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
    const isSse =
      contentType.includes("text/event-stream") ||
      (format === "sse" && !contentType.includes("ndjson") && !contentType.includes("json"));

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let sseEvent = "";
    let sseDataLines: string[] = [];
    const eventsBefore = stats.eventsReceived + stats.pingsReceived;

    const flushSse = async () => {
      if (sseDataLines.length === 0) {
        sseEvent = "";
        return;
      }
      const payload = sseDataLines.join("\n");
      const evtName = sseEvent || undefined;
      sseDataLines = [];
      sseEvent = "";
      await handleParsedJson(payload, evtName);
    };

    const processLine = async (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (isSse) {
        if (line === "") {
          await flushSse();
          return;
        }
        if (line.startsWith(":")) return;
        if (line.startsWith("event:")) {
          sseEvent = line.slice(6).trim();
          return;
        }
        if (line.startsWith("data:")) {
          sseDataLines.push(line.slice(5).replace(/^ /, ""));
          return;
        }
        return;
      }

      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(":")) return;
      if (trimmed.startsWith("data:")) {
        await handleParsedJson(trimmed.slice(5));
        return;
      }
      await handleParsedJson(trimmed);
    };

    try {
      while (!isClosed) {
        const { value, done } = await reader.read();
        if (value && value.byteLength > 0) {
          stats.bytesReceived += value.byteLength;
          buffer += decoder.decode(value, { stream: true });
          let newlineIdx = buffer.indexOf("\n");
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx);
            buffer = buffer.slice(newlineIdx + 1);
            await processLine(line);
            if (isClosed) break;
            newlineIdx = buffer.indexOf("\n");
          }
        }
        if (done) break;
      }

      if (!isClosed) {
        buffer += decoder.decode();
        if (buffer.length > 0) {
          await processLine(buffer);
          buffer = "";
        }
        if (isSse) {
          await flushSse();
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
    }

    return stats.eventsReceived + stats.pingsReceived - eventsBefore;
  };

  const loop = async () => {
    let consecutiveFailures = 0;

    try {
      while (!isClosed) {
        const resumeFromSlot =
          lastProcessedSlot !== null ? lastProcessedSlot + 1 : initialFromSlot;
        const bodyObj = serializeHoloStreamRequest(options, resumeFromSlot);
        const bodyJson = JSON.stringify(bodyObj);

        const controller = new AbortController();
        activeController = controller;
        stats.connectAttempts += 1;

        let disconnectReason = "stream closed by server";
        let shouldReconnect = reconnectCfg.enabled;
        let receivedFramesThisConn = 0;

        try {
          let resp = await rawFetch(endpoint, {
            method: "POST",
            headers: buildHeaders(),
            body: bodyJson,
            signal: controller.signal,
          });

          if (resp.status === 402) {
            const required = await extractPaymentRequired(resp);
            if (!required) {
              throw new Error("HTTP 402 Payment Required without PAYMENT-REQUIRED payload");
            }
            if (!payHandler) {
              shouldReconnect = false;
              throw new Error(
                "HTTP 402 Payment Required on /x402/stream and no payHandler configured"
              );
            }
            const paymentPayload = await payHandler(required);
            stats.payments402 += 1;
            const sigHdr = encodeBase64Json(paymentPayload);
            resp = await rawFetch(endpoint, {
              method: "POST",
              headers: buildHeaders({ [HEADER_PAYMENT_SIGNATURE]: sigHdr }),
              body: bodyJson,
              signal: controller.signal,
            });
          }

          if (!resp.ok) {
            const errBody = await resp.text().catch(() => "");
            if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
              shouldReconnect = false;
            }
            throw new Error(
              `Stream open failed: HTTP ${resp.status}${errBody ? ` ${errBody}` : ""}`
            );
          }

          processPaymentResponseHeader(resp);
          stats.connected = true;
          await options.onOpen?.({
            attempt: stats.connectAttempts,
            fromSlot: resumeFromSlot,
            contentType: resp.headers.get("content-type") ?? "",
          });

          receivedFramesThisConn = await consumeStream(resp);
        } catch (err) {
          if (isClosed || controller.signal.aborted) {
            break;
          }
          disconnectReason = err instanceof Error ? err.message : String(err);
          await reportError(err);
        } finally {
          stats.connected = false;
          if (activeController === controller) {
            activeController = null;
          }
        }

        if (isClosed) break;

        if (!shouldReconnect) {
          break;
        }

        if (receivedFramesThisConn > 0) {
          consecutiveFailures = 1;
        } else {
          consecutiveFailures += 1;
        }

        if (consecutiveFailures > reconnectCfg.maxAttempts) {
          break;
        }

        const nextFromSlot =
          lastProcessedSlot !== null ? lastProcessedSlot + 1 : initialFromSlot;
        const delayMs = computeBackoffMs(consecutiveFailures, reconnectCfg);
        stats.reconnects += 1;

        try {
          await options.onReconnect?.({
            attempt: stats.reconnects,
            fromSlot: nextFromSlot,
            delayMs,
            reason: disconnectReason,
          });
        } catch (err) {
          await reportError(err);
        }

        await sleepWithAbort(delayMs, masterController.signal);
      }
    } finally {
      isClosed = true;
      stats.closed = true;
      stats.connected = false;
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  };

  const closed = loop();

  return {
    close,
    getLastSlot: () => lastProcessedSlot,
    getStats: () => ({ ...stats }),
    closed,
  };
}
