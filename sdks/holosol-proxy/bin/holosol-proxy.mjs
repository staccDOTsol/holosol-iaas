#!/usr/bin/env node
/**
 * holosol-proxy — Zero-dependency local HTTP JSON-RPC x402 v2 bridge for Holosol SuperRPC.
 *
 * Examples:
 *   curl -fsSL https://holosol.xyz/proxy.mjs | node
 *   curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module - --session hs_...
 *   node ./bin/holosol-proxy.mjs --simulate-only
 *   node ./bin/holosol-proxy.mjs --key ~/.config/solana/id.json --facilitator payai
 */

import { loadSolanaKeypairFile, loadSolanaKeypairFromString } from "../lib/solana-tx.mjs";
import { createHolosolProxyServers } from "../lib/server.mjs";
import {
  HOLOSOL_DEFAULT_UPSTREAM,
  HOLOSOL_EVM_CHAINS,
  redactSecrets,
} from "../lib/x402.mjs";

function printHelp() {
  console.log(`holosol-proxy — local x402 v2 JSON-RPC bridge for Holosol SuperRPC

Usage:
  holosol-proxy [options]

Options:
  --host <ip>              Bind address (default: 127.0.0.1)
  --solana-port <port>     Solana JSON-RPC port (default: 8899)
  --evm-port <port>        EVM JSON-RPC port (default: 8545, path /:chain)
  --upstream <url>         Holosol upstream origin (default: ${HOLOSOL_DEFAULT_UPSTREAM})
  --key <path>             Solana keypair JSON/base58 file (or env HOLOSOL_KEYPAIR_FILE / HOLOSOL_KEYPAIR)
  --facilitator <id>       auto | payai | kobaru | ultravioleta (default: auto)
  --asset <sym>            usdc | sol (default: usdc; 0 SOL gas on PayAI/Kobaru/Ultravioleta)
  --max-payment-usd <num>  Max USDC per single 402 payment (default: 0.05)
  --max-payment-sol <num>  Max SOL per single 402 payment (default: 0.0005)
  --max-total-usd <num>    Max USDC in total until restart (default: 20 times --max-payment-usd)
  --max-total-sol <num>    Max SOL in total until restart (default: 20 times --max-payment-sol)
  --session <token>        Pre-funded session token (other local users may see it in the process list; HOLOSOL_SESSION_TOKEN is safer)
  --allow-origin <url>     Let this site or browser extension use the proxy, e.g. chrome-extension://<id> (repeatable; local pages always can)
  --simulate-only          Parse 402 quotes without signing or spending
  --no-trial               Don't send X-Holosol-Trial: 1 (built-in 5 free reads per 10m) on unpaid calls
  --public-fallback <url>  After free reads run out, serve unpaid Solana calls from this public RPC instead of
                           returning 402 (off by default; every fallback response carries x-holosol-fallback)
  --quiet                  Suppress per-request quote/settlement logs
  -h, --help               Show this help

Environment variables:
  HOLOSOL_SESSION_TOKEN    Optional pre-funded session token (never logged)
  HOLOSOL_KEYPAIR_FILE     Path to Solana keypair file
  HOLOSOL_KEYPAIR          Inline Solana keypair (JSON array / base58 / hex, never logged)
  HOLOSOL_UPSTREAM         Upstream base URL

Supported EVM chains at http://127.0.0.1:8545/:chain:
  ${Object.keys(HOLOSOL_EVM_CHAINS).join(", ")} (alias: 4663 -> robinhood)
`);
}

function parseArgs(argv) {
  const opts = {
    host: "127.0.0.1",
    solanaPort: 8899,
    evmPort: 8545,
    upstream: process.env.HOLOSOL_UPSTREAM || undefined,
    keyPath: process.env.HOLOSOL_KEYPAIR_FILE || null,
    facilitator: "auto",
    asset: "usdc",
    maxPaymentUsd: 0.05,
    maxPaymentSol: 0.0005,
    sessionToken: null,
    allowOrigins: [],
    simulateOnly: false,
    quiet: false,
    serverTrial: true,
    fallbackRpcUrl: null,
  };

  let i = 0;
  const value = (name) => {
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
    return v;
  };
  const port = (name) => {
    const n = Number(value(name));
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`${name} must be a port number`);
    return n;
  };
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--simulate-only") {
      opts.simulateOnly = true;
    } else if (arg === "--no-trial") {
      opts.serverTrial = false;
    } else if (arg === "--public-fallback") {
      const u = value(arg);
      if (!/^https:\/\//i.test(u)) throw new Error("--public-fallback must be an https:// URL");
      opts.fallbackRpcUrl = u;
    } else if (arg === "--quiet") {
      opts.quiet = true;
    } else if (arg === "--host") {
      opts.host = value(arg);
    } else if (arg === "--solana-port") {
      opts.solanaPort = port(arg);
    } else if (arg === "--evm-port") {
      opts.evmPort = port(arg);
    } else if (arg === "--upstream") {
      opts.upstream = value(arg);
    } else if (arg === "--key") {
      opts.keyPath = value(arg);
    } else if (arg === "--facilitator") {
      opts.facilitator = value(arg);
    } else if (arg === "--asset") {
      opts.asset = value(arg).toLowerCase();
      if (!["usdc", "sol"].includes(opts.asset)) throw new Error("--asset must be usdc or sol");
    } else if (arg === "--max-payment-usd") {
      opts.maxPaymentUsd = value(arg);
    } else if (arg === "--max-payment-sol") {
      opts.maxPaymentSol = value(arg);
    } else if (arg === "--max-total-usd") {
      opts.maxTotalUsd = value(arg);
    } else if (arg === "--max-total-sol") {
      opts.maxTotalSol = value(arg);
    } else if (arg === "--session") {
      opts.sessionToken = value(arg).trim();
    } else if (arg === "--allow-origin") {
      opts.allowOrigins.push(value(arg));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let payerKeypair = null;
  if (opts.keyPath) {
    payerKeypair = loadSolanaKeypairFile(opts.keyPath);
  } else if (process.env.HOLOSOL_KEYPAIR) {
    payerKeypair = loadSolanaKeypairFromString(process.env.HOLOSOL_KEYPAIR);
  }

  const sessionToken = opts.sessionToken || process.env.HOLOSOL_API_KEY || process.env.HOLOSOL_SESSION_TOKEN || null;
  const log = opts.quiet ? () => {} : (msg) => console.error(redactSecrets(msg));

  const proxy = createHolosolProxyServers({
    host: opts.host,
    solanaPort: opts.solanaPort,
    evmPort: opts.evmPort,
    upstream: opts.upstream,
    payerKeypair,
    sessionToken,
    facilitator: opts.facilitator,
    asset: opts.asset,
    maxPaymentUsd: opts.maxPaymentUsd,
    maxPaymentSol: opts.maxPaymentSol,
    maxTotalUsd: opts.maxTotalUsd,
    maxTotalSol: opts.maxTotalSol,
    allowOrigins: opts.allowOrigins,
    simulateOnly: opts.simulateOnly,
    serverTrial: opts.serverTrial,
    fallbackRpcUrl: opts.fallbackRpcUrl,
    warn: (msg) => console.error(redactSecrets(msg)),
    log,
    onQuote: (quote) => {
      log(
        `[holosol-proxy] 402 quote: ${quote.amountAtomic} ${quote.symbol} via ${quote.facilitator} (zeroSolGas=${quote.zeroSolGas}, memo=${quote.memoIncluded}, bazaar=${quote.bazaarPresent})`
      );
    },
    onPaymentResponse: (resp) => {
      log(
        `[holosol-proxy] settled ok=${Boolean(resp?.success)} tx=${resp?.transaction ?? "n/a"} sessionCached=${Boolean(resp?.sessionToken)}`
      );
    },
  });

  const info = await proxy.start();
  if (!["127.0.0.1", "localhost", "::1"].includes(opts.host) && (payerKeypair || sessionToken)) {
    console.error(`[holosol-proxy] warning: bound to ${opts.host}. Anyone who can reach it can spend from this wallet or session.`);
  }
  console.log(
    JSON.stringify({
      service: "holosol-proxy",
      solanaRpc: info.solanaUrl,
      evmRpcTemplate: `${info.evmBaseUrl}/:chain`,
      upstream: opts.upstream,
      facilitator: opts.facilitator,
      asset: opts.asset,
      payer: payerKeypair?.publicKey ?? null,
      hasSessionToken: Boolean(sessionToken),
      simulateOnly: opts.simulateOnly,
      freeTrialHeader: opts.serverTrial,
      publicFallback: opts.fallbackRpcUrl,
      evmChains: Object.keys(HOLOSOL_EVM_CHAINS),
    })
  );

  const shutdown = async () => {
    await proxy.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`[holosol-proxy] fatal: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
});
