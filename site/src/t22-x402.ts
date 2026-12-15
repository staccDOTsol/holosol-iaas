/**
 * Zero-dependency canonical reader & verifier for `doublemint` v2 on-chain
 * x402 v2 specs stored in Token-2022 `TokenMetadata` TLV OR `["meta", mint]` PDAs,
 * plus the live mainnet `sBPFv3` canonical program registry.
 *
 * Byte-for-byte deterministic parity with Rust `x402_spec.rs` and `sdk/read_x402_t22.ts`.
 */

import type { EdgeRuntime, GatewayEnv } from "./x402";
import { selectSolanaReadCandidates } from "./x402";

export const X402_SETTLEMENT_PROGRAM_ID = "HKiSnPXaozmjKS3LavS4ic6w5JghC15gQKX7RYAwC24V";
export const X402_GENESIS_MINT = "CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D";
export const X402_GENESIS_META_PDA = "WiaKmLiqueP7UuJSTyTVsjwPgHHXG37zJu3zj1qSyDj";
export const X402_GENESIS_RECEIPT_PDA = "m11joAjcJDgCxjroCciufa9NZDLKJEJgnAH4THsSxSL";
export const X402_GENESIS_SETTLEMENT_TX =
  "AyVoJVzUbGmKmkgQRqKajKeNRPB997yy9fY3u2YTvEGRH42x4H6wfSJAFGcicwN4oGDgqWjt8eetct2ewDpXBa4";
export const CANONICAL_WRAP_PROGRAM_ID = "Fwd8W2RJ3ptGutucK1aTUYfe8iXj37WtjQBzUx7awF9K";
export const HOLO_ESCROW_PROGRAM_ID = "4GMGc9aorW8GAWhAY3GrskuEX5PWnxwka9XGvYvz8Fvj";
export const EVM_ATOMIC_SETTLE_BASE = "0x4dc94ded81d22ff52ab229115fd44ca9648263b1";

export const ONCHAIN_EVM_WAVE2_REGISTRY = {
  schema: "holosol.deployed.evm.waves.v1",
  totalNewWave2Contracts: 16,
  totalVerifiedLiveContracts: 20,
  evmAtomicSettleBase: EVM_ATOMIC_SETTLE_BASE,
  chains: {
    base: {
      caip2: "eip155:8453",
      rpc: "https://holosol.xyz/evm/base",
      contracts: {
        AtomicSettle: EVM_ATOMIC_SETTLE_BASE,
        FourERC20: "0x338e5532185e2b2429b603f435120ab537facd59",
        GameTheoryToken: "0x0e3bb43aa09972fca2d18cb768d84814fb46294f",
        PairOracle: "0xedb491ff85fa4342909109df3a0bd18a5cc39733",
        DlpVault: "0xec06b7b0c1b543efda721fb9a4453693d9121302",
      },
    },
    elysium: {
      caip2: "eip155:99901",
      rpc: "https://holosol.xyz/evm/elysium",
      contracts: {
        ElysiumSpillman: "0x0bb924396a717843e3ae28c546b55f35d69b9688",
        UndyingMemeWrap: "0x1b58a30fc947de0a0012f08afdd8c9c8f6bee320",
        CascadeArbFloorRouter: "0xbc0203d4280e773dd7e8a2212fc1ae83e77edf11",
        AppreciatingLSTLaunch: "0x3e79b95e12861b7572e186210fd94617b8f0563e",
        FloorRatchetHook: "0x36b33840903f7a0c1969d1df8677b76435e7b7c6",
        KingmakerAntiSniperFloor: "0x321c560c2f349eff85bc5aa534019b64cdaf20c0",
        ElysiumHTLC: "0xe1f04b52009783301c6a42b986fce299d3b07047",
        SwapAndLockHTLC: "0xca2d6a93af0b6d428ab4ea1034cabebf037c8748",
        P4IReceiptsPayrollClaimer: "0x54619cca0a11d9726bddcd576eb95d27cb4413b1",
        QwenFunnelTreasuryRouter: "0x9316e861af6dcb1b0650949c62dd178b3ce64bf9",
        ModelShortCanaryBond: "0x8673d04f9f792a5f2a76f95a4e73aea183df6be0",
      },
    },
    robinhood: {
      caip2: "eip155:4663",
      rpc: "https://holosol.xyz/evm/robinhood",
      contracts: {
        AggregatorSiteFeeBuyBurn: "0x5dd9b79f14930a292b1cb410ba5539126a771910",
        AggregatorGachaFeeHelper: "0x266aef7447d98fb105e77b33ad34297e316e76be",
        AggregatorNftFeeAdapter: "0xF5Ea38f20a84C5BF2F3643E691F2A3368b474e59",
        AggregatorPawnFeeAdapter: "0x8a7d22c6a80232412f050fbf4f9d169110b8ebc6",
      },
    },
  },
} as const;

export const ONCHAIN_SBFV3_REGISTRY = {
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  arch: "sBPFv3",
  x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
  x402GenesisMint: X402_GENESIS_MINT,
  x402GenesisMetaPda: X402_GENESIS_META_PDA,
  x402GenesisReceiptPda: X402_GENESIS_RECEIPT_PDA,
  x402GenesisSettlementTx: X402_GENESIS_SETTLEMENT_TX,
  canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
  holoEscrowProgram: HOLO_ESCROW_PROGRAM_ID,
  t22VerifyEndpoint: "https://holosol.xyz/api/x402/t22/{mint}",
  programs: {
    doublemintX402: X402_SETTLEMENT_PROGRAM_ID,
    wrapNavPinocchio: CANONICAL_WRAP_PROGRAM_ID,
    holoEscrow: HOLO_ESCROW_PROGRAM_ID,
    kashWrap: "6LkXTywAym1ZEM229yGMN3zXAMtgyDf5cZHVVbFtyTNm",
    kashTranche: "DrWbq9vYZwRJXEr9XZ2K2V2qaZAxxQdTWrdgwhfZPAzL",
    kashLending: "Hn4eSdQBRFm8WbGBR9Hjnhqe5wsSR3ciFqXccQa6WExV",
    kashPerp: "GuF6t23vMVp2aNahBynLtWCs44Zkkfz6QdvxaJ3vGdmR",
    kashLongtail: "826BVFL3MTKJgc81BbLhdQYBYYgDRzTBXJCTnoBpUX4H",
    deltaLpVault: "2K3KDuGMerUZsXw9xzihyZcUL2mp41HAptnh6Lcd7j9J",
    realWorldGacha: "AZTjMdeNxb6GGEpqbmE67w36X5ohoN2zxjC7WAy6u9bZ",
    hookedPowerPerp: "FyFCRQhPQL3fJETgaVfE41AkYzHquHzJwhMBMGABByvC",
    brokerDnVault: "4wvM7wd7ffSeJxyDZtqwpaXFMr7v64ijF9bJUCtj8yu1",
    blenderVaults: "HirHjxmZgxUyigcAPQQVwhu2Q1JxSAtxPcjhHfUKdBkM",
    blenderVenue: "34xEGh8xQdeovFrvP4owSYFsSFWRXyPbfeRe23qHWsbT",
    blenderBinary: "9ThRixp46TwtAhjxn2apyojMogQr3vvXUCBCsNrhFSgC",
    blenderKernelCert: "GWgQadxuMpB5J488acr45a2G4AiKiwhTuD1J1WZayq1v",
    toroProtocol: "62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP",
    plasmaAmm: "DBYLkLSCrtQgP87QwKxGbXGNcVfgXbbcTp8HXxqR5EEE",
    rayGaugesReactor: "6cTQx6vvnJomCoKVa5buNyjzUGu2B8odyG4eD9D6mfwL",
    rayGaugesCpLpEscrow: "6bRsr7p43ABMLtw4ctKFyq1iez5XtTBJnYFDaZYq9WXs",
    rayGaugesGauge: "5KTyVWiK4uT5HXqZdg9Cr2vxERi6AFTjXvHjiYrc8YXH",
    maxtierSolana: "FKmWqyTjigXye2escSanximyM8N6pm4SPdQCeNi6n9EH",
  },
  genesisPdas: {
    toroProtocolConfig: "BGVjJcqdaGMJVZ1x8Ry4JqoF6bW2TQhtaJobZqKVVR1g",
    blenderVault: "8d7DX9Cm5597g2u1cbmSCn9CMESouSUnMfFr1PTyDSYu",
    blenderVenueMarket: "EYbeGUy84zdLysjmPqYQrF8JRiaQFQoD1jpMQ2wwLP8u",
    blenderVenueBank: "5qYfrXj5eEt4iHshQ8BBdfKhzQxKNmuHxLkv1tQgpdhj",
    blenderBinaryMarket: "HN3AyB868bhP88weq8r9E5aq615pdr2xwzWgMjRkjxmV",
    rayGaugesReactorConfig: "9regUVRgfHNG9EyxK976HbmxdgUj9NWKk4A252uZHe9n",
    rayGaugesGlobalConfig: "DdQg2S1iNq6rPaFoq93LVEhRk1HJZZCoNQ4tANg45BsC",
    kashWrapYesVault: "5di4sxx846gh9ynEBLEcQ2wtypnpeYg8hdLJ6d2GppDK",
    kashTrancheKsetVault: "Dki1jVBDbReStqjhWLuW5q96vd3dQW5K4Asq9rqandU7",
    kashTrancheVault: "22b4LqczL2Y4FsJVQtnscYTUx9YDGF87tEMter5PoKFx",
    kashLendingPool: "EgG2y9b5H1iBp3JSCdhftnzmuw9UFnYXeGMmnDWBjzvb",
    kashLongtailCarryVault: "Kh63SzP3k37wpz6xCJ49gPLvsq2KL97zzdMwFiMCKp6",
    realWorldGachaConfig: "BvgJyDCXFWs18mRBEBDv9KD2CBsP7Uhh4Wda1UxcB7LE",
    dlpVault: "Gj7LzU3EVFssn6tJjPp2DPRth121kGDPbkAXNexbAi9x",
    doublemintGenesisMint: X402_GENESIS_MINT,
  },
} as const;

export const TOKEN_METADATA_DISC = new Uint8Array([112, 132, 90, 90, 11, 88, 157, 87]);
export const T22_MINT_BASE = 166;
export const T22_ACCOUNT_TYPE_MINT = 1;
export const T22_EXT_UNINITIALIZED = 0;
export const T22_EXT_METADATA_POINTER = 18;
export const T22_EXT_TOKEN_METADATA = 19;
export const X402_MAX_ACCEPTS = 8;

export const KEY_X402_RECEIPT = 3;
export const X402_RECEIPT_LEN = 188;
export const FLAG_NATIVE_SOL = 1 << 0;
export const FLAG_SPL_TOKEN = 1 << 1;
export const FLAG_AUTH_TREASURY = 1 << 2;

export interface ParsedTokenMetadata {
  updateAuthority: string;
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  additionalMetadata: Array<[string, string]>;
}

export interface X402T22Resource {
  url: string;
  description?: string;
  mimeType?: string;
}

export interface X402T22Accept {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
  _rawExtra?: string;
}

export interface X402T22PaymentRequired {
  x402Version: 2;
  resource: X402T22Resource;
  accepts: X402T22Accept[];
}

export interface ParsedX402Receipt {
  accountKey: number;
  bump: number;
  acceptIndex: number;
  flags: number;
  isNativeSol: boolean;
  isSplToken: boolean;
  isAuthTreasury: boolean;
  mint: string;
  requestNonceHex: string;
  payer: string;
  asset: string;
  payTo: string;
  amount: string;
  slot: string;
  timestamp: string;
}

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const utf8Dec = new TextDecoder("utf-8", { fatal: true } as TextDecoderConstructorOptions);

export function encodeBase58(bytes: Uint8Array): string {
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++;
  const digits: number[] = [];
  for (let i = leadingZeros; i < bytes.length; i++) {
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
  let out = "1".repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += B58_ALPHABET[digits[i]];
  }
  return out;
}

export function decodeBase58Pubkey(str: string): Uint8Array | null {
  if (str.length < 32 || str.length > 44) return null;
  let leadingOnes = 0;
  while (leadingOnes < str.length && str[leadingOnes] === "1") leadingOnes++;
  if (leadingOnes === 32 && str.length === 32) return new Uint8Array(32);
  if (leadingOnes > 32) return null;

  const out = new Uint8Array(32);
  for (let i = 0; i < str.length; i++) {
    const val = B58_ALPHABET.indexOf(str[i]);
    if (val < 0) return null;
    let carry = val;
    for (let j = 31; j >= 0; j--) {
      carry += out[j] * 58;
      out[j] = carry & 0xff;
      carry >>= 8;
    }
    if (carry !== 0) return null;
  }
  let leadingZeros = 0;
  while (leadingZeros < 32 && out[leadingZeros] === 0) leadingZeros++;
  if (leadingZeros !== leadingOnes) return null;
  return out;
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function decodeBase64Utf8(b64: string): string {
  return utf8Dec.decode(decodeBase64Bytes(b64));
}

function readU16LE(d: Uint8Array, o: number): number {
  return d[o] | (d[o + 1] << 8);
}

function readU32LE(d: Uint8Array, o: number): number {
  return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
}

function readU64LE(d: Uint8Array, o: number): bigint {
  const view = new DataView(d.buffer, d.byteOffset + o, 8);
  return view.getBigUint64(0, true);
}

function readI64LE(d: Uint8Array, o: number): bigint {
  const view = new DataView(d.buffer, d.byteOffset + o, 8);
  return view.getBigInt64(0, true);
}

function takeBorshString(d: Uint8Array, state: { o: number }): string {
  if (d.length < state.o + 4) throw new Error("truncated borsh string length");
  const len = readU32LE(d, state.o);
  const start = state.o + 4;
  const end = start + len;
  if (end > d.length) throw new Error("truncated borsh string bytes");
  state.o = end;
  return utf8Dec.decode(d.subarray(start, end));
}

export function parseTokenMetadataBorsh(body: Uint8Array): ParsedTokenMetadata {
  if (body.length < 64) throw new Error("TokenMetadata body too short");
  const updateAuthority = encodeBase58(body.subarray(0, 32));
  const mint = encodeBase58(body.subarray(32, 64));
  const state = { o: 64 };
  const name = takeBorshString(body, state);
  const symbol = takeBorshString(body, state);
  const uri = takeBorshString(body, state);
  if (body.length < state.o + 4) throw new Error("missing additional_metadata count");
  const count = readU32LE(body, state.o);
  state.o += 4;
  if (count > 256) throw new Error("additional_metadata count exceeds bound");
  const additionalMetadata: Array<[string, string]> = [];
  for (let i = 0; i < count; i++) {
    const k = takeBorshString(body, state);
    const v = takeBorshString(body, state);
    additionalMetadata.push([k, v]);
  }
  return { updateAuthority, mint, name, symbol, uri, additionalMetadata };
}

export function readMetadataPointerFromMint(mintData: Uint8Array): string | null {
  if (mintData.length < T22_MINT_BASE || mintData[T22_MINT_BASE - 1] !== T22_ACCOUNT_TYPE_MINT) {
    throw new Error("not a Token-2022 mint with TLV extensions");
  }
  let pos = T22_MINT_BASE;
  while (pos + 4 <= mintData.length) {
    const extType = readU16LE(mintData, pos);
    const extLen = readU16LE(mintData, pos + 2);
    if (extType === T22_EXT_UNINITIALIZED) break;
    const valStart = pos + 4;
    const valEnd = valStart + extLen;
    if (valEnd > mintData.length) throw new Error("corrupt TLV length");
    if (extType === T22_EXT_METADATA_POINTER) {
      if (extLen < 64) throw new Error("truncated MetadataPointer TLV");
      const target = mintData.subarray(valStart + 32, valStart + 64);
      if (target.every((b) => b === 0)) return null;
      return encodeBase58(target);
    }
    pos = valEnd;
  }
  return null;
}

export function parseTokenMetadataAccount(data: Uint8Array): ParsedTokenMetadata {
  const isMetaPda =
    data.length >= 12 && TOKEN_METADATA_DISC.every((b, i) => data[i] === b);
  if (isMetaPda) {
    const bodyLen = readU32LE(data, 8);
    if (12 + bodyLen > data.length) throw new Error("truncated meta PDA payload");
    return parseTokenMetadataBorsh(data.subarray(12, 12 + bodyLen));
  }
  if (data.length < T22_MINT_BASE || data[T22_MINT_BASE - 1] !== T22_ACCOUNT_TYPE_MINT) {
    throw new Error("unrecognized metadata account format");
  }
  let pos = T22_MINT_BASE;
  while (pos + 4 <= data.length) {
    const extType = readU16LE(data, pos);
    const extLen = readU16LE(data, pos + 2);
    if (extType === T22_EXT_UNINITIALIZED) break;
    const valStart = pos + 4;
    const valEnd = valStart + extLen;
    if (valEnd > data.length) throw new Error("corrupt TLV length");
    if (extType === T22_EXT_TOKEN_METADATA) {
      return parseTokenMetadataBorsh(data.subarray(valStart, valEnd));
    }
    pos = valEnd;
  }
  throw new Error("TokenMetadata TLV (type 19) not found on mint");
}

function findMeta(pairs: Array<[string, string]>, key: string): string | undefined {
  for (let i = pairs.length - 1; i >= 0; i--) {
    if (pairs[i][0] === key && pairs[i][1].length > 0) return pairs[i][1];
  }
  return undefined;
}

export function parseX402FromAdditionalMetadata(
  pairs: Array<[string, string]>
): X402T22PaymentRequired {
  const version = findMeta(pairs, "x402:v");
  if (version !== "2") throw new Error(`unsupported x402:v=${version ?? "<missing>"}`);

  const url = findMeta(pairs, "x402:resource");
  if (!url) throw new Error("missing x402:resource");
  const description = findMeta(pairs, "x402:desc") ?? findMeta(pairs, "x402:description");
  const mimeType = findMeta(pairs, "x402:mime") ?? findMeta(pairs, "x402:mimeType");

  const hasIndexed = pairs.some(([k, v]) => v.length > 0 && k.startsWith("x402:a:"));
  const accepts: X402T22Accept[] = [];

  if (hasIndexed) {
    for (let i = 0; i < X402_MAX_ACCEPTS; i++) {
      const p = `x402:a:${i}:`;
      const scheme = findMeta(pairs, `${p}scheme`);
      const network = findMeta(pairs, `${p}network`);
      const asset = findMeta(pairs, `${p}asset`);
      const amount = findMeta(pairs, `${p}amount`);
      const payTo = findMeta(pairs, `${p}payTo`);
      const timeoutStr = findMeta(pairs, `${p}timeout`);
      const rawExtra = findMeta(pairs, `${p}extra`);

      const anyPresent = Boolean(
        scheme || network || asset || amount || payTo || timeoutStr || rawExtra
      );
      if (!anyPresent) continue;
      if (!scheme || !network || !asset || !amount || !payTo) {
        throw new Error(`incomplete indexed accept[${i}]`);
      }
      const maxTimeoutSeconds = Number(timeoutStr ?? "60");
      if (!Number.isInteger(maxTimeoutSeconds) || maxTimeoutSeconds < 1 || maxTimeoutSeconds > 86400) {
        throw new Error(`invalid timeout on accept[${i}]`);
      }
      const entry: X402T22Accept = {
        scheme,
        network,
        asset,
        amount,
        payTo,
        maxTimeoutSeconds,
      };
      if (rawExtra !== undefined) {
        const parsedExtra = JSON.parse(rawExtra);
        if (typeof parsedExtra !== "object" || parsedExtra === null || Array.isArray(parsedExtra)) {
          throw new Error(`extra on accept[${i}] must be a JSON object`);
        }
        entry.extra = parsedExtra as Record<string, unknown>;
        entry._rawExtra = rawExtra;
      }
      accepts.push(entry);
    }

    const declaredCount = findMeta(pairs, "x402:accepts_count");
    if (declaredCount !== undefined && Number(declaredCount) !== accepts.length) {
      throw new Error(
        `x402:accepts_count mismatch: declared=${declaredCount}, parsed=${accepts.length}`
      );
    }
  } else {
    const scheme = findMeta(pairs, "x402:scheme");
    const network = findMeta(pairs, "x402:network");
    const asset = findMeta(pairs, "x402:asset");
    const amount = findMeta(pairs, "x402:amount");
    const payTo = findMeta(pairs, "x402:payTo");
    if (scheme && network && asset && amount && payTo) {
      const maxTimeoutSeconds = Number(findMeta(pairs, "x402:timeout") ?? "60");
      const rawExtra = findMeta(pairs, "x402:extra");
      const entry: X402T22Accept = {
        scheme,
        network,
        asset,
        amount,
        payTo,
        maxTimeoutSeconds,
      };
      if (rawExtra !== undefined) {
        entry.extra = JSON.parse(rawExtra) as Record<string, unknown>;
        entry._rawExtra = rawExtra;
      }
      accepts.push(entry);
    }
  }

  const resource: X402T22Resource = { url };
  if (description !== undefined) resource.description = description;
  if (mimeType !== undefined) resource.mimeType = mimeType;

  return { x402Version: 2, resource, accepts };
}

export function parseX402FromAccountBytes(data: Uint8Array): X402T22PaymentRequired {
  const meta = parseTokenMetadataAccount(data);
  return parseX402FromAdditionalMetadata(meta.additionalMetadata);
}

export function toCanonicalPaymentRequiredJson(spec: X402T22PaymentRequired): string {
  const resParts = [`"url":${JSON.stringify(spec.resource.url)}`];
  if (spec.resource.description !== undefined) {
    resParts.push(`"description":${JSON.stringify(spec.resource.description)}`);
  }
  if (spec.resource.mimeType !== undefined) {
    resParts.push(`"mimeType":${JSON.stringify(spec.resource.mimeType)}`);
  }

  const accParts = spec.accepts.map((a) => {
    const fields = [
      `"scheme":${JSON.stringify(a.scheme)}`,
      `"network":${JSON.stringify(a.network)}`,
      `"asset":${JSON.stringify(a.asset)}`,
      `"amount":${JSON.stringify(a.amount)}`,
      `"payTo":${JSON.stringify(a.payTo)}`,
      `"maxTimeoutSeconds":${a.maxTimeoutSeconds}`,
    ];
    if (a._rawExtra !== undefined) {
      fields.push(`"extra":${a._rawExtra}`);
    } else if (a.extra !== undefined) {
      fields.push(`"extra":${JSON.stringify(a.extra)}`);
    }
    return `{${fields.join(",")}}`;
  });

  return `{"x402Version":${spec.x402Version},"resource":{${resParts.join(",")}},"accepts":[${accParts.join(",")}]}`;
}

export function verifyHttp402HeaderAgainstSpec(
  headerValue: string,
  chainSpec: X402T22PaymentRequired
): { ok: boolean; canonicalChainJson: string; normalizedHeaderJson: string; reason?: string } {
  const canonicalChainJson = toCanonicalPaymentRequiredJson(chainSpec);
  let rawJson = headerValue.trim();
  if (!rawJson.startsWith("{")) {
    try {
      rawJson = decodeBase64Utf8(rawJson).trim();
    } catch {
      return {
        ok: false,
        canonicalChainJson,
        normalizedHeaderJson: rawJson,
        reason: "header is neither valid JSON nor standard base64 UTF-8",
      };
    }
  }

  let parsed: X402T22PaymentRequired;
  try {
    parsed = JSON.parse(rawJson) as X402T22PaymentRequired;
  } catch (err) {
    return {
      ok: false,
      canonicalChainJson,
      normalizedHeaderJson: rawJson,
      reason: `header is not valid JSON: ${(err as Error).message}`,
    };
  }

  if (parsed?.x402Version !== 2 || !parsed?.resource?.url || !Array.isArray(parsed?.accepts)) {
    return {
      ok: false,
      canonicalChainJson,
      normalizedHeaderJson: rawJson,
      reason: "header JSON missing x402Version:2, resource.url, or accepts[]",
    };
  }

  const normalizedHeaderJson = toCanonicalPaymentRequiredJson(parsed);
  if (normalizedHeaderJson !== canonicalChainJson) {
    return {
      ok: false,
      canonicalChainJson,
      normalizedHeaderJson,
      reason: "HTTP 402 PAYMENT-REQUIRED disagrees with on-chain Token-2022 state",
    };
  }
  return { ok: true, canonicalChainJson, normalizedHeaderJson };
}

export function parseX402Receipt(data: Uint8Array): ParsedX402Receipt {
  if (data.length < X402_RECEIPT_LEN || data[0] !== KEY_X402_RECEIPT) {
    throw new Error("not a valid doublemint X402Receipt account");
  }
  const flags = data[3];
  const nonceBytes = data.slice(36, 68);
  const requestNonceHex = Array.from(nonceBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return {
    accountKey: data[0],
    bump: data[1],
    acceptIndex: data[2],
    flags,
    isNativeSol: (flags & FLAG_NATIVE_SOL) !== 0,
    isSplToken: (flags & FLAG_SPL_TOKEN) !== 0,
    isAuthTreasury: (flags & FLAG_AUTH_TREASURY) !== 0,
    mint: encodeBase58(data.subarray(4, 36)),
    requestNonceHex,
    payer: encodeBase58(data.subarray(68, 100)),
    asset: encodeBase58(data.subarray(100, 132)),
    payTo: encodeBase58(data.subarray(132, 164)),
    amount: readU64LE(data, 164).toString(),
    slot: readU64LE(data, 172).toString(),
    timestamp: readI64LE(data, 180).toString(),
  };
}

export interface ReadX402T22Result {
  ok: boolean;
  status: number;
  mint: string;
  metadataAddress?: string;
  owner?: string;
  slot?: number;
  upstream?: string;
  x402SettlementProgram: string;
  canonicalWrapProgram: string;
  hasX402Spec: boolean;
  tokenMetadata?: {
    name: string;
    symbol: string;
    uri: string;
    updateAuthority: string;
    additionalMetadataCount: number;
  };
  spec?: X402T22PaymentRequired;
  canonicalJson?: string;
  verification?: {
    ok: boolean;
    canonicalChainJson: string;
    normalizedHeaderJson: string;
    reason?: string;
  };
  error?: string;
  hint?: string;
}

async function fetchSolanaAccountBase64(
  pubkey: string,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  fetchFn: typeof fetch
): Promise<{
  found: boolean;
  bytes?: Uint8Array;
  owner?: string;
  slot?: number;
  upstream: string;
  error?: string;
}> {
  const syntheticReq = [{ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [pubkey, { encoding: "base64" }] }];
  const cands = selectSolanaReadCandidates(env, runtime, syntheticReq);
  const rpcList = [
    ...cands,
    {
      url: "https://solana-rpc.publicnode.com",
      planeLabel: "solana-publicnode",
      headers: { "content-type": "application/json", "user-agent": "curl/8.7.1" },
    },
  ];
  const body = JSON.stringify(syntheticReq[0]);
  let lastErr = "Solana RPC unavailable";

  for (const cand of rpcList) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3500);
    try {
      const resp = await fetchFn(cand.url, {
        method: "POST",
        signal: ac.signal,
        headers: cand.headers,
        body,
      });
      if (!resp.ok) {
        lastErr = `Upstream HTTP ${resp.status}`;
        continue;
      }
      const json = (await resp.json()) as {
        result?: {
          context?: { slot?: number };
          value?: { data?: [string, string]; owner?: string } | null;
        };
        error?: { message?: string };
      };
      if (json.error) {
        lastErr = json.error.message ?? "RPC error";
        continue;
      }
      const slot = typeof json.result?.context?.slot === "number" ? json.result.context.slot : undefined;
      const val = json.result?.value;
      if (!val || !Array.isArray(val.data) || typeof val.data[0] !== "string") {
        return { found: false, slot, upstream: cand.planeLabel };
      }
      return {
        found: true,
        bytes: decodeBase64Bytes(val.data[0]),
        owner: typeof val.owner === "string" ? val.owner : undefined,
        slot,
        upstream: cand.planeLabel,
      };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }
  return { found: false, upstream: "none", error: lastErr };
}

export async function readX402T22Mint(
  mintAddress: string,
  env: GatewayEnv,
  runtime: EdgeRuntime,
  verifyHeader?: string,
  fetchFn: typeof fetch = fetch
): Promise<ReadX402T22Result> {
  const cleanMint = mintAddress.trim();
  if (!decodeBase58Pubkey(cleanMint)) {
    return {
      ok: false,
      status: 400,
      mint: cleanMint,
      x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
      canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
      hasX402Spec: false,
      error: "Invalid Solana Base58 mint pubkey",
    };
  }

  const mintRes = await fetchSolanaAccountBase64(cleanMint, env, runtime, fetchFn);
  if (mintRes.error && !mintRes.found) {
    return {
      ok: false,
      status: 502,
      mint: cleanMint,
      x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
      canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
      hasX402Spec: false,
      error: `Failed to read mint from Solana RPC: ${mintRes.error}`,
    };
  }
  if (!mintRes.found || !mintRes.bytes) {
    return {
      ok: false,
      status: 404,
      mint: cleanMint,
      slot: mintRes.slot,
      upstream: mintRes.upstream,
      x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
      canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
      hasX402Spec: false,
      error: "Mint account not found on Solana mainnet",
    };
  }

  let metadataAddress = cleanMint;
  let metaBytes: Uint8Array = mintRes.bytes;
  let pointerFound = false;

  try {
    const ptr = readMetadataPointerFromMint(mintRes.bytes);
    if (ptr) {
      metadataAddress = ptr;
      pointerFound = true;
    }
  } catch (err) {
    // Allow direct inspection of a `["meta", mint]` PDA passed directly as :mint
    const isDirectMetaPda =
      mintRes.bytes.length >= 12 &&
      TOKEN_METADATA_DISC.every((b, i) => mintRes.bytes![i] === b);
    if (!isDirectMetaPda) {
      return {
        ok: true,
        status: 200,
        mint: cleanMint,
        metadataAddress: cleanMint,
        owner: mintRes.owner,
        slot: mintRes.slot,
        upstream: mintRes.upstream,
        x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
        canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
        hasX402Spec: false,
        hint: err instanceof Error ? err.message : "Account is not a Token-2022 mint with TLV extensions",
      };
    }
  }

  if (pointerFound && metadataAddress !== cleanMint) {
    const ptrRes = await fetchSolanaAccountBase64(metadataAddress, env, runtime, fetchFn);
    if (!ptrRes.found || !ptrRes.bytes) {
      return {
        ok: true,
        status: 200,
        mint: cleanMint,
        metadataAddress,
        owner: mintRes.owner,
        slot: ptrRes.slot ?? mintRes.slot,
        upstream: ptrRes.upstream || mintRes.upstream,
        x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
        canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
        hasX402Spec: false,
        hint: `MetadataPointer target ${metadataAddress} not initialized on-chain`,
      };
    }
    metaBytes = ptrRes.bytes;
  }

  let parsedMeta: ParsedTokenMetadata;
  try {
    parsedMeta = parseTokenMetadataAccount(metaBytes);
  } catch (err) {
    return {
      ok: true,
      status: 200,
      mint: cleanMint,
      metadataAddress,
      owner: mintRes.owner,
      slot: mintRes.slot,
      upstream: mintRes.upstream,
      x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
      canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
      hasX402Spec: false,
      hint: err instanceof Error ? err.message : "No TokenMetadata TLV found",
    };
  }

  const tokenMetadata = {
    name: parsedMeta.name,
    symbol: parsedMeta.symbol,
    uri: parsedMeta.uri,
    updateAuthority: parsedMeta.updateAuthority,
    additionalMetadataCount: parsedMeta.additionalMetadata.length,
  };

  let spec: X402T22PaymentRequired;
  try {
    spec = parseX402FromAdditionalMetadata(parsedMeta.additionalMetadata);
  } catch (err) {
    return {
      ok: true,
      status: 200,
      mint: cleanMint,
      metadataAddress,
      owner: mintRes.owner,
      slot: mintRes.slot,
      upstream: mintRes.upstream,
      x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
      canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
      hasX402Spec: false,
      tokenMetadata,
      hint: err instanceof Error ? err.message : "Mint has TokenMetadata but no x402:v=2 terms",
    };
  }

  const canonicalJson = toCanonicalPaymentRequiredJson(spec);
  const cleanSpec: X402T22PaymentRequired = {
    x402Version: 2,
    resource: spec.resource,
    accepts: spec.accepts.map(({ _rawExtra: _ignored, ...rest }) => rest),
  };

  const verification = verifyHeader?.trim()
    ? verifyHttp402HeaderAgainstSpec(verifyHeader, spec)
    : undefined;

  return {
    ok: true,
    status: 200,
    mint: cleanMint,
    metadataAddress,
    owner: mintRes.owner,
    slot: mintRes.slot,
    upstream: mintRes.upstream,
    x402SettlementProgram: X402_SETTLEMENT_PROGRAM_ID,
    canonicalWrapProgram: CANONICAL_WRAP_PROGRAM_ID,
    hasX402Spec: true,
    tokenMetadata,
    spec: cleanSpec,
    canonicalJson,
    ...(verification ? { verification } : {}),
  };
}
