// Local contract tests only. No network, no project startup, no provider or key.
import {readFileSync, writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {stripTypeScriptTypes} from "node:module";
import assert from "node:assert/strict";
import {test} from "node:test";
import vm from "node:vm";

// Reads the real Worker source. Regions are found by unique text, so an edit
// inside one is tested and a moved or renamed boundary stops the run.
const workerPath=process.env.HOLOSOL_WORKER_SOURCE??new URL("../../site/src/x402.ts",import.meta.url);
const source=readFileSync(workerPath,"utf8");
console.log("worker sha256 "+createHash("sha256").update(source).digest("hex"));
const region=(from,to,after=0)=>{
 const i=source.indexOf(from,after);
 assert.ok(i>=0,"missing: "+from);
 if(!after) assert.equal(source.indexOf(from,i+1),-1,"ambiguous: "+from);
 const j=source.indexOf(to,i+from.length);
 assert.ok(j>i,"missing: "+to);
 return source.slice(i,j).replace(/^export /gm,"");
};
const handler=source.indexOf("// Free 5-call first-contact dev trial");
assert.ok(handler>0);
// Only the opt-in tests, method list, trial quota branch and HTTP response
// builder run. No upstream, KV, billing or telemetry. Ineligible calls stop
// before challenge creation. A 402 body must never become a test dependency.
const code=[
 region("function hasExplicitTrialOptIn(","export const JSONRPC_ERR_PAYMENT_REQUIRED"),
 region("export const FREE_TRIAL_LIMIT","export const DROPOFF_ACTIVE_WINDOW_MS"),
 region("export const SOLANA_TRIAL_READ_METHODS","export const EVM_TRIAL_READ_METHODS"),
 `const TRIAL_KV_PREFIX='fixture/', getTrialClientIpHash=()=>'local',getColoEdgeCache=()=>null;
   async function run(request,runtime,reqs,external,available,nowMs,responseBody) {
    const env={},authorizedByInternalKey=false,activeSession=null,pendingFacilitatorSettle=null;
    const classification={bucket:external?'external':'internal'},upstreamUrl=available;
    const isEvmRoute=false,wasSynthesizedEmptyProbe=false,isBatch=reqs.length!==1;
    const plainUrlToken=false,hasAnyPaymentOrAuth=false;`,
 region("let isDevTrial = false;","if (!authorizedByInternalKey && !activeSession && !pendingFacilitatorSettle && !isDevTrial) {",handler),
 `if(!isDevTrial) return null;
   const isTrialSession=false,cacheHit=false,resolvedPlaneLabel='local',payResp=null;
   const pricing={liveUsdPerCredit:0},getRuntimeTopEvHeader=()=>'unused',autoChunks=0;
   const resolvedShardPlane=null,quote={methodUsageMult:1,callerTierMult:1};`,
 region("const creditsCharged = isDevTrial","if (pendingFacilitatorSettle)",handler),
 region("const outHeaders: Record<string, string> = {","export async function handleArenaAllocatePost",handler),"run"
].join("\n");
const rpc=vm.runInNewContext(stripTypeScriptTypes(code),{Request,Response},
 {timeout:1000,contextCodeGeneration:{strings:false,wasm:false}});
const invoke=({runtime={trialUsage:new Map()},method="getLatestBlockhash",id=1,
  headers={"X-Holosol-Trial":"1"},external=true,available=true,now=0,
  count=1,body="{}"}={})=>{
 const reqs=Array.from({length:count},()=>({jsonrpc:"2.0",method,id,params:[{commitment:"finalized"}]}));
 return rpc(new Request("https://holosol.xyz/rpc",{method:"POST",headers,
    body:JSON.stringify(count===1?reqs[0]:reqs)}),runtime,reqs,external,available,now,body);
};
test("Only an eligible anonymous request gets the trial path",async()=>{
 for(const option of [{headers:{}},{external:false},{available:false},{count:2},
   {method:"getGenesisHash"},{method:"getBlock"},
   {headers:{"x-holosol-trial":"1","x-holosol-app":"internal"}},
   {headers:{"x-holosol-trial":"1","user-agent":"holosol-probe/1"}}]){
   assert.equal(await invoke(option),null);
 }
});
test("Five eligible calls, no debit, no sixth admission, next window resets",async()=>{
 const runtime={trialUsage:new Map()};
 for(let n=4;n>=0;n--){
   const r=await invoke({runtime});
   assert.equal(r.status,200);
   const h=r.headers;
   assert.equal(h.get("x-holosol-plane"),"dev-trial");
   assert.equal(h.get("x-holosol-trial-limit"),"5");
   assert.equal(h.get("x-holosol-trial-remaining"),String(n));
   assert.equal(h.get("x-holosol-credits-charged"),"0");
   assert.equal(h.get("x-holosol-fee-usd"),"0.000000000");
   assert.equal(h.has("payment-response"),false);
 }
 assert.equal(await invoke({runtime,now:599999}),null);
 assert.equal((await invoke({runtime,now:600000})).headers.get("x-holosol-trial-remaining"),"4");
});
test("An HTTP 200 envelope can still contain an upstream RPC error",async()=>{
 const r=await invoke({body:'{"jsonrpc":"2.0","id":1,"error":{"code":-32005}}'});
 assert.equal(r.status,200);
 assert.equal((await r.json()).error.code,-32005);
});
// Fictional values based on the source CAIP prefix. The suffix is deliberate
// test data. These files never enter either application's source or resources.
for(const platform of ["ios","android"]) test("Offline validator input / "+platform,async()=>{
 const id=n=>platform==="ios"?String(n):n;
 const make=(n,result)=>({jsonrpc:"2.0",id:id(n),result});
 const blockhash="8".repeat(44);
 const genesis="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"+"1".repeat(12);
 const latest=make(1,{context:{slot:123456},value:{blockhash,lastValidBlockHeight:60150}});
 const block=make(3,{blockhash,blockTime:1999999990,blockHeight:60000});
 const reply=await invoke({id:id(1),body:JSON.stringify(latest)});
 const headers=Object.fromEntries(reply.headers.entries());
 const defaults={a:await reply.json(),b:make(2,genesis),c:block,h:headers,s:200,gs:200,bs:200};
 const rows=[];
 function scenario(name,change,pass=false){
   const x=structuredClone(defaults);
   change(x);
   const h=Object.entries(x.h).map(([k,v])=>k+":"+v).join("|");
   rows.push([name,Number(pass),x.s,x.gs,x.bs,h,...[x.a,x.b,x.c].map(v=>JSON.stringify(v))].join("\t"));
 }
 scenario("same-finalized-block",()=>{},true);
 scenario("last-free-read",x=>x.h["x-holosol-trial-remaining"]="0",true);
 scenario("payment-required",x=>x.s=402);
 scenario("rate-limited",x=>x.s=429);
 scenario("redirect",x=>x.s=302);
 scenario("genesis-offline",x=>x.gs=503);
 scenario("verifier-offline",x=>x.bs=502);
 scenario("paid-header",x=>x.h["payment-response"]="unexpected");
 scenario("wrong-plane",x=>x.h["x-holosol-plane"]="other");
 scenario("nonzero-charge",x=>x.h["x-holosol-credits-charged"]="1");
 scenario("nonzero-fee",x=>x.h["x-holosol-fee-usd"]="0.1");
 scenario("missing-quota",x=>delete x.h["x-holosol-trial-limit"]);
 scenario("impossible-quota",x=>x.h["x-holosol-trial-remaining"]="5");
 scenario("rpc-error-with-result",x=>x.a.error={code:-32005});
 scenario("unrelated-id",x=>x.a.id=id(22));
 scenario("boolean-slot",x=>x.a.result.context.slot=true);
 scenario("fractional-slot",x=>x.a.result.context.slot=0.25);
 scenario("zero-slot",x=>x.a.result.context.slot=0);
 scenario("wrong-genesis",x=>x.b.result="7".repeat(44));
 scenario("prefix-only",x=>x.b.result=genesis.slice(0,32));
 scenario("bad-base58",x=>x.a.result.value.blockhash=x.c.result.blockhash="0".repeat(44));
 scenario("wrong-hash",x=>x.c.result.blockhash="7".repeat(44));
 scenario("block-null",x=>x.c.result=null);
 scenario("height-conflict",x=>x.c.result.blockHeight=60150);
 scenario("stale",x=>x.c.result.blockTime=1999999879);
 scenario("future",x=>x.c.result.blockTime=2000000016);
 scenario("missing-time",x=>x.c.result.blockTime=null);
 scenario("wrong-verifier-id",x=>x.c.id=id(4));
 scenario("ambiguous-payment-required",x=>x.h["payment-required"]="unexpected");
 scenario("invalid-zero-hash",x=>x.a.result.value.blockhash=x.c.result.blockhash="1".repeat(32));
 scenario("imprecise-slot",x=>x.a.result.context.slot=2**53);
 scenario("zero-padded-quota",x=>x.h["x-holosol-trial-remaining"]="0004");
 assert.equal(rows.length,32);
 writeFileSync(platform+".tsv",rows.join("\n")+"\n");
});
