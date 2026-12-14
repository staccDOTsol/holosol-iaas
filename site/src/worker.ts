import { WorkerEntrypoint } from "cloudflare:workers";
import { runtime, type Env } from "./index";
import { chatBalance } from "./chat-billing";
export { default, HolosolFunnelDO } from "./index";

// Named binding only. No browser-accessible debit route.
export class ChatBilling extends WorkerEntrypoint<Env> {
  check(token: string) {
    return chatBalance(this.env, runtime, token, "check");
  }
  consume(token: string, internal: boolean) {
    return chatBalance(this.env, runtime, token, "consume", internal === true);
  }
}
