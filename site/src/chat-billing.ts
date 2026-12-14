import {
  type GatewayEnv, type EdgeRuntime, isFreeTrialSession, loadSessionByToken,
  saveSessionToKv, recordPaidCredits, recordCallerUsage,
} from "./x402";
import { recordRailFunnelDelta } from "./funnel-do";

const CHAT_CREDITS = 2;

// Called only through the private AIChat service binding. The client sends
// neither a price nor usage counters. A check never reserves or spends credits.
export async function chatBalance(env: GatewayEnv, runtime: EdgeRuntime, token: string, action: "check" | "consume", internal = false) {
  if (typeof token !== "string" || !/^hs_[A-Za-z0-9_-]{8,80}$/.test(token)) return { valid: false as const };
  const session = await loadSessionByToken(env, runtime, token);
  if (!session || session.token !== token || !Number.isSafeInteger(session.credits)) return { valid: false as const };
  const trial = isFreeTrialSession(session);
  if (action === "check" || session.credits < CHAT_CREDITS) {
    return { valid: true as const, trial, remaining: session.credits, charged: 0, cost: CHAT_CREDITS };
  }
  session.credits -= CHAT_CREDITS;
  const remaining = session.credits;
  await saveSessionToKv(env, session);
  if (trial) {
    const probe = internal ? new Request("https://holosol.xyz/", { headers: { "x-holosol-probe": "1" } }) : undefined;
    await recordRailFunnelDelta(env, runtime, { "trial.trialCallsServed": 1, "trial.keyCallsServed": 1 }, probe);
  } else {
    // Spending existing balance is usage. It is not a new purchase or x402 settlement.
    recordPaidCredits(runtime, CHAT_CREDITS, 0);
    recordCallerUsage(runtime, session.payer, CHAT_CREDITS, false);
  }
  return { valid: true as const, trial, remaining, charged: CHAT_CREDITS, cost: CHAT_CREDITS };
}
