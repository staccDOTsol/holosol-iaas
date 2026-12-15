// One Durable Object per card purchase, written before the card is charged. If
// the reply is lost, the purchase stays open for the same card token only.
import type { DurableObjectStateLike } from "./funnel-do";
import type { GatewayEnv } from "./x402";

type Op =
  /** `by` names the card token and amount. */
  | { op: "begin"; by: string }
  | { op: "result"; by: string; piId: string; paid: boolean }
  /** Stripe said that nothing was charged. */
  | { op: "declined"; by: string }
  | { op: "cancel" | "peek" };

interface CardRecord { state: "charging" | "paid" | "cancelled"; by: string; startedAtMs: number; piId?: string }
export type CardState = { state: "none" | "charging" | "paid" | "cancelled" | "other" | "stale"; piId?: string };

const KEY = "card";
// Stripe forgets a request after a day. Asking again later could charge twice.
const REPEATABLE_MS = 23 * 3_600_000;
// A checkout itself is forgotten after a day.
const CANCELLED_KEPT_MS = 48 * 3_600_000;

/** Runs inside the Durable Object. */
export class CardCharge {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly state: DurableObjectStateLike) {}

  async handle(request: Request): Promise<Response> {
    const req = (await request.json().catch(() => null)) as Op | null;
    if (!req || typeof req.op !== "string" || ("by" in req && !req.by)) {
      return Response.json({ error: "invalid card request" }, { status: 400 });
    }
    const run = this.tail.then(() => this.apply(req));
    this.tail = run.catch(() => {});
    return run.then((r) => Response.json(r), () => Response.json({ error: "card record failed" }, { status: 500 }));
  }

  private async apply(req: Op): Promise<CardState> {
    const s = this.state.storage;
    if (!s?.get || !s.put || !s.deleteAll) throw new Error("no storage");
    const rec = await s.get<CardRecord>(KEY);
    const now = Date.now();
    const show = (r: CardRecord): CardState => ({ state: r.state, ...(r.piId ? { piId: r.piId } : {}) });
    if (req.op === "peek") return rec ? show(rec) : { state: "none" };
    if (req.op === "cancel") {
      if (rec) return show(rec);
      await s.put({ [KEY]: { state: "cancelled", by: "", startedAtMs: now } satisfies CardRecord });
      await s.setAlarm?.(now + CANCELLED_KEPT_MS);
      return { state: "cancelled" };
    }
    if (req.op === "begin") {
      if (!rec) {
        await s.put({ [KEY]: { state: "charging", by: req.by, startedAtMs: now } satisfies CardRecord });
        return { state: "charging" };
      }
      if (rec.state === "cancelled") return show(rec);
      if (rec.by !== req.by) return { state: "other" };
      return !rec.piId && now - rec.startedAtMs > REPEATABLE_MS ? { state: "stale" } : show(rec);
    }
    const { by } = req as { by: string };
    if (!rec || rec.by !== by || rec.state !== "charging") return rec ? show(rec) : { state: "none" };
    if (req.op === "declined") {
      await s.deleteAll();
      return { state: "none" };
    }
    const { piId, paid } = req as Extract<Op, { op: "result" }>;
    const next: CardRecord = { ...rec, piId, state: paid ? "paid" : "charging" };
    await s.put({ [KEY]: next });
    return show(next);
  }

  /** Forgets a cancelled checkout. Returns false if this object holds none. */
  async alarm(): Promise<boolean> {
    const rec = await this.state.storage?.get?.<CardRecord>(KEY);
    if (rec?.state !== "cancelled") return Boolean(rec);
    // Removing one key would leave the object in storage.
    await this.state.storage?.deleteAll?.();
    return true;
  }
}

/** Null when no Durable Object is bound. Throws when one is bound but cannot answer. */
export async function cardCharge(env: GatewayEnv, purchaseId: string, op: Op): Promise<CardState | null> {
  if (!env.FUNNEL_DO) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 150 * attempt));
    try {
      const stub = env.FUNNEL_DO.get(env.FUNNEL_DO.idFromName("card-charge:" + purchaseId));
      const res = await stub.fetch("https://funnel-do/card-charge", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(op), signal: AbortSignal.timeout(3000),
      });
      if (res.ok) return (await res.json()) as CardState;
    } catch {
      // Every operation can be repeated.
    }
  }
  throw new Error("Card record unavailable");
}
