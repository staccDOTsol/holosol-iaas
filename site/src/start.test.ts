import { test, expect } from "bun:test";
import worker from "./index";
import { createEdgeRuntime } from "./x402";
import { chatBalance } from "./chat-billing";

const env = { RPC_ORIGIN:"https://holosol.xyz", TREASURY_SOL:"mock", REPO_AGAVE:"",REPO_IAAS:"", ELYSIUM_RPC:"https://mock.test", NOFLOWERS_CA:"mock" };

test("Key pages do not wait for probes, issue a trial on load, or leak checkout IDs", async () => {
  const orig = globalThis.fetch;
  let probes = 0;
  globalThis.fetch = (async()=>{ probes++; throw new Error("unexpected upstream"); }) as typeof fetch;
  try {
    for(const path of ["/", "/pricing?session_id=cs_test_abcdefgh123456"]){
      const r=await worker.fetch(new Request("https://holosol.xyz"+path,{headers:{accept:"text/html"}}),env);
      const html=await r.text();
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(html).toContain("aichat.fyi/v1/chat/completions");
      expect(html).toContain("shared credit balance");
      expect(html).not.toContain("cs_test_abcdefgh");
      expect(html).not.toContain("STACC FLEET");
      const scripts=Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
      expect(scripts).toHaveLength(1);
      expect(()=>new Function(scripts[0][1])).not.toThrow();
      if(path==="/"){
        expect(html).toContain('X-Holosol-Preview');
        expect(html).toContain('Run a free call');
      }else{
        expect(html).toContain('data-pack-usd="1" aria-pressed="true"');
        expect(html).toContain('if(stripe) history.replaceState');
        expect(html).not.toContain('0x6280d617a00');
      }
    }
    expect(probes).toBe(0);
  }finally{globalThis.fetch=orig}
});

test("AIChat read-only checks, debit, trial accounting and insufficient funds",async()=>{
  const rt=createEdgeRuntime();
  for(const trial of [true,false]){
    const token=trial?"hs_trial_fixture_abcdef":"hs_fixture_abcdef";
    const account={token,payer:"fixture",isTrial:trial,credits:3,createdAtMs:Date.now(),updatedAtMs:Date.now()};
    rt.sessions.set(token,account);
    expect(await chatBalance(env,rt,token,"check")).toMatchObject({valid:true,remaining:3,charged:0,trial});
    expect(await chatBalance(env,rt,token,"consume")).toMatchObject({charged:2,remaining:1,trial});
    expect(await chatBalance(env,rt,token,"consume")).toMatchObject({charged:0,remaining:1,trial});
    expect(account.credits).toBe(1);
  }
  expect(rt.railFunnel.trial.keyCallsServed).toBe(1);
  expect(rt.metrics.totalCreditsSpent).toBe(2);
  expect(rt.metrics.x402Settlements).toBe(0);
  expect(await chatBalance(env,rt,"hs_missing1234","consume")).toEqual({valid:false});
});
