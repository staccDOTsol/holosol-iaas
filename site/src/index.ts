interface Env {
  RPC_ORIGIN: string;
  NOFLOWERS_CA: string;
  ELYSIUM_RPC: string;
  TREASURY_SOL: string;
  REPO_AGAVE: string;
  REPO_IAAS: string;
}

function wellKnownX402(env: Env) {
  return {
    x402Version: 2,
    brand: "Holosol",
    site: "https://holosol.xyz",
    rpcEndpoint: `${env.RPC_ORIGIN}/`,
    wsEndpoint: `${env.RPC_ORIGIN.replace("https://", "wss://")}/ws`,
    grpcEndpoint: "grpc.holosol.xyz:443",
    browserDropInScript: `${env.RPC_ORIGIN}/x402.js`,
    dedicatedNodeDeployEndpoint: `${env.RPC_ORIGIN}/x402/nodes`,
    source: {
      validatorFork: env.REPO_AGAVE,
      iaasStack: env.REPO_IAAS,
    },
    acceptedRails: [
      {
        scheme: "batch-settlement",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        symbol: "USDC",
        notes: "Zero-gas 175-byte Ed25519 monotonic vouchers verified in ~25us, swept on-chain via holo-escrow.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        symbol: "USDC",
        notes: "1 tx mints 200,000 credits ($1). Local Holosol node co-signs feePayer so 0-SOL agents work.",
      },
      {
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        asset: "So11111111111111111111111111111111111111112",
        symbol: "SOL",
        payTo: env.TREASURY_SOL,
        notes: "Direct SOL top-up OR 50,000-lamport sendTransaction piggyback tip (80% user / 20% ?app= dApp kickback).",
      },
      {
        scheme: "exact",
        network: "eip155:99901",
        asset: env.NOFLOWERS_CA,
        symbol: "NOFLOWERS",
        rpcUrl: env.ELYSIUM_RPC,
        notes: "Immutable ERC-20 on Elysium (99901 / Montra Markets). Direct transfer receipt verified on-chain.",
      },
    ],
  };
}

function renderHtml(env: Env): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Holosol — x402 v2 Solana RPC &amp; 1-Click Dedicated Bare Metal</title>
<meta name="description" content="Open x402 v2 Solana RPC, WebSockets, Agave v5 scan indexer, E8-LZ4 archive, and 1-click Cherry bare metal. Pay in Solana USDC, SOL, or NOFLOWERS (Elysium 99901)." />
<style>
  :root { --bg:#07080b; --card:#10131a; --line:#222836; --fg:#e8edf7; --mut:#8b95ab; --acc:#52ffa8; --acc2:#6ea8fe; --warn:#ffd166; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.55 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; }
  .wrap { max-width:960px; margin:0 auto; padding:40px 20px 80px; }
  h1 { font-size:32px; margin:0 0 8px; letter-spacing:-0.02em; }
  h2 { font-size:18px; margin:36px 0 12px; color:var(--acc); text-transform:uppercase; letter-spacing:0.06em; }
  p { color:var(--mut); margin:0 0 14px; }
  a { color:var(--acc2); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .badge { display:inline-block; padding:3px 9px; border:1px solid var(--acc); color:var(--acc); border-radius:999px; font-size:12px; margin-bottom:14px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:14px; margin:18px 0; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; }
  .card b { color:var(--fg); display:block; margin-bottom:6px; }
  pre { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:14px; overflow-x:auto; color:#d8e6ff; font-size:13px; }
  table { width:100%; border-collapse:collapse; margin:12px 0; font-size:13px; }
  th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--line); }
  th { color:var(--mut); font-weight:600; }
  .hi { color:var(--acc); font-weight:700; }
  .btn { display:inline-block; background:var(--acc); color:#05130c; font-weight:700; padding:9px 14px; border-radius:7px; margin-right:8px; margin-top:6px; cursor:pointer; border:0; font-family:inherit; }
  .btn.sec { background:transparent; color:var(--fg); border:1px solid var(--line); }
  .viz { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px; margin:18px 0; }
  .viz-top { display:flex; flex-wrap:wrap; gap:14px; justify-content:space-between; align-items:baseline; margin-bottom:14px; }
  .kpi-row { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:10px; margin:14px 0 18px; }
  .kpi { background:#0b0d13; border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
  .kpi .lbl { font-size:11px; color:var(--mut); text-transform:uppercase; }
  .kpi .val { font-size:20px; font-weight:700; margin-top:2px; }
  .bar-row { margin:11px 0; }
  .bar-meta { display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px; }
  .track { height:24px; background:#090b10; border:1px solid var(--line); border-radius:6px; overflow:hidden; position:relative; }
  .fill-bad { height:100%; background:linear-gradient(90deg,#e05353,#ff8a4c); }
  .fill-ok { height:100%; background:var(--acc); min-width:3px; }
  .fill-util { height:100%; background:#0066b3; min-width:3px; }
  .slider-box { margin-top:16px; padding-top:14px; border-top:1px solid var(--line); }
  input[type=range] { width:100%; accent-color:var(--acc); }
  footer { margin-top:48px; padding-top:20px; border-top:1px solid var(--line); color:var(--mut); font-size:12px; }
</style>
</head>
<body>
<div class="wrap">
  <span class="badge">HOLOSOL · x402 v2 · SOLANA MAINNET + ELYSIUM 99901</span>
  <h1>holosol.xyz — zero-signup Solana RPC &amp; 1-click bare metal</h1>
  <p>Built on <a href="${env.REPO_AGAVE}">staccDOTsol/agave</a> (live mainnet + RPC proven in 32–64 GiB RAM, -81.4% gossip TX, 0.26 ms getSlot / 0.31 ms getAccountInfo). No accounts. No API dashboards. No forgotten Helius invoices.</p>
  <div>
    <a class="btn" href="/.well-known/x402.json">/.well-known/x402.json</a>
    <a class="btn sec" href="${env.REPO_IAAS}">GitHub: holosol-iaas</a>
    <a class="btn sec" href="https://noflowers.fyi">NOFLOWERS (noflowers.fyi)</a>
  </div>

  <h2>1. Drop-in dApp Delegation (Zero Helius Bill)</h2>
  <pre>&lt;!-- 1. Point any Solana SDK at https://rpc.holosol.xyz/?app=yourapp.xyz --&gt;
&lt;script src="https://rpc.holosol.xyz/x402.js" data-app="yourapp.xyz"&gt;&lt;/script&gt;</pre>
  <p>Or append a <b>50,000-lamport (~$0.007) piggyback tip</b> on user swaps to <code>${env.TREASURY_SOL}</code>: <b>80%</b> auto-credits the signer's portable wallet session (0 extra popups) and <b>20%</b> funds your <code>?app=</code> anonymous visitor pool.</p>

  <h2>2. Three Native x402 v2 Rails (Zero New Solana Coin)</h2>
  <div class="grid">
    <div class="card">
      <b>Solana USDC (0-SOL agents OK)</b>
      <p>1 <code>exact</code> tx ($1 &rarr; 200,000 credits) or zero-gas 25&micro;s <code>batch-settlement</code> Ed25519 vouchers. Local Holosol node co-signs <code>feePayer</code> &amp; settles directly.</p>
    </div>
    <div class="card">
      <b>Solana Native SOL</b>
      <p>Direct SOL <code>exact</code> top-ups, <code>holo-escrow</code> PDA voucher channels, or 80/20 <code>sendTransaction</code> swap tip piggybacks.</p>
    </div>
    <div class="card">
      <b>NOFLOWERS (Elysium 99901)</b>
      <p>Plain immutable ERC-20 <code>${env.NOFLOWERS_CA}</code> on Montra Markets (<code>${env.ELYSIUM_RPC}</code>). Direct transfer receipt &rarr; Solana RPC credits or dedicated metal.</p>
    </div>
  </div>

  <h2>3. Real Receipt: 1 Month on $49 Helius Dev vs Holosol x402</h2>
  <div class="viz">
    <div class="viz-top">
      <div><b style="color:var(--fg);font-size:16px;">Actual Mainnet Dashboard · Past 30 Days</b></div>
      <div style="font-size:12px;color:var(--warn);">5,740 requests (<code>websocketconnect</code>) · 100.000% success · 67.2ms avg (22ms min / 235ms max)</div>
    </div>

    <div class="kpi-row">
      <div class="kpi"><div class="lbl">Helius Dev Flat Bill</div><div class="val" style="color:#ff6b6b;">$49.00</div></div>
      <div class="kpi"><div class="lbl">Credits Actually Used</div><div class="val" style="color:var(--warn);">0.057%</div></div>
      <div class="kpi"><div class="lbl">Holosol x402 (Exact Same 5.74k)</div><div class="val hi">$0.14</div></div>
      <div class="kpi"><div class="lbl">Savings / Multiplier</div><div class="val hi">341&times; cheaper</div></div>
    </div>

    <div class="bar-row">
      <div class="bar-meta"><span><b>Helius Developer ($49/mo flat)</b> · $8.54 per 1,000 reqs · hard outage when unpaid</span><span style="color:#ff6b6b;font-weight:700;">$49.00 (100%)</span></div>
      <div class="track"><div class="fill-bad" style="width:100%"></div></div>
    </div>
    <div class="bar-row">
      <div class="bar-meta"><span><b>Holosol x402 Dynamic</b> · 5,740 WS opens &times; 5 cr &times; $0.000005/cr · never expires</span><span class="hi">$0.14 (0.29%)</span></div>
      <div class="track"><div class="fill-ok" style="width:0.29%"></div></div>
    </div>
    <div class="bar-row">
      <div class="bar-meta"><span><b>Holosol + 80/20 Swap Tip Piggyback</b> (<code>?app=torosol.fun</code>, ~100 user swaps @ 50k lamports)</span><span class="hi">$0.00 (net positive)</span></div>
      <div class="track"><div class="fill-ok" style="width:0.05%"></div></div>
    </div>

    <div class="bar-row" style="margin-top:16px;">
      <div class="bar-meta"><span><b>Monthly Subscription Waste</b> · 5,740 used out of 10,000,000 paid Helius Dev credits</span><span style="color:var(--warn);">99.943% unused</span></div>
      <div class="track"><div class="fill-util" style="width:0.15%"></div></div>
    </div>

    <div class="slider-box">
      <div class="bar-meta"><span><b>Compare your own monthly calls:</b> <span id="calc-reqs" class="hi">5,740</span> reqs/mo</span><span id="calc-out">Helius: <b>$49.00</b> &middot; Holosol x402: <b class="hi">$0.14</b></span></div>
      <input id="req-slider" type="range" min="3" max="8.3" step="0.05" value="3.76" />
    </div>
  </div>
  <script>
    (function(){
      var s = document.getElementById("req-slider"), rEl = document.getElementById("calc-reqs"), oEl = document.getElementById("calc-out");
      function upd(){
        var n = Math.round(Math.pow(10, parseFloat(s.value)));
        var helius = n <= 10e6 ? 49 : (n <= 100e6 ? 499 : (n <= 200e6 ? 999 : 999 + Math.ceil((n - 200e6)/1e6)*5));
        var holo = n * 0.0000075; // ~1.5 avg dynamic credits/call * $0.000005
        rEl.textContent = n.toLocaleString();
        oEl.innerHTML = 'Helius: <b style="color:#ff6b6b">$' + helius.toLocaleString() + '/mo</b> &middot; Holosol x402: <b class="hi">$' + (holo < 1 ? holo.toFixed(2) : Math.round(holo).toLocaleString()) + '</b>';
      }
      if (s) { s.addEventListener("input", upd); }
    })();
  </script>

  <h2>4. Side-by-Side Plans (Honest Numbers)</h2>
  <table>
    <thead><tr><th>Tier / Stack</th><th>Cost</th><th>Throughput / Quota</th><th>Agave v5 Scans + gRPC + Archive</th></tr></thead>
    <tbody>
      <tr><td>Helius Developer</td><td>$49/mo flat (breaks if unpaid)</td><td>50 RPS / 10M cr (5.74k real reqs/mo still costs $49)</td><td>No mainnet gRPC; 10x flat GPA/DAS credits; 67ms avg WS connect</td></tr>
      <tr><td>Helius Business / Pro</td><td>$499 / $999 mo</td><td>200 / 500 RPS (100M / 200M cr)</td><td>Shared multi-tenant, 10x flat GPA/DAS credits</td></tr>
      <tr><td>Helius Dedicated</td><td>~$2,900+ mo</td><td>Single-tenant node</td><td>Custom enterprise contract</td></tr>
      <tr><td>Triton One PAYG / Ded</td><td>$0.08/GB + $10/M / $3k+</td><td>Flexible burst / Dedicated</td><td>Yellowstone gRPC, high-4-fig dedicated</td></tr>
      <tr><td class="hi">Holosol Shared x402</td><td class="hi">Dynamic exec_us + bytes (~$0.03–$0.15 for 5.74k reqs, or $0 w/ 80/20 swap tips)</td><td class="hi">Cherry bare-metal 10G fleet (zero monthly subscription)</td><td class="hi">Fjall LSM (all 6 Agave v5 scans) + E8-LZ4 + SWQoS</td></tr>
      <tr><td class="hi">Holosol 1-Click Dedicated</td><td class="hi">~$299/mo via POST /x402/nodes</td><td class="hi">Isolated 64GB Cherry leaf</td><td class="hi">Public domain or private WireGuard + shared Planes 2–4</td></tr>
    </tbody>
  </table>

  <h2>5. AI Agent Cold-Start (Self-Describing 402)</h2>
  <pre>curl -i https://rpc.holosol.xyz/ \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[]}'
# -&gt; HTTP 402 + PAYMENT-REQUIRED (base64) + extensions.agentGuide (full E2E instructions)</pre>

  <footer>
    Holosol IaaS · <a href="${env.REPO_AGAVE}">staccDOTsol/agave</a> · <a href="${env.REPO_IAAS}">staccDOTsol/holosol-iaas</a> · NOFLOWERS CA: <code>${env.NOFLOWERS_CA}</code> (Elysium 99901 — experimental ERC-20, no financial or yield guarantees).
  </footer>
</div>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/x402.json") {
      return new Response(JSON.stringify(wellKnownX402(env), null, 2), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=60",
        },
      });
    }
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "holosol-xyz", rpcOrigin: env.RPC_ORIGIN });
    }
    return new Response(renderHtml(env), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
      },
    });
  },
};
