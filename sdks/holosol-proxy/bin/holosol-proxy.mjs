#!/usr/bin/env node
/**
 * holosol-proxy: Zero-dependency local HTTP JSON-RPC x402 v2 bridge for Holosol SuperRPC.
 *
 * Examples:
 *   curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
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
  console.log(`holosol-proxy: local x402 v2 JSON-RPC bridge for Holosol SuperRPC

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
  --simulate-only          Parse 402 quotes without signing or spending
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
    upstream: process.env.HOLOSOL_UPSTREAM || HOLOSOL_DEFAULT_UPSTREAM,
    keyPath: process.env.HOLOSOL_KEYPAIR_FILE || null,
    facilitator: "auto",
    asset: "usdc",
    maxPaymentUsd: 0.05,
    simulateOnly: false,
    quiet: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--simulate-only") {
      opts.simulateOnly = true;
    } else if (arg === "--quiet") {
      opts.quiet = true;
    } else if (arg === "--host") {
      opts.host = argv[++i];
    } else if (arg === "--solana-port") {
      opts.solanaPort = Number(argv[++i]);
    } else if (arg === "--evm-port") {
      opts.evmPort = Number(argv[++i]);
    } else if (arg === "--upstream") {
      opts.upstream = argv[++i];
    } else if (arg === "--key") {
      opts.keyPath = argv[++i];
    } else if (arg === "--facilitator") {
      opts.facilitator = argv[++i];
    } else if (arg === "--asset") {
      opts.asset = argv[++i];
    } else if (arg === "--max-payment-usd") {
      opts.maxPaymentUsd = Number(argv[++i]);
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

  const sessionToken = process.env.HOLOSOL_SESSION_TOKEN || null;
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
    simulateOnly: opts.simulateOnly,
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
