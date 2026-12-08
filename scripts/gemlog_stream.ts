#!/usr/bin/env bun
/**
 * Holosol 24/7 Local Gemlog Multiplexer Daemon & CLI Emitter
 *
 * - Strictly local to this Mac (NO cross-Mac file syncing, ZERO network listeners)
 * - Append-only log file: /Users/stacc/gemlog.txt (0644, O_APPEND, never truncates)
 * - Live Unix domain socket: /Users/stacc/gemlog.sock (0600, 60-line replay + multi-client fanout)
 * - Backpressure guard: drops/closes slow readers if writableLength > 256 KiB
 * - Persisted (inode, offset) cursor: ~/.config/holosol/gemlog-cursors.json
 * - Tagging format on EVERY event:
 *     [<iso>] [<hostname>] [fleet=holosol region=<region> workstream=<workstream>] <msg>
 * - Live 30s telemetry: polls https://holosol.xyz/api/fleet-stats + per-replica health
 *   (https://fra1.holosol.xyz/health & https://eu1.holosol.xyz/health) for feePayer parity,
 *   replica slot/status, and tenant/session continuity
 * - Defense-in-depth idempotent secret redaction before writing to file OR emitting to socket
 *
 * Usage:
 *   Daemon: bun scripts/gemlog_stream.ts
 *   Emit:   bun scripts/gemlog_stream.ts --tag ops [--region frankfurt+stockholm] --emit "hello"
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const HOME = os.homedir();
const HOST = os.hostname().replace(/[^a-zA-Z0-9._-]/g, "_") || "localhost";
const CONFIG_DIR = path.join(HOME, ".config", "holosol");
const GEMLOG_FILE = process.env.GEMLOG_FILE || path.join(HOME, "gemlog.txt");
const GEMLOG_SOCK = process.env.GEMLOG_SOCK || path.join(HOME, "gemlog.sock");
const CURSOR_FILE =
  process.env.GEMLOG_CURSOR_FILE || path.join(CONFIG_DIR, "gemlog-cursors.json");
const FLEET_STATS_URL =
  process.env.GEMLOG_FLEET_STATS_URL || "https://holosol.xyz/api/fleet-stats";
const FRA1_HEALTH_URL =
  process.env.GEMLOG_FRA1_HEALTH_URL || "https://fra1.holosol.xyz/health";
const EU1_HEALTH_URL =
  process.env.GEMLOG_EU1_HEALTH_URL || "https://eu1.holosol.xyz/health";
const POLL_INTERVAL_MS = Number(process.env.GEMLOG_POLL_MS || 30_000);
const TAIL_POLL_MS = 200;
const REPLAY_LINES = 60;
const MAX_BACKPRESSURE_BYTES = 256 * 1024;
const REPLAY_READ_WINDOW_BYTES = 256 * 1024;

interface CursorEntry {
  ino: number;
  offset: number;
  updatedAt: string;
}

type CursorMap = Record<string, CursorEntry>;

interface FleetNode {
  name?: string;
  slot?: number;
  healthy?: boolean;
  leafHealthy?: boolean;
}

interface FleetStats {
  nodesTotal?: number;
  nodesHealthy?: number;
  leavesHealthy?: number;
  usage?: {
    totalHttpRequests?: number;
    totalWsConnections?: number;
    totalX402Settlements?: number;
  };
  financials?: {
    settledRevenueUsd?: number;
    netRunRateUsdPerHour?: number;
  };
  nodes?: FleetNode[];
}

interface ReplicaHealth {
  status?: string;
  feePayer?: string;
  tenants?: number;
  leaves?: Array<{ healthy?: boolean; slot?: number; rttMs?: number }>;
}

interface EmitOptions {
  fleet?: string;
  region?: string;
  workstream: string;
}

/**
 * Defense-in-depth, idempotent secret redaction for Bearer tokens, API keys,
 * Holosol keys (`hk_*`), sensitive env assignments, and raw 64-hex private keys.
 */
export function redactSecrets(input: string): string {
  let out = input;
  // Bearer <token>
  out = out.replace(/\b(Bearer)\s+(?:\[REDACTED\]|[A-Za-z0-9._~+/=-]{4,})/gi, "$1 [REDACTED]");
  // api-key=<token> / api_key=<token> / apikey=<token>
  out = out.replace(
    /\b(api[-_]?key)\s*=\s*(?:\[REDACTED\]|[^\s&"'`,;)}\]]+)/gi,
    "$1=[REDACTED]"
  );
  // Holosol API keys: hk_<alnum_>
  out = out.replace(/\bhk_(?:\[REDACTED\]|[A-Za-z0-9_]+\b)/g, "hk_[REDACTED]");
  // Explicit sensitive env assignments
  out = out.replace(
    /\b(HOLO_ADMIN_SECRET|HOLO_FEE_PAYER_SEED_HEX|HOLOSOL_API_KEY|CHERRY_AUTH_TOKEN|CLOUDFLARE_API_TOKEN|FLEET_INGEST_TOKEN)\s*=\s*(?:\[REDACTED\]|[^\s"'`,;)}\]]+)/g,
    "$1=[REDACTED]"
  );
  // Raw 64-hex private keys / seeds (optional 0x prefix, exact 64 hex chars)
  out = out.replace(/(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, "[REDACTED_HEX64]");
  return out;
}

function sanitizeToken(v: string, fallback: string): string {
  const cleaned = v.replace(/[^a-zA-Z0-9._+-]/g, "_").trim();
  return cleaned || fallback;
}

function sanitizeSingleLine(msg: string): string {
  return redactSecrets(msg).replace(/[\r\n]+/g, " ").trim();
}

function ensureGemlogFile(): void {
  fs.mkdirSync(path.dirname(GEMLOG_FILE), { recursive: true });
  const fd = fs.openSync(
    GEMLOG_FILE,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
    0o644
  );
  fs.closeSync(fd);
  try {
    fs.chmodSync(GEMLOG_FILE, 0o644);
  } catch {
    // Best-effort permission enforcement
  }
}

export function formatEventLine(opts: EmitOptions, msg: string): string {
  const fleet = sanitizeToken(opts.fleet || "holosol", "holosol");
  const region = sanitizeToken(opts.region || "frankfurt+stockholm", "frankfurt+stockholm");
  const workstream = sanitizeToken(opts.workstream || "ops", "ops");
  const ts = new Date().toISOString();
  return `[${ts}] [${HOST}] [fleet=${fleet} region=${region} workstream=${workstream}] ${sanitizeSingleLine(msg)}\n`;
}

function appendEvent(opts: EmitOptions, msg: string): string {
  ensureGemlogFile();
  const line = formatEventLine(opts, msg);
  const fd = fs.openSync(
    GEMLOG_FILE,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
    0o644
  );
  try {
    fs.writeSync(fd, line, undefined, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return line;
}

function loadCursors(): CursorMap {
  try {
    const raw = fs.readFileSync(CURSOR_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed as CursorMap;
    }
  } catch {
    // First boot
  }
  return {};
}

function saveCursors(cursors: CursorMap): void {
  fs.mkdirSync(path.dirname(CURSOR_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${CURSOR_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cursors, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, CURSOR_FILE);
}

/**
 * Reads the last `maxLines` lines from GEMLOG_FILE in O(1) tail window without
 * loading huge files into RAM.
 */
function readLastLines(filePath: string, maxLines: number): string[] {
  try {
    const st = fs.statSync(filePath);
    if (st.size === 0) return [];
    const readSize = Math.min(st.size, REPLAY_READ_WINDOW_BYTES);
    const startPos = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    try {
      fs.readSync(fd, buf, 0, readSize, startPos);
    } finally {
      fs.closeSync(fd);
    }
    let text = buf.toString("utf8");
    if (startPos > 0) {
      const firstNl = text.indexOf("\n");
      if (firstNl !== -1) {
        text = text.slice(firstNl + 1);
      }
    }
    const lines = text.split("\n").filter((l) => l.length > 0);
    return lines.slice(-maxLines).map((l) => redactSecrets(l));
  } catch {
    return [];
  }
}

interface CliParsed {
  emit?: string;
  fleet: string;
  region: string;
  workstream: string;
}

function parseCliArgs(argv: string[]): CliParsed {
  let fleet = "holosol";
  let region = "frankfurt+stockholm";
  let workstream = "ops";
  let emit: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--tag" || arg === "--workstream") && i + 1 < argv.length) {
      workstream = argv[++i];
    } else if (arg.startsWith("--tag=")) {
      workstream = arg.slice("--tag=".length);
    } else if (arg.startsWith("--workstream=")) {
      workstream = arg.slice("--workstream=".length);
    } else if (arg === "--region" && i + 1 < argv.length) {
      region = argv[++i];
    } else if (arg.startsWith("--region=")) {
      region = arg.slice("--region=".length);
    } else if (arg === "--fleet" && i + 1 < argv.length) {
      fleet = argv[++i];
    } else if (arg.startsWith("--fleet=")) {
      fleet = arg.slice("--fleet=".length);
    } else if (arg === "--emit" && i + 1 < argv.length) {
      emit = argv[++i];
    } else if (arg.startsWith("--emit=")) {
      emit = arg.slice("--emit=".length);
    }
  }
  return { emit, fleet, region, workstream };
}

async function fetchJsonSafe<T>(url: string): Promise<T | null> {
  try {
    const resp = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "holosol-gemlog/1.0" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

async function pollFleetTelemetryOnce(): Promise<void> {
  const [fleet, fraHealth, euHealth] = await Promise.all([
    fetchJsonSafe<FleetStats>(FLEET_STATS_URL),
    fetchJsonSafe<ReplicaHealth>(FRA1_HEALTH_URL),
    fetchJsonSafe<ReplicaHealth>(EU1_HEALTH_URL),
  ]);

  if (!fleet && !fraHealth && !euHealth) {
    appendEvent(
      { fleet: "holosol", region: "frankfurt+stockholm", workstream: "telemetry" },
      "poll_error=unreachable"
    );
    return;
  }

  const nodes = Array.isArray(fleet?.nodes) ? fleet.nodes : [];
  const fraNode = nodes.find((n) => (n.name || "").includes("fra"));
  const euNode = nodes.find((n) => (n.name || "").includes("eu"));

  const nodesHealthy = fleet?.nodesHealthy ?? Number(Boolean(fraHealth)) + Number(Boolean(euHealth));
  const nodesTotal = fleet?.nodesTotal ?? 2;
  const leavesHealthy = fleet?.leavesHealthy ?? 0;
  const fraSlot = fraHealth?.leaves?.[0]?.slot ?? fraNode?.slot ?? 0;
  const euSlot = euHealth?.leaves?.[0]?.slot ?? euNode?.slot ?? 0;
  const fraOk = fraHealth?.leaves?.[0]?.healthy ?? fraNode?.leafHealthy ?? false;
  const euOk = euHealth?.leaves?.[0]?.healthy ?? euNode?.leafHealthy ?? false;
  const fraFp = fraHealth?.feePayer || "unknown";
  const euFp = euHealth?.feePayer || "unknown";
  const fpParity =
    fraFp !== "unknown" && fraFp === euFp
      ? `match(${fraFp})`
      : `mismatch(fra=${fraFp},eu=${euFp})`;
  const fraTenants = fraHealth?.tenants ?? -1;
  const euTenants = euHealth?.tenants ?? -1;
  const sessionParity =
    fraTenants >= 0 && fraTenants === euTenants
      ? `converged(${fraTenants})`
      : `fra=${fraTenants},eu=${euTenants}`;

  const reqs = fleet?.usage?.totalHttpRequests ?? 0;
  const ws = fleet?.usage?.totalWsConnections ?? 0;
  const settlements = fleet?.usage?.totalX402Settlements ?? 0;
  const settledUsd = Number(fleet?.financials?.settledRevenueUsd ?? 0).toFixed(2);
  const netRunRate = Number(fleet?.financials?.netRunRateUsdPerHour ?? 0).toFixed(4);

  appendEvent(
    { fleet: "holosol", region: "frankfurt+stockholm", workstream: "telemetry" },
    `nodes=${nodesHealthy}/${nodesTotal} leaves=${leavesHealthy}/${nodesTotal} fra1=${fraOk ? "ok" : "degraded"}:${fraSlot} eu1=${euOk ? "ok" : "degraded"}:${euSlot} feePayer=${fpParity} sessions=${sessionParity} reqs=${reqs} ws=${ws} settlements=${settlements} settled_usd=$${settledUsd} net_run_rate=$${netRunRate}/hr`
  );
}

function runDaemon(): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  ensureGemlogFile();

  const clients = new Set<net.Socket>();
  const cursors = loadCursors();
  const initialStat = fs.statSync(GEMLOG_FILE);

  let currentIno = Number(initialStat.ino);
  let currentOffset: number;
  const saved = cursors[GEMLOG_FILE];
  if (saved && saved.ino === currentIno && initialStat.size >= saved.offset) {
    currentOffset = saved.offset;
  } else {
    currentOffset = initialStat.size;
  }
  let partialLine = "";

  const persistCursor = (): void => {
    cursors[GEMLOG_FILE] = {
      ino: currentIno,
      offset: currentOffset,
      updatedAt: new Date().toISOString(),
    };
    try {
      saveCursors(cursors);
    } catch {
      // Non-fatal; retried on next append
    }
  };
  persistCursor();

  const writeWithBackpressure = (sock: net.Socket, payload: string): void => {
    if (sock.destroyed || !sock.writable || sock.writableLength > MAX_BACKPRESSURE_BYTES) {
      clients.delete(sock);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      return;
    }
    try {
      sock.write(payload, "utf8");
      if (sock.writableLength > MAX_BACKPRESSURE_BYTES) {
        clients.delete(sock);
        sock.destroy();
      }
    } catch {
      clients.delete(sock);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
  };

  const fanoutLines = (lines: string[]): void => {
    if (lines.length === 0 || clients.size === 0) return;
    const chunk = lines.map((l) => redactSecrets(l)).join("\n") + "\n";
    for (const sock of Array.from(clients)) {
      writeWithBackpressure(sock, chunk);
    }
  };

  let draining = false;
  const drainNewBytes = (): void => {
    if (draining) return;
    draining = true;
    try {
      let st: fs.Stats;
      try {
        st = fs.statSync(GEMLOG_FILE);
      } catch {
        return;
      }

      const fileIno = Number(st.ino);
      if (fileIno !== currentIno || st.size < currentOffset) {
        currentIno = fileIno;
        currentOffset = 0;
        partialLine = "";
      }

      if (st.size === currentOffset) return;

      const toRead = st.size - currentOffset;
      const buf = Buffer.allocUnsafe(toRead);
      const fd = fs.openSync(GEMLOG_FILE, fs.constants.O_RDONLY);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, toRead, currentOffset);
      } finally {
        fs.closeSync(fd);
      }
      if (bytesRead <= 0) return;

      currentOffset += bytesRead;
      persistCursor();

      const text = partialLine + buf.subarray(0, bytesRead).toString("utf8");
      const parts = text.split("\n");
      partialLine = parts.pop() ?? "";
      const completeLines = parts.filter((l) => l.length > 0);
      fanoutLines(completeLines);
    } finally {
      draining = false;
    }
  };

  try {
    if (fs.existsSync(GEMLOG_SOCK)) {
      fs.unlinkSync(GEMLOG_SOCK);
    }
  } catch {
    // ignore
  }

  // allowHalfOpen: true so `nc -U ~/gemlog.sock` stays streaming even if client stdin hits EOF
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.setNoDelay?.(true);
    const cleanup = (): void => {
      clients.delete(sock);
    };
    sock.on("close", cleanup);
    sock.on("error", cleanup);

    const replay = readLastLines(GEMLOG_FILE, REPLAY_LINES);
    if (replay.length > 0) {
      writeWithBackpressure(sock, replay.join("\n") + "\n");
    }
    if (!sock.destroyed && sock.writable) {
      clients.add(sock);
    }
  });

  server.on("error", (err) => {
    process.stderr.write(`[gemlog] socket server error: ${err.message}\n`);
    process.exit(1);
  });

  server.listen(GEMLOG_SOCK, () => {
    fs.chmodSync(GEMLOG_SOCK, 0o600);
    drainNewBytes();
    void pollFleetTelemetryOnce().then(() => drainNewBytes());
  });

  let watcher: fs.FSWatcher | null = null;
  const attachWatcher = (): void => {
    try {
      watcher?.close();
      watcher = fs.watch(GEMLOG_FILE, { persistent: true }, () => {
        drainNewBytes();
      });
      watcher.on("error", () => {
        // Safety poll keeps running
      });
    } catch {
      // Safety poll handles fallback
    }
  };
  attachWatcher();

  const tailTimer = setInterval(drainNewBytes, TAIL_POLL_MS);

  let telemetryInFlight = false;
  const telemetryTimer = setInterval(() => {
    if (telemetryInFlight) return;
    telemetryInFlight = true;
    void pollFleetTelemetryOnce()
      .then(() => drainNewBytes())
      .finally(() => {
        telemetryInFlight = false;
      });
  }, POLL_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(tailTimer);
    clearInterval(telemetryTimer);
    try {
      watcher?.close();
    } catch {
      // ignore
    }
    persistCursor();
    for (const sock of Array.from(clients)) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    clients.clear();
    server.close(() => {
      try {
        if (fs.existsSync(GEMLOG_SOCK)) fs.unlinkSync(GEMLOG_SOCK);
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1_000).unref();
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// Entrypoint (guarded so library imports never spawn a daemon)
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isMain =
  invokedPath.endsWith("gemlog_stream.ts") ||
  invokedPath.endsWith("gemlog_stream.js");

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.emit !== undefined) {
    const written = appendEvent(
      { fleet: cli.fleet, region: cli.region, workstream: cli.workstream },
      cli.emit
    );
    process.stdout.write(written);
    process.exit(0);
  } else {
    runDaemon();
  }
}
