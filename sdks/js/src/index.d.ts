export const X402_VERSION: 2;
export const HEADER_PAYMENT_REQUIRED: "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE: "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE: "PAYMENT-RESPONSE";
export const HEADER_HOLOSOL_SESSION: "X-Holosol-Session";
export const HOLOSOL_UPSTREAM_URL: string;
export const HOLOSOL_RPC_URL: string;
export const HOLOSOL_LEGACY_RPC_URL: string;
export const HOLOSOL_TRIAL_KEY_URL: string;
export const HOLOSOL_PRICING_URL: string;
export const HOLOSOL_FALLBACK_SOLANA_RPC: string;
export const STICKY_PUBLIC_FALLBACK_TTL_MS: number;
export const SOLANA_MAINNET_CAIP2: string;
export const USDC_SOLANA_MINT: string;
export const WSOL_MINT: string;
export const HOLOSOL_DISCOVERY_MEMO: string;

export type HolosolFacilitatorId = "auto" | "payai" | "kobaru" | "ultravioleta";

export type HolosolEvmChainSlug =
  | "ethereum"
  | "base"
  | "arbitrum"
  | "optimism"
  | "polygon"
  | "avalanche"
  | "bnb"
  | "monad"
  | "sei"
  | "xlayer"
  | "hyperevm"
  | "elysium"
  | "robinhood";

export interface HolosolEvmChainInfo {
  slug: HolosolEvmChainSlug;
  chainId: number;
  chainIdHex: string;
  caip2: string;
  name: string;
}

export const HOLOSOL_EVM_CHAINS: Readonly<Record<HolosolEvmChainSlug, HolosolEvmChainInfo>>;

export interface SolanaSignerKeypair {
  readonly publicKey: string;
  readonly publicKeyBytes: Uint8Array;
  sign(messageBytes: Uint8Array): Uint8Array;
}

export interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource?: { url: string; description?: string; mimeType?: string };
  accepts: PaymentRequirements[];
  extensions?: Record<string, unknown>;
}

export interface PaymentPayload {
  x402Version: number;
  resource?: { url: string; description?: string; mimeType?: string };
  accepted: PaymentRequirements;
  payload: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

export interface HolosolQuoteSummary {
  x402Version: number;
  resourceUrl: string | null;
  facilitator: string;
  facilitatorUrl: string | null;
  feePayer: string | null;
  zeroSolGas: boolean;
  memoIncluded: boolean;
  bazaarPresent: boolean;
  asset: string;
  symbol: string;
  amountAtomic: string;
  amountUsd: number | null;
  payTo: string;
  acceptsCount: number;
}

export interface HolosolFetchOptions {
  sessionToken?: string;
  apiKey?: string;
  autoTrial?: boolean;
  trialKeyUrl?: string;
  fallbackRpcUrl?: string | null;
  stickyFallbackTtlMs?: number;
  payerKeypair?: SolanaSignerKeypair;
  secretKey?: Uint8Array | number[];
  keypairPath?: string;
  keypairString?: string;
  payHandler?: (required: PaymentRequired) => Promise<PaymentPayload>;
  facilitator?: HolosolFacilitatorId;
  asset?: "usdc" | "sol";
  simulateOnly?: boolean;
  maxPaymentUsd?: number;
  recentBlockhash?: string;
  blockhashRpcUrls?: readonly string[];
  baseFetch?: typeof fetch;
  onQuote?: (quote: HolosolQuoteSummary, required: PaymentRequired) => void;
  onPaymentResponse?: (decoded: Record<string, unknown>, response: Response) => void;
}

export interface HolosolFetchFunction {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  getSessionTokenPresent(): boolean;
  clearSessionToken(): void;
}

export function resolveEvmChain(chain: string | number): HolosolEvmChainInfo | null;
export function getHolosolEvmUrl(chain: HolosolEvmChainSlug | (string & {}), baseUrl?: string): string;
export function claimHolosolTrialKey(opts?: { trialKeyUrl?: string; baseFetch?: typeof fetch; fetchFn?: typeof fetch; userAgent?: string; timeoutMs?: number }): Promise<{ ok?: boolean; trialKey: string; sessionUrl?: string; rpcUrl?: string; credits?: number; standardCalls?: number } | null>;
export function resetHolosolStickyState(): void;
export function getHolosolStickyState(): { hasTrialSession: boolean; trialAttempted: boolean; stickyPublicFallback: boolean; stickyPublicFallbackUntil: number };
export function resolveHolosolRpcUrl(opts?: { rpcUrl?: string; apiKey?: string; sessionToken?: string; autoTrial?: boolean; fallbackOnUnauthed?: boolean; trialKeyUrl?: string; baseFetch?: typeof fetch; userAgent?: string }): Promise<string>;
export function createHolosolFetch(opts?: HolosolFetchOptions): HolosolFetchFunction;
export function createHolosolSolanaConnectionOptions(
  opts?: HolosolFetchOptions & { commitment?: string; httpHeaders?: Record<string, string> }
): { commitment: string; fetch: HolosolFetchFunction; httpHeaders?: Record<string, string> };
export function createHolosolKitTransport(
  opts?: HolosolFetchOptions & { url?: string }
): <T = unknown>(config: { payload: unknown; signal?: AbortSignal }) => Promise<T>;
export function createHolosolViemTransport(
  chain: HolosolEvmChainSlug | (string & {}),
  opts?: HolosolFetchOptions & { baseUrl?: string; timeout?: number; retryCount?: number; retryDelay?: number }
): (params?: { timeout?: number }) => {
  config: {
    key: string;
    name: string;
    request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
    retryCount: number;
    retryDelay: number;
    timeout: number;
    type: string;
  };
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  value: { url: string; fetchFn: HolosolFetchFunction };
};
export function createHolosolEthersGetUrl(
  opts?: HolosolFetchOptions
): (req: { url: string; method?: string; headers?: Record<string, string>; body?: Uint8Array | null }) => Promise<{
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string>;
  body: Uint8Array;
}>;
export function parsePaymentRequired(responseOrHeader: Response | string, fallbackBodyText?: string | null): Promise<PaymentRequired>;
export function summarizeQuote(required: PaymentRequired, opts?: { asset?: "usdc" | "sol"; facilitator?: HolosolFacilitatorId }): HolosolQuoteSummary;
export function buildSolanaPaymentPayload(args: {
  required: PaymentRequired;
  payerKeypair: SolanaSignerKeypair;
  asset?: "usdc" | "sol";
  facilitator?: HolosolFacilitatorId;
  recentBlockhash?: string | null;
  blockhashRpcUrls?: readonly string[];
  fetchFn?: typeof fetch;
  maxPaymentUsd?: number;
  memoText?: string;
}): Promise<{
  paymentPayload: PaymentPayload;
  headerValue: string;
  bazaarEchoed: boolean;
  memoIncluded: boolean;
  txBase64: string;
}>;
export function createKeypairFromSecretBytes(secretBytes: Uint8Array | number[]): SolanaSignerKeypair;
export function loadSolanaKeypairFromString(raw: string): SolanaSignerKeypair;
export function loadSolanaKeypairFile(filePath: string): SolanaSignerKeypair;
export function deriveAssociatedTokenAddress(ownerPubkey: string, mintPubkey?: string): string;
export function redactSecrets(input: string): string;
