"""
holosol_x402 — Drop-in Holosol x402 v2 SuperRPC transport for Python:
  - `requests.Session` / `HolosolHTTPAdapter` (drop-in for `web3.py` HTTPProvider(session=...))
  - `httpx.BaseTransport` / `httpx.AsyncBaseTransport` (drop-in for `solana-py` & async bots)

Automatically handles HTTP 402 PAYMENT-REQUIRED -> invokes `pay_handler` (with PayAI / Kobaru /
Ultravioleta facilitator selection + Bazaar echo) -> caches `X-Holosol-Session` -> retries cleanly.
Never prints or logs private keys, bearer tokens, or session tokens.
"""

from __future__ import annotations

import base64
import json
import re
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Dict, Mapping, Optional, Union

X402_VERSION = 2
HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED"
HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE"
HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE"
HEADER_HOLOSOL_SESSION = "X-Holosol-Session"

HOLOSOL_UPSTREAM_URL = "https://holosol.xyz"
HOLOSOL_RPC_URL = "https://holosol.xyz/rpc"
SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
USDC_SOLANA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
WSOL_MINT = "So11111111111111111111111111111111111111112"
HOLOSOL_DISCOVERY_MEMO = "holosol.xyz/.well-known/x402.json"

HOLOSOL_EVM_CHAINS: Dict[str, Dict[str, Any]] = {
    "ethereum": {"slug": "ethereum", "chain_id": 1, "chain_id_hex": "0x1", "caip2": "eip155:1"},
    "base": {"slug": "base", "chain_id": 8453, "chain_id_hex": "0x2105", "caip2": "eip155:8453"},
    "arbitrum": {"slug": "arbitrum", "chain_id": 42161, "chain_id_hex": "0xa4b1", "caip2": "eip155:42161"},
    "optimism": {"slug": "optimism", "chain_id": 10, "chain_id_hex": "0xa", "caip2": "eip155:10"},
    "polygon": {"slug": "polygon", "chain_id": 137, "chain_id_hex": "0x89", "caip2": "eip155:137"},
    "avalanche": {"slug": "avalanche", "chain_id": 43114, "chain_id_hex": "0xa86a", "caip2": "eip155:43114"},
    "bnb": {"slug": "bnb", "chain_id": 56, "chain_id_hex": "0x38", "caip2": "eip155:56"},
    "monad": {"slug": "monad", "chain_id": 143, "chain_id_hex": "0x8f", "caip2": "eip155:143"},
    "sei": {"slug": "sei", "chain_id": 1329, "chain_id_hex": "0x531", "caip2": "eip155:1329"},
    "xlayer": {"slug": "xlayer", "chain_id": 196, "chain_id_hex": "0xc4", "caip2": "eip155:196"},
    "hyperevm": {"slug": "hyperevm", "chain_id": 999, "chain_id_hex": "0x3e7", "caip2": "eip155:999"},
    "elysium": {"slug": "elysium", "chain_id": 99901, "chain_id_hex": "0x1863d", "caip2": "eip155:99901"},
    "robinhood": {"slug": "robinhood", "chain_id": 4663, "chain_id_hex": "0x1237", "caip2": "eip155:4663"},
}

HOLOSOL_EVM_ALIASES: Dict[str, str] = {
    "1": "ethereum",
    "eth": "ethereum",
    "8453": "base",
    "42161": "arbitrum",
    "arb": "arbitrum",
    "10": "optimism",
    "op": "optimism",
    "137": "polygon",
    "matic": "polygon",
    "43114": "avalanche",
    "avax": "avalanche",
    "56": "bnb",
    "bsc": "bnb",
    "143": "monad",
    "1329": "sei",
    "196": "xlayer",
    "999": "hyperevm",
    "99901": "elysium",
    "4663": "robinhood",
}

HOLOSOL_FACILITATORS: Dict[str, Dict[str, Any]] = {
    "payai": {
        "id": "payai",
        "url": "https://facilitator.payai.network",
        "feePayer": "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww",
        "supportsMemo": True,
        "minMicroUsdc": 100,
    },
    "kobaru": {
        "id": "kobaru",
        "url": "https://facilitator.kobaru.io",
        "feePayer": "DGPxUsg8CXEAaniz7Qo5jXJpn5oGGBtWKQGcF2Z9XjKi",
        "supportsMemo": False,
        "minMicroUsdc": 100,
    },
    "ultravioleta": {
        "id": "ultravioleta",
        "url": "https://facilitator.ultravioletadao.xyz",
        "feePayer": "F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq",
        "supportsMemo": True,
        "minMicroUsdc": 100,
    },
}

_SECRET_PATTERNS = [
    (re.compile(r"/s/(?:hs|hk|wst|holo)_[A-Za-z0-9_-]{8,}"), "/s/[REDACTED_SESSION]"),
    (re.compile(r"\b(?:hs|hk|wst|holo)_[A-Za-z0-9_-]{8,}\b"), "[REDACTED_SESSION]"),
    (re.compile(r"\bBearer\s+[A-Za-z0-9._-]{8,}\b", re.IGNORECASE), "Bearer [REDACTED]"),
    (re.compile(r"(api[-_]?key=)[^&\s\"']+", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"(x-holosol-session:\s*)[^\r\n]+", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"([1-9A-HJ-NP-Za-km-z]{80,96})"), "[REDACTED_KEY_OR_SIG]"),
]


def redact_secrets(text: str) -> str:
    out = str(text or "")
    for pat, repl in _SECRET_PATTERNS:
        out = pat.sub(repl, out)
    return out


def resolve_evm_chain(chain: Union[str, int]) -> Dict[str, Any]:
    key = str(chain).strip().lower()
    if key in HOLOSOL_EVM_CHAINS:
        return HOLOSOL_EVM_CHAINS[key]
    alias = HOLOSOL_EVM_ALIASES.get(key)
    if alias:
        return HOLOSOL_EVM_CHAINS[alias]
    raise ValueError(f"Unknown Holosol EVM chain '{chain}'. Supported: {', '.join(HOLOSOL_EVM_CHAINS)}")


def get_holosol_evm_url(chain: Union[str, int], base_url: str = HOLOSOL_UPSTREAM_URL) -> str:
    info = resolve_evm_chain(chain)
    return f"{base_url.rstrip('/')}/evm/{info['slug']}"


def encode_base64_json(obj: Any) -> str:
    raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    return base64.b64encode(raw).decode("ascii")


def decode_base64_json(b64: str) -> Dict[str, Any]:
    norm = b64.strip().replace("-", "+").replace("_", "/")
    pad = (-len(norm)) % 4
    raw = base64.b64decode(norm + ("=" * pad))
    return json.loads(raw.decode("utf-8"))


def _header_get(headers: Mapping[str, str], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return v
    return None


def parse_payment_required(
    headers: Mapping[str, str],
    body: Optional[Union[bytes, str]] = None,
) -> Dict[str, Any]:
    hdr = _header_get(headers, HEADER_PAYMENT_REQUIRED)
    if hdr:
        return decode_base64_json(hdr)
    if body:
        text = body.decode("utf-8") if isinstance(body, (bytes, bytearray)) else str(body)
        parsed = json.loads(text)
        if isinstance(parsed, dict) and isinstance(parsed.get("accepts"), list):
            return parsed
    raise ValueError("HTTP 402 response missing PAYMENT-REQUIRED header and accepts[] body")


def detect_facilitator_id(rail: Mapping[str, Any]) -> str:
    extra = rail.get("extra") or {}
    hint = f"{extra.get('facilitator', '')} {extra.get('feePayer', '')}".lower()
    for fac_id, spec in HOLOSOL_FACILITATORS.items():
        if fac_id in hint or spec["feePayer"].lower() in hint:
            return fac_id
    return "custom"


@dataclass(frozen=True)
class SelectedRail:
    accepted: Dict[str, Any]
    facilitator_id: str
    fee_payer: Optional[str]
    include_memo: bool
    amount_atomic: int
    decimals: int
    zero_sol_gas: bool


def select_solana_rail(
    required: Mapping[str, Any],
    asset: str = "usdc",
    facilitator: str = "auto",
) -> SelectedRail:
    accepts = required.get("accepts") or []
    if not accepts:
        raise ValueError("x402 PaymentRequired payload has no accepts[] rails")
    want_sol = asset.strip().lower() == "sol"
    want_mint = WSOL_MINT if want_sol else USDC_SOLANA_MINT
    base_rail = next(
        (
            a
            for a in accepts
            if a.get("scheme") == "exact"
            and a.get("network") == SOLANA_MAINNET_CAIP2
            and a.get("asset") == want_mint
        ),
        None,
    )
    if not base_rail:
        raise ValueError(f"No Solana exact {'SOL' if want_sol else 'USDC'} rail advertised in 402 accepts[]")

    if want_sol:
        extra = dict(base_rail.get("extra") or {})
        return SelectedRail(
            accepted=dict(base_rail),
            facilitator_id="holosol-native",
            fee_payer=extra.get("feePayer"),
            include_memo=False,
            amount_atomic=int(base_rail["amount"]),
            decimals=int(extra.get("decimals", 9)),
            zero_sol_gas=bool(extra.get("feePayer")),
        )

    fac_norm = (facilitator or "auto").strip().lower()
    pinned = None
    if fac_norm != "auto":
        if fac_norm not in HOLOSOL_FACILITATORS:
            raise ValueError(f"Unsupported facilitator '{facilitator}'")
        pinned = HOLOSOL_FACILITATORS[fac_norm]

    detected_id = pinned["id"] if pinned else detect_facilitator_id(base_rail)
    fac_spec = pinned or HOLOSOL_FACILITATORS.get(detected_id)
    base_extra = dict(base_rail.get("extra") or {})
    fee_payer = (pinned["feePayer"] if pinned else None) or base_extra.get("feePayer") or (fac_spec["feePayer"] if fac_spec else None)
    fac_url = (pinned["url"] if pinned else None) or base_extra.get("facilitator") or (fac_spec["url"] if fac_spec else None)
    min_micro = int(fac_spec["minMicroUsdc"]) if fac_spec else 100
    amount_atomic = max(int(base_rail["amount"]), min_micro)
    include_memo = bool(fac_spec["supportsMemo"]) if fac_spec else False

    merged_extra = {**base_extra, "symbol": "USDC", "decimals": 6}
    if fee_payer:
        merged_extra["feePayer"] = fee_payer
    if fac_url:
        merged_extra["facilitator"] = fac_url

    accepted = {**base_rail, "amount": str(amount_atomic), "extra": merged_extra}
    return SelectedRail(
        accepted=accepted,
        facilitator_id=detected_id,
        fee_payer=fee_payer,
        include_memo=include_memo,
        amount_atomic=amount_atomic,
        decimals=6,
        zero_sol_gas=bool(fee_payer),
    )


def build_payment_payload_envelope(
    required: Mapping[str, Any],
    accepted: Mapping[str, Any],
    tx_base64: str,
) -> Dict[str, Any]:
    """Wraps a signed base64 Solana v0 tx into an x402 v2 PaymentPayload with Bazaar echo."""
    payload: Dict[str, Any] = {
        "x402Version": X402_VERSION,
        "accepted": dict(accepted),
        "payload": {"transaction": tx_base64},
    }
    if required.get("resource"):
        payload["resource"] = required["resource"]
    bazaar = (required.get("extensions") or {}).get("bazaar")
    if bazaar:
        payload["extensions"] = {"bazaar": bazaar}
    return payload


def extract_session_token(headers: Mapping[str, str]) -> Optional[str]:
    direct = _header_get(headers, HEADER_HOLOSOL_SESSION)
    if direct and direct.strip():
        return direct.strip()
    pay_resp = _header_get(headers, HEADER_PAYMENT_RESPONSE)
    if pay_resp:
        try:
            decoded = decode_base64_json(pay_resp)
            tok = decoded.get("sessionToken")
            if isinstance(tok, str) and tok.strip():
                return tok.strip()
        except Exception:
            pass
    return None


class _SessionState:
    def __init__(
        self,
        pay_handler: Optional[Callable[[Dict[str, Any], SelectedRail], Dict[str, Any]]] = None,
        session_token: Optional[str] = None,
        facilitator: str = "auto",
        asset: str = "usdc",
        simulate_only: bool = False,
        on_quote: Optional[Callable[[SelectedRail, Dict[str, Any]], None]] = None,
    ) -> None:
        self.pay_handler = pay_handler
        self.session_token = session_token
        self.facilitator = facilitator
        self.asset = asset
        self.simulate_only = simulate_only
        self.on_quote = on_quote

    def inject_session(self, headers: Dict[str, str]) -> None:
        if not self.session_token:
            return
        lower_keys = {k.lower() for k in headers}
        if HEADER_HOLOSOL_SESSION.lower() not in lower_keys:
            headers[HEADER_HOLOSOL_SESSION] = self.session_token
        if "authorization" not in lower_keys and "x-api-key" not in lower_keys:
            headers["Authorization"] = f"Bearer {self.session_token}"

    def absorb_response_headers(self, headers: Mapping[str, str]) -> None:
        tok = extract_session_token(headers)
        if tok:
            self.session_token = tok

    def prepare_402(self, headers: Mapping[str, str], body: Optional[bytes]) -> Optional[str]:
        if self.session_token:
            self.session_token = None
        required = parse_payment_required(headers, body)
        selected = select_solana_rail(required, asset=self.asset, facilitator=self.facilitator)
        if self.on_quote:
            self.on_quote(selected, required)
        if self.simulate_only:
            return None
        if not self.pay_handler:
            raise RuntimeError(
                "Holosol x402: HTTP 402 received but no pay_handler configured (pass pay_handler or simulate_only=True)"
            )
        payment_payload = self.pay_handler(required, selected)
        # Ensure Bazaar echo is preserved if caller omitted it
        bazaar = (required.get("extensions") or {}).get("bazaar")
        if bazaar and "extensions" not in payment_payload:
            payment_payload = {**payment_payload, "extensions": {"bazaar": bazaar}}
        return encode_base64_json(payment_payload)


# --- Optional requests.HTTPAdapter integration (drop-in for web3.py) ---
try:
    import requests
    from requests.adapters import HTTPAdapter as _BaseRequestsAdapter

    class HolosolHTTPAdapter(_BaseRequestsAdapter):
        """Drop-in `requests` HTTPAdapter that auto-handles HTTP 402 x402 v2 & caches X-Holosol-Session."""

        def __init__(
            self,
            pay_handler: Optional[Callable[[Dict[str, Any], SelectedRail], Dict[str, Any]]] = None,
            session_token: Optional[str] = None,
            facilitator: str = "auto",
            asset: str = "usdc",
            simulate_only: bool = False,
            on_quote: Optional[Callable[[SelectedRail, Dict[str, Any]], None]] = None,
            **kwargs: Any,
        ) -> None:
            super().__init__(**kwargs)
            self._x402 = _SessionState(
                pay_handler=pay_handler,
                session_token=session_token,
                facilitator=facilitator,
                asset=asset,
                simulate_only=simulate_only,
                on_quote=on_quote,
            )

        @property
        def has_session_token(self) -> bool:
            return bool(self._x402.session_token)

        def send(self, request: "requests.PreparedRequest", *args: Any, **kwargs: Any) -> "requests.Response":
            self._x402.inject_session(request.headers)
            resp = super().send(request, *args, **kwargs)
            self._x402.absorb_response_headers(resp.headers)
            if resp.status_code == 402:
                sig_hdr = self._x402.prepare_402(resp.headers, resp.content)
                if sig_hdr is None:
                    return resp
                retry_req = request.copy()
                retry_req.headers.pop("Authorization", None)
                retry_req.headers.pop(HEADER_HOLOSOL_SESSION, None)
                retry_req.headers[HEADER_PAYMENT_SIGNATURE] = sig_hdr
                resp = super().send(retry_req, *args, **kwargs)
                self._x402.absorb_response_headers(resp.headers)
            return resp

    def create_holosol_requests_session(
        pay_handler: Optional[Callable[[Dict[str, Any], SelectedRail], Dict[str, Any]]] = None,
        session_token: Optional[str] = None,
        facilitator: str = "auto",
        asset: str = "usdc",
        simulate_only: bool = False,
        on_quote: Optional[Callable[[SelectedRail, Dict[str, Any]], None]] = None,
    ) -> "requests.Session":
        """Returns a drop-in `requests.Session` ready for `Web3(Web3.HTTPProvider(url, session=...))`."""
        sess = requests.Session()
        adapter = HolosolHTTPAdapter(
            pay_handler=pay_handler,
            session_token=session_token,
            facilitator=facilitator,
            asset=asset,
            simulate_only=simulate_only,
            on_quote=on_quote,
        )
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
        return sess

except ImportError:  # pragma: no cover
    HolosolHTTPAdapter = None  # type: ignore[assignment]
    create_holosol_requests_session = None  # type: ignore[assignment]


# --- Optional httpx BaseTransport / AsyncBaseTransport integration (drop-in for solana-py) ---
try:
    import httpx

    class HolosolHttpxTransport(httpx.BaseTransport):
        """Drop-in sync `httpx.BaseTransport` auto-handling HTTP 402 x402 v2 + X-Holosol-Session."""

        def __init__(
            self,
            inner: Optional["httpx.BaseTransport"] = None,
            pay_handler: Optional[Callable[[Dict[str, Any], SelectedRail], Dict[str, Any]]] = None,
            session_token: Optional[str] = None,
            facilitator: str = "auto",
            asset: str = "usdc",
            simulate_only: bool = False,
            on_quote: Optional[Callable[[SelectedRail, Dict[str, Any]], None]] = None,
        ) -> None:
            self._inner = inner or httpx.HTTPTransport()
            self._x402 = _SessionState(
                pay_handler=pay_handler,
                session_token=session_token,
                facilitator=facilitator,
                asset=asset,
                simulate_only=simulate_only,
                on_quote=on_quote,
            )

        @property
        def has_session_token(self) -> bool:
            return bool(self._x402.session_token)

        def handle_request(self, request: "httpx.Request") -> "httpx.Response":
            headers = dict(request.headers)
            self._x402.inject_session(headers)
            req1 = httpx.Request(
                method=request.method,
                url=request.url,
                headers=headers,
                content=request.content,
            )
            resp = self._inner.handle_request(req1)
            self._x402.absorb_response_headers(resp.headers)
            if resp.status_code == 402:
                body = resp.read()
                sig_hdr = self._x402.prepare_402(resp.headers, body)
                if sig_hdr is None:
                    return resp
                retry_headers = {
                    k: v
                    for k, v in request.headers.items()
                    if k.lower() not in ("authorization", HEADER_HOLOSOL_SESSION.lower())
                }
                retry_headers[HEADER_PAYMENT_SIGNATURE] = sig_hdr
                req2 = httpx.Request(
                    method=request.method,
                    url=request.url,
                    headers=retry_headers,
                    content=request.content,
                )
                resp = self._inner.handle_request(req2)
                self._x402.absorb_response_headers(resp.headers)
            return resp

        def close(self) -> None:
            self._inner.close()

    class AsyncHolosolHttpxTransport(httpx.AsyncBaseTransport):
        """Drop-in async `httpx.AsyncBaseTransport` for `solana.rpc.async_api.AsyncClient` & async bots."""

        def __init__(
            self,
            inner: Optional["httpx.AsyncBaseTransport"] = None,
            pay_handler: Optional[
                Callable[[Dict[str, Any], SelectedRail], Union[Dict[str, Any], Awaitable[Dict[str, Any]]]]
            ] = None,
            session_token: Optional[str] = None,
            facilitator: str = "auto",
            asset: str = "usdc",
            simulate_only: bool = False,
            on_quote: Optional[Callable[[SelectedRail, Dict[str, Any]], None]] = None,
        ) -> None:
            self._inner = inner or httpx.AsyncHTTPTransport()
            self._async_pay_handler = pay_handler
            self._x402 = _SessionState(
                pay_handler=None,
                session_token=session_token,
                facilitator=facilitator,
                asset=asset,
                simulate_only=simulate_only,
                on_quote=on_quote,
            )

        @property
        def has_session_token(self) -> bool:
            return bool(self._x402.session_token)

        async def handle_async_request(self, request: "httpx.Request") -> "httpx.Response":
            headers = dict(request.headers)
            self._x402.inject_session(headers)
            req1 = httpx.Request(
                method=request.method,
                url=request.url,
                headers=headers,
                content=request.content,
            )
            resp = await self._inner.handle_async_request(req1)
            self._x402.absorb_response_headers(resp.headers)
            if resp.status_code == 402:
                body = await resp.aread()
                if self._x402.session_token:
                    self._x402.session_token = None
                required = parse_payment_required(resp.headers, body)
                selected = select_solana_rail(required, asset=self._x402.asset, facilitator=self._x402.facilitator)
                if self._x402.on_quote:
                    self._x402.on_quote(selected, required)
                if self._x402.simulate_only:
                    return resp
                if not self._async_pay_handler:
                    raise RuntimeError("Holosol x402: HTTP 402 received without pay_handler")
                maybe = self._async_pay_handler(required, selected)
                payment_payload = await maybe if hasattr(maybe, "__await__") else maybe
                bazaar = (required.get("extensions") or {}).get("bazaar")
                if bazaar and "extensions" not in payment_payload:
                    payment_payload = {**payment_payload, "extensions": {"bazaar": bazaar}}
                retry_headers = {
                    k: v
                    for k, v in request.headers.items()
                    if k.lower() not in ("authorization", HEADER_HOLOSOL_SESSION.lower())
                }
                retry_headers[HEADER_PAYMENT_SIGNATURE] = encode_base64_json(payment_payload)
                req2 = httpx.Request(
                    method=request.method,
                    url=request.url,
                    headers=retry_headers,
                    content=request.content,
                )
                resp = await self._inner.handle_async_request(req2)
                self._x402.absorb_response_headers(resp.headers)
            return resp

        async def aclose(self) -> None:
            await self._inner.aclose()

except ImportError:  # pragma: no cover
    HolosolHttpxTransport = None  # type: ignore[assignment]
    AsyncHolosolHttpxTransport = None  # type: ignore[assignment]
