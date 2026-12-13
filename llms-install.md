# Installing Holosol SuperRPC & Pulse MCP Servers

This guide is designed for AI coding agents (including Cline, Cursor, Claude Code, Windsurf, and VS Code Copilot) to configure Holosol's hosted Streamable HTTP MCP servers with zero local builds and zero API keys required to start.

## Live Streamable HTTP Endpoints

| Server Name | Streamable HTTP URL | Tools | Auth Required |
| --- | --- | --- | --- |
| `holosol-superrpc` | `https://holosol.xyz/mcp` | 12 tools (14-chain Solana + EVM RPC, quotes, session claim, arena EV, bridge quotes) | None for free tools + 5-call trial; optional `X-Holosol-Session` |
| `holosol-pulse` | `https://holosol.xyz/pulse/mcp` | 4 tools (live 4-vector telemetry, toroSOL NAV, House vs Outside attribution, protocol ledger) | None for snapshot/ledger; 3 free/24h on alpha feeds |
| `ftl-composer` | `https://ftl.holosol.xyz/mcp` | 17 core Solana LP/37-DEX tools + dynamic Composer tools | Optional `X-Holosol-Session` or x402 v2 pay-per-call |

Note for IDEs with strict tool caps (such as Cursor's 40-tool soft limit): install `holosol-superrpc` (12 tools) and `holosol-pulse` (4 tools) first.

## Step 1: Add the Remote MCP Server to Your Client Config

### Cline (`cline_mcp_settings.json`)

Add `holosol-superrpc` (and optionally `holosol-pulse`) to `mcpServers` in Cline's MCP settings file:

```json
{
  "mcpServers": {
    "holosol-superrpc": {
      "url": "https://holosol.xyz/mcp",
      "type": "streamableHttp",
      "disabled": false,
      "autoApprove": [
        "holosol_chains",
        "holosol_quote",
        "holosol_pricing",
        "holosol_fleet_stats"
      ]
    },
    "holosol-pulse": {
      "url": "https://holosol.xyz/pulse/mcp",
      "type": "streamableHttp",
      "disabled": false,
      "autoApprove": [
        "pulse_snapshot",
        "pulse_discovered"
      ]
    }
  }
}
```

### Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "holosol-superrpc": {
      "url": "https://holosol.xyz/mcp"
    },
    "holosol-pulse": {
      "url": "https://holosol.xyz/pulse/mcp"
    }
  }
}
```

### Claude Code (CLI)

```bash
claude mcp add --transport http holosol-superrpc https://holosol.xyz/mcp
claude mcp add --transport http holosol-pulse https://holosol.xyz/pulse/mcp
```

### Claude Desktop (`claude_desktop_config.json`)

In Claude Desktop Settings > Connectors, add `https://holosol.xyz/mcp` as a custom remote MCP connector. For stdio-only versions, bridge with `mcp-remote`:

```json
{
  "mcpServers": {
    "holosol-superrpc": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://holosol.xyz/mcp"]
    }
  }
}
```

### Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "holosol-superrpc": {
      "serverUrl": "https://holosol.xyz/mcp"
    },
    "holosol-pulse": {
      "serverUrl": "https://holosol.xyz/pulse/mcp"
    }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "holosol-superrpc": {
      "type": "http",
      "url": "https://holosol.xyz/mcp"
    },
    "holosol-pulse": {
      "type": "http",
      "url": "https://holosol.xyz/pulse/mcp"
    }
  }
}
```

## Step 2: Verify Installation

No API key or signup is required for verification. Ask the agent to invoke:

1. `holosol_chains` on `holosol-superrpc`: returns all 14 supported chains (Solana + 13 EVM chains) with CAIP-2 IDs and endpoints.
2. `holosol_quote` with `{"method": "getSlot", "params": []}`: returns live dynamic break-even x402 pricing.
3. `holosol_rpc_call` with `{"chain": "solana", "method": "getVersion", "params": []}`: executes a free live RPC probe.
4. `pulse_snapshot` on `holosol-pulse`: returns live 4-vector Holosol telemetry (`https://holosol.xyz/pulse`).

## Step 3: Optional Zero-SDK Paid Session Unlock

When metered RPC or alpha calls exceed the built-in free trial, deposit any small amount of SOL, USDC, USDT, USDG, or NOFLOWERS on Solana or any of 13 EVM chains and claim a session token via `https://holosol.xyz/x402/claim` (or invoke the `holosol_claim_session` MCP tool directly). Pass the returned token as `X-Holosol-Session: <token>` or `Authorization: Bearer <token>` in your client's `headers` block.
