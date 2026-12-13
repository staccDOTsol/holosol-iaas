#!/usr/bin/env bash
# holosol-fastboot.sh
# Zero-SDK Solana mainnet validator fastboot helper for Holosol x402 v2 snapshots.
#
# Live endpoints:
#   Genesis (FREE):      https://chi1.holosol.xyz/genesis.tar.bz2
#   Manifest (FREE):     https://chi1.holosol.xyz/snapshots/latest.json
#   Full snapshot:       https://chi1.holosol.xyz/snapshot.tar.bz2 (200 credits)
#   Incremental:         https://chi1.holosol.xyz/incremental-snapshot.tar.bz2 (20 credits)
#   Zero-SDK claim:      POST https://holosol.xyz/x402/claim -> https://holosol.xyz/s/<token>
#
# Security guarantees:
#   - Never asks for, reads, or handles private keys or seed phrases.
#   - Never passes bearer/session tokens in curl argv (uses stdin curl -K -).
#   - Never prints raw tokens to stdout/stderr.
#   - Downloads to .part files, verifies byte size + zstd/bzip2 magic bytes, then renames atomically.

set -euo pipefail

VERSION="1.0.0"
MAINNET_GENESIS_HASH="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
HOLOSOL_KNOWN_VALIDATOR="4SMiyShmsA1wYZRiLsSQQwPyDoGiBvorTmDX2WYhmNMR"

EDGE_URL="${HOLOSOL_EDGE_URL:-https://holosol.xyz}"
ORIGIN_URL="${HOLOSOL_SNAPSHOT_ORIGIN:-}"
USER_AGENT="${HOLOSOL_USER_AGENT:-holosol-fastboot/${VERSION} (+https://holosol.xyz)}"
MODE="full"
LEDGER_DIR="./ledger"
SNAPSHOTS_DIR=""
DRY_RUN=0
JSON_OUT=0
TX_SIG=""
CLAIM_CHAIN="solana"
TOKEN_FILE=""
DOWNLOADER="curl"

usage() {
  cat <<'EOF'
holosol-fastboot.sh - Zero-SDK Solana mainnet validator snapshot fastboot (Holosol x402 v2)

USAGE:
  holosol-fastboot.sh [OPTIONS]

MODES & OPTIONS:
  --dry-run, --probe         Probe live genesis, manifest, and x402 402 quotes without writing files
  --mode <mode>              full (default: genesis + full + incremental), incremental, or genesis
  --ledger-dir <dir>         Target ledger directory for genesis.tar.bz2 (default: ./ledger)
  --snapshots-dir <dir>      Target directory for snapshot archives (default: same as --ledger-dir)
  --origin <url>             Override snapshot origin (default: auto-select live node with snapshots)
  --edge-url <url>           Override Holosol edge gateway (default: https://holosol.xyz)
  --tx-sig <sig_or_hash>     Claim a Zero-SDK session via POST /x402/claim using a confirmed tx
  --chain <chain>            Chain for --tx-sig (default: solana; supports all 14 Holosol chains)
  --token-file <path>        Read/save session token from a chmod 600 file (env fallback below)
  --downloader <tool>        curl (default, Range resume) or aria2c (8-stream Range acceleration)
  --json                     Emit machine-readable JSON plan (with --dry-run)
  -h, --help                 Show this help

AUTHENTICATION (NO PRIVATE KEYS):
  1. Free genesis only:
       holosol-fastboot.sh --mode genesis --ledger-dir /mnt/ledger
  2. Zero-SDK 1-command unlock (send SOL/USDC/USDT/USDG, then claim confirmed tx):
       holosol-fastboot.sh --tx-sig <CONFIRMED_TX_SIG> --ledger-dir /mnt/ledger
  3. Existing session token (export via env, never in argv):
       HOLOSOL_SESSION_TOKEN="hs_..." holosol-fastboot.sh --ledger-dir /mnt/ledger
       HOLOSOL_API_KEY="hk_..."       holosol-fastboot.sh --ledger-dir /mnt/ledger

EOF
}

log() {
  if [ "$JSON_OUT" -eq 0 ]; then
    printf '%s\n' "$*" >&2
  fi
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

mask_token() {
  local tok="$1"
  local len="${#tok}"
  if [ "$len" -le 8 ]; then
    printf '***'
  else
    printf '%s...%s' "${tok:0:6}" "${tok:$((len - 4)):4}"
  fi
}

# Validate strict Solana snapshot archive filenames (no traversal, ASCII only).
validate_snapshot_filename() {
  local fn="$1"
  case "$fn" in
    ""|*/*|*\\*|*..*) return 1 ;;
  esac
  if printf '%s' "$fn" | grep -Eq '^(incremental-snapshot-[0-9]+-[0-9]+-[A-Za-z0-9]{16,}|snapshot-[0-9]+-[A-Za-z0-9]{16,})\.tar\.(zst|bz2|gz)$'; then
    return 0
  fi
  return 1
}

# Portable JSON field reader (uses python3 or jq; zero extra deps).
json_get() {
  local expr="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
expr = sys.argv[1]
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
cur = data
for part in expr.split("."):
    if isinstance(cur, dict) and part in cur:
        cur = cur[part]
    elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
        cur = cur[int(part)]
    else:
        cur = None
        break
if cur is None:
    sys.exit(0)
if isinstance(cur, bool):
    print("true" if cur else "false")
elif isinstance(cur, (dict, list)):
    print(json.dumps(cur))
else:
    print(cur)
' "$expr"
  elif command -v jq >/dev/null 2>&1; then
    jq -r ".${expr} // empty" 2>/dev/null || true
  else
    die "either python3 or jq is required to parse JSON responses"
  fi
}

# Decode base64 PAYMENT-REQUIRED header safely.
decode_b64() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import base64, sys; s = sys.stdin.read().strip(); print(base64.b64decode(s + "=" * ((4 - len(s) % 4) % 4)).decode("utf-8", "replace"))'
  elif base64 --decode </dev/null >/dev/null 2>&1; then
    base64 --decode
  else
    base64 -D
  fi
}

human_bytes() {
  local b="$1"
  if [ -z "$b" ] || [ "$b" = "0" ]; then
    printf '0 B'
    return
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import sys
b = float(int(sys.argv[1]))
for u in ["B", "KiB", "MiB", "GiB", "TiB"]:
    if b < 1024.0 or u == "TiB":
        print(f"{b:.2f} {u}" if u != "B" else f"{int(b)} B")
        break
    b /= 1024.0
' "$b"
  else
    printf '%s B' "$b"
  fi
}

# Parse CLI flags
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run|--probe)
      DRY_RUN=1
      shift
      ;;
    --mode)
      [ $# -ge 2 ] || die "--mode requires a value (full|incremental|genesis)"
      MODE="$2"
      shift 2
      ;;
    --ledger-dir)
      [ $# -ge 2 ] || die "--ledger-dir requires a directory path"
      LEDGER_DIR="$2"
      shift 2
      ;;
    --snapshots-dir)
      [ $# -ge 2 ] || die "--snapshots-dir requires a directory path"
      SNAPSHOTS_DIR="$2"
      shift 2
      ;;
    --origin)
      [ $# -ge 2 ] || die "--origin requires a URL"
      ORIGIN_URL="${2%/}"
      shift 2
      ;;
    --edge-url)
      [ $# -ge 2 ] || die "--edge-url requires a URL"
      EDGE_URL="${2%/}"
      shift 2
      ;;
    --tx-sig)
      [ $# -ge 2 ] || die "--tx-sig requires a confirmed transaction signature/hash"
      TX_SIG="$2"
      shift 2
      ;;
    --chain)
      [ $# -ge 2 ] || die "--chain requires a chain slug (e.g. solana, base, ethereum)"
      CLAIM_CHAIN="$2"
      shift 2
      ;;
    --token-file)
      [ $# -ge 2 ] || die "--token-file requires a file path"
      TOKEN_FILE="$2"
      shift 2
      ;;
    --downloader)
      [ $# -ge 2 ] || die "--downloader requires curl or aria2c"
      DOWNLOADER="$2"
      shift 2
      ;;
    --json)
      JSON_OUT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (run with --help)"
      ;;
  esac
done

case "$MODE" in
  full|incremental|genesis) ;;
  *) die "invalid --mode '$MODE' (expected: full, incremental, or genesis)" ;;
esac

case "$DOWNLOADER" in
  curl|aria2c) ;;
  *) die "invalid --downloader '$DOWNLOADER' (expected: curl or aria2c)" ;;
esac

need_cmd curl
if [ "$DOWNLOADER" = "aria2c" ]; then
  need_cmd aria2c
fi

# Friendly invocation name for help/instructions (handles `curl ... | bash -s --` cleanly)
case "$0" in
  bash|-bash|sh|-sh|/bin/bash|/usr/bin/bash|/dev/fd/*)
    SCRIPT_CMD="holosol-fastboot.sh"
    ;;
  *)
    SCRIPT_CMD="$0"
    ;;
esac

# Validate --tx-sig and --chain before JSON interpolation
if [ -n "$TX_SIG" ]; then
  if ! printf '%s' "$TX_SIG" | grep -Eq '^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{32,128})$'; then
    die "invalid --tx-sig format (expected base58 Solana signature or 0x EVM txHash)"
  fi
fi
if ! printf '%s' "$CLAIM_CHAIN" | grep -Eq '^[a-z0-9_-]{2,24}$'; then
  die "invalid --chain format: $CLAIM_CHAIN"
fi

if [ -z "$SNAPSHOTS_DIR" ]; then
  SNAPSHOTS_DIR="$LEDGER_DIR"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/holosol-fastboot.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

# Probe an origin for /snapshots/latest.json and check availableCount > 0.
select_snapshot_origin() {
  if [ -n "$ORIGIN_URL" ]; then
    printf '%s' "$ORIGIN_URL"
    return 0
  fi
  local cand body count
  for cand in "https://chi1.holosol.xyz" "${EDGE_URL}" "https://lt1.holosol.xyz"; do
    body="$(curl -fsSL --max-time 10 -A "$USER_AGENT" "${cand}/snapshots/latest.json" 2>/dev/null || true)"
    if [ -n "$body" ]; then
      count="$(printf '%s' "$body" | json_get availableCount)"
      if [ -n "$count" ] && [ "$count" -gt 0 ] 2>/dev/null; then
        printf '%s' "$cand"
        return 0
      fi
    fi
  done
  printf 'https://chi1.holosol.xyz'
}

SELECTED_ORIGIN="$(select_snapshot_origin)"
MANIFEST_JSON="$(curl -fsSL --max-time 15 -A "$USER_AGENT" "${SELECTED_ORIGIN}/snapshots/latest.json" 2>/dev/null || true)"
[ -n "$MANIFEST_JSON" ] || die "failed to fetch live snapshot manifest from ${SELECTED_ORIGIN}/snapshots/latest.json"

NODE_NAME="$(printf '%s' "$MANIFEST_JSON" | json_get node)"
NODE_REGION="$(printf '%s' "$MANIFEST_JSON" | json_get region)"
AVAIL_COUNT="$(printf '%s' "$MANIFEST_JSON" | json_get availableCount)"
FULL_FN="$(printf '%s' "$MANIFEST_JSON" | json_get full.filename)"
FULL_SLOT="$(printf '%s' "$MANIFEST_JSON" | json_get full.slot)"
FULL_BYTES="$(printf '%s' "$MANIFEST_JSON" | json_get full.bytes)"
FULL_AGE="$(printf '%s' "$MANIFEST_JSON" | json_get full.ageSec)"
INC_FN="$(printf '%s' "$MANIFEST_JSON" | json_get incremental.filename)"
INC_BASE_SLOT="$(printf '%s' "$MANIFEST_JSON" | json_get incremental.baseSlot)"
INC_SLOT="$(printf '%s' "$MANIFEST_JSON" | json_get incremental.slot)"
INC_BYTES="$(printf '%s' "$MANIFEST_JSON" | json_get incremental.bytes)"
INC_AGE="$(printf '%s' "$MANIFEST_JSON" | json_get incremental.ageSec)"

# Probe genesis (FREE)
GENESIS_URL="${SELECTED_ORIGIN}/genesis.tar.bz2"
GENESIS_HDR="$TMP_DIR/genesis.hdr"
GENESIS_STATUS="$(curl -sSL -I --max-time 15 -A "$USER_AGENT" -D "$GENESIS_HDR" -o /dev/null -w '%{http_code}' "$GENESIS_URL" || printf '000')"
GENESIS_BYTES="$(awk 'tolower($1)=="content-length:" {gsub("\r","",$2); val=$2} END {print val}' "$GENESIS_HDR")"

# Probe x402 402 responses & PAYMENT-REQUIRED header on full + incremental aliases
probe_402_endpoint() {
  local url="$1"
  local prefix="$2"
  local hdr_file="$TMP_DIR/${prefix}.hdr"
  local body_file="$TMP_DIR/${prefix}.body"
  local code
  code="$(curl -sS --max-time 15 -A "$USER_AGENT" -D "$hdr_file" -o "$body_file" -w '%{http_code}' "$url" || printf '000')"
  local pr_b64
  pr_b64="$(awk 'tolower($1)=="payment-required:" {gsub("\r","",$2); print $2; exit}' "$hdr_file")"
  local pr_json=""
  if [ -n "$pr_b64" ]; then
    pr_json="$(printf '%s' "$pr_b64" | decode_b64 2>/dev/null || true)"
  fi
  printf '%s' "$code" > "$TMP_DIR/${prefix}.code"
  printf '%s' "${#pr_b64}" > "$TMP_DIR/${prefix}.prlen"
  printf '%s' "$pr_json" > "$TMP_DIR/${prefix}.prjson"
}

probe_402_endpoint "${SELECTED_ORIGIN}/snapshot.tar.bz2" "full402"
probe_402_endpoint "${SELECTED_ORIGIN}/incremental-snapshot.tar.bz2" "inc402"

FULL_402_CODE="$(cat "$TMP_DIR/full402.code")"
FULL_PR_LEN="$(cat "$TMP_DIR/full402.prlen")"
INC_402_CODE="$(cat "$TMP_DIR/inc402.code")"
INC_PR_LEN="$(cat "$TMP_DIR/inc402.prlen")"

FULL_CREDITS="$(json_get creditsRequired < "$TMP_DIR/full402.body")"
INC_CREDITS="$(json_get creditsRequired < "$TMP_DIR/inc402.body")"
PAY_TO_SOL="$(json_get accepts.0.payTo < "$TMP_DIR/full402.prjson")"
FULL_MICRO_USDC="$(json_get accepts.0.amount < "$TMP_DIR/full402.prjson")"
FULL_LAMPORTS="$(json_get accepts.1.amount < "$TMP_DIR/full402.prjson")"
INC_MICRO_USDC="$(json_get accepts.0.amount < "$TMP_DIR/inc402.prjson")"
INC_LAMPORTS="$(json_get accepts.1.amount < "$TMP_DIR/inc402.prjson")"
X402_VERSION="$(json_get x402Version < "$TMP_DIR/full402.prjson")"

# Fetch live Zero-SDK claim metadata from edge gateway
CLAIM_INFO_JSON="$(curl -fsSL --max-time 10 -A "$USER_AGENT" "${EDGE_URL}/x402/claim" 2>/dev/null || true)"
TREASURY_SOL="$(printf '%s' "$CLAIM_INFO_JSON" | json_get solanaAssets.treasury)"
TREASURY_USDC_ATA="$(printf '%s' "$CLAIM_INFO_JSON" | json_get solanaAssets.USDC.ata)"
CREDITS_PER_USD="$(printf '%s' "$CLAIM_INFO_JSON" | json_get creditsPerUsd)"
USD_PER_CREDIT="$(printf '%s' "$CLAIM_INFO_JSON" | json_get liveUsdPerCredit)"
if [ -z "$TREASURY_SOL" ]; then
  TREASURY_SOL="${PAY_TO_SOL:-EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv}"
fi

# Check whether edge gateway already serves /genesis.tar.bz2 and /snapshot.tar.bz2
EDGE_GENESIS_CODE="$(curl -sS -I --max-time 10 -A "$USER_AGENT" -o /dev/null -w '%{http_code}' "${EDGE_URL}/genesis.tar.bz2" 2>/dev/null || printf '000')"
EDGE_SNAP_CODE="$(curl -sS -I --max-time 10 -A "$USER_AGENT" -o /dev/null -w '%{http_code}' "${EDGE_URL}/snapshot.tar.bz2" 2>/dev/null || printf '000')"

# Load token from env or --token-file (never echo raw token)
ACTIVE_TOKEN="${HOLOSOL_SESSION_TOKEN:-${HOLOSOL_API_KEY:-}}"
if [ -z "$ACTIVE_TOKEN" ] && [ -n "$TOKEN_FILE" ] && [ -f "$TOKEN_FILE" ]; then
  ACTIVE_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
fi

# Check free disk space on target snapshots directory (or nearest existing parent)
check_disk_free_bytes() {
  local target="$1"
  local probe_dir="$target"
  while [ ! -d "$probe_dir" ] && [ "$probe_dir" != "/" ] && [ "$probe_dir" != "." ]; do
    probe_dir="$(dirname "$probe_dir")"
  done
  [ -d "$probe_dir" ] || probe_dir="."
  df -Pk "$probe_dir" 2>/dev/null | awk 'NR==2 {printf "%.0f", $4 * 1024}'
}

DISK_FREE_BYTES="$(check_disk_free_bytes "$SNAPSHOTS_DIR")"
REQ_BYTES=0
if [ "$MODE" = "genesis" ]; then
  REQ_BYTES="${GENESIS_BYTES:-20144}"
elif [ "$MODE" = "incremental" ]; then
  REQ_BYTES="${INC_BYTES:-0}"
else
  REQ_BYTES="$(( ${GENESIS_BYTES:-20144} + ${FULL_BYTES:-0} + ${INC_BYTES:-0} ))"
fi

# Check if a local full snapshot matches incremental.baseSlot
LOCAL_BASE_MATCH=""
if [ -n "$INC_BASE_SLOT" ] && [ -d "$SNAPSHOTS_DIR" ]; then
  for candidate in "$SNAPSHOTS_DIR"/snapshot-"${INC_BASE_SLOT}"-*.tar.*; do
    if [ -f "$candidate" ]; then
      LOCAL_BASE_MATCH="$(basename "$candidate")"
      break
    fi
  done
fi

# Dry-run / probe summary
if [ "$DRY_RUN" -eq 1 ]; then
  if [ "$JSON_OUT" -eq 1 ]; then
    if command -v python3 >/dev/null 2>&1; then
      python3 - "$SELECTED_ORIGIN" "$EDGE_URL" "$NODE_NAME" "$NODE_REGION" "${AVAIL_COUNT:-0}" \
        "$GENESIS_URL" "$GENESIS_STATUS" "${GENESIS_BYTES:-0}" \
        "$FULL_FN" "${FULL_SLOT:-0}" "${FULL_BYTES:-0}" "${FULL_AGE:-0}" "${FULL_402_CODE:-0}" "${FULL_PR_LEN:-0}" "${FULL_CREDITS:-200}" "${FULL_MICRO_USDC:-10000}" "${FULL_LAMPORTS:-70000}" \
        "$INC_FN" "${INC_BASE_SLOT:-0}" "${INC_SLOT:-0}" "${INC_BYTES:-0}" "${INC_AGE:-0}" "${INC_402_CODE:-0}" "${INC_PR_LEN:-0}" "${INC_CREDITS:-20}" "${INC_MICRO_USDC:-1000}" "${INC_LAMPORTS:-7000}" \
        "${X402_VERSION:-2}" "$TREASURY_SOL" "$TREASURY_USDC_ATA" "${CREDITS_PER_USD:-20000}" "${USD_PER_CREDIT:-0.00005}" \
        "$EDGE_GENESIS_CODE" "$EDGE_SNAP_CODE" "$MODE" "$LEDGER_DIR" "$SNAPSHOTS_DIR" "${REQ_BYTES:-0}" "${DISK_FREE_BYTES:-0}" "$LOCAL_BASE_MATCH" <<'PY'
import json, sys
a = sys.argv[1:]
def to_int(v):
    try: return int(v)
    except Exception: return 0
def to_float(v):
    try: return float(v)
    except Exception: return 0.0
out = {
    "dryRun": True,
    "mode": a[34],
    "selectedOrigin": a[0],
    "edgeUrl": a[1],
    "node": a[2],
    "region": a[3],
    "availableCount": to_int(a[4]),
    "genesis": {
        "url": a[5],
        "httpStatus": to_int(a[6]),
        "bytes": to_int(a[7]),
        "free": True,
        "expectedHash": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    },
    "fullSnapshot": {
        "filename": a[8],
        "slot": to_int(a[9]),
        "bytes": to_int(a[10]),
        "ageSec": to_int(a[11]),
        "probeHttpStatus": to_int(a[12]),
        "paymentRequiredHeaderBytes": to_int(a[13]),
        "creditsRequired": to_int(a[14]),
        "microUsdc": to_int(a[15]),
        "lamports": to_int(a[16]),
    },
    "incrementalSnapshot": {
        "filename": a[17],
        "baseSlot": to_int(a[18]),
        "slot": to_int(a[19]),
        "bytes": to_int(a[20]),
        "ageSec": to_int(a[21]),
        "probeHttpStatus": to_int(a[22]),
        "paymentRequiredHeaderBytes": to_int(a[23]),
        "creditsRequired": to_int(a[24]),
        "microUsdc": to_int(a[25]),
        "lamports": to_int(a[26]),
    },
    "x402": {
        "version": to_int(a[27]),
        "claimEndpoint": f"{a[1]}/x402/claim",
        "solanaTreasury": a[28],
        "solanaUsdcAta": a[29],
        "creditsPerUsd": to_int(a[30]),
        "liveUsdPerCredit": to_float(a[31]),
        "edgeGenesisHttpStatus": to_int(a[32]),
        "edgeSnapshotHttpStatus": to_int(a[33]),
    },
    "local": {
        "ledgerDir": a[35],
        "snapshotsDir": a[36],
        "requiredBytes": to_int(a[37]),
        "diskFreeBytes": to_int(a[38]),
        "diskSufficient": to_int(a[38]) >= to_int(a[37]),
        "matchingLocalFullSnapshot": a[39] or None,
    },
}
print(json.dumps(out, indent=2))
PY
    else
      die "--json requires python3"
    fi
    exit 0
  fi

  printf '=== Holosol Solana Validator Fastboot (Dry Run) ===\n'
  printf 'Origin:        %s (%s, %s, available=%s)\n' "$SELECTED_ORIGIN" "${NODE_NAME:-unknown}" "${NODE_REGION:-unknown}" "${AVAIL_COUNT:-0}"
  printf 'Edge Gateway:  %s (genesis=%s, snapshot=%s)\n' "$EDGE_URL" "$EDGE_GENESIS_CODE" "$EDGE_SNAP_CODE"
  printf 'Mode:          %s\n' "$MODE"
  printf 'Ledger Dir:    %s\n' "$LEDGER_DIR"
  printf 'Snapshots Dir: %s\n' "$SNAPSHOTS_DIR"
  printf '\n'
  printf '[1] Genesis (FREE)\n'
  printf '    URL:       %s (HTTP %s, %s)\n' "$GENESIS_URL" "$GENESIS_STATUS" "$(human_bytes "${GENESIS_BYTES:-0}")"
  printf '    Hash:      %s\n' "$MAINNET_GENESIS_HASH"
  printf '\n'
  printf '[2] Live Snapshots (x402 v%s)\n' "${X402_VERSION:-2}"
  printf '    Full:      %s\n' "${FULL_FN:-unavailable}"
  printf '               slot=%s size=%s age=%ss probe=HTTP_%s PAYMENT-REQUIRED=%sB\n' \
    "${FULL_SLOT:-0}" "$(human_bytes "${FULL_BYTES:-0}")" "${FULL_AGE:-0}" "$FULL_402_CODE" "$FULL_PR_LEN"
  printf '               cost=%s credits (%s micro-USDC / %s lamports)\n' \
    "${FULL_CREDITS:-200}" "${FULL_MICRO_USDC:-10000}" "${FULL_LAMPORTS:-70000}"
  printf '    Incr:      %s\n' "${INC_FN:-unavailable}"
  printf '               baseSlot=%s slot=%s size=%s age=%ss probe=HTTP_%s PAYMENT-REQUIRED=%sB\n' \
    "${INC_BASE_SLOT:-0}" "${INC_SLOT:-0}" "$(human_bytes "${INC_BYTES:-0}")" "${INC_AGE:-0}" "$INC_402_CODE" "$INC_PR_LEN"
  printf '               cost=%s credits (%s micro-USDC / %s lamports)\n' \
    "${INC_CREDITS:-20}" "${INC_MICRO_USDC:-1000}" "${INC_LAMPORTS:-7000}"
  printf '\n'
  printf '[3] Local Disk Check\n'
  printf '    Required:  %s | Free: %s\n' "$(human_bytes "$REQ_BYTES")" "$(human_bytes "$DISK_FREE_BYTES")"
  if [ "$DISK_FREE_BYTES" -lt "$REQ_BYTES" ] 2>/dev/null; then
    printf '    WARNING:   Free space is smaller than required archive size.\n'
  fi
  if [ -n "$LOCAL_BASE_MATCH" ]; then
    printf '    Local Base: Found matching full snapshot %s (eligible for --mode incremental)\n' "$LOCAL_BASE_MATCH"
  fi
  printf '\n'
  printf '[4] Zero-SDK 1-Command Unlock (No Private Keys In Script)\n'
  printf '    Treasury (SOL):  %s\n' "$TREASURY_SOL"
  if [ -n "$TREASURY_USDC_ATA" ]; then
    printf '    Treasury (USDC): %s\n' "$TREASURY_USDC_ATA"
  fi
  printf '    Live Rate:       %s credits/$1 (%s USD/credit)\n' "${CREDITS_PER_USD:-20000}" "${USD_PER_CREDIT:-0.00005}"
  printf '    Step A (free genesis right now):\n'
  printf '      %s --mode genesis --ledger-dir %s\n' "$SCRIPT_CMD" "$LEDGER_DIR"
  printf '    Step B (fund once via solana CLI or any wallet, then claim & fastboot):\n'
  printf '      TX=$(solana transfer %s 0.001 --allow-unfunded-recipient --output json | jq -r .signature)\n' "$TREASURY_SOL"
  printf '      %s --tx-sig "$TX" --ledger-dir %s --snapshots-dir %s\n' "$SCRIPT_CMD" "$LEDGER_DIR" "$SNAPSHOTS_DIR"
  printf '\n'
  printf '[5] Agave / Firedancer Boot Flags (After Download)\n'
  printf '    agave-validator \\\n'
  printf '      --ledger %s \\\n' "$LEDGER_DIR"
  printf '      --snapshots %s \\\n' "$SNAPSHOTS_DIR"
  printf '      --expected-genesis-hash %s \\\n' "$MAINNET_GENESIS_HASH"
  printf '      --known-validator %s \\\n' "$HOLOSOL_KNOWN_VALIDATOR"
  printf '      --no-snapshot-fetch\n'
  exit 0
fi

# Non-dry-run execution starts here.
mkdir -p "$LEDGER_DIR" "$SNAPSHOTS_DIR"

verify_magic_and_size() {
  local filepath="$1"
  local expected_bytes="$2"
  local kind="$3" # bz2 or zst

  [ -f "$filepath" ] || die "downloaded file missing: $filepath"
  local actual_bytes
  actual_bytes="$(wc -c < "$filepath" | tr -d '[:space:]')"
  if [ -n "$expected_bytes" ] && [ "$expected_bytes" -gt 0 ] 2>/dev/null; then
    if [ "$actual_bytes" -ne "$expected_bytes" ]; then
      die "size mismatch on $(basename "$filepath"): got ${actual_bytes} B, expected ${expected_bytes} B"
    fi
  fi

  local magic_hex
  magic_hex="$(od -An -tx1 -N4 "$filepath" 2>/dev/null | tr -d ' \n' || true)"
  if [ "$kind" = "bz2" ]; then
    case "$magic_hex" in
      425a68*) ;;
      *) die "invalid bzip2 header on $(basename "$filepath") (got 0x${magic_hex})" ;;
    esac
  elif [ "$kind" = "zst" ]; then
    case "$magic_hex" in
      28b52ffd*) ;;
      *) die "invalid zstd header on $(basename "$filepath") (got 0x${magic_hex})" ;;
    esac
  fi
}

download_file() {
  local url="$1"
  local dest="$2"
  local expected_bytes="$3"
  local magic_kind="$4"
  local bearer_tok="$5"

  if [ -f "$dest" ] && [ -n "$expected_bytes" ] && [ "$expected_bytes" -gt 0 ] 2>/dev/null; then
    local existing_bytes
    existing_bytes="$(wc -c < "$dest" | tr -d '[:space:]')"
    if [ "$existing_bytes" -eq "$expected_bytes" ]; then
      log "[skip] $(basename "$dest") already present with exact size (${existing_bytes} B)"
      return 0
    fi
  fi

  local part="${dest}.part"
  log "[download] $(basename "$dest") ($(human_bytes "${expected_bytes:-0}"))"

  if [ "$DOWNLOADER" = "aria2c" ]; then
    local aria_hdr_file="$TMP_DIR/aria2.conf"
    local aria_input_file="$TMP_DIR/aria2.urls"
    chmod 700 "$TMP_DIR"
    : > "$aria_hdr_file"
    : > "$aria_input_file"
    chmod 600 "$aria_hdr_file" "$aria_input_file"
    printf 'user-agent=%s\n' "$USER_AGENT" >> "$aria_hdr_file"
    if [ -n "$bearer_tok" ]; then
      printf 'header=Authorization: Bearer %s\n' "$bearer_tok" >> "$aria_hdr_file"
    fi
    printf '%s\n' "$url" > "$aria_input_file"
    aria2c --conf-path="$aria_hdr_file" --input-file="$aria_input_file" -c -x 8 -s 8 -k 16M \
      --file-allocation=none -d "$(dirname "$part")" -o "$(basename "$part")"
    rm -f "$aria_hdr_file" "$aria_input_file"
  else
    local curl_cfg="$TMP_DIR/curl.cfg"
    chmod 700 "$TMP_DIR"
    : > "$curl_cfg"
    chmod 600 "$curl_cfg"
    printf 'url = "%s"\n' "$url" >> "$curl_cfg"
    printf 'user-agent = "%s"\n' "$USER_AGENT" >> "$curl_cfg"
    if [ -n "$bearer_tok" ]; then
      printf 'header = "Authorization: Bearer %s"\n' "$bearer_tok" >> "$curl_cfg"
    fi
    curl --fail --location --continue-at - --retry 5 --retry-delay 2 --progress-bar \
      --config "$curl_cfg" -o "$part"
    rm -f "$curl_cfg"
  fi

  verify_magic_and_size "$part" "$expected_bytes" "$magic_kind"
  mv -f "$part" "$dest"
  log "[ok] verified $(basename "$dest") ($(human_bytes "${expected_bytes:-0}"))"
}

# Step 1: Genesis archive (always free for full and genesis modes)
if [ "$MODE" = "genesis" ] || [ "$MODE" = "full" ]; then
  download_file "$GENESIS_URL" "${LEDGER_DIR}/genesis.tar.bz2" "${GENESIS_BYTES:-0}" "bz2" ""
  if [ "$MODE" = "genesis" ]; then
    log "[done] Genesis saved to ${LEDGER_DIR}/genesis.tar.bz2 (expected hash ${MAINNET_GENESIS_HASH})"
    exit 0
  fi
fi

# Step 2: Claim Zero-SDK session if --tx-sig provided
if [ -n "$TX_SIG" ]; then
  log "[claim] Redeeming confirmed ${CLAIM_CHAIN} tx via ${EDGE_URL}/x402/claim ..."
  CLAIM_BODY_FILE="$TMP_DIR/claim_req.json"
  if [ "$CLAIM_CHAIN" = "solana" ]; then
    printf '{"chain":"solana","txSig":"%s"}\n' "$TX_SIG" > "$CLAIM_BODY_FILE"
  else
    printf '{"chain":"%s","txHash":"%s"}\n' "$CLAIM_CHAIN" "$TX_SIG" > "$CLAIM_BODY_FILE"
  fi
  CLAIM_RESP_FILE="$TMP_DIR/claim_resp.json"
  CLAIM_HTTP="$(curl -sS --max-time 25 -A "$USER_AGENT" \
    -H "Content-Type: application/json" \
    -d @"$CLAIM_BODY_FILE" \
    -o "$CLAIM_RESP_FILE" -w '%{http_code}' \
    "${EDGE_URL}/x402/claim" || printf '000')"
  if [ "$CLAIM_HTTP" != "200" ]; then
    CLAIM_ERR="$(json_get error < "$CLAIM_RESP_FILE")"
    die "/x402/claim failed (HTTP ${CLAIM_HTTP}): ${CLAIM_ERR:-unexpected response}"
  fi
  ACTIVE_TOKEN="$(json_get token < "$CLAIM_RESP_FILE")"
  CLAIMED_CREDITS="$(json_get creditsRemaining < "$CLAIM_RESP_FILE")"
  [ -n "$ACTIVE_TOKEN" ] || die "/x402/claim returned HTTP 200 without token"
  log "[claim] Session active ($(mask_token "$ACTIVE_TOKEN")), creditsRemaining=${CLAIMED_CREDITS:-unknown}"
  if [ -n "$TOKEN_FILE" ]; then
    umask 077
    printf '%s\n' "$ACTIVE_TOKEN" > "$TOKEN_FILE"
    chmod 600 "$TOKEN_FILE"
    log "[claim] Saved session token to ${TOKEN_FILE} (mode 600)"
  fi
fi

# Step 3: Require funded token before downloading paid snapshots
if [ -z "$ACTIVE_TOKEN" ]; then
  log ""
  log "x402 payment required before downloading mainnet snapshots (genesis is already downloaded if --mode full)."
  log "  Full snapshot cost:        ${FULL_CREDITS:-200} credits (${FULL_MICRO_USDC:-10000} micro-USDC or ${FULL_LAMPORTS:-70000} lamports)"
  log "  Incremental snapshot cost: ${INC_CREDITS:-20} credits (${INC_MICRO_USDC:-1000} micro-USDC or ${INC_LAMPORTS:-7000} lamports)"
  log "  Solana SOL treasury:       ${TREASURY_SOL}"
  if [ -n "$TREASURY_USDC_ATA" ]; then
    log "  Solana USDC ATA:           ${TREASURY_USDC_ATA}"
  fi
  log ""
  log "Unlock in 1 command (zero SDK, zero private keys in this script):"
  log "  1. Send SOL or USDC/USDT/USDG to ${TREASURY_SOL} (minimum 0.001 SOL covers full + incremental + RPC)"
  log "  2. Run: ${SCRIPT_CMD} --tx-sig <CONFIRMED_TX_SIG> --mode ${MODE} --ledger-dir ${LEDGER_DIR} --snapshots-dir ${SNAPSHOTS_DIR}"
  exit 2
fi

# Determine download URL base & auth mode from token prefix:
#   hs_... -> Zero-SDK Cloudflare KV session via https://holosol.xyz/s/<token>/snapshots/<file>
#             (with automatic fallback to /s/<token>/<alias> if needed)
#   other  -> Direct bare-metal holo-gw API key via Authorization: Bearer on <origin>/snapshots/<file>
preflight_url_code() {
  local target_url="$1"
  local bearer_tok="$2"
  local curl_cfg="$TMP_DIR/preflight.cfg"
  chmod 700 "$TMP_DIR"
  : > "$curl_cfg"
  chmod 600 "$curl_cfg"
  printf 'url = "%s"\n' "$target_url" >> "$curl_cfg"
  printf 'user-agent = "%s"\n' "$USER_AGENT" >> "$curl_cfg"
  if [ -n "$bearer_tok" ]; then
    printf 'header = "Authorization: Bearer %s"\n' "$bearer_tok" >> "$curl_cfg"
  fi
  local code
  code="$(curl -sS -I --max-time 15 --config "$curl_cfg" -o /dev/null -w '%{http_code}' || printf '000')"
  rm -f "$curl_cfg"
  printf '%s' "$code"
}

resolve_and_preflight_snapshot() {
  local filename="$1"
  local alias_path="$2" # snapshot.tar.bz2 or incremental-snapshot.tar.bz2
  local url bearer code
  case "$ACTIVE_TOKEN" in
    hs_*)
      url="${EDGE_URL}/s/${ACTIVE_TOKEN}/snapshots/${filename}"
      bearer=""
      code="$(preflight_url_code "$url" "")"
      if [ "$code" = "404" ] || [ "$code" = "405" ]; then
        url="${EDGE_URL}/s/${ACTIVE_TOKEN}/${alias_path}"
        code="$(preflight_url_code "$url" "")"
      fi
      ;;
    *)
      url="${SELECTED_ORIGIN}/snapshots/${filename}"
      bearer="$ACTIVE_TOKEN"
      code="$(preflight_url_code "$url" "$bearer")"
      ;;
  esac
  case "$code" in
    200|206)
      printf '%s\t%s' "$url" "$bearer"
      return 0
      ;;
    402) die "snapshot endpoint returned HTTP 402 (insufficient session credits for $(mask_token "$ACTIVE_TOKEN"); top up via ${EDGE_URL}/x402/claim)" ;;
    404|405) die "snapshot route returned HTTP ${code}; verify ${EDGE_URL}/s/<token>/snapshots/* or pass a bare-metal hk_ key via HOLOSOL_API_KEY" ;;
    503) die "snapshot not yet available on selected origin (${SELECTED_ORIGIN}); retry with --origin https://chi1.holosol.xyz" ;;
    *) die "unexpected HTTP ${code} during snapshot preflight check" ;;
  esac
}

# Validate filenames from manifest before touching filesystem
if [ "$MODE" = "full" ]; then
  validate_snapshot_filename "$FULL_FN" || die "unsafe or missing full snapshot filename in manifest"
  if [ "$DISK_FREE_BYTES" -lt "$REQ_BYTES" ] 2>/dev/null; then
    die "insufficient disk space in ${SNAPSHOTS_DIR}: need $(human_bytes "$REQ_BYTES"), have $(human_bytes "$DISK_FREE_BYTES")"
  fi
  IFS="$(printf '\t')" read -r DL_URL DL_BEARER <<EOF
$(resolve_and_preflight_snapshot "$FULL_FN" "snapshot.tar.bz2")
EOF
  download_file "$DL_URL" "${SNAPSHOTS_DIR}/${FULL_FN}" "$FULL_BYTES" "zst" "$DL_BEARER"
fi

if [ "$MODE" = "full" ] || [ "$MODE" = "incremental" ]; then
  if [ -n "$INC_FN" ]; then
    validate_snapshot_filename "$INC_FN" || die "unsafe incremental snapshot filename in manifest"
    if [ "$MODE" = "incremental" ] && [ -z "$LOCAL_BASE_MATCH" ]; then
      die "no local full snapshot matching incremental baseSlot ${INC_BASE_SLOT} found in ${SNAPSHOTS_DIR}; run --mode full first"
    fi
    IFS="$(printf '\t')" read -r DL_URL DL_BEARER <<EOF
$(resolve_and_preflight_snapshot "$INC_FN" "incremental-snapshot.tar.bz2")
EOF
    download_file "$DL_URL" "${SNAPSHOTS_DIR}/${INC_FN}" "$INC_BYTES" "zst" "$DL_BEARER"
  else
    log "[warn] manifest has no incremental snapshot right now; full snapshot is ready"
  fi
fi

log ""
log "[done] Holosol fastboot complete. Start your validator with:"
log "  agave-validator --ledger ${LEDGER_DIR} --snapshots ${SNAPSHOTS_DIR} --expected-genesis-hash ${MAINNET_GENESIS_HASH} --known-validator ${HOLOSOL_KNOWN_VALIDATOR} --no-snapshot-fetch"
