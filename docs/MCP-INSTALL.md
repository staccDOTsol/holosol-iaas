# Holosol MCP One-Click Install Guide

Holosol runs three live Streamable HTTP Model Context Protocol (MCP) servers with zero API keys required to start:

| Server | Streamable HTTP Endpoint | Official MCP Registry | Tools | 1-Click Install |
| --- | --- | --- | --- | --- |
| **Holosol SuperRPC** | `https://holosol.xyz/mcp` | `xyz.holosol/superrpc` | 12 (14-chain RPC, quotes, claim, arena EV, bridges) | [![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=holosol-superrpc&config=eyJ1cmwiOiJodHRwczovL2hvbG9zb2wueHl6L21jcCJ9) [![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?style=flat-square&logo=visualstudiocode)](https://vscode.dev/redirect/mcp/install?name=holosol-superrpc&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fholosol.xyz%2Fmcp%22%7D) |
| **Holosol Pulse** | `https://holosol.xyz/pulse/mcp` | Hosted at `holosol.xyz/pulse` | 4 (live 4-vector SSE, toroSOL NAV, House vs Outside ledger) | [![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=holosol-pulse&config=eyJ1cmwiOiJodHRwczovL2hvbG9zb2wueHl6L3B1bHNlL21jcCJ9) [![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?style=flat-square&logo=visualstudiocode)](https://vscode.dev/redirect/mcp/install?name=holosol-pulse&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fholosol.xyz%2Fpulse%2Fmcp%22%7D) |
| **FTL Solana Composer** | `https://ftl.holosol.xyz/mcp` | `xyz.holosol/ftl-composer` | 17 core + dynamic Solana 37-DEX Composer tools | [![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=ftl-composer&config=eyJ1cmwiOiJodHRwczovL2Z0bC5ob2xvc29sLnh5ei9tY3AifQ%3D%3D) [![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?style=flat-square&logo=visualstudiocode)](https://vscode.dev/redirect/mcp/install?name=ftl-composer&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fftl.holosol.xyz%2Fmcp%22%7D) |

> **IDE tool-limit note:** `ftl.holosol.xyz/mcp` currently exposes 17 core tools plus auto-spawned per-program Composer tools (650 total). If your IDE enforces a low tool cap (for example, Cursor's 40-tool soft cap), install `holosol-superrpc` (12 tools) and `holosol-pulse` (4 tools) first.

## Claude Code (1-Line CLI)

```bash
claude mcp add --transport http holosol-superrpc https://holosol.xyz/mcp
claude mcp add --transport http holosol-pulse https://holosol.xyz/pulse/mcp
claude mcp add --transport http ftl-composer https://ftl.holosol.xyz/mcp
```

## Cursor (`~/.cursor/mcp.json`)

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

## Claude Desktop (`claude_desktop_config.json`)

Add `https://holosol.xyz/mcp` under **Settings > Connectors > Add custom connector**, or bridge via `mcp-remote` for stdio-only builds:

```json
{
  "mcpServers": {
    "holosol-superrpc": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://holosol.xyz/mcp"]
    },
    "holosol-pulse": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://holosol.xyz/pulse/mcp"]
    }
  }
}
```

## Windsurf (`~/.codeium/windsurf/mcp_config.json`)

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

## Cline (`cline_mcp_settings.json`)

```json
{
  "mcpServers": {
    "holosol-superrpc": {
      "url": "https://holosol.xyz/mcp",
      "type": "streamableHttp",
      "disabled": false
    },
    "holosol-pulse": {
      "url": "https://holosol.xyz/pulse/mcp",
      "type": "streamableHttp",
      "disabled": false
    }
  }
}
```

## VS Code (`.vscode/mcp.json`)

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

## Zero-SDK Session Unlock (Optional Header)

Free catalog, quote, funnel, health probe, and trial reads work immediately without authentication. To unlock higher-volume metered RPC or alpha calls, mint a session token at `https://holosol.xyz/x402/claim` (or call the `holosol_claim_session` tool) and pass it via header:

```json
{
  "headers": {
    "X-Holosol-Session": "hs_your_session_token"
  }
}
```

## Machine Discovery & Marketplace Metadata

- Smithery config: [`smithery.yaml`](../smithery.yaml)
- Glama ownership manifest: [`glama.json`](../glama.json)
- MCP Server Card (SEP-1649): [`.well-known/mcp/server-card.json`](../.well-known/mcp/server-card.json)
- Cline / LLM automated install instructions: [`llms-install.md`](../llms-install.md)
- Live Holosol Pulse dashboard: [`https://holosol.xyz/pulse`](https://holosol.xyz/pulse)
