# `holosolx402` (Go SDK)

Zero-dependency drop-in `http.RoundTripper` for Holosol x402 v2 SuperRPC (`go-ethereum/ethclient`, `solana-go`, `net/http`).

```go
client := holosolx402.NewHTTPClient(&holosolx402.Transport{
    Facilitator: "payai",
    PayHandler:  mySolanaSigner,
})
url, _ := holosolx402.EVMURL("base")
// Pass `client` into rpc.WithHTTPClient(client) or solana-go jsonrpc!
```
