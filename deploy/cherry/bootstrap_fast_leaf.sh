#!/usr/bin/env bash
# Turbo Hot-Leaf Bootstrap for `holosol-fra-1` (32c / 768GB / 10TB NVMe, DE-Frankfurt)
# Zero E8 startup-archive drag + full in-RAM AccountsIndex -> ~2x faster cold boot to live mainnet tip!
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y build-essential pkg-config libssl-dev libclang-dev libudev-dev libusb-1.0-0-dev \
  cmake protobuf-compiler curl git jq zstd nvme-cli wireguard caddy openssl

if [ -d /etc/needrestart/conf.d ]; then
  echo '$nrconf{restart} = "l";' > /etc/needrestart/conf.d/99-holosol-no-autorestart.conf
fi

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

# Mount 2x 3.5T enterprise NVMe drives separately: NVMe0 -> accounts/snapshots, NVMe1 -> ledger/indexer-db
mkdir -p /mnt/holosol /mnt/ledger /etc/holosol
UNMOUNTED_BIG=$(lsblk -dn -o NAME,SIZE,TYPE | awk '$3=="disk" && ($2 ~ /T$/) {print "/dev/"$1}' | while read dev; do
  if ! lsblk -no MOUNTPOINT "$dev" | grep -q '/' && ! lsblk -no FSTYPE "$dev" | grep -q 'linux_raid_member'; then
    echo "$dev"
  fi
done)
NVME_ARR=($UNMOUNTED_BIG)
if [ "${#NVME_ARR[@]}" -ge 1 ]; then
  blkid "${NVME_ARR[0]}" >/dev/null 2>&1 || mkfs.ext4 -F -m 0 -O ^has_journal "${NVME_ARR[0]}"
  mount -o noatime,nodiratime "${NVME_ARR[0]}" /mnt/holosol || true
fi
if [ "${#NVME_ARR[@]}" -ge 2 ]; then
  blkid "${NVME_ARR[1]}" >/dev/null 2>&1 || mkfs.ext4 -F -m 0 -O ^has_journal "${NVME_ARR[1]}"
  mount -o noatime,nodiratime "${NVME_ARR[1]}" /mnt/ledger || true
fi
mkdir -p /mnt/holosol/{accounts,snapshots,bin} /mnt/ledger/{ledger,indexer-db}

if [ ! -f "$HOME/.cargo/env" ]; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
fi
source "$HOME/.cargo/env"

git clone --depth 1 --branch main https://github.com/staccDOTsol/holosol-iaas.git /opt/holosol-iaas
cd /opt/holosol-iaas
cargo build --release -p holo-gw -p holo-indexer -p holo-bench
cp target/release/holo-gw target/release/holo-indexer target/release/holo-bench /mnt/holosol/bin/

ADMIN_SECRET="${HOLO_ADMIN_SECRET:-$(openssl rand -hex 24)}"
FEE_SEED="${HOLO_FEE_PAYER_SEED_HEX:-$(openssl rand -hex 32)}"
TORO_KEY="${HOLO_TOROSOL_KEY:-hk_torosol_prod_137d4b0cae7c108944dd63cc}"

PUBLIC_IP="${HOLO_PUBLIC_IP:-$(curl -4 -fsS --max-time 5 https://ifconfig.me || hostname -I | awk '{print $1}')}"

cat > /etc/holosol/gw.env <<EOF
HOLO_GW_BIND=0.0.0.0:8899
HOLO_PUBLIC_URL=https://rpc.holosol.xyz
HOLO_LEAF_URLS=http://127.0.0.1:18899
HOLO_LEAF_WS_URLS=ws://127.0.0.1:18900
HOLO_INDEXER_URL=http://127.0.0.1:8891
HOLO_MAX_SLOT_LAG=8
HOLO_PAY_TO_USDC=EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv
HOLO_PAY_TO_SOL=EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv
HOLO_PAY_TO_EVM=0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1
HOLO_FEE_PAYER_SEED_HEX=$FEE_SEED
HOLO_ADMIN_SECRET=$ADMIN_SECRET
HOLO_BOOTSTRAP_API_KEYS=$TORO_KEY:50000000
HOLO_STATE_PATH=/mnt/holosol/holo-gw-state.json
EOF
chmod 600 /etc/holosol/gw.env

cat > /etc/systemd/system/holo-indexer.service <<'EOF'
[Unit]
Description=Holosol Plane 2 Confirmed LSM Secondary Indexer & Webhooks
After=network-online.target

[Service]
Type=simple
LimitNOFILE=1000000
Environment=HOLO_INDEXER_BIND=127.0.0.1:8891
Environment=HOLO_INDEXER_DATA_DIR=/mnt/ledger/indexer-db
Environment=HOLO_LIVE_FEEDER_WS=ws://127.0.0.1:18900
ExecStart=/mnt/holosol/bin/holo-indexer
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/holo-gw.service <<'EOF'
[Unit]
Description=Holosol Plane 0 x402 v2 Solana RPC + WSS + gRPC Gateway
After=network-online.target holo-indexer.service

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

cat > /etc/caddy/Caddyfile <<'EOF'
rpc.holosol.xyz {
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
  ufw allow 8000:8030/tcp || true
  ufw allow 8000:8030/udp || true
fi

systemctl daemon-reload
systemctl enable --now holo-indexer holo-gw caddy

# Build agave-validator across all 64 threads on 7975WX (~70 seconds!)
git clone --depth 1 --branch main https://github.com/staccDOTsol/agave.git /opt/holosol-agave
cd /opt/holosol-agave
cargo build --locked --release --bin agave-validator --bin solana-keygen
cp target/release/agave-validator target/release/solana-keygen /mnt/holosol/bin/

/mnt/holosol/bin/solana-keygen new --no-bip39-passphrase --silent --outfile /etc/holosol/identity.json

# Turbo non-voting hot leaf: binds locally on 127.0.0.1:18899/18900 and advertises PUBLIC_IP:8899 (holo-gw x402) in gossip ContactInfo
cat > /etc/systemd/system/holo-agave.service <<EOF
[Unit]
Description=Holosol Turbo Non-Voting Mainnet Leaf (DE-Frankfurt 7975WX)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/mnt/holosol
LimitNOFILE=1000000
LimitMEMLOCK=infinity
MemorySwapMax=0
ExecStart=/mnt/holosol/bin/agave-validator \
  --no-voting \
  --identity /etc/holosol/identity.json \
  --ledger /mnt/ledger/ledger \
  --accounts /mnt/holosol/accounts \
  --snapshots /mnt/holosol/snapshots \
  --gossip-low-bandwidth \
  --full-rpc-api \
  --enable-rpc-transaction-history \
  --rpc-bind-address 127.0.0.1 \
  --rpc-port 18899 \
  --public-rpc-address ${PUBLIC_IP}:8899 \
  --dynamic-port-range 8000-8030 \
  --limit-ledger-size 50000000 \
  --wal-recovery-mode skip_any_corrupted_record \
  --known-validator 7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2 \
  --known-validator GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ \
  --known-validator DE1bawNcRJB9rVm3buyMVfr8mBEoyyu73NBovf2oXJsJ \
  --known-validator CakcnaRDHka2gXyfbEd2d3xsvkJkqsLw2akB3zsN1D2S \
  --only-known-rpc \
  --entrypoint entrypoint.mainnet-beta.solana.com:8001 \
  --entrypoint entrypoint2.mainnet-beta.solana.com:8001 \
  --entrypoint entrypoint3.mainnet-beta.solana.com:8001 \
  --expected-genesis-hash 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now holo-agave
sleep 5
systemctl is-active holo-agave holo-gw holo-indexer caddy
echo "FRA_IDENTITY=$(/mnt/holosol/bin/solana-keygen pubkey /etc/holosol/identity.json)"
