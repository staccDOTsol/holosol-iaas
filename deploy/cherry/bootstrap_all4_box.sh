#!/usr/bin/env bash
# One-shot Day-1 All-4-Planes bootstrap for a 24c/512GB/10TB-NVMe Cherry Threadripper 7965WX (`holosol-eu-1`)
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
echo "=== [1/7] Packages, sysctl & needrestart guard ==="
apt-get update -y
apt-get install -y build-essential pkg-config libssl-dev libclang-dev libudev-dev libusb-1.0-0-dev cmake protobuf-compiler \
  curl git jq zstd btrfs-progs nvme-cli wireguard caddy ufw openssl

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

echo "=== [2/7] Mount unformatted 3.5T/4T NVMe drives for accounts/ledger/indexer & E8 archive ==="
mkdir -p /mnt/holosol /mnt/archive /etc/holosol
UNMOUNTED_BIG=$(lsblk -dn -o NAME,SIZE,TYPE | awk '$3=="disk" && ($2 ~ /T$/) {print "/dev/"$1}' | while read dev; do
  if ! lsblk -no MOUNTPOINT "$dev" | grep -q '/'; then
    if ! lsblk -no FSTYPE "$dev" | grep -q 'linux_raid_member'; then
      echo "$dev"
    fi
  fi
done)

NVME_ARR=($UNMOUNTED_BIG)
echo "Detected unused big NVMe drives: ${NVME_ARR[*]:-none}"
if [ "${#NVME_ARR[@]}" -ge 1 ]; then
  if ! blkid "${NVME_ARR[0]}" >/dev/null 2>&1; then
    mkfs.ext4 -F -m 0 -O ^has_journal "${NVME_ARR[0]}"
  fi
  mount -o noatime,nodiratime "${NVME_ARR[0]}" /mnt/holosol || true
fi
if [ "${#NVME_ARR[@]}" -ge 2 ]; then
  if ! blkid "${NVME_ARR[1]}" >/dev/null 2>&1; then
    mkfs.btrfs -f "${NVME_ARR[1]}"
  fi
  mount -o noatime,compress=zstd:3 "${NVME_ARR[1]}" /mnt/archive || true
else
  mkdir -p /mnt/holosol/archive
  ln -sfn /mnt/holosol/archive /mnt/archive
fi
mkdir -p /mnt/holosol/{ledger,accounts,snapshots,indexer-db,bin} /mnt/archive/e8

echo "=== [3/7] Install Rust & build holosol-iaas + staccDOTsol/agave (48 threads) ==="
if [ ! -f "$HOME/.cargo/env" ]; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
fi
source "$HOME/.cargo/env"

if [ ! -d /opt/holosol-iaas ]; then
  git clone --depth 1 --branch main https://github.com/staccDOTsol/holosol-iaas.git /opt/holosol-iaas
else
  git -C /opt/holosol-iaas pull --ff-only
fi
cd /opt/holosol-iaas
cargo build --release -p holo-gw -p holo-indexer -p holo-bench
cp target/release/holo-gw target/release/holo-indexer target/release/holo-bench /mnt/holosol/bin/

echo "=== [4/7] Configure Caddy HTTPS (rpc.holosol.xyz) & start holo-gw + holo-indexer IMMEDIATELY ==="
ADMIN_SECRET="${HOLO_ADMIN_SECRET:-$(openssl rand -hex 24)}"
FEE_SEED="${HOLO_FEE_PAYER_SEED_HEX:-$(openssl rand -hex 32)}"
TORO_KEY="${HOLO_TOROSOL_KEY:-hk_torosol_prod_$(openssl rand -hex 12)}"

cat > /etc/holosol/gw.env <<EOF
HOLO_GW_BIND=127.0.0.1:8080
HOLO_PUBLIC_URL=https://rpc.holosol.xyz
HOLO_LEAF_URLS=http://127.0.0.1:8899
HOLO_LEAF_WS_URLS=ws://127.0.0.1:8900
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
Description=Holosol Plane 2 + Plane 3 LSM Secondary Indexer, Webhooks & E8 Archive Daemon
After=network-online.target

[Service]
Type=simple
LimitNOFILE=1000000
Environment=HOLO_INDEXER_BIND=127.0.0.1:8891
Environment=HOLO_INDEXER_DATA_DIR=/mnt/holosol/indexer-db
Environment=HOLO_ARCHIVE_DIR=/mnt/archive/e8
Environment=HOLO_READER_BIN=/usr/local/bin/holosol-geyser-read
Environment=HOLO_LIVE_FEEDER_WS=ws://127.0.0.1:8900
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
  reverse_proxy 127.0.0.1:8080
}
EOF

systemctl daemon-reload
systemctl enable --now holo-indexer holo-gw caddy

echo "=== [5/7] Build staccDOTsol/agave (main) validator + Holosol E8-LZ4 Geyser plugin ==="
if [ ! -d /opt/holosol-agave ]; then
  git clone --depth 1 --branch main https://github.com/staccDOTsol/agave.git /opt/holosol-agave
fi
cd /opt/holosol-agave
cargo build --locked --release --bin agave-validator --bin solana-keygen
cargo build --locked --release --manifest-path holosol/geyser/Cargo.toml
cp target/release/agave-validator target/release/solana-keygen /mnt/holosol/bin/
cp holosol/geyser/target/release/libholosol_geyser.so /mnt/holosol/bin/libholosol_geyser.so
cp holosol/geyser/target/release/holosol-geyser-read /usr/local/bin/holosol-geyser-read

echo "=== [6/7] Generate non-voting node identity & Geyser config ==="
if [ ! -f /etc/holosol/identity.json ]; then
  /mnt/holosol/bin/solana-keygen new --no-bip39-passphrase --silent --outfile /etc/holosol/identity.json
fi
cat > /etc/holosol/geyser.json <<'EOF'
{
  "libpath": "/mnt/holosol/bin/libholosol_geyser.so",
  "archive_dir": "/mnt/archive/e8",
  "codec": "e8-lz4"
}
EOF

cat > /etc/systemd/system/holo-agave.service <<'EOF'
[Unit]
Description=Holosol Non-Voting Mainnet Agave Leaf + E8-LZ4 Geyser Archive
After=network-online.target

[Service]
Type=simple
LimitNOFILE=1000000
LimitMEMLOCK=infinity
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
  --geyser-plugin-config /etc/holosol/geyser.json \
  --private-rpc \
  --rpc-bind-address 127.0.0.1 \
  --rpc-port 8899 \
  --dynamic-port-range 8000-8030 \
  --known-validator 7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2 \
  --known-validator GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ \
  --known-validator DE1bawNcRJB9rVm3buyMVfr8mBEoyyu73NBovf2oXJsJ \
  --known-validator CakcnaRDHka2gXyfbEd2d3xsvkJkqsLw2akB3zsN1D2S \
  --only-known-rpc \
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

echo "=== [7/7] Start non-voting Holosol Agave + nightly E8 sealer cron ==="
cat > /etc/cron.d/holosol-seal <<'EOF'
0 */6 * * * root /usr/local/bin/holosol-geyser-read compact /mnt/archive/e8 /mnt/archive/sealed-$(date +\%Y\%m\%d-\%H) >> /var/log/holosol-seal.log 2>&1
EOF

systemctl daemon-reload
systemctl enable --now holo-agave

echo "=== BOOTSTRAP COMPLETE ==="
echo "NODE_IDENTITY=$(/mnt/holosol/bin/solana-keygen pubkey /etc/holosol/identity.json)"
echo "TOROSOL_API_KEY=$TORO_KEY"
curl -fsS http://127.0.0.1:8080/health && echo ""
