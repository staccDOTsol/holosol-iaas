// Browser-only wallet discovery. Only a user action may request a signature.
export const checkoutScript = String.raw`
  function b64ToU8(b64){
    var bin = atob(b64), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function u8ToB58(bytes){
    var A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    var d = [0];
    for (var i = 0; i < bytes.length; i++) {
      var c = bytes[i];
      for (var j = 0; j < d.length; j++) { c += d[j] << 8; d[j] = c % 58; c = (c / 58) | 0; }
      while (c > 0) { d.push(c % 58); c = (c / 58) | 0; }
    }
    var out = "";
    for (var k = 0; k < bytes.length && bytes[k] === 0; k++) out += "1";
    for (var m = d.length - 1; m >= 0; m--) out += A[d[m]];
    return out;
  }

  var stdSolWallets = [];
  var eip6963Wallets = [];


  function registerStdWallet(w){
    if (!w || !w.name || !w.features) return;
    if (!w.features["standard:connect"] || !w.features["solana:signAndSendTransaction"]) return;
    var key = String(w.name).toLowerCase();
    for (var i = 0; i < stdSolWallets.length; i++) {
      if (String(stdSolWallets[i].name).toLowerCase() === key) return;
    }
    stdSolWallets.push(w);
  }
  try {
    if (Array.isArray(navigator.wallets)) {
      for (var wi = 0; wi < navigator.wallets.length; wi++) registerStdWallet(navigator.wallets[wi]);
    }
    window.addEventListener("wallet-standard:register-wallet", function(ev){
      if (ev && typeof ev.detail === "function") {
        try { ev.detail({ register: function(){ for (var a = 0; a < arguments.length; a++) registerStdWallet(arguments[a]); } }); } catch (_) {}
      }
    });
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", {
      detail: { register: function(){ for (var a = 0; a < arguments.length; a++) registerStdWallet(arguments[a]); } }
    }));
  } catch (_) {}

  function registerEip6963(detail){
    if (!detail || !detail.info || !detail.provider) return;
    var id = String(detail.info.rdns || detail.info.name || "").toLowerCase();
    if (!id) return;
    for (var i = 0; i < eip6963Wallets.length; i++) {
      if (eip6963Wallets[i].id === id) return;
    }
    eip6963Wallets.push({
      id: id,
      kind: "evm",
      name: String(detail.info.name || id),
      icon: typeof detail.info.icon === "string" ? detail.info.icon : "",
      provider: detail.provider
    });
  }
  try {
    window.addEventListener("eip6963:announceProvider", function(ev){ if (ev && ev.detail) registerEip6963(ev.detail); });
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  } catch (_) {}

  function discoverSolanaWallets(){
    var out = [];
    var seenNames = {};
    var seenRefs = [];
    function addSol(entry){
      var key = String(entry.name || "").trim().toLowerCase();
      if (!key || seenNames[key]) return;
      if (entry.provider && seenRefs.indexOf(entry.provider) !== -1) return;
      seenNames[key] = true;
      if (entry.provider) seenRefs.push(entry.provider);
      out.push(entry);
    }
    for (var i = 0; i < stdSolWallets.length; i++) {
      var sw = stdSolWallets[i];
      addSol({ id: "std:" + String(sw.name).toLowerCase(), kind: "solana", isStandard: true, name: String(sw.name), icon: typeof sw.icon === "string" ? sw.icon : "", wallet: sw, provider: sw });
    }
    var legacy = [
      { name: "Backpack", prov: window.backpack && window.backpack.solana ? window.backpack.solana : (window.xnft && window.xnft.solana ? window.xnft.solana : null) },
      { name: "Brave Wallet", prov: window.braveSolana || null },
      { name: "Coinbase Wallet", prov: window.coinbaseSolana || null },
      { name: "Glow", prov: window.glowSolana || null },
      { name: "OKX Wallet", prov: window.okxwallet && window.okxwallet.solana ? window.okxwallet.solana : null },
      { name: "Phantom", prov: window.phantom && window.phantom.solana ? window.phantom.solana : null },
      { name: "Solflare", prov: window.solflare || null }
    ];
    for (var j = 0; j < legacy.length; j++) {
      if (legacy[j].prov && typeof legacy[j].prov.connect === "function") {
        addSol({ id: "sol:" + legacy[j].name.toLowerCase(), kind: "solana", isStandard: false, name: legacy[j].name, icon: "", provider: legacy[j].prov });
      }
    }
    if (window.solana && typeof window.solana.connect === "function" && seenRefs.indexOf(window.solana) === -1) {
      var gName = window.solana.isBackpack ? "Backpack" : window.solana.isSolflare ? "Solflare" : window.solana.isBraveWallet ? "Brave Wallet" : window.solana.isCoinbaseWallet ? "Coinbase Wallet" : window.solana.isPhantom ? "Phantom" : "Solana Wallet";
      addSol({ id: "sol:" + gName.toLowerCase(), kind: "solana", isStandard: false, name: gName, icon: "", provider: window.solana });
    }
    return out;
  }

  function discoverEvmWallets(){
    var out = eip6963Wallets.slice();
    var seenRefs = out.map(function(x){ return x.provider; });
    var seenNames = {};
    for (var i = 0; i < out.length; i++) seenNames[out[i].name.toLowerCase()] = true;
    var eth = window.ethereum;
    var list = eth && Array.isArray(eth.providers) && eth.providers.length ? eth.providers : (eth ? [eth] : []);
    for (var j = 0; j < list.length; j++) {
      var p = list[j];
      if (!p || typeof p.request !== "function" || seenRefs.indexOf(p) !== -1) continue;
      var nm = p.isRabby ? "Rabby Wallet" : p.isCoinbaseWallet ? "Coinbase Wallet" : p.isBraveWallet ? "Brave Wallet" : p.isBackpack ? "Backpack EVM" : p.isOkxWallet ? "OKX Wallet" : p.isRainbow ? "Rainbow" : p.isPhantom ? "Phantom EVM" : p.isMetaMask ? "MetaMask" : "EVM Wallet";
      if (seenNames[nm.toLowerCase()]) continue;
      seenNames[nm.toLowerCase()] = true;
      seenRefs.push(p);
      out.push({ id: "evm:" + nm.toLowerCase(), kind: "evm", name: nm, icon: "", provider: p });
    }
    return out;
  }

  function encodeErc20Transfer(toAddr, amountMicro){
    var cleanTo = String(toAddr || "").replace(/^0x/i, "").toLowerCase();
    while (cleanTo.length < 64) cleanTo = "0" + cleanTo;
    var amtHex = BigInt(Math.round(Number(amountMicro || 0))).toString(16);
    while (amtHex.length < 64) amtHex = "0" + amtHex;
    return "0xa9059cbb" + cleanTo + amtHex;
  }

  const form=$("holosol-key-form");
  const args=new URLSearchParams(location.search);
  const card=$("buy-stripe-key-btn"), wallet=$("buy-usdc-key-btn");
  let useWallet=args.get("method")==="usdc";
  let pack=config.packs.find(p=>p.id===args.get("pack")) || config.packs[0];
  let busy=false;
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  function lock(value) {
    busy=value;
    form.querySelectorAll("button").forEach(el=>el.disabled=value);
  }
  function render(){
    const price=useWallet?config.usdc.find(p=>p.id===pack.id):pack;
    const count=fmt(Math.floor(price.credits/2));
    $("amount").textContent=useWallet ? price.usd+" USDC" : "$"+price.usd;
    $("credits").textContent=(useWallet?"Est. ":"")+fmt(price.credits)+" credits · "+count+" standard calls";
    $("heading").replaceChildren((useWallet?"~":"")+count+" calls.",document.createElement("br"));
    const cost=document.createElement("em");
    cost.textContent=useWallet?price.usd+" USDC.":price.usd===1?"One dollar.":"$"+price.usd+".";
    $("heading").append(cost);
    card.hidden=useWallet;
    wallet.hidden=!useWallet;
    $("stripe-note").hidden=useWallet;
    $("wallet-disclosure").hidden=!useWallet;
    $("wallet-disclosure").textContent="Sign one transfer to Holosol. Solana "+config.sol.slice(0,7)+"…"+config.sol.slice(-4)+" (USDC account "+config.ata.slice(0,6)+"…"+config.ata.slice(-4)+") or Base "+config.base.slice(0,6)+"…"+config.base.slice(-4)+". Network fee in SOL or ETH. No swap, slippage or new account rent. Credits priced at confirmation.";
    card.textContent="Pay $"+pack.usd+" by card →";
    wallet.textContent="Pay "+pack.usd+" USDC →";
    $("switch").textContent=useWallet?"Use a card instead":"Use USDC on Solana or Base";
    form.querySelectorAll("[data-pack-usd]").forEach(b=>b.setAttribute("aria-pressed",String(Number(b.dataset.packUsd)===pack.usd)));
  }
  $("switch").onclick=()=>{if(!busy){useWallet=!useWallet;note("");render()}};
  form.querySelectorAll("[data-pack-usd]").forEach(b=>b.onclick=()=>{
    if(!busy){pack=config.packs.find(p=>p.usd===Number(b.dataset.packUsd));note("");render()}
  });
  const checkout=async id=>{
    const r=await fetch("/api/stripe/checkout",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({packId:id}),signal:AbortSignal.timeout(15000)});
    const j=await r.json();
    if(!r.ok || !j.url || new URL(j.url).origin!=="https://checkout.stripe.com") throw new Error(r.status===429?"Too many checkouts. Please retry later.":"Card checkout unavailable. Retry or pay in USDC.");
    return j;
  };
  // A reply is a key only if it agrees with itself and with this payment.
  const count=n=>Number.isSafeInteger(n) && n>=0;
  function issued(res,data,stripe,id) {
    if(!res.ok || !data || data.ok!==true || typeof data.rpcUrl!=="string") return false;
    const token=data.rpcUrl.slice("https://holosol.xyz/s/".length);
    const granted=data.creditsGranted ?? data.creditsMinted;
    return data.rpcUrl==="https://holosol.xyz/s/"+token && /^hs_[A-Za-z0-9_-]{8,80}$/.test(token) &&
      (data.sessionToken===undefined || data.sessionToken===token) &&
      count(granted) && granted>0 && count(data.creditsRemaining) &&
      (!stripe || data.stripeSessionId===id);
  }
  // Kept until the key is on screen. Only this browser can collect the key again.
  const PENDING="holosol:claim";
  const pending=()=>{try{return JSON.parse(localStorage.getItem(PENDING))}catch{return null}};
  const forget=()=>{try{localStorage.removeItem(PENDING)}catch{}};
  let unsaved=null;
  function claimFor(chain,id) {
    let p=unsaved?.id===id?unsaved:pending();
    if(p?.id!==id || !p.secret) {
      p={chain,id,at:Date.now(),secret:Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("")};
      try{localStorage.setItem(PENDING,JSON.stringify(p))}catch{}
    }
    return unsaved=p;
  }
  async function claim(chain,id) {
    const stripe=chain==="stripe";
    const mine=stripe?null:claimFor(chain,id);
    lock(true);
    form.hidden=true;
    $("retry").hidden=true;
    $("heading").textContent="Checking payment";
    $("summary").textContent="Keep this page open to receive your API key.";
    $("benefit").hidden=true;
    for(let i=0;i<8;i++){
      note("Checking "+(stripe?"Stripe":chain)+" confirmation · "+(i+1)+"/8");
      try {
        const res=stripe
          ? await fetch("/api/stripe/claim?session_id="+encodeURIComponent(id),{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(12000)})
          : await fetch("/x402/claim",{method:"POST",headers:{"content-type":"application/json"},
            body:JSON.stringify({chain,claimSecret:mine.secret,...(chain==="base"?{txHash:id}:{txSig:id})}),signal:AbortSignal.timeout(12000)});
        const data=await res.json();
        if(issued(res,data,stripe,id)) {
          showKey(data,false);
          if(stripe) history.replaceState(null,"",location.pathname);
          else {
            forget();
            $("explorer").href=(chain==="base"?"https://basescan.org/tx/":"https://solscan.io/tx/")+encodeURIComponent(id);
            $("explorer").hidden=false;
          }
          $("heading").textContent="Your key is ready.";
          $("summary").textContent="Use the same key for RPC and hosted Qwen at aichat.fyi.";
          $("outcome").textContent=fmt(data.creditsGranted ?? data.creditsMinted ?? data.creditsRemaining)+" credits issued";
          return;
        }
        if(stripe && data?.code==="RECEIPT_UNREADABLE") {
          $("heading").textContent="Payment found";
          $("summary").textContent="Do not pay again. This receipt needs support.";
          note("Keep your Stripe receipt as proof of payment.",true);
          return;
        }
        if(!(stripe ? res.status===402 && data.paymentStatus==="unpaid" || res.status>=500 : res.status>=500 || data?.code==="REPLAY_IN_FLIGHT" || res.status===404 || /not yet confirmed|blocktime|not found/i.test(data.error || ""))) {
          // Only a definite refusal ends the claim. A garbled reply may hide a paid key.
          if(!stripe && res.status>=400 && res.status!==429) forget();
          break;
        }
        if(!stripe && res.status===404 && Date.now()-mine.at>3600000) forget();
      } catch {
        // Asking again is free and returns the same key.
      }
      if(i<7) await delay(2000);
    }
    $("heading").textContent="Payment unconfirmed";
    $("summary").textContent="Do not pay again. Check the same payment.";
    note(stripe?"Keep your Stripe receipt. This link still works.":"Save this transaction ID: "+id,true);
    $("retry").hidden=false;
    $("retry").focus();
    $("retry").onclick=()=>claim(chain,id);
  }
  async function pay(w) {
    if(busy) return;
    lock(true);
    wallet.textContent="Connecting "+w.name+"…";
    const usd=pack.usd;
    try {
      if(w.kind==="evm"){
        const [from]=await w.provider.request({method:"eth_requestAccounts"});
        if(!from) throw new Error("No account selected.");
        if(Number(await w.provider.request({method:"eth_chainId"}))!==8453){
          await w.provider.request({method:"wallet_switchEthereumChain",params:[{chainId:"0x2105"}]});
        }
        if(Number(await w.provider.request({method:"eth_chainId"}))!==8453) throw new Error("Please select Base in your wallet.");
        wallet.textContent="Approve "+usd+" USDC on Base";
        const hash=await w.provider.request({method:"eth_sendTransaction",params:[{from,to:config.baseUsdc,value:"0x0",data:encodeErc20Transfer(config.base,usd*1000000)}]});
        if(!hash) throw new Error("Missing transaction hash.");
        return claim("base",hash);
      }
      const connected=w.isStandard?await w.wallet.features["standard:connect"].connect():await w.provider.connect();
      const account=w.isStandard?(connected.accounts?.[0] || w.wallet.accounts?.[0]):null;
      const address=w.isStandard?account?.address:(connected?.publicKey || w.provider.publicKey)?.toString();
      if(!address) throw new Error("No Solana account selected.");
      wallet.textContent="Preparing "+usd+" USDC on Solana";
      const res=await fetch("/api/actions/holosol-unlock?asset=usdc&usd="+usd,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({account:address}),signal:AbortSignal.timeout(15000)});
      const data=await res.json();
      if(!res.ok || !data.transaction) throw new Error("Solana transfer unavailable.");
      const bytes=b64ToU8(data.transaction);
      wallet.textContent="Approve "+usd+" USDC on Solana";
      let sig;
      if(w.isStandard){
        const signed=await w.wallet.features["solana:signAndSendTransaction"].signAndSendTransaction({transaction:bytes,account,chain:"solana:mainnet"});
        sig=(Array.isArray(signed)?signed[0]:signed)?.signature;
      } else {
        const w3=await import("https://esm.sh/@solana/web3.js@1.98.0");
        const sent=await w.provider.signAndSendTransaction(w3.VersionedTransaction.deserialize(bytes));
        sig=typeof sent==="string"?sent:sent?.signature;
      }
      if(!sig) throw new Error("Missing signature.");
      return claim("solana",typeof sig==="string"?sig:u8ToB58(sig));
    } catch(e) {
      lock(false);render();
      note(e?.code===4001?"Wallet request canceled.":"Could not confirm the transfer. Check your wallet before retrying.",true);
    }
  }
  $("close").onclick=()=>$("wallet").close();
  form.onsubmit=async event=>{
    event.preventDefault();
    if(busy) return;
    note("");
    if(useWallet){
      const wallets=discoverSolanaWallets().concat(discoverEvmWallets());
      if(!wallets.length) {note("Open in a Solana or Base wallet browser, or use a card.",true);return}
      if(wallets.length===1) return pay(wallets[0]);
      $("wallet-list").replaceChildren(...wallets.map(w=>{
        const item=document.createElement("button");
        item.textContent=w.name+" · "+(w.kind==="evm"?"Base":"Solana");
        item.onclick=()=>{$("wallet").close();pay(w)};
        return item;
      }));
      $("wallet").showModal();
      return;
    }
    lock(true);card.textContent="Opening Stripe…";
    try {location.assign((await checkout(pack.id)).url)}
    catch(e) {lock(false);render();note(e.message || "Could not open Stripe.",true)}
  };
  window.addEventListener("pageshow",e=>{if(e.persisted && !form.hidden){lock(false);render()}});
  render();
  if(args.get("canceled")==="1") note("Checkout canceled. No key was issued.");
  const sid=args.get("session_id");
  const left=pending();
  if(!args.has("session_id") && left && (left.chain==="solana" || left.chain==="base") && typeof left.id==="string" && left.secret) claim(left.chain,left.id);
  if(args.has("session_id")) {
    if(args.getAll("session_id").length===1 && /^cs_(live|test)_[A-Za-z0-9_]{8,140}$/.test(sid)) claim("stripe",sid);
    else {
      // Someone returning from Stripe may have paid. Never show them a fresh checkout.
      form.hidden=true;
      $("benefit").hidden=true;
      $("heading").textContent="Return link incomplete";
      $("summary").textContent="Do not pay again. Reopen the full link from Stripe.";
      note("Keep your Stripe receipt.",true);
    }
  }
  const mc=document.modelContext || navigator.modelContext;
  if(mc && typeof mc.registerTool==="function"){
    mc.registerTool({name:"holosol_get_pricing",description:"Get current API key prices.",inputSchema:{type:"object",properties:{}},
      execute:async()=>({content:[{type:"text",text:JSON.stringify(config.packs)}]})});
    mc.registerTool({name:"holosol_create_stripe_checkout",description:"Open a one-time Stripe checkout for RPC and Qwen credits. User completes payment at Stripe.",
      inputSchema:{type:"object",properties:{packId:{type:"string",enum:config.packs.map(p=>p.id)}},required:["packId"]},
      execute:async args=>({content:[{type:"text",text:(await checkout(args.packId)).url}]})});
  }
`;
