import { afterEach, beforeEach, expect, test } from "bun:test";
import { fakeObjects } from "./durable-objects.test-helper";
import { chatBalance } from "./chat-billing";
import { ledgerPay, ledgerRefund, SessionStoreUnavailable } from "./session-ledger";
import worker from "./index";
import { handleAcpRequest, handleMppPackRequest, mintPrepaidSessionKey, resetMppFloodStateForTest } from "./stripe-commerce";
import {
  claimSession, createEdgeRuntime, createSession, debitSession, handleRpcPost, handleSnapshotEdgeRequest, loadSessionByToken,
  USDC_MAINNET_MINT, type GatewayEnv, type SessionLedgerEntry,
} from "./x402";

const KEY = "hs_ledger_fixture_0001";
const TREASURY = "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth";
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
  const fault: { get?: RegExp; put?: RegExp; slowPutMs?: number } = {};
  const kv = {
    get: async (k: string) => { if (fault.get?.test(k)) throw new Error("KV down"); return data.get(k) ?? null; },
    put: async (k: string, v: string) => { if (fault.put?.test(k)) throw new Error("KV down"); if (fault.slowPutMs && /^session:/.test(k)) await Bun.sleep(fault.slowPutMs); data.set(k, v); },
    delete: async (k: string) => { data.delete(k); },
  };
  const objects = fakeObjects(kv);
  const env = {
    RPC_ORIGIN: "https://holosol.xyz", REPO_AGAVE: "", REPO_IAAS: "", NOFLOWERS_CA: "0x1", ELYSIUM_RPC: "https://ely.test",
    TREASURY_SOL: TREASURY, HELIUS_RPC_URL: "https://rpc.test", STRIPE_SECRET_KEY: "fixture",
    HOLOSOL_TELEMETRY_KV: kv, FUNNEL_DO: objects, HOLOSOL_FLEET_TOKEN: "fleet", MPP_SECRET_KEY: "fixture",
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
  later(91_000); await u.objects.alarms();
  expect(u.copy()!.credits).toBe(20_090);
});

test("the first copy waits until KV can no longer be serving an old value", async () => {
  const t = setup(); t.old.write(100, 5); await spend(t.env, 10);
  expect(t.objects.objects.get("session:" + KEY)!.alarmAt! - Date.now()).toBeGreaterThan(80_000);
  expect(t.copy()!.credits).toBe(100);
});

test("rollback and roll forward keep every charge and top-up exactly once", async () => {
  const t = setup(); t.old.write(1_000, 5);
  await spend(t.env, 100); await pay(t.env, "new-release", 500);
  const day = (n: number) => { Date.now = () => realNow() + n * 100_000; };
  day(1); await t.objects.alarms();
  expect(t.copy()!.credits).toBe(1_400);
  // Roll back: the old code spends and sells from the KV copy.
  const s = (await loadSessionByToken(t.old.env, t.old.runtime, KEY))!;
  expect(s.credits).toBe(1_400);
  day(2);
  await debitSession(t.old.env, t.old.runtime, s, 50);
  day(3);
  await mintPrepaidSessionKey({ env: t.old.env, runtime: t.old.runtime, credits: 2_000, usd: 1, sourceChain: "x", payerLabel: "p", topUpToken: KEY });
  // Roll forward.
  t.objects.restart(); day(4);
  expect((await load(t.env))!.credits).toBe(3_350);
  await spend(t.env, 50); day(5); await t.objects.alarms();
  expect(t.copy()!.credits).toBe(3_300);
  expect((await pay(t.env, "new-release", 500)).applied).toBe(false);
});

test("a new key is copied to KV at once, and a top-up as soon as KV is settled", async () => {
  const n = setup(); await pay(n.env, "first", 20_000);
  expect(n.copy()!.credits).toBe(20_000);
  const t = setup(); t.old.write(100, 5);
  await pay(t.env, "early", 1); expect(t.copy()!.credits).toBe(100);
  later(91_000); await pay(t.env, "topup", 19_999);
  expect(t.copy()!.credits).toBe(20_100);
});

test("a charge right after a purchase reaches KV within seconds", async () => {
  const t = setup(); await pay(t.env, "topup", 1_000); await spend(t.env, 1);
  expect(t.objects.objects.get("session:" + KEY)!.alarmAt! - Date.now()).toBeLessThanOrEqual(2_000);
  await t.objects.alarms();
  expect(t.copy()!.credits).toBe(999);
});

test("a failed copy retries after a restart with the newest balance", async () => {
  const t = setup(); t.old.write(100, 5); t.fault.put = /^session:/;
  await pay(t.env, "topup", 900); await spend(t.env, 1);
  expect(t.copy()!.credits).toBe(100);
  t.objects.restart(); t.fault.put = undefined;
  later(200_000); await t.objects.alarms(); later(200_000); await t.objects.alarms();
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
    later(200_000); await t.objects.alarms(); later(200_000); await t.objects.alarms();
    expect(t.copy()!.credits).toBe(credits);
    Date.now = realNow;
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

// --- Independent review, 2026-12-15 --------------------------------------------

const THIEF = "cd".repeat(32);
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const later = (ms: number) => { const at = Date.now(); Date.now = () => at + ms; };
const b64 = (v: unknown) => btoa(JSON.stringify(v));
const url64 = (v: unknown) => b64(v).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const direct = b64({ x402Version: 2, accepted: { scheme: "exact", network: SOLANA, amount: "100", asset: USDC_MAINNET_MINT, payTo: TREASURY },
  payload: { signature: SIG } });
const paidCall = (env: GatewayEnv) => handleRpcPost(new Request("https://holosol.xyz/rpc", { method: "POST",
  headers: { "content-type": "application/json", "payment-signature": direct },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [TREASURY] }) }), env, createEdgeRuntime());
const loseFirstPay = (t: ReturnType<typeof setup>) => {
  let n = 0;
  t.objects.fault.match = (name, _, body) => name.startsWith("session:") && body.includes('"op":"pay"') && n++ === 0 ? "after" : undefined;
};
const receiptOf = (r: Response) => JSON.parse(atob(r.headers.get("payment-response") ?? btoa("null"))) as Record<string, unknown> | null;

test("a stranger with a secret of their own cannot collect a credited key", async () => {
  const t = setup();
  t.objects.fault.match = (n, _, b) => n.startsWith("payment-grant") && b.includes('"remaining"') ? "before" : undefined;
  const mine = await t.claim(); if (!mine.ok) throw new Error(mine.error);
  t.objects.fault.match = undefined; later(20_000);
  for (const over of [{ claimSecret: THIEF }, {}, { claimSecret: THIEF }]) {
    const r = await t.claim(over);
    expect(r).toMatchObject({ ok: false, code: "REPLAY_REJECTED" });
    expect(JSON.stringify(r)).not.toContain(mine.token);
  }
  expect(t.keys()).toHaveLength(1);
});

test("a named claim after an unnamed failure credits the named key, and repeats", async () => {
  const t = setup(); t.old.write(7, 5); await load(t.env);
  t.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? "before" : undefined;
  expect((await t.claim()).ok).toBe(false);
  t.objects.fault.match = undefined;
  for (let i = 0; i < 2; i++) {
    const r = await t.claim({ topUpToken: KEY }); if (!r.ok) throw new Error(r.error);
    expect([r.token, r.creditsRemaining]).toEqual([KEY, 7 + r.creditsMinted]);
  }
  expect(t.keys()).toHaveLength(1);
}, 20_000);

test("a credit that arrives after its claim was taken over lands nowhere", async () => {
  const t = setup(); const held: Array<() => Promise<unknown>> = [];
  const get = t.objects.get;
  // The first payer's credit is stuck in the network until everyone has moved on.
  t.objects.get = (id) => ({ fetch: async (u, i) => {
    if (held.length < 4 && String(i?.body).includes('"op":"pay"')) { held.push(() => get(id).fetch(u, { ...i, signal: undefined })); throw new Error("stuck"); }
    return get(id).fetch(u, i);
  } });
  expect((await t.claim()).ok).toBe(false);
  const won = await t.claim({ claimSecret: SECRET }); if (!won.ok) throw new Error(won.error);
  for (const send of held) await send();
  expect(t.keys().reduce((n, s) => n + s.credits, 0)).toBe(won.creditsMinted);
});

test("a first claim survives one lost reply, with or without a secret, and so does a paid call", async () => {
  for (const over of [{}, { claimSecret: SECRET }]) {
    const t = setup(); loseFirstPay(t);
    const r = await t.claim(over); if (!r.ok) throw new Error(r.error);
    expect(r.creditsRemaining).toBe(r.creditsMinted);
    later(20_000);
    expect(await t.claim({ claimSecret: THIEF })).toMatchObject({ ok: false, code: "REPLAY_REJECTED" });
    expect(t.keys()).toHaveLength(1);
    Date.now = realNow;
  }
  const t = setup(); loseFirstPay(t);
  const answer = { jsonrpc: "2.0", id: 1, result: 1 };
  globalThis.fetch = (async (_: unknown, i?: RequestInit) => String(i?.body).includes("getTransaction") ? usdc(1_000_000) : Response.json(answer)) as unknown as typeof fetch;
  expect((await paidCall(t.env)).status).toBe(200);
});

test("a slow KV copy does not turn a first claim into a refusal", async () => {
  const t = setup(); t.fault.slowPutMs = 3_500;
  const started = performance.now();
  const r = await t.claim(); if (!r.ok) throw new Error(r.error);
  expect(performance.now() - started).toBeLessThan(3_000);
  // The copy is still owed if the object stops now.
  t.objects.restart(); t.fault.slowPutMs = 0; later(30_000);
  await t.objects.alarms();
  expect(t.copy(r.token)!.credits).toBe(r.creditsMinted);
}, 20_000);

test("a snapshot paid through a facilitator cannot be claimed again", async () => {
  const t = setup(); t.objects.fault.match = undefined;
  globalThis.fetch = (async (u: unknown, i?: RequestInit) => {
    const at = String((u as Request)?.url ?? u);
    if (at.endsWith("/verify")) return Response.json({ isValid: true, payer: "payer" });
    if (at.endsWith("/settle")) return Response.json({ success: true, transaction: SIG, network: SOLANA, payer: "payer" });
    if (String(i?.body).includes("getTransaction")) return usdc(1_000_000);
    return at.includes("/supported") ? Response.json({ kinds: [] }) : new Response("SNAPSHOT");
  }) as unknown as typeof fetch;
  const snapshot = (headers: Record<string, string>) => handleSnapshotEdgeRequest(
    new Request("https://holosol.xyz/snapshot.tar.bz2", { headers }), t.env, createEdgeRuntime(), 1, { upstreamPath: "/snapshot.tar.bz2" });
  const offer = ((await (await snapshot({ accept: "application/json" })).json()) as { accepts: Array<Record<string, string>> })
    .accepts.find((a) => a.scheme === "exact" && a.asset === USDC_MAINNET_MINT)!;
  const paid = await snapshot({ "payment-signature": b64({ x402Version: 2, accepted: offer, payload: { transaction: btoa("x".repeat(300)) } }) });
  expect([paid.status, await paid.text()]).toEqual([200, "SNAPSHOT"]);
  // Another server, whose KV does not show the lock yet.
  const locks = [...t.data.keys()].filter((k) => k.includes(SIG));
  expect(locks).toHaveLength(1);
  for (const k of locks) t.data.delete(k);
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: false, code: "REPLAY_REJECTED" });
  expect(t.keys()).toHaveLength(0);
});

test("a paid call that fails always says which key holds the credits", async () => {
  for (const kind of ["upstream", "balance"] as const) {
    const t = setup();
    globalThis.fetch = (async (_: unknown, i?: RequestInit) => String(i?.body).includes("getTransaction") ? usdc(1_000_000)
      : kind === "upstream" ? new Response("x", { status: 500 }) : Response.json({ jsonrpc: "2.0", id: 1, result: 1 })) as unknown as typeof fetch;
    if (kind === "balance") t.objects.fault.match = (_, __, b) => b.includes('"op":"debit"') ? "before" : undefined;
    const r = await paidCall(t.env);
    expect([kind, r.status]).toEqual([kind, kind === "upstream" ? 502 : 503]);
    expect(r.headers.get("access-control-expose-headers")).toContain("PAYMENT-RESPONSE");
    const receipt = receiptOf(r)!;
    expect(receipt).toMatchObject({ success: true, transaction: SIG, sessionToken: t.keys()[0].token, creditsCharged: 0 });
    t.objects.fault.match = undefined;
    const held = await loadSessionByToken(t.env, createEdgeRuntime(), String(receipt.sessionToken));
    expect(held!.credits).toBe(20_000);
    expect((await paidCall(t.env)).status).toBe(409);
  }
}, 20_000);

test("a snapshot paid on chain that cannot be sent names the key too", async () => {
  for (const fleet of ["fleet", ""]) {
    const t = setup(); t.env.HOLOSOL_FLEET_TOKEN = fleet;
    globalThis.fetch = (async (_: unknown, i?: RequestInit) => {
      if (String(i?.body).includes("getTransaction")) return usdc(1_000_000);
      throw new Error("down");
    }) as unknown as typeof fetch;
    const r = await handleSnapshotEdgeRequest(new Request("https://holosol.xyz/snapshot.tar.bz2", { headers: { "payment-signature": direct } }),
      t.env, createEdgeRuntime(), 1, { upstreamPath: "/snapshot.tar.bz2" });
    expect(r.status).toBe(fleet ? 502 : 503);
    expect(receiptOf(r)).toMatchObject({ sessionToken: t.keys()[0].token, creditsCharged: 0, creditsRemaining: 20_000 });
  }
});

// Stripe as documented: one Idempotency-Key always returns the same charge.
function cardFixture(t: ReturnType<typeof setup>) {
  const charges = new Map<string, Record<string, unknown>>(), uid = crypto.randomUUID().slice(0, 8);
  globalThis.fetch = (async (u: unknown, i?: RequestInit) => {
    const at = String(u), form = new URLSearchParams(String(i?.body ?? ""));
    if (i?.method === "POST" && form.has("payment_method_data[shared_payment_granted_token]")) {
      const id = new Headers(i.headers).get("idempotency-key") ?? crypto.randomUUID();
      if (!charges.has(id)) charges.set(id, { id: `pi_${uid}_${charges.size + 1}`, status: "succeeded", currency: "usd",
        amount_received: Number(form.get("amount")), amount: Number(form.get("amount")) });
      return Response.json(charges.get(id));
    }
    const found = [...charges.values()].find((c) => at.endsWith("/v1/payment_intents/" + c.id));
    return found ? Response.json(found) : Response.json({ error: { message: "declined" } }, { status: 402 });
  }) as unknown as typeof fetch;
  const challenge = async () => {
    const r = await handleMppPackRequest(new Request("https://holosol.xyz/api/mpp/pack", { method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": uid }, body: JSON.stringify({ pack: "try" }) }), t.env, createEdgeRuntime());
    const part = (r.headers.get("www-authenticate") ?? "").split(/Payment (?=id=|realm=)/).find((p) => p.includes('method="stripe"')) ?? "";
    return Object.fromEntries([...part.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  };
  const mpp = async (ch: Record<string, string>, body = {}) => {
    const r = await handleMppPackRequest(new Request("https://holosol.xyz/api/mpp/pack", { method: "POST",
      headers: { "content-type": "application/json", authorization: "Payment " + url64({ challenge: ch, payload: { spt: "spt_fixture_" + uid } }) },
      body: JSON.stringify(body) }), t.env, createEdgeRuntime());
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const acp = async (path: string, body: unknown = {}) => {
    const r = await handleAcpRequest(new Request("https://holosol.xyz/acp/checkout_sessions" + path, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), t.env, createEdgeRuntime());
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  return { charges, challenge, mpp, acp };
}
const outages: Array<[string, (t: ReturnType<typeof setup>) => void]> = [
  ["KV down", (t) => { t.fault.get = /^session:/; t.fault.put = /^session:/; }],
  ["balances down", (t) => { t.objects.fault.match = (n) => n.startsWith("session:") ? "before" : undefined; }],
  ["credited, every reply lost", (t) => { t.objects.fault.match = (n, _, b) => n.startsWith("session:") && b.includes('"op":"pay"') ? "after" : undefined; }],
  ["credited, then unreachable", (t) => { let n = 0; t.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? (n++ ? "before" : "after") : undefined; }],
  ["payment record down", (t) => { t.objects.fault.match = (n) => n.startsWith("payment-grant") ? "before" : undefined; }],
];
const mend = (t: ReturnType<typeof setup>) => { t.fault.get = t.fault.put = undefined; t.objects.fault.match = undefined; };

test("a card charged during an outage is credited once, on retry, without a second charge", async () => {
  for (const [name, breakIt] of outages) for (const topUpToken of [undefined, KEY]) {
    const t = setup(); t.old.write(500, 5); await load(t.env);
    const card = cardFixture(t), ch = await card.challenge();
    breakIt(t);
    const first = await card.mpp(ch, { topUpToken });
    // A top-up of a key that already moved over does not need KV.
    if (first.status !== 200) expect([name, first.status, first.body.paymentIntentId]).toEqual([name, 503, [...card.charges.values()][0].id]);
    mend(t);
    // Even after the ten-minute offer has run out.
    later(11 * 60_000);
    const again = await Promise.all([card.mpp(ch, { topUpToken }), card.mpp(ch, { topUpToken })]);
    for (const r of again) expect([name, r.status, r.body.sessionToken]).toEqual([name, 200, again[0].body.sessionToken]);
    expect([name, card.charges.size]).toEqual([name, 1]);
    const total = t.keys().reduce((n, s) => n + s.credits, 0);
    expect([name, total]).toEqual([name, 20_500]);
    if (topUpToken) expect(again[0].body.sessionToken).toBe(KEY);
    Date.now = realNow;
  }
}, 120_000);

test("an expired offer that was never charged is still refused", async () => {
  const t = setup(); const card = cardFixture(t), ch = await card.challenge();
  later(11 * 60_000);
  expect((await card.mpp(ch)).status).toBe(402);
  expect(card.charges.size).toBe(0);
});

test("an agent checkout charged during an outage completes on retry, and cannot be changed or cancelled", async () => {
  for (const [name, breakIt] of outages) {
    const t = setup(); const card = cardFixture(t);
    const made = await card.acp("", { items: [{ id: "try", quantity: 1 }] });
    expect(made.status).toBe(201);
    const at = "/" + made.body.id, token = { payment_data: { token: "spt_fixture_000002" } };
    breakIt(t);
    const first = await card.acp(at + "/complete", token);
    expect([name, first.status]).toEqual([name, 503]);
    mend(t);
    expect((await card.acp(at + "/cancel")).status).toBe(409);
    expect((await card.acp(at + "/complete", { payment_data: { token: "spt_fixture_other" } })).status).toBe(409);
    expect((await card.acp(at, { items: [{ id: "scale", quantity: 1 }] })).status).toBe(409);
    for (let i = 0; i < 2; i++) {
      const done = await card.acp(at + "/complete", token);
      expect([name, done.status, done.body.status]).toEqual([name, 200, "completed"]);
      expect(done.body.order.fulfillment.sessionToken).toBe(t.keys()[0].token);
    }
    expect([name, card.charges.size, t.keys().length, t.keys()[0].credits]).toEqual([name, 1, 1, 20_000]);
  }
}, 120_000);

test("a lost reply on a busy key is still applied once", async () => {
  const t = setup(); t.old.write(1_000, 5); await load(t.env);
  let lost = false;
  t.objects.fault.match = (_, __, b) => { if (!lost && b.includes('"credits":100,')) { lost = true; return "after"; } return undefined; };
  const slow = spend(t.env, 100);
  await Bun.sleep(20); expect(lost).toBe(true);
  await Promise.all(Array.from({ length: 70 }, () => spend(t.env, 1)));
  expect(await slow).toBe(true);
  expect((await load(t.env))!.credits).toBe(830);
});

test("recent charges are forgotten, so a busy key's record stays small", async () => {
  const t = setup(); t.old.write(100_000, 5); await load(t.env);
  const start = realNow();
  for (let i = 0; i < 600; i++) { Date.now = () => start + i * 100; await spend(t.env, 1); }
  const stored = t.objects.objects.get("session:" + KEY)!.data;
  expect(JSON.stringify([...stored]).length).toBeLessThan(10_000);
  expect((await load(t.env))!.credits).toBe(99_400);
});

test("claims of made-up transactions store nothing", async () => {
  const t = setup(); chain = () => Response.json({ result: null });
  for (const end of ["1", "2", "3"]) expect((await t.claim({ txSig: "5".repeat(87) + end, claimSecret: SECRET })).ok).toBe(false);
  for (const o of t.objects.objects.values()) {
    expect(o.db.query("SELECT name FROM sqlite_master").all()).toEqual([]);
    expect(o.data.size).toBe(0);
  }
  expect(t.data.size).toBe(0);
});

// --- While Cloudflare is still updating objects ------------------------------

const CALLERS = [{}, { claimSecret: SECRET }, { claimSecret: "cd".repeat(32) }];

test("an object that is not updated yet refuses claims, names no key, and loses nothing", async () => {
  for (const kind of [/^payment-grant:/, /^session:/]) for (const over of CALLERS) {
    const t = setup(); t.objects.fault.outdated = kind;
    const refused = await t.claim(over);
    expect(refused).toMatchObject({ ok: false, status: 503 });
    expect(refused).not.toHaveProperty("token");
    expect(t.keys()).toHaveLength(0);
    t.objects.fault.outdated = undefined; later(16_000);
    expect(await t.claim(over)).toMatchObject({ ok: true, creditsRemaining: 20_000 });
    expect(t.keys()).toHaveLength(1);
    Date.now = realNow;
  }
}, 60_000);

test("a credited payment names its key only to the caller who named it", async () => {
  const t = setup(); const mine = await t.claim({ claimSecret: SECRET }); if (!mine.ok) throw new Error(mine.error);
  for (const outdated of [undefined, /^payment-grant:/]) for (const over of [{}, { claimSecret: "cd".repeat(32) }]) {
    t.objects.fault.outdated = outdated;
    expect(JSON.stringify(await t.claim(over))).not.toContain(mine.token);
  }
  t.objects.fault.outdated = undefined;
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: true, token: mine.token });
}, 30_000);

test("one payment fills one key when the older release also handles it", async () => {
  const t = setup(); t.fault.put = /./;
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: false, status: 503 });
  t.fault.put = undefined;
  const old = await claimSession(t.old.env, t.old.runtime, 1, { chain: "solana", txSig: SIG });
  expect(old.ok).toBe(true);
  later(16_000);
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: false, code: "REPLAY_REJECTED" });
  expect(t.keys()).toHaveLength(0);
});

test("the ledger's own lock does not block its retry", async () => {
  const t = setup(); t.objects.fault.match = (n) => n.startsWith("session:") ? "before" : undefined;
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: false, status: 503 });
  t.objects.fault.match = undefined; later(16_000);
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: true, creditsRemaining: 20_000 });
}, 20_000);

test("balances stay exact when a KV write lands but is reported as failed", async () => {
  const t = setup(); t.old.write(100, 5); await load(t.env);
  later(100_000);
  const put = t.kv.put; t.kv.put = async (k: string, v: string) => { await put(k, v); if (k.startsWith("session:")) throw new Error("reply lost"); };
  await pay(t.env, "topup", 20_000);
  expect(t.copy()!.credits).toBe(20_100);
  t.kv.put = put; later(100_000);
  const s = (await loadSessionByToken(t.old.env, createEdgeRuntime(), KEY))!;
  await debitSession(t.old.env, t.old.runtime, s, 1);
  later(100_000); t.objects.restart();
  for (let i = 0; i < 3; i++) expect((await load(t.env))!.credits).toBe(20_099);
  later(100_000); await t.objects.alarms();
  expect(t.copy()!.credits).toBe(20_099);
});

test("a sale by the older release survives a KV that still shows the old balance", async () => {
  for (const op of ["pay", "spend"] as const) {
    const t = setup(); t.old.write(1_000, 5); await load(t.env);
    later(100_000); await spend(t.env, 1); later(100_000); await t.objects.alarms();
    expect(t.copy()!.credits).toBe(999);
    // The older release sells 20,000, then this one starts again.
    const before = t.data.get("session:" + KEY)!; later(100_000);
    await mintPrepaidSessionKey({ env: t.old.env, runtime: createEdgeRuntime(), credits: 20_000, usd: 1, sourceChain: "x", payerLabel: "p", topUpToken: KEY });
    const sold = t.data.get("session:" + KEY)!;
    t.objects.restart(); t.data.set("session:" + KEY, before);
    if (op === "pay") await pay(t.env, "second", 100); else await spend(t.env, 100);
    await t.objects.alarms();
    expect(t.data.get("session:" + KEY)).toBe(before);
    t.data.set("session:" + KEY, sold); later(91_000); await t.objects.alarms();
    expect([op, t.copy()!.credits]).toEqual([op, op === "pay" ? 21_099 : 20_899]);
    expect((await load(t.env))!.credits).toBe(op === "pay" ? 21_099 : 20_899);
    Date.now = realNow;
  }
});

// --- Payments sent through a payment service ---------------------------------

const sponsored = (agoSecs: number) => () => {
  const bal = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, owner, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount } });
  return Response.json({ jsonrpc: "2.0", id: 1, result: { blockTime: Math.floor(Date.now() / 1000) - agoSecs,
    meta: { err: null, preBalances: [], postBalances: [], preTokenBalances: [bal(2, "buyer", "1000000")], postTokenBalances: [bal(2, "buyer", "0"), bal(1, TREASURY, "1000000")] },
    transaction: { message: { accountKeys: ["service", "treasury-ata", "buyer-ata"] } } } });
};

test("a payment sent by a payment service waits before it can become credits, and is never lost", async () => {
  const t = setup(); chain = sponsored(5);
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: false, status: 503, code: "PAYMENT_SETTLING" });
  expect(t.keys()).toHaveLength(0);
  chain = sponsored(121);
  expect(await t.claim({ claimSecret: SECRET })).toMatchObject({ ok: true, creditsRemaining: 20_000 });
});

test("a payment the buyer sent is credited without waiting", async () => {
  const t = setup();
  chain = () => Response.json({ jsonrpc: "2.0", id: 1, result: { blockTime: Math.floor(Date.now() / 1000) - 5, meta: { err: null, preBalances: [], postBalances: [],
    preTokenBalances: [{ accountIndex: 2, owner: "buyer", mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "1000000" } }],
    postTokenBalances: [{ accountIndex: 1, owner: TREASURY, mint: USDC_MAINNET_MINT, uiTokenAmount: { amount: "1000000" } }] },
    transaction: { message: { accountKeys: ["buyer", "ata", "buyer-ata"] } } } });
  expect(await t.claim()).toMatchObject({ ok: true, creditsRemaining: 20_000 });
});

test("a snapshot paid on chain charges its price and returns the key with the rest", async () => {
  for (const status of [200, 500]) {
    const t = setup();
    globalThis.fetch = (async (_: unknown, i?: RequestInit) => String(i?.body).includes("getTransaction") ? usdc(1_000_000)
      : new Response("SNAPSHOT", { status })) as unknown as typeof fetch;
    const r = await handleSnapshotEdgeRequest(new Request("https://holosol.xyz/snapshot.tar.bz2", { headers: { "payment-signature": direct } }),
      t.env, createEdgeRuntime(), 1, { upstreamPath: "/snapshot.tar.bz2" });
    expect(r.status).toBe(status);
    const left = t.keys()[0].credits, receipt = receiptOf(r)!;
    expect(receipt).toMatchObject({ sessionToken: t.keys()[0].token, creditsRemaining: left });
    expect(left + Number(receipt.creditsCharged)).toBe(20_000);
    expect(Number(receipt.creditsCharged) > 0).toBe(status === 200);
  }
});

test("a claim whose result is unknown gives its caller the key that may hold the credits", async () => {
  const t = setup(); t.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? "after" : undefined;
  const r = await t.claim(); if (r.ok) throw new Error("expected a retry");
  expect(r).toMatchObject({ status: 503, pendingToken: t.keys()[0].token });
  t.objects.fault.match = undefined;
  expect((await loadSessionByToken(t.env, createEdgeRuntime(), r.pendingToken!))!.credits).toBe(20_000);
  later(16_000);
  expect(JSON.stringify(await t.claim())).not.toContain(r.pendingToken!);
  expect(t.keys()).toHaveLength(1);
  const u = setup(); u.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? "after" : undefined;
  expect(await u.claim({ claimSecret: SECRET })).not.toHaveProperty("pendingToken");
}, 30_000);

// --- Card purchases whose reply is lost ----------------------------------------

const loseCardReply = () => {
  const real = globalThis.fetch; let lost = false;
  globalThis.fetch = (async (u: unknown, i?: RequestInit) => {
    const r = await real(u as string, i);
    if (!lost && i?.method === "POST" && String(i.body).includes("shared_payment_granted_token")) { lost = true; throw new Error("reply lost"); }
    return r;
  }) as unknown as typeof fetch;
};

test("an agent checkout whose card reply is lost is charged once and delivers one key", async () => {
  const t = setup(); const card = cardFixture(t);
  const at = "/" + (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
  const mine = { payment_data: { token: "spt_fixture_000001" } }, other = { payment_data: { token: "spt_fixture_000002" } };
  loseCardReply();
  expect((await card.acp(at + "/complete", mine)).status).toBe(503);
  expect((await card.acp(at + "/complete", other)).status).toBe(409);
  expect((await card.acp(at + "/cancel")).status).toBe(409);
  expect((await card.acp(at, { items: [{ id: "scale", quantity: 1 }] })).status).toBe(409);
  expect((await card.acp(at + "/complete", mine)).body.status).toBe("completed");
  expect([card.charges.size, t.keys().length, t.keys()[0].credits]).toEqual([1, 1, 20_000]);
}, 20_000);

test("simultaneous completions with different cards charge one card", async () => {
  const t = setup(); const card = cardFixture(t);
  const at = "/" + (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
  const all = await Promise.all(["1", "2", "3"].map((n) => card.acp(at + "/complete", { payment_data: { token: "spt_fixture_00000" + n } })));
  expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  expect([card.charges.size, t.keys().length]).toEqual([1, 1]);
});

test("a declined card charges nothing and leaves the checkout open to another", async () => {
  const t = setup(); const card = cardFixture(t), good = globalThis.fetch;
  const at = "/" + (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
  globalThis.fetch = (async () => Response.json({ error: { type: "card_error", message: "declined" } }, { status: 402 })) as unknown as typeof fetch;
  expect((await card.acp(at + "/complete", { payment_data: { token: "spt_fixture_000001" } })).status).toBe(402);
  globalThis.fetch = good;
  expect((await card.acp(at + "/complete", { payment_data: { token: "spt_fixture_000002" } })).body.status).toBe("completed");
  expect(card.charges.size).toBe(1);
});

test("a cancelled checkout charges nothing, even before KV shows it, and is later forgotten", async () => {
  const t = setup(); const card = cardFixture(t);
  const id = (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
  const name = [...t.data.keys()].find((k) => k.includes(id))!, open = t.data.get(name)!;
  expect((await card.acp(`/${id}/cancel`)).body.status).toBe("canceled");
  t.data.set(name, open);
  expect((await card.acp(`/${id}/complete`, { payment_data: { token: "spt_fixture_000001" } })).status).toBe(409);
  expect(card.charges.size).toBe(0);
  await t.objects.alarms();
  expect(t.objects.objects.get("card-charge:" + id)!.data.size).toBe(0);
});

test("a card pack whose reply is lost is honoured after its offer ends, on any server, with KV down", async () => {
  const t = setup(); const card = cardFixture(t), ch = await card.challenge();
  t.fault.get = t.fault.put = /./; loseCardReply();
  expect((await card.mpp(ch)).status).toBe(503);
  t.fault.get = t.fault.put = undefined; later(11 * 60_000);
  expect((await card.mpp(ch)).status).toBe(200);
  expect([card.charges.size, t.keys().length, t.keys()[0].credits]).toEqual([1, 1, 20_000]);
});

test("an unconfirmed card payment is never sent again after Stripe has forgotten it", async () => {
  const t = setup(); const card = cardFixture(t), ch = await card.challenge();
  loseCardReply(); expect((await card.mpp(ch)).status).toBe(503);
  later(24 * 3_600_000); card.charges.clear();
  expect(await card.mpp(ch)).toMatchObject({ status: 409, body: { code: "payment_unconfirmed" } });
  expect(card.charges.size).toBe(0);
});

test("no card is charged while payment records are unavailable or not updated yet", async () => {
  for (const outdated of [undefined, /^card-charge:/]) {
    const t = setup(); const card = cardFixture(t), ch = await card.challenge();
    const at = "/" + (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
    if (outdated) t.objects.fault.outdated = outdated; else t.objects.fault.down = true;
    expect((await card.mpp(ch)).status).toBe(503);
    expect((await card.acp(at + "/complete", { payment_data: { token: "spt_fixture_000001" } })).status).toBe(503);
    expect((await card.acp(at + "/cancel")).status).toBe(503);
    expect(card.charges.size).toBe(0);
  }
}, 20_000);

// --- Third review --------------------------------------------------------------

const paidSnapshot = (env: GatewayEnv) => handleSnapshotEdgeRequest(new Request("https://holosol.xyz/snapshot.tar.bz2", { headers: { "payment-signature": direct } }),
  env, createEdgeRuntime(), 1, { upstreamPath: "/snapshot.tar.bz2" });

test("a paid call or snapshot that cannot be recorded asks for the same payment, not another", async () => {
  for (const send of [paidCall, paidSnapshot]) for (const outdated of [/^payment-grant:/, /^session:/]) {
    const t = setup(); t.objects.fault.outdated = outdated;
    const r = await send(t.env), body = await r.text();
    expect([r.status, r.headers.get("retry-after"), r.headers.get("payment-required")]).toEqual([503, "5", null]);
    expect(body).toContain("Do not pay again"); expect(body).not.toContain("accepts");
    expect(t.keys()).toHaveLength(0);
    t.objects.fault.outdated = undefined; later(16_000);
    expect((await send(t.env)).status).toBe(200);
    expect(t.keys()).toHaveLength(1);
    Date.now = realNow;
  }
}, 60_000);

test("a paid call or snapshot whose credit is unconfirmed gives the payer its key", async () => {
  for (const send of [paidCall, paidSnapshot]) {
    const t = setup(); t.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? "after" : undefined;
    const r = await send(t.env), body = (await r.json()) as { pendingToken?: string };
    expect([r.status, body.pendingToken]).toEqual([503, t.keys()[0].token]);
    t.objects.fault.match = undefined;
    expect((await loadSessionByToken(t.env, createEdgeRuntime(), body.pendingToken!))!.credits).toBe(20_000);
  }
}, 30_000);

test("a paid call also waits for a payment sent by a payment service", async () => {
  const t = setup(); chain = sponsored(5);
  const early = await paidCall(t.env);
  expect([early.status, early.headers.get("retry-after")]).toEqual([503, "120"]);
  expect(t.keys()).toHaveLength(0);
  chain = sponsored(121);
  expect((await paidCall(t.env)).status).toBe(200);
});

test("an account error from Stripe is never read as a declined card", async () => {
  for (const status of [401, 403, 408, 409, 429, 500, 503]) {
    const t = setup(); const card = cardFixture(t), good = globalThis.fetch;
    const at = "/" + (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
    const mine = { payment_data: { token: "spt_fixture_000001" } };
    loseCardReply(); expect((await card.acp(at + "/complete", mine)).status).toBe(503);
    globalThis.fetch = (async () => Response.json({ error: { type: "api_error", message: "x" } }, { status })) as unknown as typeof fetch;
    expect([status, (await card.acp(at + "/complete", mine)).status]).toEqual([status, 503]);
    globalThis.fetch = good;
    expect((await card.acp(at + "/complete", { payment_data: { token: "spt_fixture_000002" } })).status).toBe(409);
    expect((await card.acp(at + "/complete", mine)).body.status).toBe("completed");
    expect([status, card.charges.size, t.keys().length]).toEqual([status, 1, 1]);
  }
}, 60_000);

test("one address can start only so many card payments, and can always finish one", async () => {
  const t = setup(); const card = cardFixture(t), good = globalThis.fetch;
  const open = async () => "/" + (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
  const pay = (at: string) => card.acp(at + "/complete", { payment_data: { token: "spt_fixture_000001" } });
  const mine = await open(); loseCardReply(); expect((await pay(mine)).status).toBe(503);
  globalThis.fetch = (async () => Response.json({ error: {} }, { status: 429 })) as unknown as typeof fetch;
  const statuses: number[] = [];
  for (let i = 0; i < 65; i++) statuses.push((await pay(await open())).status);
  globalThis.fetch = good;
  expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  expect([...t.objects.objects].filter(([n, o]) => n.startsWith("card-charge:") && o.data.size).length).toBeLessThanOrEqual(60);
  expect((await pay(mine)).body.status).toBe("completed");
  resetMppFloodStateForTest();
}, 30_000);

test("a declined card leaves nothing in storage", async () => {
  const t = setup(); const card = cardFixture(t);
  const id = (await card.acp("", { items: [{ id: "try", quantity: 1 }] })).body.id;
  globalThis.fetch = (async () => Response.json({ error: { type: "card_error" } }, { status: 402 })) as unknown as typeof fetch;
  expect((await card.acp(`/${id}/complete`, { payment_data: { token: "spt_fixture_000001" } })).status).toBe(402);
  expect(t.objects.objects.get("card-charge:" + id)!.data.size).toBe(0);
});

test("a busy key keeps a sale that the older release made from a copy up to a minute old", async () => {
  const t = setup(); let now = realNow(); Date.now = () => now;
  await pay(t.env, "first", 1_000);
  const seen = t.data.get("session:" + KEY)!;
  for (let i = 0; i < 24; i++) { now += 2_500; await spend(t.env, 1); await t.objects.alarms(); }
  t.data.set("session:" + KEY, seen);
  await mintPrepaidSessionKey({ env: t.old.env, runtime: createEdgeRuntime(), credits: 20_000, usd: 1, sourceChain: "x", payerLabel: "p", topUpToken: KEY });
  expect((await load(t.env))!.credits).toBe(20_976);
  for (let i = 0; i < 200; i++) { now += 2_500; await spend(t.env, 1); await t.objects.alarms(); }
  expect(JSON.stringify([...t.objects.objects.get("session:" + KEY)!.data]).length).toBeLessThan(10_000);
  expect((await load(t.env))!.credits).toBe(20_776);
});

test("an already settled payment is not offered a new price", async () => {
  for (const send of [paidCall, paidSnapshot]) {
    const t = setup(); t.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? "after" : undefined;
    const { pendingToken } = (await (await send(t.env)).json()) as { pendingToken: string };
    t.objects.fault.match = undefined; later(16_000);
    const r = await send(t.env), body = await r.text();
    expect([r.status, r.headers.get("payment-required"), JSON.parse(body).code]).toEqual([409, null, "PAYMENT_ALREADY_USED"]);
    expect(body).not.toContain("accepts"); expect(body).not.toContain(pendingToken);
    expect(t.keys()).toHaveLength(1);
    Date.now = realNow;
  }
}, 30_000);

test("a payment the chain cannot confirm yet is asked for again, and a failed one is not", async () => {
  const t = setup(), good = chain;
  for (const result of [null, { blockTime: 1 }]) {
    chain = () => Response.json({ jsonrpc: "2.0", id: 1, result });
    const r = await paidCall(t.env);
    expect([r.status, ((await r.json()) as { code?: string }).code]).toEqual([503, "PAYMENT_UNCONFIRMED"]);
  }
  chain = () => Response.json({ jsonrpc: "2.0", id: 1, result: { blockTime: 1, meta: { err: { failed: 1 } }, transaction: { message: { accountKeys: [] } } } });
  expect((await paidCall(t.env)).status).toBe(402);
  expect(t.keys()).toHaveLength(0);
  chain = good; expect((await paidCall(t.env)).status).toBe(200);
});

test("a HEAD request never spends a payment", async () => {
  const t = setup();
  const r = await handleSnapshotEdgeRequest(new Request("https://holosol.xyz/snapshot.tar.bz2", { method: "HEAD", headers: { "payment-signature": direct } }),
    t.env, createEdgeRuntime(), 1, { upstreamPath: "/snapshot.tar.bz2" });
  expect([r.status, r.headers.get("allow")]).toEqual([405, "GET"]); expect(t.keys()).toHaveLength(0);
  expect((await paidSnapshot(t.env)).status).toBe(200);
});

// The Worker keeps its memory between tests, so each test uses its own transaction.
const mcpCall = async (env: GatewayEnv, sig: string) => {
  const payment = btoa(atob(direct).replace(SIG, sig.repeat(88)));
  const r = await worker.fetch(new Request("https://holosol.xyz/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "payment-signature": payment },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "holosol_rpc_call", arguments: { chain: "solana", method: "getBalance", params: ["331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth"] } } }),
  }), env as unknown as Parameters<typeof worker.fetch>[1]);
  const out = ((await r.json()) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } }).result;
  const receipt = r.headers.get("payment-response");
  return { isError: out.isError, ...out.structuredContent, receipt: receipt ? JSON.parse(atob(receipt)) as Record<string, unknown> : null } as Record<string, unknown> & { receipt: Record<string, unknown> | null };
};

test("a paid MCP call that fails still gives the payer its key", async () => {
  const t = setup(), good = globalThis.fetch; // The payment is confirmed, but the network call fails.
  Date.now = () => realNow() - 60_000; // So the servers it marks as down have recovered for later tests.
  globalThis.fetch = (async (u: unknown, i?: RequestInit) => String(i?.body).includes("getTransaction")
    ? good(u as string, i) : new Response("down", { status: 500 })) as unknown as typeof fetch;
  const r = await mcpCall(t.env, "6");
  expect(r.isError).toBe(true); expect(r.receipt?.sessionToken).toBe(t.keys()[0].token);
  expect(JSON.stringify({ ...r, receipt: null })).not.toContain(t.keys()[0].token);
  globalThis.fetch = good; Date.now = realNow;
  const again = await mcpCall(t.env, "6");
  expect([again.httpStatus, again.code, again.pendingToken]).toEqual([409, "PAYMENT_ALREADY_USED", undefined]);
}, 30_000);

test("an unconfirmed MCP payment gives the payer its key, and records being down asks for the same payment", async () => {
  const t = setup(); t.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? "after" : undefined;
  expect(await mcpCall(t.env, "7")).toMatchObject({ isError: true, httpStatus: 503, pendingToken: t.keys()[0].token, retryAfterSecs: 5 });
  const d = setup(); d.objects.fault.outdated = /^payment-grant:/;
  const r = await mcpCall(d.env, "8");
  expect(r).toMatchObject({ isError: true, httpStatus: 503, code: "CLAIM_STORE_UNAVAILABLE" }); expect(r.pendingToken).toBeUndefined();
}, 30_000);

test("a payment reserved by a claim that failed is not described as credited, and the claim can finish", async () => {
  const t = setup(); t.objects.fault.match = (_, __, b) => b.includes('"op":"pay"') ? "before" : undefined;
  const claim = () => claimSession(t.env, createEdgeRuntime(), 1, { chain: "solana", txSig: SIG, claimSecret: "ab".repeat(32) });
  expect((await claim()).ok).toBe(false); t.objects.fault.match = undefined;
  const r = await paidCall(t.env), body = await r.text();
  expect(r.status).toBe(409); expect(body).toContain("repeat that claim"); expect(body).not.toContain("hs_");
  expect((await claim()).ok).toBe(true); expect(t.keys()).toHaveLength(1);
}, 30_000);

test("a transaction ID the network calls invalid is refused", async () => {
  const t = setup(); chain = () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid param: WrongSize" } });
  expect((await paidCall(t.env)).status).toBe(402); expect(t.keys()).toHaveLength(0);
});
