# `holosol-x402` (JS / TypeScript SDK)

Zero-dependency drop-in x402 v2 SuperRPC wrappers for `@solana/web3.js`, `@solana/kit`, `viem`, `ethers` v6, and stock `fetch()`.

## Install / Use Locally

This package lives in [`staccDOTsol/holosol-iaas`](https://github.com/staccDOTsol/holosol-iaas) (`sdks/js`) and has zero runtime dependencies:

```bash
git clone https://github.com/staccDOTsol/holosol-iaas.git
npm install ./holosol-iaas/sdks/js
# Or download the hosted zero-dep fetch drop-in directly (Node 20+ / Bun):
curl -fsSL https://holosol.xyz/fetch.mjs -o holosol-fetch.mjs
```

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

## Live Verification: Pulse & HX402

- **Live Telemetry**: [https://holosol.xyz/pulse](https://holosol.xyz/pulse)
- **HX402 Verification**: `CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D` (`GET https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D`)
