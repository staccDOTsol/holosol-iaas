// Self-contained, zero-dependency ESM scripts hosted directly at:
//   GET https://holosol.xyz/proxy.mjs  (Node 20+ local JSON-RPC bridge for Solana + 13 EVM chains)
//   GET https://holosol.xyz/fetch.mjs  (Drop-in createHolosolFetch + claimHolosolSession for web3.js / viem / ethers)

export const HOSTED_FETCH_MJS = `// Holosol x402 v2 + Zero-SDK Drop-In Fetch Module (zero dependencies)
// Usage (Node 20+/Bun):
//   curl -fsSL https://holosol.xyz/fetch.mjs -o holosol-fetch.mjs
//   import { createHolosolFetch, claimHolosolSession } from "./holosol-fetch.mjs";
//   const rpcFetch = createHolosolFetch({ sessionToken: process.env.HOLOSOL_SESSION_TOKEN });
// Usage (Deno/browser):
//   import { createHolosolFetch, claimHolosolSession } from "https://holosol.xyz/fetch.mjs";

export const HOLOSOL_ORIGIN = "https://holosol.xyz";

export const HOLOSOL_CHAINS = {
  solana: "https://holosol.xyz/rpc",
  ethereum: "https://holosol.xyz/evm/ethereum",
  base: "https://holosol.xyz/evm/base",
  arbitrum: "https://holosol.xyz/evm/arbitrum",
  optimism: "https://holosol.xyz/evm/optimism",
  polygon: "https://holosol.xyz/evm/polygon",
  avalanche: "https://holosol.xyz/evm/avalanche",
  bnb: "https://holosol.xyz/evm/bnb",
  monad: "https://holosol.xyz/evm/monad",
  sei: "https://holosol.xyz/evm/sei",
  xlayer: "https://holosol.xyz/evm/xlayer",
  hyperevm: "https://holosol.xyz/evm/hyperevm",
  elysium: "https://holosol.xyz/evm/elysium",
  robinhood: "https://holosol.xyz/evm/robinhood",
};

export function resolveHolosolUrl(chain = "solana", sessionToken = "", origin = HOLOSOL_ORIGIN) {
  const base = String(origin || HOLOSOL_ORIGIN).replace(/\\/$/, "");
  const slug = String(chain || "solana").trim().toLowerCase();
  const tok = String(sessionToken || "").trim();
  if (tok && /^hs_[A-Za-z0-9_-]{8,80}$/.test(tok)) {
    return slug === "solana" ? \`\${base}/s/\${tok}\` : \`\${base}/s/\${tok}/evm/\${slug}\`;
  }
  return slug === "solana" ? \`\${base}/rpc\` : \`\${base}/evm/\${slug}\`;
}

export function decodeBase64Json(b64) {
  const clean = String(b64 || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const raw = typeof Buffer !== "undefined" ? Buffer.from(padded, "base64").toString("utf8") : atob(padded);
  return JSON.parse(raw);
}

export function encodeBase64Json(obj) {
  const str = JSON.stringify(obj);
  if (typeof Buffer !== "undefined") return Buffer.from(str, "utf8").toString("base64");
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export async function claimHolosolSession(opts = {}) {
  const base = String(opts.origin || HOLOSOL_ORIGIN).replace(/\\/$/, "");
  const fetchImpl = opts.fetch || globalThis.fetch;
  const body = {
    chain: opts.chain || "solana",
    ...(opts.txSig ? { txSig: opts.txSig } : {}),
    ...(opts.txHash ? { txHash: opts.txHash } : {}),
    ...(opts.topUpToken ? { topUpToken: opts.topUpToken } : {}),
  };
  const resp = await fetchImpl(\`\${base}/x402/claim\`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const data = await resp.json();
  if (!resp.ok || !data?.ok) {
    throw new Error(data?.error || \`Holosol /x402/claim failed with HTTP \${resp.status}\`);
  }
  return data;
}

function rewriteUrlWithSession(rawUrl, token) {
  if (!token || !/^hs_[A-Za-z0-9_-]{8,80}$/.test(token)) return rawUrl;
  try {
    const u = new URL(rawUrl);
    if (u.pathname === "/rpc" || u.pathname === "/") {
      u.pathname = \`/s/\${token}\`;
      return u.toString();
    }
    if (u.pathname.startsWith("/evm/")) {
      const slug = u.pathname.slice(5).split("/")[0];
      if (slug) {
        u.pathname = \`/s/\${token}/evm/\${slug}\`;
        return u.toString();
      }
    }
  } catch {
    // leave non-URL inputs untouched
  }
  return rawUrl;
}

// A session key spends credits, so it only goes to Holosol or the origin you set.
function isHolosolUrl(rawUrl, origin) {
  try {
    const u = new URL(rawUrl, globalThis.location?.href);
    if (origin && u.origin === new URL(origin).origin) return true;
    return u.protocol === "https:" && (u.hostname === "holosol.xyz" || u.hostname.endsWith(".holosol.xyz"));
  } catch {
    return false;
  }
}

export function createHolosolFetch(opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  let activeSessionToken = String(opts.sessionToken || "").trim();

  return async function holosolFetch(input, init = {}) {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const trusted = isHolosolUrl(rawUrl, opts.origin);
    const targetUrl = trusted && activeSessionToken ? rewriteUrlWithSession(rawUrl, activeSessionToken) : rawUrl;
    const headers = new Headers(init.headers || (typeof input !== "string" && !(input instanceof URL) ? input.headers : undefined));
    if (trusted && activeSessionToken && !targetUrl.includes("/s/")) {
      headers.set("x-holosol-session", activeSessionToken);
    }

    const resp = await fetchImpl(targetUrl, { ...init, headers });
    const trialRem = resp.headers.get("x-holosol-trial-remaining");
    if (trialRem !== null && typeof opts.onTrialRemaining === "function") {
      opts.onTrialRemaining(Number(trialRem), resp);
    }

    if (resp.status !== 402) {
      const payRespHdr = resp.headers.get("payment-response");
      if (trusted && payRespHdr) {
        try {
          const pr = decodeBase64Json(payRespHdr);
          if (pr?.sessionToken && /^hs_[A-Za-z0-9_-]{8,80}$/.test(pr.sessionToken)) {
            activeSessionToken = pr.sessionToken;
          }
        } catch {
          // ignore malformed header
        }
      }
      return resp;
    }

    const prHdr = resp.headers.get("payment-required");
    let paymentRequired = null;
    if (prHdr) {
      try {
        paymentRequired = decodeBase64Json(prHdr);
      } catch {
        paymentRequired = null;
      }
    }
    if (typeof opts.on402 === "function") {
      opts.on402(paymentRequired, resp);
    }
    if (typeof opts.payHandler !== "function" || !paymentRequired) {
      return resp;
    }

    const paymentPayload = await opts.payHandler(paymentRequired, resp);
    if (!paymentPayload) return resp;

    const retryHeaders = new Headers(headers);
    retryHeaders.set("PAYMENT-SIGNATURE", typeof paymentPayload === "string" ? paymentPayload : encodeBase64Json(paymentPayload));
    const retryResp = await fetchImpl(rawUrl, { ...init, headers: retryHeaders });
    const retryPrHdr = retryResp.headers.get("payment-response");
    if (trusted && retryPrHdr) {
      try {
        const pr = decodeBase64Json(retryPrHdr);
        if (pr?.sessionToken && /^hs_[A-Za-z0-9_-]{8,80}$/.test(pr.sessionToken)) {
          activeSessionToken = pr.sessionToken;
        }
      } catch {
        // ignore
      }
    }
    return retryResp;
  };
}
`;

export const HOSTED_PROXY_MJS = `#!/usr/bin/env node
// Holosol x402 v2 + Zero-SDK Local JSON-RPC Bridge (Node 20+, zero npm dependencies)
// Run directly:
//   curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
// Or with a funded Zero-SDK session token:
//   HOLOSOL_SESSION_TOKEN=hs_... curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
// Or claim an on-chain deposit on startup (any of 14 chains: native gas or USDC/USDT/USDG):
//   curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module - --claim-chain solana --claim-tx <txSig>

import http from "node:http";

const EVM_CHAINS = new Set([
  "ethereum", "base", "arbitrum", "optimism", "polygon", "avalanche",
  "bnb", "monad", "sei", "xlayer", "hyperevm", "elysium", "robinhood", "4663",
]);

function parseArgs(argv) {
  const cfg = {
    origin: (process.env.HOLOSOL_ORIGIN || "https://holosol.xyz").replace(/\\/$/, ""),
    solPort: Number(process.env.HOLOSOL_SOL_PORT || 8899),
    evmPort: Number(process.env.HOLOSOL_EVM_PORT || 8545),
    host: process.env.HOLOSOL_HOST || "127.0.0.1",
    sessionToken: (process.env.HOLOSOL_SESSION_TOKEN || "").trim(),
    claimChain: (process.env.HOLOSOL_CLAIM_CHAIN || "").trim(),
    claimTx: (process.env.HOLOSOL_CLAIM_TX || "").trim(),
    simulateOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") cfg.help = true;
    else if (a === "--simulate-only") cfg.simulateOnly = true;
    else if (a === "--origin" && argv[i + 1]) cfg.origin = argv[++i].replace(/\\/$/, "");
    else if (a === "--sol-port" && argv[i + 1]) cfg.solPort = Number(argv[++i]);
    else if (a === "--evm-port" && argv[i + 1]) cfg.evmPort = Number(argv[++i]);
    else if (a === "--host" && argv[i + 1]) cfg.host = argv[++i];
    else if (a === "--session" && argv[i + 1]) cfg.sessionToken = argv[++i].trim();
    else if (a === "--claim-chain" && argv[i + 1]) cfg.claimChain = argv[++i].trim();
    else if (a === "--claim-tx" && argv[i + 1]) cfg.claimTx = argv[++i].trim();
  }
  return cfg;
}

function redactToken(str) {
  return String(str || "").replace(/\\/s\\/hs_[A-Za-z0-9_-]+/g, "/s/[REDACTED]").replace(/\\bhs_[A-Za-z0-9_-]{8,}\\b/g, "hs_[REDACTED]");
}

function decodeBase64Json(b64) {
  const clean = String(b64 || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

function readBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("request body exceeds 4 MiB"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const cfg = parseArgs(process.argv.slice(2));
if (cfg.help) {
  console.log(\`Holosol x402 Local RPC Bridge (zero dependencies, Node 20+)
Usage:
  curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
  curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module - --session hs_...
  curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module - --claim-chain solana --claim-tx <txSig>

Endpoints:
  Solana JSON-RPC : http://\${cfg.host}:\${cfg.solPort}/
  13 EVM Chains   : http://\${cfg.host}:\${cfg.evmPort}/<chain>  (base, ethereum, arbitrum, robinhood, ...)
  Local Health    : GET http://\${cfg.host}:\${cfg.solPort}/health

Zero-SDK Unlock (5 free reads/10m built in; unlimited via /x402/claim):
  1. Send native gas or USDC/USDT/USDG on any of 14 chains to Holosol treasury (GET https://holosol.xyz/x402/claim).
  2. Pass --claim-chain <chain> --claim-tx <sig_or_hash> or set HOLOSOL_SESSION_TOKEN=hs_...
\`);
  process.exit(0);
}

let activeToken = cfg.sessionToken;
let lastCreditsRemaining = null;
let lastTrialRemaining = null;

async function maybeClaimOnStartup() {
  if (!cfg.claimTx) return;
  const chain = (cfg.claimChain || (cfg.claimTx.startsWith("0x") ? "base" : "solana")).toLowerCase();
  const payload = {
    chain,
    ...(cfg.claimTx.startsWith("0x") ? { txHash: cfg.claimTx } : { txSig: cfg.claimTx }),
    ...(activeToken ? { topUpToken: activeToken } : {}),
  };
  const resp = await fetch(\`\${cfg.origin}/x402/claim\`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await resp.json();
  if (!resp.ok || !data?.ok) {
    console.error("[holosol-proxy] /x402/claim failed:", data?.error || resp.status);
    process.exit(1);
  }
  activeToken = data.token;
  lastCreditsRemaining = data.creditsRemaining;
  console.log(\`[holosol-proxy] claimed \${data.creditsMinted} credits ($\${data.usdCredited} via \${data.rail}); universal session active across Solana + 13 EVM chains.\`);
}

function buildTargetUrl(kind, evmChain) {
  const validTok = activeToken && /^hs_[A-Za-z0-9_-]{8,80}$/.test(activeToken);
  if (kind === "solana") {
    return validTok ? \`\${cfg.origin}/s/\${activeToken}\` : \`\${cfg.origin}/rpc\`;
  }
  return validTok ? \`\${cfg.origin}/s/\${activeToken}/evm/\${evmChain}\` : \`\${cfg.origin}/evm/\${evmChain}\`;
}

async function handleProxyRequest(req, res, kind) {
  const url = new URL(req.url || "/", \`http://\${cfg.host}\`);
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
      ok: true,
      origin: cfg.origin,
      sessionActive: Boolean(activeToken),
      creditsRemaining: lastCreditsRemaining,
      trialRemaining: lastTrialRemaining,
      solPort: cfg.solPort,
      evmPort: cfg.evmPort,
    }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json", allow: "POST, GET" });
    res.end(JSON.stringify({ error: "POST JSON-RPC 2.0 required" }));
    return;
  }
  // Any site you visit can send requests to this port, and they would spend your
  // credits. Browsers name the calling site here. Wallet extensions may call.
  const caller = req.headers.origin;
  if (caller && !/^(chrome|moz|safari-web)-extension:/.test(caller)) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "web pages cannot use this proxy" }));
    return;
  }
  let evmChain = "";
  if (kind === "evm") {
    evmChain = url.pathname.replace(/^\\/+/, "").split("/")[0].toLowerCase() || "base";
    if (!EVM_CHAINS.has(evmChain)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: \`unsupported EVM chain '\${evmChain}'\`, supported: Array.from(EVM_CHAINS) }));
      return;
    }
  }
  let body = "";
  try {
    body = await readBody(req);
  } catch (err) {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : "payload too large" }));
    return;
  }

  const targetUrl = buildTargetUrl(kind, evmChain);
  const outHeaders = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "holosol-hosted-proxy/2.0",
  };
  if (cfg.simulateOnly) outHeaders["x-holosol-force-402"] = "1";
  const passSig = req.headers["payment-signature"] || req.headers["x-payment"];
  if (typeof passSig === "string" && passSig.trim()) {
    outHeaders["payment-signature"] = passSig.trim();
  }
  // Built-in free reads: opt in with X-Holosol-Trial on unpaid calls (5 eligible single reads per 10m).
  if (!activeToken && !outHeaders["payment-signature"] && !cfg.simulateOnly) {
    outHeaders["x-holosol-trial"] = "1";
  }

  try {
    const upstream = await fetch(targetUrl, { method: "POST", headers: outHeaders, body });
    const text = await upstream.text();
    const remCr = upstream.headers.get("x-holosol-credits-remaining");
    const remTr = upstream.headers.get("x-holosol-trial-remaining");
    if (remCr !== null) lastCreditsRemaining = Number(remCr);
    if (remTr !== null) lastTrialRemaining = Number(remTr);

    const prRespHdr = upstream.headers.get("payment-response");
    if (prRespHdr && !activeToken) {
      try {
        const pr = decodeBase64Json(prRespHdr);
        if (pr?.sessionToken && /^hs_[A-Za-z0-9_-]{8,80}$/.test(pr.sessionToken)) {
          activeToken = pr.sessionToken;
        }
      } catch {
        // ignore
      }
    }

    if (upstream.status === 402) {
      const fee = upstream.headers.get("x-holosol-fee-usd") || "0.0001";
      console.error(\`[holosol-proxy] HTTP 402 ($\${fee}). Top up via POST \${cfg.origin}/x402/claim -> set HOLOSOL_SESSION_TOKEN=hs_...\`);
    }

    const respHeaders = { "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8" };
    for (const h of ["payment-required", "payment-response", "x-holosol-plane", "x-holosol-credits-charged", "x-holosol-credits-remaining", "x-holosol-trial-remaining", "x-holosol-fee-usd"]) {
      const v = upstream.headers.get(h);
      if (v !== null) respHeaders[h] = v;
    }
    res.writeHead(upstream.status, respHeaders);
    res.end(text);
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: redactToken(err instanceof Error ? err.message : "upstream error") } }));
  }
}

await maybeClaimOnStartup();

const solServer = http.createServer((req, res) => { handleProxyRequest(req, res, "solana"); });
const evmServer = http.createServer((req, res) => { handleProxyRequest(req, res, "evm"); });

solServer.listen(cfg.solPort, cfg.host, () => {
  console.log(\`[holosol-proxy] Solana RPC  -> http://\${cfg.host}:\${cfg.solPort}/ (5 free reads/10m; session=\${activeToken ? "active" : "trial/x402"})\`);
});
evmServer.listen(cfg.evmPort, cfg.host, () => {
  console.log(\`[holosol-proxy] 13 EVM RPCs -> http://\${cfg.host}:\${cfg.evmPort}/<chain> (base, ethereum, arbitrum, robinhood, ...)\`);
});
`;
