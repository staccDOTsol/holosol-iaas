# Holosol x402 v2 Drop-In Proxy & Multi-Language SDKs

Plug **any** existing Solana or EVM app, CLI, or trading bot into [Holosol SuperRPC](https://holosol.xyz) (Solana + 13 EVM chains, 100x+ limits, `0 SOL` gas via PayAI/Kobaru/Ultravioleta) in 10 seconds with zero rewrite.

| Package | Path | Zero Rewrite Target | Runtime Deps |
| --- | --- | --- | --- |
| **`holosol-proxy`** | [`sdks/holosol-proxy/`](./holosol-proxy/) | `solana-cli`, `cast`, `forge`, `anchor`, any bot (swap `RPC_URL` to `127.0.0.1:8899` / `127.0.0.1:8545/:chain`) | **0** (Node 20+) |
| **`holosol-x402` (JS/TS)** | [`sdks/js/`](./js/) | `@solana/web3.js`, `@solana/kit`, `viem`, `ethers` v6, stock `fetch()` | **0** (Node 20+) |
| **`holosol_x402` (Python)** | [`sdks/python/`](./python/) | `web3.py` (`requests.Session` / `HTTPAdapter`), `solana-py` (`httpx.BaseTransport` / async) | **0** mandatory |
| **`holosol-x402-client` (Rust)** | [`sdks/rust/holosol-x402-client/`](./rust/holosol-x402-client/) | Solana / Alloy / `ethers-rs` Rust bots (`reqwest` middleware + `HolosolRpcClient`) | `reqwest`, `serde`, `base64`, `tokio` |
| **`holosolx402` (Go)** | [`sdks/go/holosolx402/`](./go/holosolx402/) | `go-ethereum/ethclient`, `solana-go`, `net/http` (`http.RoundTripper`) | **0** (Go stdlib) |

## 1-Line Quickstarts

### Local Proxy (Works with ANY tool/CLI/bot)
```bash
# Zero-clone hosted bridge (Node 20+):
curl -fsSL https://holosol.xyz/proxy.mjs | node --input-type=module
# Or from a local clone of staccDOTsol/holosol-iaas:
node sdks/holosol-proxy/bin/holosol-proxy.mjs --key ~/.config/solana/id.json --facilitator payai
# Solana: http://127.0.0.1:8899  |  13 EVM chains: http://127.0.0.1:8545/{base,ethereum,arbitrum,optimism,polygon,avalanche,bnb,monad,sei,xlayer,hyperevm,elysium,robinhood}
```

### JS/TS (`@solana/web3.js` / `viem` / `@solana/kit` / `ethers`)
```ts
import { Connection } from "@solana/web3.js";
import { HOLOSOL_RPC_URL, createHolosolSolanaConnectionOptions, createHolosolViemTransport } from "./sdks/js/src/index.mjs";

const solana = new Connection(HOLOSOL_RPC_URL, createHolosolSolanaConnectionOptions({ keypairPath: "~/.config/solana/id.json" }));
const baseTransport = createHolosolViemTransport("base", { keypairPath: "~/.config/solana/id.json" });
```

### Python (`web3.py` / `solana-py`)
```bash
pip install "git+https://github.com/staccDOTsol/holosol-iaas.git#subdirectory=sdks/python"
```
```python
from holosol_x402 import create_holosol_requests_session, get_holosol_evm_url, HolosolHttpxTransport
```

### Go (`go-ethereum` / `solana-go`)
```bash
go get github.com/staccDOTsol/holosol-iaas/sdks/go/holosolx402@main
```

## Live Verification: Pulse & HX402

- **Live Telemetry & Honest PMF**: [https://holosol.xyz/pulse](https://holosol.xyz/pulse) (`GET https://holosol.xyz/pulse/api/snapshot`)
- **HX402 Token-2022 Genesis Mint**: `CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D` (`curl -sS https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D`)
