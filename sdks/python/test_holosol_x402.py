import asyncio
import http.server
import json
import threading
import unittest

import httpx
import holosol_x402 as hx

SAMPLE_PR = {
    "x402Version": 2,
    "resource": {"url": hx.HOLOSOL_RPC_URL, "mimeType": "application/json"},
    "accepts": [
        {
            "scheme": "exact",
            "network": hx.SOLANA_MAINNET_CAIP2,
            "amount": "100",
            "asset": hx.USDC_SOLANA_MINT,
            "payTo": "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv",
            "extra": {
                "feePayer": hx.HOLOSOL_FACILITATORS["kobaru"]["feePayer"],
                "facilitator": hx.HOLOSOL_FACILITATORS["kobaru"]["url"],
                "symbol": "USDC",
                "decimals": 6,
            },
        }
    ],
    "extensions": {"bazaar": {"info": {"input": {"type": "http", "method": "POST"}}}},
}


class _MockX402Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length:
            self.rfile.read(length)
        if self.headers.get("X-Holosol-Session") == "hk_py_cached_888":
            body = json.dumps({"jsonrpc": "2.0", "id": 1, "result": 480955002}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        sig = self.headers.get("PAYMENT-SIGNATURE")
        if sig:
            decoded = hx.decode_base64_json(sig)
            assert decoded["x402Version"] == 2
            assert decoded["accepted"]["extra"]["feePayer"] == hx.HOLOSOL_FACILITATORS["payai"]["feePayer"]
            assert "bazaar" in decoded["extensions"]
            pay_resp = hx.encode_base64_json({"success": True, "sessionToken": "hk_py_cached_888"})
            body = json.dumps({"jsonrpc": "2.0", "id": 1, "result": 480955001}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("PAYMENT-RESPONSE", pay_resp)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        body = json.dumps({"jsonrpc": "2.0", "id": 1, "error": {"code": -32002, "message": "pay"}}).encode()
        self.send_response(402)
        self.send_header("Content-Type", "application/json")
        self.send_header("PAYMENT-REQUIRED", hx.encode_base64_json(SAMPLE_PR))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def _dummy_signer(required, selected):
    return hx.build_payment_payload_envelope(required, selected.accepted, "AQIDBA==")


class HolosolPythonSdkTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockX402Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_facilitator_pinning_chains_and_redaction(self):
        self.assertEqual(len(hx.HOLOSOL_EVM_CHAINS), 13)
        self.assertEqual(hx.get_holosol_evm_url("4663"), "https://holosol.xyz/evm/robinhood")

        auto_sel = hx.select_solana_rail(SAMPLE_PR, facilitator="auto")
        self.assertEqual(auto_sel.facilitator_id, "kobaru")
        self.assertFalse(auto_sel.include_memo)

        payai_sel = hx.select_solana_rail(SAMPLE_PR, facilitator="payai")
        self.assertEqual(payai_sel.facilitator_id, "payai")
        self.assertTrue(payai_sel.include_memo)
        self.assertTrue(payai_sel.zero_sol_gas)

        uv_sel = hx.select_solana_rail(SAMPLE_PR, facilitator="ultravioleta")
        self.assertEqual(uv_sel.facilitator_id, "ultravioleta")
        self.assertTrue(uv_sel.include_memo)

        redacted = hx.redact_secrets("Bearer hk_secret_token_99999 api-key=mykey123")
        self.assertNotIn("hk_secret_token_99999", redacted)
        self.assertNotIn("mykey123", redacted)

    def test_requests_adapter_402_and_session_reuse(self):
        url = f"http://127.0.0.1:{self.port}/rpc"
        sess = hx.create_holosol_requests_session(pay_handler=_dummy_signer, facilitator="payai")
        r1 = sess.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "getSlot"})
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["result"], 480955001)

        r2 = sess.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "getSlot"})
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.json()["result"], 480955002)

    def test_httpx_sync_and_async_transports(self):
        url = f"http://127.0.0.1:{self.port}/rpc"
        tr = hx.HolosolHttpxTransport(pay_handler=_dummy_signer, facilitator="payai")
        with httpx.Client(transport=tr) as client:
            r1 = client.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "getSlot"})
            self.assertEqual(r1.json()["result"], 480955001)
            self.assertTrue(tr.has_session_token)
            r2 = client.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "getSlot"})
            self.assertEqual(r2.json()["result"], 480955002)

        async def _run_async():
            atr = hx.AsyncHolosolHttpxTransport(pay_handler=_dummy_signer, facilitator="payai")
            async with httpx.AsyncClient(transport=atr) as aclient:
                ar1 = await aclient.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "getSlot"})
                self.assertEqual(ar1.json()["result"], 480955001)
                self.assertTrue(atr.has_session_token)
                ar2 = await aclient.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "getSlot"})
                self.assertEqual(ar2.json()["result"], 480955002)

        asyncio.run(_run_async())

    def test_live_free_probes_on_holosol(self):
        self.assertNotIn(
            "hs_secret_token_999999",
            hx.redact_secrets("https://holosol.xyz/s/hs_secret_token_999999/evm/base"),
        )
        sess = hx.create_holosol_requests_session(simulate_only=True)
        r_sol = sess.post(hx.HOLOSOL_RPC_URL, json={"jsonrpc": "2.0", "id": 1, "method": "getVersion"}, timeout=10)
        self.assertEqual(r_sol.status_code, 200)
        self.assertIsInstance(r_sol.json()["result"]["solana-core"], str)

        r_evm = sess.post(
            hx.get_holosol_evm_url("base"),
            json={"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []},
            timeout=10,
        )
        self.assertEqual(r_evm.status_code, 200)
        self.assertEqual(r_evm.json()["result"].lower(), "0x2105")


if __name__ == "__main__":
    unittest.main()
