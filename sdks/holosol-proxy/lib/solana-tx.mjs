/**
 * Zero-dependency Solana v0 VersionedTransaction & Ed25519 / PDA / ATA signer
 * using only Node 20+ built-in `node:crypto` and BigInt.
 *
 * Security: private key bytes are never logged, formatted into errors, or returned in summaries.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SPL_MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const USDC_SOLANA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const HOLOSOL_DISCOVERY_MEMO = "holosol.xyz/.well-known/x402.json";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map(BASE58_ALPHABET.split("").map((ch, idx) => [ch, idx]));

export function base58Encode(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length === 0) return "";
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  const digits = [0];
  for (let i = zeros; i < buf.length; i++) {
    let carry = buf[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

export function base58Decode(str) {
  if (typeof str !== "string" || str.length === 0) return new Uint8Array(0);
  let zeros = 0;
  while (zeros < str.length && str[zeros] === "1") zeros++;
  const bytes = [];
  for (let i = zeros; i < str.length; i++) {
    const val = BASE58_MAP.get(str[i]);
    if (val === undefined) throw new Error("Invalid base58 character");
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[zeros + i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

export function pubkeyToBytes(pubkey) {
  if (pubkey instanceof Uint8Array) {
    if (pubkey.length !== 32) throw new Error(`Public key must be 32 bytes, got ${pubkey.length}`);
    return pubkey;
  }
  const decoded = base58Decode(String(pubkey).trim());
  if (decoded.length !== 32) throw new Error(`Public key must decode to 32 bytes, got ${decoded.length}`);
  return decoded;
}

// --- Pure BigInt Ed25519 curve decompression check (matches curve25519-dalek / Solana PDA) ---
const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const ED25519_SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const ED25519_EXP = (ED25519_P - 5n) >> 3n;

function modPow(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

export function isOnEd25519Curve(bytes32) {
  if (!(bytes32 instanceof Uint8Array) || bytes32.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    const byte = i === 31 ? bytes32[i] & 0x7f : bytes32[i];
    y = (y << 8n) | BigInt(byte);
  }
  y %= ED25519_P;
  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = (ED25519_D * y2 + 1n) % ED25519_P;
  const v2 = (v * v) % ED25519_P;
  const v3 = (v2 * v) % ED25519_P;
  const v7 = (v3 * v3 % ED25519_P) * v % ED25519_P;
  const uv3 = (u * v3) % ED25519_P;
  const uv7 = (u * v7) % ED25519_P;
  let x = (uv3 * modPow(uv7, ED25519_EXP, ED25519_P)) % ED25519_P;
  const vx2 = (v * ((x * x) % ED25519_P)) % ED25519_P;
  if (vx2 === u) return true;
  if (vx2 === (ED25519_P - u) % ED25519_P) {
    x = (x * ED25519_SQRT_M1) % ED25519_P;
    return true;
  }
  return false;
}

const PDA_MARKER = Buffer.from("ProgramDerivedAddress", "utf8");

export function findProgramAddress(seeds, programId) {
  const progBytes = pubkeyToBytes(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const hash = crypto.createHash("sha256");
    for (const s of seeds) hash.update(s);
    hash.update(Uint8Array.of(bump));
    hash.update(progBytes);
    hash.update(PDA_MARKER);
    const digest = new Uint8Array(hash.digest());
    if (!isOnEd25519Curve(digest)) {
      return { address: base58Encode(digest), bytes: digest, bump };
    }
  }
  throw new Error("Unable to find valid program derived address");
}

export function deriveAssociatedTokenAddress(ownerPubkey, mintPubkey = USDC_SOLANA_MINT, tokenProgramId = SPL_TOKEN_PROGRAM_ID) {
  return findProgramAddress(
    [pubkeyToBytes(ownerPubkey), pubkeyToBytes(tokenProgramId), pubkeyToBytes(mintPubkey)],
    ASSOCIATED_TOKEN_PROGRAM_ID
  ).address;
}

// --- Node 20+ native Ed25519 keypair & signing (PKCS8/SPKI DER) ---
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function createKeypairFromSecretBytes(secretBytes) {
  const buf = secretBytes instanceof Uint8Array ? secretBytes : Uint8Array.from(secretBytes);
  if (buf.length !== 32 && buf.length !== 64) {
    throw new Error("Solana keypair must be 32-byte seed or 64-byte secret key");
  }
  const seed32 = buf.subarray(0, 32);
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed32)]),
    format: "der",
    type: "pkcs8",
  });
  const pubSpki = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKeyBytes = new Uint8Array(pubSpki.subarray(pubSpki.length - 32));
  const publicKey = base58Encode(publicKeyBytes);

  return Object.freeze({
    publicKey,
    publicKeyBytes,
    sign(messageBytes) {
      return new Uint8Array(crypto.sign(null, Buffer.from(messageBytes), privateKey));
    },
  });
}

export function generateEphemeralKeypair() {
  const seed = crypto.randomBytes(32);
  return createKeypairFromSecretBytes(seed);
}

function parseKeyToken(token) {
  const t = String(token).trim().replace(/^["']|["']$/g, "");
  if (!t) return null;
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(t) || /^(0x)?[0-9a-fA-F]{128}$/.test(t)) {
    const clean = t.startsWith("0x") ? t.slice(2) : t;
    return createKeypairFromSecretBytes(Buffer.from(clean, "hex"));
  }
  try {
    const decoded = base58Decode(t);
    if (decoded.length === 32 || decoded.length === 64) {
      return createKeypairFromSecretBytes(decoded);
    }
  } catch {
    // not base58
  }
  if (/^[A-Za-z0-9+/=]{40,120}$/.test(t)) {
    const b = Buffer.from(t, "base64");
    if (b.length === 32 || b.length === 64) {
      return createKeypairFromSecretBytes(b);
    }
  }
  return null;
}

function parseKeyJson(val) {
  if (Array.isArray(val) && (val.length === 32 || val.length === 64)) {
    return createKeypairFromSecretBytes(Uint8Array.from(val.map((n) => Number(n) & 0xff)));
  }
  if (typeof val === "string") return parseKeyToken(val);
  if (val && typeof val === "object") {
    for (const k of ["secretKey", "privateKey", "secret", "keypair", "key", "bs58", "seed"]) {
      if (k in val) {
        const kp = parseKeyJson(val[k]);
        if (kp) return kp;
      }
    }
  }
  return null;
}

export function loadSolanaKeypairFromString(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error("Empty Solana keypair input");
  if (trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.startsWith('"')) {
    try {
      const kp = parseKeyJson(JSON.parse(trimmed));
      if (kp) return kp;
    } catch {
      // fall through
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || l.startsWith("#")) continue;
    const kp = parseKeyToken(l);
    if (kp) return kp;
  }
  throw new Error("Unsupported Solana keypair format");
}

export function loadSolanaKeypairFile(filePath) {
  const expanded =
    filePath === "~"
      ? os.homedir()
      : filePath.startsWith("~/")
        ? path.join(os.homedir(), filePath.slice(2))
        : filePath;
  const raw = fs.readFileSync(expanded, "utf8");
  try {
    return loadSolanaKeypairFromString(raw);
  } catch {
    throw new Error(`Unsupported Solana keypair format in ${path.basename(expanded)}`);
  }
}

// --- Solana Compact-u16 & VersionedTransaction (v0) compiler ---
export function encodeShortVec(len) {
  const out = [];
  let rem = len;
  for (;;) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    elem |= 0x80;
    out.push(elem);
  }
  return Uint8Array.from(out);
}

function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function compileV0Message({ payerKey, recentBlockhash, instructions }) {
  const payerStr = typeof payerKey === "string" ? payerKey : base58Encode(payerKey);
  const metaMap = new Map();

  const touch = (pubkey, isSigner, isWritable) => {
    const existing = metaMap.get(pubkey);
    if (existing) {
      existing.isSigner = existing.isSigner || isSigner;
      existing.isWritable = existing.isWritable || isWritable;
    } else {
      metaMap.set(pubkey, { pubkey, isSigner, isWritable });
    }
  };

  // Fee payer is always account 0, writable signer.
  touch(payerStr, true, true);

  for (const ix of instructions) {
    for (const acc of ix.keys) {
      touch(acc.pubkey, Boolean(acc.isSigner), Boolean(acc.isWritable));
    }
    touch(ix.programId, false, false);
  }

  const writableSigners = [];
  const readonlySigners = [];
  const writableNonSigners = [];
  const readonlyNonSigners = [];

  for (const meta of metaMap.values()) {
    if (meta.pubkey === payerStr) {
      writableSigners.unshift(meta);
    } else if (meta.isSigner && meta.isWritable) {
      writableSigners.push(meta);
    } else if (meta.isSigner) {
      readonlySigners.push(meta);
    } else if (meta.isWritable) {
      writableNonSigners.push(meta);
    } else {
      readonlyNonSigners.push(meta);
    }
  }

  const ordered = [
    ...writableSigners,
    ...readonlySigners,
    ...writableNonSigners,
    ...readonlyNonSigners,
  ];
  const indexByKey = new Map(ordered.map((m, idx) => [m.pubkey, idx]));

  const numRequiredSignatures = writableSigners.length + readonlySigners.length;
  const numReadonlySignedAccounts = readonlySigners.length;
  const numReadonlyUnsignedAccounts = readonlyNonSigners.length;

  const chunks = [
    Uint8Array.of(0x80), // MessageV0 version prefix
    Uint8Array.of(numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts),
    encodeShortVec(ordered.length),
    ...ordered.map((m) => pubkeyToBytes(m.pubkey)),
    pubkeyToBytes(recentBlockhash),
    encodeShortVec(instructions.length),
  ];

  for (const ix of instructions) {
    const progIdx = indexByKey.get(ix.programId);
    const keyIndices = Uint8Array.from(ix.keys.map((k) => indexByKey.get(k.pubkey)));
    const data = ix.data instanceof Uint8Array ? ix.data : Uint8Array.from(ix.data);
    chunks.push(
      Uint8Array.of(progIdx),
      encodeShortVec(keyIndices.length),
      keyIndices,
      encodeShortVec(data.length),
      data
    );
  }

  // addressTableLookups = []
  chunks.push(Uint8Array.of(0));

  const messageBytes = concatBytes(chunks);
  return {
    messageBytes,
    accountKeys: ordered.map((m) => m.pubkey),
    numRequiredSignatures,
  };
}

export function buildComputeUnitLimitIx(units) {
  const data = new Uint8Array(5);
  const dv = new DataView(data.buffer);
  dv.setUint8(0, 2); // SetComputeUnitLimit
  dv.setUint32(1, units >>> 0, true);
  return { programId: COMPUTE_BUDGET_PROGRAM_ID, keys: [], data };
}

export function buildComputeUnitPriceIx(microLamports) {
  const data = new Uint8Array(9);
  const dv = new DataView(data.buffer);
  dv.setUint8(0, 3); // SetComputeUnitPrice
  dv.setBigUint64(1, BigInt(microLamports), true);
  return { programId: COMPUTE_BUDGET_PROGRAM_ID, keys: [], data };
}

export function buildSplTransferCheckedIx({ sourceAta, mint, destAta, owner, amount, decimals = 6 }) {
  const data = new Uint8Array(10);
  const dv = new DataView(data.buffer);
  dv.setUint8(0, 12); // SPL Token TransferChecked
  dv.setBigUint64(1, BigInt(amount), true);
  dv.setUint8(9, decimals & 0xff);
  return {
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  };
}

export function buildSystemTransferIx({ fromPubkey, toPubkey, lamports }) {
  const data = new Uint8Array(12);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true); // SystemInstruction::Transfer
  dv.setBigUint64(4, BigInt(lamports), true);
  return {
    programId: SYSTEM_PROGRAM_ID,
    keys: [
      { pubkey: fromPubkey, isSigner: true, isWritable: true },
      { pubkey: toPubkey, isSigner: false, isWritable: true },
    ],
    data,
  };
}

export function buildSplMemoIx(memoText = HOLOSOL_DISCOVERY_MEMO) {
  return {
    programId: SPL_MEMO_PROGRAM_ID,
    keys: [],
    data: new TextEncoder().encode(memoText),
  };
}

/**
 * Builds and partially (or fully) signs a Solana v0 VersionedTransaction for x402 v2.
 * For 0-SOL-gas facilitator settlement (PayAI / Kobaru / Ultravioleta), `feePayer` is the
 * facilitator's pubkey so signature slot 0 remains 64 zero bytes and slot 1 carries `payerKeypair`'s signature.
 */
export function buildSignedX402SolanaTransaction({
  payerKeypair,
  feePayer,
  payTo,
  amountAtomic,
  recentBlockhash,
  asset = USDC_SOLANA_MINT,
  decimals = 6,
  includeMemo = false,
  memoText = HOLOSOL_DISCOVERY_MEMO,
  computeUnitPriceMicroLamports = 1_000,
}) {
  const isNativeSol = asset === WSOL_MINT || asset.toUpperCase() === "SOL";
  const effectiveFeePayer = feePayer || payerKeypair.publicKey;

  const instructions = [];
  if (isNativeSol) {
    instructions.push(
      buildSystemTransferIx({
        fromPubkey: payerKeypair.publicKey,
        toPubkey: payTo,
        lamports: BigInt(amountAtomic),
      })
    );
    if (includeMemo) {
      instructions.push(buildSplMemoIx(memoText));
    }
  } else {
    const sourceAta = deriveAssociatedTokenAddress(payerKeypair.publicKey, asset);
    const destAta = deriveAssociatedTokenAddress(payTo, asset);
    instructions.push(
      buildComputeUnitLimitIx(includeMemo ? 60_000 : 50_000),
      buildComputeUnitPriceIx(computeUnitPriceMicroLamports),
      buildSplTransferCheckedIx({
        sourceAta,
        mint: asset,
        destAta,
        owner: payerKeypair.publicKey,
        amount: BigInt(amountAtomic),
        decimals,
      })
    );
    if (includeMemo) {
      instructions.push(buildSplMemoIx(memoText));
    }
  }

  const compiled = compileV0Message({
    payerKey: effectiveFeePayer,
    recentBlockhash,
    instructions,
  });

  const sigChunks = [encodeShortVec(compiled.numRequiredSignatures)];
  const payerSig = payerKeypair.sign(compiled.messageBytes);
  const zeroSig = new Uint8Array(64);

  for (let i = 0; i < compiled.numRequiredSignatures; i++) {
    const signerKey = compiled.accountKeys[i];
    sigChunks.push(signerKey === payerKeypair.publicKey ? payerSig : zeroSig);
  }

  const txBytes = concatBytes([...sigChunks, compiled.messageBytes]);
  return {
    txBytes,
    txBase64: Buffer.from(txBytes).toString("base64"),
    payer: payerKeypair.publicKey,
    feePayer: effectiveFeePayer,
    includeMemo,
    numRequiredSignatures: compiled.numRequiredSignatures,
    accountKeys: compiled.accountKeys,
  };
}
