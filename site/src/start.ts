import { buildIdeInstallLinks } from "./protocols-2026";
import { buildPrepaidUsdcPacks, PREPAID_KEY_TTL_DAYS, type DynamicPricingSnapshot } from "./pricing";
import { BASE_USDC_ADDRESS, STRIPE_PREPAID_PACKS } from "./stripe-commerce";
import { TREASURY_EVM_DEFAULT, TREASURY_USDC_ATA, type GatewayEnv } from "./x402";
import { checkoutScript } from "./key-checkout";

const scriptData = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

// The first paint needs only the product configuration. Detailed fleet probes
// and their third-party dependencies belong to the live dashboard.
export function renderStart(env: GatewayEnv, pricing: DynamicPricingSnapshot, paid: boolean, request: Request): Response {
  const packs = STRIPE_PREPAID_PACKS.map(({ id, usd, credits }) => ({ id, usd, credits }));
  const usdc = buildPrepaidUsdcPacks(pricing.liveUsdPerCredit);
  const links = buildIdeInstallLinks("holosol-superrpc", "https://holosol.xyz/mcp");
  const title = paid ? "Prepaid API keys from $1 | Holosol" : "Holosol | One API key for 14 chains and AI chat";
  const config = {
    packs, usdc, baseUsdc: BASE_USDC_ADDRESS, base: env.TREASURY_EVM || TREASURY_EVM_DEFAULT,
    sol: env.TREASURY_SOL, ata: TREASURY_USDC_ATA, ttl: PREPAID_KEY_TTL_DAYS,
  };
  const schema = {
    "@context": "https://schema.org", "@type": "WebAPI", name: "Holosol RPC and aichat.fyi",
    url: "https://holosol.xyz", documentation: "https://holosol.xyz/llms.txt",
    offers: STRIPE_PREPAID_PACKS.map(pk => ({
      "@type": "Offer", name: pk.name, price: String(pk.usd), priceCurrency: "USD", url: "https://holosol.xyz/pricing",
    })),
  };
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><meta name="referrer" content="no-referrer">
<meta name="description" content="One prepaid API key for Solana, 13 EVM chains and hosted Qwen at aichat.fyi. Try 50 standard calls free. $1 buys 10,000 more by card.">
<link rel="canonical" href="https://holosol.xyz/${paid ? "pricing" : ""}"><link rel="icon" href="/og.svg">
<meta property="og:title" content="${title}"><meta property="og:image" content="https://holosol.xyz/og.png?v=2"><meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">${scriptData(schema)}</script>
<style>${styles}</style></head><body>
<header><a class="brand" href="/"><svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path stroke="currentColor" stroke-width="5" d="M5 6v21M27 5v21M5 21l22-10"/><path stroke="#64f3bf" stroke-width="4" d="M12 4v8m8 8v8"/></svg>holosol</a>
<nav><a href="/?lens=dev">Docs</a><a href="/?lens=live" id="status">Live stats</a><a href="${paid ? "/" : "/pricing"}">${paid ? "Try free" : "Pricing"}</a></nav></header>
<main>
<section class="intro">
  <div class="kicker"><i></i>${paid ? "Prepaid API key" : "Solana + 13 EVM chains"}</div>
  <h1 id="heading">${paid ? '10,000 calls.<br><em>One dollar.</em>' : 'One key for<br>RPC <em>+ AI chat.</em>'}</h1>
  <p id="summary">Query 14 chains and run hosted Qwen at <a href="https://aichat.fyi/">aichat.fyi</a> with one shared credit balance.</p>
  <div id="benefit">${paid ? '2 credits per standard call. Paid text up to 4,096 tokens. <a href="/?lens=dev">RPC rates</a>' : '<a href="/pricing">10,000 standard calls for $1 &nbsp;↗</a>'}</div>
</section>
<section class="panel" id="keys" aria-label="${paid ? "Checkout" : "Free API key"}">
  ${paid ? `<form id="holosol-key-form" toolname="holosol_buy_api_key" tooldescription="Choose a prepaid Holosol API key for RPC and aichat.fyi">
    <div class="row"><b id="amount">$1</b><span class="tag">One-time payment</span></div>
    <div class="caption" id="credits">20,000 credits · 10,000 standard calls</div>
    <div id="packs" role="group" aria-label="Amount">${packs.map((p,i)=>`<button type="button" data-pack-usd="${p.usd}" aria-pressed="${!i}">$${p.usd}</button>`).join("")}</div>
    <div class="caption" id="terms">New key · Expires after ${PREPAID_KEY_TTL_DAYS} days of inactivity</div>
    <div id="wallet-disclosure" hidden></div>
    <button type="submit" class="primary" id="buy-stripe-key-btn">Pay $1 by card &nbsp;→</button>
    <button type="submit" class="primary" id="buy-usdc-key-btn" hidden>Pay 1 USDC</button>
    <div class="caption center" id="stripe-note">Stripe Checkout · Apple Pay and Link where available</div>
    <button type="button" class="alt" id="switch">Use USDC on Solana or Base</button>
  </form>
  <dialog id="wallet"><div class="row"><strong>Choose your wallet</strong><button id="close" aria-label="Close">×</button></div><div id="wallet-list"></div></dialog>`
  : `<div id="trial">
    <div class="row"><b>50 free calls</b><span class="tag">24 hours</span></div>
    <div class="caption">100 credits · No card or wallet required</div>
    <div class="terminal"><div class="row"><span><span class="mint">POST</span> /rpc</span><span>Solana</span></div>
    <code><span class="mut">{</span><br> &nbsp;"method"&#58; <span class="mint">"getSlot"</span>,<br> &nbsp;"params"&#58; []<br><span class="mut">}</span></code></div>
    <button id="claim-trial-key-btn" class="primary">Run a free call &nbsp;→</button>
    <div class="caption center">Issues a trial key and uses up to 2 free credits.<br>One trial per network every 24 hours.</div>
  </div>`}
  <div id="notice" role="status" aria-live="polite"></div>
  <button type="button" id="retry" hidden>Check payment again</button>
  <div id="result" hidden>
    <div class="row"><strong class="mint" id="result-label">Key ready</strong><span class="tag" id="balance"></span></div>
    <div id="outcome"></div>
    <label for="key">API key · Save privately</label>
    <div class="field"><input id="key" readonly spellcheck="false" autocomplete="off"><button data-copy="key">Copy</button></div>
    <label for="endpoint">Solana RPC URL</label>
    <div class="field"><input id="endpoint" readonly spellcheck="false"><button data-copy="endpoint">Copy</button></div>
    <div class="samples"><button data-copy="rpc">RPC cURL</button><button data-copy="ai">Qwen cURL</button><button data-copy="base">Base URL</button></div>
    <textarea id="manual" aria-label="Select and copy" readonly hidden></textarea>
    <span class="caption" id="expiry"></span>
    ${paid ? '<a class="primary" href="https://aichat.fyi/?connect=1" target="_blank" rel="noopener noreferrer">Use key in AI Chat ↗</a>' : ""}
    ${paid ? '<a id="explorer" class="alt" rel="noreferrer" hidden>View transaction ↗</a>' : '<a class="primary" href="/pricing" id="upgrade">Get a paid key for $1 &nbsp;→</a>'}
  </div>
  <noscript>Enable JavaScript or follow the <a href="/llms.txt">API quickstart</a>.</noscript>
</section>
</main>
<section class="details">
  <div><h2>14-chain RPC</h2>Solana, Base, Ethereum and <a href="/?lens=dev">11 more</a>. Use a plain URL with your current client.</div>
  <div><h2>Qwen on aichat.fyi</h2>Free up to 512 tokens. Paid text up to 4,096 in 512-token steps. Other providers bill separately.</div>
  <div><h2>Pay per call</h2>Use <a href="/.well-known/x402.json">x402</a> without a prepaid key or get a pack via <a href="/openapi.json">/api/mpp/pack</a>.</div>
</section>
<footer><a href="/llms.txt">API guide</a><a href="/?lens=agent">MCP</a><a href="${links.cursorUrl}">Add to Cursor</a><a href="${links.vscodeUrl}">Add to VS Code</a><a href="/?lens=arena">Arena</a><a href="/privacy">Privacy</a></footer>
<script>(() => {
  "use strict";
  const config = ${scriptData(config)};
  ${sharedScript}
  ${paid ? checkoutScript : trialScript}
})();</script><a data-humanchat-card="1" href="https://humanchat.fyi" target="_blank" rel="noopener" style="position:relative;z-index:2;display:block;width:min(300px,calc(100vw - 32px));box-sizing:border-box;margin:16px auto;padding:11px 14px;border-radius:14px;background:#0b1118;border:1px solid rgba(125,255,180,.45);color:#ffffff;text-decoration:none;font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.35;box-shadow:0 8px 28px rgba(0,0,0,.42);text-align:left;align-self:center;flex-shrink:0;"><span style="display:block;font-size:14px;font-weight:800;letter-spacing:.02em;color:#52ffa8;">humanchat</span><span style="display:block;font-size:12px;font-weight:500;color:#dbe7f3;margin-top:3px;">Humans chat with humans. Every human here was vouched for.</span></a></body></html>`;
  return new Response(request.method === "HEAD" ? null : html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "vary": "Accept",
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  }});
}

const sharedScript = String.raw`
  const $ = id => document.getElementById(id);
  const fmt = n => Number(n).toLocaleString("en-US");
  const note = (text, error=false) => {
    $("notice").textContent = text;
    $("notice").classList.toggle("error",error);
  };
  const slot = {jsonrpc:"2.0",id:1,method:"getSlot",params:[]};
  const example = {model:"aichat/auto",messages:[{role:"user",content:"Explain a Solana slot in one sentence."}],max_tokens:512};
  const copies = {};
  function showKey(data, trial) {
    const url = new URL(data.rpcUrl || data.sessionUrl);
    const token = url.pathname.split("/")[2];
    if (url.origin !== "https://holosol.xyz" || !/^hs_[A-Za-z0-9_-]{8,80}$/.test(token) || url.pathname !== "/s/"+token) throw new Error("Invalid key response");
    const rpc = "https://holosol.xyz/s/" + token;
    const json = " -H 'Content-Type: application/json' -d '";
    example.max_tokens = trial ? 512 : 2048;
    Object.assign(copies, {key:token,endpoint:rpc,base:rpc+"/evm/base",
      rpc:"curl -sS "+rpc+json+JSON.stringify(slot)+"'",
      ai:"curl -sS https://aichat.fyi/v1/chat/completions -H 'X-Holosol-Session: "+token+"'"+json+JSON.stringify(example)+"'"});
    $("key").value = token;
    $("endpoint").value = rpc;
    $("balance").textContent = fmt(data.creditsRemaining ?? data.creditsGranted ?? data.creditsMinted)+" credits";
    $("expiry").textContent = trial ? "Expires "+new Date(data.expiresAt).toLocaleString() : "Save this key before leaving. Expires after "+config.ttl+" days of inactivity.";
    $("result-label").textContent = trial ? "Trial key ready" : "Payment verified";
    $(trial ? "trial" : "holosol-key-form").hidden = true;
    $("result").hidden = false;
    note("");
    return token;
  }
  document.querySelectorAll("[data-copy]").forEach(button=>button.onclick=async()=>{
    const text=copies[button.dataset.copy];
    if(!text) return;
    const label=button.dataset.label || button.textContent;
    button.dataset.label=label;
    try {
      await navigator.clipboard.writeText(text);
      $("manual").hidden=true;
      button.textContent="Copied ✓";
    } catch {
      $("manual").value=text; $("manual").hidden=false; $("manual").select();
      button.textContent="Select & copy";
    }
    setTimeout(()=>{button.textContent=label},1600);
  });
  fetch("/health",{cache:"no-store",signal:AbortSignal.timeout(4500)}).then(r=>r.json()).then(j=>{
    const h=j.heliusEdge;
    if(j.status==="ok" && h && h.healthy && h.slot>0) {
      $("status").className="mint"; $("status").textContent="● Slot "+fmt(h.slot);
    } else if(j.status==="degraded") $("status").textContent="RPC degraded";
  }).catch(()=>{});
`;

const trialScript = String.raw`
  const run=$("claim-trial-key-btn");
  run.onclick=async()=>{
    run.disabled=true;
    run.textContent="Getting your key…";
    note("");
    let token;
    try {
      const r=await fetch("/api/trial-key",{method:"POST",signal:AbortSignal.timeout(10000)});
      const j=await r.json();
      if(!r.ok || !j.ok) {
        note(r.status===429 ? "Trial unavailable on this network. Try later or get a $1 key." : j.error || "Could not get a key. Try again.",true);
        return;
      }
      token=showKey(j,true);
      if(j.creditsRemaining<2) {note("Trial balance too low for another standard read.",true); return;}
      $("outcome").textContent="Running getSlot…";
      const start=performance.now();
      const response=await fetch("/rpc",{method:"POST",headers:{"content-type":"application/json","X-Holosol-Session":token,"X-Holosol-Preview":"1"},body:JSON.stringify(slot),signal:AbortSignal.timeout(12000)});
      const result=await response.json();
      const left=response.headers.get("x-holosol-trial-credits-remaining");
      if(left!==null && /^\d+$/.test(left)) $("balance").textContent=fmt(left)+" credits left";
      if(!response.ok || result.error || !Number.isSafeInteger(result.result) || result.result<=0) throw new Error("RPC unavailable");
      $("outcome").textContent="Slot "+fmt(result.result)+" · "+Math.round(performance.now()-start)+" ms";
    } catch {
      if(token) $("outcome").textContent="Preview unavailable. Copy the RPC command to try your key.";
      else note("Could not issue a key. Please retry.",true);
    } finally {
      run.disabled=false;
      run.textContent="Run a free call →";
    }
  };
`;

const styles = `
*{box-sizing:border-box}
:root{color-scheme:dark;--ink:#f1f6f8;--dim:#abbbc6;--mint:#69f7c3;--line:#27363d;--mono:ui-monospace,SFMono-Regular,Consolas,monospace}
body{margin:0 auto;width:min(1500px,94%);background:radial-gradient(ellipse at 67% 17%,#10262270,transparent 57%),#080d10;color:var(--ink);font:16px/1.5 system-ui,-apple-system,sans-serif}
header,nav,.brand,footer,.row,.field,.samples,#packs,.kicker{display:flex;align-items:center}
header,footer,.row{justify-content:space-between}
header{height:84px;border-bottom:1px solid var(--line)}
a,button{color:inherit;cursor:pointer;text-decoration:none}
a:hover,button:hover{color:var(--mint)}
a:focus-visible,button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--mint);outline-offset:2px}
nav,footer{gap:28px;font-size:14px;color:var(--dim)}
.brand{font-weight:760;font-size:23px;letter-spacing:-1px;gap:9px}
nav a:last-child,.mint,em,p a,#benefit a,.details a{color:var(--mint)}
main{display:grid;grid-template-columns:1.08fr .92fr;gap:clamp(28px,5vw,88px);align-items:center;padding:clamp(44px,9vh,112px) 0}
.kicker,.tag,.terminal,label,#outcome{font:12px/1.5 var(--mono)}
.kicker{letter-spacing:.1em;text-transform:uppercase;color:var(--mint);gap:9px}
i{width:17px;height:2px;background:currentColor}
h1{font-size:clamp(52px,5.5vw,98px);line-height:1.03;letter-spacing:-.048em;margin:22px 0 24px;font-weight:660}
em{font-style:normal}
p{font-size:clamp(17px,1.35vw,22px);color:#c7d3da;max-width:500px;margin:0 0 22px}
#benefit,.details{font-size:15px;color:var(--dim)}
#benefit a{font-weight:600;border-bottom:1px solid #69f7c355}
#benefit a:hover{border-color:var(--mint)}
.panel,dialog{background:linear-gradient(133deg,#122126 0%,#0d141a 75%);border:1px solid #30454b;border-radius:20px;padding:clamp(22px,2.3vw,36px);box-shadow:0 24px 70px #0004,inset 0 1px 0 #ffffff0d;min-width:0}
.row{gap:8px}
.row b{font-size:clamp(34px,3vw,48px);font-weight:650;letter-spacing:-.035em;line-height:1.05}
.tag{background:#11352c;color:var(--mint);padding:5px 10px;border-radius:6px;white-space:nowrap}
.caption,.mut,label,#wallet-disclosure{color:var(--dim);font-size:13px}
.center{text-align:center}
.terminal{margin:22px 0 0;background:#060e12;border:1px solid var(--line);border-radius:11px;padding:14px 18px;color:var(--dim)}
.terminal .row{padding-bottom:11px;border-bottom:1px solid var(--line)}
.terminal code{display:block;margin-top:11px;color:var(--ink);font-size:13px;line-height:1.55}
button,.primary,input,textarea{font:inherit;background:#0a1318;border:1px solid #384952;border-radius:9px;padding:10px 12px}
button:disabled{cursor:wait;opacity:.72}
.primary{display:block;width:100%;text-align:center;margin:22px 0 10px;font-weight:700;background:var(--mint);color:#061d17;border:0;padding:16px;font-size:16px;transition:background .12s ease,transform .06s ease}
.primary:hover{color:#061d17;background:#96ffdb}
button:active,.primary:active{transform:translateY(1px)}
.alt{display:block;background:none;text-align:center;border:0;margin:8px auto 0;color:var(--mint);padding:10px 12px;min-height:44px;font-size:14px}
#packs,.samples{gap:8px;margin:20px 0}
#packs button,.samples button{flex:1;white-space:nowrap;padding:12px 4px;font-weight:630}
#packs button{transition:border-color .1s ease,background .1s ease,color .1s ease}
#packs [aria-pressed=true]{background:#10352a;color:var(--mint);border-color:var(--mint);box-shadow:0 0 12px #69f7c326}
#notice:not(:empty){padding:14px 0 4px;font-size:14px;overflow-wrap:anywhere}
.error{color:#ffb3a9}
#outcome{color:var(--ink);font-size:14px;margin-top:10px}
label{display:block;margin:14px 0 5px}
.field,.samples{font-size:13px;gap:6px}
input{min-width:0;flex:1;font:13px var(--mono);padding:12px;color:var(--ink)}
textarea{width:100%;min-height:110px;font-size:13px}
#wallet-disclosure{margin-top:12px;overflow-wrap:anywhere}
#retry{margin-top:12px;color:var(--mint)}
dialog{width:min(380px,95%);color:var(--ink)}
dialog::backdrop{background:#000a}
#wallet-list button{width:100%;margin-top:10px}
.details{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;padding:26px 0 30px;border-top:1px solid var(--line);border-bottom:0}
.details>div{background:linear-gradient(140deg,#0e1a20 0%,#0b1116 80%);border:1px solid var(--line);border-radius:14px;padding:18px 20px;line-height:1.55}
h2{font-size:17px;margin:0 0 7px;color:var(--ink);letter-spacing:-.01em}
.details a{border-bottom:1px solid #69f7c344}
footer{border-top:1px solid var(--line);justify-content:flex-start;padding:22px 0 30px;flex-wrap:wrap;gap:24px}
footer a:last-child{margin-left:auto}
[hidden]{display:none!important}
@media(max-width:1100px){
main{gap:36px}
h1{font-size:clamp(46px,5.8vw,78px)}
}
@media(max-width:800px){
body{max-width:560px}header{height:66px}nav,footer{font-size:13px;gap:14px}
.brand{font-size:20px;gap:4px}.brand svg{width:25px}
main,.details{grid-template-columns:minmax(0,1fr);gap:22px;padding:28px 0}h1{font-size:clamp(42px,10.7vw,56px);margin:12px 0}p{margin-bottom:9px;font-size:16px}
#benefit,.details{font-size:14px}
.panel{padding:19px}.row b{font-size:30px}
.terminal{margin-top:14px;padding:11px 14px}.terminal code{display:none}.terminal .row{padding:0;border:0}.terminal .row>span:first-child:after{content:" · getSlot"}
.primary{margin-top:15px}.caption,.tag{font-size:12px}
.details{gap:10px;padding:18px 0 22px}
.details>div{padding:14px 16px;border-radius:12px}
footer{padding:18px 0 22px;gap:16px}
}
@media(max-width:430px){#status{display:none}.samples{font-size:12px}.panel{padding:16px}.row{flex-wrap:wrap}.tag{padding:4px 6px}}
`;
