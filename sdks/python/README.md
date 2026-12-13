# `holosol_x402` (Python SDK)

Drop-in Holosol x402 v2 SuperRPC adapters for `web3.py` (`requests.Session` / `HolosolHTTPAdapter`) and `solana-py` (`httpx.BaseTransport` / `AsyncHolosolHttpxTransport`).

## `web3.py` (All 13 EVM Chains)

```python
from web3 import Web3
from holosol_x402 import create_holosol_requests_session, get_holosol_evm_url

session = create_holosol_requests_session(pay_handler=my_signer, facilitator="payai")
w3 = Web3(Web3.HTTPProvider(get_holosol_evm_url("base"), session=session))
print(w3.eth.chain_id, w3.eth.block_number)
```

## `solana-py` / `httpx`

```python
import httpx
from holosol_x402 import HOLOSOL_RPC_URL, HolosolHttpxTransport

client = httpx.Client(transport=HolosolHttpxTransport(pay_handler=my_signer, facilitator="kobaru"))
resp = client.post(HOLOSOL_RPC_URL, json={"jsonrpc": "2.0", "id": 1, "method": "getSlot"})
```
