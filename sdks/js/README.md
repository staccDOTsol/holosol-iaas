# `holosol-x402` (JS / TypeScript SDK)

Zero-dependency drop-in x402 v2 SuperRPC wrappers for `@solana/web3.js`, `@solana/kit`, `viem`, `ethers` v6, and stock `fetch()`.

Defaults to `https://rpc.holosol.xyz` for Solana (and `https://holosol.xyz/evm/<chain>` for EVM), honors `SOLANA_RPC_URL` and `HOLOSOL_API_KEY` (`https://holosol.xyz/s/<key>`), lazily bootstraps a 50-call starter key via `POST https://holosol.xyz/api/trial-key` on the first runtime HTTP `402` (never on install or import), and automatically falls back to `https://api.mainnet-beta.solana.com` if unconfigured trial credits are exhausted.

## 1-Line Drop-In Examples

### `@solana/web3.js`
```ts
import { Connection } from "@solana/web3.js";
import { HOLOSOL_RPC_URL, createHolosolSolanaConnectionOptions } from "holosol-x402";

const connection = new Connection(
  HOLOSOL_RPC_URL,
  createHolosolSolanaConnectionOptions({ keypairPath: "~/.config/solana/id.json", facilitator: "payai" })
);
```

### `@solana/kit`
```ts
import { createSolanaRpcFromTransport } from "@solana/kit";
import { createHolosolKitTransport } from "holosol-x402";

const rpc = createSolanaRpcFromTransport(createHolosolKitTransport({ keypairPath: "~/.config/solana/id.json" }));
```

### `viem` (All 13 EVM Chains)
```ts
import { createPublicClient } from "viem";
import { base } from "viem/chains";
import { createHolosolViemTransport } from "holosol-x402";

const client = createPublicClient({
  chain: base,
  transport: createHolosolViemTransport("base", { keypairPath: "~/.config/solana/id.json" }),
});
```

### `ethers` v6
```ts
import { FetchRequest, JsonRpcProvider } from "ethers";
import { getHolosolEvmUrl, createHolosolEthersGetUrl } from "holosol-x402";

const req = new FetchRequest(getHolosolEvmUrl("robinhood"));
req.getUrlFunc = createHolosolEthersGetUrl({ keypairPath: "~/.config/solana/id.json" });
const provider = new JsonRpcProvider(req);
```
