import { afterEach, beforeEach, expect, test } from "bun:test";
import { fakeObjects } from "./durable-objects.test-helper";
import { chatBalance } from "./chat-billing";
import { ledgerPay, ledgerRefund, SessionStoreUnavailable } from "./session-ledger";
import worker from "./index";
import { mintPrepaidSessionKey } from "./stripe-commerce";
import {
  claimSession, createEdgeRuntime, createSession, debitSession, handleRpcPost, loadSessionByToken,
  USDC_MAINNET_MINT, type GatewayEnv, type SessionLedgerEntry,
} from "./x402";

const KEY = "hs_ledger_fixture_0001";
const TREASURY = "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv";
const SIG = "5".repeat(88);
const SECRET = "ab".repeat(32);
const realFetch = globalThis.fetch, realNow = Date.now;
let chain: () => Response;
const usdc = (micro: number, over = {}) => Response.json({ jsonrpc: "2.0", id: 1, result: {
  blockTime: Math.floor(Date.now() / 1000) - 5,
  meta: { err: null, preBalances: [], postBalances: [], preTokenBalances: [],
    postTokenBalances: [{ accountIndex: 1, owner: TREASURY, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: String(micro) } }], ...over },
  transaction: { message: { accountKeys: ["payer", "ata"] } },
} });

function setup() {
  const data = new Map<string, string>();
  const fault: { get?: RegExp; put?: RegExp } = {};
  const kv = {
    get: async (k: string) => { if (fault.get?.test(k)) throw new Error("KV down"); return data.get(k) ?? null; },
    put: async (k: string, v: string) => { if (fault.put?.test(k)) throw new Error("KV down"); data.set(k, v); },
    delete: async (k: string) => { data.delete(k); },
  };
  const objects = fakeObjects(kv);
  const env = {
    RPC_ORIGIN: "https://holosol.xyz", REPO_AGAVE: "", REPO_IAAS: "", NOFLOWERS_CA: "0x1", ELYSIUM_RPC: "https://ely.test",
    TREASURY_SOL: TREASURY, HELIUS_RPC_URL: "https://rpc.test", STRIPE_SECRET_KEY: "fixture",
    HOLOSOL_TELEMETRY_KV: kv, FUNNEL_DO: objects,
  } as unknown as GatewayEnv;
  // What the release now in production reads and writes.
  const old = {
    env: { ...env, FUNNEL_DO: undefined } as GatewayEnv,
    runtime: createEdgeRuntime(),
    write: (credits: number, at = Date.now(), over = {}) => data.set("session:" + KEY, JSON.stringify({
      token: KEY, payer: "p", credits, createdAtMs: 1, updatedAtMs: at, ...over })),
  };
  const copy = (token = KEY) => JSON.parse(data.get("session:" + token) ?? "null") as SessionLedgerEntry | null;
  const claim = (over = {}, runtime = createEdgeRuntime()) => claimSession(env, runtime, 1, { chain: "solana", txSig: SIG, ...over });
  const keys = () => [...objects.objects].filter(([n, o]) => n.startsWith("session:") && o.data.has("ledger"))
    .map(([, o]) => (o.data.get("ledger") as { session: SessionLedgerEntry }).session);
  return { data, fault, kv, objects, env, old, copy, claim, keys };
}
const load = (env: GatewayEnv) => loadSessionByToken(env, createEdgeRuntime(), KEY);
const pay = (env: GatewayEnv, ref: string, credits: number) => ledgerPay(env, createEdgeRuntime(), KEY, {
  ref, credits, usd: 1, usdField: "totalDepositedUsd", create: { token: KEY, payer: "p", credits: 0, createdAtMs: 1 },
});
const spend = async (env: GatewayEnv, n: number) => debitSession(env, createEdgeRuntime(), (await load(env))!, n);

beforeEach(() => {
  chain = () => usdc(1_000_000);
  globalThis.fetch = (async () => chain()) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

// --- Balance race ----------------------------------------------------------

test("a charge that read the balance before a top-up cannot erase the top-up", async () => {
  const t = setup(); t.old.write(1_000, 5);
  const runtime = createEdgeRuntime();
  const stale = (await loadSessionByToken(t.env, runtime, KEY))!;
  await pay(t.env, "topup", 20_000);
  expect(await debitSession(t.env, runtime, stale, 2)).toBe(true);
  expect((await load(t.env))!.credits).toBe(20_998);
});

test("the release in production loses that top-up", async () => {
  const t = setup(); t.old.write(1_000, 5);
  const stale = (await loadSessionByToken(t.old.env, createEdgeRuntime(), KEY))!;
  await mintPrepaidSessionKey({ env: t.old.env, runtime: createEdgeRuntime(), credits: 20_000, usd: 1, sourceChain: "x", payerLabel: "p", topUpToken: KEY });
  await debitSession(t.old.env, createEdgeRuntime(), stale, 2);
  expect(t.copy()!.credits).toBe(998);
});

test("300 charges, 20 top-ups and 50 refunds at once add up exactly", async () => {
  const t = setup(); t.old.write(1_000, 5);
  const work: Promise<unknown>[] = [];
  for (let i = 0; i < 300; i++) work.push(spend(t.env, 3));
  for (let i = 0; i < 20; i++) work.push(pay(t.env, "p" + i, 100));
  for (let i = 0; i < 50; i++) work.push(load(t.env).then((s) => ledgerRefund(t.env, createEdgeRuntime(), s!, 1)));
  await Promise.all(work);
  expect((await load(t.env))!.credits).toBe(1_000 - 900 + 2_000 + 50);
});

test("simultaneous charges cannot spend more than the balance", async () => {
  const t = setup(); t.old.write(10, 5);
  const results = await Promise.all(Array.from({ length: 40 }, () => spend(t.env, 2)));
  expect(results.filter(Boolean)).toHaveLength(5);
  expect((await load(t.env))!.credits).toBe(0);
});

test("chat and RPC on one key share one balance", async () => {
  const t = setup(); t.old.write(10, 5);
  chain = () => Response.json({ jsonrpc: "2.0", id: 1, result: 481_000_000 });
  const rpc = () => handleRpcPost(new Request("https://holosol.xyz/rpc", { method: "POST",
    headers: { "content-type": "application/json", "x-holosol-session": KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [TREASURY] }) }), t.env, createEdgeRuntime());
  const all = await Promise.all([...Array(10)].map((_, i) => i % 2
    ? chatBalance(t.env, createEdgeRuntime(), KEY, "consume").then((r) => r.valid && r.charged === 2)
    : rpc().then((r) => r.status === 200)));
  expect(all.filter(Boolean)).toHaveLength(5);
  expect((await load(t.env))!.credits).toBe(0);
});

test("a lost reply never charges, refunds or credits twice", async () => {
  for (const op of ["debit", "refund", "pay"]) {
    const t = setup(); t.old.write(100, 5); await load(t.env);
    let lost = 0;
    t.objects.fault.match = (_, __, body) => body.includes(`"op":"${op}"`) && lost++ < 2 ? "after" : undefined;
    if (op === "debit") await spend(t.env, 10);
    if (op === "refund") await ledgerRefund(t.env, createEdgeRuntime(), (await load(t.env))!, 10);
    if (op === "pay") await pay(t.env, "once", 10);
    expect(lost).toBe(3);
    expect((await load(t.env))!.credits).toBe(op === "debit" ? 90 : 110);
  }
});

test("an unreachable balance serves nothing and charges nothing", async () => {
  const t = setup(); t.old.write(100, 5); await load(t.env);
  t.objects.fault.down = true;
  let upstream = 0; chain = () => { upstream++; return Response.json({ result: 1 }); };
  await expect(load(t.env)).rejects.toBeInstanceOf(SessionStoreUnavailable);
  await expect(chatBalance(t.env, createEdgeRuntime(), KEY, "consume")).rejects.toBeInstanceOf(SessionStoreUnavailable);
  expect(upstream).toBe(0);
  t.objects.fault.down = false;
  expect((await load(t.env))!.credits).toBe(100);
});

test("a key nobody issued stores nothing", async () => {
  const t = setup();
  expect(await load(t.env)).toBeNull();
  expect(t.objects.objects.get("session:" + KEY)!.data.size).toBe(0);
  expect(t.data.size).toBe(0);
});

test("a retried trial creation cannot refill a spent key", async () => {
  const t = setup(); const fresh = () => ({ token: KEY, payer: "t", credits: 100, createdAtMs: 1, isTrial: true, expiresAtMs: Date.now() + 60_000 });
  await createSession(t.env, createEdgeRuntime(), fresh()); await spend(t.env, 60);
  expect((await createSession(t.env, createEdgeRuntime(), fresh()))!.credits).toBe(40);
});

test("a charged card always ends with a usable key, even if balances are down", async () => {
  const t = setup(); t.old.write(500, 5); t.objects.fault.down = true;
  const runtime = createEdgeRuntime();
  const g = await mintPrepaidSessionKey({ env: t.env, runtime, credits: 20_000, usd: 1, sourceChain: "mpp-stripe", payerLabel: "p", topUpToken: KEY });
  expect(g.sessionToken).not.toBe(KEY);
  t.objects.fault.down = false;
  expect((await loadSessionByToken(t.env, createEdgeRuntime(), g.sessionToken))!.credits).toBe(20_000);
  expect((await load(t.env))!.credits).toBe(500);
}, 10_000);

// --- Switch, rollback and roll forward ---------------------------------------

test("existing keys move over on first use with nothing lost", async () => {
  const t = setup(); t.old.write(777, 5, { isTrial: false, grantRefs: ["earlier"], totalDepositedUsd: 9 });
  expect(await load(t.env)).toMatchObject({ credits: 777, isTrial: false, totalDepositedUsd: 9 });
  expect((await pay(t.env, "earlier", 50)).applied).toBe(false);
  t.objects.restart();
  expect((await load(t.env))!.credits).toBe(777);
});

test("a top-up by the old release during the switch is kept, even if KV served an old value first", async () => {
  const t = setup(); t.old.write(100, 5);
  await spend(t.env, 10);
  t.old.write(20_100, 50);
  expect((await load(t.env))!.credits).toBe(20_090);
  expect((await load(t.env))!.credits).toBe(20_090);
  const u = setup(); u.old.write(100, 5); await spend(u.env, 10); u.old.write(20_100, 50);
  await u.objects.alarms();
  expect(u.copy()!.credits).toBe(20_090);
});

test("the first copy waits until KV can no longer be serving an old value", async () => {
  const t = setup(); t.old.write(100, 5); await spend(t.env, 10);
  expect(t.objects.objects.get("session:" + KEY)!.alarmAt! - Date.now()).toBeGreaterThan(80_000);
  expect(t.copy()!.credits).toBe(100);
});

test("rollback and roll forward keep every charge and top-up exactly once", async () => {
  const t = setup(); t.old.write(1_000, 5);
  await spend(t.env, 100); await pay(t.env, "new-release", 500); await t.objects.alarms();
  expect(t.copy()!.credits).toBe(1_400);
  // Roll back: the old code spends and sells from the KV copy.
  const s = (await loadSessionByToken(t.old.env, t.old.runtime, KEY))!;
  expect(s.credits).toBe(1_400);
  Date.now = () => realNow() + 5_000;
  await debitSession(t.old.env, t.old.runtime, s, 50);
  Date.now = () => realNow() + 6_000;
  await mintPrepaidSessionKey({ env: t.old.env, runtime: t.old.runtime, credits: 2_000, usd: 1, sourceChain: "x", payerLabel: "p", topUpToken: KEY });
  // Roll forward.
  t.objects.restart(); Date.now = () => realNow() + 9_000;
  expect((await load(t.env))!.credits).toBe(3_350);
  await spend(t.env, 50); await t.objects.alarms();
  expect(t.copy()!.credits).toBe(3_300);
  expect((await pay(t.env, "new-release", 500)).applied).toBe(false);
});

test("a purchase is copied to KV at once, so a rollback never hides it", async () => {
  const t = setup(); t.old.write(100, 5);
  await pay(t.env, "topup", 20_000);
  expect(t.copy()!.credits).toBe(20_100);
});

test("a failed copy retries after a restart with the newest balance", async () => {
  const t = setup(); t.old.write(100, 5); t.fault.put = /^session:/;
  await pay(t.env, "topup", 900); await spend(t.env, 1);
  expect(t.copy()!.credits).toBe(100);
  t.objects.restart(); t.fault.put = undefined;
  await t.objects.alarms(); await t.objects.alarms();
  expect(t.copy()!.credits).toBe(999);
});

test("an unreadable or damaged KV record is never treated as an empty balance", async () => {
  const t = setup(); t.old.write(100, 5); t.fault.get = /^session:/;
  await expect(pay(t.env, "x", 5)).rejects.toBeInstanceOf(SessionStoreUnavailable);
  t.fault.get = undefined; t.data.set("session:" + KEY, "{broken");
  await expect(pay(t.env, "x", 5)).rejects.toBeInstanceOf(SessionStoreUnavailable);
  expect(t.data.get("session:" + KEY)).toBe("{broken");
});

// --- On-chain claims ---------------------------------------------------------

test("40 servers claiming one transaction issue one key", async () => {
  const t = setup();
  const all = await Promise.all(Array.from({ length: 40 }, () => t.claim()));
  expect(all.filter((r) => r.ok)).toHaveLength(1);
  expect(t.keys()).toHaveLength(1);
});

test("every point of failure leaves the payment claimable, and credits it once", async () => {
  const faults: Array<[string, (t: ReturnType<typeof setup>) => void, (t: ReturnType<typeof setup>) => void]> = [
    ["payment record down", (t) => { t.objects.fault.match = (n) => n.startsWith("payment-grant") ? "before" : undefined; }, (t) => { t.objects.fault.match = undefined; }],
    ["KV lock fails", (t) => { t.fault.put = /^(x402_)?claim|tx/i; }, (t) => { t.fault.put = undefined; }],
    ["balance down", (t) => { t.objects.fault.match = (n) => n.startsWith("session:") ? "before" : undefined; }, (t) => { t.objects.fault.match = undefined; }],
    ["credited, then reply lost", (t) => { t.objects.fault.match = (n, _, b) => n.startsWith("session:") && b.includes('"op":"pay"') ? "after" : undefined; }, (t) => { t.objects.fault.match = undefined; }],
  ];
  for (const [name, breakIt, mend] of faults) {
    const t = setup(); breakIt(t);
    const runtime = createEdgeRuntime();
    const first = await t.claim({ claimSecret: SECRET }, runtime);
    expect([name, first.ok, first.ok ? 0 : first.status]).toEqual([name, false, 503]);
    mend(t);
    for (const rt of [runtime, createEdgeRuntime()]) {
      const again = await t.claim({ claimSecret: SECRET }, rt);
      if (!again.ok) throw new Error(name + ": " + again.error);
      expect(again.creditsRemaining).toBe(again.creditsMinted);
    }
    expect(t.keys()).toHaveLength(1);
  }
}, 20_000);

test("a claim without a secret also survives a failure before its credit", async () => {
  const t = setup(); t.objects.fault.match = (n) => n.startsWith("session:") ? "before" : undefined;
  expect((await t.claim()).ok).toBe(false);
  t.objects.fault.match = undefined;
  expect((await t.claim()).ok).toBe(true);
  expect(t.keys()).toHaveLength(1);
});

test("a lost reply is recovered by the payer only", async () => {
  const t = setup(); const mine = await t.claim({ claimSecret: SECRET });
  if (!mine.ok) throw new Error(mine.error);
  chain = () => new Response("down", { status: 503 });
  const again = await t.claim({ claimSecret: SECRET.toUpperCase() });
  expect(again).toMatchObject({ ok: true, idempotent: true, token: mine.token, creditsMinted: mine.creditsMinted, rpcUrl: mine.rpcUrl });
  for (const over of [{}, { claimSecret: "cd".repeat(32) }, { topUpToken: undefined }]) {
    const r = await t.claim(over);
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(JSON.stringify(r)).not.toContain(mine.token);
  }
});

test("a stranger cannot take over a claim that failed midway", async () => {
  const t = setup(); t.objects.fault.match = (n) => n.startsWith("session:") ? "before" : undefined;
  await t.claim({ claimSecret: SECRET }); t.objects.fault.match = undefined;
  for (const over of [{}, { claimSecret: "cd".repeat(32) }]) expect((await t.claim(over)).ok).toBe(false);
  expect((await t.claim({ claimSecret: SECRET })).ok).toBe(true);
});

test("a claim credited before its reply was lost does not reveal its key to a stranger", async () => {
  const t = setup();
  t.objects.fault.match = (n, p, b) => n.startsWith("payment-grant") && b.includes('"remaining"') ? "before" : undefined;
  expect((await t.claim()).ok).toBe(true);
  t.objects.fault.match = undefined;
  Date.now = () => realNow() + 20_000;
  expect(await t.claim()).toMatchObject({ ok: false, status: 409 });
  expect(t.keys()).toHaveLength(1);
});

test("a top-up claim repeats safely and one payment cannot fill two keys", async () => {
  const t = setup(); t.old.write(100, 5);
  const other = "hs_ledger_fixture_0002";
  await createSession(t.env, createEdgeRuntime(), { token: other, payer: "p", credits: 7, createdAtMs: 1 });
  const results = await Promise.all([KEY, other, KEY, other].map((topUpToken) => t.claim({ topUpToken })));
  expect(results.filter((r) => r.ok).length).toBeGreaterThan(0);
  for (const topUpToken of [KEY, other]) await t.claim({ topUpToken });
  const total = t.keys().reduce((n, s) => n + s.credits, 0);
  const won = results.find((r) => r.ok); if (!won?.ok) throw new Error("no winner");
  expect(total).toBe(107 + won.creditsMinted);
});

test("a price change between attempts does not change what was credited", async () => {
  const t = setup(); const a = await t.claim({ claimSecret: SECRET }); if (!a.ok) throw new Error();
  chain = () => usdc(9_000_000);
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ creditsMinted: a.creditsMinted, creditsRemaining: a.creditsMinted });
});

test("a transaction claimed on the old release stays claimed", async () => {
  const t = setup(); await claimSession(t.old.env, t.old.runtime, 1, { chain: "solana", txSig: SIG });
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: false, code: "REPLAY_REJECTED" });
  const u = setup(); await u.claim({ claimSecret: SECRET });
  expect(await claimSession(u.old.env, u.old.runtime, 1, { chain: "solana", txSig: SIG })).toMatchObject({ ok: false, code: "REPLAY_REJECTED" });
});

test("failed, missing and empty transactions credit nothing", async () => {
  for (const reply of [() => Response.json({ result: null }), () => usdc(0), () => usdc(5, { err: { x: 1 } }), () => new Response("x", { status: 500 })]) {
    const t = setup(); chain = reply;
    expect((await t.claim({ claimSecret: SECRET })).ok).toBe(false);
    expect(t.keys()).toHaveLength(0);
    chain = () => usdc(1_000_000);
    expect((await t.claim({ claimSecret: SECRET })).ok).toBe(true);
  }
});

test("a weak or malformed claim secret is refused before anything is recorded", async () => {
  const t = setup();
  for (const claimSecret of ["", "abc", "zz".repeat(32), "a".repeat(129)]) {
    expect(await t.claim({ claimSecret })).toMatchObject({ ok: false, status: 400 });
  }
  expect(t.data.size).toBe(0);
});

// --- Random faults -------------------------------------------------------------

// Repeatable, so a failure can be replayed from its seed.
const random = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

test("random outages never lose, repeat or invent a credit", async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const t = setup(); t.old.write(5_000, 5); await load(t.env);
    const rnd = random(seed);
    // A third of calls fail before or after taking effect. Restarts lose memory.
    t.objects.fault.match = () => { const r = rnd(); return r < 0.17 ? "before" : r < 0.34 ? "after" : undefined; };
    const changes: Promise<number>[] = [];
    const unsure: string[] = [];
    for (let i = 0; i < 60; i++) {
      const kind = i % 6;
      changes.push((async () => {
        if (kind === 0) { for (;;) try { await pay(t.env, `s${i}`, 50); return 50; } catch { /* a payer retries */ } }
        const session = { token: KEY, payer: "p", credits: 0, createdAtMs: 1 };
        try { return (await debitSession(t.env, createEdgeRuntime(), session, 7)) ? -7 : 0; } catch { unsure.push("debit"); return 0; }
      })());
      if (i % 20 === 19) t.objects.restart();
    }
    const total = (await Promise.all(changes)).reduce((a, b) => a + b, 5_000);
    t.objects.fault.match = undefined;
    const credits = (await load(t.env))!.credits;
    // A charge whose four replies were all lost may have applied. It is never applied twice.
    expect([seed, credits <= total, credits >= total - 7 * unsure.length]).toEqual([seed, true, true]);
    await t.objects.alarms(); await t.objects.alarms();
    expect(t.copy()!.credits).toBe(credits);
  }
}, 60_000);

test("a claim retried through random outages from many servers credits once", async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const t = setup(); const rnd = random(seed * 7);
    t.objects.fault.match = () => { const r = rnd(); return r < 0.2 ? "before" : r < 0.4 ? "after" : undefined; };
    chain = () => rnd() < 0.3 ? new Response("down", { status: 503 }) : usdc(1_000_000);
    const tokens = new Set<string>();
    for (let round = 0; round < 8; round++) {
      for (const r of await Promise.all([0, 1, 2].map(() => t.claim({ claimSecret: SECRET }).catch((e) => {
        // Callers see this as a 503 and ask again.
        if (!(e instanceof SessionStoreUnavailable)) throw e;
        return { ok: false } as const;
      })))) if (r.ok) tokens.add(r.token);
      t.objects.restart();
    }
    t.objects.fault.match = undefined; chain = () => usdc(1_000_000);
    const now = Date.now(); Date.now = () => now + 60_000;
    const last = await t.claim({ claimSecret: SECRET });
    Date.now = realNow;
    if (!last.ok) throw new Error(`seed ${seed}: ${last.error}`);
    tokens.add(last.token);
    expect([seed, tokens.size, t.keys().length, last.creditsRemaining]).toEqual([seed, 1, 1, last.creditsMinted]);
  }
}, 120_000);

test("paying per call and claiming the same transaction credits one of them", async () => {
  const payment = btoa(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    amount: "100", asset: USDC_MAINNET_MINT, payTo: TREASURY }, payload: { signature: SIG } }));
  for (let i = 0; i < 10; i++) {
    const t = setup();
    const direct = () => handleRpcPost(new Request("https://holosol.xyz/rpc", { method: "POST",
      headers: { "content-type": "application/json", "payment-signature": payment },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [TREASURY] }) }), t.env, createEdgeRuntime());
    await Promise.all([direct(), t.claim({ claimSecret: SECRET }), direct(), t.claim()]);
    expect(t.keys()).toHaveLength(1);
  }
});

test("a call that the network could not answer gives its credits back", async () => {
  const t = setup(); t.old.write(100, 5);
  chain = () => new Response("down", { status: 503 });
  const call = () => handleRpcPost(new Request("https://holosol.xyz/rpc", { method: "POST",
    headers: { "content-type": "application/json", "x-holosol-session": KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [TREASURY] }) }), t.env, createEdgeRuntime());
  const replies = await Promise.all(Array.from({ length: 10 }, call));
  expect(replies.every((r) => r.status >= 500)).toBe(true);
  expect((await load(t.env))!.credits).toBe(100);
});

test("every caller gets a retryable 503, not a crash, while balances are down", async () => {
  const t = setup(); t.old.write(100, 5); await load(t.env);
  t.objects.fault.down = true;
  const call = { jsonrpc: "2.0", id: 1, method: "getBalance", params: [TREASURY] };
  for (const [path, body] of [["/rpc", call], [`/s/${KEY}`, call], ["/evm/base", { ...call, method: "eth_getBalance" }],
    ["/x402/claim", { chain: "solana", txSig: SIG, claimSecret: SECRET }],
    ["/x402/claim", { chain: "solana", txSig: SIG, topUpToken: KEY }]] as const) {
    const r = await worker.fetch(new Request("https://holosol.xyz" + path, { method: "POST",
      headers: { "content-type": "application/json", "x-holosol-session": KEY }, body: JSON.stringify(body) }), t.env as never);
    expect([path, r.status]).toEqual([path, 503]);
    await r.text();
  }
  t.objects.fault.down = false;
  expect((await load(t.env))!.credits).toBe(100);
}, 60_000);
