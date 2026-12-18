/**
 * Dual local HTTP JSON-RPC bridge for Holosol x402 v2 SuperRPC:
 *   - Solana listener: http://127.0.0.1:8899       -> https://holosol.xyz/rpc
 *   - EVM listener:    http://127.0.0.1:8545/:chain -> https://holosol.xyz/evm/:chain (all 13 EVM chains)
 *
 * Translates HTTP 402 PAYMENT-REQUIRED -> signed x402 v2 retry -> caches X-Holosol-Session ->
 * returns plain HTTP 200 JSON-RPC so solana-cli, cast, forge, web3.py, solana-client, and
 * any existing bot works by swapping only RPC_URL.
 */

import http from "node:http";
import {
  HOLOSOL_DEFAULT_UPSTREAM,
  HOLOSOL_EVM_CHAINS,
  HOLOSOL_SOLANA_RPC_URL,
  HolosolX402Client,
  redactSecrets,
  resolveEvmChain,
} from "./x402.mjs";
import { parseTrustedOrigins } from "./policy.mjs";

const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 16 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

const EXTENSION_ORIGIN = /^(chrome|moz|safari-web)-extension:\/\/[a-z0-9-]+$/i;

/** Sites (http or https) and exact browser extension IDs. No wildcards. */
export function parseCallerOrigins(list = []) {
  return list.map((entry) => {
    const value = String(entry).replace(/\/$/, "");
    return EXTENSION_ORIGIN.test(value) ? value.toLowerCase() : parseTrustedOrigins([entry])[0];
  });
}

/**
 * The proxy holds a wallet or session, so it serves only local callers:
 * command-line tools (no Origin header), pages on this computer, and origins the user allowed.
 */
function refuseReason(req, { bindIsLocal, allowOrigins }) {
  if (bindIsLocal && !LOOPBACK.has(hostnameOf(`http://${req.headers.host ?? ""}`))) return "Host not allowed";
  const origin = req.headers.origin;
  if (origin === undefined || allowOrigins.includes(origin) || allowOrigins.includes(origin.toLowerCase())) return null;
  return /^https?:\/\//.test(origin) && LOOPBACK.has(hostnameOf(origin)) ? null : "Origin not allowed";
}

function writeJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(body);
}

export function createHolosolProxyServers(opts = {}) {
  const hasExplicitUpstream = typeof opts.upstream === "string" && opts.upstream.trim().length > 0;
  const upstreamBase = (hasExplicitUpstream ? opts.upstream : HOLOSOL_DEFAULT_UPSTREAM).replace(/\/$/, "");
  const solanaUpstream = (opts.solanaUpstream ?? (hasExplicitUpstream ? `${upstreamBase}/rpc` : HOLOSOL_SOLANA_RPC_URL)).replace(/\/$/, "");
  const host = opts.host ?? "127.0.0.1";
  const solanaPort = opts.solanaPort ?? 8899;
  const evmPort = opts.evmPort ?? 8545;
  const log = opts.log ?? (() => {});
  const allowOrigins = parseCallerOrigins(opts.allowOrigins ?? []);
  const bindIsLocal = LOOPBACK.has(host) || host === "::1";

  function admit(req, res) {
    const reason = refuseReason(req, { bindIsLocal, allowOrigins });
    if (reason) {
      req.resume();
      writeJson(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32003, message: `${reason}. Use --allow-origin to permit a site or extension.` } });
      return false;
    }
    if (req.headers.origin) {
      res.setHeader("access-control-allow-origin", req.headers.origin);
      res.setHeader("vary", "Origin");
    }
    return true;
  }

  const client =
    opts.client instanceof HolosolX402Client
      ? opts.client
      : new HolosolX402Client({
          sessionToken: opts.sessionToken ?? opts.apiKey ?? process.env.HOLOSOL_API_KEY ?? process.env.HOLOSOL_SESSION_TOKEN ?? null,
          payerKeypair: opts.payerKeypair,
          payHandler: opts.payHandler,
          facilitator: opts.facilitator ?? "auto",
          asset: opts.asset ?? "usdc",
          simulateOnly: opts.simulateOnly ?? false,
          autoTrial: opts.autoTrial,
          trialKeyUrl: opts.trialKeyUrl,
          fallbackRpcUrl: opts.fallbackRpcUrl,
          serverTrial: opts.serverTrial,
          warn: opts.warn,
          stickyFallbackTtlMs: opts.stickyFallbackTtlMs,
          maxPaymentUsd: opts.maxPaymentUsd,
          maxPaymentSol: opts.maxPaymentSol,
          maxTotalUsd: opts.maxTotalUsd,
          maxTotalSol: opts.maxTotalSol,
          trustedOrigins: [upstreamBase, solanaUpstream], // the upstream the user chose
          blockhashRpcUrls: opts.blockhashRpcUrls,
          fetchFn: opts.fetchFn,
          onQuote: opts.onQuote,
          onPaymentResponse: opts.onPaymentResponse,
        });

  async function forwardJsonRpc(req, res, upstreamUrl) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, authorization, x-holosol-session, x-api-key, x-payment, payment-signature",
      });
      res.end();
      return;
    }

    if (req.method !== "POST") {
      writeJson(res, 405, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Only POST JSON-RPC 2.0 is supported on this endpoint" },
      });
      return;
    }

    try {
      const body = await readRequestBody(req);
      const forwardHeaders = {
        "content-type": req.headers["content-type"] || "application/json",
        accept: "application/json",
      };
      if (req.headers["authorization"]) forwardHeaders["authorization"] = req.headers["authorization"];
      if (req.headers["x-holosol-session"]) forwardHeaders["x-holosol-session"] = req.headers["x-holosol-session"];
      if (req.headers["x-api-key"]) forwardHeaders["x-api-key"] = req.headers["x-api-key"];
      if (req.headers["x-payment"]) forwardHeaders["x-payment"] = req.headers["x-payment"];
      if (req.headers["payment-signature"]) forwardHeaders["payment-signature"] = req.headers["payment-signature"];

      const upstreamResp = await client.fetch(upstreamUrl, {
        method: "POST",
        headers: forwardHeaders,
        body,
      });

      const respBuf = Buffer.from(await upstreamResp.arrayBuffer());
      const outHeaders = {
        "content-type": upstreamResp.headers.get("content-type") || "application/json; charset=utf-8",
        "x-holosol-proxy": "1",
      };
      for (const passthrough of [
        "x-holosol-credits-charged",
        "x-holosol-credits-required",
        "x-holosol-fee-usd",
        "x-holosol-cache",
        "x-holosol-plane",
        "x-holosol-simulate-only",
      ]) {
        const val = upstreamResp.headers.get(passthrough);
        if (val !== null) outHeaders[passthrough] = val;
      }

      res.writeHead(upstreamResp.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      log(`[holosol-proxy] error: ${safeMsg}`);
      writeJson(res, 502, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: safeMsg },
      });
    }
  }

  const solanaServer = http.createServer(async (req, res) => {
    if (!admit(req, res)) return;
    const urlObj = new URL(req.url || "/", `http://${host}:${solanaPort}`);
    if (req.method === "GET" && (urlObj.pathname === "/health" || urlObj.pathname === "/status")) {
      writeJson(res, 200, {
        ok: true,
        service: "holosol-proxy",
        family: "solana",
        upstream: solanaUpstream,
        ...client.getSessionStatus(),
      });
      return;
    }
    const target = `${solanaUpstream}${urlObj.search}`;
    await forwardJsonRpc(req, res, target);
  });

  const evmServer = http.createServer(async (req, res) => {
    if (!admit(req, res)) return;
    const urlObj = new URL(req.url || "/", `http://${host}:${evmPort}`);
    const segs = urlObj.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && (segs.length === 0 || segs[0] === "health" || segs[0] === "status")) {
      writeJson(res, 200, {
        ok: true,
        service: "holosol-proxy",
        family: "evm",
        upstream: `${upstreamBase}/evm/:chain`,
        chains: Object.keys(HOLOSOL_EVM_CHAINS),
        ...client.getSessionStatus(),
      });
      return;
    }

    // Support both /:chain and /evm/:chain
    const rawChain = segs[0] === "evm" ? segs[1] : segs[0];
    const resolved = resolveEvmChain(rawChain);
    if (!resolved) {
      writeJson(res, 404, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32601,
          message: `Unknown EVM chain '${rawChain ?? ""}'. Supported: ${Object.keys(HOLOSOL_EVM_CHAINS).join(", ")}`,
          data: { supportedChains: Object.keys(HOLOSOL_EVM_CHAINS) },
        },
      });
      return;
    }

    const target = `${upstreamBase}/evm/${resolved.slug}${urlObj.search}`;
    await forwardJsonRpc(req, res, target);
  });

  async function start() {
    await new Promise((resolve, reject) => {
      solanaServer.once("error", reject);
      solanaServer.listen(solanaPort, host, resolve);
    });
    await new Promise((resolve, reject) => {
      evmServer.once("error", reject);
      evmServer.listen(evmPort, host, resolve);
    });
    const solAddr = solanaServer.address();
    const evmAddr = evmServer.address();
    return {
      host,
      solanaPort: typeof solAddr === "object" && solAddr ? solAddr.port : solanaPort,
      evmPort: typeof evmAddr === "object" && evmAddr ? evmAddr.port : evmPort,
      solanaUrl: `http://${host}:${typeof solAddr === "object" && solAddr ? solAddr.port : solanaPort}`,
      evmBaseUrl: `http://${host}:${typeof evmAddr === "object" && evmAddr ? evmAddr.port : evmPort}`,
    };
  }

  async function close() {
    await Promise.all([
      new Promise((r) => solanaServer.close(() => r())),
      new Promise((r) => evmServer.close(() => r())),
    ]);
  }

  return { solanaServer, evmServer, client, start, close };
}
