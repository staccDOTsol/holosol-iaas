#!/usr/bin/env bash
# Day-1 Plane 0 (holo-gw) + Plane 1 (Non-voting Holosol Agave 64GB compact-file leaf) bootstrap
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update && apt-get install -y build-essential pkg-config libssl-dev curl git jq zstd nvme-cli wireguard caddy

# Disable Ubuntu needrestart auto-restarts (lesson learned in Holosol attempt-02!)
if [ -d /etc/needrestart/conf.d ]; then
  echo '$nrconf{restart} = "l";' > /etc/needrestart/conf.d/99-holosol-no-autorestart.conf
fi

# Sysctl tuning for 10Gbps Solana shred + HTTP/WSS throughput
cat > /etc/sysctl.d/99-holosol.conf <<'EOF'
net.core.rmem_max = 134217728
net.core.wmem_max = 134217728
net.core.rmem_default = 134217728
net.core.wmem_default = 134217728
vm.max_map_count = 1000000
fs.nr_open = 1000000
net.ipv4.tcp_congestion_control = bbr
EOF
sysctl --system

mkdir -p /mnt/holosol/{ledger,accounts,snapshots,bin} /etc/holosol

# Install Rust + build staccDOTsol/agave (main) & holosol-iaas
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"

git clone --depth 1 --branch main https://github.com/staccDOTsol/agave.git /opt/holosol-agave
cd /opt/holosol-agave
cargo build --locked --release --bin agave-validator
cp target/release/agave-validator /mnt/holosol/bin/agave-validator

git clone --depth 1 --branch main https://github.com/staccDOTsol/holosol-iaas.git /opt/holosol-iaas
cd /opt/holosol-iaas
cargo build --release -p holo-gw -p holo-bench
cp target/release/holo-gw target/release/holo-bench /mnt/holosol/bin/

cat > /etc/systemd/system/holo-gw.service <<'EOF'
[Unit]
Description=Holosol Plane 0 x402 v2 Solana RPC + WSS + gRPC Gateway
After=network-online.target

[Service]
Type=simple
LimitNOFILE=1000000
EnvironmentFile=/etc/holosol/gw.env
ExecStart=/mnt/holosol/bin/holo-gw
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

PUBLIC_IP="${HOLO_PUBLIC_IP:-$(curl -4 -fsS --max-time 5 https://ifconfig.me || hostname -I | awk '{print $1}')}"

cat > /etc/holosol/gw.env <<EOF
HOLO_GW_BIND=0.0.0.0:8899
HOLO_PUBLIC_URL=__PUBLIC_URL__
HOLO_LEAF_URLS=http://127.0.0.1:18899
HOLO_LEAF_WS_URLS=ws://127.0.0.1:18900
HOLO_INDEXER_URL=http://10.42.0.10:8891
HOLO_ADMIN_SECRET=__ADMIN_SECRET__
HOLO_PAY_TO_USDC=__PAY_TO_USDC__
HOLO_PAY_TO_SOL=__PAY_TO_SOL__
HOLO_PAY_TO_EVM=__PAY_TO_EVM__
HOLO_MAX_SLOT_LAG=8
EOF

# Non-voting Holosol Agave leaf (64GB compact-file, --gossip-low-bandwidth, 0 secondary indexes)
# Binds locally on 127.0.0.1:18899/18900 while advertising PUBLIC_IP:8899 (holo-gw x402) in Solana gossip ContactInfo
cat > /etc/systemd/system/holo-agave-leaf.service <<EOF
[Unit]
Description=Holosol Non-Voting Mainnet RPC Leaf (64GB compact-file)
After=network-online.target

[Service]
Type=simple
LimitNOFILE=1000000
MemoryMax=58G
MemorySwapMax=0
ExecStart=/mnt/holosol/bin/agave-validator \
  --no-voting \
  --identity /etc/holosol/identity.json \
  --ledger /mnt/holosol/ledger \
  --accounts /mnt/holosol/accounts \
  --snapshots /mnt/holosol/snapshots \
  --accounts-index-limit compact-file \
  --full-snapshot-interval-slots 25000 \
  --incremental-snapshot-interval-slots 200 \
  --maximum-full-snapshots-to-retain 1 \
  --maximum-incremental-snapshots-to-retain 2 \
  --gossip-low-bandwidth \
  --full-rpc-api \
  --enable-rpc-transaction-history \
  --rpc-bind-address 127.0.0.1 \
  --rpc-port 18899 \
  --public-rpc-address ${PUBLIC_IP}:8899 \
  --dynamic-port-range 8000-8020 \
  --limit-ledger-size 50000000 \
  --wal-recovery-mode skip_any_corrupted_record \
  --entrypoint entrypoint.mainnet-beta.solana.com:8001 \
  --entrypoint entrypoint2.mainnet-beta.solana.com:8001 \
  --entrypoint entrypoint3.mainnet-beta.solana.com:8001 \
  --expected-genesis-hash 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

# 30s compact snapshot manifest writer (/mnt/holosol/snapshots/latest.json; zero secrets)
cat > /mnt/holosol/bin/holo-snapshot-manifest.py <<'PYEOF'
#!/usr/bin/env python3
import json, os, re, time
SNAP_DIR = "/mnt/holosol/snapshots"
FULL_RE = re.compile(r"^snapshot-(\d+)-([A-Za-z0-9]+)\.tar\.(zst|bz2|gz)$")
INC_RE = re.compile(r"^incremental-snapshot-(\d+)-(\d+)-([A-Za-z0-9]+)\.tar\.(zst|bz2|gz)$")
now = int(time.time())
fulls, incs = [], []
if os.path.isdir(SNAP_DIR):
    for name in os.listdir(SNAP_DIR):
        p = os.path.join(SNAP_DIR, name)
        if not os.path.isfile(p):
            continue
        st = os.stat(p)
        m = FULL_RE.match(name)
        if m:
            fulls.append({"filename": name, "slot": int(m.group(1)), "hash": m.group(2), "bytes": st.st_size, "ageSeconds": max(0, now - int(st.st_mtime))})
            continue
        m = INC_RE.match(name)
        if m:
            incs.append({"filename": name, "baseSlot": int(m.group(1)), "slot": int(m.group(2)), "hash": m.group(3), "bytes": st.st_size, "ageSeconds": max(0, now - int(st.st_mtime))})
fulls.sort(key=lambda x: x["slot"], reverse=True)
incs.sort(key=lambda x: x["slot"], reverse=True)
out = {
    "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
    "accountsIndex": "compact-file",
    "full": fulls[0] if fulls else None,
    "incremental": incs[0] if incs else None,
    "x402Manifest": "https://holosol.xyz/.well-known/x402.json",
}
tmp = os.path.join(SNAP_DIR, ".latest.json.tmp")
with open(tmp, "w") as f:
    json.dump(out, f, indent=2)
os.replace(tmp, os.path.join(SNAP_DIR, "latest.json"))
PYEOF
chmod 755 /mnt/holosol/bin/holo-snapshot-manifest.py

cat > /etc/systemd/system/holo-snapshot-manifest.service <<'EOF'
[Unit]
Description=Update Holosol compact snapshot latest.json manifest
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /mnt/holosol/bin/holo-snapshot-manifest.py
EOF

cat > /etc/systemd/system/holo-snapshot-manifest.timer <<'EOF'
[Unit]
Description=Refresh Holosol compact snapshot latest.json every 30s
[Timer]
OnBootSec=15s
OnUnitActiveSec=30s
[Install]
WantedBy=timers.target
EOF

# TLS termination + bare-IP standard RPC port discovery (:8900 Solana WS, :8545 EVM JSON-RPC) + compact snapshots
PUBLIC_HOST=$(echo "__PUBLIC_URL__" | sed -E 's|^https?://||; s|/.*||')
FLEET_SNAP_TOKEN="${HOLO_FLEET_SNAPSHOT_TOKEN:-__FLEET_SNAPSHOT_TOKEN__}"
cat > /etc/caddy/Caddyfile <<EOF
$PUBLIC_HOST {
  handle /snapshots/latest.json {
    root * /mnt/holosol
    file_server
  }
  @snap_fleet {
    path /snapshots/*.tar.zst
    header X-Holosol-Fleet-Token $FLEET_SNAP_TOKEN
  }
  handle @snap_fleet {
    root * /mnt/holosol
    file_server
  }
  handle /snapshots/*.tar.zst {
    reverse_proxy 127.0.0.1:8899
  }
  handle {
    reverse_proxy 127.0.0.1:8899
  }
}

:8900 {
  rewrite * /ws
  reverse_proxy 127.0.0.1:8899
}

:8545 {
  rewrite * /evm/ethereum
  reverse_proxy 127.0.0.1:8899
}
EOF

if command -v ufw >/dev/null 2>&1; then
  ufw allow 80/tcp || true
  ufw allow 443/tcp || true
  ufw allow 8899/tcp || true
  ufw allow 8900/tcp || true
  ufw allow 8545/tcp || true
  ufw allow 8000:8020/tcp || true
  ufw allow 8000:8020/udp || true
fi

systemctl daemon-reload
systemctl enable caddy holo-agave-leaf holo-snapshot-manifest.timer
systemctl start holo-snapshot-manifest.timer || true
echo "Holosol leaf (__REGION__) prepared; generate /etc/holosol/identity.json and deploy holo-gw binary to start."
