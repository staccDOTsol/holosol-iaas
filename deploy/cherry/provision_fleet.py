#!/usr/bin/env python3
"""
Day-1 Holosol IaaS Cherry Servers Bare-Metal Fleet Provisioner (FRA + CHI 3-node split).

Provisions:
  1. holo-leaf-1  (eu_fra_1, 64GB ECC NVMe) -> Plane 0 (holo-gw) + Plane 1 (non-voting Holosol Agave) + VLAN snapshot mirror
  2. holo-leaf-2  (us_chi_1, 64GB ECC NVMe) -> Plane 0 (holo-gw) + Plane 1 (non-voting Holosol Agave)
  3. holo-index-1 (eu_fra_1, 128-256GB ECC, 2x3.84TB NVMe) -> Plane 2 (holo-indexer Fjall LSM + Yellowstone gRPC + Webhooks) + Plane 3 (E8-LZ4 archive)

Default mode is --dry-run (prints exact Cherry API payloads & costs without spending).
Pass --execute once CHERRY_AUTH_TOKEN & CHERRY_PROJECT_ID are funded.
"""

import argparse
import base64
import json
import os
import pathlib
import sys
import urllib.request

CHERRY_API = "https://api.cherryservers.com/v1"
ROOT = pathlib.Path(__file__).resolve().parent


def load_script(name: str, replacements: dict[str, str]) -> str:
    txt = (ROOT / name).read_text()
    for k, v in replacements.items():
        txt = txt.replace(f"__{k}__", v)
    return txt


def cherry_req(method: str, path: str, token: str, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        f"{CHERRY_API}{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode())


def main():
    p = argparse.ArgumentParser(description="Provision Day-1 Holosol FRA+CHI 3-node Cherry fleet")
    p.add_argument("--execute", action="store_true", help="Actually order servers via Cherry API")
    p.add_argument("--project-id", default=os.environ.get("CHERRY_PROJECT_ID", ""))
    p.add_argument("--token", default=os.environ.get("CHERRY_AUTH_TOKEN", ""))
    p.add_argument("--public-url", default=os.environ.get("HOLO_PUBLIC_URL", "https://rpc.holosol.xyz"))
    p.add_argument("--leaf-plan", default="epyc_7313p_64g_nvme")
    p.add_argument("--indexer-plan", default="epyc_9354p_256g_nvme")
    p.add_argument("--admin-secret", default=os.environ.get("HOLO_ADMIN_SECRET", "CHANGE_ME_ADMIN_SECRET"))
    p.add_argument("--pay-to-usdc", default=os.environ.get("HOLO_PAY_TO_USDC", "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv"))
    p.add_argument("--pay-to-sol", default=os.environ.get("HOLO_PAY_TO_SOL", "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv"))
    p.add_argument("--pay-to-evm", default=os.environ.get("HOLO_PAY_TO_EVM", "0x000000000000000000000000000000000000dEaD"))
    p.add_argument("--ssh-key-id", default=os.environ.get("CHERRY_SSH_KEY_ID", ""))
    args = p.parse_args()

    common = {
        "PUBLIC_URL": args.public_url,
        "ADMIN_SECRET": args.admin_secret,
        "PAY_TO_USDC": args.pay_to_usdc,
        "PAY_TO_SOL": args.pay_to_sol,
        "PAY_TO_EVM": args.pay_to_evm,
    }

    nodes = [
        {
            "hostname": "holo-index-1-fra",
            "region": "eu_fra_1",
            "plan": args.indexer_plan,
            "role": "plane2-indexer-plane3-archive",
            "user_data": load_script("cloud-init-indexer.sh", common),
        },
        {
            "hostname": "holo-leaf-1-fra",
            "region": "eu_fra_1",
            "plan": args.leaf_plan,
            "role": "plane0-gw-plane1-leaf",
            "user_data": load_script("cloud-init-leaf.sh", {**common, "REGION": "eu_fra_1"}),
        },
        {
            "hostname": "holo-leaf-2-chi",
            "region": "us_chi_1",
            "plan": args.leaf_plan,
            "role": "plane0-gw-plane1-leaf",
            "user_data": load_script("cloud-init-leaf.sh", {**common, "REGION": "us_chi_1"}),
        },
    ]

    if not args.execute:
        print("=== DRY RUN (pass --execute after funding Cherry Servers account) ===")
        for n in nodes:
            print(f"  - {n['hostname']:18s} | region={n['region']} | plan={n['plan']} | role={n['role']}")
        print(f"\nPublic URL: {args.public_url}")
        print("Est. monthly COGS: ~$770-$1,030/mo (300 TB free outbound egress, 10 Gbps ports)")
        return

    if not args.token or not args.project_id:
        print("ERROR: CHERRY_AUTH_TOKEN and CHERRY_PROJECT_ID required for --execute", file=sys.stderr)
        sys.exit(1)

    receipts = []
    for n in nodes:
        body = {
            "plan": n["plan"],
            "hostname": n["hostname"],
            "image": "ubuntu_24_04_64bit",
            "region": n["region"],
            "user_data": base64.b64encode(n["user_data"].encode()).decode(),
            "tags": {"stack": "holosol-iaas", "role": n["role"]},
        }
        if args.ssh_key_id:
            body["ssh_keys"] = [int(args.ssh_key_id)]
        res = cherry_req("POST", f"/projects/{args.project_id}/servers", args.token, body)
        receipts.append({"hostname": n["hostname"], "id": res.get("id"), "state": res.get("state")})
        print(f"Ordered {n['hostname']} -> id={res.get('id')} state={res.get('state')}")

    out_path = ROOT / "fleet-receipts.json"
    out_path.write_text(json.dumps(receipts, indent=2))
    print(f"Saved receipts to {out_path}")


if __name__ == "__main__":
    main()
