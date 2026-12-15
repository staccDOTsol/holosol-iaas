#!/usr/bin/env python3
"""
Holosol SuperRPC Reproducible Live Benchmark Suite
==================================================
Zero-dependency Python 3 benchmark comparing Holosol (holosol.xyz, chi-1, lt-1)
against public Solana and EVM RPC endpoints on:
  1. Latency (warm keep-alive + cold TLS): Solana getSlot, EVM eth_blockNumber
  2. Synchronized Slot Lead & Block Tip Lead (simultaneous barrier-synced probes)
  3. 10,000-key getMultipleAccounts (single-call auto-chunking vs public RPC caps + client chunking)
  4. 500,000-block eth_getLogs (single-call auto-splitting vs public RPC caps + shard chunking)

Security & Telemetry Hygiene:
  - Never prints, logs, or writes tokens, API keys, or raw IPv4 addresses.
  - Never polls /metrics on bare-metal nodes.
  - Supports external reproduction via --holosol-session-url (from POST /x402/claim),
    --token-file, or HOLOSOL_API_KEY env var.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import http.client
import json
import math
import os
import pathlib
import platform
import re
import ssl
import statistics
import sys
import threading
import time
import urllib.parse
from typing import Any

DEFAULT_UA = "holosol-bench/1.0"
IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
SESSION_TOK_RE = re.compile(r"\bhs_[A-Za-z0-9_-]{8,128}\b")

# Real mainnet contracts for non-empty, compact 500,000-block eth_getLogs scans
BASE_UNIV2_FACTORY = "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6"
ETH_UNIV3_FACTORY = "0x1F98431c8aD98523631AE4a59f267346ea31F984"
UNIV3_POOL_CREATED_TOPIC = (
    "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118"
)


def sanitize_text(s: str, secrets: list[str]) -> str:
    out = s
    for sec in secrets:
        if sec and len(sec) >= 6:
            out = out.replace(sec, "[REDACTED]")
    out = SESSION_TOK_RE.sub("hs_[REDACTED]", out)
    out = IPV4_RE.sub("[REDACTED_IP]", out)
    return out


def sanitize_obj(obj: Any, secrets: list[str]) -> Any:
    if isinstance(obj, str):
        return sanitize_text(obj, secrets)
    if isinstance(obj, list):
        return [sanitize_obj(x, secrets) for x in obj]
    if isinstance(obj, dict):
        return {k: sanitize_obj(v, secrets) for k, v in obj.items()}
    return obj


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    if len(s) == 1:
        return round(s[0], 2)
    k = (len(s) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(s[int(k)], 2)
    return round(s[f] + (s[c] - s[f]) * (k - f), 2)


def summarize_ms(values: list[float]) -> dict[str, Any]:
    if not values:
        return {
            "count": 0,
            "min_ms": None,
            "p50_ms": None,
            "mean_ms": None,
            "p95_ms": None,
            "p99_ms": None,
            "max_ms": None,
        }
    return {
        "count": len(values),
        "min_ms": round(min(values), 2),
        "p50_ms": percentile(values, 50),
        "mean_ms": round(statistics.fmean(values), 2),
        "p95_ms": percentile(values, 95),
        "p99_ms": percentile(values, 99),
        "max_ms": round(max(values), 2),
    }


class KeepAliveJsonRpcClient:
    """Thread-local or single-endpoint persistent HTTPS JSON-RPC client."""

    def __init__(
        self,
        url: str,
        user_agent: str,
        extra_headers: dict[str, str] | None = None,
        timeout: float = 20.0,
        keep_alive: bool = True,
    ):
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https"):
            raise ValueError(f"Unsupported URL scheme: {url}")
        self.url = url
        self.scheme = parsed.scheme
        self.host = parsed.hostname or ""
        self.port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self.path = parsed.path or "/"
        if parsed.query:
            self.path += "?" + parsed.query
        self.timeout = timeout
        self.keep_alive = keep_alive
        self.headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": user_agent,
            "Connection": "keep-alive" if keep_alive else "close",
        }
        if extra_headers:
            self.headers.update(extra_headers)
        self._ssl_ctx = ssl.create_default_context() if self.scheme == "https" else None
        self._conn: http.client.HTTPConnection | None = None

    def _connect(self) -> http.client.HTTPConnection:
        if self.scheme == "https":
            return http.client.HTTPSConnection(
                self.host, self.port, timeout=self.timeout, context=self._ssl_ctx
            )
        return http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    def post(self, payload: dict[str, Any], timeout: float | None = None) -> dict[str, Any]:
        body_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        req_timeout = timeout if timeout is not None else self.timeout
        last_err: str | None = None

        attempts = 2 if self.keep_alive else 1
        for attempt in range(attempts):
            t0 = time.perf_counter()
            try:
                if not self.keep_alive or self._conn is None:
                    self.close()
                    self._conn = self._connect()
                self._conn.timeout = req_timeout
                self._conn.request("POST", self.path, body=body_bytes, headers=self.headers)
                resp = self._conn.getresponse()
                raw = resp.read()
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                status = resp.status
                hdrs = {k.lower(): v for k, v in resp.getheaders()}
                if not self.keep_alive or hdrs.get("connection", "").lower() == "close":
                    self.close()
                text = raw.decode("utf-8", errors="replace")
                parsed_json = None
                try:
                    parsed_json = json.loads(text)
                except Exception:
                    pass
                holo_hdrs = {
                    k: v
                    for k, v in hdrs.items()
                    if k
                    in (
                        "x-holosol-plane",
                        "x-holosol-cache",
                        "x-holosol-shard-plane",
                        "x-holosol-chunks",
                        "x-holosol-auto-chunks",
                        "x-holosol-credits-charged",
                        "x-holosol-trial-remaining",
                        "cf-ray",
                    )
                }
                rpc_err = None
                if isinstance(parsed_json, dict) and "error" in parsed_json:
                    rpc_err = parsed_json["error"]
                ok = status == 200 and isinstance(parsed_json, dict) and "result" in parsed_json and rpc_err is None
                return {
                    "ok": ok,
                    "http_status": status,
                    "latency_ms": round(elapsed_ms, 2),
                    "bytes": len(raw),
                    "headers": holo_hdrs,
                    "result": parsed_json.get("result") if isinstance(parsed_json, dict) else None,
                    "rpc_error": rpc_err,
                    "raw_snippet": text[:240] if not ok else None,
                }
            except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError) as exc:
                self.close()
                last_err = f"{type(exc).__name__}: {exc}"
                if attempt + 1 < attempts:
                    continue
            except Exception as exc:
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                self.close()
                return {
                    "ok": False,
                    "http_status": 0,
                    "latency_ms": round(elapsed_ms, 2),
                    "bytes": 0,
                    "headers": {},
                    "result": None,
                    "rpc_error": {"code": -1, "message": f"{type(exc).__name__}: {exc}"},
                    "raw_snippet": f"{type(exc).__name__}: {exc}",
                }
        return {
            "ok": False,
            "http_status": 0,
            "latency_ms": 0.0,
            "bytes": 0,
            "headers": {},
            "result": None,
            "rpc_error": {"code": -1, "message": last_err or "connection_failed"},
            "raw_snippet": last_err,
        }


def build_endpoints(
    holosol_token: str | None,
    holosol_session_url: str | None,
) -> dict[str, list[dict[str, Any]]]:
    """Define Solana, Ethereum, and Base benchmark targets."""
    holo_headers: dict[str, str] = {}
    if holosol_token:
        holo_headers = {
            "Authorization": f"Bearer {holosol_token}",
            "X-Holosol-Fleet-Token": holosol_token,
        }

    if holosol_session_url:
        base_s = holosol_session_url.rstrip("/")
        holo_sol_url = base_s
        holo_eth_url = f"{base_s}/evm/ethereum"
        holo_base_url = f"{base_s}/evm/base"
        holo_edge_headers: dict[str, str] = {}
    else:
        holo_sol_url = "https://holosol.xyz/rpc"
        holo_eth_url = "https://holosol.xyz/evm/ethereum"
        holo_base_url = "https://holosol.xyz/evm/base"
        holo_edge_headers = dict(holo_headers)

    solana = [
        {
            "id": "holosol_edge",
            "label": "holosol.xyz (edge -> chi-1/lt-1)",
            "url": holo_sol_url,
            "display_url": "https://holosol.xyz/rpc",
            "headers": holo_edge_headers,
            "is_holosol": True,
        },
        {
            "id": "holosol_chi1",
            "label": "holosol chi-1 (US-Chicago bare metal)",
            "url": "https://chi1.holosol.xyz/",
            "display_url": "https://chi1.holosol.xyz/",
            "headers": dict(holo_headers),
            "is_holosol": True,
        },
        {
            "id": "holosol_lt1",
            "label": "holosol lt-1 (LT-Siauliai bare metal)",
            "url": "https://lt1.holosol.xyz/",
            "display_url": "https://lt1.holosol.xyz/",
            "headers": dict(holo_headers),
            "is_holosol": True,
        },
        {
            "id": "solana_mainnet_beta",
            "label": "api.mainnet-beta.solana.com",
            "url": "https://api.mainnet-beta.solana.com",
            "display_url": "https://api.mainnet-beta.solana.com",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "publicnode_solana",
            "label": "solana-rpc.publicnode.com",
            "url": "https://solana-rpc.publicnode.com",
            "display_url": "https://solana-rpc.publicnode.com",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "ankr_solana",
            "label": "rpc.ankr.com/solana",
            "url": "https://rpc.ankr.com/solana",
            "display_url": "https://rpc.ankr.com/solana",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "drpc_solana",
            "label": "solana.drpc.org",
            "url": "https://solana.drpc.org",
            "display_url": "https://solana.drpc.org",
            "headers": {},
            "is_holosol": False,
        },
    ]

    ethereum = [
        {
            "id": "holosol_edge_eth",
            "label": "holosol.xyz/evm/ethereum",
            "url": holo_eth_url,
            "display_url": "https://holosol.xyz/evm/ethereum",
            "headers": holo_edge_headers,
            "is_holosol": True,
        },
        {
            "id": "holosol_lt1_eth",
            "label": "holosol lt-1/evm/ethereum (E8 shard)",
            "url": "https://lt1.holosol.xyz/evm/ethereum",
            "display_url": "https://lt1.holosol.xyz/evm/ethereum",
            "headers": dict(holo_headers),
            "is_holosol": True,
        },
        {
            "id": "publicnode_eth",
            "label": "ethereum-rpc.publicnode.com",
            "url": "https://ethereum-rpc.publicnode.com",
            "display_url": "https://ethereum-rpc.publicnode.com",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "drpc_eth",
            "label": "eth.drpc.org",
            "url": "https://eth.drpc.org",
            "display_url": "https://eth.drpc.org",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "ankr_eth",
            "label": "rpc.ankr.com/eth",
            "url": "https://rpc.ankr.com/eth",
            "display_url": "https://rpc.ankr.com/eth",
            "headers": {},
            "is_holosol": False,
        },
    ]

    base = [
        {
            "id": "holosol_edge_base",
            "label": "holosol.xyz/evm/base",
            "url": holo_base_url,
            "display_url": "https://holosol.xyz/evm/base",
            "headers": holo_edge_headers,
            "is_holosol": True,
        },
        {
            "id": "holosol_chi1_base",
            "label": "holosol chi-1/evm/base (E8 shard)",
            "url": "https://chi1.holosol.xyz/evm/base",
            "display_url": "https://chi1.holosol.xyz/evm/base",
            "headers": dict(holo_headers),
            "is_holosol": True,
        },
        {
            "id": "publicnode_base",
            "label": "base-rpc.publicnode.com",
            "url": "https://base-rpc.publicnode.com",
            "display_url": "https://base-rpc.publicnode.com",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "mainnet_base_org",
            "label": "mainnet.base.org",
            "url": "https://mainnet.base.org",
            "display_url": "https://mainnet.base.org",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "drpc_base",
            "label": "base.drpc.org",
            "url": "https://base.drpc.org",
            "display_url": "https://base.drpc.org",
            "headers": {},
            "is_holosol": False,
        },
        {
            "id": "ankr_base",
            "label": "rpc.ankr.com/base",
            "url": "https://rpc.ankr.com/base",
            "display_url": "https://rpc.ankr.com/base",
            "headers": {},
            "is_holosol": False,
        },
    ]

    return {"solana": solana, "ethereum": ethereum, "base": base}


def bench_latency_endpoint(
    ep: dict[str, Any],
    payload: dict[str, Any],
    user_agent: str,
    warm_samples: int,
    cold_samples: int,
    spacing_s: float,
    timeout: float = 12.0,
) -> dict[str, Any]:
    """Measure warm keep-alive latency (spaced past short caches) + burst + cold TLS."""
    warm_client = KeepAliveJsonRpcClient(
        ep["url"], user_agent, ep["headers"], timeout=timeout, keep_alive=True
    )
    warm_latencies: list[float] = []
    warm_statuses: dict[str, int] = {}
    planes: dict[str, int] = {}
    caches: dict[str, int] = {}
    first_err: str | None = None
    last_val: Any = None
    raw_samples: list[dict[str, Any]] = []

    # 2 warmup calls (excluded from stats)
    probe_ok = False
    for i in range(2):
        r = warm_client.post({**payload, "id": f"warm-{i}"})
        if r["ok"]:
            probe_ok = True
        else:
            first_err = first_err or (
                json.dumps(r["rpc_error"]) if r["rpc_error"] else r["raw_snippet"]
            )
            if r["http_status"] in (400, 401, 402, 403):
                # Hard auth/plan rejection; record cleanly without hammering
                warm_statuses[str(r["http_status"])] = warm_statuses.get(str(r["http_status"]), 0) + 1
                break

    if probe_ok:
        for i in range(warm_samples):
            if spacing_s > 0 and i > 0:
                time.sleep(spacing_s)
            r = warm_client.post({**payload, "id": i + 1})
            st = str(r["http_status"])
            warm_statuses[st] = warm_statuses.get(st, 0) + 1
            plane = r["headers"].get("x-holosol-plane")
            if plane:
                planes[plane] = planes.get(plane, 0) + 1
            cache = r["headers"].get("x-holosol-cache")
            if cache:
                caches[cache] = caches.get(cache, 0) + 1
            if r["ok"]:
                warm_latencies.append(r["latency_ms"])
                last_val = r["result"]
            else:
                first_err = first_err or (
                    json.dumps(r["rpc_error"]) if r["rpc_error"] else r["raw_snippet"]
                )
            raw_samples.append(
                {
                    "i": i + 1,
                    "ok": r["ok"],
                    "http_status": r["http_status"],
                    "latency_ms": r["latency_ms"],
                    "plane": plane,
                    "cache": cache,
                }
            )
    warm_client.close()

    # Cold TLS samples (fresh connection each call)
    cold_latencies: list[float] = []
    if probe_ok and cold_samples > 0:
        cold_client = KeepAliveJsonRpcClient(
            ep["url"], user_agent, ep["headers"], timeout=timeout, keep_alive=False
        )
        for i in range(cold_samples):
            r = cold_client.post({**payload, "id": f"cold-{i+1}"})
            if r["ok"]:
                cold_latencies.append(r["latency_ms"])
            if spacing_s > 0 and i + 1 < cold_samples:
                time.sleep(min(spacing_s, 0.35))
        cold_client.close()

    return {
        "id": ep["id"],
        "label": ep["label"],
        "url": ep["display_url"],
        "method": payload["method"],
        "warm_target_samples": warm_samples,
        "ok_count": len(warm_latencies),
        "err_count": (warm_samples - len(warm_latencies)) if probe_ok else 1,
        "http_statuses": warm_statuses,
        "warm_latency": summarize_ms(warm_latencies),
        "cold_tls_latency": summarize_ms(cold_latencies),
        "planes": planes,
        "cache_hits": caches,
        "last_result": last_val,
        "error_sample": first_err,
        "samples": raw_samples,
    }


def run_latency_suite(
    endpoints: dict[str, list[dict[str, Any]]],
    user_agent: str,
    warm_samples: int,
    cold_samples: int,
) -> dict[str, Any]:
    print("\n=== SUITE A: LATENCY (Solana getSlot + EVM eth_blockNumber) ===", flush=True)
    out: dict[str, Any] = {
        "warm_samples": warm_samples,
        "cold_samples": cold_samples,
        "solana_getSlot_spaced_uncached": [],
        "solana_getSlot_burst_warm": [],
        "ethereum_eth_blockNumber": [],
        "base_eth_blockNumber": [],
    }

    sol_payload = {"jsonrpc": "2.0", "id": 1, "method": "getSlot", "params": [{"commitment": "confirmed"}]}
    evm_payload = {"jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": []}

    # Spaced 0.35s (> 250ms edge cache TTL on holosol.xyz) so every sample hits live upstream
    print("-- Solana getSlot (confirmed, 350ms spacing > edge TTL) --", flush=True)
    for ep in endpoints["solana"]:
        res = bench_latency_endpoint(ep, sol_payload, user_agent, warm_samples, cold_samples, spacing_s=0.35)
        out["solana_getSlot_spaced_uncached"].append(res)
        wl = res["warm_latency"]
        print(
            f"  {ep['id']:22s} ok={res['ok_count']:2d}/{warm_samples} p50={str(wl['p50_ms']):>7s}ms "
            f"p95={str(wl['p95_ms']):>7s}ms cold_p50={str(res['cold_tls_latency']['p50_ms']):>7s}ms "
            f"planes={res['planes']} caches={res['cache_hits']} err={str(res['error_sample'])[:60] if res['error_sample'] else '-'}",
            flush=True,
        )

    # Back-to-back burst (0ms spacing) to show keep-alive + edge hot-read behavior transparently
    print("-- Solana getSlot (confirmed, 0ms spacing warm burst) --", flush=True)
    for ep in endpoints["solana"]:
        if ep["id"] in ("ankr_solana", "drpc_solana"):
            continue
        res = bench_latency_endpoint(ep, sol_payload, user_agent, warm_samples, cold_samples=0, spacing_s=0.0)
        out["solana_getSlot_burst_warm"].append(res)
        wl = res["warm_latency"]
        print(
            f"  {ep['id']:22s} ok={res['ok_count']:2d}/{warm_samples} p50={str(wl['p50_ms']):>7s}ms "
            f"p95={str(wl['p95_ms']):>7s}ms planes={res['planes']} caches={res['cache_hits']}",
            flush=True,
        )

    print("-- Ethereum eth_blockNumber (350ms spacing) --", flush=True)
    for ep in endpoints["ethereum"]:
        res = bench_latency_endpoint(ep, evm_payload, user_agent, warm_samples, cold_samples, spacing_s=0.35)
        out["ethereum_eth_blockNumber"].append(res)
        wl = res["warm_latency"]
        print(
            f"  {ep['id']:22s} ok={res['ok_count']:2d}/{warm_samples} p50={str(wl['p50_ms']):>7s}ms "
            f"p95={str(wl['p95_ms']):>7s}ms cold_p50={str(res['cold_tls_latency']['p50_ms']):>7s}ms "
            f"planes={res['planes']} err={str(res['error_sample'])[:60] if res['error_sample'] else '-'}",
            flush=True,
        )

    print("-- Base eth_blockNumber (350ms spacing) --", flush=True)
    for ep in endpoints["base"]:
        res = bench_latency_endpoint(ep, evm_payload, user_agent, warm_samples, cold_samples, spacing_s=0.35)
        out["base_eth_blockNumber"].append(res)
        wl = res["warm_latency"]
        print(
            f"  {ep['id']:22s} ok={res['ok_count']:2d}/{warm_samples} p50={str(wl['p50_ms']):>7s}ms "
            f"p95={str(wl['p95_ms']):>7s}ms cold_p50={str(res['cold_tls_latency']['p50_ms']):>7s}ms "
            f"planes={res['planes']} err={str(res['error_sample'])[:60] if res['error_sample'] else '-'}",
            flush=True,
        )

    return out


def run_sync_tip_race(
    eps: list[dict[str, Any]],
    payload: dict[str, Any],
    parse_height,
    user_agent: str,
    rounds: int,
    interval_s: float,
    baseline_id: str,
) -> dict[str, Any]:
    """Fire barrier-synchronized concurrent requests across endpoints to measure true tip lead."""
    clients = {
        ep["id"]: KeepAliveJsonRpcClient(ep["url"], user_agent, ep["headers"], timeout=10.0, keep_alive=True)
        for ep in eps
    }
    # Pre-warm TLS connections so race measures true tip freshness + RTT, not TLS handshake
    for ep in eps:
        clients[ep["id"]].post({**payload, "id": "prewarm"})

    round_records: list[dict[str, Any]] = []
    per_ep_vs_max: dict[str, list[int]] = {ep["id"]: [] for ep in eps}
    per_ep_vs_base: dict[str, list[int]] = {ep["id"]: [] for ep in eps}
    per_ep_wins: dict[str, int] = {ep["id"]: 0 for ep in eps}
    per_ep_rtts: dict[str, list[float]] = {ep["id"]: [] for ep in eps}

    for r_idx in range(rounds):
        if r_idx > 0:
            time.sleep(interval_s)
        barrier = threading.Barrier(len(eps))
        results_this_round: dict[str, dict[str, Any]] = {}

        def worker(ep: dict[str, Any]) -> tuple[str, dict[str, Any]]:
            barrier.wait(timeout=5.0)
            t_wall = time.time()
            res = clients[ep["id"]].post({**payload, "id": f"race-{r_idx}"})
            h = parse_height(res["result"]) if res["ok"] else None
            return ep["id"], {
                "ok": res["ok"] and h is not None,
                "height": h,
                "latency_ms": res["latency_ms"],
                "http_status": res["http_status"],
                "plane": res["headers"].get("x-holosol-plane"),
                "cache": res["headers"].get("x-holosol-cache"),
                "wall_ts": round(t_wall, 3),
            }

        with concurrent.futures.ThreadPoolExecutor(max_workers=len(eps)) as ex:
            futs = [ex.submit(worker, ep) for ep in eps]
            for f in concurrent.futures.as_completed(futs):
                eid, rec = f.result()
                results_this_round[eid] = rec

        valid_heights = [v["height"] for v in results_this_round.values() if v["height"] is not None]
        max_h = max(valid_heights) if valid_heights else None
        base_h = results_this_round.get(baseline_id, {}).get("height")

        for ep in eps:
            eid = ep["id"]
            rec = results_this_round[eid]
            if rec["height"] is not None:
                per_ep_rtts[eid].append(rec["latency_ms"])
                if max_h is not None:
                    delta_max = rec["height"] - max_h
                    rec["delta_vs_leader"] = delta_max
                    per_ep_vs_max[eid].append(delta_max)
                    if delta_max == 0:
                        per_ep_wins[eid] += 1
                if base_h is not None:
                    delta_base = rec["height"] - base_h
                    rec["delta_vs_baseline"] = delta_base
                    per_ep_vs_base[eid].append(delta_base)

        round_records.append(
            {
                "round": r_idx + 1,
                "max_height": max_h,
                "baseline_id": baseline_id,
                "baseline_height": base_h,
                "endpoints": results_this_round,
            }
        )

    for c in clients.values():
        c.close()

    summary: list[dict[str, Any]] = []
    for ep in eps:
        eid = ep["id"]
        vm = per_ep_vs_max[eid]
        vb = per_ep_vs_base[eid]
        summary.append(
            {
                "id": eid,
                "label": ep["label"],
                "url": ep["display_url"],
                "valid_rounds": len(vm),
                "leader_tie_or_win_rounds": per_ep_wins[eid],
                "leader_win_pct": round((100.0 * per_ep_wins[eid] / len(vm)), 1) if vm else 0.0,
                "mean_delta_vs_leader": round(statistics.fmean(vm), 2) if vm else None,
                "min_delta_vs_leader": min(vm) if vm else None,
                "mean_delta_vs_baseline": round(statistics.fmean(vb), 2) if vb else None,
                "median_delta_vs_baseline": round(statistics.median(vb), 2) if vb else None,
                "ahead_of_baseline_rounds": sum(1 for x in vb if x > 0),
                "tied_baseline_rounds": sum(1 for x in vb if x == 0),
                "behind_baseline_rounds": sum(1 for x in vb if x < 0),
                "race_latency": summarize_ms(per_ep_rtts[eid]),
            }
        )

    return {
        "method": payload["method"],
        "params": payload.get("params", []),
        "rounds": rounds,
        "interval_s": interval_s,
        "baseline_id": baseline_id,
        "summary": summary,
        "raw_rounds": round_records,
    }


def run_lead_suite(
    endpoints: dict[str, list[dict[str, Any]]],
    user_agent: str,
    sol_rounds: int,
    evm_rounds: int,
) -> dict[str, Any]:
    print("\n=== SUITE B: SYNCHRONIZED SLOT LEAD & BLOCK TIP LEAD ===", flush=True)
    sol_live = [e for e in endpoints["solana"] if e["id"] not in ("ankr_solana", "drpc_solana")]
    eth_live = [e for e in endpoints["ethereum"] if e["id"] != "ankr_eth"]
    base_live = [e for e in endpoints["base"] if e["id"] != "ankr_base"]

    def parse_sol_slot(v: Any) -> int | None:
        return int(v) if isinstance(v, int) and v > 0 else None

    def parse_hex_blk(v: Any) -> int | None:
        if isinstance(v, str) and v.startswith("0x"):
            return int(v, 16)
        return None

    print("-- Solana getSlot (processed) synchronized race --", flush=True)
    sol_processed = run_sync_tip_race(
        sol_live,
        {"jsonrpc": "2.0", "id": 1, "method": "getSlot", "params": [{"commitment": "processed"}]},
        parse_sol_slot,
        user_agent,
        rounds=sol_rounds,
        interval_s=1.2,
        baseline_id="solana_mainnet_beta",
    )
    for row in sol_processed["summary"]:
        print(
            f"  {row['id']:22s} wins={row['leader_tie_or_win_rounds']:2d}/{row['valid_rounds']} "
            f"({row['leader_win_pct']:5.1f}%) vs_max={str(row['mean_delta_vs_leader']):>6s} "
            f"vs_solana_foundation={str(row['mean_delta_vs_baseline']):>6s} "
            f"(ahead={row['ahead_of_baseline_rounds']}, tied={row['tied_baseline_rounds']}, behind={row['behind_baseline_rounds']}) "
            f"p50={row['race_latency']['p50_ms']}ms",
            flush=True,
        )

    print("-- Solana getSlot (confirmed) synchronized race --", flush=True)
    sol_confirmed = run_sync_tip_race(
        sol_live,
        {"jsonrpc": "2.0", "id": 1, "method": "getSlot", "params": [{"commitment": "confirmed"}]},
        parse_sol_slot,
        user_agent,
        rounds=sol_rounds,
        interval_s=1.2,
        baseline_id="solana_mainnet_beta",
    )
    for row in sol_confirmed["summary"]:
        print(
            f"  {row['id']:22s} wins={row['leader_tie_or_win_rounds']:2d}/{row['valid_rounds']} "
            f"({row['leader_win_pct']:5.1f}%) vs_max={str(row['mean_delta_vs_leader']):>6s} "
            f"vs_solana_foundation={str(row['mean_delta_vs_baseline']):>6s} "
            f"(ahead={row['ahead_of_baseline_rounds']}, tied={row['tied_baseline_rounds']}, behind={row['behind_baseline_rounds']}) "
            f"p50={row['race_latency']['p50_ms']}ms",
            flush=True,
        )

    print("-- Base eth_blockNumber synchronized race --", flush=True)
    base_race = run_sync_tip_race(
        base_live,
        {"jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": []},
        parse_hex_blk,
        user_agent,
        rounds=evm_rounds,
        interval_s=1.5,
        baseline_id="publicnode_base",
    )
    for row in base_race["summary"]:
        print(
            f"  {row['id']:22s} wins={row['leader_tie_or_win_rounds']:2d}/{row['valid_rounds']} "
            f"({row['leader_win_pct']:5.1f}%) vs_max={str(row['mean_delta_vs_leader']):>6s} "
            f"vs_publicnode={str(row['mean_delta_vs_baseline']):>6s} p50={row['race_latency']['p50_ms']}ms",
            flush=True,
        )

    print("-- Ethereum eth_blockNumber synchronized race --", flush=True)
    eth_race = run_sync_tip_race(
        eth_live,
        {"jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": []},
        parse_hex_blk,
        user_agent,
        rounds=evm_rounds,
        interval_s=2.0,
        baseline_id="publicnode_eth",
    )
    for row in eth_race["summary"]:
        print(
            f"  {row['id']:22s} wins={row['leader_tie_or_win_rounds']:2d}/{row['valid_rounds']} "
            f"({row['leader_win_pct']:5.1f}%) vs_max={str(row['mean_delta_vs_leader']):>6s} "
            f"vs_publicnode={str(row['mean_delta_vs_baseline']):>6s} p50={row['race_latency']['p50_ms']}ms",
            flush=True,
        )

    return {
        "solana_processed": sol_processed,
        "solana_confirmed": sol_confirmed,
        "base_block_tip": base_race,
        "ethereum_block_tip": eth_race,
    }


def run_gma10k_suite(
    endpoints: dict[str, list[dict[str, Any]]],
    fixture_path: pathlib.Path,
    user_agent: str,
) -> dict[str, Any]:
    print("\n=== SUITE C: 10,000-KEY getMultipleAccounts CHUNKING ===", flush=True)
    fx = json.loads(fixture_path.read_text())
    keys_10k: list[str] = fx["pubkeys"][:10000]
    assert len(keys_10k) == 10000, f"Expected 10,000 keys, got {len(keys_10k)}"

    # Use dataSlice(0, 0) so response measures real account lookup/chunking/reassembly
    # across 10,000 unique mainnet accounts cleanly without blowing up 100 MB raw account blobs
    cfg = {"encoding": "base64", "dataSlice": {"offset": 0, "length": 0}, "commitment": "confirmed"}
    payload_10k = {"jsonrpc": "2.0", "id": 10000, "method": "getMultipleAccounts", "params": [keys_10k, cfg]}
    payload_101 = {"jsonrpc": "2.0", "id": 101, "method": "getMultipleAccounts", "params": [keys_10k[:101], cfg]}

    single_10k_results: list[dict[str, Any]] = []
    single_101_results: list[dict[str, Any]] = []

    print("-- Single JSON-RPC call: 10,000 keys --", flush=True)
    for ep in endpoints["solana"]:
        if ep["id"] in ("holosol_chi1", "holosol_lt1"):
            # Bare-metal Agave leaves enforce native 100-key limit; auto-chunking lives on holosol.xyz edge
            continue
        client = KeepAliveJsonRpcClient(ep["url"], user_agent, ep["headers"], timeout=90.0, keep_alive=False)
        res = client.post(payload_10k, timeout=90.0)
        client.close()
        val_len = 0
        non_null = 0
        slot = None
        order_spot_ok = False
        if res["ok"] and isinstance(res["result"], dict):
            vals = res["result"].get("value") or []
            val_len = len(vals)
            non_null = sum(1 for v in vals if v is not None)
            slot = (res["result"].get("context") or {}).get("slot")
            # Spot check index 0 (System Program: executable=True) & index 1 (Token Program: executable=True)
            if val_len == 10000 and isinstance(vals[0], dict) and isinstance(vals[1], dict):
                order_spot_ok = bool(vals[0].get("executable") and vals[1].get("executable"))
        rec = {
            "id": ep["id"],
            "label": ep["label"],
            "url": ep["display_url"],
            "keys_requested": 10000,
            "ok": res["ok"] and val_len == 10000,
            "http_status": res["http_status"],
            "latency_ms": res["latency_ms"],
            "response_bytes": res["bytes"],
            "accounts_returned": val_len,
            "non_null_accounts": non_null,
            "slot": slot,
            "order_spot_check_ok": order_spot_ok,
            "headers": res["headers"],
            "error": res["rpc_error"] or res["raw_snippet"],
        }
        single_10k_results.append(rec)
        print(
            f"  {ep['id']:22s} ok={str(rec['ok']):5s} HTTP={rec['http_status']} {rec['latency_ms']:8.1f}ms "
            f"returned={val_len:5d} non_null={non_null:5d} hdrs={rec['headers']} err={str(rec['error'])[:80] if rec['error'] else '-'}",
            flush=True,
        )

    print("-- Single JSON-RPC call: 101 keys (standard 100-key threshold probe) --", flush=True)
    for ep in endpoints["solana"]:
        if ep["id"] in ("holosol_chi1", "holosol_lt1"):
            continue
        client = KeepAliveJsonRpcClient(ep["url"], user_agent, ep["headers"], timeout=30.0, keep_alive=False)
        res = client.post(payload_101, timeout=30.0)
        client.close()
        val_len = len((res["result"] or {}).get("value") or []) if res["ok"] and isinstance(res["result"], dict) else 0
        rec = {
            "id": ep["id"],
            "label": ep["label"],
            "url": ep["display_url"],
            "keys_requested": 101,
            "ok": res["ok"] and val_len == 101,
            "http_status": res["http_status"],
            "latency_ms": res["latency_ms"],
            "accounts_returned": val_len,
            "headers": res["headers"],
            "error": res["rpc_error"] or res["raw_snippet"],
        }
        single_101_results.append(rec)
        print(
            f"  {ep['id']:22s} ok={str(rec['ok']):5s} HTTP={rec['http_status']} {rec['latency_ms']:8.1f}ms "
            f"returned={val_len:3d} err={str(rec['error'])[:80] if rec['error'] else '-'}",
            flush=True,
        )

    # Client-side 100-key chunked 10,000-key sweep (100 chunks, concurrency 6) across bare-metal chi-1, lt-1, and public baseline
    print("-- Client-side chunked 10,000 keys (100x100 chunks, concurrency 6) --", flush=True)
    chunked_results: list[dict[str, Any]] = []
    chunks_100 = [keys_10k[i : i + 100] for i in range(0, 10000, 100)]

    for ep in endpoints["solana"]:
        if ep["id"] not in ("holosol_chi1", "holosol_lt1", "solana_mainnet_beta", "publicnode_solana"):
            continue
        chunk_size = 100
        test_chunks = chunks_100
        # For public RPCs, cap early on repeated 429/403 so we stay polite and record exact failure rate honestly
        is_public = not ep["is_holosol"]
        t0 = time.perf_counter()
        ok_chunks = 0
        err_chunks = 0
        total_accounts = 0
        total_non_null = 0
        chunk_rtts: list[float] = []
        status_counts: dict[str, int] = {}
        first_err = None
        stop_flag = threading.Event()

        def run_chunk(idx_keys: tuple[int, list[str]]) -> dict[str, Any]:
            idx, ckeys = idx_keys
            if stop_flag.is_set():
                return {"skipped": True}
            c = KeepAliveJsonRpcClient(ep["url"], user_agent, ep["headers"], timeout=20.0, keep_alive=False)
            r = c.post({"jsonrpc": "2.0", "id": idx + 1, "method": "getMultipleAccounts", "params": [ckeys, cfg]})
            c.close()
            if is_public and not r["ok"] and r["http_status"] in (403, 429):
                stop_flag.set()
            return r

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            for r in ex.map(run_chunk, list(enumerate(test_chunks))):
                if r.get("skipped"):
                    continue
                st = str(r["http_status"])
                status_counts[st] = status_counts.get(st, 0) + 1
                if r["ok"] and isinstance(r["result"], dict):
                    vals = r["result"].get("value") or []
                    ok_chunks += 1
                    total_accounts += len(vals)
                    total_non_null += sum(1 for v in vals if v is not None)
                    chunk_rtts.append(r["latency_ms"])
                else:
                    err_chunks += 1
                    if first_err is None:
                        first_err = r["rpc_error"] or r["raw_snippet"]

        wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        rec = {
            "id": ep["id"],
            "label": ep["label"],
            "url": ep["display_url"],
            "chunk_size": chunk_size,
            "total_chunks_planned": len(test_chunks),
            "concurrency": 6,
            "ok_chunks": ok_chunks,
            "err_chunks": err_chunks,
            "aborted_early_on_rate_or_cap": stop_flag.is_set(),
            "accounts_returned": total_accounts,
            "non_null_accounts": total_non_null,
            "wall_ms": wall_ms,
            "chunk_latency": summarize_ms(chunk_rtts),
            "http_statuses": status_counts,
            "error_sample": first_err,
        }
        chunked_results.append(rec)
        print(
            f"  {ep['id']:22s} chunks={ok_chunks:3d}/{len(test_chunks)} err={err_chunks:2d} "
            f"wall={wall_ms:8.1f}ms accts={total_accounts:5d} non_null={total_non_null:5d} "
            f"chunk_p50={rec['chunk_latency']['p50_ms']}ms statuses={status_counts}",
            flush=True,
        )

    return {
        "fixture_count": len(keys_10k),
        "fixture_sampled_slot": fx.get("sampledAtSlot"),
        "data_slice": cfg["dataSlice"],
        "single_call_10000_keys": single_10k_results,
        "single_call_101_keys": single_101_results,
        "client_chunked_100x100": chunked_results,
    }


def run_getlogs500k_suite(
    endpoints: dict[str, list[dict[str, Any]]],
    user_agent: str,
) -> dict[str, Any]:
    print("\n=== SUITE D: 500,000-BLOCK eth_getLogs (Base + Ethereum) ===", flush=True)

    def fetch_latest_block(ep: dict[str, Any]) -> int:
        c = KeepAliveJsonRpcClient(ep["url"], user_agent, ep["headers"], timeout=12.0, keep_alive=False)
        r = c.post({"jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": []})
        c.close()
        assert r["ok"] and isinstance(r["result"], str), f"Failed eth_blockNumber on {ep['id']}: {r}"
        return int(r["result"], 16)

    base_ep_ref = next(e for e in endpoints["base"] if e["id"] == "holosol_chi1_base")
    eth_ep_ref = next(e for e in endpoints["ethereum"] if e["id"] == "holosol_lt1_eth")
    base_tip = fetch_latest_block(base_ep_ref)
    eth_tip = fetch_latest_block(eth_ep_ref)

    # Use a deterministic 500,000-block window slightly behind head (-20 blocks) so every RPC has finalized tip
    base_to = base_tip - 20
    base_from = base_to - 499_999
    eth_to = eth_tip - 20
    eth_from = eth_to - 499_999

    configs = [
        {
            "chain": "base",
            "eps": endpoints["base"],
            "shard_id": "holosol_chi1_base",
            "from_block": base_from,
            "to_block": base_to,
            "span_blocks": base_to - base_from + 1,
            "address": BASE_UNIV2_FACTORY,
            "topics": None,
            "filter_label": "Base Uniswap V2 Factory (0x8909...8eC6) PairCreated logs",
        },
        {
            "chain": "ethereum",
            "eps": endpoints["ethereum"],
            "shard_id": "holosol_lt1_eth",
            "from_block": eth_from,
            "to_block": eth_to,
            "span_blocks": eth_to - eth_from + 1,
            "address": ETH_UNIV3_FACTORY,
            "topics": [UNIV3_POOL_CREATED_TOPIC],
            "filter_label": "Ethereum Uniswap V3 Factory (0x1F98...F984) PoolCreated logs",
        },
    ]

    out: dict[str, Any] = {}
    for cfg in configs:
        chain = cfg["chain"]
        print(
            f"-- {chain.upper()} 500,000-block single-call eth_getLogs ({cfg['from_block']}..{cfg['to_block']}) --",
            flush=True,
        )
        flt: dict[str, Any] = {
            "fromBlock": hex(cfg["from_block"]),
            "toBlock": hex(cfg["to_block"]),
            "address": cfg["address"],
        }
        if cfg["topics"]:
            flt["topics"] = cfg["topics"]
        payload_500k = {"jsonrpc": "2.0", "id": 500000, "method": "eth_getLogs", "params": [flt]}

        single_results: list[dict[str, Any]] = []
        for ep in cfg["eps"]:
            if ep["id"] == cfg["shard_id"]:
                # Direct shard is tested with 5k chunks below; edge does 500k auto-splitting
                continue
            c = KeepAliveJsonRpcClient(ep["url"], user_agent, ep["headers"], timeout=120.0, keep_alive=False)
            res = c.post(payload_500k, timeout=120.0)
            c.close()
            logs_count = len(res["result"]) if res["ok"] and isinstance(res["result"], list) else 0
            rec = {
                "id": ep["id"],
                "label": ep["label"],
                "url": ep["display_url"],
                "span_blocks": cfg["span_blocks"],
                "ok": res["ok"] and isinstance(res["result"], list),
                "http_status": res["http_status"],
                "latency_ms": res["latency_ms"],
                "response_bytes": res["bytes"],
                "logs_returned": logs_count,
                "headers": res["headers"],
                "error": res["rpc_error"] or res["raw_snippet"],
            }
            single_results.append(rec)
            print(
                f"  {ep['id']:22s} ok={str(rec['ok']):5s} HTTP={rec['http_status']} {rec['latency_ms']:8.1f}ms "
                f"logs={logs_count:5d} hdrs={rec['headers']} err={str(rec['error'])[:85] if rec['error'] else '-'}",
                flush=True,
            )

        # Also test direct bare-metal shard 100x 5,000-block chunked sweep (concurrency 6) for ground-truth log count + shard speed
        shard_ep = next(e for e in cfg["eps"] if e["id"] == cfg["shard_id"])
        print(f"-- {chain.upper()} bare-metal shard ({shard_ep['id']}) 100x5,000-block sweep --", flush=True)
        windows = []
        b = cfg["from_block"]
        while b <= cfg["to_block"]:
            windows.append((b, min(b + 4999, cfg["to_block"])))
            b += 5000

        t0 = time.perf_counter()
        ok_w = 0
        err_w = 0
        total_logs = 0
        w_rtts: list[float] = []
        statuses: dict[str, int] = {}
        first_err = None

        def run_win(item: tuple[int, tuple[int, int]]) -> dict[str, Any]:
            idx, (s, e) = item
            wflt = dict(flt)
            wflt["fromBlock"] = hex(s)
            wflt["toBlock"] = hex(e)
            c = KeepAliveJsonRpcClient(shard_ep["url"], user_agent, shard_ep["headers"], timeout=25.0, keep_alive=False)
            r = c.post({"jsonrpc": "2.0", "id": idx + 1, "method": "eth_getLogs", "params": [wflt]}, timeout=25.0)
            c.close()
            return r

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            for r in ex.map(run_win, list(enumerate(windows))):
                st = str(r["http_status"])
                statuses[st] = statuses.get(st, 0) + 1
                if r["ok"] and isinstance(r["result"], list):
                    ok_w += 1
                    total_logs += len(r["result"])
                    w_rtts.append(r["latency_ms"])
                else:
                    err_w += 1
                    if first_err is None:
                        first_err = r["rpc_error"] or r["raw_snippet"]

        wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        shard_summary = {
            "id": shard_ep["id"],
            "label": shard_ep["label"],
            "url": shard_ep["display_url"],
            "windows_total": len(windows),
            "window_size_blocks": 5000,
            "concurrency": 6,
            "ok_windows": ok_w,
            "err_windows": err_w,
            "logs_returned": total_logs,
            "wall_ms": wall_ms,
            "window_latency": summarize_ms(w_rtts),
            "http_statuses": statuses,
            "error_sample": first_err,
        }
        print(
            f"  {shard_ep['id']:22s} windows={ok_w:3d}/{len(windows)} err={err_w:2d} "
            f"wall={wall_ms:8.1f}ms logs={total_logs:5d} win_p50={shard_summary['window_latency']['p50_ms']}ms",
            flush=True,
        )

        out[chain] = {
            "filter_label": cfg["filter_label"],
            "address": cfg["address"],
            "topics": cfg["topics"],
            "from_block": cfg["from_block"],
            "to_block": cfg["to_block"],
            "span_blocks": cfg["span_blocks"],
            "single_call_500k": single_results,
            "bare_metal_shard_100x5k": shard_summary,
        }

    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Holosol SuperRPC Reproducible Live Benchmark Suite")
    ap.add_argument("--suites", default="all", help="Comma list: latency,lead,gma10k,getlogs500k or all")
    ap.add_argument("--user-agent", default=DEFAULT_UA, help="HTTP User-Agent header")
    ap.add_argument("--token-file", default=None, help="Optional file containing Holosol API/fleet token (read in memory only)")
    ap.add_argument("--holosol-session-url", default=None, help="Optional plain session URL https://holosol.xyz/s/<token>")
    ap.add_argument("--warm-samples", type=int, default=15, help="Warm keep-alive latency samples per endpoint")
    ap.add_argument("--cold-samples", type=int, default=5, help="Cold TLS latency samples per endpoint")
    ap.add_argument("--sol-lead-rounds", type=int, default=15, help="Synchronized Solana slot-lead rounds")
    ap.add_argument("--evm-lead-rounds", type=int, default=10, help="Synchronized EVM block-lead rounds")
    ap.add_argument(
        "--fixture",
        default=str(pathlib.Path(__file__).resolve().parent / "fixtures" / "solana_10k_pubkeys.json"),
        help="Path to 10,000 real Solana mainnet pubkeys fixture JSON",
    )
    ap.add_argument(
        "--out",
        default=None,
        help="Output JSON receipt path (defaults to receipts/bench-<UTC>.json)",
    )
    args = ap.parse_args()

    secrets: list[str] = []
    holosol_token = os.environ.get("HOLOSOL_API_KEY") or os.environ.get("HOLOSOL_FLEET_TOKEN")
    if args.token_file:
        p = pathlib.Path(args.token_file).expanduser()
        if p.exists():
            holosol_token = p.read_text().strip()
    if holosol_token:
        secrets.append(holosol_token)
    if args.holosol_session_url:
        secrets.append(args.holosol_session_url)

    suites = {"latency", "lead", "gma10k", "getlogs500k"} if args.suites == "all" else {
        s.strip().lower() for s in args.suites.split(",") if s.strip()
    }

    endpoints = build_endpoints(holosol_token, args.holosol_session_url)
    started_utc = dt.datetime.now(dt.timezone.utc).isoformat()
    t_all = time.perf_counter()

    receipt: dict[str, Any] = {
        "schemaVersion": "1.0.0",
        "benchmark": "holosol-live-rpc-benchmarks",
        "startedUtc": started_utc,
        "clientEnvironment": {
            "python": platform.python_version(),
            "os": f"{platform.system()} {platform.release()}",
            "arch": platform.machine(),
            "authMode": (
                "session-plain-url"
                if args.holosol_session_url
                else ("bearer-token-in-memory" if holosol_token else "unauthenticated")
            ),
            "note": "Measured from single vantage point over public internet HTTPS; all tokens and IPs redacted.",
        },
        "suitesRun": sorted(suites),
        "results": {},
    }

    if "latency" in suites:
        receipt["results"]["latency"] = run_latency_suite(
            endpoints, args.user_agent, args.warm_samples, args.cold_samples
        )
    if "lead" in suites:
        receipt["results"]["lead"] = run_lead_suite(
            endpoints, args.user_agent, args.sol_lead_rounds, args.evm_lead_rounds
        )
    if "gma10k" in suites:
        receipt["results"]["gma10k"] = run_gma10k_suite(
            endpoints, pathlib.Path(args.fixture), args.user_agent
        )
    if "getlogs500k" in suites:
        receipt["results"]["getlogs500k"] = run_getlogs500k_suite(endpoints, args.user_agent)

    receipt["finishedUtc"] = dt.datetime.now(dt.timezone.utc).isoformat()
    receipt["totalDurationSec"] = round(time.perf_counter() - t_all, 2)

    safe_receipt = sanitize_obj(receipt, secrets)
    out_path = (
        pathlib.Path(args.out)
        if args.out
        else pathlib.Path(__file__).resolve().parent
        / "receipts"
        / f"bench-{dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')}.json"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(safe_receipt, indent=2)
    # Final defensive sweep: guarantee zero secrets or IPv4s ever hit disk
    for sec in secrets:
        assert not sec or sec not in serialized, "Secret leak detected before write!"
    assert not IPV4_RE.search(serialized), "Raw IPv4 detected before write!"
    out_path.write_text(serialized + "\n")
    print(f"\nWrote sanitized raw JSON receipt: {out_path} ({len(serialized)} bytes)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
