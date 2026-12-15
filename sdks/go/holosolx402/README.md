# `holosolx402` (Go SDK)

Zero-dependency drop-in `http.RoundTripper` for Holosol x402 v2 SuperRPC (`go-ethereum/ethclient`, `solana-go`, `net/http`).

## Install

```bash
go get github.com/staccDOTsol/holosol-iaas/sdks/go/holosolx402@main
```

## Quickstart

```go
client := holosolx402.NewHTTPClient(&holosolx402.Transport{
    Facilitator: "payai",
    PayHandler:  mySolanaSigner,
})
url, _ := holosolx402.EVMURL("base")
// Pass `client` into rpc.WithHTTPClient(client) or solana-go jsonrpc!
```

## Live Verification: Pulse & HX402

- **Live Telemetry**: [https://holosol.xyz/pulse](https://holosol.xyz/pulse)
- **HX402 Verification**: `CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D` (`GET https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D`)
