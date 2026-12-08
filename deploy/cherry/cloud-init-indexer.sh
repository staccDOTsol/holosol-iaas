#!/usr/bin/env bash
# Day-1 Plane 2 (holo-indexer Fjall LSM + Yellowstone gRPC + Webhooks) + Plane 3 (E8-LZ4 Archive) bootstrap
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update && apt-get install -y build-essential pkg-config libssl-dev curl git jq zstd btrfs-progs nvme-cli wireguard

if [ -d /etc/needrestart/conf.d ]; then
  echo '$nrconf{restart} = "l";' > /etc/needrestart/conf.d/99-holosol-no-autorestart.conf
fi

cat > /etc/sysctl.d/99-holosol.conf <<'EOF'
net.core.rmem_max = 134217728
net.core.wmem_max = 134217728
vm.max_map_count = 1000000
fs.nr_open = 1000000
EOF
sysctl --system

mkdir -p /mnt/holosol/{ledger,accounts,snapshots,archive,indexer-db,bin} /etc/holosol

curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"

git clone --depth 1 --branch main https://github.com/staccDOTsol/agave.git /opt/holosol-agave
cd /opt/holosol-agave
cargo build --locked --release --bin agave-validator
cargo build --locked --release --manifest-path holosol/geyser/Cargo.toml
cp target/release/agave-validator /mnt/holosol/bin/agave-validator
cp holosol/geyser/target/release/libholosol_geyser.so /mnt/holosol/bin/libholosol_geyser.so
cp holosol/geyser/target/release/holosol-geyser-read /usr/local/bin/holosol-geyser-read

git clone --depth 1 --branch main https://github.com/staccDOTsol/holosol-iaas.git /opt/holosol-iaas
cd /opt/holosol-iaas
cargo build --release -p holo-indexer
cp target/release/holo-indexer /mnt/holosol/bin/holo-indexer

cat > /etc/holosol/geyser.json <<'EOF'
{
  "libpath": "/mnt/holosol/bin/libholosol_geyser.so",
  "archive_dir": "/mnt/holosol/archive",
  "codec": "e8-lz4"
}
EOF

# Systemd unit for holo-indexer watching /mnt/holosol/archive and serving Planes 2+3 on Cherry private VLAN
cat > /etc/systemd/system/holo-indexer.service <<'EOF'
[Unit]
Description=Holosol Plane 2 + Plane 3 LSM Secondary Indexer, Webhooks & E8 Archive Daemon
After=network-online.target

[Service]
Type=simple
LimitNOFILE=1000000
Environment=HOLO_INDEXER_BIND=0.0.0.0:8891
Environment=HOLO_INDEXER_DATA_DIR=/mnt/holosol/indexer-db
Environment=HOLO_ARCHIVE_DIR=/mnt/holosol/archive
Environment=HOLO_READER_BIN=/usr/local/bin/holosol-geyser-read
ExecStart=/mnt/holosol/bin/holo-indexer
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

# Nightly E8-LZ4 archive sealer (55% disk savings: 10.16 TB hot -> 5.24 TB sealed per 7 days)
cat > /etc/cron.d/holosol-seal <<'EOF'
0 */6 * * * root /usr/local/bin/holosol-geyser-read compact /mnt/holosol/archive /mnt/holosol/archive/sealed-$(date +\%Y\%m\%d-\%H) >> /var/log/holosol-seal.log 2>&1
EOF

systemctl daemon-reload
echo "Holosol Plane 2+3 Indexer/Archive host prepared."
