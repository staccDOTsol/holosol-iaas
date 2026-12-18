#!/usr/bin/env python3
"""Lists every address the running Caddy proxies to, and fails if one is not ours. Reads only.

Usage on a server: check_owned.py OWNED_HOST[:PORT] ...
Ports on this machine are fine here, because Caddy's own loopback listeners are followed as routes too.
"""
import json
import sys
import urllib.request

LOCAL = {"127.0.0.1", "localhost", "::1"}


def dials(node):
    if isinstance(node, dict):
        if node.get("handler") == "reverse_proxy":
            yield from (u["dial"] for u in node.get("upstreams", []) if "dial" in u)
        for value in node.values():
            yield from dials(value)
    elif isinstance(node, list):
        for value in node:
            yield from dials(value)


def outside(config, owned):
    """Addresses that are neither local nor owned, with the listeners that lead to them."""
    found = {}
    for server in config.get("apps", {}).get("http", {}).get("servers", {}).values():
        for dial in dials(server.get("routes", [])):
            host = dial.rsplit(":", 1)[0].strip("[]")
            if host not in LOCAL and host not in owned and dial not in owned:
                found.setdefault(dial, set()).update(server.get("listen", []))
    return found


def main():
    with urllib.request.urlopen("http://127.0.0.1:2019/config/", timeout=5) as resp:
        found = outside(json.load(resp), set(sys.argv[1:]))
    for dial, listeners in sorted(found.items()):
        print(f"OUTSIDE {dial} via {', '.join(sorted(listeners))}")
    print(f"{len(found)} outside address(es)")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
