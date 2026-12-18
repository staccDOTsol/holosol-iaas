import { afterEach, expect, test } from "bun:test";
import { NATIVE_SOL_ASSET, TOROSOL_MINT, USDC_MAINNET_MINT, acceptedSolTreasuries, claimSession, createEdgeRuntime, signedByTreasury, verifyAndSettlePayment } from "./x402";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// Far enough after launch that the claim window, not the launch date, sets the limit.
const DAY = 86_400, NOW = Math.floor(Date.now() / 1000) + 20 * DAY;
const NEW = "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth", OLD = "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
let n = 0;
const sig = () => "5".repeat(80) + String(++n).padStart(8, "1").replaceAll("0", "z");
const envAt = (since: number) => {
  const data = new Map<string, string>();
  return { RPC_ORIGIN: "https://holosol.xyz", REPO_AGAVE: "", REPO_IAAS: "", NOFLOWERS_CA: "0x1", ELYSIUM_RPC: "https://ely.test",
    TREASURY_SOL: NEW, TREASURY_SOL_PREVIOUS: OLD, TREASURY_SOL_SINCE: String(since), HELIUS_RPC_URL: "https://rpc.test",
    HOLOSOL_TELEMETRY_KV: { get: async (k: string) => data.get(k) ?? null, put: async (k: string, v: string) => { data.set(k, v); }, delete: async (k: string) => { data.delete(k); } } } as never;
};
type Tx = { to: string; at: number | null; asset?: "usdc" | "sol" | "toro"; signer?: string; second?: string };
const chain = ({ to, at, asset = "usdc", signer = "customer", second }: Tx) => {
  globalThis.fetch = (async (_u: unknown, i?: RequestInit) => {
    if (!String(i?.body).includes("getTransaction")) return new Response("{}", { status: 503 });
    const token = (amount: string) => [{ accountIndex: 1, owner: to, mint: asset === "toro" ? TOROSOL_MINT : USDC_MAINNET_MINT, uiTokenAmount: { amount } }];
    return Response.json({ jsonrpc: "2.0", id: 1, result: { blockTime: at,
      meta: { err: null, preBalances: [5e9, 0], postBalances: asset === "sol" ? [4e9, 1e9] : [5e9, 0],
        preTokenBalances: asset === "sol" ? [] : token("0"), postTokenBalances: asset === "sol" ? [] : token("5000000") },
      transaction: { message: { accountKeys: [{ pubkey: signer, signer: true }, { pubkey: asset === "sol" ? to : "ata", signer: false },
        ...(second ? [{ pubkey: second, signer: true }] : [])] } } } });
  }) as never;
};
const claim = async (since: number, tx: Tx) => { chain(tx); return claimSession(envAt(since), createEdgeRuntime(), NOW * 1000, { chain: "solana", txSig: sig() }); };

test("money that reached the new wallet before the switch never buys credit", async () => {
  const since = NOW - 3600;
  for (const asset of ["usdc", "toro", "sol"] as const) {
    for (const at of [since - 1, since - 2 * DAY]) expect((await claim(since, { to: NEW, at, asset })).ok).toBe(false);
  }
  for (const asset of ["usdc", "sol"] as const) expect(await claim(since, { to: NEW, at: since, asset })).toMatchObject({ ok: true });
});

test("the old wallet is honoured for payments before the switch and one day after", async () => {
  const since = NOW - 3 * DAY;
  for (const at of [since - DAY, since + DAY - 1]) expect(await claim(since, { to: OLD, at })).toMatchObject({ ok: true });
  for (const at of [since + DAY, NOW - 5]) expect((await claim(since, { to: OLD, at })).ok).toBe(false);
});

test("transfers signed by either treasury wallet never buy credit", async () => {
  const since = NOW - 3600;
  for (const tx of [{ signer: NEW }, { signer: OLD }, { second: NEW }, { second: OLD }]) {
    expect(await claim(since, { to: NEW, at: NOW - 5, ...tx })).toMatchObject({ ok: false, code: "OWN_TRANSFER" });
  }
  expect(signedByTreasury({ TREASURY_SOL: NEW }, ["customer", NEW])).toBe(false);
  expect(signedByTreasury({ TREASURY_SOL: NEW }, [NEW])).toBe(true);
});

test("a switch with no start time, or a payment with no time, is refused", () => {
  const env = (since?: string) => ({ TREASURY_SOL: NEW, TREASURY_SOL_PREVIOUS: OLD, TREASURY_SOL_SINCE: since });
  for (const s of [undefined, "", "0", "-5", "soon", "NaN"]) expect(acceptedSolTreasuries(env(s), NOW)).toEqual([]);
  for (const t of [null, undefined, NaN]) expect(acceptedSolTreasuries(env(String(NOW)), t)).toEqual([]);
  expect(acceptedSolTreasuries({ TREASURY_SOL: NEW }, null)).toEqual([NEW]);
});

test("paying directly for a call follows the same rules", async () => {
  const since = NOW - 3600;
  const settle = async (payTo: string, tx: Tx, asset = USDC_MAINNET_MINT) => {
    chain(tx);
    const runtime = createEdgeRuntime();
    const pricing = { microUsdcPerCredit: 50, lamportsPerCredit: 350, liveUsdPerCredit: 0.00005 };
    const quote = { totalCredits: 1, usdcMicroAmount: "100", solLamportsAmount: 700 };
    const payload = { x402Version: 2, accepted: { scheme: "exact", network: SOLANA, asset, payTo, amount: "100" }, payload: { signature: sig() } };
    return verifyAndSettlePayment(envAt(since), runtime, pricing as never, quote as never, payload as never);
  };
  for (const at of [since - 1, since - 30 * DAY]) expect((await settle(NEW, { to: NEW, at })).ok).toBe(false);
  expect((await settle(NEW, { to: NEW, at: NOW - 5, signer: NEW })).ok).toBe(false);
  expect((await settle("someone-else", { to: NEW, at: NOW - 5 })).ok).toBe(false);
  expect((await settle(OLD, { to: NEW, at: NOW - 5 })).ok).toBe(false);
  expect(await settle(NEW, { to: NEW, at: NOW - 5 })).toMatchObject({ ok: true });
  expect(await settle(OLD, { to: OLD, at: NOW - 5 })).toMatchObject({ ok: true });
  expect(await settle(NEW, { to: NEW, at: NOW - 5, asset: "sol" }, NATIVE_SOL_ASSET)).toMatchObject({ ok: true });
  expect((await settle(NEW, { to: NEW, at: since - DAY, asset: "sol" }, NATIVE_SOL_ASSET)).ok).toBe(false);
});
