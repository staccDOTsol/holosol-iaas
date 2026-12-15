// One Durable Object per prepaid key holds its balance. KV keeps a copy so an
// older release can still read it, but KV never decides a balance.
import type { DurableObjectStateLike } from "./funnel-do";
import type { EdgeRuntime, GatewayEnv, SessionLedgerEntry } from "./x402";
import { parseSessionEntry, SESSION_KV_PREFIX, sessionKvTtlSecs } from "./x402";

type Op =
  | { op: "read" }
  | { op: "debit"; id: string; credits: number; clamp?: boolean }
  | { op: "refund"; id: string; credits: number }
  | { op: "create"; session: SessionLedgerEntry }
  | {
      op: "pay";
      /** Names this attempt, so its own retry is told that it applied. */
      id: string;
      ref: string;
      credits: number;
      usd: number;
      usdField: "usdDeposited" | "totalDepositedUsd";
      /** Used when the key does not exist yet. Its credits are ignored. */
      create: SessionLedgerEntry;
      /** The key was derived from this payment, so its existence proves the credit. */
      derived?: boolean;
    }
  /** Moves up to `credits` to one of our servers. The name is kept for good, so a repeat gets the first answer. */
  | { op: "draw"; ref: string; credits: number }
  /** Reports whether this key got the payment. If not, makes sure it never will. */
  | { op: "void"; ref: string };

type Request_ = Op & {
  token: string;
  nowMs: number;
  /** What KV holds. Null means KV was read and has nothing. Absent means it was not read. */
  kv?: SessionLedgerEntry | null;
};

type Reply =
  | { state: "need-kv" | "missing" }
  | { state: "ok" | "insufficient"; session: SessionLedgerEntry; applied?: boolean; credited?: number };

interface LedgerRecord {
  session: SessionLedgerEntry;
  rev: number;
  /** Revision of the last copy known to be in KV. */
  copiedRev: number;
  /** No copy before this time. */
  copyAfterMs?: number;
  /**
   * What KV held at each revision offered to it, saved before the write because
   * its acknowledgement can be lost. 0 is what an older release wrote itself.
   */
  sent: Record<number, { credits: number; updatedAtMs: number }>;
}

/** Payment `by` attempt. Zero credits marks a payment this key may never take. */
type Paid = { credits: number; by: string };
/** Debits and refunds applied in one period, so a retried request is applied once. */
type Recent = { period: number; ids: string[] };

const KEY = "ledger";
// A caller gives up within 13 seconds. The five newest periods cover at least 20.
const PERIOD_MS = 5_000;
const PERIODS = 5;
const COPY_DELAY_MS = 2_000;
// The caller waits this long for the KV copy. It finishes by itself after that.
const COPY_WAIT_MS = 1_500;
// KV can serve an old value for a minute. An older release may have written just
// before this object started, so no copy may overwrite KV until that is visible.
const START_HOLD_MS = 90_000;
// Longer than the start hold plus the time KV can show an old copy, and never
// fewer than the newest few. Age counts from the change, not from the copy.
const SENT_KEPT_MS = 240_000;
const SENT_KEPT = 12;
// An older release keeps grantRefs, so this says which copy it started from.
const COPY_MARK = "copy:";
const COPY_RETRY_MS = 10_000;

const markOf = (kv: SessionLedgerEntry) =>
  Number((kv.grantRefs ?? []).filter((r) => r.startsWith(COPY_MARK)).pop()?.slice(COPY_MARK.length) ?? 0);
const withoutMarks = (refs: string[] | undefined) => (refs ?? []).filter((r) => !r.startsWith(COPY_MARK));

const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** Runs inside the Durable Object. */
export class SessionLedger {
  private tail: Promise<unknown> = Promise.resolve();
  private memory = new Map<string, unknown>();
  private copying: Promise<void> | null = null;
  private holdUntilMs: number | null = null;

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env?: Pick<GatewayEnv, "HOLOSOL_TELEMETRY_KV">
  ) {}

  private locked<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => {});
    return run;
  }

  private async get<T>(key: string): Promise<T | undefined> {
    const s = this.state.storage;
    // Storage returns copies. The in-memory stand-in must too.
    return s?.get ? await s.get<T>(key) : structuredClone(this.memory.get(key) as T | undefined);
  }

  private async put(entries: Record<string, unknown>): Promise<void> {
    const s = this.state.storage;
    if (s?.put) await s.put(entries);
    else for (const [k, v] of Object.entries(entries)) this.memory.set(k, structuredClone(v));
  }

  async handle(request: Request): Promise<Response> {
    const req = (await request.json().catch(() => null)) as Request_ | null;
    const amount = req && "credits" in req ? req.credits : 0;
    if (!req || typeof req.token !== "string" || !req.token || typeof req.nowMs !== "number" || !whole(amount)) {
      return Response.json({ error: "invalid ledger request" }, { status: 400 });
    }
    const result = await this.locked(() => this.apply(req)).catch(() => null);
    if (!result) return Response.json({ error: "ledger failed" }, { status: 500 });
    const { reply, copy, copyAfterMs } = result;
    if (copyAfterMs > Date.now()) await this.wake(copyAfterMs);
    else if (copy === "now") {
      // Backs up the copy, and must not delay the copy of a charge that follows.
      await this.wake(req.nowMs + COPY_DELAY_MS);
      await Promise.race([this.copyToKv(req.nowMs), new Promise((r) => setTimeout(r, COPY_WAIT_MS))]);
    } else if (copy) await this.wake(req.nowMs + copy);
    return Response.json(reply);
  }

  private async apply(req: Request_): Promise<{ reply: Reply; copy?: "now" | number; copyAfterMs: number }> {
    this.holdUntilMs ??= Date.now() + START_HOLD_MS;
    let rec = await this.get<LedgerRecord>(KEY);
    if ((rec && rec.session.token !== req.token) || (req.kv && req.kv.token !== req.token)) {
      throw new Error("ledger holds a different key");
    }
    let changed = false;
    if (!rec) {
      if (req.kv === undefined) return { reply: { state: "need-kv" }, copyAfterMs: 0 };
      if (req.kv) {
        rec = {
          session: { ...req.kv, ...(req.kv.grantRefs ? { grantRefs: withoutMarks(req.kv.grantRefs) } : {}) },
          rev: 1, copiedRev: 0,
          sent: { [markOf(req.kv)]: { credits: req.kv.credits, updatedAtMs: req.kv.updatedAtMs ?? req.kv.createdAtMs } },
        };
        changed = true;
      }
    } else if (req.kv) {
      changed = adoptOlderRelease(rec, req.kv);
    }

    const write: Record<string, unknown> = {};
    const finish = async (reply: Reply, copy?: "now" | number) => {
      if (changed && rec) {
        rec.copyAfterMs = Math.max(rec.copyAfterMs ?? 0, this.holdUntilMs ?? 0);
        rec.rev += 1;
        rec.session.updatedAtMs = Math.max(req.nowMs, (rec.session.updatedAtMs ?? 0) + 1);
        await this.put({ ...write, [KEY]: rec });
        return { reply, copy: copy ?? COPY_DELAY_MS, copyAfterMs: rec.copyAfterMs };
      }
      return { reply, copyAfterMs: 0 };
    };
    const expired = rec && typeof rec.session.expiresAtMs === "number" && rec.session.expiresAtMs <= req.nowMs;
    const fresh = (session: SessionLedgerEntry, credits: number): LedgerRecord => {
      // No older release can have written a key that did not exist.
      if (!rec) this.holdUntilMs = 0;
      return {
        session: { ...session, token: req.token, credits },
        rev: rec?.rev ?? 0, copiedRev: rec?.copiedRev ?? 0,
        sent: rec?.sent ?? { 0: { credits: 0, updatedAtMs: 0 } },
      };
    };

    if (req.op === "create") {
      if (rec) return finish(expired ? { state: "missing" } : { state: "ok", session: rec.session, applied: false });
      rec = fresh(req.session, req.session.credits);
      changed = true;
      return finish({ state: "ok", session: rec.session, applied: true }, "now");
    }

    if (req.op === "void") {
      const prior = await this.get<Paid>("paid:" + req.ref);
      if (rec && (prior?.credits || rec.session.grantRefs?.includes(req.ref))) {
        return finish({ state: "ok", session: rec.session, applied: false });
      }
      await this.put({ ["paid:" + req.ref]: { credits: 0, by: "" } satisfies Paid });
      return finish({ state: "missing" });
    }

    if (req.op === "pay") {
      const prior = await this.get<Paid>("paid:" + req.ref);
      if (prior?.credits === 0) return finish({ state: "missing" });
      if (rec && (prior || rec.session.grantRefs?.includes(req.ref) || req.derived)) {
        return finish({ state: "ok", session: rec.session, applied: prior?.by === req.id, credited: prior?.credits ?? req.credits });
      }
      if (!rec || expired) rec = fresh(req.create, 0);
      const s = rec.session;
      s.credits += req.credits;
      s[req.usdField] = Number(((s[req.usdField] ?? 0) + req.usd).toFixed(6));
      if (s.isTrial || s.expiresAtMs || s.token.startsWith("hs_trial_")) {
        s.isTrial = false;
        delete s.expiresAtMs;
        if (req.create.rail) s.rail = req.create.rail;
        if (req.create.sourceChain) s.sourceChain = req.create.sourceChain;
      }
      s.grantRefs = [...(s.grantRefs ?? []), req.ref].slice(-50);
      write["paid:" + req.ref] = { credits: req.credits, by: req.id } satisfies Paid;
      changed = true;
      return finish({ state: "ok", session: s, applied: true, credited: req.credits }, "now");
    }

    if (req.op === "draw" && rec) {
      const prior = await this.get<number>("drawn:" + req.ref);
      if (prior) return finish({ state: "ok", session: rec.session, applied: false, credited: prior });
    }
    if (!rec || expired) return finish({ state: "missing" });
    const s = rec.session;
    if (req.op === "read") return finish({ state: "ok", session: s });
    if (req.op === "draw") {
      // A trial key is for trying the website's own calls.
      const take = s.isTrial || s.token.startsWith("hs_trial_") ? 0 : Math.min(req.credits, s.credits);
      if (!take) return finish({ state: "insufficient", session: s, applied: false, credited: 0 });
      s.credits -= take;
      write["drawn:" + req.ref] = take;
      changed = true;
      return finish({ state: "ok", session: s, applied: true, credited: take });
    }

    const period = Math.floor(Date.now() / PERIOD_MS);
    const id = req.id.replace(/-/g, "").slice(0, 16);
    const slots = await Promise.all(Array.from({ length: PERIODS }, (_, i) => this.get<Recent>("recent:" + i)));
    if (slots.some((r) => r?.ids.includes(id))) return finish({ state: "ok", session: s, applied: false });
    const ok = req.op === "refund" || req.clamp || s.credits >= req.credits;
    if (ok) {
      s.credits = req.op === "refund" ? s.credits + req.credits : Math.max(0, s.credits - req.credits);
      const slot = period % PERIODS;
      const kept = slots[slot];
      write["recent:" + slot] = { period, ids: kept?.period === period ? [...kept.ids, id] : [id] } satisfies Recent;
      changed = true;
    }
    return finish({ state: ok ? "ok" : "insufficient", session: s, applied: ok });
  }

  private async wake(atMs: number): Promise<void> {
    const s = this.state.storage;
    if (!s?.setAlarm) return;
    if ((await s.getAlarm?.()) == null) await s.setAlarm(atMs);
  }

  alarm(): Promise<void> {
    return this.copyToKv(Date.now());
  }

  /** One copy at a time, always the newest balance, retried until KV has it. */
  private copyToKv(nowMs: number): Promise<void> {
    const next = (this.copying ?? Promise.resolve()).then(() => this.copyOnce(nowMs)).catch(async () => {
      await this.wake(Date.now() + COPY_RETRY_MS);
    });
    this.copying = next;
    return next;
  }

  private async copyOnce(nowMs: number): Promise<void> {
    const kv = this.env?.HOLOSOL_TELEMETRY_KV;
    if (!kv) return;
    const first = await this.get<LedgerRecord>(KEY);
    if (!first || first.rev === first.copiedRev) return;
    if ((first.copyAfterMs ?? 0) > Date.now()) return this.wake(first.copyAfterMs!);
    const name = SESSION_KV_PREFIX + first.session.token;
    const held = parseSessionEntry(await kv.get(name));
    const rec = await this.locked(async () => {
      const r = (await this.get<LedgerRecord>(KEY))!;
      if (held && adoptOlderRelease(r, held)) {
        r.rev += 1;
        r.session.updatedAtMs = Math.max(nowMs, (r.session.updatedAtMs ?? 0) + 1);
      }
      r.sent[r.rev] = { credits: r.session.credits, updatedAtMs: r.session.updatedAtMs ?? nowMs };
      const copies = Object.keys(r.sent).map(Number).filter((n) => n > 0).sort((a, b) => b - a);
      for (const old of copies.slice(SENT_KEPT)) if (r.sent[old].updatedAtMs < Date.now() - SENT_KEPT_MS) delete r.sent[old];
      await this.put({ [KEY]: r });
      return r;
    });
    const s = rec.session;
    if (typeof s.expiresAtMs !== "number" || s.expiresAtMs > nowMs) {
      const grantRefs = [...(s.grantRefs ?? []).slice(-49), COPY_MARK + rec.rev];
      await kv.put(name, JSON.stringify({ ...s, grantRefs, ledgerRev: rec.rev }), { expirationTtl: sessionKvTtlSecs(s, nowMs) });
    }
    const behind = await this.locked(async () => {
      const r = (await this.get<LedgerRecord>(KEY))!;
      r.copiedRev = rec.rev;
      await this.put({ [KEY]: r });
      return r.rev !== rec.rev;
    });
    if (behind) await this.wake(Date.now() + COPY_DELAY_MS);
  }
}

/**
 * A KV record without ledgerRev was written by a release that predates this
 * ledger, during the switch or after a rollback. Apply only what it changed
 * since the copy it started from.
 */
function adoptOlderRelease(rec: LedgerRecord, kv: SessionLedgerEntry): boolean {
  if (kv.ledgerRev !== undefined || kv.token !== rec.session.token) return false;
  const mark = markOf(kv), from = rec.sent[mark];
  if (!from || (kv.updatedAtMs ?? 0) <= from.updatedAtMs) return false;
  const s = rec.session;
  s.credits = Math.max(0, s.credits + kv.credits - from.credits);
  s.grantRefs = [...new Set([...(s.grantRefs ?? []), ...withoutMarks(kv.grantRefs)])].slice(-50);
  for (const f of ["usdDeposited", "totalDepositedUsd"] as const) {
    if ((kv[f] ?? 0) > (s[f] ?? 0)) s[f] = kv[f];
  }
  if (kv.isTrial === false && (s.isTrial || s.expiresAtMs)) {
    s.isTrial = false;
    delete s.expiresAtMs;
  }
  rec.sent[mark] = { credits: kv.credits, updatedAtMs: kv.updatedAtMs ?? 0 };
  return true;
}

// --- Worker side ---------------------------------------------------------

/** The balance could not be read or changed. Nothing may be served or charged. */
export class SessionStoreUnavailable extends Error {
  constructor() {
    super("Balance service unavailable. Retry shortly.");
  }
}

export const usesLedger = (env: GatewayEnv, token: string) =>
  Boolean(env.FUNNEL_DO) && /^hs_[A-Za-z0-9_-]{4,120}$/.test(token);

async function call(env: GatewayEnv, runtime: EdgeRuntime, token: string, op: Op, readKv: boolean): Promise<Reply> {
  let kv: SessionLedgerEntry | null | undefined;
  let kvRead = false;
  const loadKv = async () => {
    kvRead = true;
    if (!env.HOLOSOL_TELEMETRY_KV) {
      kv = runtime.sessions.get(token) ?? null;
      return;
    }
    try {
      const raw = await env.HOLOSOL_TELEMETRY_KV.get(SESSION_KV_PREFIX + token);
      const parsed = parseSessionEntry(raw);
      // A damaged record is unknown, not empty. Leave it for repair.
      kv = raw === null ? null : parsed?.token === token ? parsed : undefined;
    } catch {
      kv = undefined;
    }
  };
  if (readKv) await loadKv();
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 120 * attempt));
    try {
      const stub = env.FUNNEL_DO!.get(env.FUNNEL_DO!.idFromName("session:" + token));
      const res = await stub.fetch("https://funnel-do/ledger", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...op, token, nowMs: Date.now(), ...(kv !== undefined ? { kv } : {}) }),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) continue;
      const reply = (await res.json()) as Reply;
      if (reply.state !== "need-kv") return reply;
      if (kvRead && kv === undefined) break;
      if (!kvRead) { await loadKv(); attempt = -1; if (kv === undefined) break; }
    } catch {
      // Every operation carries an ID, so asking again cannot apply it twice.
    }
  }
  throw new SessionStoreUnavailable();
}

export async function ledgerRead(env: GatewayEnv, runtime: EdgeRuntime, token: string) {
  const r = await call(env, runtime, token, { op: "read" }, true);
  return "session" in r ? r.session : null;
}

/** Takes the credits or returns false. `session` then shows the real balance. */
export async function ledgerDebit(
  env: GatewayEnv, runtime: EdgeRuntime, session: SessionLedgerEntry, credits: number, clamp = false
): Promise<boolean> {
  const r = await call(env, runtime, session.token, { op: "debit", id: crypto.randomUUID(), credits, clamp }, false);
  session.credits = "session" in r ? r.session.credits : 0;
  return r.state === "ok";
}

export async function ledgerRefund(env: GatewayEnv, runtime: EdgeRuntime, session: SessionLedgerEntry, credits: number) {
  const r = await call(env, runtime, session.token, { op: "refund", id: crypto.randomUUID(), credits }, false);
  if ("session" in r) session.credits = r.session.credits;
}

/** Returns how many credits the server may grant. 0 when the key has none or does not exist. */
export async function ledgerDraw(env: GatewayEnv, runtime: EdgeRuntime, token: string, ref: string, credits: number) {
  const r = await call(env, runtime, token, { op: "draw", ref, credits }, false);
  return ("session" in r && r.credited) || 0;
}

/** Keeps an existing key as it is, so a retry can never refill one. */
export async function ledgerCreate(env: GatewayEnv, runtime: EdgeRuntime, session: SessionLedgerEntry) {
  const r = await call(env, runtime, session.token, { op: "create", session }, true);
  return "session" in r ? r.session : null;
}

export async function ledgerPay(
  env: GatewayEnv, runtime: EdgeRuntime, token: string, payment: Omit<Extract<Op, { op: "pay" }>, "op" | "id">
) {
  const r = await call(env, runtime, token, { op: "pay", id: crypto.randomUUID(), ...payment }, true);
  if (!("session" in r)) throw new SessionStoreUnavailable();
  return { session: r.session, applied: r.applied === true, credited: r.credited ?? payment.credits };
}

/** The key if it already got this payment. Null means it never will. */
export async function ledgerVoid(env: GatewayEnv, runtime: EdgeRuntime, token: string, ref: string) {
  const r = await call(env, runtime, token, { op: "void", ref }, true);
  return "session" in r ? r.session : null;
}
