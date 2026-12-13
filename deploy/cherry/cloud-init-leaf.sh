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

# TLS termination + bare-IP standard RPC port discovery (:8900 Solana WS, :8545 EVM JSON-RPC)
PUBLIC_HOST=$(echo "__PUBLIC_URL__" | sed -E 's|^https?://||; s|/.*||')
cat > /etc/caddy/Caddyfile <<EOF
$PUBLIC_HOST {
  reverse_proxy 127.0.0.1:8899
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
systemctl enable caddy holo-agave-leaf
echo "Holosol leaf (__REGION__) prepared; generate /etc/holosol/identity.json and deploy holo-gw binary to start."
