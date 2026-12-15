#!/usr/bin/env bash
# Holosol Plane 3b Archival Node Bootstrap: Old Faithful (`faithful-cli`)
# Verified against upstream rpcpool/yellowstone-faithful@fe631879f3830447ff481cba07e54b3cea4891c6
#
# Security & safety guarantees:
#   - NEVER auto-selects or formats disks (requires a pre-mounted volume at OLD_FAITHFUL_DATA_ROOT).
#   - Pins upstream yellowstone-faithful commit & Go 1.25.0 toolchain.
#   - Runs as unprivileged systemd user `old-faithful` with ProtectSystem=strict + NoNewPrivileges=true.
#   - Refuses wildcard 0.0.0.0 / :: binds unless ALLOW_PUBLIC_BIND=1; enforces UFW allow-list from ALLOWED_GW_IPS.
#   - Generates upstream-compliant epoch YAML manifests (nested `uri:` objects, `sig_to_cid`, `sig_exists`,
#     `slot_to_blocktime`, `blocks`, local extracted `gsfa`) atomically under `flock`.
#   - Note: Old Faithful has NO native `getSignatureStatuses` handler (holo-gw routes that directly to Tier 2).
#
# Usage (after formatting & mounting your archival volume at /mnt/old-faithful and establishing WireGuard):
#   sudo OLD_FAITHFUL_BIND="10.42.0.20:8888" \
#        ALLOWED_GW_IPS="10.42.0.10 10.42.0.11" \
#        OLD_FAITHFUL_START_EPOCH="950" \
#        bash bootstrap_old_faithful.sh

set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
DATA_ROOT="${OLD_FAITHFUL_DATA_ROOT:-/mnt/old-faithful}"
CONFIG_DIR="${DATA_ROOT}/epochs"
INDEX_DIR="${DATA_ROOT}/indexes"
TMP_DIR="${DATA_ROOT}/tmp"
BIN_DIR="/usr/local/bin"
LIBEXEC_DIR="/usr/local/libexec"
FAITHFUL_USER="old-faithful"

FAITHFUL_BIND="${OLD_FAITHFUL_BIND:-127.0.0.1:8888}"
FAITHFUL_GRPC_BIND="${OLD_FAITHFUL_GRPC_BIND:-127.0.0.1:8889}"
ALLOW_PUBLIC_BIND="${ALLOW_PUBLIC_BIND:-0}"
ALLOWED_GW_IPS="${ALLOWED_GW_IPS:-}"
CAR_BASE_URL="${OLD_FAITHFUL_CAR_BASE:-https://files.old-faithful.net}"
START_EPOCH="${OLD_FAITHFUL_START_EPOCH:-950}"
END_EPOCH="${OLD_FAITHFUL_END_EPOCH:-}"
FETCH_GSFA="${OLD_FAITHFUL_FETCH_GSFA:-0}"
EPOCH_LOAD_CONCURRENCY="${OLD_FAITHFUL_EPOCH_CONCURRENCY:-16}"
FILECOIN_API="${OLD_FAITHFUL_FILECOIN_API:-}"
PROXY_CONFIG_FILE="${OLD_FAITHFUL_PROXY_CONFIG:-}"
BUILD_JSON_PARSED="${OLD_FAITHFUL_BUILD_JSON_PARSED:-0}"

# Pinned upstream revision & Go toolchain (matches yellowstone-faithful go.mod >= 1.25.0)
FAITHFUL_COMMIT="${OLD_FAITHFUL_COMMIT:-fe631879f3830447ff481cba07e54b3cea4891c6}"
GO_VERSION="${OLD_FAITHFUL_GO_VERSION:-1.25.0}"

echo "=== [1/7] Pre-flight volume & bind address safety checks ==="
if [ "${ALLOW_UNMOUNTED_DATA_ROOT:-0}" != "1" ] && ! mountpoint -q "${DATA_ROOT}"; then
  echo "ERROR: Required archival volume is NOT mounted at ${DATA_ROOT}." >&2
  echo "Format and mount your dedicated disk first (never auto-formatted by this script), then re-run." >&2
  echo "For dev testing on root FS only, pass ALLOW_UNMOUNTED_DATA_ROOT=1." >&2
  exit 1
fi
findmnt --target "${DATA_ROOT}" --output SOURCE,FSTYPE,SIZE,AVAIL || true

BIND_HOST="${FAITHFUL_BIND%:*}"
if [ "${ALLOW_PUBLIC_BIND}" != "1" ] && [[ "${BIND_HOST}" == "0.0.0.0" || "${BIND_HOST}" == "::" || "${BIND_HOST}" == "[::]" || -z "${BIND_HOST}" ]]; then
  echo "ERROR: Refusing wildcard bind '${FAITHFUL_BIND}'. Bind to a WireGuard/private VLAN IP or 127.0.0.1 (or set ALLOW_PUBLIC_BIND=1)." >&2
  exit 1
fi

echo "=== [2/7] Packages, sysctl, dedicated user & needrestart guard ==="
apt-get update -y
apt-get install -y curl git jq zstd ca-certificates build-essential nvme-cli wireguard ufw util-linux

if [ -d /etc/needrestart/conf.d ]; then
  echo '$nrconf{restart} = "l";' > /etc/needrestart/conf.d/99-holosol-no-autorestart.conf
fi

if ! id -u "${FAITHFUL_USER}" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "${FAITHFUL_USER}"
fi

cat > /etc/sysctl.d/99-holosol-archival.conf <<'EOF'
net.core.rmem_max = 67108864
net.core.wmem_max = 67108864
vm.max_map_count = 1048576
fs.nr_open = 1048576
fs.file-max = 2097152
net.ipv4.tcp_congestion_control = bbr
EOF
sysctl --system

mkdir -p "${CONFIG_DIR}" "${INDEX_DIR}" "${TMP_DIR}" /etc/holosol "${LIBEXEC_DIR}" /var/log/old-faithful
chown -R "${FAITHFUL_USER}:${FAITHFUL_USER}" "${DATA_ROOT}" /var/log/old-faithful

echo "=== [3/7] Install Go ${GO_VERSION} & build pinned yellowstone-faithful@${FAITHFUL_COMMIT:0:8} ==="
CURRENT_GO=$(/usr/local/go/bin/go version 2>/dev/null | awk '{print $3}' || true)
if [ "${CURRENT_GO}" != "go${GO_VERSION}" ]; then
  ARCH=$(dpkg --print-architecture)
  curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${ARCH}.tar.gz" -o /tmp/go.tgz
  rm -rf /usr/local/go
  tar -C /usr/local -xzf /tmp/go.tgz
  rm -f /tmp/go.tgz
fi
export PATH="/usr/local/go/bin:${PATH}"

if [ ! -d /opt/yellowstone-faithful/.git ]; then
  git clone https://github.com/rpcpool/yellowstone-faithful.git /opt/yellowstone-faithful
fi
cd /opt/yellowstone-faithful
git fetch --all --tags
git checkout --force "${FAITHFUL_COMMIT}"

if [ "${BUILD_JSON_PARSED}" = "1" ]; then
  make jsonParsed-linux
  install -m 0755 ./faithful-cli "${BIN_DIR}/faithful-cli"
else
  # Upstream entrypoint is package main at repo root (NOT ./cmd/faithful-cli)
  go build -o "${BIN_DIR}/faithful-cli" .
fi
"${BIN_DIR}/faithful-cli" --help | head -n 10

echo "=== [4/7] Install atomic epoch manifest synchronizer (flock + CID discovery + HTTP 206 check) ==="
cat > "${BIN_DIR}/holosol-sync-epochs.sh" <<'SYNCEOF'
#!/usr/bin/env bash
# Discovers published Old Faithful epochs, verifies CID + HTTP 206 Range support + index HEADs,
# writes upstream-compliant YAML manifests outside the watched pattern, and atomically renames them under flock.
set -euo pipefail

CONFIG_DIR="${OLD_FAITHFUL_CONFIG_DIR:-/mnt/old-faithful/epochs}"
INDEX_DIR="${OLD_FAITHFUL_INDEX_DIR:-/mnt/old-faithful/indexes}"
TMP_DIR="${OLD_FAITHFUL_TMP_DIR:-/mnt/old-faithful/tmp}"
CAR_BASE="${OLD_FAITHFUL_CAR_BASE:-https://files.old-faithful.net}"
START_EPOCH="${1:-${OLD_FAITHFUL_START_EPOCH:-950}}"
END_EPOCH="${2:-${OLD_FAITHFUL_END_EPOCH:-}}"
FETCH_GSFA="${OLD_FAITHFUL_FETCH_GSFA:-0}"
LOCK_FILE="${TMP_DIR}/sync-epochs.lock"

mkdir -p "${CONFIG_DIR}" "${INDEX_DIR}" "${TMP_DIR}"
exec 9>"${LOCK_FILE}"
flock -n 9 || { echo "[holosol-sync-epochs] another sync is already running"; exit 0; }

# Dynamically discover highest published epoch if END_EPOCH not explicitly fixed
if [ -z "${END_EPOCH}" ]; then
  probe="${START_EPOCH}"
  # Exponential probe upward until 404, then binary search exact latest published epoch
  step=64
  while curl -fsI --max-time 5 "${CAR_BASE}/${probe}/epoch-${probe}.cid" >/dev/null 2>&1; do
    probe=$((probe + step))
  done
  lo=$((probe > step ? probe - step : START_EPOCH))
  hi="${probe}"
  while [ $((lo + 1)) -lt "${hi}" ]; do
    mid=$(( (lo + hi) / 2 ))
    if curl -fsI --max-time 5 "${CAR_BASE}/${mid}/epoch-${mid}.cid" >/dev/null 2>&1; then
      lo="${mid}"
    else
      hi="${mid}"
    fi
  done
  END_EPOCH="${lo}"
fi

echo "[holosol-sync-epochs] syncing epochs ${START_EPOCH}..${END_EPOCH} from ${CAR_BASE}"
loaded=0

for ep in $(seq "${START_EPOCH}" "${END_EPOCH}"); do
  cid=$(curl -fsSL --max-time 8 "${CAR_BASE}/${ep}/epoch-${ep}.cid" 2>/dev/null | tr -d '[:space:]' || true)
  [ -z "${cid}" ] && continue

  car_uri="${CAR_BASE}/${ep}/epoch-${ep}.car"
  # Verify HTTP 206 Partial Content Range support on CAR
  range_code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 -r 0-63 "${car_uri}" || echo "000")
  if [ "${range_code}" != "206" ]; then
    echo "[holosol-sync-epochs] skipping epoch ${ep}: CAR range check returned HTTP ${range_code}" >&2
    continue
  fi

  cid_to_offset="${CAR_BASE}/${ep}/epoch-${ep}-${cid}-mainnet-cid-to-offset-and-size.index"
  slot_to_cid="${CAR_BASE}/${ep}/epoch-${ep}-${cid}-mainnet-slot-to-cid.index"
  sig_to_cid="${CAR_BASE}/${ep}/epoch-${ep}-${cid}-mainnet-sig-to-cid.index"
  sig_exists="${CAR_BASE}/${ep}/epoch-${ep}-${cid}-mainnet-sig-exists.index"
  slot_to_bt="${CAR_BASE}/${ep}/epoch-${ep}-${cid}-mainnet-slot-to-blocktime.index"
  blocks_uri="${CAR_BASE}/${ep}/${ep}.slots.txt"

  # Verify required indexes exist before publishing manifest
  ok=1
  for idx_url in "${cid_to_offset}" "${slot_to_cid}" "${sig_to_cid}" "${sig_exists}"; do
    if ! curl -fsI --max-time 8 "${idx_url}" >/dev/null 2>&1; then
      ok=0
      break
    fi
  done
  if [ "${ok}" != "1" ]; then
    echo "[holosol-sync-epochs] skipping epoch ${ep}: missing required index file" >&2
    continue
  fi

  # Optional local GSFA extraction (note: full mainnet GSFA is multi-TB; enable only on provisioned NVMe tiers)
  gsfa_block=""
  if [ "${FETCH_GSFA}" = "1" ]; then
    gsfa_dir="${INDEX_DIR}/epoch-${ep}/gsfa"
    gsfa_url="${CAR_BASE}/${ep}/epoch-${ep}-${cid}-mainnet-gsfa.index.tar.zst"
    if [ ! -d "${gsfa_dir}" ] && curl -fsI --max-time 8 "${gsfa_url}" >/dev/null 2>&1; then
      mkdir -p "${gsfa_dir}.extracting"
      curl -fsSL "${gsfa_url}" | tar --zstd -xf - -C "${gsfa_dir}.extracting"
      mv "${gsfa_dir}.extracting" "${gsfa_dir}"
    fi
    if [ -d "${gsfa_dir}" ]; then
      gsfa_block=$(printf "  gsfa:\n    uri: %s" "${gsfa_dir}")
    fi
  fi

  bt_block=""
  if curl -fsI --max-time 8 "${slot_to_bt}" >/dev/null 2>&1; then
    bt_block=$(printf "  slot_to_blocktime:\n    uri: %s" "${slot_to_bt}")
  fi

  blk_block=""
  if curl -fsI --max-time 8 "${blocks_uri}" >/dev/null 2>&1; then
    blk_block=$(printf "  blocks:\n    uri: %s" "${blocks_uri}")
  fi

  tmp_yml="${TMP_DIR}/manifest-${ep}.tmp"
  final_yml="${CONFIG_DIR}/epoch-${ep}.yml"
  {
    echo "epoch: ${ep}"
    echo "version: 1"
    echo "data:"
    echo "  car:"
    echo "    uri: ${car_uri}"
    echo "indexes:"
    echo "  cid_to_offset_and_size:"
    echo "    uri: ${cid_to_offset}"
    echo "  slot_to_cid:"
    echo "    uri: ${slot_to_cid}"
    echo "  sig_to_cid:"
    echo "    uri: ${sig_to_cid}"
    echo "  sig_exists:"
    echo "    uri: ${sig_exists}"
    [ -n "${bt_block}" ] && echo "${bt_block}"
    [ -n "${blk_block}" ] && echo "${blk_block}"
    [ -n "${gsfa_block}" ] && echo "${gsfa_block}"
  } > "${tmp_yml}"

  # Reconcile atomically only when missing or content changed
  if [ ! -f "${final_yml}" ] || ! cmp -s "${tmp_yml}" "${final_yml}"; then
    mv -f "${tmp_yml}" "${final_yml}"
    echo "[holosol-sync-epochs] published ${final_yml} (cid=${cid})"
  else
    rm -f "${tmp_yml}"
  fi
  loaded=$((loaded + 1))
done

echo "[holosol-sync-epochs] reconciled ${loaded} valid epoch manifests"
if [ "${loaded}" -eq 0 ]; then
  echo "ERROR: Zero valid epoch manifests loaded!" >&2
  exit 1
fi
SYNCEOF
chmod 0755 "${BIN_DIR}/holosol-sync-epochs.sh"

echo "=== [5/7] Install hardened systemd wrapper & environment (umask 077) ==="
cat > "${LIBEXEC_DIR}/holosol-old-faithful" <<'WRAPEOF'
#!/usr/bin/env bash
set -euo pipefail
ARGS=(
  "--listen=${OLD_FAITHFUL_BIND:?OLD_FAITHFUL_BIND required}"
  "--grpc-listen=${OLD_FAITHFUL_GRPC_BIND:-127.0.0.1:8889}"
  "--watch"
  "--epoch-load-concurrency=${OLD_FAITHFUL_EPOCH_CONCURRENCY:-16}"
)
if [ -n "${OLD_FAITHFUL_FILECOIN_API:-}" ]; then
  ARGS+=("--filecoin-api-address=${OLD_FAITHFUL_FILECOIN_API}")
fi
if [ -n "${OLD_FAITHFUL_PROXY_CONFIG:-}" ] && [ -f "${OLD_FAITHFUL_PROXY_CONFIG}" ]; then
  ARGS+=("--proxy=${OLD_FAITHFUL_PROXY_CONFIG}")
fi
exec /usr/local/bin/faithful-cli rpc "${ARGS[@]}" "${OLD_FAITHFUL_CONFIG_DIR:?OLD_FAITHFUL_CONFIG_DIR required}"
WRAPEOF
chmod 0755 "${LIBEXEC_DIR}/holosol-old-faithful"

(
  umask 077
  cat > /etc/holosol/old-faithful.env <<EOF
OLD_FAITHFUL_BIND=${FAITHFUL_BIND}
OLD_FAITHFUL_GRPC_BIND=${FAITHFUL_GRPC_BIND}
OLD_FAITHFUL_CONFIG_DIR=${CONFIG_DIR}
OLD_FAITHFUL_EPOCH_CONCURRENCY=${EPOCH_LOAD_CONCURRENCY}
OLD_FAITHFUL_FILECOIN_API=${FILECOIN_API}
OLD_FAITHFUL_PROXY_CONFIG=${PROXY_CONFIG_FILE}
EOF
  chown root:"${FAITHFUL_USER}" /etc/holosol/old-faithful.env
  chmod 0640 /etc/holosol/old-faithful.env
)

cat > /etc/systemd/system/holo-old-faithful.service <<EOF
[Unit]
Description=Holosol Plane 3b Old Faithful Full-History Solana Archival RPC
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${FAITHFUL_USER}
Group=${FAITHFUL_USER}
LimitNOFILE=1048576
MemorySwapMax=0
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=${DATA_ROOT} /var/log/old-faithful
PrivateTmp=true
EnvironmentFile=/etc/holosol/old-faithful.env
ExecStart=${LIBEXEC_DIR}/holosol-old-faithful
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

echo "=== [6/7] Configure UFW ingress restrictions & initial epoch sync ==="
if [ -n "${ALLOWED_GW_IPS}" ]; then
  BIND_PORT="${FAITHFUL_BIND##*:}"
  ufw --force default deny incoming
  ufw allow 22/tcp
  for gw_ip in ${ALLOWED_GW_IPS}; do
    ufw allow from "${gw_ip}" to any port "${BIND_PORT}" proto tcp
  done
  ufw --force enable
fi

su -s /bin/bash "${FAITHFUL_USER}" -c "OLD_FAITHFUL_CONFIG_DIR='${CONFIG_DIR}' OLD_FAITHFUL_INDEX_DIR='${INDEX_DIR}' OLD_FAITHFUL_TMP_DIR='${TMP_DIR}' OLD_FAITHFUL_CAR_BASE='${CAR_BASE_URL}' OLD_FAITHFUL_FETCH_GSFA='${FETCH_GSFA}' '${BIN_DIR}/holosol-sync-epochs.sh' '${START_EPOCH}' '${END_EPOCH}'"

cat > /etc/cron.d/holosol-old-faithful-sync <<EOF
0 */6 * * * ${FAITHFUL_USER} OLD_FAITHFUL_CONFIG_DIR=${CONFIG_DIR} OLD_FAITHFUL_INDEX_DIR=${INDEX_DIR} OLD_FAITHFUL_TMP_DIR=${TMP_DIR} OLD_FAITHFUL_CAR_BASE=${CAR_BASE_URL} OLD_FAITHFUL_FETCH_GSFA=${FETCH_GSFA} ${BIN_DIR}/holosol-sync-epochs.sh ${START_EPOCH} >> /var/log/old-faithful/sync.log 2>&1
EOF

echo "=== [7/7] Start service & verify RPC readiness ==="
systemctl daemon-reload
systemctl enable --now holo-old-faithful
sleep 3
systemctl is-active --quiet holo-old-faithful

# Readiness probe against the first synced epoch's opening slot (epoch * 432000)
FIRST_LOADED_EP=$(ls "${CONFIG_DIR}"/epoch-*.yml | sed -E 's/.*epoch-([0-9]+)\.yml/\1/' | sort -n | head -n 1)
TEST_SLOT=$((FIRST_LOADED_EP * 432000))
echo "Probing Old Faithful RPC at http://${FAITHFUL_BIND} (epoch=${FIRST_LOADED_EP}, slot=${TEST_SLOT})..."
curl -fsS --max-time 15 "http://${FAITHFUL_BIND}" \
  -H 'content-type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getBlockTime\",\"params\":[${TEST_SLOT}]}" | jq .

echo "Bootstrap & readiness check PASSED!"
echo "Wire holo-gw (/etc/holosol/gw.env) with:"
echo "  OLD_FAITHFUL_RPC_URL=http://${FAITHFUL_BIND}"
echo "  # ARCHIVAL_FALLBACK_RPC_URL=<secondary-full-history-rpc-for-getSignatureStatuses-and-unsealed-epochs>"
